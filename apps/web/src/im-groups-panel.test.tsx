// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImGroup } from "@superhive/protocol";
import { RoomImGroups } from "./im-groups-panel";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const group: ImGroup = {
  connectionId: "11111111-1111-4111-8111-111111111111",
  chatId: "oc_prod",
  name: "产品群",
  roomId: "product",
  status: "bound",
  level: "tasks",
  memberPolicy: "approve",
  syncName: true,
  syncAll: true,
  connectionLabel: "SuperHive 助手",
  approvedMembers: 2,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

describe("房间设置里的飞书群", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("没有飞书连接时整块不显示", async () => {
    const fetch = vi.fn(async () => json({ groups: [], feishu: false, needsRescan: false }));
    vi.stubGlobal("fetch", fetch);
    const { container } = render(<RoomImGroups base="" token="t" roomId="product" />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("没绑群时说明怎么绑；旧版扫码的连接说明现在怎么用，「更新授权」定位到那个连接", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          groups: [],
          feishu: true,
          needsRescan: true,
          rescanConnectionId: group.connectionId,
        }),
      ),
    );
    const onUpgrade = vi.fn();
    render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={onUpgrade} />);
    expect(await screen.findByText(/在群里 @机器人 发 \/bind product/)).toBeTruthy();
    // 拉进群不会自动建房：不再说「会自动建一个同名房间」，免得和下面的说明打架
    expect(screen.queryByText(/会自动建一个同名房间/)).toBeNull();
    expect(screen.getByText(/在群里 @机器人 一次、私聊里确认，照样能接进来/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "更新授权" }));
    expect(onUpgrade).toHaveBeenCalledWith(group.connectionId);
  });

  it("不是旧版扫码的连接：没有更新授权的提示", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ groups: [], feishu: true, needsRescan: false })),
    );
    render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={vi.fn()} />);
    expect(await screen.findByText(/会自动建一个同名房间/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更新授权" })).toBeNull();
  });

  it("同步群里全部消息：默认勾上，取消立即保存；没申请权限时说明要更新授权、等管理员批准，按钮定位到这个群的连接", async () => {
    const user = userEvent.setup();
    const patches: unknown[] = [];
    let current: ImGroup = { ...group, allMessages: "needs_upgrade" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Partial<ImGroup>;
          patches.push(body);
          current = { ...current, ...body };
          return json(current);
        }
        return json({ groups: [current], feishu: true, needsRescan: false });
      }),
    );
    const onUpgrade = vi.fn();
    render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={onUpgrade} />);
    const toggle = (await screen.findByRole("checkbox", {
      name: "同步群里全部消息",
    })) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/现在只收 @机器人 的消息/)).toBeTruthy();
    expect(screen.getByText(/再等企业管理员批准/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "更新授权" }));
    expect(onUpgrade).toHaveBeenCalledWith(group.connectionId);
    // 关掉：立即保存，提示跟着收起
    await user.click(toggle);
    await waitFor(() => expect(patches).toEqual([{ syncAll: false }]));
    expect(
      ((await screen.findByRole("checkbox", { name: "同步群里全部消息" })) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect(screen.queryByText(/现在只收 @机器人 的消息/)).toBeNull();
  });

  it("同步群里全部消息：已申请、等管理员批准时写清楚，没有更新授权按钮", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          groups: [{ ...group, allMessages: "awaiting_approval" }],
          feishu: true,
          needsRescan: false,
        }),
      ),
    );
    render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={vi.fn()} />);
    expect(await screen.findByText(/等企业管理员批准；批下来之前只收 @机器人 的消息/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更新授权" })).toBeNull();
  });

  it("群里其他机器人的消息：没申请时说明要更新授权，按钮定位到这个群的连接；申请了等管理员批准时写清楚；全部消息那项还没好时先只说那项", async () => {
    const user = userEvent.setup();
    let current: ImGroup = { ...group, botMessages: "needs_upgrade" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ groups: [current], feishu: true, needsRescan: false })),
    );
    const onUpgrade = vi.fn();
    const view = render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={onUpgrade} />);
    expect(await screen.findByText(/群里其他机器人（智能体）发的消息还看不到/)).toBeTruthy();
    expect(screen.getByText(/获取群组中用户和机器人发送的消息/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "更新授权" }));
    expect(onUpgrade).toHaveBeenCalledWith(group.connectionId);
    view.unmount();

    current = { ...group, botMessages: "awaiting_approval" };
    const waiting = render(
      <RoomImGroups base="" token="t" roomId="product" onUpgrade={onUpgrade} />,
    );
    expect(
      await screen.findByText(/等企业管理员批准；批下来之前看不到群里其他机器人发的消息/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更新授权" })).toBeNull();
    waiting.unmount();

    // 全部消息还要更新授权：只说那项（更新授权会一起补上），不叠两条
    current = { ...group, allMessages: "needs_upgrade", botMessages: "needs_upgrade" };
    render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={onUpgrade} />);
    expect(await screen.findByText(/现在只收 @机器人 的消息/)).toBeTruthy();
    expect(screen.queryByText(/群里其他机器人/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "更新授权" })).toHaveLength(1);
  });

  it("同步群里全部消息关着：不提示群里其他机器人的消息", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          groups: [{ ...group, syncAll: false, botMessages: "needs_upgrade" }],
          feishu: true,
          needsRescan: false,
        }),
      ),
    );
    render(<RoomImGroups base="" token="t" roomId="product" onUpgrade={vi.fn()} />);
    expect(await screen.findByRole("checkbox", { name: "同步群里全部消息" })).toBeTruthy();
    expect(screen.queryByText(/群里其他机器人/)).toBeNull();
  });

  it("列出绑定的群：改推送立即保存，解绑先确认", async () => {
    const user = userEvent.setup();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({
          method,
          url: String(url),
          ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
        });
        if (method === "PATCH") {
          return json({ ...group, ...(JSON.parse(String(init!.body)) as object) });
        }
        if (method === "DELETE") return json({ ok: true });
        const unbound = calls.some((call) => call.method === "DELETE");
        return json({ groups: unbound ? [] : [group], feishu: true, needsRescan: false });
      }),
    );
    render(<RoomImGroups base="" token="t" roomId="product" />);
    expect(await screen.findByText("产品群")).toBeTruthy();
    expect(screen.getByText("SuperHive 助手 · 已允许 2 人")).toBeTruthy();
    // 区块标题前是飞书官方彩色标识
    expect(document.querySelector("#room-im-groups-title .feishu-logo")).toBeTruthy();

    await user.click(screen.getByRole("combobox", { name: "产品群 的推送" }));
    await user.click(await screen.findByRole("option", { name: "只推结果和提问" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PATCH")).toMatchObject({
        url: `/api/im/groups/${group.connectionId}/oc_prod`,
        body: { level: "quiet" },
      }),
    );

    await user.click(screen.getByRole("button", { name: "解绑" }));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const dialog = await screen.findByRole("alertdialog", { name: "解绑「产品群」？" });
    await user.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (button) => button.textContent === "解绑",
      )!,
    );
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
    expect(await screen.findByText(/在群里 @机器人 发/)).toBeTruthy();
  });
});
