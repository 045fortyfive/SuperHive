import { z } from "zod";
import { NEARBY_ID_PATTERN } from "./nearby.js";

/**
 * 别人的房间用本机界面来画（docs/research/remote-rooms-native-ui.md）：两台 Hive 之间、本机 Hive 和本机网页之间
 * 约定的格式。本机 Hive 用访客身份转接对方现成的访客接口；网页打开别人的房间时只和本机 Hive 说话，
 * 用 `/remote/编号/…` 当 base。
 *
 * 这里只有格式，不含实现：对方报能力清单在 /api/meta（metaResponseSchema 的 version、hiveId、federation），
 * 后台连接在 participant.join 里带 background；本机推给房主页面的两个事件是 guest-rooms.changed
 * （在 guest-rooms.ts，要用 GuestServer）和这里的 remote.mention。
 */

/* ---------- 两台 Hive 之间：能力清单 ---------- */

/** 两台 Hive 之间约定的大版本：只有改了不兼容的地方才加一 */
export const FEDERATION_V = 1;

/**
 * 本机认识的能力项。第一步：
 * - read：看历史、成员、任务、附件图片这些读的接口（0.9.6 起就有，报它只是说明对方按这份约定来）；
 * - presence.background：participant.join 认 background，后台连接不算在线、不当成正在看这个房间。
 * 第二步起再加 send、answer、attachments……能力项只加不删，去掉之前至少留三个小版本。
 */
export const FEDERATION_FEATURES = ["read", "presence.background"] as const;
export type FederationFeature = (typeof FEDERATION_FEATURES)[number];

/**
 * /api/meta 里的 federation。features 是字符串，不是枚举：对方报了本机不认识的名字（对方比本机新），
 * 只是本机不用它，不能让整份 meta 校验失败
 */
export const federationSchema = z.object({
  v: z.number().int().positive(),
  features: z.array(z.string().min(1).max(64)).max(64),
});
export type Federation = z.infer<typeof federationSchema>;

/** 对方报的能力里本机认识的那些（不认识的忽略） */
export function knownFederationFeatures(features: readonly string[]): FederationFeature[] {
  return FEDERATION_FEATURES.filter((feature) => features.includes(feature));
}

/** /api/meta 里的 hiveId：和附近的 SuperHive 在 mDNS 里报的是同一个（第一次启动时随机生成） */
export const hiveIdSchema = z.string().regex(NEARBY_ID_PATTERN);

/* ---------- 本机 Hive 和本机网页之间 ---------- */

/** 对方服务器的编号：对方地址（origin）SHA-256 的前 12 位十六进制。网页只拿得到编号，拿不到地址本身能当参数传 */
export const REMOTE_KEY_PATTERN = /^[0-9a-f]{12}$/;
export const remoteKeySchema = z.string().regex(REMOTE_KEY_PATTERN);

/**
 * 本机怎么对待这台对方：
 * - full：有 federation，v 是本机认识的：按能力清单开放功能；
 * - basic：0.9.6、0.9.7 这种没有 federation 的：用本机界面的「基础档」；
 * - legacy：比 0.9.6 还旧，或者没有访客令牌：照旧嵌对方的页面（浏览器在新标签页打开）；
 * - too-new：对方的 federation.v 比本机认识的大：和 legacy 一样照旧，提示升级
 */
export const remoteTierSchema = z.enum(["full", "basic", "legacy", "too-new"]);
export type RemoteTier = z.infer<typeof remoteTierSchema>;

/** 打开一个别人的房间要的东西（GET /remote/:key/source，本机回，不问对方）。不带访客令牌 */
export const remoteSourceSchema = z.object({
  key: remoteKeySchema,
  origin: z.string().min(1).max(2048),
  /** 对方 Hive 的名字；没起过名字、没拿到时没有。名字类的上限都按 UTF-16 留足（服务端按字截到 64 个字） */
  hiveName: z.string().min(1).max(256).optional(),
  /** 你在那边的名字 */
  username: z.string().min(1).max(64),
  tier: remoteTierSchema,
  /** 对方报的能力（没有 federation 的是空的）；不认识的照留，用 knownFederationFeatures 取认识的 */
  features: z.array(z.string().min(1).max(64)).max(64),
});
export type RemoteSource = z.infer<typeof remoteSourceSchema>;

/** @ 你的摘要里正文最多留多少（UTF-16 计，截断时不拆开代理对） */
export const REMOTE_MENTION_PREVIEW_MAX = 200;

/**
 * 别人房间里 @ 你的一条摘要：本机 Hive 只放内存（每台最多 50 条），不写盘。
 * 名字和正文都已经去掉控制字符，只当纯文本用
 */
export const remoteMentionSchema = z.object({
  key: remoteKeySchema,
  roomId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  messageId: z.string().uuid(),
  seq: z.number().int().positive(),
  senderName: z.string().min(1).max(128),
  /** 正文开头 */
  preview: z.string().max(REMOTE_MENTION_PREVIEW_MAX),
  createdAt: z.string().datetime(),
});
export type RemoteMention = z.infer<typeof remoteMentionSchema>;

/**
 * 后台连接实时收到一条 @ 你的（对方推来的 mention，或者后台连接所在房间的 message.created 里认出来的）：
 * 本机 Hive 只推给本机房主页面。连上时用对方 /api/mentions 补回来的旧 @ 不发这个事件
 */
export const remoteMentionEventSchema = z.object({
  type: z.literal("remote.mention"),
  mention: remoteMentionSchema,
  /** 对方 Hive 的名字；没起过名字时没有，网页用地址 */
  hiveName: z.string().min(1).max(256).optional(),
  roomName: z.string().min(1).max(256),
});
export type RemoteMentionEvent = z.infer<typeof remoteMentionEventSchema>;
