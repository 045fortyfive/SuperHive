import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireStartLock, readStartLock, startLockLive, startLockPath } from "./start-lock.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-start-lock-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const alive = () => true;

describe("acquireStartLock", () => {
  it("writes pid, time and who, and only removes its own lock", async () => {
    const dataDir = tempDir();
    const lock = await acquireStartLock({ dataDir, by: "hive start", pid: 4242, alive });
    expect(lock).toBeDefined();
    const owner = readStartLock(startLockPath(dataDir));
    expect(owner).toMatchObject({ pid: 4242, by: "hive start" });
    expect(Number.isFinite(Date.parse(owner!.at))).toBe(true);
    // 超时被别人接管过：放的时候不删别人的
    writeFileSync(
      startLockPath(dataDir),
      JSON.stringify({ pid: 1, at: new Date().toISOString(), by: "SuperHive Desktop" }),
    );
    lock!.release();
    expect(readStartLock(startLockPath(dataDir))).toMatchObject({ by: "SuperHive Desktop" });
  });

  it("creates the data directory first on a machine that has never run SuperHive", async () => {
    // 0.6.1 桌面版在新电脑上第一次打开：~/.superhive 还没有，拿锁时 ENOENT，起不来
    const dataDir = path.join(tempDir(), "home", ".superhive");
    const lock = await acquireStartLock({ dataDir, by: "SuperHive Desktop", pid: 7, alive });
    expect(readStartLock(startLockPath(dataDir))).toMatchObject({ pid: 7 });
    if (process.platform !== "win32") expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    lock!.release();
    expect(existsSync(startLockPath(dataDir))).toBe(false);
  });

  it("lets the second starter wait and then use the first one's Server instead of starting another", async () => {
    const dataDir = tempDir();
    const first = await acquireStartLock({ dataDir, by: "SuperHive Desktop", pid: 1, alive });
    let serverUp = false;
    const waits: unknown[] = [];
    const second = acquireStartLock({
      dataDir,
      by: "hive start",
      pid: 2,
      alive,
      pollMs: 10,
      onWait: (owner) => waits.push(owner),
      onBusy: () => serverUp,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 桌面端的 Server 起好了（server.json 健康）：hive start 不再拿锁，直接用它
    serverUp = true;
    expect(await second).toBeUndefined();
    expect(waits).toEqual([expect.objectContaining({ pid: 1, by: "SuperHive Desktop" })]);
    first!.release();
    expect(existsSync(startLockPath(dataDir))).toBe(false);
  });

  it("gets the lock once the first starter gives up without leaving a Server", async () => {
    const dataDir = tempDir();
    const first = await acquireStartLock({ dataDir, by: "SuperHive Desktop", pid: 1, alive });
    const second = acquireStartLock({ dataDir, by: "hive start", pid: 2, alive, pollMs: 10 });
    setTimeout(() => first!.release(), 40);
    const lock = await second;
    expect(readStartLock(startLockPath(dataDir))).toMatchObject({ pid: 2 });
    lock!.release();
  });

  it("takes over a lock whose owner is gone or that is too old", async () => {
    const dataDir = tempDir();
    const file = startLockPath(dataDir);
    // 写锁的进程不在了（被强杀、断电）
    writeFileSync(file, JSON.stringify({ pid: 999_999, at: new Date().toISOString(), by: "x" }));
    const lock = await acquireStartLock({
      dataDir,
      by: "hive start",
      pid: 3,
      alive: (pid) => pid !== 999_999,
      waitMs: 1_000,
    });
    expect(readStartLock(file)).toMatchObject({ pid: 3 });
    lock!.release();
    // 进程还在（pid 被复用了），但锁已经放了好几分钟
    writeFileSync(
      file,
      JSON.stringify({ pid: 4, at: new Date(Date.now() - 5 * 60_000).toISOString(), by: "x" }),
    );
    const again = await acquireStartLock({ dataDir, by: "hive start", pid: 5, alive });
    expect(readStartLock(file)).toMatchObject({ pid: 5 });
    again!.release();
  });

  it("waits briefly for a lock that was just created, then treats an empty one as stale", async () => {
    const dataDir = tempDir();
    const file = startLockPath(dataDir);
    writeFileSync(file, "");
    const now = Date.now();
    expect(startLockLive(undefined, { alive, now, mtimeMs: now - 1_000 })).toBe(true);
    expect(startLockLive(undefined, { alive, now, mtimeMs: now - 10_000 })).toBe(false);
    const old = new Date(now - 10_000);
    utimesSync(file, old, old);
    const lock = await acquireStartLock({ dataDir, by: "hive start", pid: 6, alive });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: 6 });
    lock!.release();
  });

  it("gives up after waitMs with who is holding it", async () => {
    const dataDir = tempDir();
    const first = await acquireStartLock({ dataDir, by: "SuperHive Desktop", pid: 1, alive });
    await expect(
      acquireStartLock({ dataDir, by: "hive start", pid: 2, alive, waitMs: 30, pollMs: 10 }),
    ).rejects.toThrow(/SuperHive Desktop, pid 1/);
    first!.release();
  });
});

describe("two starters at the same moment", () => {
  it("lets exactly one of them start a Server and the other use it", async () => {
    const dataDir = tempDir();
    let started = 0;
    let serverUp = false;
    const starter = async (pid: number) => {
      const lock = await acquireStartLock({
        dataDir,
        by: `starter ${pid}`,
        pid,
        alive,
        pollMs: 5,
        onBusy: () => serverUp,
      });
      if (!lock) return "reused";
      try {
        started += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        serverUp = true;
        return "started";
      } finally {
        lock.release();
      }
    };
    const results = await Promise.all([starter(1), starter(2)]);
    expect(started).toBe(1);
    expect(results.sort()).toEqual(["reused", "started"]);
  });
});
