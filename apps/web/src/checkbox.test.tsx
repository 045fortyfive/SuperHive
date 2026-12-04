// @vitest-environment jsdom
import { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Checkbox, Radio } from "./checkbox";

afterEach(cleanup);

describe("Checkbox / Radio", () => {
  it("是原生的复选框（label、键盘、表单都照常），外观换成统一的 class", () => {
    const onChange = vi.fn();
    const ref = createRef<HTMLInputElement>();
    render(
      <label>
        <Checkbox ref={ref} className="todo-check" checked={false} onChange={onChange} />
        同时归档白板
      </label>,
    );
    const box = screen.getByRole("checkbox", { name: "同时归档白板" }) as HTMLInputElement;
    expect(box).toBe(ref.current);
    expect(box.type).toBe("checkbox");
    expect(box.className).toBe("checkbox todo-check");
    // 点外面包的文字也能勾
    fireEvent.click(screen.getByText("同时归档白板"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0].target).toBe(box);
  });

  it("禁用、只读展示照原生属性走（markdown 任务列表的勾选框就是 disabled）", () => {
    render(<Checkbox aria-label="完成" disabled readOnly checked />);
    const box = screen.getByRole("checkbox", { name: "完成" }) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect(box.checked).toBe(true);
    expect(box.className).toBe("checkbox");
  });

  it("单选同一个 name 一组，选中一个另一个自动取消", () => {
    render(
      <fieldset>
        <label>
          <Radio name="choice" defaultChecked />
          等任务完成后更新
        </label>
        <label>
          <Radio name="choice" />
          现在更新
        </label>
      </fieldset>,
    );
    const [wait, now] = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(wait!.className).toBe("radio");
    expect(wait!.checked).toBe(true);
    fireEvent.click(screen.getByText("现在更新"));
    expect(now!.checked).toBe(true);
    expect(wait!.checked).toBe(false);
  });
});
