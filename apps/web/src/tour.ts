/**
 * 界面导览：把主界面上的几个区域依次圈亮，旁边一段说明，「上一步 / 下一步 / 跳过导览」挨个带着看
 * （mac-book #1721、rd-mini #1729）。圈亮、定位、键盘（Esc 退出、← → 翻页）交给 driver.js，
 * 说明框的样子和按钮用我们自己的（tour-driver.ts、styles/tour.css）；driver.js 只在真要出导览时才加载。
 *
 * 什么时候自动出（每人只一次）：
 * - 首屏到了、第一次用的「N 步开始用 SuperHive」清单做完或关掉之后（清单还在时不出，两者不同时冒出来）；
 *   更新后的「已更新到 x」卡片等导览结束再出
 * - 房主看过的记在 Hive 上（/api/meta 的 toursSeen，PUT /api/tours），换设备、换浏览器不再出；
 *   这台设备上也记一份，老 Server 没有这一项时只按这台设备记。访客记在这台设备上
 * - 看完、点「跳过导览」、按 Esc、点空白处都算看过
 * - 手机布局（≤720px）不自动出、也不记成看过：两侧栏都是抽屉，圈不到；以后在宽一点的窗口里打开再出
 * - 有别的弹窗开着时先等它关掉；沙箱预览、嵌在别人桌面端里、右边放着别人的房间时都不出
 *
 * 状态栏最右侧的「导览」随时从第一步重看。圈的东西不在屏幕上（侧栏收起了、窗口窄、访客没有这个入口），
 * 那一步直接跳过，不会卡住。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { TourId } from "@superhive/protocol";
import { t } from "./i18n";

/**
 * 主界面那一段；以后复杂面板第一次打开时各带的几步各用一个编号。
 * 讲的内容大换过就换个编号，看过旧版的人再出一次：main 是第一版（房间列表、Agent 任务、设置那几步），
 * main-v2 换成了顶栏的产物 · 代码 · 终端、连接 IM、连接器、MCP 与技能这些不好找的（rd-mini #1771）
 */
export const MAIN_TOUR: TourId = "main-v2";
/** 这台设备上看过的导览：superhive.tour.<编号> = done */
export const TOUR_STORAGE_PREFIX = "superhive.tour.";
/** 手机布局：两侧栏都是抽屉，导览不自动出（和 styles/shell.css 的断点一致） */
export const TOUR_NARROW_QUERY = "(max-width: 720px)";
/** 能圈到的步数少于这个就不自动出（窗口太窄、侧栏都收起来了）：只剩一两步不像一段导览，等以后再出 */
export const TOUR_MIN_AUTO_STEPS = 3;
/** 首屏到了以后等一会儿再出：让侧栏、成员列表先排好，人也先看一眼界面 */
export const TOUR_START_DELAY_MS = 1200;
/** 有别的弹窗开着时，隔这么久再看一次 */
export const TOUR_RETRY_MS = 1500;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function tourSeenLocally(storage: StorageLike, tour: TourId): boolean {
  try {
    return storage.getItem(TOUR_STORAGE_PREFIX + tour) === "done";
  } catch {
    // 存储不可用：当作看过，不在每次打开时都出
    return true;
  }
}

export function markTourSeenLocally(storage: StorageLike, tour: TourId): void {
  try {
    storage.setItem(TOUR_STORAGE_PREFIX + tour, "done");
  } catch {
    // 存不了下次还会出，不影响使用
  }
}

/** 房主看过了：记到 Hive 上，换设备、换浏览器不再出。失败抛错，由调用方决定要不要紧 */
export async function markTourSeenOnServer(
  base: string,
  token: string,
  tour: TourId,
): Promise<void> {
  const response = await fetch(`${base}/api/tours`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ tour }),
  });
  if (!response.ok) throw new Error(t("请求失败 ({0})", { 0: response.status }));
}

/**
 * 这个人还没看过这一段：这台设备上没记过；房主还要 Hive 上也没记过。
 * role 还不知道（/api/meta 没回来）时先不出
 */
export function tourPending(options: {
  tour: TourId;
  role: "owner" | "guest" | undefined;
  /** 房主：/api/meta 的 toursSeen；老 Server 没有时是 undefined，只按这台设备记 */
  serverSeen: readonly string[] | undefined;
  storage: StorageLike;
}): boolean {
  const { tour, role, serverSeen, storage } = options;
  if (!role) return false;
  if (tourSeenLocally(storage, tour)) return false;
  return !(role === "owner" && serverSeen?.includes(tour));
}

/** 一组相邻的按钮合成一步讲时，每个按钮一句话（说明框里列成两栏：按钮名、这句话） */
export type TourItem = {
  id: string;
  /** 这个按钮；不在屏幕上（当前环境没有、窗口窄收进了「更多」）时不圈它、也不讲它 */
  target: () => Element | null;
  /** 按钮上的名字 */
  label: string;
  text: string;
};

export type TourStep = {
  id: string;
  /** 圈亮的元素；不在屏幕上时这一步跳过 */
  target: () => Element | null;
  /** 带 items 的可以按当前看得见的那几个按钮来写（「顶栏：产物 · 代码」少了终端就不写终端） */
  title: string | ((shown: TourItem[]) => string);
  description: string;
  /** 每个按钮各一句，只列看得见的（见 shownItems） */
  items?: TourItem[];
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
};

/**
 * 元素看得见：有大小、没被 display / visibility 藏起来、大半在窗口里。
 * 收起的侧栏（display: none）、窄窗口里关着的抽屉、滚到窗口外的都不算
 */
export function visibleOnScreen(element: Element | null | undefined): element is Element {
  if (!element?.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return false;
  const shownWidth = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
  const shownHeight = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
  if (shownWidth < Math.min(rect.width, window.innerWidth) / 2) return false;
  if (shownHeight < Math.min(rect.height, window.innerHeight) / 2) return false;
  const check = (element as Element & { checkVisibility?: (options?: object) => boolean })
    .checkVisibility;
  return check ? check.call(element, { visibilityProperty: true, opacityProperty: true }) : true;
}

/** 这一步里现在看得见的那几个按钮 */
export function shownItems(step: TourStep): TourItem[] {
  return (step.items ?? []).filter((item) => visibleOnScreen(item.target()));
}

/** 这一步现在的标题 */
export function stepTitle(step: TourStep): string {
  return typeof step.title === "function" ? step.title(shownItems(step)) : step.title;
}

/** 圈一组按钮用的占位层（见 groupTarget） */
const GROUP_CLASS = "hive-tour-group";

function rectOf(left: number, top: number, width: number, height: number): DOMRect {
  const rect = { left, top, width, height };
  return {
    ...rect,
    x: left,
    y: top,
    right: left + width,
    bottom: top + height,
    toJSON: () => rect,
  } as DOMRect;
}

/**
 * 圈一组相邻的按钮（顶栏的产物、代码、终端，侧栏的连接 IM、连接器）：driver.js 一步只圈一个元素，
 * 这几个按钮又没有只装着它们的外层，就在 body 上放一块透明、点不着的占位层，盖住看得见的那几个。
 * 它的 getBoundingClientRect 每次现算，窗口变了、中途收起了一个，driver.js 重新量时都跟得上；
 * 一个都看不见时返回 null，这一步跳过。导览结束时 clearTourGroups 收掉
 */
export function groupTarget(id: string, items: readonly TourItem[]): () => Element | null {
  const union = (): DOMRect | undefined => {
    const rects = items
      .map((item) => item.target())
      .filter(visibleOnScreen)
      .map((element) => element.getBoundingClientRect());
    if (!rects.length) return undefined;
    const left = Math.min(...rects.map((rect) => rect.left));
    const top = Math.min(...rects.map((rect) => rect.top));
    const right = Math.max(...rects.map((rect) => rect.right));
    const bottom = Math.max(...rects.map((rect) => rect.bottom));
    return rectOf(left, top, right - left, bottom - top);
  };
  return () => {
    const existing = document.querySelector<HTMLElement>(
      `.${GROUP_CLASS}[data-tour-group="${id}"]`,
    );
    if (!union()) {
      existing?.remove();
      return null;
    }
    let proxy = existing;
    if (!proxy) {
      proxy = document.createElement("div");
      proxy.className = GROUP_CLASS;
      proxy.dataset.tourGroup = id;
      proxy.setAttribute("aria-hidden", "true");
      // 只占个位置给 driver.js 量：不挡点击、不进读屏
      Object.assign(proxy.style, { position: "fixed", pointerEvents: "none", margin: "0" });
      const element = proxy;
      element.getBoundingClientRect = () => {
        const rect = union() ?? rectOf(0, 0, 0, 0);
        // 跟着挪过去：scrollIntoView、checkVisibility 看的是它真实的位置。值没变就不写，免得 driver.js 盯着 DOM 变化又重算一遍
        const next = {
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        };
        for (const [key, value] of Object.entries(next) as [keyof typeof next, string][])
          if (element.style[key] !== value) element.style[key] = value;
        return rect;
      };
      document.body.append(proxy);
    }
    proxy.getBoundingClientRect();
    return proxy;
  };
}

/** 导览结束（或这次没出）：收掉圈一组按钮用的占位层 */
export function clearTourGroups(): void {
  for (const proxy of document.querySelectorAll(`.${GROUP_CLASS}`)) proxy.remove();
}

/** 右侧栏：停靠着文件预览时没有成员和进展（只有那两个页签在时才算） */
function membersPanel(): Element | null {
  return document.querySelector(".members-panel .side-tabs")?.closest(".members-panel") ?? null;
}

/**
 * 主界面那一段（每次开始时现取，跟着当前界面语言）。讲的是不好找、又最有用的几处（rd-mini #1771），
 * 按屏幕上的位置排：输入框 → 顶栏 → 右边成员栏 → 侧栏「Agent 任务」下面那排小图标 → 状态栏，最后告诉人怎么重看
 */
export function mainTourSteps(): TourStep[] {
  const headerItems: TourItem[] = [
    {
      id: "artifacts",
      target: () => document.querySelector(".chat-header .artifacts-toggle"),
      label: t("产物"),
      text: t("房间里 Agent 交付的图片和文件都汇总在这，能按类型筛、按名字搜。"),
    },
    {
      id: "workspace",
      target: () => document.querySelector(".chat-header .workspace-toggle"),
      label: t("代码"),
      text: t("看工作区里的文件和还没提交的改动，review Agent 改了什么。"),
    },
    {
      // 只有桌面端有
      id: "terminal",
      target: () => document.querySelector(".chat-header .terminal-toggle"),
      label: t("终端"),
      text: t("在房间的工作目录里直接跑命令，快捷键 Ctrl+`。"),
    },
  ];
  const connectItems: TourItem[] = [
    {
      id: "im",
      target: () => document.querySelector('.rooms-panel [data-entry="im"]'),
      label: t("连接 IM"),
      text: t("扫码接上飞书或微信，不在电脑前也能用手机派活、收结果。"),
    },
    {
      id: "connectors",
      target: () => document.querySelector('.rooms-panel [data-entry="connectors"]'),
      label: t("连接器"),
      text: t("把邮箱等外部服务接进来，Agent 就能帮你查信、读信，代发要你批准。"),
    },
  ];
  const labels = (shown: TourItem[]) => shown.map((item) => item.label).join(" · ");
  return [
    {
      id: "composer",
      target: () => document.querySelector(".composer-box"),
      title: t("在输入框里 @ Agent 派活"),
      description: t(
        "输入 @ 选一个 Agent，把要做的事写清楚发出去，它就开始干活；不 @ 时交给房间的主 Agent。图片、文件可以直接拖进来。",
      ),
      side: "top",
      align: "center",
    },
    {
      id: "header",
      target: groupTarget("header", headerItems),
      title: (shown) => t("顶栏：{0}", { 0: labels(shown) }),
      description: t("Agent 说做完了，就到这里验收。"),
      items: headerItems,
      side: "bottom",
      align: "end",
    },
    {
      id: "members",
      target: membersPanel,
      title: (shown) => (shown[0] ? t("成员和「{0}」", { 0: shown[0].label }) : t("成员")),
      description: t(
        "看谁在线、谁在忙、这一轮跑了多久，点名字就能 @ 它；旁边的「进展」页签是白板和待办。",
      ),
      items: [
        {
          // 房主
          id: "add-agent",
          target: () => document.querySelector(".members-panel .sidebar-agent-entry"),
          label: t("接入 Agent"),
          text: t("把 Claude Code、Codex 等接进房间：本机直接启动，别的电脑复制命令去跑。"),
        },
        {
          // 访客
          id: "bring-agent",
          target: () => document.querySelector('.members-panel [data-entry="bring-agent"]'),
          label: t("带入我的 Agent"),
          text: t("把你自己电脑上的 Agent 带进这个房间一起干活，和你同时到期。"),
        },
      ],
      side: "left",
      align: "start",
    },
    {
      // 只给房主
      id: "connect",
      target: groupTarget("connect", connectItems),
      title: (shown) => t("侧栏：{0}", { 0: labels(shown) }),
      description: t("就是侧栏「Agent 任务」下面那排小图标里的两个，悬停能看到名字。"),
      items: connectItems,
      side: "right",
      align: "end",
    },
    {
      // 只给本机房主
      id: "runtimes",
      target: () => document.querySelector(".status-bar .status-runtimes"),
      title: t("MCP 与技能"),
      description: t(
        "这台电脑上各个 CLI 装了哪些 MCP 和技能，在一张表里看、一起管；「发现 / 安装」里挑精选 MCP、搜技能来装。",
      ),
      side: "top",
      align: "end",
    },
    {
      id: "replay",
      target: () => document.querySelector(".status-bar .status-tour"),
      title: t("随时重看"),
      description: t("导览就到这里。以后想再看一遍，点这个「导览」。"),
      side: "top",
      align: "end",
    },
  ];
}

/** 现在能圈到的那几步 */
export function visibleSteps(steps: readonly TourStep[]): TourStep[] {
  return steps.filter((step) => visibleOnScreen(step.target()));
}

/** 有别的弹窗、弹出面板开着：先不出，等它关掉 */
export function blockingOverlayOpen(): boolean {
  return Boolean(
    document.querySelector(
      'dialog[open], [aria-modal="true"], .app-popover, .status-popover, [role="menu"]',
    ),
  );
}

/** 怎么结束的：看完最后一步是 done；点「跳过导览」、Esc、点空白处是 skipped。两种都算看过 */
export type TourEnd = "done" | "skipped";

/** 跑一段导览（tour-driver.ts 里用 driver.js 实现，单测里换成假的）；返回停掉它的函数（停掉不算看过） */
export type TourRunner = (
  steps: TourStep[],
  options: { reduceMotion: boolean; onEnd: (end: TourEnd) => void },
) => () => void;

const loadRunner: () => Promise<TourRunner> = () =>
  import("./tour-driver").then((module) => module.runTour);

export type MainTourOptions = {
  base: string;
  /** 房主的令牌：看过时记到 Hive 上；访客不用 */
  token: string | undefined;
  role: "owner" | "guest" | undefined;
  /** 房主：/api/meta 的 toursSeen */
  serverSeen: readonly string[] | undefined;
  /** 可以自动出了：首屏到了、首次清单不在、不是沙箱 / 嵌入 / 别人的房间（见 App.tsx） */
  ready: boolean;
  reduceMotion: boolean;
  storage?: StorageLike;
  /** 单测里换掉 driver.js */
  runner?: () => Promise<TourRunner>;
};

/**
 * 主界面导览：到时候自动出一次，start() 从第一步重看（状态栏的「导览」）。
 * active：正在看；upcoming：还没看过、马上要自动出（「已更新到 x」卡片这时先让位）
 */
export function useMainTour(options: MainTourOptions) {
  const { base, token, role, serverSeen, ready, reduceMotion } = options;
  const storage = options.storage ?? localStorage;
  const runner = options.runner ?? loadRunner;
  const [active, setActive] = useState(false);
  // 这一页里已经看过（看完、跳过）：不等 /api/meta 再回来就不再算没看过
  const [seenHere, setSeenHere] = useState(false);
  const stopRef = useRef<(() => void) | undefined>(undefined);
  /** 这一页里自动出过了，或者这次不自动出（窗口窄、圈不到几步）：不再试 */
  const [autoSettled, setAutoSettled] = useState(false);
  const latest = useRef({ base, token, role, reduceMotion, storage, runner });
  latest.current = { base, token, role, reduceMotion, storage, runner };

  const pending = !seenHere && tourPending({ tour: MAIN_TOUR, role, serverSeen, storage });
  const narrow = typeof window !== "undefined" && window.matchMedia?.(TOUR_NARROW_QUERY).matches;

  const run = useCallback(async (steps: TourStep[]) => {
    const { runner: load } = latest.current;
    stopRef.current?.();
    setActive(true);
    let runTour: TourRunner;
    try {
      runTour = await load();
    } catch {
      // driver.js 没加载成（网断了、刚发了新版旧页面找不到 chunk）：这次不出，下次打开再说
      clearTourGroups();
      setActive(false);
      return;
    }
    stopRef.current = runTour(steps, {
      reduceMotion: latest.current.reduceMotion,
      onEnd: () => {
        stopRef.current = undefined;
        setActive(false);
        setSeenHere(true);
        const current = latest.current;
        markTourSeenLocally(current.storage, MAIN_TOUR);
        // 也记到 Hive 上：没记成不要紧（这台设备已经记了），只是换设备时还会再出一次
        if (current.role === "owner" && current.token)
          void markTourSeenOnServer(current.base, current.token, MAIN_TOUR).catch(() => undefined);
      },
    });
  }, []);

  // 自动出：条件都满足后等一会儿；有别的弹窗开着就隔一会儿再看
  useEffect(() => {
    if (!ready || !pending || narrow || autoSettled) return;
    let timer: number | undefined;
    const attempt = () => {
      // 等的这一会儿里别的标签页看过了（或者冒烟测试先记成看过了）：不出
      if (tourSeenLocally(latest.current.storage, MAIN_TOUR)) {
        setAutoSettled(true);
        return;
      }
      if (blockingOverlayOpen()) {
        timer = window.setTimeout(attempt, TOUR_RETRY_MS);
        return;
      }
      setAutoSettled(true);
      const steps = visibleSteps(mainTourSteps());
      if (steps.length < TOUR_MIN_AUTO_STEPS) {
        clearTourGroups();
        return;
      }
      void run(steps);
    };
    timer = window.setTimeout(attempt, TOUR_START_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [autoSettled, narrow, pending, ready, run]);

  // 离开这一页（换身份、关掉）时收起，不算看过
  useEffect(() => () => stopRef.current?.(), []);

  /** 从第一步重看（状态栏的「导览」）；一步都圈不到时什么也不做 */
  const start = useCallback(() => {
    const steps = visibleSteps(mainTourSteps());
    if (!steps.length) {
      clearTourGroups();
      return;
    }
    setAutoSettled(true);
    void run(steps);
  }, [run]);

  return {
    active,
    upcoming: ready && pending && !narrow && !autoSettled,
    start,
  };
}
