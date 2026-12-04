// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Schedule } from "@superhive/protocol";
import { SchedulesDialog } from "./schedules";

afterEach(cleanup);

const NOW = Date.now();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const base = {
  id: "00000000-0000-4000-8000-0000000001a0",
  roomId: "build",
  agentId: "00000000-0000-4000-8000-000000000002",
  agentName: "helper",
  requesterId: "00000000-0000-4000-8000-000000000003",
  requesterName: "rd",
  originMessageId: "00000000-0000-4000-8000-000000000004",
  originSeq: 1,
  task: "看一下构建",
  runAt: at(11),
  timeZone: "Asia/Shanghai",
  status: "scheduled",
  createdAt: at(-60),
  updatedAt: at(-60),
} satisfies Schedule;

const schedule = (id: string, patch: Partial<Schedule> = {}): Schedule => ({
  ...base,
  id: `00000000-0000-4000-8000-0000000001${id}`,
  ...patch,
});

/** 暂停中的每小时周期：原定 20 分钟前，结束时间还有 5 小时，恢复后会排到下一个整点 */
const pausedSeries = (id: string, patch: Partial<Schedule> = {}) =>
  schedule(id, {
    task: "巡检 MR 评论",
    status: "paused",
    detail: "rd 暂停了",
    runAt: at(-20),
    updatedAt: at(-3),
    everyMinutes: 60,
    until: at(5 * 60),
    seriesId: "00000000-0000-4000-8000-0000000002e1",
    occurrence: 7,
    ...patch,
  });
/** 暂停中、原定时间已经过了的一次性：恢复不了 */
const pausedPast = (id: string, patch: Partial<Schedule> = {}) =>
  schedule(id, {
    task: "提醒 rd 看发版清单",
    status: "paused",
    detail: "rd 暂停了",
    runAt: at(-600),
    updatedAt: at(-30),
    ...patch,
  });

function setup(
  schedules: Schedule[],
  handlers: Partial<{
    onCancel: (schedule: Schedule) => Promise<void>;
    onPause: (schedule: Schedule) => Promise<void>;
    onResume: (schedule: Schedule) => Promise<void>;
  }> = {},
) {
  const onCancel = vi.fn(handlers.onCancel ?? (async () => undefined));
  const onPause = vi.fn(handlers.onPause ?? (async () => undefined));
  const onResume = vi.fn(handlers.onResume ?? (async () => undefined));
  render(
    <SchedulesDialog
      schedules={new Map(schedules.map((item) => [item.id, item]))}
      invocations={new Map()}
      isAgentOnline={() => true}
      roomName={() => "build"}
      currentRoomId="build"
      onCancel={onCancel}
      onPause={onPause}
      onResume={onResume}
      onJump={() => undefined}
      onOpenRoom={() => undefined}
      onClose={() => undefined}
    />,
  );
  return { onCancel, onPause, onResume };
}

const disabled = (name: string) =>
  (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;

describe("SchedulesDialog · 暂停与恢复", () => {
  it("pauses a waiting one without asking; a paused one sits in its own group and can be resumed or ended", async () => {
    const waiting = schedule("a1", { task: "巡检 MR 评论" });
    const paused = pausedSeries("b1");
    const { onPause, onResume, onCancel } = setup([waiting, paused]);

    // 待执行的那条：有「暂停」，不用确认
    const pending = screen.getByRole("list", { name: "待执行" });
    expect(within(pending).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(within(pending).getByRole("button", { name: "暂停定时任务：巡检 MR 评论" }));
    expect(onPause).toHaveBeenCalledWith(waiting);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(within(pending).queryByRole("button", { name: /^恢复/ })).toBeNull();

    // 暂停的单独一组：左栏写恢复后会排到的时间（下一个整点）和原定时间，不再重复写「已暂停」
    const pausedList = screen.getByRole("list", { name: "已暂停" });
    const row = within(pausedList).getByRole("listitem");
    expect(within(row).getByText(/^恢复后 /)).toBeTruthy();
    expect(within(row).getByRole("time").textContent).toMatch(/^原定 /);
    expect(within(pausedList).queryByText("已暂停")).toBeNull();
    expect(within(row).getByText(/^每 1 小时 · 到 /)).toBeTruthy();
    expect(within(row).queryByRole("button", { name: /^暂停/ })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "恢复定时任务：巡检 MR 评论" }));
    expect(onResume).toHaveBeenCalledWith(paused);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // 操作期间这一行的按钮转圈、不能再点；做完恢复可点
    expect(disabled("恢复定时任务：巡检 MR 评论")).toBe(true);
    await waitFor(() => expect(disabled("恢复定时任务：巡检 MR 评论")).toBe(false));

    // 结束一条暂停的周期：收不回，仍要确认
    fireEvent.click(within(row).getByRole("button", { name: "取消定时任务：巡检 MR 评论" }));
    const confirm = await screen.findByRole("alertdialog", { name: "结束周期「巡检 MR 评论」？" });
    fireEvent.click(within(confirm).getByRole("button", { name: "结束周期" }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith(paused));
  });

  it("gives no resume to a paused one whose original time has passed, and still lets it be cancelled", async () => {
    const past = pausedPast("b1");
    const { onResume, onCancel } = setup([past]);
    const row = within(screen.getByRole("list", { name: "已暂停" })).getByRole("listitem");
    expect(within(row).getByText("原定时间已过")).toBeTruthy();
    expect(within(row).getByRole("time").textContent).toMatch(/^原定 /);
    expect(within(row).queryByRole("button", { name: /^恢复/ })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "取消定时任务：提醒 rd 看发版清单" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "取消定时任务「提醒 rd 看发版清单」？",
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "取消任务" }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith(past));
    expect(onResume).not.toHaveBeenCalled();
  });

  it("pauses and resumes every run of one task together, skipping the ones that can't be resumed", async () => {
    const first = schedule("a1", { runAt: at(11) });
    const second = schedule("a2", { runAt: at(12) });
    const third = schedule("b1", { status: "paused", runAt: at(13), updatedAt: at(-1) });
    const fourth = schedule("b2", { status: "paused", runAt: at(-5), updatedAt: at(-1) });
    const { onPause, onResume } = setup([first, second, third, fourth]);

    fireEvent.click(screen.getByRole("button", { name: "暂停定时任务：看一下构建" }));
    expect(onPause.mock.calls.map(([item]) => item.id)).toEqual([first.id, second.id]);
    // 这一组里原定时间已过的那一条不给恢复：只恢复能恢复的，行上代表的是能恢复的那条
    fireEvent.click(screen.getByRole("button", { name: "恢复定时任务：看一下构建" }));
    expect(onResume.mock.calls.map(([item]) => item.id)).toEqual([third.id]);
    const pausedList = screen.getByRole("list", { name: "已暂停" });
    expect(within(pausedList).getByText(/^恢复后 /)).toBeTruthy();
    fireEvent.click(within(pausedList).getByRole("button", { name: "看一下构建" }));
    const occurrences = within(pausedList).getByRole("list", { name: "排好的时间" });
    expect(within(occurrences).getAllByText("原定时间已过")).toHaveLength(1);
    expect(within(occurrences).getAllByText("可恢复")).toHaveLength(1);
  });

  it("shows why the server refused and keeps the row paused", async () => {
    const paused = pausedSeries("b1");
    setup([paused], {
      onResume: async () => {
        throw new Error("结束时间已经过了，这个周期不能再恢复");
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复定时任务：巡检 MR 评论" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "无法恢复定时任务：结束时间已经过了，这个周期不能再恢复",
    );
    expect(screen.getByRole("list", { name: "已暂停" })).toBeTruthy();
  });
});
