import { describe, expect, it } from "vitest";
import type { MetaResponse } from "@superhive/protocol";
import {
  desktopSkew,
  installLabel,
  legacyServerCommands,
  serverCommand,
  skewNote,
  skewShortLabel,
  skewTone,
  takeoverBlockerText,
  takeoverLabel,
  upgradeSteps,
} from "./version-skew";

const meta = (feedback?: MetaResponse["feedback"]): MetaResponse =>
  ({
    name: "SuperHive",
    roomId: "general",
    httpUrl: "http://127.0.0.1:8787",
    wsUrl: "http://127.0.0.1:8787/ws",
    mcpUrl: "http://127.0.0.1:8787/mcp",
    ...(feedback ? { feedback } : {}),
  }) as MetaResponse;

const connected = {
  kind: "connected" as const,
  origin: "http://127.0.0.1:8787",
  via: "state" as const,
  appVersion: "0.9.2",
  dataDir: "/Users/rd/.superhive",
};

describe("desktopSkew", () => {
  it("网页版、不知道 Server 版本：没有偏差", () => {
    expect(desktopSkew(false, undefined, meta({ version: "0.9.1", runMode: "npm" }))).toEqual({
      kind: "none",
    });
    expect(desktopSkew(true, { kind: "owned", dataDir: "~", port: 8787 }, meta())).toEqual({
      kind: "none",
    });
  });

  it("桌面端还没答话（info 没回来、没答话）：不能当成报不出版本的老客户端", () => {
    expect(desktopSkew(true, undefined, meta({ version: "0.9.2", runMode: "npm" }))).toEqual({
      kind: "none",
    });
  });

  it("开发版（pnpm dev）的版本跟仓库走，不比", () => {
    expect(
      desktopSkew(
        true,
        { ...connected, via: "dev", appVersion: "0.9.1" },
        meta({ version: "0.9.2", runMode: "source" }),
      ),
    ).toEqual({ kind: "none" });
    expect(
      desktopSkew(
        true,
        { ...connected, via: "dev", appVersion: "0.9.9" },
        meta({ version: "0.9.2", runMode: "source" }),
      ),
    ).toEqual({ kind: "none" });
  });

  it("Server 比桌面端旧 / 新 / 桌面端报不出版本", () => {
    expect(
      desktopSkew(true, connected, meta({ version: "0.9.1", runMode: "npm", install: "npx" })),
    ).toEqual({ kind: "server-behind", server: "0.9.1", client: "0.9.2" });
    expect(
      desktopSkew(
        true,
        { ...connected, appVersion: "0.9.1" },
        meta({ version: "0.9.2", runMode: "npm" }),
      ),
    ).toEqual({ kind: "client-behind", server: "0.9.2", client: "0.9.1" });
    expect(
      desktopSkew(
        true,
        { ...connected, appVersion: undefined },
        meta({ version: "0.9.2", runMode: "npm" }),
      ),
    ).toEqual({ kind: "client-unknown", server: "0.9.2" });
  });
});

describe("状态栏怎么标", () => {
  const behind = { kind: "server-behind", server: "0.9.1", client: "0.9.2" } as const;
  const ahead = { kind: "client-behind", server: "0.9.2", client: "0.9.1" } as const;
  const unknown = { kind: "client-unknown", server: "0.9.2" } as const;

  it("Server 落后标黄、桌面端落后不挡、桌面端老到报不出版本标红", () => {
    expect(skewTone(behind)).toBe("warning");
    expect(skewTone(ahead)).toBe("info");
    expect(skewTone(unknown)).toBe("danger");
    expect(skewTone({ kind: "none" })).toBeUndefined();
    expect(skewShortLabel(behind)).toBe("Server 待更新");
    expect(skewShortLabel(ahead)).toBe("桌面端待更新");
    expect(skewShortLabel(unknown)).toBe("桌面端太旧");
    expect(skewShortLabel({ kind: "none" })).toBeUndefined();
  });

  it("弹层里写明两个版本和该怎么办；不能换成自带的时别提这一步", () => {
    expect(skewNote(behind, { takeover: true })).toMatch(/^Server 0\.9\.1 比桌面端 0\.9\.2 旧/);
    expect(skewNote(behind, { takeover: true })).toContain("换成桌面端自带的 Server");
    expect(skewNote(behind, { takeover: false })).not.toContain("换成桌面端自带的 Server");
    expect(skewNote(behind, { takeover: false })).toMatch(/^Server 0\.9\.1 比桌面端 0\.9\.2 旧/);
    expect(skewNote(ahead, { takeover: false })).toMatch(/^Server 比桌面端新（0\.9\.2 > 0\.9\.1）/);
    expect(skewNote(unknown, { takeover: false })).toMatch(/比这个 Server（0\.9\.2）旧/);
    expect(skewNote({ kind: "none" }, { takeover: false })).toBeUndefined();
  });

  it("不接管的原因各有一句", () => {
    for (const reason of [
      "dev",
      "no-token",
      "custom-config",
      "server-newer",
      "no-handover",
      "cli-autostart",
      "systemd",
    ] as const)
      expect(takeoverBlockerText(reason)).not.toBe("");
    expect(takeoverBlockerText("custom-config")).toMatch(/自定义配置/);
  });

  it("按钮文字按旧 Server 答不答应交接", () => {
    expect(takeoverLabel(true, "0.9.2")).toBe("换成桌面端自带的 Server 0.9.2（Agent 不下线）");
    expect(takeoverLabel(false, "0.9.2")).toBe(
      "换成桌面端自带的 Server 0.9.2（本机 Agent 会重新上线）",
    );
  });

  it("终端里的命令按安装方式给，带上数据目录；老 Server 没说安装方式就没有", () => {
    expect(serverCommand(connected, "npx")).toBe(
      "npx superhive@latest restart --data-dir /Users/rd/.superhive",
    );
    expect(serverCommand(connected, "npm")).toBe("hive update --data-dir /Users/rd/.superhive");
    expect(serverCommand({ ...connected, dataDir: undefined }, "npm")).toBe("hive update");
    expect(serverCommand(connected, "desktop")).toBeUndefined();
    expect(serverCommand(connected, undefined)).toBeUndefined();
    // Windows 上 UNC 路径按 cmd 的写法加引号
    expect(
      serverCommand({ ...connected, dataDir: "\\\\server\\share\\hive data" }, "npm", "win32"),
    ).toBe('hive update --data-dir "\\\\server\\share\\hive data"');
  });

  it("老 Server 只说 runMode=npm：npx 起的、全局装的各给一条", () => {
    const legacy = legacyServerCommands(connected, "npm");
    expect(legacy).toEqual([
      {
        label: "npx 起的：",
        command: "npx superhive@latest restart --data-dir /Users/rd/.superhive",
      },
      { label: "全局安装的：", command: "hive update --data-dir /Users/rd/.superhive" },
    ]);
    expect(legacyServerCommands(connected, "source")).toEqual([]);
    expect(legacyServerCommands(connected, undefined)).toEqual([]);
    expect(legacyServerCommands(undefined, "npm").map((item) => item.command)).toEqual([
      "npx superhive@latest restart",
      "hive update",
    ]);
  });

  it("npx 起的又开着 hive autostart：分三步，让自启也改用全局安装的（npx 的 restart 不改自启文件）", () => {
    const withCli = { ...connected, cliAutostart: true };
    expect(upgradeSteps(withCli, "npx", "npm")).toEqual({
      steps: [
        { label: "1. 全局安装最新版：", command: "npm i -g superhive" },
        // 自启先改：Linux 上老版本的 systemd 服务没有 KillMode=process，先改好再重启 Agent 才不会被一起结束
        {
          label: "2. 让开机自启改用全局安装的：",
          command: "hive autostart on --data-dir /Users/rd/.superhive",
        },
        {
          label: "3. 用全局安装的新版换代重启（Agent 不下线）：",
          command: "hive restart --data-dir /Users/rd/.superhive",
        },
      ],
    });
    // 全局安装的：hive update 原地更新，自启文件指向的路径不变
    expect(upgradeSteps(withCli, "npm", "npm")).toEqual({
      command: "hive update --data-dir /Users/rd/.superhive",
      steps: [],
    });
    // 没开自启：照旧一条
    expect(upgradeSteps(connected, "npx", "npm")).toEqual({
      command: "npx superhive@latest restart --data-dir /Users/rd/.superhive",
      steps: [],
    });
    // 老 Server 不说安装方式：npx 那份换成三步，全局装的照旧
    expect(upgradeSteps(withCli, undefined, "npm").steps.map((step) => step.command)).toEqual([
      undefined,
      "npm i -g superhive",
      "hive autostart on --data-dir /Users/rd/.superhive",
      "hive restart --data-dir /Users/rd/.superhive",
      "hive update --data-dir /Users/rd/.superhive",
    ]);
  });

  it("Linux 上老版本 hive autostart 的 systemd 服务（换掉会让 Agent 下线）：全局装的也分三步，先改好自启再重启", () => {
    const systemd = {
      ...connected,
      cliAutostart: true,
      takeover: { ok: false as const, reason: "systemd" as const },
    };
    const commands = (install: Parameters<typeof upgradeSteps>[1]) =>
      upgradeSteps(systemd, install, "npm").steps.map((step) => step.command);
    expect(commands("npm")).toEqual([
      "npm i -g superhive",
      "hive autostart on --data-dir /Users/rd/.superhive",
      "hive restart --data-dir /Users/rd/.superhive",
    ]);
    expect(commands("pnpm")[0]).toBe("pnpm add -g superhive");
    expect(commands(undefined)[0]).toBe("npm i -g superhive");
    expect(commands("npx")[0]).toBe("npm i -g superhive");
  });

  it("运行方式：Server 报了按它，老 Server 只分 npm / 源码", () => {
    expect(installLabel("npx", "npm")).toBe("npx 临时运行");
    expect(installLabel("desktop", "npm")).toBe("桌面端自带");
    expect(installLabel(undefined, "npm")).toBe("npm 安装");
    expect(installLabel(undefined, "source")).toBe("源码运行");
    expect(installLabel(undefined, undefined)).toBeUndefined();
  });
});
