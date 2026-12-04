import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adoptLegacyBeeHome,
  beeHome,
  BeeStatusProbe,
  bundledPiVersion,
  compareNodeVersions,
} from "./bee-config.js";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function packageRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "hive-bee-config-"));
  dirs.push(root);
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(path.join(root, "dist", "cli.js"), "");
  return root;
}

describe("built-in Bee on the server", () => {
  it("keeps Bee's data in Hive's own directory, never ~/.pi", () => {
    expect(beeHome({}, "/Users/me")).toBe(path.join("/Users/me", ".superhive", "bee"));
    expect(beeHome({ HIVE_BEE_HOME: " /tmp/bee-test " }, "/Users/me")).toBe(
      path.resolve("/tmp/bee-test"),
    );
  });

  it("moves the data dir from before the rename (~/.superhive/pi) once, unless overridden", () => {
    const home = mkdtempSync(path.join(tmpdir(), "hive-bee-home-"));
    dirs.push(home);
    const legacy = path.join(home, ".superhive", "pi");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(legacy, "auth.json"), '{"deepseek":{"type":"api_key","key":"k"}}');
    adoptLegacyBeeHome({ HIVE_BEE_HOME: "/elsewhere" }, home);
    expect(existsSync(legacy)).toBe(true);
    adoptLegacyBeeHome({}, home);
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(path.join(home, ".superhive", "bee", "auth.json"), "utf8")).toContain(
      "deepseek",
    );
    // 已经有新目录：不覆盖
    mkdirSync(legacy, { recursive: true });
    adoptLegacyBeeHome({}, home);
    expect(existsSync(legacy)).toBe(true);
  });

  it("reads the bundled version from dist/vendor/pi, falling back to the dev dependency", () => {
    const root = packageRoot();
    expect(bundledPiVersion(root)).toBeNull();
    const dev = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
    mkdirSync(dev, { recursive: true });
    writeFileSync(path.join(dev, "package.json"), '{ "version": "1.8.0-dev" }');
    expect(bundledPiVersion(root)).toBe("1.8.0-dev");
    mkdirSync(path.join(root, "dist", "vendor", "pi"), { recursive: true });
    writeFileSync(
      path.join(root, "dist", "vendor", "pi", "package.json"),
      '{ "version": "1.8.0" }',
    );
    expect(bundledPiVersion(root)).toBe("1.8.0");
    expect(bundledPiVersion(undefined)).toBeNull();
  });

  it("checks the Node that runs the agents (the desktop app's bundled one), once", async () => {
    const root = packageRoot();
    mkdirSync(path.join(root, "dist", "vendor", "pi"), { recursive: true });
    writeFileSync(
      path.join(root, "dist", "vendor", "pi", "package.json"),
      '{ "version": "1.8.0" }',
    );
    const cli = {
      command: "/Applications/SuperHive.app/node",
      args: [path.join(root, "dist", "cli.js")],
    };
    const probe = vi.fn(async () => "20.11.1");
    const status = new BeeStatusProbe(cli, probe);
    expect(await status.status()).toEqual({
      version: "1.8.0",
      node: "20.11.1",
      nodeGap: { required: "22.19.0", current: "20.11.1" },
    });
    await status.status();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("/Applications/SuperHive.app/node");

    const ok = new BeeStatusProbe(cli, async () => "24.22.3");
    expect(await ok.status()).toEqual({ version: "1.8.0", node: "24.22.3" });
    // 跑 Agent 的就是 Server 自己这个 node：不再起进程问
    const self = vi.fn(async () => null);
    expect(
      (await new BeeStatusProbe({ command: process.execPath, args: cli.args }, self).status()).node,
    ).toBe(process.versions.node);
    expect(self).not.toHaveBeenCalled();
  });

  it("finds the bundled pi for the desktop app, whose command has no cli entry", async () => {
    const root = packageRoot();
    mkdirSync(path.join(root, "dist", "vendor", "pi"), { recursive: true });
    writeFileSync(
      path.join(root, "dist", "vendor", "pi", "package.json"),
      '{ "version": "1.8.0" }',
    );
    const probe = vi.fn(async () => null);
    const status = new BeeStatusProbe(
      {
        command: "/Applications/SuperHive.app/Contents/MacOS/SuperHive",
        args: ["--superhive-cli"],
        packageRoot: root,
        sameNodeAsServer: true,
      },
      probe,
    );
    expect(await status.status()).toEqual({ version: "1.8.0", node: process.versions.node });
    // 不拿桌面端程序本身跑 --version（那是再起一个桌面端）
    expect(probe).not.toHaveBeenCalled();
  });

  it("compares node versions numerically", () => {
    expect(compareNodeVersions("v22.19.0", "22.19.0")).toBe(0);
    expect(compareNodeVersions("22.9.0", "22.19.0")).toBeLessThan(0);
    expect(compareNodeVersions("24.0.0", "22.19.0")).toBeGreaterThan(0);
  });
});
