import { IM_CHANNEL_LABELS } from "./im-api";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import { foldSummary } from "./chatter-fold";
import type { TimelineEntry } from "./timeline";
import { fullTimeRange, timeRangeLabel, type TimeOptions } from "./message-time";

/**
 * 一段连续的飞书群闲聊折成的一行：「群聊 23 条 · 张三、李四等 5 人 · 14:02–14:10」，整行点了展开、收起。
 * 不是今天的时间前面带上哪天（昨天 14:02–14:10），悬停时提示第一行写完整日期。窄屏放不下时先省略人名，条数、时间、展开留着
 */
export function ChatterFold({
  entries,
  open,
  onToggle,
  timeOptions,
}: {
  entries: readonly TimelineEntry[];
  open: boolean;
  onToggle: () => void;
  timeOptions: TimeOptions;
}) {
  const { count, names, people, from, to } = foldSummary(entries);
  const channel = entries[0]?.message.via?.channel ?? "feishu";
  const who =
    people > names.length
      ? t("{0}等 {1} 人", { 0: names.join(t("、")), 1: people })
      : names.join(t("、"));
  return (
    <div className={`chatter-fold${open ? " open" : ""}`}>
      <Tooltip
        content={`${fullTimeRange(from, to, timeOptions)}\n${t(
          "{0}群里没 @机器人、也不是冲着你或 Agent 的消息，默认折起来，不算未读",
          { 0: IM_CHANNEL_LABELS[channel] },
        )}`}
      >
        <Pressable className="chatter-fold-toggle" aria-expanded={open} onClick={onToggle}>
          <Icon name="message" size={13} />
          <span className="chatter-fold-count">{t("群聊 {0} 条", { 0: count })}</span>
          <span className="chatter-fold-names">· {who}</span>
          <span className="chatter-fold-time">· {timeRangeLabel(from, to, timeOptions)}</span>
          <span className="chatter-fold-action">{open ? t("收起") : t("展开")}</span>
        </Pressable>
      </Tooltip>
    </div>
  );
}
