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
