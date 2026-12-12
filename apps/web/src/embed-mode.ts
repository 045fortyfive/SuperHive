/**
 * 这一页嵌在别人（房间里的访客）的 SuperHive 桌面端主窗口里：桌面端左侧栏是它自己的房间列表，
 * 别人的房间（就是这一页）摆在右边。桌面端打开时在地址上带 `?superhive-embed=<标题栏模式>`
 * （见 apps/desktop/src/remote-embed.ts），这一页看到它就：
 * - 不画自己的左侧房间列表（html 上 data-embedded，见 styles/embedded.css）；
 * - 顶栏按桌面端的标题栏让位、能拖动窗口（data-titlebar，和桌面端本机页面同一套 desktop-titlebar.css），
 *   让多少由桌面端发来（左侧栏收起、这一页顶到窗口最左边时才给红黄绿按钮让位）；
 * - 顶栏的「收起左侧栏」切的是桌面端的左侧栏（控制台告诉桌面端，见 announceSidebarToggle），按下的样子也跟它；
 * - 深浅色跟桌面端（不改这一页存着的主题设置）；
 * - 桌面端说它接着「带入我的 Agent」（bringAgent）时，点这个按钮不弹这一页自己的对话框，
 *   告诉桌面端一声（announceBringAgent），由它弹一个面板选本机 Agent 带进来。
 * 页面里自己换地址（去掉了查询参数）也还算嵌着：记在 sessionStorage 里，只管这一个页面。
 * 这一页没有 preload，桌面端发来的只有几个数，经 window.__superhiveHost 和 `superhive:host` 事件。
 */
import { useEffect, useState } from "react";
import "./styles/embedded.css";

export const EMBED_PARAM = "superhive-embed";
const STORAGE_KEY = "superhive.embedded";

export type EmbedMode = "mac" | "overlay" | "native";
const MODES: readonly EmbedMode[] = ["mac", "overlay", "native"];

/** 桌面端发来的：左右让多少（CSS 像素）、它的左侧栏收没收、深浅色、接不接「带入我的 Agent」 */
export type EmbedHost = {
  insetLeft: number;
  insetRight: number;
  roomsCollapsed: boolean;
  theme: "dark" | "light";
  bringAgent: boolean;
};

function isMode(value: unknown): value is EmbedMode {
  return typeof value === "string" && (MODES as readonly string[]).includes(value);
}

/** 这一页是不是嵌在别人的桌面端主窗口里，是的话标题栏是哪种（浏览器里、本机页面上都是 undefined） */
export function readEmbedMode(
  location: Pick<Location, "search"> = window.location,
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = safeSessionStorage(),
): EmbedMode | undefined {
  const fromUrl = new URLSearchParams(location.search).get(EMBED_PARAM);
  if (isMode(fromUrl)) {
    try {
      storage?.setItem(STORAGE_KEY, fromUrl);
    } catch {
      // 存不上：只是页面自己去掉查询参数以后不再算嵌着
    }
    return fromUrl;
  }
  try {
    const stored = storage?.getItem(STORAGE_KEY);
    return isMode(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
}

function safeSessionStorage(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** 桌面端发来的数再核一遍形状 */
export function parseEmbedHost(value: unknown): EmbedHost | undefined {
  if (!value || typeof value !== "object") return undefined;
  const host = value as Record<string, unknown>;
  const inset = (input: unknown) =>
    typeof input === "number" && Number.isFinite(input) && input >= 0 && input <= 400
      ? Math.round(input)
      : undefined;
  const insetLeft = inset(host.insetLeft);
  const insetRight = inset(host.insetRight);
  if (insetLeft === undefined || insetRight === undefined) return undefined;
  if (typeof host.roomsCollapsed !== "boolean") return undefined;
  if (host.theme !== "dark" && host.theme !== "light") return undefined;
  return {
    insetLeft,
    insetRight,
    roomsCollapsed: host.roomsCollapsed,
    theme: host.theme,
    // 老版本桌面端不发这一项：照旧弹这一页自己的对话框
    bringAgent: host.bringAgent === true,
  };
}

let mode: EmbedMode | undefined | null = null;

/** 嵌着的话是哪种标题栏；页面载入时读一次 */
export function embedMode(): EmbedMode | undefined {
  if (mode === null) {
    // 有 preload 的是桌面端自己的本机页面：地址上带了参数也不算嵌着
    mode =
      typeof window === "undefined" ||
      (window as { superhiveDesktop?: unknown }).superhiveDesktop !== undefined
        ? undefined
        : readEmbedMode();
  }
  return mode;
}

/** 单测用：换一种情况重新读 */
export function resetEmbedModeForTest(next?: EmbedMode): void {
  mode = next ?? null;
}

/**
 * 尽早在 html 上打标记（页面第一次画之前），免得先按带侧栏的样子排一遍再跳；
 * native 标题栏（系统自己的标题栏）不用让位也不用拖动区域，只标 data-embedded
 */
export function applyEmbedMarks(root: HTMLElement = document.documentElement): void {
  const current = embedMode();
  if (!current) return;
  root.dataset.embedded = "";
  if (current === "native") return;
  root.dataset.titlebar = current;
  // 让多少等桌面端发来；在那之前不按整窗的默认（78px、138px）让，这一页通常不顶到窗口左边
  root.style.setProperty("--titlebar-inset-left", "0px");
  root.style.setProperty("--titlebar-inset-right", "0px");
}

/** 桌面端发来的让位数据：页面起来前发的在 window.__superhiveHost 里，之后的听事件 */
export function useEmbedHost(): EmbedHost | undefined {
  const embedded = Boolean(embedMode());
  const [host, setHost] = useState<EmbedHost | undefined>(() =>
    embedded
      ? parseEmbedHost((window as { __superhiveHost?: unknown }).__superhiveHost)
      : undefined,
  );
  useEffect(() => {
    if (!embedded) return;
    const onHost = (event: Event) => {
      const next = parseEmbedHost((event as CustomEvent<unknown>).detail);
      if (next) setHost(next);
    };
    window.addEventListener("superhive:host", onHost);
    // 页面挂上监听之前刚好发来的
    const early = parseEmbedHost((window as { __superhiveHost?: unknown }).__superhiveHost);
    if (early) setHost(early);
    return () => window.removeEventListener("superhive:host", onHost);
  }, [embedded]);
  useEffect(() => {
    if (!host) return;
    const root = document.documentElement;
    root.style.setProperty("--titlebar-inset-left", `${host.insetLeft}px`);
    root.style.setProperty("--titlebar-inset-right", `${host.insetRight}px`);
  }, [host]);
  return host;
}
