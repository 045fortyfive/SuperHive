import { afterEach, describe, expect, it } from "vitest";
import { serverText } from "@superhive/protocol";
import Fastify from "fastify";
import { buildApp } from "./app.js";
import {
  FAKE_FEISHU_APP_SECRET,
  FAKE_FEISHU_TOKEN,
  realFeishuSdkError,
} from "./im/fake-feishu-api.js";
import { MailError } from "./mail/mailbox.js";
import {
  errorSummary,
  safeErrorSerializer,
  safeLogDetail,
  withSafeErrorLogging,
} from "./log-safety.js";

/** 收 Fastify（pino）写出的每一行日志 */
function captureLogs(): { lines: string[]; stream: { write(line: string): void } } {
  const lines: string[] = [];
  return { lines, stream: { write: (line: string) => void lines.push(line) } };
}

describe("错误写进日志前先转成一句话", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("飞书 SDK 的错误：只留说明、HTTP 状态码、飞书的错误码和说明、log_id，不带 token 和应用密钥", async () => {
    const error = await realFeishuSdkError();
    // 前提：原样序列化时确实带着 token（不然下面的断言什么也没证明）
    expect(JSON.stringify(error)).toContain(FAKE_FEISHU_TOKEN);
    const summary = errorSummary(error);
    expect(summary).not.toContain(FAKE_FEISHU_TOKEN);
    expect(summary).not.toContain(FAKE_FEISHU_APP_SECRET);
    expect(summary).not.toMatch(/Bearer|Authorization/i);
    expect(summary).toContain("Request failed with status code 400");
    expect(summary).toContain("reaction type is invalid");
    expect(summary).toContain("HTTP 400");
    expect(summary).toContain("231001");
    expect(summary).toContain("LOGID-BODY-TEST");
    expect(safeLogDetail(error)).toBe(summary);
  });

  it("普通错误看得到 message 和原因；服务端的结构化错误按中文写；文字原样", () => {
    expect(errorSummary(new Error("连接被重置"))).toBe("连接被重置");
    expect(
      errorSummary(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
            code: "ECONNREFUSED",
          }),
        }),
      ),
    ).toBe("fetch failed · cause: connect ECONNREFUSED 127.0.0.1:443 · ECONNREFUSED");
    // MailError 的 message 只是文案的 key：写成带原因的中文
    const mail = new MailError(
      serverText("error.mail.imapFailed", { host: "imap.qq.com", error: "ETIMEDOUT" }),
    );
    expect(errorSummary(mail)).toContain("imap.qq.com");
    expect(errorSummary(mail)).toContain("ETIMEDOUT");
    // 飞书有时只回 { code, msg }
    expect(errorSummary({ code: 99991672, msg: "Access denied" })).toBe("Access denied · 99991672");
    // 不是 HTTP 状态码的 status 不写成「HTTP …」
    expect(errorSummary(Object.assign(new Error("job ended"), { status: "failed" }))).toBe(
      "job ended",
    );
    expect(errorSummary({ config: { headers: { Authorization: "Bearer x" } } })).toBe("[Object]");
    expect(safeLogDetail("im push held")).toBe("im push held");
    expect(safeLogDetail(undefined)).toBeUndefined();
  });

  it("err 字段：留类型、说明、调用栈和错误码这类字段，config、request、response 不写", async () => {
    const error = await realFeishuSdkError();
    const serialized = safeErrorSerializer(error);
    const text = JSON.stringify(serialized);
    expect(text).not.toContain(FAKE_FEISHU_TOKEN);
    expect(text).not.toContain(FAKE_FEISHU_APP_SECRET);
    expect(serialized).toMatchObject({ type: "AxiosError", status: 400 });
    expect(serialized).not.toHaveProperty("config");
    expect(serialized).not.toHaveProperty("request");
    expect(serialized).not.toHaveProperty("response");
    const system = Object.assign(new Error("ENOENT: no such file or directory, open '/x'"), {
      code: "ENOENT",
      errno: -2,
      syscall: "open",
      path: "/x",
      accessToken: "should-not-appear",
    });
    expect(safeErrorSerializer(system)).toMatchObject({
      type: "Error",
      message: "ENOENT: no such file or directory, open '/x' · ENOENT",
      code: "ENOENT",
      errno: -2,
      syscall: "open",
      path: "/x",
      stack: expect.stringContaining("ENOENT"),
    });
    expect(safeErrorSerializer(system)).not.toHaveProperty("accessToken");
  });

  it("Fastify 的日志换上安全的 err：{ err } 和 log.error(error) 都不带 token", async () => {
    const error = await realFeishuSdkError();
    const { lines, stream } = captureLogs();
    const app = Fastify({ logger: withSafeErrorLogging({ level: "info", stream }) });
    close = () => app.close();
    app.log.warn({ err: error }, "sdk call failed");
    app.log.error(error);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain(FAKE_FEISHU_TOKEN);
      expect(line).not.toContain(FAKE_FEISHU_APP_SECRET);
      expect(JSON.parse(line).err.message).toContain("HTTP 400");
    }
    // Server 用的也是它：本机 Agent 管理、定时任务、Fastify 自己记的 500 错误都经 err 字段
    const { lines: serverLines, stream: serverStream } = captureLogs();
    const server = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      logger: { level: "warn", stream: serverStream },
    });
    const closeFastify = close;
    close = async () => {
      await server.close();
      await closeFastify?.();
    };
    server.log.warn({ err: error }, "im target rename failed");
    const line = serverLines.find((item) => item.includes("im target rename failed"));
    expect(line).toBeDefined();
    expect(line).not.toContain(FAKE_FEISHU_TOKEN);
    expect(JSON.parse(line!).err).toMatchObject({ type: "AxiosError", status: 400 });
    // logger: true 也换上
    expect(withSafeErrorLogging(true)).toEqual({ serializers: { err: safeErrorSerializer } });
    expect(withSafeErrorLogging(false)).toBe(false);
  });
});
