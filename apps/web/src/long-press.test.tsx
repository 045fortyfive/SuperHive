// @vitest-environment jsdom

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LONG_PRESS_MS, useLongPress } from "./long-press";

// jsdom 没有 PointerEvent，fireEvent 造出来的事件不带 pointerType / pointerId / isPrimary
class TestPointerEvent extends MouseEvent {
  pointerType: string;
  pointerId: number;
  isPrimary: boolean;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? "";
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("PointerEvent", TestPointerEvent);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 一行带右键菜单的列表项：右键（或长按补发的 contextmenu）记下菜单位置，点击记一次 */
function Row({ onClick = () => {} }: { onClick?: () => void }) {
  const longPress = useLongPress();
  const [menu, setMenu] = useState<string>();
  return (
    <div>
      <div
        data-testid="row"
        {...longPress}
        onClick={onClick}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu(`${event.clientX},${event.clientY}`);
        }}
      >
        <span data-testid="label">房间</span>
        <input aria-label="输入" />
        <span data-testid="handle" data-no-long-press="" />
      </div>
      {menu && <div role="menu">{menu}</div>}
    </div>
  );
}

const touch = { pointerType: "touch", pointerId: 7, clientX: 40, clientY: 60 };

describe("useLongPress", () => {
  it("手指按住 500ms 不动就在按下的位置打开右键菜单，按住期间不选字", () => {
    render(<Row />);
    const row = screen.getByTestId("row");
    fireEvent.pointerDown(screen.getByTestId("label"), touch);
    expect(row.classList.contains("long-pressing")).toBe(true);
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("menu").textContent).toBe("40,60");
    expect(row.classList.contains("long-pressing")).toBe(false);
  });

  it("长按松手后补来的鼠标事件不会抢走菜单焦点或触发点击，下一次正常点击照常", () => {
    const onClick = vi.fn();
    render(<Row onClick={onClick} />);
    const label = screen.getByTestId("label");
    fireEvent.pointerDown(label, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    fireEvent.pointerUp(label, touch);
    expect(fireEvent.mouseDown(label)).toBe(false);
    fireEvent.click(label);
    expect(onClick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    fireEvent.click(label);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("浏览器没有补鼠标事件时，也不拦紧接着的下一次按下", () => {
    const onClick = vi.fn();
    render(<Row onClick={onClick} />);
    const label = screen.getByTestId("label");
    fireEvent.pointerDown(label, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    fireEvent.pointerUp(label, touch);
    fireEvent.pointerDown(label, { pointerType: "mouse" });
    expect(fireEvent.mouseDown(label)).toBe(true);
    fireEvent.click(label);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("手指挪动超过阈值（在滚动）就取消，不打开菜单", () => {
    render(<Row />);
    const label = screen.getByTestId("label");
    fireEvent.pointerDown(label, touch);
    fireEvent.pointerMove(label, { ...touch, clientY: 60 + 4 });
    vi.advanceTimersByTime(100);
    fireEvent.pointerMove(label, { ...touch, clientY: 60 + 30 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByTestId("row").classList.contains("long-pressing")).toBe(false);
  });

  it("提前抬手或浏览器接手滚动（pointercancel）都取消", () => {
    render(<Row />);
    const label = screen.getByTestId("label");
    fireEvent.pointerDown(label, touch);
    vi.advanceTimersByTime(200);
    fireEvent.pointerUp(label, touch);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.pointerDown(label, touch);
    fireEvent.pointerCancel(label, touch);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("鼠标、触控笔按住不触发，只认右键", () => {
    const onClick = vi.fn();
    render(<Row onClick={onClick} />);
    const label = screen.getByTestId("label");
    for (const pointerType of ["mouse", "pen"]) {
      fireEvent.pointerDown(label, { ...touch, pointerType });
      vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    }
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByTestId("row").classList.contains("long-pressing")).toBe(false);
    fireEvent.click(label);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("输入框、标了 data-no-long-press 的把手上长按交给系统", () => {
    render(<Row />);
    for (const target of [screen.getByLabelText("输入"), screen.getByTestId("handle")]) {
      fireEvent.pointerDown(target, touch);
      vi.advanceTimersByTime(LONG_PRESS_MS);
    }
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Android 自己先发了 contextmenu：交给它，不再补发第二次", () => {
    const opened = vi.fn();
    function AndroidRow() {
      const longPress = useLongPress();
      return <div data-testid="row" {...longPress} onContextMenu={opened} />;
    }
    render(<AndroidRow />);
    const row = screen.getByTestId("row");
    fireEvent.pointerDown(row, touch);
    vi.advanceTimersByTime(300);
    const native = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    row.dispatchEvent(native);
    expect(opened).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("我们先补发了：系统随后那次 contextmenu 被吞掉，菜单不开两回", () => {
    const opened = vi.fn();
    function AndroidRow() {
      const longPress = useLongPress();
      return <div data-testid="row" {...longPress} onContextMenu={opened} />;
    }
    render(<AndroidRow />);
    const row = screen.getByTestId("row");
    fireEvent.pointerDown(row, touch);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(opened).toHaveBeenCalledTimes(1);
    const native = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    row.dispatchEvent(native);
    expect(native.defaultPrevented).toBe(true);
    expect(opened).toHaveBeenCalledTimes(1);
  });
});
