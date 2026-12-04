import {
  useRef,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  type RefCallback,
  type TextareaHTMLAttributes,
} from "react";
import { controlClass, useControlSize, type ControlSize } from "./control-size";
import { t } from "./i18n";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";

/**
 * 输入框规范（外观见 styles/controls.css，和下拉 <Select> 的触发框同一个方框 .control）。
 * 全项目的文字输入一律用这里的组件，不写原生 <input> / <textarea>，也不在各自的样式表里另画输入框：
 *
 *   <Input value={name} onChange={(event) => setName(event.target.value)} placeholder={t("名字")} />
 *   <Input type="password" invalid={Boolean(error)} autoComplete="current-password" />
 *   <Input type="search" size="sm" prefix={<SearchIcon />} value={query} onClear={() => setQuery("")} />
 *   <TextArea rows={4} value={text} onChange={…} />
 *   <ReadonlyValue title={full}>sk-d••••6789</ReadonlyValue>
 *
 * - size：md 32px（默认）/ sm 28px（只给密集的行）/ lg 40px（只给登录这类整页表单），和按钮一一对应；
 *   和按钮放在同一行时用 <ControlRow>（control-row.tsx），尺寸跟着它走，不用每个手动配；
 * - type：text（默认）/ password / search / url / email / number / tel；复选框、单选、滑块、文件选择不归这里管；
 * - invalid：标红边框并带 aria-invalid；出错的原因写在下面的说明里，不要只靠颜色；
 * - prefix / suffix：框里左右两边的图标、单位；onClear：有内容时右边出一个「清除」小叉；
 * - monospace：只给命令、JSON、文件内容这类代码文本，普通的名字、地址、key 都用正常字体；
 * - numeric：只填数字的框。tabular 等宽数字（价格、数量、时长，上下几行的位数对得齐）；
 *   code 等宽数字再拉开字距（配对码、验证码，要一眼和对面的几位数对清）。字体还是正常字体，不是 monospace；
 * - 显示一个不能直接改的值（打码的 key、接口地址、生成的链接）用 <ReadonlyValue>：同一个方框、同一种字体，
 *   不要用 <code>（那是等宽字），也不要拿没有边框的裸文字凑。
 * - appearance="plain"：没有方框，只给「输入框本身就是整块区域」的地方——命令面板标题栏里的搜索、消息输入区；
 *   外观由那块区域自己的样式表画，表单里一律用默认的方框。
 * 宽度默认撑满所在的格子；要窄一点在自己的样式表里只改 width / flex 这类位置属性。
 */
export type InputType = "text" | "password" | "search" | "url" | "email" | "number" | "tel";

type ControlLook = {
  size?: ControlSize;
  /** box 方框（默认）/ plain 没有方框（命令面板的搜索、消息输入区，外观由所在区域画） */
  appearance?: "box" | "plain";
  /** 出错：红边框 + aria-invalid */
  invalid?: boolean;
  /** 等宽字：只给命令、JSON、文件内容 */
  monospace?: boolean;
  /** 数字外观：tabular 等宽数字（价格、数量、时长）/ code 等宽数字 + 拉开字距（配对码、验证码） */
  numeric?: "tabular" | "code";
};

export type InputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "size" | "type" | "prefix" | "title"
> &
  ControlLook & {
    type?: InputType;
    /** 框里左边的图标或文字（比如放大镜、「https://」） */
    prefix?: ReactNode;
    /** 框里右边的图标或单位（比如「秒」「%」） */
    suffix?: ReactNode;
    /** 有内容时右边显示「清除」，点了调用它（受控输入框才有效） */
    onClear?: () => void;
    ref?: Ref<HTMLInputElement>;
  };

function classes(...parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

export function Input({
  type = "text",
  size,
  appearance = "box",
  invalid = false,
  monospace = false,
  numeric,
  prefix,
  suffix,
  onClear,
  className,
  disabled,
  ref,
  ...rest
}: InputProps) {
  const resolved = useControlSize(size);
  const inner = useRef<HTMLInputElement | null>(null);
  const ariaInvalid = invalid || rest["aria-invalid"] || undefined;
  const look = classes(
    invalid && "control-invalid",
    monospace && "control-mono",
    numeric && `control-numeric${numeric === "code" ? " control-code" : ""}`,
  );
  const clearable =
    Boolean(onClear) && String(rest.value ?? "") !== "" && !disabled && !rest.readOnly;

  if (appearance === "plain") {
    return (
      <input
        ref={ref}
        type={type}
        className={classes("input-plain", className)}
        disabled={disabled}
        {...rest}
        aria-invalid={ariaInvalid}
      />
    );
  }

  if (prefix === undefined && suffix === undefined && !onClear) {
    return (
      <input
        ref={ref}
        type={type}
        className={controlClass(resolved, classes("input", look, className))}
        disabled={disabled}
        {...rest}
        aria-invalid={ariaInvalid}
      />
    );
  }

  const setRef: RefCallback<HTMLInputElement> = (element) => {
    inner.current = element;
    assignRef(ref, element);
  };
  // 点在框里的空白处（图标、单位上）也把光标放进输入框
  const focusField = (event: ReactMouseEvent<HTMLSpanElement>) => {
    if (event.target === inner.current || (event.target as Element).closest("button")) return;
    event.preventDefault();
    inner.current?.focus();
  };
  return (
    <span
      className={controlClass(
        resolved,
        classes("input-group", look, disabled && "control-disabled", className),
      )}
      onMouseDown={focusField}
    >
      {prefix !== undefined && <span className="input-affix">{prefix}</span>}
      <input
        ref={setRef}
        type={type}
        className="input-group-field"
        disabled={disabled}
        {...rest}
        aria-invalid={ariaInvalid}
      />
      {clearable && (
        <Pressable
          className="input-clear"
          aria-label={t("清除")}
          onClick={() => {
            onClear?.();
            inner.current?.focus();
          }}
        >
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path
              d="m4.5 4.5 7 7m0-7-7 7"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </Pressable>
      )}
      {suffix !== undefined && <span className="input-affix">{suffix}</span>}
    </span>
  );
}

export type TextAreaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "size" | "title"> &
  Omit<ControlLook, "numeric"> & {
    /** 能不能拖右下角改高度：vertical（默认）/ none（跟着内容自己长高的输入框，免得和代码算的高度打架） */
    resize?: "vertical" | "none";
    ref?: Ref<HTMLTextAreaElement>;
  };

/** 多行输入：方框、字号、边框和 Input 一样，高度按 rows，默认只能竖着拉 */
export function TextArea({
  size,
  appearance = "box",
  invalid = false,
  monospace = false,
  className,
  rows = 3,
  resize = "vertical",
  ref,
  ...rest
}: TextAreaProps) {
  const resolved = useControlSize(size);
  if (appearance === "plain") {
    return (
      <textarea
        ref={ref}
        rows={rows}
        className={classes("input-plain", className)}
        {...rest}
        aria-invalid={invalid || rest["aria-invalid"] || undefined}
      />
    );
  }
  return (
    <textarea
      ref={ref}
      rows={rows}
      className={controlClass(
        resolved,
        classes(
          "textarea",
          invalid && "control-invalid",
          monospace && "control-mono",
          resize === "none" && "textarea-fixed",
          className,
        ),
      )}
      {...rest}
      aria-invalid={invalid || rest["aria-invalid"] || undefined}
    />
  );
}

export type ReadonlyValueProps = HTMLAttributes<HTMLSpanElement> &
  Omit<ControlLook, "invalid" | "appearance" | "numeric"> & {
    children: ReactNode;
  };

/**
 * 只读展示一个值（打码的 key、接口地址、生成的链接）：和输入框同一个方框、同一种字体，太长省略，悬停看全。
 * 能改的话在旁边放「更换」按钮（一起放进 <ControlRow>），点了再换成 <Input>。
 */
export function ReadonlyValue({
  size,
  monospace = false,
  className,
  title,
  children,
  ...rest
}: ReadonlyValueProps) {
  const resolved = useControlSize(size);
  // 写了 title 就整块悬停出这段说明；没写时文字被省略号截断了才出全文
  return (
    <Tooltip content={title}>
      <span
        className={controlClass(
          resolved,
          classes("readonly-value", monospace && "control-mono", className),
        )}
        {...rest}
      >
        <Tooltip
          content={title === undefined && typeof children === "string" ? children : undefined}
          overflowOnly
        >
          <span className="readonly-value-text">{children}</span>
        </Tooltip>
      </span>
    </Tooltip>
  );
}
