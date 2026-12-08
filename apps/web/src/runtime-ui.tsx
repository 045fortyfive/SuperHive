import { useId, type ReactNode } from "react";
import "./styles/runtime-config.css";

/**
 * Agent CLI 配置详情里共用的两块：分组（标题、一句说明、右边的操作）和等数据时的加载占位。
 * 单独一个文件：配置面板和技能、供应商这些子面板都用，互相 import 不绕圈。
 */

/** 等数据时的占位：一个转圈加一句在读什么，下面几行灰条，一眼看出「在加载、要等一下」 */
export function RuntimeLoading({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className="runtime-loading" role="status" aria-live="polite">
      <div className="runtime-loading-head">
        <span className="runtime-spinner" aria-hidden="true" />
        <strong>{label}</strong>
      </div>
      <div className="runtime-skeleton" aria-hidden="true">
        {Array.from({ length: rows }, (_, index) => (
          <span key={index} />
        ))}
      </div>
    </div>
  );
}

/** 详情里的一块：标题、一句说明、右边的操作，下面是内容 */
export function ConfigSection({
  title,
  description,
  actions,
  children,
  className,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section
      className={className ? `runtime-section ${className}` : "runtime-section"}
      aria-labelledby={id}
    >
      <header className="runtime-section-head">
        <div>
          <h4 id={id}>{title}</h4>
          {description && <p>{description}</p>}
        </div>
        {actions && <div className="runtime-section-actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}
