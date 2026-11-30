import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 滚动条样式只写在 base.css 一处（规则说明见 base.css 开头）：
 * - 悬浮滚动条（overlay）：@layer scrollbars 里给所有元素 scrollbar-width: thin + 主题色，
 *   组件里写的 scrollbar-width: none 不论权重都优先；
 * - 常驻滚动条（classic）：::-webkit-scrollbar 自绘细条。
 * 其它地方不许再写 scrollbar-width（none 除外）、scrollbar-color、::-webkit-scrollbar（只能 display: none 隐藏）：
 * 零散的写法会让某块区域单独变样，classic 下写了标准属性还会顶掉自绘细条（新版 Chrome 以标准属性为准）。
 */
const SRC = path.resolve(import.meta.dirname, "..");
const BASE = path.join(SRC, "styles", "base.css");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return sourceFiles(file);
    if (/\.test\.|\.d\.ts$/.test(name)) return [];
    return /\.(css|tsx?)$/.test(name) ? [file] : [];
  });
}

/** 去掉注释后按「选择器 { 声明 }」切开（只看最内层块，@media 里的规则也能切到） */
function rules(css: string): Array<{ selector: string; body: string }> {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1]!.trim(),
    body: match[2]!.trim(),
  }));
}

describe("滚动条样式只在 base.css 一处", () => {
  it("其它样式表和组件里没有零散的滚动条写法（隐藏滚动条除外）", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      if (file === BASE) continue;
      // Word 预览的 iframe 是独立文档，base.css 进不去，在那里照着写一份（下面单独核对）
      if (file.endsWith(path.join("office-preview", "docx-view.tsx"))) continue;
      const text = readFileSync(file, "utf8");
      const rel = path.relative(SRC, file);
      if (file.endsWith(".css")) {
        for (const { selector, body } of rules(text)) {
          if (/::-webkit-scrollbar/.test(selector) && body.replace(/\s/g, "") !== "display:none;")
            offenders.push(`${rel}: ${selector}`);
          for (const [, prop, value] of body.matchAll(
            /(scrollbar-width|scrollbar-color)\s*:\s*([^;]+)/g,
          ))
            if (!(prop === "scrollbar-width" && value!.trim() === "none"))
              offenders.push(`${rel}: ${selector} { ${prop}: ${value} }`);
        }
      } else {
        for (const [match] of text.matchAll(/scrollbar(Width|Color)\s*:\s*["'][^"']*["']/g))
          if (!/["']none["']/.test(match)) offenders.push(`${rel}: ${match}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("悬浮滚动条：所有元素（含 shadow root 里的消息内容）都是 thin + 主题色，放在 @layer 里", () => {
    const css = readFileSync(BASE, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const layer = /@layer scrollbars\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    const [rule] = rules(layer);
    expect(rule?.selector.split(/\s*,\s*/)).toEqual([
      ':root[data-scrollbars="overlay"]',
      ':root[data-scrollbars="overlay"] *',
      ':host([data-scrollbars="overlay"]) *',
    ]);
    expect(rule?.body).toContain("scrollbar-width: thin");
    expect(rule?.body).toContain("scrollbar-color: var(--scrollbar-thumb) transparent");
    // 悬浮滚动条不能自绘：一写 ::-webkit-scrollbar 就变成常显，对话流还会滚动发卡
    for (const { selector } of rules(css))
      if (selector.includes("::-webkit-scrollbar"))
        expect(
          selector.split(/\s*,\s*/).every((part) => part.includes('[data-scrollbars="classic"]')),
        ).toBe(true);
  });

  it("常驻滚动条：base.css 只用 ::-webkit-scrollbar 自绘，不写标准属性（只有 Firefox 兜底）", () => {
    const css = readFileSync(BASE, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const outside = css.replace(/@layer scrollbars\s*\{[\s\S]*?\n\}/, "");
    const standard = /@supports not selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?\n\}/;
    expect(outside.replace(standard, "")).not.toMatch(/scrollbar-(width|color)\s*:/);
    expect(outside).toMatch(standard);
  });

  it("Word 预览的 iframe 里照着写了两套：常驻自绘细条，悬浮只用标准属性", () => {
    const text = readFileSync(path.join(SRC, "office-preview", "docx-view.tsx"), "utf8");
    expect(text).toMatch(/classicScrollbars\s*\?\s*\[\s*"::-webkit-scrollbar\{width:10px/);
    expect(text).toContain(": [`*{scrollbar-width:thin;scrollbar-color:${thumb} transparent}`]");
  });
});
