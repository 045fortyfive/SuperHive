import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { devMarkerDir, devMarkerFor, type DevMarker } from "./dev-marker.js";
import { guardDevPort } from "./service.js";

let home: string | undefined;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

const marker = (overrides: Partial<DevMarker> = {}): DevMarker => ({
  pid: 4242,
  port: 8787,
  repo: "/Users/me/ai-hive",
  state: "restarting",
  updatedAt: new Date().toISOString(),
  ...overrides,
});

const base = {
  port: 8787,
  healthUrl: "http://127.0.0.1:8787/health",
  dataDir: "/Users/me/.superhive",
  alive: () => true,
  pollMs: 1,
};

describe("hive start next to pnpm dev", () => {
  it("does nothing when no pnpm dev owns the port", async () => {
    const lines: string[] = [];
    await expect(
      guardDevPort({
        ...base,
        read: () => undefined,
        probe: async () => false,
        log: (line) => lines.push(line),
      }),
    ).resolves.toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("waits through the swap gap, then refuses to start a second Hive on the dev port", async () => {
    let probes = 0;
    const lines: string[] = [];
    await expect(
      guardDevPort({
        ...base,
        read: () => marker(),
        probe: async () => ++probes > 2,
        log: (line) => lines.push(line),
      }),
    ).rejects.toThrow(
      /端口 8787 上是开发版 Hive（pnpm dev，pid 4242，\/Users\/me\/ai-hive）.*--port/,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("正在重启");
  });

  it("does not take the port when the dev Hive never comes up", async () => {
    await expect(
      guardDevPort({
        ...base,
        read: () => marker({ state: "failed" }),
        probe: async () => false,
        log: () => undefined,
        timeoutMs: 10,
      }),
    ).rejects.toThrow(/没起来（状态：failed）。不会占它的端口/);
  });

  it("goes on when pnpm dev stops while waiting, or its marker is stale", async () => {
    let reads = 0;
    const lines: string[] = [];
    await guardDevPort({
      ...base,
      read: () => (++reads === 1 ? marker() : undefined),
      probe: async () => false,
      log: (line) => lines.push(line),
    });
    expect(lines.at(-1)).toContain("已经停了");
    await guardDevPort({
      ...base,
      read: () => marker({ updatedAt: new Date(Date.now() - 60_000).toISOString() }),
      probe: async () => true,
      log: (line) => lines.push(line),
    });
    await guardDevPort({
      ...base,
      alive: () => false,
      read: () => marker(),
      probe: async () => true,
    });
  });

  it("reads the marker the dev supervisor writes", () => {
    home = mkdtempSync(path.join(os.tmpdir(), "hive-dev-marker-"));
    const dir = devMarkerDir(home);
    expect(dir).toBe(path.join(home, ".superhive", "dev-supervisors"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "8787.json"), JSON.stringify(marker()));
    expect(devMarkerFor(8787, home)).toMatchObject({ pid: 4242, port: 8787 });
    expect(devMarkerFor(8788, home)).toBeUndefined();
  });
});
