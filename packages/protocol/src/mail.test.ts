import { describe, expect, it } from "vitest";
import { MAIL_PRESETS, mailAddressFits, mailProviderOf } from "./mail.js";
import {
  connectMailboxRequestSchema,
  decodeMailEntities,
  mailOpenQuery,
  mailPreviewText,
  parseMailOpenQuery,
  splitMailQuote,
  stripMailQuote,
} from "./mail.js";

describe("邮箱预设", () => {
  it("每张卡只能填自家的地址；Gmail 卡也收 Workspace 自定义域名", () => {
    expect(mailAddressFits("qqmail", "rd@qq.com")).toBe(true);
    expect(mailAddressFits("qqmail", "rd@foxmail.com")).toBe(true);
    expect(mailAddressFits("qqmail", "rd@163.com")).toBe(false);
    expect(mailAddressFits("neteasemail", "RD@126.com")).toBe(true);
    expect(mailAddressFits("neteasemail", "rd@gmail.com")).toBe(false);
    expect(mailAddressFits("gmail", "rd@gmail.com")).toBe(true);
    expect(mailAddressFits("gmail", "rd@example.dev")).toBe(true);
    expect(mailAddressFits("gmail", "rd@qq.com")).toBe(false);
    expect(mailAddressFits("gmail", "not-an-address")).toBe(false);
    expect(mailProviderOf("rd@yeah.net")).toBe("neteasemail");
  });

  it("网易按域名给服务器，其余固定", () => {
    expect(MAIL_PRESETS.neteasemail.servers("126.com").imap.host).toBe("imap.126.com");
    expect(MAIL_PRESETS.qqmail.servers("foxmail.com").smtp).toEqual({
      host: "smtp.qq.com",
      port: 465,
    });
    expect(MAIL_PRESETS.gmail.servers("example.dev").imap.host).toBe("imap.gmail.com");
  });

  it("登录表单：地址转小写，授权码去掉空格", () => {
    expect(
      connectMailboxRequestSchema.parse({
        channel: "gmail",
        ownerName: "rd",
        address: " RD@Gmail.com ",
        password: "abcd efgh ijkl mnop",
      }),
    ).toMatchObject({ address: "rd@gmail.com", password: "abcdefghijklmnop" });
    expect(
      connectMailboxRequestSchema.safeParse({
        channel: "gmail",
        ownerName: "rd",
        address: "rd@gmail.com",
        password: " ",
      }).success,
    ).toBe(false);
  });
});

describe("邮件卡片上的摘要", () => {
  it("解码漏下来的 HTML 实体：只解一层，控制字符、代理对原样留着", () => {
    expect(decodeMailEntities("entry&#39;s linkpath &amp; more&hellip;")).toBe(
      "entry's linkpath & more…",
    );
    expect(decodeMailEntities("&#x4E2D;&#25991; &lt;b&gt;")).toBe("中文 <b>");
    // 只解一层：&amp;#39; 解成 &#39; 为止
    expect(decodeMailEntities("&amp;#39;")).toBe("&#39;");
    expect(decodeMailEntities("a&#0;b &#xD800; &#1114112; &unknown;")).toBe(
      "a&#0;b &#xD800; &#1114112; &unknown;",
    );
  });

  it("去掉回信里引用的原文：Gmail 的 On … wrote:（折成两行也认）、QQ 邮箱的「回复的原邮件」、> 引用行", () => {
    const gmail = [
      "嗯嗯base在北京～薪资open可以交流～",
      "",
      "On Tue, Dec 2, 2026 at 10:01 AM Rong Ding <rd@qq.com>",
      "wrote:",
      "> 你好，想了解一下这个岗位",
    ].join("\n");
    expect(splitMailQuote(gmail)).toEqual({
      body: "嗯嗯base在北京～薪资open可以交流～",
      quote:
        "On Tue, Dec 2, 2026 at 10:01 AM Rong Ding <rd@qq.com>\nwrote:\n> 你好，想了解一下这个岗位",
    });
    const qq = "好的，周三见。\n\n回复的原邮件\n发件人：张伟\n时间：2026年12月2日\n> 改到周三";
    expect(stripMailQuote(qq)).toBe("好的，周三见。");
    const outlook = "Thanks!\r\n\r\n-----Original Message-----\r\nFrom: A\r\nSent: Monday";
    expect(stripMailQuote(outlook)).toBe("Thanks!");
    expect(stripMailQuote("看下面\n> 引用一行\n继续写")).toBe("看下面\n继续写");
    // 整封都是引用：原样留着，不变成空摘要
    expect(stripMailQuote("> 只有引用")).toBe("> 只有引用");
    expect(splitMailQuote("没有引用的信")).toEqual({ body: "没有引用的信" });
  });

  it("改版前存下的一行摘要：解码实体、从引用开头截断；a > b 这种正文不误截", () => {
    expect(
      mailPreviewText(
        "嗯嗯base在北京～薪资open可以交流 On Tue, Dec 2, 2026 at 10:01 AM Rong Ding <rd@qq.com> wrote: > 你好",
      ),
    ).toBe("嗯嗯base在北京～薪资open可以交流");
    expect(mailPreviewText("好的 回复的原邮件 发件人：张伟")).toBe("好的");
    expect(mailPreviewText("entry&#39;s path")).toBe("entry's path");
    expect(mailPreviewText("如果 a > b 就返回")).toBe("如果 a > b 就返回");
    // 重复做一遍不变
    expect(mailPreviewText(mailPreviewText("好的 回复的原邮件 x"))).toBe("好的");
  });
});

describe("从飞书卡片打开阅读视图的地址", () => {
  it("拼出来的参数能原样解析回来；邮箱地址转小写，写坏的不认", () => {
    const query = mailOpenQuery({ mailbox: "rd@qq.com", id: "42", validity: "7" });
    expect(query).toEqual({ openMail: "42", openMailbox: "rd@qq.com", openMailV: "7" });
    expect(parseMailOpenQuery(new URLSearchParams(query))).toEqual({
      mailbox: "rd@qq.com",
      id: "42",
      validity: "7",
    });
    expect(
      parseMailOpenQuery(new URLSearchParams({ openMail: "42", openMailbox: "RD@QQ.com" })),
    ).toEqual({ mailbox: "rd@qq.com", id: "42" });
    expect(
      parseMailOpenQuery(
        new URLSearchParams({ openMail: "42", openMailbox: "rd@qq.com", openMailV: "x" }),
      ),
    ).toEqual({ mailbox: "rd@qq.com", id: "42" });
    for (const bad of [
      { openMail: "0", openMailbox: "rd@qq.com" },
      { openMail: "1;2", openMailbox: "rd@qq.com" },
      { openMail: "42", openMailbox: "not-an-address" },
      { openMailbox: "rd@qq.com" },
    ]) {
      expect(parseMailOpenQuery(new URLSearchParams(bad))).toBeUndefined();
    }
  });
});
