// @vitest-environment jsdom

import type { RoomSummary, WhiteboardEntry, WhiteboardSlot } from "@superhive/protocol";
import { act, cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OVERVIEW_MILESTONE_BATCH,
  ProgressOverviewPanel,
  overviewCounts,
  overviewEntries,
  overviewSections,
  splitSummary,
} from "./progress-overview";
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
    unblocks: [],
    createdAt: at,
    updatedAt: at,
    ...extra,
  } as WhiteboardEntry;
}

const asMap = (list: WhiteboardEntry[]) => new Map(list.map((item) => [item.id, item]));

type Status = "idle" | "loading" | "ready" | "error";

function panel(list: WhiteboardEntry[], extra: { initialRoomId?: string; status?: Status } = {}) {
  return (
    <ProgressOverviewPanel
      entries={asMap(list)}
      rooms={rooms}
      currentRoomId="build"
      initialRoomId={extra.initialRoomId}
      status={extra.status ?? "ready"}
      onOpen={handlers.onOpen}
      onRetry={handlers.onRetry}
      onClose={handlers.onClose}
    />
  );
}

const handlers = { onOpen: vi.fn(), onRetry: vi.fn(), onClose: vi.fn() };

function setup(list: WhiteboardEntry[], extra: { initialRoomId?: string; status?: Status } = {}) {
  handlers.onOpen = vi.fn();
  handlers.onRetry = vi.fn();
  handlers.onClose = vi.fn();
  const view = render(panel(list, extra));
  return { ...handlers, rerender: (next: WhiteboardEntry[]) => view.rerender(panel(next, extra)) };
}

/** 各列的名字和列头上的数：阻塞、进行中、已就绪、里程碑 */
const columns = () =>
  screen
    .getAllByRole("heading", { level: 3 })
    .filter((heading) => heading.classList.contains("overview-column-head"))
    .map((heading) => [
      heading.querySelector(".overview-column-label")?.textContent,
      heading.querySelector(".overview-column-count")?.textContent,
    ]);

const column = (name: RegExp) => screen.getByRole("region", { name });
const cards = (name: RegExp) =>
  [...column(name).querySelectorAll<HTMLButtonElement>(".overview-card")].map(
    (card) => card.querySelector(".overview-card-title")?.textContent,
  );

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

  it("按阻塞 → 进行中 → 已就绪 → 里程碑分列，每列不分房间、从新到旧", () => {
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
    expect(ready.entries.map((item) => item.summary)).toEqual([
      "build 新的",
      "design 的",
      "build 旧的",
    ]);
  });

  it("摘要的第一句和后面的细节分开", () => {
    expect(splitSummary("把登录页做完了。提交 abc，测试 12 个")).toEqual({
      head: "把登录页做完了。",
      rest: "提交 abc，测试 12 个",
    });
    expect(splitSummary("只有一句")).toEqual({ head: "只有一句", rest: "" });
    // MR 号前的 ! 不是句末
    expect(splitSummary("!2052 补完了，只剩 MR !2070 等合。!2070 把 34 张改成 33 张")).toEqual({
      head: "!2052 补完了，只剩 MR !2070 等合。",
      rest: "!2070 把 34 张改成 33 张",
    });
    expect(splitSummary("Done! Tests pass")).toEqual({ head: "Done!", rest: "Tests pass" });
    expect(splitSummary("第一行\n第二行")).toEqual({ head: "第一行", rest: "第二行" });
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

describe("进展大面板", () => {
  it("四列按白板顺序，列头带数；看全部房间时卡片写房间，筛一个房间后只剩它的、也不再写房间", async () => {
    const user = userEvent.setup();
    setup([
      entry("build", "blocked", "等 rd 拍板"),
      entry("design", "blocked", "等外部审批"),
      entry("design", "in_progress", "改配色"),
      entry("old", "ready", "归档房间里的"),
    ]);
    expect(screen.getByRole("dialog", { name: "进展" })).toBeTruthy();
    expect(columns()).toEqual([
      ["阻塞", "2"],
      ["进行中的工作", "1"],
      ["已就绪", "0"],
      ["里程碑", "0"],
    ]);
    // 从新到旧，不按房间分小组
    expect(cards(/阻塞/)).toEqual(["等外部审批", "等 rd 拍板"]);
    expect(
      [...column(/阻塞/).querySelectorAll(".overview-card-room")].map((tag) => tag.textContent),
    ).toEqual(["# design", "# build"]);
    // 空列只留一行字
    expect(within(column(/已就绪/)).getByText("没有做完待接手的成果")).toBeTruthy();
    expect(screen.queryByText("归档房间里的")).toBeNull();

    await user.click(screen.getByRole("button", { name: "房间：全部房间" }));
    await user.click(screen.getByRole("option", { name: /design/ }));
    expect(columns().map(([, count]) => count)).toEqual(["1", "1", "0", "0"]);
    expect(cards(/阻塞/)).toEqual(["等外部审批"]);
    expect(document.querySelector(".overview-card-room")).toBeNull();

    await user.click(screen.getByRole("button", { name: "只看当前房间" }));
    expect(cards(/阻塞/)).toEqual(["等 rd 拍板"]);

    await user.click(screen.getByRole("button", { name: "看全部房间" }));
    expect(columns().map(([, count]) => count)).toEqual(["2", "1", "0", "0"]);
  });

  it("从右侧栏打开时预选当前房间", () => {
    setup([entry("build", "ready", "build 的成果"), entry("design", "ready", "design 的成果")], {
      initialRoomId: "build",
    });
    expect(screen.getByRole("button", { name: "房间：build" })).toBeTruthy();
    expect(cards(/已就绪/)).toEqual(["build 的成果"]);
  });

  it("卡片只写第一句；点开详情栏看全文、分支、提交、能解除阻塞的，再跳到房间里登记它的那段", async () => {
    const user = userEvent.setup();
    const target = entry(
      "design",
      "in_progress",
      "改配色。分支在 /Users/rd/Coding/ai-hive-wt/rd-claude4-a-very-long-path\n第二行细节",
      {
        branch: "feat/rd-claude4-colors",
        commit: "5adcf397abcdef0123456789",
        unblocks: ["rd-claude", "release-061"],
        messageId: "00000000-0000-4000-8000-000000000009",
        messageSeq: 9,
      },
    );
    const plain = entry("build", "ready", "没记消息的成果");
    const { onOpen } = setup([target, plain]);
    const card = screen.getByRole("button", { name: /改配色/ });
    expect(card.textContent).not.toContain("第二行细节");
    expect(card.textContent).not.toContain("feat/rd-claude4-colors");
    expect(card.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("complementary", { name: "事项详情" })).toBeNull();

    await user.click(card);
    expect(card.getAttribute("aria-pressed")).toBe("true");
    const detail = screen.getByRole("complementary", { name: "事项详情" });
    expect(within(detail).getByRole("heading", { name: "改配色。" })).toBeTruthy();
    expect(detail.querySelector(".overview-detail-rest")?.textContent).toBe(
      "分支在 /Users/rd/Coding/ai-hive-wt/rd-claude4-a-very-long-path\n第二行细节",
    );
    const info = Object.fromEntries(
      [...detail.querySelectorAll("dt")].map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]),
    );
    expect(info).toMatchObject({
      房间: "# design",
      登记人: "rd-claude",
      分支: "feat/rd-claude4-colors",
      提交号: "5adcf397abcdef0123456789",
      解除阻塞: "rd-claude、release-061",
    });
    expect(detail.textContent).toContain(target.key);

    await user.click(within(detail).getByRole("button", { name: "跳到 # design 里的这段" }));
    expect(onOpen).toHaveBeenCalledWith(target);

    // 换一张：详情栏跟着换；没记消息的给「打开 # 房间的进展」
    await user.click(screen.getByRole("button", { name: /没记消息的成果/ }));
    expect(card.getAttribute("aria-pressed")).toBe("false");
    expect(
      within(screen.getByRole("complementary", { name: "事项详情" })).getByRole("button", {
        name: "打开 # build 的进展",
      }),
    ).toBeTruthy();
    // 再点一次选中的卡片收起详情栏
    await user.click(screen.getByRole("button", { name: /没记消息的成果/ }));
    expect(screen.queryByRole("complementary", { name: "事项详情" })).toBeNull();
  });

  it("Esc 先关详情栏、焦点回到那张卡片，再按一次才关面板；详情栏的 × 也一样", async () => {
    const user = userEvent.setup();
    const { onClose } = setup([entry("build", "in_progress", "做到一半")]);
    const card = screen.getByRole("button", { name: /做到一半/ });
    await user.click(card);
    act(() => screen.getByRole("button", { name: "关闭详情" }).focus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary", { name: "事项详情" })).toBeNull();
    expect(document.activeElement).toBe(card);
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();

    await user.click(card);
    await user.click(screen.getByRole("button", { name: "关闭详情" }));
    expect(screen.queryByRole("complementary", { name: "事项详情" })).toBeNull();
    expect(document.activeElement).toBe(card);
  });

  it("选中的事项被归档后详情栏收起；换了栏的照旧选着", async () => {
    const user = userEvent.setup();
    const doing = entry("build", "in_progress", "做到一半");
    const { rerender } = setup([doing]);
    await user.click(screen.getByRole("button", { name: /做到一半/ }));
    const done = { ...doing, slot: "ready" as const, updatedAt: "2026-12-03T06:00:00.000Z" };
    rerender([done]);
    expect(cards(/已就绪/)).toEqual(["做到一半"]);
    expect(screen.getByRole("complementary", { name: "事项详情" }).textContent).toContain("已就绪");
    act(() => screen.getByRole("button", { name: "打开 # build 的进展" }).focus());
    rerender([{ ...done, archivedAt: "2026-12-03T07:00:00.000Z" }]);
    expect(screen.queryByRole("complementary", { name: "事项详情" })).toBeNull();
    // 焦点原来在详情栏里：放回面板，Esc 照样能关
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "进展" }));
    // 恢复回来也不会自己又打开详情栏
    rerender([done]);
    expect(screen.queryByRole("complementary", { name: "事项详情" })).toBeNull();
  });

  it("↑↓ 在一列里换卡片，←→ 换到相邻一列；详情栏开着时跟着换", async () => {
    const user = userEvent.setup();
    setup([
      entry("build", "in_progress", "进行中 2"),
      entry("build", "in_progress", "进行中 1"),
      entry("build", "ready", "成果 2"),
      entry("build", "ready", "成果 1"),
    ]);
    const first = screen.getByRole("button", { name: /进行中 1/ });
    await user.click(first);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /进行中 2/ }));
    expect(screen.getByRole("button", { name: /进行中 2/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    // 同一行：进行中第 2 张 → 已就绪第 2 张
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /成果 2/ }));
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /成果 1/ }));
    // 左边阻塞列是空的：← 跳过它停在进行中，再按也不动
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /进行中 1/ }));
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /进行中 1/ }));
  });

  it(`里程碑先列最近 ${OVERVIEW_MILESTONE_BATCH} 条，「显示更多」再加一批；有房间到 10 条时提示更早的去房间里看`, async () => {
    const user = userEvent.setup();
    const milestones = Array.from({ length: OVERVIEW_MILESTONE_BATCH + 5 }, (_, index) =>
      entry(index % 2 ? "build" : "design", "milestone", `里程碑 ${index + 1}`),
    );
    setup(milestones);
    const section = column(/里程碑/);
    expect(within(section).getAllByRole("listitem")).toHaveLength(OVERVIEW_MILESTONE_BATCH);
    // 最近的在前：最早的几条先不列
    expect(within(section).queryByText("里程碑 1")).toBeNull();
    expect(within(section).queryByText(/每个房间只列最近 10 条/)).toBeNull();
    await user.click(within(section).getByRole("button", { name: "显示更多（还有 5 条）" }));
    expect(within(section).getAllByRole("listitem")).toHaveLength(OVERVIEW_MILESTONE_BATCH + 5);
    expect(within(section).queryByRole("button", { name: /显示更多/ })).toBeNull();
    expect(within(section).getByText(/每个房间只列最近 10 条/)).toBeTruthy();
  });

  it("窄屏一次看一列：分段按钮写着各列的数，默认第一列有东西的", async () => {
    const user = userEvent.setup();
    setup([entry("build", "ready", "成果"), entry("build", "milestone", "合入了")]);
    const switcher = screen.getByRole("radiogroup", { name: "看哪一列" });
    expect(
      within(switcher)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["阻塞 0", "进行中 0", "已就绪 1", "里程碑 1"]);
    const active = () =>
      [...document.querySelectorAll<HTMLElement>(".overview-column")]
        .filter((section) => section.dataset.active === "true")
        .map((section) => section.getAttribute("aria-labelledby"));
    expect(active()).toEqual(["overview-column-ready"]);
    await user.click(within(switcher).getByRole("radio", { name: "里程碑 1" }));
    expect(active()).toEqual(["overview-column-milestone"]);
  });

  it("全都空时写白板还是空的；读取中、读取失败能重试", async () => {
    const user = userEvent.setup();
    const view = setup([], { status: "loading" });
    expect(screen.getByRole("status").textContent).toBe("正在读取各房间的进展…");
    cleanup();
    const failed = setup([], { status: "error" });
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "重试" }));
    expect(failed.onRetry).toHaveBeenCalledOnce();
    cleanup();
    setup([]);
    expect(screen.getByText("所有房间的白板都还是空的")).toBeTruthy();
    expect(view.onClose).not.toHaveBeenCalled();
  });
});
