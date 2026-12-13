// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichComposer from "./rich-composer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderComposer() {
  const onChange = vi.fn<(value: string) => void>();
  const view = render(
    <RichComposer
      value=""
      onChange={onChange}
      onMentionContext={() => undefined}
      onKeyDown={() => false}
      onPasteFiles={() => undefined}
      handleRef={() => undefined}
      placeholder=""
      expanded={false}
      ariaLabel="消息"
      ariaExpanded={false}
      newlineOnEnter={false}
    />,
  );
  const dom = view.container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror")!;
  return { dom, editor: dom.editor!, onChange };
}

/** jsdom 没有 ClipboardEvent / DataTransfer：只给出编辑器用到的几样 */
function pasteText(target: HTMLElement, text: string) {
  fireEvent.paste(target, {
    clipboardData: {
      files: [],
      types: ["text/plain"],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
}

describe("RichComposer paste", () => {
  it("粘贴加粗、斜体、删除线、链接里套行内代码的 Markdown：整段进来，发出去和原文一样", () => {
    // 从终端、编辑器复制的 Agent 回复里很常见；以前抛 RangeError，什么都没粘进来
    const text = [
      "前面 **加粗 `x` 加粗** 后面",
      "",
      "- **`code`**",
      "- *`x`* 和 ~~`y`~~",
      "",
      "见 [`README.md`](https://example.com/readme)",
    ].join("\n");
    const { dom, onChange } = renderComposer();
    pasteText(dom, text);
    expect(onChange).toHaveBeenLastCalledWith(text);
    expect(dom.querySelector("strong > code")?.textContent).toBe("x");
    expect(dom.querySelector("a > code")?.textContent).toBe("README.md");
  });

  it("按 Markdown 插不进去时报成故障，内容按纯文字粘进来，不整段丢掉", () => {
    const reportError = vi.fn();
    vi.stubGlobal("reportError", reportError);
    const { dom, editor, onChange } = renderComposer();
    const failure = new RangeError("parse failed");
    vi.spyOn(editor.markdown!, "parse").mockImplementation(() => {
      throw failure;
    });
    pasteText(dom, "第一行\n第二行 `x`");
    expect(reportError).toHaveBeenCalledWith(failure);
    expect(onChange).toHaveBeenLastCalledWith("第一行\n\n第二行 `x`");
  });
});
