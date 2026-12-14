import { EventEmitter } from "node:events";
import type { SendMailOptions } from "nodemailer";
import type { MailClients } from "./mailbox.js";

/** 测试和截图用的假邮件服务器：收件箱、已发送，记下 SMTP 发出去的信 */

type Stored = {
  uid: number;
  from: { name?: string; address: string };
  to: string;
  subject: string;
  messageId: string;
  seen: boolean;
  flagged: boolean;
  source: Buffer;
};

type RawAttachment = { name: string; content: string; contentType?: string };
/** HTML 正文里用 cid: 引用的内嵌图片；content 是 base64 */
type RawInline = { cid: string; contentType: string; content: string; name?: string };

function mimePart(headers: string[], body: string): string {
  return [...headers, "", body].join("\r\n");
}

function multipart(kind: string, boundary: string, parts: string[]): string {
  return [
    `Content-Type: multipart/${kind}; boundary="${boundary}"`,
    "",
    ...parts.flatMap((part) => [`--${boundary}`, part]),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

const TEXT_HEADERS = ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit"];
const HTML_HEADERS = ["Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: 8bit"];

export function raw(input: {
  from: string;
  to?: string;
  cc?: string;
  subject?: string;
  body?: string;
  /** 有 HTML 时和 body 拼成 multipart/alternative（只给 html 就只有 HTML） */
  html?: string;
  inline?: RawInline[];
  messageId: string;
  inReplyTo?: string;
  headers?: string[];
  attachment?: RawAttachment;
  attachments?: RawAttachment[];
}): string {
  const head = [
    `From: ${input.from}`,
    `To: ${input.to ?? "bot@qq.com"}`,
    ...(input.cc ? [`Cc: ${input.cc}`] : []),
    `Subject: ${input.subject ?? ""}`,
    `Message-ID: ${input.messageId}`,
    "Date: Sun, 22 Nov 2026 14:00:00 +0800",
    ...(input.inReplyTo
      ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`]
      : []),
    ...(input.headers ?? []),
    "MIME-Version: 1.0",
  ];
  const attachments = [
    ...(input.attachment ? [input.attachment] : []),
    ...(input.attachments ?? []),
  ];
  if (!attachments.length && input.html === undefined) {
    return [...head, ...TEXT_HEADERS, "", input.body ?? ""].join("\r\n");
  }
  // 正文：纯文本、HTML（带内嵌图片时包成 related）、两样都有时包成 alternative
  let html: string | undefined;
  if (input.html !== undefined) {
    html = mimePart(HTML_HEADERS, input.html);
    if (input.inline?.length) {
      html = multipart("related", "rel", [
        html,
        ...input.inline.map((item) =>
          mimePart(
            [
              `Content-Type: ${item.contentType}${item.name ? `; name="${item.name}"` : ""}`,
              "Content-Transfer-Encoding: base64",
              `Content-ID: <${item.cid}>`,
              `Content-Disposition: inline${item.name ? `; filename="${item.name}"` : ""}`,
            ],
            item.content,
          ),
        ),
      ]);
    }
  }
  const text = input.body !== undefined ? mimePart(TEXT_HEADERS, input.body) : undefined;
  const body =
    html && text
      ? multipart("alternative", "alt", [text, html])
      : (html ?? text ?? mimePart(TEXT_HEADERS, ""));
  if (!attachments.length) return [...head, body].join("\r\n");
  return [
    ...head,
    multipart("mixed", "b1", [
      body,
      ...attachments.map((item) =>
        mimePart(
          [
            `Content-Type: ${item.contentType ?? "text/plain"}; name="${item.name}"`,
            `Content-Disposition: attachment; filename="${item.name}"`,
          ],
          item.content,
        ),
      ),
    ]),
  ].join("\r\n");
}

/** IMAP 的 UID 集合（101、101:150、101:150,152）：返回判断某个 id 在不在里面的函数 */
export function parseUidSet(set: string): (uid: number) => boolean {
  const ranges = set.split(",").map((part) => {
    const [from, to] = part.split(":").map(Number);
    const end = to ?? from!;
    return [Math.min(from!, end), Math.max(from!, end)] as const;
  });
  return (uid) => ranges.some(([from, to]) => uid >= from && uid <= to);
}

export class FakeMailServer {
  password = "authcode";
  validity = 7n;
  nextUid = 101;
  folders: Record<string, Stored[]> = { INBOX: [], "Sent Messages": [] };
  sent: SendMailOptions[] = [];
  clients: FakeImap[] = [];
  /** 设了就让 IMAP 连接失败（模拟断网） */
  offline = false;
  /** 设了就让 SMTP 连接超时（模拟连不上发信服务器） */
  smtpOffline = false;
  /** 每次开连接时拿到的服务器参数（看走没走代理） */
  connections: Array<{ kind: "imap" | "smtp"; host: string; port: number; proxy?: string }> = [];
  /** 每次取原文读了多少字节（看新邮件摘要是不是只读开头） */
  sourceReads: number[] = [];
  /** 设了就让发信等它（模拟发信途中） */
  sendGate: Promise<void> | undefined;
  /** IMAP 退出登录要多久（模拟旧连接还在退出的空档） */
  logoutDelayMs = 0;
  /** 每次打开文件夹：路径和是不是只读（EXAMINE） */
  opens: Array<{ path: string; readOnly: boolean }> = [];
  /** 改过的标记：STORE +FLAGS / -FLAGS */
  stores: Array<{ uid: number; op: "add" | "remove"; flags: string[] }> = [];
  /** 每条 STORE 命令带的 UID 集合原文和选项（看整批改是不是分批、带没带 .SILENT） */
  storeCommands: Array<{ range: string; op: "add" | "remove"; silent: boolean }> = [];
  /** 设了就让第几条 STORE 起失败（从 0 数）：模拟改到一半断线 */
  failStoreAt: number | undefined;
  /** 失败的方式：throw=连接断了抛错；refuse=服务器回 NO（imapflow 返回 false） */
  failStoreMode: "throw" | "refuse" = "throw";
  /** 一条 STORE 最多认几封：模拟服务器对命令长度的限制 */
  maxStoreUids = Infinity;
  /** 设了就让搜索失败（imapflow 搜失败时返回 false） */
  searchFails = false;
  /** 还连着的 IMAP 连接数 */
  get openConnections(): number {
    return this.clients.length;
  }

  deliver(input: {
    from: string;
    cc?: string;
    subject?: string;
    body?: string;
    html?: string;
    inline?: RawInline[];
    headers?: string[];
    messageId?: string;
    attachment?: RawAttachment;
    attachments?: RawAttachment[];
    seen?: boolean;
    flagged?: boolean;
  }): Stored {
    const uid = this.nextUid++;
    const messageId = input.messageId ?? `<m-${uid}@example.com>`;
    const match = /^(.*)<([^>]+)>$/.exec(input.from);
    const from = match ? { name: match[1]!.trim(), address: match[2]! } : { address: input.from };
    const item: Stored = {
      uid,
      from,
      to: "bot@qq.com",
      subject: input.subject ?? "",
      messageId,
      seen: input.seen ?? false,
      flagged: input.flagged ?? false,
      source: Buffer.from(raw({ ...input, messageId })),
    };
    this.folders.INBOX!.push(item);
    for (const client of this.clients) client.emit("exists", { path: "INBOX" });
    return item;
  }

  private record(
    kind: "imap" | "smtp",
    options: { host: string; port: number; proxy?: string | undefined },
  ) {
    this.connections.push({
      kind,
      host: options.host,
      port: options.port,
      ...(options.proxy ? { proxy: options.proxy } : {}),
    });
  }

  mailClients(): MailClients {
    return {
      imap: (options) => {
        this.record("imap", options);
        return new FakeImap(this, options.pass) as unknown as ReturnType<MailClients["imap"]>;
      },
      smtp: (options) => {
        this.record("smtp", options);
        const reachable = () => {
          if (this.smtpOffline)
            throw Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" });
        };
        return {
          verify: async () => {
            reachable();
            if (options.pass !== this.password)
              throw Object.assign(new Error("535 auth failed"), { code: "EAUTH" });
            return true;
          },
          sendMail: async (mail) => {
            reachable();
            await this.sendGate;
            this.sent.push(mail);
            return {};
          },
          close: () => undefined,
        };
      },
    };
  }
}

class FakeImap extends EventEmitter {
  private path = "INBOX";
  private readOnly = false;
  constructor(
    private readonly server: FakeMailServer,
    private readonly pass: string,
  ) {
    super();
  }
  async connect() {
    if (this.server.offline)
      throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
    if (this.pass !== this.server.password)
      throw Object.assign(new Error("Authentication failed"), { authenticationFailed: true });
    this.server.clients.push(this);
  }
  async list() {
    return [{ path: "INBOX" }, { path: "Sent Messages", specialUse: "\\Sent" }];
  }
  async mailboxOpen(path: string, options: { readOnly?: boolean } = {}) {
    this.path = path;
    this.readOnly = Boolean(options.readOnly);
    this.server.opens.push({ path, readOnly: this.readOnly });
    return { uidValidity: this.server.validity, uidNext: this.server.nextUid };
  }
  private get box(): Stored[] {
    return this.server.folders[this.path] ?? [];
  }
  async noop() {}
  async search(query: Record<string, unknown>) {
    if (this.server.searchFails) return false;
    const uids = typeof query.uid === "string" ? parseUidSet(query.uid) : undefined;
    return this.box
      .filter((item) => {
        if (uids && !uids(item.uid)) return false;
        if (query.seen === false && item.seen) return false;
        if (typeof query.from === "string" && !item.from.address.includes(query.from)) return false;
        if (typeof query.subject === "string" && !item.subject.includes(query.subject))
          return false;
        if (typeof query.text === "string" && !item.source.toString().includes(query.text))
          return false;
        return true;
      })
      .map((item) => item.uid);
  }
  private view(item: Stored) {
    return {
      uid: item.uid,
      size: item.source.length,
      flags: new Set([...(item.seen ? ["\\Seen"] : []), ...(item.flagged ? ["\\Flagged"] : [])]),
      internalDate: new Date("2026-11-22T06:00:00Z"),
      bodyStructure: item.source.includes("attachment;")
        ? { childNodes: [{ disposition: "attachment" }] }
        : {},
      envelope: {
        from: [item.from],
        to: [{ address: item.to }],
        subject: item.subject,
        messageId: item.messageId,
        date: new Date("2026-11-22T06:00:00Z"),
      },
      headers: Buffer.from(
        item.source
          .toString()
          .split("\r\n")
          .filter(
            (line) => line.startsWith("References:") || line.startsWith("Authentication-Results:"),
          )
          .join("\r\n"),
      ),
    };
  }
  async fetchAll(range: string | number[]) {
    const all = this.box;
    if (Array.isArray(range)) {
      return all.filter((item) => range.includes(item.uid)).map((item) => this.view(item));
    }
    if (!range.includes("*")) {
      const wanted = parseUidSet(range);
      return all.filter((item) => wanted(item.uid)).map((item) => this.view(item));
    }
    const start = Number(range.split(":")[0]);
    const list = all.filter((item) => item.uid >= start);
    // 和真的 IMAP 一样：「N:*」超过最大 UID 时返回最后一封
    return (list.length ? list : all.slice(-1)).map((item) => this.view(item));
  }
  async fetchOne(
    uid: string,
    query: { source?: boolean | { start?: number; maxLength?: number } },
  ) {
    const found = this.box.find((item) => item.uid === Number(uid));
    if (!found) return false;
    // 读信不改已读状态（BODY.PEEK）
    if (!query.source) return this.view(found);
    const part =
      typeof query.source === "object"
        ? found.source.subarray(
            query.source.start ?? 0,
            (query.source.start ?? 0) + (query.source.maxLength ?? found.source.length),
          )
        : found.source;
    this.server.sourceReads.push(part.length);
    return { uid: found.uid, source: part };
  }
  /**
   * 和真的服务器一样：EXAMINE（只读）打开的文件夹不许改标记；UID 集合里不存在的 id 不管。
   * 单封（setMailFlags）找不到时返回 false，和以前一样
   */
  private store(
    range: string,
    flags: string[],
    op: "add" | "remove",
    options: { silent?: boolean } = {},
  ) {
    if (this.readOnly) throw new Error("NO [READ-ONLY] mailbox is read-only");
    const index = this.server.storeCommands.length;
    this.server.storeCommands.push({ range, op, silent: Boolean(options.silent) });
    if (this.server.failStoreAt !== undefined && index >= this.server.failStoreAt) {
      if (this.server.failStoreMode === "refuse") return false;
      this.drop();
      throw Object.assign(new Error("Connection closed"), { code: "NoConnection" });
    }
    const wanted = parseUidSet(range);
    const found = this.box.filter((item) => wanted(item.uid));
    if (found.length > this.server.maxStoreUids) return false;
    if (!found.length) return false;
    for (const item of found) {
      this.server.stores.push({ uid: item.uid, op, flags });
      for (const flag of flags) {
        if (flag === "\\Seen") item.seen = op === "add";
        if (flag === "\\Flagged") item.flagged = op === "add";
      }
    }
    return true;
  }
  async messageFlagsAdd(range: string, flags: string[], options?: { silent?: boolean }) {
    return this.store(range, flags, "add", options);
  }
  async messageFlagsRemove(range: string, flags: string[], options?: { silent?: boolean }) {
    return this.store(range, flags, "remove", options);
  }
  async append(path: string, content: Buffer | string) {
    this.server.folders[path]!.push({
      uid: this.server.nextUid++,
      from: { address: "bot@qq.com" },
      to: "",
      subject: "",
      messageId: "",
      seen: true,
      flagged: false,
      source: Buffer.from(content),
    });
  }
  async logout() {
    if (this.server.logoutDelayMs)
      await new Promise((resolve) => setTimeout(resolve, this.server.logoutDelayMs));
    this.drop();
  }
  close() {
    this.drop();
  }
  /** 服务器把连接断掉 */
  drop() {
    this.server.clients = this.server.clients.filter((item) => item !== this);
    this.emit("close");
  }
}
