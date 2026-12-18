// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMessageScroll } from "./use-message-scroll";

let resize: ResizeObserverCallback;
let observed: Element[];

beforeEach(() => {
  observed = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe = (element: Element) => observed.push(element);
      disconnect = vi.fn();
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 一个 1000px 高的内容放在 400px 高的列表里，滚在最底下 */
function setup() {
  const { result } = renderHook(() =>
    useMessageScroll({ messages: [], username: "rd", timeline: [] }),
  );
  const list = document.createElement("div");
  const box = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 };
  Object.defineProperty(list, "scrollHeight", { get: () => box.scrollHeight });
  Object.defineProperty(list, "clientHeight", { get: () => box.clientHeight });
  Object.defineProperty(list, "scrollTop", {
    get: () => box.scrollTop,
    set: (value: number) => (box.scrollTop = value),
  });
  const scrollTo = vi.fn(({ top }: { top: number }) => {
    box.scrollTop = Math.min(top, box.scrollHeight - box.clientHeight);
  });
  list.scrollTo = scrollTo as unknown as typeof list.scrollTo;
  result.current.messageListRef.current = list;
  const content = document.createElement("div");
  act(() => result.current.setScrollContentElement(content));
  return { result, list, box, scrollTo, content };
}

describe("展开和收起过程", () => {
  it("收起时 scrollTop 不变也能恢复贴底，继续跟随新回复", () => {
    const { result, box, scrollTo } = setup();
    act(() => result.current.releaseBottomPin());
    box.scrollHeight += 280;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).not.toHaveBeenCalled();
    box.scrollHeight -= 280;
    act(() => resize([], {} as ResizeObserver));
    expect(result.current.nearBottomRef.current).toBe(true);
    box.scrollHeight += 81;
    act(() => resize([], {} as ResizeObserver));
    expect(box.scrollTop).toBe(681);
  });

  it("展开时上翻，收起后即使距底部不足 120px 也不抢阅读位置", () => {
    const { result, box, scrollTo } = setup();
    act(() => result.current.releaseBottomPin());
    box.scrollHeight += 46;
    box.scrollTop -= 60;
    act(() => result.current.handleMessageListScroll());
    expect(result.current.nearBottomRef.current).toBe(false);
    box.scrollHeight -= 46;
    act(() => resize([], {} as ResizeObserver));
    box.scrollHeight += 118;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box.scrollTop).toBe(540);
    box.scrollTop = box.scrollHeight - box.clientHeight;
    act(() => result.current.handleMessageListScroll());
    expect(result.current.nearBottomRef.current).toBe(true);
  });
});

describe("列表自己变矮（输入框上方的胶囊冒出来、输入框变高）", () => {
  it("贴底时照常贴底：最后一条不被压到下面", () => {
    const { list, box, scrollTo, content } = setup();
    expect(observed).toEqual([content, list]);
    // 胶囊冒出来，列表矮了 34px：不跟上的话最后一条有 34px 被压在输入框后面
    box.clientHeight = 366;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "instant" });
    expect(box.scrollTop).toBe(634);
  });

  it("往上翻着看的时候不动：正在看的位置不跳", () => {
    const { result, box, scrollTo } = setup();
    box.scrollTop = 100;
    result.current.nearBottomRef.current = false;
    box.clientHeight = 366;
    act(() => resize([], {} as ResizeObserver));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box.scrollTop).toBe(100);
  });
});
