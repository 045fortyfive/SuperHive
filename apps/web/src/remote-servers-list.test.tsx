// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteJoin } from "@superhive/protocol";
import { RemoteServerList } from "./remote-servers-list";
import type { DesktopRemoteApi, DesktopRemoteRoom, DesktopRemoteServer } from "./desktop-bridge";
import { storedRemoteGroupsCollapsedKey } from "./app-storage";
import type { LocalAgentsState } from "./local-agents";
import { hoverTooltip } from "./test-hover";

const terminal = {
  create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
  write: () => undefined,
  resize: () => undefined,
  kill: () => undefined,
  onData: () => () => undefined,
  onExit: () => () => undefined,
  onNewRequest: () => () => undefined,
};

const room = (id: string, extra: Partial<DesktopRemoteRoom> = {}) => ({
  id,
  name: `房间 ${id}`,
  unread: false,
  mention: false,
  attention: 0,
  running: 0,
  current: false,
  ...extra,
});

const servers: DesktopRemoteServer[] = [
  {
    origin: "http://10.0.0.2:8787",
    host: "10.0.0.2:8787",
    url: "http://10.0.0.2:8787/#kx001",
    lastOpenedAt: "2026-12-04T09:00:00Z",
    open: true,
    name: "小明的 Hive",
    reportedAt: new Date(Date.now() - 5_000).toISOString(),
    rooms: [
      room("kx001", { name: "设计评审", unread: true, mention: true, attention: 2, running: 1 }),
      room("general", { current: true }),
    ],
  },
  {
    origin: "http://10.0.0.3:8787",
    host: "10.0.0.3:8787",
    url: "http://10.0.0.3:8787/#design",
    lastOpenedAt: "2026-12-04T08:00:00Z",
    open: false,
    reportedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    rooms: [room("design", { name: "设计" })],
  },
];

function join(
  id: string,
  server: string,
  roomId: string | null,
  name: string,
  status: RemoteJoin["status"],
): RemoteJoin {
  return {
    id,
    server,
    roomId,
    name,
    runtime: "claude",
    access: "read-only",
    cwd: null,
    model: null,
    pid: 100,
    background: true,
    status,
    rooms: [],
    startedAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    stoppedAt: null,
    logFile: null,
    canRestart: true,
    lastError: null,
  };
}

const joins: RemoteJoin[] = [
  join("join-1", "http://10.0.0.2:8787", "kx002", "guest-bot", "online"),
  join("join-2", "http://10.0.0.2:8787", "kx002", "review-bot", "stopped"),
  join("join-3", "http://10.0.0.9:8787", "ops", "ops-bot", "connecting"),
  join("join-4", "http://10.0.0.3:8787", "design", "design-bot", "online"),
];

function installBridge(list: unknown = servers) {
  let listener: ((next: unknown) => void) | undefined;
  const remote: DesktopRemoteApi = {
    list: vi.fn(async () => list as DesktopRemoteServer[]),
    open: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    onChange: vi.fn((next) => {
      listener = next as (next: unknown) => void;
      return () => {
        listener = undefined;
      };
    }),
    onJoinRequest: () => () => undefined,
  };
  window.superhiveDesktop = { version: 1, platform: "darwin", terminal, remote };
  return { remote, push: (next: unknown) => act(() => listener?.(next)) };
}

function installLocal(list: RemoteJoin[] | Error = joins) {
  const remoteJoins = vi.fn(async () => {
    if (list instanceof Error) throw list;
    return list;
  });
  const local = { enabled: true, remoteJoins } as unknown as Pick<
    LocalAgentsState,
    "enabled" | "remoteJoins"
  >;
  return { local, remoteJoins };
}

afterEach(() => {
  cleanup();
  delete window.superhiveDesktop;
  localStorage.clear();
});

describe("侧栏「别人的服务器」", () => {
  it("按服务器分组列出两种房间：你去过的带未读、@ 我、等你处理的标记；只有 Agent 在的写哪个 Agent、在不在线", async () => {
    installBridge();
    const { local } = installLocal();
    render(<RemoteServerList local={local} />);
    const group = await screen.findByRole("group", { name: "别人的服务器" });
    const sections = within(group).getAllByRole("group");
    expect(sections.map((section) => section.getAttribute("aria-label"))).toEqual([
      "小明的 Hive",
      "10.0.0.3:8787",
      "10.0.0.9:8787",
    ]);

    const [first, second, agentOnly] = sections;
    expect(within(first!).getByText("小明的 Hive").textContent).toBe("小明的 Hive");
    expect(within(first!).queryByLabelText("窗口已打开")).not.toBeNull();
    // 去过的房间：名字、标记，和本机房间行同一套
    const design = within(first!).getByRole("button", { name: /设计评审/ });
    expect(design.getAttribute("aria-label")).toBe(
      "# 设计评审，10.0.0.2:8787，2 个任务需要处理，有人 @ 你，有未读消息，1 个任务进行中",
    );
    expect(design.querySelector(".room-task.attention")?.textContent).toBe("2");
    expect(design.querySelector(".room-task.mention")?.textContent).toBe("@");
    expect(design.querySelector(".room-task.running")).not.toBeNull();
    expect(design.querySelector(".room-unread")).not.toBeNull();
    expect(
      within(first!)
        .getByRole("button", { name: /^# 房间 general/ })
        .closest(".room-item")
        ?.classList.contains("active"),
    ).toBe(true);
    // 你进得去的房间里也有你的 Agent：并到那一行，名字下面写 Agent 和状态，点了照样打开房间
    const designAgents = within(first!).getByRole("button", { name: /^# 设计评审/ });
    // 只有 Agent 在的房间（kx002 你没进去过）：同一个房间的两个 Agent 并成一行，各自带状态
    const agentRoom = within(first!).getByRole("button", {
      name: /^# kx002，guest-bot · 在线、review-bot · 已离线，打开设置$/,
    });
    expect(
      [...agentRoom.querySelectorAll(".remote-agent")].map((item) => item.textContent),
    ).toEqual(["guest-bot在线", "review-bot已离线"]);
    expect(agentRoom.querySelector(".remote-agent.stopped .local-agent-dot")).not.toBeNull();

    expect(designAgents.querySelector(".remote-agents")).toBeNull();
    // 窗口没开着的服务器：组头写这是什么时候的数，不写房间数
    expect(within(second!).queryByLabelText("窗口已打开")).toBeNull();
    const designRow = within(second!).getByRole("button", { name: /^# 设计/ });
    expect(designRow.getAttribute("aria-label")).toBe("# 设计，10.0.0.3:8787");
    expect(
      [...designRow.querySelectorAll(".remote-agent")].map((item) => item.textContent),
    ).toEqual(["design-bot在线"]);
    expect(within(second!).getByText("5 分钟前").textContent).toBe("5 分钟前");
    expect(within(second!).getByText("5 分钟前").getAttribute("aria-description")).toBe(
      "窗口没开着，显示的是对方页面上次汇报的",
    );
    expect(within(second!).queryByText("1", { selector: ".panel-meta" })).toBeNull();
    // 只有 Agent 在的服务器也列出来，没有忘掉
    expect(within(agentOnly!).getAllByRole("button")).toHaveLength(2);
    expect(within(agentOnly!).queryByRole("button", { name: /忘掉/ })).toBeNull();
  });

  it("点去过的房间打开的是那个房间（对方的地址加 # 房间）；点只有 Agent 在的房间打开设置里对应那一行", async () => {
    const { remote } = installBridge();
    const { local } = installLocal();
    const openRemoteJoins = vi.fn();
    render(<RemoteServerList local={local} openRemoteJoins={openRemoteJoins} />);
    fireEvent.click(await screen.findByRole("button", { name: /设计评审/ }));
    expect(remote.open).toHaveBeenCalledWith("http://10.0.0.2:8787/#kx001");
    fireEvent.click(screen.getByRole("button", { name: /^# 房间 general/ }));
    expect(remote.open).toHaveBeenLastCalledWith("http://10.0.0.2:8787/#general");
    fireEvent.click(screen.getByRole("button", { name: /^# 设计，10\.0\.0\.3:8787$/ }));
    expect(remote.open).toHaveBeenLastCalledWith("http://10.0.0.3:8787/#design");
    fireEvent.click(screen.getByRole("button", { name: /^# kx002/ }));
    expect(openRemoteJoins).toHaveBeenCalledWith("join-1");
    expect(remote.open).toHaveBeenCalledTimes(3);
  });

  it("组能折叠：折叠后房间收起、组头汇总未读和等你处理的；刷新后还记得；再点一次展开", async () => {
    installBridge();
    const { local } = installLocal();
    render(<RemoteServerList local={local} />);
    const first = (await screen.findAllByRole("group", { name: "小明的 Hive" }))[0]!;
    const toggles = within(first).getAllByRole("button");
    const toggle = toggles.find((button) => button.getAttribute("aria-expanded") !== null)!;
    expect(toggle.getAttribute("aria-label")).toMatch(
      /^小明的 Hive，3 个房间，2 个任务需要处理，1 个房间有人 @ 你，1 个房间有未读消息$/,
    );
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(first).queryByRole("button", { name: /设计评审/ })).toBeNull();
    expect(toggle.querySelector(".room-task.attention")?.textContent).toBe("2");
    expect(toggle.querySelector(".room-task.mention")?.textContent).toBe("@");
    expect(toggle.querySelector(".room-group-unread")?.textContent).toBe("1");
    expect(JSON.parse(localStorage.getItem(storedRemoteGroupsCollapsedKey) ?? "[]")).toEqual([
      "http://10.0.0.2:8787",
    ]);
    cleanup();
    render(<RemoteServerList local={local} />);
    const again = (await screen.findAllByRole("group", { name: "小明的 Hive" }))[0]!;
    const toggleAgain = within(again)
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-expanded") !== null)!;
    expect(toggleAgain.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleAgain);
    expect(within(again).queryByRole("button", { name: /设计评审/ })).not.toBeNull();
  });

  it("忘掉：先问一句，确认了才让桌面端删；取消后焦点回到忘掉按钮", async () => {
    const { remote, push } = installBridge();
    const { local } = installLocal();
    render(<RemoteServerList local={local} />);
    const group = (await screen.findAllByRole("group", { name: "小明的 Hive" }))[0]!;
    const forget = within(group).getByRole("button", { name: /^忘掉 10\.0\.0\.2:8787/ });
    fireEvent.click(forget);
    fireEvent.click(within(group).getByRole("button", { name: "取消" }));
    expect(remote.remove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(
      within(group).getByRole("button", { name: /^忘掉 10\.0\.0\.2:8787/ }),
    );
    fireEvent.click(within(group).getByRole("button", { name: /^忘掉 10\.0\.0\.2:8787/ }));
    fireEvent.click(within(group).getByRole("button", { name: "忘掉" }));
    expect(remote.remove).toHaveBeenCalledWith("http://10.0.0.2:8787");
    // 桌面端推来新列表：忘掉的服务器没了
    push(servers.slice(1));
    expect(screen.queryByRole("group", { name: "小明的 Hive" })).toBeNull();
  });

  it("老版本桌面端没有房间数据：只列服务器；浏览器里打开时整块不出", async () => {
    installBridge([
      {
        origin: "http://old:8787",
        host: "old:8787",
        url: "http://old:8787/",
        lastOpenedAt: "",
        open: false,
      },
    ]);
    const { local } = installLocal(new Error("no api"));
    render(<RemoteServerList local={local} />);
    const group = await screen.findByRole("group", { name: "别人的服务器" });
    expect(within(group).getAllByRole("group")).toHaveLength(1);
    expect(within(group).queryByRole("button", { name: /^#/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /ops-bot/ })).toBeNull();
    cleanup();
    delete window.superhiveDesktop;
    render(<RemoteServerList local={local} />);
    expect(screen.queryByRole("group", { name: "别人的服务器" })).toBeNull();
  });
});

describe("侧栏「别人的服务器」的旧数据", () => {
  it("窗口开着、对方页面这次载入后还没汇报：组头写「没汇报过」，悬停说清是页面没汇报，不是窗口没开", async () => {
    installBridge([
      {
        origin: "http://10.0.0.2:8787",
        host: "10.0.0.2:8787",
        url: "http://10.0.0.2:8787/#kx001",
        lastOpenedAt: "2026-12-04T09:00:00Z",
        open: true,
        rooms: [room("kx001", { name: "设计评审" })],
      },
    ]);
    const { local } = installLocal([]);
    render(<RemoteServerList local={local} />);
    const group = (await screen.findAllByRole("group", { name: "10.0.0.2:8787" }))[0]!;
    expect(within(group).getByLabelText("窗口已打开")).not.toBeNull();
    const stale = within(group).getByText("没汇报过");
    expect(stale.textContent).toBe("没汇报过");
    expect(await hoverTooltip(stale)).toBe(
      "窗口开着，但对方页面还没汇报房间：可能停在登录页，或是旧版本的网页",
    );
    // 旧数据的位置不写房间数
    expect(within(group).queryByText("1", { selector: ".panel-meta" })).toBeNull();
  });
});
