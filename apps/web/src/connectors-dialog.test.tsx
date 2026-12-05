// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Mailbox } from "@superhive/protocol";
import { ConnectorsDialog, connectorIssueCount } from "./connectors-dialog";
import { TimeFormatContext } from "./message-time";
import { hoverTooltip } from "./test-hover";

type Route = { method: string; url: string; body?: unknown };

function mockServer(handler: (route: Route) => { status?: number; body: unknown }) {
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
      const result = handler(route);
      return new Response(JSON.stringify(result.body), { status: result.status ?? 200 });
    }),
  );
  return calls;
}

const qq: Mailbox = {
  id: "11111111-1111-4111-8111-111111111111",
  channel: "qqmail",
  address: "bot@qq.com",
  roomId: "build",
  roomName: "build",
  rooms: [{ id: "build", name: "build" }],
  allRooms: false,
  ownerName: "rd",
  notify: "all",
  status: "connected",
  createdAt: "2026-11-22T06:00:00.000Z",
};

function renderDialog(onClose: () => void = () => undefined) {
  return render(
    <ConnectorsDialog
      base="http://hive"
      adminToken="t"
      roomId="build"
      ownerName="rd"
      rooms={[
        { id: "build", name: "build" },
        { id: "ops", name: "ops" },
      ]}
      onClose={onClose}
    />,
  );
}

describe("连接器", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("目录里选一个邮箱进入详情页连接：填错家的地址当场提示，连上后列在详情和目录里；能搜索", async () => {
    let mailboxes: Mailbox[] = [];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.url === "/api/rooms/build/mail") {
        mailboxes = [qq];
        return { status: 201, body: qq };
      }
      return { body: {} };
    });
    renderDialog();
    expect(await screen.findByRole("heading", { name: "连接器" })).toBeTruthy();
    const group = screen.getByRole("list", { name: "邮箱" });
    expect(
      within(group)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      expect.stringContaining("QQ 邮箱"),
      expect.stringContaining("网易邮箱"),
      expect.stringContaining("Gmail"),
    ]);
    fireEvent.click(within(group).getByRole("button", { name: /QQ 邮箱/ }));
    // 还没连过：详情页直接给连接表单，带介绍；整页就是这张表单，没有「取消」，用左上角返回
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    expect(screen.getByText(/让 Agent 帮你查邮件/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("邮箱地址"));
    expect(screen.getByRole("link", { name: "怎么生成授权码" }).getAttribute("href")).toContain(
      "mail.qq.com",
    );
    const connect = screen.getByRole("button", { name: "连接 QQ 邮箱" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("邮箱地址"), { target: { value: "rd@163.com" } });
    fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "abcdefgh" } });
    expect(screen.getByText(/这里只能填 qq.com/)).toBeTruthy();
    expect(connect.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("邮箱地址"), { target: { value: "bot@qq.com" } });
    expect(connect.disabled).toBe(false);
    fireEvent.click(connect);
    // 连上后留在详情页，列出已连接的账号；目录里的卡片标上「已连接 1」
    const done = await screen.findByRole("list", { name: "已连接的账号" });
    expect(within(done).getByText("bot@qq.com")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回连接器" }));
    expect(
      within(screen.getByRole("list", { name: "邮箱" })).getByRole("button", { name: /QQ 邮箱/ })
        .textContent,
    ).toContain("已连接 1");
    // 搜索
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索连接器" }), {
      target: { value: "gmail" },
    });
    expect(
      within(screen.getByRole("list", { name: "邮箱" })).getAllByRole("listitem"),
    ).toHaveLength(1);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索连接器" }), {
      target: { value: "github" },
    });
    expect(screen.getByText("没有找到「github」")).toBeTruthy();
    expect(calls.find((call) => call.url === "/api/rooms/build/mail")?.body).toEqual({
      channel: "qqmail",
      ownerName: "rd",
      address: "bot@qq.com",
      password: "abcdefgh",
    });
  });

  it("搜索框的「清除」和打字一样：关掉详情、从「已连接」切回「全部连接器」", async () => {
    mockServer(() => ({ body: { enabled: true, mailboxes: [qq] } }));
    renderDialog();
    const search = (await screen.findByRole("searchbox", {
      name: "搜索连接器",
    })) as HTMLInputElement;
    await screen.findByRole("list", { name: "邮箱" });
    fireEvent.change(search, { target: { value: "qq" } });
    // 有字时切到「已连接」，再点「清除」：回到「全部连接器」，框里清空
    fireEvent.click(screen.getByRole("tab", { name: /已连接/ }));
    expect(screen.getByRole("tab", { name: /已连接/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(search.value).toBe("");
    expect(screen.getByRole("tab", { name: /全部连接器/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    // 在详情页里清除：详情关上，回到目录
    fireEvent.change(search, { target: { value: "qq" } });
    fireEvent.click(
      within(screen.getByRole("list", { name: "邮箱" })).getByRole("button", { name: /QQ 邮箱/ }),
    );
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.queryByRole("heading", { name: "QQ 邮箱" })).toBeNull();
    expect(screen.getByRole("list", { name: "邮箱" })).toBeTruthy();
  });

  it("已有账号：标题只留一行，「连接另一个账号」进得了表单，取消回到账号列表，连上后列出两个", async () => {
    const second: Mailbox = {
      ...qq,
      id: "33333333-3333-4333-8333-333333333333",
      address: "ops@foxmail.com",
    };
    let mailboxes: Mailbox[] = [qq];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.url === "/api/rooms/build/mail") {
        mailboxes = [qq, second];
        return { status: 201, body: second };
      }
      return { body: {} };
    });
    renderDialog();
    fireEvent.click(
      within(await screen.findByRole("list", { name: "邮箱" })).getByRole("button", {
        name: /QQ 邮箱/,
      }),
    );
    // 连过的先看账号列表：没有大段介绍和醒目的主按钮
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    expect(screen.queryByText(/让 Agent 帮你查邮件/)).toBeNull();
    expect(screen.queryByRole("button", { name: "连接账号" })).toBeNull();
    expect(
      within(screen.getByRole("list", { name: "已连接的账号" })).getByText("bot@qq.com"),
    ).toBeTruthy();
    const add = screen.getByRole("button", { name: "连接另一个账号" });
    expect(add.className).not.toContain("btn-primary");

    fireEvent.click(add);
    const address = screen.getByLabelText("邮箱地址") as HTMLInputElement;
    expect(address.value).toBe("");
    expect(address.readOnly).toBe(false);
    expect(document.activeElement).toBe(address);
    expect(screen.getByRole("heading", { name: "连接另一个账号" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "已连接的账号" })).toBeNull();
    fireEvent.change(address, { target: { value: "half@qq" } });

    // 取消：回到账号列表，焦点回到「连接另一个账号」；再进来表单是空的
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(screen.getByRole("list", { name: "已连接的账号" })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "连接另一个账号" })),
    );
    fireEvent.click(screen.getByRole("button", { name: "连接另一个账号" }));
    expect((screen.getByLabelText("邮箱地址") as HTMLInputElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("邮箱地址"), {
      target: { value: "ops@foxmail.com" },
    });
    fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "abcdefgh" } });
    fireEvent.click(screen.getByRole("button", { name: "连接 QQ 邮箱" }));
    const list = await screen.findByRole("list", { name: "已连接的账号" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("ops@foxmail.com")).toBeTruthy();
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(calls.find((call) => call.url === "/api/rooms/build/mail")?.body).toMatchObject({
      channel: "qqmail",
      address: "ops@foxmail.com",
    });
  });

  it("更新授权码走同一张表单：地址不能改、能取消；从哪进来就回到哪", async () => {
    const broken: Mailbox = {
      ...qq,
      roomId: "ops",
      roomName: "ops",
      status: "error",
      detail: "邮箱登录失败",
      detailText: { key: "error.mail.authFailed" },
    };
    let mailboxes: Mailbox[] = [broken];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.url === "/api/rooms/ops/mail") {
        mailboxes = [qq];
        return { status: 201, body: qq };
      }
      return { body: {} };
    });
    renderDialog();

    // 详情页里点：取消回到这个连接器的账号列表
    fireEvent.click(
      within(await screen.findByRole("list", { name: "邮箱" })).getByRole("button", {
        name: /QQ 邮箱/,
      }),
    );
    const detailCard = within(screen.getByRole("list", { name: "已连接的账号" })).getByRole(
      "listitem",
    );
    fireEvent.click(within(detailCard).getByRole("button", { name: "更新授权码" }));
    const address = screen.getByLabelText("邮箱地址") as HTMLInputElement;
    expect(address.value).toBe("bot@qq.com");
    expect(address.readOnly).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("授权码"));
    expect(screen.getByRole("heading", { name: "更新授权码" })).toBeTruthy();
    // 绑定的房间和提醒都保留，不再讲「连上之后先在哪个房间可用」
    expect(screen.queryByText("连上之后")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(screen.getByRole("list", { name: "已连接的账号" })).toBeTruthy();

    // 「已连接」页里点：取消回到「已连接」
    fireEvent.click(screen.getByRole("tab", { name: /已连接/ }));
    const card = () =>
      within(screen.getByRole("list", { name: "已连接的连接器" })).getByRole("listitem");
    fireEvent.click(within(card()).getByRole("button", { name: "更新授权码" }));
    expect(screen.getByRole("heading", { name: "QQ 邮箱" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("list", { name: "已连接的连接器" })).toBeTruthy();

    // 再进来填好提交：发到原来的提醒房间，成功后也回到「已连接」
    fireEvent.click(within(card()).getByRole("button", { name: "更新授权码" }));
    fireEvent.change(screen.getByLabelText("授权码"), { target: { value: "newcode1" } });
    fireEvent.click(screen.getByRole("button", { name: "更新授权码" }));
    await waitFor(() =>
      expect(within(card()).getByText("正常", { selector: ".im-health" })).toBeTruthy(),
    );
    expect(screen.queryByLabelText("邮箱地址")).toBeNull();
    expect(calls.find((call) => call.url === "/api/rooms/ops/mail")?.body).toEqual({
      channel: "qqmail",
      ownerName: "rd",
      address: "bot@qq.com",
      password: "newcode1",
    });
  });

  it("卡片上改绑定房间、关提醒；授权码失效时按钮是「更新授权码」", async () => {
    const broken: Mailbox = {
      ...qq,
      id: "22222222-2222-4222-8222-222222222222",
      channel: "gmail",
      address: "bot@gmail.com",
      status: "error",
      detail: "邮箱登录失败",
      detailText: { key: "error.mail.authFailed" },
    };
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes: [qq, broken] } };
      return { body: qq };
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const [first, second] = within(
      await screen.findByRole("list", { name: "已连接的连接器" }),
    ).getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(within(first).getByText("正常")).toBeTruthy();
    fireEvent.click(within(first).getByRole("combobox", { name: "新邮件提醒" }));
    fireEvent.click(await screen.findByRole("option", { name: /不提醒/ }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").at(-1)).toMatchObject({
        url: `/api/mail/${qq.id}`,
        body: { notify: "off" },
      }),
    );
    // 提醒房间不能直接移除；再加一个可用房间
    expect(within(first).queryByRole("button", { name: /不再在 #build 里用/ })).toBeNull();
    fireEvent.click(within(first).getByRole("combobox", { name: "添加可用房间" }));
    fireEvent.click(await screen.findByRole("option", { name: "# ops" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").at(-1)).toMatchObject({
        url: `/api/mail/${qq.id}`,
        body: { rooms: ["build", "ops"] },
      }),
    );
    expect(within(second).getByText("需要更新授权码", { selector: ".im-health" })).toBeTruthy();
    fireEvent.click(within(second).getByRole("button", { name: "更新授权码" }));
    expect((screen.getByLabelText("邮箱地址") as HTMLInputElement).value).toBe("bot@gmail.com");
    expect(screen.getByRole("heading", { name: "Gmail" })).toBeTruthy();
  });

  it("断开用统一的确认弹窗：Esc 只关确认框、不连带关面板；确认后才断开", async () => {
    let mailboxes: Mailbox[] = [qq];
    const calls = mockServer((route) => {
      if (route.url === "/api/mail") return { body: { enabled: true, mailboxes } };
      if (route.method === "DELETE") {
        mailboxes = [];
        return { body: { ok: true } };
      }
      return { body: {} };
    });
    const onClose = vi.fn();
    renderDialog(onClose);
    // 打开时焦点在搜索框
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "搜索连接器" })),
    );
    // 分类和设置面板一样是标签页：方向键切换，焦点跟着走
    const tablist = await screen.findByRole("tablist", { name: "连接器分类" });
    const allTab = within(tablist).getByRole("tab", { name: /全部连接器/ });
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(allTab, { key: "ArrowDown" });
    const connectedTab = within(tablist).getByRole("tab", { name: /已连接/ });
    await waitFor(() => expect(document.activeElement).toBe(connectedTab));
    expect(connectedTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "已连接" })).toBeTruthy();
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    fireEvent.click(within(card).getByRole("button", { name: "断开" }));
    const confirm = await screen.findByRole("alertdialog", { name: "断开 bot@qq.com？" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(confirm.isConnected).toBe(false);

    fireEvent.click(within(card).getByRole("button", { name: "断开" }));
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "断开" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "DELETE")?.url).toBe(`/api/mail/${qq.id}`),
    );
    expect(await screen.findByText("还没有连接任何服务。")).toBeTruthy();
    // 面板本身照常用 Esc 关
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("关上后焦点回到打开它的按钮", async () => {
    mockServer(() => ({ body: { enabled: true, mailboxes: [] } }));
    const opener = document.createElement("button");
    opener.textContent = "连接器";
    document.body.append(opener);
    opener.focus();
    const view = renderDialog();
    await screen.findByRole("heading", { name: "连接器" });
    expect(document.activeElement).not.toBe(opener);
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("授权码解不开（本机密钥换过）和失效一样：标「需要更新授权码」，给「更新授权码」", async () => {
    const unreadable: Mailbox = {
      ...qq,
      status: "error",
      detail: "保存的授权码解不开了",
      detailText: { key: "error.mail.secretUnreadable" },
    };
    mockServer(() => ({ body: { enabled: true, mailboxes: [unreadable] } }));
    renderDialog();
    fireEvent.click(await screen.findByRole("tab", { name: /已连接/ }));
    const card = within(await screen.findByRole("list", { name: "已连接的连接器" })).getByRole(
      "listitem",
    );
    expect(within(card).getByText("需要更新授权码", { selector: ".im-health" })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "更新授权码" }));
    expect((screen.getByLabelText("邮箱地址") as HTMLInputElement).value).toBe("bot@qq.com");
    expect(connectorIssueCount([unreadable])).toBe(1);
  });

  it("入口计数只算授权码失效的：断线会自己重连，不算", () => {
    const broken = (key: string): Mailbox => ({
      ...qq,
      status: "error",
      detail: "x",
      detailText: { key },
    });
    expect(connectorIssueCount(undefined)).toBe(0);
    expect(
      connectorIssueCount([
        qq,
        broken("error.mail.authFailed"),
        broken("error.mail.disconnected"),
        { ...qq, status: "connecting" },
      ]),
    ).toBe(1);
  });

  it("账号卡片上的时间带上哪天（原来别的天只写月日、不带年份），跟 12/24 小时制；悬停看完整日期", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 17, 13));
    // 本地时间构造：测试机在哪个时区都一样
    const local = (y: number, m: number, d: number, h: number, min: number) =>
      new Date(y, m - 1, d, h, min).toISOString();
    const mailbox: Mailbox = {
      ...qq,
      createdAt: local(2025, 11, 22, 14, 0),
      lastMailAt: local(2026, 12, 4, 8, 5),
    };
    mockServer((route) =>
      route.url === "/api/mail" ? { body: { enabled: true, mailboxes: [mailbox] } } : { body: {} },
    );
    try {
      render(
        <TimeFormatContext.Provider value="12h">
          <ConnectorsDialog
            base="http://hive"
            adminToken="t"
            roomId="build"
            ownerName="rd"
            rooms={[{ id: "build", name: "build" }]}
            onClose={() => undefined}
          />
        </TimeFormatContext.Provider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: /QQ 邮箱/ }));
      const card = (await screen.findByRole("list", { name: "已连接的账号" })).querySelector(
        ".im-card-activity",
      )!;
      expect(card.textContent).toBe(
        "2025年11月22日 下午02:00 连接 · 最近收到新邮件 昨天 上午08:05",
      );
      vi.useRealTimers();
      expect(await hoverTooltip(within(card as HTMLElement).getByText(/最近收到新邮件/))).toBe(
        "2026年12月4日 星期五 上午08:05",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
