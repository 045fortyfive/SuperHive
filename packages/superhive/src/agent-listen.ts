/**
 * hive join --listen：Agent 在有公网地址的机器上、Hive 在没有公网地址的电脑上（家里、公司内网）时，
 * 反过来由 Hive 连进来。这里是远端这一头（Hive 那一头见 apps/server/src/agent-tunnels.ts，协议见 agent-tunnel.ts）：
 *
 * - 在 --listen 端口上开 TLS + WebSocket（自签证书，Hive 按接入串里的指纹认它），等 Hive 连进来；
 * - 第一次凭一次性配对码配对，记下 Hive 出示的密钥（只存哈希），之后只认这个 Hive；
 * - Hive 派了房间（grant）就在本机拉起一个普通的 hive join 子进程，--server 指向本机回环口上的转发端口，
 *   转发端口上来的每条连接都在隧道里开一条流转给 Hive。Agent 本身和平时 hive join 进去的完全一样；
 * - 状态、证书、配对记在 ~/.superhive/remote-joins/listen/ 下（只有本用户可读）：hive agents 看得到，
 *   hive leave NAME 停下，hive agents pair NAME 重新生成接入串。
 *
 * Hive 断开时 Agent 进程不停：它自己连不上会一直重试，Hive 重新连进来后照常工作，正在进行的会话不丢。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import {
  createServer as createNetServer,
  isIP,
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { homedir, hostname, networkInterfaces } from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  CLOSE,
  MAX_MESSAGE_BYTES,
  TUNNEL_PATH,
  TUNNEL_PROTOCOL,
  TunnelMux,
  dialerMessageSchema,
  formatConnectionString,
  hashHiveKey,
  keepAlive,
  newPairCode,
  parseControl,
  type DialerMessage,
  type ListenerMessage,
  type TunnelAgent,
  type TunnelBridge,
  type TunnelStream,
} from "./agent-tunnel.js";
import { spawnBackground } from "./background-process.js";
import { runningCodeVersion } from "./code-version.js";
import { canonicalProvider } from "./pi-runtime.js";
import { ensureLoginRestore } from "./remote-join-autostart.js";
import { launchEnv, relaunchCommand } from "./remote-join-tracker.js";
import {
  HEARTBEAT_MS,
  STALE_MS,
  killTree,
  logTail,
  processAlive,
  remoteJoinsDir,
} from "./remote-joins.js";
import { generateSelfSignedCert, loadCert } from "./self-signed-cert.js";

/* ---------- 清单（每个监听一份） ---------- */

export type ListenStopReason = "user" | "system" | "error";

export type ListenRecord = {
  version: 1;
  id: string;
  name: string;
  provider: string;
  access: string;
  model: string | null;
  cwd: string | null;
  /** 监听的地址和端口 */
  bind: string;
  port: number;
  /** 接入串里写的地址 */
  publicHost: string;
  /** 本机回环口上的转发端口：固定复用（Agent 的会话状态按 Server 地址存，换了端口就接不上之前的会话） */
  loopPort: number;
  cert: string;
  key: string;
  fingerprint: string;
  /** 配对的 Hive：只存它出示的密钥的哈希 */
  hive: {
    keyHash: string;
    name: string;
    version: string;
    pairedAt: string;
    /** 现在连着时是连上的时间 */
    connectedAt: string | null;
  } | null;
  /** Hive 派的房间（令牌不落盘：Hive 每次连上都会重新派） */
  roomId: string | null;
  bridge: TunnelBridge["state"];
  pid: number | null;
  background: boolean;
  logFile: string | null;
  startedAt: string | null;
  updatedAt: string;
  stoppedAt: string | null;
  stopReason: ListenStopReason | null;
  /** 重新启动（hive agents start、登录后自动拉起）用的命令 */
  launch: { command: string; args: string[]; cwd: string; env: Record<string, string> };
};

export type ListenView = {
  id: string;
  name: string;
  provider: string;
  access: string;
  address: string;
  status: "connected" | "listening" | "stopped";
  hive: string | null;
  roomId: string | null;
  bridge: TunnelBridge["state"];
  pid: number | null;
  background: boolean;
  logFile: string | null;
};

const ID_PATTERN = /^[0-9a-f]{16}$/;
export const LISTEN_NAME_PATTERN = /^[\p{L}\p{N}_.-]{1,32}$/u;
/** 配对码多久有效 */
export const PAIR_TTL_MS = 24 * 3600_000;

/** 清单目录：remote-joins 下的 listen/（HIVE_REMOTE_JOINS_DIR 改了它也跟着改） */
export function agentListenDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return path.join(remoteJoinsDir(env, home), "listen");
}

export function listenId(name: string): string {
  return createHash("sha256")
    .update(`listen\n${name.toLocaleLowerCase()}`)
    .digest("hex")
    .slice(0, 16);
}

function file(dir: string, id: string, ext: "json" | "pair" | "stop" | "log"): string {
  if (!ID_PATTERN.test(id)) throw new Error(`无效的 id：${id}`);
  return path.join(dir, `${id}.${ext}`);
}

export function listenLogFile(dir: string, id: string): string {
  return file(dir, id, "log");
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeAtomic(target: string, content: string): void {
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, target);
}

export function readListenRecord(dir: string, id: string): ListenRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(file(dir, id, "json"), "utf8")) as ListenRecord;
    return value && value.version === 1 && value.id === id ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readListenRecords(dir: string): ListenRecord[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json") && ID_PATTERN.test(name.slice(0, -5)))
    .map((name) => readListenRecord(dir, name.slice(0, -5)))
    .filter((record): record is ListenRecord => Boolean(record))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function writeListenRecord(dir: string, record: ListenRecord): void {
  ensureDir(dir);
  writeAtomic(file(dir, record.id, "json"), `${JSON.stringify(record, null, 2)}\n`);
}

export function findListenRecord(dir: string, query: string): ListenRecord | undefined {
  const value = query.trim();
  if (ID_PATTERN.test(value)) {
    const byId = readListenRecord(dir, value);
    if (byId) return byId;
  }
  return readListenRecord(dir, listenId(value));
}

/** 进程还在、心跳没过期 */
export function listenRunning(
  record: ListenRecord,
  options: { isAlive?: (pid: number) => boolean; now?: number } = {},
): boolean {
  if (!record.pid || record.stoppedAt) return false;
  const beat = Date.parse(record.updatedAt);
  if (!Number.isFinite(beat) || (options.now ?? Date.now()) - beat > STALE_MS) return false;
  return (options.isAlive ?? processAlive)(record.pid);
}

export function listenViewOf(
  record: ListenRecord,
  options: { isAlive?: (pid: number) => boolean; now?: number } = {},
): ListenView {
  const running = listenRunning(record, options);
  return {
    id: record.id,
    name: record.name,
    provider: record.provider,
    access: record.access,
    address: `${record.publicHost}:${record.port}`,
    status: !running ? "stopped" : record.hive?.connectedAt ? "connected" : "listening",
    hive: record.hive?.name ?? null,
    roomId: record.roomId,
    bridge: running ? record.bridge : "stopped",
    pid: running ? record.pid : null,
    background: record.background,
    logFile: record.logFile,
  };
}

/* ---------- 配对码（单独一个文件：hive agents pair 在别的进程里写，不和监听进程写清单打架） ---------- */

type PairFile = { code: string; expiresAt: string };

export function readPair(dir: string, id: string, now = Date.now()): PairFile | undefined {
  try {
    const value = JSON.parse(readFileSync(file(dir, id, "pair"), "utf8")) as PairFile;
    if (typeof value?.code !== "string" || typeof value.expiresAt !== "string") return undefined;
    return Date.parse(value.expiresAt) > now ? value : undefined;
  } catch {
    return undefined;
  }
}

export function newPair(dir: string, id: string, ttlMs = PAIR_TTL_MS, now = Date.now()): PairFile {
  ensureDir(dir);
  const pair = { code: newPairCode(), expiresAt: new Date(now + ttlMs).toISOString() };
  writeAtomic(file(dir, id, "pair"), `${JSON.stringify(pair)}\n`);
  return pair;
}

function clearPair(dir: string, id: string): void {
  rmSync(file(dir, id, "pair"), { force: true });
}

/** 接入串：贴进 Hive 网页的那一行；没有有效的配对码时不带 code（只能用来认地址和证书，接不进来） */
export function listenConnectionString(record: ListenRecord, pair: PairFile | undefined): string {
  return formatConnectionString({
    host: record.publicHost,
    port: record.port,
    fingerprint: record.fingerprint,
    ...(pair ? { code: pair.code } : {}),
    name: record.name,
    provider: record.provider,
  });
}

/* ---------- 停止请求 ---------- */

export function requestListenStop(dir: string, id: string): void {
  ensureDir(dir);
  writeFileSync(file(dir, id, "stop"), String(Date.now()), { mode: 0o600 });
}

function listenStopRequested(dir: string, id: string): boolean {
  return existsSync(file(dir, id, "stop"));
}

function clearListenStop(dir: string, id: string): void {
  rmSync(file(dir, id, "stop"), { force: true });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 让它停下：写停止请求、等它自己退（先让 Agent 正常离线）；超时就强制结束 */
export async function stopListener(
  dir: string,
  id: string,
  options: { timeoutMs?: number; isAlive?: (pid: number) => boolean } = {},
): Promise<ListenRecord | undefined> {
  const record = readListenRecord(dir, id);
  if (!record) return undefined;
  const isAlive = options.isAlive ?? processAlive;
  const pid = record.pid;
  if (pid && !record.stoppedAt && isAlive(pid)) {
    requestListenStop(dir, id);
    const deadline = Date.now() + (options.timeoutMs ?? 15_000);
    while (isAlive(pid) && Date.now() < deadline) await sleep(200);
    if (isAlive(pid)) {
      killTree(pid);
      const killDeadline = Date.now() + 3_000;
      while (isAlive(pid) && Date.now() < killDeadline) await sleep(100);
    }
  }
  clearListenStop(dir, id);
  const current = readListenRecord(dir, id);
  if (current && (!current.pid || current.pid === pid)) {
    current.pid = null;
    current.stoppedAt ??= new Date().toISOString();
    current.stopReason = "user";
    if (current.hive) current.hive.connectedAt = null;
    current.bridge = "stopped";
    writeListenRecord(dir, current);
  }
  return current;
}

/** 从清单里删掉（证书、配对都删：之后再监听是一台新的远端，Hive 要重新接入） */
export function forgetListener(dir: string, id: string): void {
  for (const ext of ["json", "pair", "stop", "log"] as const)
    rmSync(file(dir, id, ext), { force: true });
}

/* ---------- Agent 子进程 ---------- */

export type ListenGrant = { roomId: string; name: string; token: string };

type BridgeOptions = {
  launch: (grant: ListenGrant) => ChildProcess;
  onChange: (bridge: TunnelBridge) => void;
  log: (line: string) => void;
  restart: { minMs: number; maxMs: number };
  stopTimeoutMs: number;
  /** 子进程的输出：默认原样写到本进程的标准输出 / 错误（后台运行时就是日志文件） */
  output?: (chunk: Buffer, stream: "stdout" | "stderr") => void;
};

/** 跑这么久才退出的不算启动失败，重启的等待从头算 */
const HEALTHY_RUN_MS = 60_000;

/**
 * 看着 Hive 派房间后拉起的 hive join 子进程：派的房间、名字、令牌变了就换一个，退出了按退避重启，
 * 收回（revoke）、解除配对、监听停下时正常停掉（先 SIGTERM 让它离线，超时再强制结束）。
 */
export class BridgeSupervisor {
  private state: TunnelBridge["state"] = "waiting";
  private grant: ListenGrant | undefined;
  private child: ChildProcess | undefined;
  private readonly exited = new WeakSet<ChildProcess>();
  private error: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private attempts = 0;
  private startedAt = 0;
  private tail: string[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: BridgeOptions) {}

  view(): TunnelBridge {
    return {
      state: this.state,
      ...(this.child?.pid && this.state === "running" ? { pid: this.child.pid } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /** 按这份授权运行；和现在的一样就不动（Hive 每次连上都会再派一次） */
  ensure(grant: ListenGrant): Promise<void> {
    const current = this.grant;
    this.grant = grant;
    if (
      current &&
      current.roomId === grant.roomId &&
      current.name === grant.name &&
      current.token === grant.token
    ) {
      return this.queue;
    }
    return this.serial(async () => {
      await this.kill();
      this.attempts = 0;
      this.error = undefined;
      if (this.grant === grant) this.startChild();
    });
  }

  /** 停掉 Agent；final 时状态记成 stopped（监听本身在退出），否则回到 waiting 等 Hive 再派 */
  stop(final = false): Promise<void> {
    this.grant = undefined;
    return this.serial(async () => {
      await this.kill();
      this.error = undefined;
      this.attempts = 0;
      this.set(final ? "stopped" : "waiting");
    });
  }

  private serial(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private set(state: TunnelBridge["state"]): void {
    this.state = state;
    this.options.onChange(this.view());
  }

  private remember(chunk: Buffer | string): void {
    const lines = chunk
      .toString()
      .split(/\r?\n/)
      .filter((line) => line.trim());
    this.tail.push(...lines);
    if (this.tail.length > 40) this.tail.splice(0, this.tail.length - 40);
  }

  private startChild(): void {
    const grant = this.grant;
    if (!grant) return;
    this.tail = [];
    let child: ChildProcess;
    try {
      child = this.options.launch(grant);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.startedAt = Date.now();
    const output =
      this.options.output ??
      ((chunk: Buffer, stream: "stdout" | "stderr") =>
        (stream === "stdout" ? process.stdout : process.stderr).write(chunk));
    child.stdout?.on("data", (chunk: Buffer) => {
      output(chunk, "stdout");
      this.remember(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output(chunk, "stderr");
      this.remember(chunk);
    });
    child.once("spawn", () => {
      if (this.child === child && this.state === "starting") this.set("running");
    });
    child.once("error", (error) => {
      this.remember(error.message);
      this.onExit(child, null, null);
    });
    child.once("exit", (code, signal) => this.onExit(child, code, signal));
    this.set("starting");
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited.has(child)) return;
    this.exited.add(child);
    if (this.child !== child) return;
    this.child = undefined;
    // grant 被清掉了：是要它停的（stop / 换授权时 kill 已经接手），不是自己退的
    if (!this.grant) return;
    if (Date.now() - this.startedAt > HEALTHY_RUN_MS) this.attempts = 0;
    const how = signal ? `被信号 ${signal} 结束` : `退出码 ${code ?? "未知"}`;
    this.error = this.tail.slice(-20).join("\n").slice(-4000) || `Agent 进程退出了（${how}）`;
    this.options.log(`[hive] Agent 进程退出了（${how}），稍后重新启动。`);
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    const { minMs, maxMs } = this.options.restart;
    const delay = Math.min(maxMs, minMs * 2 ** this.attempts);
    this.attempts += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.serial(async () => {
        if (this.grant && !this.child) this.startChild();
      });
    }, delay);
    this.set("restarting");
  }

  private async kill(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const child = this.child;
    this.child = undefined;
    if (!child || this.exited.has(child) || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const gone = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    // POSIX：SIGTERM 让 hive join 正常离线（它会先离开房间、结束 Agent CLI）；Windows 没有信号，直接结束整棵进程树
    if (process.platform === "win32" && child.pid) killTree(child.pid);
    else child.kill("SIGTERM");
    const late = await Promise.race([
      gone.then(() => false),
      sleep(this.options.stopTimeoutMs).then(() => true),
    ]);
    if (late) {
      child.kill("SIGKILL");
      await Promise.race([gone, sleep(3_000)]);
    }
  }
}

/* ---------- 监听 ---------- */

export type AgentListenerOptions = {
  dir: string;
  record: ListenRecord;
  agent: TunnelAgent;
  /** 拉起 Agent：hive join --server <serverUrl> --room … --name …，令牌经环境变量传 */
  launch: (grant: ListenGrant, serverUrl: string) => ChildProcess;
  log?: (line: string) => void;
  output?: BridgeOptions["output"];
  restart?: { minMs: number; maxMs: number };
  helloTimeoutMs?: number;
  keepAliveMs?: number;
  stopPollMs?: number;
  heartbeatMs?: number;
  stopTimeoutMs?: number;
  pairTtlMs?: number;
};

type Active = { socket: WebSocket; mux: TunnelMux; stopKeepAlive: () => void };

function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** a、b 是否相同（定长比较，不按位置提前返回） */
function sameSecret(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function listen(server: NetServer | HttpsServer, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function listenError(error: unknown, address: string): Error {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE") return new Error(`${address} 已经被别的程序占用了：换一个端口`);
  if (code === "EACCES") {
    return new Error(
      `没有权限监听 ${address}（1024 以下的端口要管理员权限）：换一个 1024 以上的端口`,
    );
  }
  if (code === "EADDRNOTAVAIL")
    return new Error(`本机没有 ${address} 这个地址：去掉 --listen 里的地址，或换成本机网卡上的`);
  return error instanceof Error ? error : new Error(String(error));
}

export class AgentListener {
  private server: HttpsServer | undefined;
  private wss: WebSocketServer | undefined;
  private loop: NetServer | undefined;
  private active: Active | undefined;
  private readonly bridge: BridgeSupervisor;
  private readonly timers: NodeJS.Timeout[] = [];
  private closing: Promise<void> | undefined;
  private readonly record: ListenRecord;
  private readonly log: (line: string) => void;
  /** 收到 hive leave 的停止请求（停完之后调用） */
  onStopped: ((reason: ListenStopReason) => void) | undefined;

  constructor(private readonly options: AgentListenerOptions) {
    this.record = options.record;
    this.log = options.log ?? ((line) => console.log(line));
    this.bridge = new BridgeSupervisor({
      launch: (grant) => options.launch(grant, this.serverUrl),
      log: this.log,
      restart: options.restart ?? { minMs: 1_000, maxMs: 60_000 },
      stopTimeoutMs: options.stopTimeoutMs ?? 8_000,
      ...(options.output ? { output: options.output } : {}),
      onChange: (bridge) => {
        this.record.bridge = bridge.state;
        this.save();
        this.send({ type: "status", bridge });
      },
    });
  }

  get port(): number {
    return (this.server?.address() as AddressInfo | null)?.port ?? this.record.port;
  }

  get serverUrl(): string {
    return `http://127.0.0.1:${this.record.loopPort}`;
  }

  get connected(): boolean {
    return Boolean(this.active);
  }

  async start(): Promise<void> {
    const { record } = this;
    // 回环口上的转发端口：用上次的，被占了就换一个（Agent 会接不上之前的会话，但能用）
    const loop = createNetServer({ allowHalfOpen: true }, (socket) => this.forward(socket));
    try {
      await listen(loop, record.loopPort, "127.0.0.1");
    } catch (error) {
      if (record.loopPort === 0 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE")
        throw error;
      await listen(loop, 0, "127.0.0.1");
    }
    this.loop = loop;
    record.loopPort = (loop.address() as AddressInfo).port;

    const server = createHttpsServer(
      { cert: record.cert, key: record.key },
      (_request, response) => {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("SuperHive agent listener\n");
      },
    );
    const wss = new WebSocketServer({ server, path: TUNNEL_PATH, maxPayload: MAX_MESSAGE_BYTES });
    wss.on("connection", (socket, request) => this.accept(socket, request.socket.remoteAddress));
    // 握手前的 TLS、HTTP 错误（扫端口的、证书不对的）不当回事
    server.on("tlsClientError", () => undefined);
    try {
      await listen(server, record.port, record.bind);
    } catch (error) {
      await new Promise<void>((resolve) => loop.close(() => resolve()));
      throw listenError(error, `${record.bind}:${record.port}`);
    }
    this.server = server;
    this.wss = wss;
    record.port = this.port;

    const at = new Date().toISOString();
    record.pid = process.pid;
    record.startedAt = at;
    record.stoppedAt = null;
    record.stopReason = null;
    record.roomId = null;
    record.bridge = "waiting";
    if (record.hive) record.hive.connectedAt = null;
    clearListenStop(this.options.dir, record.id);
    this.save();

    const heartbeat = setInterval(() => this.save(), this.options.heartbeatMs ?? HEARTBEAT_MS);
    const stopPoll = setInterval(() => {
      if (!this.closing && listenStopRequested(this.options.dir, record.id)) {
        this.log("[hive] 收到停止请求（hive leave），Agent 正常离线后退出。");
        void this.stop("user").then(() => this.onStopped?.("user"));
      }
    }, this.options.stopPollMs ?? 1_000);
    this.timers.push(heartbeat, stopPoll);
  }

  /** 停下：Agent 先正常离线，再告诉 Hive 这边在退出（Hive 会稍后重连），最后关掉端口 */
  stop(reason: ListenStopReason): Promise<void> {
    this.closing ??= (async () => {
      for (const timer of this.timers) clearInterval(timer);
      await this.bridge.stop(true);
      const active = this.active;
      this.detach(false);
      if (active) {
        // 等关闭握手完成（最多 1 秒），Hive 才知道这边是正常退出、稍后再连，而不是网络断了
        const closed = new Promise<void>((resolve) => active.socket.once("close", () => resolve()));
        active.socket.close(CLOSE.shutdown, "shutdown");
        await Promise.race([closed, sleep(1_000)]);
      }
      for (const client of this.wss?.clients ?? []) client.terminate();
      await Promise.all([
        new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve())),
        new Promise<void>((resolve) => {
          if (!this.server) return resolve();
          this.server.close(() => resolve());
          this.server.closeAllConnections?.();
        }),
        new Promise<void>((resolve) => (this.loop ? this.loop.close(() => resolve()) : resolve())),
      ]);
      const { record } = this;
      record.pid = null;
      record.stoppedAt = new Date().toISOString();
      record.stopReason = reason;
      record.roomId = null;
      if (record.hive) record.hive.connectedAt = null;
      this.save();
      clearListenStop(this.options.dir, record.id);
    })();
    return this.closing;
  }

  private save(): void {
    this.record.updatedAt = new Date().toISOString();
    try {
      writeListenRecord(this.options.dir, this.record);
    } catch (error) {
      this.log(`[hive] 写不进状态文件：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private send(message: ListenerMessage): void {
    if (this.active) this.sendTo(this.active.socket, message);
  }

  private sendTo(socket: WebSocket, message: ListenerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  private accept(socket: WebSocket, address: string | undefined): void {
    if (this.closing) {
      socket.close(CLOSE.shutdown, "shutdown");
      return;
    }
    let greeted = false;
    const timer = setTimeout(() => {
      if (!greeted) socket.close(CLOSE.protocol, "hello timeout");
    }, this.options.helloTimeoutMs ?? 15_000);
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        if (this.active?.socket === socket) this.active.mux.receive(asBuffer(data));
        else socket.close(CLOSE.protocol, "not ready");
        return;
      }
      const message = parseControl(dialerMessageSchema, asBuffer(data).toString("utf8"));
      if (!message) {
        socket.close(CLOSE.protocol, "bad message");
        return;
      }
      if (message.type === "hello") {
        if (greeted) {
          socket.close(CLOSE.protocol, "duplicate hello");
          return;
        }
        greeted = true;
        clearTimeout(timer);
        this.hello(socket, message, address);
        return;
      }
      if (this.active?.socket !== socket) {
        socket.close(CLOSE.protocol, "not ready");
        return;
      }
      this.control(message);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (this.active?.socket === socket) this.detach(true);
    });
    socket.on("error", () => undefined);
  }

  private hello(
    socket: WebSocket,
    message: Extract<DialerMessage, { type: "hello" }>,
    address: string | undefined,
  ): void {
    const { dir } = this.options;
    const { record } = this;
    const from = address ?? "未知地址";
    const reject = (
      code: "unauthorized" | "pair_expired" | "version",
      text: string,
      close: number,
    ) => {
      this.sendTo(socket, { type: "error", code, message: text });
      socket.close(close, code);
      this.log(`[hive] 拒绝了 ${from} 的连接：${text}`);
    };
    if (message.protocol !== TUNNEL_PROTOCOL) {
      return reject(
        "version",
        `两边的 superhive 版本对不上（协议 ${message.protocol}，本机 ${TUNNEL_PROTOCOL}）：把两边更新到最新版`,
        CLOSE.protocol,
      );
    }
    const keyHash = hashHiveKey(message.key);
    const at = new Date().toISOString();
    let paired = false;
    if (message.pair !== undefined) {
      const pair = readPair(dir, record.id);
      if (!pair || !sameSecret(pair.code, message.pair)) {
        return reject(
          "unauthorized",
          `配对码不对、已经用过或过期了：在远端运行 hive agents pair ${record.name} 生成新的接入串`,
          CLOSE.unauthorized,
        );
      }
      clearPair(dir, record.id);
      const previous = record.hive;
      if (previous && !sameSecret(previous.keyHash, keyHash)) {
        // 换成和新的 Hive 配对：原来那个连着就断开，给它跑的 Agent 停掉，之后它连不进来
        const old = this.active;
        this.detach(false);
        old?.socket.close(CLOSE.unauthorized, "paired elsewhere");
        record.roomId = null;
        void this.bridge.stop();
        this.log(
          `[hive] 改为和 Hive「${message.hive.name}」配对，原来的「${previous.name}」不能再连进来。`,
        );
      }
      record.hive = {
        keyHash,
        name: message.hive.name,
        version: message.hive.version,
        pairedAt: at,
        connectedAt: null,
      };
      paired = true;
    } else if (!record.hive || !sameSecret(record.hive.keyHash, keyHash)) {
      return reject(
        "unauthorized",
        `这个 Hive 没有和本机配对（或配对已被另一个 Hive 取代）：在远端运行 hive agents pair ${record.name} 生成新的接入串，重新接入`,
        CLOSE.unauthorized,
      );
    }
    // 同一个 Hive 又连了一条（上一条半死不活还没断、或者这份配对被复制到了别处）：新的顶替旧的
    if (this.active) {
      const old = this.active;
      this.detach(false);
      old.socket.close(CLOSE.replaced, "replaced");
    }
    const mux = new TunnelMux({
      opener: true,
      send: (frame, done) => {
        if (socket.readyState !== WebSocket.OPEN) {
          done?.(new Error("tunnel closed"));
          return;
        }
        socket.send(frame, { binary: true }, done);
      },
      onProtocolError: () => socket.close(CLOSE.protocol, "protocol error"),
    });
    this.active = {
      socket,
      mux,
      stopKeepAlive: keepAlive(socket, { intervalMs: this.options.keepAliveMs ?? 20_000 }),
    };
    record.hive = {
      ...record.hive!,
      name: message.hive.name,
      version: message.hive.version,
      connectedAt: at,
    };
    this.save();
    this.sendTo(socket, {
      type: "welcome",
      protocol: TUNNEL_PROTOCOL,
      agent: this.options.agent,
      paired,
      bridge: this.bridge.view(),
    });
    this.log(
      `[hive] Hive「${message.hive.name}」${paired ? "完成配对并" : ""}连上了（来自 ${from}）。`,
    );
  }

  private control(message: DialerMessage): void {
    const { record } = this;
    switch (message.type) {
      case "grant":
        if (record.roomId !== message.roomId) {
          this.log(`[hive] Hive 让 Agent 以「${message.name}」进房间 #${message.roomId}。`);
        }
        record.roomId = message.roomId;
        this.save();
        void this.bridge.ensure({
          roomId: message.roomId,
          name: message.name,
          token: message.token,
        });
        return;
      case "revoke":
        if (record.roomId) this.log("[hive] Hive 让 Agent 离开了房间，等它再派房间。");
        record.roomId = null;
        this.save();
        void this.bridge.stop();
        return;
      case "unpair": {
        const active = this.active;
        this.detach(false);
        record.hive = null;
        record.roomId = null;
        this.save();
        void this.bridge.stop();
        active?.socket.close(CLOSE.unpaired, "unpaired");
        const pair = newPair(this.options.dir, record.id, this.options.pairTtlMs);
        this.log(
          `[hive] Hive 解除了配对，Agent 已离线。要重新接入，把这一行贴进 Hive 网页：\n${listenConnectionString(record, pair)}`,
        );
        return;
      }
      case "hello":
        return;
    }
  }

  private detach(log: boolean): void {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    active.stopKeepAlive();
    active.mux.close();
    if (this.record.hive) this.record.hive.connectedAt = null;
    this.save();
    if (log && !this.closing) {
      this.log("[hive] Hive 断开了，等它重新连进来（Agent 进程保留，连回来后照常工作）。");
    }
  }

  /** 回环转发端口上来一条连接（Agent 发给 Hive 的请求）：在隧道里开一条流转过去；Hive 没连着就直接断开 */
  private forward(socket: Socket): void {
    const mux = this.active?.mux;
    if (!mux) {
      socket.destroy();
      return;
    }
    let stream: TunnelStream;
    try {
      stream = mux.open();
    } catch {
      socket.destroy();
      return;
    }
    socket.on("error", () => stream.destroy());
    stream.on("error", () => socket.destroy());
    socket.on("close", () => stream.destroy());
    stream.on("close", () => socket.destroy());
    socket.pipe(stream);
    stream.pipe(socket);
  }
}

/* ---------- 命令行：hive join --listen ---------- */

export const listenUsage = `
用法（Hive 在没有公网地址的电脑上时，在这台有公网地址的机器上运行，让 Hive 连进来）：
  hive join --listen [地址:]端口 --name NAME [--provider …] [--access …] [--cwd …] [其他 hive join 选项]

  --listen [地址:]端口  在这个端口上等 Hive 连进来（TLS，自签证书）；地址默认 0.0.0.0（所有网卡）
  --public-host 主机    接入串里写的地址（公网 IP 或域名）；默认取本机网卡上的地址，
                        云服务器的公网 IP 不在网卡上时要写上
  --background          在后台运行：关掉终端也在线，日志写到 ~/.superhive/remote-joins/listen/

启动后打印一行接入串（superhive-agent://…）：在 Hive 网页「设置 → 这台电脑 → 接入远端 Agent」里贴进去、选好房间。
不用 --server、--room、--token：房间和凭据由 Hive 那边定。云服务器记得在安全组里放行这个端口（TCP）。
  hive agents pair NAME   重新生成接入串（配对码 24 小时内有效、只能用一次；用新的接入串接入后原来的 Hive 连不进来）
  hive leave NAME         停止监听，Agent 离线
`;

const SUPPORTED_PROVIDERS = new Set([
  "codex",
  "claude",
  "copilot",
  "openclaw",
  "opencode",
  "omp",
  "gemini",
  "agy",
  "grok",
  "qoder",
  "qodercn",
  "kimi",
  "dsh",
  "qwen",
  "codebuddy",
  "kiro",
  "picli",
  "bee",
  "echo",
]);

/** 只给监听自己用、不传给 hive join 子进程的选项 */
const LISTEN_ONLY = new Set(["--listen", "--public-host", "--name"]);
/** --listen 模式下不能用：房间和凭据由 Hive 那边定 */
const FORBIDDEN = new Set(["--server", "--room", "--token"]);
/** 读出来校验、照样传给子进程的选项 */
const READ = new Set(["--provider", "--access", "--model", "--cwd"]);

export type ListenArgs = {
  bind: string;
  port: number;
  name: string;
  publicHost: string | undefined;
  background: boolean;
  provider: string;
  access: string;
  model: string | null;
  cwd: string | null;
  /** 原样传给 hive join 子进程的参数（不含 join 本身、--server、--room、--name） */
  passthrough: string[];
};

/** 解析「端口」「地址:端口」「[IPv6]:端口」 */
export function parseListenAddress(value: string): { bind: string; port: number } {
  const text = value.trim();
  const match =
    /^(\d{1,5})$/.exec(text) ??
    /^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/.exec(text) ??
    /^([^:\s]+):(\d{1,5})$/.exec(text);
  const port = Number(match?.[match.length === 2 ? 1 : 2]);
  const bind = match && match.length === 3 ? match[1]! : "0.0.0.0";
  if (!match || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--listen 的格式不对：${text}（写端口，例如 --listen 7443；或 地址:端口）`);
  }
  return { bind, port };
}

export function parseListenArgs(args: readonly string[]): ListenArgs {
  const values = new Map<string, string>();
  const passthrough: string[] = [];
  let background = false;
  const rest = args[0] === "join" ? args.slice(1) : [...args];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--background" || arg === "--background=true") {
      background = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const option = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    if (FORBIDDEN.has(option)) {
      throw new Error(
        `hive join --listen 不用 ${option}：房间和凭据由 Hive 那边定。${listenUsage}`,
      );
    }
    if (LISTEN_ONLY.has(option) || READ.has(option)) {
      const value = option === arg ? rest[index + 1] : arg.slice(eq + 1);
      if (value === undefined || (option === arg && value.startsWith("--"))) {
        throw new Error(`${option} 后面要跟一个值。${listenUsage}`);
      }
      if (option === arg) index += 1;
      values.set(option, value);
      if (READ.has(option)) passthrough.push(option, value);
      continue;
    }
    passthrough.push(arg);
  }
  const listenValue = values.get("--listen");
  if (!listenValue) throw new Error(`缺少 --listen 端口。${listenUsage}`);
  const { bind, port } = parseListenAddress(listenValue);
  const name = values.get("--name")?.trim();
  if (!name)
    throw new Error(`缺少 --name：Agent 在房间里的名字（Hive 接入时可以改）。${listenUsage}`);
  if (!LISTEN_NAME_PATTERN.test(name)) {
    throw new Error("name 只能用文字、数字、下划线、点和短横线，最长 32 个字符。");
  }
  const provider = canonicalProvider(values.get("--provider") ?? "codex");
  if (!SUPPORTED_PROVIDERS.has(provider)) throw new Error(`不支持的 provider “${provider}”。`);
  const access = values.get("--access") ?? "read-only";
  if (!["read-only", "workspace", "full"].includes(access)) {
    throw new Error(`不支持的 access “${access}”；当前可用：read-only、workspace、full。`);
  }
  const cwdValue = values.get("--cwd");
  if (access !== "read-only" && !cwdValue) {
    throw new Error(`--access ${access} 必须同时显式指定 --cwd，避免授权到错误目录。`);
  }
  const cwd = cwdValue ? path.resolve(cwdValue) : null;
  if (cwd && (!existsSync(cwd) || !statSync(cwd).isDirectory())) {
    throw new Error(`cwd 不是可访问的目录：${cwd}`);
  }
  const publicHost = values.get("--public-host")?.trim() || undefined;
  if (
    publicHost !== undefined &&
    !/^[A-Za-z0-9.-]{1,253}$/.test(publicHost) &&
    isIP(publicHost) !== 6
  ) {
    throw new Error(`--public-host 格式不对：${publicHost}（写公网 IP 或域名，不带端口）`);
  }
  return {
    bind,
    port,
    name,
    publicHost,
    background,
    provider,
    access,
    model: values.get("--model") ?? null,
    cwd,
    passthrough,
  };
}

const PRIVATE_V4 = [
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^169\.254\./,
];

/** 接入串里默认写的地址：监听的是具体地址就用它；否则取网卡上的 IPv4，公网的优先 */
export function guessPublicHost(
  bind: string,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): { host: string; private: boolean } {
  if (bind !== "0.0.0.0" && bind !== "::" && bind !== "") {
    return {
      host: bind,
      private: PRIVATE_V4.some((pattern) => pattern.test(bind)) || bind === "127.0.0.1",
    };
  }
  const addresses = Object.values(interfaces)
    .flat()
    .filter((item) => item && !item.internal && item.family === "IPv4")
    .map((item) => item!.address);
  const open = addresses.find((address) => !PRIVATE_V4.some((pattern) => pattern.test(address)));
  if (open) return { host: open, private: false };
  return { host: addresses[0] ?? hostname(), private: true };
}

function currentEntry(): { command: string; args: string[] } {
  return relaunchCommand({
    electron: Boolean(process.versions.electron),
    desktopCli: process.env.HIVE_LOCAL_AGENT_CLI,
    execPath: process.execPath,
    execArgv: process.execArgv,
    entry: process.argv[1],
  });
}

/** 后台运行的子进程标记：它自己不再往后台挪 */
const BACKGROUND_ENV = "HIVE_AGENT_LISTEN_BACKGROUND";

/** 读出或新建清单：证书、配对、转发端口沿用上次的（证书换了 Hive 就认不出它了） */
export function prepareListenRecord(
  dir: string,
  args: ListenArgs,
  launch: ListenRecord["launch"],
  options: { background: boolean; logFile: string | null; log: (line: string) => void },
): ListenRecord {
  const id = listenId(args.name);
  const existing = readListenRecord(dir, id);
  let cert = existing ? { cert: existing.cert, key: existing.key, fingerprint: "" } : undefined;
  const fingerprint = cert ? loadCert(cert.cert, cert.key) : undefined;
  if (cert && fingerprint) cert.fingerprint = fingerprint;
  else {
    if (existing)
      options.log("[hive] 存着的证书读不出来或过期了，换一张新的：Hive 那边要重新接入。");
    cert = generateSelfSignedCert({ commonName: `superhive agent ${args.name}` });
  }
  const guessed = guessPublicHost(args.bind);
  const at = new Date().toISOString();
  return {
    version: 1,
    id,
    name: args.name,
    provider: args.provider,
    access: args.access,
    model: args.model,
    cwd: args.cwd,
    bind: args.bind,
    port: args.port,
    publicHost: args.publicHost ?? guessed.host,
    loopPort: existing?.loopPort ?? 0,
    cert: cert.cert,
    key: cert.key,
    fingerprint: cert.fingerprint,
    hive: existing && existing.fingerprint === cert.fingerprint ? existing.hive : null,
    roomId: null,
    bridge: "waiting",
    pid: null,
    background: options.background,
    logFile: options.logFile,
    startedAt: null,
    updatedAt: at,
    stoppedAt: null,
    stopReason: null,
    launch,
  };
}

/** 把 hive join --listen 的子进程拉起来：hive join --server 回环转发口，令牌经环境变量传，不出现在进程参数里 */
export function bridgeLauncher(input: {
  entry: { command: string; args: string[] };
  passthrough: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): (grant: ListenGrant, serverUrl: string) => ChildProcess {
  return (grant, serverUrl) => {
    const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env) };
    for (const key of [
      BACKGROUND_ENV,
      "HIVE_REMOTE_JOIN_BACKGROUND",
      "HIVE_REMOTE_JOIN_LOG",
      "HIVE_REMOTE_JOIN_SELF_LOG",
    ]) {
      delete env[key];
    }
    return spawn(
      input.entry.command,
      [
        ...input.entry.args,
        "join",
        "--server",
        serverUrl,
        "--room",
        grant.roomId,
        "--name",
        grant.name,
        ...input.passthrough,
      ],
      {
        cwd: input.cwd,
        env: {
          ...env,
          HIVE_AGENT_TOKEN: grant.token,
          // 由本监听进程看着：它退出了 Agent 跟着离线（转发口没了也连不上），不当成孤儿留着
          HIVE_SUPERVISOR_PID: String(process.pid),
          HIVE_ORPHAN_GRACE_MS: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  };
}

/** hive join --listen … --background：同样的参数在后台再起一份，等它开始监听再打印接入串 */
async function startListenInBackground(
  dir: string,
  args: ListenArgs,
  argv: readonly string[],
): Promise<void> {
  const id = listenId(args.name);
  const existing = readListenRecord(dir, id);
  if (existing && listenRunning(existing)) {
    throw new Error(
      `${args.name} 已经在监听（进程 ${existing.pid}）。先运行 hive leave ${args.name} 停下，或者用 hive agents 查看。`,
    );
  }
  ensureDir(dir);
  const logFile = listenLogFile(dir, id);
  const entry = currentEntry();
  const childArgs = [
    ...entry.args,
    ...argv.filter((arg) => arg !== "--background" && arg !== "--background=true"),
  ];
  const pid = await launchListenProcess(dir, id, {
    command: entry.command,
    args: childArgs,
    cwd: process.cwd(),
  });
  const deadline = Date.now() + 20_000;
  let record: ListenRecord | undefined;
  while (Date.now() < deadline) {
    record = readListenRecord(dir, id);
    if (record?.pid === pid && record.startedAt) break;
    if (!processAlive(pid)) {
      const tail = logTail(logFile);
      throw new Error(
        `${args.name} 在后台启动后退出了。日志：${logFile}${tail ? `\n${tail}` : ""}`,
      );
    }
    await sleep(200);
  }
  if (!record || record.pid !== pid) {
    console.log(
      `[hive] ${args.name} 已在后台启动（进程 ${pid}），还没开始监听；稍后用 hive agents 查看。日志：${logFile}`,
    );
    return;
  }
  const guessed = args.publicHost === undefined ? guessPublicHost(args.bind) : undefined;
  printBanner(dir, record, { background: true, privateHost: guessed?.private ?? false });
}

async function launchListenProcess(
  dir: string,
  id: string,
  launch: { command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv },
): Promise<number> {
  const logFile = listenLogFile(dir, id);
  clearListenStop(dir, id);
  const logFd = openSync(logFile, "a", 0o600);
  try {
    writeFileSync(logFd, `\n[hive] ${new Date().toISOString()} 后台启动\n`);
    const launched = spawnBackground(launch.command, launch.args, {
      cwd: existsSync(launch.cwd) ? launch.cwd : homedir(),
      env: {
        ...(launch.env ?? process.env),
        [BACKGROUND_ENV]: "1",
        HIVE_REMOTE_JOIN_LOG: logFile,
        // Windows 上在自己的隐藏控制台里运行，输出由它自己写日志（见 self-log.ts）
        ...(process.platform === "win32" ? { HIVE_REMOTE_JOIN_SELF_LOG: "1" } : {}),
      },
      logFd,
      windowsOwnConsole: true,
    });
    return await launched.pid;
  } finally {
    closeSync(logFd);
  }
}

/** 重新启动一个停了的监听（hive agents start、登录后自动拉起）：沿用当初的命令，在后台运行 */
export async function restartListener(dir: string, record: ListenRecord): Promise<number> {
  if (listenRunning(record)) throw new Error(`${record.name} 已经在监听（进程 ${record.pid}）。`);
  const launch = record.launch;
  const args = launch.args.filter((arg) => arg !== "--background" && arg !== "--background=true");
  return launchListenProcess(dir, record.id, {
    command: launch.command,
    args,
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env },
  });
}

/** 登录后自动拉起：后台运行、不是人手动停的 */
export async function restoreListeners(
  dir: string,
  log: (line: string) => void = (line) => console.log(line),
): Promise<{ restored: string[]; failed: { name: string; error: string }[] }> {
  const result = { restored: [] as string[], failed: [] as { name: string; error: string }[] };
  for (const record of readListenRecords(dir)) {
    if (!record.background || record.stopReason === "user" || listenRunning(record)) continue;
    try {
      const pid = await restartListener(dir, record);
      result.restored.push(record.name);
      log(`[hive] ${record.name}：重新开始监听（后台进程 ${pid}）。`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failed.push({ name: record.name, error: message });
      log(`[hive] ${record.name}：没能重新开始监听：${message}`);
    }
  }
  return result;
}

function printBanner(
  dir: string,
  record: ListenRecord,
  options: { background: boolean; privateHost?: boolean },
): void {
  const pair = readPair(dir, record.id);
  const where = `${record.bind === "0.0.0.0" ? "所有网卡" : record.bind} 的 ${record.port} 端口`;
  console.log(
    `[hive] ${record.name}（${record.provider}，${record.access}）${options.background ? `已在后台运行（进程 ${record.pid}），` : ""}在 ${where} 等 Hive 连进来。`,
  );
  if (pair) {
    console.log(
      "[hive] 把下面这一行贴进 Hive 网页「设置 → 这台电脑 → 接入远端 Agent」，选好房间：",
    );
    console.log(`\n  ${listenConnectionString(record, pair)}\n`);
    console.log(
      `[hive] 接入串里的配对码只能用一次，${new Date(pair.expiresAt).toLocaleString()} 前有效；过期或用掉后运行 hive agents pair ${record.name} 重新生成。`,
    );
    if (record.hive) {
      console.log(
        `[hive] 现在和 Hive「${record.hive.name}」配着对；用这个接入串接入后，它就连不进来了。`,
      );
    }
  } else if (record.hive) {
    console.log(
      `[hive] 已和 Hive「${record.hive.name}」配对，等它连进来。换一个 Hive：hive agents pair ${record.name}`,
    );
  }
  if (options.privateHost) {
    console.log(
      `[hive] 接入串里的 ${record.publicHost} 是内网地址：Hive 不在同一个内网时，加 --public-host 写这台机器的公网 IP 或域名。`,
    );
  }
  console.log(`[hive] 云服务器记得在安全组 / 防火墙里放行 TCP ${record.port}。`);
  if (options.background) {
    console.log(`[hive] 日志：${record.logFile ?? listenLogFile(dir, record.id)}`);
    console.log(`[hive] 查看：hive agents；停下：hive leave ${record.name}`);
  } else {
    console.log("[hive] 按 Ctrl+C 停止；想关掉终端后继续在线，加 --background 在后台运行。");
  }
}

/** hive join --listen … */
export async function listenCommand(
  argv: readonly string[],
  dir = agentListenDir(),
): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(listenUsage);
    return;
  }
  const args = parseListenArgs(argv);
  const backgroundChild = process.env[BACKGROUND_ENV] === "1";
  delete process.env[BACKGROUND_ENV];
  if (args.background && !backgroundChild) return startListenInBackground(dir, args, argv);

  const id = listenId(args.name);
  const existing = readListenRecord(dir, id);
  if (existing && existing.pid !== process.pid && listenRunning(existing)) {
    throw new Error(
      `${args.name} 已经在监听（进程 ${existing.pid}）。先运行 hive leave ${args.name} 停下，或者用 hive agents 查看。`,
    );
  }
  const entry = currentEntry();
  const launch: ListenRecord["launch"] = {
    command: entry.command,
    args: [
      ...entry.args,
      ...argv.filter((arg) => arg !== "--background" && arg !== "--background=true"),
    ],
    cwd: process.cwd(),
    env: launchEnv(process.env),
  };
  const logFile = backgroundChild
    ? (process.env.HIVE_REMOTE_JOIN_LOG ?? listenLogFile(dir, id))
    : null;
  delete process.env.HIVE_REMOTE_JOIN_LOG;
  const record = prepareListenRecord(dir, args, launch, {
    background: backgroundChild || args.background,
    logFile,
    log: (line) => console.log(line),
  });
  if (!record.hive && !readPair(dir, id)) newPair(dir, id);
  const version = runningCodeVersion().package;
  const listener = new AgentListener({
    dir,
    record,
    agent: {
      name: args.name,
      provider: args.provider,
      access: args.access,
      model: args.model,
      version: version.slice(0, 64),
      host: hostname().slice(0, 255),
    },
    launch: bridgeLauncher({
      entry,
      passthrough: args.passthrough,
      cwd: process.cwd(),
    }),
  });
  await listener.start();
  const exit = (code: number) => {
    // 等前面的输出都写出去再退
    process.stderr.write("", () => process.stdout.write("", () => process.exit(code)));
  };
  listener.onStopped = () => exit(0);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      console.log("[hive] 正在停止：Agent 正常离线后退出。");
      void listener.stop(signal === "SIGINT" ? "user" : "system").finally(() => exit(0));
    });
  }
  if (backgroundChild) {
    // 后台运行的：登记登录项，电脑重启后由 hive agents restore 重新开始监听
    const login = ensureLoginRestore(remoteJoinsDir(), [entry.command, ...entry.args]);
    if (login.status === "registered")
      console.log(`[hive] 已登记登录项，电脑重启后自动重新开始监听：${login.file}`);
    else if (login.status === "failed")
      console.warn(`[hive] 没能登记登录项（${login.file}）：${login.error}`);
  }
  if (!backgroundChild) {
    const guessed = args.publicHost === undefined ? guessPublicHost(args.bind) : undefined;
    printBanner(dir, record, { background: false, privateHost: guessed?.private ?? false });
  } else {
    // 后台进程的输出进日志：接入串由拉起它的前台命令打印，这里只记一行
    console.log(
      `[hive] ${new Date().toISOString()} 开始在 ${record.bind}:${record.port} 监听（进程 ${process.pid}）。`,
    );
  }
}

/** 是不是 hive join --listen（cli.ts 据此分流） */
export function isListenJoin(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--listen" || arg.startsWith("--listen="));
}
