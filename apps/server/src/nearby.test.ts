import { EventEmitter } from "node:events";
import type { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Invite,
  NearbyKnock,
  NearbyKnockReceipt,
  NearbyOffer,
  NearbyOutgoingKnock,
  NearbyPeer,
} from "@superhive/protocol";
import { HiveError } from "./database.js";
import {
  NEARBY_BROWSE_IDLE_MS,
  NEARBY_HOUR_MS,
  NEARBY_KNOCK_POLL_MS,
  NEARBY_KNOCK_RESULT_MS,
  NEARBY_KNOCK_TTL_MS,
  NEARBY_REDEEM_WINDOW_MS,
  NEARBY_REQUERY_MS,
  NEARBY_RETRY_MS,
  NearbyService,
  parseNearbyInviteUrl,
  checkOfferRequest,
  decodeTxt,
  isPrivateAddress,
  nearbyTxt,
  parsePeerTxt,
  pickPeerAddress,
  type NearbyEvent,
  type NearbyHttp,
  type NearbyKnockHttp,
  type NearbyMdnsFactory,
  type NearbyPublishConfig,
  type NearbyServiceOptions,
} from "./nearby.js";

type Interfaces = ReturnType<typeof networkInterfaces>;

/** 这台：Wi-Fi 192.168.1.20/24，另有一块 Tailscale */
const INTERFACES: Interfaces = {
  en0: [
    {
      address: "192.168.1.20",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: "192.168.1.20/24",
    },
  ],
  utun4: [
    {
      address: "100.101.102.103",
      netmask: "255.192.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "100.101.102.103/10",
    },
  ],
};

const PEER_ID = "b".repeat(32);
const OTHER_ID = "c".repeat(32);
const TOKEN = `hvi_${"x".repeat(43)}`;

class FakeSocket extends EventEmitter {
  queries: Array<[string, string]> = [];
  /** 给了就让查询发不出去（Mac 没给本地网络权限时是 send EHOSTUNREACH） */
  queryError: Error | undefined;
  query(name: string, type: string, callback?: (error?: Error | null) => void) {
    this.queries.push([name, type]);
    callback?.(this.queryError);
  }
}

function fakeMdns() {
  const record = {
    published: [] as NearbyPublishConfig[],
    stopped: [] as NearbyPublishConfig[],
    sockets: [] as FakeSocket[],
    options: [] as Array<{ interface?: string }>,
    destroyed: 0,
    onError: undefined as ((error: Error) => void) | undefined,
    /** 给了就先不回调 stop：模拟告别包还在发 */
    pendingStops: undefined as Array<() => void> | undefined,
    /** 之后新开的套接字查询都发不出去（Mac 没给本地网络权限） */
    queryError: undefined as Error | undefined,
  };
  const factory: NearbyMdnsFactory = (options) => {
    const socket = new FakeSocket();
    socket.queryError = record.queryError;
    record.sockets.push(socket);
    record.options.push(options.interface ? { interface: options.interface } : {});
    record.onError = options.onError;
    return {
      publish(config) {
        record.published.push(config);
        return {
          stop(callback) {
            record.stopped.push(config);
            if (record.pendingStops) record.pendingStops.push(() => callback?.());
            else callback?.();
          },
        };
      },
      socket,
      destroy(callback) {
        record.destroyed += 1;
        callback?.();
      },
    };
  };
  return { factory, record };
}

/** 对方 Hive 的一次 mDNS 回应：PTR + SRV + TXT + A（A 里有 Tailscale 和局域网两个地址） */
function respond(
  socket: FakeSocket,
  peer: {
    id: string;
    name: string;
    caps?: string;
    addresses?: string[];
    port?: number;
    ttl?: number;
    v?: string;
  },
) {
  const fqdn = `superhive-${peer.id}._superhive._tcp.local`;
  const host = `superhive-${peer.id.slice(0, 12)}.local`;
  const addresses = peer.addresses ?? ["100.64.1.2", "192.168.1.33"];
  socket.emit(
    "response",
    {
      answers: [{ name: "_superhive._tcp.local", type: "PTR", ttl: peer.ttl ?? 28800, data: fqdn }],
      additionals: [
        { name: fqdn, type: "SRV", ttl: 120, data: { port: peer.port ?? 8787, target: host } },
        {
          name: fqdn,
          type: "TXT",
          ttl: 4500,
          data: [
            Buffer.from(`v=${peer.v ?? "1"}`),
            Buffer.from(`id=${peer.id}`),
            Buffer.from(`name=${peer.name}`),
            Buffer.from("ver=0.9.4"),
            Buffer.from(`caps=${peer.caps ?? "invite"}`),
          ],
        },
        ...addresses.map((address) => ({ name: host, type: "A", ttl: 120, data: address })),
      ],
    },
    { address: addresses[addresses.length - 1]! },
  );
}

function memoryStore(initial?: string) {
  let value = initial;
  return {
    read: () => value,
    write: (next: string) => {
      value = next;
    },
    get value() {
      return value;
    },
  };
}

describe("附近的 SuperHive：地址与 TXT", () => {
  it("TXT 只放 v / id / name / ver / caps，不放房间、成员、令牌", () => {
    const txt = nearbyTxt({
      id: "a".repeat(32),
      name: "rd 的 Mac mini",
      version: "0.9.4",
      caps: ["invite"],
    });
    expect(txt).toEqual({
      v: "1",
      id: "a".repeat(32),
      name: "rd 的 Mac mini",
      ver: "0.9.4",
      caps: "invite",
    });
    expect(Object.keys(txt).sort()).toEqual(["caps", "id", "name", "v", "ver"]);
  });

  it("解析对方的 TXT：协议版本、ID、名字不合规的不列出来", () => {
    const ok = decodeTxt([
      Buffer.from("v=1"),
      Buffer.from(`id=${PEER_ID}`),
      Buffer.from("name=小王的 MacBook"),
      Buffer.from("caps=invite,knock,UPPER"),
    ]);
    expect(parsePeerTxt(ok)).toEqual({
      id: PEER_ID,
      name: "小王的 MacBook",
      caps: ["invite", "knock"],
    });
    expect(parsePeerTxt({ ...ok, v: "2" })).toBeUndefined();
    expect(parsePeerTxt({ ...ok, id: "not-hex" })).toBeUndefined();
    expect(parsePeerTxt({ ...ok, name: "<script>" })).toBeUndefined();
    expect(parsePeerTxt({ ...ok, name: "" })).toBeUndefined();
  });

  it("私有网段：10/8、172.16/12、192.168/16、169.254/16、fc00::/7、fe80::/10；回环和公网不算", () => {
    for (const address of [
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.2",
      "169.254.3.4",
      "::ffff:192.168.1.2",
      "fd12::1",
      "fe80::1",
    ])
      expect(isPrivateAddress(address), address).toBe(true);
    for (const address of [
      "127.0.0.1",
      "::1",
      "8.8.8.8",
      "172.32.0.1",
      "100.64.1.2",
      "2001:db8::1",
    ])
      expect(isPrivateAddress(address), address).toBe(false);
  });

  it("连对方用和这台同一个网段的地址，不用 Tailscale、169.254", () => {
    expect(pickPeerAddress(["100.64.1.2", "192.168.1.33"], "100.64.1.2", INTERFACES)).toBe(
      "192.168.1.33",
    );
    expect(pickPeerAddress(["169.254.1.1", "10.0.0.9"], "10.0.0.9", INTERFACES)).toBe("10.0.0.9");
    expect(pickPeerAddress([], "192.168.1.40", INTERFACES)).toBe("192.168.1.40");
  });
});

describe("附近的 SuperHive：收邀请前的拦截", () => {
  const body = {
    fromId: PEER_ID,
    fromName: "rd 的 Mac mini",
    inviteUrl: `http://192.168.1.33:8787/#general?invite=${TOKEN}`,
  };
  const check = (overrides: Partial<Parameters<typeof checkOfferRequest>[0]> = {}) =>
    checkOfferRequest({ headers: {}, remoteAddress: "192.168.1.33", body, ...overrides });

  it("合规的：来源、链接主机都是同一个私有地址", () => {
    expect(check()).toMatchObject({
      ok: true,
      source: "192.168.1.33",
      origin: "http://192.168.1.33:8787",
      token: TOKEN,
      roomId: "general",
    });
    expect(check({ remoteAddress: "::ffff:192.168.1.33" })).toMatchObject({ ok: true });
  });

  it("不是私有网段来的（公网、回环）拒收", () => {
    expect(check({ remoteAddress: "8.8.8.8" })).toMatchObject({ ok: false, status: 403 });
    expect(check({ remoteAddress: "127.0.0.1" })).toMatchObject({ ok: false, status: 403 });
    expect(check({ remoteAddress: undefined })).toMatchObject({ ok: false, status: 403 });
  });

  it("带 Origin（浏览器里的网页）、带代理头的拒收", () => {
    expect(check({ headers: { origin: "http://evil.example" } })).toMatchObject({
      ok: false,
      status: 403,
    });
    for (const name of ["x-forwarded-for", "forwarded", "x-real-ip", "via", "x-forwarded-host"])
      expect(check({ headers: { [name]: "1.2.3.4" } }), name).toMatchObject({
        ok: false,
        status: 403,
      });
  });

  it("链接的主机不是发请求的 IP：不能替别的 Hive 发邀请", () => {
    expect(
      check({
        body: { ...body, inviteUrl: `http://192.168.1.99:8787/#general?invite=${TOKEN}` },
      }),
    ).toMatchObject({ ok: false, status: 403, code: "NEARBY_HOST_MISMATCH" });
  });

  it("链接不是 http://IP:端口/#房间?invite=hvi_… 的拒收", () => {
    for (const inviteUrl of [
      `https://192.168.1.33:8787/#general?invite=${TOKEN}`,
      `http://192.168.1.33:8787/other#general?invite=${TOKEN}`,
      `http://192.168.1.33:8787/?x=1#general?invite=${TOKEN}`,
      "http://192.168.1.33:8787/#general?invite=nope",
      `http://192.168.1.33:8787/#bad room?invite=${TOKEN}`,
      `http://user:pass@192.168.1.33:8787/#general?invite=${TOKEN}`,
    ])
      expect(check({ body: { ...body, inviteUrl } }), inviteUrl).toMatchObject({
        ok: false,
        status: 400,
      });
    expect(check({ body: { ...body, fromName: "<b>x</b>" } })).toMatchObject({ ok: false });
    expect(check({ body: { ...body, extra: 1 } })).toMatchObject({ ok: false });
  });
});

describe("NearbyService", () => {
  let now = Date.parse("2026-12-10T12:00:00.000Z");
  const services: NearbyService[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    now = Date.parse("2026-12-10T12:00:00.000Z");
  });
  afterEach(async () => {
    for (const service of services.splice(0)) await service.close();
    vi.useRealTimers();
  });

  function create(options: Partial<NearbyServiceOptions> = {}) {
    const mdns = fakeMdns();
    const store = memoryStore();
    const preview = vi.fn<NearbyHttp["previewInvite"]>(async () => ({
      status: 200,
      body: {
        roomId: "general",
        roomName: "前端组",
        expiresAt: new Date(now + 24 * 60 * 60_000).toISOString(),
        state: "valid",
        redeemBefore: new Date(now + NEARBY_REDEEM_WINDOW_MS).toISOString(),
      },
    }));
    const posted: unknown[] = [];
    const postOffer = vi.fn<NearbyHttp["postOffer"]>(async (_target, body) => {
      posted.push(body("192.168.1.20"));
      return { status: 202, body: { ok: true } };
    });
    const service = new NearbyService({
      store,
      port: 8787,
      listenHost: "0.0.0.0",
      version: "0.9.4",
      computerName: async () => "rd 的 Mac mini",
      mdns: mdns.factory,
      http: { previewInvite: preview, postOffer },
      now: () => now,
      interfaces: () => INTERFACES,
      ...options,
    });
    services.push(service);
    const events: NearbyEvent[] = [];
    service.subscribe((event) => events.push(event));
    return { service, mdns: mdns.record, store, preview, postOffer, posted, events };
  }

  const offerRequest = (
    overrides: { remoteAddress?: string; token?: string; fromId?: string } = {},
  ) => {
    const source = overrides.remoteAddress ?? "192.168.1.33";
    return {
      headers: {},
      remoteAddress: source,
      body: {
        fromId: overrides.fromId ?? PEER_ID,
        fromName: "小王的 MacBook",
        inviter: "xiaowang",
        inviteUrl: `http://${source}:8787/#general?invite=${overrides.token ?? TOKEN}`,
      },
    };
  };

  it("默认：看不到我、收邀请开着；Hive ID 生成一次就存下来，下次启动不变", async () => {
    const { service, store } = create();
    await service.start();
    const state = service.state();
    expect(state).toMatchObject({
      visibility: "off",
      acceptOffers: true,
      advertising: false,
      name: "rd 的 Mac mini",
      defaultName: "rd 的 Mac mini",
    });
    expect(state.id).toMatch(/^[0-9a-f]{32}$/);
    const again = new NearbyService({
      store,
      port: 8787,
      listenHost: "0.0.0.0",
      version: "0.9.4",
      mdns: fakeMdns().factory,
    });
    services.push(again);
    expect(again.state().id).toBe(state.id);
  });

  it("没打开公开、也没看过附近的人：mDNS 的套接字一次都不开（Mac 不会弹本地网络权限）", async () => {
    const { service, mdns } = create();
    await service.start();
    service.update({ name: "rd 的工作机", acceptOffers: false });
    expect(mdns.sockets).toHaveLength(0);
    expect(mdns.published).toHaveLength(0);
  });

  it("一直开着：广播 _superhive._tcp，改名字、关收邀请时重新广播", async () => {
    const { service, mdns } = create();
    await service.start();
    service.update({ visibility: "always" });
    expect(mdns.published).toHaveLength(1);
    const first = mdns.published[0]!;
    expect(first).toMatchObject({ type: "superhive", port: 8787 });
    expect(first.name).toBe(`superhive-${service.id}`);
    expect(first.host).toBe(`superhive-${service.id.slice(0, 12)}.local`);
    expect(first.txt).toEqual({
      v: "1",
      id: service.id,
      name: "rd 的 Mac mini",
      ver: "0.9.4",
      caps: "invite",
    });
    expect(service.state()).toMatchObject({ visibility: "always", advertising: true });

    service.update({ name: "前台的 iMac" });
    expect(mdns.stopped).toEqual([first]);
    expect(mdns.published[1]!.txt.name).toBe("前台的 iMac");
    service.update({ acceptOffers: false });
    expect(mdns.published[2]!.txt.caps).toBe("");
    service.update({ name: "" });
    expect(service.state()).toMatchObject({ name: "rd 的 Mac mini" });
    expect(service.state().customName).toBeUndefined();

    service.update({ visibility: "off" });
    expect(service.state()).toMatchObject({ visibility: "off", advertising: false });
    // 不浏览也不广播了：套接字关掉
    expect(mdns.destroyed).toBe(1);
  });

  it("关掉广播时等告别包发出去再关套接字（不然别人要等过期才看不到）；发不出去最多等 1 秒", async () => {
    const { service, mdns } = create();
    await service.start();
    service.update({ visibility: "always" });
    mdns.pendingStops = [];
    service.update({ visibility: "off" });
    expect(mdns.stopped).toHaveLength(1);
    expect(mdns.destroyed).toBe(0);
    mdns.pendingStops.shift()!();
    expect(mdns.destroyed).toBe(1);

    service.update({ visibility: "always" });
    service.update({ visibility: "off" });
    expect(mdns.destroyed).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(mdns.destroyed).toBe(2);
    // 迟到的回调不会再关一次
    mdns.pendingStops.shift()!();
    expect(mdns.destroyed).toBe(2);
  });

  it("1 小时：到点自己停止广播，开关也变回关", async () => {
    const { service, mdns, store, events } = create();
    await service.start();
    service.update({ visibility: "hour" });
    expect(service.state()).toMatchObject({
      visibility: "hour",
      visibleUntil: new Date(now + NEARBY_HOUR_MS).toISOString(),
      advertising: true,
    });
    now += NEARBY_HOUR_MS;
    vi.advanceTimersByTime(NEARBY_HOUR_MS + 100);
    expect(mdns.stopped).toHaveLength(1);
    expect(service.state()).toMatchObject({ visibility: "off", advertising: false });
    expect(JSON.parse(store.value!)).toMatchObject({ visibility: "off" });
    expect(events.at(-1)).toMatchObject({ type: "state", state: { visibility: "off" } });
  });

  it("1 小时已经过了才重启：不再广播", async () => {
    const store = memoryStore(
      JSON.stringify({
        id: "d".repeat(32),
        visibility: "hour",
        visibleUntil: new Date(now - 1_000).toISOString(),
        acceptOffers: true,
      }),
    );
    const { service, mdns } = create({ store });
    await service.start();
    expect(mdns.published).toHaveLength(0);
    expect(service.state()).toMatchObject({ id: "d".repeat(32), visibility: "off" });
  });

  it("Server 只听 127.0.0.1：开着也不广播，标明原因；收发邀请都不行", async () => {
    const { service, mdns, preview } = create({ listenHost: "127.0.0.1" });
    await service.start();
    service.update({ visibility: "always" });
    expect(mdns.published).toHaveLength(0);
    expect(service.state()).toMatchObject({ blockedReason: "loopback", advertising: false });
    expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 404 });
    expect(preview).not.toHaveBeenCalled();
    await expect(
      service.sendOffer(
        {
          peerId: PEER_ID,
          roomId: "general",
          expiresInMinutes: 60,
          allowAgents: false,
          showTrace: true,
        },
        { createInvite: vi.fn(), revokeInvite: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "NEARBY_LOOPBACK" });
  });

  it("只听某块网卡时只在那块网卡上收发组播", async () => {
    const { service, mdns } = create({ listenHost: "192.168.1.20" });
    await service.start();
    service.update({ visibility: "always" });
    expect(mdns.options).toEqual([{ interface: "192.168.1.20" }]);
  });

  it("mDNS 出错（端口被占、没有权限）：不崩，状态里写明", async () => {
    const { service, mdns } = create();
    await service.start();
    service.update({ visibility: "always" });
    mdns.onError?.(new Error("bind EADDRINUSE 0.0.0.0:5353"));
    expect(service.state()).toMatchObject({
      blockedReason: "error",
      advertising: false,
      error: "bind EADDRINUSE 0.0.0.0:5353",
    });
    // 重新打开时再试一次
    service.update({ visibility: "always" });
    expect(service.state().blockedReason).toBeUndefined();
    expect(mdns.published).toHaveLength(2);
  });

  it("开始广播时发一次查询当探针：没有本地网络权限的话设置页写明出错，不写「附近的人能看到」", async () => {
    const { service, mdns } = create();
    await service.start();
    service.update({ visibility: "always" });
    // 探针的回应不收：没打开面板不该有名单
    expect(mdns.sockets[0]!.queries).toEqual([["_superhive._tcp.local", "PTR"]]);
    respond(mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook" });
    expect(service.browse().peers).toEqual([]);
    service.update({ visibility: "off" });

    const denied = create();
    await denied.service.start();
    denied.mdns.queryError = new Error("send EHOSTUNREACH 224.0.0.251:5353");
    denied.service.update({ visibility: "always" });
    expect(denied.service.state()).toMatchObject({
      blockedReason: "error",
      advertising: false,
      error: "send EHOSTUNREACH 224.0.0.251:5353",
    });
  });

  it("mDNS 出错后过一会儿自己再试（换网络、刚睡醒发不出去），不用房主再开一遍", async () => {
    const { service, mdns, events } = create();
    await service.start();
    service.update({ visibility: "always" });
    mdns.onError?.(new Error("send EHOSTUNREACH 224.0.0.251:5353"));
    mdns.onError?.(new Error("send EHOSTUNREACH 224.0.0.251:5353"));
    expect(service.state().blockedReason).toBe("error");
    vi.advanceTimersByTime(NEARBY_RETRY_MS - 1);
    expect(mdns.published).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(mdns.published).toHaveLength(2);
    expect(service.state()).toMatchObject({ advertising: true });
    expect(service.state().blockedReason).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "state", state: { advertising: true } });
    // 关掉以后不再试
    mdns.onError?.(new Error("send EHOSTUNREACH 224.0.0.251:5353"));
    await service.close();
    vi.advanceTimersByTime(NEARBY_RETRY_MS);
    expect(mdns.published).toHaveLength(2);
  });

  describe("浏览", () => {
    it("打开面板才开始找：问一次 PTR，列出对方（同网段地址），不列自己", async () => {
      const { service, mdns, events } = create();
      await service.start();
      expect(service.browse()).toEqual({ peers: [], browsing: true });
      const socket = mdns.sockets[0]!;
      expect(socket.queries).toEqual([["_superhive._tcp.local", "PTR"]]);
      respond(socket, { id: PEER_ID, name: "小王的 MacBook" });
      respond(socket, { id: service.id, name: "我自己" });
      const peers = service.browse().peers;
      expect(peers).toEqual([
        {
          id: PEER_ID,
          name: "小王的 MacBook",
          version: "0.9.4",
          caps: ["invite"],
          address: "192.168.1.33",
          port: 8787,
          lastSeen: new Date(now).toISOString(),
        },
      ] satisfies NearbyPeer[]);
      expect(events.filter((event) => event.type === "peers")).toHaveLength(1);
    });

    it("协议版本不认识的不列出来", async () => {
      const { service, mdns } = create();
      service.browse();
      respond(mdns.sockets[0]!, { id: PEER_ID, name: "未来的版本", v: "2" });
      expect(service.peers()).toEqual([]);
    });

    it("对方告别（TTL 0）马上去掉；不告而别的过一阵子去掉", async () => {
      const { service, mdns } = create({ requeryMs: 10_000, staleMs: 25_000 });
      service.browse();
      const socket = mdns.sockets[0]!;
      respond(socket, { id: PEER_ID, name: "小王的 MacBook" });
      respond(socket, { id: OTHER_ID, name: "老李的 PC", addresses: ["192.168.1.50"] });
      expect(service.peers().map((peer) => peer.name)).toEqual(["小王的 MacBook", "老李的 PC"]);
      respond(socket, { id: PEER_ID, name: "小王的 MacBook", ttl: 0 });
      expect(service.peers().map((peer) => peer.name)).toEqual(["老李的 PC"]);
      // 老李不再回应：每 10 秒再问一次，25 秒没回应就去掉
      now += 30_000;
      vi.advanceTimersByTime(30_000);
      expect(socket.queries.length).toBeGreaterThan(1);
      expect(service.peers()).toEqual([]);
    });

    it("只听 127.0.0.1：打开面板也不找、不开套接字（别的电脑本来就连不上）", async () => {
      const { service, mdns } = create({ listenHost: "127.0.0.1" });
      await service.start();
      expect(service.browse()).toEqual({ peers: [], browsing: false });
      expect(mdns.sockets).toHaveLength(0);
    });

    it("mDNS 出错后：面板再怎么轮询也不新开套接字，等 1 分钟自己重试以后才再找", async () => {
      const { service, mdns } = create();
      await service.start();
      service.browse();
      expect(mdns.sockets).toHaveLength(1);
      mdns.onError?.(new Error("send EHOSTUNREACH 224.0.0.251:5353"));
      for (let index = 0; index < 5; index += 1)
        expect(service.browse()).toEqual({ peers: [], browsing: false });
      expect(mdns.sockets).toHaveLength(1);
      expect(service.state()).toMatchObject({ blockedReason: "error" });
      vi.advanceTimersByTime(NEARBY_RETRY_MS);
      expect(service.browse()).toEqual({ peers: [], browsing: true });
      expect(mdns.sockets).toHaveLength(2);
    });

    it("查询发不出去（Mac 没给本地网络权限）：算 mDNS 出错，状态里写明原因，1 分钟后再试", async () => {
      const { service, mdns, events } = create();
      await service.start();
      const fail = new Error("send EHOSTUNREACH 224.0.0.251:5353");
      service.browse();
      mdns.sockets[0]!.queryError = fail;
      // 第一次查询已经发出去了；下一轮重查时发不出去
      vi.advanceTimersByTime(NEARBY_REQUERY_MS);
      expect(service.state()).toMatchObject({
        blockedReason: "error",
        error: "send EHOSTUNREACH 224.0.0.251:5353",
      });
      expect(events.at(-1)).toMatchObject({ type: "state", state: { blockedReason: "error" } });
      expect(service.browse()).toEqual({ peers: [], browsing: false });
      expect(mdns.destroyed).toBe(1);
      // 权限给了：1 分钟后面板还开着，不等它下一次轮询就新开套接字接着找
      vi.advanceTimersByTime(NEARBY_RETRY_MS);
      expect(mdns.sockets).toHaveLength(2);
      expect(mdns.sockets[1]!.queries).toEqual([["_superhive._tcp.local", "PTR"]]);
      expect(service.state().blockedReason).toBeUndefined();
      expect(service.browse()).toEqual({ peers: [], browsing: true });
    });

    it("第一次查询就发不出去：不留重查的定时器；一直没权限就每分钟试一次，面板开着时一直写着出错", async () => {
      const { service, mdns } = create();
      await service.start();
      mdns.queryError = new Error("send EHOSTUNREACH 224.0.0.251:5353");
      expect(service.browse()).toEqual({ peers: [], browsing: false });
      expect(service.state()).toMatchObject({ blockedReason: "error" });
      // 只剩「1 分钟后再试」一个定时器，没有漏下的重查
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(NEARBY_REQUERY_MS * 3);
      expect(mdns.sockets).toHaveLength(1);
      expect(mdns.sockets[0]!.queries).toHaveLength(1);
      // 面板照常每 45 秒要一次名单；1 分钟后再试又发不出去，状态一直是出错
      for (let elapsed = 0; elapsed < 5 * 60_000; elapsed += 45_000) {
        service.browse();
        expect(service.state().blockedReason).toBe("error");
        vi.advanceTimersByTime(45_000);
      }
      expect(mdns.sockets.length).toBeGreaterThanOrEqual(5);
    });

    it("面板早就关了：mDNS 出错 1 分钟后只清掉出错，不自己开始找", async () => {
      const { service, mdns } = create();
      await service.start();
      const pass = (ms: number) => {
        now += ms;
        vi.advanceTimersByTime(ms);
      };
      service.browse();
      // 面板关了（不再要名单），快到空闲时限的时候套接字出错
      pass(NEARBY_BROWSE_IDLE_MS - 1_000);
      mdns.onError?.(new Error("send EHOSTUNREACH 224.0.0.251:5353"));
      pass(NEARBY_RETRY_MS);
      expect(service.state().blockedReason).toBeUndefined();
      expect(mdns.sockets).toHaveLength(1);
      // 面板再打开照常找
      expect(service.browse()).toEqual({ peers: [], browsing: true });
      expect(mdns.sockets).toHaveLength(2);
    });

    it("最后一次调用后约 2 分钟停止浏览，套接字也关掉", async () => {
      const { service, mdns } = create();
      service.browse();
      respond(mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook" });
      vi.advanceTimersByTime(NEARBY_BROWSE_IDLE_MS - 1_000);
      service.browse();
      vi.advanceTimersByTime(NEARBY_BROWSE_IDLE_MS - 1_000);
      expect(mdns.destroyed).toBe(0);
      vi.advanceTimersByTime(2_000);
      expect(mdns.destroyed).toBe(1);
      expect(service.peers()).toEqual([]);
    });

    it("同一个名字换了 Hive ID：标出来", async () => {
      const { service, mdns } = create();
      service.browse();
      const socket = mdns.sockets[0]!;
      respond(socket, { id: PEER_ID, name: "小王的 MacBook" });
      respond(socket, { id: PEER_ID, name: "小王的 MacBook", ttl: 0 });
      respond(socket, { id: OTHER_ID, name: "小王的 MacBook", addresses: ["192.168.1.66"] });
      expect(service.peers()).toEqual([expect.objectContaining({ id: OTHER_ID, changedId: true })]);
    });
  });

  describe("发邀请", () => {
    const actions = () => {
      const invite = { id: "11111111-1111-4111-8111-111111111111" } as Invite;
      return {
        createInvite: vi.fn(() => ({ invite, token: TOKEN })),
        revokeInvite: vi.fn(),
      };
    };
    const request = {
      peerId: PEER_ID,
      roomId: "general",
      expiresInMinutes: 24 * 60,
      allowAgents: false,
      showTrace: true,
      inviter: "rd-mini",
    };

    it("建只能用一次、30 分钟内兑换的邀请，链接的主机用这次连对方时本机的地址", async () => {
      const { service, mdns, postOffer, posted } = create();
      await service.start();
      service.browse();
      respond(mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook" });
      const handlers = actions();
      await service.sendOffer(request, handlers);
      expect(handlers.createInvite).toHaveBeenCalledWith({
        roomId: "general",
        expiresInMinutes: 24 * 60,
        allowAgents: false,
        showTrace: true,
        maxUses: 1,
        redeemBefore: new Date(now + NEARBY_REDEEM_WINDOW_MS).toISOString(),
        sentTo: { id: PEER_ID, name: "小王的 MacBook" },
      });
      expect(postOffer.mock.calls[0]![0]).toEqual({ address: "192.168.1.33", port: 8787 });
      expect(posted[0]).toEqual({
        fromId: service.id,
        fromName: "rd 的 Mac mini",
        inviter: "rd-mini",
        inviteUrl: `http://192.168.1.20:8787/#general?invite=${TOKEN}`,
      });
      expect(handlers.revokeInvite).not.toHaveBeenCalled();
    });

    it("对方不在了、不收邀请：不建邀请", async () => {
      const { service, mdns } = create();
      service.browse();
      const handlers = actions();
      await expect(service.sendOffer(request, handlers)).rejects.toMatchObject({
        code: "NEARBY_PEER_GONE",
      });
      respond(mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook", caps: "" });
      await expect(service.sendOffer(request, handlers)).rejects.toMatchObject({
        code: "NEARBY_PEER_NO_INVITES",
      });
      expect(handlers.createInvite).not.toHaveBeenCalled();
    });

    it("送不到、对方不收：撤销刚建的邀请", async () => {
      const unreachable = create({
        http: {
          previewInvite: vi.fn(),
          postOffer: vi.fn(async () => {
            throw new Error("connect ECONNREFUSED");
          }),
        },
      });
      unreachable.service.browse();
      respond(unreachable.mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook" });
      const first = actions();
      await expect(unreachable.service.sendOffer(request, first)).rejects.toMatchObject({
        code: "NEARBY_UNREACHABLE",
      });
      expect(first.revokeInvite).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");

      const refused = create({
        http: { previewInvite: vi.fn(), postOffer: vi.fn(async () => ({ status: 404, body: {} })) },
      });
      refused.service.browse();
      respond(refused.mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook" });
      const second = actions();
      const error = await refused.service.sendOffer(request, second).catch((reason) => reason);
      expect(error).toBeInstanceOf(HiveError);
      expect(error).toMatchObject({ code: "NEARBY_REFUSED" });
      expect(second.revokeInvite).toHaveBeenCalled();
    });
  });

  describe("收邀请", () => {
    async function visible(options: Partial<NearbyServiceOptions> = {}) {
      const created = create(options);
      await created.service.start();
      created.service.update({ visibility: "always" });
      return created;
    }

    it("没开「让附近的人看到我」或「收邀请」时 404，和接口不存在一样", async () => {
      const { service, preview } = create();
      await service.start();
      expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 404 });
      service.update({ visibility: "always", acceptOffers: false });
      expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 404 });
      expect(preview).not.toHaveBeenCalled();
    });

    it("回头去对方 Hive 核对，房间名、期限以查到的为准，只放内存，推给房主", async () => {
      const { service, preview, events } = await visible();
      const result = await service.receiveOffer(offerRequest());
      expect(result).toEqual({ status: 202, body: { ok: true } });
      expect(preview).toHaveBeenCalledWith("http://192.168.1.33:8787", TOKEN);
      const offers = service.listOffers();
      expect(offers).toEqual([
        {
          id: expect.any(String),
          fromId: PEER_ID,
          fromName: "小王的 MacBook",
          inviter: "xiaowang",
          address: "192.168.1.33",
          roomId: "general",
          roomName: "前端组",
          expiresAt: new Date(now + 24 * 60 * 60_000).toISOString(),
          dismissAt: new Date(now + NEARBY_REDEEM_WINDOW_MS).toISOString(),
          receivedAt: new Date(now).toISOString(),
          url: `http://192.168.1.33:8787/#general?invite=${TOKEN}`,
        },
      ] satisfies NearbyOffer[]);
      expect(JSON.stringify(offers)).not.toContain('"token"');
      expect(events.at(-1)).toEqual({ type: "offers", offers });
      // 同一条再来一次不重复
      expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 202 });
      expect(service.listOffers()).toHaveLength(1);
    });

    it("回查失败（邀请不对、对方连不上、房间对不上）：422，不弹卡片", async () => {
      for (const previewInvite of [
        async () => ({
          status: 200,
          body: { roomId: "general", state: "expired", expiresAt: null },
        }),
        async () => ({ status: 404, body: {} }),
        async () => ({ status: 200, body: { roomId: "other", state: "valid", expiresAt: null } }),
        async () => {
          throw new Error("timeout");
        },
      ]) {
        const { service } = await visible({ http: { previewInvite, postOffer: vi.fn() } });
        expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 422 });
        expect(service.listOffers()).toEqual([]);
      }
    });

    it("拦截在回查之前：来源、Origin、代理头、主机不一致都不去回查", async () => {
      const { service, preview } = await visible();
      expect(
        await service.receiveOffer({ ...offerRequest(), remoteAddress: "8.8.8.8" }),
      ).toMatchObject({
        status: 403,
      });
      expect(
        await service.receiveOffer({ ...offerRequest(), headers: { origin: "http://x" } }),
      ).toMatchObject({ status: 403 });
      expect(
        await service.receiveOffer({
          ...offerRequest(),
          headers: { "x-forwarded-for": "1.1.1.1" },
        }),
      ).toMatchObject({ status: 403 });
      expect(
        await service.receiveOffer({ ...offerRequest(), remoteAddress: "192.168.1.34" }),
      ).toMatchObject({ status: 403, body: { code: "NEARBY_HOST_MISMATCH" } });
      expect(preview).not.toHaveBeenCalled();
    });

    it("限次数：同一个 IP 10 分钟最多 5 次，同时挂着最多 3 条", async () => {
      const { service, preview } = await visible();
      const token = (index: number) => `hvi_${String(index).repeat(30)}`;
      for (let index = 1; index <= 3; index += 1)
        expect(await service.receiveOffer(offerRequest({ token: token(index) }))).toMatchObject({
          status: 202,
        });
      expect(await service.receiveOffer(offerRequest({ token: token(4) }))).toMatchObject({
        status: 429,
      });
      // 处理掉两条以后还能再收，但 10 分钟里一共只给 5 次
      for (const offer of service.listOffers().slice(0, 2))
        service.resolveOffer(offer.id, "dismiss");
      expect(await service.receiveOffer(offerRequest({ token: token(5) }))).toMatchObject({
        status: 202,
      });
      expect(await service.receiveOffer(offerRequest({ token: token(6) }))).toMatchObject({
        status: 202,
      });
      service.resolveOffer(service.listOffers()[0]!.id, "dismiss");
      expect(await service.receiveOffer(offerRequest({ token: token(7) }))).toMatchObject({
        status: 429,
      });
      expect(preview).toHaveBeenCalledTimes(5);
      // 别的 IP 不受影响
      expect(
        await service.receiveOffer(
          offerRequest({ remoteAddress: "192.168.1.50", token: token(8) }),
        ),
      ).toMatchObject({ status: 202 });
    });

    it("邀请快作废时卡片自己消失", async () => {
      const { service } = await visible();
      await service.receiveOffer(offerRequest());
      expect(service.listOffers()).toHaveLength(1);
      vi.advanceTimersByTime(NEARBY_REDEEM_WINDOW_MS + 1);
      expect(service.listOffers()).toEqual([]);
    });

    it("不再接收这台的邀请：存下来，之后它发来的一律 404", async () => {
      const { service, store, preview } = await visible();
      await service.receiveOffer(offerRequest());
      const [offer] = service.listOffers();
      service.resolveOffer(offer!.id, "block");
      expect(service.listOffers()).toEqual([]);
      expect(service.state().blocked).toEqual([
        {
          id: PEER_ID,
          name: "小王的 MacBook",
          address: "192.168.1.33",
          at: new Date(now).toISOString(),
        },
      ]);
      expect(JSON.parse(store.value!).blocked).toHaveLength(1);
      expect(
        await service.receiveOffer(offerRequest({ token: `hvi_${"z".repeat(40)}` })),
      ).toMatchObject({ status: 404 });
      // 换个 IP 但 ID 一样也挡住
      expect(
        await service.receiveOffer(
          offerRequest({ remoteAddress: "192.168.1.77", token: `hvi_${"y".repeat(40)}` }),
        ),
      ).toMatchObject({ status: 404 });
      expect(preview).toHaveBeenCalledTimes(1);
      service.update({ unblockAll: true });
      expect(service.state().blocked).toEqual([]);
    });

    it("加入、忽略过的同一条链接再推过来：照样回 202（对方看不出差别），但不再弹卡片；过了 redeemBefore 才忘掉", async () => {
      const { service, preview, events } = await visible();
      await service.receiveOffer(offerRequest());
      service.resolveOffer(service.listOffers()[0]!.id, "dismiss");
      const pushed = events.length;
      expect(await service.receiveOffer(offerRequest())).toEqual({
        status: 202,
        body: { ok: true },
      });
      expect(service.listOffers()).toEqual([]);
      expect(events).toHaveLength(pushed);
      expect(preview).toHaveBeenCalledTimes(1);

      const accepted = `hvi_${"q".repeat(40)}`;
      await service.receiveOffer(offerRequest({ token: accepted }));
      service.resolveOffer(service.listOffers()[0]!.id, "accept");
      expect(await service.receiveOffer(offerRequest({ token: accepted }))).toEqual({
        status: 202,
        body: { ok: true },
      });
      expect(service.listOffers()).toEqual([]);
      expect(preview).toHaveBeenCalledTimes(2);

      // 过了 redeemBefore 链接本来也用不了：忘掉，再来就照常回查（查到作废，422）
      now += NEARBY_REDEEM_WINDOW_MS + 1;
      preview.mockResolvedValueOnce({
        status: 200,
        body: { roomId: "general", state: "expired", expiresAt: null },
      });
      expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 422 });
      expect(preview).toHaveBeenCalledTimes(3);
    });

    it("同一条链接两次请求都在回查时，第一条弹出来又被忽略：第二条回查完也不弹", async () => {
      const { service, preview } = await visible();
      const pending: Array<() => void> = [];
      const valid = () => ({
        status: 200,
        body: {
          roomId: "general",
          state: "valid",
          expiresAt: null,
          redeemBefore: new Date(now + NEARBY_REDEEM_WINDOW_MS).toISOString(),
        },
      });
      preview.mockImplementation(
        () => new Promise((resolve) => pending.push(() => resolve(valid()))),
      );
      const first = service.receiveOffer(offerRequest());
      const second = service.receiveOffer(offerRequest());
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[0]!();
      expect(await first).toMatchObject({ status: 202 });
      service.resolveOffer(service.listOffers()[0]!.id, "dismiss");
      pending[1]!();
      expect(await second).toEqual({ status: 202, body: { ok: true } });
      expect(service.listOffers()).toEqual([]);
    });

    it("处理过的再处理一次：报找不到", async () => {
      const { service } = await visible();
      await service.receiveOffer(offerRequest());
      const [offer] = service.listOffers();
      service.resolveOffer(offer!.id, "accept");
      expect(() => service.resolveOffer(offer!.id, "dismiss")).toThrowError(HiveError);
    });
  });

  describe("申请加入：房主这边", () => {
    const SECRET_HEADERS = {};
    async function accepting(options: Partial<NearbyServiceOptions> = {}) {
      const created = create(options);
      await created.service.start();
      created.service.update({ visibility: "always", acceptKnocks: true });
      return created;
    }
    const knockRequest = (
      overrides: {
        remoteAddress?: string;
        fromId?: string;
        name?: string;
        headers?: Record<string, string>;
      } = {},
    ) => ({
      headers: overrides.headers ?? SECRET_HEADERS,
      remoteAddress: overrides.remoteAddress ?? "192.168.1.33",
      localAddress: "192.168.1.20",
      body: {
        fromId: overrides.fromId ?? PEER_ID,
        fromName: "小王的 MacBook",
        name: overrides.name ?? "xiaowang",
        wantAgents: true,
      },
    });
    const receipt = (result: { status: number; body: Record<string, unknown> }) =>
      result.body as NearbyKnockReceipt;
    const lookup = (id: string, secret: string, remoteAddress = "192.168.1.33") => ({
      headers: {},
      remoteAddress,
      id,
      secret,
    });
    const actions = () => {
      const invite = { id: "22222222-2222-4222-8222-222222222222" } as Invite;
      return {
        createInvite: vi.fn(() => ({ invite, token: TOKEN })),
        revokeInvite: vi.fn(),
      };
    };
    const approval = {
      roomIds: ["general", "design", "general"],
      expiresInMinutes: 24 * 60,
      allowAgents: true,
      showTrace: true,
    };

    it("默认不收申请；打开后广播的 caps 带上 knock", async () => {
      const { service, mdns } = create();
      await service.start();
      expect(service.state().acceptKnocks).toBe(false);
      service.update({ visibility: "always" });
      expect(mdns.published.at(-1)!.txt.caps).toBe("invite");
      expect(service.receiveKnock(knockRequest())).toMatchObject({ status: 404 });
      service.update({ acceptKnocks: true });
      expect(mdns.published.at(-1)!.txt.caps).toBe("invite,knock");
      expect(service.state().acceptKnocks).toBe(true);
      service.update({ acceptOffers: false });
      expect(mdns.published.at(-1)!.txt.caps).toBe("knock");
    });

    it("收下申请：回配对码和 secret，卡片上有同样的配对码、没有 secret，只推给房主", async () => {
      const { service, events } = await accepting();
      const result = service.receiveKnock(knockRequest());
      expect(result.status).toBe(201);
      const { knockId, secret, code, expiresAt } = receipt(result);
      expect(code).toMatch(/^\d{6}$/);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(expiresAt).toBe(new Date(now + NEARBY_KNOCK_TTL_MS).toISOString());
      const knocks = service.listKnocks();
      expect(knocks).toEqual([
        {
          id: knockId,
          fromId: PEER_ID,
          fromName: "小王的 MacBook",
          address: "192.168.1.33",
          name: "xiaowang",
          wantAgents: true,
          code,
          receivedAt: new Date(now).toISOString(),
          expiresAt,
        },
      ] satisfies NearbyKnock[]);
      expect(JSON.stringify(knocks)).not.toContain(secret);
      expect(events.at(-1)).toEqual({ type: "knocks", knocks });
    });

    it("拦截和收邀请一样：公网、带 Origin、带代理头的拒收；名字不合规、发给自己的 400", async () => {
      const { service } = await accepting();
      expect(service.receiveKnock(knockRequest({ remoteAddress: "8.8.8.8" }))).toMatchObject({
        status: 403,
      });
      expect(
        service.receiveKnock(knockRequest({ headers: { origin: "http://evil.example" } })),
      ).toMatchObject({ status: 403 });
      expect(
        service.receiveKnock(knockRequest({ headers: { "x-forwarded-for": "1.2.3.4" } })),
      ).toMatchObject({ status: 403 });
      expect(service.receiveKnock(knockRequest({ name: "<b>x</b>" }))).toMatchObject({
        status: 400,
      });
      expect(service.receiveKnock(knockRequest({ fromId: service.id }))).toMatchObject({
        status: 400,
      });
      expect(service.listKnocks()).toEqual([]);
    });

    it("同一个 IP 同时只挂一条：同一台重新申请换掉原来那条，别的 Hive 要等；10 分钟最多 5 条", async () => {
      const { service } = await accepting();
      const first = receipt(service.receiveKnock(knockRequest()));
      const second = receipt(service.receiveKnock(knockRequest({ name: "wang" })));
      expect(service.listKnocks().map((knock) => knock.id)).toEqual([second.knockId]);
      // 原来那条的长轮询拿到作废
      expect(await service.pollKnock(lookup(first.knockId, first.secret))).toEqual({
        status: 200,
        body: { status: "expired" },
      });
      expect(service.receiveKnock(knockRequest({ fromId: OTHER_ID }))).toMatchObject({
        status: 429,
      });
      for (let index = 0; index < 3; index += 1) service.receiveKnock(knockRequest());
      expect(service.receiveKnock(knockRequest())).toMatchObject({ status: 429 });
    });

    it("整个 Hive 同时最多挂 10 条", async () => {
      const { service } = await accepting();
      for (let index = 0; index < 10; index += 1) {
        const id = index.toString(16).padStart(32, "d");
        expect(
          service.receiveKnock(
            knockRequest({ remoteAddress: `192.168.1.${100 + index}`, fromId: id }),
          ),
        ).toMatchObject({ status: 201 });
      }
      expect(service.receiveKnock(knockRequest({ remoteAddress: "192.168.1.200" }))).toMatchObject({
        status: 429,
      });
    });

    it("查结果要同一个 IP、带对 secret；没处理时挂 20 秒回 pending", async () => {
      const { service } = await accepting();
      const { knockId, secret } = receipt(service.receiveKnock(knockRequest()));
      expect(await service.pollKnock(lookup(knockId, "x".repeat(43)))).toMatchObject({
        status: 404,
      });
      expect(await service.pollKnock(lookup(knockId, secret, "192.168.1.77"))).toMatchObject({
        status: 404,
      });
      const waiting = service.pollKnock(lookup(knockId, secret));
      await vi.advanceTimersByTimeAsync(NEARBY_KNOCK_POLL_MS);
      expect(await waiting).toEqual({ status: 200, body: { status: "pending" } });
    });

    it("批准：建只能用一次、只能用申请时的名字的邀请，链接主机是对方连过来的地址；等着的长轮询马上拿到，2 分钟内能再取", async () => {
      const { service, events } = await accepting();
      const { knockId, secret } = receipt(service.receiveKnock(knockRequest()));
      const waiting = service.pollKnock(lookup(knockId, secret));
      const handlers = actions();
      const result = service.approveKnock(knockId, approval, handlers);
      expect(result.invite.id).toBe("22222222-2222-4222-8222-222222222222");
      expect(handlers.createInvite).toHaveBeenCalledWith({
        roomId: "general",
        alsoRoomIds: ["design"],
        expiresInMinutes: 24 * 60,
        allowAgents: true,
        showTrace: true,
        maxUses: 1,
        redeemBefore: new Date(now + NEARBY_REDEEM_WINDOW_MS).toISOString(),
        sentTo: { id: PEER_ID, name: "小王的 MacBook" },
        forUsername: "xiaowang",
      });
      expect(service.listKnocks()).toEqual([]);
      expect(events.at(-1)).toEqual({ type: "knocks", knocks: [] });
      expect(await waiting).toEqual({
        status: 200,
        body: {
          status: "approved",
          inviteUrl: `http://192.168.1.20:8787/#general?invite=${TOKEN}`,
          allowAgents: true,
          rooms: 2,
        },
      });
      // 回包在路上丢了：2 分钟内带对 secret 再问还拿得到，到点才删
      expect(await service.pollKnock(lookup(knockId, secret))).toMatchObject({
        status: 200,
        body: {
          status: "approved",
          inviteUrl: `http://192.168.1.20:8787/#general?invite=${TOKEN}`,
        },
      });
      expect(await service.pollKnock(lookup(knockId, "x".repeat(43)))).toMatchObject({
        status: 404,
      });
      expect(() => service.approveKnock(knockId, approval, handlers)).toThrowError(HiveError);
      await vi.advanceTimersByTimeAsync(NEARBY_KNOCK_RESULT_MS);
      expect(await service.pollKnock(lookup(knockId, secret))).toMatchObject({ status: 404 });
      // 取到过：不撤销
      expect(handlers.revokeInvite).not.toHaveBeenCalled();
    });

    it("一条申请同时最多挂 3 个长轮询，多的直接回 pending", async () => {
      const { service } = await accepting();
      const { knockId, secret } = receipt(service.receiveKnock(knockRequest()));
      const waiting = [0, 1, 2].map(() => service.pollKnock(lookup(knockId, secret)));
      expect(await service.pollKnock(lookup(knockId, secret))).toEqual({
        status: 200,
        body: { status: "pending" },
      });
      service.rejectKnock(knockId);
      for (const result of await Promise.all(waiting))
        expect(result).toEqual({ status: 200, body: { status: "rejected" } });
    });

    it("批准了却一直没人来取：2 分钟后撤销那条邀请", async () => {
      const { service } = await accepting();
      const { knockId, secret } = receipt(service.receiveKnock(knockRequest()));
      const handlers = actions();
      service.approveKnock(knockId, approval, handlers);
      await vi.advanceTimersByTimeAsync(NEARBY_KNOCK_RESULT_MS);
      expect(handlers.revokeInvite).toHaveBeenCalledWith("22222222-2222-4222-8222-222222222222");
      expect(await service.pollKnock(lookup(knockId, secret))).toMatchObject({ status: 404 });
    });

    it("房间没选好、名字被占（createInvite 抛错）：申请还挂着，可以改了再批", async () => {
      const { service } = await accepting();
      const { knockId } = receipt(service.receiveKnock(knockRequest()));
      const handlers = actions();
      handlers.createInvite.mockImplementationOnce(() => {
        throw new HiveError("USERNAME_TAKEN", { key: "error.request.invalid" } as never);
      });
      expect(() => service.approveKnock(knockId, approval, handlers)).toThrowError(HiveError);
      expect(service.listKnocks()).toHaveLength(1);
      service.approveKnock(knockId, { ...approval, roomIds: ["general"] }, handlers);
      expect(service.listKnocks()).toEqual([]);
    });

    it("拒绝：长轮询拿到 rejected；不再接收这台：之后它的申请、邀请一律 404", async () => {
      const { service, preview } = await accepting();
      const { knockId, secret } = receipt(service.receiveKnock(knockRequest()));
      service.rejectKnock(knockId);
      expect(await service.pollKnock(lookup(knockId, secret))).toEqual({
        status: 200,
        body: { status: "rejected" },
      });
      const again = receipt(service.receiveKnock(knockRequest()));
      service.rejectKnock(again.knockId, true);
      expect(service.state().blocked).toMatchObject([{ id: PEER_ID, address: "192.168.1.33" }]);
      expect(service.receiveKnock(knockRequest())).toMatchObject({ status: 404 });
      expect(await service.receiveOffer(offerRequest())).toMatchObject({ status: 404 });
      expect(preview).not.toHaveBeenCalled();
    });

    it("申请人撤回：卡片消失；5 分钟没人处理：作废，卡片消失，长轮询拿到 expired", async () => {
      const { service } = await accepting();
      const first = receipt(service.receiveKnock(knockRequest()));
      expect(service.withdrawKnock(lookup(first.knockId, "y".repeat(43)))).toMatchObject({
        status: 404,
      });
      expect(service.withdrawKnock(lookup(first.knockId, first.secret))).toMatchObject({
        status: 200,
      });
      expect(service.listKnocks()).toEqual([]);

      const second = receipt(service.receiveKnock(knockRequest({ remoteAddress: "192.168.1.34" })));
      await vi.advanceTimersByTimeAsync(NEARBY_KNOCK_TTL_MS);
      expect(service.listKnocks()).toEqual([]);
      expect(
        await service.pollKnock(lookup(second.knockId, second.secret, "192.168.1.34")),
      ).toEqual({ status: 200, body: { status: "expired" } });
    });

    it("关掉以后：挂着的长轮询马上回来", async () => {
      const { service } = await accepting();
      const { knockId, secret } = receipt(service.receiveKnock(knockRequest()));
      const waiting = service.pollKnock(lookup(knockId, secret));
      await service.close();
      expect(await waiting).toMatchObject({ status: 404 });
    });
  });

  describe("申请加入：申请人这边", () => {
    const RECEIPT: NearbyKnockReceipt = {
      knockId: "33333333-3333-4333-8333-333333333333",
      secret: "s".repeat(43),
      code: "438271",
      expiresAt: "2026-12-10T12:05:00.000Z",
    };
    function knockHttp() {
      const polls: Array<(result: { status: number; body: unknown }) => void> = [];
      const http = {
        postKnock: vi.fn<NearbyKnockHttp["postKnock"]>(async () => ({
          status: 201,
          body: RECEIPT,
        })),
        pollKnock: vi.fn<NearbyKnockHttp["pollKnock"]>(
          () => new Promise((resolve) => polls.push(resolve)),
        ),
        withdrawKnock: vi.fn<NearbyKnockHttp["withdrawKnock"]>(async () => ({
          status: 200,
          body: { ok: true },
        })),
      };
      return { http, polls };
    }
    async function applicant(caps = "invite,knock") {
      const fake = knockHttp();
      const created = create({ knockHttp: fake.http });
      await created.service.start();
      created.service.browse();
      respond(created.mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook", caps });
      return { ...created, ...fake };
    }
    const outgoing = (events: NearbyEvent[]) =>
      events.filter((event) => event.type === "outgoing").at(-1) as
        { type: "outgoing"; knocks: NearbyOutgoingKnock[] } | undefined;

    it("对方没开「允许别人申请加入」、不在了：不发", async () => {
      const { service, http } = await applicant("invite");
      await expect(
        service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false }),
      ).rejects.toMatchObject({ code: "NEARBY_PEER_NO_KNOCKS" });
      await expect(
        service.sendKnock({ peerId: OTHER_ID, name: "rd", wantAgents: false }),
      ).rejects.toMatchObject({ code: "NEARBY_PEER_GONE" });
      expect(http.postKnock).not.toHaveBeenCalled();
    });

    it("发出去：带上这台的 ID、名字，返回配对码；对方批准后拿到链接，推给页面", async () => {
      const { service, http, polls, events } = await applicant();
      const knock = await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: true });
      expect(http.postKnock).toHaveBeenCalledWith(
        { address: "192.168.1.33", port: 8787 },
        { fromId: service.id, fromName: "rd 的 Mac mini", name: "rd", wantAgents: true },
      );
      expect(knock).toEqual({
        id: expect.any(String),
        peerId: PEER_ID,
        peerName: "小王的 MacBook",
        address: "192.168.1.33",
        name: "rd",
        wantAgents: true,
        code: "438271",
        status: "pending",
        createdAt: new Date(now).toISOString(),
        expiresAt: RECEIPT.expiresAt,
      } satisfies NearbyOutgoingKnock);
      expect(JSON.stringify(service.listOutgoing())).not.toContain(RECEIPT.secret);
      await vi.waitFor(() => expect(polls).toHaveLength(1));
      expect(http.pollKnock).toHaveBeenCalledWith(
        { address: "192.168.1.33", port: 8787 },
        RECEIPT.knockId,
        RECEIPT.secret,
      );
      // 对方挂满 20 秒回 pending：接着问
      now += NEARBY_KNOCK_POLL_MS;
      polls[0]!({ status: 200, body: { status: "pending" } });
      await vi.waitFor(() => expect(polls).toHaveLength(2));
      polls[1]!({
        status: 200,
        body: {
          status: "approved",
          inviteUrl: `http://192.168.1.33:8787/#general?invite=${TOKEN}`,
          allowAgents: false,
          rooms: 2,
        },
      });
      await vi.waitFor(() => expect(service.listOutgoing()[0]!.status).toBe("approved"));
      expect(service.listOutgoing()[0]).toMatchObject({
        url: `http://192.168.1.33:8787/#general?invite=${TOKEN}`,
        allowAgents: false,
        rooms: 2,
      });
      expect(outgoing(events)!.knocks[0]!.status).toBe("approved");
      expect(http.pollKnock).toHaveBeenCalledTimes(2);
    });

    it("批准回来的链接指向别的电脑：不用，当对方没有回应", async () => {
      const { service, polls } = await applicant();
      await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false });
      await vi.waitFor(() => expect(polls).toHaveLength(1));
      polls[0]!({
        status: 200,
        body: {
          status: "approved",
          inviteUrl: `http://192.168.1.99:8787/#general?invite=${TOKEN}`,
          allowAgents: false,
        },
      });
      await vi.waitFor(() => expect(service.listOutgoing()[0]!.status).toBe("expired"));
      expect(service.listOutgoing()[0]!.url).toBeUndefined();
    });

    it("拒绝、对方不认这条了（404）：分别是 rejected、expired", async () => {
      const { service, polls } = await applicant();
      await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false });
      await vi.waitFor(() => expect(polls).toHaveLength(1));
      polls[0]!({ status: 200, body: { status: "rejected" } });
      await vi.waitFor(() => expect(service.listOutgoing()[0]!.status).toBe("rejected"));

      await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false });
      await vi.waitFor(() => expect(polls).toHaveLength(2));
      polls[1]!({ status: 404, body: { code: "NOT_FOUND" } });
      await vi.waitFor(() => expect(service.listOutgoing().at(-1)!.status).toBe("expired"));
    });

    it("连不上时隔一会儿再问；过了作废时间还没结果：当对方没有回应", async () => {
      const { service, http, polls } = await applicant();
      http.pollKnock.mockImplementation(async () => {
        throw new Error("ECONNREFUSED");
      });
      await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false });
      await vi.waitFor(() => expect(http.pollKnock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(http.pollKnock).toHaveBeenCalledTimes(2);
      now = Date.parse(RECEIPT.expiresAt) + 60_000;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(service.listOutgoing()[0]!.status).toBe("expired");
      expect(polls).toHaveLength(0);
    });

    it("撤回还在等的：告诉对方撤回；同一台再申请一次也先撤回原来那条", async () => {
      const { service, http } = await applicant();
      const first = await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false });
      await service.sendKnock({ peerId: PEER_ID, name: "rd2", wantAgents: false });
      expect(http.withdrawKnock).toHaveBeenCalledTimes(1);
      expect(service.listOutgoing().map((knock) => knock.name)).toEqual(["rd2"]);
      expect(() => service.dismissOutgoing(first.id)).toThrowError(HiveError);
      service.dismissOutgoing(service.listOutgoing()[0]!.id);
      expect(http.withdrawKnock).toHaveBeenCalledTimes(2);
      expect(service.listOutgoing()).toEqual([]);
    });

    it("对方挂着太多、回的不对：报错，不记", async () => {
      const busy = await applicant();
      busy.http.postKnock.mockResolvedValueOnce({ status: 429, body: {} });
      await expect(
        busy.service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false }),
      ).rejects.toMatchObject({ code: "NEARBY_KNOCK_BUSY" });
      busy.http.postKnock.mockResolvedValueOnce({ status: 201, body: { code: "12" } });
      await expect(
        busy.service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false }),
      ).rejects.toMatchObject({ code: "NEARBY_REFUSED" });
      expect(busy.service.listOutgoing()).toEqual([]);
    });
  });
});

describe("Hive 之间交的邀请链接", () => {
  it("只认 http://主机:端口/#房间?invite=hvi_…", () => {
    expect(parseNearbyInviteUrl(`http://192.168.1.33:8787/#general?invite=${TOKEN}`)).toEqual({
      host: "192.168.1.33",
      port: 8787,
      roomId: "general",
      token: TOKEN,
    });
    for (const url of [
      `https://192.168.1.33:8787/#general?invite=${TOKEN}`,
      `http://a:b@192.168.1.33:8787/#general?invite=${TOKEN}`,
      `http://192.168.1.33:8787/x#general?invite=${TOKEN}`,
      `http://192.168.1.33:8787/?q=1#general?invite=${TOKEN}`,
      `http://192.168.1.33:8787/#gen eral?invite=${TOKEN}`,
      "http://192.168.1.33:8787/#general?invite=hvs_abc",
      "not a url",
    ])
      expect(parseNearbyInviteUrl(url), url).toBeUndefined();
  });
});
