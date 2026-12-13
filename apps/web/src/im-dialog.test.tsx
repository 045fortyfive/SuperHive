// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ImConnection } from "@superhive/protocol";
import { ImDialog } from "./im-dialog";
import { getLocalePreference, setLocalePreference } from "./i18n";
import { TimeFormatContext } from "./message-time";
import { hoverTooltip } from "./test-hover";

type Route = { method: string; url: string; body?: unknown };

function mockServer(handler: (route: Route) => unknown) {
  const calls: Route[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const route = {
        method: init.method ?? "GET",
        url: url.replace("http://hive", ""),
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      };
      calls.push(route);
      return new Response(JSON.stringify(handler(route)), { status: 200 });
    }),
  );
  return calls;
}

const feishu: ImConnection = {
  id: "11111111-1111-4111-8111-111111111111",
  roomId: "autoclaw-web",
  roomName: "autoclaw-web",
  channel: "feishu",
  ownerName: "rd",
  label: "Autoclaw助手",
  status: "connected",
  level: "mine",
  locale: "zh-CN",
  scope: "all",
  delivery: {
    lastAt: "2026-11-12T10:00:00.000Z",
    lastStatus: "sent",
    lastSentAt: "2026-11-12T10:00:00.000Z",
    pending: 0,
    filtered: 3,
  },
  createdAt: "2026-11-10T00:00:00.000Z",
  lastInboundAt: "2026-11-12T09:00:00.000Z",
};

const wechat: ImConnection = {
  id: "22222222-2222-4222-8222-222222222222",
  roomId: "build",
  roomName: "build",
  channel: "wechat",
  ownerName: "rd",
  label: "个人微信",
  status: "connected",
  level: "all",
  locale: "zh-CN",
  scope: "all",
  attention: "needs_message",
  heldSince: "2026-11-12T10:50:00.000Z",
  delivery: { pending: 5, filtered: 0 },
  createdAt: "2026-11-12T08:00:00.000Z",
};

function renderDialog(rooms = [{ id: "build", name: "build" }]) {
  return render(
    <ImDialog
      base="http://hive"
      adminToken="t"
      roomId="build"
      ownerName="rd"
      rooms={rooms}
      onClose={() => undefined}
    />,
  );
}

describe("我的 IM 连接", () => {
  const original = getLocalePreference();
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    setLocalePreference(original);
  });

  it("不管从哪个房间打开都列出全部连接：状态一眼看清，有问题写明原因和怎么办", async () => {
    const calls = mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [feishu, wechat] };
      return {};
    });
    renderDialog();
    const cards = await screen.findAllByRole("listitem");
    expect(cards).toHaveLength(2);
    // 列的是房主全部连接，不是当前房间的
    expect(calls.some((call) => call.url === "/api/im/connections")).toBe(true);
    expect(calls.some((call) => call.url === "/api/rooms/build/im")).toBe(false);

    const [first, second] = cards as [HTMLElement, HTMLElement];
    expect(within(first).getByText("Autoclaw助手")).toBeTruthy();
    // 两个渠道标记都用官方标识：飞书三色飞鸟，微信是 Simple Icons 的双气泡
    expect(first.querySelector(".im-channel-mark.feishu .feishu-logo")).toBeTruthy();
    expect(second.querySelector(".im-channel-mark .feishu-logo")).toBeNull();
    expect(second.querySelector(".im-channel-mark.wechat .wechat-logo")).toBeTruthy();
    expect(within(first).getByText("正常")).toBeTruthy();
    expect(within(first).getByText("# autoclaw-web")).toBeTruthy();
    expect(within(first).queryByRole("status")).toBeNull();

    expect(within(second).getByText("推送暂停")).toBeTruthy();
    const problem = within(second).getByRole("status");
    expect(problem.textContent).toContain("要你在微信里给机器人发一条消息");
    expect(problem.textContent).toContain("在微信里给「个人微信」随便发一句");
    expect(within(second).getByText(/待发 5 条/)).toBeTruthy();
  });

  it("断开先确认：说清消息不再进房间、凭据会删除；Esc 只关确认，不关 IM 弹窗", async () => {
    const calls = mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: false } };
      if (route.url === "/api/im/connections") return { connections: [feishu] };
      return {};
    });
    const onClose = vi.fn();
    render(
      <ImDialog
        base="http://hive"
        adminToken="t"
        roomId="build"
        ownerName="rd"
        rooms={[{ id: "build", name: "build" }]}
        onClose={onClose}
      />,
    );
    const disconnect = await screen.findByRole("button", { name: "断开" });
    const deleted = () => calls.some((call) => call.method === "DELETE");
    fireEvent.click(disconnect);
    let dialog = await screen.findByRole("alertdialog", { name: "断开这个 IM？" });
    expect(dialog.textContent).toContain("保存的凭据也会删除");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(deleted()).toBe(false);
    fireEvent.click(disconnect);
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "断开" }));
    await waitFor(() => expect(deleted()).toBe(true));
  });

  it("卡片上四项直接是下拉：显示当前值，选了就改默认房间、接收范围、推送档位、语言", async () => {
    const calls = mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: false } };
      if (route.url === "/api/im/connections") return { connections: [feishu] };
      return feishu;
    });
    renderDialog([
      { id: "build", name: "build" },
      { id: "autoclaw-web", name: "autoclaw-web" },
    ]);
    const room = await screen.findByRole("combobox", { name: "默认房间" });
    // 不用展开：当前值直接显示在下拉上
    expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
    expect(room.textContent).toContain("# autoclaw-web");
    const pick = async (combobox: string, option: RegExp) => {
      fireEvent.click(screen.getByRole("combobox", { name: combobox }));
      fireEvent.click(await screen.findByRole("option", { name: option }));
    };
    await pick("默认房间", /^# build/);
    // 默认档（没手动选过时按它推）名称后面标「（默认）」，只标那一档
    fireEvent.click(screen.getByRole("combobox", { name: "推送档位" }));
    expect(await screen.findByRole("option", { name: /^全部消息（默认）/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /^与我相关/ }).textContent).not.toContain("（默认）");
    fireEvent.click(screen.getByRole("option", { name: /^全部 Agent/ }));
    await pick("接收哪些房间", /^仅默认房间/);
    await pick("机器人语言", /^English/);
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
        { roomId: "build" },
        { level: "agents" },
        { scope: "current" },
        { locale: "en" },
      ]),
    );
    expect(calls.find((call) => call.body && "roomId" in (call.body as object))?.url).toBe(
      `/api/im/connections/${feishu.id}/room`,
    );
  });

  it("推送档位下拉按渠道标「（默认）」：个人微信标在「与我相关」上", async () => {
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: false }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [wechat] };
      return wechat;
    });
    renderDialog([{ id: "build", name: "build" }]);
    fireEvent.click(await screen.findByRole("combobox", { name: "推送档位" }));
    expect(await screen.findByRole("option", { name: /^与我相关（默认）/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /^全部消息/ }).textContent).not.toContain("（默认）");
  });

  it.each(["zh-CN", "en"] as const)(
    "%s：跨房间全部推送默认关闭，开关保存且说明过滤范围和摘要频率",
    async (locale) => {
      setLocalePreference(locale);
      let connection: ImConnection = { ...feishu, level: "all" };
      const calls = mockServer((route) => {
        if (route.url === "/api/im/channels")
          return { feishu: { enabled: true }, wechat: { enabled: false } };
        if (route.url === "/api/im/connections") return { connections: [connection] };
        if (route.url.endsWith("/cross-room-all"))
          connection = { ...connection, ...(route.body as { crossRoomAll: boolean }) };
        return connection;
      });
      renderDialog();
      const label = locale === "en" ? "Include all messages from other rooms" : "其它房间也推全部";
      const toggle = await screen.findByRole("switch", { name: new RegExp(label) });
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(
        screen.getByText(
          locale === "en"
            ? /All levels exclude scheduled trigger notes/
            : /所有档位均不推定时触发备忘/,
        ),
      ).toBeTruthy();
      expect(
        screen.getByText(locale === "en" ? /around 20 per hour/ : /约 20 张\/小时/),
      ).toBeTruthy();
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(
          screen.getByRole("switch", { name: new RegExp(label) }).getAttribute("aria-checked"),
        ).toBe("true"),
      );
      expect(calls.find((route) => route.method === "POST")).toMatchObject({
        url: `/api/im/connections/${feishu.id}/cross-room-all`,
        body: { crossRoomAll: true },
      });
      fireEvent.click(screen.getByRole("switch", { name: new RegExp(label) }));
      await waitFor(() => expect(connection.crossRoomAll).toBe(false));
    },
  );

  it.each([
    { level: "mine", scope: "all" },
    { level: "all", scope: "current" },
  ] as const)("跨房间开关仅在 all 档且接收所有房间时出现：%o", async (setting) => {
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: false } };
      if (route.url === "/api/im/connections") return { connections: [{ ...feishu, ...setting }] };
      return feishu;
    });
    renderDialog();
    await screen.findByText("Autoclaw助手");
    expect(screen.queryByRole("switch", { name: /其它房间也推全部/ })).toBeNull();
  });

  it.each(["zh-CN", "en"] as const)(
    "%s：自动分房间默认开，开关保存，说明会在本机调小模型",
    async (locale) => {
      setLocalePreference(locale);
      let connection: ImConnection = { ...feishu };
      const calls = mockServer((route) => {
        if (route.url === "/api/im/channels")
          return { feishu: { enabled: true }, wechat: { enabled: false } };
        if (route.url === "/api/im/connections") return { connections: [connection] };
        if (route.url.endsWith("/auto-route"))
          connection = { ...connection, ...(route.body as { autoRoute: boolean }) };
        return connection;
      });
      renderDialog();
      const label = locale === "en" ? "Auto room routing" : "自动分房间";
      const toggle = await screen.findByRole("switch", { name: new RegExp(label) });
      // 旧连接没有这个字段：按开显示
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle.textContent).toMatch(
        locale === "en" ? /small-model call/ : /Claude Code 小模型/,
      );
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(
          screen.getByRole("switch", { name: new RegExp(label) }).getAttribute("aria-checked"),
        ).toBe("false"),
      );
      expect(calls.find((route) => route.method === "POST")).toMatchObject({
        url: `/api/im/connections/${feishu.id}/auto-route`,
        body: { autoRoute: false },
      });
    },
  );

  it("还没有连接时显示引导；新增连接单独一步：个人微信先确认风险再扫码", async () => {
    const calls = mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [] };
      if (route.url.endsWith("/im/login"))
        return {
          id: "33333333-3333-4333-8333-333333333333",
          channel: "wechat",
          roomId: "build",
          status: "waiting_scan",
          qrDataUrl: "data:image/png;base64,AAAA",
        };
      return {};
    });
    renderDialog();
    expect(await screen.findByText("还没有连接 IM")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "连接个人微信" }));
    expect(screen.getByRole("heading", { name: "新增 IM 连接" })).toBeTruthy();
    const wechatOption = screen.getByRole("radio", { name: /个人微信/ });
    expect(wechatOption.getAttribute("aria-checked")).toBe("true");
    // 选渠道这一步也用官方微信标识
    expect(wechatOption.querySelector(".im-channel-mark.wechat .wechat-logo")).toBeTruthy();
    const start = screen.getByRole("button", { name: "扫码连接个人微信" });
    expect(start).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(start);
    expect(await screen.findByAltText("个人微信扫码二维码")).toBeTruthy();
    expect(calls.find((call) => call.url.endsWith("/im/login"))?.body).toEqual({
      channel: "wechat",
      ownerName: "rd",
      // 机器人先说网页当前的语言
      locale: "zh-CN",
      acceptRisk: true,
    });
    // 返回列表时放弃扫码
    fireEvent.click(screen.getByRole("button", { name: "返回连接列表" }));
    await waitFor(() =>
      expect(
        calls.some((call) => call.method === "DELETE" && call.url.includes("/im/logins/")),
      ).toBe(true),
    );
  });

  it("从状态栏角标点进来：滚到要处理的那张卡片并标出来", async () => {
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [feishu, wechat] };
      return {};
    });
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(
      <ImDialog
        base="http://hive"
        adminToken="t"
        roomId="build"
        ownerName="rd"
        focusId={wechat.id}
        onClose={() => undefined}
      />,
    );
    const cards = await screen.findAllByRole("listitem");
    const target = cards.find((card) => card.getAttribute("data-id") === wechat.id)!;
    await waitFor(() => expect(target.className).toContain("focused"));
    expect(cards.find((card) => card !== target)!.className).not.toContain("focused");
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("旧版扫码的飞书连接：标成可更新授权，写明缺什么、现在怎么替代；「更新授权」只更新这个机器人，扫完按最新连接核对", async () => {
    const old: ImConnection = { ...feishu, missingCapabilities: ["groupEvents", "futureThing"] };
    let upgraded = false;
    const loginId = "44444444-4444-4444-8444-444444444444";
    const calls = mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections")
        return { connections: [upgraded ? feishu : old, wechat] };
      if (route.url.endsWith("/im/login"))
        return { id: loginId, channel: "feishu", roomId: "build", status: "waiting_scan" };
      if (route.url === `/api/im/logins/${loginId}`) {
        upgraded = true;
        return {
          id: loginId,
          channel: "feishu",
          roomId: "build",
          status: "succeeded",
          connectionId: feishu.id,
        };
      }
      return {};
    });
    renderDialog();
    await screen.findByText("Autoclaw助手");
    const card = document.querySelector<HTMLElement>(`li[data-id="${feishu.id}"]`)!;
    expect(card.className).toContain("info");
    expect(within(card).getByText("可更新授权")).toBeTruthy();
    const problem = within(card).getByRole("status");
    // 缺的每一项：现在怎么替代；服务端比网页新、网页认不出的也照样列出
    expect(problem.textContent).toContain("要有人在群里 @机器人");
    expect(problem.textContent).toContain("新版的功能（futureThing）还没开通");
    expect(problem.textContent).toContain("设置都保留");
    // 正常的个人微信连接没有这个按钮
    const other = document.querySelector<HTMLElement>(`li[data-id="${wechat.id}"]`)!;
    expect(within(other).queryByRole("button", { name: "更新授权" })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "更新授权" }));
    expect(screen.getByRole("heading", { name: "更新授权" })).toBeTruthy();
    // 只认这个机器人：不让选渠道
    expect(screen.queryByRole("radiogroup", { name: "渠道" })).toBeNull();
    expect(screen.getByText(/同意给「Autoclaw助手」新增的权限和事件/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "扫码更新授权" }));
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith("/im/login"))?.body).toEqual({
        channel: "feishu",
        ownerName: "rd",
        locale: "zh-CN",
        upgradeId: feishu.id,
      }),
    );
    // 扫完先刷新连接再出结果：新功能都开通了
    expect(
      await screen.findByText("「Autoclaw助手」已更新授权", undefined, { timeout: 3_000 }),
    ).toBeTruthy();
    expect(screen.getByText("新功能都开通了，原来的设置没变。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    const back = await waitFor(() => {
      const item = document.querySelector<HTMLElement>(`li[data-id="${feishu.id}"]`);
      expect(item).toBeTruthy();
      return item!;
    });
    expect(within(back).getByText("正常")).toBeTruthy();
    expect(within(back).queryByRole("button", { name: "更新授权" })).toBeNull();
  });

  it("从状态栏「可更新授权」点进来：直接是这条连接的更新授权页，写明这次开通什么；返回列表时标出它", async () => {
    const old: ImConnection = {
      ...feishu,
      missingCapabilities: ["groupEvents", "cardCallbacks"],
    };
    const calls = mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [wechat, old] };
      if (route.url.endsWith("/im/login"))
        return { id: "l1", channel: "feishu", roomId: "build", status: "waiting_scan" };
      return {};
    });
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(
      <ImDialog
        base="http://hive"
        adminToken="t"
        roomId="build"
        ownerName="rd"
        focusId={old.id}
        upgrade
        onClose={() => undefined}
      />,
    );
    expect(screen.getByRole("heading", { name: "更新授权" })).toBeTruthy();
    expect(await screen.findByText("这次开通：群自动接入、卡片按钮")).toBeTruthy();
    expect(screen.getByText(/同意给「Autoclaw助手」新增的权限和事件/)).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "渠道" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "扫码更新授权" }));
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith("/im/login"))?.body).toMatchObject({
        channel: "feishu",
        upgradeId: old.id,
      }),
    );
    // 返回列表：滚到这张卡片并标出来
    fireEvent.click(screen.getByRole("button", { name: "返回连接列表" }));
    const card = await waitFor(() => {
      const item = document.querySelector<HTMLElement>(`li[data-id="${old.id}"]`);
      expect(item?.className).toContain("focused");
      return item!;
    });
    expect(within(card).getByRole("button", { name: "更新授权" })).toBeTruthy();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("从状态栏点进来时那条已经不用更新（别处更新过）：回到连接列表", async () => {
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [feishu] };
      return {};
    });
    Element.prototype.scrollIntoView = vi.fn();
    render(
      <ImDialog
        base="http://hive"
        adminToken="t"
        roomId="build"
        ownerName="rd"
        focusId={feishu.id}
        upgrade
        onClose={() => undefined}
      />,
    );
    // 连接读到之前不放扫码按钮，免得给已经更新过的机器人再扫一次
    expect(screen.getByText("正在加载…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "扫码更新授权" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "IM 连接" })).toBeTruthy();
    expect(within(await screen.findByRole("listitem")).getByText("正常")).toBeTruthy();
  });

  it("更新授权扫完还缺：不说开通了，列出还缺的", async () => {
    const old: ImConnection = { ...feishu, missingCapabilities: ["groupEvents"] };
    const loginId = "55555555-5555-4555-8555-555555555555";
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: false } };
      if (route.url === "/api/im/connections") return { connections: [old] };
      if (route.url.endsWith("/im/login"))
        return { id: loginId, channel: "feishu", roomId: "build", status: "waiting_scan" };
      if (route.url === `/api/im/logins/${loginId}`)
        return { id: loginId, channel: "feishu", roomId: "build", status: "succeeded" };
      return {};
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "更新授权" }));
    fireEvent.click(screen.getByRole("button", { name: "扫码更新授权" }));
    expect(
      await screen.findByText(/还有没开通的：群：拉进群不会自动接入/, undefined, {
        timeout: 3_000,
      }),
    ).toBeTruthy();
    expect(screen.queryByText("新功能都开通了，原来的设置没变。")).toBeNull();
  });

  it("连接不正常时不显示更新授权，先处理眼前的问题", async () => {
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: false } };
      if (route.url === "/api/im/connections")
        return {
          connections: [{ ...feishu, status: "paused", missingCapabilities: ["groupEvents"] }],
        };
      return {};
    });
    renderDialog();
    expect(await screen.findByText("已暂停")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更新授权" })).toBeNull();
  });

  it("关闭个人微信时新增连接只有飞书", async () => {
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: false } };
      if (route.url === "/api/im/connections") return { connections: [feishu] };
      return {};
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "新增连接" }));
    expect(screen.getByRole("radio", { name: /飞书/ })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /个人微信/ })).toBeNull();
  });

  it("英文界面：状态、原因和服务端的结构化文案都按网页语言显示", async () => {
    setLocalePreference("en");
    const expired: ImConnection = {
      ...wechat,
      attention: "relogin",
      status: "error",
      detail: "微信登录已过期，请重新扫码连接。",
      detailText: { key: "error.im.wechatExpired" },
    };
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections") return { connections: [expired, feishu] };
      return {};
    });
    renderDialog();
    const [card] = (await screen.findAllByRole("listitem")) as [HTMLElement];
    expect(within(card).getByText("Scan again", { selector: ".im-health" })).toBeTruthy();
    expect(within(card).getByRole("status").textContent).toContain(
      "Your WeChat sign-in expired. Scan the QR code again to reconnect.",
    );
    expect(screen.queryByText(/微信登录已过期/)).toBeNull();
    // 「重新扫码」直接进新增连接，渠道选好
    fireEvent.click(within(card).getByRole("button", { name: "Scan again" }));
    expect(
      screen.getByRole("radio", { name: /Personal WeChat|WeChat/ }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("卡片上的时间带上哪天（原来别的天只写月日、不写昨天），跟 12/24 小时制；悬停看完整日期", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 17, 13));
    // 本地时间构造：测试机在哪个时区都一样
    const local = (d: number, h: number, min: number) =>
      new Date(2026, 11, d, h, min).toISOString();
    mockServer((route) => {
      if (route.url === "/api/im/channels")
        return { feishu: { enabled: true }, wechat: { enabled: true } };
      if (route.url === "/api/im/connections")
        return {
          connections: [
            {
              ...feishu,
              lastInboundAt: local(5, 9, 0),
              delivery: { ...feishu.delivery, lastSentAt: local(4, 22, 10) },
            },
            { ...wechat, heldSince: local(3, 10, 50) },
          ],
        };
      return {};
    });
    try {
      render(
        <TimeFormatContext.Provider value="24h">
          <ImDialog
            base="http://hive"
            adminToken="t"
            roomId="build"
            ownerName="rd"
            rooms={[{ id: "build", name: "build" }]}
            onClose={() => undefined}
          />
        </TimeFormatContext.Provider>,
      );
      const [first, second] = (await screen.findAllByRole("listitem")) as [
        HTMLElement,
        HTMLElement,
      ];
      const activity = first.querySelector(".im-card-activity")!;
      expect(activity.textContent).toBe("最近收到 09:00 · 最近推送成功 昨天 22:10");
      // 悬停提示等的是真计时器
      vi.useRealTimers();
      expect(await hoverTooltip(within(first).getByText("最近推送成功 昨天 22:10"))).toBe(
        "2026年12月4日 星期五 22:10",
      );
      expect(within(second).getByText("（前天 10:50 起）")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
