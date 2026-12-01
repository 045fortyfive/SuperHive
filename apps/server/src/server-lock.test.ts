import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { holdServerLock, ServerLockBusyError } from "./server-lock.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-server-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 在另一个进程里拿锁，拿到后在标准输出写 locked；exitAfterMs 后自己退出（不收尾），否则一直拿着 */
function holdInChild(dir: string, exitAfterMs?: number): Promise<ReturnType<typeof spawn>> {
  const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");
  const script = `
    const Database = require(${JSON.stringify(sqlite)});
    const db = new Database(${JSON.stringify(path.join(dir, "server.lock"))});
    db.exec("BEGIN EXCLUSIVE");
    require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "server.lock.json"))}, JSON.stringify({ pid: process.pid, startedAt: "earlier" }));
    process.stdout.write("locked\\n");
    ${exitAfterMs === undefined ? "setInterval(() => {}, 1000);" : `setTimeout(() => process.exit(0), ${exitAfterMs});`}
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`child exited early (${code})`)));
    child.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("locked")) resolve(child);
    });
  });
}

describe("holdServerLock", () => {
  it("lets only one Server use a data directory at a time", () => {
    const dir = tempDir();
    const first = holdServerLock(dir, { holder: { pid: 111, startedAt: "2026-12-01T08:00:00Z" } });
    let error: unknown;
    try {
      holdServerLock(dir, { waitMs: 50 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ServerLockBusyError);
    expect((error as ServerLockBusyError).holder).toEqual({
      pid: 111,
      startedAt: "2026-12-01T08:00:00Z",
    });
    expect((error as Error).message).toContain("pid 111");
    first.release();
    // 放开后下一个就能拿到，说明文件也跟着清掉了
    expect(existsSync(path.join(dir, "server.lock.json"))).toBe(false);
    const second = holdServerLock(dir, { waitMs: 50 });
    second.release();
  });

  it("is released by the operating system when the holder is killed", async () => {
    const dir = tempDir();
    const child = await holdInChild(dir);
    try {
      expect(() => holdServerLock(dir, { waitMs: 50 })).toThrow(ServerLockBusyError);
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      // 被强杀没机会收尾：锁照样放开，留下的说明文件不挡路
      const lock = holdServerLock(dir, { waitMs: 2_000, holder: { pid: process.pid } });
      lock.release();
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("waits for a Server that is still on its way out", async () => {
    const dir = tempDir();
    // 上一个 Server 0.3 秒后才退掉：新的在 holdServerLock 里等着，不报错
    const child = await holdInChild(dir, 300);
    try {
      const lock = holdServerLock(dir, { waitMs: 5_000 });
      lock.release();
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("holdServerLock and garbage collection", () => {
  it("keeps the lock while the returned handle is referenced", () => {
    const dir = tempDir();
    const lock = holdServerLock(dir);
    (globalThis as { gc?: () => void }).gc?.();
    expect(() => holdServerLock(dir, { waitMs: 20 })).toThrow(ServerLockBusyError);
    lock.release();
  });
});
