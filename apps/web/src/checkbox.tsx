import type { InputHTMLAttributes, Ref } from "react";

/**
 * 复选框、单选规范（外观见 styles/controls.css，和输入框同一套边框、底色、悬停、禁用）。
 * 全项目的勾选一律用这里的组件，不写原生 <input type="checkbox|radio">，也不在各自的样式表里另画：
 *
 *   <label className="xxx-check">
 *     <Checkbox checked={on} onChange={(event) => setOn(event.target.checked)} />
 *     {t("同时归档当前白板")}
 *   </label>
 *   <Radio name="choice" checked={choice === "wait"} onChange={() => setChoice("wait")} />
 *
 * - 16px 小方框（单选是圆）；勾上填强调色、白勾；禁用变淡、不能点；键盘 Tab 过来时有一圈灰框（base.css）；
 * - 文字写在外面包的 <label> 里（点文字也能勾），没有可见文字时给 aria-label；
 * - 在自己的样式表里只改位置（margin、align-self、flex），不改大小、颜色；
 * - 开关（右边一个滑块的「启用 / 停用」）不是复选框，用 role="switch" 的按钮。
 */
export type CheckboxProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "type" | "size" | "title"
> & {
  ref?: Ref<HTMLInputElement>;
};

function classes(...parts: Array<string | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function Checkbox({ className, ref, ...rest }: CheckboxProps) {
  return <input ref={ref} type="checkbox" className={classes("checkbox", className)} {...rest} />;
}

export function Radio({ className, ref, ...rest }: CheckboxProps) {
  return <input ref={ref} type="radio" className={classes("radio", className)} {...rest} />;
}
