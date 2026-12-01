import { describe, expect, it } from "vitest";
import type { Schedule } from "@superhive/protocol";
import type { Invocation } from "@superhive/protocol";
import {
  formatRepeat,
  groupByTask,
  scheduleTitle,
  groupSchedules,
  scheduleNeedsAttention,
  pendingSchedules,
  scheduleRoomTabs,
} from "./schedules";

const base = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "general",
  agentId: "00000000-0000-4000-8000-000000000002",
  agentName: "helper",
  requesterId: "00000000-0000-4000-8000-000000000003",
  requesterName: "rd",
  originMessageId: "00000000-0000-4000-8000-000000000004",
  originSeq: 1,
  task: "看一下构建",
  runAt: "2026-11-10T11:05:00.000Z",
  timeZone: "Asia/Shanghai",
  status: "scheduled",
  createdAt: "2026-11-10T11:00:00.000Z",
  updatedAt: "2026-11-10T11:00:00.000Z",
} satisfies Schedule;

describe("formatRepeat", () => {
  it("describes a recurring schedule and leaves one-off ones alone", () => {
    expect(formatRepeat(base)).toBeUndefined();
    const label = formatRepeat({
      ...base,
      everyMinutes: 5,
      until: "2026-11-10T12:00:00.000Z",
      occurrence: 3,
    });
    expect(label).toContain("每 5 分钟");
    expect(label).toContain("第 3 次");
    expect(label).toContain("20:00");
    expect(formatRepeat({ ...base, everyMinutes: 120, until: base.runAt })).toContain("每 2 小时");
  });
});

const at = (id: string, patch: Partial<Schedule>): Schedule => ({
  ...base,
  id: `00000000-0000-4000-8000-0000000001${id}`,
  ...patch,
});

describe("groupSchedules", () => {
  it("puts pending ones first by next run, then ended ones newest first, across rooms", () => {
    const list = [
      at("01", { roomId: "a", runAt: "2026-11-10T12:00:00.000Z" }),
      at("02", { roomId: "b", runAt: "2026-11-10T11:30:00.000Z", status: "firing" }),
      at("03", { roomId: "a", runAt: "2026-11-09T10:00:00.000Z", status: "fired" }),
      at("04", { roomId: "b", runAt: "2026-11-10T10:00:00.000Z", status: "missed" }),
    ];
    const { pending, history } = groupSchedules(list);
    expect(pending.map((item) => item.id.slice(-2))).toEqual(["02", "01"]);
    expect(history.map((item) => item.id.slice(-2))).toEqual(["04", "03"]);
  });
});

describe("pendingSchedules", () => {
  it("counts a series once, keeping the next run that can still be cancelled", () => {
    const series = "00000000-0000-4000-8000-0000000002f1";
    const list = [
      // 到点时下一次已登记好：正在发出的第 3 次和待执行的第 4 次并存
      at("11", {
        seriesId: series,
        occurrence: 3,
        status: "firing",
        runAt: "2026-11-10T11:00:00.000Z",
      }),
      at("12", { seriesId: series, occurrence: 4, runAt: "2026-11-10T11:30:00.000Z" }),
      at("13", {
        seriesId: series,
        occurrence: 2,
        status: "fired",
        runAt: "2026-11-10T10:30:00.000Z",
      }),
      at("14", { runAt: "2026-11-10T11:10:00.000Z" }),
    ];
    expect(pendingSchedules(list).map((item) => item.id.slice(-2))).toEqual(["14", "12"]);
    expect(groupSchedules(list).pending).toHaveLength(2);
  });
});

describe("scheduleRoomTabs", () => {
  it("lists only rooms with pending schedules, current room first, then by name", () => {
    const names: Record<string, string> = { a: "zeta", b: "alpha", c: "beta", d: "delta" };
    const tabs = scheduleRoomTabs(
      [
        at("01", { roomId: "a" }),
        at("02", { roomId: "b", status: "cancelled" }),
        at("03", { roomId: "c" }),
        at("04", { roomId: "c", status: "fired" }),
        at("05", { roomId: "c", status: "firing" }),
        at("06", { roomId: "d" }),
      ],
      (id) => names[id]!,
      "a",
    );
    expect(tabs).toEqual([
      { id: "a", name: "zeta", pending: 1 },
      { id: "c", name: "beta", pending: 2 },
      { id: "d", name: "delta", pending: 1 },
    ]);
  });
});

describe("scheduleNeedsAttention", () => {
  const invocation = (patch: Partial<Invocation>) =>
    ({ id: "i", status: "completed", replyMessageId: "m", ...patch }) as Invocation;
  it("flags ended runs that didn't finish normally, never pending ones", () => {
    expect(scheduleNeedsAttention(at("01", {}), undefined)).toBe(false);
    expect(scheduleNeedsAttention(at("02", { status: "missed" }), undefined)).toBe(true);
    expect(scheduleNeedsAttention(at("03", { status: "failed" }), undefined)).toBe(true);
    expect(scheduleNeedsAttention(at("04", { status: "cancelled" }), undefined)).toBe(false);
    const fired = at("05", { status: "fired", invocationId: "i" });
    expect(scheduleNeedsAttention(fired, invocation({}))).toBe(false);
    // 只回 NO_REPLY（完成、没有回复消息）：这轮没有新动态，算正常结束
    expect(scheduleNeedsAttention(fired, invocation({ replyMessageId: undefined }))).toBe(false);
    expect(scheduleNeedsAttention(fired, invocation({ status: "failed" }))).toBe(true);
  });
});

describe("scheduleTitle", () => {
  it("picks a one-line title out of a long task description", () => {
    // 开头【…】里的那段
    expect(
      scheduleTitle(
        "【跟进高鹏 h3 话题】rd 12-01 10:35（#8597）要求：群里那个话题，高鹏有回复就跟进。做法：1. 读状态",
      ),
    ).toBe("跟进高鹏 h3 话题");
    // 没有【】：第一句，括号里的补充去掉
    expect(
      scheduleTitle(
        "跟踪 ZWork 机器人查语音输入失败用户的日志包/反馈（rd 11-26 #6358 要求：要追踪到拿到结果才结束）。0 点到 8 点之间不查",
      ),
    ).toBe("跟踪 ZWork 机器人查语音输入失败用户的日志包/反馈");
    expect(scheduleTitle("检查移动端仓库四个 MR 的流水线：!1765（248484）、!1766")).toBe(
      "检查移动端仓库四个 MR 的流水线",
    );
    // 没闭合的括号（被截断的长说明）从括号起都不要
    expect(scheduleTitle("巡检徐嘉鸿的 MR !4250（autoclaw/zwork 项目 3003；evaluate 支持")).toBe(
      "巡检徐嘉鸿的 MR !4250",
    );
    // 冒号前只是个类别的取后面；开头的 ⏰ 去掉
    expect(scheduleTitle("⏰ 定时任务（glm3 登记）：重试推送被网络阻断的两个提交。到点执行")).toBe(
      "重试推送被网络阻断的两个提交",
    );
    expect(scheduleTitle("看一下构建")).toBe("看一下构建");
  });
});

describe("groupByTask", () => {
  it("puts the per-day series of one task together and keeps order", () => {
    const patrol = "【巡检：私信 + MR 动态】每天拆成一个周期";
    const groups = groupByTask([
      at("01", { task: patrol, seriesId: "00000000-0000-4000-8000-0000000002a1" }),
      at("02", { task: "看一下构建" }),
      at("03", { task: patrol, seriesId: "00000000-0000-4000-8000-0000000002a2" }),
      // 同标题但别的房间、别的 Agent：不是同一件事
      at("04", { task: patrol, roomId: "frontend" }),
      at("05", { task: patrol, agentName: "other" }),
    ]);
    expect(
      groups.map((group) => [group.title, group.items.map((item) => item.id.slice(-2))]),
    ).toEqual([
      ["巡检：私信 + MR 动态", ["01", "03"]],
      ["看一下构建", ["02"]],
      ["巡检：私信 + MR 动态", ["04"]],
      ["巡检：私信 + MR 动态", ["05"]],
    ]);
  });
});
