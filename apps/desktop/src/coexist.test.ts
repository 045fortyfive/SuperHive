import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectOrStart,
  discover,
  removeStateIf,
  statePathFor,
  waitForSuccessor,
  type OwnedServer,
  type ServiceState,
} from "./hive-server.js";
import { acquireStartLock, startLockPath } from "./start-lock.js";

/**
 * CLI（hive start / restart / stop）和桌面端同时用一份 ~/.superhive 时的几种情况（rd #8909）：
 * 同时启动只起一个、hive restart 换掉桌面端起的 Server 后窗口自己连回去、hive stop 才盖出错页、启动锁失效后接管。
 */

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-coexist-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function state(dataDir: string, overrides: Partial<ServiceState> = {}): ServiceState {
  return {
    pid: 4321,
    instanceId: "cli",
    healthUrl: "http://127.0.0.1:8787/health",
    publicUrl: "http://127.0.0.1:8787",
    dataDir,
    logPath: path.join(dataDir, "server.log"),
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

/** 假的「本机」：server.json 写进去的那个 Server 健康检查就答 ok */
function fakeMachine(dataDir: string) {
  const healthy = new Set<string>();
  return {
    healthy,
    health: async (url: string) => {
      const recorded = JSON.parse(readFileSync(statePathFor(dataDir), "utf8")) as ServiceState;
      return recorded.healthUrl === url && healthy.has(recorded.instanceId)
        ? { status: "ok", instanceId: recorded.instanceId }
        : undefined;
    },
    alive: () => true,
  };
}

function ownedServer(dataDir: string, port: number, instanceId: string): OwnedServer {
  return {
    origin: `http://127.0.0.1:${port}`,
    state: state(dataDir, { instanceId, healthUrl: `http://127.0.0.1:${port}/health` }),
    child: { pid: 1, kill: () => true, on: () => undefined, stdout: null, stderr: null },
    exited: new Promise(() => undefined),
    stop: async () => undefined,
  };
}

describe("starting at the same time as hive start", () => {
  it("waits for the Server hive start is bringing up and connects to it instead of starting a second one", async () => {
    const dataDir = tempDir();
    const machine = fakeMachine(dataDir);
    // hive start 先拿到了启动锁，正在起
    const cli = await acquireStartLock({ dataDir, by: "hive start", pid: 999, alive: () => true });
    const waits: unknown[] = [];
    let started = 0;
    const desktop = connectOrStart({
      dataDir,
      preferredPort: 8787,
      by: "SuperHive Desktop",
      health: machine.health,
      alive: machine.alive,
      discover: async () => ({ kind: "start", port: 8787 }),
      start: async (port) => {
        started += 1;
        return ownedServer(dataDir, port, "desktop");
      },
      onWaitOther: (owner) => waits.push(owner),
      lockPollMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // hive start 的 Server 起好了：写 server.json、健康检查通过、放锁
    writeFileSync(statePathFor(dataDir), JSON.stringify(state(dataDir)));
    machine.healthy.add("cli");
    cli!.release();
    const result = await desktop;
    expect(started).toBe(0);
    expect(result).toMatchObject({
      kind: "existing",
      source: "state",
      origin: "http://127.0.0.1:8787",
    });
    expect(waits).toEqual([expect.objectContaining({ by: "hive start", pid: 999 })]);
  });

  it("starts on a computer that has never run SuperHive (no data directory yet)", async () => {
    // 0.6.1：数据目录要等起 Server 时才建，拿启动锁在它之前，新电脑上第一次打开就 ENOENT
    const dataDir = path.join(tempDir(), "home", ".superhive");
    const result = await connectOrStart({
      dataDir,
      preferredPort: 8787,
      by: "SuperHive Desktop",
      alive: () => true,
      discover: async () => ({ kind: "start", port: 8787 }),
      start: async (port) => ownedServer(dataDir, port, "desktop"),
    });
    expect(result).toMatchObject({ kind: "started", origin: "http://127.0.0.1:8787" });
    expect(existsSync(dataDir)).toBe(true);
    expect(existsSync(startLockPath(dataDir))).toBe(false);
  });

  it("starts its own while holding the lock, so a hive start arriving meanwhile waits", async () => {
    const dataDir = tempDir();
    let release!: () => void;
    const desktop = connectOrStart({
      dataDir,
      preferredPort: 8787,
      by: "SuperHive Desktop",
      alive: () => true,
      discover: async () => ({ kind: "start", port: 8787 }),
      start: (port) =>
        new Promise((resolve) => {
          release = () => resolve(ownedServer(dataDir, port, "desktop"));
        }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 桌面端起 Server 期间锁在它手上
    expect(JSON.parse(readFileSync(startLockPath(dataDir), "utf8"))).toMatchObject({
      by: "SuperHive Desktop",
    });
    release();
    expect(await desktop).toMatchObject({ kind: "started", origin: "http://127.0.0.1:8787" });
    // 起好就放锁
    expect(() => readFileSync(startLockPath(dataDir))).toThrow();
  });

  it("uses the Server an old hive start brought up at the same moment when its own could not start", async () => {
    const dataDir = tempDir();
    const machine = fakeMachine(dataDir);
    const result = await connectOrStart({
      dataDir,
      preferredPort: 8787,
      by: "SuperHive Desktop",
      health: machine.health,
      alive: machine.alive,
      discover: async () => ({ kind: "start", port: 8787 }),
      start: async () => {
        // 不认启动锁的旧版 hive start 抢先起好了，桌面端自己的 Server 拿不到数据目录退出了
        writeFileSync(statePathFor(dataDir), JSON.stringify(state(dataDir)));
        machine.healthy.add("cli");
        throw new Error("SuperHive Server exited early (code 1)");
      },
    });
    expect(result).toMatchObject({ kind: "existing", source: "state" });
  });

  it("takes over a start lock whose owner died without releasing it", async () => {
    const dataDir = tempDir();
    writeFileSync(
      startLockPath(dataDir),
      JSON.stringify({ pid: 999_999, at: new Date().toISOString(), by: "hive start" }),
    );
    const result = await connectOrStart({
      dataDir,
      preferredPort: 8787,
      by: "SuperHive Desktop",
      alive: (pid) => pid !== 999_999,
      discover: async () => ({ kind: "start", port: 8787 }),
      start: async (port) => ownedServer(dataDir, port, "desktop"),
      lockWaitMs: 1_000,
    });
    expect(result).toMatchObject({ kind: "started" });
  });
});

describe("server.json written by the other side", () => {
  it("waits for a Server that was recorded moments ago and is still starting, instead of deleting its record", async () => {
    const dataDir = tempDir();
    writeFileSync(statePathFor(dataDir), JSON.stringify(state(dataDir)));
    let calls = 0;
    const result = await discover({
      dataDir,
      preferredPort: 8787,
      alive: () => true,
      // 前两次还在启动（503 starting），第三次起好了
      health: async () => (++calls >= 3 ? { status: "ok", instanceId: "cli" } : undefined),
      isPortFree: async () => false,
      devMarker: () => undefined,
    });
    expect(result).toMatchObject({ kind: "existing", source: "state" });
    expect(JSON.parse(readFileSync(statePathFor(dataDir), "utf8"))).toMatchObject({
      instanceId: "cli",
    });
  });

  it("only removes its own record", () => {
    const dataDir = tempDir();
    writeFileSync(statePathFor(dataDir), JSON.stringify(state(dataDir, { instanceId: "cli" })));
    removeStateIf(statePathFor(dataDir), "desktop");
    expect(JSON.parse(readFileSync(statePathFor(dataDir), "utf8"))).toMatchObject({
      instanceId: "cli",
    });
    removeStateIf(statePathFor(dataDir), "cli");
    expect(() => readFileSync(statePathFor(dataDir))).toThrow();
  });
});

describe("after the Server the app started exits", () => {
  /** 可拨的时钟：等待循环里每睡一次就往前走 */
  function clock() {
    let time = Date.now();
    return {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
  }

  it("reconnects to the Server hive restart brought up on the same data", async () => {
    const dataDir = tempDir();
    const machine = fakeMachine(dataDir);
    const time = clock();
    // hive restart 停旧 Server 之前就拿了启动锁
    const restart = await acquireStartLock({
      dataDir,
      by: "hive restart",
      pid: 777,
      alive: () => true,
    });
    const announced: unknown[] = [];
    let polls = 0;
    const successor = await waitForSuccessor({
      dataDir,
      health: machine.health,
      alive: machine.alive,
      now: time.now,
      sleep: async (ms) => {
        // 20 秒后（超过没人在起时的 15 秒）新 Server 才起好：有人拿着锁，接着等
        if (++polls === 40) {
          writeFileSync(
            statePathFor(dataDir),
            JSON.stringify(state(dataDir, { instanceId: "new" })),
          );
          machine.healthy.add("new");
          restart!.release();
        }
        await time.sleep(ms);
      },
      onStarting: (owner) => announced.push(owner),
    });
    expect(successor).toMatchObject({ kind: "existing", origin: "http://127.0.0.1:8787" });
    expect(successor?.state?.instanceId).toBe("new");
    expect(announced).toEqual([expect.objectContaining({ by: "hive restart" })]);
  });

  it("also reconnects when an older hive restart (no start lock) brings the new one up within the grace period", async () => {
    const dataDir = tempDir();
    const machine = fakeMachine(dataDir);
    const time = clock();
    let polls = 0;
    const successor = await waitForSuccessor({
      dataDir,
      health: machine.health,
      alive: machine.alive,
      now: time.now,
      sleep: async (ms) => {
        if (++polls === 6) {
          writeFileSync(
            statePathFor(dataDir),
            JSON.stringify(state(dataDir, { instanceId: "new" })),
          );
          machine.healthy.add("new");
        }
        await time.sleep(ms);
      },
    });
    expect(successor?.state?.instanceId).toBe("new");
  });

  it("gives up after the grace period when hive stop left nothing behind", async () => {
    const dataDir = tempDir();
    const time = clock();
    const started = time.now();
    const successor = await waitForSuccessor({
      dataDir,
      alive: () => true,
      now: time.now,
      sleep: time.sleep,
    });
    expect(successor).toBeUndefined();
    expect(time.now() - started).toBeGreaterThanOrEqual(15_000);
    expect(time.now() - started).toBeLessThan(20_000);
  });

  it("does not wait on a start lock left behind by a program that is gone", async () => {
    const dataDir = tempDir();
    writeFileSync(
      startLockPath(dataDir),
      JSON.stringify({ pid: 999_999, at: new Date().toISOString(), by: "hive restart" }),
    );
    const time = clock();
    const started = time.now();
    const successor = await waitForSuccessor({
      dataDir,
      alive: (pid) => pid !== 999_999,
      now: time.now,
      sleep: time.sleep,
    });
    expect(successor).toBeUndefined();
    expect(time.now() - started).toBeLessThan(20_000);
  });

  it("does not reconnect to a Hive on another data directory", async () => {
    const dataDir = tempDir();
    const time = clock();
    // server.json 记的进程还在，但健康检查答的是别的实例（端口上换成了 pnpm dev 之类）
    writeFileSync(statePathFor(dataDir), JSON.stringify(state(dataDir, { instanceId: "gone" })));
    const successor = await waitForSuccessor({
      dataDir,
      alive: () => true,
      health: async () => ({ status: "ok", instanceId: "someone-else" }),
      now: time.now,
      sleep: time.sleep,
    });
    expect(successor).toBeUndefined();
  });
});

describe("start lock shared with the CLI", () => {
  it("is the same code as packages/superhive/src/start-lock.ts", () => {
    const here = fileURLToPath(new URL("./start-lock.ts", import.meta.url));
    const cli = fileURLToPath(
      new URL("../../../packages/superhive/src/start-lock.ts", import.meta.url),
    );
    expect(readFileSync(here, "utf8")).toBe(readFileSync(cli, "utf8"));
  });
});

describe("a Hive on the preferred port that is still starting", () => {
  it("waits for it instead of moving on to the next port", async () => {
    const dataDir = tempDir();
    let calls = 0;
    const result = await discover({
      dataDir,
      preferredPort: 8787,
      alive: () => true,
      // 端口绑上了、/health 回 starting，第三次起好
      health: async () => (++calls >= 3 ? { status: "ok" } : { status: "starting" }),
      isPortFree: async () => false,
      // 不读本机真的 pnpm dev 标记
      devMarker: () => undefined,
    });
    expect(result).toMatchObject({
      kind: "existing",
      source: "port",
      origin: "http://127.0.0.1:8787",
    });
  });
});
