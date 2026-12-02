import { randomUUID } from "node:crypto";
import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import nodemailer, { type SendMailOptions } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import {
  MAIL_PRESETS,
  mailDomain,
  serverText,
  type MailChannel,
  type ServerText,
} from "@superhive/protocol";

/**
 * 邮箱的 IMAP / SMTP 操作：QQ 邮箱、网易邮箱、Gmail 共用。
 * - 盯收件箱（MailWatcher）：IDLE 等新邮件，另有每分钟一次兜底；记下 UIDVALIDITY + UID 游标，
 *   连接之前的邮件不算新邮件，断线、重启后接着上次的位置，期间到的不漏、也不重复提醒。
 * - 搜索、读信、发信每次单独开一条短连接，不和盯收件箱的长连接抢。读信用 BODY.PEEK，不会把邮件标成已读。
 * - 发信走 SMTP；QQ 邮箱、网易邮箱经 SMTP 发的信不会自动进「已发送」，发完再补一份进去。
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

type ServerOptions = { host: string; port: number; user: string; pass: string };

export type MailClients = {
  imap(options: ServerOptions): ImapClient;
  smtp(options: ServerOptions): SmtpClient;
};

export const realMailClients: MailClients = {
  imap: ({ host, port, user, pass }) =>
    new ImapFlow({
      host,
      port,
      secure: true,
      auth: { user, pass },
      logger: false,
      // 网易要求客户端先报上名字（IMAP ID），否则登录后选不了收件箱（Unsafe Login）
      clientInfo: { name: "SuperHive", vendor: "SuperHive", version: "1.0" },
      connectionTimeout: 20_000,
    }),
  smtp: ({ host, port, user, pass }) =>
    nodemailer.createTransport({
      host,
      port,
      secure: true,
      auth: { user, pass },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
    }),
};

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

function imapError(error: unknown, host: string): MailError {
  if (error instanceof MailError) return error;
  if (isAuthError(error)) return new MailError(serverText("error.mail.authFailed"));
  return new MailError(serverText("error.mail.imapFailed", { host, error: describeError(error) }));
}

function smtpError(error: unknown, host: string): MailError {
  if (error instanceof MailError) return error;
  if (isAuthError(error)) return new MailError(serverText("error.mail.authFailed"));
  return new MailError(serverText("error.mail.smtpFailed", { host, error: describeError(error) }));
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

/** 正文压成一行做摘要（新邮件提醒用） */
export function snippetOf(text: string | undefined): string {
  const flat = cleanSnippet(text ?? "");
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
): Promise<{ client: ImapClient; path: string; uidValidity: bigint; uidNext: number }> {
  const { host, port } = serversOf(account).imap;
  const client = clients.imap({ host, port, user: account.address, pass: account.password });
  // ImapFlow 的 error 事件没人听会让进程崩掉
  client.on("error", () => undefined);
  try {
    await client.connect();
    const path = folder === "sent" ? ((await sentPath(client)) ?? "Sent") : "INBOX";
    const box = await client.mailboxOpen(path, { readOnly: folder === "sent" });
    return { client, path, uidValidity: box.uidValidity, uidNext: box.uidNext };
  } catch (error) {
    await client.logout().catch(() => client.close());
    throw imapError(error, host);
  }
}

async function withImap<T>(
  account: MailAccount,
  clients: MailClients,
  folder: MailFolder,
  run: (client: ImapClient) => Promise<T>,
): Promise<T> {
  const { client } = await openImap(account, clients, folder);
  try {
    return await run(client);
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
  const smtp = clients.smtp({
    ...serversOf(account).smtp,
    user: account.address,
    pass: account.password,
  });
  try {
    await smtp.verify();
  } catch (error) {
    throw smtpError(error, serversOf(account).smtp.host);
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
  const smtpServer = serversOf(account).smtp;
  const smtp = clients.smtp({ ...smtpServer, user: account.address, pass: account.password });
  try {
    await smtp.sendMail({
      envelope: { from: account.address, to: [...draft.to, ...(draft.cc ?? [])] },
      raw,
    });
  } catch (error) {
    throw smtpError(error, smtpServer.host);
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
  onMail(mails: NewMail[]): void;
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
    const { client, uidValidity, uidNext } = await openImap(this.account, this.clients);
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
    if (mails.length) this.events.onMail(mails);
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
