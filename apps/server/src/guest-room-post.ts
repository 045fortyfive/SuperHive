/**
 * hive_room_post 发到别的 Hive 上的房间：本机 Hive 用房主在那边的访客身份（guest-rooms.json 里记着的）
 * 连上对方的 WebSocket，像房主在对方页面上发言一样发一条消息，发完就断开。
 *
 * - 对方看到的发送者就是房主的访客身份；对方的规矩照旧（访客 @ Agent 要不要批准、频率限制、防循环），
 *   对方拒绝时把对方的原话带回给 Agent，不静默失败。
 * - 走 WebSocket 而不是新接口：老版本的对方也认（加入、发消息这两步一直都有）。
 * - 对方的回包不可信：不跟跳转、握手 10 秒超时、单条消息最多 8MB，只认需要的几种事件、逐项校验，原话限长去掉控制字符。
 */
import WebSocket from "ws";

/** 连对方 /ws 的工厂：测试里换成带「另一台电脑」请求头的 */
export type GuestSocketFactory = (url: string) => WebSocket;

export const defaultGuestSocket: GuestSocketFactory = (url) =>
  new WebSocket(url, {
    handshakeTimeout: 10_000,
    maxPayload: 8 * 1024 * 1024,
    followRedirects: false,
    perMessageDeflate: false,
  });

/** 整个过程（连上、加入、发出、等对方确认）最多等这么久 */
export const GUEST_POST_TIMEOUT_MS = 20_000;
/** 发出后再看一会儿：对方要不要房主批准才让 Agent 干活 */
const APPROVAL_WAIT_MS = 1_500;
const REMOTE_TEXT_MAX = 500;

export type GuestPostFailure =
  /** 连不上：网络、端口没开、本地网络权限 */
  | { code: "UNREACHABLE"; detail: string }
  /** 回的不像 Hive（/ws 不是 WebSocket、跳转了） */
  | { code: "NOT_A_HIVE"; status: number }
  /** 对方说身份到期、被移出、暂停了 */
  | { code: "ENDED"; remote: string }
  /** 对方拒绝了（不让进这个房间、频率限制、消息太长……） */
  | { code: "REFUSED"; remote: string }
  /** 那边房间里没有在线的被 @ 的 Agent：没发 */
  | { code: "AGENTS_ABSENT"; absent: string[]; online: string[] }
  /** 等不到对方确认：不知道发没发出去 */
  | { code: "TIMEOUT" };

export class GuestPostError extends Error {
  constructor(readonly failure: GuestPostFailure) {
    super(failure.code);
  }
}

export type GuestPostInput = {
  origin: string;
  token: string;
  username: string;
  roomId: string;
  content: string;
  clientMessageId: string;
  /** 消息里 @ 到的名字：发之前核对那边房间里有没有在线的这些 Agent（all 不核对） */
  mentions: readonly string[];
  socket?: GuestSocketFactory;
  timeoutMs?: number;
  approvalWaitMs?: number;
};

export type GuestPostResult = {
  seq: number;
  messageId: string;
  /** 对方要房主批准后 Agent 才会干活（邀请时没勾「允许对方直接让房间里的 Agent 干活」） */
  approval: boolean;
};

/** 对方的原话：只要字符串，去掉控制字符、限长 */
export function remoteText(value: unknown): string {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return clean.length > REMOTE_TEXT_MAX ? `${clean.slice(0, REMOTE_TEXT_MAX - 1)}…` : clean;
}

const ENDED_CODES = new Set([
  "SESSION_EXPIRED",
  "SESSION_REVOKED",
  "SESSION_PAUSED",
  "UNAUTHORIZED",
]);

type Remote = Record<string, unknown>;
const record = (value: unknown): Remote | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Remote) : undefined;

/** 快照里在线的 Agent 名字 */
function onlineAgents(snapshot: Remote): string[] {
  const participants = Array.isArray(snapshot.participants) ? snapshot.participants : [];
  return participants.flatMap((item: unknown) => {
    const participant = record(item);
    if (!participant || participant.type !== "agent") return [];
    if (participant.status !== "online" && participant.status !== "busy") return [];
    return typeof participant.username === "string" ? [remoteText(participant.username)] : [];
  });
}

export function postAsGuest(input: GuestPostInput): Promise<GuestPostResult> {
  const url = `${input.origin.replace(/^http/, "ws")}/ws`;
  const factory = input.socket ?? defaultGuestSocket;
  return new Promise<GuestPostResult>((resolve, reject) => {
    let socket: WebSocket;
    try {
      socket = factory(url);
    } catch (error) {
      reject(new GuestPostError({ code: "UNREACHABLE", detail: errorDetail(error) }));
      return;
    }
    let settled = false;
    let posted: { seq: number; messageId: string } | undefined;
    let approval = false;
    /** 那边会给哪几个 Agent 派活（快照里在线、被 @ 到的）；都看到调用了就不用再等 */
    let expected = new Set<string>();
    const seen = new Set<string>();
    let approvalTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: GuestPostResult | GuestPostError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (approvalTimer) clearTimeout(approvalTimer);
      try {
        socket.close(1000);
      } catch {
        socket.terminate();
      }
      if (result instanceof GuestPostError) reject(result);
      else resolve(result);
    };
    const fail = (failure: GuestPostFailure) => finish(new GuestPostError(failure));
    const timer = setTimeout(
      () => (posted ? finish({ ...posted, approval }) : fail({ code: "TIMEOUT" })),
      input.timeoutMs ?? GUEST_POST_TIMEOUT_MS,
    );

    socket.on("unexpected-response", (_request, response) => {
      fail({ code: "NOT_A_HIVE", status: response.statusCode ?? 0 });
    });
    socket.on("error", (error) => {
      if (posted) finish({ ...posted, approval });
      else fail({ code: "UNREACHABLE", detail: errorDetail(error) });
    });
    socket.on("close", () => {
      if (posted) finish({ ...posted, approval });
      else fail({ code: "UNREACHABLE", detail: "closed" });
    });
    socket.on("open", () => {
      socket.send(
        JSON.stringify({
          type: "participant.join",
          username: input.username,
          participantType: "human",
          roomId: input.roomId,
          token: input.token,
        }),
      );
    });
    let joined = false;
    socket.on("message", (raw) => {
      let event: Remote | undefined;
      try {
        event = record(JSON.parse(raw.toString()));
      } catch {
        return;
      }
      if (!event || typeof event.type !== "string") return;
      if (event.type === "room.access-ended") {
        fail({ code: "ENDED", remote: "" });
        return;
      }
      if (event.type === "error") {
        const code = typeof event.code === "string" ? event.code : "";
        const remote = remoteText(event.message);
        // 发出以后才来的错误只认带着这条 clientMessageId 的（别的是对方页面上别的事）
        if (joined && event.clientMessageId !== input.clientMessageId) return;
        if (posted) return;
        fail(ENDED_CODES.has(code) ? { code: "ENDED", remote } : { code: "REFUSED", remote });
        return;
      }
      if (event.type === "room.snapshot" && !joined) {
        joined = true;
        const online = onlineAgents(event);
        const absent = input.mentions.filter(
          (name) =>
            name.toLocaleLowerCase() !== "all" &&
            !online.some((agent) => agent.toLocaleLowerCase() === name.toLocaleLowerCase()) &&
            // 不是 Agent 的（@ 那边的人）不拦：提醒照常到
            !humanIn(event, name),
        );
        if (absent.length > 0) {
          fail({ code: "AGENTS_ABSENT", absent, online });
          return;
        }
        expected = new Set(
          online
            .map((agent) => agent.toLocaleLowerCase())
            .filter((agent) =>
              input.mentions.some(
                (name) => name.toLocaleLowerCase() === agent || name.toLocaleLowerCase() === "all",
              ),
            ),
        );
        socket.send(
          JSON.stringify({
            type: "message.send",
            clientMessageId: input.clientMessageId,
            content: input.content,
          }),
        );
        return;
      }
      if (event.type === "message.created" && joined && !posted) {
        const message = record(event.message);
        if (!message || message.clientMessageId !== input.clientMessageId) return;
        if (typeof message.id !== "string" || typeof message.seq !== "number") return;
        if (message.roomId !== input.roomId) return;
        posted = { seq: message.seq, messageId: message.id };
        if (expected.size === 0) {
          finish({ ...posted, approval });
          return;
        }
        approvalTimer = setTimeout(
          () => finish({ ...posted!, approval }),
          input.approvalWaitMs ?? APPROVAL_WAIT_MS,
        );
        return;
      }
      if (event.type === "invocation.updated" && posted) {
        const invocation = record(event.invocation);
        if (invocation?.messageId !== posted.messageId) return;
        if (invocation.status === "blocked" && invocation.blockReason === "guest_approval")
          approval = true;
        if (typeof invocation.agentName === "string")
          seen.add(invocation.agentName.toLocaleLowerCase());
        if ([...expected].every((agent) => seen.has(agent))) finish({ ...posted, approval });
      }
    });
  });
}

function humanIn(snapshot: Remote, name: string): boolean {
  const participants = Array.isArray(snapshot.participants) ? snapshot.participants : [];
  return participants.some((item: unknown) => {
    const participant = record(item);
    return (
      participant?.type === "human" &&
      typeof participant.username === "string" &&
      participant.username.toLocaleLowerCase() === name.toLocaleLowerCase()
    );
  });
}

/** 连不上时说清是哪种：拒绝连接、没有路由（Mac 本地网络权限没给时也是这个）、超时 */
function errorDetail(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const message = error instanceof Error ? remoteText(error.message) : "";
  return code && !message.includes(code) ? `${code} ${message}`.trim() : message || "error";
}
