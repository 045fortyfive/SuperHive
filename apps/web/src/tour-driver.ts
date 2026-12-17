/**
 * 界面导览真正跑起来的那一层：圈亮、定位、键盘交给 driver.js，说明框里的进度、按钮换成我们自己的
 * （按钮就是 Button 的样式，见 styles/tour.css）。只在要出导览时才加载（tour.ts 里 import()），不进首屏的包。
 *
 * - 「下一步」「上一步」跳过圈不到的那几步：中途收起了侧栏、把窗口拉窄了也不会卡住；后面一步都圈不到时就算看完
 * - Esc 退出，← → 翻页（driver.js 自带，走的也是下面的 onNextClick / onPrevClick）；点空白处也退出
 * - 每一步焦点落在「下一步」（最后一步是「完成」）上，Tab 只在说明框里转；结束后焦点回到开始前的地方
 * - 一组按钮合成的一步（tour.ts 的 items）：说明下面列成两栏，左边按钮名、右边一句话，只列看得见的
 */
import { driver, type DriveStep, type PopoverDOM } from "driver.js";
import "driver.js/dist/driver.css";
import "./styles/tour.css";
import { buttonClass } from "./button";
import { returnFocus } from "./focus-return";
import { t } from "./i18n";
import {
  clearTourGroups,
  shownItems,
  stepTitle,
  visibleOnScreen,
  type TourEnd,
  type TourRunner,
} from "./tour";

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * 圈亮的框描一圈主题色：深色主题里压暗的页面和圈出来的地方本来就差不多黑，只靠压暗看不出圈的是哪。
 * driver.js 的遮罩是一个 SVG path（整屏一块、中间挖掉圈的那块），换步、窗口变化时它改 d；
 * 这里在同一个 SVG 里放一条只描挖掉那块的线，跟着它的 d 走
 */
function attachRing(): () => void {
  let ring: SVGPathElement | undefined;
  let watched: SVGPathElement | undefined;
  const pathObserver = new MutationObserver(() => sync());
  const sync = () => {
    const path = document.querySelector<SVGPathElement>(
      ".driver-overlay path:not(.hive-tour-ring)",
    );
    if (!path) return;
    if (path !== watched) {
      watched = path;
      pathObserver.disconnect();
      pathObserver.observe(path, { attributes: true, attributeFilter: ["d"] });
    }
    const svg = path.ownerSVGElement;
    if (!svg) return;
    if (!ring || ring.ownerSVGElement !== svg) {
      ring = document.createElementNS(SVG_NS, "path");
      ring.classList.add("hive-tour-ring");
      svg.append(ring);
    }
    // 第一段是整屏的外框，从第二个 M 起是挖掉的那块
    const d = path.getAttribute("d") ?? "";
    const cut = d.indexOf("M", 1);
    ring.setAttribute("d", cut > 0 ? d.slice(cut) : "");
  };
  // 遮罩是 driver.js 开始时挂到 body 上的，换步时不重建；重建了也跟得上
  const bodyObserver = new MutationObserver(() => sync());
  bodyObserver.observe(document.body, { childList: true });
  sync();
  return () => {
    pathObserver.disconnect();
    bodyObserver.disconnect();
  };
}

export const runTour: TourRunner = (steps, { reduceMotion, onEnd }) => {
  let end: TourEnd = "skipped";
  let silent = false;
  let finished = false;
  // 先挂上：遮罩是下面 drive() 时才加到 body 上的，挂上以后跟得上
  const detachRing = attachRing();
  // 深色主题压得更暗一点，圈出来的地方才显得出来
  const dark = document.documentElement.dataset.theme === "dark";

  const instance = driver({
    steps: steps.map((step): DriveStep => ({
      // 圈不到（刚好这时收起了）时 driver.js 把说明框摆在屏幕中间，照样能往下走
      element: () => step.target() as Element,
      popover: {
        title: stepTitle(step),
        description: step.description,
        ...(step.side ? { side: step.side } : {}),
        ...(step.align ? { align: step.align } : {}),
      },
      data: { id: step.id },
    })),
    animate: !reduceMotion,
    smoothScroll: !reduceMotion,
    allowClose: true,
    allowKeyboardControl: true,
    overlayClickBehavior: "close",
    overlayColor: "#000",
    overlayOpacity: dark ? 0.62 : 0.45,
    stagePadding: 4,
    stageRadius: 10,
    popoverOffset: 12,
    popoverClass: "hive-tour",
    // 自带的按钮、进度、× 都藏起来（styles/tour.css），换成下面 decorate 里我们自己的。
    // 「下一步」「上一步」还得留着：driver.js 只在它们在时才响应 ← →
    showButtons: ["next", "previous"],
    showProgress: false,
    onPopoverRender: (popover, opts) => decorate(popover, opts.state.activeIndex ?? 0),
    onNextClick: () => move(1),
    onPrevClick: () => move(-1),
    onDestroyed: () => {
      detachRing();
      clearTourGroups();
      if (finished) return;
      finished = true;
      if (!silent) onEnd(end);
    },
  });

  /** 往前 / 往后找下一个圈得到的步骤；往后一个都没有了就算看完 */
  function move(delta: 1 | -1) {
    const current = instance.getActiveIndex() ?? 0;
    for (let index = current + delta; index >= 0 && index < steps.length; index += delta) {
      if (visibleOnScreen(steps[index]?.target())) {
        instance.moveTo(index);
        return;
      }
    }
    if (delta > 0) {
      end = "done";
      instance.destroy();
    }
  }

  function hasVisible(from: number, delta: 1 | -1): boolean {
    for (let index = from + delta; index >= 0 && index < steps.length; index += delta)
      if (visibleOnScreen(steps[index]?.target())) return true;
    return false;
  }

  function decorate(popover: PopoverDOM, index: number) {
    const { wrapper } = popover;

    // 进度放在标题上面，和首次清单的「第一次使用 · 已完成 n/m」一个样子
    let eyebrow = wrapper.querySelector<HTMLElement>(".hive-tour-eyebrow");
    if (!eyebrow) {
      eyebrow = document.createElement("p");
      eyebrow.className = "hive-tour-eyebrow";
      popover.title.before(eyebrow);
    }
    eyebrow.textContent = t("界面导览 · {0}/{1}", { 0: index + 1, 1: steps.length });

    // 一组按钮合成的一步：标题、每个按钮那一句都按现在看得见的来（driver.js 只在开始时拿过一次标题）
    const step = steps[index];
    if (step) {
      const title = stepTitle(step);
      if (popover.title.textContent !== title) popover.title.textContent = title;
    }
    wrapper.querySelector(".hive-tour-items")?.remove();
    const items = step ? shownItems(step) : [];
    if (items.length) {
      const list = document.createElement("dl");
      list.className = "hive-tour-items";
      for (const item of items) {
        const name = document.createElement("dt");
        name.textContent = item.label;
        const text = document.createElement("dd");
        text.textContent = item.text;
        list.append(name, text);
      }
      popover.description.after(list);
    }

    wrapper.querySelector(".hive-tour-footer")?.remove();
    const footer = document.createElement("div");
    footer.className = "hive-tour-footer";
    const last = !hasVisible(index, 1);

    const skip = button(t("跳过导览"), buttonClass({ variant: "ghost", size: "sm" }), () => {
      end = "skipped";
      instance.destroy();
    });
    skip.classList.add("hive-tour-skip");
    footer.append(skip);

    const nav = document.createElement("div");
    nav.className = "hive-tour-nav";
    if (hasVisible(index, -1))
      nav.append(
        button(t("上一步"), buttonClass({ variant: "secondary", size: "sm" }), () => move(-1)),
      );
    const next = button(
      last ? t("完成") : t("下一步"),
      buttonClass({ variant: "primary", size: "sm" }),
      () => move(1),
    );
    next.classList.add("hive-tour-next");
    nav.append(next);
    footer.append(nav);
    // 最后一步不用「跳过」：只剩「完成」
    if (last) skip.hidden = true;
    wrapper.append(footer);

    // 焦点放在「下一步」上：回车往下走，Tab 在说明框里转。用鼠标点的不画焦点框，用键盘的照常画
    window.requestAnimationFrame(() => returnFocus(next));
  }

  function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const element = document.createElement("button");
    element.type = "button";
    element.className = className;
    element.textContent = label;
    element.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return element;
  }

  instance.drive(0);

  return () => {
    if (finished) return;
    silent = true;
    instance.destroy();
  };
};
