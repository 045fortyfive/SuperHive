/**
 * 附近的 SuperHive 的接口（逻辑在 nearby.ts）：
 * - /api/local/nearby*：只给房主（总令牌或房主设备令牌），看附近的人、改「让附近的人看到我」、发邀请、处理收到的邀请
 * - POST /api/nearby/offers：别的 Hive 把邀请推过来，不登录；拦截都在 NearbyService.receiveOffer 里
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  sendNearbyOfferRequestSchema,
  serverText,
  updateNearbySettingsRequestSchema,
  type Invite,
  type NearbyResponse,
  type ServerText,
} from "@superhive/protocol";
import { HiveError } from "./database.js";
import type { NearbyService } from "./nearby.js";
import { errorText, hiveErrorBody } from "./texts.js";

const STATUS: Record<string, number> = {
  NEARBY_LOOPBACK: 409,
  NEARBY_PEER_GONE: 404,
  NEARBY_PEER_NO_INVITES: 409,
  NEARBY_UNREACHABLE: 502,
  NEARBY_REFUSED: 502,
  NEARBY_OFFER_NOT_FOUND: 404,
  ROOM_NOT_FOUND: 404,
};

/** 收邀请的请求体最多这么大：fromId、名字和一条链接 */
const OFFER_BODY_LIMIT = 4 * 1024;

const resolveOfferSchema = z.object({ action: z.enum(["accept", "dismiss", "block"]) }).strict();

export function registerNearbyRoutes(
  app: FastifyInstance,
  options: {
    /** 没有时（测试、沙箱预览）接口一律 404 */
    nearby: NearbyService | undefined;
    /** 房主；不是时已经回了错误 */
    authorize: (request: FastifyRequest, reply: FastifyReply) => boolean;
    /** 建定向邀请：房间不存在或已归档时抛 ROOM_NOT_FOUND */
    createInvite: (input: {
      roomId: string;
      expiresInMinutes: number | null;
      allowAgents: boolean;
      showTrace: boolean;
      maxUses: number;
      redeemBefore: string;
      sentTo: { id: string; name: string };
    }) => { invite: Invite; token: string };
    revokeInvite: (id: string) => void;
  },
): void {
  const { nearby, authorize } = options;
  const disabled = (reply: FastifyReply) =>
    reply
      .code(404)
      .send({ ...errorText(serverText("error.nearby.disabled")), code: "NEARBY_DISABLED" });
  const invalid = (reply: FastifyReply) =>
    reply.code(400).send({ ...errorText(serverText("error.request.invalid")), code: "INVALID" });
  const failed = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof HiveError)) throw error;
    return reply.code(STATUS[error.code] ?? 400).send(hiveErrorBody(error));
  };

  app.get("/api/local/nearby", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const { peers, browsing } = nearby.browse();
    return { state: nearby.state(), peers, browsing } satisfies NearbyResponse;
  });

  app.put("/api/local/nearby/settings", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = updateNearbySettingsRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    return { state: nearby.update(body.data) };
  });

  app.post("/api/local/nearby/offers", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = sendNearbyOfferRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    try {
      const result = await nearby.sendOffer(body.data, {
        createInvite: options.createInvite,
        revokeInvite: options.revokeInvite,
      });
      return reply.code(201).send(result);
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.get("/api/local/nearby/incoming", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    return { offers: nearby.listOffers() };
  });

  app.post<{ Params: { id: string } }>("/api/local/nearby/incoming/:id", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = resolveOfferSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    try {
      return { offer: nearby.resolveOffer(request.params.id, body.data.action) };
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post("/api/nearby/offers", { bodyLimit: OFFER_BODY_LIMIT }, async (request, reply) => {
    // 关着时和接口不存在一样
    if (!nearby) return reply.code(404).send({ code: "NOT_FOUND" });
    const result = await nearby.receiveOffer({
      headers: request.headers,
      remoteAddress: request.socket.remoteAddress,
      body: request.body,
    });
    const { text, ...rest } = result.body as { text?: ServerText } & Record<string, unknown>;
    return reply.code(result.status).send(text ? { ...rest, ...errorText(text) } : rest);
  });
}
