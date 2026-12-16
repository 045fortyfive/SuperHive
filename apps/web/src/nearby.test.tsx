// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  Invite,
  NearbyKnock,
  NearbyOffer,
  NearbyOutgoingKnock,
  NearbyPeer,
  NearbyState,
} from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onJoinDialogRequest } from "./join-dialog-events";
import { InviteDialog } from "./invite-dialog";
import {
  NearbyInviteSection,
  NearbyKnockSection,
  NearbyOfferCards,
  NearbySettingsGroup,
  PEER_SEARCH_MIN,
  joinNearbyOffer,
  matchesPeer,
  sentInviteStatus,
  sortPeers,
  useNearbyOffers,
  wideRangeText,
  wideTimeText,
} from "./nearby";
import { emitNearbyEvent } from "./nearby-api";
import { setLocalePreference } from "./i18n";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setLocalePreference("zh-CN");
});

const STATE: NearbyState = {
  id: "a".repeat(32),
  visibility: "off",
  name: "rd 的 Mac mini",
  defaultName: "rd 的 Mac mini",
  acceptOffers: true,
  advertising: false,
  blocked: [],
};

const PEER: NearbyPeer = {
  id: "b".repeat(32),
  name: "小王的 MacBook",
  version: "0.9.4",
  caps: ["invite"],
  address: "192.168.1.33",
  port: 8787,
  lastSeen: new Date().toISOString(),
};

function directed(overrides: Partial<Invite> = {}): Invite {
  return {
    id: "00000000-0000-4000-8000-000000000009",
    roomId: "general",
    createdAt: new Date().toISOString(),
    expiresAt: null,
    allowAgents: false,
    showTrace: true,
    uses: 0,
    maxUses: 1,
    redeemBefore: new Date(Date.now() + 30 * 60_000).toISOString(),
    sentTo: { id: PEER.id, name: PEER.name },
    token: "hvi_directed",
    ...overrides,
  };
}

/** 「找不到对方？」小面板：按地址添加、我的地址、扫更多网段 */
async function openFind(user: { click: (element: Element) => Promise<void> }) {
  await user.click(await screen.findByRole("button", { name: "找不到对方？" }));
  return screen.getByRole("dialog", { name: "找不到对方？" });
}

/** 卡片右下角那一句（我这台在附近的人那边怎样）点开：让附近的人看到我、收邀请、允许别人申请加入 */
async function openMine(user: { click: (element: Element) => Promise<void> }) {
  await user.click(await screen.findByRole("button", { name: /^附近的人看/ }));
  return screen.getByRole("dialog", { name: "我这台在附近的人那边" });
}

/** 要名单：面板刚打开带 ?open=1（让 Server 扫一遍），保活不带 */
function isPeerList(url: string): boolean {
  return /\/api\/nearby\/peers(\?open=1)?$/.test(url);
}

function stubFetch(
  handler: (
    url: string,
    init: RequestInit | undefined,
  ) => { status?: number; body: unknown } | undefined,
) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      const result = handler(url, init) ?? { body: {} };
      return new Response(JSON.stringify(result.body), { status: result.status ?? 200 });
    }),
  );
  return calls;
}

describe("sentInviteStatus", () => {
  it("等对方加入、已加入、没用就过期了、被撤销", () => {
    const now = Date.now();
    expect(sentInviteStatus(directed(), now)).toBe("waiting");
    expect(sentInviteStatus(directed({ uses: 1 }), now)).toBe("joined");
    expect(sentInviteStatus(directed(), now + 31 * 60_000)).toBe("lapsed");
    expect(sentInviteStatus(directed({ revokedAt: new Date().toISOString() }), now)).toBe(
      "revoked",
    );
  });
});

/** 附近找到的一堆 SuperHive：第一台是 PEER，其余按序号起名、换地址 */
function manyPeers(count: number, overrides: Partial<NearbyPeer> = {}): NearbyPeer[] {
  return Array.from({ length: count }, (_, index) =>
    index === 0
      ? { ...PEER, ...overrides }
      : {
          ...PEER,
          ...overrides,
          id: String(index).padStart(32, "0"),
          name: `会议室 ${index} 号`,
          address: `192.168.2.${index}`,
        },
  );
}

describe("matchesPeer", () => {
  it("按名字或 IP 找：不分大小写，不管空格；空的都算", () => {
    expect(matchesPeer(PEER, "macbook")).toBe(true);
    expect(matchesPeer(PEER, "小王的mac")).toBe(true);
    expect(matchesPeer(PEER, " 小王 ")).toBe(true);
    expect(matchesPeer(PEER, "1.33")).toBe(true);
    expect(matchesPeer(PEER, "imac")).toBe(false);
    expect(matchesPeer(PEER, "  ")).toBe(true);
    // 用户名也能搜
    expect(matchesPeer({ ...PEER, user: "XiaoWang" }, "xiaow")).toBe(true);
    expect(matchesPeer({ ...PEER, user: "XiaoWang" }, "macbook")).toBe(true);
  });
});

describe("附近名单的顺序", () => {
  /** Server 推来的顺序：故意打乱，网页要自己按界面语言排 */
  const fromServer: NearbyPeer[] = [
    { ...PEER, id: "1".repeat(32), name: "小王的 MacBook" },
    { ...PEER, id: "2".repeat(32), name: "Bob's iMac" },
    { ...PEER, id: "3".repeat(32), name: "老李的 PC" },
    { ...PEER, id: "4".repeat(32), name: "zed-mac", user: "阿强" },
    { ...PEER, id: "5".repeat(32), name: "alice-pc" },
  ];
  const titles = (peers: readonly NearbyPeer[]) => peers.map((peer) => peer.user ?? peer.name);

  it("中文界面按拼音，英文界面按字母；有用户名的按用户名排", () => {
    expect(titles(sortPeers(fromServer, "zh-CN"))).toEqual([
      "阿强",
      "老李的 PC",
      "小王的 MacBook",
      "alice-pc",
      "Bob's iMac",
    ]);
    expect(titles(sortPeers(fromServer, "en"))).toEqual([
      "alice-pc",
      "Bob's iMac",
      "小王的 MacBook",
      "老李的 PC",
      "阿强",
    ]);
    // 不改传进来的名单
    expect(fromServer[0]!.name).toBe("小王的 MacBook");
  });

  it("显示的名字一样时按电脑名、再按 ID 排，结果不看传进来的先后", () => {
    const same = [
      { ...PEER, id: "9".repeat(32), name: "MacBook", user: "rd" },
      { ...PEER, id: "8".repeat(32), name: "iMac", user: "rd" },
      { ...PEER, id: "7".repeat(32), name: "iMac", user: "rd" },
    ];
    const ids = sortPeers(same, "zh-CN").map((peer) => peer.id[0]);
    expect(ids).toEqual(["7", "8", "9"]);
    expect(sortPeers([...same].reverse(), "zh-CN").map((peer) => peer.id[0])).toEqual(ids);
  });

  it("面板里的名单跟着界面语言排，切换语言马上重排", async () => {
    stubFetch((url) =>
      isPeerList(url) ? { body: { state: STATE, peers: fromServer, browsing: true } } : undefined,
    );
    render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
    await screen.findByText("小王的 MacBook");
    const shown = () =>
      Array.from(
        document.querySelectorAll(".nearby-peer-title strong"),
        (node) => node.textContent,
      );
    expect(shown()).toEqual(["阿强", "老李的 PC", "小王的 MacBook", "alice-pc", "Bob's iMac"]);
    act(() => setLocalePreference("en"));
    expect(shown()).toEqual(["alice-pc", "Bob's iMac", "小王的 MacBook", "老李的 PC", "阿强"]);
    // Server 再推一次（顺序又变了）也照样排
    act(() => emitNearbyEvent({ type: "nearby.peers", peers: [...fromServer].reverse() }));
    expect(shown()).toEqual(["alice-pc", "Bob's iMac", "小王的 MacBook", "老李的 PC", "阿强"]);
  });
});

describe("附近的人看到的用户名", () => {
  it("房主页面登录后把用户名报给 Server；改名后再报；名字不合规、不是房主（没有令牌）不报", async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith("/api/nearby/incoming")) return { body: { offers: [], knocks: [] } };
      if (url.endsWith("/api/nearby/settings")) return { body: { state: STATE } };
      return undefined;
    });
    const puts = () => calls.filter((call) => call.method === "PUT").map((call) => call.body);
    const { rerender } = renderHook(
      ({ token, user }: { token: string | undefined; user: string | undefined }) =>
        useNearbyOffers("http://hive", token, user),
      {
        initialProps: { token: "t" as string | undefined, user: "rongding" as string | undefined },
      },
    );
    await waitFor(() => expect(puts()).toEqual([{ user: "rongding" }]));
    rerender({ token: "t", user: "rd" });
    await waitFor(() => expect(puts()).toEqual([{ user: "rongding" }, { user: "rd" }]));
    rerender({ token: "t", user: "有 空格" });
    rerender({ token: undefined, user: "alice" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts()).toHaveLength(2);
  });
});

describe("NearbyInviteSection", () => {
  it("找到的多了才出搜索框：按名字、IP 筛，一个不剩时写明；搜着时名单变短框也不收", async () => {
    const user = userEvent.setup();
    stubFetch((url) =>
      isPeerList(url)
        ? { body: { state: STATE, peers: manyPeers(PEER_SEARCH_MIN - 1), browsing: true } }
        : undefined,
    );
    render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
    expect(await screen.findByText("小王的 MacBook")).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
    act(() => emitNearbyEvent({ type: "nearby.peers", peers: manyPeers(PEER_SEARCH_MIN + 2) }));
    const search = await screen.findByRole("searchbox", { name: "按名字或 IP 找附近的 SuperHive" });
    await user.type(search, "MACBOOK");
    expect(screen.getAllByRole("button", { name: /^邀请 / })).toHaveLength(1);
    expect(screen.getByText("小王的 MacBook")).toBeTruthy();
    await user.clear(search);
    await user.type(search, "192.168.2.3");
    expect(screen.getByText("会议室 3 号")).toBeTruthy();
    expect(screen.queryByText("小王的 MacBook")).toBeNull();
    await user.clear(search);
    await user.type(search, "前台");
    expect(screen.getByText("没有名字或 IP 里带「前台」的。")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /^邀请 / })).toHaveLength(0);
    // 搜着的时候有几台下线了：框还在，打的字也还在
    act(() => emitNearbyEvent({ type: "nearby.peers", peers: manyPeers(2) }));
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("前台");
    await user.clear(search);
    expect(screen.getAllByRole("button", { name: /^邀请 / })).toHaveLength(2);
  });

  it("列出附近的人，点「邀请」用面板顶部选好的有效期和开关发过去；悬停写明按上面的设置、多久内有效", async () => {
    const user = userEvent.setup();
    const onSent = vi.fn();
    const calls = stubFetch((url, init) => {
      if (isPeerList(url)) return { body: { state: STATE, peers: [PEER], browsing: true } };
      if (url.endsWith(`/api/nearby/peers/${PEER.id}/invite`) && init?.method === "POST")
        return { status: 201, body: { invite: directed() } };
      return undefined;
    });
    render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents
        showTrace={false}
        showFiles={false}
        inviter="rd-mini"
        invites={[]}
        onSent={onSent}
      />,
    );
    expect(await screen.findByText("小王的 MacBook")).toBeTruthy();
    expect(screen.getByText("192.168.1.33 · bbbb")).toBeTruthy();
    const invite = screen.getByRole("button", { name: "邀请 小王的 MacBook" });
    expect(invite.textContent).toBe("邀请");
    await user.hover(invite);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "按上面的设置邀请 小王的 MacBook，1 小时内有效；对方点「加入」才进来",
    );
    await user.click(invite);
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(calls.find((call) => call.method === "POST")).toEqual({
      url: `http://hive/api/nearby/peers/${PEER.id}/invite`,
      method: "POST",
      body: {
        roomId: "general",
        expiresInMinutes: 60,
        allowAgents: true,
        showTrace: false,
        showFiles: false,
        allowInvite: false,
        inviter: "rd-mini",
      },
    });
  });

  it("邀请过的显示「已邀请，等对方加入」「已加入」、按钮变「再邀请一次」；不收邀请的灰着，没有邀请按钮", async () => {
    stubFetch((url) =>
      isPeerList(url)
        ? {
            body: {
              state: STATE,
              peers: [PEER, { ...PEER, id: "c".repeat(32), name: "老李的 PC", caps: [] }],
              browsing: true,
            },
          }
        : undefined,
    );
    const { rerender } = render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[directed()]}
        onSent={() => {}}
      />,
    );
    expect(await screen.findByText("已邀请，等对方加入")).toBeTruthy();
    expect(screen.getByRole("button", { name: "再邀请 小王的 MacBook 一次" }).textContent).toBe(
      "再邀请一次",
    );
    expect(screen.getAllByRole("button", { name: /^(再)?邀请 / })).toHaveLength(1);
    expect(screen.getByText("不收邀请")).toBeTruthy();
    rerender(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[directed({ uses: 1 })]}
        onSent={() => {}}
      />,
    );
    expect(await screen.findByText("已加入")).toBeTruthy();
    expect(screen.queryByText("已邀请，等对方加入")).toBeNull();
  });

  it("Server 推来新的名单就换上；发送失败把原因写在那一行", async () => {
    const user = userEvent.setup();
    stubFetch((url, init) => {
      if (isPeerList(url)) return { body: { state: STATE, peers: [], browsing: true } };
      if (init?.method === "POST")
        return {
          status: 502,
          body: { error: "连不上 小王的 MacBook（192.168.1.33）。", code: "NEARBY_UNREACHABLE" },
        };
      return undefined;
    });
    render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
    expect(await screen.findByText("正在找附近的 SuperHive…")).toBeTruthy();
    act(() => emitNearbyEvent({ type: "nearby.peers", peers: [PEER] }));
    await user.click(await screen.findByRole("button", { name: "邀请 小王的 MacBook" }));
    expect((await screen.findByRole("alert")).textContent).toContain("连不上");
  });

  it("mDNS 出错（Mac 没给本地网络权限一类）：两个面板都写出原因；在扫时写在找，扫完了才说没找到、给「再扫一遍」", async () => {
    stubFetch(() => ({
      body: {
        state: { ...STATE, blockedReason: "error", error: "send EHOSTUNREACH 224.0.0.251:5353" },
        peers: [],
        browsing: false,
      },
    }));
    const { unmount } = render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
    const invite = await screen.findByText(/^组播用不了：send EHOSTUNREACH/);
    expect(invite.textContent).toContain("本地网络");
    unmount();
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    expect(await screen.findByText(/^组播用不了：send EHOSTUNREACH/)).toBeTruthy();
    // mDNS 出错时 Server 照样挨个问这个网段：问的时候写在找，问完没有才说没找到
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: { ...STATE, blockedReason: "error", error: "bind EADDRINUSE", scanning: true },
      }),
    );
    expect(await screen.findByText("正在找附近的 SuperHive…")).toBeTruthy();
    expect(screen.getByText("正在扫描…", { selector: ".nearby-panel-status" })).toBeTruthy();
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: {
          ...STATE,
          blockedReason: "error",
          error: "bind EADDRINUSE",
          scannedAt: new Date().toISOString(),
        },
      }),
    );
    expect(await screen.findByText("附近没有找到")).toBeTruthy();
    expect(screen.getByText("刚刚扫过")).toBeTruthy();
    expect(screen.getByText(/^组播用不了：bind EADDRINUSE/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "再扫一遍" })).toHaveLength(2);
  });

  it("只听本机地址时说明原因；没有这块功能（老版本 Server）时整块不显示", async () => {
    stubFetch(() => ({
      body: { state: { ...STATE, blockedReason: "loopback" }, peers: [], browsing: false },
    }));
    const { unmount } = render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
    expect(await screen.findByText("这台 Hive 只听本机地址，附近的电脑连不上。")).toBeTruthy();
    // 只听本机时也不给输入地址
    expect(screen.queryByLabelText("对方的地址")).toBeNull();
    unmount();
    stubFetch(() => ({ status: 404, body: { error: "x", code: "NEARBY_DISABLED" } }));
    const { container } = render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
    await waitFor(() => expect(container.innerHTML).toBe(""));
  });
});

describe("按地址找（组播被挡时的兜底）", () => {
  const inviteSection = () => (
    <NearbyInviteSection
      base="http://hive"
      adminToken="t"
      roomId="general"
      minutes={60}
      allowAgents={false}
      showTrace
      invites={[]}
      onSent={() => {}}
    />
  );

  it("「找不到对方？」里按地址添加：输入对方的地址回车就问；问到了写明加了谁、收起小面板，没问到写出原因", async () => {
    const user = userEvent.setup();
    const calls = stubFetch((url, init) => {
      if (isPeerList(url) && init?.method === "POST") {
        const { address } = JSON.parse(String(init.body)) as { address: string };
        return address === "10.0.9.7"
          ? { body: { peer: { ...PEER, address, via: "address" } } }
          : {
              status: 502,
              body: { error: "连不上 10.0.9.8。", code: "NEARBY_ADDRESS_UNREACHABLE" },
            };
      }
      if (isPeerList(url))
        return {
          body: {
            state: { ...STATE, visibility: "always", addresses: ["192.168.1.20:8787"] },
            peers: [],
            browsing: true,
          },
        };
      return undefined;
    });
    render(inviteSection());
    expect(screen.queryByLabelText("对方的地址")).toBeNull();
    const find = await openFind(user);
    const box = within(find).getByLabelText("对方的地址");
    expect(document.activeElement).toBe(box);
    await user.type(box, "10.0.9.8{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe("连不上 10.0.9.8。");
    await user.clear(box);
    await user.type(box, "10.0.9.7");
    await user.click(within(find).getByRole("button", { name: "添加" }));
    expect(await screen.findByText("已添加 小王的 MacBook")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "找不到对方？" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "找不到对方？" }));
    expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
      { address: "10.0.9.8" },
      { address: "10.0.9.7" },
    ]);
  });

  it("扫完了只有挨个地址问到的、一台 mDNS 都没有：提醒组播没收到、找不到人时按地址添加；在扫、有 mDNS 找到的、mDNS 出错时不说", async () => {
    const scanned = { ...STATE, scannedAt: new Date().toISOString() };
    let reply: { state: NearbyState; peers: NearbyPeer[] } = {
      state: scanned,
      peers: [{ ...PEER, via: "scan" }],
    };
    stubFetch((url) => {
      if (isPeerList(url)) return { body: { ...reply, browsing: true } };
      return undefined;
    });
    const hint = /^没收到附近电脑的组播/;
    const { unmount } = render(inviteSection());
    expect((await screen.findByRole("note")).textContent).toMatch(hint);
    // 又扫起来了：先不说
    act(() => emitNearbyEvent({ type: "nearby.state", state: { ...scanned, scanning: true } }));
    await waitFor(() => expect(screen.queryByText(hint)).toBeNull());
    unmount();
    for (const next of [
      // 有一台是 mDNS 找到的：组播通
      {
        state: scanned,
        peers: [
          { ...PEER, via: "mdns" as const },
          { ...PEER, id: "c".repeat(32), via: "scan" as const },
        ],
      },
      // 只有手动加的：可能不在一个网段，说明不了组播
      { state: scanned, peers: [{ ...PEER, via: "address" as const }] },
      // 扫到、转告来的都在别的网段：组播本来就过不了路由器
      {
        state: scanned,
        peers: [
          { ...PEER, via: "scan" as const, otherSubnet: true },
          { ...PEER, id: "c".repeat(32), via: "relay" as const, otherSubnet: true },
        ],
      },
      // 老版本 Server 不带 via
      { state: scanned, peers: [PEER] },
      // mDNS 出错：上面已经有一条
      {
        state: { ...scanned, blockedReason: "error" as const, error: "send EHOSTUNREACH" },
        peers: [{ ...PEER, via: "scan" as const }],
      },
    ]) {
      reply = next;
      const view = render(inviteSection());
      expect((await screen.findAllByText(PEER.name)).length).toBeGreaterThan(0);
      expect(screen.queryByText(hint)).toBeNull();
      view.unmount();
    }
  });

  it("别的网段的（记住的网段里扫到的、转告来的）IP 后面写「其他网段」；一台都没找到时教人按地址添加同事", async () => {
    let peers: NearbyPeer[] = [
      { ...PEER, address: "10.253.212.242", via: "relay", otherSubnet: true },
      { ...PEER, id: "c".repeat(32), name: "隔壁桌", address: "192.168.1.40", via: "scan" },
    ];
    stubFetch((url) => {
      if (isPeerList(url))
        return {
          body: { state: { ...STATE, scannedAt: new Date().toISOString() }, peers, browsing: true },
        };
      return undefined;
    });
    const view = render(inviteSection());
    const far = (await screen.findByText(PEER.name)).closest("li")!;
    expect(far.textContent).toContain("10.253.212.242 · bbbb · 其他网段");
    expect(screen.getByText("隔壁桌").closest("li")!.textContent).not.toContain("其他网段");
    view.unmount();
    peers = [];
    render(inviteSection());
    await screen.findByText("正在找附近的 SuperHive…");
    // 扫完了一台都没有
    act(() => emitNearbyEvent({ type: "nearby.state", state: { ...STATE, scanning: true } }));
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: { ...STATE, scannedAt: new Date().toISOString() },
      }),
    );
    expect(await screen.findByText("附近没有找到")).toBeTruthy();
    expect(
      screen.getByText(
        /^对方要开着「让附近的人看到我」（默认开着）。不在同一网段的同事找不到时，点下面的「找不到对方？」按地址添加，填对方那边的「我的地址」；加过一个，他那个网段的其他人也会出现。/,
      ),
    ).toBeTruthy();
  });

  it("我的地址点一下就复制；别人看不到我时不显示", async () => {
    const user = userEvent.setup();
    let state: NearbyState = { ...STATE, visibility: "always", addresses: ["192.168.1.20:8787"] };
    stubFetch((url) => {
      if (isPeerList(url)) return { body: { state, peers: [], browsing: true } };
      return undefined;
    });
    const { unmount } = render(inviteSection());
    const find = await openFind(user);
    expect(find.textContent).toContain("对方也找不到你时，把这个地址发给对方");
    await user.click(within(find).getByRole("button", { name: "复制我的地址 192.168.1.20:8787" }));
    expect(await navigator.clipboard.readText()).toBe("192.168.1.20:8787");
    unmount();
    state = { ...STATE, visibility: "off", addresses: ["192.168.1.20:8787"] };
    render(inviteSection());
    expect(await screen.findByRole("button", { name: "附近的人看不到你" })).toBeTruthy();
    const hidden = await openFind(user);
    expect(within(hidden).getByLabelText("对方的地址")).toBeTruthy();
    expect(within(hidden).queryByRole("button", { name: /复制我的地址/ })).toBeNull();
  });

  it("面板里直接开关：让附近的人看到我、收邀请、允许别人申请加入，改完套 Server 回的设置", async () => {
    const user = userEvent.setup();
    let state: NearbyState = {
      ...STATE,
      visibility: "always",
      acceptKnocks: true,
      advertising: true,
      addresses: ["192.168.1.20:8787"],
    };
    const calls = stubFetch((url, init) => {
      if (url.endsWith("/api/nearby/settings") && init?.method === "PUT") {
        state = { ...state, ...(JSON.parse(String(init.body)) as Partial<NearbyState>) };
        if (state.visibility === "hour")
          state = { ...state, visibleUntil: "2026-12-11T13:58:00.000Z" };
        return { body: { state } };
      }
      if (isPeerList(url)) return { body: { state, peers: [], browsing: true } };
      return undefined;
    });
    render(inviteSection());
    // 平常只是卡片右下角一句话，点开才是三个开关
    expect(screen.queryByRole("radiogroup", { name: "让附近的人看到我" })).toBeNull();
    const mine = await openMine(user);
    expect(mine.textContent).toContain("和设置 →「这台电脑」→「附近的人」是同一份设置。");
    const visibility = within(mine).getByRole("radiogroup", { name: "让附近的人看到我" });
    expect(
      within(visibility).getByRole("radio", { name: "一直开着" }).getAttribute("aria-checked"),
    ).toBe("true");
    const offers = screen.getByRole("switch", { name: "收邀请" });
    const knocks = screen.getByRole("switch", { name: "允许别人申请加入" });
    expect(offers.getAttribute("aria-checked")).toBe("true");
    expect(knocks.getAttribute("aria-checked")).toBe("true");
    // 点了没变的不发
    await user.click(within(visibility).getByRole("radio", { name: "一直开着" }));
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);

    await user.click(within(visibility).getByRole("radio", { name: "1 小时" }));
    await waitFor(() =>
      expect(
        within(visibility).getByRole("radio", { name: "1 小时" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(screen.getAllByText(/自动关$/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /^附近的人看得到你，.* 自动关$/ })).toBeTruthy();
    await user.click(knocks);
    await waitFor(() => expect(knocks.getAttribute("aria-checked")).toBe("false"));
    await user.click(offers);
    await waitFor(() => expect(offers.getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByRole("button", { name: /· 不收邀请$/ })).toBeTruthy();
    await user.click(within(visibility).getByRole("radio", { name: "关" }));
    // 看不到我了：右下角那一句跟着变，「找不到对方？」里的我的地址收起来
    expect(await screen.findByRole("button", { name: "附近的人看不到你" })).toBeTruthy();
    const find = await openFind(user);
    expect(screen.queryByRole("dialog", { name: "我这台在附近的人那边" })).toBeNull();
    expect(within(find).queryByRole("button", { name: /复制我的地址/ })).toBeNull();
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      { visibility: "hour" },
      { acceptKnocks: false },
      { acceptOffers: false },
      { visibility: "off" },
    ]);
  });

  it("「让附近的人看到我」连按方向键：从刚点的那一项往后走，不等 Server 回来", async () => {
    const user = userEvent.setup();
    let state: NearbyState = { ...STATE, visibility: "off", addresses: ["192.168.1.20:8787"] };
    const calls = stubFetch((url, init) => {
      if (url.endsWith("/api/nearby/settings") && init?.method === "PUT") {
        state = { ...state, ...(JSON.parse(String(init.body)) as Partial<NearbyState>) };
        return { body: { state } };
      }
      if (isPeerList(url)) return { body: { state, peers: [], browsing: true } };
      return undefined;
    });
    render(inviteSection());
    const mine = await openMine(user);
    const group = within(mine).getByRole("radiogroup", { name: "让附近的人看到我" });
    fireEvent.keyDown(group, { key: "ArrowRight" });
    fireEvent.keyDown(group, { key: "ArrowRight" });
    await waitFor(() =>
      expect(
        within(group).getByRole("radio", { name: "一直开着" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      { visibility: "hour" },
      { visibility: "always" },
    ]);
  });

  it("老版本 Server 没有「允许别人申请加入」：面板里不出这个开关", async () => {
    const user = userEvent.setup();
    stubFetch((url) => {
      if (isPeerList(url)) return { body: { state: STATE, peers: [], browsing: true } };
      return undefined;
    });
    render(inviteSection());
    const mine = await openMine(user);
    expect(within(mine).getByRole("switch", { name: "收邀请" })).toBeTruthy();
    expect(within(mine).queryByRole("switch", { name: "允许别人申请加入" })).toBeNull();
  });

  it("复制以后对勾亮一会儿变回去；面板里改开关失败的提示，再改或点刷新时清掉", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      let fail = true;
      let state: NearbyState = { ...STATE, visibility: "always", addresses: ["192.168.1.20:8787"] };
      stubFetch((url, init) => {
        if (url.endsWith("/api/nearby/settings") && init?.method === "PUT")
          return fail ? { status: 500, body: { error: "写不进去" } } : { body: { state } };
        if (url.endsWith("/api/nearby/scan")) return { status: 202, body: { scanning: true } };
        if (isPeerList(url)) return { body: { state, peers: [], browsing: true } };
        return undefined;
      });
      const { unmount } = render(inviteSection());
      await openFind(user);
      const copy = screen.getByRole("button", { name: "复制我的地址 192.168.1.20:8787" });
      await user.click(copy);
      await waitFor(() => expect(copy.querySelector("path")?.getAttribute("d")).toBeTruthy());
      const copied = copy.innerHTML;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(copy.innerHTML).not.toBe(copied);
      unmount();

      state = { ...STATE, visibility: "off", addresses: ["192.168.1.20:8787"] };
      render(inviteSection());
      const mine = await openMine(user);
      await user.click(within(mine).getByRole("radio", { name: "1 小时" }));
      // 提示写在小面板里：在哪儿点的就在哪儿说
      expect(within(mine).getByRole("alert").textContent).toContain("写不进去");
      // 点刷新：提示清掉
      act(() =>
        emitNearbyEvent({
          type: "nearby.state",
          state: { ...state, scannedAt: new Date().toISOString() },
        }),
      );
      await user.click(screen.getAllByRole("button", { name: "再扫一遍" })[0]!);
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      // 再失败一次，再改时先清掉，成功了就不再出
      await openMine(user);
      await user.click(screen.getByRole("radio", { name: "1 小时" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      fail = false;
      state = { ...STATE, visibility: "hour", addresses: ["192.168.1.20:8787"] };
      await user.click(screen.getByRole("radio", { name: "1 小时" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("焦点在地址框的按钮上时按 Esc 也只清字、收起，不关邀请面板", async () => {
    const user = userEvent.setup();
    stubFetch((url, init) => {
      if (isPeerList(url) && init?.method === "POST")
        return {
          status: 502,
          body: { error: "连不上 10.0.9.8。", code: "NEARBY_ADDRESS_UNREACHABLE" },
        };
      if (isPeerList(url)) return { body: { state: STATE, peers: [], browsing: true } };
      return undefined;
    });
    const closed = vi.fn();
    window.addEventListener("keydown", closed);
    try {
      render(inviteSection());
      await openFind(user);
      await user.type(screen.getByLabelText("对方的地址"), "10.0.9.8");
      await user.click(screen.getByRole("button", { name: "添加" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "添加" }));
      await user.keyboard("{Escape}");
      // 清了字「添加」就灰了：焦点回到框里，不掉到页面上
      expect((screen.getByLabelText("对方的地址") as HTMLInputElement).value).toBe("");
      expect(document.activeElement).toBe(screen.getByLabelText("对方的地址"));
      expect(screen.queryByRole("alert")).toBeNull();
      await user.keyboard("{Escape}");
      expect(screen.queryByLabelText("对方的地址")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "找不到对方？" }));
      expect(closed).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    } finally {
      window.removeEventListener("keydown", closed);
    }
  });

  it("「找不到对方？」收起来（Esc、Tab 出去、加上了）焦点回到那个按钮，不掉到页面上；点外面直接收起", async () => {
    const user = userEvent.setup();
    stubFetch((url, init) => {
      if (isPeerList(url) && init?.method === "POST")
        return { body: { peer: { ...PEER, address: "10.0.9.7", via: "address" } } };
      if (isPeerList(url)) return { body: { state: STATE, peers: [], browsing: true } };
      return undefined;
    });
    render(inviteSection());
    const open = () => screen.getByRole("button", { name: "找不到对方？" });
    await openFind(user);
    expect(open().getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "找不到对方？" })).toBeNull();
    expect(document.activeElement).toBe(open());
    expect(open().getAttribute("aria-expanded")).toBe("false");
    // 从第一项往回 Shift+Tab：收起，焦点回到按钮
    await openFind(user);
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(screen.queryByRole("dialog", { name: "找不到对方？" })).toBeNull();
    expect(document.activeElement).toBe(open());
    // 点外面：收起
    await openFind(user);
    await user.click(screen.getByText("正在找附近的 SuperHive…"));
    expect(screen.queryByRole("dialog", { name: "找不到对方？" })).toBeNull();
    await openFind(user);
    await user.type(screen.getByLabelText("对方的地址"), "10.0.9.7{Enter}");
    expect(await screen.findByText("已添加 小王的 MacBook")).toBeTruthy();
    expect(document.activeElement).toBe(open());
  });

  it("名单已经有了、后来一次要名单失败：名单照常列，下面说一声、给重试", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let down = false;
      const calls = stubFetch((url) =>
        isPeerList(url)
          ? down
            ? { status: 500, body: { error: "Server 正在重启" } }
            : { body: { state: STATE, peers: [PEER], browsing: true } }
          : undefined,
      );
      render(inviteSection());
      expect(await screen.findByText("小王的 MacBook")).toBeTruthy();
      down = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect((await screen.findByRole("alert")).textContent).toContain("Server 正在重启");
      expect(screen.getByText("小王的 MacBook")).toBeTruthy();
      expect(screen.getByText("出错了", { selector: ".nearby-panel-status" })).toBeTruthy();
      // 这期间推来的名单照样显示
      act(() =>
        emitNearbyEvent({
          type: "nearby.peers",
          peers: [PEER, { ...PEER, id: "c".repeat(32), name: "前台的 iMac" }],
        }),
      );
      expect(screen.getByText("前台的 iMac")).toBeTruthy();
      // 出错了时点刷新：重新要名单（带 open=1），好了以后红条和「出错了」都消
      down = false;
      const before = calls.length;
      await act(async () => {
        screen.getAllByRole("button", { name: "再扫一遍" })[0]!.click();
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(calls.slice(before).map((call) => call.url)).toEqual([
        "http://hive/api/nearby/peers?open=1",
      ]);
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(screen.queryByText("出错了", { selector: ".nearby-panel-status" })).toBeNull();
      down = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(await screen.findByRole("alert")).toBeTruthy();
      down = false;
      await act(async () => {
        screen.getByRole("button", { name: "重试" }).click();
        await vi.advanceTimersByTimeAsync(10);
      });
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("要名单的响应比推送晚到（扫得极快）：不拿响应里的旧状态盖掉推来的新状态", async () => {
    let release: (() => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!isPeerList(url)) return new Response("{}");
        // 响应里是发出去那一刻的状态：还在扫
        const body = JSON.stringify({
          state: { ...STATE, scanning: true },
          peers: [],
          browsing: true,
        });
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return new Response(body);
      }),
    );
    render(inviteSection());
    await waitFor(() => expect(release).toBeTruthy());
    // 推送先到：已经扫完了
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: { ...STATE, scannedAt: new Date().toISOString() },
      }),
    );
    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    expect(await screen.findByText("刚刚扫过")).toBeTruthy();
    expect(
      (screen.getAllByRole("button", { name: "再扫一遍" })[0] as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("面板刚打开要名单时带 open=1 让 Server 扫一遍；在扫时标题行写着在扫；点刷新再扫一遍", async () => {
    const user = userEvent.setup();
    const calls = stubFetch((url) => {
      if (isPeerList(url))
        return {
          body: {
            state: { ...STATE, addresses: ["192.168.1.20:8787"], scanning: true },
            peers: [],
            browsing: true,
          },
        };
      if (url.endsWith("/api/nearby/scan")) return { status: 202, body: { scanning: true } };
      return undefined;
    });
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    expect(await screen.findByText("正在扫描…", { selector: ".nearby-panel-status" })).toBeTruthy();
    expect(calls.filter((call) => isPeerList(call.url)).map((call) => call.url)).toEqual([
      "http://hive/api/nearby/peers?open=1",
    ]);
    // 在扫的时候刷新按钮点不了
    const refresh = screen.getByRole("button", { name: "正在扫描…" }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: { ...STATE, addresses: ["192.168.1.20:8787"], scannedAt: new Date().toISOString() },
      }),
    );
    expect(await screen.findByText("刚刚扫过")).toBeTruthy();
    await user.click(screen.getAllByRole("button", { name: "再扫一遍" })[0]!);
    await waitFor(() =>
      expect(calls.some((call) => call.url.endsWith("/api/nearby/scan"))).toBe(true),
    );
    // 点了马上转起来，不等 Server 推
    expect(screen.getByText("正在扫描…", { selector: ".nearby-panel-status" })).toBeTruthy();
  });

  it("保活（每 45 秒）不带 open=1，不重扫", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const calls = stubFetch((url) =>
        isPeerList(url) ? { body: { state: STATE, peers: [], browsing: true } } : undefined,
      );
      render(inviteSection());
      await waitFor(() => expect(calls.filter((call) => isPeerList(call.url))).toHaveLength(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(calls.filter((call) => isPeerList(call.url)).map((call) => call.url)).toEqual([
        "http://hive/api/nearby/peers?open=1",
        "http://hive/api/nearby/peers",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("地址框里有字时按 Esc 只清框，再按收起；都不关邀请面板", async () => {
    const user = userEvent.setup();
    stubFetch((url) => {
      if (isPeerList(url)) return { body: { state: STATE, peers: [], browsing: true } };
      return undefined;
    });
    const closed = vi.fn();
    window.addEventListener("keydown", closed);
    try {
      render(inviteSection());
      await openFind(user);
      const box = screen.getByLabelText("对方的地址");
      await user.type(box, "10.0.9.7");
      await user.keyboard("{Escape}");
      expect((box as HTMLInputElement).value).toBe("");
      await user.keyboard("{Escape}");
      expect(screen.queryByLabelText("对方的地址")).toBeNull();
      expect(closed).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    } finally {
      window.removeEventListener("keydown", closed);
    }
  });

  it("卡片能折起来：标题行还写着找到几台，折没折记在本机", async () => {
    const user = userEvent.setup();
    localStorage.removeItem("superhive.nearby-collapsed");
    stubFetch((url) =>
      isPeerList(url) ? { body: { state: STATE, peers: [PEER], browsing: true } } : undefined,
    );
    const { unmount } = render(inviteSection());
    expect(await screen.findByText("小王的 MacBook")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: /^邀请附近的人/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("小王的 MacBook")).toBeNull();
    expect(toggle.textContent).toContain("1");
    unmount();
    render(inviteSection());
    const again = await screen.findByRole("button", { name: /^邀请附近的人/ });
    expect(again.getAttribute("aria-expanded")).toBe("false");
    await user.click(again);
    expect(await screen.findByText("小王的 MacBook")).toBeTruthy();
    localStorage.removeItem("superhive.nearby-collapsed");
  });
});

describe("InviteDialog 里发给附近的人的邀请", () => {
  it("附近的搜索框里有字时按 Esc 只清搜索，不关邀请面板；没字时 Esc 照旧关", async () => {
    const user = userEvent.setup();
    stubFetch((url) =>
      url.includes("/invites")
        ? { body: { invites: [] } }
        : isPeerList(url)
          ? { body: { state: STATE, peers: manyPeers(PEER_SEARCH_MIN), browsing: true } }
          : undefined,
    );
    const onClose = vi.fn();
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#general?invite=${token}`}
        onClose={onClose}
      />,
    );
    const search = (await screen.findByRole("searchbox", {
      name: "按名字或 IP 找附近的 SuperHive",
    })) as HTMLInputElement;
    await user.type(search, "会议室");
    await user.keyboard("{Escape}");
    expect(search.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("邀请附近的人用面板顶部「对方进来后可以」的开关和有效期；有效期没填对时「邀请」灰着", async () => {
    const user = userEvent.setup();
    const calls = stubFetch((url, init) => {
      if (url.includes("/invites")) return { body: { invites: [] } };
      if (url.endsWith(`/api/nearby/peers/${PEER.id}/invite`) && init?.method === "POST")
        return { status: 201, body: { invite: directed() } };
      if (isPeerList(url)) return { body: { state: STATE, peers: [PEER], browsing: true } };
      return undefined;
    });
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        inviter="rd"
        linkFor={(token) => `http://hive/#general?invite=${token}`}
        onClose={() => {}}
      />,
    );
    const invite = await screen.findByRole("button", { name: "邀请 小王的 MacBook" });
    expect(screen.getByRole("heading", { name: "对方进来后可以" })).toBeTruthy();
    expect(screen.getByText("邀请附近的人、邀请链接都按这里的设置")).toBeTruthy();
    await user.click(screen.getByRole("switch", { name: "直接让 Agent 干活" }));
    await user.click(screen.getByRole("switch", { name: "看工作区文件" }));
    await user.click(screen.getByRole("switch", { name: "再邀请别人" }));
    await user.click(screen.getByRole("radio", { name: "永久" }));
    await user.hover(invite);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "按上面的设置邀请 小王的 MacBook，一直有效；对方点「加入」才进来",
    );
    await user.click(invite);
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      roomId: "general",
      expiresInMinutes: null,
      allowAgents: true,
      showTrace: true,
      showFiles: false,
      allowInvite: true,
      inviter: "rd",
    });
    // 自定义有效期清空了：没法按上面的设置发
    await user.click(screen.getByRole("radio", { name: "自定义" }));
    await user.clear(screen.getByLabelText("自定义时长"));
    expect(
      (screen.getByRole("button", { name: /邀请 小王的 MacBook/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("Server 没有附近的人（老版本）：那一块不出现，顶部只说邀请链接按这里的设置", async () => {
    stubFetch((url) =>
      url.includes("/invites")
        ? { body: { invites: [] } }
        : url.includes("/api/nearby")
          ? { status: 404, body: { error: "Not Found" } }
          : undefined,
    );
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#general?invite=${token}`}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("邀请链接按这里的设置")).toBeTruthy();
    expect(screen.queryByText("邀请附近的人")).toBeNull();
    expect(screen.getByRole("button", { name: "生成并复制链接" })).toBeTruthy();
  });

  it("「已发的邀请」里标「发给 xx」，不给复制链接", async () => {
    const user = userEvent.setup();
    stubFetch((url) =>
      url.includes("/invites")
        ? { body: { invites: [directed()] } }
        : isPeerList(url)
          ? { body: { state: STATE, peers: [], browsing: true } }
          : undefined,
    );
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#general?invite=${token}`}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByRole("tab", { name: "已发的邀请 1" }));
    const row = screen.getByText(/发给 小王的 MacBook/).closest("li")!;
    expect(row.textContent).toContain("等对方加入");
    expect(screen.queryByRole("button", { name: "复制链接" })).toBeNull();
    expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy();
  });
});

describe("NearbySettingsGroup", () => {
  it("选「1 小时」发给 Server；改名字点保存", async () => {
    const user = userEvent.setup();
    const calls = stubFetch((url, init) => {
      if (url.endsWith("/api/nearby")) return { body: { state: STATE } };
      if (init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        return {
          body: {
            state: {
              ...STATE,
              ...(patch.visibility === "hour"
                ? {
                    visibility: "hour",
                    advertising: true,
                    visibleUntil: new Date(Date.now() + 3_600_000).toISOString(),
                  }
                : {}),
              ...(typeof patch.name === "string"
                ? { customName: patch.name, name: patch.name }
                : {}),
            },
          },
        };
      }
      return undefined;
    });
    render(<NearbySettingsGroup base="http://hive" authToken="t" lanBlocked={undefined} />);
    await user.click(await screen.findByRole("radio", { name: "1 小时" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ visibility: "hour" }),
    );
    expect(await screen.findByText(/附近的人能看到「rd 的 Mac mini」，.* 自动关/)).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "电脑名" });
    await user.type(input, "前台的 iMac");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "PUT").at(-1)?.body).toEqual({
        name: "前台的 iMac",
      }),
    );
    // 设置页只取设置，不去找附近的人（找会开 mDNS，Mac 上弹本地网络权限）
    expect(calls.some((call) => call.url === "http://hive/api/nearby")).toBe(true);
    expect(calls.some((call) => call.url.includes("/api/nearby/peers"))).toBe(false);
  });

  it("局域网访问关着：给「去打开」，开关点了不发请求", async () => {
    const user = userEvent.setup();
    const openSettings = vi.fn();
    const calls = stubFetch((url) =>
      url.endsWith("/api/nearby") ? { body: { state: STATE } } : undefined,
    );
    render(<NearbySettingsGroup base="http://hive" authToken="t" lanBlocked={{ openSettings }} />);
    expect(await screen.findByText("局域网访问关着，附近的人看不到你。")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "一直开着" }));
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    await user.click(screen.getByRole("button", { name: "去打开" }));
    expect(openSettings).toHaveBeenCalled();
  });
});

describe("NearbyOfferCards", () => {
  const offer: NearbyOffer = {
    id: "offer-1",
    fromId: "b".repeat(32),
    fromName: "rd 的 Mac mini",
    inviter: "rd-mini",
    address: "192.168.1.20",
    roomId: "general",
    roomName: "前端组",
    expiresAt: null,
    dismissAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    receivedAt: new Date().toISOString(),
    url: "http://192.168.1.20:8787/#general?invite=hvi_abc",
  };

  it("写明谁邀请、进哪个房间、从哪台电脑来；按钮是加入 / 忽略 / 不再接收", async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    const open = vi.fn();
    vi.stubGlobal("open", open);
    render(<NearbyOfferCards offers={[offer]} onResolve={onResolve} />);
    expect(screen.getByText("rd-mini（rd 的 Mac mini）邀请你加入房间")).toBeTruthy();
    expect(screen.getByText(/「前端组」 · 永久有效/)).toBeTruthy();
    expect(screen.getByText(/来自 rd 的 Mac mini（192.168.1.20 · bbbb）/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "加入" }));
    // 浏览器里：新标签页打开链接
    expect(open).toHaveBeenCalledWith(offer.url, "_blank", "noopener,noreferrer");
    expect(onResolve).toHaveBeenLastCalledWith(offer, "accept");
    await user.click(screen.getByRole("button", { name: "忽略" }));
    expect(onResolve).toHaveBeenLastCalledWith(offer, "dismiss");
    await user.click(screen.getByRole("button", { name: "不再接收这台的邀请" }));
    expect(onResolve).toHaveBeenLastCalledWith(offer, "block");
  });

  it("桌面端：点「加入」打开「一个面板加入」，链接已经填好", () => {
    const requests: unknown[] = [];
    const off = onJoinDialogRequest((request) => requests.push(request));
    try {
      joinNearbyOffer(offer, { remote: { onJoinRequest: () => () => {} } });
    } finally {
      off();
    }
    expect(requests).toEqual([{ initial: offer.url }]);
  });
});

describe("申请加入：设置", () => {
  it("设置页：「允许别人申请加入」关着时点开发给 Server；老版本 Server（没有这一项）不显示", async () => {
    const user = userEvent.setup();
    const calls = stubFetch((url, init) => {
      if (url.endsWith("/api/nearby"))
        return { body: { state: { ...STATE, visibility: "always", acceptKnocks: false } } };
      if (init?.method === "PUT")
        return { body: { state: { ...STATE, visibility: "always", acceptKnocks: true } } };
      return undefined;
    });
    render(<NearbySettingsGroup base="http://hive" authToken="t" lanBlocked={undefined} />);
    const toggle = await screen.findByRole("switch", { name: /允许别人申请加入/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await user.click(toggle);
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ acceptKnocks: true }),
    );
    cleanup();

    stubFetch((url) => (url.endsWith("/api/nearby") ? { body: { state: STATE } } : undefined));
    render(<NearbySettingsGroup base="http://hive" authToken="t" lanBlocked={undefined} />);
    await screen.findByRole("switch", { name: /收邀请/ });
    expect(screen.queryByRole("switch", { name: /允许别人申请加入/ })).toBeNull();
  });
});

describe("申请加入：房主的卡片", () => {
  const knock: NearbyKnock = {
    id: "knock-1",
    fromId: "b".repeat(32),
    fromName: "小王的 MacBook",
    address: "192.168.1.33",
    name: "xiaowang",
    wantAgents: true,
    code: "438271",
    receivedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  };
  const rooms = [
    { id: "general", name: "前端组" },
    { id: "design", name: "设计组" },
    { id: "ops", name: "运维" },
  ];

  it("写明谁想加入、配对码；默认勾当前房间，可以多选，批准时当前房间放第一个", async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn(async () => undefined);
    const onReject = vi.fn();
    render(
      <NearbyOfferCards
        offers={[]}
        onResolve={vi.fn()}
        knocks={[knock]}
        rooms={rooms}
        currentRoomId="design"
        onApprove={onApprove}
        onReject={onReject}
      />,
    );
    expect(screen.getByText("xiaowang 想加入")).toBeTruthy();
    expect(screen.getByText("438 271")).toBeTruthy();
    expect(screen.getByText(/来自 小王的 MacBook（192.168.1.33 · bbbb）/)).toBeTruthy();
    const design = screen.getByRole("checkbox", { name: "# 设计组" }) as HTMLInputElement;
    expect(design.checked).toBe(true);
    // 对方想带 Agent：默认勾上
    expect(
      (
        screen.getByRole("checkbox", {
          name: /允许对方直接让房间里的 Agent 干活/,
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    // 能不能看工作区文件：和邀请面板一样默认打开（rd-mini #1134）
    const files = screen.getByRole("checkbox", {
      name: /允许对方查看工作区文件和改动/,
    }) as HTMLInputElement;
    expect(files.checked).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "# 前端组" }));
    await user.click(screen.getByRole("button", { name: "批准" }));
    expect(onApprove).toHaveBeenCalledWith(knock, {
      roomIds: ["design", "general"],
      expiresInMinutes: 24 * 60,
      allowAgents: true,
      showTrace: true,
      showFiles: true,
      allowInvite: false,
    });
  });

  it("批准前取消「允许对方查看工作区文件和改动」：批准时带上关", async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn(async () => undefined);
    render(
      <NearbyOfferCards
        offers={[]}
        onResolve={vi.fn()}
        knocks={[knock]}
        rooms={rooms}
        currentRoomId="design"
        onApprove={onApprove}
        onReject={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("checkbox", { name: /允许对方查看工作区文件和改动/ }));
    await user.click(screen.getByRole("button", { name: "批准" }));
    expect(onApprove).toHaveBeenCalledWith(knock, expect.objectContaining({ showFiles: false }));
  });

  it("卡片比房间列表先到：列表来了以后照样默认勾当前房间", () => {
    const props = {
      offers: [],
      onResolve: vi.fn(),
      knocks: [knock],
      currentRoomId: "design",
      onApprove: vi.fn(async () => undefined),
      onReject: vi.fn(),
    };
    const { rerender } = render(<NearbyOfferCards {...props} rooms={[]} />);
    expect((screen.getByRole("button", { name: "批准" }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<NearbyOfferCards {...props} rooms={rooms} />);
    expect((screen.getByRole("checkbox", { name: "# 设计组" }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "批准" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("一个房间都没勾不能批准；批准失败（名字被占）写在卡片上；拒绝、不再接收", async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn(async () => {
      throw new Error("xiaowang 这个名字在 # 前端组 里已经有人用了。");
    });
    const onReject = vi.fn();
    render(
      <NearbyOfferCards
        offers={[]}
        onResolve={vi.fn()}
        knocks={[knock]}
        rooms={rooms}
        currentRoomId="general"
        onApprove={onApprove}
        onReject={onReject}
      />,
    );
    await user.click(screen.getByRole("checkbox", { name: "# 前端组" }));
    expect((screen.getByRole("button", { name: "批准" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "# 前端组" }));
    await user.click(screen.getByRole("button", { name: "批准" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "xiaowang 这个名字在 # 前端组 里已经有人用了。",
    );
    await user.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onReject).toHaveBeenLastCalledWith(knock, false);
    await user.click(screen.getByRole("button", { name: "不再接收这台的申请" }));
    expect(onReject).toHaveBeenLastCalledWith(knock, true);
  });
});

describe("申请加入：加入面板里的附近的 SuperHive", () => {
  const KNOCK_PEER: NearbyPeer = { ...PEER, caps: ["invite", "knock"] };
  const ONLY_INVITES: NearbyPeer = {
    ...PEER,
    id: "c".repeat(32),
    name: "前台的 iMac",
    caps: ["invite"],
  };
  const pending: NearbyOutgoingKnock = {
    id: "out-1",
    peerId: KNOCK_PEER.id,
    peerName: KNOCK_PEER.name,
    address: KNOCK_PEER.address,
    name: "rd",
    wantAgents: true,
    code: "438271",
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  };

  function server(outgoing: NearbyOutgoingKnock[] = []) {
    return stubFetch((url, init) => {
      if (isPeerList(url))
        return { body: { state: STATE, peers: [KNOCK_PEER, ONLY_INVITES], browsing: true } };
      if (url.endsWith("/api/nearby/outgoing")) return { body: { knocks: outgoing } };
      if (url.endsWith("/knock") && init?.method === "POST")
        return { status: 201, body: { knock: pending } };
      return undefined;
    });
  }

  it("找到的多了出搜索框；在搜索框里按回车不会提交外面的加入面板", async () => {
    const user = userEvent.setup();
    stubFetch((url) => {
      if (isPeerList(url))
        return {
          body: {
            state: STATE,
            peers: manyPeers(PEER_SEARCH_MIN, { caps: ["invite", "knock"] }),
            browsing: true,
          },
        };
      if (url.endsWith("/api/nearby/outgoing")) return { body: { knocks: [] } };
      return undefined;
    });
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <NearbyKnockSection
          base="http://hive"
          authToken="t"
          defaultName="rd"
          onApproved={vi.fn()}
        />
      </form>,
    );
    const search = await screen.findByRole("searchbox", { name: "按名字或 IP 找附近的 SuperHive" });
    expect(screen.getAllByRole("button", { name: "用 rd 申请加入" })).toHaveLength(PEER_SEARCH_MIN);
    await user.type(search, "会议室5{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: "用 rd 申请加入" })).toHaveLength(1);
    expect(screen.getByText("会议室 5 号")).toBeTruthy();
    // Esc 先清掉搜索
    await user.keyboard("{Escape}");
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getAllByRole("button", { name: "用 rd 申请加入" })).toHaveLength(PEER_SEARCH_MIN);
  });

  it("展开申请表单时把它整块滚进名单框里（靠下几行的下半截会在框外）", async () => {
    const user = userEvent.setup();
    const scrolled: Array<{ node: Element; options: unknown }> = [];
    // jsdom 没有 scrollIntoView
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element, options: unknown) {
        scrolled.push({ node: this, options });
      },
    });
    try {
      server();
      render(
        <NearbyKnockSection
          base="http://hive"
          authToken="t"
          defaultName="rd"
          onApproved={vi.fn()}
        />,
      );
      await user.click(await screen.findByRole("button", { name: "换个名字或带上 Agent" }));
      const form = screen.getByRole("group", { name: "申请加入" });
      expect(scrolled).toContainEqual({ node: form, options: { block: "nearest" } });
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("开着申请的显示「申请加入」，没开的写「只接受邀请」；点一下就用现在的名字发出去，显示配对码", async () => {
    const user = userEvent.setup();
    const calls = server();
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    expect(await screen.findByText("只接受邀请")).toBeTruthy();
    // 只有开着申请的那一台有按钮
    expect(screen.getAllByRole("button", { name: /申请加入$/ })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "用 rd 申请加入" }));
    // 不问名字、不展开表单
    expect(screen.queryByRole("group", { name: "申请加入" })).toBeNull();
    await waitFor(() =>
      expect(calls.find((call) => call.method === "POST")).toEqual({
        url: `http://hive/api/nearby/peers/${KNOCK_PEER.id}/knock`,
        method: "POST",
        body: { name: "rd", wantAgents: false },
      }),
    );
    expect(await screen.findByText("已向 小王的 MacBook 申请加入，等对方批准")).toBeTruthy();
    expect(screen.getByText(/^用的名字是 rd。/)).toBeTruthy();
    expect(screen.getByText("438 271")).toBeTruthy();
  });

  it("点旁边的笔：换个名字、带上 Agent 再发", async () => {
    const user = userEvent.setup();
    const calls = server();
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    await user.click(await screen.findByRole("button", { name: "换个名字或带上 Agent" }));
    const name = screen.getByLabelText(/^你在对方房间里的名字/) as HTMLInputElement;
    expect(name.value).toBe("rd");
    expect(document.activeElement).toBe(name);
    await user.clear(name);
    await user.type(name, "alice");
    await user.click(screen.getByRole("checkbox", { name: "想带上我的 Agent" }));
    await user.click(screen.getByRole("button", { name: "发送申请" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "POST")?.body).toEqual({
        name: "alice",
        wantAgents: true,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("group", { name: "申请加入" })).toBeNull());
  });

  it("直接发没发出去（对方关了申请、连不上）：展开表单写明原因，名字已经填好，改了能再发", async () => {
    const user = userEvent.setup();
    let fail = true;
    const calls = stubFetch((url, init) => {
      if (isPeerList(url)) return { body: { state: STATE, peers: [KNOCK_PEER], browsing: true } };
      if (url.endsWith("/api/nearby/outgoing")) return { body: { knocks: [] } };
      if (url.endsWith("/knock") && init?.method === "POST") {
        if (fail) {
          fail = false;
          return { status: 409, body: { error: "小王的 MacBook 没开「允许别人申请加入」" } };
        }
        return { status: 201, body: { knock: pending } };
      }
      return undefined;
    });
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    await user.click(await screen.findByRole("button", { name: "用 rd 申请加入" }));
    expect((await screen.findByRole("alert")).textContent).toContain("没开「允许别人申请加入」");
    expect((screen.getByLabelText(/^你在对方房间里的名字/) as HTMLInputElement).value).toBe("rd");
    await user.click(screen.getByRole("button", { name: "发送申请" }));
    expect(await screen.findByText("438 271")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  it("对方报了用户名：名单上大字是用户名、电脑名做标签；申请的状态里也写用户名", async () => {
    const user = userEvent.setup();
    const named: NearbyPeer = { ...KNOCK_PEER, user: "xiaowang" };
    stubFetch((url, init) => {
      if (isPeerList(url)) return { body: { state: STATE, peers: [named], browsing: true } };
      if (url.endsWith("/api/nearby/outgoing")) return { body: { knocks: [] } };
      if (url.endsWith("/knock") && init?.method === "POST")
        return { status: 201, body: { knock: { ...pending, peerUser: "xiaowang" } } };
      return undefined;
    });
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    const title = await screen.findByText("xiaowang");
    expect(title.tagName).toBe("STRONG");
    expect(screen.getByText("小王的 MacBook").closest(".nearby-peer-device")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "用 rd 申请加入" }));
    expect(await screen.findByText("已向 xiaowang 申请加入，等对方批准")).toBeTruthy();
  });

  it("申请表单收起（取消、Esc、发出去了）焦点回到那一行的按钮；Esc 不关加入面板", async () => {
    const user = userEvent.setup();
    server();
    const closed = vi.fn();
    document.addEventListener("keydown", closed);
    try {
      render(
        <NearbyKnockSection
          base="http://hive"
          authToken="t"
          defaultName="rd"
          onApproved={vi.fn()}
        />,
      );
      const edit = () => screen.getByRole("button", { name: "换个名字或带上 Agent" });
      await screen.findByRole("button", { name: "用 rd 申请加入" });
      await user.click(edit());
      await user.click(screen.getByRole("button", { name: "取消" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "用 rd 申请加入" }));
      await user.click(edit());
      expect(document.activeElement).toBe(screen.getByLabelText(/^你在对方房间里的名字/));
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("group", { name: "申请加入" })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "用 rd 申请加入" }));
      expect(closed).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
      await user.click(edit());
      await user.click(screen.getByRole("button", { name: "发送申请" }));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "用 rd 重新申请" })),
      );
      // 直接点的：焦点也留在那一行
      await user.click(screen.getByRole("button", { name: "用 rd 重新申请" }));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "用 rd 重新申请" })),
      );
    } finally {
      document.removeEventListener("keydown", closed);
    }
  });

  it("焦点在申请表单的按钮上时按 Esc 也只收起表单，不关加入面板", async () => {
    const user = userEvent.setup();
    server();
    const closed = vi.fn();
    document.addEventListener("keydown", closed);
    try {
      render(
        <NearbyKnockSection
          base="http://hive"
          authToken="t"
          defaultName="a b"
          onApproved={vi.fn()}
        />,
      );
      await user.click(await screen.findByRole("button", { name: "申请加入" }));
      await user.click(screen.getByRole("button", { name: "发送申请" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "发送申请" }));
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("group", { name: "申请加入" })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "申请加入" }));
      expect(closed).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    } finally {
      document.removeEventListener("keydown", closed);
    }
  });

  it("名字不合规不发", async () => {
    const user = userEvent.setup();
    const calls = server();
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="" onApproved={vi.fn()} />,
    );
    await user.click(await screen.findByRole("button", { name: "申请加入" }));
    await user.type(screen.getByLabelText(/^你在对方房间里的名字/), "a b");
    await user.click(screen.getByRole("button", { name: "发送申请" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("这次发的申请被批准：链接和名字交给面板，那条申请关掉", async () => {
    const user = userEvent.setup();
    const calls = server();
    const onApproved = vi.fn();
    render(
      <NearbyKnockSection
        base="http://hive"
        authToken="t"
        defaultName="rd"
        onApproved={onApproved}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "用 rd 申请加入" }));
    await screen.findByText("438 271");
    const approved = {
      ...pending,
      status: "approved" as const,
      url: "http://192.168.1.33:8787/#general?invite=hvi_abc",
      allowAgents: true,
      rooms: 2,
    };
    act(() => emitNearbyEvent({ type: "nearby.outgoing", knocks: [approved] }));
    await waitFor(() => expect(onApproved).toHaveBeenCalledWith(approved));
    expect(onApproved).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/out-1"))).toBe(
        true,
      ),
    );
  });

  it("以前发的（面板关了又开）：批准了要点「加入」；被拒、没回应的点「知道了」关掉", async () => {
    const user = userEvent.setup();
    const approved = {
      ...pending,
      status: "approved" as const,
      url: "http://192.168.1.33:8787/#general?invite=hvi_abc",
      allowAgents: false,
    };
    server([approved]);
    const onApproved = vi.fn();
    render(
      <NearbyKnockSection
        base="http://hive"
        authToken="t"
        defaultName="rd"
        onApproved={onApproved}
      />,
    );
    expect(await screen.findByText("小王的 MacBook 同意了")).toBeTruthy();
    expect(onApproved).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "加入" }));
    expect(onApproved).toHaveBeenCalledWith(approved);
    cleanup();

    const calls = server([{ ...pending, status: "rejected" }]);
    render(
      <NearbyKnockSection base="http://hive" authToken="t" defaultName="rd" onApproved={vi.fn()} />,
    );
    expect(await screen.findByText("小王的 MacBook 没有同意")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "知道了" }));
    expect(screen.queryByText("小王的 MacBook 没有同意")).toBeNull();
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });
});

describe("扫更多网段", () => {
  const RANGES = ["10.253.0.0/16"];
  const running = (extra: Partial<NonNullable<NearbyState["wideScan"]>> = {}): NearbyState => ({
    ...STATE,
    wideScan: {
      status: "running",
      ranges: RANGES,
      total: 255,
      done: 0,
      found: 0,
      current: "10.253.206.0",
      startedAt: new Date().toISOString(),
      ...extra,
    },
  });
  const ended = (
    status: "done" | "stopped",
    endedAgoMs: number,
    extra: Partial<NonNullable<NearbyState["wideScan"]>> = {},
  ): NearbyState => {
    const endedAt = Date.now() - endedAgoMs;
    return {
      ...STATE,
      wideScan: {
        status,
        ranges: RANGES,
        total: 255,
        done: status === "done" ? 255 : 37,
        found: 3,
        startedAt: new Date(endedAt - 5 * 60_000).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        nextAt: new Date(endedAt + 10 * 60_000).toISOString(),
        ...extra,
      },
    };
  };
  const renderInvite = () =>
    render(
      <NearbyInviteSection
        base="http://hive"
        adminToken="t"
        roomId="general"
        minutes={60}
        allowAgents={false}
        showTrace
        invites={[]}
        onSent={() => {}}
      />,
    );
  const wideCalls = (calls: Array<{ url: string; method: string }>) =>
    calls.filter((call) => call.url.endsWith("/api/nearby/wide-scan"));

  it("时间：今天的写「今天 10:20」，别的天写「12-15 10:20」；网段写成 10.253.x.x", () => {
    const now = new Date(2026, 11, 15, 18, 0).getTime();
    expect(wideTimeText(new Date(2026, 11, 15, 10, 20).getTime(), now)).toBe("今天 10:20");
    expect(wideTimeText(new Date(2026, 11, 14, 9, 5).getTime(), now)).toBe("12-14 09:05");
    expect(wideRangeText(["10.253.0.0/16", "192.168.0.0/16"])).toBe("10.253.x.x / 192.168.x.x");
  });

  it("第一次点：先用一句话说清楚，点「开始」才扫；扫的时候是进度条、正在扫哪一段、找到几台和「停止」；停了以后写上次的结果，10 分钟内按钮灰着", async () => {
    const user = userEvent.setup();
    const calls = stubFetch((url, init) => {
      if (url.endsWith("/api/nearby/wide-scan"))
        return { body: { state: init?.method === "DELETE" ? ended("stopped", 0) : running() } };
      return {
        body: {
          state: { ...STATE, wideScan: { status: "idle", ranges: RANGES } },
          peers: [],
          browsing: true,
        },
      };
    });
    renderInvite();
    await openFind(user);
    expect(
      await screen.findByText("同事在别的网段、名单里没有？可以把整个 10.253.x.x 扫一遍。"),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "扫更多网段" }));
    expect(wideCalls(calls)).toEqual([]);
    expect(
      screen.getByText(
        "会挨个问你所在网络（10.253.x.x）里的每个地址，大约要十几分钟，可以随时停；有的公司安全软件会把这种挨个问当成扫描。",
      ),
    ).toBeTruthy();
    // 取消：回到原样，还是没发
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByText(/会挨个问你所在网络/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "扫更多网段" }));
    await user.click(screen.getByRole("button", { name: "开始" }));
    expect(wideCalls(calls)).toEqual([
      expect.objectContaining({ method: "POST", url: "http://hive/api/nearby/wide-scan" }),
    ]);
    expect(await screen.findByText("正在扫 10.253.206.x · 0/255 段 · 找到 0 台")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "扫更多网段的进度" });
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(screen.getByText(/关掉面板也会接着扫/)).toBeTruthy();
    // 推过来的进度
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: running({ done: 51, found: 4, current: "10.253.180.0" }),
      }),
    );
    expect(screen.getByText("正在扫 10.253.180.x · 51/255 段 · 找到 4 台")).toBeTruthy();
    expect(bar.getAttribute("aria-valuenow")).toBe("20");
    // 平常的扫描插进来、扫更多网段停下来等：Server 不带 current，不再写上一段
    const paused = running({ done: 51, found: 4 });
    delete paused.wideScan!.current;
    act(() => emitNearbyEvent({ type: "nearby.state", state: paused }));
    expect(screen.getByText("等这个网段先扫完 · 51/255 段 · 找到 4 台")).toBeTruthy();
    expect(screen.queryByText(/正在扫 10\.253\.180\.x/)).toBeNull();
    act(() =>
      emitNearbyEvent({
        type: "nearby.state",
        state: running({ done: 52, found: 4, current: "10.253.180.0" }),
      }),
    );
    expect(screen.getByText("正在扫 10.253.180.x · 52/255 段 · 找到 4 台")).toBeTruthy();
    // 停止
    await user.click(screen.getByRole("button", { name: "停止" }));
    expect(wideCalls(calls).map((call) => call.method)).toEqual(["POST", "DELETE"]);
    const stopped = ended("stopped", 0).wideScan!;
    expect(
      await screen.findByText(
        `上次扫到一半停了：${wideTimeText(Date.parse(stopped.endedAt!), Date.now())}，找到 3 台`,
      ),
    ).toBeTruthy();
    const button = screen.getByRole("button", { name: "扫更多网段" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/^刚扫过，\d\d:\d\d 后可以再扫$/)).toBeTruthy();
  });

  it("扫过的：点了直接开始；点得再快也只发一次请求，等 Server 回来之前按钮灰着", async () => {
    let release: (() => void) | undefined;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/nearby/wide-scan")) {
          calls.push(init?.method ?? "GET");
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return new Response(JSON.stringify({ state: running() }));
        }
        return new Response(
          JSON.stringify({ state: ended("done", 30 * 60_000), peers: [], browsing: true }),
        );
      }),
    );
    renderInvite();
    fireEvent.click(await screen.findByRole("button", { name: "找不到对方？" }));
    const button = (await screen.findByRole("button", {
      name: "扫更多网段",
    })) as HTMLButtonElement;
    expect(screen.getByText(/^上次扫完：.*，找到 3 台$/)).toBeTruthy();
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(calls).toEqual(["POST"]));
    expect(screen.queryByText(/会挨个问你所在网络/)).toBeNull();
    expect((screen.getByRole("button", { name: /扫更多网段/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: /扫更多网段/ }));
    expect(calls).toEqual(["POST"]);
    await act(async () => release?.());
    expect(await screen.findByText("正在扫 10.253.206.x · 0/255 段 · 找到 0 台")).toBeTruthy();
    expect(calls).toEqual(["POST"]);
  });

  it("同事扫过同一个网络：写出是谁、什么时候；刚扫过时按钮灰着；老版本 Server、没有能扫的网卡时不出这一块", async () => {
    const heardAt = Date.now() - 60 * 60_000;
    stubFetch(() => ({
      body: {
        state: ended("done", 2 * 60_000, {
          heard: { by: "xiaowang", at: new Date(heardAt).toISOString(), range: "10.253.0.0/16" },
        }),
        peers: [],
        browsing: true,
      },
    }));
    const { unmount } = renderInvite();
    fireEvent.click(await screen.findByRole("button", { name: "找不到对方？" }));
    expect(
      await screen.findByText(
        `同事 xiaowang ${wideTimeText(heardAt, Date.now())} 扫过整个 10.253.x.x，他最近见过的网段会转告过来。`,
      ),
    ).toBeTruthy();
    expect((screen.getByRole("button", { name: "扫更多网段" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    unmount();
    // 老版本 Server：state 里没有 wideScan
    stubFetch(() => ({ body: { state: STATE, peers: [], browsing: true } }));
    const old = renderInvite();
    expect(await screen.findByText("正在找附近的 SuperHive…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "找不到对方？" }));
    expect(screen.getByRole("dialog", { name: "找不到对方？" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "扫更多网段" })).toBeNull();
    old.unmount();
    // 只连着 VPN：没有能扫的
    stubFetch(() => ({
      body: {
        state: { ...STATE, wideScan: { status: "idle", ranges: [] } },
        peers: [],
        browsing: true,
      },
    }));
    renderInvite();
    expect(await screen.findByText("正在找附近的 SuperHive…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "找不到对方？" }));
    expect(screen.getByRole("dialog", { name: "找不到对方？" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "扫更多网段" })).toBeNull();
  });
});
