// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { GuestAccessBadge, GuestAgentDialog, InviteDialog } from "./invite-dialog";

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
    const files = screen.getByRole("switch", { name: /允许对方查看工作区文件和改动/ });
    expect(files.getAttribute("aria-checked")).toBe("true");
    expect(files.textContent).toMatch(/只读.*疑似密钥文件.*只有房主能看/);
    await user.click(files);
    expect(files.getAttribute("aria-checked")).toBe("false");
    await user.click(screen.getByRole("button", { name: /生成/ }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ showFiles: false });
    expect(await screen.findByText(/不能看工作区文件/)).toBeTruthy();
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
    expect(await screen.findByText(/alice 发的/)).toBeTruthy();
    const allow = screen.getByRole("switch", { name: /允许对方再邀请别人/ });
    expect(allow.getAttribute("aria-checked")).toBe("false");
    await user.click(allow);
    await user.click(screen.getByRole("button", { name: /生成/ }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ allowInvite: true });
  });

  it("房主关掉了发链接的人「再邀请别人」：用过的那条留着能续期、撤销，标「不再收新人」，不给复制", async () => {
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
    await screen.findByRole("button", { name: "撤销" });
    expect(screen.queryByRole("switch", { name: /允许对方再邀请别人/ })).toBeNull();
    expect(screen.queryByRole("switch", { name: /直接让房间里的 Agent 干活/ })).toBeNull();
    // 自己看不了工作区文件：给不出去，开关不出现，发出去的按关
    expect(screen.queryByRole("switch", { name: /查看工作区文件/ })).toBeNull();
    expect(screen.getByRole("switch", { name: /执行过程/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "续期" })).toBeNull();
    // 自己发的不用再标是谁发的
    expect(screen.queryByText(/alice 发的/)).toBeNull();
    expect(screen.getByText(/最长到你自己到期的时候/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: /我发的有效链接/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /生成/ }));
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
