import { useCallback, useEffect, useRef } from "react";

/**
 * 弹窗、菜单关上后把焦点还给打开它的按钮。
 * 用鼠标或触屏关的，按钮不画焦点框、也不弹悬停提示（不然点完关闭，按钮上一直挂着一圈框）；
 * 用键盘关的（Esc、Tab 到关闭按钮再回车）照常画，键盘用户看得清焦点回到哪里。
 */
let lastInputWasKeyboard = false;

if (typeof window !== "undefined") {
  window.addEventListener("keydown", () => (lastInputWasKeyboard = true), true);
  window.addEventListener("pointerdown", () => (lastInputWasKeyboard = false), true);
}

export function returnFocus(element: HTMLElement | null | undefined) {
  element?.focus({ focusVisible: lastInputWasKeyboard } as FocusOptions);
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
