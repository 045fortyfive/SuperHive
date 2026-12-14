/**
 * /remote/:key/ws：本机网页看别人的房间时的实时连接，本机 Hive 在后面另开一条连到对方 /ws，两边逐条转接
 * （docs/research/remote-rooms-native-ui.md「看房间的连接」「WebSocket 逐条转接」）。
 *
 * - 网页发来的第一条必须是 participant.join：token 按本机房主凭据核对（不认 joinToken），username 要和
 *   guest-rooms.json 里记的一样；然后本机 Hive 开一条到对方的连接，用访客令牌发 participant.join，
 *   不带 background（这条就是「你在看」）；
 * - 网页发来的其他消息：第一步只放行 room.switch、presence.heartbeat、message.ack，别的丢掉；
 * - 对方推来的：events.ts 校验、清理后再转，不认识的、本机才有的类型丢掉；
 * - 每条连接每秒最多转 50 个事件，超了断开（4429），网页重连后补拉；
 * - 每台对方最多 4 条看房间的连接，多了断最早的那条（4409 remote-paused），网页显示「已暂停实时更新，点一下继续」。
 *
 * 关闭码（给网页）：
 * - 4401 remote-ended：在那边的身份结束了（对方说的，或者本机 purge 了这台）；不要重连
 * - 4403 remote-forbidden：不是本机房主、名字对不上；不要重连
 * - 4404 remote-unknown：编号对不上、这台没有访客身份（老版本加入的）；不要重连
 * - 4400 remote-rejected：对方拒绝了这次加入（房间不在了之类，看前面那条 error 事件）；不要自动重连
 * - 4408 remote-join-timeout：10 秒内没发 participant.join
 * - 4409 remote-paused：这台看房间的连接太多，断了最早的；点一下再连
 * - 4429 remote-flood：对方推得太快；重连后补拉
 * - 4502 remote-closed / remote-unreachable：对方断了、连不上；按退避重连
 * 断开之前（4401、4403、4404、4502 连不上时）会先发一条 { type: "error", code: "REMOTE_…" }。
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import {
  REMOTE_KEY_PATTERN,
  clientEventSchema,
  participantJoinEventSchema,
  serverText,
  type ServerTextKey,
} from "@superhive/protocol";
import { wsText } from "../texts.js";
import { REMOTE_ERRORS } from "./errors.js";
import { cleanRemoteEvent } from "./events.js";
import { PeerError, type PeerErrorCode, type RemotePeers } from "./peers.js";

/** 每条看房间的连接每秒最多转多少个事件 */
export const RELAY_EVENTS_PER_SECOND = 50;
/** 每台对方最多几条看房间的连接 */
export const RELAY_VIEWERS_PER_PEER = 4;
/** 连上以后多久内要发 participant.join */
const JOIN_TIMEOUT_MS = 10_000;
/** 加入还没完成时先收着的消息（心跳之类）最多几条 */
const PENDING_MAX = 16;

export const RELAY_CLOSE = {
  rejected: 4400,
  ended: 4401,
  forbidden: 4403,
  unknown: 4404,
  joinTimeout: 4408,
  paused: 4409,
  flood: 4429,
  closed: 4502,
} as const;

/** 网页能发给对方的（第一步） */
const FROM_WEB = new Set(["room.switch", "presence.heartbeat", "message.ack"]);

export type RemoteSocketOptions = {
  peers: RemotePeers;
  isOwner: (request: FastifyRequest, token?: string) => boolean;
  onViewed?: (key: string, roomId: string) => void;
  /** 测试里改 */
  eventsPerSecond?: number;
  viewersPerPeer?: number;
};

type Viewer = { pause(): void };

function closeFor(code: PeerErrorCode): { code: number; reason: string } {
  if (code === "ENDED") return { code: RELAY_CLOSE.ended, reason: "remote-ended" };
  if (code === "UNKNOWN_PEER" || code === "NO_IDENTITY")
    return { code: RELAY_CLOSE.unknown, reason: "remote-unknown" };
  if (code === "BLOCKED" || code === "SELF")
    return { code: RELAY_CLOSE.forbidden, reason: "remote-forbidden" };
  return { code: RELAY_CLOSE.closed, reason: "remote-unreachable" };
}

export function registerRemoteSocket(app: FastifyInstance, options: RemoteSocketOptions): void {
  const { peers } = options;
  const perSecond = options.eventsPerSecond ?? RELAY_EVENTS_PER_SECOND;
  const maxViewers = options.viewersPerPeer ?? RELAY_VIEWERS_PER_PEER;
  const viewers = new Map<string, Viewer[]>();

  app.get<{ Params: { key: string } }>(
    "/remote/:key/ws",
    { websocket: true },
    (socket: WebSocket, request) => {
      const key = request.params.key;
      let state: "waiting" | "connecting" | "open" | "closed" = "waiting";
      let upstream: WebSocket | undefined;
      /** 对方说身份结束了（SESSION_EXPIRED、SESSION_REVOKED） */
      let ended = false;
      const pending: unknown[] = [];
      /** await 之后再看（TS 会把 state 收窄成 await 之前的值） */
      const isClosed = () => state === "closed";
      let windowStart = Date.now();
      let windowCount = 0;

      const send = (event: unknown) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
      };
      const sendError = (code: string, text: ServerTextKey) =>
        send({ type: "error", code, ...wsText(serverText(text)) });

      const viewer: Viewer = {
        pause: () => finish(RELAY_CLOSE.paused, "remote-paused"),
      };
      const leave = () => {
        const list = viewers.get(key);
        if (!list) return;
        const index = list.indexOf(viewer);
        if (index >= 0) list.splice(index, 1);
        if (!list.length) viewers.delete(key);
      };

      function finish(code: number, reason: string) {
        if (state === "closed") return;
        state = "closed";
        clearTimeout(joinTimer);
        leave();
        if (upstream) {
          upstream.removeAllListeners("message");
          upstream.close(1000);
        }
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING)
          socket.close(code, reason);
      }

      const joinTimer = setTimeout(
        () => finish(RELAY_CLOSE.joinTimeout, "remote-join-timeout"),
        JOIN_TIMEOUT_MS,
      );

      const forbid = () => {
        sendError("REMOTE_OWNER_ONLY", "error.remote.ownerOnly");
        finish(RELAY_CLOSE.forbidden, "remote-forbidden");
      };

      const fromWeb = (data: unknown) => {
        const parsed = clientEventSchema.safeParse(data);
        if (!parsed.success || !FROM_WEB.has(parsed.data.type) || !upstream) return;
        const event = parsed.data;
        if (upstream.readyState === upstream.OPEN) upstream.send(JSON.stringify(event));
        if (event.type === "room.switch") options.onViewed?.(key, event.roomId);
      };

      const fromPeer = (raw: WebSocket.RawData) => {
        if (state !== "open") return;
        let data: unknown;
        try {
          data = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const cleaned = cleanRemoteEvent(data);
        if (!cleaned) return;
        const now = Date.now();
        if (now - windowStart >= 1_000) {
          windowStart = now;
          windowCount = 0;
        }
        windowCount += 1;
        if (windowCount > perSecond) {
          finish(RELAY_CLOSE.flood, "remote-flood");
          return;
        }
        if (cleaned.dropped > 0)
          request.log.warn(
            { remote: { key, dropped: cleaned.dropped } },
            "remote snapshot items dropped",
          );
        const event = cleaned.event;
        if (
          event.type === "error" &&
          (event.code === "SESSION_EXPIRED" || event.code === "SESSION_REVOKED")
        )
          ended = true;
        send(event);
      };

      const join = async (data: unknown) => {
        const parsed = participantJoinEventSchema.safeParse(data);
        if (
          !parsed.success ||
          parsed.data.participantType !== "human" ||
          !options.isOwner(request, parsed.data.token)
        ) {
          forbid();
          return;
        }
        if (!REMOTE_KEY_PATTERN.test(key)) {
          sendError(REMOTE_ERRORS.UNKNOWN_PEER.code, REMOTE_ERRORS.UNKNOWN_PEER.text);
          finish(RELAY_CLOSE.unknown, "remote-unknown");
          return;
        }
        const entry = peers.byKey(key);
        if (entry?.username && entry.username !== parsed.data.username) {
          sendError("REMOTE_WRONG_NAME", "error.remote.ownerOnly");
          finish(RELAY_CLOSE.forbidden, "remote-forbidden");
          return;
        }
        state = "connecting";
        clearTimeout(joinTimer);
        let opened: WebSocket;
        try {
          opened = await peers.openSocket(key);
        } catch (error) {
          const code = error instanceof PeerError ? error.code : "UNREACHABLE";
          if (isClosed()) return;
          sendError(REMOTE_ERRORS[code].code, REMOTE_ERRORS[code].text);
          const close = closeFor(code);
          finish(close.code, close.reason);
          return;
        }
        // 连对方的时候网页已经走了
        if (isClosed()) {
          opened.close(1000);
          return;
        }
        const record = peers.byKey(key);
        if (!record?.token || !record.username) {
          opened.close(1000);
          sendError(REMOTE_ERRORS.ENDED.code, REMOTE_ERRORS.ENDED.text);
          finish(RELAY_CLOSE.ended, "remote-ended");
          return;
        }
        upstream = opened;
        upstream.on("message", fromPeer);
        upstream.on("close", (code) => {
          if (state === "closed") return;
          if (ended || code === RELAY_CLOSE.ended) finish(RELAY_CLOSE.ended, "remote-ended");
          else if (code === 1008) finish(RELAY_CLOSE.rejected, "remote-rejected");
          else finish(RELAY_CLOSE.closed, "remote-closed");
        });
        // 每台最多几条：多了断最早的那条
        const list = viewers.get(key) ?? [];
        list.push(viewer);
        viewers.set(key, list);
        while (list.length > maxViewers) list[0]!.pause();

        state = "open";
        upstream.send(
          JSON.stringify({
            type: "participant.join",
            username: record.username,
            participantType: "human",
            roomId: parsed.data.roomId,
            token: record.token,
          }),
        );
        options.onViewed?.(key, parsed.data.roomId);
        for (const item of pending.splice(0)) fromWeb(item);
      };

      socket.on("message", (raw: WebSocket.RawData) => {
        if (state === "closed") return;
        let data: unknown;
        try {
          data = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (state === "waiting") {
          void join(data);
          return;
        }
        if (state === "connecting") {
          if (pending.length < PENDING_MAX) pending.push(data);
          return;
        }
        fromWeb(data);
      });
      socket.on("close", () => finish(1000, "closed"));
      socket.on("error", () => undefined);
    },
  );
}
