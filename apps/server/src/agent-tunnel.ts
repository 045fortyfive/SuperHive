/**
 * 远端 Agent 接入：Hive 留在没有公网地址的电脑上，主动连到公网机器上 `hive join --listen` 开的端口，
 * 在这一条长连接里转发那台机器上 Bridge、Agent CLI 发给 Hive 的请求。这里是两头共用的协议部分：
 *
 * - 接入串：远端打印、贴进 Hive 网页的那一行（地址、TLS 证书指纹、一次性配对码、Agent 名字）
 * - 控制消息：WebSocket 文本帧里的 JSON（配对、认证、派房间、状态）
 * - 多路复用：WebSocket 二进制帧，一条流对应远端回环端口上的一条 TCP 连接；每条流单独做流量控制，
 *   一个大附件不会把其它流（比如 Agent 的房间连接）憋住，也不会在内存里堆满
 *
 * 与 packages/superhive/src/agent-tunnel.ts 相同（两个包分别发布，各带一份；agent-tunnel.test.ts 校验两份一致）。
 * 只用 Node 内置模块和 zod，不依赖各包自己的其他代码。
 */
import { createHash, randomBytes } from "node:crypto";
import { Duplex } from "node:stream";
import { z } from "zod";

export const TUNNEL_PROTOCOL = 1;
/** 远端监听的 WebSocket 路径 */
export const TUNNEL_PATH = "/superhive/agent-tunnel";
export const CONNECTION_SCHEME = "superhive-agent:";

/** WebSocket 关闭码（4000–4999 留给应用） */
export const CLOSE = {
  /** 协议出错（帧格式不对、流号不对） */
  protocol: 4400,
  /** 认证没过：配对码不对或过期、Hive 的密钥对不上 */
  unauthorized: 4401,
  /** 同一个 Hive 又连了一条，旧的让位 */
  replaced: 4409,
  /** Hive 解除了配对 */
  unpaired: 4410,
  /** 远端在退出 */
  shutdown: 4503,
} as const;

/* ---------- 接入串 ---------- */

export type ConnectionInfo = {
  host: string;
  port: number;
  /** TLS 证书指纹：证书 DER 的 SHA-256，base64url；省略时按正常的证书校验（域名加正式证书） */
  fingerprint?: string;
  /** 一次性配对码 */
  code?: string;
  /** 远端 Agent 的名字、运行时（只用来提前显示、查重名，以连上后远端报的为准） */
  name?: string;
  provider?: string;
};

export class ConnectionStringError extends Error {
  constructor(
    readonly code: "format" | "address" | "fingerprint" | "code",
    message: string,
  ) {
    super(message);
    this.name = "ConnectionStringError";
  }
}

const FINGERPRINT_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const HOST_PATTERN =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$|^\d{1,3}(?:\.\d{1,3}){3}$/;
const NAME_PATTERN = /^[\p{L}\p{N}_.-]{1,64}$/u;

/** 证书指纹：证书 DER 的 SHA-256，base64url（43 个字符） */
export function certFingerprint(der: Buffer): string {
  return createHash("sha256").update(der).digest("base64url");
}

/** 新的一次性配对码（128 位随机） */
export function newPairCode(): string {
  return randomBytes(16).toString("base64url");
}

/** Hive 配对时生成、之后每次连接出示的密钥（256 位随机） */
export function newHiveKey(): string {
  return randomBytes(32).toString("base64url");
}

export function hashHiveKey(key: string): string {
  return createHash("sha256").update(`superhive-agent-tunnel\0${key}`).digest("hex");
}

function hostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

export function formatAddress(host: string, port: number): string {
  return `${hostForUrl(host)}:${port}`;
}

export function formatConnectionString(info: ConnectionInfo): string {
  const params = new URLSearchParams();
  if (info.fingerprint) params.set("fp", info.fingerprint);
  if (info.code) params.set("code", info.code);
  if (info.name) params.set("name", info.name);
  if (info.provider) params.set("provider", info.provider);
  const query = params.toString();
  return `superhive-agent://${formatAddress(info.host, info.port)}${query ? `?${query}` : ""}`;
}

/** 解析「主机:端口」；IPv6 要带方括号 */
export function parseAddress(text: string): { host: string; port: number } {
  const value = text.trim();
  const match =
    /^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/.exec(value) ?? /^([^:\s/]+):(\d{1,5})$/.exec(value);
  const port = match ? Number(match[2]) : NaN;
  const host = match?.[1]?.toLowerCase() ?? "";
  const ipv6 = value.startsWith("[");
  if (
    !match ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (!ipv6 && !HOST_PATTERN.test(host)) ||
    (!ipv6 && /^\d+(\.\d+){3}$/.test(host) && host.split(".").some((part) => Number(part) > 255))
  ) {
    throw new ConnectionStringError(
      "address",
      `地址格式不对：${value}（应为 主机:端口，例如 203.0.113.5:7443）`,
    );
  }
  return { host, port };
}

export function parseConnectionString(text: string): ConnectionInfo {
  const value = text.trim();
  if (!value.toLowerCase().startsWith(`${CONNECTION_SCHEME}//`)) {
    throw new ConnectionStringError(
      "format",
      "接入串应以 superhive-agent:// 开头：请贴远端运行 hive join --listen 时打印的那一行",
    );
  }
  const rest = value.slice(CONNECTION_SCHEME.length + 2);
  const queryAt = rest.indexOf("?");
  const authority = (queryAt === -1 ? rest : rest.slice(0, queryAt)).replace(/\/+$/, "");
  const params = new URLSearchParams(queryAt === -1 ? "" : rest.slice(queryAt + 1));
  const { host, port } = parseAddress(authority);
  const info: ConnectionInfo = { host, port };
  const fingerprint = params.get("fp");
  if (fingerprint !== null) {
    if (!FINGERPRINT_PATTERN.test(fingerprint)) {
      throw new ConnectionStringError("fingerprint", "证书指纹格式不对：接入串可能没复制完整");
    }
    info.fingerprint = fingerprint;
  }
  const code = params.get("code");
  if (code !== null) {
    if (!CODE_PATTERN.test(code)) {
      throw new ConnectionStringError("code", "配对码格式不对：接入串可能没复制完整");
    }
    info.code = code;
  }
  const name = params.get("name");
  if (name !== null && NAME_PATTERN.test(name)) info.name = name;
  const provider = params.get("provider");
  if (provider !== null && /^[a-z0-9-]{1,32}$/.test(provider)) info.provider = provider;
  return info;
}

/* ---------- 控制消息（WebSocket 文本帧） ---------- */

const agentNameSchema = z.string().regex(NAME_PATTERN);

export const tunnelAgentSchema = z.object({
  name: agentNameSchema,
  provider: z.string().max(32),
  access: z.string().max(16),
  model: z.string().max(200).nullable(),
  /** 远端 superhive 的版本 */
  version: z.string().max(64),
  /** 远端机器的名字（hostname），界面上区分是哪台 */
  host: z.string().max(255),
});
export type TunnelAgent = z.infer<typeof tunnelAgentSchema>;

/** 远端 Agent 进程（Bridge）的状态：waiting 还没派房间；running 进程在跑（连没连上房间由 Hive 自己看） */
export const tunnelBridgeSchema = z.object({
  state: z.enum(["waiting", "starting", "running", "restarting", "stopped"]),
  pid: z.number().int().positive().optional(),
  /** 最近一次异常退出的原因（日志最后几行） */
  error: z.string().max(4000).optional(),
});
export type TunnelBridge = z.infer<typeof tunnelBridgeSchema>;

/** Hive → 远端 */
export const dialerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    /** 配对时是新生成的，之后每次连接出示同一个 */
    key: z.string().min(32).max(128),
    /** 一次性配对码：只在配对那一次带 */
    pair: z.string().max(128).optional(),
    hive: z.object({ name: z.string().max(200), version: z.string().max(64) }),
  }),
  /** 让 Agent 用这个名字、凭这个令牌进这个房间；和现在的一样就什么都不做 */
  z.object({
    type: z.literal("grant"),
    roomId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    name: agentNameSchema,
    token: z.string().min(16).max(256),
  }),
  /** 不再让它待在房间里：停掉 Agent 进程，配对保留 */
  z.object({ type: z.literal("revoke") }),
  /** 解除配对：停掉 Agent 进程、忘掉这个 Hive 的密钥，之后要重新配对 */
  z.object({ type: z.literal("unpair") }),
]);
export type DialerMessage = z.infer<typeof dialerMessageSchema>;

/** 远端 → Hive */
export const listenerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    protocol: z.number().int(),
    agent: tunnelAgentSchema,
    /** 这次连接完成了配对（配对码已用掉） */
    paired: z.boolean(),
    bridge: tunnelBridgeSchema,
  }),
  z.object({ type: z.literal("status"), bridge: tunnelBridgeSchema }),
  z.object({
    type: z.literal("error"),
    code: z.enum(["unauthorized", "pair_expired", "paired_elsewhere", "protocol", "version"]),
    message: z.string().max(2000),
  }),
]);
export type ListenerMessage = z.infer<typeof listenerMessageSchema>;

export function parseControl<T>(schema: z.ZodType<T>, raw: string): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/* ---------- 多路复用（WebSocket 二进制帧） ---------- */

/**
 * 帧：1 字节类型 + 4 字节流号（大端）+ 内容。
 * 只有远端开流（它回环端口上来一条连接就开一条），流号是奇数、只增不减。
 */
export const FRAME = { open: 1, data: 2, end: 3, reset: 4, window: 5 } as const;
type FrameType = (typeof FRAME)[keyof typeof FRAME];
const HEADER_BYTES = 5;
/** 每条流的初始窗口：对方最多替这条流缓存这么多还没读走的数据 */
export const STREAM_WINDOW = 256 * 1024;
/** 一帧最多带多少数据 */
export const MAX_FRAME_DATA = 32 * 1024;
/** 同时最多几条流（Agent 的房间连接、Hive 工具、附件上传下载加起来远用不了这么多） */
export const MAX_STREAMS = 128;
/** WebSocket 单条消息上限：数据帧加帧头，控制消息也远小于它 */
export const MAX_MESSAGE_BYTES = MAX_FRAME_DATA + 1024;

export function encodeFrame(type: FrameType, id: number, payload?: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(HEADER_BYTES + (payload?.length ?? 0));
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(id, 1);
  if (payload) payload.copy(frame, HEADER_BYTES);
  return frame;
}

export function decodeFrame(
  frame: Buffer,
): { type: number; id: number; payload: Buffer } | undefined {
  if (frame.length < HEADER_BYTES) return undefined;
  return {
    type: frame.readUInt8(0),
    id: frame.readUInt32BE(1),
    payload: frame.subarray(HEADER_BYTES),
  };
}

function u32(value: number): Buffer {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

export type FrameSender = (frame: Buffer, done?: (error?: Error) => void) => void;

type MuxLink = {
  readonly alive: boolean;
  send: FrameSender;
  forget(id: number): void;
  protocolError(message: string): void;
};

/**
 * 隧道里的一条流：一端是远端回环端口上的 TCP 连接，另一端交给 Hive 的 HTTP 服务。
 * 写出去的数据受对方给的窗口限制，窗口用完就等对方读走、还回额度；收到的数据读走后才把额度还给对方。
 */
export class TunnelStream extends Duplex {
  /** HTTP 服务按 socket.remoteAddress 判断请求从哪来：隧道里的连接没有地址，永远不算本机 */
  readonly remoteAddress = undefined;
  /** 标明这是隧道里的连接（判断本机请求时据此直接拒绝，不只靠没有地址） */
  readonly agentTunnel = true;
  private sendWindow = STREAM_WINDOW;
  private receiveWindow = STREAM_WINDOW;
  /** 已读走、还没还给对方的额度 */
  private credit = 0;
  private pending: { data: Buffer; done: (error?: Error | null) => void }[] = [];
  private finalCallback: ((error?: Error | null) => void) | undefined;
  private endSent = false;
  private endReceived = false;
  private resetByPeer = false;
  private idleMs = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly link: MuxLink,
    readonly id: number,
  ) {
    super({ allowHalfOpen: false });
  }

  /**
   * 和 net.Socket 一样：这么久没有数据来往就发 timeout 事件（HTTP 服务靠它关掉闲置的 keep-alive 连接），0 关掉。
   * 没有 TCP 层的设置可做，setNoDelay、setKeepAlive 什么都不做
   */
  setTimeout(ms: number, callback?: () => void): this {
    this.idleMs = Math.max(0, ms);
    if (callback) {
      if (this.idleMs === 0) this.off("timeout", callback);
      else this.once("timeout", callback);
    }
    this.touch();
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.idleMs > 0 && !this.destroyed) {
      this.idleTimer = setTimeout(() => this.emit("timeout"), this.idleMs);
      this.idleTimer.unref();
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    if (chunk.length === 0) return done();
    this.touch();
    this.pending.push({ data: chunk, done });
    this.flush();
  }

  override _final(done: (error?: Error | null) => void) {
    if (this.pending.length === 0) {
      this.sendEnd();
      done();
      return;
    }
    this.finalCallback = done;
  }

  override _read() {
    if (this.credit >= STREAM_WINDOW / 4) this.returnCredit();
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.link.forget(this.id);
    const clean = this.endSent && this.endReceived;
    if (!clean && !this.resetByPeer && this.link.alive) {
      this.link.send(encodeFrame(FRAME.reset, this.id));
    }
    this.pending = [];
    this.finalCallback = undefined;
    done(error);
  }

  /** @internal 收到对方的数据 */
  receiveData(payload: Buffer): void {
    if (this.endReceived) return;
    if (payload.length > this.receiveWindow) {
      this.link.protocolError(`stream ${this.id} exceeded its window`);
      return;
    }
    this.receiveWindow -= payload.length;
    this.credit += payload.length;
    this.touch();
    // 读得跟得上：攒够四分之一窗口一起还（不用每帧都回一帧）；读不动了等 _read 再还，对方用完窗口就停下。
    // 没还的最多四分之一窗口，对方手上始终还有大半个窗口可用，不会因此卡住
    if (this.push(payload) && this.credit >= STREAM_WINDOW / 4) this.returnCredit();
  }

  /** @internal 对方读走了数据，还回额度 */
  receiveWindowUpdate(increment: number): void {
    this.sendWindow += increment;
    // 对方还回来的不会比发过去的多：窗口超过初始大小说明对方乱发
    if (increment === 0 || this.sendWindow > STREAM_WINDOW) {
      this.link.protocolError(`stream ${this.id} window overflow`);
      return;
    }
    this.flush();
  }

  /** @internal 对方写完了 */
  receiveEnd(): void {
    if (this.endReceived) return;
    this.endReceived = true;
    this.push(null);
  }

  /** @internal 对方放弃了这条流（连接断了、出错了） */
  receiveReset(): void {
    this.resetByPeer = true;
    this.destroy();
  }

  private flush(): void {
    while (this.pending.length > 0 && this.sendWindow > 0 && this.link.alive) {
      const head = this.pending[0]!;
      const size = Math.min(head.data.length, this.sendWindow, MAX_FRAME_DATA);
      const part = head.data.subarray(0, size);
      head.data = head.data.subarray(size);
      this.sendWindow -= size;
      const last = head.data.length === 0;
      if (last) this.pending.shift();
      this.link.send(encodeFrame(FRAME.data, this.id, part), last ? head.done : undefined);
    }
    if (this.pending.length === 0 && this.finalCallback) {
      const done = this.finalCallback;
      this.finalCallback = undefined;
      this.sendEnd();
      done();
    }
  }

  private sendEnd(): void {
    if (this.endSent) return;
    this.endSent = true;
    this.link.send(encodeFrame(FRAME.end, this.id));
  }

  private returnCredit(): void {
    const credit = this.credit;
    this.credit = 0;
    this.receiveWindow += credit;
    if (this.link.alive) this.link.send(encodeFrame(FRAME.window, this.id, u32(credit)));
  }
}

export class TunnelBusyError extends Error {
  constructor() {
    super(`too many concurrent streams (max ${MAX_STREAMS})`);
    this.name = "TunnelBusyError";
  }
}

/**
 * 一条 WebSocket 上的多路复用。opener 一侧（远端）开流，另一侧（Hive）收到 OPEN 时由 onStream 接手。
 * 连接断了调用 close()：所有流就地结束，不再往外发帧。
 */
export class TunnelMux {
  private readonly streams = new Map<number, TunnelStream>();
  private nextId = 1;
  private lastPeerId = 0;
  private closed = false;
  private readonly link: MuxLink;

  constructor(
    private readonly options: {
      send: FrameSender;
      /** 这一侧负责开流（远端） */
      opener: boolean;
      /** 对方开了一条流（Hive 一侧） */
      onStream?: (stream: TunnelStream) => void;
      /** 对方发的帧不合协议：调用方应断开整条连接 */
      onProtocolError?: (message: string) => void;
      maxStreams?: number;
    },
  ) {
    const closed = () => this.closed;
    this.link = {
      get alive() {
        return !closed();
      },
      send: (frame, done) => {
        if (this.closed) {
          done?.(new Error("tunnel closed"));
          return;
        }
        options.send(frame, done);
      },
      forget: (id) => {
        this.streams.delete(id);
      },
      protocolError: (message) => this.fail(message),
    };
  }

  get size(): number {
    return this.streams.size;
  }

  /** 开一条新流（只有 opener 一侧能开） */
  open(): TunnelStream {
    if (!this.options.opener) throw new Error("only the opener side can open streams");
    if (this.closed) throw new Error("tunnel closed");
    if (this.streams.size >= (this.options.maxStreams ?? MAX_STREAMS)) throw new TunnelBusyError();
    const id = this.nextId;
    this.nextId += 2;
    const stream = new TunnelStream(this.link, id);
    this.streams.set(id, stream);
    this.options.send(encodeFrame(FRAME.open, id));
    return stream;
  }

  /** 收到一个二进制帧 */
  receive(raw: Buffer): void {
    if (this.closed) return;
    const frame = decodeFrame(raw);
    if (!frame) return this.fail("short frame");
    const { type, id, payload } = frame;
    if (type === FRAME.open) {
      if (this.options.opener || id % 2 !== 1 || id <= this.lastPeerId) {
        return this.fail(`unexpected open for stream ${id}`);
      }
      this.lastPeerId = id;
      if (!this.options.onStream || this.streams.size >= (this.options.maxStreams ?? MAX_STREAMS)) {
        this.options.send(encodeFrame(FRAME.reset, id));
        return;
      }
      const stream = new TunnelStream(this.link, id);
      this.streams.set(id, stream);
      this.options.onStream(stream);
      return;
    }
    const stream = this.streams.get(id);
    switch (type) {
      case FRAME.data:
        stream?.receiveData(payload);
        return;
      case FRAME.end:
        stream?.receiveEnd();
        return;
      case FRAME.reset:
        stream?.receiveReset();
        return;
      case FRAME.window:
        if (payload.length !== 4) return this.fail("bad window frame");
        stream?.receiveWindowUpdate(payload.readUInt32BE(0));
        return;
      default:
        return this.fail(`unknown frame type ${type}`);
    }
  }

  /** 连接断了：所有流就地结束 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stream of [...this.streams.values()]) stream.destroy();
    this.streams.clear();
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.options.onProtocolError?.(message);
    this.close();
  }
}

/* ---------- 心跳 ---------- */

type PingSocket = {
  ping(): void;
  terminate(): void;
  on(event: "pong", listener: () => void): unknown;
  off(event: "pong", listener: () => void): unknown;
};

/**
 * 每 intervalMs 发一次 ping，连着两轮没收到 pong 就断开（调用方随后重连）。
 * 两次检查之间隔得远超过间隔，说明电脑刚睡醒：这条连接多半已经没了，直接断开重连，不等两轮超时。
 */
export function keepAlive(
  socket: PingSocket,
  options: { intervalMs?: number; now?: () => number } = {},
): () => void {
  const interval = options.intervalMs ?? 20_000;
  const now = options.now ?? Date.now;
  let lastPong = now();
  let lastTick = now();
  const onPong = () => {
    lastPong = now();
  };
  socket.on("pong", onPong);
  const timer = setInterval(() => {
    const at = now();
    const slept = at - lastTick > interval * 3;
    lastTick = at;
    if (slept || at - lastPong > interval * 2 + 5_000) {
      socket.terminate();
      return;
    }
    try {
      socket.ping();
    } catch {
      socket.terminate();
    }
  }, interval);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    socket.off("pong", onPong);
  };
}
