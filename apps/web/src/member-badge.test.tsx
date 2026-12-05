// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocalePreference } from "./i18n";
import {
  fitMemberNameRow,
  formatMemberElapsed,
  MemberBadge,
  MemberName,
  MemberNameRow,
  type MemberNameRowMetrics,
} from "./member-badge";

afterEach(cleanup);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("名字旁的计时", () => {
  it("不到 1 分钟按秒、1 小时以内按分，再往上写成「2 时 48 分」，不再写「小时」", () => {
    expect(formatMemberElapsed(-5)).toBe("0 秒");
    expect(formatMemberElapsed(59_999)).toBe("59 秒");
    expect(formatMemberElapsed(MINUTE)).toBe("1 分");
    expect(formatMemberElapsed(59 * MINUTE + 59_000)).toBe("59 分");
    expect(formatMemberElapsed(HOUR)).toBe("1 时 0 分");
    expect(formatMemberElapsed(2 * HOUR + 48 * MINUTE + 30_000)).toBe("2 时 48 分");
    expect(formatMemberElapsed(26 * HOUR + 5 * MINUTE)).toBe("26 时 5 分");
  });

  it("英文用不分单复数的缩写：1h 和 2h 一样写", () => {
    setLocalePreference("en");
    try {
      expect(formatMemberElapsed(1_000)).toBe("1s");
      expect(formatMemberElapsed(MINUTE)).toBe("1 min");
      expect(formatMemberElapsed(HOUR + MINUTE)).toBe("1h 1m");
      expect(formatMemberElapsed(2 * HOUR + 48 * MINUTE)).toBe("2h 48m");
    } finally {
      setLocalePreference("zh-CN");
    }
  });
});

/** rd #12741 截图里那一行：rd-claude5、跑了 2 时 48 分、旧版本，后面是悬停才露出来的设置和 @ 两个按钮 */
const crowded: MemberNameRowMetrics = {
  width: 225,
  gap: 6,
  name: 72,
  fixed: [22, 22],
  elapsed: 55,
  badges: { full: 43, dot: 16 },
};

describe("成员名这一行放不下时谁让位", () => {
  it("放得下就全写", () => {
    expect(fitMemberNameRow({ ...crowded, width: 400 })).toEqual({
      badges: "full",
      elapsed: true,
    });
    // 刚好放下也算放得下
    expect(fitMemberNameRow({ ...crowded, width: 72 + 22 + 22 + 55 + 43 + 6 * 4 })).toEqual({
      badges: "full",
      elapsed: true,
    });
  });

  it("长计时 + 旧版本：先藏计时，标签保持全文，不截成半截", () => {
    expect(fitMemberNameRow(crowded)).toEqual({ badges: "full", elapsed: false });
  });

  it("藏了计时还放不下：标签收成小圆标，腾出的地方够计时就露回来", () => {
    // 两个标签写全文放不下，收成两个小圆标再加上「12 分」放得下
    const twoBadges = { ...crowded, elapsed: 30, badges: { full: 100, dot: 36 } };
    expect(fitMemberNameRow(twoBadges)).toEqual({ badges: "dot", elapsed: true });
    // 名字再长：小圆标一直露着，计时让位
    expect(fitMemberNameRow({ ...twoBadges, name: 120 })).toEqual({
      badges: "dot",
      elapsed: false,
    });
    // 名字本身都放不下：仍是小圆标（名字出省略号），要人处理的信息不会整个消失
    expect(fitMemberNameRow({ ...crowded, name: 400 })).toEqual({
      badges: "dot",
      elapsed: false,
    });
  });

  it("多个标签整排一起收，不会一个写全文一个半截", () => {
    expect(
      fitMemberNameRow({ ...crowded, elapsed: undefined, badges: { full: 160, dot: 56 } }),
    ).toEqual({ badges: "dot", elapsed: true });
  });

  it("没有标签时计时也让着名字：名字放得下才露计时", () => {
    const plain = { ...crowded, badges: undefined };
    expect(fitMemberNameRow(plain).elapsed).toBe(true);
    expect(fitMemberNameRow({ ...plain, name: 140 }).elapsed).toBe(false);
  });
});

/** jsdom 不排版：按类名和这一行当前的排法假装量出宽度 */
type FakeLayout = { row: number; name: number; elapsed: number; full: number; dot: number };

function fakeLayout(layout: FakeLayout) {
  const rect = (width: number) => ({ width }) as DOMRect;
  const rowOf = (element: Element) => element.closest<HTMLElement>(".member-name-row");
  const elementRect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("member-name-row")) return rect(layout.row);
      if (this.classList.contains("member-elapsed")) return rect(layout.elapsed);
      return rect(22);
    });
  const original = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: Range) {
      const target = this.startContainer as HTMLElement;
      if (target.classList?.contains("member-name")) return rect(layout.name);
      if (target.classList?.contains("member-badges"))
        return rect(rowOf(target)?.dataset.badges === "dot" ? layout.dot : layout.full);
      return rect(0);
    },
  });
  return () => {
    elementRect.mockRestore();
    if (original) Object.defineProperty(Range.prototype, "getBoundingClientRect", original);
    else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  };
}

function Row({ name = "rd-claude5", running = true }: { name?: string; running?: boolean }) {
  return (
    <MemberNameRow>
      <MemberName name={name} />
      {running && <span className="member-elapsed">2 时 48 分</span>}
      <span className="member-badges">
        <MemberBadge level="warning" hint="运行的是 0.6.1，比当前代码旧；重启后才用上新代码">
          旧版本
        </MemberBadge>
      </span>
      <span className="guest-actions">
        <button type="button">@</button>
      </span>
    </MemberNameRow>
  );
}

describe("MemberNameRow 量完把排法写到这一行上", () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = undefined;
  });
  afterEach(() => restore?.());

  const row = () => document.querySelector<HTMLElement>(".member-name-row")!;

  it("放得下：全写，不挂任何排法", () => {
    restore = fakeLayout({ row: 400, name: 72, elapsed: 55, full: 43, dot: 16 });
    render(<Row />);
    expect(row().dataset.badges).toBeUndefined();
    expect(row().dataset.elapsed).toBeUndefined();
  });

  it("长名字 + 长计时 + 旧版本：计时先让，标签全文；再挤才收成小圆标", () => {
    // 72 + 43 + 22 = 137 放得下，再加 55 的计时放不下（jsdom 没有样式，间距按 0 算）
    restore = fakeLayout({ row: 150, name: 72, elapsed: 55, full: 43, dot: 16 });
    const { unmount } = render(<Row />);
    expect(row().dataset.elapsed).toBe("hidden");
    expect(row().dataset.badges).toBeUndefined();
    // 藏起来的计时还在 DOM 里，读屏能念到
    expect(row().querySelector(".member-elapsed")?.textContent).toBe("2 时 48 分");
    unmount();
    restore();

    restore = fakeLayout({ row: 100, name: 60, elapsed: 55, full: 43, dot: 16 });
    render(<Row name="a-very-long-agent-name" />);
    expect(row().dataset.badges).toBe("dot");
    expect(row().dataset.elapsed).toBe("hidden");
    // 收起来的标签照样能聚焦，提示第一行是标签原文
    const badge = row().querySelector<HTMLElement>(".member-badge")!;
    expect(badge.textContent).toBe("旧版本");
    expect(badge.tabIndex).toBe(0);
    expect(badge.getAttribute("aria-label")).toBe(
      "运行的是 0.6.1，比当前代码旧；重启后才用上新代码",
    );
  });

  it("量的时候临时排回全写：已经收起来的再量也拿到全文宽度，不会一直卡在收起", async () => {
    const layout = { row: 100, name: 60, elapsed: 55, full: 43, dot: 16 };
    restore = fakeLayout(layout);
    const { rerender } = render(<Row />);
    expect(row().dataset.badges).toBe("dot");
    // 名字变短（内容变了会重新量）：全文又放得下
    layout.name = 20;
    rerender(<Row name="rd" />);
    await waitFor(() => expect(row().dataset.badges).toBeUndefined());
    expect(row().dataset.elapsed).toBe("hidden");
  });

  it("没在执行时没有计时，只看标签放不放得下", () => {
    restore = fakeLayout({ row: 90, name: 60, elapsed: 0, full: 43, dot: 16 });
    render(<Row running={false} />);
    expect(row().dataset.badges).toBe("dot");
    expect(row().querySelector(".member-elapsed")).toBeNull();
  });

  it("这一行还没排版（宽度 0，面板收着）时不动，等宽度出来再量", () => {
    restore = fakeLayout({ row: 0, name: 600, elapsed: 55, full: 43, dot: 16 });
    render(<Row />);
    expect(row().dataset.badges).toBeUndefined();
    expect(row().dataset.elapsed).toBeUndefined();
  });

  it("侧栏变宽变窄跟着重新量", () => {
    const observers: Array<() => void> = [];
    const width = { current: 400 };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: ResizeObserverCallback) {
          observers.push(() =>
            this.callback(
              [{ contentRect: { width: width.current } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            ),
          );
        }
        observe() {}
        disconnect() {}
      },
    );
    const layout = { row: 400, name: 72, elapsed: 55, full: 43, dot: 16 };
    const undo = fakeLayout(layout);
    restore = () => {
      undo();
      vi.unstubAllGlobals();
    };
    render(<Row />);
    expect(row().dataset.badges).toBeUndefined();
    layout.row = width.current = 100;
    observers.forEach((notify) => notify());
    expect(row().dataset.badges).toBe("dot");
    layout.row = width.current = 400;
    observers.forEach((notify) => notify());
    expect(row().dataset.badges).toBeUndefined();
  });
});

describe("member-badge.css：标签不出半截字", () => {
  const css = readFileSync(path.join(import.meta.dirname, "styles/member-badge.css"), "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`\n${selector} {`);
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("}", start));
  };

  it("标签不缩、不省略：放不下靠整排收成小圆标，而不是把字截掉", () => {
    const badge = rule(".member-badge");
    expect(badge).toContain("flex: none;");
    expect(badge).not.toMatch(/text-overflow|min-width:\s*0|flex:\s*0 1/);
    // 标签那排写全文时只分剩下的地方，不挤名字；一行高，不折行
    const badges = rule(".member-badges");
    expect(badges).toContain("flex: 1 1 0;");
    expect(badges).not.toContain("flex-wrap: wrap");
  });

  it("收成小圆标时整排不缩（名字让），每个标签只剩同色的符号；计时让位后只留给读屏", () => {
    expect(rule('.member-name-row[data-badges="dot"] .member-badges')).toContain("flex: none;");
    const dot = rule('.member-name-row[data-badges="dot"] .member-badge');
    expect(dot).toContain("width: 16px;");
    expect(dot).toContain("font-size: 0;");
    expect(rule('.member-name-row[data-badges="dot"] .member-badge::before')).toContain(
      'content: "!" / "";',
    );
    const hidden = rule('.member-name-row[data-elapsed="hidden"] .member-elapsed');
    expect(hidden).toContain("position: absolute;");
    expect(hidden).toContain("clip-path: inset(50%);");
    // 藏起来的计时以这一行为包含块，被这一行裁掉
    expect(rule(".member-copy strong.member-name-row")).toContain("position: relative;");
  });
});
