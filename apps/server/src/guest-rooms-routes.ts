/**
 * /api/local/guest-rooms*：我以访客身份加入的别人的房间（见 guest-rooms.ts）。只给房主（本机或房主设备），
 * 不要求本机能管 Agent（云服务器上没开本机 Agent 也能用）。访客凭证不经这些接口回给页面。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  guestRoomsForgetRequestSchema,
  guestRoomsInspectRequestSchema,
  guestRoomsJoinRequestSchema,
  guestRoomsOpenRequestSchema,
  guestRoomsRememberRequestSchema,
  guestRoomsSyncRequestSchema,
  serverText,
  type GuestRoomsOpenResponse,
  type GuestRoomsSyncResponse,
  type GuestServersResponse,
} from "@superhive/protocol";
import { errorText } from "./texts.js";
import { guestOrigin, type GuestRooms } from "./guest-rooms.js";

export function registerGuestRoomsRoutes(
  app: FastifyInstance,
  options: {
    guestRooms: GuestRooms;
    /** 房主（本机或房主设备）返回 true；不是时已经回了 */
    authorize: (request: FastifyRequest, reply: FastifyReply) => boolean;
    /** 这个请求看来，哪些地址就是本机 Hive（粘贴自己的邀请链接时直接打开，不加入） */
    localOrigins: (request: FastifyRequest) => readonly string[];
  },
): void {
  const { guestRooms, authorize } = options;
  const invalid = (reply: FastifyReply) =>
    reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
  const isLocalFor = (request: FastifyRequest) => {
    const origins = new Set(options.localOrigins(request));
    return (origin: string) => origins.has(origin);
  };

  app.get(
    "/api/local/guest-rooms",
    async (request, reply): Promise<GuestServersResponse | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      return { servers: guestRooms.list() };
    },
  );

  app.post("/api/local/guest-rooms/inspect", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsInspectRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    return { view: (await guestRooms.inspect(body.data.url, isLocalFor(request))) ?? null };
  });

  app.post("/api/local/guest-rooms/join", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsJoinRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    const { url, username, agentName, exactRoom } = body.data;
    const result = await guestRooms.join(
      {
        url,
        ...(username !== undefined ? { username } : {}),
        ...(agentName !== undefined ? { agentName } : {}),
        ...(exactRoom ? { exactRoom } : {}),
      },
      isLocalFor(request),
    );
    if (result.status === "joined" && result.identity.kind === "guest")
      request.log.info(
        { guestRoom: { origin: new URL(result.openUrl).origin, roomId: result.identity.roomId } },
        "guest room joined",
      );
    return { result };
  });

  app.post("/api/local/guest-rooms/remember", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsRememberRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    return { server: (await guestRooms.remember(body.data.url)) ?? null };
  });

  app.post(
    "/api/local/guest-rooms/open",
    async (request, reply): Promise<GuestRoomsOpenResponse | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      const body = guestRoomsOpenRequestSchema.safeParse(request.body);
      const origin = body.success ? guestOrigin(body.data.origin) : undefined;
      if (!body.success || !origin) return invalid(reply);
      if (!guestRooms.store.get(origin)) {
        return reply.code(404).send({
          ...errorText(serverText("error.guestRooms.notFound")),
          code: "GUEST_SERVER_NOT_FOUND",
        });
      }
      return guestRooms.open(origin, body.data.roomId);
    },
  );

  app.post("/api/local/guest-rooms/forget", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsForgetRequestSchema.safeParse(request.body);
    const origin = body.success ? guestOrigin(body.data.origin) : undefined;
    if (!origin) return invalid(reply);
    guestRooms.forget(origin);
    request.log.info({ guestRoom: { origin } }, "guest server forgotten");
    return { forgotten: true };
  });

  app.post(
    "/api/local/guest-rooms/sync",
    async (request, reply): Promise<GuestRoomsSyncResponse | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      const body = guestRoomsSyncRequestSchema.safeParse(request.body);
      if (!body.success) return invalid(reply);
      return guestRooms.sync(body.data);
    },
  );
}
