import { act, fireEvent } from "@testing-library/react";
import { vi } from "vitest";
import { TOOLTIP_DELAY } from "./tooltip";

/** jsdom 没有 PointerEvent：用 MouseEvent 补一个带 pointerType 的，Tooltip 只认鼠标悬停 */
class HoverPointerEvent extends MouseEvent {
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? "mouse";
  }
}

/**
 * 测试里看一个元素的悬停提示（<Tooltip>）：把鼠标移上去、等提示出来、读出文字，再移开。
 * 没有提示（或 overflowOnly 的文字没被截断）时返回 null。假计时器和真计时器都能用。
 * 嵌在另一个带提示的元素里面时（房间行里的标签）传 from：鼠标是从同一行里别的地方移过来的，
 * 只有里面这个出提示。不传的话一次 pointerover 会让里外两个都当作刚移进来，后触发的外面那个盖住里面的。
 * 传了 from 要在 from 上发 pointerout（带 relatedTarget）：React 不理 relatedTarget 落在自己管的节点上的 pointerover
 */
export async function hoverTooltip(
  element: Element,
  { from }: { from?: Element } = {},
): Promise<string | null> {
  if (from)
    fireEvent(from, new HoverPointerEvent("pointerout", { bubbles: true, relatedTarget: element }));
  else fireEvent(element, new HoverPointerEvent("pointerover", { bubbles: true }));
  if (vi.isFakeTimers()) {
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_DELAY);
    });
  } else {
    await act(() => new Promise((resolve) => setTimeout(resolve, TOOLTIP_DELAY + 20)));
  }
  const text = document.querySelector('[role="tooltip"]')?.textContent ?? null;
  if (from)
    fireEvent(element, new HoverPointerEvent("pointerout", { bubbles: true, relatedTarget: from }));
  else fireEvent(element, new HoverPointerEvent("pointerout", { bubbles: true }));
  return text;
}
