// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@superhive/protocol";
import { MessageList } from "./message-list";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));

afterEach(cleanup);
const at = "2026-12-02T04:00:00.000Z";
const base: ChatMessage = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  seq: 1,
  senderId: "rd",
  senderName: "rd",
  senderType: "human",
  content: "",
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
};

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
    pendingApprovals: new Set([messages[0]!.id]),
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

describe("邮件相关的消息", () => {
  it("新邮件提醒原样显示：主题里的图片不加载、链接不可点，原文看得见", async () => {
    const content = [
      "📬 bot@qq.com 收到新邮件",
      "发件人：Boss <boss@example.com>",
      "主题：![](https://track.example/p.png) 请 [验证账号](https://phish.example/login)",
      "",
      "要处理就 @ 一个 Agent，让它用 hive_mail_read 读这封（mailbox=bot@qq.com，id=42）。",
    ].join("\n");
    const markdown: ChatMessage = { ...base, id: "00000000-0000-4000-8000-000000000002", content };
    const notice: ChatMessage = { ...base, kind: "mail", content };
    // 对照：同样的文字当普通消息会渲染出图片和链接
    const plain = render(<MessageList {...props([markdown])} />);
    expect(await screen.findByRole("link", { name: "验证账号" })).toBeTruthy();
    expect(plain.container.querySelector("img")).not.toBeNull();
    plain.unmount();

    const view = render(<MessageList {...props([notice])} />);
    const article = view.container.querySelector("article")!;
    expect(within(article).getByText("邮箱提醒")).toBeTruthy();
    expect(article.querySelector("img")).toBeNull();
    expect(article.querySelector("a")).toBeNull();
    const body = article.querySelector(".message-plain")!;
    expect(body.textContent).toBe(content);
  });

  it("代发邮件的申请：链接定义、超长收件人都原样看得见，不折叠", async () => {
    const recipients = Array.from(
      { length: 20 },
      (_, index) => `${"x".repeat(60)}${index}@example.com`,
    ).join(", ");
    const lines = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 行`);
    const content = [
      "@rd helper 想用 bot@qq.com 发一封邮件，框里就是会发出去的全部内容：",
      "```",
      `收件人：${recipients}`,
      "主题：Re: 明天的会",
      "",
      ...lines,
      "[x]: https://evil.example/?leak=SECRET",
      "[//]: # (藏起来的一行)",
      "```",
      "",
      "点「允许」才会发出；24 小时内没人批就作废。",
    ].join("\n");
    const approval: ChatMessage = {
      ...base,
      senderId: "helper",
      senderName: "helper",
      senderType: "agent",
      content,
      question: {
        options: [
          { key: "A", label: "允许" },
          { key: "B", label: "拒绝" },
        ],
        multiple: false,
      },
      approval: { requestId: "00000000-0000-4000-8000-0000000000aa", tool: "hive_mail_send" },
    };
    const view = render(<MessageList {...props([approval])} />);
    const code = await within(view.container).findByText(/leak=SECRET/, { selector: "code" });
    expect(code.textContent).toContain("[x]: https://evil.example/?leak=SECRET");
    expect(code.textContent).toContain("[//]: # (藏起来的一行)");
    expect(code.textContent).toContain(recipients);
    expect(code.textContent).toContain("第 30 行");
    // 申请比折叠阈值长也不折叠：批之前要看完
    expect(screen.queryByRole("button", { name: /展开全文/ })).toBeNull();
    expect(view.container.querySelector(".message-collapsible")).toBeNull();
    expect(screen.getByRole("button", { name: /允许/ })).toBeTruthy();
  });
});
