// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "./button";
import { ControlRow } from "./control-row";
import { Input, ReadonlyValue, TextArea } from "./input";
import { hoverTooltip } from "./test-hover";

afterEach(cleanup);

describe("Input", () => {
  it("默认 md 32px 的方框；sm / lg 和按钮一一对应；ControlRow 里跟着它", () => {
    render(
      <>
        <Input aria-label="默认" />
        <Input aria-label="小" size="sm" />
        <Input aria-label="大" size="lg" />
        <ControlRow size="lg">
          <Input aria-label="一行里" />
          <Button>取消</Button>
          <Button variant="primary">保存</Button>
        </ControlRow>
      </>,
    );
    const md = screen.getByRole("textbox", { name: "默认" });
    expect(md.className.split(" ")).toEqual(["control", "input"]);
    expect(md.getAttribute("type")).toBe("text");
    expect(screen.getByRole("textbox", { name: "小" }).className).toContain("control-sm");
    expect(screen.getByRole("textbox", { name: "大" }).className).toContain("control-lg");
    expect(screen.getByRole("textbox", { name: "一行里" }).className).toContain("control-lg");
    expect(screen.getByRole("button", { name: "取消" }).className).toContain("btn-lg");
    expect(screen.getByRole("button", { name: "保存" }).className).toContain("btn-lg");
  });

  it("出错时标红并带 aria-invalid；禁用照常", () => {
    render(<Input aria-label="密码" type="password" invalid disabled />);
    const input = screen.getByLabelText("密码");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.className).toContain("control-invalid");
    expect((input as HTMLInputElement).disabled).toBe(true);
  });

  it("前后缀放进同一个方框，点框里空白处光标进输入框；有内容时能清除", () => {
    function Search() {
      const [query, setQuery] = useState("hive");
      return (
        <Input
          aria-label="搜索"
          type="search"
          prefix={<span data-testid="icon">🔍</span>}
          suffix="项"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
        />
      );
    }
    render(<Search />);
    const input = screen.getByRole("searchbox", { name: "搜索" }) as HTMLInputElement;
    const box = input.parentElement!;
    expect(box.className.split(" ")).toEqual(["control", "input-group"]);
    expect(input.className).toBe("input-group-field");
    fireEvent.mouseDown(screen.getByTestId("icon"));
    expect(document.activeElement).toBe(input);
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    // 空了就不再出「清除」
    expect(screen.queryByRole("button", { name: "清除" })).toBeNull();
  });

  it("plain 没有方框，只给命令面板、消息输入区", () => {
    render(<Input aria-label="跳转" type="search" appearance="plain" className="goto" />);
    const input = screen.getByRole("searchbox", { name: "跳转" });
    expect(input.className).toBe("input-plain goto");
  });

  it("只填数字的框：tabular 等宽数字（价格、时长），code 再拉开字距（配对码）；前后缀的框也一样", () => {
    render(
      <>
        <Input aria-label="单价" type="number" numeric="tabular" />
        <Input aria-label="配对码" numeric="code" />
        <Input aria-label="时长" numeric="tabular" prefix="−" suffix="+" />
      </>,
    );
    expect(screen.getByRole("spinbutton", { name: "单价" }).className.split(" ")).toEqual([
      "control",
      "input",
      "control-numeric",
    ]);
    const code = screen.getByRole("textbox", { name: "配对码" });
    expect(code.className).toContain("control-numeric control-code");
    expect(code.hasAttribute("numeric")).toBe(false);
    const group = screen.getByRole("textbox", { name: "时长" }).closest(".input-group")!;
    expect(group.className).toContain("control-numeric");
  });
});

describe("TextArea", () => {
  it("和输入框同一个方框，默认 3 行；等宽字只在要求时用", () => {
    render(
      <>
        <TextArea aria-label="说明" />
        <TextArea aria-label="JSON" monospace rows={6} />
      </>,
    );
    const text = screen.getByRole("textbox", { name: "说明" });
    expect(text.className.split(" ")).toEqual(["control", "textarea"]);
    expect(text.getAttribute("rows")).toBe("3");
    const json = screen.getByRole("textbox", { name: "JSON" });
    expect(json.className).toContain("control-mono");
    expect(json.getAttribute("rows")).toBe("6");
  });

  it("默认能竖着拉；跟着内容自己长高的用 resize=none（加 textarea-fixed，不能拖）", () => {
    render(
      <>
        <TextArea aria-label="说明" />
        <TextArea aria-label="其它" resize="none" rows={1} />
      </>,
    );
    expect(screen.getByRole("textbox", { name: "说明" }).className).not.toContain("textarea-fixed");
    const other = screen.getByRole("textbox", { name: "其它" });
    expect(other.className).toContain("textarea-fixed");
    expect(other.hasAttribute("resize")).toBe(false);
  });
});

describe("ReadonlyValue", () => {
  it("打码的值放进同一个方框、正常字体（不是 code），被截断了悬停看全", async () => {
    render(<ReadonlyValue data-testid="key">sk-d••••6789</ReadonlyValue>);
    const value = screen.getByTestId("key");
    expect(value.tagName).toBe("SPAN");
    expect(value.className.split(" ")).toEqual(["control", "readonly-value"]);
    expect(value.className).not.toContain("control-mono");
    expect(value.hasAttribute("title")).toBe(false);
    expect(value.querySelector("code")).toBeNull();
    const text = value.querySelector<HTMLElement>(".readonly-value-text")!;
    text.style.display = "block";
    // 放得下时悬停不出提示
    expect(await hoverTooltip(text)).toBeNull();
    Object.defineProperty(text, "scrollWidth", { configurable: true, value: 300 });
    Object.defineProperty(text, "clientWidth", { configurable: true, value: 100 });
    expect(await hoverTooltip(text)).toBe("sk-d••••6789");
  });

  it("写了 title 就整块悬停出这段说明", async () => {
    render(
      <ReadonlyValue data-testid="url" title="Server 所在电脑的地址">
        http://127.0.0.1:8787
      </ReadonlyValue>,
    );
    const value = screen.getByTestId("url");
    expect(value.hasAttribute("title")).toBe(false);
    expect(await hoverTooltip(value)).toBe("Server 所在电脑的地址");
  });
});

describe("ControlRow", () => {
  it("第一个是控件，后面的按钮放进一组（窄屏整组换行）；空的条件按钮不占位", () => {
    const { container } = render(
      <ControlRow>
        <Input aria-label="key" />
        {false}
        <Button>更换</Button>
      </ControlRow>,
    );
    const row = container.querySelector(".control-row")!;
    expect(row.querySelector(".control-row-main input")).toBeTruthy();
    const actions = row.querySelector(".control-row-actions")!;
    expect(actions.children).toHaveLength(1);
    // 默认 md：按钮不用写 size
    expect(screen.getByRole("button", { name: "更换" }).className).not.toContain("btn-sm");
  });
});
