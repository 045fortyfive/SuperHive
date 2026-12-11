// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTunnel, Participant } from "@superhive/protocol";
import { AgentTunnelsGroup, agentTunnelSummary, connectionName } from "./agent-tunnels-settings";
import { GuestAccessBadge } from "./invite-dialog";
import { GuestMemberDialog, guestMemberMenuItems } from "./guest-member-dialog";
import { LocalApiError, type LocalAgentsState } from "./local-agents";

const tunnel: AgentTunnel = {
  id: "t1",
  address: "203.0.113.5:7443",
  name: "cloud-claude",
  provider: "claude",
  access: "workspace",
  model: "claude-opus",
  version: "0.9.0",
  remoteHost: "cloud-1",
  roomId: "build",
  state: "connected",
  bridge: { state: "running" },
  lastError: null,
  connectedAt: "2026-12-08T00:00:00Z",
  lastConnectedAt: "2026-12-08T00:00:00Z",
  nextRetryAt: null,
  createdAt: "2026-12-08T00:00:00Z",
};

const rooms = [
  { id: "build", name: "build" },
  { id: "design", name: "设计" },
];

const CONNECTION =
  "superhive-agent://203.0.113.5:7443?fp=abc&code=K7Q2&name=cloud-claude&provider=claude";

afterEach(() => {
  cleanup();
});

function local(list: AgentTunnel[] = [tunnel], extra: Partial<LocalAgentsState> = {}) {
  const state = {
    enabled: true,
    canManage: true,
    agentTunnels: vi.fn(async () => list),
    createAgentTunnel: vi.fn(async () => tunnel),
    updateAgentTunnel: vi.fn(async () => tunnel),
    removeAgentTunnel: vi.fn(async () => undefined),
    ...extra,
  };
  return state as typeof state & LocalAgentsState;
}

describe("设置 · 这台电脑 · 接入远端 Agent", () => {
  it("列出接入的 Agent：名字、状态、运行时、地址", async () => {
    render(<AgentTunnelsGroup local={local()} rooms={rooms} defaultRoomId="build" />);
    const row = (await screen.findByText("cloud-claude")).closest("li")!;
    expect(row.getAttribute("data-agent-tunnel-id")).toBe("t1");
    expect(row.classList.contains("running")).toBe(true);
    expect(
      within(row).getByText("已连接 · 在跑 · Claude Code claude-opus · 203.0.113.5:7443"),
    ).toBeTruthy();
    expect(
      within(row).getByRole("combobox", { name: "cloud-claude 所在的房间" }).textContent,
    ).toContain("build");
    expect(within(row).getByRole("button", { name: "断开" })).toBeTruthy();
  });

  it("摘要：状态 · 运行时和模型 · 地址；还没连上过时没有运行时", () => {
    expect(
      agentTunnelSummary({
        ...tunnel,
        state: "retrying",
        bridge: null,
        lastError: "连不上",
      }),
    ).toBe("重连中 · Claude Code claude-opus · 203.0.113.5:7443");
    expect(
      agentTunnelSummary({
        ...tunnel,
        provider: null,
        model: null,
        state: "connecting",
        bridge: null,
      }),
    ).toBe("正在连 · 203.0.113.5:7443");
  });

  it("断开的、出错的：一行原因，按钮换成「重新连接」；远端不认了不给重连", async () => {
    const api = local([
      { ...tunnel, state: "disabled", bridge: null, lastError: "房主断开了" },
      {
        ...tunnel,
        id: "t2",
        name: "other",
        state: "unauthorized",
        bridge: null,
        lastError: "配对已失效",
      },
    ]);
    render(<AgentTunnelsGroup local={api} rooms={rooms} />);
    const off = (await screen.findByText("cloud-claude")).closest("li")!;
    expect(off.classList.contains("stopped")).toBe(true);
    expect(within(off).getByText("房主断开了")).toBeTruthy();
    fireEvent.click(within(off).getByRole("button", { name: "重新连接" }));
    await waitFor(() =>
      expect(api.updateAgentTunnel).toHaveBeenCalledWith("t1", { enabled: true }),
    );
    const rejected = screen.getByText("other").closest("li")!;
    expect(rejected.classList.contains("crashed")).toBe(true);
    expect(
      within(rejected).getByText("远端不认了 · Claude Code claude-opus · 203.0.113.5:7443"),
    ).toBeTruthy();
    expect(within(rejected).queryByRole("button", { name: "重新连接" })).toBeNull();
    expect(within(rejected).queryByRole("button", { name: "断开" })).toBeNull();
  });

  it("贴进接入串：名字从串里预填，连接时按钮显示「正在配对…」，成功后清空、刷新列表", async () => {
    let finish: (value: AgentTunnel) => void = () => {};
    const list = vi.fn(async () => [] as AgentTunnel[]);
    const api = local([], {
      agentTunnels: list,
      createAgentTunnel: vi.fn(
        () =>
          new Promise<AgentTunnel>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    render(<AgentTunnelsGroup local={api} rooms={rooms} defaultRoomId="design" />);
    const input = await screen.findByRole("textbox", { name: "接入串" });
    // 没有接入的：只有表单，没有列表
    expect(screen.queryByRole("list")).toBeNull();
    fireEvent.change(input, { target: { value: CONNECTION } });
    const name = screen.getByRole("textbox", { name: "名字" }) as HTMLInputElement;
    expect(name.value).toBe("cloud-claude");
    expect(screen.getByRole("combobox", { name: "房间" }).textContent).toContain("设计");
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    expect(screen.getByRole("button", { name: "正在配对…" }).hasAttribute("disabled")).toBe(true);
    // 名字和串里的一样：不另外传，用远端的名字
    expect(api.createAgentTunnel).toHaveBeenCalledWith({
      connection: CONNECTION,
      roomId: "design",
    });
    const calls = list.mock.calls.length;
    await act(async () => finish(tunnel));
    expect((screen.getByRole("textbox", { name: "接入串" }) as HTMLInputElement).value).toBe("");
    expect(name.value).toBe("");
    expect(list.mock.calls.length).toBeGreaterThan(calls);
  });

  it("改了名字就带上；配对失败把服务端的原因写在表单下面", async () => {
    const api = local([], {
      createAgentTunnel: vi.fn(async () => {
        throw new LocalApiError("配对码不对或已过期", 409, "PAIR_FAILED", {});
      }),
    });
    render(<AgentTunnelsGroup local={api} rooms={rooms} defaultRoomId="build" />);
    fireEvent.change(await screen.findByRole("textbox", { name: "接入串" }), {
      target: { value: CONNECTION },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "名字" }), {
      target: { value: "cloud-2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    expect((await screen.findByRole("alert")).textContent).toBe("配对码不对或已过期");
    expect(api.createAgentTunnel).toHaveBeenCalledWith({
      connection: CONNECTION,
      roomId: "build",
      name: "cloud-2",
    });
    // 串还在，改一下再试
    expect((screen.getByRole("textbox", { name: "接入串" }) as HTMLInputElement).value).toBe(
      CONNECTION,
    );
  });

  it("「断开」「换房间」走 PATCH", async () => {
    const api = local();
    render(<AgentTunnelsGroup local={api} rooms={rooms} />);
    const row = (await screen.findByText("cloud-claude")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "断开" }));
    await waitFor(() =>
      expect(api.updateAgentTunnel).toHaveBeenCalledWith("t1", { enabled: false }),
    );
    await waitFor(() =>
      expect(within(row).getByRole("button", { name: "断开" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(within(row).getByRole("combobox", { name: "cloud-claude 所在的房间" }));
    fireEvent.click(screen.getByRole("option", { name: "设计" }));
    await waitFor(() =>
      expect(api.updateAgentTunnel).toHaveBeenCalledWith("t1", { roomId: "design" }),
    );
  });

  it("删除先确认，取消就不删", async () => {
    const api = local();
    render(<AgentTunnelsGroup local={api} rooms={rooms} />);
    const row = (await screen.findByText("cloud-claude")).closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "删除" }));
    const confirm = await screen.findByRole("alertdialog", { name: "删除 cloud-claude？" });
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.removeAgentTunnel).not.toHaveBeenCalled();

    fireEvent.click(within(row).getByRole("button", { name: "删除" }));
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(api.removeAgentTunnel).toHaveBeenCalledWith("t1"));
  });

  it("Server 没开这个功能（404）：整块不显示", async () => {
    const api = local([], {
      agentTunnels: vi.fn(async () => {
        throw new LocalApiError("Not found", 404, undefined, {});
      }),
    });
    const { container } = render(<AgentTunnelsGroup local={api} rooms={rooms} />);
    await waitFor(() => expect(api.agentTunnels).toHaveBeenCalled());
    await act(async () => undefined);
    expect(container.textContent).toBe("");
  });

  it("从接入串里取名字", () => {
    expect(connectionName(CONNECTION)).toBe("cloud-claude");
    expect(connectionName("superhive-agent://1.2.3.4:7443?fp=x")).toBeUndefined();
    expect(connectionName("随便写的")).toBeUndefined();
  });
});

describe("成员列表 · 房主接入的远端 Agent", () => {
  const remote: Participant = {
    id: "p1",
    roomId: "build",
    username: "cloud-claude",
    type: "agent",
    provider: "claude",
    status: "online",
    joinedAt: "2026-12-08T00:00:00Z",
    lastSeenAt: "2026-12-08T00:00:00Z",
    access: {
      kind: "guest",
      sessionId: "00000000-0000-4000-8000-000000000001",
      expiresAt: null,
      remote: true,
    },
  };

  it("标「远端」，不写访客、期限；暂停了加一句", () => {
    const { rerender } = render(<GuestAccessBadge participant={remote} now={Date.now()} />);
    expect(screen.getByText("远端")).toBeTruthy();
    expect(screen.queryByText(/访客|永久/)).toBeNull();
    rerender(
      <GuestAccessBadge
        participant={{ ...remote, access: { ...remote.access!, paused: true } }}
        now={Date.now()}
      />,
    );
    expect(screen.getByText("远端 · 已暂停")).toBeTruthy();
  });

  it("右键菜单里和访客带入的 Agent 一样能暂停、移出，没有续期", () => {
    const items = guestMemberMenuItems({
      participant: remote,
      now: Date.now(),
      canAddRoom: true,
      onOpen: () => undefined,
      onPause: () => undefined,
    });
    expect(items.map((item) => (item === "separator" ? "—" : item.label))).toEqual([
      "暂停这个 Agent",
      "移出房间…",
    ]);
    render(
      <GuestMemberDialog
        action="remove"
        participant={remote}
        base="http://hive"
        adminToken="t"
        now={Date.now()}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "把 cloud-claude 移出房间" });
    expect(
      within(dialog).getByText("它会被立即断开；要再进来，在设置里给它重新选房间。"),
    ).toBeTruthy();
  });
});
