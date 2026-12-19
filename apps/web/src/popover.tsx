import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { returnFocus } from "./focus-return";

const GAP = 6;
const EDGE = 8;

type Position = { left: number; top: number; maxHeight: number };

/** 右键或长按的落点，相对锚点左上角。滚动后落点随锚点移动，限制在滚动区内。 */
export type PopoverPoint = { x: number; y: number; boundary: Element | null };

/**
 * 锚点下面放得下就放下面，放不下且上面更宽就放上面；左边（align=start）或右边（align=end）对齐锚点，
 * 贴着窗口边收进来。两边都放不下时放空间大的那边，内容在气泡里滚
 */
export function placePopover(
  anchor: DOMRect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  align: "start" | "end",
): Position {
  const below = viewport.height - anchor.bottom - GAP - EDGE;
  const above = anchor.top - GAP - EDGE;
  const downward = size.height <= below || below >= above;
  // 触发按钮可能在按键和定位之间滚出窗口，菜单仍需完整留在视口内。
  const room = Math.max(0, Math.min(downward ? below : above, viewport.height - 2 * EDGE));
  const height = Math.min(size.height, room);
  const preferred = align === "start" ? anchor.left : anchor.right - size.width;
  const left = Math.max(EDGE, Math.min(preferred, viewport.width - size.width - EDGE));
  const top = downward ? anchor.bottom + GAP : anchor.top - GAP - height;
  return {
    left,
    top: Math.max(EDGE, Math.min(top, viewport.height - height - EDGE)),
    maxHeight: room,
  };
}

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * 点按钮弹出的小面板（「找不到对方？」、我这台的开关这类）：不占布局、不把外面的弹窗撑高。
 * 渲染到 body，fixed 定位跟着锚点走（滚动、缩放时重算）。打开时焦点进到面板里第一个能聚焦的东西
 * （里面有 autoFocus 的照它）；Esc 只关面板（不冒泡，外面的邀请面板不跟着关），焦点回到锚点；
 * 点外面关掉，焦点留在点的地方；从最后一项 Tab 出去、从第一项 Shift+Tab 出去也关掉，焦点回到锚点，
 * 不会跑到页面最外层
 */
export function Popover({
  anchorRef,
  point,
  onClose,
  label,
  align = "start",
  inline = false,
  className,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  point?: PopoverPoint | undefined;
  onClose: (outside?: PointerEvent) => void;
  /** 消息列表在 shadow root 内，留在原处渲染以保留键盘与无障碍关系，仍用 fixed 脱离布局。 */
  inline?: boolean;
  /** 读屏名称 */
  label: string;
  align?: "start" | "end";
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<Position>();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const update = () => {
      const anchor = anchorRef.current;
      const panel = ref.current;
      if (!anchor || !panel) return;
      // 量自然高度：先去掉上次算的最大高度
      const previous = panel.style.maxHeight;
      panel.style.maxHeight = "";
      const size = { width: panel.offsetWidth, height: panel.offsetHeight };
      panel.style.maxHeight = previous;
      const rect = anchor.getBoundingClientRect();
      const bounds = point?.boundary?.getBoundingClientRect();
      const origin = point
        ? new DOMRect(
            rect.left + Math.min(rect.width, Math.max(0, point.x)),
            Math.max(
              bounds?.top ?? 0,
              Math.min(bounds?.bottom ?? window.innerHeight, rect.bottom, rect.top + point.y),
            ),
            0,
            0,
          )
        : rect;
      setPosition(
        placePopover(origin, size, { width: window.innerWidth, height: window.innerHeight }, align),
      );
    };
    update();
    // 里面的内容变了（扫描进度、展开确认）高度会变：跟着重算
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    if (ref.current) observer?.observe(ref.current, { box: "border-box" });
    if (point?.boundary) observer?.observe(point.boundary);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [align, anchorRef, point]);

  // 第一次显示出来以后再聚焦（还藏着时 focus() 在 Chrome 里不生效）
  const focused = useRef(false);
  useEffect(() => {
    if (!position || focused.current) return;
    focused.current = true;
    const panel = ref.current;
    if (!panel || panel.contains(document.activeElement)) return;
    const first = panel.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel).focus({ preventScroll: true });
  }, [position]);

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const path = event.composedPath();
      if (
        (ref.current && path.includes(ref.current)) ||
        (!point && anchorRef.current && path.includes(anchorRef.current))
      )
        return;
      onCloseRef.current(event);
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [anchorRef, point]);

  const closeToAnchor = () => {
    const anchor = anchorRef.current;
    // 消息内的确认层由调用方在布局恢复后回焦，避免先滚到屏外的旧按钮。
    if (!inline && !point && anchor?.isConnected) returnFocus(anchor);
    onCloseRef.current();
  };

  const panel = (
    <div
      ref={ref}
      className={`app-popover${className ? ` ${className}` : ""}`}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        ...(position ? { maxHeight: position.maxHeight } : {}),
        visibility: position ? "visible" : "hidden",
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          // 里面的输入框自己处理过（有字时先清字）就不再关
          if (event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          closeToAnchor();
          return;
        }
        if (event.key !== "Tab") return;
        const items = [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
        const edge = event.shiftKey ? items[0] : items.at(-1);
        if (items.length === 0 || event.target === edge) {
          event.preventDefault();
          closeToAnchor();
        }
      }}
    >
      {children}
    </div>
  );
  return inline ? panel : createPortal(panel, document.body);
}
