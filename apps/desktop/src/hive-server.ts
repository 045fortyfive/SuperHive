import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { devMarkerFor, waitForDevHive, type DevMarker } from "./dev-marker.js";
import {
  acquireStartLock,
  readStartLock,
  startLockLive,
  startLockPath,
  type StartLockOwner,
} from "./start-lock.js";

/**
 * 本机 Hive 的发现与启动，和 `hive start` 共用 ~/.superhive/server.json：
 * - 已经有 hive start（或另一个桌面端）起的 Server 在跑：直接连上去，不再起一个抢端口；
 * - 否则由桌面端起一个，写同样格式的 server.json，`hive stop` / `hive start` 都认得它。
 */

export type ServiceState = {
  pid: number;
  instanceId: string;
  healthUrl: string;
  publicUrl: string;
  dataDir: string;
  logPath: string;
  startedAt: string;
  startOptions?: { host: string; port: number; publicUrl?: string; localAgents?: false };
  shutdownToken?: string;
  /** 桌面端写入：这个 Server 由哪个程序起的 */
  launcher?: string;
};

/**
 * 数据目录：和 CLI 一样默认 ~/.superhive；改名前的 ~/.ai-hive 还在而新目录没有时沿用旧目录
 * （迁移交给 CLI 做，桌面端不搬用户数据）。SUPERHIVE_DESKTOP_DATA_DIR 给测试和高级用户指定别的目录。
 */
export function superhiveHome(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  exists: (file: string) => boolean = existsSync,
): string {
  if (env.SUPERHIVE_DESKTOP_DATA_DIR) return path.resolve(env.SUPERHIVE_DESKTOP_DATA_DIR);
  const current = path.join(home, ".superhive");
  const legacy = path.join(home, ".ai-hive");
  return !exists(current) && exists(legacy) ? legacy : current;
}

export function statePathFor(dataDir: string): string {
  return path.join(dataDir, "server.json");
}

export function readState(statePath: string): ServiceState | undefined {
  try {
    const value = JSON.parse(readFileSync(statePath, "utf8")) as Partial<ServiceState>;
    if (
      typeof value.pid !== "number" ||
      typeof value.instanceId !== "string" ||
      typeof value.healthUrl !== "string" ||
      typeof value.publicUrl !== "string"
    ) {
      return undefined;
    }
    return value as ServiceState;
  } catch {
    return undefined;
  }
}

export function writeState(statePath: string, state: ServiceState): void {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/**
 * 只删这个实例的 server.json：hive start / hive restart 可能刚写了它们自己的，不能顺手删掉，
 * 否则 hive stop、下次启动都找不到正在运行的那个
 */
export function removeStateIf(statePath: string, instanceId: string): void {
  const current = readState(statePath);
  if (!current || current.instanceId === instanceId) rmSync(statePath, { force: true });
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Health = { status?: string; instanceId?: string };

export async function readHealth(url: string, timeoutMs = 1_000): Promise<Health | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    // 端口绑上了、还在启动的 Server 回 503 {status: "starting"}
    if (!response.ok && response.status !== 503) return undefined;
    const payload = (await response.json()) as Health;
    return response.ok || payload.status === "starting" ? payload : undefined;
  } catch {
    return undefined;
  }
}

/** 给人看的路径：主目录下的写成 ~/…（状态栏里显示数据目录） */
export function displayPath(file: string, home = os.homedir()): string {
  if (!home) return file;
  if (file === home) return "~";
  const prefix = home.endsWith(path.sep) ? home : `${home}${path.sep}`;
  return file.startsWith(prefix) ? `~${path.sep}${file.slice(prefix.length)}` : file;
}

/** 窗口要打开的地址：一律用回环地址（在本机打开才是房主身份，也只把终端交给回环页面） */
export function loopbackOrigin(healthUrl: string): string {
  const url = new URL(healthUrl);
  const host = ["0.0.0.0", "localhost", "[::]"].includes(url.hostname) ? "127.0.0.1" : url.hostname;
  if (host !== "127.0.0.1" && host !== "[::1]") return `http://127.0.0.1:${url.port || "80"}`;
  return `http://${host}:${url.port || "80"}`;
}

/** 在 host:port 上试着监听一下，能监听就马上关掉 */
function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * 自带的 Hive 会听的地址：允许局域网访问时 0.0.0.0，关着时 127.0.0.1（见 lan-access.ts）；窗口和健康检查都走 127.0.0.1。
 * 不试 IPv6 的 ::1：自带的 Hive 只听 IPv4，别的程序只占了 ::1（Node 里 listen("localhost") 常落在这）碍不着它，不白白换端口
 */
const OWN_HOSTS = ["0.0.0.0", "127.0.0.1"] as const;

/**
 * 端口能不能用：两个地址挨个试，都能监听才算空着。只试 0.0.0.0 不够：Mac 上别的程序只占了 127.0.0.1:端口
 * （ssh -L 端口转发、只听本机的开发服务器）时，0.0.0.0 照样绑得上，可窗口和健康检查连到的是那个程序
 */
export async function portFree(
  port: number,
  hosts: readonly string[] = OWN_HOSTS,
): Promise<boolean> {
  for (const host of hosts) if (!(await canListen(port, host))) return false;
  return true;
}

/** 等开发版 Hive（pnpm dev）没等到：桌面端换个端口自己起，不占它的端口 */
export type DevFallback = {
  /** 开发版的端口（自己起的 Server 不会用它） */
  port: number;
  repo?: string;
  state?: string;
  waitedMs: number;
};

export type Discovery =
  | {
      kind: "existing";
      origin: string;
      state?: ServiceState;
      /** state：server.json 记的；dev：端口归 pnpm dev 管（看到了标记）；port：首选端口上本来就有一个 */
      source: "state" | "port" | "dev";
      dev?: DevMarker;
    }
  | { kind: "start"; port: number; devFallback?: DevFallback };

/**
 * 决定连哪个 Hive：
 * 1. server.json 记录的进程还在、健康检查的 instanceId 对得上 → 连它；
 * 2. 记录过期就清掉；
 * 3. 首选端口归仓库里的 pnpm dev 管（dev-supervisor 留了标记）→ 等它的 Hive 起来再连，最多 60 秒。
 *    换代时端口会空几秒，这时候自己起一个会把端口占走，开发版新一代就起不来了（rd #8876）；
 *    等不到也不用它的端口，往后找一个空端口自己起；
 * 4. 首选端口上已经是一个 Hive（比如没留标记的老版本 pnpm dev 起的）→ 也直接连；
 * 5. 首选端口被别的程序占了 → 往后找一个空端口自己起。
 */
export async function discover(options: {
  dataDir: string;
  preferredPort: number;
  health?: typeof readHealth;
  isPortFree?: (port: number) => Promise<boolean>;
  alive?: (pid: number) => boolean;
  maxTries?: number;
  /** 读首选端口的 pnpm dev 标记（测试用；默认读 ~/.superhive/dev-supervisors） */
  devMarker?: (port: number) => DevMarker | undefined;
  devWaitMs?: number;
  devPollMs?: number;
  /** 真要等开发版 Hive 时调一次：加载画面改成「开发版 Hive 正在重启」 */
  onDevWait?: (marker: DevMarker) => void;
  /** server.json 里的 Server 刚起、还没通过健康检查时最多等多久（默认 15 秒） */
  startingWaitMs?: number;
}): Promise<Discovery> {
  const health = options.health ?? readHealth;
  const free = options.isPortFree ?? ((port: number) => portFree(port));
  const alive = options.alive ?? processExists;
  const statePath = statePathFor(options.dataDir);
  const state = readState(statePath);
  if (state) {
    const running = await recordedServer(state, {
      health,
      alive,
      ...(options.startingWaitMs !== undefined ? { startingWaitMs: options.startingWaitMs } : {}),
    });
    if (running) return running;
    removeStateIf(statePath, state.instanceId);
  }
  const preferredOrigin = `http://127.0.0.1:${options.preferredPort}`;
  const readDev = options.devMarker ?? ((port: number) => devMarkerFor(port));
  const dev = await waitForDevHive({
    read: () => readDev(options.preferredPort),
    probe: async () => (await health(`${preferredOrigin}/health`))?.status === "ok",
    alive,
    ...(options.devWaitMs !== undefined ? { timeoutMs: options.devWaitMs } : {}),
    ...(options.devPollMs !== undefined ? { pollMs: options.devPollMs } : {}),
    ...(options.onDevWait ? { onWait: options.onDevWait } : {}),
  });
  if (dev.kind === "ready")
    return { kind: "existing", origin: preferredOrigin, source: "dev", dev: dev.marker };
  const devFallback: DevFallback | undefined =
    dev.kind === "timeout"
      ? {
          port: options.preferredPort,
          waitedMs: dev.waitedMs,
          ...(dev.marker.repo ? { repo: dev.marker.repo } : {}),
          ...(dev.marker.state ? { state: dev.marker.state } : {}),
        }
      : undefined;
  const tries = options.maxTries ?? 20;
  for (let offset = devFallback ? 1 : 0; offset < tries; offset += 1) {
    const port = options.preferredPort + offset;
    if (port > 65_535) break;
    if (await free(port)) return { kind: "start", port, ...(devFallback ? { devFallback } : {}) };
    // 只有首选端口上的 Hive 才直接连：别的端口上的可能是另一份数据目录
    if (offset === 0) {
      const url = `${preferredOrigin}/health`;
      let payload = await health(url);
      // 端口上的 Hive 刚绑上端口、还在启动：等它起好再连，不去下一个端口另起一个
      const deadline = Date.now() + (options.startingWaitMs ?? 15_000);
      while (payload?.status === "starting" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        payload = await health(url);
      }
      if (payload?.status === "ok") {
        return { kind: "existing", origin: preferredOrigin, source: "port" };
      }
    }
  }
  throw new Error(`No free port found from ${options.preferredPort}`);
}

/** server.json 刚写下、Server 还在启动的这段时间内，不把它当过期的 */
const STARTING_GRACE_MS = 60_000;

/**
 * server.json 记的 Server 在不在：健康检查对得上就连它。进程在、刚起不到一分钟、健康检查还没通过
 * （端口没开或回 starting）的，多半正在启动（不认启动锁的旧版 hive start 恰好同时起的），等它一会儿再定
 */
async function recordedServer(
  state: ServiceState,
  options: {
    health: typeof readHealth;
    alive: (pid: number) => boolean;
    startingWaitMs?: number;
    now?: () => number;
  },
): Promise<Extract<Discovery, { kind: "existing" }> | undefined> {
  const now = options.now ?? Date.now;
  const found = {
    kind: "existing",
    origin: loopbackOrigin(state.healthUrl),
    state,
    source: "state",
  } as const;
  if (!options.alive(state.pid)) return undefined;
  let payload = await options.health(state.healthUrl);
  if (payload?.status === "ok") return payload.instanceId === state.instanceId ? found : undefined;
  const age = now() - Date.parse(state.startedAt);
  if (!(age >= 0 && age < STARTING_GRACE_MS)) return undefined;
  const deadline = now() + (options.startingWaitMs ?? 15_000);
  while (now() < deadline && options.alive(state.pid)) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    payload = await options.health(state.healthUrl);
    if (payload?.status === "ok")
      return payload.instanceId === state.instanceId ? found : undefined;
  }
  return undefined;
}

/** 这份数据目录上现在有没有健康的 Hive（只认 server.json 记的，别的端口上的可能是另一份数据） */
export async function runningServer(options: {
  dataDir: string;
  health?: typeof readHealth;
  alive?: (pid: number) => boolean;
}): Promise<Extract<Discovery, { kind: "existing" }> | undefined> {
  const state = readState(statePathFor(options.dataDir));
  if (!state) return undefined;
  const alive = options.alive ?? processExists;
  if (!alive(state.pid)) return undefined;
  const payload = await (options.health ?? readHealth)(state.healthUrl);
  return payload?.status === "ok" && payload.instanceId === state.instanceId
    ? { kind: "existing", origin: loopbackOrigin(state.healthUrl), state, source: "state" }
    : undefined;
}

/** 有没有别的程序正拿着启动锁在起 Server（hive restart 停旧的之前就拿了） */
export function startingElsewhere(
  dataDir: string,
  options: { alive?: (pid: number) => boolean; now?: number } = {},
): StartLockOwner | undefined {
  const owner = readStartLock(startLockPath(dataDir));
  if (!owner) return undefined;
  return startLockLive(owner, {
    alive: options.alive ?? processExists,
    now: options.now ?? Date.now(),
  })
    ? owner
    : undefined;
}

export type Connected =
  | Extract<Discovery, { kind: "existing" }>
  | {
      kind: "started";
      origin: string;
      port: number;
      server: OwnedServer;
      /** 等开发版 Hive 没等到、改用自带的（见 discover） */
      devFallback?: DevFallback;
    };

/**
 * 连上本机 Hive，没有就起一个。起之前拿启动锁（和 hive start 共用 <数据目录>/start.lock）：
 * 两边同时启动时，后到的一方等前一个起好、按 server.json 连上它，不再另起一个用同一份数据。
 */
export async function connectOrStart(options: {
  dataDir: string;
  preferredPort: number;
  /** 写进启动锁：等的一方能说出在等谁 */
  by: string;
  start: (port: number) => Promise<OwnedServer>;
  discover?: (dataDir: string, preferredPort: number) => Promise<Discovery>;
  health?: typeof readHealth;
  alive?: (pid: number) => boolean;
  /** 第一次发现别人在起 Server 时调一次（加载画面写「正在等…」） */
  onWaitOther?: (owner: StartLockOwner | undefined) => void;
  /** 端口归 pnpm dev 管、要等它时调一次（见 discover） */
  onDevWait?: (marker: DevMarker) => void;
  /** 真要自己起之前调一次（加载画面写「正在启动」）；没等到开发版时带上 devFallback */
  onStarting?: (devFallback?: DevFallback) => void;
  lockWaitMs?: number;
  lockPollMs?: number;
}): Promise<Connected> {
  const find =
    options.discover ??
    ((dataDir: string, preferredPort: number) =>
      discover({
        dataDir,
        preferredPort,
        ...(options.health ? { health: options.health } : {}),
        ...(options.alive ? { alive: options.alive } : {}),
        ...(options.onDevWait ? { onDevWait: options.onDevWait } : {}),
      }));
  const running = () =>
    runningServer({
      dataDir: options.dataDir,
      ...(options.health ? { health: options.health } : {}),
      ...(options.alive ? { alive: options.alive } : {}),
    });
  const first = await find(options.dataDir, options.preferredPort);
  if (first.kind === "existing") return first;
  let other: Extract<Discovery, { kind: "existing" }> | undefined;
  const lock = await acquireStartLock({
    dataDir: options.dataDir,
    by: options.by,
    alive: options.alive ?? processExists,
    onBusy: async () => Boolean((other = await running())),
    ...(options.onWaitOther ? { onWait: options.onWaitOther } : {}),
    ...(options.lockWaitMs !== undefined ? { waitMs: options.lockWaitMs } : {}),
    ...(options.lockPollMs !== undefined ? { pollMs: options.lockPollMs } : {}),
  });
  if (!lock) return other!;
  try {
    // 拿到锁时再看一遍 server.json：等锁期间别人可能已经起好了。不再整个 discover 一遍：
    // 那样要是刚等过开发版没等到，又得白等一次
    const existing = await running();
    if (existing) return existing;
    options.onStarting?.(first.devFallback);
    try {
      const server = await options.start(first.port);
      return {
        kind: "started",
        origin: server.origin,
        port: first.port,
        server,
        ...(first.devFallback ? { devFallback: first.devFallback } : {}),
      };
    } catch (error) {
      // 没起来是因为这份数据已经有别的 Server 在用（不认启动锁的旧版 hive start 恰好同时起了一个）：用它
      const existing = await running();
      if (existing) return existing;
      throw error;
    }
  } finally {
    lock.release();
  }
}

/**
 * 自己起的 Server 意外退出后，看是不是被换掉了：终端里 hive restart / hive update 会停掉它、用同一份数据再起一个。
 * - 这份数据目录上又有健康的 Hive（server.json 记的）→ 返回它，窗口自己连回去；
 * - 有人拿着启动锁（hive restart 停旧的之前就拿了）→ 接着等，最多等到锁失效；
 * - 没人在起、graceMs 内也没等到 → undefined（被 hive stop 停了、或者崩溃了）。
 */
export async function waitForSuccessor(options: {
  dataDir: string;
  graceMs?: number;
  /** 有人拿着启动锁时最多等这么久 */
  maxMs?: number;
  pollMs?: number;
  health?: typeof readHealth;
  alive?: (pid: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 有人在起的时候调一次 */
  onStarting?: (owner: StartLockOwner) => void;
}): Promise<Extract<Discovery, { kind: "existing" }> | undefined> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  const graceEnd = started + (options.graceMs ?? SUCCESSOR_GRACE_MS);
  const maxEnd = started + (options.maxMs ?? SUCCESSOR_MAX_MS);
  let announced = false;
  for (;;) {
    const found = await runningServer({
      dataDir: options.dataDir,
      ...(options.health ? { health: options.health } : {}),
      ...(options.alive ? { alive: options.alive } : {}),
    });
    if (found) return found;
    const owner = startingElsewhere(options.dataDir, {
      ...(options.alive ? { alive: options.alive } : {}),
      now: now(),
    });
    if (owner && !announced) {
      announced = true;
      options.onStarting?.(owner);
    }
    const end = owner ? maxEnd : graceEnd;
    if (now() >= end) return undefined;
    await sleep(options.pollMs ?? 500);
  }
}

/** 自己起的 Server 退出后，没人在起新的也再等这么久：老版本的 hive restart 不拿启动锁，停旧的、起新的之间有几秒空档 */
export const SUCCESSOR_GRACE_MS = 15_000;
/** 有人拿着启动锁在起新的：最多等这么久（锁一分钟失效，加上等健康检查） */
export const SUCCESSOR_MAX_MS = 90_000;

export type ServerChild = {
  pid: number | undefined;
  kill(): boolean;
  on(event: "exit", listener: (code: number) => void): unknown;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
};

/** 拉起 Server 进程；等进程真正起来（拿到 pid）再返回 */
/** cwd：Server 进程的工作目录，桌面端统一用主目录（见 serverEnv） */
export type ForkServer = (
  entry: string,
  env: Record<string, string>,
  cwd: string,
) => Promise<ServerChild>;

export type OwnedServer = {
  origin: string;
  state: ServiceState;
  child: ServerChild;
  exited: Promise<number>;
  /** handover：换代重启，本机 Agent 交给下一个 Server 接管，不下线 */
  stop(options?: { handover?: boolean; onTimeout?: () => void }): Promise<void>;
};

/**
 * 桌面端起 Server 用的环境变量：继承当前环境（去掉 ELECTRON_*），再盖上 overrides。
 * HIVE_LAUNCH_DIR 是新建 Agent、选目录时的默认工作目录；不设的话 Server 拿 process.cwd()，
 * 而桌面端的 cwd 是安装目录（Windows：%LOCALAPPDATA%\SuperHive\app-<版本>，升级后会被删掉）
 * 或 /（Mac 上双击打开 .app），都不能当工作目录，所以统一设成主目录。
 * 用户自己在环境里设了 HIVE_LAUNCH_DIR 时尊重它。
 */
export function serverEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !key.startsWith("ELECTRON_")) env[key] = value;
  }
  env.HIVE_LAUNCH_DIR = base.HIVE_LAUNCH_DIR?.trim() || home;
  return Object.assign(env, overrides);
}

/** 起桌面端自己的 Server（utilityProcess），等健康检查通过 */
export async function startServer(options: {
  fork: ForkServer;
  serverEntry: string;
  staticDir: string;
  dataDir: string;
  port: number;
  host?: string;
  /** 设置里的「对外访问地址」，同 hive start --public-url（HIVE_PUBLIC_URL） */
  publicUrl?: string | undefined;
  env: NodeJS.ProcessEnv;
  agentCli: string[];
  launcher: string;
  /** 用户主目录：Server 的 cwd 和新建 Agent、房间工作区的默认目录 */
  home: string;
  /**
   * 是不是安装包（app.isPackaged）。是的话带上 HIVE_DESKTOP_PACKAGED=1，匿名使用统计按桌面版算、
   * 用内置上报地址；没打包的（开发时 pnpm dev、冒烟测试）按源码运行算，默认不上报。
   */
  packaged: boolean;
  readyTimeoutMs?: number;
}): Promise<OwnedServer> {
  const dataDir = options.dataDir;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // 没传时只听本机；桌面端按「允许局域网设备访问」显式传（默认开启，见 lan-access.ts）
  const host = options.host ?? "127.0.0.1";
  const instanceId = randomUUID();
  const shutdownToken = randomUUID();
  const healthUrl = `http://127.0.0.1:${options.port}/health`;
  const logPath = path.join(dataDir, "server.log");
  const env = serverEnv(options.env, options.home, {
    HIVE_HOST: host,
    HIVE_PORT: String(options.port),
    HIVE_DATABASE: path.join(dataDir, "hive.sqlite"),
    HIVE_STATIC_DIR: options.staticDir,
    HIVE_INSTANCE_ID: instanceId,
    HIVE_SHUTDOWN_TOKEN: shutdownToken,
    HIVE_LOCAL_AGENT_CLI: JSON.stringify(options.agentCli),
    // 已经是桌面端拉起的，不要再有别的程序替它开浏览器
    HIVE_NO_OPEN: "1",
    ...(options.publicUrl ? { HIVE_PUBLIC_URL: options.publicUrl } : {}),
    // 对外访问地址由桌面端自己的设置管：Server 不读也不写数据目录里的 public-url.json（npm 版在设置里填的），
    // 网页上也不再给一个输入框
    HIVE_PUBLIC_URL_MANAGED: "1",
    ...(options.packaged ? { HIVE_DESKTOP_PACKAGED: "1" } : {}),
  });
  // 没打包时也不能从外面继承（比如从安装包里的 Agent 终端又起了一个开发版桌面端）
  if (!options.packaged) delete env.HIVE_DESKTOP_PACKAGED;

  const child = await options.fork(options.serverEntry, env, options.home);
  const logFd = openSync(logPath, "a", 0o600);
  const write = (chunk: Buffer | string) => {
    try {
      writeSync(logFd, typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    } catch {
      /* 日志写不进去不影响运行 */
    }
  };
  child.stdout?.on("data", write);
  child.stderr?.on("data", write);
  const exited = new Promise<number>((resolve) => {
    child.on("exit", (code) => {
      try {
        closeSync(logFd);
      } catch {
        /* 已关闭 */
      }
      resolve(code);
    });
  });

  const state: ServiceState = {
    pid: child.pid ?? -1,
    instanceId,
    healthUrl,
    publicUrl: `http://127.0.0.1:${options.port}`,
    dataDir,
    logPath,
    startedAt: new Date().toISOString(),
    startOptions: {
      host,
      port: options.port,
      ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
    },
    shutdownToken,
    launcher: options.launcher,
  };
  const statePath = statePathFor(dataDir);
  if (child.pid) writeState(statePath, state);

  const deadline = Date.now() + (options.readyTimeoutMs ?? 30_000);
  let exitCode: number | undefined;
  void exited.then((code) => {
    exitCode = code;
  });
  while (Date.now() < deadline) {
    if (exitCode !== undefined) break;
    const payload = await readHealth(healthUrl);
    if (payload?.status === "ok" && payload.instanceId === instanceId) {
      const origin = `http://127.0.0.1:${options.port}`;
      return {
        origin,
        state,
        child,
        exited,
        stop: (stopOptions) => stopServer({ state, child, exited, statePath, ...stopOptions }),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill();
  removeStateIf(statePath, instanceId);
  throw new Error(
    exitCode !== undefined
      ? `SuperHive Server exited early (code ${exitCode}). Log: ${logPath}`
      : `SuperHive Server did not start within ${Math.round((options.readyTimeoutMs ?? 30_000) / 1000)}s. Log: ${logPath}`,
  );
}

/** 先请 Server 正常退出（本机 Agent 下线、IM 断开），等不到再强制结束 */
export async function stopServer(options: {
  state: ServiceState;
  child: ServerChild;
  exited: Promise<number>;
  statePath: string;
  timeoutMs?: number;
  handover?: boolean;
  onTimeout?: () => void;
}): Promise<void> {
  const { state } = options;
  let done = false;
  void options.exited.then(() => {
    done = true;
  });
  if (state.shutdownToken) {
    await fetch(new URL("/api/local/shutdown", state.healthUrl), {
      method: "POST",
      headers: {
        "x-hive-shutdown": state.shutdownToken,
        ...(options.handover ? { "content-type": "application/json" } : {}),
      },
      ...(options.handover ? { body: JSON.stringify({ handover: true }) } : {}),
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined);
  }
  const timeout = options.timeoutMs ?? 10_000;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    options.exited,
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeout);
    }),
  ]).finally(() => clearTimeout(timer));
  if (!done) {
    options.child.kill();
    options.onTimeout?.();
  }
  // 只删自己写的那份记录：期间别人重启过就不动
  removeStateIf(options.statePath, state.instanceId);
}
