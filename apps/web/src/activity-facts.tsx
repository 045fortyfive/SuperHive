import { Fragment } from "react";
import { fullMessageTime, type TimeOptions } from "./message-time";
import { Tooltip } from "./tooltip";

/**
 * 连接卡片底下那一行「最近收到 昨天 14:31 · 最近推送成功 14:20 · 待发 3 条」（飞书、微信、邮箱都用）：
 * 带时间的那段悬停看完整日期，和消息流的悬停一个写法
 */
export function ActivityFacts({
  className,
  facts,
  options,
}: {
  className: string;
  facts: ReadonlyArray<{ text: string; at?: string | undefined }>;
  options: Omit<TimeOptions, "now">;
}) {
  return (
    <p className={className}>
      {facts.map((fact, index) => (
        <Fragment key={index}>
          {index > 0 && " · "}
          {fact.at ? (
            <Tooltip content={fullMessageTime(fact.at, options)}>
              <span>{fact.text}</span>
            </Tooltip>
          ) : (
            fact.text
          )}
        </Fragment>
      ))}
    </p>
  );
}
