import type { MailNotice, MailNoticeItem } from "@superhive/protocol";
import { imText, type ImLocale } from "./im-texts.js";
import type { ImRich } from "./types.js";

/**
 * 新邮件提醒推到房主的飞书 / 微信：飞书画成邮件卡片（发件人、主题、摘要、伪造警告），
 * 微信和发卡片失败时是同样内容的文字。都是给人看的，不带「让 Agent 用 hive_mail_read 读」那句。
 *
 * 发件人、主题、摘要都是外面的人写的：卡片 Markdown 里打断链接写法和网址（点不了），
 * 行首的标题、引用、列表符号不生效，反引号换成长得一样的字（代码片段里的尖括号不会被转义）；
 * 尖括号由 feishu-card 统一转成实体，不会变成卡片标签（<at> 提及、<font> 等）。
 * 文字里只拦 <at>：飞书文字消息认它，裸的 @ 在飞书、微信里都不是提及，邮件地址照原样显示。
 */

/** 外部文字放进卡片 Markdown 前先变成「只能看」的字 */
export function inertMarkdown(text: string): string {
  return (
    text
      .replace(/`/g, "ˋ")
      // [文字](地址) → 链接；中间塞一个零宽空格就只是字
      .replace(/\]\(/g, "]\u200B(")
      // 飞书会把裸网址识别成链接
      .replace(/([a-z][a-z0-9+.-]*):\/\//gi, "$1:\u200B//")
      .replace(/\bwww\./gi, "www\u200B.")
      // 行首的 # > - * + 1. 是块级语法
      .replace(/^(\s*)(?=[#>*+-]|\d+[.)])/gm, "$1\u200B")
  );
}

/** 文字消息里转述外部内容：<at …> 换成全角尖括号，不在飞书里变成提及 */
function inertText(text: string): string {
  return text.replace(/<(?=\/?at\b)/gi, "＜");
}

function senderName(locale: ImLocale, mail: MailNoticeItem): string {
  return mail.fromName || mail.fromAddress || imText(locale, "im.mail.unknownSender");
}

function subjectOf(locale: ImLocale, mail: MailNoticeItem): string {
  return mail.subject || imText(locale, "im.mail.noSubject");
}

/** 「Google <no-reply@accounts.google.com>」；只有名字或只有地址时就一段 */
function senderLine(locale: ImLocale, mail: MailNoticeItem): string {
  if (mail.fromName && mail.fromAddress && mail.fromName !== mail.fromAddress) {
    return `${mail.fromName} <${mail.fromAddress}>`;
  }
  return senderName(locale, mail);
}

const colonOf = (locale: ImLocale) => (locale === "en" ? ": " : "：");

function total(mail: MailNotice): number {
  return mail.mails.length + (mail.more ?? 0);
}

function forgedCount(mail: MailNotice): number {
  return mail.mails.filter((item) => item.forged).length;
}

/** 推到微信（和飞书发卡片失败时）的文字；开头标上房间 */
export function mailNoticeText(locale: ImLocale, roomName: string, mail: MailNotice): string {
  const count = total(mail);
  const lines: string[] = [];
  if (count === 1) {
    const item = mail.mails[0]!;
    lines.push(`[#${roomName}] ${imText(locale, "im.mail.headOne", { mailbox: mail.mailbox })}`);
    if (item.forged) {
      lines.push(
        `⚠️ ${imText(locale, "im.mail.forged")}${colonOf(locale)}${imText(locale, "im.mail.forgedWhy")}`,
      );
    }
    lines.push(imText(locale, "im.mail.from", { from: senderLine(locale, item) }));
    lines.push(imText(locale, "im.mail.subject", { subject: subjectOf(locale, item) }));
    if (item.hasAttachments) lines.push(imText(locale, "im.mail.attachments"));
    if (item.snippet) lines.push("", item.snippet);
    return inertText(lines.join("\n"));
  }
  lines.push(`[#${roomName}] ${imText(locale, "im.mail.head", { mailbox: mail.mailbox, count })}`);
  const forged = forgedCount(mail);
  if (forged) {
    lines.push(
      `⚠️ ${imText(locale, "im.mail.forgedMany", { count: forged })}${colonOf(locale)}${imText(locale, "im.mail.forgedWhy")}`,
    );
  }
  lines.push("");
  for (const item of mail.mails) {
    lines.push(
      `${item.forged ? "⚠️ " : "• "}${senderName(locale, item)}${colonOf(locale)}${subjectOf(locale, item)}${item.hasAttachments ? " 📎" : ""}`,
    );
  }
  if (mail.more) lines.push(imText(locale, "im.mail.more", { count: mail.more }));
  return inertText(lines.join("\n"));
}

/**
 * 飞书卡片：伪造的整张标红，标题右边写「可能是伪造的」；底部一个按钮去网页：
 * 一封的「在网页看全文」直接打开阅读视图，几封的「在网页查看」打开房间（在那里看全文、标记、交给 Agent）
 */
export function mailNoticeRich(
  locale: ImLocale,
  roomName: string,
  mail: MailNotice,
  url: string | undefined,
): ImRich {
  const count = total(mail);
  const forged = forgedCount(mail);
  const colon = colonOf(locale);
  const warning = forged
    ? `⚠️ **${count === 1 ? imText(locale, "im.mail.forged") : imText(locale, "im.mail.forgedMany", { count: forged })}**${colon}${imText(locale, "im.mail.forgedWhy")}`
    : undefined;
  const first = mail.mails[0]!;
  const rich: ImRich = {
    title:
      count === 1 ? imText(locale, "im.mail.titleOne") : imText(locale, "im.mail.title", { count }),
    room: roomName,
    subtitle: mail.mailbox,
    tone: forged ? "danger" : "mention",
    ...(forged ? { tag: imText(locale, "im.mail.forgedTag") } : {}),
    summary:
      count === 1
        ? inertText(`📬 ${senderName(locale, first)}${colon}${subjectOf(locale, first)}`)
        : imText(locale, "im.mail.head", { mailbox: mail.mailbox, count }),
    locale,
  };
  if (count === 1) {
    if (warning) rich.body = warning;
    rich.sections = [
      {
        title: inertMarkdown(senderName(locale, first)),
        ...(first.fromAddress && first.fromAddress !== senderName(locale, first)
          ? { subtitle: inertMarkdown(first.fromAddress) }
          : {}),
        body: [
          `**${inertMarkdown(subjectOf(locale, first))}**`,
          first.snippet ? inertMarkdown(first.snippet) : "",
          first.hasAttachments ? imText(locale, "im.mail.attachments") : "",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];
  } else {
    const rows = mail.mails.map(
      (item) =>
        `${item.forged ? "⚠️ " : ""}**${inertMarkdown(senderName(locale, item))}**\u3000${inertMarkdown(subjectOf(locale, item))}${item.hasAttachments ? " 📎" : ""}`,
    );
    rich.body = [...(warning ? [warning, ""] : []), ...rows].join("\n");
    if (mail.more) rich.note = imText(locale, "im.mail.more", { count: mail.more });
  }
  // 一封的直接打开阅读视图（地址里带着这封邮件），几封的打开房间
  if (url)
    rich.link = {
      label: imText(locale, count === 1 ? "im.mail.openFull" : "im.mail.open"),
      url,
      button: true,
    };
  return rich;
}
