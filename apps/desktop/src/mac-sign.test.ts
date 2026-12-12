import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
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
  unpackedNatives: (app: string) => string[];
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
    // 签名失败要马上停下，不要只打一行警告接着打包
    expect(config.osxSign).toMatchObject({
      identity: IDENTITY,
      keychain: KEYCHAIN,
      continueOnError: false,
    });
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
  it("有密码文件就先用 security -i 解锁，密码走标准输入、不进命令行", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mac-sign-"));
    try {
      const passwordFile = path.join(dir, "pw");
      writeFileSync(passwordFile, "s3cret pw\n");
      const { calls, run } = recorder({
        "security find-identity": `  1) ABC "${IDENTITY}"\n     1 valid identities found`,
      });
      macSign.prepareKeychain({ identity: IDENTITY, keychain: KEYCHAIN, passwordFile }, run);
      const unlock = calls[0]!;
      expect(unlock.args).toEqual(["-i"]);
      expect(unlock.options?.input).toBe(`unlock-keychain -p "s3cret pw" "${KEYCHAIN}"\n`);
      expect(calls.flatMap((call) => call.args).join(" ")).not.toContain("s3cret");
      expect(calls.map((call) => call.args[0])).toEqual([
        "-i",
        "show-keychain-info",
        "find-identity",
      ]);
      // 查钥匙串、证书的命令都有超时，不会一直卡着
      for (const call of calls) expect(call.options?.timeout).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("密码里有引号：报错，不拼进 security -i 的命令", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mac-sign-"));
    try {
      const passwordFile = path.join(dir, "pw");
      writeFileSync(passwordFile, 'a"b\n');
      const { calls, run } = recorder();
      expect(() =>
        macSign.prepareKeychain({ identity: IDENTITY, keychain: KEYCHAIN, passwordFile }, run),
      ).toThrow(/引号/);
      expect(calls).toEqual([]);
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

/** 假的 .app：app.asar.unpacked 里按需放原生模块和 spawn-helper */
function fakeApp(files: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "mac-sign-app-"));
  const app = path.join(dir, "SuperHive.app");
  const unpacked = path.join(app, "Contents/Resources/app.asar.unpacked/node_modules");
  for (const file of files) {
    mkdirSync(path.dirname(path.join(unpacked, file)), { recursive: true });
    writeFileSync(path.join(unpacked, file), "");
  }
  mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
  return { app, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const NATIVES = [
  "better-sqlite3/prebuilds/darwin-arm64.node",
  "node-pty/prebuilds/darwin-arm64/pty.node",
  "node-pty/prebuilds/darwin-arm64/spawn-helper",
];

/** codesign -dv 的输出：按文件给 TeamIdentifier */
function teams(byFile: (file: string) => string): Run {
  return (command, args) => {
    if (command === "/bin/sh") return `Executable=${args[3]}\nTeamIdentifier=${byFile(args[3]!)}\n`;
    return "";
  };
}

describe("mac-sign: 核对和 dmg", () => {
  it("原生模块和 spawn-helper 没解出 asar：报错", () => {
    for (const files of [[], ["node-pty/prebuilds/darwin-arm64/pty.node"]]) {
      const { app, cleanup } = fakeApp(files);
      try {
        expect(() => macSign.unpackedNatives(app)).toThrow(/app\.asar\.unpacked/);
      } finally {
        cleanup();
      }
    }
  });

  it("公证过的 .app：原生模块同一个 Team 签的、签名完整、票据钉上了、Gatekeeper 放行", () => {
    const { app, cleanup } = fakeApp(NATIVES);
    try {
      const commands: string[] = [];
      const sh = teams(() => "TEAM123456");
      const run: Run = (command, args, options) => {
        commands.push(`${command} ${args[0]}`);
        return sh(command, args, options);
      };
      macSign.verifyApp(app, { identity: IDENTITY, notaryProfile: "notary" }, run);
      expect(commands).toEqual([
        "codesign --verify",
        "/bin/sh -c",
        ...NATIVES.map(() => "/bin/sh -c"),
        "xcrun stapler",
        "spctl --assess",
      ]);
    } finally {
      cleanup();
    }
  });

  it("正式签名时原生模块不是同一个 Team 签的（比如还是 ad-hoc）：报错", () => {
    const { app, cleanup } = fakeApp(NATIVES);
    try {
      const run = teams((file) => (file.endsWith("spawn-helper") ? "not set" : "TEAM123456"));
      expect(() => macSign.verifyApp(app, { identity: IDENTITY }, run)).toThrow(/spawn-helper/);
    } finally {
      cleanup();
    }
  });

  it("没设证书（ad-hoc）：只查原生模块解出来了、签名完整", () => {
    const { app, cleanup } = fakeApp(NATIVES);
    try {
      const { calls, run } = recorder();
      macSign.verifyApp(app, undefined, run);
      expect(calls.map((call) => call.command)).toEqual(["codesign"]);
    } finally {
      cleanup();
    }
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

  it("notarytool 退出码不是 0：从 stdout 里取 JSON，照样给出查原因的命令", () => {
    const failure = Object.assign(new Error("exit 1"), {
      stdout: JSON.stringify({ id: "xyz", status: "Invalid" }),
    });
    const { run } = recorder({ "xcrun notarytool": failure });
    expect(() =>
      macSign.signDmg("/m/SuperHive.dmg", { identity: IDENTITY, notaryProfile: "notary" }, run),
    ).toThrow(/Invalid.*notarytool log xyz/);
  });

  it("等满 2 小时还没出结果：说清是还没出结果，给出查的命令", () => {
    const { run } = recorder({
      "xcrun notarytool": JSON.stringify({ id: "abc", status: "In Progress" }),
    });
    expect(() =>
      macSign.signDmg("/m/SuperHive.dmg", { identity: IDENTITY, notaryProfile: "notary" }, run),
    ).toThrow(/还没出结果.*notarytool info abc/);
  });

  it("notarytool 的输出不是 JSON：把原文带进错误", () => {
    const { run } = recorder({ "xcrun notarytool": "Error: HTTP status code: 401" });
    expect(() =>
      macSign.signDmg("/m/SuperHive.dmg", { identity: IDENTITY, notaryProfile: "notary" }, run),
    ).toThrow(/不是 JSON.*401/);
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
