// @vitest-environment jsdom

import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupTarget, type TourEnd, type TourItem, type TourStep } from "./tour";
import { runTour } from "./tour-driver";

/** jsdom 不排版：带 data-shown 的元素给一个在窗口里的大小，其余是 0（当作看不见） */
function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const rect = this.closest("[data-shown]")
      ? { left: 20, top: 20, width: 200, height: 60 }
      : { left: 0, top: 0, width: 0, height: 0 };
    return {
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => rect,
    } as DOMRect;
  });
}

function target(id: string): HTMLElement {
  const element = document.createElement("div");
  element.id = id;
  element.dataset.shown = "";
  document.body.append(element);
  return element;
}

function steps(ids: string[]): TourStep[] {
  return ids.map((id) => ({
    id,
    target: () => document.getElementById(id),
    title: `标题 ${id}`,
    description: `说明 ${id}`,
  }));
}

const title = () => document.querySelector(".driver-popover-title")?.textContent;
const eyebrow = () => document.querySelector(".hive-tour-eyebrow")?.textContent;
const footerButton = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".hive-tour-footer button")].find(
    (button) => button.textContent === name && !button.hidden,
  );

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  stubLayout();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.body.className = "";
});

describe("runTour（driver.js）", () => {
  it("说明框用我们的进度和按钮；下一步跳过中途圈不到的那步，最后一步是「完成」，看完算 done", async () => {
    target("a");
    const hiddenLater = target("b");
    target("c");
    const onEnd = vi.fn<(end: TourEnd) => void>();
    runTour(steps(["a", "b", "c"]), { reduceMotion: true, onEnd });
    await flush();

    expect(title()).toBe("标题 a");
    expect(eyebrow()).toBe("界面导览 · 1/3");
    expect(document.querySelector(".driver-popover.hive-tour")).toBeTruthy();
    // 第一步没有「上一步」，「跳过导览」一直在
    expect(footerButton("上一步")).toBeUndefined();
    expect(footerButton("跳过导览")).toBeTruthy();

    // 第二步要圈的东西中途收起来了：直接到第三步
    delete hiddenLater.dataset.shown;
    footerButton("下一步")?.click();
    await flush();
    expect(title()).toBe("标题 c");
    expect(footerButton("完成")).toBeTruthy();
    expect(footerButton("跳过导览")).toBeUndefined();

    // 往回也跳过它
    footerButton("上一步")?.click();
    await flush();
    expect(title()).toBe("标题 a");

    hiddenLater.dataset.shown = "";
    footerButton("下一步")?.click();
    await flush();
    expect(title()).toBe("标题 b");
    footerButton("下一步")?.click();
    await flush();
    footerButton("完成")?.click();
    await flush();
    expect(document.querySelector(".driver-popover")).toBeNull();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith("done");
  });

  it("后面一步都圈不到了：「下一步」直接变「完成」", async () => {
    target("a");
    const onEnd = vi.fn<(end: TourEnd) => void>();
    runTour(steps(["a", "gone"]), { reduceMotion: true, onEnd });
    await flush();
    expect(footerButton("下一步")).toBeUndefined();
    footerButton("完成")?.click();
    await flush();
    expect(onEnd).toHaveBeenCalledWith("done");
  });

  it("「跳过导览」、Esc 都算 skipped，只回调一次", async () => {
    target("a");
    target("b");
    const onSkip = vi.fn<(end: TourEnd) => void>();
    runTour(steps(["a", "b"]), { reduceMotion: true, onEnd: onSkip });
    await flush();
    footerButton("跳过导览")?.click();
    await flush();
    expect(document.querySelector(".driver-popover")).toBeNull();
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledWith("skipped");

    const onEscape = vi.fn<(end: TourEnd) => void>();
    runTour(steps(["a", "b"]), { reduceMotion: true, onEnd: onEscape });
    await flush();
    expect(title()).toBe("标题 a");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
    await flush();
    expect(document.querySelector(".driver-popover")).toBeNull();
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledWith("skipped");
  });

  it("一组按钮合成的一步：说明下面一个按钮一句，只列看得见的，标题跟着变；结束时收掉圈它们的占位层", async () => {
    target("a");
    target("x");
    const y = target("y");
    const items: TourItem[] = ["x", "y"].map((id) => ({
      id,
      target: () => document.getElementById(id),
      label: `按钮 ${id}`,
      text: `用法 ${id}`,
    }));
    const group: TourStep = {
      id: "group",
      target: groupTarget("group", items),
      title: (shown) => shown.map((item) => item.label).join(" · "),
      description: "这一组",
      items,
    };
    const onEnd = vi.fn<(end: TourEnd) => void>();
    runTour([...steps(["a"]), group], { reduceMotion: true, onEnd });
    await flush();
    // 第一步没有 items，不列
    expect(document.querySelector(".hive-tour-items")).toBeNull();

    footerButton("下一步")?.click();
    await flush();
    expect(title()).toBe("按钮 x · 按钮 y");
    const rows = () =>
      [...document.querySelectorAll(".hive-tour-items dt")].map(
        (name) => `${name.textContent}：${name.nextElementSibling?.textContent}`,
      );
    expect(rows()).toEqual(["按钮 x：用法 x", "按钮 y：用法 y"]);
    expect(document.querySelector(".hive-tour-group")?.classList).toContain(
      "driver-active-element",
    );

    // y 收起来了：回到上一步再过来，只剩 x
    delete y.dataset.shown;
    footerButton("上一步")?.click();
    await flush();
    footerButton("下一步")?.click();
    await flush();
    expect(title()).toBe("按钮 x");
    expect(rows()).toEqual(["按钮 x：用法 x"]);

    footerButton("完成")?.click();
    await flush();
    expect(onEnd).toHaveBeenCalledWith("done");
    expect(document.querySelector(".hive-tour-group")).toBeNull();
  });

  it("停掉（离开页面、重看时先收起上一次）不算看过", async () => {
    target("a");
    const onEnd = vi.fn<(end: TourEnd) => void>();
    const stop = runTour(steps(["a"]), { reduceMotion: true, onEnd });
    await flush();
    stop();
    await flush();
    expect(document.querySelector(".driver-popover")).toBeNull();
    expect(onEnd).not.toHaveBeenCalled();
  });
});
