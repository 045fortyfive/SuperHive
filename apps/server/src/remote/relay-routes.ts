/**
 * 别人的房间用本机界面来画：本机网页只连本机 Hive，别人的房间走 /remote/<编号>/…，本机 Hive 换成访客令牌
 * 替它去问对方（docs/research/remote-rooms-native-ui.md「转接」「块 B」）。
 *
 * - GET /remote/:key/source：这台是谁、你在那边叫什么、用本机界面的哪一档（不只问对方，本机先回答）；
 * - GET|PUT /remote/:key/api/…：只放行 whitelist.ts 里的接口，回包校验、清理后再给；
 * - GET /remote/:key/api/attachments/:id：经 attachments.ts，只给图片；
 * - /remote/:key/ws：ws-relay.ts 逐条转接；
 * - 其余 /remote/… 一律 404。
 *
 * 只认本机房主的凭据：本机来的 x-hive-owner（或者 Authorization: Bearer 同一个值），房主设备令牌 hod_。
 * 不认 joinToken：本机 Agent 起的时候拿的就是它；本机房间里的访客当然也不行。
 * 网页带来的请求头一个都不转；访客令牌只在本机 Hive 和对方之间，回给网页的东西里没有。
 */
import { createReadStream } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { REMOTE_KEY_PATTERN, serverText, type RemoteSource } from "@superhive/protocol";
import { errorText } from "../texts.js";
import { RemoteAttachmentError, type RemoteAttachments } from "./attachments.js";
import { REMOTE_ERRORS } from "./errors.js";
import { PeerError, type PeerErrorCode, type RemotePeers } from "./peers.js";
import { cleanLine, matchRemoteRoute, type RelayBase } from "./whitelist.js";
import { registerRemoteSocket } from "./ws-relay.js";

export type RemoteRoutesOptions = {
  peers: RemotePeers;
  /**
   * 是不是本机房主：本机来的 x-hive-owner / Bearer 本次的房主令牌，或者有效的房主设备令牌 hod_。
   * 不认 joinToken。token 给了就只核对它（WebSocket 的 participant.join 里带的）
   */
  isOwner: (request: FastifyRequest, token?: string) => boolean;
  /** 没有时附件一律 404（沙箱、内存数据库） */
  attachments?: RemoteAttachments;
  /** 网页在看别人的哪个房间（加入、room.switch 时）：块 C 接到 RemoteLinks.viewed */
  onViewed?: (key: string, roomId: string) => void;
};

/** 这个请求看来，本机的转接地址 */
export function relayBaseOf(request: FastifyRequest, key: string): RelayBase {
  const host = (request.headers.host ?? "").replace(/[^\w.:[\]-]/g, "") || "localhost";
  const http = `${request.protocol === "https" ? "https" : "http"}://${host}/remote/${key}`;
  return { http, ws: `${http.replace(/^http/, "ws")}/ws` };
}

function sendPeerError(reply: FastifyReply, code: PeerErrorCode) {
  const mapped = REMOTE_ERRORS[code];
  return reply
    .code(mapped.status)
    .header("cache-control", "no-store")
    .send({ ...errorText(serverText(mapped.text)), code: mapped.code });
}

/** 对方回了 4xx：状态照转，错误码和话当纯文本带上（话可能是对方的语言）；5xx 一律 502 */
function sendPeerStatus(reply: FastifyReply, status: number, body: unknown) {
  if (status < 400 || status >= 500) {
    return reply
      .code(502)
      .header("cache-control", "no-store")
      .send({ ...errorText(serverText("error.remote.badResponse")), code: "REMOTE_BAD_RESPONSE" });
  }
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const code = typeof record.code === "string" ? cleanLine(record.code, 64) : "";
  const error = typeof record.error === "string" ? cleanLine(record.error, 500) : "";
  return reply
    .code(status)
    .header("cache-control", "no-store")
    .send({
      error: error || `HTTP ${status}`,
      ...(/^[A-Z][A-Z0-9_]*$/.test(code) ? { code } : {}),
      remote: true,
    });
}

export function registerRemoteRoutes(app: FastifyInstance, options: RemoteRoutesOptions): void {
  const { peers } = options;

  /** 编号格式对、是房主：放行返回 true；不然已经回了 */
  const admit = (request: FastifyRequest<{ Params: { key: string } }>, reply: FastifyReply) => {
    if (!options.isOwner(request)) {
      void reply
        .code(403)
        .send({ ...errorText(serverText("error.remote.ownerOnly")), code: "REMOTE_OWNER_ONLY" });
      return false;
    }
    if (!REMOTE_KEY_PATTERN.test(request.params.key)) {
      void sendPeerError(reply, "UNKNOWN_PEER");
      return false;
    }
    return true;
  };

  app.get<{ Params: { key: string } }>("/remote/:key/source", async (request, reply) => {
    if (!admit(request, reply)) return reply;
    const key = request.params.key;
    try {
      const info = await peers.info(key);
      const entry = peers.byKey(key);
      if (!entry?.username) return sendPeerError(reply, "NO_IDENTITY");
      const hiveName = entry.name ? cleanLine(entry.name, 64) : "";
      const source: RemoteSource = {
        key,
        origin: entry.origin,
        ...(hiveName ? { hiveName } : {}),
        username: entry.username,
        tier: info.tier,
        features: info.features.filter((item) => item.length <= 64).slice(0, 64),
      };
      return reply.header("cache-control", "no-store").send(source);
    } catch (error) {
      if (error instanceof PeerError) return sendPeerError(reply, error.code);
      throw error;
    }
  });

  app.route<{ Params: { key: string; "*": string }; Querystring: Record<string, unknown> }>({
    method: ["GET", "PUT"],
    url: "/remote/:key/api/*",
    handler: async (request, reply) => {
      if (!admit(request, reply)) return reply;
      const key = request.params.key;
      const route = matchRemoteRoute(
        request.method,
        `/api/${request.params["*"]}`,
        request.query ?? {},
        request.body,
      );
      if (route.kind === "not-found") return sendPeerError(reply, "BAD_PATH");
      if (route.kind === "invalid")
        return reply
          .code(400)
          .send({ ...errorText(serverText("error.request.invalid")), code: "REMOTE_INVALID" });
      try {
        if (route.kind === "attachment") {
          if (!options.attachments) return sendPeerError(reply, "BAD_PATH");
          const item = await options.attachments.get(key, route.id);
          return reply
            .header("content-type", item.mime)
            .header("content-length", String(item.size))
            .header(
              "content-disposition",
              `inline; filename*=UTF-8''${encodeURIComponent(item.name)}`,
            )
            .header("x-content-type-options", "nosniff")
            .header("content-security-policy", "default-src 'none'; sandbox")
            .header("cache-control", "private, no-store")
            .header("x-hive-attachment-sha256", item.sha256)
            .send(createReadStream(item.file));
        }
        const { endpoint } = route;
        const result = await peers.request(key, endpoint.path, {
          method: endpoint.method,
          maxBytes: endpoint.maxBytes,
          ...(endpoint.body !== undefined ? { body: endpoint.body } : {}),
        });
        if (result.status < 200 || result.status >= 300)
          return sendPeerStatus(reply, result.status, result.body);
        const cleaned = endpoint.clean(result.body, relayBaseOf(request, key));
        if (!cleaned) {
          request.log.warn(
            { remote: { key, path: request.routeOptions.url, method: request.method } },
            "remote response rejected",
          );
          return sendPeerError(reply, "BAD_RESPONSE");
        }
        if (cleaned.dropped > 0)
          request.log.warn(
            { remote: { key, method: request.method, dropped: cleaned.dropped } },
            "remote response items dropped",
          );
        return reply.header("cache-control", "no-store").send(cleaned.value);
      } catch (error) {
        if (error instanceof PeerError) return sendPeerError(reply, error.code);
        if (error instanceof RemoteAttachmentError) {
          if (error.reason === "UNSUPPORTED")
            return reply.code(415).send({
              ...errorText(serverText("error.remote.unsupported")),
              code: "REMOTE_UNSUPPORTED",
            });
          if (error.reason === "MISMATCH")
            return reply
              .code(502)
              .send({ ...errorText(serverText("error.remote.mismatch")), code: "REMOTE_MISMATCH" });
          return sendPeerStatus(reply, error.status ?? 502, undefined);
        }
        throw error;
      }
    },
  });

  registerRemoteSocket(app, options);

  // 别的 /remote/… 一律 404，不落到网页的兜底页面
  app.route({
    method: ["GET", "PUT", "POST", "DELETE", "PATCH"],
    url: "/remote/*",
    handler: async (_request, reply) =>
      reply
        .code(404)
        .send({ ...errorText(serverText("error.remote.notFound")), code: "REMOTE_NOT_FOUND" }),
  });
}
