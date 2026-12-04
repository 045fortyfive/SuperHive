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
 */
export async function hoverTooltip(element: Element): Promise<string | null> {
  fireEvent(element, new HoverPointerEvent("pointerover", { bubbles: true }));
  if (vi.isFakeTimers()) {
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_DELAY);
    });
  } else {
    await act(() => new Promise((resolve) => setTimeout(resolve, TOOLTIP_DELAY + 20)));
  }
  const text = document.querySelector('[role="tooltip"]')?.textContent ?? null;
  fireEvent(element, new HoverPointerEvent("pointerout", { bubbles: true }));
  return text;
}
