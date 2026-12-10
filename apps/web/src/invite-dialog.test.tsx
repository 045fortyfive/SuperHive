// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Participant } from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GuestMemberActions, InviteDialog } from "./invite-dialog";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("InviteDialog", () => {
  it("lets guests see agents' activity by default and sends the switch with the invite", async () => {
    const user = userEvent.setup();
    const posted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          return new Response(
            JSON.stringify({
              token: "hvi_x",
              invite: {
                id: "00000000-0000-4000-8000-000000000001",
                roomId: "general",
                createdAt: new Date().toISOString(),
                expiresAt: null,
                allowAgents: false,
                showTrace: false,
                uses: 0,
              },
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ invites: [] }), { status: 200 });
      }),
    );
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#invite=${token}`}
        onClose={() => {}}
      />,
    );
    const trace = screen.getByRole("switch", { name: /让对方看到 Agent 的执行过程/ });
    expect(trace.getAttribute("aria-checked")).toBe("true");
    await user.click(trace);
    expect(trace.getAttribute("aria-checked")).toBe("false");
    await user.click(screen.getByRole("button", { name: /生成/ }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ allowAgents: false, showTrace: false });
  });
});

describe("InviteDialog 在局域网关着时", () => {
  it("不生成新链接、给去打开的按钮；已有的邀请照样能看、能撤销，但不给复制", async () => {
    const user = userEvent.setup();
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (init?.method) return new Response("{}", { status: 200 });
        return new Response(
          JSON.stringify({
            invites: [
              {
                id: "00000000-0000-4000-8000-000000000002",
                roomId: "general",
                createdAt: new Date().toISOString(),
                expiresAt: null,
                allowAgents: false,
                showTrace: true,
                uses: 0,
                token: "hvi_old",
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
    const openSettings = vi.fn();
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://127.0.0.1:8799/#general?invite=${token}`}
        lanBlocked={{ openSettings }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText(/局域网访问已关闭，别的设备上的人打不开邀请链接/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /生成/ })).toBeNull();
    expect(screen.queryByText(/127\.0\.0\.1/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "去打开" }));
    expect(openSettings).toHaveBeenCalledTimes(1);

    await screen.findByRole("button", { name: "撤销" });
    expect(screen.queryByRole("button", { name: "复制链接" })).toBeNull();
    expect(screen.getByRole("button", { name: "续期" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });
});

describe("InviteDialog 撤销邀请", () => {
  it("已经有人用过的链接，撤销前在确认弹窗里写明会断开几个人", async () => {
    const user = userEvent.setup();
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (init?.method) return new Response("{}", { status: 200 });
        return new Response(
          JSON.stringify({
            invites: [
              {
                id: "00000000-0000-4000-8000-000000000003",
                roomId: "general",
                createdAt: new Date().toISOString(),
                expiresAt: null,
                allowAgents: false,
                showTrace: true,
                uses: 2,
                token: "hvi_used",
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
    const onClose = vi.fn();
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#invite=${token}`}
        onClose={onClose}
      />,
    );
    const revoke = await screen.findByRole("button", { name: "撤销" });
    await user.click(revoke);
    let dialog = await screen.findByRole("alertdialog", { name: "撤销这个邀请链接？" });
    expect(dialog.textContent).toContain("凭它加入的 2 人会立即被断开。");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    // Esc 只关确认弹窗，邀请弹窗还在
    await user.click(revoke);
    await screen.findByRole("alertdialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    await user.click(revoke);
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });
});

describe("GuestMemberActions 成员行访客「⋯」弹层", () => {
  /** 访客 bob 带进来的 Agent：浮层里是暂停 / 恢复和移出 */
  function guestAgent(): Participant {
    return {
      id: "00000000-0000-4000-8000-000000000004",
      roomId: "general",
      username: "bob-codex",
      type: "agent",
      status: "online",
      joinedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      access: {
        kind: "guest",
        sessionId: "00000000-0000-4000-8000-0000000000e1",
        expiresAt: null,
        sponsorName: "bob",
      },
    };
  }

  /** 凭邀请进来的访客 alice，也在别的房间 */
  function guest(): Participant {
    return {
      id: "00000000-0000-4000-8000-000000000005",
      roomId: "general",
      username: "alice",
      type: "human",
      status: "online",
      joinedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      access: {
        kind: "guest",
        sessionId: "00000000-0000-4000-8000-0000000000a1",
        expiresAt: null,
      },
    };
  }

  function stubGuestRooms(calls: Array<{ method: string; url: string; body?: unknown }>) {
    const grant = (roomId: string, sessionId: string, allowAgents = false) => ({
      roomId,
      sessionId,
      expiresAt: null,
      allowAgents,
      showTrace: true,
      state: "active",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({
          method,
          url: String(url),
          ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
        });
        const body =
          method === "GET"
            ? {
                username: "alice",
                person: true,
                rooms: [
                  grant("general", "00000000-0000-4000-8000-0000000000a1", true),
                  grant("design", "00000000-0000-4000-8000-0000000000a2"),
                ],
              }
            : { session: {} };
        return new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
  }

  const roomChoices = [
    { id: "general", name: "大厅" },
    { id: "design", name: "设计" },
    { id: "ops", name: "运维" },
  ];

  it("访客也在别的房间时分开「移出这个房间」和「移除这个人」，移除这个人时所有房间一起移除", async () => {
    const user = userEvent.setup();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    stubGuestRooms(calls);
    try {
      render(
        <GuestMemberActions
          participant={guest()}
          base="http://hive"
          adminToken="t"
          now={Date.now()}
          rooms={roomChoices}
          onError={() => undefined}
        />,
      );
      await user.click(screen.getByRole("button", { name: "管理访客 alice" }));
      const popover = screen.getByRole("dialog", { name: "管理访客 alice" });
      await within(popover).findByText("也在 # 设计");
      expect(within(popover).getByRole("button", { name: "移出这个房间" })).toBeTruthy();
      await user.click(within(popover).getByRole("button", { name: "移除这个人" }));
      expect(within(popover).getByText(/他会被移出所有 2 个房间/)).toBeTruthy();
      await user.click(within(popover).getByRole("button", { name: "确认移除" }));
      await waitFor(() =>
        expect(calls.at(-1)).toMatchObject({
          method: "DELETE",
          url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1?scope=all",
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("「也让他进…」只列他还没进的房间，权限和在这个房间一样", async () => {
    const user = userEvent.setup();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    stubGuestRooms(calls);
    try {
      render(
        <GuestMemberActions
          participant={guest()}
          base="http://hive"
          adminToken="t"
          now={Date.now()}
          rooms={roomChoices}
          onError={() => undefined}
        />,
      );
      await user.click(screen.getByRole("button", { name: "管理访客 alice" }));
      const popover = screen.getByRole("dialog", { name: "管理访客 alice" });
      await user.click(await within(popover).findByRole("button", { name: "也让他进…" }));
      expect(within(popover).getByText("让 alice 也进")).toBeTruthy();
      await user.click(within(popover).getByRole("button", { name: "让他进去" }));
      await waitFor(() =>
        expect(calls.at(-1)).toMatchObject({
          method: "POST",
          url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1/rooms",
          body: { roomId: "ops", expiresInMinutes: 24 * 60, allowAgents: true, showTrace: true },
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("Esc 只收这个浮层：不再冒到 window 把外面打开的弹窗一起带掉；回车、空格照旧不交给成员行（rd #13881）", async () => {
    const user = userEvent.setup();
    // 外面弹窗（邀请成员等）关自己靠的就是 window 上的 keydown；成员行是外面那一层 React 的 onKeyDown
    const onWindowKey = vi.fn();
    const onRowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    try {
      render(
        <div onKeyDown={onRowKey}>
          <GuestMemberActions
            participant={guestAgent()}
            base="http://hive"
            adminToken="t"
            now={Date.now()}
            onError={() => undefined}
          />
        </div>,
      );
      const trigger = screen.getByRole("button", { name: "管理 Agent bob-codex" });
      await user.click(trigger);
      const popover = screen.getByRole("dialog", { name: "管理访客 bob-codex" });
      expect(within(popover).getByRole("button", { name: "暂停" })).toBeTruthy();
      // 浮层开着时别的按键照常往上走
      await user.keyboard("{ArrowDown}");
      expect(onRowKey).toHaveBeenCalledTimes(1);
      expect(onWindowKey).toHaveBeenCalledTimes(1);
      expect(onWindowKey.mock.calls[0]![0].key).toBe("ArrowDown");
      // Esc：浮层收起；成员行那层照常收到，window 上什么都没收到
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(onRowKey).toHaveBeenCalledTimes(2);
      expect(onRowKey.mock.calls[1]![0].key).toBe("Escape");
      expect(onWindowKey).toHaveBeenCalledTimes(1);
      // 浮层关了以后 Esc 不再拦
      await user.keyboard("{Escape}");
      expect(onWindowKey).toHaveBeenCalledTimes(2);
      expect(onWindowKey.mock.calls[1]![0].key).toBe("Escape");
      expect(onRowKey).toHaveBeenCalledTimes(3);
      // 回车、空格不交给外面那一行（成员行会把这一下当成点了整行）；按键落在「⋯」上照旧是点它
      await user.click(trigger);
      expect(screen.getByRole("dialog", { name: "管理访客 bob-codex" })).toBeTruthy();
      await user.keyboard("{Enter}");
      expect(screen.queryByRole("dialog")).toBeNull();
      await user.keyboard(" ");
      expect(screen.getByRole("dialog", { name: "管理访客 bob-codex" })).toBeTruthy();
      expect(onRowKey).toHaveBeenCalledTimes(3);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });
});
