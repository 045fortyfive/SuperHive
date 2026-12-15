/**
 * 后台连接：每台别人的 Hive 一条，替房主收那边的未读、@ 你、房间变化、被移出
 * （docs/research/remote-rooms-native-ui.md「本机 Hive 怎么连对方」「块 C」）。
 *
 * - 连谁：guest-rooms.json 里有访客令牌、身份没结束、按 /api/meta 能用本机界面（full、basic 档）的每一台；
 *   加入的是最近在本机界面里看过的房间，没看过就是第一个。
 * - 在那边算不算在线：对方报了 presence.background 时加入带 background，对方不把它算在线、不当正在看那个房间；
 *   没报的（没升级的对方）会把你显示成在线，所以只在本机有房主页面开着时连，页面全关 5 分钟后断开。
 * - 收到什么记什么：room.activity、read-state.changed 改侧栏的未读和最近活跃（写回 guest-rooms.json，
 *   攒一秒写一次）；mention，以及加入的那个房间里 message.created 里 @ 你的，记成摘要，按消息 ID 去重，
 *   只放内存，每台最多 50 条；rooms.changed 让 GuestRooms 再问一遍；room.access-ended 把房间拿掉；
 *   身份结束（SESSION_EXPIRED、SESSION_REVOKED、令牌不认了、4401 expired/revoked）标 ended，清掉这台；
 *   结束的是旧令牌、记录里已经换成新令牌（重新加入过）的，只换这条连接。
 * - 对账（30 秒一次，加入、同步、忘掉服务器后马上一次）：新加的连上；令牌、名字变了的换掉重连；
 *   身份结束过、又重新加入的丢掉旧的重新建；忘掉的、没了令牌的断开，排着没发的飞书推送一起删掉（onForget）。
 * - 实时收到的新 @：推给本机房主页面（remote.mention），开着飞书推送时交给 onMention（推飞书私聊，
 *   每台每分钟最多 8 条）。连上时用对方 /api/mentions 补回来的只进摘要，不推。
 * - 断线重连：1、2、4 秒……最长 60 秒；心跳 20 秒一次（对方 45 秒收不到就断开）。
 *
 * 连对方的那一层（地址检查、固定 IP、不跟跳转、带访客令牌）由 LinkPeers 给，就是块 B 的 RemotePeers；
 * 对方推来的一律按本机的 serverEventSchema 校验，不认识的丢掉。
 */
import type WebSocket from "ws";
import {
  REMOTE_MENTION_PREVIEW_MAX,
  chatMessageSchema,
  countsAsUnread,
  knownFederationFeatures,
  remoteMentionSchema,
  serverEventSchema,
  type ChatMessage,
  type GuestRoomEntry,
  type GuestServer,
  type RemoteMention,
  type RemoteTier,
  type ServerEvent,
} from "@superhive/protocol";
import type { GuestRecord, GuestRooms } from "../guest-rooms.js";
import { remoteKeyOf } from "./remote-key.js";

/** 后台连接要用的那几样（块 B 的 RemotePeers 就是这个形状） */
export type LinkPeers = {
  /** 编号对应的那台：有令牌、不是 ended；否则 undefined */
  byKey(key: string): GuestRecord | undefined;
  info(
    key: string,
    options?: { fresh?: boolean },
  ): Promise<{ tier: RemoteTier; features: string[] }>;
  request(
    key: string,
    path: string,
    init: { method: "GET"; maxBytes: number },
  ): Promise<{ status: number; body: unknown }>;
  openSocket(key: string): Promise<WebSocket>;
  purge(key: string): void;
};

export type RemoteMentionNotice = { hiveName: string; roomName: string };

export type RemoteLinksOptions = {
  peers: LinkPeers;
  guestRooms: GuestRooms;
  /** 本机有没有房主页面连着 /ws */
  ownerPagesOpen: () => boolean;
  /** 发给本机所有房主页面 */
  emit: (event: ServerEvent) => void;
  /** 实时收到一条 @ 你的、这台开着飞书推送、没超过每分钟的条数：app.ts 接到 ImHub.notifyOwnerRemoteMention */
  onMention: (mention: RemoteMention, context: RemoteMentionNotice) => void;
  /**
   * 这台不再连了（忘掉、没了令牌、身份结束）：app.ts 接到 ImHub.dropRemoteMentions，
   * 飞书断着时排着还没发出去的 @ 推送跟着删掉，不再发出去
   */
  onForget?: (key: string) => void;
  now?: () => number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  /** 各个间隔（测试里缩短）；省略的用下面的 LINK_* */
  timings?: Partial<LinkTimings>;
};

export type LinkTimings = {
  heartbeatMs: number;
  /** 重连第一次隔多久，之后翻倍 */
  retryBaseMs: number;
  retryMaxMs: number;
  idleMs: number;
  reconcileMs: number;
  flushMs: number;
};

/** 心跳间隔：对方 45 秒收不到就断开 */
export const LINK_HEARTBEAT_MS = 20_000;
/** 重连最长隔多久 */
export const LINK_RETRY_MAX_MS = 60_000;
/** 对方不认后台标记时：本机房主页面全关以后多久断开 */
export const LINK_IDLE_MS = 5 * 60_000;
/** 隔多久对一遍 guest-rooms.json（新加入的、忘掉的、换了令牌的） */
export const LINK_RECONCILE_MS = 30_000;
/** 未读、最近活跃攒多久写一次 guest-rooms.json、推一次 guest-rooms.changed */
export const LINK_FLUSH_MS = 1_000;
/** 每台最多记几条 @ 你的摘要 */
export const LINK_MENTIONS_MAX = 50;
/** 每台每分钟最多推几条到飞书私聊；多的只进本机的提醒 */
export const LINK_PUSHES_PER_MINUTE = 8;
/** 去重记住多少条消息 ID */
const SEEN_MAX = 500;
/** /api/mentions、/api/read-state 回包上限 */
const MENTIONS_MAX_BYTES = 4 * 1024 * 1024;
const READ_STATE_MAX_BYTES = 512 * 1024;
const NAME_MAX = 64;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

type Phase = "idle" | "connecting" | "open" | "retry" | "ended";

type Link = {
  key: string;
  origin: string;
  phase: Phase;
  /** 第几次重连（加入成功清零） */
  attempts: number;
  /** 每次 close 加一：之前发起、还没连完的 connect 一看对不上就作废（换令牌时正在连的那次也算旧的） */
  generation: number;
  socket?: WebSocket | undefined;
  /** 这次连接加入的房间、用的名字和访客令牌（对账时令牌、名字变了就换掉这条） */
  roomId?: string | undefined;
  username?: string;
  token?: string;
  /** 对方认后台标记；还没问过时 undefined */
  background?: boolean;
  tier?: RemoteTier;
  retryTimer?: NodeJS.Timeout | undefined;
  idleTimer?: NodeJS.Timeout | undefined;
  heartbeat?: NodeJS.Timeout | undefined;
  /** 每个房间读到哪（对方 /api/read-state 和 read-state.changed）；连上以后才有 */
  readSeqs?: Map<string, number>;
  /** 每个房间最近一次 room.activity 的 unreadSeq */
  activity: Map<string, number>;
  /** @ 你的摘要，新的在前 */
  mentions: RemoteMention[];
  seen: Set<string>;
  /** 最近推到飞书的时间 */
  pushes: number[];
  /** 攒着还没写回 guest-rooms.json 的房间变化 */
  pendingRooms: Map<string, Partial<Pick<GuestRoomEntry, "unread" | "lastActivityAt">>>;
};

const ENDED_CODES = new Set(["SESSION_EXPIRED", "SESSION_REVOKED", "UNAUTHORIZED"]);

function clip(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
}

/** 正文开头：按 UTF-16 不超过 REMOTE_MENTION_PREVIEW_MAX，不拆开代理对 */
function previewOf(text: string): string {
  let out = "";
  for (const char of text) {
    if (out.length + char.length > REMOTE_MENTION_PREVIEW_MAX) break;
    out += char;
  }
  return out;
}

const errorCode = (error: unknown) =>
  error && typeof error === "object" && "code" in error ? String(error.code) : undefined;

export class RemoteLinks {
  private readonly peers: LinkPeers;
  private readonly guestRooms: GuestRooms;
  private readonly now: () => number;
  private readonly timings: LinkTimings;
  private readonly links = new Map<string, Link>();
  /** 每台最近在本机界面里看过的房间：后台连接下次连时进它 */
  private readonly lastViewed = new Map<string, string>();
  private reconcileTimer: NodeJS.Timeout | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private readonly dirty = new Set<string>();
  private started = false;

  constructor(private readonly options: RemoteLinksOptions) {
    this.peers = options.peers;
    this.guestRooms = options.guestRooms;
    this.now = options.now ?? Date.now;
    this.timings = {
      heartbeatMs: LINK_HEARTBEAT_MS,
      retryBaseMs: 1_000,
      retryMaxMs: LINK_RETRY_MAX_MS,
      idleMs: LINK_IDLE_MS,
      reconcileMs: LINK_RECONCILE_MS,
      flushMs: LINK_FLUSH_MS,
      ...options.timings,
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.reconcile();
    this.reconcileTimer = setInterval(() => this.reconcile(), this.timings.reconcileMs);
    this.reconcileTimer.unref();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    this.flush();
    for (const link of this.links.values()) this.close(link, "idle");
    this.links.clear();
  }

  /** 本机房主页面数变了：app.ts 在 /ws 加入、断开时调 */
  ownerPagesChanged(): void {
    for (const link of this.links.values()) this.evaluate(link);
  }

  /** 最近 @ 你的：每台最多 50 条，新的在前，只在内存里 */
  mentions(key?: string): RemoteMention[] {
    const lists = key
      ? [this.links.get(key)?.mentions ?? []]
      : [...this.links.values()].map((link) => link.mentions);
    return lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** 网页在本机界面里看了这个房间：后台连接下次连时进它 */
  viewed(key: string, roomId: string): void {
    this.lastViewed.set(key, roomId);
  }

  /** 回给页面的一台补上只在内存里的：档位、还没看的 @ 你的条数和在哪几个房间（GuestRooms.setOverlay 用） */
  decorate(server: GuestServer): GuestServer {
    const link = this.links.get(server.key);
    if (!link) return server;
    const unseen = this.unseen(link);
    return {
      ...server,
      ...(link.tier ? { tier: link.tier } : {}),
      mentions: unseen.length,
      mentionRooms: [...new Set(unseen.map((mention) => mention.roomId))],
    };
  }

  /** 对一遍 guest-rooms.json：新加的连上，忘掉的、没了令牌的、身份结束的断开 */
  reconcile(): void {
    if (!this.started) return;
    const wanted = new Set<string>();
    for (const record of this.guestRooms.store.list()) {
      const key = remoteKeyOf(record.origin);
      if (!this.peers.byKey(key) || !record.username) continue;
      wanted.add(key);
      let link = this.links.get(key);
      // 身份结束过的那条：这台又能连了（用新邀请重新加入），丢掉它重新建
      if (link?.phase === "ended") {
        this.links.delete(key);
        link = undefined;
      }
      if (!link) {
        link = {
          key,
          origin: record.origin,
          phase: "idle",
          attempts: 0,
          generation: 0,
          activity: new Map(),
          mentions: [],
          seen: new Set(),
          pushes: [],
          pendingRooms: new Map(),
        };
        this.links.set(key, link);
      }
      // 换了令牌、换了名字：用旧身份连着（或正在连）的那条换掉，evaluate 再用新的连
      if (
        (link.socket || link.phase === "connecting") &&
        link.token &&
        (link.token !== record.token || link.username !== record.username)
      ) {
        this.close(link, "idle");
      }
      this.evaluate(link);
    }
    for (const link of [...this.links.values()]) {
      if (wanted.has(link.key)) continue;
      this.close(link, "idle");
      this.links.delete(link.key);
      this.lastViewed.delete(link.key);
      this.options.onForget?.(link.key);
    }
  }

  /** 该连就连、该断就断 */
  private evaluate(link: Link): void {
    if (!this.started || link.phase === "ended") return;
    const pages = this.options.ownerPagesOpen();
    if (link.background === false && !pages) {
      // 对方不认后台标记：页面全关以后再留 5 分钟
      if (link.socket && !link.idleTimer) {
        link.idleTimer = setTimeout(() => {
          link.idleTimer = undefined;
          if (!this.options.ownerPagesOpen()) this.close(link, "idle");
        }, this.timings.idleMs);
        link.idleTimer.unref();
      }
      return;
    }
    if (link.idleTimer) {
      clearTimeout(link.idleTimer);
      link.idleTimer = undefined;
    }
    if (link.phase === "idle") void this.connect(link);
  }

  private async connect(link: Link): Promise<void> {
    link.phase = "connecting";
    const generation = link.generation;
    const current = () =>
      this.links.get(link.key) === link &&
      link.phase === "connecting" &&
      link.generation === generation;
    try {
      const info = await this.peers.info(link.key);
      if (!current()) return;
      const tierChanged = link.tier !== info.tier;
      link.tier = info.tier;
      if (info.tier !== "full" && info.tier !== "basic") {
        // 太老、太新的：照旧嵌对方页面，不连。十分钟后 reconcile 再问；档位变了才推给页面
        link.phase = "idle";
        if (tierChanged) this.markDirty(link);
        return;
      }
      link.background = knownFederationFeatures(info.features).includes("presence.background");
      if (!link.background && !this.options.ownerPagesOpen()) {
        link.phase = "idle";
        return;
      }
      const record = this.peers.byKey(link.key);
      const roomId = record ? this.roomToJoin(link.key, record) : undefined;
      if (!record?.token || !record.username || !roomId) {
        link.phase = "idle";
        return;
      }
      // 先记下这次用的身份：连的过程中换了令牌，对账就能认出这条是旧的
      link.token = record.token;
      link.username = record.username;
      const socket = await this.peers.openSocket(link.key);
      if (!current()) {
        socket.close(1000, "link-dropped");
        return;
      }
      link.socket = socket;
      link.roomId = roomId;
      socket.on("message", (raw) => this.receive(link, socket, raw));
      socket.on("close", (code, reason) => this.closed(link, socket, code, reason.toString()));
      socket.send(
        JSON.stringify({
          type: "participant.join",
          username: record.username,
          participantType: "human",
          roomId,
          token: record.token,
          ...(link.background ? { background: true } : {}),
        }),
      );
    } catch (error) {
      if (!current()) return;
      const code = errorCode(error);
      if (code === "ENDED") return this.end(link);
      if (code === "UNKNOWN_PEER" || code === "NO_IDENTITY") {
        link.phase = "idle";
        return;
      }
      this.options.log?.("remote link connect failed", { key: link.key, code });
      this.retry(link);
    }
  }

  /** 进哪个房间：最近看过的（还能进的话），不然是列表里第一个 */
  private roomToJoin(key: string, record: GuestRecord): string | undefined {
    const viewed = this.lastViewed.get(key);
    if (viewed && record.rooms.some((room) => room.id === viewed)) return viewed;
    return record.rooms[0]?.id;
  }

  private receive(link: Link, socket: WebSocket, raw: WebSocket.RawData): void {
    if (link.socket !== socket) return;
    let json: unknown;
    try {
      json = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const parsed = serverEventSchema.safeParse(json);
    if (!parsed.success) return;
    const event = parsed.data;
    switch (event.type) {
      case "room.snapshot":
        return this.joined(link);
      case "room.activity":
        return this.activity(
          link,
          event.roomId,
          event.unreadSeq ?? event.latestSeq,
          event.lastActivityAt,
        );
      case "read-state.changed":
        return this.read(link, event.rooms);
      case "rooms.changed":
        void this.guestRooms.refresh(link.origin);
        return;
      case "mention":
        return this.mentioned(
          link,
          {
            roomId: event.roomId,
            messageId: event.messageId,
            seq: event.seq,
            senderName: event.senderName,
            preview: event.preview,
            createdAt: new Date(this.now()).toISOString(),
          },
          true,
        );
      case "message.created":
        if (event.message.roomId === link.roomId && this.mentionsMe(link, event.message))
          this.mentioned(link, this.summaryOf(event.message), true);
        return;
      case "room.access-ended":
      case "room.deleted":
        return this.roomGone(link, event.roomId);
      case "error":
        if (ENDED_CODES.has(event.code)) return this.end(link);
        // 进不去这个房间（被删、归档、不让进）：问一遍对方现在能进哪些，过一会儿换一个再连
        if (event.code.startsWith("ROOM_")) void this.guestRooms.refresh(link.origin);
        return;
      default:
        return;
    }
  }

  /** 加入成功：心跳、补已读位置和 @ 你的、让 GuestRooms 再问一遍（断着的时候可能漏了） */
  private joined(link: Link): void {
    if (link.phase === "open") return;
    link.phase = "open";
    link.attempts = 0;
    if (link.heartbeat) clearInterval(link.heartbeat);
    const socket = link.socket;
    link.heartbeat = setInterval(() => {
      if (socket?.readyState === socket?.OPEN)
        socket?.send(JSON.stringify({ type: "presence.heartbeat" }));
    }, this.timings.heartbeatMs);
    link.heartbeat.unref();
    void this.guestRooms.refresh(link.origin);
    void this.backfill(link, socket);
  }

  private async backfill(link: Link, socket: WebSocket | undefined): Promise<void> {
    const username = link.username;
    if (!username) return;
    const live = () => link.socket === socket && link.phase === "open";
    try {
      const reads = await this.peers.request(link.key, "/api/read-state", {
        method: "GET",
        maxBytes: READ_STATE_MAX_BYTES,
      });
      if (!live()) return;
      const rooms = reads.status === 200 ? (reads.body as { rooms?: unknown })?.rooms : undefined;
      const seqs = new Map<string, number>();
      if (rooms && typeof rooms === "object") {
        for (const [roomId, seq] of Object.entries(rooms)) {
          if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0)
            seqs.set(roomId, seq);
        }
      }
      link.readSeqs = seqs;
      const found = await this.peers.request(
        link.key,
        `/api/mentions?username=${encodeURIComponent(username)}&limit=${LINK_MENTIONS_MAX}`,
        { method: "GET", maxBytes: MENTIONS_MAX_BYTES },
      );
      if (!live()) return;
      const messages =
        found.status === 200 ? (found.body as { messages?: unknown })?.messages : undefined;
      // 旧的先记，新的排在前面；补回来的不推
      for (const item of Array.isArray(messages) ? [...messages].reverse() : []) {
        const message = chatMessageSchema.safeParse(item);
        if (message.success && this.mentionsMe(link, message.data))
          this.mentioned(link, this.summaryOf(message.data), false);
      }
      this.markDirty(link);
    } catch (error) {
      this.options.log?.("remote link backfill failed", { key: link.key, code: errorCode(error) });
    }
  }

  private mentionsMe(link: Link, message: ChatMessage): boolean {
    const me = link.username?.toLocaleLowerCase();
    if (!me || message.deletedAt || !countsAsUnread(message)) return false;
    if (message.senderName.toLocaleLowerCase() === me) return false;
    return message.mentions.some((name) => name.toLocaleLowerCase() === me);
  }

  private summaryOf(message: ChatMessage): Omit<RemoteMention, "key"> {
    return {
      roomId: message.roomId,
      messageId: message.id,
      seq: message.seq,
      senderName: message.senderName,
      preview: message.content,
      createdAt: message.createdAt,
    };
  }

  /** 记一条 @ 你的；live 是实时收到的：推给本机页面，开着推送时交给 onMention */
  private mentioned(link: Link, input: Omit<RemoteMention, "key">, live: boolean): void {
    const record = this.peers.byKey(link.key);
    if (!record || link.seen.has(input.messageId)) return;
    // 对方给的：房间 ID、消息 ID、seq 都按格式校验，名字和正文只当纯文本
    const parsed = remoteMentionSchema.safeParse({
      key: link.key,
      roomId: input.roomId,
      messageId: input.messageId,
      seq: input.seq,
      senderName: clip(input.senderName, NAME_MAX),
      preview: previewOf(input.preview),
      createdAt: input.createdAt,
    });
    if (!parsed.success || !ROOM_ID.test(input.roomId)) return;
    const mention = parsed.data;
    link.seen.add(mention.messageId);
    if (link.seen.size > SEEN_MAX) link.seen.delete(link.seen.values().next().value!);
    // 刚加进来、列表里还没有的房间：照样记，顺手让 GuestRooms 再问一遍房间列表
    const room = record.rooms.find((item) => item.id === mention.roomId);
    if (!room) void this.guestRooms.refresh(link.origin);
    const roomName = room?.name ?? `# ${mention.roomId}`;
    link.mentions = [mention, ...link.mentions]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, LINK_MENTIONS_MAX);
    this.markDirty(link);
    if (!live) return;
    const hiveName = record.name || new URL(record.origin).host;
    this.options.emit({ type: "remote.mention", mention, hiveName, roomName });
    if (record.pushMentions === false) return;
    const now = this.now();
    link.pushes = link.pushes.filter((at) => now - at < 60_000);
    if (link.pushes.length >= LINK_PUSHES_PER_MINUTE) return;
    link.pushes.push(now);
    this.options.onMention(mention, { hiveName, roomName });
  }

  private activity(link: Link, roomId: string, unreadSeq: number, lastActivityAt?: string): void {
    const previous = link.activity.get(roomId);
    link.activity.set(roomId, unreadSeq);
    const change: Partial<Pick<GuestRoomEntry, "unread" | "lastActivityAt">> = {};
    const read = link.readSeqs?.get(roomId);
    // 已读位置还没拿到：只认「又有新消息了」（room.activity 在有人上下线时也会发）
    if (link.readSeqs) change.unread = unreadSeq > (read ?? 0);
    else if (previous !== undefined && unreadSeq > previous) change.unread = true;
    if (lastActivityAt) change.lastActivityAt = lastActivityAt;
    this.stage(link, roomId, change);
  }

  private read(link: Link, rooms: Record<string, number>): void {
    for (const [roomId, seq] of Object.entries(rooms)) {
      const seqs = (link.readSeqs ??= new Map());
      seqs.set(roomId, Math.max(seq, seqs.get(roomId) ?? 0));
      const latest = link.activity.get(roomId);
      this.stage(link, roomId, { unread: latest !== undefined && latest > seqs.get(roomId)! });
    }
    this.markDirty(link);
  }

  /** 失去一个房间：从列表里拿掉，那个房间的 @ 也去掉 */
  private roomGone(link: Link, roomId: string): void {
    const record = this.guestRooms.store.get(link.origin);
    if (record?.rooms.some((room) => room.id === roomId)) {
      this.guestRooms.store.update(link.origin, (current) => ({
        ...current,
        rooms: current.rooms.filter((room) => room.id !== roomId),
      }));
    }
    link.pendingRooms.delete(roomId);
    link.activity.delete(roomId);
    link.mentions = link.mentions.filter((mention) => mention.roomId !== roomId);
    if (this.lastViewed.get(link.key) === roomId) this.lastViewed.delete(link.key);
    this.markDirty(link);
    void this.guestRooms.refresh(link.origin);
  }

  private stage(
    link: Link,
    roomId: string,
    change: Partial<Pick<GuestRoomEntry, "unread" | "lastActivityAt">>,
  ): void {
    if (change.unread === undefined && change.lastActivityAt === undefined) return;
    link.pendingRooms.set(roomId, { ...link.pendingRooms.get(roomId), ...change });
    this.markDirty(link);
  }

  private markDirty(link: Link): void {
    this.dirty.add(link.key);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.timings.flushMs);
    this.flushTimer.unref();
  }

  /** 攒着的房间变化写回 guest-rooms.json，变了的每台推一次 guest-rooms.changed */
  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const keys = [...this.dirty];
    this.dirty.clear();
    for (const key of keys) {
      const link = this.links.get(key);
      if (!link) continue;
      // 忘掉的服务器不能写回来（store.update 会把它加回去）
      let record = this.guestRooms.store.get(link.origin);
      if (!record) continue;
      if (link.pendingRooms.size) {
        const pending = new Map(link.pendingRooms);
        link.pendingRooms.clear();
        const changed = record.rooms.some((room) => {
          const change = pending.get(room.id);
          return (
            change &&
            ((change.unread !== undefined && change.unread !== room.unread) ||
              (change.lastActivityAt !== undefined &&
                change.lastActivityAt !== room.lastActivityAt))
          );
        });
        if (changed) {
          record = this.guestRooms.store.update(link.origin, (current) => ({
            ...current,
            rooms: current.rooms.map((room) => {
              const change = pending.get(room.id);
              return change ? { ...room, ...change } : room;
            }),
          }));
        }
      }
      this.options.emit({ type: "guest-rooms.changed", server: this.guestRooms.view(record) });
    }
  }

  /** 还没看的 @ 你的：比你在那个房间的已读位置新 */
  private unseen(link: Link): RemoteMention[] {
    return link.mentions.filter(
      (mention) => mention.seq > (link.readSeqs?.get(mention.roomId) ?? 0),
    );
  }

  private closed(link: Link, socket: WebSocket, code: number, reason: string): void {
    if (link.socket !== socket) return;
    this.clearSocket(link);
    if (link.phase === "ended" || this.links.get(link.key) !== link) return;
    // 对方断开时说了身份结束（到期、被移出）；暂停的照常过一会儿再连
    if (code === 4401 && (reason === "expired" || reason === "revoked")) return this.end(link);
    // purge（忘掉服务器、身份结束）断开的：还能连就重连，不能就算了
    if (!this.peers.byKey(link.key)) {
      link.phase = "idle";
      return;
    }
    if (link.phase === "idle") return;
    this.retry(link);
  }

  private retry(link: Link): void {
    link.phase = "retry";
    const delay = Math.min(this.timings.retryMaxMs, this.timings.retryBaseMs * 2 ** link.attempts);
    link.attempts += 1;
    if (link.retryTimer) clearTimeout(link.retryTimer);
    link.retryTimer = setTimeout(() => {
      link.retryTimer = undefined;
      if (link.phase !== "retry") return;
      link.phase = "idle";
      this.evaluate(link);
    }, delay);
    link.retryTimer.unref();
  }

  /**
   * 身份结束：标 ended，清掉这台（断开所有连接、附件缓存、记着的 @），不再重连。
   * 结束的是这条连接用的旧令牌、记录里已经换成新令牌（重新加入过）时，只断开这条、按新令牌重连，记录和缓存都不动
   */
  private end(link: Link): void {
    if (link.phase === "ended") return;
    const record = this.guestRooms.store.get(link.origin);
    if (record?.token && record.status !== "ended" && link.token && record.token !== link.token) {
      this.close(link, "idle");
      this.evaluate(link);
      return;
    }
    this.close(link, "ended");
    link.mentions = [];
    link.pendingRooms.clear();
    if (record) {
      this.guestRooms.store.update(link.origin, (current) => ({ ...current, status: "ended" }));
    }
    // 记录改成 ended 时 RemotePeers 已经从 guest-rooms.json 的改动里 purge 过；这里照 LinkPeers 的约定再说一次，purge 本身可以重复
    this.peers.purge(link.key);
    this.options.onForget?.(link.key);
    this.markDirty(link);
    this.flush();
  }

  private clearSocket(link: Link): void {
    if (link.heartbeat) clearInterval(link.heartbeat);
    link.heartbeat = undefined;
    link.socket = undefined;
    link.roomId = undefined;
  }

  /** 断开、清掉定时器，停在 phase */
  private close(link: Link, phase: "idle" | "ended"): void {
    const socket = link.socket;
    this.clearSocket(link);
    link.phase = phase;
    link.generation += 1;
    for (const timer of [link.retryTimer, link.idleTimer]) if (timer) clearTimeout(timer);
    link.retryTimer = undefined;
    link.idleTimer = undefined;
    if (socket && socket.readyState !== socket.CLOSED) socket.close(1000, "link-closed");
  }
}
