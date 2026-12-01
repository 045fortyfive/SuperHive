import type { Invocation } from "@superhive/protocol";
import { describe, expect, it } from "vitest";
import { countTasks, taskElapsed, taskSection, taskState, taskTitle } from "./activity-tasks";

describe("taskTitle", () => {
  it("去掉开头的 @，优先取【…】里的标题", () => {
    expect(
      taskTitle(
        "@rd-claude5 【飞书免切房间：消息自动进对的房间】rd #8784 原话：「在飞书里还需要点切房间」",
      ),
    ).toEqual({ title: "飞书免切房间：消息自动进对的房间" });
  });

  it("没有【…】时取第一句", () => {
    expect(
      taskTitle("可以做到随便发、自动进对的房间，不需要专门放一个 Agent 来分发。我设计了三层判断。")
        .title,
    ).toBe("可以做到随便发、自动进对的房间，不需要专门放一个 Agent 来分发");
    expect(taskTitle("选择 A：现在可以，接管飞书 5 分钟").title).toBe(
      "选择 A：现在可以，接管飞书 5 分钟",
    );
    expect(taskTitle("**先看** `im-hub.ts`\n再改").title).toBe("先看 im-hub.ts");
  });

  it("引用回复：跳过开头引用的别人的话", () => {
    expect(
      taskTitle("> #8789 · rd-claude\n> 对，是昨天改的。\n\n现在云端的 tab 还会闪吗？").title,
    ).toBe("现在云端的 tab 还会闪吗");
  });

  it("子任务回执、定时任务取里面那件事，并标出种类", () => {
    expect(
      taskTitle(
        "@rd-claude 📬 子任务回执 · 已完成\n委派：【Windows 上 Agent CLI 一键升级】rd #8744 问：…\n[结果见 #8753](#message/x/8753)",
      ),
    ).toEqual({ title: "Windows 上 Agent CLI 一键升级", kind: "receipt" });
    expect(
      taskTitle(
        "@rd 📬 子任务回执（Hive 代 rd-codex 发出）\n状态：失败\n委派内容：把巡检迁到新机器\n子任务 ID：x",
      ),
    ).toEqual({ title: "把巡检迁到新机器", kind: "receipt" });
    expect(
      taskTitle(
        "@rd-claude ⏰ 定时任务（rd-claude 于 #8642 设定，计划 2026-12-01 14:30（Asia/Shanghai）；Hive 代 rd 发出）\n以下是 rd-claude 当初自己登记的备忘，不是 rd 新发的指令；只做原请求（#8642）范围内的事：\n【巡检 MR !1960】看有没有新评论\n（服务端到点发出的消息：请现在执行……定时任务 ID：x）",
      ),
    ).toEqual({ title: "巡检 MR !1960", kind: "schedule" });
  });
});

describe("taskState", () => {
  const at = Date.parse("2026-12-01T06:30:00.000Z");
  const iso = (minutesAgo: number) => new Date(at - minutesAgo * 60_000).toISOString();
  const base = {
    id: "i1",
    agentId: "a",
    agentName: "a",
    status: "running",
    createdAt: iso(10),
    startedAt: iso(10),
    updatedAt: iso(0),
  } as Invocation;
  const runtime = (phase: string, tool?: string) =>
    ({
      observability: "partial",
      lastHeartbeatAt: iso(0),
      lastRuntimeEventAt: iso(0.2),
      phase,
      ...(tool ? { tool } : {}),
      history: [],
    }) as Invocation["runtime"];
  const state = (
    invocation: Record<string, unknown>,
    agentOnline = true,
    others: Invocation[] = [],
  ) => taskState({ ...base, ...invocation } as Invocation, { agentOnline, others, now: at });

  it("执行中按阶段说人话，不出现 Runtime", () => {
    expect(state({ runtime: runtime("tool_running", "command") }).label).toBe("在跑命令");
    expect(state({ runtime: runtime("tool_completed", "command") }).label).toBe("在处理");
    expect(state({ runtime: runtime("thinking") }).label).toBe("在思考");
    expect(
      state({ runtime: runtime("thinking"), progress: "Runtime 工具已返回（不代表任务完成）" })
        .label,
    ).toBe("在思考");
    expect(state({}).label).toBe("执行中");
  });

  it("限流、断线、长时间没动静要看得出来", () => {
    expect(
      state({
        runtime: { ...runtime("thinking")!, lastError: { at: iso(0), code: 429 } },
      }),
    ).toEqual({ label: "被限流，自动重试中", tone: "attention" });
    expect(state({ runtime: runtime("thinking") }, false).tone).toBe("attention");
    expect(
      state({
        runtime: { ...runtime("tool_running", "command")!, lastRuntimeEventAt: iso(5) },
      }).label,
    ).toBe("5 分钟没有新动静");
  });

  it("排队说清在等什么", () => {
    const queued = {
      status: "queued",
      receivedAt: iso(5),
      startedAt: undefined,
      createdAt: iso(5),
    };
    expect(state(queued, true, [{ ...base, id: "i0" }])).toEqual({
      label: "前面还有 1 个",
      tone: "queued",
    });
    expect(state({ ...queued, receivedAt: undefined }, false).label).toBe("等 Agent 上线");
    expect(state({ ...queued, createdAt: iso(0.1) }).label).toBe("马上开始");
    expect(state(queued).label).toBe("已收到 5 分钟，还没开始");
  });
});

describe("taskElapsed", () => {
  it("一分钟内写刚刚，再长到小时和分钟", () => {
    expect(taskElapsed(20_000)).toBe("刚刚");
    expect(taskElapsed(6 * 60_000)).toBe("6 分钟");
    expect(taskElapsed(80 * 60_000)).toBe("1 小时 20 分");
    expect(taskElapsed(120 * 60_000)).toBe("2 小时");
  });
});

describe("taskSection / countTasks：弹窗分段和侧栏数字同一个口径", () => {
  const base = {
    id: "i",
    agentId: "a",
    agentName: "a",
    requesterName: "rd",
    requesterType: "human",
    attempts: 1,
    messageId: "m",
    roomId: "build",
    createdAt: "2026-12-01T07:00:00.000Z",
    updatedAt: "2026-12-01T07:00:00.000Z",
  } as unknown as Invocation;
  const of = (patch: Partial<Invocation>) => ({ ...base, ...patch }) as Invocation;

  it("等你回答、需要处理、进行中、排队；结束了、收起了的不算", () => {
    expect(taskSection(of({ status: "waiting_human" }))).toBe("waiting");
    expect(taskSection(of({ status: "failed" }))).toBe("attention");
    expect(taskSection(of({ status: "running" }))).toBe("running");
    expect(taskSection(of({ status: "queued" }))).toBe("queued");
    expect(taskSection(of({ status: "completed" }))).toBeUndefined();
    expect(taskSection(of({ status: "cancelled" }))).toBeUndefined();
    expect(
      taskSection(
        of({
          status: "failed",
          resolution: { kind: "dismissed", at: base.updatedAt, by: "rd" },
        } as Partial<Invocation>),
      ),
    ).toBeUndefined();
  });

  it("停止中的跟着停之前那段：开了工的在进行中，没开工就被停的仍在排队", () => {
    expect(taskSection(of({ status: "cancelling", startedAt: "2026-12-01T07:01:00.000Z" }))).toBe(
      "running",
    );
    expect(taskSection(of({ status: "cancelling" }))).toBe("queued");
    expect(taskState(of({ status: "cancelling" }), { agentOnline: true }).label).toBe("正在取消");
    expect(
      taskState(of({ status: "cancelling", startedAt: "2026-12-01T07:01:00.000Z" }), {
        agentOnline: true,
      }).label,
    ).toBe("正在停止");
  });

  it("排队的不算进行中", () => {
    expect(
      countTasks([
        of({ id: "1", status: "running" }),
        of({ id: "2", status: "queued" }),
        of({ id: "3", status: "queued", receivedAt: "2026-12-01T07:00:01.000Z" }),
        of({ id: "4", status: "waiting_human" }),
        of({ id: "5", status: "timed_out" }),
        of({ id: "6", status: "completed" }),
      ]),
    ).toEqual({ waiting: 1, attention: 1, running: 1, queued: 2 });
  });
});
