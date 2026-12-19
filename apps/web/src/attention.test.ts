import type { ChatMessage, Invocation } from "@superhive/protocol";
import { describe, expect, it } from "vitest";
import {
  answerAwaits,
  attentionByRoom,
  attentionKind,
  awaitingAnswerLabel,
  awaitingAnswerState,
  awaitingAnswerTitle,
  attentionTarget,
  attentionTransition,
  collectAttention,
  questionOf,
  concernsMe,
  nextAttention,
  pinAttentionRooms,
  retryConsequence,
  waitsForHuman,
} from "./attention";

const call = (id: string, status: Invocation["status"], extra: Partial<Invocation> = {}) =>
  ({
    id,
    roomId: "build",
    messageId: `m-${id}`,
    agentId: "a",
    agentName: "rd-claude",
    requesterName: "rd",
    requesterType: "human",
    status,
    attempts: 1,
    createdAt: "2026-11-06T00:00:00.000Z",
    updatedAt: "2026-11-06T00:00:00.000Z",
    ...extra,
  }) as Invocation;

describe("attention targets", () => {
  it("uses the newest live question from the same agent, parent and room", () => {
    const invocation = call("target", "waiting_human");
    const question = (seq: number, extra: Partial<ChatMessage> = {}) =>
      ({
        id: `q-${seq}`,
        seq,
        roomId: invocation.roomId,
        senderId: invocation.agentId,
        parentMessageId: invocation.messageId,
        kind: "question",
        ...extra,
      }) as ChatMessage;
    const latest = question(20);
    const messages = [
      latest,
      question(25, { withdrawn: { at: invocation.updatedAt, reason: "已解决" } }),
      question(26, { approval: { requestId: "request", tool: "Bash" } }),
      question(30, { deletedAt: "now" }),
      question(40, { senderId: "other" }),
      question(50, { roomId: "other" }),
      question(60, { parentMessageId: "other" }),
      question(10),
    ];
    expect(questionOf(invocation, messages)).toBe(latest);
    expect(collectAttention([invocation], [], messages)[0]).toMatchObject({
      messageId: latest.id,
      messageSeq: 20,
    });
    expect(attentionTarget(invocation, [])).toMatchObject({
      messageId: invocation.messageId,
      invocation,
    });
  });

  it("prefers the question recorded on the invocation, loaded or not; recalled falls back to the trigger", () => {
    const recorded = call("rec", "waiting_human", { questionMessageId: "q-7", questionSeq: 7 });
    const asked = {
      id: "q-7",
      seq: 7,
      roomId: "build",
      senderId: "a",
      parentMessageId: recorded.messageId,
      kind: "question",
    } as ChatMessage;
    const newer = { ...asked, id: "q-9", seq: 9 } as ChatMessage;
    // 已载入：用记下的那条，不被同一父消息下更新的提问顶掉
    expect(questionOf(recorded, [asked, newer])).toBe(asked);
    expect(attentionTarget(recorded, [asked, newer])).toMatchObject({
      messageId: "q-7",
      messageSeq: 7,
    });
    // 没载入：照样按记下的 id + seq 跳，跨房间提醒和进展面板都能补拉
    expect(questionOf(recorded, [newer])).toBeUndefined();
    expect(attentionTarget(recorded, [newer])).toMatchObject({ messageId: "q-7", messageSeq: 7 });
    expect(collectAttention([recorded])[0]).toMatchObject({ messageId: "q-7", messageSeq: 7 });
    // 撤回了：退回触发消息
    const recalled = { ...asked, deletedAt: "now" } as ChatMessage;
    expect(attentionTarget(recorded, [recalled]).messageId).toBe(recorded.messageId);
    // 不是等你回答的状态不用它
    const resumed = { ...recorded, status: "failed" } as Invocation;
    expect(attentionTarget(resumed, []).messageId).toBe(recorded.messageId);
  });

  it("still jumps to a pending question after recall of the trigger alone", () => {
    const task = call("rec", "waiting_human", {
      messageRecalled: true,
      questionMessageId: "q-7",
      questionSeq: 7,
    });
    expect(attentionTarget(task, [])).toMatchObject({ messageId: "q-7", messageSeq: 7 });
    expect(attentionKind({ ...task, status: "failed" })).toBeUndefined();
  });

  it("keeps approval and decision actions on the trigger and unseen on the result", () => {
    for (const status of ["blocked", "failed", "timed_out"] as const) {
      const invocation = call(status, status, { replyMessageId: "result" });
      expect(attentionTarget(invocation, []).messageId).toBe(invocation.messageId);
    }
    const completed = call("done", "completed", { replyMessageId: "result" });
    expect(collectAttention([], [completed])[0]!.messageId).toBe("result");
  });
});

describe("attentionKind", () => {
  it("按状态归类，忽略或被取代的不算，等人回答始终算", () => {
    expect(attentionKind(call("1", "waiting_human"))).toBe("question");
    expect(attentionKind(call("2", "blocked"))).toBe("approval");
    expect(attentionKind(call("3", "failed"))).toBe("failed");
    expect(attentionKind(call("4", "timed_out"))).toBe("unknown");
    expect(attentionKind(call("5", "running"))).toBeUndefined();
    expect(attentionKind(call("6", "completed"))).toBeUndefined();
    const resolution = { kind: "dismissed" as const, at: "2026-11-06T00:00:00.000Z" };
    expect(attentionKind(call("7", "failed", { resolution }))).toBeUndefined();
  });

  it("中途中断、Agent 自己报的结果未知和上游出错用完次数，归为「等你决定」", () => {
    expect(
      attentionKind(call("1", "timed_out", { detailText: { key: "bridge.crashedMidTurn" } })),
    ).toBe("decide");
    expect(
      attentionKind(call("2", "failed", { detailText: { key: "bridge.upstreamFailed" } })),
    ).toBe("decide");
    // 服务端超时判的结果未知，Agent 可能还在跑：仍是结果未知，不能直接继续
    expect(attentionKind(call("3", "timed_out", { detailText: { key: "invocation.stale" } }))).toBe(
      "unknown",
    );
  });
});

describe("attentionTransition", () => {
  it("只在新进入需要提醒的状态时返回，同状态的重复推送不算", () => {
    expect(attentionTransition(call("1", "running"), call("1", "failed"))).toBe("failed");
    expect(attentionTransition(undefined, call("1", "waiting_human"))).toBe("question");
    expect(attentionTransition(call("1", "failed"), call("1", "failed"))).toBeUndefined();
    // 重试后又失败：算新的一次
    expect(attentionTransition(call("1", "failed"), call("1", "failed", { attempts: 2 }))).toBe(
      "failed",
    );
    expect(attentionTransition(call("1", "running"), call("1", "completed"))).toBe("unseen");
    // 快照里第一次见到已完成的调用不提醒：不知道它是不是刚完成
    expect(attentionTransition(undefined, call("1", "completed"))).toBeUndefined();
    expect(attentionTransition(call("1", "completed"), call("1", "completed"))).toBeUndefined();
  });
});

describe("在等谁回答", () => {
  const asked = (extra: Partial<Invocation> = {}) => call("q", "waiting_human", extra);
  const say = (invocation: Invocation, me: { username: string; isOwner?: boolean }) => {
    const awaits = answerAwaits(invocation, me);
    return [
      awaitingAnswerState(awaits),
      awaitingAnswerTitle("rd-claude5", awaits),
      awaitingAnswerLabel(awaits),
    ];
  };

  it("等的是我：说「等你」", () => {
    expect(say(asked(), { username: "RD" })).toEqual([
      "在等你回答",
      "rd-claude5 在等你回答",
      "等你回答",
    ]);
  });

  it("房主看到别人的提问照旧说「等你」", () => {
    expect(say(asked({ requesterName: "Bob" }), { username: "rd", isOwner: true })).toEqual([
      "在等你回答",
      "rd-claude5 在等你回答",
      "等你回答",
    ]);
  });

  it("访客、成员看到别人的提问：写明在等谁，归属和 concernsMe 一样先看 onBehalfOf", () => {
    expect(say(asked(), { username: "guozhijian" })).toEqual([
      "在等 rd 回答",
      "rd-claude5 在等 rd 回答",
      "等 rd 回答",
    ]);
    // 替 rd 从别的房间转来的：发起方记成 Agent，在等的是 rd
    const forwarded = asked({
      requesterName: "rd-claude",
      requesterType: "agent",
      onBehalfOf: { id: "00000000-0000-4000-8000-000000000001", name: "rd" },
    });
    expect(say(forwarded, { username: "guozhijian" })[0]).toBe("在等 rd 回答");
    expect(say(forwarded, { username: "rd" })[0]).toBe("在等你回答");
    // 委派下去的子任务停下来问人：问的是发起整件事的人
    const subtask = asked({
      requesterName: "rd-claude",
      requesterType: "agent",
      parentInvocationId: "p",
      onBehalfOf: { id: "00000000-0000-4000-8000-000000000001", name: "rd" },
    });
    expect(say(subtask, { username: "Bob" })[0]).toBe("在等 rd 回答");
  });

  it("没有人发起的 Agent 对话：说不出在等谁，写「在等人回答」", () => {
    const agentsOnly = asked({ requesterName: "rd-claude", requesterType: "agent" });
    expect(say(agentsOnly, { username: "guozhijian" })).toEqual([
      "在等人回答",
      "rd-claude5 在等人回答",
      "等人回答",
    ]);
  });
});

describe("concernsMe", () => {
  it("我发起的、或我是房主时被拦下的才提醒", () => {
    const me = { username: "RD", participantIds: new Set(["p-rd"]) };
    expect(concernsMe(call("1", "failed", { requesterId: "p-rd" }), me)).toBe(true);
    expect(concernsMe(call("1", "failed", { requesterId: "p-other" }), me)).toBe(false);
    // 旧数据没有 requesterId：按名字
    expect(concernsMe(call("1", "failed"), { username: "rd" })).toBe(true);
    expect(concernsMe(call("1", "failed", { requesterName: "ddd" }), { username: "rd" })).toBe(
      false,
    );
    // Agent 之间委派的不打扰人
    expect(
      concernsMe(call("1", "failed", { requesterType: "agent", requesterName: "rd" }), me),
    ).toBe(false);
    const guestCall = call("1", "blocked", { requesterName: "ddd" });
    expect(concernsMe(guestCall, { username: "rd" })).toBe(false);
    expect(concernsMe(guestCall, { username: "rd", isOwner: true })).toBe(true);
    const ownerApproval = { ...guestCall, blockReason: "guest_approval" } as const;
    expect(concernsMe(ownerApproval, { username: "ddd" })).toBe(false);
    expect(concernsMe(ownerApproval, { username: "rd", isOwner: true })).toBe(true);
  });

  it("按服务端的 onBehalfOf 算：转过去的活提醒房主，访客自己发起的只提醒访客", () => {
    const rd = { username: "rd", participantIds: new Set(["p-rd"]) };
    const relayed = (status: Invocation["status"], extra: Partial<Invocation> = {}) =>
      call("1", status, {
        requesterType: "agent",
        requesterName: "rd-claude",
        requesterId: "p-agent",
        onBehalfOf: { id: "p-rd", name: "rd" },
        ...extra,
      });
    // 替 rd 转到别的房间的活：发起方是 Agent，但等回答、做完、失败都提醒 rd
    for (const status of ["waiting_human", "completed", "failed"] as const)
      expect(concernsMe(relayed(status), rd)).toBe(true);
    expect(concernsMe(relayed("waiting_human"), { username: "rd" })).toBe(true);
    expect(concernsMe(relayed("waiting_human"), { username: "ddd" })).toBe(false);
    // 访客 ddd 自己发起的：只提醒 ddd
    const guest = call("1", "waiting_human", {
      requesterName: "ddd",
      requesterId: "p-ddd",
      onBehalfOf: { id: "p-ddd", name: "ddd" },
    });
    expect(concernsMe(guest, { username: "ddd" })).toBe(true);
    expect(concernsMe(guest, rd)).toBe(false);
    expect(concernsMe(guest, { ...rd, isOwner: true })).toBe(false);
  });

  it("子任务等人决定时提醒房主，普通失败和不能继续的超时仍交给委派方", () => {
    const owner = { username: "rd", isOwner: true };
    const child = {
      requesterName: "planner",
      requesterType: "agent",
      parentInvocationId: "upstream",
      onBehalfOf: { id: "p-alice", name: "Alice" },
    } as const;
    const interrupted = call("1", "timed_out", {
      ...child,
      detailText: { key: "bridge.crashedMidTurn" },
    });
    expect(concernsMe(interrupted, owner)).toBe(true);
    expect(concernsMe({ ...interrupted, onBehalfOf: undefined }, owner)).toBe(true);
    expect(concernsMe(interrupted, { username: "Alice" })).toBe(false);
    expect(concernsMe(interrupted, { username: "Bob" })).toBe(false);
    expect(concernsMe(call("1", "failed", child), owner)).toBe(false);
    expect(concernsMe(call("1", "timed_out", child), owner)).toBe(false);
    expect(concernsMe(call("1", "completed", child), owner, "unseen")).toBe(false);
  });

  it("委派下去的子任务只在问人时提醒发起人，完成、失败交给委派它的 Agent，被拦下的给房主", () => {
    const rd = { username: "rd" };
    const delegated = (status: Invocation["status"], extra: Partial<Invocation> = {}) =>
      call("1", status, {
        requesterType: "agent",
        requesterName: "rd-claude",
        parentInvocationId: "upstream",
        onBehalfOf: { id: "p-rd", name: "rd" },
        ...extra,
      });
    expect(concernsMe(delegated("waiting_human"), rd)).toBe(true);
    expect(concernsMe(delegated("blocked"), rd)).toBe(false);
    expect(concernsMe(delegated("blocked"), { ...rd, isOwner: true })).toBe(true);
    expect(concernsMe(delegated("completed"), rd, "unseen")).toBe(false);
    expect(concernsMe(delegated("failed"), rd)).toBe(false);
    expect(concernsMe(delegated("running"), rd)).toBe(false);
    // 没有人发起的 Agent 对话：不提醒任何人
    expect(concernsMe(delegated("waiting_human", { onBehalfOf: undefined }), rd)).toBe(false);
  });

  it("停下来等人的：等你回答、放行、决定；失败、结果未知、完成不算", () => {
    expect(["question", "approval", "decide"].every((kind) => waitsForHuman(kind as never))).toBe(
      true,
    );
    expect(
      ["failed", "unknown", "unseen", undefined].some((kind) => waitsForHuman(kind as never)),
    ).toBe(false);
  });
});

describe("collectAttention / nextAttention / attentionByRoom", () => {
  const items = collectAttention(
    [
      call("u", "timed_out", { updatedAt: "2026-11-06T00:00:01.000Z" }),
      call("q2", "waiting_human", { updatedAt: "2026-11-06T00:00:05.000Z", roomId: "z" }),
      call("q1", "waiting_human", { updatedAt: "2026-11-06T00:00:02.000Z" }),
      call("r", "running"),
    ],
    [call("d", "completed", { finishedAt: "2026-11-06T00:00:00.000Z", roomId: "z" })],
  );

  it("按紧急程度、再按等待时间排序，不含进行中的", () => {
    expect(items.map((item) => item.invocation.id)).toEqual(["q1", "q2", "u", "d"]);
    expect(items.map((item) => item.kind)).toEqual(["question", "question", "unknown", "unseen"]);
  });

  it("下一个：取当前之后的一条，到尾回到第一条", () => {
    expect(nextAttention(items)?.invocation.id).toBe("q1");
    expect(nextAttention(items, "q2")?.invocation.id).toBe("u");
    expect(nextAttention(items, "d")?.invocation.id).toBe("q1");
    expect(nextAttention([], "d")).toBeUndefined();
  });

  it("按房间汇总条数和最急的一类", () => {
    const byRoom = attentionByRoom(items);
    expect(byRoom.get("build")).toEqual({ count: 2, top: "question" });
    expect(byRoom.get("z")).toEqual({ count: 2, top: "question" });
  });

  it("置顶需要处理的房间，组内保持原顺序", () => {
    const rooms = [{ id: "a" }, { id: "z" }, { id: "b" }, { id: "build" }];
    expect(pinAttentionRooms(rooms, attentionByRoom(items)).map((room) => room.id)).toEqual([
      "z",
      "build",
      "a",
      "b",
    ]);
  });
});

describe("retryConsequence", () => {
  const text = (key: string, params?: Record<string, unknown>) => ({
    detailText: { key, ...(params ? { params } : {}) },
  });
  it.each([
    ["failed", text("bridge.transientFailed"), "还没开始执行，重试安全"],
    ["failed", text("bridge.worktreeBusy"), "还没开始执行，重试安全"],
    ["timed_out", text("invocation.unacknowledged"), "还没开始执行，继续安全"],
    ["timed_out", text("bridge.uncertain"), "可能已执行过一部分，继续会先核对已做的，不从头重做"],
    [
      "timed_out",
      text("bridge.crashedIrreversible"),
      "可能已执行过一部分，继续会先核对已做的，不从头重做",
    ],
    ["failed", text("bridge.upstreamFailed"), "可能已执行过一部分，继续会先核对已做的，不从头重做"],
    [
      "failed",
      text("bridge.worktreeCheckBeforeContinue"),
      "可能已执行过一部分，重试会重新执行；先核对已做的再点",
    ],
    [
      "failed",
      text("bridge.sessionInvalid", { why: { key: "bridge.sessionExecuted" } }),
      "已执行过工具，重试会开新会话从头做；先核对已做的再点",
    ],
    [
      "failed",
      text("bridge.sessionInvalid", { why: { key: "bridge.sessionRetried" } }),
      "还没开始执行，重试安全",
    ],
    ["failed", text("bridge.unsafe"), "已拒绝，没有往下执行；原因不解决，重试还会被拒"],
    [
      "failed",
      text("bridge.modelFailed"),
      "还没执行完；用原模型重试还会失败，换个模型重试只对这一次生效",
    ],
    ["failed", text("bridge.failedRepeatedly"), "原因不明，重试会从头执行这一轮"],
    // 旧版 Bridge 只有中文说明
    ["failed", {}, "原因不明，重试会从头执行这一轮"],
    // 没有「重试 / 继续」可点的不说
    ["timed_out", text("bridge.alreadyEnded"), undefined],
    ["completed", text("bridge.unsafe"), undefined],
    ["failed", { ...text("bridge.unsafe"), resolution: { kind: "dismissed" } }, undefined],
  ] as Array<[Invocation["status"], Partial<Invocation>, string | undefined]>)(
    "%s %j → %s",
    (status, extra, expected) => {
      expect(retryConsequence(call("x", status, extra))).toBe(expected);
    },
  );
});
