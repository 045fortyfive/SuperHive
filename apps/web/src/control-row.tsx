import { Children, type HTMLAttributes, type ReactNode } from "react";
import { ControlSizeContext, useControlSize, type ControlSize } from "./control-size";

/**
 * 「控件 + 按钮」放在同一行：[输入框或下拉][按钮][按钮]，一样高。
 *
 *   <ControlRow>
 *     <Input type="password" value={key} onChange={…} />
 *     <Button onClick={cancel}>{t("取消")}</Button>
 *     <Button variant="primary" onClick={save}>{t("保存")}</Button>
 *   </ControlRow>
 *
 * - 第一个子元素是控件，撑满剩下的宽度；后面的都是按钮，靠右排成一组；
 * - size（默认 md）传给里面所有的 Button / IconButton / Input / Select，不用再给按钮写 size="sm"；
 * - 一行放不下（控件窄于 --control-row-min，默认 160px）时，按钮整组换到下一行、靠右，不会拆开。
 */
export function ControlRow({
  size,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { size?: ControlSize; children: ReactNode }) {
  const resolved = useControlSize(size);
  const [control, ...actions] = Children.toArray(children);
  return (
    <ControlSizeContext.Provider value={resolved}>
      <div className={className ? `control-row ${className}` : "control-row"} {...rest}>
        <div className="control-row-main">{control}</div>
        {actions.length > 0 && <div className="control-row-actions">{actions}</div>}
      </div>
    </ControlSizeContext.Provider>
  );
}
