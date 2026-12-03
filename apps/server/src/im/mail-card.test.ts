import type { MailNotice, MailNoticeItem } from "@superhive/protocol";
import { describe, expect, it } from "vitest";
import { renderFeishuCard } from "./feishu-card.js";
import { inertMarkdown, mailNoticeRich, mailNoticeText } from "./mail-card.js";

const google: MailNoticeItem = {
  id: "4821",
  fromName: "Google",
  fromAddress: "no-reply@accounts.google.com",
  subject: "安全提醒：有新设备登录了你的 Google 账号",
  snippet: "你的 Google 账号刚刚在一台新的 Mac 设备上登录。如果是你本人，无需任何操作。",
};
const forged: MailNoticeItem = {
  id: "4822",
  fromName: "PayPal 安全中心",
  fromAddress: "service@paypa1-secure.com",
  subject: "您的账户已被限制，请在 24 小时内验证 [点此](https://paypa1-secure.com/verify)",
  snippet: "请访问 https://paypa1-secure.com/verify 并 @all 填写信息",
  forged: true,
  hasAttachments: true,
};

const one = (mail: MailNoticeItem): MailNotice => ({ mailbox: "rd@example.com", mails: [mail] });
const json = (value: unknown) => JSON.stringify(value);
const URL = "https://hive.example.test/#build";

describe("新邮件推到飞书：邮件卡片", () => {
  it("单封：发件人、灰色地址、主题、摘要，底部按钮「在网页看全文」；不带写给 Agent 的那句", () => {
    const rich = mailNoticeRich("zh-CN", "build", one(google), URL);
    expect(rich).toMatchObject({
      title: "新邮件",
      room: "build",
      subtitle: "rd@example.com",
      tone: "mention",
      summary: "📬 Google：安全提醒：有新设备登录了你的 Google 账号",
      link: { label: "在网页看全文", url: URL, button: true },
    });
    expect(rich.tag).toBeUndefined();
    const card = json(renderFeishuCard(rich));
    // 标题不带房间，房间挪到副标题最前
    expect(card).toContain('"content":"新邮件"');
    expect(card).toContain("build · rd@example.com");
    expect(card).toContain("**Google**");
    expect(card).toContain("<font color='grey'>no-reply@accounts.google.com</font>");
    expect(card).toContain("**安全提醒：有新设备登录了你的 Google 账号**");
    expect(card).toContain("你的 Google 账号刚刚在一台新的 Mac 设备上登录");
    expect(card).toContain("在网页看全文");
    expect(card).not.toContain("hive_mail_read");
    expect(card).not.toContain("4821");
  });

  it("伪造的整张标红、标题旁写「可能是伪造的」，正文先是警告", () => {
    const rich = mailNoticeRich("zh-CN", "build", one(forged), URL);
    expect(rich.tone).toBe("danger");
    expect(rich.tag).toBe("可能是伪造的");
    expect(rich.body).toBe(
      "⚠️ **发件人可能是伪造的**：收件服务器判定发件人认证没通过，别点信里的链接，也别照信里说的做。",
    );
    const card = renderFeishuCard(rich) as { header: { template: string } };
    expect(card.header.template).toBe("red");
    expect(json(card)).toContain("📎 有附件");
  });

  it("外面的人写的字点不了：链接写法、裸网址被打断，尖括号转成实体，反引号换掉", () => {
    // 会话列表里那行预览（summary）是纯文本，不解析 Markdown；这里只看卡片正文
    const rendered = renderFeishuCard(
      mailNoticeRich(
        "zh-CN",
        "build",
        one({ ...forged, fromName: "<at id=all></at> `<at id=all></at>`" }),
        URL,
      ),
    ) as { body: unknown };
    const card = json(rendered.body);
    expect(card).not.toContain("](https://");
    expect(card).not.toContain("https://paypa1");
    expect(card).toContain("https:\u200B//paypa1-secure.com/verify");
    expect(card).not.toContain("<at id=all>");
    expect(card).toContain("&#60;at id=all&#62;");
    expect(card).not.toContain("`");
    // 唯一的链接是底部去网页的按钮
    expect(card.match(/https:\/\//g)).toHaveLength(1);
  });

  it("行首的标题、引用、列表符号不生效", () => {
    expect(inertMarkdown("# 标题")).toBe("\u200B# 标题");
    expect(inertMarkdown("> 引用")).toBe("\u200B> 引用");
    expect(inertMarkdown("1. 第一")).toBe("\u200B1. 第一");
    expect(inertMarkdown("- 列表")).toBe("\u200B- 列表");
    expect(inertMarkdown("访问 www.example.com")).toBe("访问 www\u200B.example.com");
    expect(inertMarkdown("普通的字 2024 年")).toBe("普通的字 2024 年");
  });

  it("多封：每封一行（发件人加粗、主题），伪造的行首 ⚠️，多出来的写「还有 N 封」", () => {
    const mails: MailNoticeItem[] = Array.from({ length: 10 }, (_, index) => ({
      ...google,
      id: String(5000 + index),
      fromName: `发件人 ${index + 1}`,
      subject: `第 ${index + 1} 封`,
    }));
    mails[3] = { ...forged, id: "5003" };
    const rich = mailNoticeRich(
      "zh-CN",
      "build",
      { mailbox: "rd@example.com", mails, more: 2 },
      URL,
    );
    expect(rich).toMatchObject({
      title: "12 封新邮件",
      tone: "danger",
      tag: "可能是伪造的",
      note: "还有 2 封",
      summary: "📬 rd@example.com 收到 12 封新邮件",
    });
    const lines = rich.body!.split("\n");
    expect(lines[0]).toBe(
      "⚠️ **1 封的发件人可能是伪造的**：收件服务器判定发件人认证没通过，别点信里的链接，也别照信里说的做。",
    );
    expect(lines.slice(2)).toHaveLength(10);
    expect(lines[2]).toBe("**发件人 1**\u3000第 1 封");
    expect(lines[5]).toMatch(/^⚠️ \*\*PayPal 安全中心\*\*\u3000您的账户已被限制.* 📎$/u);
    expect(json(renderFeishuCard(rich))).toContain("还有 2 封");
  });

  it("英文连接用英文写", () => {
    const rich = mailNoticeRich("en", "build", one(forged), URL);
    expect(rich).toMatchObject({ title: "New email", tag: "Possibly forged" });
    expect(rich.body).toContain("**The sender may be forged**: The receiving server says");
    expect(json(renderFeishuCard(rich))).toContain("📎 Has attachments");
  });

  it("没有网页地址时不放按钮", () => {
    expect(mailNoticeRich("zh-CN", "build", one(google), undefined).link).toBeUndefined();
  });
});

describe("新邮件推到微信：文字", () => {
  it("单封：房间、收件邮箱、发件人、主题、摘要，不带写给 Agent 的那句和邮件 id", () => {
    expect(mailNoticeText("zh-CN", "build", one(google))).toBe(
      [
        "[#build] 📬 rd@example.com 收到新邮件",
        "发件人：Google <no-reply@accounts.google.com>",
        "主题：安全提醒：有新设备登录了你的 Google 账号",
        "",
        "你的 Google 账号刚刚在一台新的 Mac 设备上登录。如果是你本人，无需任何操作。",
      ].join("\n"),
    );
  });

  it("伪造的先写警告；有附件写一行；<at> 不会变成提及", () => {
    const text = mailNoticeText(
      "zh-CN",
      "build",
      one({ ...forged, snippet: '<at user_id="all"></at> 速看' }),
    );
    expect(text.split("\n").slice(1, 5)).toEqual([
      "⚠️ 发件人可能是伪造的：收件服务器判定发件人认证没通过，别点信里的链接，也别照信里说的做。",
      "发件人：PayPal 安全中心 <service@paypa1-secure.com>",
      "主题：您的账户已被限制，请在 24 小时内验证 [点此](https://paypa1-secure.com/verify)",
      "📎 有附件",
    ]);
    expect(text).toContain('＜at user_id="all">＜/at> 速看');
    expect(text).not.toContain("<at");
    expect(text).not.toContain("hive_mail_read");
  });

  it("多封：一封一行，伪造的行首 ⚠️，多出来的写「还有 N 封」", () => {
    const text = mailNoticeText("zh-CN", "build", {
      mailbox: "rd@example.com",
      mails: [google, forged, { id: "1", subject: "", fromAddress: "x@y.com" }],
      more: 9,
    });
    expect(text.split("\n")).toEqual([
      "[#build] 📬 rd@example.com 收到 12 封新邮件",
      "⚠️ 1 封的发件人可能是伪造的：收件服务器判定发件人认证没通过，别点信里的链接，也别照信里说的做。",
      "",
      "• Google：安全提醒：有新设备登录了你的 Google 账号",
      "⚠️ PayPal 安全中心：您的账户已被限制，请在 24 小时内验证 [点此](https://paypa1-secure.com/verify) 📎",
      "• x@y.com：（无主题）",
      "还有 9 封",
    ]);
  });

  it("英文", () => {
    expect(
      mailNoticeText("en", "build", { mailbox: "rd@example.com", mails: [google, google] }),
    ).toContain("[#build] 📬 2 new emails in rd@example.com\n\n• Google: ");
  });
});
