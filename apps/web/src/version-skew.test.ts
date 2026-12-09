import { describe, expect, it } from "vitest";
import type { MetaResponse } from "@superhive/protocol";
import {
  desktopSkew,
  installLabel,
  serverCommand,
  skewNote,
  skewShortLabel,
  skewTone,
  takeoverBlockerText,
  takeoverLabel,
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

describe("desktopSkew", () => {
  it("网页版、不知道 Server 版本：没有偏差", () => {
    expect(desktopSkew(false, undefined, meta({ version: "0.9.1", runMode: "npm" }))).toEqual({
      kind: "none",
    });
    expect(desktopSkew(true, { kind: "owned", dataDir: "~", port: 8787 }, meta())).toEqual({
      kind: "none",
    });
  });

  it("Server 比客户端旧 / 新 / 客户端报不出版本", () => {
    const info = {
      kind: "connected" as const,
      origin: "http://127.0.0.1:8787",
      via: "state" as const,
      appVersion: "0.9.2",
      dataDir: "/Users/rd/.superhive",
    };
    expect(
      desktopSkew(true, info, meta({ version: "0.9.1", runMode: "npm", install: "npx" })),
    ).toEqual({ kind: "server-behind", server: "0.9.1", client: "0.9.2" });
    expect(
      desktopSkew(
        true,
        { ...info, appVersion: "0.9.1" },
        meta({ version: "0.9.2", runMode: "npm" }),
      ),
    ).toEqual({ kind: "client-behind", server: "0.9.2", client: "0.9.1" });
    expect(
      desktopSkew(
        true,
        { ...info, appVersion: undefined },
        meta({ version: "0.9.2", runMode: "npm" }),
      ),
    ).toEqual({ kind: "client-unknown", server: "0.9.2" });
  });
});

describe("状态栏怎么标", () => {
  const behind = { kind: "server-behind", server: "0.9.1", client: "0.9.2" } as const;
  const ahead = { kind: "client-behind", server: "0.9.2", client: "0.9.1" } as const;
  const unknown = { kind: "client-unknown", server: "0.9.2" } as const;

  it("Server 落后标黄、客户端落后不挡、客户端老到报不出版本标红", () => {
    expect(skewTone(behind)).toBe("warning");
    expect(skewTone(ahead)).toBe("info");
    expect(skewTone(unknown)).toBe("danger");
    expect(skewTone({ kind: "none" })).toBeUndefined();
    expect(skewShortLabel(behind)).toBe("Server 待更新");
    expect(skewShortLabel(ahead)).toBe("客户端待更新");
    expect(skewShortLabel(unknown)).toBe("客户端太旧");
    expect(skewShortLabel({ kind: "none" })).toBeUndefined();
  });

  it("弹层里写明两个版本和该怎么办", () => {
    expect(skewNote(behind)).toMatch(/^Server 0\.9\.1 比客户端 0\.9\.2 旧/);
    expect(skewNote(ahead)).toMatch(/^Server 比客户端新（0\.9\.2 > 0\.9\.1）/);
    expect(skewNote(unknown)).toMatch(/比这个 Server（0\.9\.2）旧/);
    expect(skewNote({ kind: "none" })).toBeUndefined();
  });

  it("不接管的原因各有一句", () => {
    for (const reason of [
      "dev",
      "no-token",
      "custom-config",
      "server-newer",
      "no-handover",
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
    const info = {
      kind: "connected" as const,
      origin: "http://127.0.0.1:8787",
      via: "state" as const,
      appVersion: "0.9.2",
      dataDir: "/Users/rd/.superhive",
    };
    expect(serverCommand(info, "npx")).toBe(
      "npx superhive@latest restart --data-dir /Users/rd/.superhive",
    );
    expect(serverCommand(info, "npm")).toBe("hive update --data-dir /Users/rd/.superhive");
    expect(serverCommand({ ...info, dataDir: undefined }, "npm")).toBe("hive update");
    expect(serverCommand(info, "desktop")).toBeUndefined();
    expect(serverCommand(info, undefined)).toBeUndefined();
  });

  it("运行方式：Server 报了按它，老 Server 只分 npm / 源码", () => {
    expect(installLabel("npx", "npm")).toBe("npx 临时运行");
    expect(installLabel("desktop", "npm")).toBe("桌面端自带");
    expect(installLabel(undefined, "npm")).toBe("npm 安装");
    expect(installLabel(undefined, "source")).toBe("源码运行");
    expect(installLabel(undefined, undefined)).toBeUndefined();
  });
});
