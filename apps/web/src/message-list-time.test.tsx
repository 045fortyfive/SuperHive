// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { MessageList } from "./message-list";
import { buildTimeline } from "./timeline";
import { hoverTooltip } from "./test-hover";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./message-markdown-lazy", () => ({
  MessageMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

/** 消息流里的时间带上哪天（rd #12660）：消息头、连续消息、日期分隔线、房间提示、折叠行，过零点自己换 */

let seq = 0;
// 本地时间构造：测试机在哪个时区都一样
function say(
  when: [number, number, number, number, number],
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  seq += 1;
  const [y, m, d, h, min] = when;
  return {
    id: `m-${seq}`,
    roomId: "general",
    seq,
    senderId: "u-li",
    senderName: "Li",
    senderType: "human",
    content: `第 ${seq} 条`,
    mentions: [],
    traceId: `t-${seq}`,
    hopCount: 0,
    createdAt: new Date(y, m - 1, d, h, min).toISOString(),
    ...extra,
  };
}

function props(messages: ChatMessage[]): ComponentProps<typeof MessageList> {
  type Props = ComponentProps<typeof MessageList>;
  return {
    scroll: {
      messageListRef: { current: null },
      messageScrollContentRef: { current: null },
      messagesEndRef: { current: null },
      setShadowHost: vi.fn(),
      setScrollContentElement: vi.fn(),
      handleMessageListScroll: vi.fn(),
      captureScrollAnchor: vi.fn(),
      releaseBottomPin: vi.fn(),
    } as unknown as Props["scroll"],
    win: {
      hiddenCount: 0,
      earlierTopicCount: 0,
      timeline: buildTimeline(messages),
    } as Props["win"],
    jump: {
      jumpToMessage: vi.fn(),
      jumpToProcess: vi.fn(),
      locateMessage: vi.fn(),
      flashOrigin: vi.fn(),
      flash: { messageIds: new Set(), invocationIds: new Set() },
    } as unknown as Props["jump"],
    share: {
      shareMode: false,
      selectedMessageIds: new Set(),
      toggleMessageSelected: vi.fn(),
    } as unknown as Props["share"],
    composer: { textareaRef: { current: null } } as Props["composer"],
    actions: {
      pendingAnswers: new Set(),
      cancelInvocation: vi.fn(),
    } as unknown as Props["actions"],
    messages,
    messagesLoaded: true,
    currentRoomName: "general",
    currentRoomId: "general",
    currentRoomWorkspace: undefined,
    username: "rd",
    guest: undefined,
    isOwner: true,
    base: "",
    authToken: undefined,
    connectionState: "online",
    participants: [],
    invocations: new Map(),
    traces: new Map(),
    pendingApprovals: new Set(),
    agentAvatarByName: new Map(),
    timeFormat: "24h",
    openMachineIds: new Set(),
    setOpenMachineIds: vi.fn(),
    openSenderMenu: vi.fn(),
    openContextMenu: vi.fn(),
    locateMessageFromMarkdown: vi.fn(),
    dockPreview: vi.fn(),
    setRetryModelFor: vi.fn(),
    localAgentFor: () => undefined,
    openAgentTerminal: vi.fn(),
    canViewWorkspace: false,
    openWorkspaceFor: vi.fn(),
  };
}

const texts = (selector: string) =>
  [...document.querySelectorAll(selector)].map((element) => element.textContent);

beforeEach(() => {
  seq = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date(2026, 11, 5, 17, 13));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("消息流里的时间带上哪天", () => {
  it("消息头：今天只写时分，昨天、前天、今年更早、往年带上哪天；日期分隔线同一套说法", () => {
    render(
      <MessageList
        {...props([
          say([2025, 12, 3, 9, 5]),
          say([2026, 11, 3, 10, 20]),
          say([2026, 12, 3, 11, 0]),
          say([2026, 12, 4, 14, 31]),
          say([2026, 12, 5, 8, 2]),
        ])}
      />,
    );
    expect(texts(".message-content > header time")).toEqual([
      "2025年12月3日 09:05",
      "11月3日 10:20",
      "前天 11:00",
      "昨天 14:31",
      "08:02",
    ]);
    expect(texts(".date-divider")).toEqual(["2025年12月3日", "11月3日", "前天", "昨天", "今天"]);
  });

  it("悬停时间看完整的日期、星期和时分", async () => {
    render(<MessageList {...props([say([2026, 12, 4, 14, 31])])} />);
    const time = document.querySelector(".message-content > header time")!;
    expect(time.getAttribute("dateTime")).toBe(new Date(2026, 11, 4, 14, 31).toISOString());
    expect(await hoverTooltip(time)).toBe("2026年12月4日 星期五 14:31");
  });

  it("连续消息悬停时左边那一栏：不是今天的上面一行写哪天，下面写时分；悬停同样看完整日期", async () => {
    render(
      <MessageList
        {...props([
          say([2026, 12, 4, 14, 31]),
          say([2026, 12, 4, 14, 32]),
          say([2026, 12, 5, 9, 0]),
          say([2026, 12, 5, 9, 1]),
        ])}
      />,
    );
    const [yesterday, today] = [...document.querySelectorAll(".message.grouped .hover-time")];
    expect(yesterday!.querySelector(".hover-time-day")?.textContent).toBe("昨天");
    expect(yesterday!.textContent).toBe("昨天14:32");
    expect(await hoverTooltip(yesterday!)).toBe("2026年12月4日 星期五 14:32");
    expect(today!.querySelector(".hover-time-day")).toBeNull();
    expect(today!.textContent).toBe("09:01");
  });

  it("房间提示、新话题分隔线上的时间也带上哪天", () => {
    render(
      <MessageList
        {...props([
          say([2026, 12, 4, 14, 31], { kind: "notice", content: "已把 helper 设为主 Agent" }),
          say([2026, 12, 4, 15, 0], { kind: "topic", content: "新话题" }),
        ])}
      />,
    );
    expect(texts(".room-notice time")).toEqual(["昨天 14:31"]);
    expect(document.querySelector(".topic-divider span")!.textContent).toBe("新话题 · 昨天 15:00");
  });

  it("飞书群闲聊折叠行：不是今天的时间段前面带上哪天，悬停时提示第一行写完整日期", async () => {
    const chatter = { via: { channel: "feishu" as const, passive: true, chatter: true } };
    render(
      <MessageList
        {...props([
          say([2026, 12, 4, 14, 35], chatter),
          say([2026, 12, 4, 14, 39], { ...chatter, senderName: "张三", senderId: "u-z" }),
          say([2026, 12, 5, 9, 0], chatter),
          say([2026, 12, 5, 9, 4], chatter),
        ])}
      />,
    );
    // 跨天的在日期分隔线那里断成两段
    expect(texts(".chatter-fold-time")).toEqual(["· 昨天 14:35–14:39", "· 09:00–09:04"]);
    const [row] = document.querySelectorAll(".chatter-fold-toggle");
    expect((await hoverTooltip(row!))?.split("\n")[0]).toBe("2026年12月4日 星期五 14:35–14:39");
  });

  it("页面一直开着：过了零点「14:31」自己变成「昨天 14:31」，分隔线的「今天」变成「昨天」", () => {
    vi.setSystemTime(new Date(2026, 11, 5, 23, 59));
    render(<MessageList {...props([say([2026, 12, 4, 9, 0]), say([2026, 12, 5, 14, 31])])} />);
    expect(texts(".message-content > header time")).toEqual(["昨天 09:00", "14:31"]);
    expect(texts(".date-divider")).toEqual(["昨天", "今天"]);

    act(() => vi.advanceTimersByTime(59_000));
    expect(texts(".message-content > header time")).toEqual(["昨天 09:00", "14:31"]);

    act(() => vi.advanceTimersByTime(1_000));
    expect(texts(".message-content > header time")).toEqual(["前天 09:00", "昨天 14:31"]);
    expect(texts(".date-divider")).toEqual(["前天", "昨天"]);
  });

  it("电脑睡着错过了零点、醒来窗口拿回焦点：时间和分隔线跟着换", () => {
    vi.setSystemTime(new Date(2026, 11, 5, 22, 0));
    render(<MessageList {...props([say([2026, 12, 5, 14, 31])])} />);
    expect(texts(".message-content > header time")).toEqual(["14:31"]);
    // 只拨钟、不让定时器走：像睡着时定时器停着；页面一直可见，没有 visibilitychange
    vi.setSystemTime(new Date(2026, 11, 6, 8, 0));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(texts(".message-content > header time")).toEqual(["昨天 14:31"]);
    expect(texts(".date-divider")).toEqual(["昨天"]);
  });
});
