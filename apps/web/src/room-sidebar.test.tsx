// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOCS_BASE_URL } from "@superhive/protocol";
import { setLocalePreference } from "./i18n";
import { DESKTOP_DOWNLOAD_URL, RoomSidebar } from "./room-sidebar";
import type { RoomSummary } from "@superhive/protocol";
import type { RoomRowStatus } from "./room-groups";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

type Props = ComponentProps<typeof RoomSidebar>;

/** 菜单开关交给真实 state，测点击、点外面、Esc 的效果 */
function StatefulSidebar(patch: Partial<Props>) {
  const [open, setOpen] = useState(false);
  return <RoomSidebar {...props({ ...patch, userMenuOpen: open, setUserMenuOpen: setOpen })} />;
}

function props(patch: Partial<Props> = {}): Props {
  return {
    activeRoomCount: 0,
    attention: { items: [], open: vi.fn() } as unknown as Props["attention"],
    attentionGroup: true,
    closeMobilePanel: vi.fn(),
    connectionState: "online",
    currentRoomId: "general",
    freezeRoomList: vi.fn(),
    incidentAttention: [],
    incidentEntry: undefined,
    isOwner: true,
    mobilePanel: undefined,
    fingerTyping: false,
    openActivity: vi.fn(),
    openShortcuts: vi.fn(),
    openRoomDialog: vi.fn(),
    panelWidths: { rooms: 240, members: 240, preview: 480 },
    renderRoomItem: () => null,
    resizePanel: vi.fn(),
    roomNameOf: (id) => id,
    roomStatusOf: () => ({ running: 0, attention: 0, unseenDone: 0, unread: false }),
    roomReorder: {
      dragging: false,
      scrollRef: createRef(),
      listRef: createRef(),
    } as unknown as Props["roomReorder"],
    roomsCloseRef: createRef(),
    scheduleCounts: { pending: 0, attention: 0 },
    openSchedules: vi.fn(),
    setImDialogOpen: vi.fn(),
    setConnectorsOpen: vi.fn(),
    setMobilePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
    setShowArchivedRooms: vi.fn(),
    setThemePreference: vi.fn(),
    setUserMenuOpen: vi.fn(),
    setUsername: vi.fn(),
    settingsTriggerRef: createRef(),
    showArchivedRooms: false,
    sidebarRooms: { pinned: [], others: [] },
    taskCounts: { waiting: 0, attention: 0, running: 0, queued: 0 },
    thawRoomList: vi.fn(),
    themePreference: "system",
    unreadMentionCount: 0,
    userMenuOpen: false,
    userMenuTriggerRef: createRef(),
    username: "rd",
    ...patch,
  };
}

describe("sidebar 「Agent 任务」上的数字", () => {
  it("和弹窗分段同一个口径：绿点是进行中，黄色是等你回答加需要处理，排队的不上角标", () => {
    render(
      <RoomSidebar
        {...props({ taskCounts: { waiting: 1, attention: 2, running: 3, queued: 4 } })}
      />,
    );
    const entry = screen.getByRole("button", { name: /^Agent 任务/ });
    expect(entry.getAttribute("aria-label")).toBe(
      "Agent 任务，3 个进行中，1 个等你回答，2 个需要处理，4 个排队",
    );
    expect(entry.querySelector(".sidebar-badge.running")?.textContent).toBe("3");
    expect(entry.querySelector(".sidebar-badge.warning")?.textContent).toBe("3");
    expect(entry.querySelectorAll(".sidebar-badge")).toHaveLength(2);
  });

  it("只有排队的：不上角标，读屏和悬停说明里写清有几个排队", () => {
    render(
      <RoomSidebar
        {...props({ taskCounts: { waiting: 0, attention: 0, running: 0, queued: 2 } })}
      />,
    );
    const entry = screen.getByRole("button", { name: "Agent 任务，2 个排队" });
    expect(entry.querySelector(".sidebar-badge")).toBeNull();
  });
});

describe("sidebar 上的快捷键提示", () => {
  function setPlatform(platform: string) {
    const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
    Object.defineProperty(navigator, "platform", { configurable: true, get: () => platform });
    return () => {
      delete (navigator as { platform?: string }).platform;
      if (original) Object.defineProperty(Navigator.prototype, "platform", original);
    };
  }

  it("「搜索」右边一直写着 ⌘K，Windows 写 Ctrl K；只用手指操作时不显示", () => {
    const restore = setPlatform("MacIntel");
    try {
      const { rerender } = render(<RoomSidebar {...props()} />);
      const search = screen.getByRole("button", { name: "搜索消息" });
      const keys = search.querySelector(".sidebar-shortcut");
      expect([...keys!.querySelectorAll("kbd")].map((kbd) => kbd.textContent)).toEqual(["⌘", "K"]);
      // 悬停说明里连 ⌘P 跳转一起写上
      expect(document.getElementById(search.getAttribute("aria-describedby")!)?.textContent).toBe(
        "搜索所有房间的消息 (⌘K) 跳转到房间、Agent 或任务 (⌘P)",
      );

      rerender(<RoomSidebar {...props({ fingerTyping: true })} />);
      expect(search.querySelector(".sidebar-shortcut")).toBeNull();
    } finally {
      restore();
    }

    const restoreWindows = setPlatform("Win32");
    try {
      cleanup();
      render(<RoomSidebar {...props()} />);
      const keys = screen
        .getByRole("button", { name: "搜索消息" })
        .querySelector(".sidebar-shortcut");
      expect([...keys!.querySelectorAll("kbd")].map((kbd) => kbd.textContent)).toEqual([
        "Ctrl",
        "K",
      ]);
      expect(keys!.getAttribute("aria-label")).toBe("Ctrl+K");
    } finally {
      restoreWindows();
    }
  });

  it("房主：新建房间和搜索一行（搜索只剩图标和 ⌘K），连接 IM 和连接器一行；访客的搜索照旧整行", () => {
    const restore = setPlatform("MacIntel");
    try {
      const setConnectorsOpen = vi.fn();
      const { rerender } = render(<RoomSidebar {...props({ setConnectorsOpen })} />);
      const search = screen.getByRole("button", { name: "搜索消息" });
      const create = screen.getByRole("button", { name: "新建房间" });
      expect(search.parentElement).toBe(create.parentElement);
      expect(search.parentElement?.className).toBe("sidebar-action-row");
      expect(search.textContent).toBe("⌘K");
      const connectors = screen.getByRole("button", { name: "连接器" });
      expect(connectors.parentElement).toBe(
        screen.getByRole("button", { name: "连接 IM" }).parentElement,
      );
      fireEvent.click(connectors);
      expect(setConnectorsOpen).toHaveBeenCalledWith(true);

      rerender(<RoomSidebar {...props({ isOwner: false })} />);
      const guestSearch = screen.getByRole("button", { name: "搜索消息" });
      expect(guestSearch.parentElement?.className).toBe("sidebar-actions");
      expect(guestSearch.textContent).toBe("搜索⌘K");
      expect(screen.queryByRole("button", { name: "连接器" })).toBeNull();
    } finally {
      restore();
    }
  });

  it("「连接器」平时不带数字；有邮箱授权码失效时标黄色计数，读屏也念出来", () => {
    const { rerender } = render(<RoomSidebar {...props()} />);
    const entry = screen.getByRole("button", { name: "连接器" });
    expect(entry.querySelector(".sidebar-badge")).toBeNull();
    rerender(<RoomSidebar {...props({ connectorIssues: 2 })} />);
    const flagged = screen.getByRole("button", { name: "连接器，2 个需要处理" });
    expect(flagged.querySelector(".sidebar-badge.warning")?.textContent).toBe("2");
    expect(document.getElementById(flagged.getAttribute("aria-describedby")!)?.textContent).toBe(
      "2 个邮箱的授权码失效了，点开更新",
    );
  });

  it("「Agent 任务」的悬停说明里写着 ⌘J 跳到下一个要你处理的任务", () => {
    const restore = setPlatform("MacIntel");
    try {
      render(
        <RoomSidebar
          {...props({ taskCounts: { waiting: 0, attention: 1, running: 0, queued: 0 } })}
        />,
      );
      const entry = screen.getByRole("button", { name: /^Agent 任务/ });
      expect(document.getElementById(entry.getAttribute("aria-describedby")!)?.textContent).toBe(
        "1 个需要处理 跳到下一个要你处理的任务 (⌘J)",
      );
    } finally {
      restore();
    }
  });

  it("用户菜单里有「快捷键」，点了收起菜单、打开快捷键帮助，关上后焦点回到头像那一栏", () => {
    const openShortcuts = vi.fn();
    const setUserMenuOpen = vi.fn();
    const userMenuTriggerRef = createRef<HTMLButtonElement>();
    const { rerender } = render(
      <RoomSidebar
        {...props({ userMenuOpen: true, openShortcuts, setUserMenuOpen, userMenuTriggerRef })}
      />,
    );
    const item = screen.getByRole("menuitem", { name: "快捷键" });
    expect(item.querySelector(".key-combo")?.textContent).toBe("?");
    fireEvent.click(item);
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);
    expect(openShortcuts).toHaveBeenCalledWith(userMenuTriggerRef.current);
    expect(userMenuTriggerRef.current).toBe(screen.getByRole("button", { name: "用户菜单" }));

    // 手机上没有键盘，不放这一项
    rerender(<RoomSidebar {...props({ userMenuOpen: true, fingerTyping: true })} />);
    expect(screen.queryByRole("menuitem", { name: "快捷键" })).toBeNull();
  });
});

describe("sidebar incident entry", () => {
  it("keeps the identity menu and feedback as independent accessible buttons", () => {
    const openFeedback = vi.fn();
    const setUserMenuOpen = vi.fn();
    const { rerender } = render(<RoomSidebar {...props({ openFeedback, setUserMenuOpen })} />);
    const menu = screen.getByRole("button", { name: "用户菜单" });
    const feedback = screen.getByRole("button", { name: "反馈问题 / 建议功能" });
    expect(menu.contains(feedback)).toBe(false);
    expect(menu.querySelector(".icon")).toBeNull();
    fireEvent.click(feedback);
    expect(openFeedback).toHaveBeenCalledTimes(1);
    expect(setUserMenuOpen).not.toHaveBeenCalled();
    fireEvent.click(menu);
    expect(setUserMenuOpen).toHaveBeenCalled();
    rerender(<RoomSidebar {...props({ openFeedback, userMenuOpen: true })} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "反馈问题 / 建议功能" }));
    expect(openFeedback).toHaveBeenCalledTimes(2);
  });
  it("opens the menu only by clicking: hover does nothing, click toggles, outside click and Esc close", () => {
    const matchMedia = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({ matches: query === "(hover: hover)" }) as MediaQueryList);
    try {
      const { container } = render(<StatefulSidebar />);
      const chip = screen.getByRole("button", { name: "用户菜单" });
      fireEvent.mouseEnter(container.querySelector(".sidebar-user")!);
      fireEvent.mouseOver(chip);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(chip);
      expect(screen.getByRole("menu")).toBeTruthy();
      expect(chip.getAttribute("aria-expanded")).toBe("true");
      // 点菜单里面（主题那一行）不关
      fireEvent.mouseDown(screen.getByRole("menu"));
      expect(screen.getByRole("menu")).toBeTruthy();
      fireEvent.click(chip);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(chip);
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(chip);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(chip);
    } finally {
      matchMedia.mockRestore();
    }
  });

  it("puts 「设置」 next to feedback as its own button, not in the menu", () => {
    const setSettingsOpen = vi.fn();
    const settingsTriggerRef = createRef<HTMLButtonElement>();
    const { rerender } = render(
      <StatefulSidebar
        openFeedback={vi.fn()}
        setSettingsOpen={setSettingsOpen}
        settingsTriggerRef={settingsTriggerRef}
      />,
    );
    const settings = screen.getByRole("button", { name: "设置" });
    expect(settingsTriggerRef.current).toBe(settings);
    const feedback = screen.getByRole("button", { name: "反馈问题 / 建议功能" });
    expect(feedback.nextElementSibling).toBe(settings);

    fireEvent.click(screen.getByRole("button", { name: "用户菜单" }));
    expect(screen.queryByRole("menuitem", { name: "设置" })).toBeNull();
    fireEvent.click(settings);
    expect(setSettingsOpen).toHaveBeenCalledWith(true);
    expect(screen.queryByRole("menu")).toBeNull();

    // 没有反馈按钮时照样在头像栏右侧
    rerender(<StatefulSidebar setSettingsOpen={setSettingsOpen} />);
    expect(screen.queryByRole("button", { name: "反馈问题 / 建议功能" })).toBeNull();
    expect(screen.getByRole("button", { name: "用户菜单" }).nextElementSibling).toBe(
      screen.getByRole("button", { name: "设置" }),
    );
  });

  it("isn't there unless the page is the owner's on this computer", () => {
    render(<RoomSidebar {...props()} />);
    expect(screen.getByRole("button", { name: "Agent 任务" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^故障/ })).toBeNull();
  });

  it("sits with the quick actions, with a count only when something needs handling", () => {
    const open = vi.fn();
    const { rerender } = render(<RoomSidebar {...props({ incidentEntry: { count: 0, open } })} />);
    const quick = screen.getByRole("navigation", { name: "快捷操作" });
    const entry = screen.getByRole("button", { name: "故障" });
    expect(quick.contains(entry)).toBe(true);
    expect(entry.querySelector(".sidebar-badge")).toBeNull();
    fireEvent.click(entry);
    expect(open).toHaveBeenCalledWith(entry);

    rerender(<RoomSidebar {...props({ incidentEntry: { count: 3, open } })} />);
    const counted = screen.getByRole("button", { name: "故障，3 条待处理" });
    expect(counted.querySelector(".sidebar-badge")?.textContent).toBe("3");
  });

  it("opens the escalated incident from 「需要你处理」", () => {
    const open = vi.fn();
    render(
      <RoomSidebar
        {...props({
          incidentEntry: { count: 1, open },
          incidentAttention: [{ id: "i1", kind: "incident", title: "TypeError: escalated" }],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /TypeError: escalated/ }));
    expect(open).toHaveBeenCalledWith(undefined, "i1");
  });
});

describe("sidebar schedules entry", () => {
  it("sits with Agent tasks for everyone, guests included, and opens the panel", () => {
    const openSchedules = vi.fn();
    render(<RoomSidebar {...props({ isOwner: false, openSchedules })} />);
    const quick = screen.getByRole("navigation", { name: "快捷操作" });
    const entry = screen.getByRole("button", { name: "定时任务" });
    expect(quick.contains(entry)).toBe(true);
    // 紧跟在「Agent 任务」后面
    const actions: HTMLElement[] = [...quick.querySelectorAll("button")];
    expect(actions.indexOf(entry)).toBe(
      actions.indexOf(screen.getByRole("button", { name: "Agent 任务" })) + 1,
    );
    expect(entry.getAttribute("aria-haspopup")).toBe("dialog");
    expect(entry.querySelector(".sidebar-badge")).toBeNull();
    fireEvent.click(entry);
    expect(openSchedules).toHaveBeenCalledWith(entry);
  });

  it("counts pending ones and flags new failures and misses in warning color", () => {
    const { rerender } = render(
      <RoomSidebar {...props({ scheduleCounts: { pending: 4, attention: 0 } })} />,
    );
    const pending = screen.getByRole("button", { name: "定时任务，4 个待执行" });
    const badges = () => [...pending.querySelectorAll(".sidebar-badge")];
    expect(badges().map((badge) => [badge.className, badge.textContent])).toEqual([
      ["sidebar-badge", "4"],
    ]);

    rerender(<RoomSidebar {...props({ scheduleCounts: { pending: 120, attention: 2 } })} />);
    const flagged = screen.getByRole("button", {
      name: "定时任务，120 个待执行，2 个没有正常完成",
    });
    expect(
      [...flagged.querySelectorAll(".sidebar-badge")].map((badge) => [
        badge.className,
        badge.textContent,
      ]),
    ).toEqual([
      ["sidebar-badge", "99+"],
      ["sidebar-badge warning", "2"],
    ]);
  });
});

describe("sidebar user menu", () => {
  it("offers 「在其他设备登录」 only when the page can manage owner devices", () => {
    const openOwnerDevices = vi.fn();
    const setUserMenuOpen = vi.fn();
    const { rerender } = render(<RoomSidebar {...props({ userMenuOpen: true })} />);
    expect(screen.queryByRole("menuitem", { name: "在其他设备登录" })).toBeNull();

    rerender(<RoomSidebar {...props({ userMenuOpen: true, openOwnerDevices, setUserMenuOpen })} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "在其他设备登录" }));
    expect(openOwnerDevices).toHaveBeenCalled();
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);
  });

  it("links 「帮助与文档」 to the docs site in a new tab, in the interface language", () => {
    const setUserMenuOpen = vi.fn();
    const { rerender } = render(
      <RoomSidebar {...props({ userMenuOpen: true, setUserMenuOpen })} />,
    );
    const docs = screen.getByRole("menuitem", { name: /帮助与文档/ });
    expect(docs.getAttribute("href")).toBe(DOCS_BASE_URL);
    expect(docs.getAttribute("target")).toBe("_blank");
    fireEvent.click(docs);
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);

    setLocalePreference("en");
    try {
      rerender(<RoomSidebar {...props({ userMenuOpen: true })} />);
      expect(screen.getByRole("menuitem", { name: /Help & docs/ }).getAttribute("href")).toBe(
        `${DOCS_BASE_URL}en/`,
      );
    } finally {
      setLocalePreference("zh-CN");
    }
  });

  it("links 「下载客户端」 to the latest GitHub release in the browser, but not in the desktop app", () => {
    const setUserMenuOpen = vi.fn();
    const setMobilePanel = vi.fn();
    const { rerender } = render(
      <RoomSidebar {...props({ userMenuOpen: true, setUserMenuOpen, setMobilePanel })} />,
    );
    const download = screen.getByRole("menuitem", { name: /下载客户端/ });
    expect(DESKTOP_DOWNLOAD_URL).toBe("https://github.com/wangrongding/SuperHive/releases/latest");
    expect(download.getAttribute("href")).toBe(DESKTOP_DOWNLOAD_URL);
    expect(download.getAttribute("target")).toBe("_blank");
    expect(download.getAttribute("rel")).toBe("noreferrer");
    fireEvent.click(download);
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);
    expect(setMobilePanel).toHaveBeenCalledWith(undefined);

    const noop = () => () => {};
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: Object.fromEntries(
        ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
          name,
          noop,
        ]),
      ),
    };
    try {
      rerender(<RoomSidebar {...props({ userMenuOpen: true })} />);
      expect(screen.getByRole("menuitem", { name: /帮助与文档/ })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: /下载客户端/ })).toBeNull();
    } finally {
      delete window.superhiveDesktop;
    }
  });
});

function room(id: string, patch: Partial<RoomSummary> = {}): RoomSummary {
  return {
    id,
    name: id,
    createdAt: "2026-12-01T00:00:00.000Z",
    onlineCount: 1,
    latestSeq: 0,
    ...patch,
  };
}

/** 房间行只画名字，够看出哪几行露在外面、排在哪一段 */
const renderRoomItem = (item: RoomSummary) => (
  <div key={item.id} className="room-item" data-room={item.id}>
    # {item.name}
  </div>
);

const idle: RoomRowStatus = { running: 0, attention: 0, unseenDone: 0, unread: false };

function roomIds(container: ParentNode): string[] {
  return [...container.querySelectorAll<HTMLElement>("[data-room]")].map(
    (element) => element.dataset.room!,
  );
}

describe("sidebar 飞书房间分组", () => {
  const others = [
    room("general"),
    room("dafront", { imGroups: 1 }),
    room("zbot", { imGroups: 2 }),
    room("autoclaw"),
    room("ddd", { imGroups: 1 }),
  ];

  it("绑了飞书群的房间归到列表后面的「飞书」组里，组头带房间数，组内保持原来的先后", () => {
    const { container } = render(
      <RoomSidebar {...props({ renderRoomItem, sidebarRooms: { pinned: [], others } })} />,
    );
    const group = screen.getByRole("group", { name: "飞书" });
    expect(roomIds(group)).toEqual(["dafront", "zbot", "ddd"]);
    expect(roomIds(container.querySelector(".room-scroll")!)).toEqual([
      "general",
      "autoclaw",
      "dafront",
      "zbot",
      "ddd",
    ]);
    const toggle = within(group).getByRole("button", { name: "飞书，3 个房间" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("3");
  });

  it("没有绑飞书群的房间时不出这一组", () => {
    render(
      <RoomSidebar
        {...props({ renderRoomItem, sidebarRooms: { pinned: [], others: [room("general")] } })}
      />,
    );
    expect(screen.queryByRole("group", { name: "飞书" })).toBeNull();
  });

  it("置顶的飞书房间留在置顶区，不进飞书组", () => {
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          sidebarRooms: { pinned: [room("pinned-feishu", { imGroups: 1, pinned: 0 })], others },
        })}
      />,
    );
    expect(roomIds(screen.getByRole("group", { name: "已置顶" }))).toEqual(["pinned-feishu"]);
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([
      "dafront",
      "zbot",
      "ddd",
    ]);
  });

  it("点组头折叠、再点展开；Enter 和空格是按钮自带的；折叠状态记在本地，重新打开页面后保持", () => {
    const view = render(
      <RoomSidebar {...props({ renderRoomItem, sidebarRooms: { pinned: [], others } })} />,
    );
    const toggle = () => screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle().tagName).toBe("BUTTON");
    expect(toggle().getAttribute("type")).toBe("button");
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([]);
    expect(localStorage.getItem("superhive.room-groups-collapsed")).toBe('["feishu"]');

    view.unmount();
    render(<RoomSidebar {...props({ renderRoomItem, sidebarRooms: { pinned: [], others } })} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([]);

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([
      "dafront",
      "zbot",
      "ddd",
    ]);
    expect(localStorage.getItem("superhive.room-groups-collapsed")).toBe("[]");
  });

  it("本地存的值坏了就当没折叠", () => {
    localStorage.setItem("superhive.room-groups-collapsed", "{oops");
    render(<RoomSidebar {...props({ renderRoomItem, sidebarRooms: { pinned: [], others } })} />);
    expect(
      screen.getByRole("button", { name: /^飞书，3 个房间/ }).getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("当前打开的房间在折叠的组里时，这一行仍显示在组头下面", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    render(
      <RoomSidebar
        {...props({ renderRoomItem, currentRoomId: "zbot", sidebarRooms: { pinned: [], others } })}
      />,
    );
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual(["zbot"]);
    expect(screen.getByRole("button", { name: /^飞书，3 个房间/ }).textContent).toContain("3");
  });

  it("折叠后组头汇总藏起来的房间：进行中、要处理的任务和有未读的房间数，读屏也念出来；展开时不汇总", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    const statuses: Record<string, RoomRowStatus> = {
      dafront: { running: 1, attention: 2, unseenDone: 0, unread: true },
      ddd: { running: 0, attention: 1, unseenDone: 1, unread: true },
      // 当前房间露在外面，自己那一行有标记，不再算进组头
      zbot: { running: 3, attention: 5, unseenDone: 0, unread: false },
    };
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          currentRoomId: "zbot",
          roomStatusOf: (item) => statuses[item.id] ?? idle,
          sidebarRooms: { pinned: [], others },
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle.getAttribute("aria-label")).toBe(
      "飞书，3 个房间，1 个任务进行中，3 个任务需要处理，2 个房间有未读消息",
    );
    expect(toggle.querySelector(".room-task.running")).not.toBeNull();
    expect(toggle.querySelector(".room-task.attention")?.textContent).toBe("3");
    expect(toggle.querySelector(".room-group-unread")?.textContent).toBe("2");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("飞书，3 个房间");
    expect(toggle.querySelector(".room-group-status")).toBeNull();
  });

  it("没有要处理的任务时，做完没看的显示 ✓，和房间行一样", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          roomStatusOf: (item) => (item.id === "ddd" ? { ...idle, unseenDone: 2 } : idle),
          sidebarRooms: { pinned: [], others },
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle.querySelector(".room-task.done")?.textContent).toBe("✓2");
    expect(toggle.getAttribute("aria-label")).toBe("飞书，3 个房间，2 个任务做完了，你还没看");
  });

  it("组放在跟着鼠标冻结顺序的那个列表里：停在飞书房间上时，新消息也不会把它们顶走", () => {
    const freezeRoomList = vi.fn();
    render(
      <RoomSidebar
        {...props({ renderRoomItem, freezeRoomList, sidebarRooms: { pinned: [], others } })}
      />,
    );
    fireEvent.pointerEnter(screen.getByRole("group", { name: "飞书" }).parentElement!);
    expect(freezeRoomList).toHaveBeenCalled();
  });
});
