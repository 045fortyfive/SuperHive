// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ChatMessage, Invocation, Participant } from "@superhive/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityPanel } from "./activity";
import { TimeFormatContext } from "./message-time";
import { hoverTooltip } from "./test-hover";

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
      search={async () => ({ messages: [], hasMore: false })}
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

describe("ActivityPanel · 悬停看从什么时候起，带上哪天", () => {
  // 本地时间构造：测试机在哪个时区都一样
  const local = (day: number, hour: number, minute: number) =>
    new Date(2026, 11, day, hour, minute).toISOString();
  const task = (id: string, extra: Partial<Invocation>) =>
    ({
      id,
      agentId: id,
      agentName: id,
      requesterName: "rd",
      requesterType: "human",
      attempts: 1,
      messageId: "m1",
      roomId: "build",
      ...extra,
    }) as unknown as Invocation;
  afterEach(() => vi.useRealTimers());

  it("今天的只写时分，昨天、更早的带上哪天；面板跨零点开着，过了零点跟着换", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    vi.setSystemTime(new Date(2026, 11, 5, 23, 59));
    setup(
      [agent("w1"), agent("w2"), agent("w3")],
      [
        task("w1", {
          status: "running",
          createdAt: local(5, 23, 49),
          startedAt: local(5, 23, 50),
          updatedAt: local(5, 23, 50),
        }),
        task("w2", {
          status: "queued",
          createdAt: local(4, 14, 0),
          updatedAt: local(4, 14, 0),
        }),
        task("w3", {
          status: "failed",
          createdAt: local(2, 9, 0),
          updatedAt: local(2, 9, 5),
        }),
      ],
    );
    const tooltipOf = async (agentName: string) => {
      const row = [...document.querySelectorAll(".task-row")].find(
        (element) => element.querySelector(".task-agent")?.textContent === agentName,
      )!;
      return hoverTooltip(row.querySelector(".task-elapsed")!);
    };
    expect(await tooltipOf("w1")).toBe("23:50 开始");
    expect(await tooltipOf("w2")).toBe("昨天 14:00 派出");
    expect(await tooltipOf("w3")).toBe("12月2日 09:05 起需要处理");

    act(() => vi.advanceTimersByTime(61_000));
    expect(await tooltipOf("w1")).toBe("昨天 23:50 开始");
    expect(await tooltipOf("w2")).toBe("前天 14:00 派出");
  });

  it("跟设置里的 12/24 小时制（原来固定 24 小时制）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 23, 59));
    render(
      <TimeFormatContext.Provider value="12h">
        <ActivityPanel
          view="tasks"
          rooms={[{ id: "build", name: "build" } as never]}
          mentions={[]}
          readSeqs={{}}
          invocations={[
            task("w1", {
              status: "running",
              createdAt: local(4, 14, 0),
              startedAt: local(4, 14, 0),
              updatedAt: local(4, 14, 0),
            }),
          ]}
          invocationMessages={new Map([["m1", { id: "m1", content: "做一下" } as ChatMessage]])}
          isAgentOnline={() => true}
          participants={[agent("w1")]}
          search={async () => ({ messages: [], hasMore: false })}
          onOpenMessage={() => undefined}
          onMarkMentionsRead={() => undefined}
          onClose={() => undefined}
        />
      </TimeFormatContext.Provider>,
    );
    expect(await hoverTooltip(document.querySelector(".task-elapsed")!)).toBe(
      "昨天 下午02:00 开始",
    );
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
        search={async () => ({ messages: [], hasMore: false })}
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

describe("ActivityPanel · 停止进行中、排队的任务", () => {
  const message = {
    id: "m1",
    roomId: "build",
    seq: 1,
    senderId: "rd",
    senderName: "rd",
    senderType: "human",
    content: "@busy 【改登录页】顺手把按钮也改了",
    mentions: [],
    createdAt: "2026-11-24T12:00:00.000Z",
  } as unknown as ChatMessage;
  const other = { ...message, id: "m2", content: "@busy 【写文档】" } as ChatMessage;
  const running = {
    id: "i1",
    agentId: "busy",
    agentName: "busy",
    requesterName: "rd",
    requesterType: "human",
    attempts: 1,
    status: "running",
    messageId: "m1",
    roomId: "build",
    createdAt: "2026-11-24T12:00:00.000Z",
    startedAt: "2026-11-24T12:00:05.000Z",
    updatedAt: "2026-11-24T12:00:05.000Z",
  } as unknown as Invocation;
  const second = {
    ...running,
    id: "i2",
    messageId: "m2",
    startedAt: "2026-11-24T11:00:00.000Z",
  } as Invocation;

  afterEach(async () => {
    vi.useRealTimers();
    await waitFor(() => expect(document.querySelector(".confirm-dialog-layer")).toBeNull());
  });

  function panel(
    invocations: Invocation[],
    onStop: (invocation: Invocation) => Promise<Invocation | undefined>,
    canStop?: (invocation: Invocation) => boolean,
  ) {
    return (
      <ActivityPanel
        view="tasks"
        rooms={[{ id: "build", name: "build" } as never]}
        mentions={[]}
        readSeqs={{}}
        invocations={invocations}
        invocationMessages={
          new Map([
            ["m1", message],
            ["m2", other],
          ])
        }
        isAgentOnline={() => true}
        participants={[agent("busy", "busy")]}
        search={async () => ({ messages: [], hasMore: false })}
        onOpenMessage={() => undefined}
        onMarkMentionsRead={() => undefined}
        onStop={onStop}
        {...(canStop ? { canStop } : {})}
        onClose={() => undefined}
      />
    );
  }

  const rowsOf = (name: string) =>
    within(screen.getByRole("region", { name }))
      .getAllByRole("listitem")
      .map((row) => row.textContent ?? "");

  it("先确认写明停的是谁的哪件事，停下后原位写「已停止」，不挪位置，过一会儿再消失", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onStop = vi.fn(async (invocation: Invocation) => ({
      ...invocation,
      status: "cancelling" as const,
      updatedAt: "2026-11-24T12:01:00.000Z",
    }));
    const { rerender } = render(panel([running, second], onStop));
    expect(rowsOf("进行中")[0]).toContain("改登录页");

    fireEvent.click(screen.getByRole("button", { name: "停止 busy 正在做的「改登录页」" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "停止 busy 正在做的「改登录页」？",
    });
    expect(dialog.textContent).toContain("rd 发起 · # build");
    expect(dialog.textContent).toContain("这一轮还在一起处理另外 1 条消息，会一起停下。");
    // 点「继续做」什么都不发
    fireEvent.click(within(dialog).getByRole("button", { name: "继续做" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onStop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "停止 busy 正在做的「改登录页」" }));
    const again = await screen.findByRole("alertdialog");
    fireEvent.click(within(again).getByRole("button", { name: "停止" }));
    await waitFor(() => expect(onStop).toHaveBeenCalledWith(running));
    // 同一轮的另一条也标成停止中；停止按钮收起，免得重复点
    await waitFor(() => expect(rowsOf("进行中")[0]).toContain("正在停止"));
    expect(rowsOf("进行中")[1]).toContain("正在停止");
    expect(screen.queryByRole("button", { name: /^停止 busy/ })).toBeNull();

    // Agent 确认停下：调用离开列表，原位写「已停止」，顺序不变
    rerender(panel([], onStop));
    expect(rowsOf("进行中")).toHaveLength(2);
    expect(rowsOf("进行中")[0]).toContain("改登录页");
    expect(rowsOf("进行中")[0]).toContain("已停止");
    expect(rowsOf("进行中")[1]).toContain("写文档");
    expect(rowsOf("进行中")[1]).toContain("已停止");
    expect(
      screen.getByRole("region", { name: "进行中" }).querySelectorAll("[data-leaving]"),
    ).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(2_700);
    });
    expect(screen.queryByRole("region", { name: "进行中" })).toBeNull();
    expect(screen.getByText("没有进行中或要处理的任务")).toBeTruthy();
  });

  it("排队的停止就是取消排队：确认按钮写「取消排队」，留在排队那段写「已取消」", async () => {
    const queued = {
      ...running,
      status: "queued",
      startedAt: undefined,
    } as unknown as Invocation;
    const onStop = vi.fn(async (invocation: Invocation) => ({
      ...invocation,
      status: "cancelled" as const,
    }));
    const { rerender } = render(panel([queued], onStop));
    fireEvent.click(screen.getByRole("button", { name: "取消 busy 排队的「改登录页」" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "取消 busy 排队的「改登录页」？",
    });
    expect(dialog.textContent).toContain("还没开始，取消后不会再执行。");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消排队" }));
    await waitFor(() => expect(rowsOf("排队")[0]).toContain("已取消"));
    rerender(panel([], onStop));
    expect(rowsOf("排队")[0]).toContain("已取消");
  });

  it("停不了（访客停不了合着别人消息的这一轮）：写明原因，按钮还在", async () => {
    const onStop = vi.fn(async () => {
      throw new Error("访客没法停下这一轮");
    });
    render(panel([running], onStop));
    fireEvent.click(screen.getByRole("button", { name: "停止 busy 正在做的「改登录页」" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "停止" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe("没停下：访客没法停下这一轮");
    expect(screen.getAllByRole("button", { name: "停止 busy 正在做的「改登录页」" })).toHaveLength(
      1,
    );
  });

  it("没有权限停的不给按钮；停止中、等你回答的也没有", () => {
    const cancelling = { ...second, status: "cancelling" } as Invocation;
    render(panel([running, cancelling], vi.fn(), (invocation) => invocation.id !== "i1"));
    expect(screen.queryByRole("button", { name: /^停止 busy/ })).toBeNull();
    expect(rowsOf("进行中")[1]).toContain("正在停止");
  });
});
