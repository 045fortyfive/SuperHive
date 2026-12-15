// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Participant } from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GuestMemberDialog, guestMemberMenuItems } from "./guest-member-dialog";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const HOUR = 3600_000;

/** 凭邀请进来的访客 alice */
function guest(access: Partial<NonNullable<Participant["access"]>> = {}): Participant {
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
      expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(),
      ...access,
    },
  };
}

/** 访客 bob 带进来的 Agent */
function guestAgent(access: Partial<NonNullable<Participant["access"]>> = {}): Participant {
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
      ...access,
    },
  };
}

const roomChoices = [
  { id: "general", name: "大厅" },
  { id: "design", name: "设计" },
  { id: "ops", name: "运维" },
];

type Call = { method: string; url: string; body?: unknown };

/** /api/guests 的假实现：alice 在大厅和设计两个房间；fail 给了就让写操作失败 */
function stubGuests(calls: Call[], options: { alsoIn?: string[]; fail?: string } = {}) {
  const grant = (roomId: string, sessionId: string, allowAgents = false) => ({
    roomId,
    sessionId,
    expiresAt: null,
    allowAgents,
    showTrace: true,
    // 大厅里房主没让他看工作区文件：「也让他进」照这个房间的带过去
    showFiles: roomId !== "general",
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
      if (method !== "GET" && options.fail) {
        return new Response(JSON.stringify({ error: options.fail }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body =
        method === "GET"
          ? {
              username: "alice",
              person: true,
              rooms: [
                grant("general", "00000000-0000-4000-8000-0000000000a1", true),
                ...(options.alsoIn ?? ["design"]).map((roomId, index) =>
                  grant(roomId, `00000000-0000-4000-8000-0000000000b${index}`),
                ),
              ],
            }
          : { session: {} };
      return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

describe("guestMemberMenuItems 成员右键菜单里管理访客的几项", () => {
  const labels = (participant: Participant) =>
    guestMemberMenuItems({
      participant,
      now: Date.now(),
      canAddRoom: true,
      onOpen: () => undefined,
      onPause: () => undefined,
    }).map((item) =>
      item === "separator"
        ? "—"
        : `${item.label}${item.disabled ? "（灰）" : ""}${item.danger ? "（红）" : ""}`,
    );

  it("凭邀请进来的人：续期、也让他进别的房间、移出房间", () => {
    expect(labels(guest())).toEqual(["续期…", "也让他进别的房间…", "移出房间…（红）"]);
  });

  it("凭邀请进来的人：Server 给了四项权限就放「改权限…」；到期、移出的、Agent 没有这一项", () => {
    const onOpen = vi.fn();
    const all = { allowAgents: false, showTrace: true, showFiles: true, allowInvite: false };
    const items = (participant: Participant) =>
      guestMemberMenuItems({
        participant,
        now: Date.now(),
        canAddRoom: true,
        onOpen,
        onPause: () => undefined,
        onShowFiles: () => undefined,
      });
    const names = (participant: Participant) =>
      items(participant).map((item) => (item === "separator" ? "—" : item.label));
    // 「看工作区文件」那一项收进了对话框，菜单里不再单独放
    expect(names(guest(all))).toEqual(["续期…", "也让他进别的房间…", "改权限…", "移出房间…"]);
    (items(guest(all))[2] as { onSelect: () => void }).onSelect();
    expect(onOpen).toHaveBeenCalledWith("permissions");
    expect(names(guest({ ...all, ended: true }))).toEqual(["续期…"]);
    expect(names(guest({ ...all, expiresAt: new Date(Date.now() - HOUR).toISOString() }))).toEqual([
      "续期…",
    ]);
    expect(names(guest({ ...all, ended: true, revoked: true }))).toEqual(["续期…"]);
    expect(names(guestAgent(all))).toEqual(["暂停这个 Agent", "移出房间…"]);
  });

  it("0.9.6 的 Server（成员信息里只有 showFiles）：没有「改权限…」，照旧单独让他看 / 不让他看工作区文件和改动，直接执行；更早的、到期、Agent 没有这一项", () => {
    const onShowFiles = vi.fn();
    const items = (participant: Participant) =>
      guestMemberMenuItems({
        participant,
        now: Date.now(),
        canAddRoom: true,
        onOpen: () => undefined,
        onPause: () => undefined,
        onShowFiles,
      });
    const names = (participant: Participant) =>
      items(participant).map((item) => (item === "separator" ? "—" : item.label));
    expect(names(guest({ showFiles: true }))).toEqual([
      "续期…",
      "也让他进别的房间…",
      "不让他看工作区文件和改动",
      "移出房间…",
    ]);
    (items(guest({ showFiles: true }))[2] as { onSelect: () => void }).onSelect();
    expect(onShowFiles).toHaveBeenLastCalledWith(false);
    expect(names(guest({ showFiles: false }))[2]).toBe("让他看工作区文件和改动");
    (items(guest({ showFiles: false }))[2] as { onSelect: () => void }).onSelect();
    expect(onShowFiles).toHaveBeenLastCalledWith(true);
    expect(names(guest({ showFiles: true, ended: true }))).toEqual(["续期…"]);
    // 老版本 Server 没给 showFiles（那时按房间设置）：不放
    expect(names(guest())).toEqual(["续期…", "也让他进别的房间…", "移出房间…"]);
    expect(names(guestAgent({ showFiles: true }))).toEqual(["暂停这个 Agent", "移出房间…"]);
  });

  it("只有这一个房间：不放「也让他进别的房间…」（点了也选不了）", () => {
    const items = guestMemberMenuItems({
      participant: guest(),
      now: Date.now(),
      canAddRoom: false,
      onOpen: () => undefined,
      onPause: () => undefined,
    });
    expect(items.map((item) => (item === "separator" ? "—" : item.label))).toEqual([
      "续期…",
      "移出房间…",
    ]);
  });

  it("到期了只剩续期；被移除的续期灰着，说明要重新邀请", () => {
    expect(labels(guest({ ended: true }))).toEqual(["续期…"]);
    // 没标 ended、但期限已过（Server 还没推来）：一样按到期算
    expect(labels(guest({ expiresAt: new Date(Date.now() - HOUR).toISOString() }))).toEqual([
      "续期…",
    ]);
    const revoked = guestMemberMenuItems({
      participant: guest({ ended: true, revoked: true }),
      now: Date.now(),
      canAddRoom: true,
      onOpen: () => undefined,
      onPause: () => undefined,
    });
    expect(revoked).toEqual([
      expect.objectContaining({ label: "续期…", disabled: true, hint: "需要重新邀请" }),
    ]);
  });

  it("访客带进来的 Agent、远端 Agent：暂停 / 恢复直接执行，移出要确认；到期后什么都没有", () => {
    const onPause = vi.fn();
    const onOpen = vi.fn();
    const items = guestMemberMenuItems({
      participant: guestAgent(),
      now: Date.now(),
      canAddRoom: true,
      onOpen,
      onPause,
    });
    expect(labels(guestAgent())).toEqual(["暂停这个 Agent", "移出房间…（红）"]);
    (items[0] as { onSelect: () => void }).onSelect();
    expect(onPause).toHaveBeenCalledWith(true);
    (items[1] as { onSelect: () => void }).onSelect();
    expect(onOpen).toHaveBeenCalledWith("remove");
    expect(labels(guestAgent({ paused: true }))).toEqual(["恢复这个 Agent", "移出房间…（红）"]);
    expect(labels(guestAgent({ remote: true, sponsorName: undefined }))).toEqual([
      "暂停这个 Agent",
      "移出房间…（红）",
    ]);
    expect(labels(guestAgent({ ended: true }))).toEqual([]);
  });

  it("不是访客：没有这几项", () => {
    const member = { ...guest(), access: undefined };
    expect(labels(member)).toEqual([]);
  });
});

describe("GuestMemberDialog 右键菜单打开的对话框", () => {
  it("续期：选好期限后续期，成功就关上", async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    stubGuests(calls);
    const onClose = vi.fn();
    render(
      <GuestMemberDialog
        action="renew"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "给 alice 续期" });
    expect(within(dialog).getByText("从现在起续期")).toBeTruthy();
    // 续期不用知道他在哪些房间：不发请求
    expect(calls).toEqual([]);
    await user.click(within(dialog).getByRole("radio", { name: "1 小时" }));
    await user.click(within(dialog).getByRole("button", { name: "确认续期" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls).toEqual([
      {
        method: "POST",
        url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1/renew",
        body: { expiresInMinutes: 60 },
      },
    ]);
  });

  it("续期失败：原因写在对话框里，不关", async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    stubGuests(calls, { fail: "已被移除，不能续期" });
    const onClose = vi.fn();
    render(
      <GuestMemberDialog
        action="renew"
        participant={guest({ ended: true })}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "给 alice 续期" });
    expect(within(dialog).getByText("续期后可重新进入")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "确认续期" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("已被移除，不能续期");
    expect(onClose).not.toHaveBeenCalled();
    // 按钮又能点了，可以再试
    expect(
      (within(dialog).getByRole("button", { name: "确认续期" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("也让他进别的房间：打开时才去查他在哪些房间，只列还没进的，权限和在这个房间一样", async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    stubGuests(calls);
    const onClose = vi.fn();
    render(
      <GuestMemberDialog
        action="add-room"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "让 alice 也进别的房间" });
    expect(within(dialog).getByText("正在读取…")).toBeTruthy();
    // 查完以前点不了
    expect(
      (within(dialog).getByRole("button", { name: "让他进去" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(await within(dialog).findByText("也在 # 设计")).toBeTruthy();
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1/rooms",
    });
    // 大厅、设计都已经在了：只剩运维
    const picker = within(dialog).getByRole("combobox", { name: "房间" });
    expect(picker.textContent).toContain("# 运维");
    await user.click(within(dialog).getByRole("button", { name: "让他进去" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.at(-1)).toEqual({
      method: "POST",
      url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1/rooms",
      body: {
        roomId: "ops",
        expiresInMinutes: 24 * 60,
        allowAgents: true,
        showTrace: true,
        showFiles: false,
        allowInvite: false,
      },
    });
  });

  it("也让他进别的房间：他已经在所有房间里了就说明，点不了", async () => {
    const calls: Call[] = [];
    stubGuests(calls, { alsoIn: ["design", "ops"] });
    render(
      <GuestMemberDialog
        action="add-room"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={() => undefined}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "让 alice 也进别的房间" });
    expect(await within(dialog).findByText("他已经在所有房间里了。")).toBeTruthy();
    expect(
      (within(dialog).getByRole("button", { name: "让他进去" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("移出：他也在别的房间时二选一，默认只移出这个房间；选「移除这个人」就所有房间一起移除", async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    stubGuests(calls);
    const onClose = vi.fn();
    const { unmount } = render(
      <GuestMemberDialog
        action="remove"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={onClose}
      />,
    );
    let dialog = screen.getByRole("dialog", { name: "把 alice 移出房间" });
    // 还在查：先不让点，免得查完多出选项、按钮挪了位置
    expect(
      (within(dialog).getByRole("button", { name: "确认移除" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    const only = await within(dialog).findByRole("radio", { name: /移出这个房间/ });
    expect((only as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText("也在 # 设计")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(calls.at(-1)).toEqual({
      method: "DELETE",
      url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1",
    });
    unmount();

    render(
      <GuestMemberDialog
        action="remove"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={onClose}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "把 alice 移出房间" });
    await user.click(await within(dialog).findByRole("radio", { name: /移除这个人/ }));
    expect(within(dialog).getByText(/他会被移出所有 2 个房间/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(calls.at(-1)).toEqual({
      method: "DELETE",
      url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1?scope=all",
    });
  });

  it("移出：只在这个房间时不问范围", async () => {
    const calls: Call[] = [];
    stubGuests(calls, { alsoIn: [] });
    render(
      <GuestMemberDialog
        action="remove"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={() => undefined}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "把 alice 移出房间" });
    expect(await within(dialog).findByText("他和他带入的 Agent 会被立即断开。")).toBeTruthy();
    expect(within(dialog).queryByRole("radio")).toBeNull();
  });

  it("移出：没查到他在哪些房间时照实说，这次只移出这个房间", async () => {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url: String(url) });
        if (method === "GET")
          return new Response(JSON.stringify({ error: "连不上" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        return new Response(JSON.stringify({ session: {} }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const onClose = vi.fn();
    render(
      <GuestMemberDialog
        action="remove"
        participant={guest()}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        rooms={roomChoices}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "把 alice 移出房间" });
    expect(await within(dialog).findByText(/没取到他在哪些房间：/)).toBeTruthy();
    expect(within(dialog).getByText("这次只会移出这个房间。")).toBeTruthy();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.find((call) => call.method === "DELETE")?.url).toBe(
      "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1",
    );
  });

  it("移出访客带进来的 Agent：不查房间，写明要由谁重新带入；Esc 只关这个对话框", async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    stubGuests(calls);
    const onClose = vi.fn();
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    try {
      render(
        <GuestMemberDialog
          action="remove"
          participant={guestAgent()}
          base="http://hive"
          adminToken="t"
          now={Date.now()}
          onClose={onClose}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "把 bob-codex 移出房间" });
      expect(
        within(dialog).getByText("它会被立即断开，之后都连不上；要再进来得由 bob 重新带入。"),
      ).toBeTruthy();
      expect(calls).toEqual([]);
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(1);
      // Esc 由对话框接住：外面的弹窗（靠 window 上的 keydown 关自己）收到的是已处理过的
      expect(onWindowKey.mock.calls.every(([event]) => event.defaultPrevented)).toBe(true);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });
  describe("改权限…", () => {
    const current = { allowAgents: true, showTrace: true, showFiles: false, allowInvite: true };
    const switchOf = (dialog: HTMLElement, name: string) =>
      within(dialog).getByRole("switch", { name: new RegExp(`^${name}`) });

    it("四个开关和发邀请时一样，打开时是现值；只把改了的项发出去，成功就关上", async () => {
      const user = userEvent.setup();
      const calls: Call[] = [];
      stubGuests(calls);
      const onClose = vi.fn();
      render(
        <GuestMemberDialog
          action="permissions"
          participant={guest(current)}
          base="http://hive"
          adminToken="t"
          now={Date.now()}
          onClose={onClose}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "改 alice 的权限" });
      // 顺序、标题和邀请弹窗一样
      expect(
        within(dialog)
          .getAllByRole("switch")
          .map((item) => item.querySelector("strong")?.textContent),
      ).toEqual([
        "允许对方直接让房间里的 Agent 干活",
        "让对方看到 Agent 的执行过程",
        "允许对方查看工作区文件和改动",
        "允许对方再邀请别人",
      ]);
      expect(
        within(dialog)
          .getAllByRole("switch")
          .map((item) => item.getAttribute("aria-checked")),
      ).toEqual(["true", "true", "false", "true"]);
      // 打开时不用查网络；什么都没改时保存点不了
      expect(calls).toEqual([]);
      const save = within(dialog).getByRole("button", { name: "保存" }) as HTMLButtonElement;
      expect(save.disabled).toBe(true);

      await user.click(switchOf(dialog, "允许对方直接让房间里的 Agent 干活"));
      await user.click(switchOf(dialog, "允许对方查看工作区文件和改动"));
      await user.click(switchOf(dialog, "允许对方再邀请别人"));
      // 关掉的两项写明之后会怎样
      expect(
        within(dialog).getByText("他已经让 Agent 在做的事照常做完，之后再 @ 你的 Agent 要你批准。"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText(
          "他发的链接里，没人用过的会作废，有人用过的不再收新人；已经凭他的链接进来的人不受影响。",
        ),
      ).toBeTruthy();
      // 改回去又没有了
      await user.click(switchOf(dialog, "允许对方直接让房间里的 Agent 干活"));
      expect(
        within(dialog).queryByText(
          "他已经让 Agent 在做的事照常做完，之后再 @ 你的 Agent 要你批准。",
        ),
      ).toBeNull();

      expect(save.disabled).toBe(false);
      await user.click(save);
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(calls).toEqual([
        {
          method: "PATCH",
          url: "http://hive/api/guests/00000000-0000-4000-8000-0000000000a1",
          body: { showFiles: true, allowInvite: false },
        },
      ]);
    });

    it("凭别的访客的链接进来的人：「再邀请别人」灰着，写明为什么", () => {
      stubGuests([]);
      render(
        <GuestMemberDialog
          action="permissions"
          participant={guest({ ...current, allowInvite: false, inviterName: "carol" })}
          base="http://hive"
          adminToken="t"
          now={Date.now()}
          onClose={() => undefined}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "改 alice 的权限" });
      const invite = switchOf(dialog, "允许对方再邀请别人") as HTMLButtonElement;
      expect(invite.disabled).toBe(true);
      expect(invite.textContent).toContain(
        "他是凭 carol 发的链接进来的，不能再邀请别人：邀请只往下传一层。",
      );
      expect((switchOf(dialog, "让对方看到 Agent 的执行过程") as HTMLButtonElement).disabled).toBe(
        false,
      );
    });

    it("保存失败：原因写在对话框里，不关", async () => {
      const user = userEvent.setup();
      stubGuests([], { fail: "这个访客已被移除，请重新邀请。" });
      const onClose = vi.fn();
      render(
        <GuestMemberDialog
          action="permissions"
          participant={guest(current)}
          base="http://hive"
          adminToken="t"
          now={Date.now()}
          onClose={onClose}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "改 alice 的权限" });
      await user.click(switchOf(dialog, "让对方看到 Agent 的执行过程"));
      await user.click(within(dialog).getByRole("button", { name: "保存" }));
      expect((await within(dialog).findByRole("alert")).textContent).toContain("这个访客已被移除");
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});
