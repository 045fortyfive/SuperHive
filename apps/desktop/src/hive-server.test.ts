import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DevMarker } from "./dev-marker.js";
import {
  discover,
  displayPath,
  loopbackOrigin,
  portFree,
  serverEnv,
  startServer,
  statePathFor,
  stopServer,
  superhiveHome,
  type ServiceState,
} from "./hive-server.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function state(overrides: Partial<ServiceState> = {}): ServiceState {
  return {
    pid: 123,
    instanceId: "abc",
    healthUrl: "http://127.0.0.1:8787/health",
    publicUrl: "http://192.168.1.2:8787",
    dataDir: dir!,
    logPath: path.join(dir!, "server.log"),
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("discover", () => {
  it("connects to the Hive that hive start already runs", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    writeFileSync(
      statePathFor(dir),
      JSON.stringify(state({ healthUrl: "http://0.0.0.0:9000/health" })),
    );
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      devMarker: () => undefined,
      alive: () => true,
      health: async () => ({ status: "ok", instanceId: "abc" }),
      isPortFree: async () => true,
    });
    expect(result).toMatchObject({
      kind: "existing",
      origin: "http://127.0.0.1:9000",
      source: "state",
    });
  });

  it("drops a stale state file and starts its own", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    writeFileSync(statePathFor(dir), JSON.stringify(state()));
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      devMarker: () => undefined,
      alive: () => false,
      health: async () => undefined,
      isPortFree: async () => true,
    });
    expect(result).toEqual({ kind: "start", port: 8787 });
    expect(() => readFileSync(statePathFor(dir!))).toThrow();
  });

  it("does not trust a recorded pid whose instance id changed (pid reused)", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    writeFileSync(statePathFor(dir), JSON.stringify(state()));
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      devMarker: () => undefined,
      alive: () => true,
      health: async () => ({ status: "ok", instanceId: "someone-else" }),
      isPortFree: async (port) => port !== 8787,
    });
    // 8787 被一个「别的 Hive」占着：首选端口上的 Hive 照样直接连
    expect(result).toMatchObject({
      kind: "existing",
      origin: "http://127.0.0.1:8787",
      source: "port",
    });
  });

  it("moves to the next free port when something else holds the preferred one", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      devMarker: () => undefined,
      alive: () => false,
      health: async () => undefined,
      isPortFree: async (port) => port >= 8789,
    });
    expect(result).toEqual({ kind: "start", port: 8789 });
  });
});

/** 让一个「别的程序」在 host 上占一个随机高位端口，返回端口和关掉它的办法 */
async function occupy(host: string): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.end("not a hive\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: 0 }, () => resolve());
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("port checks with real sockets", () => {
  const opened: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((close) => close()));
  });

  it("counts a port that another program holds only on 127.0.0.1 as taken", async () => {
    // ssh -L 端口转发、只听本机的开发服务器就是这样。Mac 上 0.0.0.0 照样绑得上，只试它会误判成空着
    const other = await occupy("127.0.0.1");
    opened.push(other.close);
    await expect(portFree(other.port)).resolves.toBe(false);
  });

  it("counts a port held on 0.0.0.0 as taken", async () => {
    const other = await occupy("0.0.0.0");
    opened.push(other.close);
    await expect(portFree(other.port)).resolves.toBe(false);
  });

  it("does not skip a port that another program holds only on IPv6 ::1", async (context) => {
    // Node 里 listen("localhost") 常落在 ::1。自带的 Hive 只听 IPv4、窗口走 127.0.0.1，碰不到它，不用白白换端口
    let other: Awaited<ReturnType<typeof occupy>>;
    try {
      other = await occupy("::1");
    } catch {
      context.skip(); // 这台机器没有 IPv6 回环
      return;
    }
    opened.push(other.close);
    await expect(portFree(other.port)).resolves.toBe(true);
  });

  it("starts on the next port instead of the one held on 127.0.0.1", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    const other = await occupy("127.0.0.1");
    opened.push(other.close);
    const result = await discover({
      dataDir: dir,
      preferredPort: other.port,
      devMarker: () => undefined,
      alive: () => false,
      // 占着端口的不是 Hive
      health: async () => undefined,
    });
    expect(result.kind).toBe("start");
    expect(result.kind === "start" && result.port).toBeGreaterThan(other.port);
  });
});

describe("discover while pnpm dev owns the preferred port", () => {
  const marker = (overrides: Partial<DevMarker> = {}): DevMarker => ({
    pid: 4242,
    port: 8787,
    repo: "/Users/me/ai-hive",
    state: "restarting",
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  it("waits through the swap gap instead of taking the free port, then connects", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    let probes = 0;
    const waits: DevMarker[] = [];
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      alive: () => true,
      devMarker: () => marker(),
      // 前两次健康检查时端口还空着（旧一代停了、新一代没起来）
      health: async () => (++probes > 2 ? { status: "ok", instanceId: "dev" } : undefined),
      isPortFree: async () => true,
      devPollMs: 1,
      onDevWait: (value) => waits.push(value),
    });
    expect(result).toMatchObject({
      kind: "existing",
      origin: "http://127.0.0.1:8787",
      source: "dev",
      dev: { repo: "/Users/me/ai-hive" },
    });
    expect(waits).toHaveLength(1);
  });

  it("connects right away when the dev Hive is already up", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    const waits: DevMarker[] = [];
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      alive: () => true,
      devMarker: () => marker({ state: "ready" }),
      health: async () => ({ status: "ok", instanceId: "dev" }),
      isPortFree: async () => false,
      onDevWait: (value) => waits.push(value),
    });
    expect(result).toMatchObject({ kind: "existing", source: "dev" });
    expect(waits).toEqual([]);
  });

  it("after the wait times out, starts its own on another port and leaves the dev port alone", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    const checked: number[] = [];
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      alive: () => true,
      devMarker: () => marker({ state: "failed" }),
      health: async () => undefined,
      isPortFree: async (port) => {
        checked.push(port);
        return true;
      },
      devWaitMs: 20,
      devPollMs: 1,
    });
    expect(result).toMatchObject({
      kind: "start",
      port: 8788,
      devFallback: { port: 8787, repo: "/Users/me/ai-hive", state: "failed" },
    });
    expect(checked).not.toContain(8787);
  });

  it("stops waiting when pnpm dev quits, and may then use the port", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    let reads = 0;
    const result = await discover({
      dataDir: dir,
      preferredPort: 8787,
      alive: () => true,
      // 第二次读时 pnpm dev 已经停了、标记删了
      devMarker: () => (++reads === 1 ? marker() : undefined),
      health: async () => undefined,
      isPortFree: async () => true,
      devPollMs: 1,
    });
    expect(result).toEqual({ kind: "start", port: 8787 });
  });

  it("ignores a marker whose pnpm dev is gone or whose heartbeat stopped", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-discover-"));
    const waits: DevMarker[] = [];
    for (const [stale, alive] of [
      [marker(), () => false],
      [marker({ updatedAt: new Date(Date.now() - 60_000).toISOString() }), () => true],
    ] as const) {
      const result = await discover({
        dataDir: dir,
        preferredPort: 8787,
        alive,
        devMarker: () => stale,
        health: async () => undefined,
        isPortFree: async () => true,
        onDevWait: (value) => waits.push(value),
      });
      expect(result).toEqual({ kind: "start", port: 8787 });
    }
    expect(waits).toEqual([]);
  });
});

describe("stopServer", () => {
  it.each([false, true])("only reports and ends a stuck child (stuck=%s)", async (stuck) => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hive-stop-"));
    const statePath = statePathFor(dir);
    const replacement = state({ instanceId: "replacement" });
    writeFileSync(statePath, JSON.stringify(replacement));
    const kill = vi.fn(() => true);
    const onTimeout = vi.fn();
    await stopServer({
      state: state(),
      child: { pid: 123, kill, on: vi.fn(), stdout: null, stderr: null },
      exited: stuck ? new Promise<number>(() => {}) : Promise.resolve(0),
      statePath,
      timeoutMs: 5,
      onTimeout,
    });
    expect(kill).toHaveBeenCalledTimes(stuck ? 1 : 0);
    expect(onTimeout).toHaveBeenCalledTimes(stuck ? 1 : 0);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual(replacement);
  });
});

describe("paths and origins", () => {
  it("shows paths under the home directory with ~", () => {
    const home = path.join(path.sep, "Users", "me");
    expect(displayPath(path.join(home, ".superhive"), home)).toBe(`~${path.sep}.superhive`);
    expect(displayPath(home, home)).toBe("~");
    expect(displayPath(path.join(path.sep, "Users", "meow", "x"), home)).toBe(
      path.join(path.sep, "Users", "meow", "x"),
    );
  });

  it("uses ~/.superhive, the legacy ~/.ai-hive only when it is the one that exists", () => {
    const exists = (set: string[]) => (file: string) => set.includes(file);
    expect(superhiveHome({}, "/h", exists([]))).toBe("/h/.superhive");
    expect(superhiveHome({}, "/h", exists(["/h/.ai-hive"]))).toBe("/h/.ai-hive");
    expect(superhiveHome({}, "/h", exists(["/h/.ai-hive", "/h/.superhive"]))).toBe("/h/.superhive");
    expect(superhiveHome({ SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/x" }, "/h", exists([]))).toBe(
      "/tmp/x",
    );
  });

  it("always opens the window on loopback", () => {
    expect(loopbackOrigin("http://0.0.0.0:8787/health")).toBe("http://127.0.0.1:8787");
    expect(loopbackOrigin("http://localhost:8787/health")).toBe("http://127.0.0.1:8787");
    expect(loopbackOrigin("http://192.168.1.2:8787/health")).toBe("http://127.0.0.1:8787");
  });
});

describe("server environment", () => {
  it("defaults new agents and workspaces to the home directory, not the install directory", () => {
    const env = serverEnv(
      {
        PATH: "/usr/bin",
        ELECTRON_RUN_AS_NODE: "1",
        UNSET: undefined,
      },
      "/Users/rd",
      { HIVE_PORT: "8787" },
    );
    expect(env).toEqual({ PATH: "/usr/bin", HIVE_LAUNCH_DIR: "/Users/rd", HIVE_PORT: "8787" });
  });

  it("keeps a HIVE_LAUNCH_DIR the user set, and ignores a blank one", () => {
    expect(serverEnv({ HIVE_LAUNCH_DIR: "/srv/work" }, "/Users/rd").HIVE_LAUNCH_DIR).toBe(
      "/srv/work",
    );
    expect(serverEnv({ HIVE_LAUNCH_DIR: "  " }, "/Users/rd").HIVE_LAUNCH_DIR).toBe("/Users/rd");
  });

  it("forks the server in the home directory with HIVE_LAUNCH_DIR set", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-env-"));
    const forked: Array<{ env: Record<string, string>; cwd: string }> = [];
    await expect(
      startServer({
        fork: async (_entry, env, cwd) => {
          forked.push({ env, cwd });
          throw new Error("stop here");
        },
        serverEntry: "/app/server/index.js",
        staticDir: "/app/web",
        dataDir: dir,
        port: 1,
        env: { PATH: "/usr/bin" },
        agentCli: ["/app/SuperHive", "--superhive-cli"],
        launcher: "test",
        home: "/Users/rd",
        packaged: true,
      }),
    ).rejects.toThrow("stop here");
    expect(forked).toHaveLength(1);
    expect(forked[0]!.cwd).toBe("/Users/rd");
    expect(forked[0]!.env.HIVE_LAUNCH_DIR).toBe("/Users/rd");
    // 没传 host 时只听本机（桌面端按「允许局域网设备访问」显式传，默认开启时传 0.0.0.0）
    expect(forked[0]!.env.HIVE_HOST).toBe("127.0.0.1");
    // 安装包：匿名使用统计按桌面版算
    expect(forked[0]!.env.HIVE_DESKTOP_PACKAGED).toBe("1");
  });

  it("marks only the packaged app, so development builds count as running from source", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-env-"));
    const forked: Array<Record<string, string>> = [];
    await expect(
      startServer({
        fork: async (_entry, env) => {
          forked.push(env);
          throw new Error("stop here");
        },
        serverEntry: "/app/server/index.js",
        staticDir: "/app/web",
        dataDir: dir,
        port: 1,
        // 从安装包里的终端又起了开发版：外面带进来的也去掉
        env: { PATH: "/usr/bin", HIVE_DESKTOP_PACKAGED: "1" },
        agentCli: ["/app/SuperHive", "--superhive-cli"],
        launcher: "test",
        home: "/Users/rd",
        packaged: false,
      }),
    ).rejects.toThrow("stop here");
    expect(forked[0]).not.toHaveProperty("HIVE_DESKTOP_PACKAGED");
  });

  it("passes the 对外访问地址 setting as HIVE_PUBLIC_URL, and leaves it out when not set", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "superhive-desktop-env-"));
    const forked: Array<Record<string, string>> = [];
    const start = (publicUrl?: string) =>
      startServer({
        fork: async (_entry, env) => {
          forked.push(env);
          throw new Error("stop here");
        },
        serverEntry: "/app/server/index.js",
        staticDir: "/app/web",
        dataDir: dir!,
        port: 1,
        host: "0.0.0.0",
        publicUrl,
        env: { PATH: "/usr/bin" },
        agentCli: ["/app/SuperHive", "--superhive-cli"],
        launcher: "test",
        home: "/Users/rd",
        packaged: true,
      });
    await expect(start("https://rd-mac.tail1234.ts.net")).rejects.toThrow("stop here");
    await expect(start()).rejects.toThrow("stop here");
    expect(forked[0]!.HIVE_PUBLIC_URL).toBe("https://rd-mac.tail1234.ts.net");
    expect(forked[1]).not.toHaveProperty("HIVE_PUBLIC_URL");
    // 对外访问地址归桌面端管：Server 不读 npm 版在设置里存的 public-url.json，网页上不给第二个输入框
    expect(forked[0]!.HIVE_PUBLIC_URL_MANAGED).toBe("1");
    expect(forked[1]!.HIVE_PUBLIC_URL_MANAGED).toBe("1");
  });
});
