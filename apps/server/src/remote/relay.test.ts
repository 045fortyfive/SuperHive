/**
 * 本机转接的端到端：本机、对方都是真的 Hive（test-pair.ts），网页这一侧用 app.inject 和真的 WebSocket。
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { RELAY_CLOSE } from "./ws-relay.js";
import {
  guestRecordOf,
  startLocalHive,
  startPeerHive,
  type LocalHive,
  type PeerGuest,
  type PeerHive,
} from "./test-pair.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 1×1 的 PNG */
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

type Pair = { peer: PeerHive; guest: PeerGuest; local: LocalHive; owner: Record<string, string> };

async function startPair(): Promise<Pair> {
  const peer = await startPeerHive();
  cleanups.push(() => peer.close());
  const guest = await peer.invite("rd");
  const local = await startLocalHive([guestRecordOf(peer, guest, { name: "小明的 Hive" })]);
  cleanups.push(() => local.close());
  return { peer, guest, local, owner: { "x-hive-owner": local.ownerToken } };
}

/** 网页这一侧：连本机 /remote/:key/ws，收着每一帧原文和关闭码 */
class WebSide {
  readonly frames: string[] = [];
  readonly events: Array<Record<string, any>> = [];
  closed?: { code: number; reason: string };
  private readonly waiters = new Set<() => void>();

  constructor(readonly socket: WebSocket) {
    socket.on("message", (raw) => {
      const text = raw.toString();
      this.frames.push(text);
      this.events.push(JSON.parse(text) as Record<string, any>);
      for (const waiter of this.waiters) waiter();
    });
    socket.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
      for (const waiter of this.waiters) waiter();
    });
  }

  static async open(local: LocalHive, key: string): Promise<WebSide> {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/remote/${key}/ws`);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const side = new WebSide(socket);
    cleanups.push(() => socket.terminate());
    return side;
  }

  join(token: string, username = "rd", roomId = "general") {
    this.socket.send(
      JSON.stringify({
        type: "participant.join",
        username,
        participantType: "human",
        roomId,
        token,
      }),
    );
  }

  async waitFor<T>(check: () => T | undefined, timeoutMs = 2_000): Promise<T> {
    const found = check();
    if (found !== undefined) return found;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("timed out"));
      }, timeoutMs);
      const waiter = () => {
        const value = check();
        if (value === undefined) return;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(value);
      };
      this.waiters.add(waiter);
    });
  }

  next(type: string, timeoutMs?: number) {
    return this.waitFor(() => this.events.find((event) => event.type === type), timeoutMs);
  }

  whenClosed(timeoutMs?: number) {
    return this.waitFor(() => this.closed, timeoutMs);
  }
}

describe("只认本机房主", () => {
  it("HTTP：本机房主令牌（x-hive-owner 或 Bearer）、房主设备令牌能用；没凭据、joinToken、本机访客、别的电脑来的都拒", async () => {
    const { peer, local } = await startPair();
    const url = `/remote/${peer.key}/api/rooms`;
    const get = (headers: Record<string, string>, extra: object = {}) =>
      local.app.inject({ method: "GET", url, headers, ...extra });

    expect((await get({ "x-hive-owner": local.ownerToken })).statusCode).toBe(200);
    expect((await get({ authorization: `Bearer ${local.ownerToken}` })).statusCode).toBe(200);

    const denied = await get({});
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: "REMOTE_OWNER_ONLY" });
    // 本机 Agent 起的时候拿的就是 joinToken：在本机其他接口上它算房主，这里不认
    expect((await get({ authorization: `Bearer ${local.joinToken}` })).statusCode).toBe(403);
    expect((await get({ "x-hive-owner": local.joinToken })).statusCode).toBe(403);

    // 本机房间里的访客
    const invite = await local.app.inject({
      method: "POST",
      url: "/api/rooms/general/invites",
      headers: { authorization: `Bearer ${local.joinToken}` },
      payload: { expiresInMinutes: 60 },
    });
    const redeemed = await local.app.inject({
      method: "POST",
      url: "/api/invites/redeem",
      remoteAddress: "203.0.113.50",
      headers: { host: "203.0.113.7:8787" },
      payload: { token: (invite.json() as { token: string }).token, username: "visitor" },
    });
    const visitor = (redeemed.json() as { token: string }).token;
    expect(visitor).toBeTruthy();
    expect((await get({ authorization: `Bearer ${visitor}` })).statusCode).toBe(403);

    // 本机房主令牌从别的电脑带过来不算（它只给本机页面）
    expect(
      (
        await get(
          { "x-hive-owner": local.ownerToken },
          {
            remoteAddress: "203.0.113.50",
            headers: { host: "203.0.113.7:8787", "x-hive-owner": local.ownerToken },
          },
        )
      ).statusCode,
    ).toBe(403);

    // 房主在别的电脑上用接入令牌登录，换成设备令牌 hod_…：这个能用
    const login = await local.app.inject({
      method: "POST",
      url: "/api/owner-token/login",
      remoteAddress: "203.0.113.50",
      headers: { host: "203.0.113.7:8787" },
      payload: { token: local.joinToken, deviceName: "Windows · Chrome" },
    });
    const device = (login.json() as { token: string }).token;
    expect(device).toMatch(/^hod_/);
    expect(
      (
        await local.app.inject({
          method: "GET",
          url,
          remoteAddress: "203.0.113.50",
          headers: { host: "203.0.113.7:8787", authorization: `Bearer ${device}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await local.app.inject({ method: "GET", url: `/remote/${peer.key}/source` })).statusCode,
    ).toBe(403);
  });

  it("WebSocket：participant.join 带 joinToken、本机访客令牌、乱写的都断开（4403），不连对方", async () => {
    const { peer, local } = await startPair();
    let peerSockets = 0;
    peer.app.server.on("upgrade", () => (peerSockets += 1));
    for (const token of [local.joinToken, "hvs_not-a-real-token", ""]) {
      const web = await WebSide.open(local, peer.key);
      web.join(token);
      const closed = await web.whenClosed();
      expect(closed.code).toBe(RELAY_CLOSE.forbidden);
    }
    // 名字和本机记的不一样
    const wrongName = await WebSide.open(local, peer.key);
    wrongName.join(local.ownerToken, "someone-else");
    expect((await wrongName.whenClosed()).code).toBe(RELAY_CLOSE.forbidden);
    expect(peerSockets).toBe(0);
  });
});

describe("读别人的房间", () => {
  it("读历史、成员、任务、白板、待办、产物、已读、房间列表：和直接问对方的一样；meta 的地址换成本机转接的", async () => {
    const { peer, guest, local, owner } = await startPair();
    const boss = await peer.connectOwner("boss");
    boss.send({ type: "message.send", clientMessageId: "c1", content: "第一条" });
    boss.send({ type: "message.send", clientMessageId: "c2", content: "第二条 @rd" });
    await boss.next(
      (event) => event.type === "message.created" && event.message.clientMessageId === "c2",
    );
    const todo = await peer.owner("POST", "/api/rooms/general/todos", {
      title: "写文档",
      username: "boss",
    });
    expect(todo.status).toBeLessThan(300);

    const relay = async (url: string) => {
      const response = await local.app.inject({
        method: "GET",
        url: `/remote/${peer.key}${url}`,
        headers: owner,
      });
      return { status: response.statusCode, body: response.json() as any, raw: response.body };
    };
    const bodies: string[] = [];
    for (const url of [
      "/api/access",
      "/api/rooms",
      "/api/read-state",
      "/api/rooms/general/messages?afterSeq=0&limit=50",
      "/api/rooms/general/participants",
      "/api/rooms/general/invocations",
      "/api/rooms/general/whiteboard",
      "/api/rooms/general/todos",
      "/api/rooms/general/attachments",
    ]) {
      const viaLocal = await relay(url);
      const direct = await peer.asGuest(guest, "GET", url);
      expect(viaLocal.status, url).toBe(200);
      expect(viaLocal.body, url).toEqual(direct.body);
      bodies.push(viaLocal.raw);
    }
    const history = await relay("/api/rooms/general/messages");
    expect(history.body.messages.map((item: { content: string }) => item.content)).toEqual(
      expect.arrayContaining(["第一条", "第二条 @rd"]),
    );
    expect((await relay("/api/rooms/general/todos")).body.todos[0]).toMatchObject({
      title: "写文档",
    });

    const metaResponse = await local.app.inject({
      method: "GET",
      url: `/remote/${peer.key}/api/meta`,
      headers: { ...owner, host: `127.0.0.1:${local.port}` },
    });
    const meta = { body: metaResponse.json() as any, raw: metaResponse.body };
    expect(meta.body).toMatchObject({
      httpUrl: `http://127.0.0.1:${local.port}/remote/${peer.key}`,
      wsUrl: `ws://127.0.0.1:${local.port}/remote/${peer.key}/ws`,
      mcpUrl: `http://127.0.0.1:${local.port}/remote/${peer.key}/mcp`,
    });
    expect(meta.body).not.toHaveProperty("joinToken");
    expect(meta.body).not.toHaveProperty("agentCommand");
    expect(meta.body.federation).toMatchObject({ v: 1 });
    bodies.push(meta.raw);

    const source = await relay("/source");
    expect(source.body).toEqual({
      key: peer.key,
      origin: peer.origin,
      hiveName: "小明的 Hive",
      username: "rd",
      tier: "full",
      features: ["read", "presence.background"],
    });
    bodies.push(source.raw);

    // 记已读：转给对方
    const put = await local.app.inject({
      method: "PUT",
      url: `/remote/${peer.key}/api/read-state`,
      headers: owner,
      payload: { rooms: { general: 2 } },
    });
    expect(put.statusCode).toBe(200);
    expect((await peer.asGuest(guest, "GET", "/api/read-state")).body.rooms.general).toBe(2);

    // 网页能拿到的回包里没有访客令牌
    for (const body of [...bodies, put.body]) expect(body).not.toContain(guest.token);
  });

  it("不在白名单里的 404、参数不对 400，都不去问对方；编号对不上 404", async () => {
    const { peer, local, owner } = await startPair();
    let asked = 0;
    peer.app.server.on("request", () => (asked += 1));
    const call = (method: "GET" | "POST" | "PUT", url: string) =>
      local.app.inject({ method, url: `/remote/${peer.key}${url}`, headers: owner });
    expect((await call("GET", "/api/rooms/general/invites")).statusCode).toBe(404);
    expect((await call("POST", "/api/rooms")).statusCode).toBe(404);
    expect((await call("GET", "/api/local/session")).statusCode).toBe(404);
    expect((await call("GET", "/somewhere")).statusCode).toBe(404);
    expect((await call("GET", "/api/rooms/general/messages?afterSeq=abc")).statusCode).toBe(400);
    expect((await call("GET", "/api/rooms/general/messages?token=x")).statusCode).toBe(400);
    expect(asked).toBe(0);
    const unknown = await local.app.inject({
      method: "GET",
      url: "/remote/0123456789ab/api/rooms",
      headers: owner,
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "REMOTE_UNKNOWN" });
    expect(
      (
        await local.app.inject({
          method: "GET",
          url: "/remote/not-a-key/api/rooms",
          headers: owner,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("图片附件经本机取：内容和 SHA-256 都对，存进 remote-cache；对方关了也能从缓存看；不是图片的不给", async () => {
    const { peer, local, owner } = await startPair();
    const image = await peer.upload("general", "pic.png", PNG);
    const text = await peer.upload("general", "notes.txt", "hello");
    const boss = await peer.connectOwner("boss");
    boss.send({
      type: "message.send",
      clientMessageId: "c1",
      content: "看图",
      attachmentIds: [image.id, text.id],
    });
    await boss.next((event) => event.type === "message.created");

    const get = (id: string) =>
      local.app.inject({
        method: "GET",
        url: `/remote/${peer.key}/api/attachments/${id}`,
        headers: owner,
      });
    const first = await get(image.id);
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toBe("image/png");
    expect(first.headers["x-content-type-options"]).toBe("nosniff");
    expect(first.headers["x-hive-attachment-sha256"]).toBe(image.sha256);
    expect(Buffer.from(first.rawPayload).equals(PNG)).toBe(true);
    const cached = path.join(local.dir, "remote-cache", peer.key, image.sha256);
    expect(existsSync(cached)).toBe(true);

    const other = await get(text.id);
    expect(other.statusCode).toBe(415);
    expect(other.json()).toMatchObject({ code: "REMOTE_UNSUPPORTED" });

    await peer.close();
    const again = await get(image.id);
    expect(again.statusCode).toBe(200);
    expect(Buffer.from(again.rawPayload).equals(PNG)).toBe(true);
  });

  it("忘掉这台服务器：开着的实时连接断开（4401），附件缓存整台删掉", async () => {
    const { peer, local, owner } = await startPair();
    const image = await peer.upload("general", "pic.png", PNG);
    const boss = await peer.connectOwner("boss");
    boss.send({
      type: "message.send",
      clientMessageId: "c1",
      content: "图",
      attachmentIds: [image.id],
    });
    await boss.next((event) => event.type === "message.created");
    await local.app.inject({
      method: "GET",
      url: `/remote/${peer.key}/api/attachments/${image.id}`,
      headers: owner,
    });
    expect(readdirSync(path.join(local.dir, "remote-cache", peer.key))).toContain(image.sha256);

    const web = await WebSide.open(local, peer.key);
    web.join(local.ownerToken);
    await web.next("room.snapshot");

    const forgot = await local.app.inject({
      method: "POST",
      url: "/api/local/guest-rooms/forget",
      headers: owner,
      payload: { origin: peer.origin },
    });
    expect(forgot.statusCode).toBe(200);
    expect((await web.whenClosed()).code).toBe(RELAY_CLOSE.ended);
    expect(existsSync(path.join(local.dir, "remote-cache", peer.key))).toBe(false);
    const after = await local.app.inject({
      method: "GET",
      url: `/remote/${peer.key}/api/rooms`,
      headers: owner,
    });
    expect(after.statusCode).toBe(404);
  });
});

describe("实时转接", () => {
  it("网页以本机房主加入，看到对方的快照；对方发一条，本机 1 秒内转到；转来的东西里没有访客令牌", async () => {
    const { peer, guest, local } = await startPair();
    const web = await WebSide.open(local, peer.key);
    web.join(local.ownerToken);
    const snapshot = await web.next("room.snapshot");
    expect(snapshot.self).toMatchObject({ username: "rd", type: "human" });

    const boss = await peer.connectOwner("boss");
    const sentAt = Date.now();
    boss.send({ type: "message.send", clientMessageId: "c1", content: "<b>hi</b> @rd" });
    const created = await web.waitFor(
      () =>
        web.events.find(
          (event) => event.type === "message.created" && event.message.clientMessageId === "c1",
        ),
      1_000,
    );
    expect(Date.now() - sentAt).toBeLessThan(1_000);
    expect(created.message.content).toBe("<b>hi</b> @rd");

    // 网页发的心跳、已读确认、换房间照转；发消息（第一步不让）丢掉
    web.socket.send(JSON.stringify({ type: "presence.heartbeat" }));
    web.socket.send(
      JSON.stringify({ type: "message.send", clientMessageId: "x", content: "不该发出去" }),
    );
    await peer.createRoom("design");
    await peer.owner("POST", "/api/rooms/design/invites", { expiresInMinutes: 60 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const history = await peer.asGuest(guest, "GET", "/api/rooms/general/messages");
    expect(
      history.body.messages.some((item: { content: string }) => item.content === "不该发出去"),
    ).toBe(false);

    for (const frame of web.frames) expect(frame).not.toContain(guest.token);
    // 对方那边，这条连接就是访客 rd 在看（不是后台连接）
    const participants = await peer.asGuest(guest, "GET", "/api/rooms/general/participants");
    expect(
      participants.body.participants.find((item: { username: string }) => item.username === "rd"),
    ).toMatchObject({ status: "online" });
  });

  it("每台最多 4 条看房间的连接：第 5 条进来，最早那条断开（4409 remote-paused）", async () => {
    const { peer, local } = await startPair();
    const sides: WebSide[] = [];
    for (let index = 0; index < 5; index += 1) {
      const web = await WebSide.open(local, peer.key);
      web.join(local.ownerToken);
      await web.next("room.snapshot");
      sides.push(web);
    }
    const closed = await sides[0]!.whenClosed();
    expect(closed).toEqual({ code: RELAY_CLOSE.paused, reason: "remote-paused" });
    for (const web of sides.slice(1)) expect(web.closed).toBeUndefined();
  });

  it("对方把你移出了：网页先收到 SESSION_REVOKED，连接以 4401 断开", async () => {
    const { peer, guest, local } = await startPair();
    const web = await WebSide.open(local, peer.key);
    web.join(local.ownerToken);
    await web.next("room.snapshot");
    const access = await peer.asGuest(guest, "GET", "/api/access");
    const removed = await peer.owner("DELETE", `/api/guests/${access.body.sessionId}?scope=all`);
    expect(removed.status).toBe(200);
    expect(await web.next("error")).toMatchObject({ code: "SESSION_REVOKED" });
    expect((await web.whenClosed()).code).toBe(RELAY_CLOSE.ended);
  });

  it("本机回环上，转接一跳多花的时间在 50 毫秒以内", async () => {
    const { peer, guest, local, owner } = await startPair();
    const url = "/api/rooms/general/messages?afterSeq=0&limit=50";
    const time = async (run: () => Promise<unknown>) => {
      const samples: number[] = [];
      for (let index = 0; index < 9; index += 1) {
        const started = performance.now();
        await run();
        samples.push(performance.now() - started);
      }
      return samples.sort((a, b) => a - b)[4]!;
    };
    // 先各跑一次热身
    await peer.asGuest(guest, "GET", url);
    await local.app.inject({ method: "GET", url: `/remote/${peer.key}${url}`, headers: owner });
    const direct = await time(() => peer.asGuest(guest, "GET", url));
    const relayed = await time(() =>
      fetch(`${local.origin}/remote/${peer.key}${url}`, { headers: owner }).then((response) =>
        response.text(),
      ),
    );
    expect(relayed - direct).toBeLessThan(50);
  });
});
