/**
 * 别人的房间用本机界面来画（docs/research/remote-rooms-native-ui.md「块 B」）：本机 Hive 连别人 Hive 的底子。
 * 转接（/remote/编号/…）、后台连接（块 C）、以后 Agent 读别人的房间，都从这里发请求、开连接。
 *
 * - 只连 guest-rooms.json 里记着、有访客令牌、身份没结束的那几台；调用方只给编号，给不了地址；
 * - 每次连之前先查地址、固定用查过的 IP（address-guard.ts）；
 * - HTTP：一定带访客令牌，不跟着跳转（跳了就算错），超时，回包按调用方给的上限截断；每台每秒最多 10 个请求；
 * - WebSocket：同样查地址、不跟着跳转，握手超时；
 * - 能力探测：问对方 /api/meta 定档位（full / basic / legacy / too-new），10 分钟内用缓存。
 *
 * 对方发来的东西不可信：这里只管连得安全、回包不超限，回包的形状由调用方按 @superhive/protocol 校验。
 */
import http from "node:http";
import https from "node:https";
import { Readable, Transform } from "node:stream";
import WebSocket from "ws";
import {
  FEDERATION_V,
  compareVersionStrings,
  metaResponseSchema,
  type RemoteTier,
} from "@superhive/protocol";
import type { GuestRecord, GuestRoomsStore } from "../guest-rooms.js";
import {
  PeerAddressError,
  pinnedLookup,
  resolvePeerAddress,
  type AddressGuardOptions,
} from "./address-guard.js";
import { remoteKeyOf } from "./remote-key.js";

export { remoteKeyOf };

/** 连对方、等回包最多多久 */
export const PEER_TIMEOUT_MS = 10_000;
/** 能力探测的结果用多久 */
export const PEER_INFO_TTL_MS = 10 * 60_000;
/** 本机发往每台对方的 HTTP 请求每秒最多几个 */
export const PEER_REQUESTS_PER_SECOND = 10;
/** 排队等配额最多等多久，再久就直接报 RATE_LIMITED */
const PEER_QUEUE_MAX_MS = 2_000;
/** /api/meta 回包上限 */
export const PEER_META_MAX_BYTES = 512 * 1024;
/**
 * 对方 WebSocket 一条事件最大多少：room.snapshot 一次带最近 100 条消息，每条最多 10 万字，
 * 再加成员、任务；超了 ws 会断开，转接层重连后走补拉
 */
export const PEER_SOCKET_MAX_PAYLOAD = 32 * 1024 * 1024;
/** 没有 federation 的对方，至少这个版本才用本机界面的「基础档」（交接码也是这一版才有） */
export const BASIC_MIN_VERSION = "0.9.6";

/**
 * - UNKNOWN_PEER：编号对不上 guest-rooms.json 里的任何一台；
 * - NO_IDENTITY：记着这台，但没有访客令牌（老版本对方只记下了房间）；
 * - ENDED：在那边的身份已经结束；
 * - BAD_PATH：路径不是这台服务器上的（带了别的地址、//、反斜杠）；
 * - UNRESOLVABLE / BLOCKED / SELF：地址检查没过（见 address-guard.ts）；
 * - UNREACHABLE：连不上；TIMEOUT：超时；REDIRECT：对方回了跳转；TOO_LARGE：回包超过上限；
 * - BAD_RESPONSE：回的不像 Hive（不是 JSON、meta 格式不对、WebSocket 握手被拒）；
 * - RATE_LIMITED：这台每秒的请求数用完了，排队也等不及
 */
export type PeerErrorCode =
  | "UNKNOWN_PEER"
  | "NO_IDENTITY"
  | "ENDED"
  | "BAD_PATH"
  | "UNRESOLVABLE"
  | "BLOCKED"
  | "SELF"
  | "UNREACHABLE"
  | "TIMEOUT"
  | "REDIRECT"
  | "TOO_LARGE"
  | "BAD_RESPONSE"
  | "RATE_LIMITED";

export class PeerError extends Error {
  constructor(
    readonly code: PeerErrorCode,
    /** 对方回的 HTTP 状态（REDIRECT、BAD_RESPONSE 时有） */
    readonly status?: number,
  ) {
    super(status === undefined ? code : `${code} (${status})`);
    this.name = "PeerError";
  }
}

export type PeerInfo = {
  key: string;
  origin: string;
  /** 对方 Hive 的版本号：新版在 meta 最外层，0.9.6、0.9.7 在 feedback.version 里；都没有时没有 */
  version?: string;
  hiveId?: string;
  tier: RemoteTier;
  /** 对方报的能力（没有 federation 的是空的）；不认识的照留，用 knownFederationFeatures 取认识的 */
  features: string[];
  checkedAt: number;
};

export type PeerRequestInit = {
  method: "GET" | "PUT" | "POST";
  /** 按 JSON 发 */
  body?: unknown;
  /** 回包最多多少字节，超了就断开、报 TOO_LARGE */
  maxBytes: number;
};

export type RemotePeersOptions = {
  store: GuestRoomsStore;
  /** 本机 Hive 正在听的端口：不连自己 */
  selfPorts: () => readonly number[];
  now?: () => number;
  /** 解析主机名（测试里换掉） */
  resolve?: AddressGuardOptions["resolve"];
  /** 本机网卡上的地址（测试里换掉） */
  localAddresses?: AddressGuardOptions["localAddresses"];
  /**
   * 每个请求、WebSocket 握手多带的头。两台 Hive 在同一台电脑上时（测试、开发），对方会把从本机来的请求
   * 一律当房主；测试里加 x-forwarded-for，对方才按「别的电脑来的访客」对待（见 test-pair.ts）
   */
  headers?: Record<string, string>;
  /** 超时（测试里缩短）；省略用 PEER_TIMEOUT_MS */
  timeoutMs?: number;
  /** 每台每秒最多几个 HTTP 请求（测试里改）；省略用 PEER_REQUESTS_PER_SECOND */
  requestsPerSecond?: number;
};

/** 按 /api/meta 定档位：有 federation 看大版本；没有的看版本号，0.9.6 起是基础档，更老的、认不出的照旧嵌页面 */
export function tierOfMeta(meta: {
  version?: string | undefined;
  feedback?: { version: string } | undefined;
  federation?: { v: number } | undefined;
}): RemoteTier {
  if (meta.federation) return meta.federation.v > FEDERATION_V ? "too-new" : "full";
  const compared = compareVersionStrings(meta.version ?? meta.feedback?.version, BASIC_MIN_VERSION);
  return compared !== undefined && compared >= 0 ? "basic" : "legacy";
}

const isRedirect = (status: number) => status >= 300 && status < 400;

/** 回包超过上限就报错的管道 */
function byteLimit(maxBytes: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) callback(new PeerError("TOO_LARGE"));
      else callback(null, chunk);
    },
  });
}

function toPeerError(error: unknown): PeerError {
  if (error instanceof PeerError) return error;
  if (error instanceof PeerAddressError) return new PeerError(error.problem);
  return new PeerError("UNREACHABLE");
}

/** 超时被断开的请求：收正文时断开报的是 aborted，靠它认出是超时 */
const timedOut = new WeakSet<http.ClientRequest>();

/** 这几个状态的 Response 不能带正文 */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

export class RemotePeers {
  private readonly store: GuestRoomsStore;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly perSecond: number;
  private readonly guard: AddressGuardOptions;
  private readonly extraHeaders: Record<string, string>;
  private readonly infos = new Map<string, PeerInfo>();
  private readonly probing = new Map<string, Promise<PeerInfo>>();
  /** 每台最近开始（或排好要开始）的请求时间 */
  private readonly starts = new Map<string, number[]>();
  private readonly sockets = new Map<string, Set<WebSocket>>();
  private readonly purgeListeners = new Set<(key: string) => void>();
  /** 每台 purge 过几次：purge 之前发出的能力探测，结果不再留 */
  private readonly generations = new Map<string, number>();

  constructor(options: RemotePeersOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? PEER_TIMEOUT_MS;
    this.perSecond = options.requestsPerSecond ?? PEER_REQUESTS_PER_SECOND;
    this.extraHeaders = { ...options.headers };
    // 忘掉了、身份结束了：断开这台的连接，清缓存（附件缓存等经 onPurge 一起清）
    options.store.onChange((origin) => {
      const entry = options.store.get(origin);
      if (!entry || !entry.token || entry.status === "ended") this.purge(remoteKeyOf(origin));
    });
    this.guard = {
      selfPorts: options.selfPorts,
      ...(options.resolve ? { resolve: options.resolve } : {}),
      ...(options.localAddresses ? { localAddresses: options.localAddresses } : {}),
    };
  }

  /** 编号对应的那条记录，不管有没有令牌、身份结束没有 */
  private recordOf(key: string): GuestRecord | undefined {
    return this.store.list().find((entry) => remoteKeyOf(entry.origin) === key);
  }

  /** 编号对应的那台：guest-rooms.json 里有、有令牌、不是 ended；否则 undefined */
  byKey(key: string): GuestRecord | undefined {
    const entry = this.recordOf(key);
    return entry?.token && entry.status !== "ended" ? entry : undefined;
  }

  /** 能连的那台，连不了说清为什么 */
  private usable(key: string): GuestRecord & { token: string } {
    const entry = this.recordOf(key);
    if (!entry) throw new PeerError("UNKNOWN_PEER");
    if (entry.status === "ended") throw new PeerError("ENDED");
    if (!entry.token) throw new PeerError("NO_IDENTITY");
    return entry as GuestRecord & { token: string };
  }

  /**
   * 问对方 /api/meta 定档位：连上时问一次，10 分钟内用缓存，fresh 时重问。同一台同时只问一次。
   * 没有访客令牌的（侧栏里是 legacy）不用问，直接是 legacy；身份结束的报 ENDED
   */
  async info(key: string, options: { fresh?: boolean } = {}): Promise<PeerInfo> {
    const entry = this.recordOf(key);
    if (!entry) throw new PeerError("UNKNOWN_PEER");
    if (entry.status === "ended") throw new PeerError("ENDED");
    if (!entry.token || entry.status === "legacy") {
      return { key, origin: entry.origin, tier: "legacy", features: [], checkedAt: this.now() };
    }
    const cached = this.infos.get(key);
    if (cached && !options.fresh && this.now() - cached.checkedAt < PEER_INFO_TTL_MS) return cached;
    const running = this.probing.get(key);
    if (running) return running;
    const work = this.probe(key).finally(() => this.probing.delete(key));
    this.probing.set(key, work);
    return work;
  }

  private async probe(key: string): Promise<PeerInfo> {
    const generation = this.generations.get(key) ?? 0;
    const { status, body } = await this.request(key, "/api/meta", {
      method: "GET",
      maxBytes: PEER_META_MAX_BYTES,
    });
    const parsed = status === 200 ? metaResponseSchema.safeParse(body) : undefined;
    if (!parsed?.success) throw new PeerError("BAD_RESPONSE", status);
    const meta = parsed.data;
    const version = meta.version ?? meta.feedback?.version;
    const entry = this.recordOf(key);
    const info: PeerInfo = {
      key,
      origin: entry?.origin ?? "",
      ...(version ? { version } : {}),
      ...(meta.hiveId ? { hiveId: meta.hiveId } : {}),
      tier: tierOfMeta(meta),
      features: meta.federation?.features ?? [],
      checkedAt: this.now(),
    };
    // 问的时候被忘掉、清掉了：结果不留
    if (entry && (this.generations.get(key) ?? 0) === generation) this.infos.set(key, info);
    return info;
  }

  /** 路径只能是这台服务器上的：以 / 开头，不能是 //、带反斜杠或者拼出别的地址 */
  private urlOf(entry: GuestRecord, path: string): URL {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
      throw new PeerError("BAD_PATH");
    const url = new URL(path, entry.origin);
    if (url.origin !== entry.origin || url.hash) throw new PeerError("BAD_PATH");
    return url;
  }

  /** 每台每秒最多 perSecond 个：没配额时排队，要等超过 2 秒就报 RATE_LIMITED */
  private async acquire(key: string): Promise<void> {
    const now = this.now();
    const recent = (this.starts.get(key) ?? []).filter((at) => at > now - 1_000);
    let at = now;
    if (recent.length >= this.perSecond) {
      at = recent[recent.length - this.perSecond]! + 1_000;
      if (at - now > PEER_QUEUE_MAX_MS) {
        this.starts.set(key, recent);
        throw new PeerError("RATE_LIMITED");
      }
    }
    recent.push(at);
    this.starts.set(key, recent);
    if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
  }

  /** 发出去，拿到响应头为止：查地址、固定 IP、带令牌、不跟跳转、超时 */
  private async open(
    key: string,
    path: string,
    init: { method: string; body?: unknown; accept: string },
  ): Promise<{ response: http.IncomingMessage; request: http.ClientRequest }> {
    const entry = this.usable(key);
    const url = this.urlOf(entry, path);
    await this.acquire(key);
    let address;
    try {
      address = await resolvePeerAddress(url, this.guard);
    } catch (error) {
      throw toPeerError(error);
    }
    const payload = init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body));
    const headers: Record<string, string> = {
      ...this.extraHeaders,
      accept: init.accept,
      authorization: `Bearer ${entry.token}`,
      ...(payload
        ? { "content-type": "application/json", "content-length": String(payload.length) }
        : {}),
    };
    const client = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const request = client.request(url, {
        method: init.method,
        headers,
        lookup: pinnedLookup(address),
        // 不进连接池：每次都按这次查过的地址连
        agent: false,
        timeout: this.timeoutMs,
      });
      request.on("timeout", () => {
        timedOut.add(request);
        request.destroy(new PeerError("TIMEOUT"));
      });
      request.on("error", (error) => reject(toPeerError(error)));
      request.on("response", (response) => {
        if (isRedirect(response.statusCode ?? 0)) {
          request.destroy();
          reject(new PeerError("REDIRECT", response.statusCode));
          return;
        }
        resolve({ response, request });
      });
      request.end(payload);
    });
  }

  /**
   * 带访客令牌发一个请求，回包按 JSON 解析（空的是 undefined）。地址检查、固定 IP、不跟跳转、
   * 超时、超过 maxBytes 就断，都在这里；回包的形状由调用方校验
   */
  async request(
    key: string,
    path: string,
    init: PeerRequestInit,
  ): Promise<{ status: number; body: unknown }> {
    const { response, request } = await this.open(key, path, {
      method: init.method,
      body: init.body,
      accept: "application/json",
    });
    const status = response.statusCode ?? 0;
    const declared = Number(response.headers["content-length"] ?? "0");
    if (declared > init.maxBytes) {
      request.destroy();
      throw new PeerError("TOO_LARGE", status);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > init.maxBytes) {
          request.destroy();
          throw new PeerError("TOO_LARGE", status);
        }
        chunks.push(chunk);
      }
    } catch (error) {
      throw timedOut.has(request) ? new PeerError("TIMEOUT") : toPeerError(error);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text.trim()) return { status, body: undefined };
    try {
      return { status, body: JSON.parse(text) as unknown };
    } catch {
      throw new PeerError("BAD_RESPONSE", status);
    }
  }

  /**
   * 取附件这类大的：拿到响应头就交出去，正文边收边给，超过 maxBytes 正文流报错断开。
   * 响应头原样带上（调用方只挑自己要的几个转给网页）
   */
  async stream(key: string, path: string, maxBytes: number): Promise<Response> {
    const { response, request } = await this.open(key, path, { method: "GET", accept: "*/*" });
    const status = response.statusCode ?? 0;
    const declared = Number(response.headers["content-length"] ?? "0");
    if (declared > maxBytes) {
      request.destroy();
      throw new PeerError("TOO_LARGE", status);
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (typeof value === "string") headers.set(name, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    }
    if (NULL_BODY.has(status)) {
      request.destroy();
      return new Response(null, { status, headers });
    }
    const limited = response.pipe(byteLimit(maxBytes));
    response.on("error", (error) =>
      limited.destroy(timedOut.has(request) ? new PeerError("TIMEOUT") : toPeerError(error)),
    );
    return new Response(Readable.toWeb(limited) as ReadableStream<Uint8Array>, {
      status,
      headers,
    });
  }

  /**
   * 连对方 /ws：同样查地址、固定 IP，不跟跳转，握手超时；连上（open）才交出去。
   * 交出去的连接已经兜住了 error 事件，断开一律看 close
   */
  async openSocket(key: string): Promise<WebSocket> {
    const entry = this.usable(key);
    const generation = this.generations.get(key) ?? 0;
    const url = new URL("/ws", entry.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    let address;
    try {
      address = await resolvePeerAddress(url, this.guard);
    } catch (error) {
      throw toPeerError(error);
    }
    const socket = new WebSocket(url, {
      followRedirects: false,
      handshakeTimeout: this.timeoutMs,
      maxPayload: PEER_SOCKET_MAX_PAYLOAD,
      lookup: pinnedLookup(address),
      headers: this.extraHeaders,
    });
    // 出错之后 ws 总会接着发 close：调用方看 close 就行，这里兜住 error，免得没人听时整个进程崩掉
    socket.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onUnexpected = (_request: http.ClientRequest, response: http.IncomingMessage) => {
        const status = response.statusCode ?? 0;
        fail(new PeerError(isRedirect(status) ? "REDIRECT" : "BAD_RESPONSE", status));
      };
      const onError = (error: Error) => {
        // ws 握手超时报的是普通 Error：按超时算
        fail(/timed? ?out/i.test(error.message) ? new PeerError("TIMEOUT") : toPeerError(error));
      };
      const cleanup = () => {
        socket.off("open", onOpen);
        socket.off("unexpected-response", onUnexpected);
        socket.off("error", onError);
      };
      const fail = (error: PeerError) => {
        cleanup();
        socket.terminate();
        reject(error);
      };
      socket.on("open", onOpen);
      socket.on("unexpected-response", onUnexpected);
      socket.on("error", onError);
    });
    // 握手期间这台被 purge 了（身份结束、忘掉服务器）：这条不交出去
    if ((this.generations.get(key) ?? 0) !== generation) {
      socket.terminate();
      this.usable(key);
      throw new PeerError("ENDED");
    }
    const open = this.sockets.get(key) ?? new Set<WebSocket>();
    open.add(socket);
    this.sockets.set(key, open);
    socket.once("close", () => {
      open.delete(socket);
      if (!open.size && this.sockets.get(key) === open) this.sockets.delete(key);
    });
    return socket;
  }

  /** 这台现在开着几条 WebSocket（openSocket 开的） */
  openSockets(key: string): number {
    return this.sockets.get(key)?.size ?? 0;
  }

  /** purge 时要一起清的（附件缓存、后台连接这些）；返回取消登记 */
  onPurge(listener: (key: string) => void): () => void {
    this.purgeListeners.add(listener);
    return () => {
      this.purgeListeners.delete(listener);
    };
  }

  /** 身份结束、忘掉服务器时：断开这台的所有连接，清掉能力缓存，通知登记过的（附件缓存等）一起清 */
  purge(key: string): void {
    for (const socket of this.sockets.get(key) ?? []) socket.close(4401, "remote-ended");
    this.sockets.delete(key);
    this.infos.delete(key);
    this.probing.delete(key);
    this.starts.delete(key);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    for (const listener of this.purgeListeners) listener(key);
  }
}
