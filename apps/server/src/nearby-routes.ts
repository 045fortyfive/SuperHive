/**
 * 附近的 SuperHive 的接口（逻辑在 nearby.ts）。
 *
 * 只给房主（总令牌或房主设备令牌；房主的别的设备和本机一样能用，所以不放在只限本机的 /api/local/ 下）：
 * - GET /api/nearby：这台的设置，不浏览（设置页）
 * - PUT /api/nearby/settings：改「让附近的人看到我」、名字、收不收邀请
 * - GET /api/nearby/peers：附近的 Hive；调一次开始（或延长）浏览（邀请面板）；?open=1 时（面板刚打开）扫一遍本网段
 * - POST /api/nearby/peers：按地址加一台（组播被挡、网段太大扫不完时）
 * - POST /api/nearby/scan：「再扫一遍」本网段
 * - POST /api/nearby/wide-scan、DELETE /api/nearby/wide-scan：「扫更多网段」开始 / 停止（在扫就只回状态，10 分钟冷却）
 * - POST /api/nearby/peers/:peerId/invite：建定向邀请推给那台
 * - GET /api/nearby/incoming、POST /api/nearby/incoming/:id：收到的邀请（和申请），加入 / 忽略 / 不再接收
 * - POST /api/nearby/peers/:peerId/knock：替页面向那台申请加入，返回配对码；之后的结果经 nearby.outgoing 推
 * - GET /api/nearby/outgoing、DELETE /api/nearby/outgoing/:id：发出去的申请，撤回 / 关掉
 * - POST /api/nearby/knocks/:id/approve、/reject：处理收到的申请
 *
 * 不登录（Hive 之间）：
 * - POST /api/nearby/offers：别的 Hive 把邀请推过来；拦截都在 NearbyService.receiveOffer 里
 * - POST /api/nearby/hello：组播被挡时别的 Hive 按地址来问「你是 SuperHive 吗」；开着「让附近的人看到我」才回
 * - POST /api/nearby/knocks：别的 Hive 来申请加入，回配对码和 secret
 * - GET /api/nearby/knocks/:id、DELETE /api/nearby/knocks/:id：带 X-Knock-Secret 查结果（长轮询）、撤回
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  addNearbyPeerRequestSchema,
  approveNearbyKnockRequestSchema,
  rejectNearbyKnockRequestSchema,
  sendNearbyKnockRequestSchema,
  sendNearbyOfferRequestSchema,
  serverText,
  updateNearbySettingsRequestSchema,
  NEARBY_ID_PATTERN,
  type Invite,
  type NearbyResponse,
  type NearbyStateResponse,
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
  NEARBY_PEER_NO_KNOCKS: 409,
  NEARBY_KNOCK_BUSY: 429,
  NEARBY_KNOCK_NOT_FOUND: 404,
  ROOM_NOT_FOUND: 404,
  USERNAME_TAKEN: 409,
  NEARBY_ADDRESS_INVALID: 400,
  NEARBY_ADDRESS_SELF: 400,
  NEARBY_ADDRESS_HIDDEN: 404,
  NEARBY_ADDRESS_UNREACHABLE: 502,
  NEARBY_WIDE_COOLDOWN: 429,
  NEARBY_WIDE_NOTHING: 409,
};

/** 收邀请、收申请的请求体最多这么大：fromId、名字和一条链接 */
const OFFER_BODY_LIMIT = 4 * 1024;
const ID = /^[0-9a-f-]{36}$/;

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
      showFiles: boolean;
      allowInvite: boolean;
      maxUses: number;
      redeemBefore: string;
      sentTo: { id: string; name: string };
      /** 批准申请时：其余几个房间、只能用哪个名字兑换（名字在哪个房间被占了抛 USERNAME_TAKEN） */
      alsoRoomIds?: string[];
      forUsername?: string;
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

  app.get("/api/nearby", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    return { state: nearby.state() } satisfies NearbyStateResponse;
  });

  app.get<{ Querystring: { open?: string } }>("/api/nearby/peers", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    // ?open=1：面板刚打开，扫一遍本网段；开着时每 45 秒的保活不带
    const { peers, browsing } = nearby.browse({ opened: request.query.open === "1" });
    return { state: nearby.state(), peers, browsing } satisfies NearbyResponse;
  });

  app.post("/api/nearby/peers", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = addNearbyPeerRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    try {
      return { peer: await nearby.addPeer(body.data.address) };
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post("/api/nearby/scan", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    return reply.code(202).send({ scanning: nearby.scanNow() });
  });

  // 扫更多网段：正在扫时再点只回现在的状态；刚扫过（10 分钟内）回 429。进度经 nearby.state 推
  app.post("/api/nearby/wide-scan", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    try {
      return reply.code(202).send({ state: nearby.startWideScan() });
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.delete("/api/nearby/wide-scan", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    return { state: nearby.stopWideScan() };
  });

  app.put("/api/nearby/settings", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = updateNearbySettingsRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    return { state: nearby.update(body.data) };
  });

  app.post<{ Params: { peerId: string } }>(
    "/api/nearby/peers/:peerId/invite",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!nearby) return disabled(reply);
      const body = sendNearbyOfferRequestSchema.safeParse(request.body);
      if (!body.success || !NEARBY_ID_PATTERN.test(request.params.peerId)) return invalid(reply);
      try {
        const result = await nearby.sendOffer(
          { ...body.data, peerId: request.params.peerId },
          { createInvite: options.createInvite, revokeInvite: options.revokeInvite },
        );
        return reply.code(201).send(result);
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.get("/api/nearby/incoming", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    return { offers: nearby.listOffers(), knocks: nearby.listKnocks() };
  });

  app.post<{ Params: { id: string } }>("/api/nearby/incoming/:id", async (request, reply) => {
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

  /* ----- 申请加入：申请人这边 ----- */

  app.post<{ Params: { peerId: string } }>(
    "/api/nearby/peers/:peerId/knock",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!nearby) return disabled(reply);
      const body = sendNearbyKnockRequestSchema.safeParse(request.body);
      if (!body.success || !NEARBY_ID_PATTERN.test(request.params.peerId)) return invalid(reply);
      try {
        const knock = await nearby.sendKnock({ ...body.data, peerId: request.params.peerId });
        return reply.code(201).send({ knock });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.get("/api/nearby/outgoing", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    return { knocks: nearby.listOutgoing() };
  });

  app.delete<{ Params: { id: string } }>("/api/nearby/outgoing/:id", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    try {
      nearby.dismissOutgoing(request.params.id);
      return { ok: true };
    } catch (error) {
      return failed(reply, error);
    }
  });

  /* ----- 申请加入：房主这边 ----- */

  app.post<{ Params: { id: string } }>("/api/nearby/knocks/:id/approve", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = approveNearbyKnockRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    try {
      const result = nearby.approveKnock(request.params.id, body.data, {
        createInvite: options.createInvite,
        revokeInvite: options.revokeInvite,
      });
      return reply.code(201).send(result);
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/nearby/knocks/:id/reject", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!nearby) return disabled(reply);
    const body = rejectNearbyKnockRequestSchema.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    try {
      return { knock: nearby.rejectKnock(request.params.id, body.data.block === true) };
    } catch (error) {
      return failed(reply, error);
    }
  });

  /* ----- Hive 之间，不登录 ----- */

  const send = (
    reply: FastifyReply,
    result: { status: number; body: Record<string, unknown> },
  ): FastifyReply => {
    const { text, ...rest } = result.body as { text?: ServerText } & Record<string, unknown>;
    return reply.code(result.status).send(text ? { ...rest, ...errorText(text) } : rest);
  };
  const lookup = (request: FastifyRequest<{ Params: { id: string } }>) => {
    const secret = request.headers["x-knock-secret"];
    return {
      headers: request.headers,
      remoteAddress: request.socket.remoteAddress,
      id: request.params.id,
      secret: typeof secret === "string" ? secret : undefined,
    };
  };

  app.post("/api/nearby/knocks", { bodyLimit: OFFER_BODY_LIMIT }, async (request, reply) => {
    // 关着时和接口不存在一样
    if (!nearby) return reply.code(404).send({ code: "NOT_FOUND" });
    return send(
      reply,
      nearby.receiveKnock({
        headers: request.headers,
        remoteAddress: request.socket.remoteAddress,
        localAddress: request.socket.localAddress,
        body: request.body,
      }),
    );
  });

  app.get<{ Params: { id: string } }>("/api/nearby/knocks/:id", async (request, reply) => {
    if (!nearby || !ID.test(request.params.id)) return reply.code(404).send({ code: "NOT_FOUND" });
    return send(reply, await nearby.pollKnock(lookup(request)));
  });

  app.delete<{ Params: { id: string } }>("/api/nearby/knocks/:id", async (request, reply) => {
    if (!nearby || !ID.test(request.params.id)) return reply.code(404).send({ code: "NOT_FOUND" });
    return send(reply, nearby.withdrawKnock(lookup(request)));
  });

  app.post("/api/nearby/hello", { bodyLimit: OFFER_BODY_LIMIT }, async (request, reply) => {
    // 关着时和接口不存在一样
    if (!nearby) return reply.code(404).send({ code: "NOT_FOUND" });
    return send(
      reply,
      nearby.receiveHello({
        headers: request.headers,
        remoteAddress: request.socket.remoteAddress,
        body: request.body,
      }),
    );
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
