// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dayLabel,
  daysAgo,
  fullMessageTime,
  fullTimeRange,
  messageTimeLabel,
  messageTimeParts,
  timeRangeLabel,
  useToday,
} from "./message-time";

// 都用本地时间构造：测试机在哪个时区都一样
const at = (y: number, m: number, d: number, h = 14, min = 31) =>
  new Date(y, m - 1, d, h, min).toISOString();
const now = new Date(2026, 11, 5, 17, 13);
const zh = { now, timeFormat: "24h" as const, locale: "zh-CN" as const };
const en = { now, timeFormat: "24h" as const, locale: "en" as const };

describe("messageTimeLabel", () => {
  it("今天只写时分，昨天、前天带上那个词，今年更早写月日，往年带上年份", () => {
    expect(messageTimeLabel(at(2026, 12, 5), zh)).toBe("14:31");
    expect(messageTimeLabel(at(2026, 12, 4), zh)).toBe("昨天 14:31");
    expect(messageTimeLabel(at(2026, 12, 3), zh)).toBe("前天 14:31");
    expect(messageTimeLabel(at(2026, 12, 2), zh)).toBe("12月2日 14:31");
    expect(messageTimeLabel(at(2026, 11, 20), zh)).toBe("11月20日 14:31");
    expect(messageTimeLabel(at(2026, 1, 1), zh)).toBe("1月1日 14:31");
    expect(messageTimeLabel(at(2025, 12, 3), zh)).toBe("2025年12月3日 14:31");
  });

  it("英文：Yesterday 后面空一格，日期后面用逗号；英文没有前天，按日期写", () => {
    expect(messageTimeLabel(at(2026, 12, 5), en)).toBe("14:31");
    expect(messageTimeLabel(at(2026, 12, 4), en)).toBe("Yesterday 14:31");
    expect(messageTimeLabel(at(2026, 12, 3), en)).toBe("Dec 3, 14:31");
    expect(messageTimeLabel(at(2025, 12, 3), en)).toBe("Dec 3, 2025, 14:31");
  });

  it("跟着设置里的 12/24 小时制", () => {
    expect(messageTimeLabel(at(2026, 12, 5), { ...zh, timeFormat: "12h" })).toBe("下午02:31");
    expect(messageTimeLabel(at(2026, 12, 4), { ...zh, timeFormat: "12h" })).toBe("昨天 下午02:31");
    expect(messageTimeLabel(at(2026, 12, 4), { ...en, timeFormat: "12h" })).toBe(
      "Yesterday 02:31 PM",
    );
    expect(messageTimeLabel(at(2025, 12, 3), { ...en, timeFormat: "12h" })).toBe(
      "Dec 3, 2025, 02:31 PM",
    );
    // 跟随系统：英文按 12 小时、中文按 24 小时
    expect(messageTimeLabel(at(2026, 12, 4), { ...en, timeFormat: "system" })).toBe(
      "Yesterday 02:31 PM",
    );
    expect(messageTimeLabel(at(2026, 12, 4), { ...zh, timeFormat: "system" })).toBe("昨天 14:31");
  });

  it("按零点算哪天，不是满 24 小时：零点前一分钟是昨天，零点那一刻已经是今天", () => {
    const justAfterMidnight = new Date(2026, 11, 5, 0, 1);
    const options = { ...zh, now: justAfterMidnight };
    expect(messageTimeLabel(at(2026, 12, 4, 23, 59), options)).toBe("昨天 23:59");
    expect(messageTimeLabel(at(2026, 12, 5, 0, 0), options)).toBe("00:00");
    // 前天 00:00 到 now 已经超过 48 小时，照样是前天
    expect(messageTimeLabel(at(2026, 12, 3, 0, 0), options)).toBe("前天 00:00");
    // 晚上 23:59 看：今天早上 00:00 的还是今天
    const lateNight = { ...zh, now: new Date(2026, 11, 5, 23, 59) };
    expect(messageTimeLabel(at(2026, 12, 5, 0, 0), lateNight)).toBe("00:00");
    expect(messageTimeLabel(at(2026, 12, 4, 23, 59), lateNight)).toBe("昨天 23:59");
  });

  it("跨年：元旦看去年 12 月 31 日是昨天，更早的带上年份", () => {
    const newYear = { ...zh, now: new Date(2027, 0, 1, 9, 0) };
    expect(messageTimeLabel(at(2026, 12, 31, 22, 0), newYear)).toBe("昨天 22:00");
    expect(messageTimeLabel(at(2026, 12, 30, 22, 0), newYear)).toBe("前天 22:00");
    expect(messageTimeLabel(at(2026, 12, 29, 22, 0), newYear)).toBe("2026年12月29日 22:00");
    expect(messageTimeLabel(at(2026, 12, 29, 22, 0), { ...en, now: newYear.now })).toBe(
      "Dec 29, 2026, 22:00",
    );
  });

  it("比 now 晚（电脑时钟慢了）的写日期，不当成今天", () => {
    expect(messageTimeLabel(at(2026, 12, 6, 0, 5), zh)).toBe("12月6日 00:05");
  });
});

describe("daysAgo", () => {
  it("按本地日历数天", () => {
    expect(daysAgo(new Date(2026, 11, 5, 0, 0), now)).toBe(0);
    expect(daysAgo(new Date(2026, 11, 4, 23, 59), now)).toBe(1);
    expect(daysAgo(new Date(2026, 10, 5, 12, 0), now)).toBe(30);
    expect(daysAgo(new Date(2026, 11, 6, 0, 0), now)).toBe(-1);
  });
});

describe("messageTimeParts", () => {
  it("连续消息左边那一栏：今天的只有时分，别的天哪天、几点分两段", () => {
    expect(messageTimeParts(at(2026, 12, 5), zh)).toEqual({ clock: "14:31" });
    expect(messageTimeParts(at(2026, 12, 4), zh)).toEqual({ day: "昨天", clock: "14:31" });
    expect(messageTimeParts(at(2026, 12, 3), zh)).toEqual({ day: "前天", clock: "14:31" });
    expect(messageTimeParts(at(2025, 12, 3), zh)).toEqual({ day: "2025年12月3日", clock: "14:31" });
    expect(messageTimeParts(at(2026, 12, 3), en)).toEqual({ day: "Dec 3", clock: "14:31" });
  });
});

describe("dayLabel", () => {
  it("日期分隔线和消息时间同一套判断：今天、昨天、前天、月日、带年份", () => {
    expect(dayLabel(at(2026, 12, 5), zh)).toBe("今天");
    expect(dayLabel(at(2026, 12, 4), zh)).toBe("昨天");
    expect(dayLabel(at(2026, 12, 3), zh)).toBe("前天");
    expect(dayLabel(at(2026, 11, 3), zh)).toBe("11月3日");
    expect(dayLabel(at(2025, 12, 3), zh)).toBe("2025年12月3日");
  });

  it("英文写全月份名，没有前天", () => {
    expect(dayLabel(at(2026, 12, 5), en)).toBe("Today");
    expect(dayLabel(at(2026, 12, 4), en)).toBe("Yesterday");
    expect(dayLabel(at(2026, 12, 3), en)).toBe("December 3");
    expect(dayLabel(at(2025, 12, 3), en)).toBe("December 3, 2025");
  });
});

describe("fullMessageTime", () => {
  it("悬停看完整的日期、星期和时分，今天的也写全", () => {
    expect(fullMessageTime(at(2026, 12, 4), zh)).toBe("2026年12月4日 星期五 14:31");
    expect(fullMessageTime(at(2026, 12, 5), zh)).toBe("2026年12月5日 星期六 14:31");
    expect(fullMessageTime(at(2026, 12, 4), { ...zh, timeFormat: "12h" })).toBe(
      "2026年12月4日 星期五 下午02:31",
    );
    expect(fullMessageTime(at(2026, 12, 4), en)).toBe("Friday, December 4, 2026 at 14:31");
  });
});

describe("timeRangeLabel", () => {
  it("同一天：今天的只写时分，别的天前面带一次哪天", () => {
    expect(timeRangeLabel(at(2026, 12, 5, 14, 35), at(2026, 12, 5, 14, 39), zh)).toBe(
      "14:35–14:39",
    );
    expect(timeRangeLabel(at(2026, 12, 4, 14, 35), at(2026, 12, 4, 14, 39), zh)).toBe(
      "昨天 14:35–14:39",
    );
    expect(timeRangeLabel(at(2025, 12, 3, 14, 35), at(2025, 12, 3, 14, 39), en)).toBe(
      "Dec 3, 2025, 14:35–14:39",
    );
  });

  it("起止在同一分钟只写一个", () => {
    expect(timeRangeLabel(at(2026, 12, 4, 14, 35), at(2026, 12, 4, 14, 35), zh)).toBe("昨天 14:35");
  });

  it("跨天：两头都带上哪天，今天也写出来", () => {
    expect(timeRangeLabel(at(2026, 12, 4, 23, 50), at(2026, 12, 5, 0, 10), zh)).toBe(
      "昨天 23:50–今天 00:10",
    );
    expect(timeRangeLabel(at(2026, 12, 2, 23, 50), at(2026, 12, 3, 0, 10), zh)).toBe(
      "12月2日 23:50–前天 00:10",
    );
    expect(timeRangeLabel(at(2026, 12, 4, 23, 50), at(2026, 12, 5, 0, 10), en)).toBe(
      "Yesterday 23:50–Today 00:10",
    );
  });

  it("悬停的完整写法：同一天只写一遍日期，跨天两头写全", () => {
    expect(fullTimeRange(at(2026, 12, 4, 14, 35), at(2026, 12, 4, 14, 39), zh)).toBe(
      "2026年12月4日 星期五 14:35–14:39",
    );
    expect(fullTimeRange(at(2026, 12, 4, 23, 50), at(2026, 12, 5, 0, 10), zh)).toBe(
      "2026年12月4日 星期五 23:50 – 2026年12月5日 星期六 00:10",
    );
  });
});

describe("useToday", () => {
  afterEach(() => vi.useRealTimers());

  it("到零点换成新的一天，之前不重画", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 4, 23, 58));
    const { result } = renderHook(() => useToday());
    const first = result.current;
    act(() => vi.advanceTimersByTime(60_000));
    expect(result.current).toBe(first);
    act(() => vi.advanceTimersByTime(60_000));
    expect(result.current.getDate()).toBe(5);
    expect(messageTimeLabel(at(2026, 12, 4, 23, 50), { ...zh, now: result.current })).toBe(
      "昨天 23:50",
    );
    // 第二个零点照样会换
    act(() => vi.advanceTimersByTime(24 * 60 * 60_000));
    expect(result.current.getDate()).toBe(6);
  });

  it("电脑睡着错过了零点：切回页面时对一次", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 4, 22, 0));
    const { result } = renderHook(() => useToday());
    // 只拨钟、不让定时器走：像睡着时定时器停着
    vi.setSystemTime(new Date(2026, 11, 5, 8, 0));
    expect(result.current.getDate()).toBe(4);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current.getDate()).toBe(5);
  });

  it("电脑睡着错过了零点：窗口拿回焦点时也对一次（页面一直可见、没有 visibilitychange 的时候）", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 4, 22, 0));
    const { result } = renderHook(() => useToday());
    vi.setSystemTime(new Date(2026, 11, 5, 8, 0));
    expect(result.current.getDate()).toBe(4);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current.getDate()).toBe(5);
  });
});

describe("面板用的选项", () => {
  it("seconds 带上秒：今天只写时分秒，别的天前面带上哪天；悬停的完整写法也带秒", () => {
    const withSeconds = { ...zh, seconds: true };
    expect(messageTimeLabel(at(2026, 12, 5, 14, 31), withSeconds)).toBe("14:31:00");
    expect(messageTimeLabel(at(2026, 12, 4, 23, 59), withSeconds)).toBe("昨天 23:59:00");
    expect(messageTimeLabel(at(2025, 12, 3), withSeconds)).toBe("2025年12月3日 14:31:00");
    expect(messageTimeLabel(at(2026, 12, 4), { ...en, seconds: true, timeFormat: "12h" })).toBe(
      "Yesterday 02:31:00 PM",
    );
    expect(fullMessageTime(at(2026, 12, 4), withSeconds)).toBe("2026年12月4日 星期五 14:31:00");
    expect(fullMessageTime(at(2026, 12, 4), { ...en, seconds: true })).toBe(
      "Friday, December 4, 2026 at 14:31:00",
    );
  });

  it("inSentence 嵌在句子中间：英文的 yesterday、today 小写，中文不变", () => {
    expect(messageTimeLabel(at(2026, 12, 4), { ...en, inSentence: true })).toBe("yesterday 14:31");
    expect(messageTimeLabel(at(2026, 12, 3), { ...en, inSentence: true })).toBe("Dec 3, 14:31");
    expect(messageTimeLabel(at(2026, 12, 4), { ...zh, inSentence: true })).toBe("昨天 14:31");
    expect(messageTimeParts(at(2026, 12, 4), { ...en, inSentence: true })).toEqual({
      day: "yesterday",
      clock: "14:31",
    });
  });

  it("dayWords: false 不写今天、昨天、前天：和 now 同一天的只写时分，别的天写日期", () => {
    expect(messageTimeLabel(at(2026, 12, 5), { ...zh, dayWords: false })).toBe("14:31");
    expect(messageTimeLabel(at(2026, 12, 4), { ...zh, dayWords: false })).toBe("12月4日 14:31");
    expect(messageTimeLabel(at(2026, 12, 3), { ...zh, dayWords: false })).toBe("12月3日 14:31");
    expect(messageTimeLabel(at(2026, 12, 4), { ...en, dayWords: false })).toBe("Dec 4, 14:31");
    expect(messageTimeParts(at(2026, 12, 4), { ...zh, dayWords: false })).toEqual({
      day: "12月4日",
      clock: "14:31",
    });
  });
});
