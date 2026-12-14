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
  NEARBY_STALE_MS,
  NEARBY_WIDE_COOLDOWN_MS,
  NearbyService,
  ownLanAddresses,
  parsePeerAddress,
  scanRanges,
  scanTargets,
  subnetOf,
  wideScanPlan,
  parseNearbyInviteUrl,
  checkOfferRequest,
  decodeTxt,
  defaultNearbyHello,
  isPrivateAddress,
  nearbyTxt,
  parsePeerTxt,
  pickPeerAddress,
  type NearbyEvent,
  type NearbyHelloHttp,
  type NearbyHttp,
  type NearbyHttpResult,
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
    user?: string;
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
            ...(peer.user ? [Buffer.from(`user=${peer.user}`)] : []),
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

/**
 * 房主关着「让附近的人看到我」「允许别人申请加入」（默认都开着）：下面多数用例从这里出发，要用哪个自己打开。
 * 默认值本身见「默认：一直开着…」那条
 */
const HIDDEN = JSON.stringify({
  v: 2,
  id: "a".repeat(32),
  visibility: "off",
  acceptOffers: true,
  acceptKnocks: false,
});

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
    // 页面报过用户名的：多一项 user
    expect(
      nearbyTxt({
        id: "a".repeat(32),
        name: "rd 的 Mac mini",
        user: "rongding",
        version: "0.9.4",
        caps: ["invite"],
      }).user,
    ).toBe("rongding");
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
    // 用户名：合规的带上；不合规的只是不显示，这一台照样列出来
    expect(parsePeerTxt({ ...ok, user: "xiaowang" })).toMatchObject({
      name: "小王的 MacBook",
      user: "xiaowang",
    });
    expect(parsePeerTxt({ ...ok, user: "小王 <b>" })).toEqual(parsePeerTxt(ok));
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

describe("附近的 SuperHive：组播被挡时按地址找", () => {
  const iface = (address: string, netmask: string) => ({
    address,
    netmask,
    family: "IPv4" as const,
    mac: "aa:bb:cc:dd:ee:ff",
    internal: false,
    cidr: `${address}/24`,
  });

  it("扫本网段：/24 里除了自己的 253 个地址，离自己近的在前；不扫 Tailscale、WSL 一类的网卡", () => {
    const targets = scanTargets({
      ...INTERFACES,
      "vEthernet (WSL)": [iface("172.20.0.1", "255.255.240.0")],
      "ZeroTier One [8056c2e21c000001]": [iface("10.147.17.5", "255.255.255.0")],
      podman0: [iface("10.88.0.1", "255.255.0.0")],
      cni0: [iface("10.22.0.1", "255.255.255.0")],
    });
    expect(targets).toHaveLength(253);
    expect(targets.slice(0, 4)).toEqual([
      "192.168.1.19",
      "192.168.1.21",
      "192.168.1.18",
      "192.168.1.22",
    ]);
    expect(targets).not.toContain("192.168.1.20");
    expect(targets).not.toContain("192.168.1.0");
    expect(targets).not.toContain("192.168.1.255");
    expect(targets.some((address) => !address.startsWith("192.168.1."))).toBe(false);
  });

  it("扫本网段：/22 整段扫；比 /22 大的（公司的 /16）只扫本机所在的 /24；只听某个地址时只扫那块网卡", () => {
    expect(scanTargets({ en0: [iface("10.0.5.9", "255.255.252.0")] })).toHaveLength(1021);
    const big = scanTargets({ en0: [iface("10.253.210.185", "255.255.0.0")] });
    expect(big).toHaveLength(253);
    expect(big.every((address) => address.startsWith("10.253.210."))).toBe(true);
    const two = {
      en0: [iface("192.168.1.20", "255.255.255.0")],
      en1: [iface("10.0.0.2", "255.255.255.0")],
    };
    expect(scanTargets(two)).toHaveLength(506);
    expect(scanTargets(two, "10.0.0.2").every((address) => address.startsWith("10.0.0."))).toBe(
      true,
    );
    // 公网地址、169.254 不扫
    expect(scanTargets({ en0: [iface("8.8.8.8", "255.255.255.0")] })).toEqual([]);
    expect(scanTargets({ en0: [iface("169.254.3.4", "255.255.0.0")] })).toEqual([]);
  });

  it("扫的范围记着网卡真正所在的网段（换了网络时认得出来）；对方所在的 /24 只认私有网段的 IPv4", () => {
    expect(scanRanges({ en0: [iface("10.253.210.185", "255.255.0.0")] })).toEqual([
      expect.objectContaining({ address: "10.253.210.185", cidr: "10.253.0.0/16" }),
    ]);
    expect(scanRanges(INTERFACES)).toEqual([
      expect.objectContaining({ address: "192.168.1.20", cidr: "192.168.1.0/24" }),
    ]);
    expect(subnetOf("10.253.212.242")).toBe("10.253.212.0");
    expect(subnetOf("172.20.3.4")).toBe("172.20.3.0");
    expect(subnetOf("::ffff:192.168.7.40")).toBe("192.168.7.0");
    // 公网、Tailscale、169.254（不过路由器）、回环、IPv6 都不算
    for (const address of ["8.8.8.8", "100.101.102.103", "169.254.3.4", "127.0.0.1", "fe80::1"])
      expect(subnetOf(address)).toBeUndefined();
  });

  it("我的地址：局域网 IPv4，不要 Tailscale；只听本机时没有；只听某个地址时就是它", () => {
    expect(ownLanAddresses(INTERFACES, "0.0.0.0")).toEqual(["192.168.1.20"]);
    expect(ownLanAddresses(INTERFACES, "127.0.0.1")).toEqual([]);
    expect(ownLanAddresses(INTERFACES, "192.168.1.20")).toEqual(["192.168.1.20"]);
  });

  it("房主输入的地址：IP、IP:端口、粘贴的整条网址；只认局域网 IPv4", () => {
    expect(parsePeerAddress(" 192.168.1.33 ")).toEqual({ address: "192.168.1.33" });
    expect(parsePeerAddress("10.253.210.139:8797")).toEqual({
      address: "10.253.210.139",
      port: 8797,
    });
    expect(parsePeerAddress(`http://192.168.1.33:8787/#general?invite=${TOKEN}`)).toEqual({
      address: "192.168.1.33",
      port: 8787,
    });
    for (const bad of [
      "",
      "8.8.8.8",
      "127.0.0.1",
      "192.168.1.300",
      "192.168.1.33:0",
      "192.168.1.33:70000",
      "rd-mac.local",
      "ftp://192.168.1.33",
      "192.168.1.33:8787/x",
      "fe80::1",
    ])
      expect(parsePeerAddress(bad), bad).toBeUndefined();
  });

  it("带前导零的 IPv4 不认：系统连接时有的按八进制算（010.010.010.010 连的是 8.8.8.8），查的和连的对不上", () => {
    for (const bad of [
      "010.010.010.010",
      "010.010.010.010:8787",
      "10.0.0.05",
      "10.00.0.5",
      "192.168.001.033",
      "0010.0.0.1",
      // 网址里的由 URL 换成十进制，换完是公网的照样不认
      "http://010.010.010.010:8787/",
    ])
      expect(parsePeerAddress(bad), bad).toBeUndefined();
    expect(isPrivateAddress("010.0.0.1")).toBe(false);
    expect(subnetOf("010.1.2.3")).toBeUndefined();
    // 网址里的返回换好的那个地址（fetch 真连的就是它）
    expect(parsePeerAddress("http://10.0.0.010:8787/")).toEqual({
      address: "10.0.0.8",
      port: 8787,
    });
    expect(parsePeerAddress("10.0.0.0")).toEqual({ address: "10.0.0.0" });
    expect(parsePeerAddress("10.0.10.100")).toEqual({ address: "10.0.10.100" });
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
    const store = memoryStore(HIDDEN);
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
    // 按地址问：默认谁都连不上（不真发请求）；要哪个地址有 Hive 就往 hellos 里放
    const hellos = new Map<string, NearbyHttpResult>();
    const hello = vi.fn<NearbyHelloHttp>(async (target) => {
      const result = hellos.get(`${target.address}:${target.port}`);
      if (!result) throw new Error("connect ECONNREFUSED");
      return result;
    });
    const service = new NearbyService({
      store,
      port: 8787,
      listenHost: "0.0.0.0",
      version: "0.9.4",
      computerName: async () => "rd 的 Mac mini",
      mdns: mdns.factory,
      http: { previewInvite: preview, postOffer },
      hello,
      now: () => now,
      interfaces: () => INTERFACES,
      ...options,
    });
    services.push(service);
    const events: NearbyEvent[] = [];
    service.subscribe((event) => events.push(event));
    return { service, mdns: mdns.record, store, preview, postOffer, posted, events, hello, hellos };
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

  it("默认：一直开着、收邀请和申请都开着，启动就广播；Hive ID 生成一次就存下来，下次启动不变", async () => {
    const store = memoryStore();
    const { service, mdns } = create({ store });
    await service.start();
    const state = service.state();
    expect(state).toMatchObject({
      visibility: "always",
      acceptOffers: true,
      acceptKnocks: true,
      advertising: true,
      name: "rd 的 Mac mini",
      defaultName: "rd 的 Mac mini",
    });
    expect(state.visibleUntil).toBeUndefined();
    expect(mdns.published).toHaveLength(1);
    expect(mdns.published[0]!.txt.caps).toBe("invite,knock");
    expect(state.id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(store.value!)).toMatchObject({ v: 2, id: state.id, visibility: "always" });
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

  it("关了就记着：重启后还是关着", async () => {
    const store = memoryStore();
    const first = create({ store });
    await first.service.start();
    first.service.update({ visibility: "off", acceptKnocks: false });
    const { service, mdns } = create({ store });
    await service.start();
    expect(service.state()).toMatchObject({ visibility: "off", acceptKnocks: false });
    expect(mdns.published).toHaveLength(0);
  });

  it("默认关的测试版存下的设置：开关换成现在的默认，ID、名字、收邀请、拉黑照旧，马上写回去", async () => {
    const old = {
      id: "d".repeat(32),
      visibility: "hour",
      visibleUntil: new Date(now + 10 * 60_000).toISOString(),
      name: "前台的 iMac",
      acceptOffers: false,
      acceptKnocks: false,
      blocked: [{ id: "e".repeat(32), name: "隔壁", address: "192.168.1.9", at: "2026-12-01" }],
    };
    const store = memoryStore(JSON.stringify(old));
    const { service, mdns } = create({ store });
    await service.start();
    expect(service.state()).toMatchObject({
      id: old.id,
      visibility: "always",
      name: "前台的 iMac",
      acceptOffers: false,
      acceptKnocks: true,
      blocked: old.blocked,
    });
    expect(service.state().visibleUntil).toBeUndefined();
    expect(mdns.published[0]!.txt.caps).toBe("knock");
    expect(JSON.parse(store.value!)).toMatchObject({
      v: 2,
      visibility: "always",
      acceptKnocks: true,
      acceptOffers: false,
    });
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

  it("用户名：页面报上来的存下来、放进 TXT 和 hello；没变的不重新广播、不写库，空字符串清掉", async () => {
    const { service, mdns, store } = create();
    await service.start();
    service.update({ visibility: "always" });
    expect(mdns.published[0]!.txt.user).toBeUndefined();
    expect(service.state().user).toBeUndefined();

    service.update({ user: "rongding" });
    expect(service.state()).toMatchObject({ user: "rongding", name: "rd 的 Mac mini" });
    expect(mdns.published).toHaveLength(2);
    expect(mdns.published[1]!.txt).toMatchObject({ name: "rd 的 Mac mini", user: "rongding" });
    expect(
      service.receiveHello({ headers: {}, remoteAddress: "192.168.1.40", body: {} }).body,
    ).toMatchObject({ name: "rd 的 Mac mini", user: "rongding" });

    // 每次登录都会报一次：一样的不动
    const write = vi.spyOn(store, "write");
    service.update({ user: "rongding" });
    expect(mdns.published).toHaveLength(2);
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();

    // 重启后还在
    const again = create({ store });
    expect(again.service.state().user).toBe("rongding");

    service.update({ user: "" });
    expect(service.state().user).toBeUndefined();
    expect(mdns.published[2]!.txt.user).toBeUndefined();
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
        v: 2,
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
          via: "mdns",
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
      // Server 固定按英文规则排，不看系统语言：中文环境下也是「小」在「老」前（按拼音是反过来）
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
      // 面板还算在找（按地址找照常），只是 mDNS 的套接字不重开
      for (let index = 0; index < 5; index += 1)
        expect(service.browse()).toEqual({ peers: [], browsing: true });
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
      service.browse();
      expect(mdns.sockets).toHaveLength(1);
      expect(mdns.destroyed).toBe(1);
      // 权限给了：1 分钟后面板还开着，不等它下一次轮询就新开套接字接着找
      vi.advanceTimersByTime(NEARBY_RETRY_MS);
      expect(mdns.sockets).toHaveLength(2);
      expect(mdns.sockets[1]!.queries).toEqual([["_superhive._tcp.local", "PTR"]]);
      expect(service.state().blockedReason).toBeUndefined();
      expect(service.browse()).toEqual({ peers: [], browsing: true });
    });

    it("第一次查询就发不出去：重查不再碰 mDNS；一直没权限就隔 1、2、4…分钟再试（最长 30 分钟），面板开着时一直写着出错，同样的错只记一条日志", async () => {
      const warn = vi.fn();
      const { service, mdns } = create({ log: { warn } });
      await service.start();
      mdns.queryError = new Error("send EHOSTUNREACH 224.0.0.251:5353");
      service.browse();
      expect(service.state()).toMatchObject({ blockedReason: "error" });
      // 每 15 秒的重查照常跑（按地址找要用），但不往坏掉的套接字上发查询
      vi.advanceTimersByTime(NEARBY_REQUERY_MS * 3);
      expect(mdns.sockets).toHaveLength(1);
      expect(mdns.sockets[0]!.queries).toHaveLength(1);
      // 面板照常每 45 秒要一次名单（保活轮询不算重新打开）：不新开套接字，状态一直是出错
      const pass = (ms: number) => {
        for (let elapsed = 0; elapsed < ms; elapsed += 15_000) {
          service.browse();
          expect(service.state().blockedReason).toBe("error");
          vi.advanceTimersByTime(15_000);
        }
      };
      // 第 1 分钟再试一次，再隔 2 分钟、4 分钟
      pass(60_000 - NEARBY_REQUERY_MS * 3);
      expect(mdns.sockets).toHaveLength(2);
      pass(2 * 60_000);
      expect(mdns.sockets).toHaveLength(3);
      pass(2 * 60_000);
      expect(mdns.sockets).toHaveLength(3);
      pass(2 * 60_000);
      expect(mdns.sockets).toHaveLength(4);
      // 一直不行：最长 30 分钟一次
      pass(8 * 60_000 + 16 * 60_000 + 30 * 60_000);
      expect(mdns.sockets).toHaveLength(7);
      pass(29 * 60_000);
      expect(mdns.sockets).toHaveLength(7);
      expect(warn).toHaveBeenCalledTimes(1);
      // 面板重新打开：不等退避，马上再试；这次发得出去，之后再出错从 1 分钟算
      mdns.queryError = undefined;
      service.browse({ opened: true });
      expect(mdns.sockets).toHaveLength(8);
      expect(service.state().blockedReason).toBeUndefined();
      mdns.queryError = new Error("send EHOSTUNREACH 224.0.0.251:5353");
      mdns.sockets.at(-1)!.queryError = mdns.queryError;
      vi.advanceTimersByTime(NEARBY_REQUERY_MS);
      expect(service.state().blockedReason).toBe("error");
      expect(warn).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(60_000);
      expect(mdns.sockets).toHaveLength(9);
    });

    it("点刷新：mDNS 出错时不等退避，马上再试（人可能刚去系统设置里给了权限）", async () => {
      const { service, mdns } = create();
      await service.start();
      mdns.queryError = new Error("send EHOSTUNREACH 224.0.0.251:5353");
      service.browse({ opened: true });
      expect(service.state().blockedReason).toBe("error");
      expect(mdns.sockets).toHaveLength(1);
      // 权限给了，点刷新
      mdns.queryError = undefined;
      service.scanNow();
      expect(mdns.sockets).toHaveLength(2);
      expect(service.state().blockedReason).toBeUndefined();
    });

    it("退避次数：到点时面板关着、没再试过，下次打开面板也从 1 分钟重新算", async () => {
      const { service, mdns } = create();
      await service.start();
      const pass = (ms: number) => {
        now += ms;
        vi.advanceTimersByTime(ms);
      };
      mdns.queryError = new Error("send EHOSTUNREACH 224.0.0.251:5353");
      // 失败两次：第二次的退避是 2 分钟
      service.browse({ opened: true });
      pass(60_000);
      expect(mdns.sockets).toHaveLength(2);
      // 面板关了（2 分钟没要名单），到点只清掉出错，什么都不试
      pass(NEARBY_BROWSE_IDLE_MS + 60_000);
      expect(service.state().blockedReason).toBeUndefined();
      expect(mdns.sockets).toHaveLength(2);
      // 再打开面板又出错：1 分钟后就再试，不是接着翻倍的 4 分钟
      service.browse({ opened: true });
      expect(mdns.sockets).toHaveLength(3);
      expect(service.state().blockedReason).toBe("error");
      service.browse();
      pass(60_000);
      expect(mdns.sockets).toHaveLength(4);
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

  describe("组播被挡时按地址找", () => {
    const helloReply = (id: string, name: string, caps = ["invite", "knock"]) => ({
      status: 200,
      body: { v: "1", id, name, version: "0.9.4", caps, port: 8787 },
    });
    /** 让挂着的 Promise 都跑完（假的 hello 是立刻回的，扫一遍要好几轮微任务） */
    const flush = async () => {
      for (let index = 0; index < 10; index += 1)
        await new Promise((resolve) => setImmediate(resolve));
    };
    const pass = async (ms: number) => {
      now += ms;
      vi.advanceTimersByTime(ms);
      await flush();
    };

    it("打开面板就挨个问本网段，问到的列出来（via=scan），状态里写着在扫、扫完的时间", async () => {
      const { service, hello, hellos, events } = create();
      await service.start();
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      service.browse({ opened: true });
      expect(service.state().scanning).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: "state", state: { scanning: true } });
      await flush();
      // 本机端口就是 8787：每个地址问一次，不问自己
      expect(hello).toHaveBeenCalledTimes(253);
      expect(hello.mock.calls.some(([target]) => target.address === "192.168.1.20")).toBe(false);
      expect(service.peers()).toEqual([
        expect.objectContaining({
          id: PEER_ID,
          name: "小王的 PC",
          address: "192.168.1.40",
          port: 8787,
          caps: ["invite", "knock"],
          via: "scan",
        }),
      ]);
      expect(service.state().scanning).toBeUndefined();
      expect(service.state().scannedAt).toBe(new Date(now).toISOString());
      // 没开「让附近的人看到我」：问的时候不带自己；peers 是空的（表示认得转告，扫网段时不往外发名单）
      // peers、subnets 是空的（表示认得转告，扫网段时不往外发名单和网段）
      expect(hello.mock.calls[0]![1]).toEqual({ peers: [], subnets: [] });
      expect(hello.mock.calls[0]![2]).toBe(1_500);
    });

    it("开着「让附近的人看到我」时问别人带上自己；本机端口不是 8787 时两个端口都问", async () => {
      const { service, hello } = create({ port: 8797 });
      await service.start();
      service.update({ visibility: "always", acceptKnocks: true });
      service.browse({ opened: true });
      await flush();
      expect(hello).toHaveBeenCalledTimes(506);
      const ports = new Set(hello.mock.calls.map(([target]) => target.port));
      expect([...ports].sort()).toEqual([8787, 8797]);
      expect(hello.mock.calls[0]![1]).toEqual({
        from: {
          id: service.id,
          name: "rd 的 Mac mini",
          version: "0.9.4",
          caps: ["invite", "knock"],
          port: 8797,
        },
        peers: [],
        subnets: [],
      });
    });

    it("mDNS 通也扫（公司网络里常有一部分找不到）；同一台两种方式都找到时用 mDNS 那条", async () => {
      const { service, mdns, hello, hellos } = create();
      await service.start();
      hellos.set("192.168.1.33:8787", helloReply(PEER_ID, "小王的 MacBook"));
      service.browse({ opened: true });
      respond(mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook" });
      await flush();
      expect(hello).toHaveBeenCalledTimes(253);
      expect(service.peers()).toHaveLength(1);
      expect(service.peers()[0]).toMatchObject({ id: PEER_ID, via: "mdns" });
    });

    it("面板开着不再自动扫，只每 15 秒问一遍找到的那台；对方不回了过一阵子去掉；点「再扫一遍」才再扫", async () => {
      const { service, hello, hellos } = create();
      await service.start();
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      service.browse({ opened: true });
      await flush();
      expect(hello).toHaveBeenCalledTimes(253);
      // 每 15 秒再问一遍找到的那台（不是整段）；面板的保活轮询（不带 opened）不扫
      await pass(NEARBY_REQUERY_MS);
      service.browse();
      await flush();
      expect(hello).toHaveBeenCalledTimes(254);
      // 对方关了：再也问不到，过一阵子从名单里去掉；这期间也不整段再扫
      hellos.delete("192.168.1.40:8787");
      service.browse();
      await pass(NEARBY_STALE_MS + NEARBY_REQUERY_MS);
      expect(service.peers()).toEqual([]);
      const before = hello.mock.calls.length;
      service.browse();
      await pass(2 * 60_000 - 1_000);
      expect(hello.mock.calls.length).toBe(before);
      // 点「再扫一遍」：扫完马上点也扫
      expect(service.scanNow()).toBe(true);
      await flush();
      expect(hello.mock.calls.length - before).toBe(253);
      expect(service.scanNow()).toBe(true);
      await flush();
      expect(hello.mock.calls.length - before).toBe(506);
    });

    it("每次打开面板都扫一遍（还在 2 分钟保活里也算）；扫到一半面板关了就停", async () => {
      const { service, hello } = create();
      await service.start();
      service.browse({ opened: true });
      await flush();
      expect(hello).toHaveBeenCalledTimes(253);
      // 关了马上又开（Server 还在浏览）：照样扫
      service.browse({ opened: true });
      expect(service.state().scanning).toBe(true);
      await flush();
      expect(hello).toHaveBeenCalledTimes(506);
      // 正在扫时再打开：不重复扫
      const pending: Array<() => void> = [];
      hello.mockImplementation(
        (target) =>
          new Promise((_resolve, reject) => {
            pending.push(() => reject(new Error(`timeout ${target.address}`)));
          }),
      );
      service.browse({ opened: true });
      service.browse({ opened: true });
      await flush();
      expect(pending).toHaveLength(128);
      // 面板关了（2 分钟没人要名单）：扫到一半也停，不再往下问
      await pass(NEARBY_BROWSE_IDLE_MS);
      for (const fail of pending.splice(0)) fail();
      await flush();
      expect(pending).toEqual([]);
      expect(service.state().scanning).toBeUndefined();
      // 关了以后再开：没带 opened（老页面）也扫
      hello.mockReset();
      hello.mockImplementation(async () => {
        throw new Error("connect ECONNREFUSED");
      });
      service.browse();
      await flush();
      expect(hello).toHaveBeenCalledTimes(253);
    });

    /** 和 defaultNearbyHello 等超时一样的错 */
    const timedOut = () => Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });

    it("第一遍等超时的问完再问一遍（等 3 秒、同时问 32 个），被拒的不再问；第二遍问到的照样列出来", async () => {
      const { service, hello, hellos } = create();
      await service.start();
      // .40 第一次连要先 ARP，一下子问太多时等超时了；第二遍单个问就通。.41 一直等超时（没人、被防火墙丢包）
      let first = true;
      hello.mockImplementation(async (target) => {
        if (target.address === "192.168.1.40" && first) {
          first = false;
          throw timedOut();
        }
        if (target.address === "192.168.1.41") throw timedOut();
        const result = hellos.get(`${target.address}:${target.port}`);
        if (!result) throw new Error("connect ECONNREFUSED");
        return result;
      });
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      service.browse({ opened: true });
      await flush();
      const asked = (address: string) =>
        hello.mock.calls.filter(([target]) => target.address === address).map((call) => call[2]);
      expect(hello).toHaveBeenCalledTimes(255);
      expect(asked("192.168.1.40")).toEqual([1_500, 3_000]);
      expect(asked("192.168.1.41")).toEqual([1_500, 3_000]);
      expect(asked("192.168.1.42")).toEqual([1_500]);
      expect(service.peers()).toEqual([
        expect.objectContaining({ id: PEER_ID, address: "192.168.1.40", via: "scan" }),
      ]);
      expect(service.state().scanning).toBeUndefined();
      expect(service.state().scannedAt).toBeDefined();
    });

    it("再问的那一遍慢一点：同时只问 32 个，离自己近的先问；问的时候还算在扫，面板关了就停", async () => {
      const { service, hello } = create();
      await service.start();
      const pending: Array<() => void> = [];
      hello.mockImplementation((_target, _body, timeoutMs) =>
        timeoutMs === 1_500
          ? Promise.reject(timedOut())
          : new Promise((_resolve, reject) => {
              pending.push(() => reject(timedOut()));
            }),
      );
      service.browse({ opened: true });
      await flush();
      expect(hello).toHaveBeenCalledTimes(253 + 32);
      expect(pending).toHaveLength(32);
      expect(hello.mock.calls[253]![0].address).toBe("192.168.1.19");
      expect(service.state().scanning).toBe(true);
      // 一个问完了才接着问下一个
      pending.shift()!();
      await flush();
      expect(hello).toHaveBeenCalledTimes(253 + 33);
      // 面板关了：不再往下问
      await pass(NEARBY_BROWSE_IDLE_MS);
      for (const fail of pending.splice(0)) fail();
      await flush();
      expect(hello).toHaveBeenCalledTimes(253 + 33);
      expect(service.state().scanning).toBeUndefined();
    });

    it("再问之前对方自己报上来了（它也在扫、问到了我们）：不再问它", async () => {
      const { service, hello } = create();
      await service.start();
      service.update({ visibility: "always" });
      let reported = false;
      hello.mockImplementation(async (target, _body, timeoutMs) => {
        if (timeoutMs === 1_500 && target.address === "192.168.1.40") throw timedOut();
        // 第一遍问到最后一个时，.40 问过来了
        if (timeoutMs === 1_500 && target.address === "192.168.1.254" && !reported) {
          reported = true;
          service.receiveHello({
            headers: {},
            remoteAddress: "192.168.1.40",
            body: {
              from: {
                id: PEER_ID,
                name: "小王的 PC",
                version: "0.9.5",
                caps: ["invite"],
                port: 8787,
              },
            },
          });
        }
        throw new Error("connect ECONNREFUSED");
      });
      service.browse({ opened: true });
      await flush();
      expect(reported).toBe(true);
      expect(hello).toHaveBeenCalledTimes(253);
      expect(service.peers()).toEqual([
        expect.objectContaining({ id: PEER_ID, address: "192.168.1.40", via: "hello" }),
      ]);
    });

    it("再问的那一遍：最先问的 64 个又全都等超时（整个网络丢包不拒绝）就不问剩下的", async () => {
      const { service, hello } = create();
      await service.start();
      hello.mockImplementation(() => Promise.reject(timedOut()));
      service.browse({ opened: true });
      await flush();
      const retries = hello.mock.calls.filter(([, , timeout]) => timeout === 3_000).length;
      // 同时问 32 个：第 64 个问完时还有一批在路上
      expect(retries).toBeGreaterThanOrEqual(64);
      expect(retries).toBeLessThanOrEqual(64 + 32);
      expect(service.state().scanning).toBeUndefined();
    });

    it("再问的那一遍最多问 256 个，离自己近的先问", async () => {
      // /23：第一遍 509 个地址全都等超时，再问时都被拒（网络会回话，只是第一遍太挤）
      const { service, hello } = create({
        interfaces: () => ifaceList("10.0.0.20", "255.255.254.0"),
      });
      await service.start();
      hello.mockImplementation((_target, _body, timeoutMs) =>
        Promise.reject(timeoutMs === 1_500 ? timedOut() : new Error("connect ECONNREFUSED")),
      );
      service.browse({ opened: true });
      await flush();
      const retries = hello.mock.calls.filter(([, , timeout]) => timeout === 3_000);
      expect(hello.mock.calls.length - retries.length).toBe(509);
      expect(retries).toHaveLength(256);
      expect(retries[0]![0].address).toBe("10.0.0.19");
      expect(retries.some(([target]) => target.address === "10.0.1.254")).toBe(false);
    });

    it("记住的那台走了：只在打开面板时问一次，不每 15 秒白问", async () => {
      const { service, hellos, store } = create();
      await service.start();
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      await service.addPeer("192.168.1.40");
      await service.close();
      const again = create({ store } as Partial<NearbyServiceOptions>);
      await again.service.start();
      // 它走了（连不上）：打开面板时问一次（另加整段扫的那一遍），之后不再问它
      again.service.browse({ opened: true });
      await flush();
      const asked = () =>
        again.hello.mock.calls.filter(([target]) => target.address === "192.168.1.40").length;
      expect(asked()).toBe(2);
      await pass(NEARBY_REQUERY_MS * 4);
      expect(asked()).toBe(2);
    });

    it("扫的时候记名单、写库出错（磁盘满、库被锁）：不变成没人接的 rejection，扫完照样复位", async () => {
      const { service, hellos, store } = create();
      await service.start();
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      store.write = () => {
        throw new Error("SQLITE_BUSY: database is locked");
      };
      service.browse({ opened: true });
      await flush();
      expect(service.state().scanning).toBeUndefined();
      expect(service.state().scannedAt).toBeDefined();
      // 名单在写库之前就记上了
      expect(service.peers()).toEqual([expect.objectContaining({ id: PEER_ID, via: "scan" })]);
    });

    it("hello：关着「让附近的人看到我」时 404；开着时回和 TXT 一样多的东西；带了 from 就把对方放进名单（一边找到就够）", async () => {
      const { service } = create();
      await service.start();
      const request = (
        body: unknown,
        overrides: Partial<{ remoteAddress: string; headers: Record<string, string> }> = {},
      ) => ({
        headers: overrides.headers ?? {},
        remoteAddress: overrides.remoteAddress ?? "192.168.1.40",
        body,
      });
      expect(service.receiveHello(request({}))).toEqual({
        status: 404,
        body: { code: "NOT_FOUND" },
      });
      service.update({ visibility: "always" });
      expect(service.receiveHello(request({}))).toEqual({
        status: 200,
        body: {
          v: "1",
          id: service.id,
          name: "rd 的 Mac mini",
          version: "0.9.4",
          caps: ["invite"],
          port: 8787,
        },
      });
      expect(service.peers()).toEqual([]);
      const from = {
        id: PEER_ID,
        name: "小王的 PC",
        caps: ["knock"],
        port: 8797,
        extra: "以后加的字段",
      };
      expect(service.receiveHello(request({ from })).status).toBe(200);
      // 来源 IP 加上对方报的端口
      expect(service.peers()).toEqual([
        expect.objectContaining({ id: PEER_ID, address: "192.168.1.40", port: 8797, via: "hello" }),
      ]);
      expect(service.peers()[0]!.user).toBeUndefined();
      // 带了用户名的：名单上有；不合规的用户名只是不显示，这一台照样进名单
      expect(service.receiveHello(request({ from: { ...from, user: "xiaowang" } })).status).toBe(
        200,
      );
      expect(service.peers()[0]).toMatchObject({ name: "小王的 PC", user: "xiaowang" });
      expect(service.receiveHello(request({ from: { ...from, user: "<b>" } })).status).toBe(200);
      expect(service.peers()[0]).toMatchObject({ name: "小王的 PC" });
      expect(service.peers()[0]!.user).toBeUndefined();
      // 公网来的、带 Origin 的、经代理的不回
      expect(service.receiveHello(request({}, { remoteAddress: "8.8.8.8" })).status).toBe(403);
      expect(
        service.receiveHello(request({}, { headers: { origin: "http://192.168.1.40" } })).status,
      ).toBe(403);
      expect(
        service.receiveHello(request({}, { headers: { "x-forwarded-for": "1.2.3.4" } })).status,
      ).toBe(403);
      expect(service.receiveHello(request({ from: { id: "bad" } })).status).toBe(400);
      // 只听本机的不回
      const loopback = create({ listenHost: "127.0.0.1" });
      await loopback.service.start();
      loopback.service.update({ visibility: "always" });
      expect(loopback.service.receiveHello(request({})).status).toBe(404);
    });

    it("hello：拉黑的 ID、IP 当作接口不存在，也不进名单；同一个 IP 问得太勤回 429", async () => {
      const { service } = create();
      await service.start();
      service.update({ visibility: "always" });
      // 先收一条申请再拉黑
      const receipt = service.receiveKnock({
        headers: {},
        remoteAddress: "192.168.1.40",
        localAddress: "192.168.1.20",
        body: { fromId: PEER_ID, fromName: "小王的 PC", name: "xiaowang", wantAgents: false },
      });
      expect(receipt.status).toBe(404);
      service.update({ acceptKnocks: true });
      const knock = service.receiveKnock({
        headers: {},
        remoteAddress: "192.168.1.40",
        localAddress: "192.168.1.20",
        body: { fromId: PEER_ID, fromName: "小王的 PC", name: "xiaowang", wantAgents: false },
      });
      service.rejectKnock((knock.body as { knockId: string }).knockId, true);
      const from = { id: PEER_ID, name: "小王的 PC", caps: [], port: 8787 };
      expect(
        service.receiveHello({ headers: {}, remoteAddress: "192.168.1.40", body: {} }).status,
      ).toBe(404);
      expect(
        service.receiveHello({ headers: {}, remoteAddress: "192.168.1.41", body: { from } }).status,
      ).toBe(404);
      expect(service.peers()).toEqual([]);
      for (let index = 0; index < 30; index += 1)
        expect(
          service.receiveHello({ headers: {}, remoteAddress: "192.168.1.50", body: {} }).status,
        ).toBe(200);
      expect(
        service.receiveHello({ headers: {}, remoteAddress: "192.168.1.50", body: {} }).status,
      ).toBe(429);
    });

    it("输入对方的地址：问到就进名单（via=address）、记下来；下次打开面板先直接问它，不等扫", async () => {
      const { service, hello, hellos, store } = create({ port: 8797 });
      await service.start();
      hellos.set("10.0.9.7:8787", helloReply(PEER_ID, "隔壁网段的 PC"));
      // 没写端口：先问本机的端口，再问 8787（面板没开时加，顺带开始找、扫一遍本网段，不算在里面）
      const peer = await service.addPeer("10.0.9.7");
      expect(
        hello.mock.calls
          .filter(([target]) => target.address === "10.0.9.7")
          .map(([target]) => target.port),
      ).toEqual([8797, 8787]);
      expect(peer).toMatchObject({ id: PEER_ID, address: "10.0.9.7", port: 8787, via: "address" });
      expect(service.peers()).toEqual([expect.objectContaining({ id: PEER_ID, via: "address" })]);
      expect(JSON.parse(store.value!).known).toEqual([
        {
          id: PEER_ID,
          name: "隔壁网段的 PC",
          address: "10.0.9.7",
          port: 8787,
          at: new Date(now).toISOString(),
          manual: true,
        },
      ]);
      // 重启以后：一打开面板就直接问它（不在本机网段里，但是房主输入过的）
      const again = create({ store, port: 8797 } as Partial<NearbyServiceOptions>);
      again.hellos.set("10.0.9.7:8787", helloReply(PEER_ID, "隔壁网段的 PC"));
      await again.service.start();
      again.service.browse({ opened: true });
      // 记住的在扫本网段之前就问了
      expect(again.hello.mock.calls[0]![0]).toMatchObject({ address: "10.0.9.7", port: 8787 });
      await flush();
      expect(again.service.peers()).toEqual([
        expect.objectContaining({ id: PEER_ID, via: "address" }),
      ]);
    });

    it("输入对方的地址：写错、填了自己、连不上、对方没打开公开，各说各的", async () => {
      const { service, hellos } = create();
      await service.start();
      await expect(service.addPeer("8.8.8.8")).rejects.toMatchObject({
        code: "NEARBY_ADDRESS_INVALID",
      });
      await expect(service.addPeer("192.168.1.20")).rejects.toMatchObject({
        code: "NEARBY_ADDRESS_SELF",
      });
      await expect(service.addPeer("192.168.1.20:8787")).rejects.toMatchObject({
        code: "NEARBY_ADDRESS_SELF",
      });
      await expect(service.addPeer("192.168.1.44")).rejects.toMatchObject({
        code: "NEARBY_ADDRESS_UNREACHABLE",
      });
      hellos.set("192.168.1.45:8787", { status: 404, body: { code: "NOT_FOUND" } });
      await expect(service.addPeer("192.168.1.45")).rejects.toMatchObject({
        code: "NEARBY_ADDRESS_HIDDEN",
      });
      // 同一台电脑上的另一个 Hive（端口不一样）可以
      hellos.set("192.168.1.20:8797", helloReply(PEER_ID, "同一台上的另一个"));
      await expect(service.addPeer("192.168.1.20:8797")).resolves.toMatchObject({ id: PEER_ID });
      // 问到的是自己
      hellos.set("192.168.1.46:8787", helloReply(service.id, "我自己"));
      await expect(service.addPeer("192.168.1.46")).rejects.toMatchObject({
        code: "NEARBY_ADDRESS_SELF",
      });
      const loopback = create({ listenHost: "127.0.0.1" });
      await expect(loopback.service.addPeer("192.168.1.33")).rejects.toMatchObject({
        code: "NEARBY_LOOPBACK",
      });
    });

    it("按地址找到的也能发邀请、申请加入；发过的记下来，换了网段的不问", async () => {
      const { service, hellos, store, postOffer } = create();
      await service.start();
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      service.browse({ opened: true });
      await flush();
      await service.sendOffer(
        {
          peerId: PEER_ID,
          roomId: "general",
          expiresInMinutes: 60,
          allowAgents: false,
          showTrace: true,
        },
        {
          createInvite: () => ({ invite: { id: "i" } as Invite, token: TOKEN }),
          revokeInvite: () => undefined,
        },
      );
      expect(postOffer.mock.calls[0]![0]).toEqual({ address: "192.168.1.40", port: 8787 });
      expect(JSON.parse(store.value!).known).toEqual([
        expect.objectContaining({ id: PEER_ID, address: "192.168.1.40", port: 8787 }),
      ]);
      // 换到别的网络（10.0.0.x）：以前网段的地址不问
      const elsewhere = create({
        store,
        interfaces: () => ({
          en0: [
            {
              address: "10.0.0.2",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "aa:bb:cc:dd:ee:ff",
              internal: false,
              cidr: "10.0.0.2/24",
            },
          ],
        }),
      } as Partial<NearbyServiceOptions>);
      await elsewhere.service.start();
      elsewhere.service.browse();
      await flush();
      // 只扫现在的网段（10.0.0.x），以前网段那台不问
      expect(elsewhere.hello.mock.calls.some(([target]) => target.address === "192.168.1.40")).toBe(
        false,
      );
      expect(
        elsewhere.hello.mock.calls.every(([target]) => target.address.startsWith("10.0.0.")),
      ).toBe(true);
    });

    it("状态里有我的地址（IP:端口），给对方手动输入", async () => {
      const { service } = create({ port: 8797 });
      await service.start();
      expect(service.state().addresses).toEqual(["192.168.1.20:8797"]);
      const loopback = create({ listenHost: "127.0.0.1" });
      expect(loopback.service.state().addresses).toBeUndefined();
    });

    /* ----- 跨网段：记住认识的人所在的网段 ----- */

    const ifaceList = (address: string, netmask = "255.255.255.0"): Interfaces => ({
      en0: [
        {
          address,
          netmask,
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: `${address}/24`,
        },
      ],
    });
    const storedWith = (extra: Record<string, unknown>) =>
      memoryStore(JSON.stringify({ ...JSON.parse(HIDDEN), ...extra }));
    const subnetsIn = (store: { value: string | undefined }) =>
      (JSON.parse(store.value!) as { subnets?: unknown[] }).subnets ?? [];
    const askedIn = (
      hello: { mock: { calls: Array<Parameters<NearbyHelloHttp>> } },
      prefix: string,
    ) => hello.mock.calls.filter(([target]) => target.address.startsWith(prefix));

    it("手动加了别的网段的一台：记下那一段，本网段问完接着扫那一段，同一段里别的 SuperHive 也出来，标着其他网段", async () => {
      const { service, hello, hellos, store } = create();
      await service.start();
      hellos.set("192.168.7.40:8787", helloReply(PEER_ID, "Mao 的 MacBook"));
      hellos.set("192.168.7.41:8787", helloReply(OTHER_ID, "小李的 PC"));
      await service.addPeer("192.168.7.40");
      expect(subnetsIn(store)).toEqual([
        { net: "192.168.7.0", from: "192.168.1.0/24", at: new Date(now).toISOString() },
      ]);
      await flush();
      expect(service.peers()).toEqual([
        expect.objectContaining({ id: PEER_ID, via: "address", otherSubnet: true }),
        expect.objectContaining({ id: OTHER_ID, via: "scan", otherSubnet: true }),
      ]);
      // 那一段只问 8787（本机端口也是 8787）、只问一遍：.40 手动加时问过，扫的时候不再问
      expect(askedIn(hello, "192.168.7.")).toHaveLength(254);
      // 本网段先问完，再问那一段：名单先出本网段的
      const calls = hello.mock.calls.map(([target]) => target.address);
      const lastLocal =
        calls.length -
        1 -
        [...calls].reverse().findIndex((address) => address.startsWith("192.168.1."));
      const firstRemote = calls.findIndex(
        (address) => address.startsWith("192.168.7.") && address !== "192.168.7.40",
      );
      expect(firstRemote).toBeGreaterThan(lastLocal);
      expect(hello.mock.calls[firstRemote]![2]).toBe(1_500);
      // 本网段扫到的不记，也不标其他网段
      hellos.set("192.168.1.40:8787", helloReply("d".repeat(32), "隔壁桌"));
      service.scanNow();
      await flush();
      expect(service.peers().find((peer) => peer.address === "192.168.1.40")?.otherSubnet).toBe(
        undefined,
      );
      expect(subnetsIn(store)).toHaveLength(1);

      // 重启以后打开面板：记住的人先直接问（那一段扫之前就出来），接着扫本网段，再扫那一段
      await service.close();
      const again = create({ store } as Partial<NearbyServiceOptions>);
      again.hellos.set("192.168.7.40:8787", helloReply(PEER_ID, "Mao 的 MacBook"));
      again.hellos.set("192.168.7.41:8787", helloReply(OTHER_ID, "小李的 PC"));
      again.hellos.set("192.168.7.99:8787", helloReply("e".repeat(32), "新来的"));
      await again.service.start();
      again.service.browse({ opened: true });
      expect(again.hello.mock.calls.slice(0, 2).map(([target]) => target.address)).toEqual([
        "192.168.7.40",
        "192.168.7.41",
      ]);
      await flush();
      expect(
        again.service
          .peers()
          .map((peer) => peer.name)
          .sort(),
      ).toEqual(["Mao 的 MacBook", "小李的 PC", "新来的"].sort());
    });

    it("扫完以后才手动加别的网段的一台：马上只扫他那一段（本网段刚扫过，不再扫）", async () => {
      const { service, hello, hellos } = create();
      await service.start();
      service.browse({ opened: true });
      await flush();
      expect(service.state().scanning).toBeUndefined();
      hello.mockClear();
      hellos.set("10.253.212.242:8787", helloReply(PEER_ID, "Mao 的 MacBook"));
      hellos.set("10.253.212.7:8787", helloReply(OTHER_ID, "Mao 的同桌"));
      await service.addPeer("10.253.212.242");
      expect(service.state().scanning).toBe(true);
      await flush();
      expect(service.state().scanning).toBeUndefined();
      expect(askedIn(hello, "192.168.1.")).toEqual([]);
      expect(askedIn(hello, "10.253.212.")).toHaveLength(254);
      expect(
        service
          .peers()
          .map((peer) => peer.id)
          .sort(),
      ).toEqual([PEER_ID, OTHER_ID].sort());
      // 同一段再加一台：不再整段扫
      hello.mockClear();
      hellos.set("10.253.212.8:8787", helloReply("d".repeat(32), "又一台"));
      await service.addPeer("10.253.212.8");
      await flush();
      expect(hello).toHaveBeenCalledTimes(1);
    });

    it("只扫手动加的那一段时：再手动加别的网段的一台，扫完这一段接着扫那一段；点刷新照样扫整遍", async () => {
      const { service, hello, hellos } = create();
      await service.start();
      service.browse({ opened: true });
      await flush();
      // 7.x 那一段问到一半卡住，好在中间再加一台、点刷新
      const stuck: Array<() => void> = [];
      hello.mockImplementation((target) => {
        const result = hellos.get(`${target.address}:${target.port}`);
        if (result) return Promise.resolve(result);
        if (target.address.startsWith("192.168.7."))
          return new Promise((_resolve, reject) => {
            stuck.push(() => reject(new Error("connect ECONNREFUSED")));
          });
        return Promise.reject(new Error("connect ECONNREFUSED"));
      });
      hellos.set("192.168.7.40:8787", helloReply(PEER_ID, "Mao 的 MacBook"));
      hellos.set("192.168.8.40:8787", helloReply(OTHER_ID, "小李的 PC"));
      hello.mockClear();
      await service.addPeer("192.168.7.40");
      await flush();
      expect(stuck.length).toBeGreaterThan(0);
      await service.addPeer("192.168.8.40");
      await flush();
      expect(askedIn(hello, "192.168.8.")).toHaveLength(1);
      // 7.x 问完了：接着扫 8.x（.40 已经问到了，不再问）
      while (stuck.length > 0) {
        for (const fail of stuck.splice(0)) fail();
        await flush();
      }
      expect(askedIn(hello, "192.168.7.")).toHaveLength(254);
      expect(askedIn(hello, "192.168.8.")).toHaveLength(254);
      expect(askedIn(hello, "192.168.1.")).toEqual([]);
      expect(service.state().scanning).toBeUndefined();

      // 再加一段，扫到一半点刷新：本网段也扫（以前只扫那一段时点刷新什么都不做）
      hellos.set("192.168.9.40:8787", helloReply("d".repeat(32), "又一台"));
      hello.mockImplementation((target) => {
        const result = hellos.get(`${target.address}:${target.port}`);
        if (result) return Promise.resolve(result);
        if (target.address.startsWith("192.168.9."))
          return new Promise((_resolve, reject) => {
            stuck.push(() => reject(new Error("connect ECONNREFUSED")));
          });
        return Promise.reject(new Error("connect ECONNREFUSED"));
      });
      hello.mockClear();
      await service.addPeer("192.168.9.40");
      await flush();
      expect(service.state().scanning).toBe(true);
      expect(stuck.length).toBeGreaterThan(0);
      expect(askedIn(hello, "192.168.1.")).toEqual([]);
      expect(service.scanNow()).toBe(true);
      await flush();
      expect(askedIn(hello, "192.168.1.")).toHaveLength(253);
      // 整遍接着扫记住的那三段
      while (stuck.length > 0) {
        for (const fail of stuck.splice(0)) fail();
        await flush();
      }
      expect(service.state().scanning).toBeUndefined();
    });

    it("本网段比 /24 小（10.0.0.10/26）：同一个 /24 里本网段以外的人记下那一段，只扫本网段以外的那一块", async () => {
      const { service, hello, hellos, store } = create({
        interfaces: () => ifaceList("10.0.0.10", "255.255.255.192"),
      });
      await service.start();
      service.browse({ opened: true });
      await flush();
      hello.mockClear();
      hellos.set("10.0.0.100:8787", helloReply(PEER_ID, "楼上的 PC"));
      hellos.set("10.0.0.200:8787", helloReply(OTHER_ID, "楼上的另一台"));
      await service.addPeer("10.0.0.100");
      await flush();
      expect(subnetsIn(store)).toEqual([
        expect.objectContaining({ net: "10.0.0.0", from: "10.0.0.0/26" }),
      ]);
      const hosts = askedIn(hello, "10.0.0.").map(([target]) =>
        Number(target.address.split(".")[3]),
      );
      // .64–.254 都问了（.100 是手动加的那一次），本网段那一块（.1–.63）不再问
      expect(new Set(hosts).size).toBe(191);
      expect(Math.min(...hosts)).toBe(64);
      expect(service.peers().find((peer) => peer.id === OTHER_ID)).toMatchObject({
        via: "scan",
        otherSubnet: true,
      });
    });

    it("网段比 /22 大（公司的 /16）：同一个 /16 里别的 /24 不标「其他网段」；组播找到的都不标", async () => {
      const { service, mdns, hellos } = create({
        interfaces: () => ifaceList("10.253.210.20", "255.255.0.0"),
      });
      await service.start();
      hellos.set("10.253.212.41:8787", helloReply(PEER_ID, "隔壁楼的 PC"));
      service.browse({ opened: true });
      await service.addPeer("10.253.212.41");
      respond(mdns.sockets[0]!, { id: OTHER_ID, name: "组播的", addresses: ["10.9.0.5"] });
      await flush();
      expect(service.peers().find((peer) => peer.id === PEER_ID)).not.toHaveProperty("otherSubnet");
      expect(service.peers().find((peer) => peer.id === OTHER_ID)).toMatchObject({ via: "mdns" });
      expect(service.peers().find((peer) => peer.id === OTHER_ID)).not.toHaveProperty(
        "otherSubnet",
      );
    });

    it("别的网段的人问过来（hello 报上来的）：也记下那一段，他报的端口不记；本网段、169.254 的不记；同一段隔一阵才写一次库", async () => {
      const { service, store } = create();
      await service.start();
      service.update({ visibility: "always" });
      const writes = vi.spyOn(store, "write");
      const hi = (remoteAddress: string, port = 8787, id = PEER_ID) =>
        service.receiveHello({
          headers: {},
          remoteAddress,
          body: { from: { id, name: "Mao 的 MacBook", caps: [], port } },
        }).status;
      expect(hi("192.168.1.40")).toBe(200);
      expect(hi("169.254.3.4")).toBe(200);
      expect(subnetsIn(store)).toEqual([]);
      expect(hi("10.20.30.40", 8797, OTHER_ID)).toBe(200);
      expect(subnetsIn(store)).toEqual([
        { net: "10.20.30.0", from: "192.168.1.0/24", at: new Date(now).toISOString() },
      ]);
      expect(service.peers().find((peer) => peer.id === OTHER_ID)).toMatchObject({
        address: "10.20.30.40",
        port: 8797,
        via: "hello",
        otherSubnet: true,
      });
      writes.mockClear();
      now += 60_000;
      expect(hi("10.20.30.40", 8797, OTHER_ID)).toBe(200);
      // 报什么端口都不写库：每 15 秒换一个端口报也一样
      for (const port of [22, 445, 3389, 8798]) {
        now += 15_000;
        expect(hi("10.20.30.40", port, OTHER_ID)).toBe(200);
      }
      expect(writes).not.toHaveBeenCalled();
      expect(subnetsIn(store)).toEqual([expect.not.objectContaining({ ports: expect.anything() })]);
    });

    it("网段的端口只记我们自己问通的：8787 不记，一段最多 3 个，满了不换掉旧的", async () => {
      const { service, hellos, store } = create();
      await service.start();
      const writes = vi.spyOn(store, "write");
      for (const port of [8787, 8797, 8798, 8799, 8800]) {
        hellos.set(`10.20.30.40:${port}`, {
          status: 200,
          body: { ...helloReply(`${port}`.padStart(32, "a"), `PC ${port}`).body, port },
        });
      }
      for (const port of [8787, 8797, 8798, 8799]) await service.addPeer(`10.20.30.40:${port}`);
      expect(subnetsIn(store)).toEqual([
        expect.objectContaining({ net: "10.20.30.0", ports: [8797, 8798, 8799] }),
      ]);
      writes.mockClear();
      await service.addPeer("10.20.30.40:8800");
      expect(subnetsIn(store)).toEqual([expect.objectContaining({ ports: [8797, 8798, 8799] })]);
      // 记名单那边会写（手动加的），记网段这边没再写：网段里还是那三个端口
      expect(
        writes.mock.calls.filter(([value]) =>
          ((JSON.parse(value) as { subnets?: Array<{ ports?: number[] }> }).subnets ?? []).some(
            (item) => item.ports?.includes(8800),
          ),
        ),
      ).toEqual([]);
    });

    it("记住的网段最多 64 个，按最近见到的留；一个月没见的忘掉，不再扫", async () => {
      const { service, store } = create();
      await service.start();
      service.update({ visibility: "always" });
      for (let index = 0; index < 68; index += 1) {
        now += 1_000;
        service.receiveHello({
          headers: {},
          remoteAddress: `10.21.${index}.5`,
          body: { from: { id: PEER_ID, name: "Mao 的 MacBook", caps: [], port: 8787 } },
        });
      }
      const nets = (subnetsIn(store) as Array<{ net: string }>).map((item) => item.net);
      expect(nets).toHaveLength(64);
      expect(nets).not.toContain("10.21.3.0");
      expect(nets).toContain("10.21.4.0");
      expect(nets).toContain("10.21.67.0");
      await service.close();
      // 过了一个月：不扫，下次写库时也去掉
      now += 31 * 24 * 60 * 60_000;
      const again = create({ store } as Partial<NearbyServiceOptions>);
      await again.service.start();
      again.service.browse({ opened: true });
      await flush();
      expect(askedIn(again.hello, "10.21.")).toEqual([]);
      again.service.update({ visibility: "always" });
      expect(subnetsIn(store)).toEqual([]);
    });

    it("换了网络：记下时的网段不在了、也不在同一个 /16 里的不扫；同一个 /16（换了一段 DHCP 地址）照样扫；192.168 只认记下时的网段", async () => {
      const at = new Date(now).toISOString();
      const subnets = [
        { net: "10.253.212.0", from: "10.253.210.0/24", at },
        { net: "10.9.1.0", from: "10.253.210.0/24", at },
        { net: "10.9.2.0", from: "10.253.211.0/24", at },
        { net: "192.168.7.0", from: "192.168.1.0/24", at },
        // 现在就在这一段里：本网段扫过了，不再扫一遍
        { net: "10.253.211.0", from: "10.253.210.0/24", at },
      ];
      const office = create({
        store: storedWith({ subnets }),
        interfaces: () => ifaceList("10.253.211.9"),
      });
      await office.service.start();
      office.service.browse({ opened: true });
      await flush();
      expect(askedIn(office.hello, "10.253.212.")).toHaveLength(254);
      expect(askedIn(office.hello, "10.9.2.")).toHaveLength(254);
      expect(askedIn(office.hello, "10.9.1.")).toEqual([]);
      expect(askedIn(office.hello, "192.168.")).toEqual([]);
      expect(askedIn(office.hello, "10.253.211.")).toHaveLength(253);
      // 家里也是 192.168：只认记下时的网段，公司的 192.168.7.x 不扫
      const home = create({
        store: storedWith({ subnets }),
        interfaces: () => ifaceList("192.168.3.9"),
      });
      await home.service.start();
      home.service.browse({ opened: true });
      await flush();
      expect(askedIn(home.hello, "192.168.7.")).toEqual([]);
      expect(askedIn(home.hello, "10.")).toEqual([]);
    });

    /* ----- 跨网段：互相转告 ----- */

    it("转告：每 15 秒问已经问通过的那几台时带上名单（不带对方自己、拉黑的）；扫网段时只带空的；关了「让附近的人看到我」不带", async () => {
      const blocked = {
        id: "d".repeat(32),
        name: "拉黑的",
        address: "192.168.1.42",
        at: new Date(now).toISOString(),
      };
      const { service, hello, hellos } = create({ store: storedWith({ blocked: [blocked] }) });
      await service.start();
      service.update({ visibility: "always" });
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "小王的 PC"));
      hellos.set("192.168.1.41:8787", helloReply(OTHER_ID, "小李的 PC", ["invite"]));
      hellos.set("192.168.1.42:8787", helloReply(blocked.id, "拉黑的"));
      service.browse({ opened: true });
      await flush();
      expect(hello.mock.calls.every(([, body]) => (body.peers as unknown[]).length === 0)).toBe(
        true,
      );
      hello.mockClear();
      await pass(NEARBY_REQUERY_MS);
      const sentTo = (address: string) =>
        hello.mock.calls.find(([target]) => target.address === address)![1].peers;
      expect(sentTo("192.168.1.40")).toEqual([
        {
          id: OTHER_ID,
          name: "小李的 PC",
          version: "0.9.4",
          caps: ["invite"],
          address: "192.168.1.41",
          port: 8787,
        },
      ]);
      expect(sentTo("192.168.1.41")).toEqual([expect.objectContaining({ id: PEER_ID })]);
      // 关了「让附近的人看到我」：不带自己，也不往外说别人
      service.update({ visibility: "off" });
      hello.mockClear();
      await pass(NEARBY_REQUERY_MS);
      expect(hello.mock.calls.map(([, body]) => body)).toEqual([
        { peers: [], subnets: [] },
        { peers: [], subnets: [] },
        { peers: [], subnets: [] },
      ]);
    });

    it("转告：hello 带了 peers 才在回答里带名单（老版本不带 peers 的不给）；最多 16 台、3KB 以内；一小时没再问通的不说", async () => {
      const { service, hellos } = create();
      await service.start();
      service.update({ visibility: "always" });
      // 20 台，名字是最长的中文（一台四百多字节）
      const longName = "测".repeat(64);
      for (let index = 0; index < 20; index += 1)
        hellos.set(`192.168.1.${50 + index}:8787`, {
          status: 200,
          body: {
            v: "1",
            id: index.toString(16).padStart(32, "0"),
            name: index < 10 ? longName : `PC ${index}`,
            user: index < 10 ? "用".repeat(32) : `user${index}`,
            version: "0.9.5",
            caps: ["invite", "knock"],
            port: 8787,
          },
        });
      service.browse({ opened: true });
      await flush();
      const reply = (body: unknown, remoteAddress = "192.168.1.90") =>
        service.receiveHello({ headers: {}, remoteAddress, body }).body;
      // 老版本问过来：回答里没有 peers
      expect(reply({})).not.toHaveProperty("peers");
      const list = reply({ peers: [] }).peers as unknown[];
      expect(list.length).toBeGreaterThan(0);
      expect(list.length).toBeLessThanOrEqual(16);
      expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThanOrEqual(3 * 1024);
      // 带上 from、名单都是最长的中文也不超过老版本收 hello 的 4KB
      const request = {
        from: {
          id: "a".repeat(32),
          name: longName,
          user: "用".repeat(32),
          version: "0.9.5-beta.1",
          caps: ["invite", "knock"],
          port: 8787,
        },
        peers: list,
      };
      expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(4 * 1024);
      // 都是短名字的：最多 16 台
      expect(
        (reply({ peers: [] }) as { peers: Array<{ name: string }> }).peers.filter((peer) =>
          peer.name.startsWith("PC "),
        ).length,
      ).toBeLessThanOrEqual(16);
      // 面板关了：问通过的还记着，一小时内照样转告；过了一小时不说
      await pass(NEARBY_BROWSE_IDLE_MS);
      expect((reply({ peers: [] }) as { peers: unknown[] }).peers.length).toBeGreaterThan(0);
      now += 60 * 60_000;
      expect(reply({ peers: [] }, "192.168.1.91")).toMatchObject({ peers: [] });
    });

    it("收到转告：先自己问一遍 hello，问通了才列（via=relay）；问不通、公网的、自己的不列；面板关着不问；同一个地址 10 分钟内不再问", async () => {
      // 公司网络：本机 10.253.210.20/24，转告来的是同一个 /16 里别的 /24
      const { service, hello, hellos, store } = create({
        interfaces: () => ifaceList("10.253.210.20"),
      });
      await service.start();
      service.update({ visibility: "always" });
      const relayed = [
        { id: OTHER_ID, name: "小李的 PC", caps: ["invite"], port: 8787, address: "10.253.212.41" },
        { id: "d".repeat(32), name: "冒充的", caps: [], port: 8787, address: "10.253.212.42" },
        { id: "e".repeat(32), name: "公网的", caps: [], port: 8787, address: "8.8.8.8" },
        { id: "f".repeat(32), name: "我这台", caps: [], port: 8787, address: "10.253.210.20" },
        { id: service.id, name: "我自己", caps: [], port: 8787, address: "10.253.212.43" },
        // 带前导零的：按八进制连的话是另一台
        { id: "a".repeat(32), name: "前导零", caps: [], port: 8787, address: "10.253.212.044" },
        { id: "bad", name: "<b>", caps: [], port: 0, address: "x" },
        "随便什么",
      ];
      hellos.set("10.253.210.40:8787", {
        status: 200,
        body: { ...helloReply(PEER_ID, "小王的 PC").body, peers: relayed },
      });
      // .41 问得通，报的名字以它自己回的为准；.42 问不通
      hellos.set("10.253.212.41:8787", helloReply(OTHER_ID, "小李的 PC 真"));
      // 面板关着：收到了也不问
      expect(
        service.receiveHello({
          headers: {},
          remoteAddress: "10.253.210.40",
          body: { peers: relayed },
        }).status,
      ).toBe(200);
      expect(hello).not.toHaveBeenCalled();
      service.browse({ opened: true });
      await flush();
      expect(service.peers()).toHaveLength(2);
      expect(service.peers()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: PEER_ID, via: "scan" }),
          expect.objectContaining({
            id: OTHER_ID,
            name: "小李的 PC 真",
            address: "10.253.212.41",
            via: "relay",
            otherSubnet: true,
          }),
        ]),
      );
      // 转告来的地址按 3 秒问（不是扫的那 1.5 秒）
      const checks = (address: string) =>
        hello.mock.calls.filter(
          ([target, , timeout]) => target.address === address && timeout === 3_000,
        );
      expect(checks("10.253.212.42")).toHaveLength(1);
      expect(hello.mock.calls.some(([target]) => target.address === "8.8.8.8")).toBe(false);
      expect(checks("10.253.212.43")).toEqual([]);
      expect(checks("10.253.210.20")).toEqual([]);
      expect(hello.mock.calls.some(([target]) => /(^|\.)0\d/.test(target.address))).toBe(false);
      // 问通的那一段记下来了
      expect(subnetsIn(store)).toEqual([expect.objectContaining({ net: "10.253.212.0" })]);
      // 15 秒后 .40 又转告一遍：问不通的 10 分钟内不再问
      await pass(NEARBY_REQUERY_MS);
      expect(checks("10.253.212.42")).toHaveLength(1);
      // 面板关了再开（关一下就清掉的话，关一下再开就又能让我们问一遍）：10 分钟内也不再问
      await pass(NEARBY_BROWSE_IDLE_MS);
      service.browse({ opened: true });
      await flush();
      await pass(NEARBY_REQUERY_MS);
      expect(checks("10.253.212.42")).toHaveLength(1);
      // 面板一直开着（页面每 45 秒要一次名单），过了 10 分钟再转告来才再问
      for (let tick = 1; tick <= 30; tick += 1) {
        if (tick % 3 === 0) service.browse();
        await pass(NEARBY_REQUERY_MS);
        if (tick === 29) expect(checks("10.253.212.42")).toHaveLength(1);
      }
      expect(checks("10.253.212.42")).toHaveLength(2);
    });

    it("收到转告：只问找同事会去的地方——本网段、同一个 /16、记住的网段、转告的那一台所在的 /24；本机的地址（哪个端口都不问）、容器和虚拟机网桥所在的网段不问", async () => {
      const at = new Date(now).toISOString();
      const interfaces: Interfaces = {
        ...ifaceList("10.253.210.20"),
        docker0: [
          {
            address: "172.17.0.1",
            netmask: "255.255.0.0",
            family: "IPv4",
            mac: "02:42:00:00:00:01",
            internal: false,
            cidr: "172.17.0.1/16",
          },
        ],
        bridge100: [
          {
            address: "192.168.64.1",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "02:42:00:00:00:02",
            internal: false,
            cidr: "192.168.64.1/24",
          },
        ],
      };
      const { service, hello } = create({
        interfaces: () => interfaces,
        store: storedWith({ subnets: [{ net: "10.77.1.0", from: "10.253.210.0/24", at }] }),
      });
      await service.start();
      service.update({ visibility: "always" });
      service.browse({ opened: true });
      await flush();
      hello.mockClear();
      const entry = (address: string, port = 8787, index = 0) => ({
        id: `${address.replace(/\D/g, "")}${port}${index}`.padStart(32, "0").slice(-32),
        name: `PC ${index}`,
        caps: [],
        port,
        address,
      });
      const relay = (source: string, peers: unknown[]) =>
        service.receiveHello({ headers: {}, remoteAddress: source, body: { peers } });
      relay("10.253.210.40", [
        entry("10.253.210.41"),
        entry("10.253.213.5"),
        entry("10.77.1.5"),
        entry("10.88.0.5"),
        entry("10.99.0.5"),
        entry("192.168.9.5"),
        entry("172.17.0.5"),
        entry("192.168.64.3"),
        entry("10.253.210.20", 9000),
        entry("172.17.0.1"),
        entry("192.168.64.1", 8800),
      ]);
      // 别的网段来的：他自己那一段也问
      relay("10.88.0.9", [entry("10.88.0.10"), entry("10.66.0.10")]);
      await flush();
      const asked = hello.mock.calls.map(([target]) => target.address).sort();
      expect(asked).toEqual(["10.253.210.41", "10.253.213.5", "10.77.1.5", "10.88.0.10"].sort());
    });

    it("收到转告：同一个 IP 10 分钟内最多问两个端口（报十几个端口的是想让我们替他扫端口）", async () => {
      const { service, hello } = create();
      await service.start();
      service.update({ visibility: "always" });
      service.browse({ opened: true });
      await flush();
      hello.mockClear();
      const peers = (offset: number) =>
        Array.from({ length: 16 }, (_item, index) => ({
          id: `${offset + index}`.padStart(32, "0"),
          name: `PC ${index}`,
          caps: [],
          port: offset + index,
          address: "192.168.1.50",
        }));
      service.receiveHello({
        headers: {},
        remoteAddress: "192.168.1.60",
        body: { peers: peers(8000) },
      });
      service.receiveHello({
        headers: {},
        remoteAddress: "192.168.1.61",
        body: { peers: peers(9000) },
      });
      await flush();
      expect(hello.mock.calls.map(([target]) => target.port)).toEqual([8000, 8001]);
      // 过了 10 分钟才能再问两个
      for (let tick = 0; tick < 40; tick += 1) {
        if (tick % 3 === 0) service.browse();
        await pass(NEARBY_REQUERY_MS);
      }
      hello.mockClear();
      service.receiveHello({
        headers: {},
        remoteAddress: "192.168.1.60",
        body: { peers: peers(8100) },
      });
      await flush();
      expect(hello.mock.calls.map(([target]) => target.port)).toEqual([8100, 8101]);
    });

    it("问到的那台是拉黑的：它转告的名单不看", async () => {
      const blocked = {
        id: PEER_ID,
        name: "拉黑的",
        address: "192.168.1.40",
        at: new Date(now).toISOString(),
      };
      const { service, hello, hellos } = create({ store: storedWith({ blocked: [blocked] }) });
      await service.start();
      hellos.set("192.168.1.40:8787", {
        status: 200,
        body: {
          ...helloReply(PEER_ID, "拉黑的").body,
          peers: [
            { id: OTHER_ID, name: "他转告的", caps: [], port: 8797, address: "192.168.1.41" },
          ],
        },
      });
      service.browse({ opened: true });
      await flush();
      expect(
        hello.mock.calls.filter(
          ([target]) => target.address === "192.168.1.41" && target.port === 8797,
        ),
      ).toEqual([]);
    });

    it("收到转告：和转告的那一台同一个 IP、端口不一样的（同一台电脑上的另一个 Hive）照样去问", async () => {
      const { service, hello, hellos } = create();
      await service.start();
      hellos.set("192.168.1.40:8796", {
        status: 200,
        body: {
          ...helloReply(PEER_ID, "转告的那一台").body,
          port: 8796,
          peers: [
            // 它自己：已经在名单里，不再问
            { id: PEER_ID, name: "转告的那一台", caps: [], port: 8796, address: "192.168.1.40" },
            { id: OTHER_ID, name: "同一台上的", caps: [], port: 8797, address: "192.168.1.40" },
          ],
        },
      });
      hellos.set("192.168.1.40:8797", helloReply(OTHER_ID, "同一台上的"));
      await service.addPeer("192.168.1.40:8796");
      await flush();
      const asked = (port: number) =>
        hello.mock.calls.filter(
          ([target]) => target.address === "192.168.1.40" && target.port === port,
        );
      expect(asked(8796)).toHaveLength(1);
      expect(asked(8797)).toHaveLength(1);
      expect(service.peers().find((peer) => peer.id === OTHER_ID)).toMatchObject({
        address: "192.168.1.40",
        port: 8797,
        via: "relay",
      });
    });

    it("收到转告：整个 Hive 每分钟最多去问 60 个，一次转告最多看 16 条", async () => {
      const { service, hello } = create();
      await service.start();
      service.update({ visibility: "always" });
      service.browse({ opened: true });
      await flush();
      hello.mockClear();
      for (let source = 0; source < 5; source += 1) {
        const peers = Array.from({ length: 20 }, (_item, index) => ({
          id: (source * 100 + index).toString(16).padStart(32, "0"),
          name: `PC ${source}-${index}`,
          caps: [],
          port: 8787,
          address: `10.30.${source}.${index + 1}`,
        }));
        // 转告的那一台在 10.30.x.0/24：他那一段可以问
        service.receiveHello({
          headers: {},
          remoteAddress: `10.30.${source}.250`,
          body: { peers },
        });
      }
      await flush();
      expect(hello).toHaveBeenCalledTimes(60);
      // 每个来源最多看 16 条
      expect(askedIn(hello, "10.30.0.")).toHaveLength(16);
    });

    it("老版本对方：回答里没有 peers 照常列；peers 不是数组、里面有坏的，不连累 hello", async () => {
      const { service, hellos } = create();
      await service.start();
      service.update({ visibility: "always" });
      hellos.set("192.168.1.40:8787", helloReply(PEER_ID, "0.9.5 的 PC"));
      hellos.set("192.168.1.41:8787", {
        status: 200,
        body: { ...helloReply(OTHER_ID, "回的 peers 是坏的").body, peers: "不是数组" },
      });
      service.browse({ opened: true });
      await flush();
      expect(service.peers().map((peer) => peer.id)).toEqual([PEER_ID, OTHER_ID]);
      const hi = (body: unknown) =>
        service.receiveHello({ headers: {}, remoteAddress: "192.168.1.50", body });
      expect(hi({ peers: "不是数组" })).toMatchObject({ status: 200 });
      expect(hi({ peers: "不是数组" }).body).not.toHaveProperty("peers");
      // 坏的那条跳过，回答里照样带名单（这里是扫到的那两台）
      expect(hi({ peers: [{ id: "坏的" }] })).toMatchObject({
        status: 200,
        body: { peers: [{ id: PEER_ID }, { id: OTHER_ID }] },
      });
    });

    describe("扫更多网段", () => {
      /** 公司网络：10.253.205.40/16（整段 6 万多个地址），另有 docker0 10.253.100.1/24 和 Tailscale */
      const COMPANY: Interfaces = {
        en0: [
          {
            address: "10.253.205.40",
            netmask: "255.255.0.0",
            family: "IPv4",
            mac: "aa:bb:cc:dd:ee:ff",
            internal: false,
            cidr: "10.253.205.40/16",
          },
        ],
        docker0: [
          {
            address: "10.253.100.1",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "02:42:00:00:00:01",
            internal: false,
            cidr: "10.253.100.1/24",
          },
        ],
        utun4: INTERFACES.utun4!,
      };
      const company = (options: Partial<NearbyServiceOptions> = {}) =>
        create({ interfaces: () => COMPANY, ...options });
      const wideOf = (service: NearbyService) => service.state().wideScan!;
      /** 整个 /16 去掉本机那一段、docker0 那一段：254 段，每段 254 个地址 */
      const SEGMENTS = 254;

      it("扫哪几段：本机所在的 /16 从自己那段往两边扩（+1、-1、+2、-2…），碰到 0 或 255 只往另一头走；跳过本网段、记住的、虚拟网卡所在的", () => {
        const plan = wideScanPlan(COMPANY);
        expect(plan.ranges).toEqual(["10.253.0.0/16"]);
        expect(plan.segments.slice(0, 6)).toEqual([
          "10.253.206.0",
          "10.253.204.0",
          "10.253.207.0",
          "10.253.203.0",
          "10.253.208.0",
          "10.253.202.0",
        ]);
        // 本机那段、docker0 那段不扫
        expect(plan.segments).toHaveLength(SEGMENTS);
        expect(plan.segments).not.toContain("10.253.205.0");
        expect(plan.segments).not.toContain("10.253.100.0");
        // 205 往上只有 50 段：+50 以后只往下走
        expect(plan.segments.slice(98, 104)).toEqual([
          "10.253.255.0",
          "10.253.155.0",
          "10.253.154.0",
          "10.253.153.0",
          "10.253.152.0",
          "10.253.151.0",
        ]);
        expect(plan.segments.at(-1)).toBe("10.253.0.0");
        // 靠近 0 那头：10.253.1.x 先扫 2、0，再一直往上
        const low = wideScanPlan({
          en0: [{ ...COMPANY.en0![0]!, address: "10.253.1.9", cidr: "10.253.1.9/16" }],
        });
        expect(low.segments.slice(0, 5)).toEqual([
          "10.253.2.0",
          "10.253.0.0",
          "10.253.3.0",
          "10.253.4.0",
          "10.253.5.0",
        ]);
        expect(low.segments).toHaveLength(255);
        // 平常就会扫的记住的网段跳过
        const skipped = wideScanPlan(COMPANY, { skip: new Set(["10.253.206.0", "10.253.10.0"]) });
        expect(skipped.segments[0]).toBe("10.253.204.0");
        expect(skipped.segments).toHaveLength(SEGMENTS - 2);
        // /22 的网段整段平常就扫：那 4 段都不再扫
        const quad = wideScanPlan({
          en0: [{ ...INTERFACES.en0![0]!, address: "10.9.4.20", netmask: "255.255.252.0" }],
        });
        expect(quad.segments).toHaveLength(252);
        // 还是从本机那段（10.9.4）往外数：5、6、7 在本网段里，跳过
        expect(quad.segments.slice(0, 5)).toEqual([
          "10.9.3.0",
          "10.9.2.0",
          "10.9.1.0",
          "10.9.8.0",
          "10.9.0.0",
        ]);
        // VPN、Tailscale 不扫；只连着 VPN 的没东西可扫
        expect(wideScanPlan({ utun4: INTERFACES.utun4! }).segments).toEqual([]);
      });

      it("点了在后台扫整个 /16：扫到的马上进名单、记下来；扫完写明找到几台，重启以后也在", async () => {
        const { service, hello, hellos, store, events } = company();
        await service.start();
        hellos.set("10.253.206.7:8787", helloReply(PEER_ID, "隔一段的小王"));
        hellos.set("10.253.12.200:8787", helloReply(OTHER_ID, "很远的小李"));
        service.browse({ opened: true });
        await flush();
        hello.mockClear();
        expect(wideOf(service)).toEqual({ status: "idle", ranges: ["10.253.0.0/16"] });
        const started = service.startWideScan().wideScan!;
        expect(started).toMatchObject({
          status: "running",
          ranges: ["10.253.0.0/16"],
          total: SEGMENTS,
          done: 0,
          found: 0,
          startedAt: new Date(now).toISOString(),
        });
        expect(events.at(-1)).toMatchObject({
          type: "state",
          state: { wideScan: { status: "running" } },
        });
        await flush();
        // 每段 254 个地址，只问 8787（本机端口也是 8787），每个等 1.5 秒；本网段不问
        expect(hello).toHaveBeenCalledTimes(SEGMENTS * 254);
        expect(askedIn(hello, "10.253.205.")).toEqual([]);
        expect(askedIn(hello, "10.253.100.")).toEqual([]);
        expect(hello.mock.calls[0]![0].address).toBe("10.253.206.1");
        expect(new Set(hello.mock.calls.map((call) => call[2]))).toEqual(new Set([1_500]));
        expect(service.peers()).toHaveLength(2);
        expect(service.peers()).toEqual(
          expect.arrayContaining([
            // 网卡真正的网段就是 /16：同一个 /16 里的不标「其他网段」
            expect.objectContaining({ id: OTHER_ID, address: "10.253.12.200", via: "scan" }),
            expect.objectContaining({ id: PEER_ID, address: "10.253.206.7", via: "scan" }),
          ]),
        );
        const finished = wideOf(service);
        expect(finished).toMatchObject({
          status: "done",
          total: SEGMENTS,
          done: SEGMENTS,
          found: 2,
          endedAt: new Date(now).toISOString(),
          nextAt: new Date(now + NEARBY_WIDE_COOLDOWN_MS).toISOString(),
        });
        expect(finished.current).toBeUndefined();
        // 扫到的网段、人都记下来了
        const nets = (subnetsIn(store) as Array<{ net: string }>).map((item) => item.net).sort();
        expect(nets).toEqual(["10.253.12.0", "10.253.206.0"]);
        const known = (JSON.parse(store.value!) as { known: Array<{ id: string }> }).known;
        expect(known.map((item) => item.id).sort()).toEqual([PEER_ID, OTHER_ID].sort());
        // 重启：上次的结果还在，10 分钟也照样算
        await service.close();
        const again = company({ store } as Partial<NearbyServiceOptions>);
        expect(wideOf(again.service)).toMatchObject({ status: "done", found: 2, done: SEGMENTS });
        expect(() => again.service.startWideScan()).toThrow(
          expect.objectContaining({ code: "NEARBY_WIDE_COOLDOWN" }),
        );
      });

      it("同一时间只跑一份：在扫时再点只回现在的状态；扫完、停下后 10 分钟内服务端拦着，过了才能再扫", async () => {
        const { service, hello } = company();
        await service.start();
        const pending: Array<() => void> = [];
        hello.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              pending.push(() => reject(new Error("connect ECONNREFUSED")));
            }),
        );
        const first = service.startWideScan().wideScan!;
        await flush();
        expect(pending).toHaveLength(128);
        // 连着点：不新开，问的还是那 128 个
        const second = service.startWideScan().wideScan!;
        service.startWideScan();
        await flush();
        expect(second.startedAt).toBe(first.startedAt);
        expect(pending).toHaveLength(128);
        expect(hello).toHaveBeenCalledTimes(128);
        // 停下：已经发出去的问完也不再往下问
        now += 30_000;
        expect(service.stopWideScan().wideScan).toMatchObject({
          status: "stopped",
          done: 0,
          endedAt: new Date(now).toISOString(),
        });
        for (const fail of pending.splice(0)) fail();
        await flush();
        expect(hello).toHaveBeenCalledTimes(128);
        expect(pending).toEqual([]);
        // 10 分钟内再点：拦着，写明还要几分钟
        now += NEARBY_WIDE_COOLDOWN_MS - 61_000;
        let refused: unknown;
        try {
          service.startWideScan();
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(HiveError);
        expect(refused).toMatchObject({
          code: "NEARBY_WIDE_COOLDOWN",
          text: { key: "error.nearby.wide.cooldown", params: { minutes: 2 } },
        });
        now += 61_000;
        hello.mockImplementation(async () => {
          throw new Error("connect ECONNREFUSED");
        });
        expect(service.startWideScan().wideScan?.status).toBe("running");
        await flush();
        expect(wideOf(service).status).toBe("done");
      });

      it("面板关了也不停：扫到的不上名单（面板没开），但记下找到过的人和网段，下次打开面板先直接问", async () => {
        const { service, hello, hellos, store } = company();
        await service.start();
        hellos.set("10.253.180.33:8787", helloReply(PEER_ID, "楼上的小王"));
        // 面板开过又关了（2 分钟没人要名单）
        service.browse({ opened: true });
        await flush();
        await pass(NEARBY_BROWSE_IDLE_MS);
        hello.mockClear();
        service.startWideScan();
        await flush();
        expect(hello).toHaveBeenCalledTimes(SEGMENTS * 254);
        expect(service.peers()).toEqual([]);
        expect(wideOf(service)).toMatchObject({ status: "done", found: 1 });
        expect((subnetsIn(store) as Array<{ net: string }>).map((item) => item.net)).toEqual([
          "10.253.180.0",
        ]);
        // 打开面板：记住的先直接问，那一段也接着扫
        hello.mockClear();
        service.browse({ opened: true });
        expect(hello.mock.calls[0]![0]).toMatchObject({ address: "10.253.180.33", port: 8787 });
        await flush();
        expect(service.peers()).toEqual([expect.objectContaining({ id: PEER_ID })]);
        expect(askedIn(hello, "10.253.180.")).toHaveLength(254);
      });

      it("平常的扫描在跑时先等它扫完：两边不一起问；面板关了（平常的扫描停了）接着扫", async () => {
        const { service, hello } = company();
        await service.start();
        const pending: Array<() => void> = [];
        hello.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              pending.push(() => reject(new Error("connect ECONNREFUSED")));
            }),
        );
        service.browse({ opened: true });
        await flush();
        expect(pending).toHaveLength(128);
        service.startWideScan();
        await flush();
        // 只有本网段的那 128 个
        expect(hello.mock.calls.every(([target]) => target.address.startsWith("10.253.205."))).toBe(
          true,
        );
        expect(wideOf(service)).toMatchObject({ status: "running", done: 0 });
        // 本网段扫完（第一遍都被拒，不再问第二遍）：接着扫更多网段
        while (pending.length > 0) {
          for (const fail of pending.splice(0)) fail();
          await flush();
          if (hello.mock.calls.some(([target]) => !target.address.startsWith("10.253.205."))) break;
        }
        expect(service.state().scanning).toBeUndefined();
        expect(askedIn(hello, "10.253.206.")).not.toEqual([]);
        // 扫更多网段的路上又打开面板（点刷新）：平常的那遍先扫，扫更多网段停在原地
        hello.mockClear();
        service.scanNow();
        for (const fail of pending.splice(0)) fail();
        await flush();
        const calls = hello.mock.calls.map(([target]) => target.address);
        const firstLocal = calls.findIndex((address) => address.startsWith("10.253.205."));
        expect(firstLocal).toBeGreaterThanOrEqual(0);
        expect(calls.slice(firstLocal).every((address) => address.startsWith("10.253.205."))).toBe(
          true,
        );
        // 面板关了：平常的扫描停了，扫更多网段接着扫
        await pass(NEARBY_BROWSE_IDLE_MS);
        hello.mockClear();
        for (const fail of pending.splice(0)) fail();
        await flush();
        expect(hello.mock.calls.some(([target]) => !target.address.startsWith("10.253.205."))).toBe(
          true,
        );
        expect(wideOf(service).status).toBe("running");
        await service.close();
      });

      it("扫到一半平常的扫描插进来：状态里不写正在扫哪一段，扫完又写上、接着往下扫（不从头来）", async () => {
        const { service, hello, events } = company();
        await service.start();
        const pending: Array<() => void> = [];
        hello.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              pending.push(() => reject(new Error("connect ECONNREFUSED")));
            }),
        );
        const lastWide = () => {
          const event = [...events].reverse().find((item) => item.type === "state");
          return event?.type === "state" ? event.state.wideScan : undefined;
        };
        const wideCalls = () =>
          hello.mock.calls
            .map(([target]) => target.address)
            .filter((address) => !address.startsWith("10.253.205."));
        service.startWideScan();
        // 一开始推的那次就写着从哪一段开始，页面不会先闪一下「等这个网段先扫完」
        expect(lastWide()).toMatchObject({ status: "running", current: "10.253.206.0" });
        // 第一段问完，进了第二段（128 个一起问：问完两批正好在第二段中间）
        for (let round = 0; round < 2; round += 1) {
          for (const fail of pending.splice(0)) fail();
          await flush();
        }
        const before = wideOf(service);
        expect(before.current).toBe("10.253.204.0");
        expect(before.done).toBeGreaterThan(0);
        const askedBefore = wideCalls().length;
        // 打开面板：平常的扫描先跑，扫更多网段停下来等。状态里没有 current，也马上推给页面
        service.browse({ opened: true });
        expect(service.state().scanning).toBe(true);
        expect(wideOf(service).current).toBeUndefined();
        expect(lastWide()).toMatchObject({ status: "running" });
        expect(lastWide()!.current).toBeUndefined();
        // 平常的扫描扫完之前一直没有，也没问扫更多网段的地址（已经发出去的那批问完照样算）
        for (let round = 0; round < 10 && service.state().scanning; round += 1) {
          for (const fail of pending.splice(0)) fail();
          await flush();
          if (service.state().scanning) expect(wideOf(service).current).toBeUndefined();
        }
        expect(service.state().scanning).toBeUndefined();
        // 扫完那次推送就带上接着扫的那一段
        expect(lastWide()).toMatchObject({ status: "running", current: "10.253.204.0" });
        // 接着往下问：问过的不再问，扫完的段数接着涨
        for (let round = 0; round < 4; round += 1) {
          for (const fail of pending.splice(0)) fail();
          await flush();
        }
        const asked = wideCalls();
        expect(asked.length).toBeGreaterThan(askedBefore);
        expect(new Set(asked).size).toBe(asked.length);
        expect(wideOf(service).done!).toBeGreaterThan(before.done!);
        expect(wideOf(service).current).toEqual(expect.stringMatching(/^10\.253\.\d+\.0$/));
        await service.close();
      });

      it("进度最多每秒推一次；正在扫哪一段、扫完几段跟着变；开始和结束马上推；Hive 退出时记成停下了", async () => {
        const { service, hello, events, store } = company();
        await service.start();
        const pending: Array<() => void> = [];
        hello.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              pending.push(() => reject(new Error("connect ECONNREFUSED")));
            }),
        );
        service.startWideScan();
        const startedAt = now;
        const pushes = () =>
          events.filter(
            (event) => event.type === "state" && event.state.wideScan?.status === "running",
          );
        expect(pushes()).toHaveLength(1);
        // 5 秒里每 100 毫秒问完一批
        for (let step = 0; step < 50; step += 1) {
          for (const fail of pending.splice(0)) fail();
          await pass(100);
        }
        const running = pushes();
        expect(running.length).toBeGreaterThanOrEqual(5);
        expect(running.length).toBeLessThanOrEqual(6);
        const last = running.at(-1)!;
        expect(last.type === "state" && last.state.wideScan).toMatchObject({
          current: expect.stringMatching(/^10\.253\.\d+\.0$/),
          done: expect.any(Number),
        });
        const done = last.type === "state" ? last.state.wideScan!.done! : 0;
        expect(done).toBeGreaterThan(0);
        expect(done).toBeLessThan(SEGMENTS);
        // Hive 退出：停下，结果存下来
        now += 1_000;
        await service.close();
        expect(JSON.parse(store.value!).wide).toMatchObject({
          status: "stopped",
          startedAt: new Date(startedAt).toISOString(),
          endedAt: new Date(now).toISOString(),
        });
        const count = hello.mock.calls.length;
        for (const fail of pending.splice(0)) fail();
        await flush();
        expect(hello.mock.calls.length).toBe(count);
      });

      it("平常打开面板只扫最近见过的 16 段：自己见过的在前、转告来的在后；扫更多网段跳过这 16 段", async () => {
        const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
        const own = Array.from({ length: 12 }, (_, index) => ({
          net: `10.253.${index + 1}.0`,
          from: "10.253.205.0/16",
          at: at(100 - index),
        }));
        const relayed = Array.from({ length: 8 }, (_, index) => ({
          net: `10.253.${index + 50}.0`,
          from: "10.253.205.0/16",
          at: at(10 - index),
          relayedBy: "10.253.206.7",
        }));
        const { service, hello } = company({
          store: storedWith({ subnets: [...own, ...relayed] }),
        });
        await service.start();
        service.browse({ opened: true });
        await flush();
        const swept = [
          ...new Set(
            hello.mock.calls
              .map(([target]) => target.address)
              .filter((address) => !address.startsWith("10.253.205."))
              .map((address) => subnetOf(address)),
          ),
        ];
        // 自己见过的 12 段（最近见过的先扫），再是转告来的里最近的 4 段
        expect(swept).toEqual([
          ...own.map((item) => item.net).reverse(),
          "10.253.57.0",
          "10.253.56.0",
          "10.253.55.0",
          "10.253.54.0",
        ]);
        hello.mockClear();
        expect(service.startWideScan().wideScan?.total).toBe(SEGMENTS - 16);
        await flush();
        expect(askedIn(hello, "10.253.1.")).toEqual([]);
        expect(askedIn(hello, "10.253.54.")).toEqual([]);
        expect(askedIn(hello, "10.253.53.")).toHaveLength(254);
      });

      it("hello 里转告记住的网段：问通过的那几台才带、只带自己见过的、最近的在前；对方带了 subnets 才在回答里带；整个请求体不超过老版本的 4KB", async () => {
        const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
        const own = Array.from({ length: 20 }, (_, index) => ({
          net: `10.253.${index + 1}.0`,
          from: "10.253.205.0/16",
          at: at(100 - index),
        }));
        const relayed = [
          { net: "10.253.99.0", from: "10.253.205.0/16", at: at(1), relayedBy: "10.253.206.7" },
        ];
        const { service, hello, hellos } = company({
          store: storedWith({ subnets: [...own, ...relayed] }),
        });
        await service.start();
        service.update({ visibility: "always" });
        hellos.set("10.253.205.41:8787", helloReply(PEER_ID, "隔壁桌"));
        service.browse({ opened: true });
        await flush();
        hello.mockClear();
        await pass(NEARBY_REQUERY_MS);
        const body = hello.mock.calls.find(([target]) => target.address === "10.253.205.41")![1];
        expect(body.subnets).toEqual(
          own
            .slice(-16)
            .reverse()
            .map((item) => ({ net: item.net, at: item.at })),
        );
        // 回答：对方带了 subnets（空的也算）才带；老版本不带的不给
        const hi = (payload: unknown) =>
          service.receiveHello({ headers: {}, remoteAddress: "10.253.205.50", body: payload });
        expect(hi({ peers: [], subnets: [] }).body.subnets).toHaveLength(16);
        expect(hi({ peers: [] }).body).not.toHaveProperty("subnets");
        expect(hi({}).body).not.toHaveProperty("subnets");
        // 名字都是最长的中文、名单塞满：网段放不下的不带，整个请求体不超过 4KB
        const longName = "测".repeat(64);
        for (let index = 0; index < 20; index += 1) {
          const id = index.toString(16).padStart(32, "e");
          hellos.set(`10.253.205.${60 + index}:8787`, helloReply(id, longName));
        }
        service.update({ name: longName, user: "用".repeat(32) });
        service.scanNow();
        await flush();
        hello.mockClear();
        await pass(NEARBY_REQUERY_MS);
        for (const [, sent] of hello.mock.calls)
          expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(4 * 1024);
      });

      it("收到转告的网段先过滤：只收私有、和本机网卡同一个 /16 的；本网段、虚拟网卡所在的、过期的、坏的不收；每个来源最多 16 段，自己见过的为准", async () => {
        const { service, store } = company();
        await service.start();
        service.update({ visibility: "always" });
        const fresh = new Date(now - 60_000).toISOString();
        const hi = (source: string, subnets: unknown) =>
          service.receiveHello({
            headers: {},
            remoteAddress: source,
            body: { from: { id: PEER_ID, name: "小王", caps: [], port: 8787 }, peers: [], subnets },
          });
        expect(
          hi("10.253.206.7", [
            { net: "10.253.7.0", at: fresh },
            // 公网、别的 /16、本网段、docker0、169.254、不是 /24 的写法、过期的、坏的
            { net: "8.8.8.0", at: fresh },
            { net: "10.99.1.0", at: fresh },
            { net: "10.253.205.0", at: fresh },
            { net: "10.253.100.0", at: fresh },
            { net: "169.254.3.0", at: fresh },
            { net: "10.253.8.5", at: fresh },
            { net: "10.253.9.0", at: new Date(now - 31 * 24 * 60 * 60_000).toISOString() },
            { net: "10.253.10.0" },
            "坏的",
          ]),
        ).toMatchObject({ status: 200 });
        const relayedIn = () =>
          (subnetsIn(store) as Array<{ net: string; relayedBy?: string }>).filter(
            (item) => item.relayedBy,
          );
        // 问过来的那一台自己所在的那段是自己见过的（hello 报上来的），另一段是转告来的
        expect(subnetsIn(store)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ net: "10.253.206.0" }),
            {
              net: "10.253.7.0",
              from: "10.253.0.0/16",
              at: fresh,
              relayedBy: "10.253.206.7",
            },
          ]),
        );
        expect(relayedIn().map((item) => item.net)).toEqual(["10.253.7.0"]);
        // 自己见过的那段不会被转告盖掉
        hi("10.253.207.8", [{ net: "10.253.206.0", at: new Date(now).toISOString() }]);
        expect(
          (subnetsIn(store) as Array<{ net: string; relayedBy?: string }>).find(
            (item) => item.net === "10.253.206.0",
          )?.relayedBy,
        ).toBeUndefined();
        // 一个来源最多 16 段（一次也最多看 16 条）
        now += 11 * 60_000;
        hi(
          "10.253.208.9",
          Array.from({ length: 30 }, (_, index) => ({
            net: `10.253.${index + 20}.0`,
            at: new Date(now - index * 1_000).toISOString(),
          })),
        );
        expect(relayedIn().filter((item) => item.relayedBy === "10.253.208.9")).toHaveLength(16);
        // 不在 10.253 的 Hive（问过来的就是别的 /16 的）转告的也只收 10.253 的
        expect(relayedIn().every((item) => item.net.startsWith("10.253."))).toBe(true);
      });

      it("扫完以后告诉问通过的同事：他们面板上写「xx 扫过」；比自己上次扫的早的不说", async () => {
        const { service, hellos } = company();
        await service.start();
        service.update({ visibility: "always", user: "rd" });
        // 一台：没开面板也认得，只看它回的 hello
        hellos.set("10.253.205.41:8787", {
          status: 200,
          body: {
            ...helloReply(PEER_ID, "小王的 MacBook").body,
            user: "xiaowang",
            subnets: [{ net: "10.253.30.0", at: new Date(now - 60_000).toISOString() }],
            wide: { ranges: ["10.253.0.0/16"], at: new Date(now - 60_000).toISOString() },
          },
        });
        service.browse({ opened: true });
        await flush();
        expect(wideOf(service).heard).toEqual({
          by: "xiaowang",
          at: new Date(now - 60_000).toISOString(),
          range: "10.253.0.0/16",
        });
        // 别的网络（192.168）扫完的不说
        const other = create();
        await other.service.start();
        other.hellos.set("192.168.1.40:8787", {
          status: 200,
          body: {
            ...helloReply(OTHER_ID, "家里的").body,
            wide: { ranges: ["10.253.0.0/16"], at: new Date(now).toISOString() },
          },
        });
        other.service.browse({ opened: true });
        await flush();
        expect(other.service.state().wideScan?.heard).toBeUndefined();
        // 自己扫完：同事扫的比自己的早，不再说；问过来的同事收到「rd 扫过」
        service.startWideScan();
        await flush();
        expect(wideOf(service).heard).toBeUndefined();
        const reply = service.receiveHello({
          headers: {},
          remoteAddress: "10.253.205.41",
          body: { peers: [], subnets: [] },
        });
        expect(reply.body.wide).toEqual({
          ranges: ["10.253.0.0/16"],
          at: new Date(now).toISOString(),
        });
      });

      it("只听本机地址时不给扫；没有能扫的局域网时说清楚", async () => {
        const loop = company({ listenHost: "127.0.0.1" });
        expect(loop.service.state().wideScan).toBeUndefined();
        expect(() => loop.service.startWideScan()).toThrow(
          expect.objectContaining({ code: "NEARBY_LOOPBACK" }),
        );
        const vpn = create({ interfaces: () => ({ utun4: INTERFACES.utun4! }) });
        expect(vpn.service.state().wideScan).toEqual({ status: "idle", ranges: [] });
        expect(() => vpn.service.startWideScan()).toThrow(
          expect.objectContaining({ code: "NEARBY_WIDE_NOTHING" }),
        );
      });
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
        // 老调用方不给：按开，和邀请弹窗的默认一样
        showFiles: true,
        allowInvite: false,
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

    it("对方报了用户名：名单上带着，邀请列表里「发给」写用户名", async () => {
      const { service, mdns } = create();
      await service.start();
      service.browse();
      respond(mdns.sockets[0]!, { id: PEER_ID, name: "小王的 MacBook", user: "xiaowang" });
      expect(service.peers()).toEqual([
        expect.objectContaining({ id: PEER_ID, name: "小王的 MacBook", user: "xiaowang" }),
      ]);
      const handlers = actions();
      await service.sendOffer(request, handlers);
      expect(handlers.createInvite).toHaveBeenCalledWith(
        expect.objectContaining({ sentTo: { id: PEER_ID, name: "xiaowang" } }),
      );
      // 出错的提示也写用户名，和名单上的大字对得上
      respond(mdns.sockets[0]!, {
        id: PEER_ID,
        name: "小王的 MacBook",
        user: "xiaowang",
        caps: "",
      });
      const error = await service.sendOffer(request, actions()).catch((reason) => reason);
      expect(error).toMatchObject({ code: "NEARBY_PEER_NO_INVITES" });
      expect((error as Error).message).toContain("xiaowang");
      expect((error as Error).message).not.toContain("小王的 MacBook");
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

    it("关着「允许别人申请加入」时不收申请；打开后广播的 caps 带上 knock", async () => {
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
        showFiles: true,
        allowInvite: false,
        maxUses: 1,
        redeemBefore: new Date(now + NEARBY_REDEEM_WINDOW_MS).toISOString(),
        // 「发给 xx」写申请人的名字，不写电脑名
        sentTo: { id: PEER_ID, name: "xiaowang" },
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

    it("对方报了用户名：发出去的申请记着它，页面上写「已向 xiaowang 申请加入」", async () => {
      const { service, mdns } = await applicant();
      respond(mdns.sockets[0]!, {
        id: PEER_ID,
        name: "小王的 MacBook",
        caps: "invite,knock",
        user: "xiaowang",
      });
      const knock = await service.sendKnock({ peerId: PEER_ID, name: "rd", wantAgents: false });
      expect(knock).toMatchObject({ peerName: "小王的 MacBook", peerUser: "xiaowang" });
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

describe("附近的 SuperHive：按地址问的请求", () => {
  it("对方连上了不回：按给的时间放弃，错误带 ETIMEDOUT（扫的时候这种再问一遍）", async () => {
    const { createServer } = await import("node:net");
    const sockets: Array<import("node:net").Socket> = [];
    const server = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const started = Date.now();
      const error = await defaultNearbyHello({ address: "127.0.0.1", port }, {}, 100).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
      expect(Date.now() - started).toBeLessThan(2_000);
      // 被拒不是等超时
      const closed = createServer();
      await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
      const closedPort = (closed.address() as { port: number }).port;
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      const refused = await defaultNearbyHello(
        { address: "127.0.0.1", port: closedPort },
        {},
        1_000,
      ).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect((refused as NodeJS.ErrnoException).code).toBe("ECONNREFUSED");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
