import { moveRadioSelection } from "./ui-utils";
import { Pressable } from "./pressable";

export type SegmentedOption<T extends string = string> = { value: T; label: string };

/**
 * 分段单选（灰色轨道 + 白色滑块）：
 * - full：和邀请弹窗「有效期」同款，铺满一行（样式在 invites.css 的 .duration-segments）
 * - compact：设置页一行右边的小号（样式在 settings.css 的 .compact-choice）
 *
 * 键盘按 WAI-ARIA 单选组：Tab 只停在选中的那一项，←→ / ↑↓ 换选项。
 */
export function Segmented<T extends string = string>({
  value,
  options,
  onChange,
  variant = "full",
  className,
  ...aria
}: {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  variant?: "full" | "compact";
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const checkedIndex = options.findIndex((option) => option.value === value);
  const base = variant === "full" ? "duration-segments" : "compact-choice";
  const onClass = variant === "full" ? "on" : "active";
  return (
    <div
      className={className ? `${base} ${className}` : base}
      role="radiogroup"
      {...aria}
      onKeyDown={(event) =>
        moveRadioSelection(event, checkedIndex, (index) => onChange(options[index]!.value))
      }
    >
      {options.map((option, index) => {
        const on = index === checkedIndex;
        return (
          <Pressable
            key={option.value}
            role="radio"
            aria-checked={on}
            tabIndex={on || (checkedIndex < 0 && index === 0) ? 0 : -1}
            className={on ? onClass : ""}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </Pressable>
        );
      })}
    </div>
  );
}
