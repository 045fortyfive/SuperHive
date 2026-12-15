// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_JUMP_EVENT, parseDesktopJump, useDesktopJump } from "./desktop-jump";

const id = "6b9567d7-89f0-4568-a5b2-112bb44b117e";
const holder = window as { __superhiveJump?: unknown };

/** 和客户端 remoteJumpScript 做的一样：记一份，再发事件 */
function clientJump(value: unknown) {
  holder.__superhiveJump = value;
  window.dispatchEvent(new CustomEvent(DESKTOP_JUMP_EVENT));
}

afterEach(() => {
  cleanup();
  delete holder.__superhiveJump;
});

describe("客户端让这一页跳到某一条", () => {
  it("收到就跳，读完清掉；同一条不跳两次", () => {
    const onJump = vi.fn();
    renderHook(() => useDesktopJump(onJump));
    act(() => clientJump({ roomId: "general", messageId: id, messageSeq: 205 }));
    expect(onJump).toHaveBeenCalledWith({ roomId: "general", messageId: id, messageSeq: 205 });
    expect(holder.__superhiveJump).toBeUndefined();
    act(() => window.dispatchEvent(new CustomEvent(DESKTOP_JUMP_EVENT)));
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it("页面还没挂上监听时客户端就记下了：起来后自己读那一份", () => {
    holder.__superhiveJump = { roomId: "design", messageId: id };
    const onJump = vi.fn();
    renderHook(() => useDesktopJump(onJump));
    expect(onJump).toHaveBeenCalledWith({ roomId: "design", messageId: id });
    expect(holder.__superhiveJump).toBeUndefined();
  });

  it("房间、消息 ID 不像样的不跳；序号不像样只丢序号", () => {
    expect(parseDesktopJump({ roomId: "../x", messageId: id })).toBeUndefined();
    expect(parseDesktopJump({ roomId: "general", messageId: "<img>" })).toBeUndefined();
    expect(parseDesktopJump("general")).toBeUndefined();
    expect(parseDesktopJump({ roomId: "general", messageId: id, messageSeq: -3 })).toEqual({
      roomId: "general",
      messageId: id,
    });
    const onJump = vi.fn();
    renderHook(() => useDesktopJump(onJump));
    act(() => clientJump({ roomId: "general", messageId: "bad" }));
    expect(onJump).not.toHaveBeenCalled();
  });

  it("卸掉以后不再收", () => {
    const onJump = vi.fn();
    const view = renderHook(() => useDesktopJump(onJump));
    view.unmount();
    act(() => clientJump({ roomId: "general", messageId: id }));
    expect(onJump).not.toHaveBeenCalled();
  });
});
