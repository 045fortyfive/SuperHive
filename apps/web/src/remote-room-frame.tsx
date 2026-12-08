/**
 * 主窗口右边显示别人的房间时，本机页面在那里留的一块：桌面端把对方的页面（单独的 WebContentsView，
 * 没有 preload、拿不到本机能力）摆在这块上面。这一块本身是空的，只负责把位置报给桌面端：
 * - 位置、大小变了（窗口改大小、左侧栏拖宽收起、界面缩放）就报一次，一帧最多一次；
 * - 本机页面的弹窗、菜单、下拉、抽屉盖到这块上时报 obscured：原生的 view 永远盖在网页上面，不藏起来的话
 *   本机的弹窗会被它挡住，所以桌面端先把对方页面藏起来，弹窗关了再显示（藏起来时这里露出空的底色）。
 *   悬停提示、右下角的提醒不算（一闪而过的东西不该让对方页面跟着闪），被盖住的那一点看不到；
 * - 卸掉时报 null。
 * 本机页面从这里拿不到对方页面的任何内容。
 */
import { useEffect, useRef } from "react";
import type { DesktopRemoteApi, DesktopRemoteFrame } from "./desktop-bridge";
import { t } from "./i18n";
import "./styles/remote-room-frame.css";

/** 盖到这块上就要先把对方页面藏起来的本机弹层（提示、提醒不算） */
export const REMOTE_FRAME_OVERLAYS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  "dialog[open]",
  '[role="menu"]',
  '[role="listbox"]',
  ".panel-scrim",
  ".rooms-panel.mobile-open",
  ".app-dialog-layer",
  ".file-preview-backdrop",
  ".attachment-lightbox",
  ".sheet-panel",
].join(", ");

type Rect = { left: number; top: number; right: number; bottom: number };

function intersects(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function shown(element: Element): boolean {
  const check = (element as Element & { checkVisibility?: (options?: object) => boolean })
    .checkVisibility;
  if (typeof check !== "function") return true;
  return check.call(element, { checkVisibilityCSS: true, visibilityProperty: true });
}

/** 本机页面有没有弹层盖到这块上 */
export function frameObscured(frame: Element, root: ParentNode = document): boolean {
  const rect = frame.getBoundingClientRect();
  for (const element of root.querySelectorAll(REMOTE_FRAME_OVERLAYS)) {
    if (frame.contains(element)) continue;
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (intersects(box, rect) && shown(element)) return true;
  }
  return false;
}

/** 右上角给系统窗口按钮让的宽度（Windows / Linux 的 overlay；见 desktop-titlebar.css） */
function insetRight(): number {
  const value = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--titlebar-inset-right"),
  );
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function RemoteRoomFrame({
  remote,
  roomsCollapsed,
  label,
}: {
  remote: DesktopRemoteApi;
  /** 本机左侧栏收着：对方顶栏的「收起左侧栏」按钮显示成没按下 */
  roomsCollapsed: boolean;
  /** 读屏念的：这里显示的是谁的哪个房间 */
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const collapsedRef = useRef(roomsCollapsed);
  collapsedRef.current = roomsCollapsed;
  const scheduleRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const element = ref.current;
    const report = remote.frame;
    if (!element || !report) return;
    let frame = 0;
    let last = "";
    const send = () => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      const next: DesktopRemoteFrame = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        obscured: frameObscured(element),
        roomsCollapsed: collapsedRef.current,
        insetRight: insetRight(),
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      };
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      report(next);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(send);
    };
    scheduleRef.current = schedule;
    const resize = new ResizeObserver(schedule);
    resize.observe(element);
    resize.observe(document.documentElement);
    // 弹窗、菜单开关（加删节点、open / class / hidden 变了）和主题切换
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "class", "hidden", "data-theme"],
    });
    mutations.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-fullscreen"],
    });
    window.addEventListener("resize", schedule);
    // 第一次不等下一帧：桌面端早一点摆上
    send();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      scheduleRef.current = () => undefined;
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      report(null);
    };
  }, [remote]);

  // 左侧栏收起 / 展开：位置会跟着变，按钮按下的样子也要跟着变
  useEffect(() => scheduleRef.current(), [roomsCollapsed]);

  return <div ref={ref} className="remote-room-frame" role="region" aria-label={label} />;
}

/** 读屏念的那一块的名字 */
export function remoteFrameLabel(roomName: string | undefined, serverName: string): string {
  return roomName
    ? t("{0} 上的 # {1}", { 0: serverName, 1: roomName })
    : t("{0} 上的房间", { 0: serverName });
}
