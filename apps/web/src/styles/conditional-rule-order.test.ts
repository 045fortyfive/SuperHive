import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 媒体查询、容器查询里的规则要写在它要改的基础规则后面。
 * 选择器一样具体时后写的赢：基础规则写在后面，@media / @container 里改的那条就永远不生效，
 * 界面在宽屏、窄屏上都照基础规则排，jsdom 又不算媒体查询和容器查询，单测看不出来。
 * 曾经出过：接入弹窗「未安装」那组的 2 列写在容器查询后面，宽屏不变 3 列、窄屏不变 1 列（rd #12423）。
 *
 * 这里按样式表逐个查：@media / @container / @supports 里的声明，后面又被同一选择器的普通规则
 * 写了同一属性（或盖住它的简写，如 padding 盖 padding-left）就报。@layer 里的规则本来就比不分层的弱，不算。
 */
const SRC = path.resolve(import.meta.dirname, "..");

/**
 * 已知的同类问题，这次只修 dialogs.css，没动别的文件（rd-claude #12426）。修好后删掉对应的一条；
 * 下面会核对这里列的还在，修了没删也会报。
 */
const KNOWN: string[] = [
  // 减少动态效果时，运行中那一步的圆点照样在闪：基础规则的 animation 写在 @media 后面
  "styles/invocations.css: @media (prefers-reduced-motion: reduce) .trace-step.running .trace-mark { animation }",
];

/** 简写属性会把这些属性一起重设，写在后面一样把前面的盖掉 */
const SHORTHANDS: Record<string, RegExp> = {
  margin: /^margin-/,
  padding: /^padding-/,
  inset: /^(top|right|bottom|left)$/,
  background: /^background-/,
  animation: /^animation-/,
  transition: /^transition-/,
  grid: /^grid-(template|auto)-/,
  "grid-template": /^grid-template-/,
  gap: /^(row|column)-gap$/,
  overflow: /^overflow-[xy]$/,
  flex: /^flex-(grow|shrink|basis)$/,
  font: /^font-(family|size|style|weight|variant|stretch)$|^line-height$/,
  border: /^border-(top|right|bottom|left|width|style|color)/,
  "border-radius": /^border-.+-radius$/,
  outline: /^outline-(width|style|color)$/,
  "place-items": /^(align|justify)-items$/,
  "place-content": /^(align|justify)-content$/,
};

function covers(later: string, earlier: string): boolean {
  return later === earlier || Boolean(SHORTHANDS[later]?.test(earlier));
}

interface Declaration {
  prop: string;
  value: string;
  important: boolean;
}

interface Rule {
  line: number;
  selectors: string[];
  declarations: Declaration[];
  /** 外层的 @media / @container / @supports，从外到内 */
  conditions: string[];
}

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return cssFiles(file);
    return name.endsWith(".css") ? [file] : [];
  });
}

/** 按顶层的分号切开（括号、引号里的不算，data: URL 里有分号） */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function normalizeSelector(selector: string): string {
  return selector
    .replace(/\s+/g, " ")
    .replace(/\s*([>+~])\s*/g, " $1 ")
    .trim();
}

function parseDeclarations(body: string): Declaration[] {
  return splitTopLevel(body, ";").flatMap((part) => {
    const match = /^(-?[a-z][a-z-]*)\s*:([\s\S]*)$/i.exec(part);
    if (!match) return [];
    const raw = match[2]!.trim();
    const important = /!\s*important$/i.test(raw);
    return [
      {
        prop: match[1]!.toLowerCase(),
        value: raw.replace(/!\s*important$/i, "").trim(),
        important,
      },
    ];
  });
}

/** 按出现先后列出样式表里的普通规则（@keyframes、@layer 里的不要） */
function parseRules(css: string): Rule[] {
  // 去掉注释，换行留着好报行号
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const rules: Rule[] = [];
  const stack: Array<{ prelude: string; line: number }> = [];
  let buffer = "";
  let line = 1;
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\n") line += 1;
    if (quote) {
      buffer += ch;
      if (ch === "\\") buffer += text[++i] ?? "";
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buffer += ch;
    } else if (ch === "{") {
      stack.push({ prelude: buffer.trim(), line });
      buffer = "";
    } else if (ch === "}") {
      const frame = stack.pop();
      if (frame && !frame.prelude.startsWith("@")) {
        const outer = stack.map((item) => item.prelude.replace(/\s+/g, " "));
        if (!outer.some((prelude) => /^@(-webkit-)?(keyframes|layer)\b/.test(prelude))) {
          rules.push({
            line: frame.line,
            selectors: splitTopLevel(frame.prelude, ",").map(normalizeSelector),
            declarations: parseDeclarations(buffer),
            conditions: outer.filter((prelude) => /^@(media|container|supports)\b/.test(prelude)),
          });
        }
      }
      buffer = "";
    } else if (ch === ";" && stack.length === 0) {
      buffer = ""; // @import、@charset
    } else {
      buffer += ch;
    }
  }
  return rules;
}

/** @media / @container 里被后面的普通规则盖掉的声明 */
function shadowed(rules: Rule[]): Array<{ key: string; detail: string }> {
  const found: Array<{ key: string; detail: string }> = [];
  rules.forEach((rule, index) => {
    if (rule.conditions.length === 0) return;
    for (const selector of rule.selectors) {
      for (const declaration of rule.declarations) {
        const later = rules
          .slice(index + 1)
          .find(
            (other) =>
              other.conditions.length === 0 &&
              other.selectors.includes(selector) &&
              other.declarations.some(
                (item) =>
                  covers(item.prop, declaration.prop) && (item.important || !declaration.important),
              ),
          );
        if (!later) continue;
        const key = `${rule.conditions.join(" ")} ${selector} { ${declaration.prop} }`;
        found.push({ key, detail: `第 ${rule.line} 行被第 ${later.line} 行盖掉` });
      }
    }
  });
  return found;
}

describe("媒体查询、容器查询写在基础规则后面", () => {
  it("样式表里没有被后写的基础规则盖掉的 @media / @container 声明", () => {
    const offenders: string[] = [];
    const known = new Set<string>();
    for (const file of cssFiles(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      for (const { key, detail } of shadowed(parseRules(readFileSync(file, "utf8")))) {
        const id = `${rel}: ${key}`;
        if (KNOWN.includes(id)) known.add(id);
        else offenders.push(`${id}（${detail}）`);
      }
    }
    expect(offenders).toEqual([]);
    // 已知的修好了就从 KNOWN 里删掉
    expect([...known].sort()).toEqual([...KNOWN].sort());
  });

  it("查得出基础规则写在后面、简写盖住、带 !important 的情况", () => {
    const css = `
      @container box (min-width: 960px) { .a, .b { grid-template-columns: repeat(3, 1fr); } }
      @media (max-width: 400px) { .c { padding-left: 0; } .d { color: red !important; } }
      .a { grid-template-columns: repeat(2, 1fr); }
      .c { padding: 8px; }
      .d { color: blue; }
      @layer base { .b { grid-template-columns: none; } }
      @media (min-width: 600px) { .e { gap: 4px; } }
      .e:hover { gap: 2px; }
    `;
    expect(shadowed(parseRules(css)).map((item) => item.key)).toEqual([
      "@container box (min-width: 960px) .a { grid-template-columns }",
      "@media (max-width: 400px) .c { padding-left }",
    ]);
  });
});

/** 只认宽度条件；别的条件（主题、减少动态效果）当作不满足 */
function conditionMatches(
  condition: string,
  widths: { container: Record<string, number>; viewport: number },
): boolean {
  let match = /^@container ([\w-]+) (.+)$/.exec(condition);
  let width: number | undefined;
  let query: string;
  if (match) {
    width = widths.container[match[1]!];
    query = match[2]!;
  } else if ((match = /^@media (.+)$/.exec(condition))) {
    width = widths.viewport;
    query = match[1]!;
  } else return false;
  if (width === undefined) return false;
  return query.split(/\s+and\s+/).every((part) => {
    const feature = /^\((min|max)-width:\s*(\d+)px\)$/.exec(part.trim());
    if (!feature) return false;
    return feature[1] === "min" ? width >= Number(feature[2]) : width <= Number(feature[2]);
  });
}

/** 照层叠规则算出这个选择器最后用的值（只看写的就是这个选择器的规则，一样具体，后写的赢） */
function computed(
  rules: Rule[],
  selector: string,
  prop: string,
  widths: { container: Record<string, number>; viewport: number },
): string | undefined {
  let value: string | undefined;
  for (const rule of rules) {
    if (!rule.selectors.includes(selector)) continue;
    if (!rule.conditions.every((condition) => conditionMatches(condition, widths))) continue;
    for (const declaration of rule.declarations)
      if (declaration.prop === prop) value = declaration.value;
  }
  return value;
}

describe("接入弹窗第一步：装了的、没装的两组列数一样", () => {
  const rules = parseRules(readFileSync(path.join(SRC, "styles", "dialogs.css"), "utf8"));
  const at = (container: number, viewport: number) => ({
    container: { "provider-choices": container },
    viewport,
  });

  it.each([
    ["宽屏 3 列", at(1100, 1440), "repeat(3, minmax(0, 1fr))"],
    ["中等宽度 2 列", at(760, 900), "repeat(2, minmax(0, 1fr))"],
    ["窄屏 1 列", at(358, 390), "minmax(0, 1fr)"],
    // 窗口比 430 宽、这一块又不到 520：以前只靠 @media (max-width: 430px) 排 1 列，这里会漏成 2 列
    ["这一块窄、窗口不算窄也是 1 列", at(470, 520), "minmax(0, 1fr)"],
  ])("%s", (_name, widths, columns) => {
    expect(computed(rules, ".provider-selector", "grid-template-columns", widths)).toBe(columns);
    expect(computed(rules, ".provider-missing-list", "grid-template-columns", widths)).toBe(
      columns,
    );
  });

  it("有进度、失败原因的卡片占满一行", () => {
    expect(computed(rules, ".provider-missing-card.wide", "grid-column", at(1100, 1440))).toBe(
      "1 / -1",
    );
  });
});
