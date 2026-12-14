import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { GuestRecord } from "../guest-rooms.js";
import { PeerError, tierOfMeta, type RemotePeers } from "./peers.js";
import { remoteKeyOf } from "./remote-key.js";
import {
  guestRecordOf,
  guestStoreWith,
  remotePeersFor,
  startPeerHive,
  type PeerHive,
} from "./test-pair.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 一台自己控制回包的「对方」：看它收到了什么、按需回跳转、超大、卡住 */
async function fakePeer(
  handle: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ origin: string; port: number; requests: IncomingMessage[]; server: Server }> {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    handle(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, port, requests, server };
}

const record = (origin: string, extra: Partial<GuestRecord> = {}): GuestRecord => ({
  origin,
  token: "hvs_guest-token-1234",
  username: "rd",
  rooms: [{ id: "general", name: "general", unread: false }],
  status: "ok",
  addedAt: new Date().toISOString(),
  ...extra,
});

function peersWith(records: GuestRecord[], options: Parameters<typeof remotePeersFor>[1] = {}) {
  const local = guestStoreWith(records);
  cleanups.push(local.cleanup);
  return remotePeersFor(local.store, options);
}

const json = (response: ServerResponse, body: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const meta = (extra: Record<string, unknown> = {}) => ({
  name: "小明的 Hive",
  roomId: "general",
  httpUrl: "http://10.0.0.2:8787",
  wsUrl: "ws://10.0.0.2:8787/ws",
  mcpUrl: "http://10.0.0.2:8787/mcp",
  ...extra,
});

const GET = (maxBytes = 65_536) => ({ method: "GET" as const, maxBytes });

describe("定档位", () => {
  it("有 federation 看大版本；没有的看版本号，0.9.6 起是基础档，更老的、认不出的照旧嵌页面", () => {
    expect(tierOfMeta({ federation: { v: 1 } })).toBe("full");
    expect(tierOfMeta({ federation: { v: 2 } })).toBe("too-new");
    expect(tierOfMeta({ version: "0.9.8" })).toBe("basic");
    expect(tierOfMeta({ feedback: { version: "0.9.6" } })).toBe("basic");
    expect(tierOfMeta({ feedback: { version: "0.9.7" } })).toBe("basic");
    expect(tierOfMeta({ feedback: { version: "0.9.5" } })).toBe("legacy");
    expect(tierOfMeta({ feedback: { version: "dev" } })).toBe("legacy");
    expect(tierOfMeta({})).toBe("legacy");
  });
});

describe("能连哪几台", () => {
  it("只认 guest-rooms.json 里有令牌、身份没结束的；编号是对方地址 SHA-256 的前 12 位", async () => {
    const ok = record("http://10.0.0.2:8787");
    const ended = record("http://10.0.0.3:8787", { status: "ended" });
    const legacy = record("http://10.0.0.4:8787", { status: "legacy" });
    delete legacy.token;
    const peers = peersWith([ok, ended, legacy]);
    expect(peers.byKey(remoteKeyOf(ok.origin))?.origin).toBe(ok.origin);
    expect(peers.byKey(remoteKeyOf(ended.origin))).toBeUndefined();
    expect(peers.byKey(remoteKeyOf(legacy.origin))).toBeUndefined();
    expect(peers.byKey("0123456789ab")).toBeUndefined();

    await expect(peers.request("0123456789ab", "/api/meta", GET())).rejects.toMatchObject({
      code: "UNKNOWN_PEER",
    });
    await expect(
      peers.request(remoteKeyOf(ended.origin), "/api/meta", GET()),
    ).rejects.toMatchObject({ code: "ENDED" });
    await expect(
      peers.request(remoteKeyOf(legacy.origin), "/api/meta", GET()),
    ).rejects.toMatchObject({ code: "NO_IDENTITY" });
    await expect(peers.openSocket(remoteKeyOf(legacy.origin))).rejects.toMatchObject({
      code: "NO_IDENTITY",
    });
  });

  it("没有访客令牌的不用问就是 legacy；身份结束的不问", async () => {
    const legacy = record("http://10.0.0.4:8787", { status: "legacy" });
    delete legacy.token;
    const ended = record("http://10.0.0.3:8787", { status: "ended" });
    const peers = peersWith([legacy, ended]);
    await expect(peers.info(remoteKeyOf(legacy.origin))).resolves.toMatchObject({
      tier: "legacy",
      features: [],
    });
    await expect(peers.info(remoteKeyOf(ended.origin))).rejects.toMatchObject({ code: "ENDED" });
  });

  it("路径只能是这台服务器上的", async () => {
    const fake = await fakePeer((_request, response) => json(response, {}));
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    for (const path of [
      "api/meta",
      "//evil.example/api/meta",
      "/\\evil.example",
      "http://evil.example/api/meta",
      "/api/meta#x",
    ]) {
      await expect(peers.request(key, path, GET()), path).rejects.toMatchObject({
        code: "BAD_PATH",
      });
    }
    expect(fake.requests).toHaveLength(0);
  });
});

describe("发请求", () => {
  it("带访客令牌和调用方给的头，按 JSON 解析回包；PUT 带 JSON 正文", async () => {
    let received = "";
    const fake = await fakePeer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        received = body;
        json(response, { ok: true, method: request.method });
      });
    });
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    await expect(peers.request(key, "/api/rooms?x=1", GET())).resolves.toEqual({
      status: 200,
      body: { ok: true, method: "GET" },
    });
    const first = fake.requests[0]!;
    expect(first.url).toBe("/api/rooms?x=1");
    expect(first.headers.authorization).toBe("Bearer hvs_guest-token-1234");
    expect(first.headers["x-forwarded-for"]).toBe("10.0.0.5");
    expect(first.headers.cookie).toBeUndefined();

    await peers.request(key, "/api/read-state", {
      method: "PUT",
      body: { roomId: "general", seq: 3 },
      maxBytes: 1024,
    });
    expect(fake.requests[1]!.method).toBe("PUT");
    expect(fake.requests[1]!.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(received)).toEqual({ roomId: "general", seq: 3 });
  });

  it("错误状态照原样交回；回包不是 JSON 算 BAD_RESPONSE；空回包是 undefined", async () => {
    const fake = await fakePeer((request, response) => {
      if (request.url === "/forbidden") return json(response, { code: "FORBIDDEN" }, 403);
      if (request.url === "/html") {
        response.writeHead(200, { "content-type": "text/html" });
        return response.end("<html>not a hive</html>");
      }
      response.writeHead(204);
      response.end();
    });
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    await expect(peers.request(key, "/forbidden", GET())).resolves.toEqual({
      status: 403,
      body: { code: "FORBIDDEN" },
    });
    await expect(peers.request(key, "/html", GET())).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
    await expect(peers.request(key, "/empty", GET())).resolves.toEqual({
      status: 204,
      body: undefined,
    });
  });

  it("不跟着跳转：对方回跳转（哪怕指向元数据接口）就报 REDIRECT", async () => {
    const fake = await fakePeer((_request, response) => {
      response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      response.end();
    });
    const peers = peersWith([record(fake.origin)]);
    await expect(peers.request(remoteKeyOf(fake.origin), "/api/meta", GET())).rejects.toEqual(
      new PeerError("REDIRECT", 302),
    );
    expect(fake.requests).toHaveLength(1);
  });

  it("回包超过上限就断开：报了长度的不收，没报长度的收到超过为止", async () => {
    const big = "x".repeat(5_000);
    const fake = await fakePeer((request, response) => {
      if (request.url === "/declared") {
        response.writeHead(200, { "content-length": String(big.length + 2) });
        return response.end(JSON.stringify(big));
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.write('"');
      response.write(big);
      response.end('"');
    });
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    await expect(peers.request(key, "/declared", GET(1_000))).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
    await expect(peers.request(key, "/chunked", GET(1_000))).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
    await expect(peers.request(key, "/chunked", GET(10_000))).resolves.toMatchObject({
      status: 200,
    });
  });

  it("对方不回话、回到一半不动了：超时；对方没开：连不上", async () => {
    const fake = await fakePeer(() => undefined);
    const peers = peersWith([record(fake.origin)], { timeoutMs: 200 });
    await expect(peers.request(remoteKeyOf(fake.origin), "/api/meta", GET())).rejects.toMatchObject(
      { code: "TIMEOUT" },
    );

    const stalled = await fakePeer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"partial":');
    });
    const slow = peersWith([record(stalled.origin)], { timeoutMs: 200 });
    await expect(
      slow.request(remoteKeyOf(stalled.origin), "/api/meta", GET()),
    ).rejects.toMatchObject({ code: "TIMEOUT" });

    const gone = await fakePeer(() => undefined);
    await new Promise<void>((resolve) => gone.server.close(() => resolve()));
    const closed = peersWith([record(gone.origin)]);
    await expect(
      closed.request(remoteKeyOf(gone.origin), "/api/meta", GET()),
    ).rejects.toMatchObject({ code: "UNREACHABLE" });
  });

  it("地址检查没过的不发：元数据接口、本机 Hive 自己的端口", async () => {
    const metadata = record("http://169.254.169.254");
    const fake = await fakePeer((_request, response) => json(response, {}));
    const peers = peersWith([metadata, record(fake.origin)], { selfPorts: () => [fake.port] });
    await expect(
      peers.request(remoteKeyOf(metadata.origin), "/latest/meta-data", GET()),
    ).rejects.toMatchObject({ code: "BLOCKED" });
    await expect(peers.request(remoteKeyOf(fake.origin), "/api/meta", GET())).rejects.toMatchObject(
      { code: "SELF" },
    );
    await expect(peers.openSocket(remoteKeyOf(fake.origin))).rejects.toMatchObject({
      code: "SELF",
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("主机名每次请求解析一次，连接固定用解析出的 IP，Host 照旧写主机名；改指到不让连的地址就不发", async () => {
    const fake = await fakePeer((_request, response) => json(response, { ok: true }));
    let answer = "127.0.0.1";
    const looked: string[] = [];
    const origin = `http://xiaoming.test:${fake.port}`;
    const peers = peersWith([record(origin)], {
      resolve: async (host) => {
        looked.push(host);
        return [{ address: answer, family: 4 }];
      },
    });
    const key = remoteKeyOf(origin);
    await expect(peers.request(key, "/api/meta", GET())).resolves.toMatchObject({ status: 200 });
    expect(looked).toEqual(["xiaoming.test"]);
    expect(fake.requests[0]!.headers.host).toBe(`xiaoming.test:${fake.port}`);

    answer = "169.254.169.254";
    await expect(peers.request(key, "/api/meta", GET())).rejects.toMatchObject({
      code: "BLOCKED",
    });
    expect(fake.requests).toHaveLength(1);
  });

  it("每台每秒最多几个：多的排队，要等超过 2 秒就报 RATE_LIMITED", async () => {
    const fake = await fakePeer((_request, response) => json(response, {}));
    const peers = peersWith([record(fake.origin)], { requestsPerSecond: 1 });
    const key = remoteKeyOf(fake.origin);
    const started = Date.now();
    const queued = [0, 1, 2].map(() => peers.request(key, "/api/meta", GET()));
    await expect(peers.request(key, "/api/meta", GET())).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    const results = await Promise.allSettled(queued);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    // 第三个排到了 2 秒以后
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
  });
});

describe("能力探测", () => {
  async function metaPeer(body: () => unknown) {
    let hits = 0;
    let release: (() => void) | undefined;
    const fake = await fakePeer((request, response) => {
      if (request.url !== "/api/meta") return json(response, {}, 404);
      hits += 1;
      if (release) {
        const send = () => json(response, body());
        const previous = release;
        release = () => {
          previous();
          send();
        };
        return;
      }
      json(response, body());
    });
    return {
      fake,
      hits: () => hits,
      hold: () => {
        release = () => undefined;
      },
      flush: () => {
        const go = release;
        release = undefined;
        go?.();
      },
    };
  }

  it("报了 federation 的：大版本认得是 full，比本机新是 too-new；版本号、hiveId、能力照留", async () => {
    let reported: Record<string, unknown> = meta({
      version: "1.0.0",
      hiveId: "0123456789abcdef0123456789abcdef",
      federation: { v: 1, features: ["read", "presence.background", "future.thing"] },
    });
    const { fake } = await metaPeer(() => reported);
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    await expect(peers.info(key)).resolves.toMatchObject({
      key,
      origin: fake.origin,
      version: "1.0.0",
      hiveId: "0123456789abcdef0123456789abcdef",
      tier: "full",
      features: ["read", "presence.background", "future.thing"],
    });
    reported = meta({ federation: { v: 2, features: [] } });
    await expect(peers.info(key, { fresh: true })).resolves.toMatchObject({ tier: "too-new" });
    reported = meta({ feedback: { version: "0.9.7", runMode: "npm" } });
    await expect(peers.info(key, { fresh: true })).resolves.toMatchObject({
      tier: "basic",
      version: "0.9.7",
      features: [],
    });
  });

  it("10 分钟内用缓存，过了或 fresh 时重问；同时问的只发一次；purge 后重问", async () => {
    const probe = await metaPeer(() => meta({ federation: { v: 1, features: [] } }));
    let now = 1_000_000;
    const peers = peersWith([record(probe.fake.origin)], { now: () => now });
    const key = remoteKeyOf(probe.fake.origin);
    const [first, second] = await Promise.all([peers.info(key), peers.info(key)]);
    expect(first).toBe(second);
    expect(probe.hits()).toBe(1);
    now += 9 * 60_000;
    await peers.info(key);
    expect(probe.hits()).toBe(1);
    now += 2 * 60_000;
    await peers.info(key);
    expect(probe.hits()).toBe(2);
    await peers.info(key, { fresh: true });
    expect(probe.hits()).toBe(3);
    peers.purge(key);
    await peers.info(key);
    expect(probe.hits()).toBe(4);
  });

  it("问到一半被 purge：这次的结果交给等着的，但不留缓存", async () => {
    const probe = await metaPeer(() => meta({ federation: { v: 1, features: [] } }));
    const peers = peersWith([record(probe.fake.origin)]);
    const key = remoteKeyOf(probe.fake.origin);
    probe.hold();
    const running = peers.info(key);
    await vi.waitFor(() => expect(probe.hits()).toBe(1));
    peers.purge(key);
    probe.flush();
    await expect(running).resolves.toMatchObject({ tier: "full" });
    await peers.info(key);
    expect(probe.hits()).toBe(2);
  });

  it("回的不像 Hive 的 meta：BAD_RESPONSE，不留缓存", async () => {
    let reported: unknown = { hello: "world" };
    const probe = await metaPeer(() => reported);
    const peers = peersWith([record(probe.fake.origin)]);
    const key = remoteKeyOf(probe.fake.origin);
    await expect(peers.info(key)).rejects.toMatchObject({ code: "BAD_RESPONSE", status: 200 });
    reported = meta();
    await expect(peers.info(key)).resolves.toMatchObject({ tier: "legacy" });
    expect(probe.hits()).toBe(2);
  });
});

describe("取附件", () => {
  it("边收边给；超过上限，报了长度的直接不给，没报长度的正文流出错", async () => {
    const fake = await fakePeer((request, response) => {
      if (request.url === "/small") {
        response.writeHead(200, { "content-type": "image/png" });
        return response.end(Buffer.alloc(1_000, 1));
      }
      if (request.url === "/declared") {
        response.writeHead(200, { "content-length": "5000" });
        return response.end(Buffer.alloc(5_000, 1));
      }
      response.writeHead(200, { "content-type": "image/png" });
      response.write(Buffer.alloc(3_000, 1));
      response.end(Buffer.alloc(3_000, 1));
    });
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    const small = await peers.stream(key, "/small", 2_000);
    expect(small.status).toBe(200);
    expect(small.headers.get("content-type")).toBe("image/png");
    expect((await small.arrayBuffer()).byteLength).toBe(1_000);
    expect(fake.requests[0]!.headers.authorization).toBe("Bearer hvs_guest-token-1234");

    await expect(peers.stream(key, "/declared", 2_000)).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
    const chunked = await peers.stream(key, "/chunked", 4_000);
    await expect(chunked.arrayBuffer()).rejects.toBeTruthy();
  });
});

describe("连一台真的对方", () => {
  let peer: PeerHive;
  async function setup() {
    peer = await startPeerHive();
    cleanups.push(() => peer.close());
    const guest = await peer.invite("rd");
    const peers = peersWith([guestRecordOf(peer, guest)]);
    return { guest, peers };
  }

  it("对方按「别的电脑来的访客」认：/api/access 回的是 rd 这个访客", async () => {
    const { peers } = await setup();
    const access = await peers.request(peer.key, "/api/access", GET());
    expect(access.status).toBe(200);
    expect(access.body).toMatchObject({ role: "guest", username: "rd" });
  });

  it("能力探测：按对方 /api/meta 报的定档位", async () => {
    const { guest, peers } = await setup();
    const meta = await peer.asGuest(guest, "GET", "/api/meta");
    const info = await peers.info(peer.key);
    expect(info).toMatchObject({ key: peer.key, origin: peer.origin, tier: tierOfMeta(meta.body) });
    // 块 A 之后对方报 federation，本机这一版认得：full。版本号、hiveId 和对方报的一样
    // （这台对方没配 feedback、附近的 SuperHive，两样都不报）
    expect(info.tier).toBe("full");
    expect(info.version).toBe(meta.body.version);
    expect(info.hiveId).toBe(meta.body.hiveId);
  });

  it("连对方 /ws：以访客身份加入能收到 room.snapshot；purge 断开它、清掉缓存、通知登记的", async () => {
    const { guest, peers } = await setup();
    const socket = await peers.openSocket(peer.key);
    const snapshot = new Promise<Record<string, unknown>>((resolve) =>
      socket.on("message", (raw) => {
        const event = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (event.type === "room.snapshot") resolve(event);
      }),
    );
    socket.send(
      JSON.stringify({
        type: "participant.join",
        username: guest.username,
        participantType: "human",
        roomId: "general",
        token: guest.token,
      }),
    );
    expect((await snapshot).type).toBe("room.snapshot");
    expect(peers.openSockets(peer.key)).toBe(1);

    const purged: string[] = [];
    peers.onPurge((key) => purged.push(key));
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    peers.purge(peer.key);
    expect(await closed).toBe(4401);
    expect(purged).toEqual([peer.key]);
    expect(peers.openSockets(peer.key)).toBe(0);
  });
});

describe("连 WebSocket 出错时", () => {
  async function upgradeTo(status: number, headers: Record<string, string> = {}) {
    const fake = await fakePeer((_request, response) => json(response, {}));
    fake.server.on("upgrade", (_request, socket) => {
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
      socket.end(`HTTP/1.1 ${status} X\r\n${lines.join("")}Content-Length: 0\r\n\r\n`);
    });
    return fake;
  }

  async function open(peers: RemotePeers, key: string) {
    return peers.openSocket(key).then(
      (socket: WebSocket) => {
        socket.terminate();
        return "open";
      },
      (error: PeerError) => error.code,
    );
  }

  it("对方回跳转报 REDIRECT，回的不是 WebSocket 报 BAD_RESPONSE，没开报 UNREACHABLE", async () => {
    const redirect = await upgradeTo(302, { Location: "ws://169.254.169.254/ws" });
    const notWs = await upgradeTo(404);
    const gone = await fakePeer(() => undefined);
    await new Promise<void>((resolve) => gone.server.close(() => resolve()));
    const peers = peersWith([record(redirect.origin), record(notWs.origin), record(gone.origin)]);
    expect(await open(peers, remoteKeyOf(redirect.origin))).toBe("REDIRECT");
    expect(await open(peers, remoteKeyOf(notWs.origin))).toBe("BAD_RESPONSE");
    expect(await open(peers, remoteKeyOf(gone.origin))).toBe("UNREACHABLE");
  });

  it("握手到一半这台被 purge：连上了也不交出去", async () => {
    const wss = new WebSocketServer({ noServer: true });
    cleanups.push(() => wss.close());
    let finish: (() => void) | undefined;
    const fake = await fakePeer((_request, response) => json(response, {}));
    fake.server.on("upgrade", (request, socket, head) => {
      finish = () => wss.handleUpgrade(request, socket, head, () => undefined);
    });
    const peers = peersWith([record(fake.origin)]);
    const key = remoteKeyOf(fake.origin);
    const opening = peers.openSocket(key);
    await vi.waitFor(() => expect(finish).toBeDefined());
    peers.purge(key);
    finish!();
    await expect(opening).rejects.toMatchObject({ code: "ENDED" });
    expect(peers.openSockets(key)).toBe(0);
  });
});
