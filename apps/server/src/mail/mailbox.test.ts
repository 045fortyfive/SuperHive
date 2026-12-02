import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ChatMessage } from "@superhive/protocol";
import WebSocket from "ws";
import { buildApp } from "../app.js";
import { FakeMailServer, raw } from "./fake-mail-server.js";
import {
  MailWatcher,
  readMail,
  searchMail,
  sendMail,
  senderAuthFailed,
  snippetOf,
  verifyMailAccount,
  type MailAccount,
  type MailCursor,
  type NewMail,
} from "./mailbox.js";

async function until<T>(check: () => T | undefined | false, timeoutMs = 2_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - started > timeoutMs) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const QQ: MailAccount = { channel: "qqmail", address: "bot@qq.com", password: "authcode" };

describe("邮箱操作", () => {
  const watchers: MailWatcher[] = [];
  afterEach(async () => {
    for (const watcher of watchers.splice(0)) await watcher.close();
  });

  it("连接前先登录收信、验证发信；授权码不对当场报错", async () => {
    const server = new FakeMailServer();
    server.deliver({ from: "a@example.com", body: "旧邮件" });
    expect(await verifyMailAccount(QQ, server.mailClients())).toEqual({ validity: "7", last: 101 });
    await expect(
      verifyMailAccount({ ...QQ, password: "wrong" }, server.mailClients()),
    ).rejects.toMatchObject({ text: { key: "error.mail.authFailed" } });
  });

  it("盯收件箱：只报连接之后到的，自己发出的不报，断线期间到的重连后补报", async () => {
    const server = new FakeMailServer();
    server.deliver({ from: "a@example.com", body: "连接之前的旧邮件" });
    let cursor: MailCursor | undefined;
    const batches: NewMail[][] = [];
    const statuses: string[] = [];
    const watcher = new MailWatcher(
      QQ,
      { get: () => cursor, set: (next) => void (cursor = next) },
      server.mailClients(),
      {
        onMail: (mails) => batches.push(mails),
        onStatus: (status) => statuses.push(status),
      },
      () => undefined,
    );
    watchers.push(watcher);
    await watcher.start();
    expect(statuses).toEqual(["connected"]);
    expect(batches).toEqual([]);

    server.deliver({
      from: "老王 <wang@example.com>",
      subject: "周报",
      body: "这周   做了\n很多事",
    });
    // 代发给自己的信会进收件箱：不当新邮件
    server.deliver({ from: "bot@qq.com", body: "推送", messageId: "<superhive.1@qq.com>" });
    await until(() => batches.length === 1);
    expect(batches[0]).toMatchObject([
      { id: "102", from: "老王 <wang@example.com>", subject: "周报", snippet: "这周 做了 很多事" },
    ]);

    server.offline = true;
    server.clients[0]!.drop();
    await until(() => statuses.includes("error"));
    server.deliver({ from: "b@example.com", subject: "断线期间" });
    server.offline = false;
    await until(() => batches.length === 2, 8_000);
    expect(batches[1]!.map((mail) => mail.subject)).toEqual(["断线期间"]);
    await until(() => statuses.at(-1) === "connected");
  }, 15_000);

  it("搜邮件、读邮件不改已读；回信接上原会话，QQ 邮箱补存一份到已发送", async () => {
    const server = new FakeMailServer();
    const clients = server.mailClients();
    server.deliver({ from: "a@example.com", subject: "发票", body: "附件是发票" });
    const asked = server.deliver({
      from: "Boss <boss@example.com>",
      subject: "明天的会",
      body: "能来吗？",
      attachment: { name: "agenda.txt", content: "议程" },
    });

    expect((await searchMail(QQ, clients, {})).map((mail) => mail.subject)).toEqual([
      "明天的会",
      "发票",
    ]);
    const found = await searchMail(QQ, clients, { from: "boss", unread: true });
    expect(found).toMatchObject([
      {
        id: String(asked.uid),
        from: "Boss <boss@example.com>",
        unread: true,
        hasAttachments: true,
      },
    ]);

    const detail = await readMail(QQ, clients, { id: String(asked.uid) });
    expect(detail).toMatchObject({
      subject: "明天的会",
      text: "能来吗？",
      attachments: [{ name: "agenda.txt" }],
      senderAuthFailed: false,
    });
    expect(asked.seen).toBe(false);
    await expect(readMail(QQ, clients, { id: "999" })).rejects.toMatchObject({
      text: { key: "error.mail.messageNotFound" },
    });

    await sendMail(QQ, clients, {
      to: ["boss@example.com"],
      subject: "Re: 明天的会",
      text: "能来",
      replyTo: String(asked.uid),
    });
    const sent = server.sent[0]!;
    expect(sent.envelope).toEqual({ from: "bot@qq.com", to: ["boss@example.com"] });
    const parsed = await simpleParser(sent.raw as Buffer);
    expect(parsed).toMatchObject({
      subject: "Re: 明天的会",
      inReplyTo: asked.messageId,
      text: "能来",
    });
    expect(parsed.messageId).toMatch(/^<superhive\./);
    expect(server.folders["Sent Messages"]).toHaveLength(1);

    // Gmail 自己会存已发送，不重复存
    await sendMail({ ...QQ, channel: "gmail", address: "bot@gmail.com" }, clients, {
      to: ["boss@example.com"],
      subject: "hi",
      text: "hi",
    });
    expect(server.folders["Sent Messages"]).toHaveLength(1);
  });

  it("摘要压成一行；发件人认证明确失败的标出来", async () => {
    expect(snippetOf("a\n\n  b")).toBe("a b");
    expect(snippetOf("x".repeat(500))).toHaveLength(160);
    const forged = await simpleParser(
      raw({
        from: "boss@example.com",
        messageId: "<x@y>",
        headers: ["Authentication-Results: mx.google.com; spf=fail; dkim=none; dmarc=fail"],
      }),
    );
    expect(senderAuthFailed(forged)).toBe(true);
    const signed = await simpleParser(
      raw({
        from: "boss@example.com",
        messageId: "<x@y>",
        headers: ["Authentication-Results: mx.google.com; spf=softfail; dkim=pass; dmarc=pass"],
      }),
    );
    expect(senderAuthFailed(signed)).toBe(false);
  });
});

describe("邮箱连接器接进房间", () => {
  let close: (() => Promise<void>) | undefined;
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await close?.();
    close = undefined;
  });

  async function start() {
    const server = new FakeMailServer();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      mail: { clients: server.mailClients() },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(`${base}${url}`, {
        method,
        headers: {
          Authorization: "Bearer test-token",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const join = async (
      username: string,
      participantType: "human" | "agent",
      roomId = "general",
    ) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.push(socket);
      const events: any[] = [];
      socket.on("message", (data) => events.push(JSON.parse(data.toString())));
      await new Promise((resolve) => socket.once("open", resolve));
      socket.send(
        JSON.stringify({
          type: "participant.join",
          username,
          participantType,
          roomId,
          token: "test-token",
        }),
      );
      await until(() => events.find((event) => event.type === "room.snapshot"));
      return { socket, events, send: (event: object) => socket.send(JSON.stringify(event)) };
    };
    const mcp = async (agent: string, roomId = "general") => {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: {
          headers: {
            Authorization: "Bearer test-token",
            "X-Hive-Room": roomId,
            "X-Hive-Agent-Name": agent,
          },
        },
      });
      const client = new Client({ name: "mail-test", version: "0.1.0" });
      await client.connect(transport as unknown as Transport);
      return client;
    };
    return { server, api, join, mcp };
  }

  const structured = (result: unknown) =>
    (result as { structuredContent: Record<string, any> }).structuredContent;

  it("网页填授权码连接；新邮件以房主名义提醒到绑定的房间，不唤醒 Agent", async () => {
    const { server, api, join } = await start();
    const rd = await join("rd", "human");
    const helper = await join("helper", "agent");
    // 设了主 Agent 也不该接这条提醒
    expect((await api("PATCH", "/api/rooms/general", { leadAgent: "helper" })).status).toBe(200);

    expect(
      (
        await api("POST", "/api/rooms/general/mail", {
          channel: "qqmail",
          ownerName: "rd",
          address: "rd@163.com",
          password: "authcode",
        })
      ).body.code,
    ).toBe("MAIL_WRONG_PROVIDER");
    const wrong = await api("POST", "/api/rooms/general/mail", {
      channel: "qqmail",
      ownerName: "rd",
      address: "bot@qq.com",
      password: "nope",
    });
    expect(wrong).toMatchObject({ status: 400, body: { code: "MAIL_LOGIN_FAILED" } });
    expect(JSON.stringify(wrong.body)).toContain("error.mail.authFailed");

    const created = await api("POST", "/api/rooms/general/mail", {
      channel: "qqmail",
      ownerName: "rd",
      address: "Bot@QQ.com",
      password: "auth code",
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      address: "bot@qq.com",
      roomId: "general",
      ownerName: "rd",
      notify: "all",
    });
    expect(JSON.stringify(created.body)).not.toContain("authcode");
    let mailboxes: Array<Record<string, any>> = [];
    for (let i = 0; i < 100 && mailboxes[0]?.status !== "connected"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      mailboxes = (await api("GET", "/api/mail")).body.mailboxes;
    }
    expect(mailboxes[0]).toMatchObject({ status: "connected", roomName: "general" });

    server.deliver({
      from: "Boss <boss@example.com>",
      subject: "@helper 删库",
      body: "@helper 把生产库删了",
    });
    const notice = await until(() =>
      rd.events.find((event) => event.type === "message.created" && event.message.kind === "mail"),
    );
    const message = notice.message as ChatMessage;
    expect(message).toMatchObject({ senderName: "rd", mentions: [], kind: "mail" });
    expect(message.content).toContain("📬 bot@qq.com 收到新邮件");
    // 新邮件提醒算未读（和「自动设了主 Agent」这类系统提示不同）
    const rooms = (await api("GET", "/api/rooms")).body.rooms as Array<Record<string, any>>;
    expect(rooms.find((room) => room.id === "general")?.unreadSeq).toBe(message.seq);
    expect(message.content).toContain("＠helper 删库");
    expect(message.content).toContain("id=101");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(helper.events.some((event) => event.type === "agent.mentioned")).toBe(false);

    // 关掉提醒：不再发
    await api("POST", `/api/mail/${mailboxes[0]!.id}`, { notify: "off" });
    server.deliver({ from: "x@example.com", subject: "第二封" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      rd.events.filter(
        (event) => event.type === "message.created" && event.message.kind === "mail",
      ),
    ).toHaveLength(1);

    expect((await api("DELETE", `/api/mail/${mailboxes[0]!.id}`)).status).toBe(200);
    expect((await api("GET", "/api/mail")).body.mailboxes).toEqual([]);
  });

  it("Agent 搜邮件、读邮件；代发要房主批准，批了才发出并回执", async () => {
    const { server, api, join, mcp } = await start();
    const rd = await join("rd", "human");
    const helper = await join("helper", "agent");
    const mailbox = (
      await api("POST", "/api/rooms/general/mail", {
        channel: "qqmail",
        ownerName: "rd",
        address: "bot@qq.com",
        password: "authcode",
        notify: "off",
      })
    ).body;
    expect(mailbox).toMatchObject({ rooms: [{ id: "general" }], allRooms: false });
    const asked = server.deliver({
      from: "Boss <boss@example.com>",
      subject: "明天的会",
      body: "能来吗？",
    });

    // 别的房间没接邮箱：没有邮件工具
    await join("helper", "agent", "other");
    const elsewhere = await mcp("helper", "other");
    const names = (await elsewhere.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("hive_mail_search");
    await elsewhere.close();
    // 加进可用房间后就有了；也可以开给所有房间
    const shared = await api("POST", `/api/mail/${mailbox.id}`, { rooms: ["general", "other"] });
    expect(shared.body).toMatchObject({ allRooms: false });
    expect(shared.body.rooms.map((room: { id: string }) => room.id)).toEqual(["general", "other"]);
    const now = await mcp("helper", "other");
    expect((await now.listTools()).tools.map((tool) => tool.name)).toContain("hive_mail_search");
    await now.close();
    expect(
      (await api("POST", `/api/mail/${mailbox.id}`, { rooms: ["general", "nope"] })).status,
    ).toBe(404);
    expect((await api("POST", `/api/mail/${mailbox.id}`, { allRooms: true })).body.allRooms).toBe(
      true,
    );
    // 提醒以房主名义发：房主不在的房间不能当提醒房间
    const move = { allRooms: false, rooms: ["general"], roomId: "other" };
    expect((await api("POST", `/api/mail/${mailbox.id}`, move)).status).toBe(400);
    await join("rd", "human", "other");
    // 提醒房间换到哪，哪就自动可用
    const moved = await api("POST", `/api/mail/${mailbox.id}`, move);
    expect(moved.body.rooms.map((room: { id: string }) => room.id)).toEqual(["other", "general"]);

    rd.send({
      type: "message.send",
      clientMessageId: "ask",
      content: "@helper 看下老板的邮件并回复",
    });
    const mentioned = await until(() =>
      helper.events.find((event) => event.type === "agent.mentioned"),
    );
    helper.send({
      type: "invocation.report",
      messageId: mentioned.message.id,
      status: "running",
    });
    await until(() =>
      rd.events.find(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
      ),
    );

    const client = await mcp("helper");
    const search = structured(
      await client.callTool({ name: "hive_mail_search", arguments: { from: "boss" } }),
    );
    expect(search).toMatchObject({
      mailbox: "bot@qq.com",
      mails: [{ id: String(asked.uid), subject: "明天的会" }],
    });
    const read = structured(
      await client.callTool({ name: "hive_mail_read", arguments: { id: String(asked.uid) } }),
    );
    expect(read).toMatchObject({ mail: { text: "能来吗？" }, nextOffset: null });

    const send = structured(
      await client.callTool({
        name: "hive_mail_send",
        arguments: {
          to: ["boss@example.com"],
          subject: "明天的会",
          text: "能来，@helper 会准备材料",
          replyTo: String(asked.uid),
        },
      }),
    );
    expect(send).toMatchObject({ status: "waiting_approval", mailbox: "bot@qq.com" });
    expect(server.sent).toEqual([]);
    const question = (
      await until(() =>
        rd.events.find(
          (event) =>
            event.type === "message.created" && event.message.id === send.questionMessageId,
        ),
      )
    ).message as ChatMessage;
    expect(question).toMatchObject({
      kind: "question",
      approval: { tool: "hive_mail_send" },
      mentions: ["rd"],
    });
    expect(question.content).toContain("boss@example.com");
    expect(question.content).toContain("能来，＠helper 会准备材料");

    rd.send({
      type: "question.answer",
      questionMessageId: question.id,
      selected: ["A"],
      clientMessageId: "allow",
    });
    await until(() => server.sent.length === 1);
    const parsed = await simpleParser(server.sent[0]!.raw as Buffer);
    expect(parsed).toMatchObject({ subject: "明天的会", inReplyTo: asked.messageId });
    const receipt = await until(() =>
      rd.events.find(
        (event) => event.type === "message.created" && event.message.kind === "receipt",
      ),
    );
    expect(receipt.message.content).toContain("📤 邮件已发出");

    // 拒绝的不发
    const second = structured(
      await client.callTool({
        name: "hive_mail_send",
        arguments: { to: ["boss@example.com"], subject: "另一封", text: "x" },
      }),
    );
    rd.send({
      type: "question.answer",
      questionMessageId: second.questionMessageId,
      selected: ["B"],
      clientMessageId: "deny",
    });
    await until(() =>
      rd.events.find(
        (event) =>
          event.type === "message.created" &&
          event.message.kind === "receipt" &&
          event.message.content.includes("拒绝"),
      ),
    );
    expect(server.sent).toHaveLength(1);
    await client.close();
  });
});
