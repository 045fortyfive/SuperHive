// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogViewer } from "./local-agents";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** jsdom 不排版：给 <pre> 一个固定的可视高度和随行数变化的内容高度 */
function layout(element: HTMLElement, lines: () => number) {
  Object.defineProperty(element, "clientHeight", { configurable: true, value: 100 });
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => lines() * 20,
  });
}

describe("LogViewer", () => {
  it("opens at the newest lines, follows new output at the bottom and stays put once scrolled up", async () => {
    vi.useFakeTimers();
    let lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
    const load = vi.fn(async () => lines);
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    // 第一次渲染前就要有高度：先装在原型上，渲染后再换成元素自己的
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => lines.length * 20,
    });
    try {
      render(<LogViewer load={load} agentId="a1" />);
      await act(async () => undefined);
      const pre = screen.getByLabelText("最近日志");
      layout(pre, () => lines.length);
      expect(pre.textContent).toContain("line 29");
      expect(pre.scrollTop).toBe(600);

      lines = [...lines, "ERROR Unrecognized flag: --cwd in command opencode acp"];
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(pre.textContent).toContain("Unrecognized flag");
      expect(pre.scrollTop).toBe(620);

      pre.scrollTop = 100;
      fireEvent.scroll(pre);
      lines = [...lines, "one more"];
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(pre.textContent).toContain("one more");
      expect(pre.scrollTop).toBe(100);
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollHeight", original);
      else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  });
});
