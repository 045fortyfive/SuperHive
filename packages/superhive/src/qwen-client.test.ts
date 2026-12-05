import { describe, expect, it } from "vitest";
import {
  QWEN_AUTH_HINT,
  QWEN_MODEL_IDS,
  answerQwenRequest,
  createQwenResponder,
  isQwenHiveTool,
  qwenApprovalMode,
  qwenArgs,
} from "./qwen-client.js";
import { AgentNonRetryableError } from "./responder.js";
import { fakeTransport, promptWith, reply, testHive } from "./test-acp-agent.js";

const OPTIONS = [
  { optionId: "proceed_once", kind: "allow_once", name: "Allow once" },
  { optionId: "proceed_always", kind: "allow_always", name: "Always allow" },
  { optionId: "cancel", kind: "reject_once", name: "Reject" },
];

/** Qwen Code 0.29.4 实测的权限请求：kind、locations、_meta.toolName */
const permission = (id: string, toolCall: Record<string, unknown>) => ({
  id,
  method: "session/request_permission",
  params: {
    sessionId: "q1",
    options: OPTIONS,
    toolCall: { toolCallId: `${id}-call`, ...toolCall },
  },
});

describe("Qwen Code ACP profile", () => {
  it("pins the approval mode on the command line so settings.json can't loosen it", () => {
    expect(qwenApprovalMode("read-only")).toBe("default");
    expect(qwenApprovalMode("workspace")).toBe("default");
    expect(qwenApprovalMode("full")).toBe("yolo");
    expect(qwenArgs("workspace")).toEqual(["--acp", "--approval-mode", "default"]);
    // 附件目录要写成 = 的形式（数组参数，分开写会把后面的参数吞进去）
    expect(qwenArgs("full", "/tmp/att")).toEqual([
      "--acp",
      "--approval-mode",
      "yolo",
      "--include-directories=/tmp/att",
    ]);
  });

  it("maps provider-suffixed model values to bare names and back", () => {
    expect(QWEN_MODEL_IDS.fromAcp("glm-4.7(openai)")).toBe("glm-4.7");
    expect(QWEN_MODEL_IDS.fromAcp("$runtime|openai|glm-4.7(openai)")).toBe("glm-4.7");
    expect(QWEN_MODEL_IDS.fromAcp("qwen3-coder-plus")).toBe("qwen3-coder-plus");
    const values = ["qwen3.5-plus(dashscope)", "$runtime|openai|glm-4.7(openai)"];
    expect(QWEN_MODEL_IDS.toAcp("glm-4.7", values)).toBe("$runtime|openai|glm-4.7(openai)");
    // 写的就是原值、或会话里没有：原样传
    expect(QWEN_MODEL_IDS.toAcp("qwen3.5-plus(dashscope)", values)).toBe("qwen3.5-plus(dashscope)");
    expect(QWEN_MODEL_IDS.toAcp("nope", values)).toBe("nope");
  });

  it("recognizes Hive's own tools by _meta.toolName, not by the JSON title", () => {
    expect(
      isQwenHiveTool({
        toolCallId: "t",
        title: '{"content":"hi"}',
        _meta: { toolName: "mcp__hive__hive_message_send" },
      }),
    ).toBe(true);
    expect(
      isQwenHiveTool({
        toolCallId: "t",
        title: "mcp__hive__hive_message_send",
        _meta: { toolName: "run_shell_command" },
      }),
    ).toBe(false);
  });

  it("says no queued messages and refuses self-started turns", () => {
    expect(answerQwenRequest("craft/drainMidTurnQueue")).toEqual({
      messages: [],
      hasQueuedPrompt: false,
    });
    expect(answerQwenRequest("_qwencode/start_turn")).toEqual({ accepted: false });
    expect(answerQwenRequest("_qwencode/other")).toBeUndefined();
  });

  it("forces the session mode, answers its extension requests and judges permissions by tier", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      // 新会话按 settings.json 的默认模式开（这里是 auto-edit）：Hive 要切回 default
      "session/new": reply({ sessionId: "q1", modes: { currentModeId: "auto-edit" } }),
      "session/set_mode": reply({}),
      "session/prompt": promptWith([
        permission("p1", {
          title: '{"content":"hi"}',
          kind: "other",
          _meta: { toolName: "mcp__hive__hive_message_send" },
        }),
        permission("p2", {
          title: "Edit outside.txt",
          kind: "edit",
          locations: [{ path: "/elsewhere/outside.txt" }],
          rawInput: { file_path: "/elsewhere/outside.txt" },
          _meta: { toolName: "edit" },
        }),
        permission("p3", {
          title: "Edit inside.txt",
          kind: "edit",
          locations: [{ path: "/workspace/inside.txt" }],
          rawInput: { file_path: "/workspace/inside.txt" },
          _meta: { toolName: "edit" },
        }),
        { id: "x1", method: "craft/drainMidTurnQueue", params: { sessionId: "q1" } },
      ]),
    });
    const responder = createQwenResponder(
      { command: "qwen", cwd: "/workspace", hive: testHive, access: "workspace" },
      { createTransport },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toEqual({
      text: "ok",
      threadId: "q1",
    });
    const agent = agents[0]!;
    expect([agent.command, agent.args]).toEqual(["qwen", ["--acp", "--approval-mode", "default"]]);
    expect(agent.request("session/set_mode")?.params).toEqual({
      sessionId: "q1",
      modeId: "default",
    });
    // Hive 的工具放行；工作区外的写文件拒绝；工作区里的放行，都只给一次性的
    expect(agent.responseTo("p1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "proceed_once" },
    });
    expect(agent.responseTo("p2")?.result?.outcome).toEqual({
      outcome: "selected",
      optionId: "cancel",
    });
    expect(agent.responseTo("p3")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "proceed_once" },
    });
    expect(agent.responseTo("x1")?.result).toEqual({ messages: [], hasQueuedPrompt: false });
  });

  it("tells the room how to set up a model when it isn't configured", async () => {
    const { createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      // 0.29.4 实测：没配服务商时 session/new 的报错
      "session/new": (message, agent) =>
        agent.emit({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32000,
            message: "Authentication required: Use /auth to sign in or configure a model first.",
          },
        }),
    });
    const responder = createQwenResponder(
      { command: "qwen", cwd: "/workspace", hive: testHive },
      { createTransport },
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow(`Qwen Code 还没有登录：${QWEN_AUTH_HINT}`);
  });
});
