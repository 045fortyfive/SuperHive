import { useCallback, useEffect, useState } from "react";

type SelectionSource = { getSelection?: () => Selection | null };

/** 对话流在 shadow root 里：Chrome 的选区要从 shadow root 取，其它浏览器 document 上的就是 */
function selectionsFor(element: Element): Selection[] {
  const root = element.getRootNode() as SelectionSource;
  const inner = root instanceof ShadowRoot ? root.getSelection?.() : undefined;
  const outer = document.getSelection();
  return [inner, outer].filter((item): item is Selection => Boolean(item));
}

/**
 * 触屏上消息长按打开的是菜单，系统的长按选字就没了；菜单里的「选择文字」把这条消息切到可选字状态：
 * 先把正文整段选上（系统的选择手柄和复制菜单接着用），这期间长按交还给系统，可以再按词重选。
 * 点到这条消息外面、按 Esc 就退出，选区一起清掉。
 */
export function useMessageTextSelect() {
  const [article, setArticle] = useState<HTMLElement>();

  const start = useCallback((element: HTMLElement) => setArticle(element), []);

  useEffect(() => {
    if (!article) return;
    // 等 text-selecting 的样式生效（user-select: text）再选，不然选不上
    const frame = window.requestAnimationFrame(() => {
      const body =
        article.querySelector(".message-body") ?? article.querySelector(".message-content");
      const selection = document.getSelection();
      if (!body || !selection) return;
      selection.setBaseAndExtent(body, 0, body, body.childNodes.length);
    });
    const exit = () => {
      for (const selection of selectionsFor(article)) selection.removeAllRanges();
      setArticle(undefined);
    };
    // shadow root 里的点击冒泡到 document 时 target 是宿主，要看 composedPath
    const onPointerDown = (event: PointerEvent) => {
      if (event.composedPath().includes(article)) return;
      exit();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") exit();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [article]);

  return { selecting: Boolean(article), start };
}
