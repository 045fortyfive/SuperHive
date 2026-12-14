import { randomUUID } from "node:crypto";
import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import nodemailer, { type SendMailOptions } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import * as socks from "socks";
import {
  MAIL_FLAGS_MAX_IDS,
  MAIL_PRESETS,
  decodeMailEntities,
  mailDomain,
  maskProxyUrl,
  serverText,
  stripMailQuote,
  type MailAttachmentView,
  type MailChannel,
  type MailFlags,
  type MailMessageView,
  type ServerText,
} from "@superhive/protocol";

/**
 * 邮箱的 IMAP / SMTP 操作：QQ 邮箱、网易邮箱、Gmail 共用。
 * - 盯收件箱（MailWatcher）：IDLE 等新邮件，另有每分钟一次兜底；记下 UIDVALIDITY + UID 游标，
 *   连接之前的邮件不算新邮件，断线、重启后接着上次的位置，期间到的不漏、也不重复提醒。
 * - 搜索、读信、发信每次单独开一条短连接，不和盯收件箱的长连接抢。
 * - 只读的操作（搜索、读信、查标记、数未读、下载附件）一律用 EXAMINE 只读打开收件箱，取正文用 BODY.PEEK：
 *   Agent 读信、网页看全文都不会顺手把邮件标成已读；只有房主在网页上点「标为已读 / 未读、星标」
 *   「全部标为已读」，或房主的任务里 Agent 用 hive_mail_mark 改已读（多的要房主批准）时，
 *   才以读写方式打开，用 STORE 改 \Seen、\Flagged。
 * - 发信走 SMTP；QQ 邮箱、网易邮箱经 SMTP 发的信不会自动进「已发送」，发完再补一份进去。
 * - 收信、发信都按「网络代理」设置连（MailClients.proxyFor，由 app 接上）；NO_PROXY 里的服务器直连。
 */

/** 单封邮件最大多少字节：再大的只给信封，不下载正文 */
const MAX_MAIL_BYTES = 25 * 1024 * 1024;
/** 新邮件提醒里带的摘要：只有单封时才取，最多读开头这么多字节（够解析出正文开头） */
const SNIPPET_FETCH_BYTES = 64 * 1024;
const SNIPPET_CHARS = 200;
/** IDLE 推送之外的兜底轮询间隔 */
const POLL_MS = 60_000;
/** 断线后重连的间隔：5 秒起翻倍，最长 5 分钟 */
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
/** 自己发出的信带这个 Message-ID 前缀：发给自己的不当新邮件提醒 */
const SENT_ID_PREFIX = "superhive.";

export type MailAccount = { channel: MailChannel; address: string; password: string };
export type MailFolder = "inbox" | "sent";

/** 列表里的一封邮件（只有信封，不含正文） */
export type MailSummary = {
  id: string;
  folder: MailFolder;
  from: string;
  /** 发件人的邮箱地址（小写），判断是不是自己发的 */
  fromAddress?: string;
  to: string[];
  subject: string;
  date?: string;
  unread: boolean;
  hasAttachments: boolean;
  size?: number;
  /** 收件服务器标出发件人认证失败：发件人很可能是伪造的 */
  senderAuthFailed: boolean;
};

export type MailDetail = MailSummary & {
  cc: string[];
  replyTo?: string;
  messageId?: string;
  text: string;
  attachments: Array<{ name: string; contentType: string; size: number }>;
};

export type MailDraft = {
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  /** 回复哪封（收件箱里的邮件 id）：接上原邮件的会话 */
  replyTo?: string;
};

export type MailSearch = {
  folder?: MailFolder | undefined;
  /** 正文、主题里的关键词（Gmail 支持它自己的搜索语法） */
  query?: string | undefined;
  from?: string | undefined;
  subject?: string | undefined;
  unread?: boolean | undefined;
  /** ISO 日期：只看这天以后的 */
  since?: string | undefined;
  limit?: number | undefined;
};

/* ---------- 客户端（测试里替换成假的） ---------- */

export type ImapClient = Pick<
  ImapFlow,
  | "connect"
  | "mailboxOpen"
  | "fetchAll"
  | "fetchOne"
  | "search"
  | "list"
  | "append"
  | "messageFlagsAdd"
  | "messageFlagsRemove"
  | "noop"
  | "logout"
  | "close"
  | "on"
>;

export type SmtpClient = {
  verify(): Promise<unknown>;
  sendMail(options: SendMailOptions): Promise<unknown>;
  close(): void;
};

type ServerOptions = {
  host: string;
  port: number;
  user: string;
  pass: string;
  /** 经这个代理连（http://、https://、socks5://、socks5h://、socks4://），不给就直连 */
  proxy?: string;
};

export type MailClients = {
  imap(options: ServerOptions): ImapClient;
  smtp(options: ServerOptions): SmtpClient;
  /** 连这台服务器要经的代理：按底栏「网络代理」算，在 NO_PROXY 里就直连。没有这项（测试里）一律直连 */
  proxyFor?(host: string, port: number): string | undefined;
};

/**
 * imapflow、nodemailer 都不认 socks5h://，换成 socks5://。两边的 socks5 本来就把主机名原样交给代理解析，
 * 和 socks5h 的意思一样（境外邮箱的域名在本地解析不出、或被污染时也能连）。
 */
export function mailProxyUrl(url: string): string {
  return url.replace(/^socks5h:/i, "socks5:");
}

export const realMailClients: MailClients = {
  imap: ({ host, port, user, pass, proxy }) =>
    new ImapFlow({
      host,
      port,
      secure: true,
      auth: { user, pass },
      logger: false,
      // 网易要求客户端先报上名字（IMAP ID），否则登录后选不了收件箱（Unsafe Login）
      clientInfo: { name: "SuperHive", vendor: "SuperHive", version: "1.0" },
      connectionTimeout: 20_000,
      ...(proxy ? { proxy: mailProxyUrl(proxy) } : {}),
    }),
  smtp: ({ host, port, user, pass, proxy }) => {
    const transport = nodemailer.createTransport({
      host,
      port,
      secure: true,
      auth: { user, pass },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      ...(proxy ? { proxy: mailProxyUrl(proxy) } : {}),
    });
    // nodemailer 自带 HTTP CONNECT；SOCKS 要把 socks 模块交给它
    if (proxy && /^socks/i.test(proxy)) transport.set("proxy_socks_module", socks);
    return transport;
  },
};

/** 连一台邮件服务器的参数：带上账号，按设置补上代理 */
function serverOptions(
  clients: MailClients,
  server: { host: string; port: number },
  account: MailAccount,
): ServerOptions {
  const proxy = clients.proxyFor?.(server.host, server.port);
  return {
    host: server.host,
    port: server.port,
    user: account.address,
    pass: account.password,
    ...(proxy ? { proxy } : {}),
  };
}

/** 带结构化文案的错误：message 是中文（日志），text 给网页、Agent 按语言显示 */
export class MailError extends Error {
  constructor(readonly text: ServerText) {
    super(text.key);
    this.name = "MailError";
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const response = (error as { responseText?: unknown }).responseText;
    return typeof response === "string" && response
      ? `${error.message} (${response})`
      : error.message;
  }
  return String(error);
}

function isAuthError(error: unknown): boolean {
  const value = error as { authenticationFailed?: unknown; code?: unknown; responseCode?: unknown };
  return (
    value?.authenticationFailed === true || value?.code === "EAUTH" || value?.responseCode === 535
  );
}

/** 连不上时写明有没有经代理、经的哪个（账号密码打码），一眼看出是代理没开还是服务器本身连不上 */
function imapError(error: unknown, server: ServerOptions): MailError {
  if (error instanceof MailError) return error;
  if (isAuthError(error)) return new MailError(serverText("error.mail.authFailed"));
  const { host, proxy } = server;
  const reason = describeError(error);
  return new MailError(
    proxy
      ? serverText("error.mail.imapFailedViaProxy", {
          host,
          proxy: maskProxyUrl(proxy) ?? proxy,
          error: reason,
        })
      : serverText("error.mail.imapFailed", { host, error: reason }),
  );
}

function smtpError(error: unknown, server: ServerOptions): MailError {
  if (error instanceof MailError) return error;
  if (isAuthError(error)) return new MailError(serverText("error.mail.authFailed"));
  const { host, proxy } = server;
  const reason = describeError(error);
  return new MailError(
    proxy
      ? serverText("error.mail.smtpFailedViaProxy", {
          host,
          proxy: maskProxyUrl(proxy) ?? proxy,
          error: reason,
        })
      : serverText("error.mail.smtpFailed", { host, error: reason }),
  );
}

export function isAuthFailure(error: unknown): boolean {
  return error instanceof MailError && error.text.key === "error.mail.authFailed";
}

function serversOf(account: MailAccount) {
  return MAIL_PRESETS[account.channel].servers(mailDomain(account.address));
}

/* ---------- 解析 ---------- */

function headerLine(parsed: ParsedMail, key: string): string | undefined {
  const line = parsed.headerLines?.find((item) => item.key === key)?.line;
  return line?.slice(line.indexOf(":") + 1).trim();
}

/** 一条 Authentication-Results 的值明确说发件方没通过 */
function authResultFailed(value: string | undefined): boolean {
  const result = value?.toLowerCase();
  if (!result) return false;
  if (/\bdmarc=fail\b/.test(result)) return true;
  return /\bspf=(fail|softfail)\b/.test(result) && !/\bdkim=pass\b/.test(result);
}

/**
 * 收件服务器写的认证结果明确说发件方没通过：发件人很可能是伪造的。
 * 只看最上面一条 Authentication-Results（收件服务器自己加的）；没有这个头时不下结论。
 */
export function senderAuthFailed(parsed: ParsedMail): boolean {
  return authResultFailed(headerLine(parsed, "authentication-results"));
}

/** 只取了 Authentication-Results 头的原文（列表、新邮件提醒用）：同样只看最上面一条 */
function headersAuthFailed(headers: Buffer | undefined): boolean {
  if (!headers?.length) return false;
  const unfolded = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  const first = /^authentication-results:(.*)$/im.exec(unfolded);
  return authResultFailed(first?.[1]?.trim());
}

type EnvelopeAddress = { name?: string | undefined; address?: string | undefined };

function formatAddress(item: EnvelopeAddress | undefined): string {
  if (!item?.address) return item?.name ?? "";
  return item.name ? `${item.name} <${item.address}>` : item.address;
}

function addressList(value: ParsedMail["to"]): string[] {
  const groups = Array.isArray(value) ? value : value ? [value] : [];
  return groups.flatMap((group) => group.value.map((item) => formatAddress(item)));
}

function hasAttachment(structure: MessageStructureObject | undefined): boolean {
  if (!structure) return false;
  if (structure.disposition === "attachment") return true;
  return (structure.childNodes ?? []).some((child) => hasAttachment(child));
}

function summaryOf(item: FetchMessageObject, folder: MailFolder): MailSummary {
  const envelope = item.envelope;
  const date = envelope?.date ?? item.internalDate;
  const fromAddress = envelope?.from?.[0]?.address?.trim().toLowerCase();
  return {
    id: String(item.uid),
    folder,
    from: formatAddress(envelope?.from?.[0]),
    ...(fromAddress ? { fromAddress } : {}),
    to: (envelope?.to ?? []).map((address) => formatAddress(address)),
    subject: envelope?.subject ?? "",
    ...(date ? { date: new Date(date).toISOString() } : {}),
    unread: !item.flags?.has("\\Seen"),
    hasAttachments: hasAttachment(item.bodyStructure),
    ...(item.size ? { size: item.size } : {}),
    senderAuthFailed: headersAuthFailed(item.headers),
  };
}

/**
 * 看不见的字符：零宽空格 / 连接符、软连字符、BOM、改变文字方向的控制符……营销邮件常用来塞满预览行。
 * emoji 要用的变体选择符和零宽连接符（👨‍👩‍👧、⚠️）留着
 */
const INVISIBLE = /(?![\uFE0F\u200D])\p{Default_Ignorable_Code_Point}/gu;
/** 网址：http(s)、mailto、cid（内嵌图片） */
const URL_TEXT = String.raw`(?:https?:\/\/|mailto:|cid:|www\.)[^\s\]>)]*`;

/**
 * 正文开头做成能读的摘要：HTML 邮件转成文本后留下的 [https://…图片地址]、「文字 [链接地址]」、<网址>、
 * 光秃秃的长网址、[image: …] 占位、零宽字符、成串的分隔线都去掉，再压成一行、限长
 */
export function cleanSnippet(text: string): string {
  return (
    text
      .replace(INVISIBLE, "")
      // 「[image: Google]」「[图片]」这类图片占位
      .replace(/\[(?:image|img|图片|圖片)(?::[^\]\n]*)?\]/gi, " ")
      // [网址]、<网址>、(网址)
      .replace(new RegExp(String.raw`\[\s*${URL_TEXT}\s*\]`, "gi"), " ")
      .replace(new RegExp(String.raw`<\s*${URL_TEXT}\s*>`, "gi"), " ")
      .replace(new RegExp(String.raw`\(\s*${URL_TEXT}\s*\)`, "gi"), " ")
      .replace(new RegExp(URL_TEXT, "gi"), " ")
      // 成串的分隔符：----、====、____、****、·····、━━━、| | |
      .replace(/(?:[-=_*~#·•.|─━═—–]\s?){3,}/g, " ")
      // 去掉网址后剩下的空括号
      .replace(/\[\s*\]|\(\s*\)|<\s*>/g, " ")
      .replace(/\s+/g, " ")
      // 图标的替代文字和标题连在一起：「GitGuardian GitGuardian」只留一个
      .replace(/(?<!\S)(\S{3,})(?: \1)+(?!\S)/g, "$1")
      // 去掉网址后多出来的「 ,」「 .」
      .replace(/\s+([,.;:!?，。；：！？、])/g, "$1")
      .trim()
  );
}

/**
 * 正文压成一行做摘要（新邮件提醒用）：回信只留新写的部分（引用的原文去掉），
 * 纯文本里漏下来的 HTML 实体（&#39;）换回字
 */
export function snippetOf(text: string | undefined): string {
  const flat = cleanSnippet(decodeMailEntities(stripMailQuote(text ?? "")));
  const chars = [...flat];
  return chars.length > SNIPPET_CHARS ? `${chars.slice(0, SNIPPET_CHARS - 1).join("")}…` : flat;
}

/** 回复的主题：已经以 Re: / 回复： / 答复： 开头就不动，否则加上「Re: 」 */
export function replySubject(subject: string): string {
  return /^\s*(re|aw|答复|回复)\s*[:：]/i.test(subject) ? subject : `Re: ${subject}`;
}

/* ---------- 连接 ---------- */

/** 「已发送」文件夹：各家名字不同，按 \Sent 标记找 */
async function sentPath(client: ImapClient): Promise<string | undefined> {
  const boxes = await client.list();
  return boxes.find((box) => box.specialUse === "\\Sent")?.path;
}

async function openImap(
  account: MailAccount,
  clients: MailClients,
  folder: MailFolder = "inbox",
  /** 默认只读（EXAMINE）：服务器保证这条连接上什么标记都改不了；要改标记、存信的才传 false */
  readOnly = true,
): Promise<{ client: ImapClient; path: string; uidValidity: bigint; uidNext: number }> {
  const server = serverOptions(clients, serversOf(account).imap, account);
  const client = clients.imap(server);
  // ImapFlow 的 error 事件没人听会让进程崩掉
  client.on("error", () => undefined);
  try {
    await client.connect();
    const path = folder === "sent" ? ((await sentPath(client)) ?? "Sent") : "INBOX";
    const box = await client.mailboxOpen(path, { readOnly });
    return { client, path, uidValidity: box.uidValidity, uidNext: box.uidNext };
  } catch (error) {
    await client.logout().catch(() => client.close());
    throw imapError(error, server);
  }
}

async function withImap<T>(
  account: MailAccount,
  clients: MailClients,
  folder: MailFolder,
  run: (client: ImapClient, box: { uidValidity: bigint }) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  const { client, uidValidity } = await openImap(
    account,
    clients,
    folder,
    options.readOnly ?? true,
  );
  try {
    return await run(client, { uidValidity });
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/** 连接前先真的登录一遍收信、发信：填错了当场就知道。返回收件箱当前的位置，作为新邮件游标的起点 */
export async function verifyMailAccount(
  account: MailAccount,
  clients: MailClients,
): Promise<MailCursor> {
  const { client, uidValidity, uidNext } = await openImap(account, clients);
  await client.logout().catch(() => client.close());
  const server = serverOptions(clients, serversOf(account).smtp, account);
  const smtp = clients.smtp(server);
  try {
    await smtp.verify();
  } catch (error) {
    throw smtpError(error, server);
  } finally {
    smtp.close();
  }
  return { validity: String(uidValidity), last: Math.max(0, uidNext - 1) };
}

/* ---------- 搜索、读信、发信 ---------- */

const FETCH_SUMMARY = {
  uid: true,
  envelope: true,
  flags: true,
  size: true,
  bodyStructure: true,
  internalDate: true,
  // 只取认证结果这一个头：列表和新邮件提醒里也能标出发件人认证失败的
  headers: ["authentication-results"],
};

export async function searchMail(
  account: MailAccount,
  clients: MailClients,
  input: MailSearch,
): Promise<MailSummary[]> {
  const folder = input.folder ?? "inbox";
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  return withImap(account, clients, folder, async (client) => {
    const query: Record<string, unknown> = {};
    if (input.from) query.from = input.from;
    if (input.subject) query.subject = input.subject;
    if (input.unread) query.seen = false;
    if (input.since) query.since = new Date(input.since);
    if (input.query) {
      // Gmail 用它自己的搜索语法（和网页版一样）；其它家按全文搜
      if (account.channel === "gmail") query.gmraw = input.query;
      else query.text = input.query;
    }
    // 不带条件：取最新的几封
    const uids =
      (await client.search(Object.keys(query).length ? query : { all: true }, { uid: true })) || [];
    const range = uids.sort((a, b) => a - b).slice(-limit);
    if (!range.length) return [];
    const items = await client.fetchAll(range, FETCH_SUMMARY, { uid: true });
    return items
      .sort((a, b) => b.uid - a.uid)
      .slice(0, limit)
      .map((item) => summaryOf(item, folder));
  });
}

export async function readMail(
  account: MailAccount,
  clients: MailClients,
  input: { id: string; folder?: MailFolder | undefined },
): Promise<MailDetail> {
  const folder = input.folder ?? "inbox";
  const uid = Number(input.id);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new MailError(serverText("error.mail.messageNotFound"));
  }
  return withImap(account, clients, folder, async (client) => {
    const head = await client.fetchOne(String(uid), FETCH_SUMMARY, { uid: true });
    if (!head) throw new MailError(serverText("error.mail.messageNotFound"));
    const summary = summaryOf(head, folder);
    if ((head.size ?? 0) > MAX_MAIL_BYTES) {
      return { ...summary, cc: [], text: "", attachments: [] };
    }
    const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
    if (!message || !message.source) throw new MailError(serverText("error.mail.messageNotFound"));
    const parsed = await simpleParser(message.source);
    return {
      ...summary,
      cc: addressList(parsed.cc),
      ...(parsed.replyTo?.text ? { replyTo: parsed.replyTo.text } : {}),
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      text: (parsed.text ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
      attachments: parsed.attachments
        .filter((item) => !item.related || item.contentDisposition === "attachment")
        .map((item) => ({
          name: item.filename ?? "attachment",
          contentType: item.contentType,
          size: item.size,
        })),
      senderAuthFailed: summary.senderAuthFailed || senderAuthFailed(parsed),
    };
  });
}

/* ---------- 网页看全文、标已读 / 星标（只给房主） ---------- */

function uidOf(id: string): number {
  const uid = Number(id);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new MailError(serverText("error.mail.messageNotFound"));
  }
  return uid;
}

/** 提醒里记下的 UIDVALIDITY 和收件箱现在的不一样：同一个 id 已经是别的信了 */
function checkValidity(
  box: { uidValidity: bigint },
  validity: string | undefined,
  key: "error.mail.messageMoved" | "error.mail.markValidity" = "error.mail.messageMoved",
): void {
  if (validity !== undefined && String(box.uidValidity) !== validity) {
    throw new MailError(serverText(key));
  }
}

type ParsedAttachment = ParsedMail["attachments"][number];

/** 正文里用 cid: 引用到的内嵌图片 id（小写、去掉尖括号） */
function cidOf(item: ParsedAttachment): string | undefined {
  return item.cid?.replace(/^<|>$/g, "").trim().toLowerCase() || undefined;
}

/**
 * HTML 里的 cid: 内嵌图片换成 data: 地址（网页的 iframe 不许发任何请求，只能这样显示）；
 * 返回换好的 HTML 和用上了哪些附件。不是图片的、HTML 里没引用到的不换
 */
function inlineCidImages(
  html: string,
  attachments: ParsedAttachment[],
): { html: string; used: Set<ParsedAttachment> } {
  const used = new Set<ParsedAttachment>();
  const byCid = new Map<string, ParsedAttachment>();
  for (const item of attachments) {
    const cid = cidOf(item);
    if (cid && item.contentType.toLowerCase().startsWith("image/")) byCid.set(cid, item);
  }
  if (!byCid.size) return { html, used };
  const replaced = html.replace(/cid:([^\s"'<>)]+)/gi, (match, raw: string) => {
    let cid = raw;
    try {
      cid = decodeURIComponent(raw);
    } catch {
      // 写坏的 %xx：照原样找
    }
    const item = byCid.get(cid.replace(/^<|>$/g, "").toLowerCase());
    if (!item) return match;
    used.add(item);
    return `data:${item.contentType.replace(/[^\w.+/-]/g, "")};base64,${item.content.toString("base64")}`;
  });
  return { html: replaced, used };
}

/**
 * 列给人看、能下载的附件：带着原来在 attachments 里的序号（下载地址用它）。
 * 正文里已经显示出来的内嵌图片不列；标成 related、正文里却没用上的照样列出来，免得看不见
 */
function listedAttachments(
  parsed: ParsedMail,
  inlined: Set<ParsedAttachment>,
): Array<{ index: number; item: ParsedAttachment }> {
  return parsed.attachments.flatMap((item, index) =>
    inlined.has(item) && item.contentDisposition !== "attachment" ? [] : [{ index, item }],
  );
}

function attachmentName(item: ParsedAttachment): string {
  return item.filename?.trim() || "attachment";
}

/** 取一封的信封、标记和解析好的原文；太大的只给信封。只读连接、BODY.PEEK，不改已读 */
async function fetchFull(
  client: ImapClient,
  uid: number,
): Promise<{ head: FetchMessageObject; parsed?: ParsedMail }> {
  const head = await client.fetchOne(String(uid), FETCH_SUMMARY, { uid: true });
  if (!head) throw new MailError(serverText("error.mail.messageNotFound"));
  if ((head.size ?? 0) > MAX_MAIL_BYTES) return { head };
  const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
  if (!message || !message.source) throw new MailError(serverText("error.mail.messageNotFound"));
  // cid 图片自己换（keepCidLinks），才知道哪些已经显示在正文里、不用再列成附件
  const parsed = await simpleParser(message.source, { keepCidLinks: true });
  return { head, parsed };
}

function flagsOf(item: Pick<FetchMessageObject, "flags">): MailFlags {
  return {
    seen: Boolean(item.flags?.has("\\Seen")),
    flagged: Boolean(item.flags?.has("\\Flagged")),
  };
}

/** 网页阅读视图：发件人、收件人、抄送、时间、主题、正文（纯文本和 HTML）、附件、已读和星标 */
export async function readMailView(
  account: MailAccount,
  clients: MailClients,
  input: { id: string; validity?: string | undefined },
): Promise<Omit<MailMessageView, "mailbox">> {
  const uid = uidOf(input.id);
  return withImap(account, clients, "inbox", async (client, box) => {
    checkValidity(box, input.validity);
    const { head, parsed } = await fetchFull(client, uid);
    const summary = summaryOf(head, "inbox");
    const fromName = head.envelope?.from?.[0]?.name?.trim();
    const base = {
      id: String(uid),
      validity: String(box.uidValidity),
      ...(fromName ? { fromName } : {}),
      ...(summary.fromAddress ? { fromAddress: summary.fromAddress } : {}),
      to: summary.to,
      subject: summary.subject,
      ...(summary.date ? { date: summary.date } : {}),
      ...flagsOf(head),
      forged: summary.senderAuthFailed,
    };
    if (!parsed) return { ...base, cc: [], text: "", attachments: [], tooLarge: true };
    const html = parsed.html ? inlineCidImages(parsed.html, parsed.attachments) : undefined;
    const attachments: MailAttachmentView[] = listedAttachments(
      parsed,
      html?.used ?? new Set(),
    ).map(({ index, item }) => ({
      index,
      name: attachmentName(item),
      contentType: item.contentType,
      size: item.size,
    }));
    return {
      ...base,
      cc: addressList(parsed.cc),
      ...(parsed.replyTo?.text ? { replyTo: parsed.replyTo.text } : {}),
      forged: base.forged || senderAuthFailed(parsed),
      text: (parsed.text ?? "").replace(/\r\n?/g, "\n").trim(),
      ...(html ? { html: html.html } : {}),
      attachments,
    };
  });
}

/** 阅读视图里下载一个附件：序号来自 readMailView 列出的 attachments[].index */
export async function readMailAttachment(
  account: MailAccount,
  clients: MailClients,
  input: { id: string; index: number; validity?: string | undefined },
): Promise<{ name: string; contentType: string; content: Buffer }> {
  const uid = uidOf(input.id);
  return withImap(account, clients, "inbox", async (client, box) => {
    checkValidity(box, input.validity);
    const { parsed } = await fetchFull(client, uid);
    const html = parsed?.html ? inlineCidImages(parsed.html, parsed.attachments) : undefined;
    const found = parsed
      ? listedAttachments(parsed, html?.used ?? new Set()).find(
          ({ index }) => index === input.index,
        )
      : undefined;
    if (!found) throw new MailError(serverText("error.mail.attachmentNotFound"));
    return {
      name: attachmentName(found.item),
      contentType: found.item.contentType,
      content: found.item.content,
    };
  });
}

/**
 * 几封邮件现在的已读、星标（打开卡片时以服务器上的为准）。不在收件箱里的给 null；
 * 收件箱重建过（validity 对不上）的全是 null：同一个 id 已经不是提醒里那封
 */
export async function readMailFlags(
  account: MailAccount,
  clients: MailClients,
  input: { ids: string[]; validity?: string | undefined },
): Promise<{ validity: string; flags: Record<string, MailFlags | null> }> {
  const uids = [...new Set(input.ids.map((id) => uidOf(id)))].slice(0, MAIL_FLAGS_MAX_IDS);
  return withImap(account, clients, "inbox", async (client, box) => {
    const validity = String(box.uidValidity);
    const flags: Record<string, MailFlags | null> = Object.fromEntries(
      uids.map((uid) => [String(uid), null]),
    );
    if (input.validity !== undefined && input.validity !== validity) return { validity, flags };
    const items = await client.fetchAll(uids, { uid: true, flags: true }, { uid: true });
    for (const item of items) {
      if (String(item.uid) in flags) flags[String(item.uid)] = flagsOf(item);
    }
    return { validity, flags };
  });
}

/** 房主在网页上标已读 / 未读、加 / 取消星标：读写打开收件箱，用 STORE 写回服务器，返回改完的样子 */
export async function setMailFlags(
  account: MailAccount,
  clients: MailClients,
  input: {
    id: string;
    validity?: string | undefined;
    seen?: boolean | undefined;
    flagged?: boolean | undefined;
  },
): Promise<MailFlags> {
  const uid = uidOf(input.id);
  return withImap(
    account,
    clients,
    "inbox",
    async (client, box) => {
      checkValidity(box, input.validity);
      const query = { uid: true, flags: true } as const;
      const before = await client.fetchOne(String(uid), query, { uid: true });
      if (!before) throw new MailError(serverText("error.mail.messageNotFound"));
      const add: string[] = [];
      const remove: string[] = [];
      if (input.seen !== undefined) (input.seen ? add : remove).push("\\Seen");
      if (input.flagged !== undefined) (input.flagged ? add : remove).push("\\Flagged");
      if (add.length) await client.messageFlagsAdd(String(uid), add, { uid: true });
      if (remove.length) await client.messageFlagsRemove(String(uid), remove, { uid: true });
      const after = await client.fetchOne(String(uid), query, { uid: true });
      if (!after) throw new MailError(serverText("error.mail.messageNotFound"));
      return flagsOf(after);
    },
    { readOnly: false },
  );
}

/* ---------- 整个收件箱标为已读、撤销（只给房主） ---------- */

/** 整批改已读时一条 STORE 最多带几封：邮件 id 压成 101:150,152 这样的写法，几百封一批，命令不会太长 */
export const MAIL_MARK_BATCH = 300;

/** 一串邮件 id（不用排好序、可以重复）压成 IMAP 的 UID 集合：连着的写成 a:b，其余用逗号隔开 */
export function compactUids(uids: readonly number[]): string {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const parts: string[] = [];
  let start: number | undefined;
  let end = 0;
  for (const uid of sorted) {
    if (start !== undefined && uid === end + 1) {
      end = uid;
      continue;
    }
    if (start !== undefined) parts.push(start === end ? String(start) : `${start}:${end}`);
    start = uid;
    end = uid;
  }
  if (start !== undefined) parts.push(start === end ? String(start) : `${start}:${end}`);
  return parts.join(",");
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size));
  }
  return result;
}

/**
 * 搜收件箱里的邮件 id（从小到大）。imapflow 搜失败时返回 false 而不是抛错：
 * 这里当成失败，不能当成「没有未读」，否则会告诉人「已经全部标完了」
 */
async function searchUids(client: ImapClient, query: Record<string, unknown>): Promise<number[]> {
  const found = await client.search(query, { uid: true });
  if (!found) throw new MailError(serverText("error.mail.searchFailed"));
  return [...found].sort((a, b) => a - b);
}

/** 收件箱现在有几封未读：只读打开（EXAMINE），不改任何标记 */
export async function countUnread(
  account: MailAccount,
  clients: MailClients,
): Promise<{ validity: string; unread: number; upTo: number }> {
  return withImap(account, clients, "inbox", async (client, box) => {
    const unread = await searchUids(client, { seen: false });
    return { validity: String(box.uidValidity), unread: unread.length, upTo: unread.at(-1) ?? 0 };
  });
}

export type MailMarkInput = {
  /** true=标为已读（+FLAGS \Seen），false=改回未读（-FLAGS \Seen） */
  seen: boolean;
  /** 收件箱里的未读（只能 seen=true）；upTo 给了就只到这个 id（含），之后才到的不算 */
  all?: { upTo?: number | undefined } | undefined;
  /** 指定哪几封：只改现在和 seen 不一样的那些 */
  uids?: readonly number[] | undefined;
  /** 数的时候收件箱的 UIDVALIDITY：对不上（收件箱重建过）就什么都不改 */
  validity?: string | undefined;
  batchSize?: number | undefined;
};

export type MailMarkOutcome = {
  validity: string;
  seen: boolean;
  total: number;
  done: number;
  /** 实际改了的邮件 id：撤销时原样改回去 */
  changed: number[];
  /** 中途断了：要改但还没改的邮件 id（撤销断在半路时留着接着撤） */
  pending: number[];
  unread?: number;
  error?: ServerText;
  stoppedAt?: string;
};

/**
 * 整批改已读：只动收件箱（INBOX）。Gmail 的「所有邮件」、各家的其他文件夹都不打开，
 * 已归档的未读不会被标掉。
 * - 先找出要改的：整箱是 UID SEARCH UNSEEN；指定的先取一遍 FLAGS，已经是这个状态的不算。
 * - 再按批 UID STORE +FLAGS.SILENT / -FLAGS.SILENT (\Seen)，几百封一批。
 * - 中途断了不抛错：返回已经改好的封数和断在哪一批，再做一次只会改还没改的（整箱的重新搜未读），
 *   改好的不会重复改，所以重试没有副作用。
 */
export async function markMail(
  account: MailAccount,
  clients: MailClients,
  input: MailMarkInput,
): Promise<MailMarkOutcome> {
  const batchSize = Math.max(1, input.batchSize ?? MAIL_MARK_BATCH);
  return withImap(
    account,
    clients,
    "inbox",
    async (client, box) => {
      // 收件箱重建过：邮件 id 全变了，一封都不改（和「这条提醒里的邮件对不上了」分开说）
      checkValidity(box, input.validity, "error.mail.markValidity");
      const validity = String(box.uidValidity);
      let targets: number[];
      if (input.all) {
        const upTo = input.all.upTo;
        targets = await searchUids(client, { seen: false, ...(upTo ? { uid: `1:${upTo}` } : {}) });
      } else {
        targets = [];
        for (const chunk of chunks([...new Set(input.uids ?? [])], batchSize)) {
          const items = await client.fetchAll(
            compactUids(chunk),
            { uid: true, flags: true },
            { uid: true },
          );
          for (const item of items) {
            if (Boolean(item.flags?.has("\\Seen")) !== input.seen) targets.push(item.uid);
          }
        }
        targets.sort((a, b) => a - b);
      }
      const changed: number[] = [];
      let failure: { error: ServerText; stoppedAt: string } | undefined;
      for (const chunk of chunks(targets, batchSize)) {
        const range = compactUids(chunk);
        const options = { uid: true, silent: true };
        let ok = false;
        let reason: string | undefined;
        try {
          ok = input.seen
            ? await client.messageFlagsAdd(range, ["\\Seen"], options)
            : await client.messageFlagsRemove(range, ["\\Seen"], options);
        } catch (error) {
          reason = describeError(error);
        }
        if (!ok) {
          failure = {
            error: reason
              ? serverText("error.mail.markStopped", { error: reason })
              : serverText("error.mail.markRefused"),
            stoppedAt: String(chunk[0]),
          };
          break;
        }
        changed.push(...chunk);
      }
      // 收件箱现在还有几封未读：断了的连接上就不查了
      let unread: number | undefined;
      if (!failure) {
        unread = await searchUids(client, { seen: false }).then(
          (uids) => uids.length,
          () => undefined,
        );
      }
      return {
        validity,
        seen: input.seen,
        total: targets.length,
        done: changed.length,
        changed,
        // 按批顺序改、断在第一批失败的地方：没改的就是后面这些
        pending: targets.slice(changed.length),
        ...(unread === undefined ? {} : { unread }),
        ...(failure ?? {}),
      };
    },
    { readOnly: false },
  );
}

/** 回复时要接上的原邮件：Message-ID、引用链、主题 */
async function threadOf(
  account: MailAccount,
  clients: MailClients,
  id: string,
): Promise<{ messageId: string; references: string[]; subject: string } | undefined> {
  return withImap(account, clients, "inbox", async (client) => {
    const message = await client.fetchOne(
      id,
      { uid: true, envelope: true, headers: ["references"] },
      { uid: true },
    );
    const messageId = message ? message.envelope?.messageId : undefined;
    if (!message || !messageId) return undefined;
    const raw = message.headers?.toString("utf8") ?? "";
    const references = (raw.replace(/\r?\n\s+/g, " ").match(/<[^<>\s]+>/g) ?? []).slice(-10);
    return { messageId, references, subject: message.envelope?.subject ?? "" };
  });
}

export async function sendMail(
  account: MailAccount,
  clients: MailClients,
  draft: MailDraft,
): Promise<{ messageId: string }> {
  const thread = draft.replyTo ? await threadOf(account, clients, draft.replyTo) : undefined;
  if (draft.replyTo && !thread) throw new MailError(serverText("error.mail.messageNotFound"));
  const messageId = `<${SENT_ID_PREFIX}${randomUUID()}@${mailDomain(account.address) || "superhive"}>`;
  const options: SendMailOptions = {
    from: account.address,
    to: draft.to,
    ...(draft.cc?.length ? { cc: draft.cc } : {}),
    subject: draft.subject,
    text: draft.text,
    messageId,
    date: new Date(),
    ...(thread
      ? { inReplyTo: thread.messageId, references: [...thread.references, thread.messageId] }
      : {}),
  };
  // 先拼好原文：发出去的和存进「已发送」的是同一封
  const raw = await new MailComposer(options).compile().build();
  const smtpServer = serverOptions(clients, serversOf(account).smtp, account);
  const smtp = clients.smtp(smtpServer);
  try {
    await smtp.sendMail({
      envelope: { from: account.address, to: [...draft.to, ...(draft.cc ?? [])] },
      raw,
    });
  } catch (error) {
    throw smtpError(error, smtpServer);
  } finally {
    smtp.close();
  }
  // Gmail 会自己存一份；QQ、网易经 SMTP 发的不会，补存一份到「已发送」（失败不影响已经发出）
  if (account.channel !== "gmail") {
    await withImap(account, clients, "inbox", async (client) => {
      const path = await sentPath(client);
      if (path) await client.append(path, raw, ["\\Seen"]);
    }).catch(() => undefined);
  }
  return { messageId };
}

/* ---------- 盯收件箱 ---------- */

export type MailCursor = { validity: string; last: number };

/** 新到的一封：信封加正文摘要，以及发件人显示名（网页的邮件卡片分开显示名字和地址） */
export type NewMail = MailSummary & { snippet: string; fromName?: string };

export type MailWatcherEvents = {
  /** validity：收件箱的 UIDVALIDITY，提醒里带上，网页看全文、改标记时核对 */
  onMail(mails: NewMail[], validity: string): void;
  onStatus(status: "connected" | "error", detail?: ServerText): void;
};

/**
 * 一直连着收件箱等新邮件。只报新到的：连接之前的不报；断线期间到的重连后补报；
 * 自己发出的信（发给自己时会进收件箱）不报。
 */
export class MailWatcher {
  private imap: ImapClient | undefined;
  private stopped = false;
  private checking: Promise<void> | undefined;
  private checkAgain = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private wake: (() => void) | undefined;
  private reconnecting = false;
  private failures = 0;

  constructor(
    private readonly account: MailAccount,
    private readonly cursor: { get(): MailCursor | undefined; set(cursor: MailCursor): void },
    private readonly clients: MailClients,
    private readonly events: MailWatcherEvents,
    private readonly log: (message: string, detail?: unknown) => void,
  ) {}

  /** 连上就返回；连不上（授权码不对除外）在后台按退避一直重试 */
  async start(): Promise<void> {
    await this.connectLoop();
    if (this.stopped) return;
    this.events.onStatus("connected");
    this.pollTimer = setInterval(() => void this.check(true), POLL_MS);
    this.pollTimer.unref();
  }

  private async connectLoop(): Promise<void> {
    for (;;) {
      try {
        await this.open();
        this.failures = 0;
        return;
      } catch (error) {
        if (this.stopped) return;
        if (isAuthFailure(error)) throw error;
        this.events.onStatus(
          "error",
          error instanceof MailError
            ? error.text
            : serverText("error.mail.disconnected", { error: describeError(error) }),
        );
        await this.wait(Math.min(RECONNECT_MIN_MS * 2 ** this.failures, RECONNECT_MAX_MS));
        this.failures += 1;
        if (this.stopped) return;
      }
    }
  }

  /** 可被 close() 提前叫醒的等待 */
  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = undefined;
        resolve();
      }, ms);
      timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }

  private async open(): Promise<void> {
    // 盯收件箱的长连接照旧读写打开（SELECT），和改版前一样；它只 NOOP、取信封和 BODY.PEEK，不改标记
    const { client, uidValidity, uidNext } = await openImap(
      this.account,
      this.clients,
      "inbox",
      false,
    );
    client.on("exists", () => void this.check(false));
    client.on("close", () => {
      if (this.imap === client) this.lost(new Error("connection closed"));
    });
    if (this.stopped) {
      await client.logout().catch(() => client.close());
      return;
    }
    // 第一次连、或服务器重建了收件箱（UIDVALIDITY 变了）：从现在开始算，之前的不报
    const validity = String(uidValidity);
    if (this.cursor.get()?.validity !== validity) {
      this.cursor.set({ validity, last: Math.max(0, uidNext - 1) });
    }
    this.imap = client;
    await this.check(false);
  }

  private lost(error: unknown): void {
    this.imap = undefined;
    if (this.stopped || this.reconnecting) return;
    this.reconnecting = true;
    this.events.onStatus(
      "error",
      serverText("error.mail.disconnected", { error: describeError(error) }),
    );
    void (async () => {
      try {
        await this.wait(RECONNECT_MIN_MS);
        if (this.stopped) return;
        await this.connectLoop();
        if (!this.stopped) this.events.onStatus("connected");
      } catch (reason) {
        if (!this.stopped)
          this.events.onStatus(
            "error",
            reason instanceof MailError
              ? reason.text
              : serverText("error.mail.disconnected", { error: describeError(reason) }),
          );
      } finally {
        this.reconnecting = false;
      }
    })();
  }

  /** 同时只跑一轮，跑的时候又来了新邮件就再跑一轮 */
  private check(poll: boolean): Promise<void> {
    if (this.checking) {
      this.checkAgain = true;
      return this.checking;
    }
    this.checking = (async () => {
      let first = true;
      do {
        this.checkAgain = false;
        await this.fetchNew(poll && first);
        first = false;
      } while (this.checkAgain && !this.stopped);
    })()
      .catch((error: unknown) => this.log("mail fetch failed", describeError(error)))
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private async fetchNew(poll: boolean): Promise<void> {
    const client = this.imap;
    const cursor = this.cursor.get();
    if (!client || !cursor || this.stopped) return;
    // 有的服务器 IDLE 推得不及时：兜底轮询时先 NOOP，让服务器把新到的邮件报上来
    if (poll) await client.noop();
    // 「N:*」在 N 超过最大 UID 时会返回最后一封，所以还要按 UID 再筛一遍
    const items = (await client.fetchAll(`${cursor.last + 1}:*`, FETCH_SUMMARY, { uid: true }))
      .filter((item) => item.uid > cursor.last)
      .sort((a, b) => a.uid - b.uid);
    if (!items.length) return;
    const self = this.account.address.toLowerCase();
    const mails: NewMail[] = items
      .map((item) => ({ item, summary: summaryOf(item, "inbox") }))
      // 自己代发的（发给自己时会进收件箱）不报：Message-ID 是我们生成的、并且发件人就是这个邮箱。
      // 只看 Message-ID 的话，外人伪造一个同样前缀的就能让邮件不出提醒
      .filter(
        ({ item, summary }) =>
          !(
            item.envelope?.messageId?.startsWith(`<${SENT_ID_PREFIX}`) &&
            summary.fromAddress === self
          ),
      )
      .map(({ item, summary }) => {
        const fromName = item.envelope?.from?.[0]?.name?.trim();
        return { ...summary, snippet: "", ...(fromName ? { fromName } : {}) };
      });
    // 摘要只在单封时有用（多封合成一条，只列主题）：只读开头一段，不下载整封
    if (mails.length === 1) {
      try {
        const message = await client.fetchOne(
          mails[0]!.id,
          { source: { start: 0, maxLength: SNIPPET_FETCH_BYTES } },
          { uid: true },
        );
        if (message && message.source)
          mails[0]!.snippet = snippetOf((await simpleParser(message.source)).text);
      } catch (error) {
        this.log("mail snippet failed", describeError(error));
      }
    }
    if (this.stopped || this.imap !== client) return;
    this.cursor.set({ validity: cursor.validity, last: items.at(-1)!.uid });
    if (mails.length) this.events.onMail(mails, cursor.validity);
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.wake?.();
    const client = this.imap;
    this.imap = undefined;
    if (client) await client.logout().catch(() => client.close());
  }
}
