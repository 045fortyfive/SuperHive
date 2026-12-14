/**
 * 对方不按规矩来时本机扛不扛得住：对方换成一台自己控制回包的假服务器（HTTP + /ws），本机是真的 Hive。
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { remoteKeyOf } from "./remote-key.js";
import { startLocalHive, type LocalHive } from "./test-pair.js";
import { RELAY_CLOSE } from "./ws-relay.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOKEN = "hvs_fake-guest-token-1234";
const ROOM = "general";
let counter = 0;
const uuid = () => {
  counter += 1;
  return `6f1c1d3e-1b2a-4c5d-8e9f-${counter.toString(16).padStart(12, "0")}`;
};
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

const message = (extra: Record<string, unknown> = {}) => ({
  id: uuid(),
  roomId: ROOM,
  seq: 1,
  senderId: uuid(),
  senderName: "小明",
  senderType: "human",
  content: "你好",
  mentions: [],
  traceId: uuid(),
  hopCount: 0,
  createdAt: "2026-12-15T08:00:00.000Z",
  ...extra,
});
const participant = (extra: Record<string, unknown> = {}) => ({
  id: uuid(),
  roomId: ROOM,
  username: "rd",
  type: "human",
  status: "online",
  joinedAt: "2026-12-15T08:00:00.000Z",
  lastSeenAt: "2026-12-15T08:00:00.000Z",
  ...extra,
});
const snapshot = (extra: Record<string, unknown> = {}) => ({
  type: "room.snapshot",
  self: participant(),
  participants: [participant()],
  messages: [message()],
  latestSeq: 1,
  ...extra,
});

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

/** 假对方：HTTP 按 handler 回，/ws 连上以后交给 onSocket */
async function fakePeer(options: {
  http?: Handler;
  onSocket?: (socket: WebSocket, join: Record<string, unknown>) => void;
}) {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    if (options.http) options.http(request, response);
    else {
      response.writeHead(404);
      response.end();
    }
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  const joins: Array<Record<string, unknown>> = [];
  const received: Array<Record<string, unknown>> = [];
  wss.on("connection", (socket) => {
    socket.once("message", (raw) => {
      const join = JSON.parse(raw.toString()) as Record<string, unknown>;
      joins.push(join);
      socket.on("message", (more) =>
        received.push(JSON.parse(more.toString()) as Record<string, unknown>),
      );
      options.onSocket?.(socket, join);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, key: remoteKeyOf(origin), requests, joins, received };
}

async function localFor(origin: string): Promise<LocalHive> {
  const now = new Date().toISOString();
  const local = await startLocalHive([
    {
      origin,
      token: TOKEN,
      username: "rd",
      rooms: [{ id: ROOM, name: ROOM, unread: false }],
      status: "ok",
      addedAt: now,
      refreshedAt: now,
    },
  ]);
  cleanups.push(() => local.close());
  return local;
}

const json = (response: ServerResponse, body: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
};

describe("对方的 HTTP 回包不规矩", () => {
  it("坏的那条丢掉、多给的字段丢掉、名字去掉控制字符；HTML 和脚本原样是字符串；网页带的请求头一个都不转", async () => {
    const peer = await fakePeer({
      http: (request, response) =>
        json(response, {
          messages: [
            message({
              senderName: "坏\u0000人‮",
              content: '<img src=x onerror="alert(1)"><script>alert(2)</script>',
              extra: 1,
            }),
            message({ id: "broken" }),
            message({ content: "x".repeat(200_001) }),
            { totally: "wrong" },
          ],
          latestSeq: 1,
          token: "丢掉",
        }),
    });
    const local = await localFor(peer.origin);
    const response = await local.app.inject({
      method: "GET",
      url: `/remote/${peer.key}/api/rooms/${ROOM}/messages`,
      headers: { "x-hive-owner": local.ownerToken, cookie: "a=b", "x-custom": "1" },
    });
    expect(response.statusCode).toBe(200);
    // 别的网站的页面拿着本机房主令牌也不行（跨站请求不算本机）
    const crossSite = await local.app.inject({
      method: "GET",
      url: `/remote/${peer.key}/api/rooms/${ROOM}/messages`,
      headers: { "x-hive-owner": local.ownerToken, origin: "http://evil.example" },
    });
    expect(crossSite.statusCode).toBe(403);
    const body = response.json() as { messages: Array<Record<string, unknown>> };
    expect(Object.keys(body).sort()).toEqual(["latestSeq", "messages"]);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({
      senderName: "坏 人",
      content: '<img src=x onerror="alert(1)"><script>alert(2)</script>',
    });
    expect(body.messages[0]).not.toHaveProperty("extra");

    const sent = peer.requests[0]!;
    expect(sent.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent.headers.cookie).toBeUndefined();
    expect(sent.headers["x-custom"]).toBeUndefined();
    expect(sent.headers.origin).toBeUndefined();
    expect(sent.headers["x-hive-owner"]).toBeUndefined();
    expect(JSON.stringify(sent.headers)).not.toContain(local.ownerToken);
  });

  it("超长、不是 JSON、整个格式不对、对方回房主身份、回跳转、5xx：都是 502，说清原因", async () => {
    const peer = await fakePeer({
      http: (request, response) => {
        const url = request.url ?? "";
        if (url.startsWith(`/api/rooms/${ROOM}/messages`)) {
          response.writeHead(200, { "content-type": "application/json" });
          return response.end(
            JSON.stringify({ messages: [], latestSeq: 0, pad: "x".repeat(4 * 1024 * 1024 + 10) }),
          );
        }
        if (url === "/api/rooms") return json(response, "<html>not json</html>");
        if (url === "/api/read-state") return json(response, { rooms: "nope" });
        if (url === "/api/access")
          return json(response, {
            role: "owner",
            joinToken: "peer-join",
            ownerToken: "peer-owner",
          });
        if (url === `/api/rooms/${ROOM}/todos`) {
          response.writeHead(302, { location: "http://169.254.169.254/" });
          return response.end();
        }
        return json(response, { error: "boom" }, 500);
      },
    });
    const local = await localFor(peer.origin);
    const get = async (url: string) => {
      const response = await local.app.inject({
        method: "GET",
        url: `/remote/${peer.key}${url}`,
        headers: { "x-hive-owner": local.ownerToken },
      });
      return {
        status: response.statusCode,
        body: response.json() as Record<string, unknown>,
        raw: response.body,
      };
    };
    expect(await get(`/api/rooms/${ROOM}/messages`)).toMatchObject({
      status: 502,
      body: { code: "REMOTE_TOO_LARGE" },
    });
    expect(await get("/api/rooms")).toMatchObject({
      status: 502,
      body: { code: "REMOTE_BAD_RESPONSE" },
    });
    expect(await get("/api/read-state")).toMatchObject({
      status: 502,
      body: { code: "REMOTE_BAD_RESPONSE" },
    });
    const access = await get("/api/access");
    expect(access).toMatchObject({ status: 502, body: { code: "REMOTE_BAD_RESPONSE" } });
    expect(access.raw).not.toContain("peer-join");
    expect(await get(`/api/rooms/${ROOM}/todos`)).toMatchObject({
      status: 502,
      body: { code: "REMOTE_BAD_RESPONSE" },
    });
    expect(await get(`/api/rooms/${ROOM}/participants`)).toMatchObject({ status: 502 });
  });

  it("对方回 4xx：状态照转，错误码带上，话当纯文本", async () => {
    const peer = await fakePeer({
      http: (_request, response) =>
        json(
          response,
          { code: "SESSION_EXPIRED", error: "到期了\u0000‮", text: { key: "x" } },
          401,
        ),
    });
    const local = await localFor(peer.origin);
    const response = await local.app.inject({
      method: "GET",
      url: `/remote/${peer.key}/api/rooms`,
      headers: { "x-hive-owner": local.ownerToken },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ code: "SESSION_EXPIRED", error: "到期了", remote: true });
  });

  it("附件：SHA-256 对不上不给也不缓存；说是图片其实不是的不给；超过 20MB 不收", async () => {
    const realSha = createHash("sha256").update(PNG).digest("hex");
    const ids = { mismatch: uuid(), fake: uuid(), huge: uuid(), good: uuid() };
    const peer = await fakePeer({
      http: (request, response) => {
        const id = (request.url ?? "").split("/").pop();
        if (id === ids.mismatch) {
          response.writeHead(200, {
            "content-type": "image/png",
            "x-hive-attachment-sha256": "0".repeat(64),
          });
          return response.end(PNG);
        }
        if (id === ids.fake) {
          response.writeHead(200, { "content-type": "image/png" });
          return response.end("<html><script>alert(1)</script></html>");
        }
        if (id === ids.huge) {
          response.writeHead(200, {
            "content-type": "image/png",
            "content-length": String(21 * 1024 * 1024),
          });
          return response.end();
        }
        response.writeHead(200, {
          "content-type": "image/png",
          "x-hive-attachment-sha256": realSha,
          "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent("图\u0000片.png")}`,
        });
        response.end(PNG);
      },
    });
    const local = await localFor(peer.origin);
    const get = (id: string) =>
      local.app.inject({
        method: "GET",
        url: `/remote/${peer.key}/api/attachments/${id}`,
        headers: { "x-hive-owner": local.ownerToken },
      });
    const mismatch = await get(ids.mismatch);
    expect(mismatch.statusCode).toBe(502);
    expect(mismatch.json()).toMatchObject({ code: "REMOTE_MISMATCH" });
    const cacheDir = path.join(local.dir, "remote-cache", peer.key);
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);

    const fake = await get(ids.fake);
    expect(fake.statusCode).toBe(415);
    expect(fake.body).not.toContain("<script>");

    const huge = await get(ids.huge);
    expect(huge.statusCode).toBe(502);
    expect(huge.json()).toMatchObject({ code: "REMOTE_TOO_LARGE" });

    const good = await get(ids.good);
    expect(good.statusCode).toBe(200);
    expect(good.headers["content-disposition"]).toBe(
      `inline; filename*=UTF-8''${encodeURIComponent("图 片.png")}`,
    );
    expect(good.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(readdirSync(cacheDir)).toEqual([realSha]);
  });
});

/** 网页这一侧连本机 /remote/:key/ws */
async function webSide(local: LocalHive, key: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${local.port}/remote/${key}/ws`);
  cleanups.push(() => socket.terminate());
  const events: Array<Record<string, any>> = [];
  const frames: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  const waiters = new Set<() => void>();
  socket.on("message", (raw) => {
    frames.push(raw.toString());
    events.push(JSON.parse(raw.toString()) as Record<string, any>);
    for (const waiter of waiters) waiter();
  });
  socket.on("close", (code, reason) => {
    closed = { code, reason: reason.toString() };
    for (const waiter of waiters) waiter();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const waitFor = <T>(check: () => T | undefined, timeoutMs = 2_000) =>
    new Promise<T>((resolve, reject) => {
      const done = check();
      if (done !== undefined) return resolve(done);
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error("timed out"));
      }, timeoutMs);
      const waiter = () => {
        const value = check();
        if (value === undefined) return;
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve(value);
      };
      waiters.add(waiter);
    });
  socket.send(
    JSON.stringify({
      type: "participant.join",
      username: "rd",
      participantType: "human",
      roomId: ROOM,
      token: local.ownerToken,
    }),
  );
  return { socket, events, frames, waitFor, closed: () => waitFor(() => closed) };
}

describe("对方的 WebSocket 事件不规矩", () => {
  it("本机用访客令牌加入（不带 background）；坏 JSON、不认识的、本机才有的、坏掉的、超长的都丢掉，网页只收到能用的", async () => {
    const peer = await fakePeer({
      onSocket: (socket) => {
        socket.send("not json {");
        socket.send(JSON.stringify({ type: "totally.new", x: 1 }));
        socket.send(JSON.stringify({ type: "nearby.peers", peers: [] }));
        socket.send(JSON.stringify({ type: "guest-rooms.changed" }));
        socket.send(JSON.stringify({ type: "agent.mentioned", message: message(), latestSeq: 1 }));
        socket.send(
          JSON.stringify(
            snapshot({
              self: participant({ username: "rd" }),
              participants: [participant({ username: "a\u0007b" }), { broken: true }],
              messages: [message({ seq: 1 }), message({ id: "nope" })],
              extra: "丢掉",
            }),
          ),
        );
        socket.send(JSON.stringify({ type: "message.created", message: { id: 1 } }));
        socket.send(
          JSON.stringify({
            type: "message.created",
            message: message({ content: "x".repeat(200_001) }),
          }),
        );
        socket.send(
          JSON.stringify({
            type: "message.created",
            message: message({
              seq: 2,
              content: "<script>alert(1)</script>",
              senderName: "坏\u0000人",
            }),
          }),
        );
      },
    });
    const local = await localFor(peer.origin);
    const web = await webSide(local, peer.key);
    await web.waitFor(() => web.events.find((event) => event.type === "message.created"));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(peer.joins).toEqual([
      {
        type: "participant.join",
        username: "rd",
        participantType: "human",
        roomId: ROOM,
        token: TOKEN,
      },
    ]);
    expect(web.events.map((event) => event.type)).toEqual(["room.snapshot", "message.created"]);
    const [snap, created] = web.events;
    expect(snap!.participants).toHaveLength(1);
    expect(snap!.participants[0].username).toBe("a b");
    expect(snap!.messages).toHaveLength(1);
    expect(snap).not.toHaveProperty("extra");
    expect(created!.message).toMatchObject({
      content: "<script>alert(1)</script>",
      senderName: "坏 人",
    });
    for (const frame of web.frames) expect(frame).not.toContain(TOKEN);
  });

  it("网页发来的只转 room.switch、心跳、已读确认；发消息、再加入一次之类的丢掉", async () => {
    const peer = await fakePeer({ onSocket: (socket) => socket.send(JSON.stringify(snapshot())) });
    const local = await localFor(peer.origin);
    const web = await webSide(local, peer.key);
    await web.waitFor(() => web.events.find((event) => event.type === "room.snapshot"));
    for (const event of [
      { type: "presence.heartbeat" },
      { type: "message.send", clientMessageId: "x", content: "不转" },
      {
        type: "participant.join",
        username: "rd",
        participantType: "human",
        roomId: ROOM,
        token: local.ownerToken,
      },
      { type: "message.ack", seq: 1, extra: "丢掉" },
      { type: "message.delete", messageId: uuid() },
      { type: "room.switch", roomId: "design" },
    ])
      web.socket.send(JSON.stringify(event));
    web.socket.send("not json");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(peer.received).toEqual([
      { type: "presence.heartbeat" },
      { type: "message.ack", seq: 1 },
      { type: "room.switch", roomId: "design" },
    ]);
  });

  it("对方推得太快（一秒超过 50 个）：断开，4429，网页重连后补拉", async () => {
    const peer = await fakePeer({
      onSocket: (socket) => {
        socket.send(JSON.stringify(snapshot()));
        for (let index = 0; index < 80; index += 1)
          socket.send(
            JSON.stringify({ type: "message.created", message: message({ seq: index + 2 }) }),
          );
      },
    });
    const local = await localFor(peer.origin);
    const web = await webSide(local, peer.key);
    expect(await web.closed()).toEqual({ code: RELAY_CLOSE.flood, reason: "remote-flood" });
    expect(web.events.length).toBeLessThanOrEqual(50);
  });

  it("对方断开：4502 remote-closed；对方拒绝加入（1008）：先转它的错误，再 4400", async () => {
    const closing = await fakePeer({
      onSocket: (socket) => {
        socket.send(JSON.stringify(snapshot()));
        setTimeout(() => socket.close(1011, "bye"), 50);
      },
    });
    const local = await localFor(closing.origin);
    const web = await webSide(local, closing.key);
    expect((await web.closed()).code).toBe(RELAY_CLOSE.closed);

    const rejecting = await fakePeer({
      onSocket: (socket) => {
        socket.send(
          JSON.stringify({ type: "error", code: "ROOM_NOT_FOUND", message: "没有这个房间" }),
        );
        socket.close(1008, "Room not found");
      },
    });
    const local2 = await localFor(rejecting.origin);
    const web2 = await webSide(local2, rejecting.key);
    expect((await web2.closed()).code).toBe(RELAY_CLOSE.rejected);
    expect(web2.events).toEqual([
      { type: "error", code: "ROOM_NOT_FOUND", message: "没有这个房间" },
    ]);
  });

  it("对方连不上：先发 REMOTE_UNREACHABLE，再 4502", async () => {
    const gone = await fakePeer({});
    const local = await localFor(gone.origin);
    // 关掉假对方
    await cleanups.shift()?.();
    const web = await webSide(local, gone.key);
    expect(await web.closed()).toEqual({ code: RELAY_CLOSE.closed, reason: "remote-unreachable" });
    expect(web.events[0]).toMatchObject({ type: "error", code: "REMOTE_UNREACHABLE" });
  });
});
