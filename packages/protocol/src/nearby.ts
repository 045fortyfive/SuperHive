import { z } from "zod";

/**
 * 附近的 SuperHive（docs/research/lan-nearby.md）：同一个局域网里的 Hive 用 mDNS / DNS-SD 互相发现，
 * 房主在邀请面板里把邀请直接发到对方的 Hive，对方页面上弹一张卡片，点「加入」才进；
 * 反过来也能在「加入别人的房间」面板里向附近的 Hive 申请加入，对方房主核对配对码、选好房间后批准。
 *
 * - 广播和浏览都在 Server 进程里做，页面经 /api/nearby*（除了 POST /api/nearby/offers）用，只给房主
 *   （总令牌或房主设备令牌，房主的别的设备也能用；不是 /api/local/* 那种只限本机）。
 * - 广播出去的只有 TXT 里这几项：v（协议版本）、id（Hive ID）、name（电脑名）、user（房主进 Hive 时填的名字）、
 *   ver（Hive 版本）、caps（收不收邀请、接不接受申请）。房间名、成员、令牌都不广播。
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

/**
 * 用户名：房主进 Hive 时填的名字，附近的人在名单里看到的就是它（电脑名放在旁边）。
 * 和兑换邀请、申请加入时的名字同一个规则
 */
export const nearbyUserSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[\p{L}\p{N}_.-]+$/u);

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
  /** 电脑名（对方改过的话是改过的名字） */
  name: z.string(),
  /** 对方进 Hive 时填的名字：名单里大字显示它，电脑名做标签。老版本、对方还没打开过页面时没有 */
  user: z.string().optional(),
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
  /**
   * 怎么找到的：mdns=组播；scan=按地址挨个问本网段、记住的别的网段（或问记住的地址）；address=房主输入的地址；
   * hello=对方问到了这台（一边找到就够）；relay=别的 Hive 转告的，这台自己问通了才列。老版本 Server 不带
   */
  via: z.enum(["mdns", "scan", "address", "hello", "relay"]).optional(),
  /** 不在这台扫的本网段里（记住的别的网段里扫到的、转告来的、手动加的跨网段的）。老版本 Server 不带 */
  otherSubnet: z.boolean().optional(),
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

/**
 * 「扫更多网段」（rd-mini #1158）：房主点了才挨个问本机所在的整个 /16（10.253.0.0/16），从本机那一段往两边扩。
 * 在后台跑，面板关了也不停；同一时间只跑一份，扫完或停下后 10 分钟内不能再开
 */
export const nearbyWideScanSchema = z.object({
  /** idle=这台还没扫过（第一次点要先确认）；running=在扫；done=扫完了；stopped=扫到一半停了（点了停止、Hive 退出） */
  status: z.enum(["idle", "running", "done", "stopped"]),
  /** 在扫的是哪几块（10.253.0.0/16）；不在扫时是现在点了会扫的。没有能扫的网卡时是空的 */
  ranges: z.array(z.string()),
  /** 一共几段 /24、扫完了几段（不含平常就会扫的本网段和记住的网段） */
  total: z.number().int().nonnegative().optional(),
  done: z.number().int().nonnegative().optional(),
  /** 找到几台 */
  found: z.number().int().nonnegative().optional(),
  /** 正在扫哪一段：10.253.205.0。平常的扫描（打开面板、点刷新）在跑、扫更多网段停下来等它时没有，等完接着扫时又有 */
  current: z.string().optional(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  /** 扫完或停下以后，这之前不能再开 */
  nextAt: z.string().datetime().optional(),
  /** 同事最近扫过同一个网络（hello 里转告来的，对方自己报的、没法证实），比这台上次扫的晚才有 */
  heard: z
    .object({
      /** 同事的名字（他进 Hive 时填的，没有就是电脑名） */
      by: z.string(),
      at: z.string().datetime(),
      range: z.string(),
    })
    .optional(),
});
export type NearbyWideScan = z.infer<typeof nearbyWideScanSchema>;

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
  /** 附近的人看到的用户名：房主页面报上来的（进 Hive 时填的名字）；还没报过不带 */
  user: z.string().optional(),
  /** 电脑名（Mac 上是「电脑名称」，不是 xxx.local 主机名） */
  defaultName: z.string(),
  /** 收邀请：默认开 */
  acceptOffers: z.boolean(),
  /** 允许别人申请加入：默认关。关着时别人在列表里能看到你，但只能等你邀请（老版本 Server 没有这一项） */
  acceptKnocks: z.boolean().optional(),
  /** 现在真的在广播 */
  advertising: z.boolean(),
  blockedReason: nearbyBlockedReasonSchema.optional(),
  /** mDNS 出错时的原话（只给房主看） */
  error: z.string().optional(),
  /** 点过「不再接收这台的邀请 / 申请」的 */
  blocked: z.array(nearbyBlockedPeerSchema),
  /** 这台在局域网里的地址（IP:端口）：组播被挡时让对方手动输入。只听本机地址时没有 */
  addresses: z.array(z.string()).optional(),
  /** 正在按地址挨个问本网段 */
  scanning: z.boolean().optional(),
  /** 上一次按地址问完本网段的时间 */
  scannedAt: z.string().datetime().optional(),
  /** 「扫更多网段」：老版本 Server、只听本机地址时没有（页面不出这个按钮） */
  wideScan: nearbyWideScanSchema.optional(),
});
export type NearbyState = z.infer<typeof nearbyStateSchema>;

/**
 * POST /api/nearby/hello（对方 Hive 收，不登录）：组播被网络挡掉时按地址挨个问「你是 SuperHive 吗」。
 * 发的一方自己开着「让附近的人看到我」时带上 from，对方列表里也出现这一台（一边找到就够）。
 * 双方还能带上 peers 互相转告各自看到的附近名单（跨网段的同事靠它和「记住的网段」找到）。
 * 不用 strict：以后加字段，老版本照样认得出对方
 */
export const nearbyHelloPeerSchema = z.object({
  id: z.string().regex(NEARBY_ID_PATTERN),
  name: nearbyDisplayNameSchema,
  /** 用户名：不合规的当作没有，不因为它不认整台 */
  user: nearbyUserSchema.optional().catch(undefined),
  version: z
    .string()
    .regex(/^[\w.+-]{1,32}$/)
    .optional(),
  caps: z.array(z.string().regex(/^[a-z]{1,16}$/)).max(8),
  port: z.number().int().min(1).max(65535),
});
export type NearbyHelloPeer = z.infer<typeof nearbyHelloPeerSchema>;
/**
 * 转告的一台（hello 的 peers 里一条）：和 hello 里报自己的一样多，加上地址。只转告自己最近问通过（或 mDNS 看到）、
 * 开着「让附近的人看到我」的，收到的一方自己按地址再问一遍 hello，问通了才列出来
 */
export const nearbyRelayPeerSchema = nearbyHelloPeerSchema.extend({
  address: z.string().min(7).max(15),
});
export type NearbyRelayPeer = z.infer<typeof nearbyRelayPeerSchema>;
/**
 * 转告的网段（hello 的 subnets 里一条）：自己见过有 Hive 的 /24（10.253.212.0）和最后一次见到的时间。
 * 收的一方只收私有网段、和自己某块网卡在同一个 /16 的，合进「记住的网段」，标成转告来的
 */
export const nearbyRelaySubnetSchema = z.object({
  net: z.string().min(7).max(15),
  at: z.string().datetime(),
});
export type NearbyRelaySubnet = z.infer<typeof nearbyRelaySubnetSchema>;
/** 发的一方自己扫完过整个网络（「扫更多网段」）：扫的是哪几块（10.253.0.0/16）、什么时候扫完的 */
export const nearbyWideNoteSchema = z.object({
  ranges: z.array(z.string().max(18)).min(1).max(4),
  at: z.string().datetime(),
});
export type NearbyWideNote = z.infer<typeof nearbyWideNoteSchema>;
/**
 * hello 里的 peers、subnets：带了（空数组也算）表示认得转告，对方回答里也带上它的名单。这里只收成 unknown，
 * 一条一条校验，坏的一条不连累整个 hello；整个不是数组当没带
 */
const nearbyRelayListSchema = z.array(z.unknown()).max(64).optional().catch(undefined);
export const nearbyHelloPayloadSchema = z.object({
  from: nearbyHelloPeerSchema.optional(),
  peers: nearbyRelayListSchema,
  /** 记住的网段（老版本没有，也不认：多出来的字段它直接丢掉） */
  subnets: nearbyRelayListSchema,
  wide: nearbyWideNoteSchema.optional().catch(undefined),
});
export type NearbyHelloPayload = z.infer<typeof nearbyHelloPayloadSchema>;
/** hello 的回答：v 是附近协议的版本，和 mDNS TXT 里的 v 一样，对不上的不列 */
export const nearbyHelloReplySchema = nearbyHelloPeerSchema.extend({
  v: z.string().max(8),
  peers: nearbyRelayListSchema,
  subnets: nearbyRelayListSchema,
  wide: nearbyWideNoteSchema.optional().catch(undefined),
});
export type NearbyHelloReply = z.infer<typeof nearbyHelloReplySchema>;

/** POST /api/nearby/peers（房主）：按地址加一台，组播找不到、网段太大扫不完时用。10.0.0.5 或 10.0.0.5:8787 */
export const addNearbyPeerRequestSchema = z
  .object({ address: z.string().trim().min(1).max(200) })
  .strict();
export type AddNearbyPeerRequest = z.infer<typeof addNearbyPeerRequestSchema>;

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

/**
 * PUT /api/nearby/settings；name 给空字符串是改回电脑名。
 * user：房主页面登录后自己报上来的用户名，空字符串是清掉
 */
export const updateNearbySettingsRequestSchema = z
  .object({
    visibility: nearbyVisibilitySchema.optional(),
    name: z.union([nearbyDisplayNameSchema, z.literal("")]).optional(),
    user: z.union([nearbyUserSchema, z.literal("")]).optional(),
    acceptOffers: z.boolean().optional(),
    acceptKnocks: z.boolean().optional(),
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
  /** 允许对方只读查看工作区文件与改动（和邀请面板里的开关一样，默认开） */
  showFiles: z.boolean().default(true),
  /** 允许对方再邀请别人（和邀请面板里的开关一样） */
  allowInvite: z.boolean().default(false),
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

/* ---------- 申请加入（第二步） ---------- */

/** 申请人在对方房间里的名字：和兑换邀请时的名字同一个规则 */
export const nearbyKnockNameSchema = nearbyUserSchema;

/** POST /api/nearby/peers/:peerId/knock（我的 Hive，只给房主）：替页面去敲对方的门 */
export const sendNearbyKnockRequestSchema = z
  .object({
    name: nearbyKnockNameSchema,
    /** 想带上自己的 Agent：对方卡片上默认勾上「能带 Agent」，批不批由对方定 */
    wantAgents: z.boolean().default(false),
  })
  .strict();
export type SendNearbyKnockRequest = z.infer<typeof sendNearbyKnockRequestSchema>;

/** POST /api/nearby/knocks（对方 Hive 收，不登录）的请求体 */
export const nearbyKnockPayloadSchema = z
  .object({
    fromId: z.string().regex(NEARBY_ID_PATTERN),
    fromName: nearbyDisplayNameSchema,
    name: nearbyKnockNameSchema,
    wantAgents: z.boolean(),
  })
  .strict();
export type NearbyKnockPayload = z.infer<typeof nearbyKnockPayloadSchema>;

/** 配对码：6 位数，只在回给申请人的响应里给出，同时显示在房主的卡片上，两边念一下就能核对 */
export const NEARBY_KNOCK_CODE_PATTERN = /^\d{6}$/;

/**
 * 对方 Hive 收下申请的回应（201）。secret 是 32 字节随机数，之后查结果、撤回申请都要带上（X-Knock-Secret）
 */
export const nearbyKnockReceiptSchema = z.object({
  knockId: z.string().uuid(),
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().regex(NEARBY_KNOCK_CODE_PATTERN),
  expiresAt: z.string().datetime(),
});
export type NearbyKnockReceipt = z.infer<typeof nearbyKnockReceiptSchema>;

/**
 * GET /api/nearby/knocks/:id（对方 Hive，带 X-Knock-Secret）：长轮询的结果。
 * approved 时带只能用一次、30 分钟内兑换的邀请链接，只给一次
 */
export const nearbyKnockStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({
    status: z.literal("approved"),
    inviteUrl: z.string().url().max(512),
    allowAgents: z.boolean(),
    /** 批准时一共给了几个房间（链接里的那个，加上兑换时一起加上的） */
    rooms: z.number().int().positive().max(50).optional(),
  }),
  z.object({ status: z.literal("rejected") }),
  z.object({ status: z.literal("expired") }),
]);
export type NearbyKnockStatus = z.infer<typeof nearbyKnockStatusSchema>;

/** 收到的申请（只在这台 Hive 的内存里，只推给房主连接，房主卡片用） */
export const nearbyKnockSchema = z.object({
  id: z.string(),
  fromId: z.string(),
  /** 对方 Hive 的名字（电脑名） */
  fromName: z.string(),
  /** 发申请的 IP */
  address: z.string(),
  /** 申请人想用的名字：批准以后只能用这个名字进来 */
  name: z.string(),
  wantAgents: z.boolean(),
  /** 配对码，和申请人面板上的一样 */
  code: z.string(),
  receivedAt: z.string().datetime(),
  /** 5 分钟没人处理就作废 */
  expiresAt: z.string().datetime(),
  /** 以前见过同一个名字、但 Hive ID 不一样 */
  changedId: z.boolean().optional(),
});
export type NearbyKnock = z.infer<typeof nearbyKnockSchema>;

/** 申请人这边：发出去的申请现在怎样 */
export const nearbyOutgoingKnockStateSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  /** 对方 5 分钟没处理、重启了，或者一直连不上 */
  "expired",
]);

/** 发出去的申请（在申请人 Hive 的内存里，只推给房主连接，「加入别人的房间」面板用） */
export const nearbyOutgoingKnockSchema = z.object({
  id: z.string(),
  peerId: z.string(),
  peerName: z.string(),
  /** 对方进 Hive 时填的名字（申请时名单上有的话） */
  peerUser: z.string().optional(),
  address: z.string(),
  name: z.string(),
  wantAgents: z.boolean(),
  code: z.string(),
  status: nearbyOutgoingKnockStateSchema,
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  /** 批准了：只能用一次、30 分钟内兑换的邀请链接，主机就是 address */
  url: z.string().url().optional(),
  /** 批准时让不让带 Agent */
  allowAgents: z.boolean().optional(),
  rooms: z.number().int().positive().optional(),
});
export type NearbyOutgoingKnock = z.infer<typeof nearbyOutgoingKnockSchema>;

/** POST /api/nearby/knocks/:id/approve（房主）：可以一次选好几个房间，第一个是链接里的房间 */
export const approveNearbyKnockRequestSchema = z
  .object({
    roomIds: z
      .array(
        z
          .string()
          .regex(/^[A-Za-z0-9_-]+$/)
          .max(64),
      )
      .min(1)
      .max(20),
    expiresInMinutes: z.number().int().min(1).max(MAX_INVITE_MINUTES).nullable(),
    allowAgents: z.boolean().default(false),
    showTrace: z.boolean().default(true),
    /** 允许对方只读查看工作区文件与改动（默认开） */
    showFiles: z.boolean().default(true),
    /** 允许对方再邀请别人 */
    allowInvite: z.boolean().default(false),
  })
  .strict();
export type ApproveNearbyKnockRequest = z.infer<typeof approveNearbyKnockRequestSchema>;

/** POST /api/nearby/knocks/:id/reject（房主）：block=不再接收这台的申请和邀请 */
export const rejectNearbyKnockRequestSchema = z.object({ block: z.boolean().optional() }).strict();

export const nearbyOffersResponseSchema = z.object({
  offers: z.array(nearbyOfferSchema),
  /** 收到的申请（老版本 Server 没有） */
  knocks: z.array(nearbyKnockSchema).optional(),
});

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
/** 收到的申请变了：只推给房主连接，带全量（还没处理的） */
export const nearbyKnocksEventSchema = z.object({
  type: z.literal("nearby.knocks"),
  knocks: z.array(nearbyKnockSchema),
});
/** 发出去的申请变了（对方批准、拒绝、过期）：只推给房主连接，带全量 */
export const nearbyOutgoingEventSchema = z.object({
  type: z.literal("nearby.outgoing"),
  knocks: z.array(nearbyOutgoingKnockSchema),
});
/** 这台的附近设置变了（1 小时到了自己关、别的设备上改了） */
export const nearbyStateEventSchema = z.object({
  type: z.literal("nearby.state"),
  state: nearbyStateSchema,
});
