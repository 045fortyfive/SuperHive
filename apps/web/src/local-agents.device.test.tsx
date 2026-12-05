// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAgent } from "@superhive/protocol";
import { OwnerDevicesPanel } from "./host-settings";
import { AgentSettingsDialog } from "./agent-settings-dialog";
import { useLocalAgents, type LocalAgentsState } from "./local-agents";

/** 房主在其他设备上：凭设备令牌管理 Server 所在电脑，和本机同等，不用申请 */

const DEVICE_TOKEN = "hod_device";
const DEVICE_ID = "00000000-0000-4000-8000-0000000000d1";

const agent: LocalAgent = {
  id: "00000000-0000-4000-8000-0000000000a1",
  provider: "omp",
  name: "rd-omp",
  access: "full",
  cwd: "/Users/rd/work",
  model: null,
  effort: null,
  compactWindow: null,
  cacheTtl: null,
  avatar: null,
  status: "stopped",
  pid: null,
  startedAt: null,
  lastExitCode: null,
  lastError: null,
  restarts: 0,
  createdAt: new Date().toISOString(),
  mcpDisabled: [],
  autoSteer: false,
};

type Call = { url: string; method: string; headers: Headers; body?: unknown };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** 可编程的假 Server：handler 返回 undefined 时走默认响应 */
function fakeServer(handler?: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      };
      calls.push(call);
      const custom = handler?.(call);
      if (custom) return custom;
      if (call.url.endsWith("/api/local/session")) {
        return json({
          enabled: true,
          mode: "device",
          deviceId: DEVICE_ID,
          hostLabel: "studio-mac",
        });
      }
      if (call.url.endsWith("/api/local/agents")) return json({ agents: [agent] });
      if (call.url.endsWith("/api/local/keep-awake")) return json({ error: "off" }, 404);
      return json({ error: "not found" }, 404);
    }),
  );
  return calls;
}

describe("房主设备上的本机功能", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("用设备令牌请求，不带本机凭证；登录了就能管理，没有申请这一步", async () => {
    const calls = fakeServer();
    function Harness() {
      const local = useLocalAgents("", true, DEVICE_TOKEN);
      return local.agents[0] ? (
        <AgentSettingsDialog agent={local.agents[0]} local={local} onClose={() => undefined} />
      ) : null;
    }
    render(<Harness />);
    await waitFor(async () =>
      expect(
        ((await screen.findByRole("button", { name: "启动" })) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect((screen.getByRole("button", { name: "删除" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(screen.queryByText(/申请管理|先申请/)).toBeNull();
    for (const call of calls.filter((item) => item.url.includes("/api/local/"))) {
      expect(call.headers.get("Authorization")).toBe(`Bearer ${DEVICE_TOKEN}`);
      expect(call.headers.get("X-Hive-Owner")).toBeNull();
    }
  });

  it("完全权限的 Agent 直接启动，不等批准", async () => {
    const calls = fakeServer((call) =>
      call.url.endsWith(`/api/local/agents/${agent.id}/start`)
        ? json({ agent: { ...agent, status: "starting" } })
        : undefined,
    );
    const { result } = renderHook(() => useLocalAgents("", true, DEVICE_TOKEN));
    await waitFor(() => expect(result.current.canManage).toBe(true));
    await act(() => result.current.act(agent.id, "start"));
    const starts = calls.filter((call) => call.url.endsWith("/start"));
    expect(starts).toHaveLength(1);
    expect(starts[0]!.headers.get("X-Hive-Approval")).toBeNull();
    expect(calls.some((call) => call.url.includes("/api/local/approvals"))).toBe(false);
  });

  it("本机 Agent 关着：房主照样能用消息保留和数据占用（本机带房主令牌、设备带设备令牌），Agent 功能还是收着", async () => {
    for (const owner of [
      { mode: "local", ownerToken: "owner-token", hostLabel: "studio-mac" },
      { mode: "device", hostLabel: "studio-mac" },
    ] as const) {
      const calls = fakeServer((call) => {
        if (call.url.endsWith("/api/local/session"))
          return json({ enabled: false, reason: "本机 Agent 已关闭", owner });
        if (call.url.endsWith("/api/local/storage"))
          return json({ dir: "/data", database: { bytes: 1, freeBytes: 0 } });
        return undefined;
      });
      const { result, unmount } = renderHook(() =>
        useLocalAgents("", true, owner.mode === "device" ? DEVICE_TOKEN : undefined),
      );
      await waitFor(() => expect(result.current.ownerAccess).toBe(true));
      expect(result.current.enabled).toBe(false);
      expect(result.current.canManage).toBe(false);
      await act(async () => void (await result.current.dataUsage()));
      const storage = calls.find((call) => call.url.endsWith("/api/local/storage"))!;
      if (owner.mode === "local") expect(storage.headers.get("X-Hive-Owner")).toBe("owner-token");
      else expect(storage.headers.get("Authorization")).toBe(`Bearer ${DEVICE_TOKEN}`);
      // Agent 列表不去拉
      expect(calls.some((call) => call.url.endsWith("/api/local/agents"))).toBe(false);
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("设备被退出后本机功能整体收起", async () => {
    let revoked = false;
    fakeServer((call) =>
      revoked && call.url.endsWith("/api/local/agents")
        ? json({ error: "失效", code: "DEVICE_SESSION_INVALID" }, 401)
        : undefined,
    );
    const { result } = renderHook(() => useLocalAgents("", true, DEVICE_TOKEN));
    await waitFor(() => expect(result.current.canManage).toBe(true));
    revoked = true;
    await waitFor(() => expect(result.current.enabled).toBe(false), { timeout: 5_000 });
    expect(result.current.canManage).toBe(false);
    expect(result.current.reason).toBe("失效");
  });

  it("设备上的已登录设备：和本机一样能显示登录二维码、复制接入令牌、退出别的设备", async () => {
    const devices = [
      { id: DEVICE_ID, name: "iPhone", source: "pair", createdAt: "", lastSeenAt: "" },
      { id: "other", name: "iPad", source: "im", createdAt: "", lastSeenAt: "" },
    ];
    const local = {
      enabled: true,
      mode: "device",
      deviceId: DEVICE_ID,
      canManage: true,
      ownerDevices: async () => devices,
      ownerPasswordStatus: async () => ({ set: false }),
    } as unknown as LocalAgentsState;
    render(<OwnerDevicesPanel local={local} />);
    expect(await screen.findByText("iPhone（这台）")).toBeTruthy();
    expect(screen.getByRole("button", { name: "显示登录二维码" })).toBeTruthy();
    expect(screen.getByText("房主接入令牌（高级）")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "退出登录" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "退出其他所有设备" })).toBeTruthy();
    // 还没设房主密码：设备上也能直接设第一个
    expect(await screen.findByRole("button", { name: "设置密码" })).toBeTruthy();
  });

  it("退出其他所有设备先确认：危险操作默认停在取消上，确认了才退出", async () => {
    const user = userEvent.setup();
    const devices = [
      { id: DEVICE_ID, name: "iPhone", source: "pair", createdAt: "", lastSeenAt: "" },
      { id: "other", name: "iPad", source: "im", createdAt: "", lastSeenAt: "" },
    ];
    const revokeAllOwnerDevices = vi.fn(async () => undefined);
    const local = {
      enabled: true,
      mode: "device",
      deviceId: DEVICE_ID,
      canManage: true,
      ownerDevices: async () => devices,
      ownerPasswordStatus: async () => ({ set: false }),
      revokeAllOwnerDevices,
    } as unknown as LocalAgentsState;
    render(<OwnerDevicesPanel local={local} />);
    const button = await screen.findByRole("button", { name: "退出其他所有设备" });
    await user.click(button);
    let dialog = await screen.findByRole("alertdialog", { name: "退出其他所有已登录的设备？" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(revokeAllOwnerDevices).not.toHaveBeenCalled();
    await user.click(button);
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "全部退出" }));
    await waitFor(() => expect(revokeAllOwnerDevices).toHaveBeenCalledOnce());
  });
});

describe("本机 Agent 列表后台刷新", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("首次拉取失败（如 Server 换代中）后，面板没打开也会自己补上", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let agentsCalls = 0;
    fakeServer((call) => {
      if (!call.url.endsWith("/api/local/agents")) return undefined;
      agentsCalls += 1;
      return agentsCalls === 1 ? json({ error: "restarting" }, 503) : undefined;
    });
    const { result } = renderHook(() => useLocalAgents("", false, DEVICE_TOKEN));
    await waitFor(() => expect(agentsCalls).toBe(1));
    expect(result.current.agents).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitFor(() => expect(result.current.agents.map((item) => item.name)).toEqual(["rd-omp"]));
  });
});
