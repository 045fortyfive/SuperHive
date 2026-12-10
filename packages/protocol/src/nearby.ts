import { z } from "zod";

/**
 * 附近的 SuperHive（docs/research/lan-nearby.md）：同一个局域网里的 Hive 用 mDNS / DNS-SD 互相发现，
 * 房主在邀请面板里把邀请直接发到对方的 Hive，对方页面上弹一张卡片，点「加入」才进。
 *
 * - 广播和浏览都在 Server 进程里做，页面经 /api/nearby*（除了 POST /api/nearby/offers）用，只给房主
 *   （总令牌或房主设备令牌，房主的别的设备也能用；不是 /api/local/* 那种只限本机）。
 * - 广播出去的只有 TXT 里这几项：v（协议版本）、id（Hive ID）、name（显示的名字）、ver（Hive 版本）、
 *   caps（收不收邀请、接不接受申请）。房间名、成员、令牌都不广播。
 */

/** mDNS 服务类型：_superhive._tcp */
export const NEARBY_SERVICE_TYPE = "superhive";
/** TXT 里的 v：协议版本，不认识的版本不列出来 */
export const NEARBY_PROTOCOL_VERSION = "1";

/** 「让附近的人看到我」：off=不广播（默认）；hour=1 小时后自己关；always=一直开着 */
export const nearbyVisibilitySchema = z.enum(["off", "hour", "always"]);
export type NearbyVisibility = z.infer<typeof nearbyVisibilitySchema>;

/** TXT 的 caps：invite=收邀请；knock=接受申请加入（第二步） */
export const nearbyCapabilitySchema = z.enum(["invite", "knock"]);
export type NearbyCapability = z.infer<typeof nearbyCapabilitySchema>;

/** Hive ID：第一次启动时随机生成的 16 字节，十六进制 */
export const NEARBY_ID_PATTERN = /^[0-9a-f]{32}$/;
export const NEARBY_NAME_MAX = 64;
/**
 * 显示的名字：电脑名一类的文字，可以有空格和常见的标点（「rd 的 Mac mini」「Rong's MacBook Pro」），
 * 不能有控制字符、尖括号、引号这些
 */
export const NEARBY_NAME_PATTERN = /^[\p{L}\p{N}\p{M} _.'’()&+-]+$/u;

export const nearbyDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(NEARBY_NAME_MAX)
  .regex(NEARBY_NAME_PATTERN);

/** 把电脑名之类的文字整理成能用的显示名字：去掉不认的字符、压缩空白、截到上限；整理完是空的给 undefined */
export function cleanNearbyName(raw: string): string | undefined {
  const cleaned = Array.from(
    raw
      .normalize("NFC")
      .replace(/\.local\.?$/i, "")
      .replace(/[^\p{L}\p{N}\p{M} _.'’()&+-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, NEARBY_NAME_MAX)
    .join("")
    .trim();
  return cleaned || undefined;
}

/** 附近的一台 Hive（浏览到的，不含自己） */
export const nearbyPeerSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** 对方 Hive 的版本 */
  version: z.string().optional(),
  /** 不认识的能力也照样带上，网页只看 invite / knock */
  caps: z.array(z.string()),
  /** 连对方用的地址：和这台在同一个网段的 IPv4 优先，跳过 169.254 自分配地址 */
  address: z.string(),
  port: z.number().int(),
  lastSeen: z.string().datetime(),
  /** 以前见过同一个名字、但 Hive ID 不一样：可能是冒充，也可能是对方重装了 */
  changedId: z.boolean().optional(),
});
export type NearbyPeer = z.infer<typeof nearbyPeerSchema>;

/**
 * 这台为什么不能广播、不能收发邀请：
 * loopback=Hive 只听 127.0.0.1（桌面端关了局域网访问、或 HIVE_HOST=127.0.0.1），别的电脑连不上；
 * error=mDNS 出错（端口被占、系统没给本地网络权限）
 */
export const nearbyBlockedReasonSchema = z.enum(["loopback", "error"]);

export const nearbyBlockedPeerSchema = z.object({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  at: z.string().datetime(),
});
export type NearbyBlockedPeer = z.infer<typeof nearbyBlockedPeerSchema>;

export const nearbyStateSchema = z.object({
  /** 这台的 Hive ID */
  id: z.string(),
  visibility: nearbyVisibilitySchema,
  /** visibility=hour 时什么时候自己关 */
  visibleUntil: z.string().datetime().optional(),
  /** 对外显示的名字：房主改过的，没改过就是电脑名 */
  name: z.string(),
  /** 房主改过的名字；没改过不带 */
  customName: z.string().optional(),
  /** 电脑名（Mac 上是「电脑名称」，不是 xxx.local 主机名） */
  defaultName: z.string(),
  /** 收邀请：默认开 */
  acceptOffers: z.boolean(),
  /** 现在真的在广播 */
  advertising: z.boolean(),
  blockedReason: nearbyBlockedReasonSchema.optional(),
  /** mDNS 出错时的原话（只给房主看） */
  error: z.string().optional(),
  /** 点过「不再接收这台的邀请」的 */
  blocked: z.array(nearbyBlockedPeerSchema),
});
export type NearbyState = z.infer<typeof nearbyStateSchema>;

/** GET /api/nearby：只有这台的设置，不浏览（设置页用，打开设置页不能就去找、弹本地网络权限） */
export const nearbyStateResponseSchema = z.object({ state: nearbyStateSchema });
export type NearbyStateResponse = z.infer<typeof nearbyStateResponseSchema>;

/**
 * GET /api/nearby/peers：设置和附近的 Hive；调这个接口会开始（或延长）浏览，最后一次调用后约 2 分钟停。
 * 只有邀请面板这类真要找人的地方调
 */
export const nearbyResponseSchema = z.object({
  state: nearbyStateSchema,
  peers: z.array(nearbyPeerSchema),
  /** 正在找；刚开始找的几秒里名单可能还是空的 */
  browsing: z.boolean(),
});
export type NearbyResponse = z.infer<typeof nearbyResponseSchema>;

/** PUT /api/nearby/settings；name 给空字符串是改回电脑名 */
export const updateNearbySettingsRequestSchema = z
  .object({
    visibility: nearbyVisibilitySchema.optional(),
    name: z.union([nearbyDisplayNameSchema, z.literal("")]).optional(),
    acceptOffers: z.boolean().optional(),
    /** 清掉「不再接收」的名单 */
    unblockAll: z.literal(true).optional(),
  })
  .strict();
export type UpdateNearbySettingsRequest = z.infer<typeof updateNearbySettingsRequestSchema>;

/** 与 LIMITS.maxInviteMinutes 一致（这里不能 import index.ts，会循环引用） */
const MAX_INVITE_MINUTES = 365 * 24 * 60;

/** POST /api/nearby/peers/:peerId/invite：建一条只能用一次的定向邀请，推给附近的这台 Hive */
export const sendNearbyOfferRequestSchema = z.object({
  roomId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(64),
  /** 对方加入以后能待多久（分钟），null 为永久；和邀请面板里选的一样 */
  expiresInMinutes: z.number().int().min(1).max(MAX_INVITE_MINUTES).nullable(),
  allowAgents: z.boolean().default(false),
  showTrace: z.boolean().default(true),
  /** 发邀请的人（房主在页面上用的名字）：对方卡片上写「xx 邀请你」；不合规的 Server 不往外带 */
  inviter: z.string().trim().max(64).optional(),
});
export type SendNearbyOfferRequest = z.infer<typeof sendNearbyOfferRequestSchema>;

/**
 * POST /api/nearby/offers（对方 Hive 收，不登录）的请求体。房间名、到期时间不在这里：
 * 收的一方回头去发的一方的 /api/invites/preview 查，以查到的为准
 */
export const nearbyOfferPayloadSchema = z
  .object({
    fromId: z.string().regex(NEARBY_ID_PATTERN),
    fromName: nearbyDisplayNameSchema,
    inviter: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[\p{L}\p{N}_.-]+$/u)
      .optional(),
    inviteUrl: z.string().url().max(512),
  })
  .strict();
export type NearbyOfferPayload = z.infer<typeof nearbyOfferPayloadSchema>;

/** 收到的邀请（只在对方 Hive 的内存里，只推给房主连接） */
export const nearbyOfferSchema = z.object({
  id: z.string(),
  fromId: z.string(),
  fromName: z.string(),
  inviter: z.string().optional(),
  /** 发请求的 IP，也就是邀请链接的主机 */
  address: z.string(),
  roomId: z.string(),
  /** 回查对方服务器得到的房间名；对方没给就没有 */
  roomName: z.string().optional(),
  /** 加入以后能待到什么时候；null 为永久 */
  expiresAt: z.string().datetime().nullable(),
  /** 这张卡片什么时候自己消失（邀请要在这之前用掉） */
  dismissAt: z.string().datetime(),
  receivedAt: z.string().datetime(),
  /** 整理过的邀请链接：主机就是 address，路径固定 */
  url: z.string().url(),
  /** 以前见过同一个名字、但 Hive ID 不一样 */
  changedId: z.boolean().optional(),
});
export type NearbyOffer = z.infer<typeof nearbyOfferSchema>;

export const nearbyOffersResponseSchema = z.object({ offers: z.array(nearbyOfferSchema) });

/** 附近的 Hive 名单变了：只推给房主连接（页面在浏览时才有） */
export const nearbyPeersEventSchema = z.object({
  type: z.literal("nearby.peers"),
  peers: z.array(nearbyPeerSchema),
});
/** 收到的邀请变了（来了新的、被处理掉、过期）：只推给房主连接，带全量 */
export const nearbyOffersEventSchema = z.object({
  type: z.literal("nearby.offers"),
  offers: z.array(nearbyOfferSchema),
});
/** 这台的附近设置变了（1 小时到了自己关、别的设备上改了） */
export const nearbyStateEventSchema = z.object({
  type: z.literal("nearby.state"),
  state: nearbyStateSchema,
});
