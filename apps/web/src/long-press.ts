import { useEffect, useMemo, useRef, type PointerEvent as ReactPointerEvent } from "react";

/** 按住多久算长按：和 iOS / Android 系统长按差不多 */
export const LONG_PRESS_MS = 500;
/** 手指挪动超过这么多像素就当成在滚动或拖动，不再算长按 */
export const LONG_PRESS_MOVE_PX = 10;

/** 这些地方长按交给系统：输入框要选字、粘贴，图片要存图；拖动把手这类自己处理按压的标 data-no-long-press */
const NATIVE_TARGETS =
  "input, textarea, select, [contenteditable=''], [contenteditable='true'], img, video, [data-no-long-press]";

type Press = {
  pointerId: number;
  element: HTMLElement;
  target: Element;
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout>;
};

export type LongPressHandlers = {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
};

/**
 * 在按下的位置补发一个 contextmenu：元素上已有的 onContextMenu（右键菜单）照常接住，
 * 最里层的处理（比如消息里的头像）优先，和鼠标右键一样
 */
export function dispatchContextMenu(target: Element, point: { x: number; y: number }) {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: point.x,
    clientY: point.y,
    button: 2,
  });
  longPressMenus.add(event);
  target.dispatchEvent(event);
}

/** 长按补发的 contextmenu：菜单据此加只在触屏上有用的项（比如「选择文字」） */
const longPressMenus = new WeakSet<Event>();

/** 这次菜单是不是手指长按打开的：我们补发的，或 Android 系统自己发的（Chrome 里 contextmenu 是带 pointerType 的 PointerEvent） */
export function isTouchContextMenu(event: Event): boolean {
  return longPressMenus.has(event) || (event as Partial<PointerEvent>).pointerType === "touch";
}

/**
 * 触屏长按：只认 pointerType 为 touch 的按压，鼠标和触控笔不受影响。
 * 按住 500ms 不动就触发；挪动超过 10px、抬起、浏览器接手滚动（pointercancel）都会取消，所以不挡上下滑动。
 * 按住期间给元素加 long-pressing，CSS 里关掉选字和 iOS 的放大镜、系统菜单；
 * 长按触发后松手补来的 click 吞掉，免得菜单一开就又点中下面的行。
 * Android Chrome 自己也会在长按时发 contextmenu：它先到就让它走、我们不再补发；我们先发了就吞掉它那次，菜单不会开两回。
 *
 * 一次只会有一根手指在长按，所以所有元素共用一份状态，列表里每一行都可以直接展开同一组处理函数。
 */
export function useLongPress(
  onLongPress: (target: Element, point: { x: number; y: number }) => void = dispatchContextMenu,
): LongPressHandlers {
  // 长按只在触发那一刻读回调，用最新的那个；处理函数本身保持不变，列表行不用跟着重渲染
  const callback = useRef(onLongPress);
  useEffect(() => {
    callback.current = onLongPress;
  });
  return useMemo(() => {
    let press: Press | undefined;

    const finish = () => {
      if (!press) return;
      clearTimeout(press.timer);
      press.element.classList.remove("long-pressing");
      window.removeEventListener("contextmenu", onNativeMenu, true);
      press = undefined;
    };

    /** 按住期间系统先发来的 contextmenu（Android）：这次长按交给它，我们不再补发。
        自己补发时这个监听已经撤了，所以这里收到的都是系统的 */
    function onNativeMenu() {
      if (press) finish();
    }

    /** 长按松手时，浏览器补的 mousedown 会先把焦点从菜单抢走，等 click 才拦就晚了。 */
    const swallowAfterFire = () => {
      const swallow = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        window.removeEventListener(event.type, swallow, true);
      };
      const stop = () => {
        window.removeEventListener("pointerdown", stop, true);
        window.removeEventListener("pointerup", release, true);
        window.removeEventListener("pointercancel", release, true);
        window.removeEventListener("mousedown", swallow, true);
        window.removeEventListener("click", swallow, true);
        window.removeEventListener("contextmenu", swallow, true);
      };
      // 松手后的 click 紧跟着 pointerup 到；留一点余量再撤掉。万一 pointerup 丢了，过几秒也撤掉，不能一直吞点击
      const release = () => setTimeout(stop, 400);
      setTimeout(stop, 5000);
      // 新一轮按压必有自己的 pointerdown，不能吞掉用户紧接着点菜单的操作。
      window.addEventListener("pointerdown", stop, true);
      window.addEventListener("mousedown", swallow, true);
      window.addEventListener("click", swallow, true);
      window.addEventListener("contextmenu", swallow, true);
      window.addEventListener("pointerup", release, true);
      window.addEventListener("pointercancel", release, true);
    };

    return {
      onPointerDown: (event) => {
        // 多指（捏合缩放）的第二根手指不算
        if (event.pointerType !== "touch" || event.isPrimary === false) return;
        // 嵌套的两层都挂了长按时，只让最里面那层接
        if (press) return;
        const target = event.target as Element;
        if (target.closest?.(NATIVE_TARGETS)) return;
        const element = event.currentTarget;
        const point = { x: event.clientX, y: event.clientY };
        element.classList.add("long-pressing");
        window.addEventListener("contextmenu", onNativeMenu, true);
        press = {
          pointerId: event.pointerId,
          element,
          target,
          ...point,
          timer: setTimeout(() => {
            const current = press;
            if (!current) return;
            finish();
            navigator.vibrate?.(10);
            callback.current(current.target, { x: current.x, y: current.y });
            // 先发自己的再开始吞，免得把自己补发的那次 contextmenu 也吞了
            swallowAfterFire();
          }, LONG_PRESS_MS),
        };
      },
      onPointerMove: (event) => {
        if (!press || event.pointerId !== press.pointerId) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_MOVE_PX) {
          finish();
        }
      },
      onPointerUp: (event) => {
        if (press && event.pointerId === press.pointerId) finish();
      },
      onPointerCancel: (event) => {
        if (press && event.pointerId === press.pointerId) finish();
      },
    };
  }, []);
}
