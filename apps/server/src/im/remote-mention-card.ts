import type { RemoteMention } from "@superhive/protocol";
import { imText, type ImLocale } from "./im-texts.js";
import { inertMarkdown } from "./mail-card.js";
import type { ImRich } from "./types.js";

/**
 * 别人的 Hive 上有人 @ 你，推到房主自己的飞书私聊（docs/research/remote-rooms-native-ui.md「通知、未读、搜索、飞书」）。
 * 只推飞书：个人微信在你最后一次说话后只能推十条左右，别人房间的 @ 会把等你回答、等你放行的名额用掉。
 *
 * 对方的 Hive 名、房间名、发消息的人、正文都是对方给的，不可信：
 * - 卡片的标题、房间、副标题是纯文本字段（feishu-card 按 plain_text 画）；
 * - 正文、说明是 Markdown：先过 inertMarkdown（链接、网址、行首的标题和列表都只是字），尖括号由 feishu-card 转成实体；
 * - 文字版（发卡片失败时）只拦 <at>：飞书文字消息认它。
 */

export type RemoteMentionContext = {
  /** 对方 Hive 的名字；没有时写地址 */
  hiveName: string;
  roomName: string;
};

/** 文字消息里转述对方内容：<at …> 换成全角尖括号，不在飞书里变成提及 */
function inertText(text: string): string {
  return text.replace(/<(?=\/?at\b)/gi, "＜");
}

function oneLine(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return Array.from(single).length > max
    ? `${Array.from(single)
        .slice(0, max - 1)
        .join("")}…`
    : single;
}

export function remoteMentionTitle(
  locale: ImLocale,
  mention: RemoteMention,
  context: RemoteMentionContext,
): string {
  return imText(locale, "im.remoteMention.title", {
    sender: oneLine(mention.senderName, 64),
    hive: oneLine(context.hiveName, 64),
  });
}

/** 发卡片失败时（以及没有卡片的情况下）发的文字：谁在哪台 Hive 的哪个房间 @ 了你，正文开头一段 */
export function remoteMentionText(
  locale: ImLocale,
  mention: RemoteMention,
  context: RemoteMentionContext,
  url: string | undefined,
): string {
  const lines = [
    `[#${oneLine(context.roomName, 64)}] ${remoteMentionTitle(locale, mention, context)}`,
    "",
    mention.preview,
    "",
    imText(locale, "im.remoteMention.note", { hive: oneLine(context.hiveName, 64) }),
    ...(url ? [url] : []),
  ];
  return inertText(lines.join("\n"));
}

/** 飞书卡片：标题「小红 在 小明的 Hive 里 @ 了你」，房间名，正文开头一段，底部「打开」按钮 */
export function remoteMentionRich(
  locale: ImLocale,
  mention: RemoteMention,
  context: RemoteMentionContext,
  url: string | undefined,
): ImRich {
  const title = remoteMentionTitle(locale, mention, context);
  return {
    title,
    room: context.roomName,
    subtitle: context.hiveName,
    tone: "mention",
    summary: inertText(`${title}${locale === "en" ? ": " : "："}${oneLine(mention.preview, 60)}`),
    body: inertMarkdown(mention.preview),
    note: imText(locale, "im.remoteMention.note", {
      hive: inertMarkdown(oneLine(context.hiveName, 64)),
    }),
    locale,
    ...(url ? { link: { label: imText(locale, "im.remoteMention.open"), url, button: true } } : {}),
  };
}
