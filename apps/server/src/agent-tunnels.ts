/**
 * 接入的远端 Agent（设置 → 这台电脑 → 接入远端 Agent）：Hive 主动连出去的长连接。
 *
 * Hive 跑在没有公网地址的电脑上时，公网机器上的 Agent 连不进来；远端改成监听（hive join --listen），
 * 由 Hive 拨过去：
 * 1. 房主贴远端打印的接入串（地址、证书指纹、一次性配对码），选好房间。
 * 2. Hive 用接入串里的指纹认远端的自签名证书（不按 CA 校验），出示自己生成的密钥和配对码完成配对；
 *    之后每次连接只出示密钥，远端只认这一个 Hive。
 * 3. Hive 给远端 Agent 建一个只能进这一个房间的访客 Agent 会话（AccessStore.createRemoteAgentSession），
 *    把令牌经这条连接交给远端（grant）；远端拉起 Agent，Agent 连远端本机的回环端口，
 *    远端把每条 TCP 连接变成这条长连接里的一条流，Hive 这边把流原样交给自己的 HTTP 服务（ingress）。
 * 4. 断线后按退避自动重连，Hive 重启后照样连回；远端不认了（删了配对）就停下，等房主重新接入。
 *
 * 隧道里来的请求没有对端地址、带着 agentTunnel 标记，一律不算本机；app.ts 再按 tunnelOf 只放行
 * Agent 用得到的接口，并要求用的是 Hive 交给这个远端的那份凭证。
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import type Database from "better-sqlite3";
import WebSocket from "ws";
import {
  serverText,
  zhText,
  type AgentTunnel,
  type AgentTunnelState,
  type CreateAgentTunnelRequest,
  type ServerText,
  type UpdateAgentTunnelRequest,
} from "@superhive/protocol";
import type { AccessStore } from "./access-store.js";
import {
  CLOSE,
  ConnectionStringError,
  MAX_MESSAGE_BYTES,
  TUNNEL_PATH,
  TUNNEL_PROTOCOL,
  TunnelMux,
  certFingerprint,
  formatAddress,
  keepAlive,
  listenerMessageSchema,
  newHiveKey,
  parseConnectionString,
  parseControl,
  type DialerMessage,
  type ListenerMessage,
  type TunnelAgent,
  type TunnelBridge,
  type TunnelStream,
} from "./agent-tunnel.js";
import { HiveError } from "./database.js";
import type { SecretBox } from "./im/secret-box.js";

type TunnelRow = {
  id: string;
  host: string;
  port: number;
  fingerprint: string | null;
  key_sealed: string;
  name: string;
  provider: string | null;
  access: string | null;
  model: string | null;
  version: string | null;
  remote_host: string | null;
  room_id: string | null;
  session_id: string | null;
  token_sealed: string | null;
  enabled: number;
  halted: string | null;
  last_error: string | null;
  last_error_text: string | null;
  created_at: string;
  updated_at: string;
  last_connected_at: string | null;
};

type Target = { host: string; port: number; fingerprint: string | null };

/** 一次拨号：证书指纹对不上、远端报的错、连接本身的错，关闭时据此说清原因 */
type Attempt = {
  opened: boolean;
  mismatch: boolean;
  error?: Error;
  remoteError?: Extract<ListenerMessage, { type: "error" }>;
};

/** 一条连接（每个接入的远端一个） */
type Link = {
  id: string;
  state: AgentTunnelState;
  socket?: WebSocket | undefined;
  attempt?: Attempt | undefined;
  mux?: TunnelMux | undefined;
  stopKeepAlive?: (() => void) | undefined;
  helloTimer?: NodeJS.Timeout | undefined;
  retryTimer?: NodeJS.Timeout | undefined;
  attempts: number;
  bridge: TunnelBridge | null;
  connectedAt: string | null;
  nextRetryAt: string | null;
};

type Logger = {
  info: (object: object, message: string) => void;
  warn: (object: object, message: string) => void;
};

export type AgentTunnelManagerOptions = {
  db: Database.Database;
  access: AccessStore;
  secrets: SecretBox;
  /** 远端开过来的一条流：交给 HTTP 服务（app.server.emit("connection", stream)） */
  ingress: (stream: TunnelStream) => void;
  roomExists: (roomId: string) => boolean;
  /** 房间里能不能用这个名字（没有同名成员；ownSessionId 是它自己现在的会话，同名但就是它自己算能用） */
  nameAvailable: (roomId: string, name: string, ownSessionId: string | undefined) => boolean;
  /** 撤销了远端 Agent 的会话（换房间、删除、重新配对）：断开它现在的连接 */
  endSession: (sessionId: string) => void;
  /** 远端界面上显示是哪个 Hive 连着它 */
  hive: { name: string; version: string };
  onChange?: () => void;
  log?: Logger;
  /** 以下给测试用 */
  retry?: { minMs: number; maxMs: number };
  pairTimeoutMs?: number;
  helloTimeoutMs?: number;
  keepAliveMs?: number;
};

const NAME_PATTERN = /^[\p{L}\p{N}_.-]{1,32}$/u;

function now(): string {
  return new Date().toISOString();
}

function errorReason(error: Error | undefined): string {
  if (!error) return "";
  const code = (error as NodeJS.ErrnoException).code;
  return code ?? error.message;
}

export class AgentTunnelManager {
  private readonly links = new Map<string, Link>();
  /** 流 → 远端（app.ts 的 onRequest 据此认出隧道来的请求是哪个远端的） */
  private readonly streams = new WeakMap<object, string>();
  /** 正在配对的地址：同一个地址同时只配一次 */
  private readonly pairing = new Set<string>();
  private closing = false;

  constructor(private readonly options: AgentTunnelManagerOptions) {
    options.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_tunnels (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        fingerprint TEXT,
        key_sealed TEXT NOT NULL,
        name TEXT NOT NULL,
        provider TEXT,
        access TEXT,
        model TEXT,
        version TEXT,
        remote_host TEXT,
        room_id TEXT,
        session_id TEXT,
        token_sealed TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        halted TEXT,
        last_error TEXT,
        last_error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_connected_at TEXT,
        UNIQUE(host, port)
      );
    `);
  }

  /* ---------- 读 ---------- */

  list(): AgentTunnel[] {
    return this.rows().map((row) => this.view(row));
  }

  get(id: string): AgentTunnel | undefined {
    const row = this.row(id);
    return row ? this.view(row) : undefined;
  }

  /** 这条连接（TunnelStream）是哪个远端的；不是隧道来的、或远端已经删掉时为 undefined */
  tunnelOf(socket: object): { id: string; sessionId: string | undefined } | undefined {
    const id = this.streams.get(socket);
    if (!id) return undefined;
    const row = this.row(id);
    return row ? { id, sessionId: row.session_id ?? undefined } : undefined;
  }

  /* ---------- 启停 ---------- */

  /** Hive 启动：把开着的都连上 */
  start(): void {
    for (const row of this.rows()) {
      if (row.enabled && !row.halted) this.connect(this.link(row.id));
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    const sockets: WebSocket[] = [];
    for (const link of this.links.values()) {
      this.clearTimers(link);
      if (link.socket) sockets.push(link.socket);
      this.teardown(link);
    }
    this.links.clear();
    await Promise.all(sockets.map((socket) => closeSocket(socket, 1001, "hive stopping")));
  }

  /* ---------- 改 ---------- */

  /** 贴接入串接入：配对成功才记下来；配对没成功不留任何东西 */
  async add(input: CreateAgentTunnelRequest): Promise<AgentTunnel> {
    let info;
    try {
      info = parseConnectionString(input.connection);
    } catch (error) {
      throw new HiveError("AGENT_TUNNEL_CONNECTION", connectionText(error));
    }
    if (!info.code) {
      throw new HiveError("AGENT_TUNNEL_NO_CODE", serverText("error.agentTunnel.noCode"));
    }
    if (!this.options.roomExists(input.roomId)) {
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    }
    const address = formatAddress(info.host, info.port);
    const existing = this.rowByAddress(info.host, info.port);
    const existingLink = existing ? this.links.get(existing.id) : undefined;
    if (this.pairing.has(address) || (existing && existingLink?.state === "connected")) {
      throw new HiveError(
        "AGENT_TUNNEL_DUPLICATE",
        serverText("error.agentTunnel.duplicate", {
          address,
          name: existing?.name ?? info.name ?? "",
        }),
      );
    }
    const ownSession =
      existing?.room_id === input.roomId ? (existing.session_id ?? undefined) : undefined;
    const wanted = input.name ?? info.name;
    if (wanted && !this.options.nameAvailable(input.roomId, wanted, ownSession)) {
      throw new HiveError(
        "AGENT_TUNNEL_NAME_TAKEN",
        serverText("error.agentTunnel.nameTaken", { name: wanted }),
      );
    }

    const key = existing ? this.options.secrets.open(existing.key_sealed) : newHiveKey();
    const target: Target = {
      host: info.host,
      port: info.port,
      fingerprint: info.fingerprint ?? null,
    };
    this.pairing.add(address);
    // 旧的那条（没连上，在重连或停着）先停下，配对用这一条新的
    if (existingLink) {
      this.stop(existingLink);
      existingLink.state = "connecting";
    }
    let paired: { socket: WebSocket; welcome: Extract<ListenerMessage, { type: "welcome" }> };
    try {
      paired = await this.pair(target, key, info.code);
    } catch (error) {
      if (existing?.enabled && !existing.halted && !this.closing)
        this.connect(this.link(existing.id));
      throw error;
    } finally {
      this.pairing.delete(address);
    }

    const name = input.name ?? paired.welcome.agent.name;
    if (!NAME_PATTERN.test(name) || !this.options.nameAvailable(input.roomId, name, ownSession)) {
      void closeSocket(paired.socket, 1000, "name taken");
      if (existing?.enabled && !existing.halted) this.connect(this.link(existing.id));
      throw new HiveError(
        "AGENT_TUNNEL_NAME_TAKEN",
        serverText("error.agentTunnel.nameTaken", { name }),
      );
    }

    const id = existing?.id ?? randomUUID();
    const { session, token } = this.options.access.createRemoteAgentSession(input.roomId, name);
    const agent = paired.welcome.agent;
    const at = now();
    const sealedKey = existing?.key_sealed ?? this.options.secrets.seal(key);
    const sealedToken = this.options.secrets.seal(token);
    if (existing) {
      this.options.db
        .prepare(
          `UPDATE agent_tunnels SET fingerprint = ?, name = ?, provider = ?, access = ?, model = ?,
             version = ?, remote_host = ?, room_id = ?, session_id = ?, token_sealed = ?, enabled = 1,
             halted = NULL, last_error = NULL, last_error_text = NULL, updated_at = ?, last_connected_at = ?
           WHERE id = ?`,
        )
        .run(
          target.fingerprint,
          name,
          agent.provider,
          agent.access,
          agent.model,
          agent.version,
          agent.host,
          input.roomId,
          session.id,
          sealedToken,
          at,
          at,
          id,
        );
    } else {
      this.options.db
        .prepare(
          `INSERT INTO agent_tunnels(
             id, host, port, fingerprint, key_sealed, name, provider, access, model, version, remote_host,
             room_id, session_id, token_sealed, enabled, created_at, updated_at, last_connected_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          id,
          target.host,
          target.port,
          target.fingerprint,
          sealedKey,
          name,
          agent.provider,
          agent.access,
          agent.model,
          agent.version,
          agent.host,
          input.roomId,
          session.id,
          sealedToken,
          at,
          at,
          at,
        );
    }
    // 重新配对那几秒里房主把原来那条删了：行已经不在，这条连接没处记，关掉、不留会话
    if (!this.row(id)) {
      void closeSocket(paired.socket, 1000, "removed while pairing");
      this.endSession(session.id);
      throw new HiveError("AGENT_TUNNEL_NOT_FOUND", serverText("error.agentTunnel.notFound"));
    }
    // 先记下新会话再撤旧的：撤销会触发 syncSessions，那时这一行已经指向新会话
    if (existing?.session_id && existing.session_id !== session.id)
      this.endSession(existing.session_id);
    this.options.log?.info(
      { tunnel: id, address, room: input.roomId, name },
      "agent tunnel paired",
    );
    this.adopt(this.link(id), paired.socket, paired.welcome);
    this.changed();
    return this.view(this.row(id)!);
  }

  update(id: string, patch: UpdateAgentTunnelRequest): AgentTunnel {
    const row = this.row(id);
    if (!row)
      throw new HiveError("AGENT_TUNNEL_NOT_FOUND", serverText("error.agentTunnel.notFound"));
    if (patch.roomId !== undefined && patch.roomId !== row.room_id) {
      if (!this.options.roomExists(patch.roomId)) {
        throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
      }
      if (!this.options.nameAvailable(patch.roomId, row.name, undefined)) {
        throw new HiveError(
          "AGENT_TUNNEL_NAME_TAKEN",
          serverText("error.agentTunnel.nameTaken", { name: row.name }),
        );
      }
      const { session, token } = this.options.access.createRemoteAgentSession(
        patch.roomId,
        row.name,
      );
      this.options.db
        .prepare(
          "UPDATE agent_tunnels SET room_id = ?, session_id = ?, token_sealed = ?, updated_at = ? WHERE id = ?",
        )
        .run(patch.roomId, session.id, this.options.secrets.seal(token), now(), id);
      if (row.session_id) this.endSession(row.session_id);
      const link = this.links.get(id);
      if (link) this.sendGrant(link);
    }
    if (patch.enabled === false && row.enabled) {
      this.options.db
        .prepare("UPDATE agent_tunnels SET enabled = 0, updated_at = ? WHERE id = ?")
        .run(now(), id);
      const link = this.links.get(id);
      if (link) {
        // 先让远端停掉 Agent 再断开；重新连上时按 grant 再拉起来
        this.sendControl(link, { type: "revoke" });
        this.stop(link);
        link.state = "disabled";
      }
    } else if (
      patch.enabled === true &&
      (!row.enabled || row.halted || this.links.get(id)?.state !== "connected")
    ) {
      this.options.db
        .prepare("UPDATE agent_tunnels SET enabled = 1, halted = NULL, updated_at = ? WHERE id = ?")
        .run(now(), id);
      const link = this.link(id);
      this.stop(link);
      link.attempts = 0;
      this.connect(link);
    }
    this.changed();
    return this.view(this.row(id)!);
  }

  /** 删除：请远端解除配对（停掉 Agent、忘掉这个 Hive），撤销它在房间里的会话 */
  remove(id: string): void {
    const row = this.row(id);
    if (!row)
      throw new HiveError("AGENT_TUNNEL_NOT_FOUND", serverText("error.agentTunnel.notFound"));
    const link = this.links.get(id);
    if (link) {
      const socket = link.socket;
      const connected = link.state === "connected";
      this.clearTimers(link);
      this.teardown(link);
      this.links.delete(id);
      if (socket) {
        if (connected) sendJson(socket, { type: "unpair" } satisfies DialerMessage);
        void closeSocket(socket, 1000, "removed");
      }
    }
    this.options.db.prepare("DELETE FROM agent_tunnels WHERE id = ?").run(id);
    if (row.session_id) this.endSession(row.session_id);
    this.options.log?.info({ tunnel: id }, "agent tunnel removed");
    this.changed();
  }

  /**
   * 房主在成员列表里移除了它、房间被删了：会话没了的远端不再待在房间里（请远端停掉 Agent，配对保留，
   * 房主可以在设置里给它另选房间）。暂停不算，恢复后照常
   */
  syncSessions(): void {
    let changed = false;
    for (const row of this.rows()) {
      if (!row.session_id) continue;
      const session = this.options.access.getSession(row.session_id);
      if (session && !session.revokedAt && session.roomId === row.room_id) continue;
      this.options.db
        .prepare(
          "UPDATE agent_tunnels SET room_id = NULL, session_id = NULL, token_sealed = NULL, updated_at = ? WHERE id = ?",
        )
        .run(now(), row.id);
      const link = this.links.get(row.id);
      if (link) this.sendControl(link, { type: "revoke" });
      changed = true;
    }
    if (changed) this.changed();
  }

  /* ---------- 连接 ---------- */

  private dial(target: Target, attempt: Attempt): WebSocket {
    const socket = new WebSocket(`wss://${formatAddress(target.host, target.port)}${TUNNEL_PATH}`, {
      perMessageDeflate: false,
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: 15_000,
      headers: { "user-agent": `superhive/${this.options.hive.version}` },
      // 有指纹时认指纹（远端是自签名证书）；没有指纹时按正常的证书校验（远端挂了正式证书）
      ...(target.fingerprint ? { rejectUnauthorized: false } : {}),
    });
    socket.binaryType = "nodebuffer";
    if (target.fingerprint) {
      const expected = target.fingerprint;
      // 'upgrade' 在 'open' 之前：指纹不对就在发出任何密钥之前断开
      socket.once("upgrade", (response: IncomingMessage) => {
        const cert = (response.socket as TLSSocket).getPeerX509Certificate?.();
        if (!cert || certFingerprint(cert.raw) !== expected) {
          attempt.mismatch = true;
          socket.terminate();
        }
      });
    }
    socket.on("open", () => {
      attempt.opened = true;
    });
    socket.on("error", (error) => {
      attempt.error ??= error;
    });
    return socket;
  }

  private hello(key: string, pair?: string): DialerMessage {
    return {
      type: "hello",
      protocol: TUNNEL_PROTOCOL,
      key,
      ...(pair ? { pair } : {}),
      hive: { name: this.options.hive.name.slice(0, 200), version: this.options.hive.version },
    };
  }

  /** 配对：一条单独的连接，出示配对码，等远端的 welcome；成功后这条连接直接转给长连接用 */
  private pair(
    target: Target,
    key: string,
    code: string,
  ): Promise<{ socket: WebSocket; welcome: Extract<ListenerMessage, { type: "welcome" }> }> {
    const address = formatAddress(target.host, target.port);
    return new Promise((resolve, reject) => {
      const attempt: Attempt = { opened: false, mismatch: false };
      const socket = this.dial(target, attempt);
      let settled = false;
      const fail = (text: ServerText) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.terminate();
        reject(new HiveError("AGENT_TUNNEL_PAIR_FAILED", text));
      };
      const timer = setTimeout(
        () => fail(serverText("error.agentTunnel.timeout", { address })),
        this.options.pairTimeoutMs ?? 20_000,
      );
      socket.on("open", () => sendJson(socket, this.hello(key, code)));
      socket.on("message", (data, isBinary) => {
        if (isBinary || settled) return;
        const message = parseControl(listenerMessageSchema, data.toString());
        if (!message) return fail(serverText("error.agentTunnel.timeout", { address }));
        if (message.type === "error") {
          return fail(serverText("error.agentTunnel.rejected", { reason: message.message }));
        }
        if (message.type !== "welcome") return;
        if (message.protocol !== TUNNEL_PROTOCOL) {
          return fail(
            serverText("error.agentTunnel.rejected", { reason: `protocol ${message.protocol}` }),
          );
        }
        settled = true;
        clearTimeout(timer);
        resolve({ socket, welcome: message });
      });
      socket.on("close", (closeCode, reason) => {
        if (attempt.mismatch) return fail(serverText("error.agentTunnel.fingerprint", { address }));
        if (closeCode === CLOSE.unauthorized) {
          return fail(
            serverText("error.agentTunnel.rejected", {
              reason: attempt.remoteError?.message ?? (reason.toString() || String(closeCode)),
            }),
          );
        }
        fail(
          serverText("error.agentTunnel.unreachable", {
            address,
            reason: errorReason(attempt.error) || reason.toString() || String(closeCode),
          }),
        );
      });
    });
  }

  private connect(link: Link): void {
    if (this.closing) return;
    const row = this.row(link.id);
    if (!row || !row.enabled || row.halted) return;
    const attempt: Attempt = { opened: false, mismatch: false };
    const socket = this.dial(
      { host: row.host, port: row.port, fingerprint: row.fingerprint },
      attempt,
    );
    link.socket = socket;
    link.attempt = attempt;
    link.state = "connecting";
    link.nextRetryAt = null;
    socket.on("open", () => {
      let key: string;
      try {
        key = this.options.secrets.open(row.key_sealed);
      } catch {
        socket.terminate();
        return;
      }
      sendJson(socket, this.hello(key));
      link.helloTimer = setTimeout(() => {
        attempt.error ??= new Error("no welcome");
        socket.terminate();
      }, this.options.helloTimeoutMs ?? 20_000);
    });
    this.wire(link, socket, attempt);
    this.changed();
  }

  /** 配对用的那条连接已经收到 welcome：转给长连接 */
  private adopt(
    link: Link,
    socket: WebSocket,
    welcome: Extract<ListenerMessage, { type: "welcome" }>,
  ): void {
    socket.removeAllListeners("message");
    socket.removeAllListeners("close");
    if (socket.readyState !== WebSocket.OPEN) {
      this.scheduleRetry(link);
      return;
    }
    const attempt: Attempt = { opened: true, mismatch: false };
    socket.on("error", (error) => {
      attempt.error ??= error;
    });
    link.socket = socket;
    link.attempt = attempt;
    this.wire(link, socket, attempt);
    this.welcome(link, socket, welcome);
  }

  private wire(link: Link, socket: WebSocket, attempt: Attempt): void {
    socket.on("message", (data, isBinary) => {
      if (link.socket !== socket) return;
      if (isBinary) {
        link.mux?.receive(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
        return;
      }
      const message = parseControl(listenerMessageSchema, data.toString());
      if (!message) {
        socket.close(CLOSE.protocol, "bad control message");
        return;
      }
      if (message.type === "welcome") {
        if (message.protocol === TUNNEL_PROTOCOL) this.welcome(link, socket, message);
        else {
          attempt.remoteError = {
            type: "error",
            code: "version",
            message: `protocol ${message.protocol} (this Hive speaks ${TUNNEL_PROTOCOL})`,
          };
          socket.close(CLOSE.protocol, "protocol version");
        }
      } else if (message.type === "status") {
        link.bridge = message.bridge;
        this.changed();
      } else attempt.remoteError = message;
    });
    socket.on("close", (code, reason) =>
      this.closed(link, socket, attempt, code, reason.toString()),
    );
  }

  private welcome(
    link: Link,
    socket: WebSocket,
    message: Extract<ListenerMessage, { type: "welcome" }>,
  ): void {
    if (link.mux) return;
    if (link.helloTimer) clearTimeout(link.helloTimer);
    link.helloTimer = undefined;
    link.state = "connected";
    link.attempts = 0;
    link.connectedAt = now();
    link.bridge = message.bridge;
    this.saveAgent(link.id, message.agent);
    link.mux = new TunnelMux({
      opener: false,
      send: (frame, done) => {
        if (socket.readyState !== WebSocket.OPEN) {
          done?.(new Error("tunnel closed"));
          return;
        }
        socket.send(frame, { binary: true }, done);
      },
      onStream: (stream) => {
        this.streams.set(stream, link.id);
        this.options.ingress(stream);
      },
      onProtocolError: (reason) => {
        this.options.log?.warn({ tunnel: link.id, reason }, "agent tunnel protocol error");
        socket.close(CLOSE.protocol, "protocol error");
      },
    });
    link.stopKeepAlive = keepAlive(socket, {
      ...(this.options.keepAliveMs ? { intervalMs: this.options.keepAliveMs } : {}),
    });
    this.sendGrant(link);
    this.options.log?.info({ tunnel: link.id }, "agent tunnel connected");
    this.changed();
  }

  private closed(
    link: Link,
    socket: WebSocket,
    attempt: Attempt,
    code: number,
    reason: string,
  ): void {
    if (link.socket !== socket) return;
    this.teardown(link);
    if (this.closing || !this.links.has(link.id)) return;
    const row = this.row(link.id);
    if (!row || !row.enabled) {
      link.state = "disabled";
      this.changed();
      return;
    }
    const address = formatAddress(row.host, row.port);
    const remote = attempt.remoteError
      ? serverText("error.agentTunnel.remote", { message: attempt.remoteError.message })
      : undefined;
    if (code === CLOSE.unauthorized || code === CLOSE.unpaired) {
      // 远端不认这个 Hive 了：停下，等房主重新接入（重启 Hive 也不再试）
      link.state = "unauthorized";
      this.options.db
        .prepare("UPDATE agent_tunnels SET halted = 'unauthorized', updated_at = ? WHERE id = ?")
        .run(now(), link.id);
      this.saveError(link.id, serverText("error.agentTunnel.unauthorized"));
      this.options.log?.warn({ tunnel: link.id, code }, "agent tunnel unauthorized");
      this.changed();
      return;
    }
    if (code === CLOSE.replaced) {
      // 另一个 Hive 用同一份配对连上了：这次运行不再抢（不记进库，Hive 重启后会再试）
      link.state = "replaced";
      this.saveError(link.id, serverText("error.agentTunnel.replaced"));
      this.changed();
      return;
    }
    const text = attempt.mismatch
      ? serverText("error.agentTunnel.fingerprint", { address })
      : (remote ??
        (attempt.opened
          ? serverText("error.agentTunnel.closed", {
              reason: reason || errorReason(attempt.error) || String(code),
            })
          : serverText("error.agentTunnel.unreachable", {
              address,
              reason: errorReason(attempt.error) || String(code),
            })));
    this.saveError(link.id, text);
    // 远端是正常退出（重启、升级）就很快再连；其它按退避
    if (code === CLOSE.shutdown) link.attempts = 0;
    this.scheduleRetry(link);
  }

  private scheduleRetry(link: Link): void {
    if (this.closing) return;
    const { minMs, maxMs } = this.options.retry ?? { minMs: 1_000, maxMs: 60_000 };
    const base = Math.min(maxMs, minMs * 2 ** Math.min(link.attempts, 16));
    const delay = Math.round(base * (0.5 + Math.random() * 0.5));
    link.attempts += 1;
    link.state = "retrying";
    link.nextRetryAt = new Date(Date.now() + delay).toISOString();
    if (link.retryTimer) clearTimeout(link.retryTimer);
    link.retryTimer = setTimeout(() => {
      link.retryTimer = undefined;
      this.connect(link);
    }, delay);
    link.retryTimer.unref?.();
    this.changed();
  }

  /** 连接已经断了（或要丢掉）：收拾这条连接上的东西 */
  private teardown(link: Link): void {
    if (link.helloTimer) clearTimeout(link.helloTimer);
    link.helloTimer = undefined;
    link.stopKeepAlive?.();
    link.stopKeepAlive = undefined;
    link.mux?.close();
    link.mux = undefined;
    link.socket = undefined;
    link.attempt = undefined;
    link.bridge = null;
    link.connectedAt = null;
  }

  private clearTimers(link: Link): void {
    if (link.retryTimer) clearTimeout(link.retryTimer);
    link.retryTimer = undefined;
    link.nextRetryAt = null;
  }

  /** 主动断开（不再自动重连）：房主点了断开、重新配对前 */
  private stop(link: Link): void {
    this.clearTimers(link);
    const socket = link.socket;
    this.teardown(link);
    if (socket) void closeSocket(socket, 1000, "disconnect");
    link.state = "disabled";
  }

  private sendGrant(link: Link): void {
    if (link.state !== "connected") return;
    const row = this.row(link.id);
    if (!row) return;
    let token: string | undefined;
    try {
      token = row.token_sealed ? this.options.secrets.open(row.token_sealed) : undefined;
    } catch {
      token = undefined;
    }
    this.sendControl(
      link,
      row.room_id && token
        ? { type: "grant", roomId: row.room_id, name: row.name, token }
        : { type: "revoke" },
    );
  }

  private sendControl(link: Link, message: DialerMessage): void {
    if (link.state !== "connected" || !link.socket) return;
    sendJson(link.socket, message);
  }

  private endSession(sessionId: string): void {
    try {
      this.options.access.revoke(sessionId);
    } catch {
      // 会话已经不在了（房间被删）
    }
    this.options.endSession(sessionId);
  }

  /* ---------- 存储 ---------- */

  private link(id: string): Link {
    let link = this.links.get(id);
    if (!link) {
      link = {
        id,
        state: "connecting",
        attempts: 0,
        bridge: null,
        connectedAt: null,
        nextRetryAt: null,
      };
      this.links.set(id, link);
    }
    return link;
  }

  private rows(): TunnelRow[] {
    return this.options.db
      .prepare("SELECT * FROM agent_tunnels ORDER BY created_at")
      .all() as TunnelRow[];
  }

  private row(id: string): TunnelRow | undefined {
    return this.options.db.prepare("SELECT * FROM agent_tunnels WHERE id = ?").get(id) as
      TunnelRow | undefined;
  }

  private rowByAddress(host: string, port: number): TunnelRow | undefined {
    return this.options.db
      .prepare("SELECT * FROM agent_tunnels WHERE host = ? AND port = ?")
      .get(host, port) as TunnelRow | undefined;
  }

  private saveAgent(id: string, agent: TunnelAgent): void {
    const at = now();
    this.options.db
      .prepare(
        `UPDATE agent_tunnels SET provider = ?, access = ?, model = ?, version = ?, remote_host = ?,
           last_error = NULL, last_error_text = NULL, last_connected_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(agent.provider, agent.access, agent.model, agent.version, agent.host, at, at, id);
  }

  private saveError(id: string, text: ServerText): void {
    this.options.db
      .prepare(
        "UPDATE agent_tunnels SET last_error = ?, last_error_text = ?, updated_at = ? WHERE id = ?",
      )
      .run(zhText(text), JSON.stringify(text), now(), id);
  }

  private view(row: TunnelRow): AgentTunnel {
    const link = this.links.get(row.id);
    const state: AgentTunnelState = !row.enabled
      ? "disabled"
      : row.halted === "unauthorized"
        ? "unauthorized"
        : (link?.state ?? "connecting");
    let lastErrorText: ServerText | undefined;
    try {
      lastErrorText = row.last_error_text
        ? (JSON.parse(row.last_error_text) as ServerText)
        : undefined;
    } catch {
      lastErrorText = undefined;
    }
    const connected = state === "connected" && link;
    return {
      id: row.id,
      address: formatAddress(row.host, row.port),
      name: row.name,
      provider: row.provider,
      access: row.access,
      model: row.model,
      version: row.version,
      remoteHost: row.remote_host,
      roomId: row.room_id,
      state,
      bridge:
        connected && link.bridge
          ? { state: link.bridge.state, ...(link.bridge.error ? { error: link.bridge.error } : {}) }
          : null,
      lastError: connected ? null : row.last_error,
      ...(!connected && lastErrorText ? { lastErrorText } : {}),
      connectedAt: connected ? link.connectedAt : null,
      lastConnectedAt: row.last_connected_at,
      nextRetryAt: state === "retrying" ? (link?.nextRetryAt ?? null) : null,
      createdAt: row.created_at,
    };
  }

  private changed(): void {
    this.options.onChange?.();
  }
}

function sendJson(socket: WebSocket, message: DialerMessage): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

/** 正常关闭，对方一秒内不回关闭帧就直接断 */
function closeSocket(socket: WebSocket, code: number, reason: string): Promise<void> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) return resolve();
    const timer = setTimeout(() => {
      socket.terminate();
      resolve();
    }, 1_000);
    timer.unref?.();
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(code, reason);
    } catch {
      socket.terminate();
    }
  });
}

function connectionText(error: unknown): ServerText {
  if (error instanceof ConnectionStringError) {
    if (error.code === "format") return serverText("error.agentTunnel.format");
    if (error.code === "address") return serverText("error.agentTunnel.address");
    return serverText("error.agentTunnel.incomplete");
  }
  return serverText("error.agentTunnel.format");
}
