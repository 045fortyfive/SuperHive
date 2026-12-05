import { useEffect, useRef, type RefObject } from "react";
import type { SeenTarget } from "./attention-alerts";

/**
 * 完成类提醒什么时候算「真看到了」：它的结果在对话流里露出大半、页面在前台、连续停够这么久。
 * 1.5 秒：广告行业的「可见曝光」是露出一半、连续 1 秒，这里要扫一眼结果写了什么，多留半秒；
 * 一路滚过去、点提示后跳转动画经过的，一条在视口里通常不到半秒，不会算进来。
 * 再长就容易出现人已经看完、往下滚走了提示还挂着
 */
export const seenDwellMs = 1500;

/** 露出多少算「露出大半」：元素自己露出一半；比视口还高的长回复露不全，占到视口一半也算 */
export const seenVisibleShare = 0.5;

const thresholds = Array.from({ length: 21 }, (_, index) => index / 20);

/** 回复消息看整条消息；没有回复的看触发消息下面那条调用状态 */
export function seenTargetSelector(target: SeenTarget): string {
  const quote = (value: string) => value.replace(/["\\]/g, "\\$&");
  return target.replyMessageId
    ? `[data-message-id="${quote(target.replyMessageId)}"]`
    : `.invocation-chip[data-invocation-id="${quote(target.invocationId)}"]`;
}

/** 元素露出的比例：按元素自己的高和视口高里较小的那个算 */
export function visibleShare(entry: IntersectionObserverEntry): number {
  if (!entry.isIntersecting) return 0;
  const height = entry.boundingClientRect.height;
  if (height <= 0) return 0;
  const rootHeight = entry.rootBounds?.height || height;
  return entry.intersectionRect.height / Math.min(height, rootHeight);
}

/**
 * 盯着对话流里几条结果：露出大半、页面在前台、连续停够 seenDwellMs 才调 onSeen；
 * 中途滚出去、页面切到后台都从头算。root 是对话流的滚动容器，消息渲染在它的 shadow root 里。
 * 每次渲染后按 targets 重新找一遍元素（消息载入、换渲染窗口后元素会换），已经在计时的不打断
 */
export function useSeenOnScreen({
  rootRef,
  targets,
  onSeen,
}: {
  rootRef: RefObject<HTMLElement | null>;
  targets: readonly SeenTarget[];
  onSeen: ((keys: string[]) => void) | undefined;
}) {
  const onSeenRef = useRef(onSeen);
  onSeenRef.current = onSeen;
  const stateRef = useRef<{
    observer: IntersectionObserver | undefined;
    root: HTMLElement | null;
    elements: Map<Element, string>;
    visible: Set<string>;
    timers: Map<string, number>;
  }>({
    observer: undefined,
    root: null,
    elements: new Map(),
    visible: new Set(),
    timers: new Map(),
  });

  const stopTimer = (key: string) => {
    const timers = stateRef.current.timers;
    window.clearTimeout(timers.get(key));
    timers.delete(key);
  };
  const startTimer = (key: string) => {
    const { timers, visible } = stateRef.current;
    if (timers.has(key) || document.visibilityState !== "visible") return;
    timers.set(
      key,
      window.setTimeout(() => {
        timers.delete(key);
        if (visible.has(key)) onSeenRef.current?.([key]);
      }, seenDwellMs),
    );
  };
  const forget = (element: Element) => {
    const state = stateRef.current;
    const key = state.elements.get(element);
    state.observer?.unobserve(element);
    state.elements.delete(element);
    if (key === undefined) return;
    state.visible.delete(key);
    stopTimer(key);
  };

  // 不带依赖：每次渲染后核对一遍（消息、调用状态、渲染窗口一变，结果的元素就可能换了）
  useEffect(() => {
    const state = stateRef.current;
    if (targets.length === 0 && state.elements.size === 0) return;
    if (typeof IntersectionObserver === "undefined") return;
    const root = rootRef.current;
    if (root !== state.root) {
      for (const element of [...state.elements.keys()]) forget(element);
      state.observer?.disconnect();
      state.observer = undefined;
      state.root = root;
    }
    if (!root) return;
    state.observer ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = state.elements.get(entry.target);
          if (key === undefined) continue;
          if (visibleShare(entry) >= seenVisibleShare - 0.001) {
            state.visible.add(key);
            startTimer(key);
          } else {
            state.visible.delete(key);
            stopTimer(key);
          }
        }
      },
      { root, threshold: thresholds },
    );
    const scope: ParentNode = root.shadowRoot ?? root;
    const next = new Map<Element, string>();
    for (const target of targets) {
      const element = scope.querySelector(seenTargetSelector(target));
      if (element) next.set(element, target.key);
    }
    for (const [element, key] of state.elements) {
      if (next.get(element) !== key) forget(element);
    }
    for (const [element, key] of next) {
      if (state.elements.has(element)) continue;
      state.elements.set(element, key);
      state.observer.observe(element);
    }
  });

  // 页面切到后台：计时全停；回到前台时还露着的从头算
  useEffect(() => {
    const state = stateRef.current;
    const update = () => {
      if (document.visibilityState === "visible") {
        for (const key of state.visible) startTimer(key);
      } else {
        for (const key of [...state.timers.keys()]) stopTimer(key);
      }
    };
    document.addEventListener("visibilitychange", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      for (const key of [...state.timers.keys()]) stopTimer(key);
      state.observer?.disconnect();
      state.observer = undefined;
      state.elements.clear();
      state.visible.clear();
      state.root = null;
    };
    // startTimer / stopTimer 只读 ref，只在挂上、卸下时各做一次
  }, []);
}
