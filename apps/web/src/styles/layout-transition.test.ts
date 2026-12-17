import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 房间栏分隔线一半抓不到（rd-mini-claude2 #1744）：三栏平时挂着 view-transition-name 时各自成一层，
 * 后画的对话区把分隔线伸进来的那 4px 盖住了。名字改成只在布局动画期间挂（根元素带 data-layout-transition，
 * 见 ui-utils.ts 的 animateLayout）。jsdom 不做命中测试、也不算媒体查询，这里按样式表守住。
 */
const shell = readFileSync(path.join(import.meta.dirname, "shell.css"), "utf8");

/** 去掉注释，每条规则一项：选择器和声明 */
function rules(css: string): { selector: string; body: string }[] {
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
  return [...flat.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1]!.trim(),
    body: match[2]!.trim(),
  }));
}

describe("三栏的 view-transition-name 只在布局动画期间挂", () => {
  it("房间栏、对话区、成员栏的名字都挂在 :root[data-layout-transition] 底下，别处不挂", () => {
    const named = rules(shell).filter((rule) => rule.body.includes("view-transition-name"));
    expect(named.map((rule) => [rule.selector, rule.body])).toEqual([
      [":root[data-layout-transition] .rooms-panel", "view-transition-name: rooms-panel;"],
      [":root[data-layout-transition] .chat-panel", "view-transition-name: chat-panel;"],
      [":root[data-layout-transition] .members-panel", "view-transition-name: members-panel;"],
    ]);
  });

  it("只在宽于 1100px 时挂：窄屏侧栏是抽屉，不走这套动画", () => {
    const head = "@media (min-width: 1101px) {";
    const start = shell.indexOf(head);
    expect(start).toBeGreaterThanOrEqual(0);
    const block = shell.slice(start, shell.indexOf("\n}\n", start));
    for (const name of ["rooms-panel", "chat-panel", "members-panel"]) {
      expect(block).toContain(`view-transition-name: ${name};`);
    }
  });

  it("动画用的伪元素规则还在：侧栏从边上滑入滑出、对话区只用新画面", () => {
    const selectors = new Set(rules(shell).map((rule) => rule.selector));
    for (const pseudo of [
      "::view-transition-new(rooms-panel):only-child",
      "::view-transition-old(rooms-panel):only-child",
      "::view-transition-new(members-panel):only-child",
      "::view-transition-old(members-panel):only-child",
      "::view-transition-old(chat-panel)",
      "::view-transition-new(chat-panel)",
    ]) {
      expect(selectors.has(pseudo), pseudo).toBe(true);
    }
  });
});

describe("分隔线的把手和对话区里的东西直接比层级", () => {
  const css = (file: string) => rules(readFileSync(path.join(import.meta.dirname, file), "utf8"));
  const zIndex = (file: string, selector: string) => {
    const found = css(file).find((rule) => rule.selector === selector);
    expect(found, `${file} ${selector}`).toBeDefined();
    return Number(/(?:^|; )z-index: (\d+);/.exec(found!.body)?.[1]);
  };

  it("高过铺满对话区的终端（终端左边有留白，盖住的 4px 里没有能点的），低过盖满窗口的面板和弹窗", () => {
    const resizer = zIndex("panel-resizer.css", ".panel-resizer");
    expect(resizer).toBeGreaterThan(zIndex("terminal.css", ".terminal-panel[data-maximized]"));
    expect(resizer).toBeGreaterThan(zIndex("remote-native-room.css", ".remote-native-room"));
    expect(resizer).toBeLessThan(zIndex("sheet-panel.css", ".sheet-panel"));
    expect(resizer).toBeLessThan(zIndex("attachments.css", ".file-preview-backdrop"));
    expect(resizer).toBeLessThan(zIndex("attachments.css", ".attachment-lightbox"));
  });
});
