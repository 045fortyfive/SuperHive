import { z } from "zod";
import { serverTextSchema, type ServerText } from "./server-text.js";

/**
 * 邮箱连接器：QQ 邮箱、网易邮箱、Gmail 共用一套 IMAP 收信 + SMTP 回信，
 * 每家只是服务器地址、可用的域名和「去哪生成授权码」不同。网页按它校验地址、给出指引，
 * 服务端按它连服务器。
 */
export const MAIL_CHANNELS = ["qqmail", "neteasemail", "gmail"] as const;
export type MailChannel = (typeof MAIL_CHANNELS)[number];

export type MailServer = { host: string; port: number };

export type MailPreset = {
  /** 这家能填的邮箱域名（小写）；anyDomain 时只是举例 */
  domains: readonly string[];
  /** 不在列表里的域名也接受（Gmail 的 Google Workspace 自定义域名） */
  anyDomain?: boolean;
  /** 授权码 / 应用专用密码的生成说明 */
  authCodeUrl: string;
  /** 按域名给出 IMAP / SMTP 服务器（都走 SSL） */
  servers(domain: string): { imap: MailServer; smtp: MailServer };
};

export const MAIL_PRESETS: Record<MailChannel, MailPreset> = {
  qqmail: {
    domains: ["qq.com", "foxmail.com", "vip.qq.com"],
    authCodeUrl: "https://service.mail.qq.com/detail/0/75",
    servers: () => ({
      imap: { host: "imap.qq.com", port: 993 },
      smtp: { host: "smtp.qq.com", port: 465 },
    }),
  },
  neteasemail: {
    domains: ["163.com", "126.com", "yeah.net", "188.com", "vip.163.com", "vip.126.com"],
    authCodeUrl: "https://help.mail.163.com/faq.do?categoryID=90&m=list",
    // 网易各域名各有一套服务器：imap.163.com、imap.126.com、imap.yeah.net…
    servers: (domain) => ({
      imap: { host: `imap.${domain}`, port: 993 },
      smtp: { host: `smtp.${domain}`, port: 465 },
    }),
  },
  gmail: {
    domains: ["gmail.com", "googlemail.com"],
    anyDomain: true,
    authCodeUrl: "https://myaccount.google.com/apppasswords",
    servers: () => ({
      imap: { host: "imap.gmail.com", port: 993 },
      smtp: { host: "smtp.gmail.com", port: 465 },
    }),
  },
};

export function isMailChannel(channel: string): channel is MailChannel {
  return (MAIL_CHANNELS as readonly string[]).includes(channel);
}

export function mailDomain(address: string): string {
  return address.trim().toLowerCase().split("@").pop() ?? "";
}

/** 这个地址属于哪家：域名在哪家的列表里就是哪家，都不在时返回 undefined */
export function mailProviderOf(address: string): MailChannel | undefined {
  const domain = mailDomain(address);
  return MAIL_CHANNELS.find((channel) => MAIL_PRESETS[channel].domains.includes(domain));
}

/**
 * 能不能在这家的连接卡里填这个地址：QQ 邮箱卡里填 163 地址不行；
 * Gmail 卡也接受 Google Workspace 的自定义域名，但不接受其他家的域名
 */
export function mailAddressFits(channel: MailChannel, address: string): boolean {
  if (!MAIL_ADDRESS.test(address.trim())) return false;
  const owner = mailProviderOf(address);
  if (owner) return owner === channel;
  return Boolean(MAIL_PRESETS[channel].anyDomain);
}

export const MAIL_ADDRESS = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;

/* ---------- 邮箱连接器：接口 ---------- */

/** 新邮件提醒：all=收件箱每封新邮件都提醒（默认），off=不提醒，只供 Agent 按需查 */
export const mailNotifySchema = z.enum(["all", "off"]);
export const mailboxStatusSchema = z.enum(["connecting", "connected", "error"]);

export const mailboxSchema = z.object({
  id: z.string().uuid(),
  channel: z.enum(MAIL_CHANNELS),
  address: z.string(),
  /** 新邮件提醒发到的房间（notify=off 时不发）；它一定在可用房间里 */
  roomId: z.string(),
  roomName: z.string().optional(),
  /** 哪些房间的 Agent 能用这个邮箱（搜、读、代发）；allRooms 时是房主所有的房间 */
  rooms: z.array(z.object({ id: z.string(), name: z.string() })),
  allRooms: z.boolean(),
  /** 连接的人：新邮件提醒以他的名义发，代发邮件也只有他能批准 */
  ownerName: z.string(),
  notify: mailNotifySchema,
  status: mailboxStatusSchema,
  detail: z.string().optional(),
  detailText: serverTextSchema.optional(),
  createdAt: z.string().datetime(),
  /** 最近一次收到新邮件 */
  lastMailAt: z.string().datetime().optional(),
});

export const connectMailboxRequestSchema = z.object({
  channel: z.enum(MAIL_CHANNELS),
  /** 连接的人在这个房间里的名字 */
  ownerName: z.string().trim().min(1).max(32),
  address: z.string().trim().toLowerCase().email().max(254),
  /** 授权码 / 应用专用密码（不是网页登录密码）；Gmail 显示成带空格的四段，去掉空格再用 */
  password: z
    .string()
    .transform((value) => value.replace(/\s+/g, ""))
    .pipe(z.string().min(4).max(128)),
  notify: mailNotifySchema.optional(),
});

export const updateMailboxRequestSchema = z.object({
  /** 新邮件提醒发到哪个房间；会自动加进可用房间 */
  roomId: z.string().min(1).max(64).optional(),
  notify: mailNotifySchema.optional(),
  /** 可用房间（整体替换）；至少要有提醒房间 */
  rooms: z.array(z.string().min(1).max(64)).max(200).optional(),
  allRooms: z.boolean().optional(),
});

export type MailNotify = z.infer<typeof mailNotifySchema>;
export type Mailbox = z.infer<typeof mailboxSchema>;
export type ConnectMailboxRequest = z.infer<typeof connectMailboxRequestSchema>;
export type UpdateMailboxRequest = z.infer<typeof updateMailboxRequestSchema>;

/* ---------- 新邮件提醒的结构化内容 ---------- */

/** 一条提醒最多逐封列几封；再多的只给条数（more） */
export const MAIL_NOTICE_MAX_ITEMS = 10;

/**
 * 新邮件提醒（kind=mail）里的一封：网页按它画邮件卡片。发件人、主题、摘要都是外部发件人写的，
 * 服务端已压成一行、限长、把会被当成提及的 @ 换成全角；网页一律按纯文本显示
 */
export const mailNoticeItemSchema = z.object({
  /** 邮件在收件箱里的 id（IMAP UID），Agent 用 hive_mail_read 读它 */
  id: z.string().min(1).max(32),
  /** 发件人显示名；没有时网页显示地址 */
  fromName: z.string().max(400).optional(),
  fromAddress: z.string().max(400).optional(),
  subject: z.string().max(400),
  /** 正文开头的摘要（只有单封时才取） */
  snippet: z.string().max(400).optional(),
  /** 邮件头里写的发信时间 */
  date: z.string().datetime().optional(),
  hasAttachments: z.boolean().optional(),
  /** 收件服务器判定发件人认证失败：很可能是伪造的 */
  forged: z.boolean().optional(),
});

export const mailNoticeSchema = z.object({
  /** 收到邮件的邮箱地址 */
  mailbox: z.string().min(1).max(320),
  /** 新到的在前 */
  mails: z.array(mailNoticeItemSchema).min(1).max(MAIL_NOTICE_MAX_ITEMS),
  /** 没逐封列出的还有几封 */
  more: z.number().int().min(0).optional(),
  /**
   * 提醒发出时收件箱的 UIDVALIDITY：网页看全文、改标记时带上，收件箱重建过（同一个 id 换成了别的信）就不认。
   * 改版前的提醒没有
   */
  validity: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional(),
});

export type MailNoticeItem = z.infer<typeof mailNoticeItemSchema>;
export type MailNotice = z.infer<typeof mailNoticeSchema>;

/* ---------- 网页看全文、标已读 / 星标（只给房主） ---------- */

/** 一封邮件在服务器上的已读、星标（IMAP 的 \Seen、\Flagged） */
export const mailFlagsSchema = z.object({ seen: z.boolean(), flagged: z.boolean() });
export type MailFlags = z.infer<typeof mailFlagsSchema>;

/** 邮件 id（IMAP UID）：正整数 */
export const mailUidSchema = z.string().regex(/^[1-9]\d{0,9}$/);
/** 收件箱的 UIDVALIDITY：变了说明服务器重建过收件箱，同一个 id 已经不是原来那封 */
export const mailValiditySchema = z.string().regex(/^\d{1,20}$/);

/** 改一封邮件的已读、星标：只给要改的那项；带上提醒里的 validity，收件箱重建过就不改 */
export const setMailFlagsRequestSchema = z
  .object({
    seen: z.boolean().optional(),
    flagged: z.boolean().optional(),
    validity: mailValiditySchema.optional(),
  })
  .refine((value) => value.seen !== undefined || value.flagged !== undefined);
export type SetMailFlagsRequest = z.infer<typeof setMailFlagsRequestSchema>;

/** 一次最多查几封的标记（一条提醒最多列 10 封，网页把同一邮箱的几条提醒合成一次查） */
export const MAIL_FLAGS_MAX_IDS = 50;

/** 批量查标记的结果：null 是这封已经不在收件箱里了（删了、移走了，或收件箱重建过） */
export type MailFlagsResponse = { validity: string; flags: Record<string, MailFlags | null> };

/** 阅读视图里的附件：index 是下载地址里的序号；内嵌在正文里的图片（cid）不列 */
export type MailAttachmentView = { index: number; name: string; contentType: string; size: number };

/**
 * 网页阅读视图要的一封邮件。发件人、主题、正文都是外部发件人写的：
 * text 按纯文本显示；html 是原样的 HTML（内嵌的 cid 图片已换成 data: 地址），
 * 网页洗过之后只放进不许脚本、表单、顶层跳转的 sandbox iframe，远程图片默认不加载
 */
export type MailMessageView = {
  mailbox: string;
  id: string;
  validity: string;
  fromName?: string;
  fromAddress?: string;
  to: string[];
  cc: string[];
  replyTo?: string;
  subject: string;
  date?: string;
  seen: boolean;
  flagged: boolean;
  /** 收件服务器判定发件人认证失败：很可能是伪造的 */
  forged: boolean;
  text: string;
  html?: string;
  attachments: MailAttachmentView[];
  /** 超过大小上限：只给了信封，没下载正文 */
  tooLarge?: boolean;
};

/* ---------- 整个收件箱标为已读、撤销（只给房主） ---------- */

/**
 * Agent 用 hive_mail_mark 改标记时，不用房主批准、直接改的最多几封；
 * 更多的、整个收件箱的、撤销上一次整批的，都要房主点「允许」
 */
export const MAIL_MARK_DIRECT_MAX = 50;
/** hive_mail_mark 一次最多指定几封 */
export const MAIL_MARK_MAX_IDS = 1000;
/** 每个邮箱记着最近几次改的已读：撤销一次撤最上面那次，可以一步一步往回撤这么多次 */
export const MAIL_UNDO_DEPTH = 5;

/**
 * 收件箱现在有几封未读（只读打开，不改任何标记）。upTo 是其中最大的邮件 id：
 * 「全部标为已读」带上它，确认之后才到的新邮件 id 更大，不会被一起标掉
 */
export type MailUnreadResponse = {
  validity: string;
  unread: number;
  upTo: number;
  /**
   * 这台 Server 开着期间，这个邮箱最近一次改的已读（「全部标为已读」或 Agent 的 hive_mail_mark；重启后不记得），撤销用。
   * 最近的几次都记着（最多 MAIL_UNDO_DEPTH 次），这里只给最上面那次：撤销了它，下一次再显示更早的那次
   */
  lastMark?: MailLastMark;
};

export type MailLastMark = {
  /** true=上次是标为已读，false=改回未读 */
  seen: boolean;
  /** 上次实际改了几封 */
  done: number;
  at: string;
  /** 谁做的：房主在网页上点的没有；Agent 代做的写 Agent 名字 */
  agent?: string;
  /** 撤销这一次时断在了半路：done 是还没改回去的封数，再撤销一次接着改回 */
  undoStopped?: boolean;
};

/** 网页的「全部标为已读」和「撤销」：只认这两种，单封的照旧用 /messages/:uid/flags */
export const markMailRequestSchema = z.union([
  z
    .object({
      all: z.literal(true),
      /** 只标这个 id 以前的（含）；不给就是收件箱现在所有的未读 */
      upTo: z.number().int().positive().max(4_294_967_295).optional(),
      validity: mailValiditySchema.optional(),
    })
    .strict(),
  z
    .object({
      undo: z.literal(true),
      /**
       * 网页上显示的那一次（lastMark.at）：撤销时最上面那条已经换了（Agent 又改了几封、别处已经撤过），
       * Server 不撤，叫人重新看一眼；不给就撤最上面那条
       */
      at: z.string().min(1).max(64).optional(),
    })
    .strict(),
]);
export type MarkMailRequest = z.infer<typeof markMailRequestSchema>;

/**
 * 一次整批改已读的结果。中途断了不报错：带上 error 和 stoppedAt（断在哪封），done 是断之前已经改好的；
 * 再做一次会接着改剩下的，已经改好的不会重复改。接着上一次没标完的整箱做时，total、done 是连上前面的合计
 * （人眼里是同一次「全部标为已读」），previous 是前面已经标好的封数
 */
export type MailMarkResult = {
  mailbox: string;
  validity: string;
  /** true=标为已读，false=改回未读 */
  seen: boolean;
  /** 要改的有几封 */
  total: number;
  /** 实际改了几封 */
  done: number;
  /** 接着上一次没做完的做（整箱标已读、撤销）：前面那几次已经改好的封数（已经算进 total、done） */
  previous?: number;
  /** 收件箱现在还有几封未读（查不到时不带） */
  unread?: number;
  /** 中途断了的原因 */
  error?: ServerText;
  /** 断在哪封（那一批的第一封邮件 id） */
  stoppedAt?: string;
};

/* ---------- 预览：解码 HTML 实体、去掉回信里引用的原文 ---------- */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
};

/**
 * 纯文本里漏下来的 HTML 实体（GitHub 的纯文本邮件里就有 entry&#39;s）换回字：
 * 只认数字实体和常见的几个命名实体，只解一层（&amp;#39; 变成 &#39; 为止），
 * 解出控制字符、代理对、超出范围的码点就原样留着
 */
export function decodeMailEntities(text: string): string {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,6});/gi, (match, body: string) => {
    if (body[0] !== "#") return NAMED_ENTITIES[body.toLowerCase()] ?? match;
    const code =
      body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : Number(body.slice(1));
    const printable =
      Number.isInteger(code) &&
      code <= 0x10ffff &&
      (code >= 0x20 || code === 0x0a || code === 0x09) &&
      !(code >= 0x7f && code < 0xa0) &&
      !(code >= 0xd800 && code <= 0xdfff);
    return printable ? String.fromCodePoint(code) : match;
  });
}

/**
 * 回信里引用原文开头的那一行：Gmail「On … wrote:」（长了会折成两行）、中文 Gmail「在 … 写道：」、
 * QQ 邮箱「回复的原邮件」、Foxmail / 网易「原始邮件」、Outlook「-----Original Message-----」
 * 和「From: … Sent: …」一组头、转发「Forwarded message」
 */
const QUOTE_HEADERS = [
  /^[ \t>]*On\b[^\n]{0,300}(?:\n[^\n]{0,300})?\bwrote:[ \t]*$/m,
  /^[ \t>]*在[^\n]{2,300}(?:\n[^\n]{0,300})?写道[:：][ \t]*$/m,
  /^[ \t>]*-{2,}[ \t]*(?:Original Message|原始邮件|Forwarded message|转发的邮件|回复的原邮件)[ \t]*-{2,}/im,
  /^[ \t>]*(?:回复的原邮件|原始邮件)[ \t]*$/m,
  /^[ \t>]*(?:From|发件人)[ \t]*[:：][^\n]*\n[ \t>]*(?:Sent|Date|发送时间|时间|日期)[ \t]*[:：]/im,
];

/**
 * 把纯文本正文分成新写的部分和引用的原文（从第一处引用原文的开头起）。
 * 前面什么都没写（整封都是转发、引用）时不分，body 就是全文
 */
export function splitMailQuote(text: string): { body: string; quote?: string } {
  const normalized = text.replace(/\r\n?/g, "\n");
  let cut = normalized.length;
  for (const pattern of QUOTE_HEADERS) {
    const match = pattern.exec(normalized);
    if (match && match.index < cut) cut = match.index;
  }
  const body = normalized.slice(0, cut).trimEnd();
  const quote = normalized.slice(cut).trim();
  if (!body.trim() || !quote) return { body: normalized.trim() };
  return { body: body.replace(/^\s*\n/, ""), quote };
}

/**
 * 预览只要这封信新写的部分：从第一处引用原文的开头截断，再去掉 > 开头的引用行。
 * 去完什么都不剩（整封都是转发、引用）就原样返回
 */
export function stripMailQuote(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const kept = splitMailQuote(normalized)
    .body.split("\n")
    .filter((line) => !/^[ \t]*>/.test(line))
    .join("\n")
    .trim();
  return kept || normalized.trim();
}

/** 已经压成一行的旧摘要里引用原文的开头（只认这几种明确的写法，不按 > 截，免得截掉「a > b」） */
const FLAT_QUOTE_HEADERS = [
  /\s+On\s(?:(?!\sOn\s).){4,300}?\swrote:(?:\s|$)/,
  /\s+在\s?\S(?:(?!\s在).){2,200}?写道[:：]/,
  /\s*-{2,}\s?(?:Original Message|原始邮件|Forwarded message|转发的邮件)\s?-{2,}/i,
  /\s+回复的原邮件(?:\s|$)/,
];

/**
 * 邮件卡片上的摘要：解码漏下来的 HTML 实体，再去掉引用的原文。
 * 新提醒在服务端已经处理过（多行的原文上做更准），这里给改版前存下的一行摘要兜底，重复做一遍也不变
 */
export function mailPreviewText(snippet: string): string {
  const decoded = decodeMailEntities(snippet);
  let cut = decoded.length;
  for (const pattern of FLAT_QUOTE_HEADERS) {
    const match = pattern.exec(decoded);
    if (match && match.index > 0 && match.index < cut) cut = match.index;
  }
  return decoded.slice(0, cut).trim() || decoded.trim();
}

/* ---------- 从飞书卡片直接打开阅读视图的网页地址 ---------- */

/** 网页地址里的参数：?openMail=邮件 id&openMailbox=收件邮箱&openMailV=UIDVALIDITY（网页打开后就从地址栏去掉） */
export const MAIL_OPEN_PARAMS = {
  id: "openMail",
  mailbox: "openMailbox",
  validity: "openMailV",
} as const;

export type MailOpenTarget = { mailbox: string; id: string; validity?: string };

export function mailOpenQuery(target: MailOpenTarget): Record<string, string> {
  return {
    [MAIL_OPEN_PARAMS.id]: target.id,
    [MAIL_OPEN_PARAMS.mailbox]: target.mailbox,
    ...(target.validity ? { [MAIL_OPEN_PARAMS.validity]: target.validity } : {}),
  };
}

/** 地址里带着要打开的邮件就取出来；写坏了的不认 */
export function parseMailOpenQuery(params: URLSearchParams): MailOpenTarget | undefined {
  const id = params.get(MAIL_OPEN_PARAMS.id) ?? "";
  const mailbox = params.get(MAIL_OPEN_PARAMS.mailbox)?.trim().toLowerCase() ?? "";
  const validity = params.get(MAIL_OPEN_PARAMS.validity) ?? "";
  if (!mailUidSchema.safeParse(id).success || !MAIL_ADDRESS.test(mailbox)) return undefined;
  return {
    id,
    mailbox,
    ...(mailValiditySchema.safeParse(validity).success ? { validity } : {}),
  };
}
