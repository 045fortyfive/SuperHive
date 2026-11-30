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
    "群里全部消息：只收 @机器人 的消息，其它聊天不进房间；更新授权后还要等企业管理员批准",
  ),
}));

/** 一项缺的能力的说明；认不出的能力名（服务端比网页新）给一句笼统的 */
export function capabilityText(key: string): string {
  return CAPABILITY_TEXTS[key] ?? t("新版的功能（{0}）还没开通", { 0: key });
}
