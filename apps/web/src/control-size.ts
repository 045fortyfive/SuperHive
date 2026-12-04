import { createContext, useContext } from "react";

/**
 * 控件尺寸，按钮、输入框、下拉共用一套（规范见 docs/development.md「组件规范」）：
 * - md 32px：默认，弹窗、设置、面板里的表单都用它；
 * - sm 28px：只给密集的行（列表行里、卡片角上、工具条、筛选条）；
 * - lg 40px：只给登录、加入这类整页表单。
 * 同一行里的控件必须同一个尺寸：放进 <ControlRow>，里面的按钮、输入框、下拉自动跟着它的 size 走。
 */
export type ControlSize = "md" | "sm" | "lg";

export const ControlSizeContext = createContext<ControlSize | undefined>(undefined);

/** 组件自己写了 size 用自己的；没写就跟着外面的 <ControlRow>；都没有是 md */
export function useControlSize(size: ControlSize | undefined): ControlSize {
  const inherited = useContext(ControlSizeContext);
  return size ?? inherited ?? "md";
}

/** 方框的 class：.control 是输入框和下拉触发框共用的外观（styles/controls.css） */
export function controlClass(size: ControlSize, extra?: string): string {
  return ["control", size === "md" ? "" : `control-${size}`, extra ?? ""].filter(Boolean).join(" ");
}
