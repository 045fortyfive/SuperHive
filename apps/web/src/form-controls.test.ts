import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 表单控件规范的防回归检查（规范见 input.tsx、select.tsx、styles/controls.css 和 docs/development.md「组件规范」）。
 * JSX 里不许写原生 select / 文字 input / textarea 由 eslint 的 no-restricted-syntax 管；这里管样式表：
 *
 * 1. 除 controls.css、select.css 外，样式表不许按标签给文字输入框、多行输入、下拉画外观（边框、底色、高度、
 *    内边距、字号、圆角、焦点框），只能改位置（margin、flex、宽度、grid）。滑块、文件选择不算。
 *    复选框、单选（input[type="checkbox|radio"]、.checkbox、.radio）同样只能改位置，看选择器最后一段真正选中的元素，
 *    「input:disabled + .文字」这种选的是旁边文字的不算。
 * 2. 统一控件的 class（.control、.select-trigger、.input-group、.readonly-value、.control-row…）在别的样式表里
 *    同样只能改位置；个别地方要压矮可以改 --control-height / --control-pad。
 * 3. 传给 <Input> / <TextArea> / <ReadonlyValue> / <Select> 的 className，在样式表里同样只能改位置。
 * 4. 旧的输入框、下拉 class（.model-picker-input、.model-filter-input…）不许再出现。
 */

/** 按标签选输入框、但不是表单输入框的地方：外观由所在区域自己画（appearance="plain"）。新增要写明为什么 */
const ALLOWED_TAG_SELECTORS = [
  // 消息输入区：<TextArea appearance="plain">，自动长高、和整块输入区一起设计
  /^\.composer textarea\b/,
  /^:root\[data-density="compact"\] \.composer textarea\b/,
  // 命令面板（跳转、快捷键）标题栏里的搜索：<Input appearance="plain">，和标题栏一起设计
  /^\.app-dialog-header input\[type="search"\]/,
  // 桌面端标题栏：输入控件不能拖动窗口（只写 -webkit-app-region，不画外观）
  /^\.desktop-titlebar\b/,
];

/** 只允许改位置的属性 */
const LAYOUT_PROPS = new Set([
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "margin-block",
  "flex",
  "flex-shrink",
  "flex-grow",
  "flex-basis",
  "align-self",
  "justify-self",
  "order",
  "width",
  "min-width",
  "max-width",
  "grid-column",
  "grid-row",
  "grid-area",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "z-index",
  "display",
  "visibility",
  "opacity",
  "-webkit-app-region",
  "app-region",
  // 多行输入框跟着内容长高时的上限：只管多高，不管长什么样（能不能拖用 <TextArea resize="none">）
  "max-height",
]);

const CONTROL_CLASSES =
  /\.(control|control-sm|control-lg|select-trigger|input-group|input-group-field|input-affix|input-clear|readonly-value|textarea|control-row|control-row-main|control-row-actions)(?![-\w])/;

const LEGACY_SELECTORS = [/\.model-picker-input\b/, /\.model-filter-(input|panel|list|custom)\b/];

/** 选择器里按标签选了文字输入框、多行输入或下拉（复选框、单选、滑块、文件选择除外） */
function targetsTextControl(selector: string): boolean {
  return selector.split(",").some((part) => {
    const plain = part.replace(/:(has|not|is|where)\([^)]*\)/g, "");
    if (/(^|[\s>+~])(textarea|select)(?![-\w])/.test(plain)) return true;
    const input = plain.match(/(^|[\s>+~])input((?:\[[^\]]*\]|[:.][-\w]+)*)/);
    if (!input) return false;
    return !/\[type="?(checkbox|radio|range|file|hidden|color)"?\]/.test(input[2] ?? "");
  });
}

const srcDir = path.resolve(import.meta.dirname);

function files(dir: string, test: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full, test);
    return test(name) ? [full] : [];
  });
}

const CONTROL_COMPONENTS = new Set([
  "Input",
  "TextArea",
  "ReadonlyValue",
  "Select",
  "Checkbox",
  "Radio",
]);

/** 传给统一控件的 className 里写死的词（字符串、模板字符串里的固定部分、条件表达式两边） */
function controlClassNames(): Set<string> {
  const names = new Set<string>();
  const words = (text: string) => {
    for (const word of text.split(/\s+/)) if (/^[a-z][-\w]*$/.test(word)) names.add(word);
  };
  const collect = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) words(node.text);
    else if (ts.isTemplateExpression(node)) {
      words(node.head.text);
      for (const span of node.templateSpans) {
        words(span.literal.text);
        collect(span.expression);
      }
    } else ts.forEachChild(node, collect);
  };
  for (const file of files(srcDir, (name) => /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        CONTROL_COMPONENTS.has(node.tagName.getText())
      ) {
        for (const item of node.attributes.properties)
          if (ts.isJsxAttribute(item) && item.name.getText() === "className" && item.initializer)
            collect(item.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return names;
}

/** 选择器最后一段（真正被选中的元素）是复选框或单选 */
function targetsToggle(part: string): boolean {
  const plain = part.replace(/:(has|not|is|where)\([^)]*\)/g, "");
  const subject = plain.split(/[\s>+~]+/).at(-1) ?? "";
  return (
    (/^input(?:\[[^\]]*\]|[:.][-\w]+)*$/.test(subject) &&
      /\[type="?(checkbox|radio)"?\]/.test(subject)) ||
    /\.(checkbox|radio)(?![-\w])/.test(subject)
  );
}

/** 选择器最后一段（真正被选中的元素）带了这些 class 之一 */
function subjectHasClass(part: string, names: Set<string>): boolean {
  const plain = part.replace(/:(has|not|is|where)\([^)]*\)/g, "");
  const subject = plain.split(/[\s>+~]+/).at(-1) ?? "";
  return [...subject.matchAll(/\.([-\w]+)/g)].some((match) => names.has(match[1]!));
}

function cssProblems(): string[] {
  const controlClasses = controlClassNames();
  const problems: string[] = [];
  for (const file of files(path.join(srcDir, "styles"), (name) => name.endsWith(".css"))) {
    // base.css 是全局的重置（字体继承、焦点框），controls.css / select.css 就是控件本身
    if (["base.css", "controls.css", "select.css"].includes(path.basename(file))) continue;
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1]!.trim().replace(/\s+/g, " ");
      if (selector.startsWith("@") || /^(from|to|\d+%)$/.test(selector)) continue;
      const where = `${path.relative(srcDir, file)}: ${selector}`;
      for (const legacy of LEGACY_SELECTORS)
        if (legacy.test(selector)) problems.push(`${where}（旧的输入框 / 下拉 class）`);
      const parts = selector
        .split(",")
        .map((part) => part.trim())
        .filter((part) => !ALLOWED_TAG_SELECTORS.some((allowed) => allowed.test(part)));
      const checked = parts.filter(
        (part) =>
          targetsTextControl(part) ||
          targetsToggle(part) ||
          CONTROL_CLASSES.test(part.replace(/:(has|not)\([^)]*\)/g, "")) ||
          subjectHasClass(part, controlClasses),
      );
      if (checked.length === 0) continue;
      // 勾选框是固定的 16px 小方框：宽度也算外观
      const toggle = checked.some(targetsToggle);
      for (const declaration of match[2]!.split(";")) {
        const prop = declaration.split(":")[0]!.trim();
        if (prop && !prop.startsWith("--") && !LAYOUT_PROPS.has(prop))
          problems.push(`${where}（改了输入框 / 下拉的外观：${prop}）`);
        else if (toggle && /^(min-|max-)?width$/.test(prop))
          problems.push(`${where}（改了复选框 / 单选的大小：${prop}）`);
      }
    }
  }
  return problems;
}

/** 套在 <label> 里的下拉：点标签文字会直接打开它（原生 select 只是聚焦），要改成 role="group" + aria-labelledby */
function selectsInsideLabels(): string[] {
  const found: string[] = [];
  for (const file of files(srcDir, (name) => /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node, insideLabel: boolean) => {
      const tag = ts.isJsxElement(node)
        ? node.openingElement.tagName.getText()
        : ts.isJsxSelfClosingElement(node)
          ? node.tagName.getText()
          : undefined;
      if (insideLabel && (tag === "Select" || tag === "ModelPicker")) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        found.push(`${path.relative(srcDir, file)}:${line + 1}`);
      }
      ts.forEachChild(node, (child) => visit(child, insideLabel || tag === "label"));
    };
    visit(source, false);
  }
  return found;
}

describe("表单控件规范", () => {
  it("下拉不套在 <label> 里", () => {
    expect(selectsInsideLabels()).toEqual([]);
  });

  it("样式表不另画输入框、下拉的外观", () => {
    expect(cssProblems()).toEqual([]);
  });

  it("能认出按标签选的文字输入框，放过复选框这类", () => {
    expect(targetsTextControl(".todos input")).toBe(true);
    expect(targetsTextControl(".room-field input:focus")).toBe(true);
    expect(targetsTextControl(".runtime-config-field select")).toBe(true);
    expect(targetsTextControl(".join-remote-dialog textarea")).toBe(true);
    expect(targetsTextControl('.mail-field input[type="email"]')).toBe(true);
    expect(targetsTextControl('.agent-mcp-list input[type="checkbox"]')).toBe(false);
    expect(targetsTextControl('.workspace-slider input[type="range"]')).toBe(false);
    expect(targetsTextControl(".settings-switch-row:has(input:checked)")).toBe(false);
    expect(targetsTextControl(".input-hint")).toBe(false);
  });

  it("能认出复选框、单选，只看真正选中的那一段", () => {
    expect(targetsToggle('.whiteboard-select input[type="checkbox"]')).toBe(true);
    expect(targetsToggle('.npm-update-choice input[type="radio"]:checked')).toBe(true);
    expect(targetsToggle(".todo-row .checkbox")).toBe(true);
    expect(targetsToggle('.agent-mcp-list input[type="checkbox"]:disabled + .agent-mcp-copy')).toBe(
      false,
    );
    expect(targetsToggle(".question-option:has(input:checked)")).toBe(false);
    expect(targetsToggle('.workspace-slider input[type="range"]')).toBe(false);
  });
});
