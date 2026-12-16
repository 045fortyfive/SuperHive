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
  const room = downward ? below : above;
  const height = Math.min(size.height, room);
  const preferred = align === "start" ? anchor.left : anchor.right - size.width;
  const left = Math.max(EDGE, Math.min(preferred, viewport.width - size.width - EDGE));
  return {
    left,
    top: downward ? anchor.bottom + GAP : anchor.top - GAP - height,
    maxHeight: Math.max(0, room),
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
  onClose,
  label,
  align = "start",
  className,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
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
      setPosition(
        placePopover(
          anchor.getBoundingClientRect(),
          size,
          { width: window.innerWidth, height: window.innerHeight },
          align,
        ),
      );
    };
    update();
    // 里面的内容变了（扫描进度、展开确认）高度会变：跟着重算
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    if (ref.current) observer?.observe(ref.current, { box: "border-box" });
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [align, anchorRef]);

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
      const target = event.target as Node | null;
      if (target && (ref.current?.contains(target) || anchorRef.current?.contains(target))) return;
      onCloseRef.current();
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [anchorRef]);

  const closeToAnchor = () => {
    const anchor = anchorRef.current;
    if (anchor?.isConnected) returnFocus(anchor);
    onCloseRef.current();
  };

  return createPortal(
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
        if (items.length === 0 || document.activeElement === edge) {
          event.preventDefault();
          closeToAnchor();
        }
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
