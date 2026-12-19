import { useCallback, useEffect, useRef } from "react";

/**
 * 弹窗、菜单关上后把焦点还给打开它的按钮。
 * 用鼠标或触屏关的，不显示键盘标记、也不弹悬停提示。
 * 用 Esc 或键盘激活关闭按钮的，保留键盘位置提示。
 */
let lastInputWasKeyboard = false;

if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (event) => {
      if (["Shift", "Control", "Meta", "Alt", "AltGraph"].includes(event.key)) return;
      lastInputWasKeyboard = true;
      document.body?.removeAttribute("data-pointer-focus");
    },
    true,
  );
  window.addEventListener(
    "pointerdown",
    () => {
      lastInputWasKeyboard = false;
      document.body?.toggleAttribute("data-pointer-focus", true);
    },
    true,
  );
}

// 还焦点时保留键盘标记，但不要把刚关掉的面板换成入口的悬停提示。
// focus 事件同步触发，只跳过这一次。下一次 Tab 或鼠标悬停照常出提示。
let returningTo: HTMLElement | undefined;

export function isReturningFocus(element: Element) {
  return element === returningTo;
}

export function returnFocus(element: HTMLElement | null | undefined) {
  if (!element) return;
  const previous = returningTo;
  returningTo = element;
  try {
    element.focus({ focusVisible: lastInputWasKeyboard } as FocusOptions);
  } finally {
    returningTo = previous;
  }
}

/**
 * 就地展开的表单、编辑器收起时把焦点还给打开它的按钮，不让焦点掉到页面最外层。
 * 那个按钮常常是展开时藏起来、收起后才重新渲染出来的，所以展开时记下它的名字，等收起那次渲染完再按名字找。
 * 收起时焦点已经在别处（用户点了别的控件，不在 body 上）就不抢。
 *
 *   const openedFrom = useReturnFocusOnClose(open, (key) => refs.current.get(key));
 *   <Button ref={...} onClick={() => { openedFrom("add"); setOpen(true); }}>
 */
export function useReturnFocusOnClose(
  open: boolean,
  find: (key: string) => HTMLElement | null | undefined,
) {
  const from = useRef<string | undefined>(undefined);
  const findRef = useRef(find);
  findRef.current = find;
  useEffect(() => {
    if (open) return;
    const key = from.current;
    from.current = undefined;
    if (key === undefined) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    returnFocus(findRef.current(key));
  }, [open]);
  return useCallback((key: string) => {
    from.current = key;
  }, []);
}
