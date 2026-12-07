/**
 * 接入的远端 Agent（设置 → 这台电脑 → 接入远端 Agent）：列出、接入、换房间、断开 / 重连、删除。
 * 连接本身由 AgentTunnelManager（agent-tunnels.ts）管；这里只校验房主、转成 HTTP 响应。
 * 不依赖本机 Agent：本机 Agent 关着也能接远端的。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  createAgentTunnelRequestSchema,
  serverText,
  updateAgentTunnelRequestSchema,
  type AgentTunnelListResponse,
  type AgentTunnelResponse,
} from "@superhive/protocol";
import type { AgentTunnelManager } from "./agent-tunnels.js";
import { HiveError } from "./database.js";
import { errorText, hiveErrorBody } from "./texts.js";

const STATUS: Record<string, number> = {
  AGENT_TUNNEL_NOT_FOUND: 404,
  ROOM_NOT_FOUND: 404,
  AGENT_TUNNEL_DUPLICATE: 409,
  AGENT_TUNNEL_NAME_TAKEN: 409,
  AGENT_TUNNEL_PAIR_FAILED: 502,
};

export function registerAgentTunnelRoutes(
  app: FastifyInstance,
  options: {
    tunnels: AgentTunnelManager;
    /** 房主（本机或房主设备）；不是时已经发出了响应 */
    authorize: (request: FastifyRequest, reply: FastifyReply) => unknown;
  },
): void {
  const { tunnels, authorize } = options;

  const failed = (reply: FastifyReply, error: unknown) => {
    if (!(error instanceof HiveError)) throw error;
    return reply.code(STATUS[error.code] ?? 400).send(hiveErrorBody(error));
  };
  const invalid = (reply: FastifyReply) =>
    reply.code(400).send({ ...errorText(serverText("error.request.invalid")), code: "INVALID" });

  app.get("/api/local/agent-tunnels", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return { tunnels: tunnels.list() } satisfies AgentTunnelListResponse;
  });

  app.post("/api/local/agent-tunnels", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = createAgentTunnelRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    try {
      const tunnel = await tunnels.add(body.data);
      return reply.code(201).send({ tunnel } satisfies AgentTunnelResponse);
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/local/agent-tunnels/:id", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = updateAgentTunnelRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    try {
      return { tunnel: tunnels.update(request.params.id, body.data) } satisfies AgentTunnelResponse;
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/local/agent-tunnels/:id", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    try {
      tunnels.remove(request.params.id);
      return reply.code(204).send();
    } catch (error) {
      return failed(reply, error);
    }
  });
}
