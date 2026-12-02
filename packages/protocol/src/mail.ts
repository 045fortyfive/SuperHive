import { z } from "zod";
import { serverTextSchema } from "./server-text.js";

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
