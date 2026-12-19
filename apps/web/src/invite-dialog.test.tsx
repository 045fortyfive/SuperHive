// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { GuestAccessBadge, GuestAgentDialog, InviteDialog } from "./invite-dialog";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 开关上的短标签之外，长说明挂在 aria-describedby 上（ⓘ 悬停也是它） */
function described(element: HTMLElement): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
}

/** 发出去的邀请在第二个页签「已发的邀请」里 */
async function openSent(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("tab", { name: /已发的邀请/ }));
}

describe("InviteDialog", () => {
  it.each([
    { target: "标题", shift: true },
    { target: "标题", shift: false },
    { target: "空状态", shift: true },
    { target: "空状态", shift: false },
  ])(
    "点$target 后按 Tab（shift=$shift）从当前页签继续，回车不误操作",
    async ({ target, shift }) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ invites: [] }));
      vi.stubGlobal("fetch", fetch);
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <InviteDialog
          base="http://hive"
          adminToken="t"
          roomId="general"
          linkFor={(token) => token}
          onClose={onClose}
        />,
      );
      const dialog = screen.getByRole("dialog", { name: "邀请成员" });
      if (target === "空状态") await openSent(user);
      const tab = screen.getByRole("tab", { selected: true });
      await user.click(
        target === "空状态"
          ? screen.getByText("还没有有效的邀请。")
          : screen.getByRole("heading", { name: "邀请成员" }),
      );
      expect(document.activeElement).toBe(dialog);
      await user.tab({ shift });
      expect(document.activeElement).toBe(tab);
      await user.keyboard("{Enter}");
      expect(document.activeElement).toBe(tab);
      expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledOnce();
    },
  );

  it("keeps Tab on the visible invitation panel and restores its opener on close", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ invites: [] })),
    );
    const user = userEvent.setup();
    const onClose = vi.fn();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const view = render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => token}
        onClose={onClose}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "邀请" }));
    await user.keyboard("{ArrowRight}");
    const sent = screen.getByRole("tab", { name: /已发的邀请/ });
    expect(document.activeElement).toBe(sent);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "关闭" }));
    await user.tab();
    expect(document.activeElement).toBe(sent);
    fireEvent.keyDown(sent, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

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
    const trace = screen.getByRole("switch", { name: "看执行过程" });
    expect(described(trace)).toContain("让对方看到 Agent 的执行过程");
    expect(trace.getAttribute("aria-checked")).toBe("true");
    await user.click(trace);
    expect(trace.getAttribute("aria-checked")).toBe("false");
    await user.click(screen.getByRole("button", { name: "生成并复制链接" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ allowAgents: false, showTrace: false, showFiles: true });
  });

  it("「允许对方查看工作区文件和改动」默认打开（rd-mini #1134）；关掉后随邀请发出去，列表里标出来", async () => {
    const user = userEvent.setup();
    const posted: unknown[] = [];
    const invite = {
      id: "00000000-0000-4000-8000-000000000005",
      roomId: "general",
      createdAt: new Date().toISOString(),
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
      showFiles: false,
      uses: 0,
      token: "hvi_nofiles",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ token: "hvi_nofiles", invite }), { status: 201 });
        }
        return new Response(JSON.stringify({ invites: posted.length ? [invite] : [] }), {
          status: 200,
        });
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
    const files = screen.getByRole("switch", { name: "看工作区文件" });
    expect(files.getAttribute("aria-checked")).toBe("true");
    expect(described(files)).toMatch(
      /允许对方查看工作区文件和改动.*只读.*疑似密钥文件.*只有房主能看/,
    );
    await user.click(files);
    expect(files.getAttribute("aria-checked")).toBe("false");
    await user.click(screen.getByRole("button", { name: "生成并复制链接" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ showFiles: false });
    await openSent(user);
    expect(await screen.findByText(/不能看工作区文件/)).toBeTruthy();
  });
});

describe("InviteDialog 的样子：先定权限，再选邀请谁", () => {
  const ACTIVE = {
    id: "00000000-0000-4000-8000-000000000011",
    roomId: "general",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
    allowAgents: false,
    showTrace: true,
    showFiles: true,
    uses: 0,
    token: "hvi_active",
  };

  it("四个短标签开关，长说明在 ⓘ 里；打开「直接让 Agent 干活」时就近警示；生成后链接原地显示、能再复制", async () => {
    const user = userEvent.setup();
    const posted: unknown[] = [];
    const writeText = vi.fn(async () => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ token: "hvi_new", invite: ACTIVE }), {
            status: 201,
          });
        }
        return new Response(JSON.stringify({ invites: [] }), { status: 200 });
      }),
    );
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#general?invite=${token}`}
        onClose={() => {}}
      />,
    );
    const terms = screen.getByRole("group", { name: "对方进来后可以" });
    expect(
      within(terms)
        .getAllByRole("switch")
        .map((item) => item.textContent),
    ).toEqual(["直接让 Agent 干活", "看执行过程", "看工作区文件", "再邀请别人"]);
    expect(screen.getByText("邀请附近的人、邀请链接都按这里的设置")).toBeTruthy();
    // ⓘ 悬停写长说明
    await user.hover(screen.getByRole("button", { name: "「直接让 Agent 干活」是什么意思" }));
    expect((await screen.findByRole("tooltip")).textContent).toContain("直接让房间里的 Agent 干活");
    // 关着：说要批准；打开：就近警示
    expect(screen.getByText("对方 @ 你的 Agent 时，要你点「批准」才执行。")).toBeTruthy();
    await user.click(screen.getByRole("switch", { name: "直接让 Agent 干活" }));
    const warn = screen.getByText(/对方 @ 你的 Agent 会直接执行，不用你批准/);
    expect(warn.closest(".invite-terms-note")?.className).toContain("warn");
    // 有效期在顶部，选 1 小时
    await user.click(screen.getByRole("radio", { name: "1 小时" }));

    await user.click(screen.getByRole("button", { name: "生成并复制链接" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ expiresInMinutes: 60, allowAgents: true });
    expect(await screen.findByText("http://hive/#general?invite=hvi_new")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("已复制邀请链接");
    expect(writeText).toHaveBeenCalledWith("http://hive/#general?invite=hvi_new");
    await user.click(screen.getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "再生成一个链接" })).toBeTruthy();
  });

  it("「已发的邀请」是第二个页签：标着有几条；复制、续期、撤销照旧能用，回到「邀请」时设置还在", async () => {
    const user = userEvent.setup();
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const writeText = vi.fn(async () => {});
    let invites: unknown[] = [ACTIVE];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
        if (method === "DELETE") {
          invites = [{ ...ACTIVE, revokedAt: new Date().toISOString() }];
          return new Response(JSON.stringify({ invite: invites[0] }), { status: 200 });
        }
        if (method === "POST")
          return new Response(JSON.stringify({ invite: ACTIVE }), { status: 200 });
        return new Response(JSON.stringify({ invites }), { status: 200 });
      }),
    );
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#general?invite=${token}`}
        onClose={() => {}}
      />,
    );
    // 主视图里没有列表：不跟着变长
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    await user.click(screen.getByRole("switch", { name: "看执行过程" }));
    const sentTab = await screen.findByRole("tab", { name: "已发的邀请 1" });
    expect(sentTab.getAttribute("aria-selected")).toBe("false");
    // 方向键在两个页签之间走
    screen.getByRole("tab", { name: "邀请" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(sentTab);
    expect(sentTab.getAttribute("aria-selected")).toBe("true");

    const row = screen
      .getByText("邀请链接", { selector: ".invite-item-copy strong" })
      .closest("li")!;
    await user.click(within(row).getByRole("button", { name: "复制链接" }));
    expect(writeText).toHaveBeenCalledWith("http://hive/#general?invite=hvi_active");
    expect(within(row).getByRole("button", { name: "已复制" })).toBeTruthy();

    await user.click(within(row).getByRole("button", { name: "续期" }));
    // 切到续期表单时，原按钮已被移除，下一个 Tab 不能跑到弹窗后面。
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, { key: "Tab", isComposing: true })).toBe(true);
    expect(document.activeElement).toBe(document.body);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(sentTab);
    await user.click(within(row).getByRole("radio", { name: "永久" }));
    await user.click(within(row).getByRole("button", { name: "确认续期" }));
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith("/renew"))?.body).toMatchObject({
        expiresInMinutes: null,
      }),
    );

    await user.click(await within(row).findByRole("button", { name: "撤销" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
    expect(await screen.findByText("还没有有效的邀请。")).toBeTruthy();
    expect(screen.getByRole("button", { name: /显示已到期 \/ 已撤销的 · 1/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "已发的邀请" })).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "邀请" }));
    expect(screen.getByRole("switch", { name: "看执行过程" }).getAttribute("aria-checked")).toBe(
      "false",
    );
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

    await openSent(user);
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
    await openSent(user);
    const revoke = await screen.findByRole("button", { name: "撤销" });
    await user.click(revoke);
    let dialog = await screen.findByRole("alertdialog", { name: "撤销这个邀请链接？" });
    expect(dialog.textContent).toContain("凭它加入的 2 人会立即被断开。");
    await user.click(within(dialog).getByRole("heading"));
    expect(fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true, isComposing: true })).toBe(true);
    await user.tab({ shift: true });
    const focused = document.activeElement;
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    await user.click(cancel);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(focused).toBe(cancel);
    expect(document.activeElement).toBe(revoke);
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

describe("GuestAgentDialog（浏览器里、老版本桌面端里的「带入我的 Agent」）", () => {
  it("一个对话框：名字先替人填好、跟着运行时换；生成后命令和「用客户端带进来」都在这里，没有第二个窗口", async () => {
    const user = userEvent.setup();
    const posted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            username: "alice-codex",
            expiresAt: null,
            command:
              "npx superhive join --server http://hive:8787 --room build --name alice-codex --token hvs_agent12345",
          }),
          { status: 201 },
        );
      }),
    );
    const onClose = vi.fn();
    render(
      <GuestAgentDialog
        base="http://hive:8787"
        guestToken="hvs_guest"
        roomId="build"
        username="alice"
        expiresAt={null}
        onClose={onClose}
      />,
    );
    const name = screen.getByLabelText(/^Agent 名字/) as HTMLInputElement;
    expect(name.value).toBe("alice-claude");
    await user.click(screen.getByRole("combobox", { name: "用哪个 Agent" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    expect(name.value).toBe("alice-codex");
    await user.click(screen.getByRole("button", { name: "生成接入命令" }));
    await waitFor(() => expect(posted).toEqual([{ username: "alice-codex", roomId: "build" }]));
    const status = await screen.findByRole("status");
    expect(within(status).getByText(/--provider codex .*--background$/)).toBeTruthy();
    const client = within(status).getByRole("link", { name: "用客户端带进来" });
    expect(client.getAttribute("href")).toMatch(/^superhive:\/\/agent-join\?/);
    // 名字已经写进凭证：改不了；底下只剩「完成」
    expect(name.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "生成接入命令" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "完成" }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe("InviteDialog 允许对方再邀请别人（rd-mini #884）", () => {
  const INVITE = {
    id: "00000000-0000-4000-8000-000000000004",
    roomId: "general",
    createdAt: new Date().toISOString(),
    expiresAt: null,
    allowAgents: false,
    showTrace: true,
    uses: 1,
    token: "hvi_alice",
    createdBy: { sessionId: "00000000-0000-4000-8000-0000000000a1", name: "alice" },
  };
  function stub(posted: unknown[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          return new Response(
            JSON.stringify({ token: "hvi_new", invite: { ...INVITE, uses: 0 } }),
            {
              status: 201,
            },
          );
        }
        return new Response(JSON.stringify({ invites: [INVITE] }), { status: 200 });
      }),
    );
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
  }

  it("房主：开关默认关，打开后随邀请发出去；访客发的链接标着是谁发的", async () => {
    const user = userEvent.setup();
    const posted: unknown[] = [];
    stub(posted);
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#invite=${token}`}
        onClose={() => {}}
      />,
    );
    await openSent(user);
    expect(await screen.findByText(/alice 发的/)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "邀请" }));
    const allow = screen.getByRole("switch", { name: "再邀请别人" });
    expect(described(allow)).toContain("允许对方再邀请别人");
    expect(allow.getAttribute("aria-checked")).toBe("false");
    await user.click(allow);
    await user.click(screen.getByRole("button", { name: "生成并复制链接" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ allowInvite: true });
  });

  it("房主关掉了发链接的人「再邀请别人」：用过的那条留着能续期、撤销，标「不再收新人」，不给复制", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              invites: [{ ...INVITE, redeemBefore: new Date(Date.now() - 1000).toISOString() }],
            }),
            { status: 200 },
          ),
      ),
    );
    render(
      <InviteDialog
        base="http://hive"
        adminToken="t"
        roomId="general"
        linkFor={(token) => `http://hive/#invite=${token}`}
        onClose={() => {}}
      />,
    );
    await openSent(user);
    const row = (await screen.findByText(/alice 发的/)).closest("li")!;
    expect(row.textContent).toContain("不再收新人");
    expect(within(row).queryByRole("button", { name: "复制链接" })).toBeNull();
    expect(within(row).getByRole("button", { name: "续期" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "撤销" })).toBeTruthy();
  });

  it("访客：没有再邀请别人的开关和续期，自己没有的权限不出现，写明到期上限", async () => {
    const user = userEvent.setup();
    const posted: unknown[] = [];
    stub(posted);
    const expiresAt = new Date(Date.now() + 3 * 3600_000).toISOString();
    render(
      <InviteDialog
        base="http://hive"
        adminToken="hvs_alice"
        roomId="general"
        linkFor={(token) => `http://hive/#invite=${token}`}
        onClose={() => {}}
        guest={{ expiresAt, allowAgents: false, showTrace: true, showFiles: false }}
      />,
    );
    expect(screen.queryByRole("switch", { name: "再邀请别人" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "直接让 Agent 干活" })).toBeNull();
    // 自己看不了工作区文件：给不出去，开关不出现，发出去的按关
    expect(screen.queryByRole("switch", { name: "看工作区文件" })).toBeNull();
    expect(screen.getByRole("switch", { name: "看执行过程" })).toBeTruthy();
    expect(screen.getByText(/最长到你自己到期的时候/)).toBeTruthy();
    // 访客没有附近的人：顶部只说邀请链接按这里的设置，规矩写在标题下面
    expect(screen.getByText("邀请链接按这里的设置")).toBeTruthy();
    expect(screen.queryByText(/邀请附近的人/)).toBeNull();
    expect(screen.getByText(/凭你的链接进来的人不能再邀请别人/)).toBeTruthy();
    await openSent(user);
    await screen.findByRole("button", { name: "撤销" });
    expect(screen.queryByRole("button", { name: "续期" })).toBeNull();
    // 自己发的不用再标是谁发的
    expect(screen.queryByText(/alice 发的/)).toBeNull();
    expect(screen.getByRole("heading", { name: /我发的有效链接/ })).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "邀请" }));
    await user.click(screen.getByRole("button", { name: "生成并复制链接" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ allowAgents: false, showFiles: false });
    expect((posted[0] as Record<string, unknown>).allowInvite).toBeUndefined();
  });
});

describe("GuestAccessBadge", () => {
  it("凭别的访客发的链接进来的：写「谁邀请」", () => {
    render(
      <GuestAccessBadge
        participant={
          {
            id: "p-bob",
            roomId: "general",
            username: "bob",
            type: "human",
            status: "online",
            access: {
              kind: "guest",
              sessionId: "00000000-0000-4000-8000-0000000000b1",
              expiresAt: null,
              inviterName: "alice",
            },
          } as Participant
        }
        now={Date.now()}
      />,
    );
    expect(screen.getByText("alice 邀请 · 永久")).toBeTruthy();
  });
});
