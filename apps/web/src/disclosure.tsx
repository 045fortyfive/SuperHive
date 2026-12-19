import type { DetailsHTMLAttributes, ReactNode, Ref } from "react";

export type DisclosureProps = Omit<DetailsHTMLAttributes<HTMLDetailsElement>, "title"> & {
  /** 点了展开、收起的那一行 */
  summary: ReactNode;
  /** 给 <summary> 的 class（那一行自己有排版时用） */
  summaryClassName?: string;
  /** 给 <summary> 的 id（外层用 aria-labelledby 指向它时） */
  summaryId?: string;
  /**
   * 行首的小箭头（收起朝右、展开朝下）。那一行自己画了展开标记（比如右边的箭头、整行底色）时写 false；
   * 不管写不写，浏览器自带的黑三角都不出
   */
  chevron?: boolean;
  ref?: Ref<HTMLDetailsElement>;
};

/**
 * 折叠块：替代手写的 <details> / <summary>（eslint 拦住别处的写法）。
 *
 *   <Disclosure summary={t("技术细节")} className="invocation-details-metadata">…</Disclosure>
 *
 * - 浏览器自带的黑三角各家长得不一样、不跟主题，这里统一去掉，换成跟着文字颜色的小箭头，展开时转 90°；
 * - 还是原生的 <details>：Enter、空格、点击展开收起，open / onToggle 照常用，读屏念「已展开 / 已收起」；
 * - 键盘聚焦沿用 base.css 的底部短线。
 */
export function Disclosure({
  summary,
  summaryClassName,
  summaryId,
  chevron = true,
  className,
  children,
  ref,
  ...rest
}: DisclosureProps) {
  return (
    <details ref={ref} className={className ? `disclosure ${className}` : "disclosure"} {...rest}>
      <summary
        id={summaryId}
        className={
          summaryClassName ? `disclosure-summary ${summaryClassName}` : "disclosure-summary"
        }
      >
        {chevron && (
          <svg
            className="disclosure-chevron"
            viewBox="0 0 16 16"
            width="12"
            height="12"
            aria-hidden="true"
          >
            <path
              d="m6 4 4 4-4 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
        {summary}
      </summary>
      {children}
    </details>
  );
}
