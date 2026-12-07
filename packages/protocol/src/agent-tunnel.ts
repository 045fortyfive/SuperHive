import { z } from "zod";
import { serverTextSchema } from "./server-text.js";

/**
 * 接入的远端 Agent（设置 → 这台电脑 → 接入远端 Agent）。
 *
 * Hive 跑在没有公网地址的电脑上时，公网机器上的 Agent 连不进来；反过来由 Hive 主动连出去：
 * 远端运行 `hive join --listen 端口`，打印一行接入串（地址、证书指纹、一次性配对码），房主贴进网页、选好房间，
 * Hive 就连上它、在这条长连接里转发那台机器上 Agent 的请求。Agent 在房间里和访客带入的 Agent 一样只能进这一个房间，
 * 不算本机房主，也碰不到这台电脑的管理接口。
 *
 * state（Hive 到远端这条连接）：
 * - connecting：正在连（刚加上、Hive 刚启动）
 * - connected：连着
 * - retrying：断了，nextRetryAt 时再连（远端重启、网络断了、电脑刚睡醒）
 * - unauthorized：远端不认这个 Hive 了（远端删了配对、换了一台机器），要在远端重新生成接入串再接一次
 * - replaced：别处用同一份配对连上了（这份数据被复制到了另一台电脑），这边不再连
 * - disabled：房主点了「断开」，不会自己连
 */
export const agentTunnelStateSchema = z.enum([
  "connecting",
  "connected",
  "retrying",
  "unauthorized",
  "replaced",
  "disabled",
]);
export type AgentTunnelState = z.infer<typeof agentTunnelStateSchema>;

/** 远端 Agent 进程：waiting 等房间、starting 正在启动、running 在跑、restarting 退出了正在重启、stopped 停了 */
export const agentTunnelBridgeStateSchema = z.enum([
  "waiting",
  "starting",
  "running",
  "restarting",
  "stopped",
]);
export type AgentTunnelBridgeState = z.infer<typeof agentTunnelBridgeStateSchema>;

export const agentTunnelSchema = z.object({
  id: z.string(),
  /** 远端地址 主机:端口 */
  address: z.string(),
  /** 在房间里的名字 */
  name: z.string(),
  /** 远端报的运行时、权限档位、模型、superhive 版本、机器名；还没连上过时为 null */
  provider: z.string().nullable(),
  access: z.string().nullable(),
  model: z.string().nullable(),
  version: z.string().nullable(),
  remoteHost: z.string().nullable(),
  /** 进的房间；房主把它从房间里移除、房间被删后为 null，可以再选一个 */
  roomId: z.string().nullable(),
  state: agentTunnelStateSchema,
  /** 连着时远端 Agent 进程的状态；没连上时为 null */
  bridge: z
    .object({
      state: agentTunnelBridgeStateSchema,
      error: z.string().optional(),
    })
    .nullable(),
  /** 最近一次连接失败或被断开的原因（中文）；lastErrorText 是它的结构化文案，网页按界面语言显示 */
  lastError: z.string().nullable(),
  lastErrorText: serverTextSchema.optional(),
  connectedAt: z.string().nullable(),
  lastConnectedAt: z.string().nullable(),
  nextRetryAt: z.string().nullable(),
  createdAt: z.string(),
});
export type AgentTunnel = z.infer<typeof agentTunnelSchema>;

const roomIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(64);
const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[\p{L}\p{N}_.-]+$/u);

export const createAgentTunnelRequestSchema = z.object({
  /** 远端打印的接入串 superhive-agent://… */
  connection: z.string().trim().min(1).max(2048),
  roomId: roomIdSchema,
  /** 在房间里的名字；省略时用远端的名字 */
  name: nameSchema.optional(),
});
export type CreateAgentTunnelRequest = z.infer<typeof createAgentTunnelRequestSchema>;

export const updateAgentTunnelRequestSchema = z
  .object({
    /** 换到另一个房间（原房间里它会离开） */
    roomId: roomIdSchema.optional(),
    /** false：断开、不再自动连；true：重新连 */
    enabled: z.boolean().optional(),
  })
  .refine((value) => value.roomId !== undefined || value.enabled !== undefined);
export type UpdateAgentTunnelRequest = z.infer<typeof updateAgentTunnelRequestSchema>;

export type AgentTunnelListResponse = { tunnels: AgentTunnel[] };
export type AgentTunnelResponse = { tunnel: AgentTunnel };
