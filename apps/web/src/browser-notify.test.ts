// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showBrowserNotification } from "./browser-notify";

const created: Array<{ title: string; onclick: (() => void) | null }> = [];
class FakeNotification {
  static permission: NotificationPermission = "granted";
  onclick: (() => void) | null = null;
  constructor(readonly title: string) {
    created.push(this);
  }
}

/** 客户端给本机页面的 superhiveDesktop（只放判断能力要用的几项） */
function desktop(extra: Record<string, unknown> = {}) {
  const terminal = Object.fromEntries(
    ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
      name,
      vi.fn(),
    ]),
  );
  return { version: 1, platform: "win32", terminal, ...extra };
}

describe("点了页面自己弹的系统通知", () => {
  let focus: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    created.length = 0;
    vi.stubGlobal("Notification", FakeNotification);
    focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (window as { superhiveDesktop?: unknown }).superhiveDesktop;
  });

  it("在客户端里：先让客户端把窗口提到前面（最小化了也恢复），再做点了要做的事", () => {
    const order: string[] = [];
    const showWindow = vi.fn(() => order.push("showWindow"));
    (window as { superhiveDesktop?: unknown }).superhiveDesktop = desktop({ showWindow });
    const onClick = vi.fn(() => order.push("open"));
    expect(showBrowserNotification("alice 提到了你", "@rd 看这里", onClick)).toBe(true);
    expect(showWindow).not.toHaveBeenCalled();
    created[0]!.onclick!();
    expect(order).toEqual(["showWindow", "open"]);
  });

  it("浏览器里、老版本客户端（没有 showWindow）：只 window.focus()，照常切过去", () => {
    const onClick = vi.fn();
    (window as { superhiveDesktop?: unknown }).superhiveDesktop = desktop();
    showBrowserNotification("alice 提到了你", "", onClick);
    created[0]!.onclick!();
    delete (window as { superhiveDesktop?: unknown }).superhiveDesktop;
    showBrowserNotification("alice 提到了你", "", onClick);
    created[1]!.onclick!();
    expect(focus).toHaveBeenCalledTimes(2);
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("没给 onClick 的只是收掉，不去提窗口", () => {
    const showWindow = vi.fn();
    (window as { superhiveDesktop?: unknown }).superhiveDesktop = desktop({ showWindow });
    showBrowserNotification("做完了", "");
    expect(created[0]!.onclick).toBeNull();
    expect(showWindow).not.toHaveBeenCalled();
  });
});
