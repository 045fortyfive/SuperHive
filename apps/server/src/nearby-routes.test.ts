import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Invite,
  NearbyKnock,
  NearbyOffer,
  NearbyOutgoingKnock,
  NearbyResponse,
  NearbyStateResponse,
} from "@superhive/protocol";
import Database from "better-sqlite3";
import { AccessStore, inviteLinkState } from "./access-store.js";
import { buildApp } from "./app.js";
import type { NearbyHelloHttp, NearbyHttp, NearbyKnockHttp, NearbyMdnsFactory } from "./nearby.js";
import { slowOps } from "./slow-ops.js";
import { Peer } from "./test-peer.js";

/**
 * 两个 Hive 在同一个局域网里：A（192.168.1.20）把邀请发给 B（192.168.1.33）。
 * mDNS 换成假的（不真发组播），两边之间的 HTTP 走 app.inject，并带上对方看到的来源地址
 */

const A_ADDRESS = "192.168.1.20";
const B_ADDRESS = "192.168.1.33";
const OWNER = { authorization: "Bearer test-token" };

class FakeSocket extends EventEmitter {
  query() {}
}

function fakeMdns() {
  const sockets: FakeSocket[] = [];
  const factory: NearbyMdnsFactory = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return {
      publish: () => ({ stop: (callback) => callback?.() }),
      socket,
      destroy: (callback) => callback?.(),
    };
  };
  return { factory, sockets };
}

function announce(socket: FakeSocket, id: string, name: string, address: string, caps = "invite") {
  const fqdn = `superhive-${id}._superhive._tcp.local`;
  const host = `superhive-${id.slice(0, 12)}.local`;
  socket.emit(
    "response",
    {
      answers: [{ name: "_superhive._tcp.local", type: "PTR", ttl: 28800, data: fqdn }],
      additionals: [
        { name: fqdn, type: "SRV", ttl: 120, data: { port: 8787, target: host } },
        {
          name: fqdn,
          type: "TXT",
          ttl: 4500,
          data: ["v=1", `id=${id}`, `name=${name}`, "ver=0.9.4", `caps=${caps}`].map((item) =>
            Buffer.from(item),
          ),
        },
        { name: host, type: "A", ttl: 120, data: address },
      ],
    },
    { address },
  );
}

const interfacesOf = (address: string) => () => ({
  en0: [
    {
      address,
      netmask: "255.255.255.0",
      family: "IPv4" as const,
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: `${address}/24`,
    },
  ],
});

describe("附近的 SuperHive：两个 Hive 之间发邀请", () => {
  const apps: Array<{ close: () => Promise<unknown> }> = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  async function pair(bOptions: Partial<Parameters<typeof buildApp>[0]> = {}) {
    const targets: {
      a?: Awaited<ReturnType<typeof buildApp>>;
      b?: Awaited<ReturnType<typeof buildApp>>;
    } = {};
    const toA: NearbyHttp = {
      // B 回头去 A 核对邀请
      previewInvite: async (origin, token) => {
        expect(origin).toBe(`http://${A_ADDRESS}:8787`);
        const response = await targets.a!.inject({
          method: "GET",
          url: `/api/invites/preview?token=${encodeURIComponent(token)}`,
          remoteAddress: B_ADDRESS,
        });
        return { status: response.statusCode, body: response.json() };
      },
      postOffer: async () => {
        throw new Error("B 不往 A 发");
      },
    };
    const toB: NearbyHttp = {
      previewInvite: async () => {
        throw new Error("A 不回查 B");
      },
      // A 把邀请推给 B：B 看到的来源是 A 的局域网地址
      postOffer: async (target, body) => {
        expect(target).toEqual({ address: B_ADDRESS, port: 8787 });
        const response = await targets.b!.inject({
          method: "POST",
          url: "/api/nearby/offers",
          remoteAddress: A_ADDRESS,
          payload: body(A_ADDRESS) as object,
        });
        return { status: response.statusCode, body: response.json() };
      },
    };
    // A 向 B 申请加入：B 看到的来源是 A 的局域网地址
    const knocksToB: NearbyKnockHttp = {
      postKnock: async (target, body) => {
        expect(target).toEqual({ address: B_ADDRESS, port: 8787 });
        const response = await targets.b!.inject({
          method: "POST",
          url: "/api/nearby/knocks",
          remoteAddress: A_ADDRESS,
          payload: body,
        });
        return { status: response.statusCode, body: response.json() };
      },
      pollKnock: async (_target, id, secret) => {
        const response = await targets.b!.inject({
          method: "GET",
          url: `/api/nearby/knocks/${id}`,
          remoteAddress: A_ADDRESS,
          headers: { "x-knock-secret": secret },
        });
        return { status: response.statusCode, body: response.json() };
      },
      withdrawKnock: async (_target, id, secret) => {
        const response = await targets.b!.inject({
          method: "DELETE",
          url: `/api/nearby/knocks/${id}`,
          remoteAddress: A_ADDRESS,
          headers: { "x-knock-secret": secret },
        });
        return { status: response.statusCode, body: response.json() };
      },
    };
    // 按地址问（组播被挡时）：只有对方那个地址:8787 连得上，来源是自己的局域网地址
    const helloTo =
      (to: "a" | "b", from: string, address: string): NearbyHelloHttp =>
      async (target, body) => {
        if (target.address !== address || target.port !== 8787)
          throw new Error("connect ECONNREFUSED");
        const response = await targets[to]!.inject({
          method: "POST",
          url: "/api/nearby/hello",
          remoteAddress: from,
          payload: body,
        });
        return { status: response.statusCode, body: response.json() };
      };
    const mdnsA = fakeMdns();
    const mdnsB = fakeMdns();
    const a = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      nearby: {
        port: 8787,
        listenHost: "0.0.0.0",
        mdns: mdnsA.factory,
        http: toB,
        knockHttp: knocksToB,
        hello: helloTo("b", A_ADDRESS, B_ADDRESS),
        computerName: async () => "rd 的 Mac mini",
        interfaces: interfacesOf(A_ADDRESS),
      },
    });
    const b = await buildApp({
      ...bOptions,
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      nearby: {
        port: 8787,
        listenHost: "0.0.0.0",
        mdns: mdnsB.factory,
        http: toA,
        hello: helloTo("a", B_ADDRESS, A_ADDRESS),
        computerName: async () => "小王的 MacBook",
        interfaces: interfacesOf(B_ADDRESS),
      },
    });
    apps.push(a, b);
    targets.a = a;
    targets.b = b;
    await a.ready();
    await b.ready();
    return { a, b, mdnsA, mdnsB };
  }

  it("房主才能看附近的人、改设置；访客和没登录的不行", async () => {
    const { a } = await pair();
    for (const url of ["/api/nearby", "/api/nearby/peers", "/api/nearby/incoming"])
      expect((await a.inject({ method: "GET", url })).statusCode).toBe(401);
    const created = (
      await a.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: OWNER,
        payload: { expiresInMinutes: 60, allowAgents: false },
      })
    ).json() as { token: string };
    const guest = (
      await a.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: created.token, username: "guest" },
      })
    ).json() as { token: string };
    const asGuest = { authorization: `Bearer ${guest.token}` };
    for (const url of ["/api/nearby", "/api/nearby/peers", "/api/nearby/incoming"])
      expect((await a.inject({ method: "GET", url, headers: asGuest })).statusCode).toBe(403);
    expect(
      (
        await a.inject({
          method: "POST",
          url: `/api/nearby/peers/${"e".repeat(32)}/invite`,
          headers: asGuest,
          payload: { roomId: "general", expiresInMinutes: 60 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await a.inject({
          method: "PUT",
          url: "/api/nearby/settings",
          headers: asGuest,
          payload: { visibility: "always" },
        })
      ).statusCode,
    ).toBe(403);
    const owner = await a.inject({ method: "GET", url: "/api/nearby", headers: OWNER });
    expect(owner.statusCode).toBe(200);
    // 默认都开着
    expect((owner.json() as NearbyStateResponse).state).toMatchObject({
      visibility: "always",
      acceptOffers: true,
      acceptKnocks: true,
      name: "rd 的 Mac mini",
    });
  });

  it("关着「让附近的人看到我」时，设置页取的 GET /api/nearby 不开始找（不开套接字，Mac 上不弹本地网络权限）；邀请面板的 /peers 才找", async () => {
    const { a, mdnsA } = await pair();
    // 默认开着：启动就广播，开了一个套接字；关掉以后广播停、套接字关
    expect(mdnsA.sockets).toHaveLength(1);
    await a.inject({
      method: "PUT",
      url: "/api/nearby/settings",
      headers: OWNER,
      payload: { visibility: "off" },
    });
    const settings = await a.inject({ method: "GET", url: "/api/nearby", headers: OWNER });
    expect(Object.keys(settings.json() as object)).toEqual(["state"]);
    expect(mdnsA.sockets).toHaveLength(1);
    const panel = (
      await a.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER })
    ).json() as NearbyResponse;
    expect(panel).toMatchObject({ peers: [], browsing: true });
    expect(mdnsA.sockets).toHaveLength(2);
    // 发邀请的对方 ID 在路径里，格式不对直接 400
    expect(
      (
        await a.inject({
          method: "POST",
          url: "/api/nearby/peers/not-a-hive/invite",
          headers: OWNER,
          payload: { roomId: "general", expiresInMinutes: 60 },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("只听 127.0.0.1 的 Hive：打开邀请面板也不找、不开套接字", async () => {
    const mdns = fakeMdns();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      nearby: { port: 8787, listenHost: "127.0.0.1", mdns: mdns.factory },
    });
    apps.push(app);
    const panel = (
      await app.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER })
    ).json() as NearbyResponse;
    expect(panel).toMatchObject({
      peers: [],
      browsing: false,
      state: { blockedReason: "loopback" },
    });
    expect(mdns.sockets).toHaveLength(0);
  });

  it("A 发给 B：B 弹卡片（房间名以 A 查到的为准），B 凭它加入一次，第二次就不行了", async () => {
    const { a, b, mdnsA } = await pair();
    // B 打开「让附近的人看到我」
    const bState = (
      await b.inject({
        method: "PUT",
        url: "/api/nearby/settings",
        headers: OWNER,
        payload: { visibility: "always" },
      })
    ).json() as { state: { id: string } };
    // A 打开邀请面板：开始浏览，看到 B
    await a.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER });
    announce(mdnsA.sockets[0]!, bState.state.id, "小王的 MacBook", B_ADDRESS);
    const list = (
      await a.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER })
    ).json() as NearbyResponse;
    expect(list.peers).toEqual([
      expect.objectContaining({ id: bState.state.id, name: "小王的 MacBook", address: B_ADDRESS }),
    ]);
    await a.inject({
      method: "PATCH",
      url: "/api/rooms/general",
      headers: OWNER,
      payload: { name: "前端组" },
    });

    const sent = await a.inject({
      method: "POST",
      url: `/api/nearby/peers/${bState.state.id}/invite`,
      headers: OWNER,
      payload: {
        roomId: "general",
        expiresInMinutes: 24 * 60,
        allowAgents: false,
        showTrace: true,
        inviter: "rd-mini",
      },
    });
    expect(sent.statusCode).toBe(201);
    const invite = (sent.json() as { invite: Invite }).invite;
    expect(invite).toMatchObject({
      maxUses: 1,
      sentTo: { id: bState.state.id, name: "小王的 MacBook" },
      uses: 0,
    });
    expect(Date.parse(invite.redeemBefore!) - Date.parse(invite.createdAt)).toBeGreaterThan(
      29 * 60_000,
    );

    // B 那边：只给房主看
    const incoming = await b.inject({
      method: "GET",
      url: "/api/nearby/incoming",
      headers: OWNER,
    });
    const offers = (incoming.json() as { offers: NearbyOffer[] }).offers;
    expect(offers).toHaveLength(1);
    const offer = offers[0]!;
    expect(offer).toMatchObject({
      fromName: "rd 的 Mac mini",
      inviter: "rd-mini",
      address: A_ADDRESS,
      roomId: "general",
      roomName: "前端组",
    });
    expect(offer.url).toMatch(
      new RegExp(`^http://${A_ADDRESS.replaceAll(".", "\\.")}:8787/#general\\?invite=hvi_`),
    );
    expect((await b.inject({ method: "GET", url: "/api/nearby/incoming" })).statusCode).toBe(401);

    // B 点「加入」：凭这条链接兑换一次
    const token = new URLSearchParams(offer.url.split("?")[1]).get("invite")!;
    const first = await a.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token, username: "xiaowang" },
    });
    expect(first.statusCode).toBe(200);
    const second = await a.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token, username: "someone-else" },
    });
    expect(second.statusCode).toBe(410);
    expect(second.json()).toMatchObject({
      code: "INVITE_EXPIRED",
      text: { key: "error.invite.used" },
    });
    const preview = (
      await a.inject({
        method: "GET",
        url: `/api/invites/preview?token=${encodeURIComponent(token)}`,
      })
    ).json() as { state: string };
    expect(preview.state).toBe("expired");
    const listed = (
      await a.inject({ method: "GET", url: "/api/rooms/general/invites", headers: OWNER })
    ).json() as { invites: Invite[] };
    expect(listed.invites[0]).toMatchObject({
      id: invite.id,
      uses: 1,
      sentTo: { name: "小王的 MacBook" },
    });

    // 处理掉以后卡片没了
    expect(
      (
        await b.inject({
          method: "POST",
          url: `/api/nearby/incoming/${offer.id}`,
          headers: OWNER,
          payload: { action: "accept" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        (await b.inject({ method: "GET", url: "/api/nearby/incoming", headers: OWNER })).json() as {
          offers: unknown[];
        }
      ).offers,
    ).toEqual([]);
  });

  it("组播被挡：A 点「再扫一遍」按地址问到 B；B 的名单里也出现 A（一边找到就够）；之后照常申请加入", async () => {
    const { a, b } = await pair();
    const put = (app: typeof a, payload: object) =>
      app.inject({ method: "PUT", url: "/api/nearby/settings", headers: OWNER, payload });
    await put(b, { visibility: "always", acceptKnocks: true });
    await put(a, { visibility: "always" });
    const peersOf = async (app: typeof a) =>
      (await app.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER })).json() as {
        peers: Array<{ id: string; address: string; via?: string }>;
        state: { scanning?: boolean; addresses?: string[] };
      };
    expect((await peersOf(a)).state.addresses).toEqual([`${A_ADDRESS}:8787`]);
    const scan = await a.inject({ method: "POST", url: "/api/nearby/scan", headers: OWNER });
    expect(scan.statusCode).toBe(202);
    expect(scan.json()).toEqual({ scanning: true });
    await vi.waitFor(async () => expect((await peersOf(a)).state.scanning).toBeUndefined());
    const found = (await peersOf(a)).peers;
    expect(found).toEqual([expect.objectContaining({ address: B_ADDRESS, via: "scan" })]);
    // A 开着「让附近的人看到我」，问的时候带上了自己：B 不用扫也看得到 A
    expect((await peersOf(b)).peers).toEqual([
      expect.objectContaining({ address: A_ADDRESS, port: 8787, via: "hello" }),
    ]);
    // 照常申请加入：B 收到申请
    const knocked = await a.inject({
      method: "POST",
      url: `/api/nearby/peers/${found[0]!.id}/knock`,
      headers: OWNER,
      payload: { name: "rd", wantAgents: false },
    });
    expect(knocked.statusCode).toBe(201);
    expect(await incomingKnocks(b)).toEqual([
      expect.objectContaining({ address: A_ADDRESS, name: "rd" }),
    ]);
  });

  it("扫更多网段：房主才能开、停；扫完 10 分钟内回 429；扫完的消息经 hello 转告给同事", async () => {
    const { a, b } = await pair();
    const put = (app: typeof a, payload: object) =>
      app.inject({ method: "PUT", url: "/api/nearby/settings", headers: OWNER, payload });
    await put(a, { visibility: "always" });
    await put(b, { visibility: "always" });
    const wide = (method: "POST" | "DELETE", headers: Record<string, string> = OWNER) =>
      a.inject({ method, url: "/api/nearby/wide-scan", headers });
    const stateOf = async (app: typeof a) =>
      (
        (
          await app.inject({ method: "GET", url: "/api/nearby", headers: OWNER })
        ).json() as NearbyStateResponse
      ).state;
    expect((await stateOf(a)).wideScan).toEqual({ status: "idle", ranges: ["192.168.0.0/16"] });
    expect((await wide("POST", {})).statusCode).toBe(401);
    const started = await wide("POST");
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({
      state: { wideScan: { status: "running", ranges: ["192.168.0.0/16"], total: 255 } },
    });
    // 在扫时再点只回状态见 nearby.test.ts（这里假的 hello 一下就问完了）
    await vi.waitFor(async () => expect((await stateOf(a)).wideScan?.status).toBe("done"));
    const refused = await wide("POST");
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "NEARBY_WIDE_COOLDOWN" });
    // 不在扫时点停止：照样回状态
    expect((await wide("DELETE")).json()).toMatchObject({
      state: { wideScan: { status: "done" } },
    });
    expect((await wide("DELETE", {})).statusCode).toBe(401);
    // B 扫本网段问到 A：A 的回答里带着「扫完过 192.168.0.0/16」，B 的面板上写出来
    await b.inject({ method: "POST", url: "/api/nearby/scan", headers: OWNER });
    await vi.waitFor(async () =>
      expect((await stateOf(b)).wideScan?.heard).toMatchObject({
        by: "rd 的 Mac mini",
        range: "192.168.0.0/16",
      }),
    );
  });

  it("输入对方的地址：问到就进名单；写错 400、连不上 502；房主才能用", async () => {
    const { a, b } = await pair();
    await b.inject({
      method: "PUT",
      url: "/api/nearby/settings",
      headers: OWNER,
      payload: { visibility: "always" },
    });
    const add = (address: string, headers: Record<string, string> = OWNER) =>
      a.inject({ method: "POST", url: "/api/nearby/peers", headers, payload: { address } });
    const added = await add(`${B_ADDRESS}:8787`);
    expect(added.statusCode).toBe(200);
    expect(added.json()).toMatchObject({ peer: { address: B_ADDRESS, via: "address" } });
    expect((await add("8.8.8.8")).statusCode).toBe(400);
    const unreachable = await add("192.168.1.99");
    expect(unreachable.statusCode).toBe(502);
    expect(unreachable.json()).toMatchObject({ code: "NEARBY_ADDRESS_UNREACHABLE" });
    expect((await add(B_ADDRESS, {})).statusCode).toBe(401);
    expect((await a.inject({ method: "POST", url: "/api/nearby/scan" })).statusCode).toBe(401);
    // hello 本身不登录，但只回局域网里直接来的
    const hello = await b.inject({
      method: "POST",
      url: "/api/nearby/hello",
      remoteAddress: "8.8.8.8",
      payload: {},
    });
    expect(hello.statusCode).toBe(403);
  });

  /** B 打开「让附近的人看到我」和「允许别人申请加入」，A 打开加入面板看到 B */
  async function knockable(bOptions: Partial<Parameters<typeof buildApp>[0]> = {}) {
    const pairing = await pair(bOptions);
    const { a, b, mdnsA } = pairing;
    const bState = (
      await b.inject({
        method: "PUT",
        url: "/api/nearby/settings",
        headers: OWNER,
        payload: { visibility: "always", acceptKnocks: true },
      })
    ).json() as { state: { id: string; acceptKnocks: boolean } };
    expect(bState.state.acceptKnocks).toBe(true);
    await a.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER });
    announce(mdnsA.sockets[0]!, bState.state.id, "小王的 MacBook", B_ADDRESS, "invite,knock");
    for (const [id, name] of [
      ["design", "设计组"],
      ["ops", "运维"],
    ])
      await b.inject({ method: "POST", url: "/api/rooms", headers: OWNER, payload: { id, name } });
    return { ...pairing, bId: bState.state.id };
  }

  async function knock(a: Awaited<ReturnType<typeof buildApp>>, bId: string, name = "rd") {
    const response = await a.inject({
      method: "POST",
      url: `/api/nearby/peers/${bId}/knock`,
      headers: OWNER,
      payload: { name, wantAgents: true },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { knock: NearbyOutgoingKnock }).knock;
  }

  async function incomingKnocks(b: Awaited<ReturnType<typeof buildApp>>) {
    return (
      (await b.inject({ method: "GET", url: "/api/nearby/incoming", headers: OWNER })).json() as {
        knocks: NearbyKnock[];
      }
    ).knocks;
  }

  it("A 向 B 申请加入：两边配对码一样；B 一次批两个房间，A 拿到链接，只能用申请时的名字进来，两个房间都在", async () => {
    const { a, b, bId } = await knockable();
    const sent = await knock(a, bId);
    expect(sent).toMatchObject({ peerName: "小王的 MacBook", name: "rd", status: "pending" });
    expect(sent.code).toMatch(/^\d{6}$/);

    // B 那边：卡片上配对码一样，只给房主看
    const knocks = await incomingKnocks(b);
    expect(knocks).toEqual([
      expect.objectContaining({
        fromName: "rd 的 Mac mini",
        address: A_ADDRESS,
        name: "rd",
        wantAgents: true,
        code: sent.code,
      }),
    ]);
    expect(
      (await b.inject({ method: "POST", url: `/api/nearby/knocks/${knocks[0]!.id}/approve` }))
        .statusCode,
    ).toBe(401);

    const approved = await b.inject({
      method: "POST",
      url: `/api/nearby/knocks/${knocks[0]!.id}/approve`,
      headers: OWNER,
      payload: {
        roomIds: ["general", "design"],
        expiresInMinutes: 24 * 60,
        allowAgents: true,
        showTrace: true,
      },
    });
    expect(approved.statusCode).toBe(201);
    expect((approved.json() as { invite: Invite }).invite).toMatchObject({
      roomId: "general",
      alsoRoomIds: ["design"],
      forUsername: "rd",
      maxUses: 1,
      sentTo: { name: "rd" },
    });
    expect(await incomingKnocks(b)).toEqual([]);

    // A 那边：后台长轮询拿到链接，主机是 B
    let result: NearbyOutgoingKnock | undefined;
    await vi.waitFor(async () => {
      const list = (
        await a.inject({ method: "GET", url: "/api/nearby/outgoing", headers: OWNER })
      ).json() as { knocks: NearbyOutgoingKnock[] };
      result = list.knocks[0];
      expect(result?.status).toBe("approved");
    });
    expect(result).toMatchObject({ allowAgents: true, rooms: 2 });
    expect(result!.url).toMatch(
      new RegExp(`^http://${B_ADDRESS.replaceAll(".", "\\.")}:8787/#general\\?invite=hvi_`),
    );

    // 换个名字不行；用申请时的名字进来，两个房间都有
    const token = new URLSearchParams(result!.url!.split("?")[1]).get("invite")!;
    const renamed = await b.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token, username: "boss" },
    });
    expect(renamed.statusCode).toBe(409);
    expect(renamed.json()).toMatchObject({ code: "INVITE_NAME_MISMATCH" });
    const joined = await b.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token, username: "RD" },
    });
    expect(joined.statusCode).toBe(200);
    const view = joined.json() as {
      username: string;
      rooms: Array<{ roomId: string; allowAgents: boolean }>;
    };
    expect(view.rooms.map((room) => room.roomId).sort()).toEqual(["design", "general"]);
    expect(view.rooms.every((room) => room.allowAgents)).toBe(true);
    expect(
      (
        await b.inject({
          method: "POST",
          url: "/api/invites/redeem",
          payload: { token, username: "rd" },
        })
      ).statusCode,
    ).toBe(410);
  });

  it("名字在选的某个房间里被占了：批准失败、申请还挂着，去掉那个房间再批", async () => {
    const { a, b, bId } = await knockable();
    // B 的 ops 房间里已经有个 rd
    const existing = (
      await b.inject({
        method: "POST",
        url: "/api/rooms/ops/invites",
        headers: OWNER,
        payload: { expiresInMinutes: 60, allowAgents: false },
      })
    ).json() as { token: string };
    await b.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token: existing.token, username: "rd" },
    });
    await knock(a, bId);
    const [pending] = await incomingKnocks(b);
    const payload = { roomIds: ["general", "ops"], expiresInMinutes: 60, allowAgents: false };
    const taken = await b.inject({
      method: "POST",
      url: `/api/nearby/knocks/${pending!.id}/approve`,
      headers: OWNER,
      payload,
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({
      code: "USERNAME_TAKEN",
      text: { key: "error.nearby.knock.nameTaken", params: { name: "rd", room: "运维" } },
    });
    expect(await incomingKnocks(b)).toHaveLength(1);
    const retried = await b.inject({
      method: "POST",
      url: `/api/nearby/knocks/${pending!.id}/approve`,
      headers: OWNER,
      payload: { ...payload, roomIds: ["general"] },
    });
    expect(retried.statusCode).toBe(201);
  });

  it("B 拒绝：A 看到 rejected；A 撤回还在等的申请：B 的卡片消失", async () => {
    const { a, b, bId } = await knockable();
    await knock(a, bId);
    const [first] = await incomingKnocks(b);
    expect(
      (
        await b.inject({
          method: "POST",
          url: `/api/nearby/knocks/${first!.id}/reject`,
          headers: OWNER,
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    await vi.waitFor(async () => {
      const list = (
        await a.inject({ method: "GET", url: "/api/nearby/outgoing", headers: OWNER })
      ).json() as { knocks: NearbyOutgoingKnock[] };
      expect(list.knocks[0]?.status).toBe("rejected");
    });

    const second = await knock(a, bId);
    expect(await incomingKnocks(b)).toHaveLength(1);
    expect(
      (
        await a.inject({
          method: "DELETE",
          url: `/api/nearby/outgoing/${second.id}`,
          headers: OWNER,
        })
      ).statusCode,
    ).toBe(200);
    await vi.waitFor(async () => expect(await incomingKnocks(b)).toEqual([]));
  });

  it("查结果的长轮询、按地址加一台本来就要等：不记成慢请求，不给房主报警", async () => {
    // 门槛设成 0：别的请求都会记下来
    const { a, b, bId } = await knockable({ slowOps: { requestThresholdMs: 0 } });
    slowOps.clear();
    await knock(a, bId);
    const [pending] = await incomingKnocks(b);
    // 等 A 的长轮询挂上一会儿再批准，让它确实等过
    await new Promise((resolve) => setTimeout(resolve, 300));
    await b.inject({
      method: "POST",
      url: `/api/nearby/knocks/${pending!.id}/approve`,
      headers: OWNER,
      payload: { roomIds: ["general"], expiresInMinutes: 60, allowAgents: false },
    });
    await vi.waitFor(async () => {
      const list = (
        await a.inject({ method: "GET", url: "/api/nearby/outgoing", headers: OWNER })
      ).json() as { knocks: NearbyOutgoingKnock[] };
      expect(list.knocks[0]?.status).toBe("approved");
    });
    // 按地址加一台、对方连不上：要等连接超时，也不算慢
    await a.inject({
      method: "POST",
      url: "/api/nearby/peers",
      headers: OWNER,
      payload: { address: "192.168.1.99" },
    });
    // 慢操作是进程里共用的一份（A、B 都记在这里）
    const names = slowOps.list().operations.map((operation) => operation.name);
    expect(names).toContain("POST /api/nearby/knocks");
    expect(names).not.toContain("GET /api/nearby/knocks/:id");
    expect(names).not.toContain("POST /api/nearby/peers");
  });

  it("不登录的申请接口：公网来的、带 Origin 的拒收；查结果要对的 secret；房主接口要登录", async () => {
    const { b } = await knockable();
    const body = { fromId: "a".repeat(32), fromName: "x", name: "x", wantAgents: false };
    expect(
      (
        await b.inject({
          method: "POST",
          url: "/api/nearby/knocks",
          remoteAddress: "8.8.8.8",
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await b.inject({
          method: "POST",
          url: "/api/nearby/knocks",
          remoteAddress: A_ADDRESS,
          headers: { origin: "http://evil.example" },
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    const created = await b.inject({
      method: "POST",
      url: "/api/nearby/knocks",
      remoteAddress: A_ADDRESS,
      payload: body,
    });
    expect(created.statusCode).toBe(201);
    const { knockId } = created.json() as { knockId: string };
    expect(
      (
        await b.inject({
          method: "GET",
          url: `/api/nearby/knocks/${knockId}`,
          remoteAddress: A_ADDRESS,
          headers: { "x-knock-secret": "z".repeat(43) },
        })
      ).statusCode,
    ).toBe(404);
    for (const [method, url] of [
      ["GET", "/api/nearby/outgoing"],
      ["POST", `/api/nearby/knocks/${knockId}/reject`],
      ["POST", `/api/nearby/peers/${"b".repeat(32)}/knock`],
    ] as const)
      expect((await b.inject({ method, url, payload: {} })).statusCode, url).toBe(401);
  });

  it("收到的邀请只推给房主的连接，访客收不到", async () => {
    const { a, b, mdnsA } = await pair();
    await b.listen({ host: "127.0.0.1", port: 0 });
    const port = (b.server.address() as AddressInfo).port;
    const created = (
      await b.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: OWNER,
        payload: { expiresInMinutes: 60, allowAgents: false },
      })
    ).json() as { token: string };
    const guest = (
      await b.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: created.token, username: "visitor" },
      })
    ).json() as { token: string };
    const owner = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    const visitor = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    try {
      owner.send({
        type: "participant.join",
        username: "xiaowang",
        participantType: "human",
        roomId: "general",
        token: "test-token",
      });
      visitor.send({
        type: "participant.join",
        username: "visitor",
        participantType: "human",
        roomId: "general",
        token: guest.token,
      });
      await owner.next((event) => event.type === "room.snapshot");
      await visitor.next((event) => event.type === "room.snapshot");
      const bState = (
        await b.inject({
          method: "PUT",
          url: "/api/nearby/settings",
          headers: OWNER,
          payload: { visibility: "always" },
        })
      ).json() as { state: { id: string } };
      await a.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER });
      announce(mdnsA.sockets[0]!, bState.state.id, "小王的 MacBook", B_ADDRESS);
      await a.inject({
        method: "POST",
        url: `/api/nearby/peers/${bState.state.id}/invite`,
        headers: OWNER,
        payload: {
          roomId: "general",
          expiresInMinutes: 60,
          allowAgents: false,
          showTrace: true,
        },
      });
      const pushed = await owner.next((event) => event.type === "nearby.offers");
      expect(pushed).toMatchObject({
        type: "nearby.offers",
        offers: [expect.objectContaining({ fromName: "rd 的 Mac mini" })],
      });
      expect(JSON.stringify(pushed)).not.toContain('"token"');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(visitor.events.some((event) => event.type.startsWith("nearby."))).toBe(false);
    } finally {
      owner.socket.close();
      visitor.socket.close();
    }
  });

  it("B 关着「让附近的人看到我」：A 发不过去，刚建的邀请被撤销", async () => {
    const { a, b, mdnsA } = await pair();
    await b.inject({
      method: "PUT",
      url: "/api/nearby/settings",
      headers: OWNER,
      payload: { visibility: "off" },
    });
    await a.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER });
    const peerId = "e".repeat(32);
    announce(mdnsA.sockets[0]!, peerId, "小王的 MacBook", B_ADDRESS);
    const sent = await a.inject({
      method: "POST",
      url: `/api/nearby/peers/${peerId}/invite`,
      headers: OWNER,
      payload: {
        roomId: "general",
        expiresInMinutes: 60,
        allowAgents: false,
        showTrace: true,
      },
    });
    expect(sent.statusCode).toBe(502);
    expect(sent.json()).toMatchObject({ code: "NEARBY_REFUSED" });
    const listed = (
      await a.inject({ method: "GET", url: "/api/rooms/general/invites", headers: OWNER })
    ).json() as { invites: Invite[] };
    expect(listed.invites).toEqual([expect.objectContaining({ revokedAt: expect.any(String) })]);
  });

  it("没开这个功能的 Hive（测试默认、沙箱预览）：接口都是 404", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    apps.push(app);
    expect(
      (await app.inject({ method: "GET", url: "/api/nearby", headers: OWNER })).json(),
    ).toMatchObject({
      code: "NEARBY_DISABLED",
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/nearby/offers",
          remoteAddress: A_ADDRESS,
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    const sandbox = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      sandbox: true,
      nearby: { port: 8787, listenHost: "0.0.0.0", mdns: fakeMdns().factory },
    });
    apps.push(sandbox);
    expect(
      (await sandbox.inject({ method: "GET", url: "/api/nearby/peers", headers: OWNER }))
        .statusCode,
    ).toBe(404);
  });

  it("收邀请的请求体太大：拒收", async () => {
    const { b } = await pair();
    await b.inject({
      method: "PUT",
      url: "/api/nearby/settings",
      headers: OWNER,
      payload: { visibility: "always" },
    });
    const response = await b.inject({
      method: "POST",
      url: "/api/nearby/offers",
      remoteAddress: A_ADDRESS,
      payload: {
        fromId: "a".repeat(32),
        fromName: "x",
        inviteUrl: `http://${A_ADDRESS}/#g?invite=${"y".repeat(6000)}`,
      },
    });
    expect(response.statusCode).toBe(413);
  });
});

describe("定向邀请（发给附近的人）", () => {
  function store() {
    const access = new AccessStore(new Database(":memory:"));
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const created = access.createInvite({
      roomId: "general",
      expiresAt: new Date(now + 24 * 60 * 60_000).toISOString(),
      allowAgents: false,
      showTrace: true,
      showFiles: true,
      maxUses: 1,
      redeemBefore: new Date(now + 30 * 60_000).toISOString(),
      sentTo: { id: "b".repeat(32), name: "小王的 MacBook" },
    });
    return { access, now, ...created };
  }
  const free = () => false;

  it("只能用一次：第二个人兑换回到期，链接状态变成 used", () => {
    const { access, now, token, invite } = store();
    expect(invite).toMatchObject({ maxUses: 1, uses: 0, sentTo: { name: "小王的 MacBook" } });
    expect(inviteLinkState(invite, now)).toBe("valid");
    access.redeemInvite(token, "xiaowang", now + 60_000, free);
    expect(() => access.redeemInvite(token, "laoli", now + 120_000, free)).toThrowError(
      expect.objectContaining({
        code: "INVITE_EXPIRED",
        text: expect.objectContaining({ key: "error.invite.used" }),
      }),
    );
    const after = access.getInvite(invite.id)!;
    expect(after.uses).toBe(1);
    expect(inviteLinkState(after, now + 120_000)).toBe("used");
    // 已经加入的人照常按邀请的期限
    expect(access.peekInvite(token)).toMatchObject({ uses: 1 });
  });

  it("30 分钟内没兑换就作废；已加入的人不受这个限制", () => {
    const { access, now, token, invite } = store();
    expect(() => access.redeemInvite(token, "xiaowang", now + 31 * 60_000, free)).toThrowError(
      expect.objectContaining({
        code: "INVITE_EXPIRED",
        text: expect.objectContaining({ key: "error.invite.redeemExpired" }),
      }),
    );
    expect(inviteLinkState(access.getInvite(invite.id)!, now + 31 * 60_000)).toBe("redeemExpired");
  });

  it("普通邀请不受影响：有效期内不限次数", () => {
    const access = new AccessStore(new Database(":memory:"));
    const now = Date.now();
    const { token, invite } = access.createInvite({
      roomId: "general",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
      showFiles: true,
    });
    expect(invite.maxUses).toBeUndefined();
    expect(invite.redeemBefore).toBeUndefined();
    for (const name of ["one", "two", "three"])
      access.redeemInvite(token, name, now + 60 * 60_000, free);
    expect(access.getInvite(invite.id)!.uses).toBe(3);
  });
});
