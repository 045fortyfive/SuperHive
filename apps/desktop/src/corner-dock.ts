/**
 * 主窗口右边放着别人的房间时，右下角那一列（任务提醒、更新的提示 / 进度卡片）盖在对方页面上面的一小块。
 *
 * 对方页面是原生的 WebContentsView（见 remote-embed.ts），永远盖在本机网页上面，本机页面画在右下角的东西会被它挡住。
 * 所以本机页面这时用 `window.open("about:blank", CORNER_DOCK_FRAME)` 开一个同源的空白页，把那一列的 DOM
 * 整个挪进去（React 照常渲染、照常响应点击，见 web 的 corner-dock.tsx）；主进程不开窗口，把这一页放进一个透明的
 * WebContentsView，摆在对方页面上面、只占那一列那么大，没有提示时藏起来。提示以外的地方还是对方页面，照常能点、能滚。
 *
 * - 本机页面把那一列在它自己页面里的位置（CSS 像素，已经留好阴影的边）报给主进程（parseDockRect），主进程照着摆；
 * - 只有右边正放着别人的房间、本机的弹窗菜单没盖住那块、没盖着加载画面时才显示（dockVisible）；
 * - 这一页不给 preload，也不认它发的 IPC：里面的内容都是本机页面自己放进去的。
 */
import type { Rect } from "./remote-embed.js";

/** 本机页面开这一页时用的窗口名：只有本机页面开、地址是 about:blank、名字是它时才放成这一块 */
export const CORNER_DOCK_FRAME = "superhive-corner-dock";

/** 位置、宽高的上限（CSS 像素）：再大的当成页面发错了 */
const MAX_PX = 100_000;

/** 本机页面 window.open 的是不是右下角那一块 */
export function isCornerDockOpen(details: { url: string; frameName: string }): boolean {
  return details.url === "about:blank" && details.frameName === CORNER_DOCK_FRAME;
}

function px(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_PX
    ? value
    : undefined;
}

/** 校验本机页面报的那一块的位置：字段不对就整份不要（undefined）；null 是「现在没有提示，不占位」 */
export function parseDockRect(input: unknown): Rect | null | undefined {
  if (input === null) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const x = px(value.x);
  const y = px(value.y);
  const width = px(value.width);
  const height = px(value.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined)
    return undefined;
  if (width < 0 || height < 0) return undefined;
  return { x, y, width, height };
}

/**
 * 那一块摆在哪（窗口内容区的坐标，DIP）：本机页面报的位置乘上它的缩放，超出内容区的部分裁掉
 * （窗口很矮、提示很多时上面那截看不到，和本机页面里一样）
 */
export function dockBounds(
  rect: Rect,
  zoom: number,
  content: { width: number; height: number },
): Rect {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const left = Math.max(0, Math.round(rect.x * scale));
  const top = Math.max(0, Math.round(rect.y * scale));
  const right = Math.min(content.width, Math.round((rect.x + rect.width) * scale));
  const bottom = Math.min(content.height, Math.round((rect.y + rect.height) * scale));
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

/** 那一块该不该显示：和对方页面同样的条件，再加上「有提示、摆得下」 */
export function dockVisible(input: {
  /** 主窗口右边正放着别人的房间 */
  remoteShown: boolean;
  /** 本机页面报过右边那块的位置，没被本机的弹窗、菜单盖住 */
  frameClear: boolean;
  /** 盖着加载画面 */
  splash: boolean;
  bounds: Rect | undefined;
}): boolean {
  return (
    input.remoteShown &&
    input.frameClear &&
    !input.splash &&
    input.bounds !== undefined &&
    input.bounds.width > 0 &&
    input.bounds.height > 0
  );
}
