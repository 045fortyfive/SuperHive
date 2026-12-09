import { describe, expect, it } from "vitest";
import {
  compareVersionStrings,
  parseVersion,
  serverUpgradeCommand,
  shellQuote,
  versionSkew,
} from "./install-kind.js";

describe("serverUpgradeCommand", () => {
  it("每种安装方式给自己的升级入口，带数据目录时加上 --data-dir", () => {
    expect(serverUpgradeCommand("npx", { dataDir: "/Users/rd/.superhive" })).toBe(
      "npx superhive@latest restart --data-dir /Users/rd/.superhive",
    );
    expect(serverUpgradeCommand("npm", { dataDir: "/Users/rd/.superhive" })).toBe(
      "hive update --data-dir /Users/rd/.superhive",
    );
    expect(serverUpgradeCommand("pnpm")).toBe("hive update");
    expect(serverUpgradeCommand("source")).toBe("git pull && pnpm build");
    // 桌面端自带的由桌面端自己管；老 Server 没说安装方式
    expect(serverUpgradeCommand("desktop")).toBeUndefined();
    expect(serverUpgradeCommand(undefined)).toBeUndefined();
  });

  it("路径里有空格、引号时加引号；Windows 路径按 cmd 的写法", () => {
    expect(serverUpgradeCommand("npx", { dataDir: "/Users/a b/.superhive" })).toBe(
      "npx superhive@latest restart --data-dir '/Users/a b/.superhive'",
    );
    expect(serverUpgradeCommand("npm", { dataDir: "C:\\Users\\rd\\.superhive" })).toBe(
      "hive update --data-dir C:\\Users\\rd\\.superhive",
    );
    // 网页里没有 process.platform：按路径样子认 Windows 路径
    expect(serverUpgradeCommand("npm", { dataDir: "C:\\Users\\a b\\.superhive" })).toBe(
      'hive update --data-dir "C:\\Users\\a b\\.superhive"',
    );
    expect(shellQuote("it's", "darwin")).toBe("'it'\\''s'");
  });

  it("没有数据目录就不带 --data-dir；空白也当没有", () => {
    expect(serverUpgradeCommand("npx", { dataDir: "  " })).toBe("npx superhive@latest restart");
    expect(serverUpgradeCommand("npx", { dataDir: undefined })).toBe(
      "npx superhive@latest restart",
    );
  });
});

describe("versionSkew", () => {
  const server = "0.9.1";
  const client = "0.9.2";

  it("网页版（没有桌面端）、任一边不知道版本：不算偏差", () => {
    expect(versionSkew({ desktop: false, appVersion: client, serverVersion: server })).toEqual({
      kind: "none",
    });
    expect(versionSkew({ desktop: true, appVersion: client, serverVersion: undefined })).toEqual({
      kind: "none",
    });
    expect(versionSkew({ desktop: true, appVersion: client, serverVersion: "dev" })).toEqual({
      kind: "none",
    });
  });

  it("Server 比客户端旧", () => {
    expect(versionSkew({ desktop: true, appVersion: client, serverVersion: server })).toEqual({
      kind: "server-behind",
      server,
      client,
    });
    // 0.9.10 比 0.9.9 新，不按字符串比
    expect(versionSkew({ desktop: true, appVersion: "0.9.10", serverVersion: "0.9.9" }).kind).toBe(
      "server-behind",
    );
  });

  it("Server 比客户端新：放行，提示更新客户端", () => {
    expect(versionSkew({ desktop: true, appVersion: server, serverVersion: client })).toEqual({
      kind: "client-behind",
      server: client,
      client: server,
    });
    expect(versionSkew({ desktop: true, appVersion: "0.9.2", serverVersion: "0.9.2" })).toEqual({
      kind: "none",
    });
  });

  it("桌面端报不出版本：一定比这个 Server 旧，挡", () => {
    expect(versionSkew({ desktop: true, appVersion: undefined, serverVersion: server })).toEqual({
      kind: "client-unknown",
      server,
    });
  });

  it("版本号只认 x.y.z，预发布后缀留着比", () => {
    expect(parseVersion("1.2.3")).toBe("1.2.3");
    expect(parseVersion("v1.2.3-beta.1")).toBe("1.2.3-beta.1");
    expect(parseVersion("0.9")).toBeUndefined();
    expect(parseVersion("latest")).toBeUndefined();
    expect(compareVersionStrings("0.9.2", "0.9.10")).toBeLessThan(0);
    expect(compareVersionStrings("0.9.2", "dev")).toBeUndefined();
    // 预发布版比同号正式版旧，和桌面端的 compareVersions 口径一致
    expect(compareVersionStrings("0.9.2-beta.1", "0.9.2")).toBeLessThan(0);
    expect(compareVersionStrings("0.9.2", "0.9.2-beta.1")).toBeGreaterThan(0);
    // 落到偏差上：装了 beta 版客户端的人会被提示客户端待更新
    expect(
      versionSkew({ desktop: true, appVersion: "0.9.2-beta.1", serverVersion: "0.9.2" }).kind,
    ).toBe("client-behind");
  });
});
