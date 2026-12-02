import { describe, expect, it } from "vitest";
import { MAIL_PRESETS, mailAddressFits, mailProviderOf } from "./mail.js";
import { connectMailboxRequestSchema } from "./mail.js";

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
