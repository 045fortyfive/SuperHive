import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 网页里的原生元素一律不用 title 做悬停提示，包 <Tooltip>（tooltip.tsx）：原生 title 是系统黄框、
 * 要停一会儿才出、不跟主题，键盘聚焦和触屏都看不到。eslint 也拦（no-restricted-syntax），这里再兜一层，
 * 并核对豁免表没有过期的。
 *
 * - 被截断的文字（文件名、路径、分支名）：<Tooltip content={name} overflowOnly>，真被截断了才出；
 * - 徽标、状态点、时间戳上的补充说明：<Tooltip content=…>，拿不到焦点的元素旁边不加隐藏说明；
 * - <iframe title> 是给读屏的框架名，无障碍规范要求写，不拦；svg 里的 <title> 是子元素，也不归这里管；
 * - 组件自己的 title 属性（<SheetPanel title>、<EmptyState title>）是标题文字，不是原生 title，不查；
 *   Pressable、Button、Input 这些会把属性落到原生元素上的组件，类型里去掉了 title。
 *
 * 确实只能用原生 title 时，加进下面的 ALLOWED 并写清理由，键是「文件:title 的原文」。
 */
const ALLOWED: Record<string, string> = {};

const srcDir = import.meta.dirname;
/** 不归这里管的原生元素 */
const EXEMPT_TAGS = new Set(["iframe"]);
/** 把属性原样落到原生元素上的组件：展开进去的 title 一样会变成原生 title */
const FORWARDING = new Set([
  "Pressable",
  "Button",
  "IconButton",
  "Input",
  "TextArea",
  "Checkbox",
  "Radio",
]);

/** 展开的表达式里（含条件表达式两边、括号）有没有写 title 的对象字面量 */
function spreadTitle(expression: ts.Expression): ts.PropertyAssignment | undefined {
  if (ts.isParenthesizedExpression(expression)) return spreadTitle(expression.expression);
  if (ts.isConditionalExpression(expression))
    return spreadTitle(expression.whenTrue) ?? spreadTitle(expression.whenFalse);
  if (ts.isBinaryExpression(expression)) return spreadTitle(expression.right);
  if (!ts.isObjectLiteralExpression(expression)) return undefined;
  return expression.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && property.name.getText().replace(/["']/g, "") === "title",
  );
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return name.endsWith(".tsx") && !name.endsWith(".test.tsx") ? [full] : [];
  });
}

function attribute(node: ts.JsxOpeningLikeElement, name: string) {
  return node.attributes.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

/** 一个文件里原生元素上的 title */
function titlesIn(relative: string, text: string) {
  const found: { key: string; where: string }[] = [];
  const source = ts.createSourceFile(
    relative,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      const title = attribute(node, "title");
      // 只有小写开头的是原生元素
      if (title && /^[a-z]/.test(tag) && !EXEMPT_TAGS.has(tag)) {
        const line = source.getLineAndCharacterOfPosition(title.getStart()).line + 1;
        const value = title.initializer?.getText().replace(/\s+/g, " ") ?? "";
        found.push({ key: `${relative}:${value}`, where: `${relative}:${line} <${tag}>` });
      }
      // {...(pinned ? { title: … } : {})} 这种展开写法 eslint 和类型都拦不住：原生元素和会把属性落到
      // 原生元素上的组件，展开的对象字面量里也不许有 title
      if ((/^[a-z]/.test(tag) && !EXEMPT_TAGS.has(tag)) || FORWARDING.has(tag)) {
        for (const spread of node.attributes.properties.filter(ts.isJsxSpreadAttribute)) {
          const hit = spreadTitle(spread.expression);
          if (!hit) continue;
          const line = source.getLineAndCharacterOfPosition(hit.getStart()).line + 1;
          const value = hit.initializer.getText().replace(/\s+/g, " ");
          found.push({ key: `${relative}:${value}`, where: `${relative}:${line} <${tag} {...}>` });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("native title", () => {
  const found = sourceFiles(srcDir).flatMap((file) =>
    titlesIn(path.relative(srcDir, file), readFileSync(file, "utf8")),
  );

  it("is not used on native elements; wrap them in <Tooltip>", () => {
    const offending = found.filter((item) => !(item.key in ALLOWED)).map((item) => item.where);
    expect(offending, "去掉 title，改用 <Tooltip content=…>，按钮名字用 aria-label").toEqual([]);
  });

  it("has no stale or unexplained exemptions", () => {
    const used = new Set(found.map((item) => item.key));
    expect(Object.keys(ALLOWED).filter((key) => !used.has(key))).toEqual([]);
    expect(Object.entries(ALLOWED).filter(([, reason]) => !reason.trim())).toEqual([]);
  });

  it("catches titles on every native element except iframe", () => {
    expect(sourceFiles(srcDir).length).toBeGreaterThan(50);
    const probe = titlesIn(
      "probe.tsx",
      `<>
        <button title="关闭" aria-label="关闭" />
        <div role="button" title={hint} />
        <select title="筛选" />
        <span title={name}>{name}</span>
        <time title={full}>{short}</time>
        <iframe title="预览" />
        <svg><title>图标</title></svg>
        <SheetPanel title="产物" />
        <Pressable {...(pinned ? { title: "已置顶" } : {})} />
        <div {...(open && { title: hint })} />
        <SheetPanel {...{ title: "产物" }} />
      </>`,
    );
    expect(probe.map((item) => item.where)).toEqual([
      "probe.tsx:2 <button>",
      "probe.tsx:3 <div>",
      "probe.tsx:4 <select>",
      "probe.tsx:5 <span>",
      "probe.tsx:6 <time>",
      "probe.tsx:10 <Pressable {...}>",
      "probe.tsx:11 <div {...}>",
    ]);
  });
});
