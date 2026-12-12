/**
 * Mac 正式签名和公证（Developer ID），forge.config.cjs 用。scripts/stage.mjs 把它和配置一起复制进 .stage/app。
 *
 * 设了 SUPERHIVE_MAC_SIGN_IDENTITY 才正式签名；不设就照旧整体 ad-hoc 签名，没有证书的开发机照样能打包。
 * 发版的那台 Mac 怎么准备，见 apps/desktop/README.md「Mac 签名和公证」。
 *
 * - SUPERHIVE_MAC_SIGN_IDENTITY：签名证书，写名字（"Developer ID Application: 名字 (Team ID)"）或 SHA-1
 * - SUPERHIVE_MAC_SIGN_KEYCHAIN：证书和公证凭证所在的钥匙串；不设就在默认的搜索列表里找
 * - SUPERHIVE_MAC_SIGN_KEYCHAIN_PASSWORD_FILE：这个钥匙串的密码文件。设了就在打包前先解锁：
 *   重启以后钥匙串是锁着的，锁着时 codesign 会弹框等人输密码，没人在屏幕前就一直卡着
 * - SUPERHIVE_MAC_NOTARY_PROFILE：`xcrun notarytool store-credentials` 存下的名字；设了才公证
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

/**
 * 和 @electron/osx-sign 自带的 default.darwin.plist 一样（不设时主程序和普通 Helper 用的就是它）：
 * JIT，加上 Electron 的 Info.plist 里已经写了用途说明的那些设备权限
 */
const ELECTRON_DEFAULT_ENTITLEMENTS = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.device.audio-input",
  "com.apple.security.device.bluetooth",
  "com.apple.security.device.camera",
  "com.apple.security.device.print",
  "com.apple.security.device.usb",
  "com.apple.security.personal-information.location",
  "com.apple.security.personal-information.photos-library",
];

/**
 * 主程序和普通 Helper：在默认值上加 apple-events。「在终端里打开」用 osascript 让「终端」执行命令，
 * hardened runtime 下没有这项，系统不弹「要控制终端」的授权、直接拒绝（-1743）。
 * Hive 跑在 utilityProcess 里（普通 Helper），osascript 是它的子进程，所以两个都加。
 * Renderer、GPU、Plugin 三个 Helper 不变，用 osx-sign 自带的那几份（和 Chromium 一样）。
 */
const APP_ENTITLEMENTS = [
  ...ELECTRON_DEFAULT_ENTITLEMENTS,
  "com.apple.security.automation.apple-events",
];

/**
 * 自带的 Node（Resources/node/bin/node）：和 nodejs.org 官方 Node 原来签名里带的一样，只去掉 get-task-allow
 * （带着它公证不收）。它要跑用户用 npm 装的 Agent CLI，这些包里的原生模块不是我们签的，所以要关掉库校验；
 * 换成我们的签名、少了这些，npm 装的 CLI 会在加载原生模块或 JIT 时崩。
 */
const NODE_ENTITLEMENTS = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-executable-page-protection",
  "com.apple.security.cs.disable-library-validation",
  "com.apple.security.cs.allow-dyld-environment-variables",
];

/** 从环境变量读签名设置；不是 Mac 或没设证书时返回 undefined（照旧 ad-hoc） */
function macSigningFromEnv(env = process.env, platform = process.platform) {
  const identity = env.SUPERHIVE_MAC_SIGN_IDENTITY?.trim();
  if (platform !== "darwin" || !identity) return undefined;
  const keychain = env.SUPERHIVE_MAC_SIGN_KEYCHAIN?.trim() || undefined;
  const passwordFile = env.SUPERHIVE_MAC_SIGN_KEYCHAIN_PASSWORD_FILE?.trim() || undefined;
  const notaryProfile = env.SUPERHIVE_MAC_NOTARY_PROFILE?.trim() || undefined;
  if (passwordFile && !keychain)
    throw new Error(
      "SUPERHIVE_MAC_SIGN_KEYCHAIN_PASSWORD_FILE 要和 SUPERHIVE_MAC_SIGN_KEYCHAIN 一起设",
    );
  return { identity, keychain, passwordFile, notaryProfile };
}

/**
 * 每个要签的文件用哪些权限：主程序、普通 Helper、自带的 Node 用自己的，
 * 其余（三个带括号的 Helper、框架、原生模块）交给 osx-sign 的默认值
 */
function optionsForFile(filePath) {
  if (/\/Contents\/Resources\/node\/bin\/node$/.test(filePath))
    return { hardenedRuntime: true, entitlements: NODE_ENTITLEMENTS };
  const isApp = /\.app$/.test(filePath);
  const isTopApp = isApp && !filePath.slice(0, -4).includes(".app/");
  const isPlainHelper = isApp && /\/Contents\/Frameworks\/[^/]+ Helper\.app$/.test(filePath);
  if (isTopApp || isPlainHelper) return { hardenedRuntime: true, entitlements: APP_ENTITLEMENTS };
  return null;
}

/**
 * 要并进 packagerConfig 的 osxSign / osxNotarize；没设证书时是空对象。
 * 有 osxSign 时 fuses 插件不再自己 ad-hoc 重签主程序，留给 osxSign 整体签
 */
function packagerSigning(signing) {
  if (!signing) return {};
  const keychain = signing.keychain ? { keychain: signing.keychain } : {};
  return {
    osxSign: { identity: signing.identity, ...keychain, optionsForFile },
    ...(signing.notaryProfile
      ? { osxNotarize: { keychainProfile: signing.notaryProfile, ...keychain } }
      : {}),
  };
}

/** 打包前：需要的话先解锁钥匙串，再确认证书在、钥匙串没锁，不然签到一半卡住或报错 */
function prepareKeychain(signing, run = execFileSync) {
  if (!signing) return;
  const { keychain, passwordFile, identity } = signing;
  if (keychain && passwordFile) {
    // 密码从标准输入给，不放进命令行参数（ps 看得到）
    const password = fs.readFileSync(passwordFile, "utf8").trim();
    // stderr 不直接打出来：security 会往那里写一句「password to unlock …」的提示
    try {
      run("security", ["unlock-keychain", keychain], {
        input: `${password}\n`,
        stdio: ["pipe", "ignore", "pipe"],
        timeout: 15_000,
      });
    } catch (error) {
      throw new Error(`解锁钥匙串 ${keychain} 失败：${String(error?.stderr ?? error).trim()}`);
    }
  }
  if (keychain) {
    try {
      run("security", ["show-keychain-info", keychain], { stdio: "ignore" });
    } catch {
      throw new Error(
        `钥匙串 ${keychain} 锁着或不存在：先解锁，或设 SUPERHIVE_MAC_SIGN_KEYCHAIN_PASSWORD_FILE`,
      );
    }
  }
  const identities = run(
    "security",
    ["find-identity", "-v", "-p", "codesigning", ...(keychain ? [keychain] : [])],
    { encoding: "utf8" },
  );
  // 写的是 SHA-1 时 find-identity 打的是大写
  if (!String(identities).toUpperCase().includes(identity.toUpperCase()))
    throw new Error(
      `没找到可用的签名证书「${identity}」${keychain ? `（在 ${keychain} 里）` : ""}`,
    );
}

/** 打包后核对：签名完整；公证过的还要能离线认出公证（stapler）、Gatekeeper 放行 */
function verifyApp(app, signing, run = execFileSync) {
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], { stdio: "inherit" });
  if (!signing?.notaryProfile) return;
  run("xcrun", ["stapler", "validate", app], { stdio: "inherit" });
  run("spctl", ["--assess", "--type", "execute", "--verbose=2", app], { stdio: "inherit" });
}

/**
 * dmg 也签名、公证并钉上公证票据：里面的 .app 已经公证过，但从网上下载的 dmg 本身也会被 Gatekeeper 查，
 * 外层没签名时有的系统会先提示「无法验证」。zip 不用：钉不上票据，里面的 .app 已经钉好了。
 */
function signDmg(dmg, signing, run = execFileSync) {
  const keychain = signing.keychain ? ["--keychain", signing.keychain] : [];
  run("codesign", ["--force", "--sign", signing.identity, ...keychain, "--timestamp", dmg], {
    stdio: "inherit",
  });
  if (!signing.notaryProfile) return;
  const output = run(
    "xcrun",
    [
      "notarytool",
      "submit",
      dmg,
      "--keychain-profile",
      signing.notaryProfile,
      ...keychain,
      "--wait",
      "--output-format",
      "json",
    ],
    { encoding: "utf8" },
  );
  const result = JSON.parse(String(output));
  if (result.status !== "Accepted")
    throw new Error(
      `dmg 公证没通过（${result.status}）：xcrun notarytool log ${result.id} --keychain-profile ${signing.notaryProfile} 看原因`,
    );
  run("xcrun", ["stapler", "staple", dmg], { stdio: "inherit" });
  run(
    "spctl",
    ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", dmg],
    { stdio: "inherit" },
  );
}

module.exports = {
  ELECTRON_DEFAULT_ENTITLEMENTS,
  APP_ENTITLEMENTS,
  NODE_ENTITLEMENTS,
  macSigningFromEnv,
  optionsForFile,
  packagerSigning,
  prepareKeychain,
  verifyApp,
  signDmg,
};
