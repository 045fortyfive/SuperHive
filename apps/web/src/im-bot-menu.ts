import type { ImConnection } from "@superhive/protocol";
import { t } from "./i18n";

type BotMenu = NonNullable<ImConnection["botMenu"]>;

/**
 * 飞书固定按钮（机器人菜单）现在停在哪一步：服务端随连接给一个状态（ImConnection.botMenu），
 * 这里换成一句人话，连接卡片和状态栏各用各的。服务端比网页新、这里认不出的步骤给一句笼统的，不报错
 */

/** 连接卡片上那一行 */
export type BotMenuNote = {
  tone: "ok" | "info" | "warning" | "muted";
  /** 一句话：等谁、还要多久 */
  text: string;
  /** 没做成、改不了的原因（服务端带回来的一句），放在悬停提示里 */
  reason?: string;
  /** 等管理员批准：旁边给「我已批准，立即重试」 */
  retry?: boolean;
};

/**
 * 这条连接的固定按钮还在等什么（等批准、等下次重试、等提交的版本上线）：状态栏查得勤一点，变了跟着变。
 * 生效、改不了的不用再盯
 */
export function botMenuInProgress(menu: BotMenu | undefined): boolean {
  return (
    menu?.step === "pending_permission" || menu?.step === "retrying" || menu?.step === "published"
  );
}

/** 状态栏上要不要加个小点提醒：还在等的、提交的版本没通过审核的；生效了、这个应用改不了的（界面里说了原因）不用 */
export function botMenuNeedsAttention(menu: BotMenu | undefined): boolean {
  return botMenuInProgress(menu) || menu?.step === "rejected";
}

function nextRetry(nextAt: string | undefined, clock: (iso: string) => string): string {
  return nextAt ? t("{0} 自动重试", { 0: clock(nextAt) }) : t("稍后自动重试");
}

/** 连接卡片上的一句话；这条连接没有固定按钮的进度（个人微信、没申请机器人菜单、还没开始）时没有 */
export function botMenuNote(
  menu: BotMenu | undefined,
  clock: (iso: string) => string,
): BotMenuNote | undefined {
  if (!menu) return undefined;
  const reason = menu.reason ? { reason: menu.reason } : {};
  switch (menu.step) {
    case "pending_permission":
      return {
        tone: "info",
        retry: true,
        text:
          menu.capability === "botMenu"
            ? t("等企业管理员批准「机器人菜单」，批准后一般 1 分钟内自动出现")
            : t("等企业管理员批准「修改应用信息」，批准后一般 1 分钟内自动生效"),
      };
    case "retrying":
      return {
        tone: "warning",
        text: t("上次没做成，{0}", { 0: nextRetry(menu.nextAt, clock) }),
        ...reason,
      };
    case "published":
      return {
        tone: "info",
        text: t("已提交版本，管理员审核通过后生效（客户端最多再等 5 分钟）"),
      };
    case "floating":
      return { tone: "ok", text: t("按钮已生效，一直悬在输入框上方") };
    case "unsupported":
      return {
        tone: "muted",
        text: t("这个飞书应用改不了菜单的展示形式，按钮收在输入框左侧的菜单里"),
        ...reason,
      };
    case "rejected":
      return {
        tone: "warning",
        text: t("提交的版本没有通过审核，按钮仍收在输入框左侧的菜单里"),
      };
    default:
      return { tone: "muted", text: t("固定按钮还在处理中") };
  }
}

/** 状态栏悬停提示里的那半句（前面接渠道和机器人的名字）；没有进度时没有 */
export function botMenuTooltip(
  menu: BotMenu | undefined,
  clock: (iso: string) => string,
): string | undefined {
  if (!menu) return undefined;
  switch (menu.step) {
    case "pending_permission":
      return menu.capability === "botMenu"
        ? t("固定按钮等管理员批准「机器人菜单」，点开可立即重试")
        : t("固定按钮等管理员批准「修改应用信息」，点开可立即重试");
    case "retrying":
      return t("固定按钮还没做成，{0}", { 0: nextRetry(menu.nextAt, clock) });
    case "published":
      return t("固定按钮已提交版本，审核通过后生效");
    case "floating":
      return t("固定按钮已生效");
    case "unsupported":
      return t("这个飞书应用改不了固定按钮的展示形式");
    case "rejected":
      return t("固定按钮提交的版本没有通过审核");
    default:
      return t("固定按钮还在处理中");
  }
}
