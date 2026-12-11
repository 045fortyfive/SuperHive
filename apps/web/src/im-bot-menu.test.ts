// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import type { ImConnection } from "@superhive/protocol";
import { getLocalePreference, setLocalePreference } from "./i18n";
import {
  botMenuChangesSoon,
  botMenuInProgress,
  botMenuNeedsAttention,
  botMenuNote,
  botMenuTooltip,
} from "./im-bot-menu";

type Menu = NonNullable<ImConnection["botMenu"]>;
/** 测试里把时间写成 T+时分 */
const clock = (iso: string) => `T${iso.slice(11, 16)}`;
const at = "2026-12-11T06:31:00.000Z";

describe("固定按钮的进度", () => {
  const original = getLocalePreference();
  afterEach(() => setLocalePreference(original));

  it("等管理员批准：说清等哪一项权限、下次几点自动再试（批得晚的要等下一次，不写死多久生效），旁边给「我已批准，立即重试」", () => {
    const waiting: Menu = {
      step: "pending_permission",
      capability: "botMenuStyle",
      nextAt: at,
    };
    expect(botMenuNote(waiting, clock)).toEqual({
      tone: "info",
      action: "retry",
      text: "等企业管理员批准「修改应用信息」，T06:31 会自动再试",
      // 结尾这一小段不拆开：窄屏下整个挪到下一行，最后一行不只剩一个字
      keep: "T06:31 会自动再试",
    });
    expect(botMenuTooltip(waiting, clock)).toBe(
      "固定按钮等管理员批准「修改应用信息」，点开可立即重试",
    );
    // 下发菜单那一步没权限：等的是「机器人菜单」
    const menu: Menu = { step: "pending_permission", capability: "botMenu", nextAt: at };
    expect(botMenuNote(menu, clock)).toMatchObject({
      action: "retry",
      text: "等企业管理员批准「机器人菜单」，T06:31 会自动再试",
    });
    // 没有下次时间：只说批准后会自动再试
    expect(
      botMenuNote({ step: "pending_permission", capability: "botMenuStyle" }, clock),
    ).toMatchObject({
      text: "等企业管理员批准「修改应用信息」，批准后会自动再试",
      keep: "批准后会自动再试",
    });
    expect(botMenuTooltip(menu, clock)).toBe("固定按钮等管理员批准「机器人菜单」，点开可立即重试");
  });

  it("等下次重试：写下次几点，原因单独给、不写进句子；没有时间就说稍后", () => {
    const retrying: Menu = {
      step: "retrying",
      nextAt: at,
      reason: "app is under review（210020）",
    };
    expect(botMenuNote(retrying, clock)).toEqual({
      tone: "warning",
      text: "上次没做成，T06:31 自动重试",
      keep: "T06:31 自动重试",
      reason: "app is under review（210020）",
    });
    expect(botMenuTooltip(retrying, clock)).toBe("固定按钮还没做成，T06:31 自动重试");
    expect(botMenuNote({ step: "retrying" }, clock)?.text).toBe("上次没做成，稍后自动重试");
    expect(botMenuTooltip({ step: "retrying" }, clock)).toBe("固定按钮还没做成，稍后自动重试");
  });

  it("已提交版本、已生效、这个应用改不了各有一句，都不给按钮；版本被驳回的说清是管理员驳回的，旁边给「重新提交」", () => {
    expect(botMenuNote({ step: "published", nextAt: at }, clock)).toEqual({
      tone: "info",
      text: "已提交版本，管理员审核通过后生效（客户端最多再等 5 分钟）",
    });
    expect(botMenuTooltip({ step: "published" }, clock)).toBe("固定按钮已提交版本，审核通过后生效");
    // 到点查上线情况没查到：还是已提交版本，原因放在悬停提示里（rd-bee2 review）
    expect(botMenuNote({ step: "published", nextAt: at, reason: "fetch failed" }, clock)).toEqual({
      tone: "info",
      text: "已提交版本，管理员审核通过后生效（客户端最多再等 5 分钟）",
      reason: "fetch failed",
    });
    expect(botMenuNote({ step: "rejected", reason: "fetch failed" }, clock)).toMatchObject({
      tone: "warning",
      action: "resubmit",
      reason: "fetch failed",
    });
    expect(botMenuNote({ step: "floating" }, clock)).toEqual({
      tone: "ok",
      text: "按钮已生效，一直悬在输入框上方",
    });
    expect(botMenuTooltip({ step: "floating" }, clock)).toBe("固定按钮已生效");
    const unsupported: Menu = { step: "unsupported", reason: "不是开发者后台建的应用" };
    expect(botMenuNote(unsupported, clock)).toEqual({
      tone: "muted",
      text: "这个飞书应用改不了菜单的展示形式，按钮收在输入框左侧的菜单里",
      reason: "不是开发者后台建的应用",
    });
    expect(botMenuTooltip(unsupported, clock)).toBe("这个飞书应用改不了固定按钮的展示形式");
    // 版本被驳回：说清是企业管理员驳回的，旁边给「重新提交」（点了才再交一次审核）；
    // 其余几种都不带按钮
    expect(botMenuNote({ step: "rejected" }, clock)).toEqual({
      tone: "warning",
      action: "resubmit",
      text: "企业管理员驳回了这个版本，按钮仍收在输入框左侧的菜单里",
    });
    expect(botMenuTooltip({ step: "rejected" }, clock)).toBe(
      "固定按钮的版本被驳回了，点开可重新提交",
    );
    for (const step of ["published", "floating", "unsupported", "somethingNew"] as const)
      expect(botMenuNote({ step }, clock)?.action, step).toBeUndefined();
  });

  it("服务端比网页新：认不出的步骤给一句笼统的，不报错；没有进度时什么都不显示", () => {
    expect(botMenuNote({ step: "somethingNew" }, clock)).toEqual({
      tone: "muted",
      text: "固定按钮还在处理中",
    });
    expect(botMenuTooltip({ step: "somethingNew" }, clock)).toBe("固定按钮还在处理中");
    expect(botMenuNote(undefined, clock)).toBeUndefined();
    expect(botMenuTooltip(undefined, clock)).toBeUndefined();
  });

  it("还在等的（等批准、等重试、等版本上线）要多留意；生效了、改不了的、认不出的不用", () => {
    for (const step of ["pending_permission", "retrying", "published"] as const) {
      expect(botMenuInProgress({ step })).toBe(true);
      expect(botMenuNeedsAttention({ step })).toBe(true);
    }
    for (const step of ["floating", "unsupported", "somethingNew"] as const) {
      expect(botMenuInProgress({ step })).toBe(false);
      expect(botMenuNeedsAttention({ step })).toBe(false);
    }
    // 提交的版本没通过审核：不再变，但要说一声
    expect(botMenuInProgress({ step: "rejected" })).toBe(false);
    expect(botMenuNeedsAttention({ step: "rejected" })).toBe(true);
    expect(botMenuInProgress(undefined)).toBe(false);
    expect(botMenuNeedsAttention(undefined)).toBe(false);
  });

  it("快变了才勤查：下次重试、下次查上线在一分钟内（或时间已过）算快；下次在十分钟后的不算", () => {
    const now = Date.parse(at);
    const soon = new Date(now + 30_000).toISOString();
    const later = new Date(now + 10 * 60_000).toISOString();
    const past = new Date(now - 1_000).toISOString();
    for (const step of ["pending_permission", "retrying", "published"] as const) {
      expect(botMenuChangesSoon({ step, nextAt: soon }, now), step).toBe(true);
      expect(botMenuChangesSoon({ step, nextAt: past }, now), step).toBe(true);
      expect(botMenuChangesSoon({ step, nextAt: later }, now), step).toBe(false);
      // 没写下次时间的：不知道什么时候变，按快的算
      expect(botMenuChangesSoon({ step }, now), step).toBe(true);
    }
    for (const step of ["floating", "unsupported", "rejected", "somethingNew"] as const)
      expect(botMenuChangesSoon({ step, nextAt: soon }, now), step).toBe(false);
    expect(botMenuChangesSoon(undefined, now)).toBe(false);
  });

  it("English", () => {
    setLocalePreference("en");
    expect(
      botMenuNote({ step: "pending_permission", capability: "botMenuStyle", nextAt: at }, clock)
        ?.text,
    ).toBe("Waiting for your Feishu admin to approve “Modify app info”; retries at T06:31");
    expect(botMenuNote({ step: "retrying", nextAt: at }, clock)?.text).toBe(
      "The last try didn't work: retries at T06:31",
    );
    expect(botMenuTooltip({ step: "floating" }, clock)).toBe("Quick buttons are live");
  });
});
