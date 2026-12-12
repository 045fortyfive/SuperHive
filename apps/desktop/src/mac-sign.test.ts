import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Signing = {
  identity: string;
  keychain?: string;
  passwordFile?: string;
  notaryProfile?: string;
};
type Run = (command: string, args: string[], options?: Record<string, unknown>) => unknown;

const require = createRequire(import.meta.url);
const macSign = require("../scripts/mac-sign.cjs") as {
  ELECTRON_DEFAULT_ENTITLEMENTS: string[];
  APP_ENTITLEMENTS: string[];
  NODE_ENTITLEMENTS: string[];
  macSigningFromEnv: (
    env: Record<string, string | undefined>,
    platform: string,
  ) => Signing | undefined;
  optionsForFile: (file: string) => { entitlements: string[]; hardenedRuntime: boolean } | null;
  packagerSigning: (signing: Signing | undefined) => Record<string, unknown>;
  prepareKeychain: (signing: Signing | undefined, run: Run) => void;
  verifyApp: (app: string, signing: Signing | undefined, run: Run) => void;
  signDmg: (dmg: string, signing: Signing, run: Run) => void;
};

const IDENTITY = "Developer ID Application: Example (TEAM123456)";
const KEYCHAIN = "/Users/me/Library/Keychains/signing.keychain-db";

/** 记下调了哪些命令；按命令名给返回值或抛错 */
function recorder(replies: Record<string, unknown> = {}) {
  const calls: { command: string; args: string[]; options?: Record<string, unknown> }[] = [];
  const run: Run = (command, args, options) => {
    calls.push({ command, args, ...(options ? { options } : {}) });
    const key = `${command} ${args[0]}`;
    const reply = replies[key];
    if (reply instanceof Error) throw reply;
    return reply ?? "";
  };
  return { calls, run };
}

describe("mac-sign: 读环境变量", () => {
  it("只有 Mac 上设了证书才签", () => {
    expect(macSign.macSigningFromEnv({}, "darwin")).toBeUndefined();
    expect(
      macSign.macSigningFromEnv({ SUPERHIVE_MAC_SIGN_IDENTITY: "  " }, "darwin"),
    ).toBeUndefined();
    expect(
      macSign.macSigningFromEnv({ SUPERHIVE_MAC_SIGN_IDENTITY: IDENTITY }, "win32"),
    ).toBeUndefined();
    expect(macSign.macSigningFromEnv({ SUPERHIVE_MAC_SIGN_IDENTITY: IDENTITY }, "darwin")).toEqual({
      identity: IDENTITY,
      keychain: undefined,
      passwordFile: undefined,
      notaryProfile: undefined,
    });
  });

  it("密码文件要和钥匙串一起设", () => {
    expect(() =>
      macSign.macSigningFromEnv(
        { SUPERHIVE_MAC_SIGN_IDENTITY: IDENTITY, SUPERHIVE_MAC_SIGN_KEYCHAIN_PASSWORD_FILE: "/p" },
        "darwin",
      ),
    ).toThrow(/SUPERHIVE_MAC_SIGN_KEYCHAIN/);
  });
});

describe("mac-sign: 每个文件的权限", () => {
  const app = "/out/SuperHive-darwin-arm64/SuperHive.app";

  it("主程序和普通 Helper（Hive 跑在里面）：osx-sign 的默认值加上控制终端", () => {
    for (const file of [app, `${app}/Contents/Frameworks/SuperHive Helper.app`])
      expect(macSign.optionsForFile(file)).toEqual({
        hardenedRuntime: true,
        entitlements: macSign.APP_ENTITLEMENTS,
      });
    expect(macSign.APP_ENTITLEMENTS).toEqual([
      ...macSign.ELECTRON_DEFAULT_ENTITLEMENTS,
      "com.apple.security.automation.apple-events",
    ]);
  });

  it("默认值和 @electron/osx-sign 自带的 default.darwin.plist 一致（升级 osx-sign 后对一下）", () => {
    // osx-sign 不是桌面端的直接依赖：按 Node 找依赖的办法，从 forge cli → core → packager 一路往上找 node_modules
    // （这几个包的 exports 不让 require 它们的 package.json）
    const depDir = (from: string, name: string): string => {
      for (let dir = from; ; dir = path.dirname(dir)) {
        const candidate = path.join(dir, "node_modules", name);
        if (existsSync(candidate)) return realpathSync(candidate);
        if (path.dirname(dir) === dir) throw new Error(`找不到 ${name}`);
      }
    };
    let dir = path.resolve(import.meta.dirname, "..");
    for (const name of [
      "@electron-forge/cli",
      "@electron-forge/core",
      "@electron/packager",
      "@electron/osx-sign",
    ])
      dir = depDir(dir, name);
    const plist = readFileSync(path.join(dir, "entitlements/default.darwin.plist"), "utf8");
    const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
    expect(keys).toEqual(macSign.ELECTRON_DEFAULT_ENTITLEMENTS);
  });

  it("自带的 Node：和官方 Node 一样能加载别人签的原生模块，但不带 get-task-allow（公证不收）", () => {
    expect(macSign.optionsForFile(`${app}/Contents/Resources/node/bin/node`)).toEqual({
      hardenedRuntime: true,
      entitlements: macSign.NODE_ENTITLEMENTS,
    });
    expect(macSign.NODE_ENTITLEMENTS).toContain("com.apple.security.cs.disable-library-validation");
    expect(macSign.NODE_ENTITLEMENTS).not.toContain("com.apple.security.get-task-allow");
  });

  it("Helper 和原生模块交给 osx-sign 的默认值", () => {
    for (const file of [
      `${app}/Contents/Frameworks/SuperHive Helper (Renderer).app`,
      `${app}/Contents/Frameworks/SuperHive Helper (GPU).app`,
      `${app}/Contents/Frameworks/SuperHive Helper (Plugin).app`,
      `${app}/Contents/Frameworks/Electron Framework.framework`,
      `${app}/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper`,
      `${app}/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node`,
    ])
      expect(macSign.optionsForFile(file)).toBeNull();
  });
});

describe("mac-sign: 打包配置", () => {
  it("没有证书时什么都不加", () => {
    expect(macSign.packagerSigning(undefined)).toEqual({});
  });

  it("有证书没公证配置：只签名", () => {
    const config = macSign.packagerSigning({ identity: IDENTITY, keychain: KEYCHAIN });
    expect(config.osxSign).toMatchObject({ identity: IDENTITY, keychain: KEYCHAIN });
    expect(config).not.toHaveProperty("osxNotarize");
  });

  it("有公证配置：用钥匙串里存的凭证公证", () => {
    const config = macSign.packagerSigning({
      identity: IDENTITY,
      keychain: KEYCHAIN,
      notaryProfile: "notary",
    });
    expect(config.osxNotarize).toEqual({ keychainProfile: "notary", keychain: KEYCHAIN });
  });
});

describe("mac-sign: 打包前准备钥匙串", () => {
  it("有密码文件就先解锁，密码走标准输入、不进命令行", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mac-sign-"));
    try {
      const passwordFile = path.join(dir, "pw");
      writeFileSync(passwordFile, "s3cret pw\n");
      const { calls, run } = recorder({
        "security find-identity": `  1) ABC "${IDENTITY}"\n     1 valid identities found`,
      });
      macSign.prepareKeychain({ identity: IDENTITY, keychain: KEYCHAIN, passwordFile }, run);
      const unlock = calls.find((call) => call.args[0] === "unlock-keychain");
      expect(unlock?.args).toEqual(["unlock-keychain", KEYCHAIN]);
      expect(unlock?.options?.input).toBe("s3cret pw\n");
      expect(calls.flatMap((call) => call.args)).not.toContain("s3cret pw");
      expect(calls.map((call) => call.args[0])).toEqual([
        "unlock-keychain",
        "show-keychain-info",
        "find-identity",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("钥匙串锁着：直接报错，不等 codesign 弹框", () => {
    const { run } = recorder({ "security show-keychain-info": new Error("locked") });
    expect(() => macSign.prepareKeychain({ identity: IDENTITY, keychain: KEYCHAIN }, run)).toThrow(
      /锁着/,
    );
  });

  it("找不到证书：报错", () => {
    const { run } = recorder({ "security find-identity": "     0 valid identities found" });
    expect(() => macSign.prepareKeychain({ identity: IDENTITY }, run)).toThrow(/没找到/);
  });

  it("没设证书：什么都不做", () => {
    const { calls, run } = recorder();
    macSign.prepareKeychain(undefined, run);
    expect(calls).toEqual([]);
  });
});

describe("mac-sign: 核对和 dmg", () => {
  it("公证过的 .app：签名完整、票据钉上了、Gatekeeper 放行", () => {
    const { calls, run } = recorder();
    macSign.verifyApp("/a/SuperHive.app", { identity: IDENTITY, notaryProfile: "notary" }, run);
    expect(calls.map((call) => `${call.command} ${call.args[0]}`)).toEqual([
      "codesign --verify",
      "xcrun stapler",
      "spctl --assess",
    ]);
  });

  it("没公证（ad-hoc 或只签名）：只核对签名完整", () => {
    const { calls, run } = recorder();
    macSign.verifyApp("/a/SuperHive.app", undefined, run);
    expect(calls.map((call) => call.command)).toEqual(["codesign"]);
  });

  it("dmg：签名、公证、钉票据、核对", () => {
    const { calls, run } = recorder({
      "xcrun notarytool": JSON.stringify({ id: "abc", status: "Accepted" }),
    });
    macSign.signDmg(
      "/m/SuperHive.dmg",
      { identity: IDENTITY, keychain: KEYCHAIN, notaryProfile: "notary" },
      run,
    );
    expect(calls.map((call) => `${call.command} ${call.args[0]}`)).toEqual([
      "codesign --force",
      "xcrun notarytool",
      "xcrun stapler",
      "spctl --assess",
    ]);
    expect(calls[0]!.args).toEqual(
      expect.arrayContaining(["--sign", IDENTITY, "--keychain", KEYCHAIN, "--timestamp"]),
    );
  });

  it("dmg 公证没通过：报错并给出查原因的命令", () => {
    const { calls, run } = recorder({
      "xcrun notarytool": JSON.stringify({ id: "abc", status: "Invalid" }),
    });
    expect(() =>
      macSign.signDmg("/m/SuperHive.dmg", { identity: IDENTITY, notaryProfile: "notary" }, run),
    ).toThrow(/Invalid.*notarytool log abc/);
    expect(calls.some((call) => call.args[0] === "stapler")).toBe(false);
  });
});
