import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 触屏侧栏（rd 在 9.7 寸 iPad 上提的，rd #12914）：入口一行六个时名字折成两行、拖宽的把手只有 8px 又看不见、
 * 手指划过侧栏会选中一片字。jsdom 不算媒体查询，这里按样式表逐条守住这几处。
 */
const shell = readFileSync(path.join(import.meta.dirname, "shell.css"), "utf8");
const resizer = readFileSync(path.join(import.meta.dirname, "panel-resizer.css"), "utf8");

/** 顶层 `@media <条件> {…}` 这几段（条件写全，按原样找） */
function mediaBlocks(css: string, condition: string): string[] {
  const blocks: string[] = [];
  const head = `@media ${condition} {`;
  for (let start = css.indexOf(head); start >= 0; start = css.indexOf(head, start + head.length)) {
    let depth = 0;
    for (let i = css.indexOf("{", start); i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}" && (depth -= 1) === 0) {
        blocks.push(css.slice(start, i + 1));
        break;
      }
    }
  }
  return blocks;
}

/** 去掉注释、空白压成一个空格，每条规则的选择器和每个 `}` 各占一行 */
function lines(block: string): string {
  return block
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/ ?\{ ?/g, " {\n")
    .replace(/ ?\} ?/g, "\n}\n");
}

/** 这一段里某个选择器（或整串选择器列表）的声明 */
function rule(text: string, selector: string): string {
  const start = text.indexOf(`\n${selector} {\n`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return text.slice(start, text.indexOf("\n}\n", start));
}

describe("触屏侧栏：入口名字不折行", () => {
  const tablet = lines(mediaBlocks(shell, "(hover: none) and (min-width: 721px)").join("\n"));
  const phone = lines(mediaBlocks(shell, "(hover: none) and (max-width: 720px)").join("\n"));
  const label = ".sidebar-tools > .sidebar-tool > span.sidebar-tool-label";
  const tool = ".sidebar-tools > .sidebar-tool";

  it("平板（停着的侧栏）上排两行、一行最多 3 个，图标在上名字在下，13px 的名字不折行", () => {
    const grid = rule(tablet, ".sidebar-tools");
    expect(grid).toContain("display: grid;");
    // 铺 6 列、一个入口占 2 列：一行 3 个
    expect(grid).toContain("grid-template-columns: repeat(6, minmax(0, 1fr));");
    expect(rule(tablet, tool)).toContain("grid-column: span 2;");
    expect(rule(tablet, label)).toContain("font-size: 13px;");
    expect(rule(tablet, label)).toContain("white-space: nowrap;");
    // 英文把字缩到 10.5px 的规则 specificity 更高，要在这里压回 13px
    expect(rule(tablet, `:root[lang="en"] ${label}`)).toContain("font-size: 13px;");
    // 一行（触屏通用）的规则写在前面，平板这段在后面才压得住
    expect(shell.indexOf("@media (hover: none) and (min-width: 721px)")).toBeGreaterThan(
      shell.indexOf("font-size: 10.5px;"),
    );
  });

  it("平板上不留空格子（rd #313 挪走「加入房间」后）：4 个排 2 列 2 行，5 个时第二行的两个各占半行", () => {
    // 按 button 数（of-type）：每个入口后面跟着一个藏起来的悬停说明 <span>，nth-child 会把它也数进去
    const four = `${tool}:first-of-type:nth-last-of-type(4)`;
    const fiveTail = `${tool}:first-of-type:nth-last-of-type(5) ~ .sidebar-tool:nth-of-type(n + 4)`;
    expect(rule(tablet, `${four}, ${four} ~ .sidebar-tool, ${fiveTail}`)).toContain(
      "grid-column: span 3;",
    );
  });

  it("手机抽屉照旧一行：最多五个入口（有「故障」时），名字 12px；给六格缩字号的规则不要了", () => {
    expect(rule(phone, label)).toContain("font-size: 12px;");
    expect(shell).not.toContain('.sidebar-tools:has(> [data-entry="incidents"])');
    expect(shell).not.toContain("clamp(8.5px, 2.72vw, 9.5px)");
    // 抽屉里还是一行（平板的两行只给宽于 720px 的）
    expect(phone).not.toContain("grid-template-columns");
  });
});

describe("触屏侧栏：拖宽的把手", () => {
  const touch = lines(mediaBlocks(resizer, "(hover: none)").join("\n"));

  it("房间栏的把手 26px 宽（手指最小 24px），细线还画在侧栏的边上，中间常显一个短抓手", () => {
    const handle = rule(touch, ".panel-resizer.rooms");
    expect(handle).toContain("width: 26px;");
    // 8px 在侧栏里（右边的留白），18px 在对话区那边（左边的留白）：26 - 18 = 8
    expect(handle).toContain("right: -18px;");
    // 26px 宽的把手里，侧栏的边在从左数 18px 处：2px 的线从 17px 画起
    expect(rule(touch, ".panel-resizer.rooms::after")).toContain("left: 17px;");
    const grip = rule(touch, ".panel-resizer.rooms::before");
    expect(grip).toContain('content: "";');
    expect(grip).toContain("left: 18px;");
    expect(grip).toContain("transform: translate(-50%, -50%);");
    expect(grip).toContain("height: 28px;");
  });

  it("按住把手拖的时候不从它底下开始选字；手机抽屉里照样不能拖", () => {
    const base = rule(lines(resizer), ".panel-resizer");
    expect(base).toContain("user-select: none;");
    expect(base).toContain("-webkit-touch-callout: none;");
    expect(base).toContain("touch-action: none;");
    const drawer = lines(mediaBlocks(resizer, "(max-width: 720px)").join("\n"));
    expect(rule(drawer, ".panel-resizer.rooms")).toContain("display: none;");
    // 成员栏、预览栏的把手不动
    expect(touch).not.toMatch(/\n\.panel-resizer\.(members|preview)[^{]*\{/);
  });
});

describe("触屏侧栏：不选字", () => {
  it("侧栏里的字触屏下不可选：只给房间栏（对话区、成员栏不在里面）", () => {
    const blocks = mediaBlocks(shell, "(hover: none)").map(lines);
    const panel = blocks.find((block) => block.includes("\n.rooms-panel {\n"));
    expect(panel, ".rooms-panel 的触屏规则").toBeDefined();
    expect(rule(panel!, ".rooms-panel")).toContain("user-select: none;");
    expect(rule(panel!, ".rooms-panel")).toContain("-webkit-user-select: none;");
  });
});

describe("侧栏最后一行的图标角标（rd #782）", () => {
  const top = lines(shell.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ""));
  const touch = lines(mediaBlocks(shell, "(hover: none)").join("\n"));
  const badge = ".sidebar-icon-badge";
  const last = ".sidebar-tools > .sidebar-tool:last-of-type .sidebar-icon-badge";

  it("一个图标一个角标，左边缘钉在图标右上角附近，往右长；原来并排两个的容器不要了", () => {
    expect(shell).not.toContain(".sidebar-icon-badges");
    const own = rule(top, badge);
    expect(own).toContain("position: absolute;");
    expect(own).toContain("left: 10px;");
    expect(own).toContain("top: -9px;");
    expect(own).not.toContain("right:");
    expect(own).toContain("white-space: nowrap;");
    expect(own).toContain("pointer-events: none;");
    // 图标是 16px：一位数（15px 的圆）的圆心落在右上角稍外一点
    expect(own).toContain("min-width: 15px;");
    expect(own).toContain("height: 15px;");
  });

  it("实心琥珀底配深色字，深浅两套主题各有一份", () => {
    const own = rule(top, badge);
    expect(own).toContain("background: var(--badge-warning-bg);");
    expect(own).toContain("color: var(--badge-warning-text);");
    const tokens = readFileSync(path.join(import.meta.dirname, "tokens.css"), "utf8");
    const dark = tokens.slice(tokens.indexOf(':root[data-theme="dark"]'));
    for (const css of [tokens.slice(0, tokens.indexOf(':root[data-theme="dark"]')), dark]) {
      expect(css).toMatch(/--badge-warning-bg: #[0-9a-f]{6};/);
      expect(css).toMatch(/--badge-warning-text: #[0-9a-f]{6};/);
    }
  });

  it("最右边那个长到 99+ 时往左让，不被侧栏边裁掉；触屏格子宽，不让", () => {
    expect(rule(top, last)).toContain("translate: min(0px, calc(22px - 100%));");
    expect(rule(touch, last)).toContain("translate: none;");
  });
});
