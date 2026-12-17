// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAIN_TOUR,
  TOUR_MIN_AUTO_STEPS,
  TOUR_RETRY_MS,
  TOUR_START_DELAY_MS,
  TOUR_STORAGE_PREFIX,
  clearTourGroups,
  mainTourSteps,
  markTourSeenLocally,
  shownItems,
  stepTitle,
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

/**
 * jsdom 不排版：带 data-shown 的元素（和它里面的）给一个在窗口里的大小，data-hidden 的（和它里面的）是 0；
 * data-rect="左,上,宽,高" 给自己的位置（量一组按钮合起来的框时用）
 */
function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const own = (this as HTMLElement).dataset?.rect?.split(",").map(Number);
    const shown = !this.closest("[data-hidden]") && this.closest("[data-shown]");
    const [left = 10, top = 10, width = 200, height = 40] = own ?? [];
    const rect = shown ? { left, top, width, height } : { left: 0, top: 0, width: 0, height: 0 };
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

/**
 * 主界面导览圈的那几处：默认都看得见；hidden 里的不给大小（侧栏收起、访客没有的入口、浏览器里没有终端）。
 * 编号：composer、artifacts、workspace、terminal、members、add-agent、bring-agent、im、connectors、runtimes、replay
 */
function mountMainUi(hidden: string[] = []) {
  const shown = (id: string) => (hidden.includes(id) ? " data-hidden" : " data-shown");
  document.body.innerHTML = `
    <aside class="rooms-panel">
      <div class="sidebar-tools">
        <button data-entry="im"${shown("im")} data-rect="10,700,32,32">连接 IM</button>
        <button data-entry="connectors"${shown("connectors")} data-rect="44,700,32,32">连接器</button>
      </div>
    </aside>
    <header class="chat-header">
      <button class="artifacts-toggle"${shown("artifacts")} data-rect="600,10,60,28">产物</button>
      <button class="workspace-toggle"${shown("workspace")} data-rect="662,10,60,28">代码</button>
      <button class="terminal-toggle"${shown("terminal")} data-rect="724,10,60,28">终端</button>
    </header>
    <div class="composer-box"${shown("composer")}></div>
    <aside class="members-panel"${shown("members")}>
      <div class="side-tabs"></div>
      <button class="sidebar-agent-entry"${shown("add-agent")}>接入 Agent</button>
      <button data-entry="bring-agent"${shown("bring-agent")}>带入我的 Agent</button>
    </aside>
    <footer class="status-bar">
      <button class="status-runtimes"${shown("runtimes")}>MCP 3 · 技能 2</button>
      <button class="status-tour"${shown("replay")}>导览</button>
    </footer>
  `;
}

/** 访客看不到的：连接 IM、连接器、MCP · 技能、接入 Agent（有「带入我的 Agent」）；代码要房主允许才有 */
const GUEST_HIDDEN = ["im", "connectors", "runtimes", "add-agent", "terminal"];
/** 房主看不到「带入我的 Agent」 */
const OWNER_HIDDEN = ["bring-agent"];

const ids = (steps: readonly TourStep[]) => steps.map((step) => step.id);
const stepById = (id: string) => {
  const step = visibleSteps(mainTourSteps()).find((item) => item.id === id);
  if (!step) throw new Error(`没有 ${id} 这一步`);
  return step;
};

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
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: [MAIN_TOUR], storage })).toBe(
      false,
    );
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: undefined, storage })).toBe(
      true,
    );
    // 别的导览看过不算；只看过第一版主界面导览（main，讲的是房间列表、设置那几步）的也要再出一次
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: ["invite"], storage })).toBe(
      true,
    );
    expect(MAIN_TOUR).not.toBe("main");
    expect(tourPending({ tour: MAIN_TOUR, role: "owner", serverSeen: ["main"], storage })).toBe(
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
    expect(tourPending({ tour: MAIN_TOUR, role: "guest", serverSeen: [MAIN_TOUR], storage })).toBe(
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

  it("主界面六步按屏幕位置排：输入框、顶栏、成员、侧栏的连接 IM 和连接器、MCP 与技能、重看", () => {
    mountMainUi(OWNER_HIDDEN);
    const steps = visibleSteps(mainTourSteps());
    expect(ids(steps)).toEqual(["composer", "header", "members", "connect", "runtimes", "replay"]);
    expect(steps.map(stepTitle)).toEqual([
      "在输入框里 @ Agent 派活",
      "顶栏：产物 · 代码 · 终端",
      "成员和「接入 Agent」",
      "侧栏：连接 IM · 连接器",
      "MCP 与技能",
      "随时重看",
    ]);
    // 合成一步的那几处，每个按钮各一句
    expect(shownItems(stepById("header")).map((item) => item.label)).toEqual([
      "产物",
      "代码",
      "终端",
    ]);
    expect(shownItems(stepById("connect")).map((item) => item.label)).toEqual([
      "连接 IM",
      "连接器",
    ]);
    expect(shownItems(stepById("members")).map((item) => item.label)).toEqual(["接入 Agent"]);
    for (const step of steps) {
      expect(step.description.length).toBeGreaterThan(0);
      for (const item of shownItems(step)) expect(item.text.length).toBeGreaterThan(0);
    }
  });

  it("一组按钮圈成一块：盖住看得见的那几个，一个都没有时这一步跳过，结束时收掉", () => {
    mountMainUi(OWNER_HIDDEN);
    const header = stepById("header").target();
    expect(header?.classList.contains("hive-tour-group")).toBe(true);
    // 从产物的左边到终端的右边
    const rect = header!.getBoundingClientRect();
    expect([rect.left, rect.top, rect.width, rect.height]).toEqual([600, 10, 184, 28]);
    // 再取一次还是同一块，不会越堆越多
    stepById("header").target();
    expect(document.querySelectorAll(".hive-tour-group")).toHaveLength(2);

    // 中途终端那个按钮收起来了：框跟着缩到代码为止
    document.querySelector(".terminal-toggle")?.setAttribute("data-hidden", "");
    expect(header!.getBoundingClientRect().width).toBe(122);

    clearTourGroups();
    expect(document.querySelector(".hive-tour-group")).toBeNull();

    // 侧栏收起了：连接 IM、连接器都圈不到，这一步不在里面，也不留占位
    mountMainUi([...OWNER_HIDDEN, "im", "connectors"]);
    expect(ids(visibleSteps(mainTourSteps()))).not.toContain("connect");
    expect(document.querySelector('[data-tour-group="connect"]')).toBeNull();
  });

  it("终端不在（浏览器里打开）：第二步只圈、只讲产物和代码", () => {
    mountMainUi([...OWNER_HIDDEN, "terminal"]);
    const header = stepById("header");
    expect(stepTitle(header)).toBe("顶栏：产物 · 代码");
    expect(shownItems(header).map((item) => item.id)).toEqual(["artifacts", "workspace"]);
    expect(header.target()?.getBoundingClientRect().width).toBe(122);
  });

  it("访客：没有连接 IM、连接器、MCP 与技能那几步；成员那步讲「带入我的 Agent」", () => {
    mountMainUi(GUEST_HIDDEN);
    expect(ids(visibleSteps(mainTourSteps()))).toEqual(["composer", "header", "members", "replay"]);
    expect(stepTitle(stepById("members"))).toBe("成员和「带入我的 Agent」");
    // 房主没允许看文件：顶栏只剩产物
    mountMainUi([...GUEST_HIDDEN, "workspace"]);
    expect(stepTitle(stepById("header"))).toBe("顶栏：产物");
    expect(shownItems(stepById("header")).map((item) => item.id)).toEqual(["artifacts"]);
  });

  it("停靠着文件预览：右侧栏在，但没有成员和进展，那一步不在里面", () => {
    mountMainUi(OWNER_HIDDEN);
    document.querySelector(".side-tabs")?.remove();
    expect(ids(visibleSteps(mainTourSteps()))).not.toContain("members");
  });
});

describe("useMainTour", () => {
  it("房主：到时候自动出一次；看完记在这台设备和 Hive 上，之后不再自动出", async () => {
    mountMainUi(OWNER_HIDDEN);
    const { runs, fetchMock, hook, rerender } = setup();
    expect(hook.result.current.upcoming).toBe(true);
    await advance(TOUR_START_DELAY_MS - 1);
    expect(runs).toHaveLength(0);
    await advance(1);
    expect(runs).toHaveLength(1);
    expect(hook.result.current.active).toBe(true);
    expect(hook.result.current.upcoming).toBe(false);
    expect(ids(runs[0]?.steps ?? [])).toEqual([
      "composer",
      "header",
      "members",
      "connect",
      "runtimes",
      "replay",
    ]);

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

  it("跳过也算看过；访客跳过连接 IM、连接器、MCP 与技能，只记在这台设备上，不发请求", async () => {
    mountMainUi(GUEST_HIDDEN);
    const { runs, fetchMock } = setup({
      role: "guest",
      token: "guest-token",
      serverSeen: undefined,
    });
    await advance(TOUR_START_DELAY_MS);
    // 剩四步，够自动出的门槛
    expect(ids(runs[0]?.steps ?? [])).toEqual(["composer", "header", "members", "replay"]);
    expect(TOUR_MIN_AUTO_STEPS).toBeLessThanOrEqual(4);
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
    const { runs, hook } = setup({ serverSeen: [MAIN_TOUR] });
    expect(hook.result.current.upcoming).toBe(false);
    await advance(TOUR_START_DELAY_MS * 3);
    expect(runs).toHaveLength(0);
  });

  it("看过第一版（Hive 上和这台设备上记的都是 main）：内容换了，再自动出一次", async () => {
    mountMainUi();
    localStorage.setItem(`${TOUR_STORAGE_PREFIX}main`, "done");
    const { runs, hook } = setup({ serverSeen: ["main"] });
    expect(hook.result.current.upcoming).toBe(true);
    await advance(TOUR_START_DELAY_MS);
    expect(runs).toHaveLength(1);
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

  it("圈得到的不到三步（访客、成员栏收起、状态栏藏了）不自动出，也不记成看过，「已更新」卡片不再等它", async () => {
    mountMainUi([...GUEST_HIDDEN, "members", "replay"]);
    expect(ids(visibleSteps(mainTourSteps()))).toEqual(["composer", "header"]);
    expect(visibleSteps(mainTourSteps()).length).toBeLessThan(TOUR_MIN_AUTO_STEPS);
    const { runs, hook } = setup({ role: "guest", token: "guest-token", serverSeen: undefined });
    await advance(TOUR_START_DELAY_MS);
    expect(runs).toHaveLength(0);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(hook.result.current.upcoming).toBe(false);
    // 量的时候放的占位层也收掉了
    expect(document.querySelector(".hive-tour-group")).toBeNull();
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
    const { runs, hook } = setup({ serverSeen: [MAIN_TOUR] });
    await advance(TOUR_START_DELAY_MS * 2);
    expect(runs).toHaveLength(0);

    act(() => hook.result.current.start());
    await advance(0);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.steps[0]?.id).toBe("composer");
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
