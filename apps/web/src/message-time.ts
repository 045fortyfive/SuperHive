import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { TimeFormat } from "./app-storage";
import { getLocale, type Locale } from "./i18n";

/**
 * 消息流里的时间（rd #12660）：今天的只写时分，别的天前面带上是哪天，和常见 IM 一样：
 *
 *   今天 14:31 · 昨天 14:31 · 前天 14:31 · 12月3日 14:31 · 2025年12月3日 14:31
 *   14:31 · Yesterday 14:31 · Dec 3, 14:31 · Dec 3, 2025, 14:31（英文没有「前天」，按日期写）
 *
 * 「今天」「昨天」按本地日历算，不是满 24 小时；都带上 now，测试和零点换天（useToday）都靠它。
 * 消息头、连续消息悬停的时间、房间提示、话题分隔线、日期分隔线、折叠行都走这里；
 * Agent 任务、调用详情、邮件提醒、连接器、代码面板、故障单、慢操作这些面板也用这一套，口径一致
 */
export type TimeOptions = {
  now: Date;
  /** 设置里的 12/24 小时制；system 跟随语言习惯 */
  timeFormat?: TimeFormat;
  locale?: Locale;
  /** 带上秒：慢操作、调用详情里的心跳和重试时间要精确到秒 */
  seconds?: boolean;
  /** 嵌在句子中间（「Started yesterday 14:31」）：英文的 Yesterday 不大写。中文没区别 */
  inSentence?: boolean;
  /**
   * false：不写今天、昨天、前天这种相对的词，和 now 同一天的只写时分，别的天写日期。
   * 导出去的东西（分享卡片）过几天再看，「昨天」就不对了
   */
  dayWords?: boolean;
};

const DAY_MS = 86_400_000;

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 是几天前：0 今天、1 昨天、2 前天；比 now 晚的是负数。按零点算（夏令时那天差 23、25 小时也算一天） */
export function daysAgo(date: Date, now: Date): number {
  return Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
}

function clockOf(date: Date, timeFormat: TimeFormat, locale: Locale, seconds = false): string {
  return date.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    ...(timeFormat === "system" ? {} : { hour12: timeFormat === "12h" }),
  });
}

/**
 * 这一天在当地语言里有没有专门的词：中文有今天、昨天、前天，英文只有 today、yesterday
 * （前天在英文里是「2 days ago」，带数字的不算，改写日期）。默认首字母大写放在句首，嵌在句子里的不大写
 */
function relativeDayWord(days: number, locale: Locale, inSentence = false): string | undefined {
  if (days < 0 || days > 2) return undefined;
  const word = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-days || 0, "day");
  if (/\d/.test(word)) return undefined;
  return inSentence ? word : word.charAt(0).toLocaleUpperCase(locale) + word.slice(1);
}

type DayName = { text: string; relative: boolean };

type DayNameOptions = {
  month?: "short" | "long";
  inSentence?: boolean | undefined;
  dayWords?: boolean | undefined;
};

function dayNameOf(
  date: Date,
  now: Date,
  locale: Locale,
  { month = "short", inSentence, dayWords = true }: DayNameOptions = {},
): DayName {
  const word = dayWords ? relativeDayWord(daysAgo(date, now), locale, inSentence) : undefined;
  if (word) return { text: word, relative: true };
  return {
    text: date.toLocaleDateString(locale, {
      ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
      month,
      day: "numeric",
    }),
    relative: false,
  };
}

/** 哪天和几点拼起来：英文日期后面用逗号（Dec 3, 14:31），Yesterday 后面和中文一样只空一格 */
function joinDay(day: DayName, clock: string, locale: Locale): string {
  return `${day.text}${locale === "en" && !day.relative ? ", " : " "}${clock}`;
}

/** 日期分隔线上写的：今天、昨天、前天、12月3日、2025年12月3日（英文写全月份名：December 3） */
export function dayLabel(iso: string, { now, locale = getLocale() }: TimeOptions): string {
  return dayNameOf(new Date(iso), now, locale, { month: "long" }).text;
}

/** 拆成哪天、几点两段：今天的没有 day。连续消息左边那一栏窄，两段上下摆 */
export function messageTimeParts(
  iso: string,
  { now, timeFormat = "system", locale = getLocale(), seconds, inSentence, dayWords }: TimeOptions,
): { day?: string; clock: string } {
  const date = new Date(iso);
  const clock = clockOf(date, timeFormat, locale, seconds);
  if (daysAgo(date, now) === 0) return { clock };
  return { day: dayNameOf(date, now, locale, { inSentence, dayWords }).text, clock };
}

/**
 * 消息流里显示的时间：14:31、昨天 14:31、前天 14:31、12月3日 14:31、2025年12月3日 14:31。
 * 面板里同样用它；seconds 带上秒（14:31:05），inSentence 嵌在句子里，dayWords: false 不写昨天前天
 */
export function messageTimeLabel(iso: string, options: TimeOptions): string {
  const {
    now,
    timeFormat = "system",
    locale = getLocale(),
    seconds,
    inSentence,
    dayWords,
  } = options;
  const date = new Date(iso);
  const clock = clockOf(date, timeFormat, locale, seconds);
  if (daysAgo(date, now) === 0) return clock;
  return joinDay(dayNameOf(date, now, locale, { inSentence, dayWords }), clock, locale);
}

/** 悬停看的完整日期时间：2026年12月4日 星期五 14:31；Friday, December 4, 2026 at 14:31 */
export function fullMessageTime(
  iso: string,
  { timeFormat = "system", locale = getLocale(), seconds }: Omit<TimeOptions, "now">,
): string {
  const date = new Date(iso);
  const clock = clockOf(date, timeFormat, locale, seconds);
  if (locale === "en") {
    return date.toLocaleString(locale, {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(seconds ? { second: "2-digit" } : {}),
      ...(timeFormat === "system" ? {} : { hour12: timeFormat === "12h" }),
    });
  }
  const day = date.toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" });
  return `${day} ${date.toLocaleDateString(locale, { weekday: "long" })} ${clock}`;
}

/**
 * 一段时间（群闲聊折叠行）：同一天的写成 14:35–14:39，不是今天的前面带上哪天（昨天 14:35–14:39）；
 * 跨天的两头都带上，今天也写出来：昨天 23:50–今天 00:10。起止是同一分钟就只写一个
 */
export function timeRangeLabel(fromIso: string, toIso: string, options: TimeOptions): string {
  const { now, timeFormat = "system", locale = getLocale() } = options;
  const from = new Date(fromIso);
  const to = new Date(toIso);
  if (startOfDay(from) === startOfDay(to)) {
    const start = messageTimeLabel(fromIso, options);
    const end = clockOf(to, timeFormat, locale);
    return end === clockOf(from, timeFormat, locale) ? start : `${start}–${end}`;
  }
  const withDay = (date: Date) =>
    joinDay(dayNameOf(date, now, locale), clockOf(date, timeFormat, locale), locale);
  return `${withDay(from)}–${withDay(to)}`;
}

/** 一段时间悬停看的完整写法：同一天的只写一遍日期，跨天的两头都写全 */
export function fullTimeRange(
  fromIso: string,
  toIso: string,
  options: Omit<TimeOptions, "now">,
): string {
  const { timeFormat = "system", locale = getLocale() } = options;
  const from = new Date(fromIso);
  const to = new Date(toIso);
  const start = fullMessageTime(fromIso, options);
  if (startOfDay(from) !== startOfDay(to)) return `${start} – ${fullMessageTime(toIso, options)}`;
  const end = clockOf(to, timeFormat, locale);
  return end === clockOf(from, timeFormat, locale) ? start : `${start}–${end}`;
}

/** 到下一个零点还有多久 */
function untilNextDay(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
}

/**
 * 现在是哪天：页面一直开着，过了零点返回新的 Date，用它算「今天」「昨天」的地方跟着重画——
 * 到零点定一次时，不按秒跑定时器。电脑睡着时定时器会晚醒，切回页面、窗口拿回焦点时也对一次
 */
export function useToday(): Date {
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      const now = new Date();
      if (startOfDay(now) !== startOfDay(today)) setToday(now);
      // 定时器早醒了几毫秒还在今天：接着等到零点
      else timer = setTimeout(check, untilNextDay(now));
    };
    timer = setTimeout(check, untilNextDay(new Date()));
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [today]);
  return today;
}

/** 设置里的 12/24 小时制：App 在最外层提供，各个面板用 useTimeFormat / useTimeOptions 读，不用一层层往下传 */
export const TimeFormatContext = createContext<TimeFormat>("system");

export function useTimeFormat(): TimeFormat {
  return useContext(TimeFormatContext);
}

/**
 * 面板里格式化时间用的选项：今天是哪天（过零点跟着换）加上设置里的 12/24 小时制。
 * 拿去给 messageTimeLabel、fullMessageTime，要带秒的写 { ...options, seconds: true }
 */
export function useTimeOptions(): TimeOptions {
  const now = useToday();
  const timeFormat = useTimeFormat();
  return useMemo(() => ({ now, timeFormat }), [now, timeFormat]);
}
