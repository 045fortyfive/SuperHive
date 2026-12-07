// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { MessageList } from "./message-list";
import { hoverTooltip } from "./test-hover";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));

afterEach(cleanup);
const at = "2026-12-05T06:00:00.000Z";
const base: ChatMessage = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  seq: 1,
  senderId: "li",
  senderName: "Li",
  senderType: "human",
  content: "明天的会改到下午三点",
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
};

function props(
  messages: ChatMessage[],
  overrides: Partial<ComponentProps<typeof MessageList>> = {},
): ComponentProps<typeof MessageList> {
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
    } as unknown as Props["scroll"],
    win: {
      hiddenCount: 0,
      earlierTopicCount: 0,
      timeline: messages.map((message) => ({ message, grouped: false, newDay: false })),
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
    ...overrides,
  };
}

describe("飞书群同步进来的消息", () => {
  it("群里别的机器人发的：「来自飞书群」后面标「机器人」，悬停写明只同步、不派活；人发的不标", async () => {
    const chatter: ChatMessage = { ...base, via: { channel: "feishu", passive: true } };
    const fromBot: ChatMessage = {
      ...base,
      id: "00000000-0000-4000-8000-000000000002",
      seq: 2,
      senderId: "daily",
      senderName: "日报助手",
      content: "@helper 今天的日报已生成",
      via: { channel: "feishu", passive: true, bot: true },
    };
    const backfilled: ChatMessage = {
      ...fromBot,
      id: "00000000-0000-4000-8000-000000000003",
      seq: 3,
      content: "昨天的日报",
      via: { channel: "feishu", passive: true, bot: true, sentAt: "2026-12-04T01:00:00.000Z" },
    };
    const view = render(<MessageList {...props([chatter, fromBot, backfilled])} />);
    const [human, bot, history] = [...view.container.querySelectorAll(".message-via")];
    expect(human!.textContent).toBe("来自飞书群");
    expect(human!.querySelector(".message-via-bot")).toBeNull();
    expect(await hoverTooltip(human!)).toBe("群里没 @机器人 的消息，只同步进房间、不派活");
    expect(bot!.querySelector(".message-via-bot")?.textContent).toBe("机器人");
    expect(await hoverTooltip(bot!)).toBe("群里别的机器人发的，只同步进房间、不派活");
    expect(await hoverTooltip(history!)).toMatch(
      /^群里别的机器人发的，只同步进房间、不派活；在飞书里发于 /,
    );
  });

  it("群里别的机器人在接 Agent 的话（唤醒了 Agent）：照样标「来自飞书群」「机器人」，悬停写明叫醒了 Agent", async () => {
    const replying: ChatMessage = {
      ...base,
      senderId: "zwork",
      senderName: "ZWork",
      content: "@helper 留存降了 3%",
      via: { channel: "feishu", bot: true },
    };
    const view = render(<MessageList {...props([replying])} />);
    const via = view.container.querySelector(".message-via")!;
    expect(via.textContent).toBe("来自飞书群机器人");
    expect(via.querySelector(".message-via-bot")?.textContent).toBe("机器人");
    expect(await hoverTooltip(via)).toBe(
      "群里别的机器人在回 Agent 在群里 @ 它的话，叫醒了那个 Agent",
    );
  });
});
