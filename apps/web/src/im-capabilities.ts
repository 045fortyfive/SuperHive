import type { ImConnection } from "@superhive/protocol";
import { localized, t } from "./i18n";

/**
 * 飞书扫码会开通的能力（服务端 apps/server/src/im/feishu.ts 的 FEISHU_CAPABILITIES）缺了时，
 * 连接卡片上怎么说：缺了什么、现在怎么替代。服务端加了新能力、这里还没写的，照样提示，只是说得笼统些
 */
const CAPABILITY_TEXTS: Record<string, string> = localized(() => ({
  groupEvents: t(
    "群：拉进群不会自动接入，要有人在群里 @机器人、你在私聊里确认后才接到房间；群改名不同步，看不到群成员的名字",
  ),
  cardCallbacks: t("卡片按钮：按钮点不了，改成回复编号选择；卡片不会原地更新"),
  groupAllMessages: t(
    "群里全部消息：只收 @机器人 的消息，其它聊天不进房间；@机器人 回复群里别人的消息、在话题里问时，读不到被回复的那条和话题里的上下文；更新授权后还要等企业管理员批准",
  ),
  groupBotMessages: t(
    "群里其他机器人的消息：看不到群里其他机器人（智能体）发的消息，只有人发的进房间；更新授权后还要等企业管理员批准",
  ),
  botMenu: t(
    "固定按钮：和机器人单聊时输入框上方没有「切换房间」「谁在忙」这一排按钮，切换房间先发「菜单」或 /room",
  ),
  botMenuStyle: t(
    "悬浮按钮：按钮收在输入框左侧的菜单里，要点一下才展开；更新授权、企业管理员批准后改成一直悬在输入框上方，会替这个飞书应用发一个版本",
  ),
}));

/** 能力的短名字：状态栏的悬停提示一句话列出缺了哪些 */
const CAPABILITY_NAMES: Record<string, string> = localized(() => ({
  groupEvents: t("群自动接入"),
  cardCallbacks: t("卡片按钮"),
  groupAllMessages: t("群里全部消息"),
  groupBotMessages: t("群里其他机器人的消息"),
  botMenu: t("固定按钮"),
  botMenuStyle: t("悬浮按钮"),
}));

/** 一项缺的能力的说明；认不出的能力名（服务端比网页新）给一句笼统的 */
export function capabilityText(key: string): string {
  return CAPABILITY_TEXTS[key] ?? t("新版的功能（{0}）还没开通", { 0: key });
}

/** 一项缺的能力的短名字；认不出的就用能力名本身 */
export function capabilityName(key: string): string {
  return CAPABILITY_NAMES[key] ?? key;
}

/**
 * 这条连接能「更新授权」：连着、没有要先处理的问题，只是扫码时还没有新功能。
 * 暂停、出错、连接中、推送失败、要重新扫码时先处理眼前的问题，不提示更新
 */
export function canUpgrade(connection: ImConnection): boolean {
  return (
    connection.status === "connected" &&
    !connection.attention &&
    Boolean(connection.missingCapabilities?.length)
  );
}
