// @vitest-environment jsdom
import { useState, type ComponentProps, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Invocation, TraceStep } from "@superhive/protocol";
import { MessageList } from "./message-list";
import { ContextMenu, type ContextMenuState } from "./context-menu";
import { LONG_PRESS_MS, dispatchContextMenu } from "./long-press";
import type { GuestAccess } from "./access-gate";

vi.mock("./shadow-content", () => ({
  ShadowContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./message-markdown-lazy", async () => {
  const { createPortal } = await import("react-dom");
  return {
    MessageMarkdown: ({ content }: { content: string }) => (
      <div>
        {content.split("\n\n").map((part) =>
          // 「portal:」：像预览大图一样挂到 document.body 的弹窗；「img:」：消息里的图片缩略图按钮
          part.startsWith("portal:") ? (
            createPortal(
              <div role="dialog" key={part}>
                <img alt="预览大图" src="blob:http://hive/big" />
                <p>{part.slice(7)}</p>
              </div>,
              document.body,
              part,
            )
          ) : part.startsWith("img:") ? (
            <button type="button" key={part}>
              <img alt={part.slice(4)} src="blob:http://hive/thumb" />
            </button>
          ) : part.startsWith("```") ? (
            <pre key={part}>
              <code>{part.replace(/```\w*\n?/g, "")}</code>
            </pre>
          ) : part.startsWith("http") ? (
            <a key={part} href={part}>
              {part}
            </a>
          ) : (
            <p key={part}>{part}</p>
          ),
        )}
      </div>
    ),
  };
});
vi.mock("./thinking-card", async (original) => ({
  ...(await original<typeof import("./thinking-card")>()),
  TraceRecap: ({ open, invocation }: { open?: boolean; invocation: Invocation }) => (
    <aside data-testid={`recap-${invocation.id}`}>{open ? "recap-open" : "recap-closed"}</aside>
  ),
}));

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
});

const at = "2026-11-26T04:00:00.000Z";
const question: ChatMessage = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  seq: 1,
  senderId: "alice",
  senderName: "Alice",
  senderType: "human",
  content: "@worker 帮我看看",
  mentions: ["worker"],
  traceId: "trace",
  hopCount: 0,
  createdAt: at,
};
const reply: ChatMessage = {
  ...question,
  id: "00000000-0000-4000-8000-000000000002",
  seq: 2,
  senderId: "worker",
  senderName: "worker",
  senderType: "agent",
  content: "看完了，结论如下\n\n```\nnpm test\n```\n\nhttps://example.com/doc",
  mentions: [],
};
const finished: Invocation = {
  id: "task",
  roomId: "general",
  messageId: question.id,
  agentId: "worker",
  agentName: "worker",
  requesterName: "Alice",
  requesterType: "human",
  status: "completed",
  replyMessageId: reply.id,
  attempts: 1,
  createdAt: at,
  updatedAt: at,
};
const steps: TraceStep[] = [{ id: "s", kind: "text", text: "过程", startedAt: at }];

type Props = ComponentProps<typeof MessageList>;
function makeProps(
  messages: ChatMessage[],
  overrides: Partial<Props> & { invocationList?: Invocation[] } = {},
) {
  const { invocationList = [finished], ...rest } = overrides;
  const composer = {
    textareaRef: { current: null },
    appendMention: vi.fn(),
    quoteMessage: vi.fn(),
  };
  const actions = {
    pendingAnswers: new Set(),
    copyMessageContent: vi.fn(),
    copySeqReference: vi.fn(),
    copyPlainText: vi.fn(),
    setRecallCandidateId: vi.fn(),
    retryInvocation: vi.fn(),
    cancelInvocation: vi.fn(),
    dismissInvocations: vi.fn(),
  };
  const jump = {
    jumpToMessage: vi.fn(),
    jumpToProcess: vi.fn(),
    locateMessage: vi.fn(),
    flashOrigin: vi.fn(),
    flash: { messageIds: new Set(), invocationIds: new Set() },
  };
  const props: Props = {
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
      timeline: messages.map((message) => ({ message, grouped: false, newDay: false })),
    } as Props["win"],
    jump: jump as unknown as Props["jump"],
    share: {
      shareMode: false,
      selectedMessageIds: new Set(),
      toggleMessageSelected: vi.fn(),
    } as unknown as Props["share"],
    composer: composer as unknown as Props["composer"],
    actions: actions as unknown as Props["actions"],
    messages,
    messagesLoaded: true,
    currentRoomName: "general",
    currentRoomId: "general",
    currentRoomWorkspace: "/repo",
    username: "Alice",
    guest: undefined,
    isOwner: true,
    base: "",
    authToken: undefined,
    connectionState: "online",
    participants: [],
    invocations: new Map(invocationList.map((item) => [item.id, item])),
    traces: new Map([[finished.id, steps]]),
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
    canViewWorkspace: true,
    openWorkspaceFor: vi.fn(),
    ...rest,
  };
  return { props, composer, actions, jump };
}

/** 和 App 一样：MessageList 通过 openContextMenu 交出菜单，外面用同一个 ContextMenu 画出来 */
function Harness({ props }: { props: Props }) {
  const [menu, setMenu] = useState<ContextMenuState>();
  return (
    <>
      <MessageList {...props} openContextMenu={setMenu} />
      <input aria-label="composer" />
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(undefined)} />}
    </>
  );
}

function RecallHarness({
  props,
  recallMessage,
}: {
  props: Props;
  recallMessage: Props["actions"]["recallMessage"];
}) {
  const [recallCandidateId, setRecallCandidateId] = useState<string>();
  return (
    <Harness
      props={{
        ...props,
        actions: { ...props.actions, recallCandidateId, setRecallCandidateId, recallMessage },
      }}
    />
  );
}

const ids: Record<string, string> = {
  帮我看看: "00000000-0000-4000-8000-000000000001",
  看完了: "00000000-0000-4000-8000-000000000002",
};
function articleOf(text: keyof typeof ids): HTMLElement {
  return document.querySelector<HTMLElement>(`article[data-message-id="${ids[text]}"]`)!;
}
function menuLabels(): string[] {
  return within(screen.getByRole("menu"))
    .getAllByRole("menuitem")
    .map((item) => item.querySelector("span")!.textContent!);
}

describe("消息右键菜单", () => {
  it("右击 Agent 回复弹出菜单：引用、复制、@ 它、看过程、看改动", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    expect(menuLabels()).toEqual([
      "引用回复",
      "复制文本",
      "复制序号 #2",
      "复制消息链接",
      "@ worker",
      "看这一轮过程",
      "看它的改动",
    ]);
  });

  it("自己的消息：没有 @ 自己，有撤回；没有过程和改动", () => {
    const { props, actions } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.contextMenu(articleOf("帮我看看"), { clientX: 40, clientY: 50 });
    const labels = menuLabels();
    expect(labels).not.toContain("@ Alice");
    expect(labels).not.toContain("看这一轮过程");
    expect(labels).not.toContain("看它的改动");
    fireEvent.click(screen.getByRole("menuitem", { name: "撤回" }));
    expect(actions.setRecallCandidateId).toHaveBeenCalledWith(question.id);
  });

  it("引用 Agent 回复：交给输入框插引用块并顺手 @ 它", () => {
    const { props, composer } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "引用回复" }));
    expect(composer.quoteMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: reply.id, seq: 2, content: reply.content }),
      { mention: "worker" },
    );
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("选中了消息里的一段：改成引用选中内容，并能复制选中内容", () => {
    const { props, composer, actions } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const text = screen.getByText("看完了，结论如下").firstChild!;
    const select = () => {
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 3);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    };
    select();
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    expect(menuLabels().slice(0, 3)).toEqual(["引用选中内容", "复制选中内容", "复制文本"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制选中内容" }));
    expect(actions.copyPlainText).toHaveBeenCalledWith("看完了");
    select();
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "引用选中内容" }));
    expect(composer.quoteMessage).toHaveBeenCalledWith(expect.objectContaining({ id: reply.id }), {
      selection: "看完了",
      mention: "worker",
    });
  });

  it("选区在别的消息里时不算选中", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const text = articleOf("帮我看看").querySelector(".message-body p")!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(text);
    document.getSelection()!.addRange(range);
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    expect(menuLabels()[0]).toBe("引用回复");
  });

  it("点在代码块、链接上额外给复制代码、复制链接", () => {
    const { props, actions } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.contextMenu(screen.getByText("npm test"), { clientX: 40, clientY: 50 });
    expect(menuLabels()[0]).toBe("复制代码");
    fireEvent.click(screen.getByRole("menuitem", { name: "复制代码" }));
    expect(actions.copyPlainText).toHaveBeenCalledWith("npm test");
    fireEvent.contextMenu(screen.getByRole("link"), { clientX: 40, clientY: 50 });
    expect(menuLabels()[0]).toBe("复制链接");
    fireEvent.click(screen.getByRole("menuitem", { name: "复制链接" }));
    expect(actions.copyPlainText).toHaveBeenCalledWith("https://example.com/doc");
  });

  it("复制消息链接是聊天里可点的 #序号 链接", () => {
    const { props, actions } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: /复制消息链接/ }));
    expect(actions.copyPlainText).toHaveBeenCalledWith(`[#2](#message/${reply.id}/2)`);
  });

  it("看这一轮过程：展开回复上方的过程回顾", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    expect(screen.getByTestId("recap-task").textContent).toBe("recap-closed");
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "看这一轮过程" }));
    expect(screen.getByTestId("recap-task").textContent).toBe("recap-open");
  });

  it("失败的任务给重试，执行中的给停止", () => {
    const failed = { ...finished, status: "failed" as const, replyMessageId: undefined };
    const { props, actions } = makeProps([question], { invocationList: [failed] });
    const view = render(<Harness props={props} />);
    fireEvent.contextMenu(articleOf("帮我看看"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "重试 @worker" }));
    expect(actions.retryInvocation).toHaveBeenCalledWith(failed);
    view.unmount();

    const running = { ...finished, status: "running" as const, replyMessageId: undefined };
    const next = makeProps([question], { invocationList: [running] });
    render(<Harness props={next.props} />);
    fireEvent.contextMenu(articleOf("帮我看看"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "停止 @worker" }));
    expect(next.actions.cancelInvocation).toHaveBeenCalledWith(running);
  });

  it("访客：邀请不让 @ Agent 时不给 @，引用也不补 @；不让看过程时不给看过程", () => {
    const guest = { allowAgents: false, showTrace: false } as unknown as GuestAccess;
    const { props, composer } = makeProps([question, reply], {
      guest,
      isOwner: false,
      canViewWorkspace: false,
    });
    render(<Harness props={props} />);
    fireEvent.contextMenu(articleOf("看完了"), { clientX: 40, clientY: 50 });
    expect(menuLabels()).toEqual(["引用回复", "复制文本", "复制序号 #2", "复制消息链接"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "引用回复" }));
    expect(composer.quoteMessage).toHaveBeenCalledWith(expect.anything(), {});
  });

  it("分享模式、已撤回的消息、可编辑区域保留浏览器原生菜单", () => {
    const recalled = { ...reply, content: "", deletedAt: at };
    const { props } = makeProps([question, recalled]);
    render(<Harness props={props} />);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    screen.getByText("worker 撤回了一条消息").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();

    cleanup();
    const shared = makeProps([question, reply], {
      share: {
        shareMode: true,
        selectedMessageIds: new Set(),
        toggleMessageSelected: vi.fn(),
      } as unknown as Props["share"],
    });
    render(<Harness props={shared.props} />);
    fireEvent.contextMenu(articleOf("看完了"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("预览弹窗等 portal 里的右击冒泡上来不拦，留给浏览器原生菜单", () => {
    const withPreview = { ...reply, content: "看完了\n\nportal:弹窗里的文字" };
    const { props } = makeProps([question, withPreview]);
    render(<Harness props={props} />);
    const dialog = screen.getByRole("dialog");
    // 弹窗在 DOM 上挂在 body，不在消息 article 里
    expect(articleOf("看完了").contains(dialog)).toBe(false);
    for (const target of [screen.getByAltText("预览大图"), screen.getByText("弹窗里的文字")]) {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    // 消息正文本身右击仍是我们的菜单
    fireEvent.contextMenu(screen.getByText("看完了"), { clientX: 40, clientY: 50 });
    expect(menuLabels()[0]).toBe("引用回复");
  });

  it("消息里的图片缩略图右击走原生菜单（能复制图片、另存为），旁边的正文照旧", () => {
    const withImage = { ...reply, content: "看完了\n\nimg:截图.png" };
    const { props } = makeProps([question, withImage]);
    render(<Harness props={props} />);
    const image = screen.getByAltText("截图.png");
    for (const target of [image, image.parentElement!]) {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    fireEvent.contextMenu(screen.getByText("看完了"), { clientX: 40, clientY: 50 });
    expect(menuLabels()[0]).toBe("引用回复");
    expect(menuLabels()).not.toContain("打开图片");
  });

  it("执行中卡片：portal 冒泡上来的右击同样不拦", () => {
    const running = { ...finished, status: "running" as const, replyMessageId: undefined };
    const withPreview = { ...question, content: "帮我看看\n\nportal:卡片外的弹窗" };
    const { props } = makeProps([withPreview], { invocationList: [running] });
    render(<Harness props={props} />);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    screen.getByText("卡片外的弹窗").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("键盘：菜单键 / Shift+F10 在消息里打开，Esc 关闭后焦点回到原处", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const article = articleOf("看完了");
    const more = within(article).getByRole("button", { name: "更多操作" });
    more.focus();
    // 键盘触发的 contextmenu 坐标是 0，菜单贴着消息弹出
    fireEvent.contextMenu(more, { clientX: 0, clientY: 0 });
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);

    // 操作条上的「更多」按钮点开是同一份菜单
    fireEvent.click(more);
    expect(menuLabels()[0]).toBe("引用回复");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("时间紧挨回应链接，自己的序号和快捷操作都排在后面", () => {
    const { props, actions, jump } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const article = articleOf("看完了");
    const header = article.querySelector("header")!;
    const source = header.querySelector(".message-reply-to")!;
    const toolbar = header.querySelector(".message-actions")!;
    expect(header.querySelector("time")!.nextElementSibling).toBe(source);
    expect(source.parentElement!.nextElementSibling).toBe(toolbar);
    const sequence = within(header).getByRole("button", { name: "复制消息序号 #2" });
    expect(toolbar.querySelector("button:last-of-type")).toBe(sequence);
    fireEvent.click(sequence);
    expect(actions.copySeqReference).toHaveBeenCalledWith(reply);
    expect(jump.jumpToMessage).not.toHaveBeenCalled();
    fireEvent.click(source);
    expect(jump.jumpToMessage).toHaveBeenCalledWith(question.id);
  });

  it("再次点更多不会先在 pointerdown 关闭、又在 click 重开", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const more = within(articleOf("看完了")).getByRole("button", { name: "更多操作" });
    more.focus();
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    fireEvent.pointerDown(more);
    fireEvent.click(more);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);

    fireEvent.click(more);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("更多菜单的标题独立于滚动区，点空白回到原按钮，点输入框则交出焦点", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const article = articleOf("看完了");
    const more = within(article).getByRole("button", { name: "更多操作" });
    const press = (target: Element) =>
      fireEvent(target, new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    const input = screen.getByRole("textbox", { name: "composer" });
    input.focus();
    fireEvent.click(more);
    const menu = screen.getByRole("menu");
    const list = menu.querySelector(".context-menu-options")!;
    expect(list.contains(menu.querySelector(".context-menu-title"))).toBe(false);
    expect(list.querySelectorAll('[role="menuitem"]')).toHaveLength(menuLabels().length);
    fireEvent.scroll(list);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(press(article)).toBe(false);
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    expect(press(input)).toBe(true);
    input.focus();
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("连续短消息只保留一组操作，复制的是这一条的序号", () => {
    const next = { ...question, id: "next", seq: 2, content: "补充" };
    const { props, actions } = makeProps([question, next], { invocationList: [] });
    props.win.timeline[1]!.grouped = true;
    render(<Harness props={props} />);
    const row = document.querySelector<HTMLElement>("article.grouped")!;
    expect(row.querySelector("header")).toBeNull();
    expect(row.querySelectorAll(".message-actions")).toHaveLength(1);
    fireEvent.click(within(row).getByRole("button", { name: "复制消息序号 #2" }));
    expect(actions.copySeqReference).toHaveBeenCalledWith(next);
  });

  it("撤回确认不会占用消息头，可按 Esc 取消并回到原按钮", () => {
    const { props, actions } = makeProps([question], { invocationList: [] });
    const view = render(<Harness props={props} />);
    const trigger = screen.getByRole("button", { name: "撤回这条消息" });
    fireEvent.click(trigger);
    expect(actions.setRecallCandidateId).toHaveBeenCalledWith(question.id);
    view.rerender(
      <Harness
        props={{ ...props, actions: { ...props.actions, recallCandidateId: question.id } }}
      />,
    );
    const confirm = screen.getByRole("group", { name: "确认撤回" });
    expect(confirm.closest("header")).toBeNull();
    const cancel = within(confirm).getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(actions.setRecallCandidateId).toHaveBeenLastCalledWith(undefined);
    view.rerender(<Harness props={props} />);
    expect(screen.queryByRole("group", { name: "确认撤回" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("连续短消息确认不撑开正文列，再点撤回或按 Esc 只关闭并回焦", () => {
    const next = { ...question, id: "next", seq: 2, content: "收到啦" };
    const { props } = makeProps([question, next], { invocationList: [] });
    props.win.timeline[1]!.grouped = true;
    const recallMessage = vi.fn();
    render(<RecallHarness props={props} recallMessage={recallMessage} />);
    const row = document.querySelector<HTMLElement>("article.grouped")!;
    const trigger = within(row).getByRole("button", { name: "撤回这条消息" });
    for (const action of ["repeat", "escape", "cancel"]) {
      trigger.focus();
      fireEvent.click(trigger);
      const confirm = within(row).getByRole("group", { name: "确认撤回" });
      expect(confirm.closest(".message-content, .message-actions")).toBeNull();
      expect(confirm.closest(".app-popover")).not.toBeNull();
      const cancel = within(confirm).getByRole("button", { name: "取消" });
      expect(document.activeElement).toBe(cancel);
      if (action === "repeat") {
        fireEvent.pointerDown(trigger);
        fireEvent.click(trigger);
      } else if (action === "escape") fireEvent.keyDown(cancel, { key: "Escape" });
      else fireEvent.click(cancel);
      expect(within(row).queryByRole("group", { name: "确认撤回" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(recallMessage).not.toHaveBeenCalled();
    }
    fireEvent.click(trigger);
    fireEvent.click(within(row).getByRole("button", { name: "撤回" }));
    expect(recallMessage).toHaveBeenCalledExactlyOnceWith(next.id, false);
  });

  it.each(["右键", "长按"])("%s长消息正文撤回时，首行离屏仍可确认，整条离屏才关闭", (method) => {
    const { props } = makeProps([question], { invocationList: [] });
    const recallMessage = vi.fn();
    const observers = new Map<Element, (visible: boolean) => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private notify: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
        observe(target: Element) {
          observers.set(target, (isIntersecting) => this.notify([{ target, isIntersecting }]));
        }
        disconnect() {}
      },
    );
    try {
      render(<RecallHarness props={props} recallMessage={recallMessage} />);
      const row = articleOf("帮我看看");
      const body = row.querySelector<HTMLElement>(".message-body p")!;
      const list = row.closest<HTMLElement>(".message-list")!;
      const more = within(row).getByRole("button", { name: "更多操作" });
      let top = -160;
      vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 52, 390, 560));
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(4, top, 382, 950),
      );
      const content = row.querySelector<HTMLElement>(".message-body")!;
      vi.spyOn(content, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(48, top + 40, 330, 910),
      );
      vi.spyOn(more, "getBoundingClientRect").mockReturnValue(new DOMRect(160, -158, 32, 32));
      const open = () => {
        if (method === "长按") act(() => dispatchContextMenu(body, { x: 96, y: 140 }));
        else fireEvent.contextMenu(body, { clientX: 96, clientY: 140 });
        fireEvent.click(screen.getByRole("menuitem", { name: "撤回" }));
        const dialog = within(row).getByRole("dialog", { name: "确认撤回" });
        expect(observers.has(row)).toBe(true);
        expect(observers.has(more)).toBe(false);
        expect(dialog.style.left).toBe("96px");
        expect(dialog.style.top).toBe("146px");
        expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
        return dialog;
      };
      const dialog = open();
      top -= 24;
      fireEvent.scroll(list);
      expect(dialog.style.top).toBe("122px");
      top -= 200;
      fireEvent.scroll(list);
      expect(dialog.style.top).toBe("58px");
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(document.activeElement).toBe(content);
      expect(content.tabIndex).toBe(-1);
      // 模拟按钮的回车默认行为，不能再打开屏外菜单或引用消息。
      for (let i = 0; i < 2; i++) {
        const target = document.activeElement!;
        if (fireEvent.keyDown(target, { key: "Enter" }) && target instanceof HTMLButtonElement)
          fireEvent.click(target);
      }
      expect(screen.queryByRole("menu")).toBeNull();
      expect(props.composer.quoteMessage).not.toHaveBeenCalled();
      const next = open();
      top = -1100;
      act(() => observers.get(row)!(false));
      expect(next.isConnected).toBe(false);
      expect(row.contains(document.activeElement)).toBe(false);
      expect(recallMessage).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("打开更多后滚动，首行离屏时回到正文，整条离屏时不再聚焦它", () => {
    const { props } = makeProps([question]);
    render(<Harness props={props} />);
    const row = articleOf("帮我看看");
    const list = row.closest<HTMLElement>(".message-list")!;
    const content = row.querySelector<HTMLElement>(".message-body")!;
    const more = within(row).getByRole("button", { name: "更多操作" });
    let top = 90;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 52, 390, 560));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 380, 800));
    vi.spyOn(content, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(50, top + 40, 320, 760),
    );
    vi.spyOn(more, "getBoundingClientRect").mockImplementation(() => new DOMRect(160, top, 32, 32));
    for (const offset of [8, -400, -900]) {
      top = 90;
      fireEvent.click(more);
      expect(screen.getByRole("menu")).toBeTruthy();
      top = offset;
      fireEvent.scroll(list);
      expect(screen.queryByRole("menu")).toBeNull();
      if (top > -800) expect(document.activeElement).toBe(content);
      else expect(row.contains(document.activeElement)).toBe(false);
    }
  });

  it("触屏取消撤回时，即使窗口暂时失焦也保留可见的原按钮", () => {
    const { props } = makeProps([question], { invocationList: [] });
    render(<RecallHarness props={props} recallMessage={vi.fn()} />);
    const row = articleOf("帮我看看");
    const more = within(row).getByRole("button", { name: "更多操作" });
    const list = row.closest<HTMLElement>(".message-list")!;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 52, 320, 560));
    vi.spyOn(more, "getBoundingClientRect").mockReturnValue(new DOMRect(160, 120, 32, 32));
    vi.spyOn(row.querySelector(".message-body")!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(40, 156, 260, 80),
    );
    const matches = more.matches.bind(more);
    vi.spyOn(more, "matches").mockImplementation(
      (selector) => selector !== ":focus" && matches(selector),
    );
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "撤回" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(document.activeElement).toBe(more);
  });

  it.each([-410, 1200])("从纵坐标 %i 的按钮展开更多，菜单仍在视口内", (y) => {
    const { props } = makeProps([question]);
    render(<Harness props={props} />);
    const more = within(articleOf("帮我看看")).getByRole("button", { name: "更多操作" });
    vi.spyOn(more, "getBoundingClientRect").mockReturnValue(new DOMRect(160, y, 32, 32));
    fireEvent.click(more);
    const top = parseFloat(screen.getByRole("menu").style.top);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top).toBeLessThanOrEqual(window.innerHeight - 8);
  });

  it("悬停操作条的「引用」按钮和右键引用回复是同一个动作", () => {
    const { props, composer } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.click(within(articleOf("看完了")).getByRole("button", { name: "引用回复 #2" }));
    expect(composer.quoteMessage).toHaveBeenCalledWith(expect.objectContaining({ id: reply.id }), {
      mention: "worker",
    });
  });
});

describe("头像左击", () => {
  const avatarOf = (text: keyof typeof ids) =>
    articleOf(text).querySelector<HTMLElement>(":scope > .avatar")!;

  it("左击头像和右击一样打开成员菜单，位置在点的地方", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    fireEvent.click(avatarOf("看完了"), { clientX: 40, clientY: 50 });
    expect(vi.mocked(props.openSenderMenu).mock.calls).toEqual([
      [expect.objectContaining({ clientX: 40, clientY: 50 }), { id: "worker", name: "worker" }],
    ]);
    // 右击照旧
    fireEvent.contextMenu(avatarOf("看完了"), { clientX: 60, clientY: 70 });
    expect(props.openSenderMenu).toHaveBeenCalledTimes(2);
  });

  it("分享模式：点头像算选中这条消息，不弹成员菜单", () => {
    const toggle = vi.fn();
    const { props } = makeProps([question, reply], {
      share: {
        shareMode: true,
        selectedMessageIds: new Set(),
        toggleMessageSelected: toggle,
      } as unknown as Props["share"],
    });
    render(<Harness props={props} />);
    fireEvent.click(avatarOf("看完了"), { clientX: 40, clientY: 50 });
    expect(props.openSenderMenu).not.toHaveBeenCalled();
    expect(toggle).toHaveBeenCalledWith(reply.id);
  });

  it("选字期间点头像不弹成员菜单", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const article = articleOf("看完了");
    act(() => dispatchContextMenu(article.querySelector("p")!, { x: 40, y: 50 }));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择文字" }));
    expect(article.classList.contains("text-selecting")).toBe(true);
    fireEvent.click(avatarOf("看完了"), { clientX: 40, clientY: 50 });
    expect(props.openSenderMenu).not.toHaveBeenCalled();
  });

  it("触屏：轻点头像弹菜单；长按弹过一次后，松手补来的点击不再弹第二回", () => {
    vi.useFakeTimers();
    // jsdom 没有 PointerEvent，fireEvent 造出来的事件不带 pointerType / pointerId / isPrimary
    vi.stubGlobal(
      "PointerEvent",
      class extends MouseEvent {
        pointerType: string;
        pointerId: number;
        isPrimary: boolean;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerType = init.pointerType ?? "";
          this.pointerId = init.pointerId ?? 1;
          this.isPrimary = init.isPrimary ?? true;
        }
      },
    );
    try {
      const { props } = makeProps([question, reply]);
      render(<Harness props={props} />);
      const avatar = avatarOf("看完了");
      const touch = { pointerType: "touch", pointerId: 7, clientX: 40, clientY: 50 };
      fireEvent.pointerDown(avatar, touch);
      fireEvent.pointerUp(avatar, touch);
      fireEvent.click(avatar, touch);
      expect(props.openSenderMenu).toHaveBeenCalledTimes(1);
      fireEvent.pointerDown(avatar, touch);
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
      expect(props.openSenderMenu).toHaveBeenCalledTimes(2);
      fireEvent.pointerUp(avatar, touch);
      fireEvent.click(avatar, touch);
      expect(props.openSenderMenu).toHaveBeenCalledTimes(2);
      // 松手 400ms 后吞事件的监听自己撤掉：把这段时间走完，不留到后面的测试里
      act(() => vi.advanceTimersByTime(500));
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("执行中卡片：左击头像打开的是成员菜单，不是卡片自己的菜单", () => {
    const running = { ...finished, status: "running" as const, replyMessageId: undefined };
    const { props } = makeProps([question], { invocationList: [running] });
    render(<Harness props={props} />);
    const avatar = document.querySelector<HTMLElement>(".thinking-card > .avatar")!;
    fireEvent.click(avatar, { clientX: 40, clientY: 50 });
    expect(props.openSenderMenu).toHaveBeenCalledWith(
      expect.objectContaining({ clientX: 40, clientY: 50 }),
      { id: "worker", name: "worker" },
    );
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("执行中卡片的右键菜单", () => {
  it.each([
    { status: "waiting_human", messageRecalled: false, finishedAt: undefined, canStop: false },
    { status: "running", messageRecalled: true, finishedAt: undefined, canStop: false },
    { status: "waiting_human", messageRecalled: false, finishedAt: at, canStop: true },
  ] as const)(
    "访客停止整轮按全部调用判断，同伴为 %o",
    ({ status, messageRecalled, finishedAt, canStop }) => {
      const own = { ...finished, status: "running" as const, replyMessageId: undefined };
      const other = {
        ...own,
        id: "other",
        messageId: "another",
        requesterName: "Bob",
        status,
        messageRecalled,
        finishedAt,
      };
      const { props } = makeProps([question], {
        guest: { allowAgents: true } as GuestAccess,
        isOwner: false,
        invocationList: [own, other],
      });
      render(<Harness props={props} />);
      const card = document.querySelector<HTMLElement>(".thinking-card")!;
      fireEvent.contextMenu(card);
      expect(menuLabels().includes("停止这一轮")).toBe(canStop);
    },
  );

  it("只读时失败调用不能忽略，过程卡菜单只保留跳转", () => {
    const { props } = makeProps([question], {
      readOnly: true,
      invocationList: [
        { ...finished, status: "running", replyMessageId: undefined },
        { ...finished, id: "failed", status: "failed", replyMessageId: undefined },
      ],
    });
    render(<Harness props={props} />);
    expect(screen.queryByRole("button", { name: /忽略/ })).toBeNull();
    fireEvent.contextMenu(document.querySelector<HTMLElement>(".thinking-card")!);
    expect(menuLabels()).toEqual(["跳到在处理的 #1"]);
  });

  it("跳回在处理的消息、@ 它、停止这一轮", () => {
    const running = { ...finished, status: "running" as const, replyMessageId: undefined };
    const { props, jump, actions, composer } = makeProps([question], {
      invocationList: [running],
    });
    render(<Harness props={props} />);
    const card = document.querySelector<HTMLElement>(".thinking-card")!;
    fireEvent.contextMenu(card, { clientX: 40, clientY: 50 });
    expect(menuLabels()).toEqual(["跳到在处理的 #1", "@ worker", "停止这一轮"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "跳到在处理的 #1" }));
    expect(jump.jumpToMessage).toHaveBeenCalledWith(question.id);
    fireEvent.contextMenu(card, { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "@ worker" }));
    expect(composer.appendMention).toHaveBeenCalledWith("worker");
    fireEvent.contextMenu(card, { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "停止这一轮" }));
    expect(actions.cancelInvocation).toHaveBeenCalledWith(running);
  });
});

describe("引用卡片", () => {
  const quoting: ChatMessage = {
    ...question,
    id: "00000000-0000-4000-8000-000000000003",
    seq: 3,
    content: "> #2 · worker\n> 看完了，结论如下\n\n@worker 那就这样",
    quote: { messageId: reply.id, seq: 2, senderName: "worker" },
  };

  it("引用块渲染成卡片，点了跳回原消息并让两头一起闪", () => {
    const { props, jump } = makeProps([question, reply, quoting]);
    render(<Harness props={props} />);
    const card = screen.getByRole("button", { name: "跳到引用的原消息 #2（worker）" });
    expect(card.textContent).toContain("看完了，结论如下");
    // 正文里不再重复出现引用块
    expect(screen.queryByText(/> #2 · worker/)).toBeNull();
    expect(screen.getByText("@worker 那就这样")).toBeTruthy();
    act(() => card.click());
    expect(jump.jumpToMessage).toHaveBeenCalledWith(reply.id);
    expect(jump.flashOrigin).toHaveBeenCalledWith({ messageIds: [quoting.id] });
  });

  it("原消息没载入时按序号补拉再定位", () => {
    const { props, jump } = makeProps([quoting]);
    render(<Harness props={props} />);
    fireEvent.click(screen.getByRole("button", { name: /跳到引用的原消息 #2/ }));
    expect(jump.locateMessage).toHaveBeenCalledWith({ messageId: reply.id, messageSeq: 2 });
  });

  it("原消息撤回了：显示原消息已不可见，不露出摘录", () => {
    const { props } = makeProps([question, { ...reply, content: "", deletedAt: at }, quoting]);
    render(<Harness props={props} />);
    expect(screen.getByText("原消息已不可见")).toBeTruthy();
    expect(screen.queryByText(/看完了，结论如下/)).toBeNull();
    expect(screen.queryByRole("button", { name: /跳到引用的原消息/ })).toBeNull();
  });
});

describe("回答提问的卡片", () => {
  const asked: ChatMessage = {
    ...reply,
    id: "00000000-0000-4000-8000-000000000004",
    seq: 4,
    kind: "question",
    content: "@Alice ❓ 群-351 选哪种做法？\nA. 先停掉接管\nB. 换一台云机",
    question: {
      options: [
        { key: "A", label: "先停掉接管" },
        { key: "B", label: "换一台云机" },
      ],
      multiple: false,
    },
  };
  const answered: ChatMessage = {
    ...question,
    id: "00000000-0000-4000-8000-000000000005",
    seq: 5,
    content: "其它：这个问题是谁提出来的啊?",
    mentions: [],
    replyToMessageId: asked.id,
    answer: {
      questionMessageId: asked.id,
      questionSeq: 4,
      selected: [],
      other: "这个问题是谁提出来的啊?",
    },
  };

  it("点选回答顶上显示「回答提问 #4」和提问摘要，点了跳回提问", () => {
    const { props, jump } = makeProps([asked, answered]);
    render(<Harness props={props} />);
    const card = screen.getByRole("button", { name: "跳到回答的提问 #4" });
    expect(card.textContent).toContain("回答提问");
    expect(card.textContent).toContain("#4");
    expect(card.textContent).toContain("群-351 选哪种做法");
    expect(card.textContent).not.toContain("@Alice");
    // 回答正文照常显示
    expect(screen.getByText("其它：这个问题是谁提出来的啊?")).toBeTruthy();
    act(() => card.click());
    expect(jump.jumpToMessage).toHaveBeenCalledWith(asked.id);
  });

  it("提问早已不在已载入的消息里：按 questionSeq 补拉定位", () => {
    const { props, jump } = makeProps([answered]);
    render(<Harness props={props} />);
    fireEvent.click(screen.getByRole("button", { name: "跳到回答的提问 #4" }));
    expect(jump.locateMessage).toHaveBeenCalledWith({ messageId: asked.id, messageSeq: 4 });
  });

  it("手打回复提问同样显示；回复普通消息不显示", () => {
    const typed = { ...answered, answer: undefined, content: "选 A 吧" };
    const { props } = makeProps([asked, typed]);
    render(<Harness props={props} />);
    expect(screen.getByRole("button", { name: "跳到回答的提问 #4" })).toBeTruthy();
    cleanup();
    const plain = { ...typed, replyToMessageId: reply.id };
    const second = makeProps([reply, plain]);
    render(<Harness props={second.props} />);
    expect(screen.queryByRole("button", { name: /跳到回答的提问/ })).toBeNull();
  });

  it("提问撤回了：显示原提问已不可见", () => {
    const { props } = makeProps([{ ...asked, content: "", deletedAt: at }, answered]);
    render(<Harness props={props} />);
    expect(screen.getByText("原提问已不可见")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /跳到回答的提问/ })).toBeNull();
  });
});

describe("触屏长按菜单里的「选择文字」", () => {
  it("只在长按打开时出现；点了以后这条消息可选字、正文整段选上，点别处或 Esc 退出", async () => {
    const { props, actions } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const article = articleOf("看完了");

    // 鼠标右键没有这一项
    fireEvent.contextMenu(article, { clientX: 40, clientY: 50 });
    expect(menuLabels()).not.toContain("选择文字");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 长按补发的菜单：紧跟在「复制文本」后面
    act(() => dispatchContextMenu(article.querySelector("p")!, { x: 40, y: 50 }));
    const labels = menuLabels();
    expect(labels.slice(labels.indexOf("复制文本"), labels.indexOf("复制文本") + 2)).toEqual([
      "复制文本",
      "选择文字",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "选择文字" }));
    expect(article.classList.contains("text-selecting")).toBe(true);
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(document.getSelection()?.toString()).toContain("看完了，结论如下");
    expect(actions.copyMessageContent).not.toHaveBeenCalled();

    // 可选字期间长按、系统菜单都交给系统，不再弹我们的菜单
    act(() => dispatchContextMenu(article.querySelector("p")!, { x: 40, y: 50 }));
    expect(screen.queryByRole("menu")).toBeNull();
    // 在这条消息里点不退出
    fireEvent.pointerDown(article.querySelector("p")!);
    expect(article.classList.contains("text-selecting")).toBe(true);

    // 点到别处退出，选区清掉
    fireEvent.pointerDown(articleOf("帮我看看"));
    expect(article.classList.contains("text-selecting")).toBe(false);
    expect(document.getSelection()?.toString()).toBe("");

    // 再进一次，按 Esc 退出
    act(() => dispatchContextMenu(article.querySelector("p")!, { x: 40, y: 50 }));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择文字" }));
    expect(article.classList.contains("text-selecting")).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(article.classList.contains("text-selecting")).toBe(false);
  });

  it("Android 系统自己发的触屏 contextmenu（pointerType 为 touch）也有这一项", () => {
    const { props } = makeProps([question, reply]);
    render(<Harness props={props} />);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "pointerType", { value: "touch" });
    act(() => {
      articleOf("看完了").querySelector("p")!.dispatchEvent(event);
    });
    expect(menuLabels()).toContain("选择文字");
  });
});
