// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invocation, TraceStep } from "@superhive/protocol";
import { InvocationChips, canRetryInvocation } from "./invocations";
import { recentActivity } from "./invocation-state";
import { groupTraceSteps } from "./live-trace";
import { TimeFormatContext } from "./message-time";
import { hoverTooltip } from "./test-hover";

const at = "2026-10-28T13:00:00.000Z";
const invocation: Invocation = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  messageId: "m",
  agentId: "a",
  agentName: "worker",
  requesterName: "Alice",
  requesterType: "human",
  status: "running",
  attempts: 1,
  createdAt: at,
  startedAt: at,
  updatedAt: at,
};
const props = {
  participants: [],
  canJumpTo: () => true,
  onJump: vi.fn(),
  onRetry: vi.fn(),
  onCancel: vi.fn(),
  onExtend: vi.fn(),
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("clickable invocation details", () => {
  it("opens with keyboard, shows honest legacy fallback and restores focus on Escape", async () => {
    const user = userEvent.setup();
    render(<InvocationChips {...props} invocations={[invocation]} connectionState="online" />);
    const trigger = screen.getByRole("button", { name: /查看调用详情/ });
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    expect(within(dialog).getByText("仅心跳 / 未接入事件")).toBeTruthy();
    // 底层事件列表已去掉：执行过程看消息下的过程框
    expect(within(dialog).queryByText("最近事件")).toBeNull();
    expect(within(dialog).queryByText("尚未收到")).toBeNull();
    expect(within(dialog).getByText("已断线")).toBeTruthy();
    expect(dialog.querySelector(".invocation-details-stats time")).toBeNull();
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "关闭调用详情" }),
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).not.toBe("hidden");
  });
  it("「看改动」关掉详情并打开这个 Agent 的改动", async () => {
    const user = userEvent.setup();
    const onViewChanges = vi.fn();
    render(
      <InvocationChips
        {...props}
        invocations={[invocation]}
        connectionState="online"
        onViewChanges={onViewChanges}
      />,
    );
    await user.click(screen.getByRole("button", { name: /查看调用详情/ }));
    await user.click(
      within(screen.getByRole("dialog", { name: "调用详情" })).getByRole("button", {
        name: "看改动",
      }),
    );
    expect(onViewChanges).toHaveBeenCalledWith(invocation);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("uses current props while open and distinguishes disconnects, errors, progress and recovery", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <InvocationChips {...props} invocations={[invocation]} connectionState="online" />,
    );
    await user.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const updated: Invocation = {
      ...invocation,
      runtime: {
        observability: "partial",
        lastHeartbeatAt: at,
        lastRuntimeEventAt: at,
        lastProgressAt: at,
        lastError: { at, code: 429, retryAttempt: 2 },
        history: [{ at, kind: "provider_error", code: 429, retryAttempt: 2 }],
      },
    };
    rerender(<InvocationChips {...props} invocations={[updated]} connectionState="offline" />);
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    expect(within(dialog).getByText(/显示最近快照/)).toBeTruthy();
    expect(within(dialog).getByText(/尚未确认恢复.*HTTP 429/)).toBeTruthy();
    expect(within(dialog).getByText("部分事件可见")).toBeTruthy();
    rerender(
      <InvocationChips
        {...props}
        invocations={[
          {
            ...updated,
            status: "completed",
            replyMessageId: "reply",
            finishedAt: at,
            runtime: {
              ...updated.runtime!,
              lastError: { ...updated.runtime!.lastError!, recoveredAt: at },
            },
          },
        ]}
        connectionState="online"
      />,
    );
    expect(within(dialog).getByText(/已收到恢复证据/)).toBeTruthy();
    expect(within(dialog).getByText("已完成")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "查看回复" }));
    expect(props.onJump).toHaveBeenCalledWith(
      "reply",
      expect.objectContaining({ replyMessageId: "reply" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("does not increase completed duration and does not offer retry for an uncertain execution", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at));
    render(
      <InvocationChips
        {...props}
        invocations={[{ ...invocation, status: "failed", finishedAt: at }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("0 分 0 秒")).toBeTruthy();
    act(() => vi.advanceTimersByTime(60_000));
    expect(within(dialog).getByText("0 分 0 秒")).toBeTruthy();
    expect(canRetryInvocation({ ...invocation, status: "timed_out" })).toBe(false);
  });
  it("closes on removal and never interprets untrusted agent names as HTML", () => {
    const { rerender } = render(
      <InvocationChips
        {...props}
        invocations={[{ ...invocation, agentName: "<img src=x onerror=alert(1)>" }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    expect(screen.getByRole("dialog").querySelector("img")).toBeNull();
    rerender(<InvocationChips {...props} invocations={[]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("调用详情里的时间带上哪天", () => {
  // 本地时间构造：测试机在哪个时区都一样
  const local = (day: number, hour: number, minute: number, second = 0) =>
    new Date(2026, 11, day, hour, minute, second).toISOString();
  const withRuntime: Invocation = {
    ...invocation,
    updatedAt: local(5, 23, 59, 40),
    runtime: {
      observability: "partial",
      lastProgressAt: local(5, 23, 58, 30),
      lastHeartbeatAt: local(4, 10, 0, 5),
      lastRuntimeEventAt: local(3, 9, 0, 0),
      lastError: { at: local(5, 23, 59, 0), code: 429, nextRetryAt: local(5, 23, 59, 58) },
      history: [],
    },
  };
  const statTimes = () =>
    [...document.querySelectorAll(".invocation-details-stats time")].map((el) => el.textContent);

  it("今天的只写时分秒，别的天带上哪天；页面跨零点开着，过了零点跟着换；悬停看完整日期", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 50));
    render(<InvocationChips {...props} invocations={[withRuntime]} connectionState="online" />);
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    expect(statTimes()).toEqual(["23:58:30", "昨天 10:00:05", "前天 09:00:00"]);
    // 格子窄时只在哪天、几点之间折行，「PM」不会单独挤到下一行
    expect(
      [...dialog.querySelectorAll(".invocation-details-stats time")[1]!.children].map(
        (span) => span.textContent,
      ),
    ).toEqual(["昨天", " ", "10:00:05"]);
    const notice = dialog.querySelector(".invocation-details-notice")!;
    expect(notice.querySelector("time")?.textContent).toBe("23:59:00");
    expect(notice.textContent).toContain("预计 23:59:58 重试，尚未确认。");
    expect(await hoverTooltip(dialog.querySelector(".invocation-details-stats time")!)).toBe(
      "2026年12月5日 星期六 23:58:30",
    );
    // 技术细节里的「最后更新」写完整日期，带秒
    expect(within(dialog).getByText("2026年12月5日 星期六 23:59:40")).toBeTruthy();

    act(() => vi.advanceTimersByTime(15_000));
    expect(statTimes()).toEqual(["昨天 23:58:30", "前天 10:00:05", "12月3日 09:00:00"]);
    expect(notice.querySelector("time")?.textContent).toBe("昨天 23:59:00");
  });

  it("跟设置里的 12/24 小时制", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 23, 59, 50));
    render(
      <TimeFormatContext.Provider value="12h">
        <InvocationChips {...props} invocations={[withRuntime]} connectionState="online" />
      </TimeFormatContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    expect(statTimes()).toEqual(["下午11:58:30", "昨天 上午10:00:05", "前天 上午09:00:00"]);
  });
});

describe("trace in details", () => {
  it("shows the full trace in the dialog for the owner", async () => {
    const user = userEvent.setup();
    const steps = [
      { id: "s1", kind: "text" as const, text: "先看一下改动", startedAt: at, endedAt: at },
      {
        id: "s2",
        kind: "tool" as const,
        tool: "command" as const,
        summary: "git status",
        status: "ok" as const,
        startedAt: at,
        endedAt: at,
      },
    ];
    render(
      <InvocationChips
        {...props}
        invocations={[invocation]}
        traces={new Map([[invocation.id, steps]])}
      />,
    );
    await user.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    const trace = within(dialog).getByRole("region", { name: "执行过程" });
    expect(within(trace).getByText("先看一下改动")).toBeTruthy();
    expect(within(trace).getByText("git status")).toBeTruthy();
  });
});

describe("trace grouping", () => {
  const step = (id: string, tool: "read" | "command" | "search", status: "ok" | "error") => ({
    id,
    kind: "tool" as const,
    tool,
    summary: id,
    status,
    startedAt: at,
    endedAt: at,
  });
  it("merges consecutive reads like a CLI but never hides commands or failures", () => {
    const rows = groupTraceSteps([
      step("a.ts", "read", "ok"),
      step("b.ts", "read", "ok"),
      step("c.ts", "read", "ok"),
      step("git status", "command", "ok"),
      step("pnpm test", "command", "ok"),
      step("d.ts", "read", "error"),
      step("e.ts", "read", "ok"),
    ]);
    expect(
      rows.map((row) => (row.type === "group" ? `group:${row.steps.length}` : row.step.id)),
    ).toEqual(["group:3", "git status", "pnpm test", "d.ts", "e.ts"]);
  });
});

describe("inserting a queued message into the running task", () => {
  const agent = {
    id: "a",
    roomId: "general",
    username: "worker",
    type: "agent" as const,
    status: "busy" as const,
    provider: "claude",
    joinedAt: at,
    lastSeenAt: at,
  };
  const running: Invocation = { ...invocation, id: "00000000-0000-4000-8000-0000000000a1" };
  const queued: Invocation = {
    ...invocation,
    id: "00000000-0000-4000-8000-0000000000a2",
    messageId: "m2",
    status: "queued",
  };
  const all = new Map([running, queued].map((item) => [item.id, item]));

  it("只有心跳或没有记录时不推测任务在执行或已卡死，旧版带的上一步也不冒充刚发生", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.parse(at) + 500_000));
    const heartbeat: Invocation = {
      ...running,
      progress: "仅 Bridge 心跳；7分0秒未收到 Runtime 新进度，状态待核实",
      runtime: { observability: "heartbeat", lastHeartbeatAt: at, history: [] },
    };
    const panel = (value: Invocation) => (
      <InvocationChips
        {...props}
        participants={[agent]}
        invocations={[value]}
        connectionState="online"
      />
    );
    const { rerender } = render(panel(heartbeat));
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("进度未知")).toBeTruthy();
    expect(within(dialog).getByText(/8 分钟前收到心跳，暂时无法判断执行进度/)).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/尚未收到|仅 Bridge 心跳|卡住|新进展/);
    expect(dialog.querySelector(".invocation-details-metadata[open]")).toBeNull();
    rerender(panel({ ...heartbeat, progress: heartbeat.progress + "；上次：正在核对改动" }));
    expect(within(dialog).getByText("正在核对改动")).toBeTruthy();
    expect(dialog.querySelector(".invocation-details-recent time")).toBeNull();
    rerender(panel(running));
    expect(within(dialog).getByText(/还没有执行记录/)).toBeTruthy();
    expect(dialog.textContent).not.toContain("收到心跳");
  });

  it("按工具实际完成时间选最近操作，心跳和错误时间不能覆盖它", () => {
    const when = (seconds: number) => new Date(Date.parse(at) + seconds * 1000).toISOString();
    const steps: TraceStep[] = [
      {
        id: "1",
        kind: "tool",
        tool: "command",
        summary: "pnpm test",
        status: "error",
        startedAt: at,
        endedAt: when(30),
      },
      {
        id: "2",
        kind: "tool",
        tool: "read",
        summary: "a.ts",
        startedAt: when(10),
        endedAt: when(12),
      },
      { id: "3", kind: "thinking", text: "不展示内部文本", startedAt: when(15) },
    ];
    const value: Invocation = {
      ...running,
      runtime: {
        observability: "partial",
        lastHeartbeatAt: when(190),
        lastRuntimeEventAt: when(180),
        lastError: { at: when(180) },
        history: [],
      },
    };
    const result = recentActivity(value, steps, { text: "核对测试", at: when(28) });
    expect(result.operation).toEqual({ text: "pnpm test", label: "执行命令失败", at: when(30) });
    expect(result.note?.text).toBe("核对测试");
    expect(result.lastAt).toBe(when(30));
  });

  it("没有结构化事件也采用已收到的步骤，静默提示由真实进度解除", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at));
    const panel = (time: string) => (
      <InvocationChips
        {...props}
        participants={[agent]}
        invocations={[running]}
        traces={
          new Map([[running.id, [{ id: "s", kind: "text", text: "正在检查", startedAt: time }]]])
        }
      />
    );
    const { rerender } = render(panel(at));
    fireEvent.click(screen.getByRole("button", { name: /查看调用详情/ }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).not.toMatch(/暂时无法判断|没有新进展/);
    act(() => vi.advanceTimersByTime(120_000));
    expect(dialog.textContent).toContain("2 分钟没有新进展");
    rerender(panel(new Date().toISOString()));
    expect(dialog.textContent).not.toContain("没有新进展");
  });

  it("offers insert and stop-and-switch on a human message queued behind a running task", () => {
    const onSteer = vi.fn();
    const onPreempt = vi.fn();
    render(
      <InvocationChips
        {...props}
        participants={[agent]}
        invocations={[queued]}
        allInvocations={all}
        onSteer={onSteer}
        onPreempt={onPreempt}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "用这条引导 @worker 正在执行的任务" }));
    expect(onSteer).toHaveBeenCalledWith(queued);
    fireEvent.click(screen.getByRole("button", { name: "停下 @worker 当前的任务，改做这条" }));
    expect(onPreempt).toHaveBeenCalledWith(queued);
  });

  it("hides insert for agent-sent messages, runtimes without steering, guests' stop and idle agents", () => {
    const { rerender } = render(
      <InvocationChips
        {...props}
        participants={[agent]}
        invocations={[{ ...queued, requesterType: "agent" }]}
        allInvocations={all}
        onSteer={vi.fn()}
        onPreempt={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /引导/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /改做这条/ })).toBeNull();
    rerender(
      <InvocationChips
        {...props}
        participants={[{ ...agent, provider: "copilot" }]}
        invocations={[queued]}
        allInvocations={all}
        onSteer={vi.fn()}
        onPreempt={vi.fn()}
        isOwner={false}
      />,
    );
    expect(screen.queryByRole("button", { name: /引导/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /改做这条/ })).toBeNull();
    rerender(
      <InvocationChips
        {...props}
        participants={[agent]}
        invocations={[queued]}
        allInvocations={new Map([[queued.id, queued]])}
        onSteer={vi.fn()}
        onPreempt={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /引导/ })).toBeNull();
  });
});

describe("queued status line", () => {
  it("does not repeat the server's delivery note next to the same status label", () => {
    const queued: Invocation = {
      ...invocation,
      status: "queued",
      receivedAt: at,
      detail: "已送达，排队中",
    };
    render(<InvocationChips {...props} invocations={[queued]} />);
    expect(screen.getAllByText("已送达，排队中")).toHaveLength(1);
  });

  it("explains why a task is still queued and how long a running one has been quiet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.parse(at) + 200_000));
    const online = [
      {
        id: "a",
        roomId: "general",
        username: "worker",
        type: "agent" as const,
        status: "busy" as const,
        joinedAt: at,
        lastSeenAt: at,
      },
    ];
    const running: Invocation = {
      ...invocation,
      requesterName: "Bob",
      runtime: {
        observability: "full",
        lastHeartbeatAt: at,
        lastProgressAt: at,
        tool: "command",
        phase: "tool_running",
        history: [],
      },
    };
    const queued: Invocation = {
      ...invocation,
      id: "00000000-0000-4000-8000-000000000002",
      messageId: "m2",
      status: "queued",
      startedAt: undefined,
      createdAt: new Date(Date.parse(at) + 100_000).toISOString(),
    };
    render(
      <InvocationChips
        {...props}
        participants={online as never}
        invocations={[running, queued]}
        connectionState="online"
      />,
    );
    // 排队的那条在消息下就能看到前面还有几个
    expect(screen.getByText("前面还有 1 个")).toBeTruthy();
    const [runningChip, queuedChip] = screen.getAllByRole("button", { name: /查看调用详情/ });
    fireEvent.click(queuedChip!);
    let why = screen.getByRole("region", { name: "为什么是这个状态" });
    expect(why.textContent).toContain("前面还有 1 个任务，正在处理 Bob 发起的任务");
    fireEvent.click(screen.getByRole("button", { name: "关闭调用详情" }));
    fireEvent.click(runningChip!);
    why = screen.getByRole("region", { name: "为什么是这个状态" });
    expect(why.textContent).toContain("已有 3 分钟没有新进展");
    expect(screen.getByRole("region", { name: "最近进展" }).textContent).toContain(
      "执行命令 · 工具执行中",
    );
    expect(why.className).toContain("warning");
  });
});
