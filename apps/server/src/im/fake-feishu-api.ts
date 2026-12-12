import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as lark from "@larksuiteoapi/node-sdk";

/* 测试用：本地假的飞书开放接口，拿真的飞书 SDK 出错时抛出的错误对象 */

/** 假飞书接口发出去的 tenant_access_token、应用密钥：日志里一处都不能出现 */
export const FAKE_FEISHU_TOKEN = "t-g1044log-safety-test-token";
export const FAKE_FEISHU_APP_SECRET = "app-secret-log-safety-test";

/**
 * 用真的飞书 SDK 连本地假接口，让加表情的接口回 400，拿到 SDK 原样抛出的错误对象（axios 错误，带着
 * Authorization: Bearer <token> 的请求头和换 token 时的请求体）。各处用例拿它当「飞书接口出错」
 */
export async function realFeishuSdkError(): Promise<unknown> {
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      if (request.url?.startsWith("/open-apis/auth/v3/tenant_access_token")) {
        response.end(
          JSON.stringify({
            code: 0,
            msg: "ok",
            tenant_access_token: FAKE_FEISHU_TOKEN,
            expire: 7200,
          }),
        );
        return;
      }
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          code: 231001,
          msg: "reaction type is invalid",
          error: { log_id: "LOGID-BODY-TEST" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = new lark.Client({
      appId: "cli_log_safety",
      appSecret: FAKE_FEISHU_APP_SECRET,
      domain: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      loggerLevel: lark.LoggerLevel.error,
      // SDK 自己的日志不打（它会把原始错误对象打到控制台）
      logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, trace: () => {} },
    });
    return await client.im.messageReaction
      .create({
        path: { message_id: "om_log_safety" },
        data: { reaction_type: { emoji_type: "Typing" } },
      })
      .then(
        () => {
          throw new Error("假接口应该回 400");
        },
        (error: unknown) => error,
      );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
