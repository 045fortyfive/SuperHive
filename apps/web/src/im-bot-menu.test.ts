// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import type { ImConnection } from "@superhive/protocol";
import { getLocalePreference, setLocalePreference } from "./i18n";
import {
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

  it("等管理员批准：说清等哪一项权限、批了一般多久生效，旁边给「我已批准，立即重试」", () => {
    const waiting: Menu = {
      step: "pending_permission",
      capability: "botMenuStyle",
      nextAt: at,
    };
    expect(botMenuNote(waiting, clock)).toEqual({
      tone: "info",
      retry: true,
      text: "等企业管理员批准「修改应用信息」，批准后一般 1 分钟内自动生效",
    });
    expect(botMenuTooltip(waiting, clock)).toBe(
      "固定按钮等管理员批准「修改应用信息」，点开可立即重试",
    );
    // 下发菜单那一步没权限：等的是「机器人菜单」
    const menu: Menu = { step: "pending_permission", capability: "botMenu" };
    expect(botMenuNote(menu, clock)).toMatchObject({
      retry: true,
      text: "等企业管理员批准「机器人菜单」，批准后一般 1 分钟内自动出现",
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
      reason: "app is under review（210020）",
    });
    expect(botMenuTooltip(retrying, clock)).toBe("固定按钮还没做成，T06:31 自动重试");
    expect(botMenuNote({ step: "retrying" }, clock)?.text).toBe("上次没做成，稍后自动重试");
    expect(botMenuTooltip({ step: "retrying" }, clock)).toBe("固定按钮还没做成，稍后自动重试");
  });

  it("已提交版本、已生效、这个应用改不了、版本没通过审核各有一句；这些都不给重试按钮", () => {
    expect(botMenuNote({ step: "published", nextAt: at }, clock)).toEqual({
      tone: "info",
      text: "已提交版本，管理员审核通过后生效（客户端最多再等 5 分钟）",
    });
    expect(botMenuTooltip({ step: "published" }, clock)).toBe("固定按钮已提交版本，审核通过后生效");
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
    expect(botMenuNote({ step: "rejected" }, clock)).toEqual({
      tone: "warning",
      text: "提交的版本没有通过审核，按钮仍收在输入框左侧的菜单里",
    });
    expect(botMenuTooltip({ step: "rejected" }, clock)).toBe("固定按钮提交的版本没有通过审核");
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

  it("English", () => {
    setLocalePreference("en");
    expect(
      botMenuNote({ step: "pending_permission", capability: "botMenuStyle" }, clock)?.text,
    ).toBe(
      "Waiting for your Feishu admin to approve “Modify app info”; it usually takes effect within a minute of approval",
    );
    expect(botMenuNote({ step: "retrying", nextAt: at }, clock)?.text).toBe(
      "The last try didn't work: retries at T06:31",
    );
    expect(botMenuTooltip({ step: "floating" }, clock)).toBe("Quick buttons are live");
  });
});
