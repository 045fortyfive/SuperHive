// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { animateLayout, fitSideTabs } from "./ui-utils";

/**
 * animateLayout：三栏的 view-transition-name 只在动画期间挂（根元素带 data-layout-transition），
 * 平时不挂，房间栏分隔线伸进对话区的那 4px 才不会被对话区那一层盖住（rd-mini-claude2 #1744）
 */
type Start = (callback: () => void) => { finished?: Promise<unknown> } | undefined;
const doc = document as unknown as { startViewTransition?: Start };
const root = document.documentElement;
const flagged = () => "layoutTransition" in root.dataset;

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 假的 startViewTransition：同步跑回调（真浏览器在下一帧跑），finished 由测试控制 */
function fakeTransitions() {
  const finishes: ReturnType<typeof deferred>[] = [];
  const seen: boolean[] = [];
  doc.startViewTransition = vi.fn((callback: () => void) => {
    seen.push(flagged());
    callback();
    const finish = deferred();
    finishes.push(finish);
    return { finished: finish.promise };
  });
  return { finishes, seen };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("fitSideTabs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("侧栏宽度不变，插件标签加载和移除时也要重新对齐选中背景", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const tabs = document.createElement("div");
    const members = document.createElement("button");
    members.setAttribute("role", "tab");
    members.setAttribute("aria-selected", "true");
    tabs.append(members, document.createElement("button"));
    const plugin = document.createElement("button");
    Object.defineProperty(members, "offsetWidth", { get: () => (tabs.contains(plugin) ? 35 : 51) });
    const width = () => tabs.style.getPropertyValue("--tab-indicator-width");
    const disconnect = fitSideTabs(tabs);
    try {
      expect(width()).toBe("51px");
      tabs.append(plugin);
      await settle();
      expect(width()).toBe("35px");
      plugin.remove();
      await settle();
      expect(width()).toBe("51px");
    } finally {
      disconnect?.();
    }
  });
});

describe("animateLayout", () => {
  const matchMedia = window.matchMedia;

  beforeEach(() => {
    window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
  });

  afterEach(() => {
    window.matchMedia = matchMedia;
    delete doc.startViewTransition;
    delete root.dataset.layoutTransition;
  });

  it("动画开始前给根元素挂上 data-layout-transition，动画结束后摘掉", async () => {
    const { finishes, seen } = fakeTransitions();
    const update = vi.fn(() => expect(flagged()).toBe(true));
    animateLayout(update);
    expect(update).toHaveBeenCalledTimes(1);
    // 截旧画面的时候名字已经挂上了
    expect(seen).toEqual([true]);
    await settle();
    expect(flagged()).toBe(true);
    finishes[0]!.resolve();
    await settle();
    expect(flagged()).toBe(false);
  });

  it("接连触发：前一个结束（被跳过）时后一个还在跑，等最后一个结束才摘", async () => {
    const { finishes } = fakeTransitions();
    animateLayout(() => undefined);
    animateLayout(() => undefined);
    finishes[0]!.resolve();
    await settle();
    expect(flagged()).toBe(true);
    finishes[1]!.resolve();
    await settle();
    expect(flagged()).toBe(false);
  });

  it("回调抛错、finished 落成 rejected 时也摘掉", async () => {
    const { finishes } = fakeTransitions();
    animateLayout(() => undefined);
    finishes[0]!.reject(new Error("update failed"));
    await settle();
    expect(flagged()).toBe(false);
  });

  it("浏览器不支持 View Transitions、或开了减少动态效果：直接改，不挂", () => {
    const update = vi.fn(() => expect(flagged()).toBe(false));
    animateLayout(update);
    expect(update).toHaveBeenCalledTimes(1);

    const { seen } = fakeTransitions();
    window.matchMedia = vi.fn(() => ({ matches: true }) as MediaQueryList);
    animateLayout(update);
    expect(update).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([]);
    expect(flagged()).toBe(false);
  });
});
