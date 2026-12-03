// @vitest-environment jsdom

import type { RoomSummary, WhiteboardEntry, WhiteboardSlot } from "@superhive/protocol";
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityPanel } from "./activity";
import {
  OVERVIEW_MILESTONE_PREVIEW,
  overviewCounts,
  overviewEntries,
  overviewSections,
  splitSummary,
} from "./activity-progress";
import { applyWhiteboardChange, useWhiteboardOverview } from "./use-whiteboard-overview";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rooms = [
  { id: "build", name: "build" },
  { id: "design", name: "design" },
  { id: "old", name: "old", archivedAt: "2026-11-01T00:00:00.000Z" },
] as RoomSummary[];

let clock = 0;
function entry(
  roomId: string,
  slot: WhiteboardSlot,
  summary: string,
  extra: Partial<WhiteboardEntry> = {},
): WhiteboardEntry {
  clock += 1;
  const at = new Date(Date.UTC(2026, 11, 3, 0, 0, clock)).toISOString();
  return {
    id: `${roomId}-${clock}`,
    roomId,
    key: `k-${clock}`,
    slot,
    summary,
    authorId: "rd-claude",
    authorName: "rd-claude",
    createdAt: at,
    updatedAt: at,
    ...extra,
  } as WhiteboardEntry;
}

const asMap = (list: WhiteboardEntry[]) => new Map(list.map((item) => [item.id, item]));

function setup(list: WhiteboardEntry[], initialRoomId?: string) {
  const onOpenWhiteboardEntry = vi.fn();
  const onClose = vi.fn();
  render(
    <ActivityPanel
      view="progress"
      rooms={rooms}
      currentRoomId="build"
      mentions={[]}
      readSeqs={{}}
      invocations={[]}
      invocationMessages={new Map()}
      isAgentOnline={() => true}
      participants={[]}
      search={async () => ({ messages: [], hasMore: false })}
      onOpenMessage={() => undefined}
      onMarkMentionsRead={() => undefined}
      whiteboard={{ entries: asMap(list), status: "ready", refresh: async () => undefined }}
      {...(initialRoomId ? { initialRoomId } : {})}
      onOpenWhiteboardEntry={onOpenWhiteboardEntry}
      onClose={onClose}
    />,
  );
  return { onOpenWhiteboardEntry, onClose };
}

/** 各组标题上的数：阻塞、进行中、已就绪、里程碑 */
const slotCounts = () =>
  screen
    .getAllByRole("heading", { level: 3 })
    .map((heading) => heading.querySelector(".overview-slot-count")?.textContent);

describe("所有房间的进展 · 数据", () => {
  it("只算没归档房间里的当前事项；指定房间时只看这个（归档的房间也能看）", () => {
    const list = [
      entry("build", "blocked", "等人拍板"),
      entry("design", "in_progress", "做到一半"),
      entry("build", "ready", "归档了", { archivedAt: "2026-12-03T01:00:00.000Z" }),
      entry("build", "ready", "任务目录", { key: "worktree:abc" }),
      entry("old", "in_progress", "归档房间里的"),
    ];
    expect(overviewEntries(list, rooms).map((item) => item.summary)).toEqual([
      "等人拍板",
      "做到一半",
    ]);
    expect(overviewEntries(list, rooms, "old").map((item) => item.summary)).toEqual([
      "归档房间里的",
    ]);
    expect(overviewCounts(list, rooms)).toEqual({ blocked: 1, inProgress: 1 });
  });

  it("按阻塞 → 进行中 → 已就绪 → 里程碑分组，组里按房间分、最近有动静的房间在前", () => {
    const list = [
      entry("build", "ready", "build 旧的"),
      entry("design", "ready", "design 的"),
      entry("build", "ready", "build 新的"),
    ];
    const sections = overviewSections(list);
    expect(sections.map((section) => section.slot)).toEqual([
      "blocked",
      "in_progress",
      "ready",
      "milestone",
    ]);
    const ready = sections.find((section) => section.slot === "ready")!;
    expect(ready.rooms.map((group) => group.roomId)).toEqual(["build", "design"]);
    expect(ready.rooms[0]!.entries.map((item) => item.summary)).toEqual([
      "build 新的",
      "build 旧的",
    ]);
  });

  it("摘要的第一句和后面的细节分开", () => {
    expect(splitSummary("把登录页做完了。提交 abc，测试 12 个")).toEqual({
      head: "把登录页做完了。",
      rest: "提交 abc，测试 12 个",
    });
    expect(splitSummary("只有一句")).toEqual({ head: "只有一句", rest: "" });
  });

  it("推送合并：新的覆盖旧的、旧的不盖新的；归档、移除、任务目录登记拿掉", () => {
    const first = entry("build", "in_progress", "做到一半");
    let current = applyWhiteboardChange(new Map(), { entry: first });
    expect([...current.keys()]).toEqual([first.id]);
    const newer = { ...first, slot: "ready" as const, updatedAt: "2026-12-03T02:00:00.000Z" };
    current = applyWhiteboardChange(current, { entry: newer });
    expect(current.get(first.id)?.slot).toBe("ready");
    // 晚到的旧推送不覆盖
    expect(applyWhiteboardChange(current, { entry: first })).toBe(current);
    // 归档
    const archived = {
      ...newer,
      archivedAt: "2026-12-03T03:00:00.000Z",
      updatedAt: "2026-12-03T03:00:00.000Z",
    };
    expect(
      applyWhiteboardChange(current, {
        roomId: "build",
        entryId: first.id,
        archivedEntry: archived,
      }).size,
    ).toBe(0);
    // 直接移除
    expect(applyWhiteboardChange(current, { roomId: "build", entryId: first.id }).size).toBe(0);
    // 任务目录登记不进
    const directory = entry("build", "ready", "任务目录", { key: "worktree:abc" });
    expect(applyWhiteboardChange(current, { entry: directory })).toBe(current);
  });

  it("拉取途中到的推送在结果回来后补上，不被旧结果盖掉", async () => {
    const stale = entry("build", "in_progress", "拉取时还在做");
    let resolve: (value: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useWhiteboardOverview({ base: "", meta: {} as never, authToken: "token" }),
    );
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.refresh();
    });
    expect(result.current.status).toBe("loading");
    expect(fetchMock).toHaveBeenCalledWith("/api/whiteboard", {
      headers: { Authorization: "Bearer token" },
    });
    const done = { ...stale, slot: "ready" as const, updatedAt: "2026-12-03T05:00:00.000Z" };
    const fresh = entry("design", "blocked", "刚卡住");
    act(() => {
      result.current.onChange({ entry: done });
      result.current.onChange({ entry: fresh });
    });
    await act(async () => {
      resolve(new Response(JSON.stringify({ entries: [stale] }), { status: 200 }));
      await pending;
    });
    expect(result.current.status).toBe("ready");
    expect(result.current.entries.get(stale.id)?.slot).toBe("ready");
    expect(result.current.entries.get(fresh.id)?.summary).toBe("刚卡住");
    // 删掉的房间：它的事项一起拿掉
    act(() => result.current.onRoomDeleted("design"));
    expect([...result.current.entries.keys()]).toEqual([stale.id]);
  });
});

describe("所有房间的进展 · 面板", () => {
  it("全部房间：每条写明房间，组标题带数；筛一个房间后只剩这个房间的", async () => {
    const user = userEvent.setup();
    setup([
      entry("build", "blocked", "等 rd 拍板"),
      entry("design", "blocked", "等外部审批"),
      entry("design", "in_progress", "改配色"),
      entry("old", "ready", "归档房间里的"),
    ]);
    const dialog = screen.getByRole("dialog", { name: "进展" });
    expect(slotCounts()).toEqual(["2", "1", "0", "0"]);
    const blocked = within(dialog).getByRole("region", { name: /阻塞/ });
    // 按房间分小组，最近有动静的房间在前
    expect(
      within(blocked)
        .getAllByRole("group")
        .map((group) => group.querySelector(".overview-room-label")?.textContent),
    ).toEqual(["design", "build"]);
    expect(screen.queryByText("归档房间里的")).toBeNull();

    await user.click(screen.getByRole("button", { name: "房间：全部房间" }));
    await user.click(screen.getByRole("option", { name: /design/ }));
    expect(slotCounts()).toEqual(["1", "1", "0", "0"]);
    expect(screen.queryByText("等 rd 拍板")).toBeNull();
    expect(screen.getByText("等外部审批")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "只看当前房间" }));
    expect(slotCounts()).toEqual(["1", "0", "0", "0"]);
    expect(screen.getByText("等 rd 拍板")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "看全部房间" }));
    expect(slotCounts()).toEqual(["2", "1", "0", "0"]);
  });

  it("从右侧栏打开时预选当前房间", () => {
    setup(
      [entry("build", "ready", "build 的成果"), entry("design", "ready", "design 的成果")],
      "build",
    );
    expect(screen.getByRole("button", { name: "房间：build" })).toBeTruthy();
    expect(screen.getByText("build 的成果")).toBeTruthy();
    expect(screen.queryByText("design 的成果")).toBeNull();
  });

  it("点一条：交给 onOpenWhiteboardEntry 跳转，再关上面板", async () => {
    const user = userEvent.setup();
    const target = entry("design", "in_progress", "改配色。细节在消息里", {
      messageId: "m9",
      messageSeq: 9,
    });
    const { onOpenWhiteboardEntry, onClose } = setup([target]);
    await user.click(screen.getByRole("button", { name: /改配色/ }));
    expect(onOpenWhiteboardEntry).toHaveBeenCalledWith(target);
    expect(onClose).toHaveBeenCalled();
  });

  it("里程碑默认只列最近几条，能展开；房间里的多条收在「还有 N 条」里", async () => {
    const user = userEvent.setup();
    const milestones = Array.from({ length: 7 }, (_, index) =>
      entry(index % 2 ? "build" : "design", "milestone", `里程碑 ${index + 1}`),
    );
    const ready = Array.from({ length: 5 }, (_, index) =>
      entry("build", "ready", `成果 ${index + 1}`),
    );
    setup([...milestones, ...ready]);
    const milestoneSection = screen.getByRole("region", { name: /里程碑/ });
    expect(within(milestoneSection).getAllByRole("listitem")).toHaveLength(
      OVERVIEW_MILESTONE_PREVIEW,
    );
    // 最近的在前：最早的两条先不列
    expect(within(milestoneSection).queryByText("里程碑 1")).toBeNull();
    await user.click(within(milestoneSection).getByRole("button", { name: "显示全部 7 条" }));
    expect(within(milestoneSection).getAllByRole("listitem")).toHaveLength(7);
    await user.click(within(milestoneSection).getByRole("button", { name: "只看最近 5 条" }));
    expect(within(milestoneSection).getAllByRole("listitem")).toHaveLength(5);

    const readySection = screen.getByRole("region", { name: /已就绪/ });
    expect(within(readySection).getAllByRole("listitem")).toHaveLength(3);
    await user.click(within(readySection).getByRole("button", { name: "还有 2 条" }));
    expect(within(readySection).getAllByRole("listitem")).toHaveLength(5);
  });
});
