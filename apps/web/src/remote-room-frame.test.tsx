// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopRemoteApi } from "./desktop-bridge";
import { RemoteRoomFrame, frameObscured, remoteFrameLabel } from "./remote-room-frame";

function box(element: Element, rect: { left: number; top: number; width: number; height: number }) {
  element.getBoundingClientRect = () =>
    ({
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => undefined,
    }) as DOMRect;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("frameObscured", () => {
  it("本机的弹窗、菜单盖到那一块上才算；不挨着、看不见的、那一块里面的都不算；提示不算", () => {
    const frame = document.createElement("div");
    box(frame, { left: 260, top: 0, width: 700, height: 600 });
    document.body.append(frame);
    expect(frameObscured(frame)).toBe(false);

    // 侧栏的右键菜单只在侧栏里：不挡
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    box(menu, { left: 20, top: 100, width: 200, height: 160 });
    document.body.append(menu);
    expect(frameObscured(frame)).toBe(false);
    // 菜单伸进那一块：挡
    box(menu, { left: 200, top: 100, width: 200, height: 160 });
    expect(frameObscured(frame)).toBe(true);
    menu.remove();

    // 悬停提示不算：一闪而过的不让对方页面跟着闪
    const tooltip = document.createElement("div");
    tooltip.setAttribute("role", "tooltip");
    box(tooltip, { left: 240, top: 10, width: 200, height: 30 });
    document.body.append(tooltip);
    expect(frameObscured(frame)).toBe(false);

    // 弹窗：挡；量不出大小的（没显示）不算
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    box(dialog, { left: 0, top: 0, width: 0, height: 0 });
    document.body.append(dialog);
    expect(frameObscured(frame)).toBe(false);
    box(dialog, { left: 300, top: 100, width: 400, height: 300 });
    expect(frameObscured(frame)).toBe(true);
    dialog.remove();

    // 那一块里面的不算（那一块本来就是空的，防御一下）
    const inner = document.createElement("div");
    inner.className = "panel-scrim";
    box(inner, { left: 260, top: 0, width: 700, height: 600 });
    frame.append(inner);
    expect(frameObscured(frame)).toBe(false);
  });
});

describe("RemoteRoomFrame", () => {
  it("挂上就把位置报给桌面端，卸掉报 null；读屏念的是谁的哪个房间", () => {
    // jsdom 没有 ResizeObserver
    const observed: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(element: Element) {
          observed.push(element);
        }
        disconnect() {}
      },
    );
    const frame = vi.fn();
    const remote = { frame } as unknown as DesktopRemoteApi;
    document.documentElement.dataset.theme = "dark";
    const { container, unmount } = render(
      <RemoteRoomFrame remote={remote} roomsCollapsed={false} label="小明的 Hive 上的 # 评审" />,
    );
    const element = container.querySelector(".remote-room-frame")!;
    expect(element.getAttribute("role")).toBe("region");
    expect(element.getAttribute("aria-label")).toBe("小明的 Hive 上的 # 评审");
    expect(frame).toHaveBeenCalledTimes(1);
    expect(observed).toContain(element);
    expect(frame.mock.calls[0]![0]).toMatchObject({
      obscured: false,
      roomsCollapsed: false,
      insetRight: 0,
      theme: "dark",
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    unmount();
    expect(frame).toHaveBeenLastCalledWith(null);
    delete document.documentElement.dataset.theme;
  });

  it("名字：知道房间名写房间名，不知道只写服务器", () => {
    expect(remoteFrameLabel("评审", "小明的 Hive")).toBe("小明的 Hive 上的 # 评审");
    expect(remoteFrameLabel(undefined, "10.0.0.2:8787")).toBe("10.0.0.2:8787 上的房间");
  });
});
