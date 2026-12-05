import { messageTimeLabel, messageTimeParts, type TimeOptions } from "./message-time";
import "./styles/time-text.css";

/**
 * 「昨天 14:31」这类时间的文字：哪天、几点各包一段，只在两段之间折行——
 * 窄格子里放不下时写成「Dec 3,」换行「11:47:03 PM」，不会把「PM」单独挤到下一行。
 * 要上下两行摆的（窄邮件卡片）把 .time-text-gap 藏起来、外层改成竖排就行。读出来的文字和 messageTimeLabel 一样
 */
export function TimeText({ iso, options }: { iso: string; options: TimeOptions }) {
  const label = messageTimeLabel(iso, options);
  const { day, clock } = messageTimeParts(iso, options);
  if (day === undefined || !label.startsWith(day) || !label.endsWith(clock))
    return <span className="time-text-part">{label}</span>;
  return (
    <>
      <span className="time-text-part time-text-day">{day}</span>
      <span className="time-text-gap">{label.slice(day.length, label.length - clock.length)}</span>
      <span className="time-text-part">{clock}</span>
    </>
  );
}
