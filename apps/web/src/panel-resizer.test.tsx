// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PANEL_LIMITS, PanelResizer, usePanelWidths } from "./panel-resizer";

// jsdom 没有 PointerEvent：用 MouseEvent 顶上，拖把手时才有 clientX / clientY / pointerType
if (typeof window.PointerEvent === "undefined") {
  class PointerEventShim extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "";
    }
  }
  window.PointerEvent = PointerEventShim as unknown as typeof PointerEvent;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("panel widths", () => {
  it("never go below the design width, cap at the max, and persist", () => {
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    expect(result.current.widths).toEqual({ rooms: 260, members: 320, preview: 560 });
    act(() => result.current.resize("rooms", 120));
    expect(result.current.widths.rooms).toBe(PANEL_LIMITS.rooms.min);
    act(() => result.current.resize("rooms", 999));
    expect(result.current.widths.rooms).toBe(PANEL_LIMITS.rooms.max);
    act(() => result.current.resize("members", 400));
    expect(localStorage.getItem(PANEL_LIMITS.members.key)).toBe("400");
    // 窗口窄时给对话区留出位置，但不会比默认宽度更窄
    Object.defineProperty(window, "innerWidth", { value: 1300, configurable: true });
    act(() => result.current.resize("members", 560));
    expect(result.current.widths.members).toBe(1300 - 480 - 420);
    Object.defineProperty(window, "innerWidth", { value: 1100, configurable: true });
    act(() => result.current.resize("members", 560));
    expect(result.current.widths.members).toBe(PANEL_LIMITS.members.min);
    // 停靠的预览栏默认更宽，同样给对话区和房间栏留位置
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    act(() => result.current.resize("preview", 2000));
    expect(result.current.widths.preview).toBe(1600 - 480 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.preview.key)).toBe(String(1600 - 480 - 420));
  });

  it("房间栏：成员栏是抽屉的窗口（不宽于 1100px）里不用给它让位置，平板上也拖得宽；对话区照旧至少留 420px", () => {
    // iPad 横屏。以前照减成员栏的 320px：1024 - 320 - 420 = 284，从 260 只拖得动 24px（rd #12916）
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    act(() => result.current.resize("rooms", 284));
    act(() => result.current.resize("rooms", 400));
    expect(result.current.widths.rooms).toBe(400);
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(480);
    // 窗口更窄时上限跟着对话区的最小宽度走，不会把对话区挤没
    Object.defineProperty(window, "innerWidth", { value: 800, configurable: true });
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(800 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe(String(800 - 420));
  });

  it("宽窗口里成员栏收起时同样不让位置；没收起时照旧两边一起算", () => {
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    const { result, rerender } = renderHook(
      ({ hidden }: { hidden: boolean }) => usePanelWidths({ membersColumnHidden: hidden }),
      { initialProps: { hidden: false } },
    );
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(1200 - 320 - 420);
    rerender({ hidden: true });
    act(() => result.current.resize("rooms", 900));
    expect(result.current.widths.rooms).toBe(480);
    // 成员栏自己的算法不变：给对话区和房间栏留位置
    act(() => result.current.resize("rooms", 300));
    act(() => result.current.resize("members", 400));
    expect(result.current.widths.members).toBe(400);
    act(() => result.current.resize("members", 900));
    expect(result.current.widths.members).toBe(1200 - 300 - 420);
  });

  it("拖宽后窗口变窄（iPad 转竖屏）：房间栏按现在放得下的宽度显示，记下的宽度不动，转回去还是拖的那个", () => {
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    act(() => result.current.resize("rooms", 480));
    expect(result.current.widths.rooms).toBe(480);
    const turn = (width: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      act(() => window.dispatchEvent(new Event("resize")));
    };
    // 以前还是 480，对话区只剩 288px（rd-bee3 review 时发现）
    turn(768);
    expect(result.current.widths.rooms).toBe(768 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe("480");
    // 转回横屏：还是拖的那个
    turn(1024);
    expect(result.current.widths.rooms).toBe(480);
    // 宽窗口里成员栏没收起时，显示的宽度照旧给它留位置（电脑上一直有的同一个坑：1101 宽存着 480 时对话区只剩 301）
    turn(1200);
    expect(result.current.widths.rooms).toBe(1200 - 320 - 420);
    expect(localStorage.getItem(PANEL_LIMITS.rooms.key)).toBe("480");
  });

  it("窗口变窄时只有房间栏跟着收：成员栏、预览栏记多少显示多少", () => {
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
    const { result } = renderHook(() => usePanelWidths());
    act(() => result.current.resize("members", 520));
    act(() => result.current.resize("preview", 900));
    Object.defineProperty(window, "innerWidth", { value: 1300, configurable: true });
    act(() => window.dispatchEvent(new Event("resize")));
    expect(result.current.widths.members).toBe(520);
    expect(result.current.widths.preview).toBe(900);
  });

  it("drags from the inner edge, double-click resets, arrows nudge", () => {
    const resized: Array<[string, number]> = [];
    render(
      <PanelResizer
        panel="members"
        width={360}
        onResize={(panel, w) => resized.push([panel, w])}
      />,
    );
    const handle = screen.getByRole("separator", { name: "调整成员栏宽度" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.doubleClick(handle);
    // 右侧栏往左是变宽
    expect(resized).toEqual([
      ["members", 376],
      ["members", 320],
    ]);
  });

  it("preview panel double-click resets to its own default width", () => {
    const resized: Array<[string, number]> = [];
    render(
      <div style={{ width: 500 }}>
        <PanelResizer
          panel="preview"
          width={900}
          onResize={(panel, w) => resized.push([panel, w])}
        />
      </div>,
    );
    const handle = screen.getByRole("separator", { name: "调整预览栏宽度" });
    fireEvent.doubleClick(handle);
    expect(resized).toEqual([["preview", PANEL_LIMITS.preview.default]]);
  });
});

describe("拖动把手", () => {
  /** 在把手上按下、依次划过几个点、松开；返回记下的宽度和拖动中把手的 class、body 的 class */
  function drag(pointerType: "mouse" | "touch", points: Array<[number, number]>) {
    const resized: number[] = [];
    render(<PanelResizer panel="rooms" width={260} onResize={(_panel, w) => resized.push(w)} />);
    const handle = screen.getByRole("separator", { name: "调整房间栏宽度" });
    // jsdom 没有指针捕获
    handle.setPointerCapture = vi.fn();
    const seen: boolean[] = [];
    const [start, ...moves] = points;
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerId: 7,
      pointerType,
      clientX: start![0],
      clientY: start![1],
    });
    for (const [clientX, clientY] of moves) {
      fireEvent.pointerMove(handle, { pointerId: 7, pointerType, clientX, clientY });
      seen.push(
        handle.classList.contains("dragging") && document.body.classList.contains("resizing-panel"),
      );
    }
    fireEvent.pointerUp(handle, { pointerId: 7, pointerType });
    return {
      resized,
      seen,
      after:
        handle.classList.contains("dragging") || document.body.classList.contains("resizing-panel"),
    };
  }

  it("鼠标一动就跟手，和原来一样", () => {
    const result = drag("mouse", [
      [300, 200],
      [301, 260],
      [330, 150],
    ]);
    // 左侧栏往右拖是变宽；竖着的偏移不算
    expect(result.resized).toEqual([261, 290]);
    expect(result.seen).toEqual([true, true]);
    expect(result.after).toBe(false);
  });

  it("手指先划过 6px 再定方向：横着拖才改宽度，从按下的位置算", () => {
    const result = drag("touch", [
      [300, 200],
      [303, 203],
      [310, 203],
      [330, 244],
      [290, 244],
    ]);
    // 没过 6px 不动；定成横向的那一下从按下点算 260 + 10，之后竖着偏多少都不管；往回收也能拖
    expect(result.resized).toEqual([270, 290, 250]);
    // 没定方向的那一下不算在拖
    expect(result.seen).toEqual([false, true, true, true]);
    expect(result.after).toBe(false);
  });

  it("手指竖着划（想在边上滚列表、没对准落到把手上）不改宽度", () => {
    const result = drag("touch", [
      [300, 200],
      [301, 203],
      [302, 220],
      [340, 280],
    ]);
    expect(result.resized).toEqual([]);
    expect(result.seen).toEqual([false, false, false]);
    expect(result.after).toBe(false);
  });
});
