// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAIN_TOUR,
  TOUR_MIN_AUTO_STEPS,
  TOUR_RETRY_MS,
  TOUR_START_DELAY_MS,
  TOUR_STORAGE_PREFIX,
  mainTourSteps,
  markTourSeenLocally,
  tourPending,
  tourSeenLocally,
  useMainTour,
  visibleOnScreen,
  visibleSteps,
  type MainTourOptions,
  type TourEnd,
  type TourStep,
} from "./tour";

const BASE = "http://localhost:9999";
const KEY = TOUR_STORAGE_PREFIX + MAIN_TOUR;

/** jsdom 不排版：带 data-shown 的元素给一个在窗口里的大小，其余是 0（当作看不见） */
function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const shown = this.closest("[data-shown]");
    const rect = shown
      ? { left: 10, top: 10, width: 200, height: 40 }
      : { left: 0, top: 0, width: 0, height: 0 };
    return {
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => rect,
    } as DOMRect;
  });
}

/** 主界面导览圈的那几块：默认都看得见；hidden 里的不给大小（侧栏收起、访客没有的入口） */
function mountMainUi(hidden: string[] = []) {
  const shown = (id: string) => (hidden.includes(id) ? "" : " data-shown");
  document.body.innerHTML = `
    <aside class="rooms-panel">
      <button data-entry="join"${shown("join")}>加入别人的房间</button>
      <button data-entry="tasks"${shown("tasks")}>Agent 任务</button>
      <div class="room-scroll"${shown("rooms")}></div>
      <button class="sidebar-settings"${shown("settings")}>设置</button>
    </aside>
    <div class="composer-box"${shown("composer")}></div>
    <aside class="members-panel"${shown("members")}><div class="side-tabs"></div></aside>
  `;
}

type FakeRun = { steps: TourStep[]; end: (how: TourEnd) => void; stopped: boolean };

/** 换掉 driver.js：记下每次开始时给了哪几步，测试里手动结束 */
function fakeRunner() {
  const runs: FakeRun[] = [];
  const runner = vi.fn(
    async () => (steps: TourStep[], options: { onEnd: (end: TourEnd) => void }) => {
      const run: FakeRun = { steps, end: options.onEnd, stopped: false };
      runs.push(run);
      return () => {
        run.stopped = true;
      };
    },
  );
  return { runs, runner };
}

function setup(options: Partial<MainTourOptions> = {}) {
  const { runs, runner } = fakeRunner();
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ toursSeen: [MAIN_TOUR] })));
  vi.stubGlobal("fetch", fetchMock);
  const initial: MainTourOptions = {
    base: BASE,
    token: "owner-token",
    role: "owner",
    serverSeen: [],
    ready: true,
    reduceMotion: true,
    runner,
    ...options,
  };
  const hook = renderHook((props: MainTourOptions) => useMainTour(props), {
    initialProps: initial,
  });
  return {
    runs,
    runner,
    fetchMock,
    hook,
    rerender: (next: Partial<MainTourOptions>) => hook.rerender({ ...initial, ...next }),
  };
}

/** 等自动出的延时，再让 runner 的 Promise 落地 */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  stubLayout();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("tourPending：每人只自动出一次", () => {
  it("房主：Hive 上和这台设备上都没记过才出；老 Server 没有 toursSeen 时只看这台设备", () => {
    const storage = window.localStorage;
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: [], storage })).toBe(true);
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: ["main"], storage })).toBe(
      false,
    );
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: undefined, storage })).toBe(
      true,
    );
    // 别的导览看过不算
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: ["invite"], storage })).toBe(
      true,
    );
    markTourSeenLocally(storage, MAIN_TOUR);
    expect(storage.getItem(KEY)).toBe("done");
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: [], storage })).toBe(false);
  });

  it("访客只看这台设备；还不知道是谁（meta 没回来）时不出", () => {
    const storage = window.localStorage;
    expect(tourPending({ tour: MAIN_TOUR, role: undefined, serverSeen: [], storage })).toBe(false);
    // 访客拿不到 toursSeen，Hive 上记的是房主的
    expect(tourPending({ tour: MAIN_TOUR, role: "guest", serverSeen: ["main"], storage })).toBe(
      true,
    );
    markTourSeenLocally(storage, MAIN_TOUR);
    expect(tourPending({ tour: MAIN_TOUR, role: "guest", serverSeen: undefined, storage })).toBe(
      false,
    );
  });

  it("存储读不了当作看过，不在每次打开时都出", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(tourSeenLocally(broken, MAIN_TOUR)).toBe(true);
    expect(() => markTourSeenLocally(broken, MAIN_TOUR)).not.toThrow();
  });
});

describe("visibleOnScreen / visibleSteps：圈不到的那一步跳过", () => {
  it("没大小、不在页面上、大半在窗口外的都不算", () => {
    mountMainUi(["members"]);
    expect(visibleOnScreen(document.querySelector(".composer-box"))).toBe(true);
    expect(visibleOnScreen(document.querySelector(".members-panel"))).toBe(false);
    expect(visibleOnScreen(null)).toBe(false);
    const detached = document.createElement("div");
    detached.dataset.shown = "";
    expect(visibleOnScreen(detached)).toBe(false);

    vi.mocked(Element.prototype.getBoundingClientRect).mockReturnValueOnce({
      left: window.innerWidth - 20,
      top: 10,
      width: 200,
      height: 40,
      right: window.innerWidth + 180,
      bottom: 50,
    } as DOMRect);
    expect(visibleOnScreen(document.querySelector(".composer-box"))).toBe(false);
  });

  it("主界面六步按顺序；收起的侧栏、访客没有的入口那几步不在里面", () => {
    mountMainUi();
    expect(visibleSteps(mainTourSteps()).map((step) => step.id)).toEqual([
      "rooms",
      "composer",
      "members",
      "tasks",
      "join",
      "settings",
    ]);
    mountMainUi(["members", "join"]);
    expect(visibleSteps(mainTourSteps()).map((step) => step.id)).toEqual([
      "rooms",
      "composer",
      "tasks",
      "settings",
    ]);
    // 停靠着文件预览：右侧栏在，但没有成员和进展
    mountMainUi();
    document.querySelector(".side-tabs")?.remove();
    expect(visibleSteps(mainTourSteps()).map((step) => step.id)).not.toContain("members");
  });
});

describe("useMainTour", () => {
  it("房主：到时候自动出一次；看完记在这台设备和 Hive 上，之后不再自动出", async () => {
    mountMainUi();
    const { runs, fetchMock, hook, rerender } = setup();
    expect(hook.result.current.upcoming).toBe(true);
    await advance(TOUR_START_DELAY_MS - 1);
    expect(runs).toHaveLength(0);
    await advance(1);
    expect(runs).toHaveLength(1);
    expect(hook.result.current.active).toBe(true);
    expect(hook.result.current.upcoming).toBe(false);
    expect(runs[0]?.steps.map((step) => step.id)).toHaveLength(6);

    act(() => runs[0]?.end("done"));
    expect(hook.result.current.active).toBe(false);
    expect(localStorage.getItem(KEY)).toBe("done");
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE}/api/tours`,
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ Authorization: "Bearer owner-token" }),
        body: JSON.stringify({ tour: MAIN_TOUR }),
      }),
    );

    // /api/meta 还没刷新（toursSeen 还是空的）也不再出
    rerender({ serverSeen: [] });
    await advance(TOUR_START_DELAY_MS * 3);
    expect(runs).toHaveLength(1);
  });

  it("跳过也算看过；访客只记在这台设备上，不发请求", async () => {
    mountMainUi(["join"]);
    const { runs, fetchMock } = setup({
      role: "guest",
      token: "guest-token",
      serverSeen: undefined,
    });
    await advance(TOUR_START_DELAY_MS);
    expect(runs[0]?.steps.map((step) => step.id)).not.toContain("join");
    act(() => runs[0]?.end("skipped"));
    expect(localStorage.getItem(KEY)).toBe("done");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("首次清单还在（ready=false）时不出，清单关掉以后再出", async () => {
    mountMainUi();
    const { runs, rerender } = setup({ ready: false });
    await advance(TOUR_START_DELAY_MS * 3);
    expect(runs).toHaveLength(0);
    rerender({ ready: true });
    await advance(TOUR_START_DELAY_MS);
    expect(runs).toHaveLength(1);
  });

  it("等的这一会儿里别的标签页看过了：到点不出", async () => {
    mountMainUi();
    const { runs, hook } = setup();
    await advance(TOUR_START_DELAY_MS / 2);
    markTourSeenLocally(localStorage, MAIN_TOUR);
    await advance(TOUR_START_DELAY_MS);
    expect(runs).toHaveLength(0);
    expect(hook.result.current.upcoming).toBe(false);
  });

  it("Hive 上记过（在别的设备上看过）就不自动出", async () => {
    mountMainUi();
    const { runs, hook } = setup({ serverSeen: ["main"] });
    expect(hook.result.current.upcoming).toBe(false);
    await advance(TOUR_START_DELAY_MS * 3);
    expect(runs).toHaveLength(0);
  });

  it("有别的弹窗开着就先等着，关掉以后再出", async () => {
    mountMainUi();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    const { runs } = setup();
    await advance(TOUR_START_DELAY_MS + TOUR_RETRY_MS * 2);
    expect(runs).toHaveLength(0);
    dialog.remove();
    await advance(TOUR_RETRY_MS);
    expect(runs).toHaveLength(1);
  });

  it("圈得到的不到三步（侧栏都收起来了）不自动出，也不记成看过，「已更新」卡片不再等它", async () => {
    mountMainUi(["rooms", "members", "tasks", "join", "settings"]);
    expect(visibleSteps(mainTourSteps()).length).toBeLessThan(TOUR_MIN_AUTO_STEPS);
    const { runs, hook } = setup();
    await advance(TOUR_START_DELAY_MS);
    expect(runs).toHaveLength(0);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(hook.result.current.upcoming).toBe(false);
  });

  it("手机布局（≤720px）不自动出、也不记成看过", async () => {
    mountMainUi();
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({ matches: query === "(max-width: 720px)", media: query })),
    );
    const { runs, hook } = setup();
    expect(hook.result.current.upcoming).toBe(false);
    await advance(TOUR_START_DELAY_MS * 3);
    expect(runs).toHaveLength(0);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("「导览」重看：看过了也从第一步开始，只带圈得到的几步", async () => {
    mountMainUi(["members"]);
    markTourSeenLocally(localStorage, MAIN_TOUR);
    const { runs, hook } = setup({ serverSeen: ["main"] });
    await advance(TOUR_START_DELAY_MS * 2);
    expect(runs).toHaveLength(0);

    act(() => hook.result.current.start());
    await advance(0);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.steps[0]?.id).toBe("rooms");
    expect(runs[0]?.steps.map((step) => step.id)).not.toContain("members");
    expect(hook.result.current.active).toBe(true);

    // 正在看时再点一次：收起这次、从头再来
    act(() => hook.result.current.start());
    await advance(0);
    expect(runs[0]?.stopped).toBe(true);
    expect(runs).toHaveLength(2);
    act(() => runs[1]?.end("done"));
    expect(hook.result.current.active).toBe(false);
  });

  it("driver.js 没加载成：这次不出，不卡在「正在看」", async () => {
    mountMainUi();
    const runner = vi.fn(async () => {
      throw new Error("chunk failed");
    });
    vi.stubGlobal("fetch", vi.fn());
    const hook = renderHook(() =>
      useMainTour({
        base: BASE,
        token: "owner-token",
        role: "owner",
        serverSeen: [],
        ready: true,
        reduceMotion: true,
        runner,
      }),
    );
    await advance(TOUR_START_DELAY_MS);
    expect(runner).toHaveBeenCalled();
    expect(hook.result.current.active).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("离开页面时收起，不算看过", async () => {
    mountMainUi();
    const { runs, hook } = setup();
    await advance(TOUR_START_DELAY_MS);
    hook.unmount();
    expect(runs[0]?.stopped).toBe(true);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
