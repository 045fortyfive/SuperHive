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
  source: Buffer;
};

export function raw(input: {
  from: string;
  to?: string;
  subject?: string;
  body?: string;
  messageId: string;
  inReplyTo?: string;
  headers?: string[];
  attachment?: { name: string; content: string };
}): string {
  const head = [
    `From: ${input.from}`,
    `To: ${input.to ?? "bot@qq.com"}`,
    `Subject: ${input.subject ?? ""}`,
    `Message-ID: ${input.messageId}`,
    "Date: Sun, 22 Nov 2026 14:00:00 +0800",
    ...(input.inReplyTo
      ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`]
      : []),
    ...(input.headers ?? []),
    "MIME-Version: 1.0",
  ];
  if (!input.attachment) {
    return [
      ...head,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      input.body ?? "",
    ].join("\r\n");
  }
  return [
    ...head,
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    input.body ?? "",
    "--b1",
    `Content-Type: text/plain; name="${input.attachment.name}"`,
    `Content-Disposition: attachment; filename="${input.attachment.name}"`,
    "",
    input.attachment.content,
    "--b1--",
  ].join("\r\n");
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

  deliver(input: {
    from: string;
    subject?: string;
    body?: string;
    headers?: string[];
    messageId?: string;
    attachment?: { name: string; content: string };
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
      seen: false,
      source: Buffer.from(raw({ ...input, messageId })),
    };
    this.folders.INBOX!.push(item);
    for (const client of this.clients) client.emit("exists", { path: "INBOX" });
    return item;
  }

  mailClients(): MailClients {
    return {
      imap: (options) =>
        new FakeImap(this, options.pass) as unknown as ReturnType<MailClients["imap"]>,
      smtp: (options) => ({
        verify: async () => {
          if (options.pass !== this.password)
            throw Object.assign(new Error("535 auth failed"), { code: "EAUTH" });
          return true;
        },
        sendMail: async (mail) => {
          this.sent.push(mail);
          return {};
        },
        close: () => undefined,
      }),
    };
  }
}

class FakeImap extends EventEmitter {
  private path = "INBOX";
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
  async mailboxOpen(path: string) {
    this.path = path;
    return { uidValidity: this.server.validity, uidNext: this.server.nextUid };
  }
  private get box(): Stored[] {
    return this.server.folders[this.path] ?? [];
  }
  async noop() {}
  async search(query: Record<string, unknown>) {
    return this.box
      .filter((item) => {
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
      flags: new Set(item.seen ? ["\\Seen"] : []),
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
          .filter((line) => line.startsWith("References:"))
          .join("\r\n"),
      ),
    };
  }
  async fetchAll(range: string | number[]) {
    const all = this.box;
    if (Array.isArray(range)) {
      return all.filter((item) => range.includes(item.uid)).map((item) => this.view(item));
    }
    const start = Number(range.split(":")[0]);
    const list = all.filter((item) => item.uid >= start);
    // 和真的 IMAP 一样：「N:*」超过最大 UID 时返回最后一封
    return (list.length ? list : all.slice(-1)).map((item) => this.view(item));
  }
  async fetchOne(uid: string, query: { source?: boolean }) {
    const found = this.box.find((item) => item.uid === Number(uid));
    if (!found) return false;
    // 读信不改已读状态（BODY.PEEK）
    return query.source ? { uid: found.uid, source: found.source } : this.view(found);
  }
  async append(path: string, content: Buffer | string) {
    this.server.folders[path]!.push({
      uid: this.server.nextUid++,
      from: { address: "bot@qq.com" },
      to: "",
      subject: "",
      messageId: "",
      seen: true,
      source: Buffer.from(content),
    });
  }
  async logout() {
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
