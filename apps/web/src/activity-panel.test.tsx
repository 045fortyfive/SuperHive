// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityPanel } from "./activity";

afterEach(cleanup);

const agent = (id: string, status: Participant["status"] = "online") =>
  ({ id, username: id, status, type: "agent" }) as Participant;

function setup(
  participants: Participant[],
  invocations: Invocation[],
  onOpenTask?: (invocation: Invocation) => void,
) {
  const message = {
    id: "m1",
    roomId: "build",
    seq: 1,
    senderId: "rd",
    senderName: "rd",
    senderType: "human",
    content: "@busy 做一下",
    mentions: [],
    createdAt: "2026-11-24T12:00:00.000Z",
  } as unknown as ChatMessage;
  const onOpenMessage = vi.fn();
  const onClose = vi.fn();
  render(
    <ActivityPanel
      view="tasks"
      rooms={[{ id: "build", name: "build" } as never]}
      mentions={[]}
      readSeqs={{}}
      invocations={invocations}
      invocationMessages={new Map([["m1", message]])}
      isAgentOnline={() => true}
      participants={participants}
      search={async () => []}
      onOpenMessage={onOpenMessage}
      onOpenTask={onOpenTask}
      onMarkMentionsRead={() => undefined}
      onClose={onClose}
    />,
  );
  return { onOpenMessage, onClose };
}

describe("ActivityPanel · Agent 任务", () => {
  const busy = {
    id: "i1",
    agentId: "busy",
    agentName: "busy",
    requesterName: "rd",
    requesterType: "human",
    attempts: 1,
    status: "running",
    messageId: "m1",
    roomId: "build",
    updatedAt: "2026-11-24T12:00:00.000Z",
    createdAt: "2026-11-24T12:00:00.000Z",
  } as unknown as Invocation;
  const many = [
    agent("busy"),
    ...Array.from({ length: 9 }, (_, i) => agent(`idle${i}`)),
    ...Array.from({ length: 12 }, (_, i) => agent(`off${i}`, "offline")),
  ];

  it("任务列表在前，成员状态只列有事的 Agent，空闲、离线收成一行，点开才列出", () => {
    const { onOpenMessage } = setup(many, [busy]);
    const dialog = screen.getByRole("dialog", { name: "Agent 任务" });
    const sections = within(dialog).getAllByRole("region");
    expect(sections.map((section) => section.getAttribute("aria-label"))).toEqual([
      "进行中",
      "成员状态",
    ]);

    const members = within(dialog).getByRole("region", { name: "成员状态" });
    expect(within(members).queryByText("@idle0")).toBeNull();
    const more = within(members).getByRole("button", { name: /另有 9 个空闲、12 个离线/ });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(within(members).getByText("@idle0")).toBeTruthy();
    expect(within(members).getByText("@off11")).toBeTruthy();

    // 点有事的 Agent 仍然跳到它正在处理的消息
    fireEvent.click(within(members).getByRole("button", { name: /@busy 工作中，跳到当前任务/ }));
    expect(onOpenMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "m1" }));
  });

  it("没有 Agent 在忙时写明，并只给汇总行", () => {
    setup([agent("a"), agent("b", "offline")], []);
    // 没有任务时只占一行
    expect(screen.getByText("没有进行中或要处理的任务")).toBeTruthy();
    const members = screen.getByRole("region", { name: "成员状态" });
    expect(within(members).getByText("没有 Agent 在忙")).toBeTruthy();
    expect(within(members).getByRole("button", { name: /1 个空闲、1 个离线/ })).toBeTruthy();
  });

  it("opens the exact waiting invocation from task results and runtime rows", () => {
    const waiting = { ...busy, status: "waiting_human" } as Invocation;
    const other = { ...waiting, id: "i2", agentId: "other", agentName: "other" };
    const onOpenTask = vi.fn();
    const { onOpenMessage } = setup([agent("busy"), agent("other")], [waiting, other], onOpenTask);
    const section = screen.getByRole("region", { name: "等你回答" });
    fireEvent.click(within(section).getByRole("button", { name: "去回答 other 的提问" }));
    expect(onOpenTask).toHaveBeenLastCalledWith(other);
    const members = screen.getByRole("region", { name: "成员状态" });
    fireEvent.click(within(members).getByRole("button", { name: /@busy 等你回答，跳到当前任务/ }));
    expect(onOpenTask).toHaveBeenLastCalledWith(waiting);
    expect(onOpenMessage).not.toHaveBeenCalled();
  });

  it("排队的单独一段、不算进「进行中」；一行一个标题，点标题展开原文，「查看」跳到消息", () => {
    const queued = {
      ...busy,
      id: "i2",
      agentId: "busy",
      status: "queued",
      receivedAt: "2026-11-24T12:00:01.000Z",
      startedAt: undefined,
      createdAt: "2026-11-24T12:01:00.000Z",
      updatedAt: "2026-11-24T12:01:00.000Z",
    } as unknown as Invocation;
    const { onOpenMessage, onClose } = setup([agent("busy", "busy")], [busy, queued]);
    const running = screen.getByRole("region", { name: "进行中" });
    const waiting = screen.getByRole("region", { name: "排队" });
    expect(within(running).getAllByRole("listitem")).toHaveLength(1);
    expect(within(running).getByRole("heading").textContent).toBe("进行中1");
    // 前面那件还在做：排队的写清在等什么，不写「已送达，排队中」
    expect(within(waiting).getByText("前面还有 1 个")).toBeTruthy();

    // 标题去掉开头的 @，展开才看到原文
    const title = within(running).getByRole("button", { name: "做一下" });
    expect(title.getAttribute("aria-expanded")).toBe("false");
    expect(within(running).queryByText("@busy 做一下")).toBeNull();
    fireEvent.click(title);
    expect(title.getAttribute("aria-expanded")).toBe("true");
    expect(within(running).getByText("@busy 做一下")).toBeTruthy();
    expect(onOpenMessage).not.toHaveBeenCalled();

    fireEvent.click(within(running).getByRole("button", { name: "跳到消息：做一下" }));
    expect(onOpenMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "m1" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("Agent 在别的房间忙着：成员状态按名字认出来，写上房间，不再说「没有 Agent 在忙」", () => {
    const elsewhere = { ...busy, roomId: "build", agentId: "busy-in-build" } as Invocation;
    setup(
      [{ ...agent("here", "online"), username: "busy", roomId: "general" } as Participant],
      [elsewhere],
    );
    const members = screen.getByRole("region", { name: "成员状态" });
    expect(within(members).queryByText("没有 Agent 在忙")).toBeNull();
    const row = within(members).getByRole("button", { name: /@busy 工作中，跳到当前任务/ });
    expect(row.textContent).toContain("# build · 执行中 · 做一下");
  });

  it("↑↓ 在各行标题之间移动焦点", () => {
    const second = { ...busy, id: "i2", startedAt: "2026-11-24T11:00:00.000Z" } as Invocation;
    setup([agent("busy")], [busy, second]);
    const titles = screen.getAllByRole("button", { name: "做一下" });
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    titles[0]!.focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(titles[1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(titles[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(titles[1]);
  });
});

describe("ActivityPanel · 数据更新时不动滚动位置（#7370）", () => {
  const message = (id: string) =>
    ({
      id,
      roomId: "build",
      seq: 1,
      senderId: "rd",
      senderName: "rd",
      senderType: "human",
      content: `@a 任务 ${id}`,
      mentions: [],
      createdAt: "2026-11-24T12:00:00.000Z",
    }) as unknown as ChatMessage;
  const running = (id: string, minute: number, progress: string) =>
    ({
      id,
      agentId: "a",
      agentName: "a",
      requesterName: "rd",
      requesterType: "human",
      attempts: 1,
      status: "running",
      progress,
      messageId: `m-${id}`,
      roomId: "build",
      createdAt: "2026-11-24T12:00:00.000Z",
      startedAt: `2026-11-24T11:${String(minute).padStart(2, "0")}:00.000Z`,
      updatedAt: `2026-11-24T12:${String(minute).padStart(2, "0")}:00.000Z`,
    }) as unknown as Invocation;

  it("进行中的调用换了进度、跑完离开列表：顺序不跳、内容区不重挂、不抢焦点、scrollTop 不变", () => {
    const ids = Array.from({ length: 8 }, (_, i) => `i${i}`);
    const messages = new Map(ids.map((id) => [`m-${id}`, message(`m-${id}`)]));
    const panel = (invocations: Invocation[]) => (
      <ActivityPanel
        view="tasks"
        rooms={[{ id: "build", name: "build" } as never]}
        mentions={[]}
        readSeqs={{}}
        invocations={invocations}
        invocationMessages={messages}
        isAgentOnline={() => true}
        participants={[agent("a")]}
        search={async () => []}
        onOpenMessage={() => undefined}
        onMarkMentionsRead={() => undefined}
        onClose={() => undefined}
      />
    );
    const first = ids.map((id, i) => running(id, i, "读代码"));
    const { rerender } = render(panel(first));
    const body = document.getElementById("activity-results")!;
    const rows = () =>
      within(screen.getByRole("region", { name: "进行中" }))
        .getAllByRole("listitem")
        .map((row) => row.textContent ?? "");
    // 最近开始的在最上面
    expect(rows()[0]).toContain("任务 m-i7");
    body.scrollTop = 640;

    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    // 最早开始的那条有了新进度，留在原位，不挪到最前面；另一条跑完离开列表
    rerender(
      panel([
        running("i0", 0, "跑测试 · 第 3 步"),
        ...first.slice(1, 6),
        { ...first[7]!, updatedAt: "2026-11-24T12:40:00.000Z" },
      ]),
    );
    expect(rows()[0]).toContain("任务 m-i7");
    expect(rows().at(-1)).toContain("任务 m-i0");
    expect(rows()).toHaveLength(7);
    expect(document.getElementById("activity-results")).toBe(body);
    expect(body.scrollTop).toBe(640);
    expect(focus).not.toHaveBeenCalled();
    focus.mockRestore();
  });

  it("切换视图时放回焦点用 preventScroll", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    setup([agent("busy")], []);
    expect(focus).toHaveBeenCalled();
    for (const [options] of focus.mock.calls) expect(options).toEqual({ preventScroll: true });
    focus.mockRestore();
  });

  it("按最近更新重新排序的列表不当滚动锚点", () => {
    // jsdom 不做滚动锚定：浏览器里会跟着被挪到最前面的那一项把内容区滚回顶部，只能锁住样式
    const styles = path.join(import.meta.dirname, "styles");
    const rule = (file: string, selector: string) => {
      const css = readFileSync(path.join(styles, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(^|\\})\\s*${escaped}\\s*\\{[^}]*overflow-anchor:\\s*none`).test(css);
    };
    expect(rule("activity.css", ".activity-tasks-main > section:not(.usage-section)")).toBe(true);
    expect(rule("activity.css", ".agent-runtime-list")).toBe(true);
    expect(rule("incidents.css", ".incident-list")).toBe(true);
    expect(rule("slow-ops.css", ".slow-ops")).toBe(true);
  });
});
