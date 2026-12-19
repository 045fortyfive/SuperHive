import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const styles = import.meta.dirname;
const base = readFileSync(path.join(styles, "base.css"), "utf8");

describe("键盘位置标记", () => {
  it("普通主题只在控件底部标记键盘位置，强制配色下才画系统轮廓", () => {
    const forced = /@media \(forced-colors: active\)\s*\{([\s\S]*?)\n\}/;
    expect(base.match(forced)?.[1]).toContain("outline: 2px solid Highlight");
    const normal = base.replace(forced, "");
    expect(normal).toMatch(/:focus-visible,[^{}]+\{\s*outline: none;/);
    expect(normal).toMatch(/body\[data-pointer-focus\]\s*\{\s*--focus-ink: transparent;/);
    const marker = normal.match(
      /([^{}]*:focus-visible[^{}]*)\{[^{}]*background-image: linear-gradient\(var\(--focus-ink/,
    );
    for (const target of ["button", "a[href]", "summary", '[tabindex="0"]']) {
      expect(marker?.[1]).toContain(target);
    }
    expect(normal).toContain("background-position: center bottom");
    expect(normal).toContain('input:is([type="checkbox"], [type="radio"]):focus-visible::after');
  });

  it("组件和加载页不能单独用描边或阴影加回焦点框", () => {
    const files = [
      ...readdirSync(styles).filter((name) => name.endsWith(".css")),
      "../../index.html",
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(path.join(styles, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!selector!.includes(":focus")) continue;
        for (const [, property, value] of body!.matchAll(/(outline|box-shadow)\s*:\s*([^;}]+)/g)) {
          if (value!.trim() === "none") continue;
          if (file === "base.css" && value!.includes("solid Highlight")) continue;
          // 输入区一直有 1px 边线，获得焦点时只加深已有的边线和投影。
          if (
            property === "box-shadow" &&
            selector!.trim() === ".composer-box:focus-within" &&
            value!.startsWith("0 0 0 1px var(--border-heavy),")
          )
            continue;
          offenders.push(`${file} ${selector!.trim()} ${property}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
