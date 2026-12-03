import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundledPiVersion, compareNodeVersions, piHome, PiStatusProbe } from "./pi-config.js";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function packageRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "hive-pi-config-"));
  dirs.push(root);
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(path.join(root, "dist", "cli.js"), "");
  return root;
}

describe("built-in Pi on the server", () => {
  it("keeps Pi's data in Hive's own directory, never ~/.pi", () => {
    expect(piHome({}, "/Users/me")).toBe(path.join("/Users/me", ".superhive", "pi"));
    expect(piHome({ HIVE_PI_HOME: " /tmp/pi-test " }, "/Users/me")).toBe(
      path.resolve("/tmp/pi-test"),
    );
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
    const status = new PiStatusProbe(cli, probe);
    expect(await status.status()).toEqual({
      version: "1.8.0",
      node: "20.11.1",
      nodeGap: { required: "22.19.0", current: "20.11.1" },
    });
    await status.status();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("/Applications/SuperHive.app/node");

    const ok = new PiStatusProbe(cli, async () => "24.22.3");
    expect(await ok.status()).toEqual({ version: "1.8.0", node: "24.22.3" });
    // 跑 Agent 的就是 Server 自己这个 node：不再起进程问
    const self = vi.fn(async () => null);
    expect(
      (await new PiStatusProbe({ command: process.execPath, args: cli.args }, self).status()).node,
    ).toBe(process.versions.node);
    expect(self).not.toHaveBeenCalled();
  });

  it("compares node versions numerically", () => {
    expect(compareNodeVersions("v22.19.0", "22.19.0")).toBe(0);
    expect(compareNodeVersions("22.9.0", "22.19.0")).toBeLessThan(0);
    expect(compareNodeVersions("24.0.0", "22.19.0")).toBeGreaterThan(0);
  });
});
