import type { ButtonHTMLAttributes, Ref } from "react";

/** 不收原生 title：悬停说明用 <Tooltip> 包住（eslint 只认得出小写的原生元素，组件这里靠类型拦） */
export type PressableProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> & {
  ref?: Ref<HTMLButtonElement>;
};

/**
 * 没有外观的按压控件：网页里唯一直接写 <button> 的地方（eslint 拦住别处的 <button>）。
 *
 * 操作按钮（保存、取消、删除、图标按钮）用 button.tsx 的 <Button> / <IconButton>。这个只给本身就是
 * 一块可点区域、外观由所在组件的 class 画的东西用：列表行、卡片、菜单项、遮罩、分段和标签页、
 * 输入框里的小叉、顶栏和输入框工具条那套单独设计的图标键。
 *
 *   <Pressable className="room-item-main" onClick={open}>…</Pressable>
 *   <Pressable role="tab" aria-selected={on} onClick={select}>…</Pressable>
 *
 * - type 默认 "button"：放在 <form> 里也不会误提交；真要提交表单显式写 type="submit"；
 * - 键盘聚焦统一是 base.css 的淡灰 --focus-ring 框（不是浏览器的蓝框），禁用时鼠标是 not-allowed，
 *   不用各自再写 outline、cursor；变灰的样子由各自的 class 画；
 * - ref 照常转发（Tooltip、弹层要拿它定位）；回车、空格触发和 role、aria-* 都是原生 <button> 的行为。
 *
 * 新加的 className 要写进 button-usage.test.ts 的 RAW_BUTTON_CLASSES 并说明为什么不是按钮。
 */
export function Pressable({ type = "button", ref, ...rest }: PressableProps) {
  return <button ref={ref} type={type} {...rest} />;
}
