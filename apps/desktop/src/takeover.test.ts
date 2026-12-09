import { describe, expect, it, vi } from "vitest";
import type { ServiceState } from "./hive-server.js";
import { sameInstance, takeOver, TakeoverError, type TakeoverDeps } from "./takeover.js";

const state = (extra: Partial<ServiceState> = {}): ServiceState => ({
  pid: 4242,
  instanceId: "instance-1",
  healthUrl: "http://127.0.0.1:8787/health",
  publicUrl: "http://127.0.0.1:8787",
  dataDir: "/Users/rd/.superhive",
  logPath: "/Users/rd/.superhive/server.log",
  startedAt: "2026-12-08T15:08:00.000Z",
  startOptions: { host: "0.0.0.0", port: 8787 },
  shutdownToken: "secret",
  ...extra,
});

type Fake = { origin: string };

/** 一套能换成功的依赖；按需改一两项 */
function deps(extra: Partial<TakeoverDeps<Fake>> = {}) {
  let current: ServiceState | undefined = state();
  const alive = new Set([4242]);
  const calls: string[] = [];
  const release = vi.fn(() => calls.push("release"));
  const base: TakeoverDeps<Fake> = {
    connected: { origin: "http://127.0.0.1:8787", via: "state" },
    busy: () => false,
    readState: () => current,
    alive: (pid) => alive.has(pid),
    appVersion: "0.9.2",
    preferredPort: 8787,
    acquireLock: async () => {
      calls.push("lock");
      return { release };
    },
    stopExternal: async (old) => {
      calls.push(`stop ${old.pid}`);
      alive.delete(old.pid);
      current = undefined;
    },
    launch: async (port, host) => {
      calls.push(`launch ${host}:${port}`);
      return { origin: `http://127.0.0.1:${port}` };
    },
    begin: vi.fn(() => calls.push("begin")),
    syncLan: vi.fn((enabled: boolean) => calls.push(`lan ${enabled}`)),
    end: vi.fn(),
  };
  return {
    deps: { ...base, ...extra },
    calls,
    release,
    alive,
    setState: (next: ServiceState | undefined) => (current = next),
  };
}

async function failure(promise: Promise<unknown>): Promise<TakeoverError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TakeoverError);
  return error as TakeoverError;
}

describe("takeOver", () => {
  it("拿锁 → 请旧的交接退出 → 在原来的端口和地址上起自带的，最后放锁", async () => {
    const { deps: d, calls, release } = deps();
    const result = await takeOver(d);
    expect(result).toEqual({ server: { origin: "http://127.0.0.1:8787" }, port: 8787 });
    expect(calls).toEqual([
      "lock",
      "begin",
      "stop 4242",
      "lan true",
      "launch 0.0.0.0:8787",
      "release",
    ]);
    expect(release).toHaveBeenCalledOnce();
    expect(d.end).toHaveBeenCalledWith({ stopped: true });
  });

  it("带自定义配置（只听本机、别的端口）：拿锁之前就挡下，什么都不动", async () => {
    for (const startOptions of [
      { host: "127.0.0.1", port: 8787 },
      { host: "0.0.0.0", port: 9000 },
      // 没记端口（0）也不算默认的
      { host: "0.0.0.0", port: 0 },
    ]) {
      const { deps: d, calls, setState } = deps();
      setState(state({ startOptions }));
      expect((await failure(takeOver(d))).key).toBe("takeoverBlocked");
      expect(calls).toEqual([]);
    }
  });

  it("已经是自带的、正在换、正在开机，或窗口里连的不是别人起的：不换", async () => {
    expect((await failure(takeOver(deps({ busy: () => true }).deps))).key).toBe(
      "takeoverNotConnected",
    );
    expect((await failure(takeOver(deps({ connected: undefined }).deps))).key).toBe(
      "takeoverNotConnected",
    );
    expect((await failure(takeOver(deps({ readState: () => undefined }).deps))).key).toBe(
      "takeoverNotConnected",
    );
  });

  it("数据目录里记的不是窗口里连的那个（换过实例、换了端口、进程没了）：不关错别的", async () => {
    // via=port：窗口连的是 8788 上的，数据目录里记的是 8787 的
    const elsewhere = deps({ connected: { origin: "http://127.0.0.1:8788", via: "port" } });
    expect((await failure(takeOver(elsewhere.deps))).key).toBe("takeoverChanged");
    const gone = deps();
    gone.alive.clear();
    expect((await failure(takeOver(gone.deps))).key).toBe("takeoverChanged");
    expect(gone.calls).toEqual([]);
  });

  it("拿到锁以后再核一遍：这期间被 hive restart 换掉了就不动它，放锁", async () => {
    const t = deps();
    t.deps.acquireLock = async () => {
      t.calls.push("lock");
      // 拿锁的这一下 hive restart 已经换了一个
      t.setState(state({ instanceId: "instance-2", pid: 5151 }));
      t.alive.add(5151);
      return { release: t.release };
    };
    const error = await failure(takeOver(t.deps));
    expect(error).toMatchObject({ key: "takeoverChanged", stopped: false });
    expect(t.calls).toEqual(["lock", "begin", "release"]);
    expect(t.release).toHaveBeenCalledOnce();
    // 现在的那个不是窗口里连的那个：不让调用方接着盯（still 不带）
    expect(t.deps.end).toHaveBeenCalledWith({ stopped: false });
  });

  it("启动锁被占（终端里正在 hive restart）：什么都不动", async () => {
    const t = deps({ acquireLock: async () => undefined });
    const error = await failure(takeOver(t.deps));
    expect(error).toMatchObject({ key: "takeoverBusy", stopped: false });
    expect(t.deps.begin).not.toHaveBeenCalled();
    expect(t.deps.end).not.toHaveBeenCalled();
  });

  it("请它退出了但没等到进程结束：没换，放锁，接着盯旧的那个", async () => {
    const t = deps({
      stopExternal: async () => {
        throw new Error("did not exit");
      },
    });
    const error = await failure(takeOver(t.deps));
    expect(error).toMatchObject({ key: "takeoverNoExit", stopped: false, params: { pid: "4242" } });
    expect(t.release).toHaveBeenCalledOnce();
    expect(t.deps.end).toHaveBeenCalledWith({ stopped: false, still: state() });
  });

  it("旧的已经交接退出、自带的没起来：报 stopped，调用方盖出错画面（重试会起自带的）", async () => {
    const t = deps({
      launch: async () => {
        throw new Error("EADDRINUSE");
      },
    });
    const error = await failure(takeOver(t.deps));
    expect(error).toMatchObject({
      key: "takeoverLaunchFailed",
      stopped: true,
      params: { reason: "EADDRINUSE" },
    });
    expect(t.release).toHaveBeenCalledOnce();
    expect(t.deps.end).toHaveBeenCalledWith({ stopped: true });
  });
});

describe("sameInstance", () => {
  it("实例号、地址、进程都对得上才算", () => {
    const alive = (pid: number) => pid === 4242;
    const origin = "http://127.0.0.1:8787";
    expect(sameInstance(state(), origin, state(), alive)).toBe(true);
    // 0.0.0.0 记的 healthUrl 按回环地址比
    expect(
      sameInstance(state(), origin, state({ healthUrl: "http://0.0.0.0:8787/health" }), alive),
    ).toBe(true);
    expect(sameInstance(state(), origin, state({ instanceId: "x" }), alive)).toBe(false);
    expect(sameInstance(state(), "http://127.0.0.1:8788", state(), alive)).toBe(false);
    expect(sameInstance(state(), origin, state({ pid: 1 }), alive)).toBe(false);
    expect(sameInstance(state(), origin, undefined, alive)).toBe(false);
  });
});
