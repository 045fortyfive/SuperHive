import { describe, expect, it, vi } from "vitest";
import { createQoderResponder, isQoderHiveTool, qoderArgs, qoderAuthHint } from "./qoder-client.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "qoder-agent",
  token: "test-token",
};

describe("Qoder ACP profile", () => {
  it("passes the permission mode explicitly so settings.json cannot loosen it", () => {
    expect(qoderArgs("read-only")).toEqual(["--acp", "--permission-mode", "default"]);
    expect(qoderArgs("workspace", "performance")).toEqual([
      "--acp",
      "--permission-mode",
      "default",
      "--model",
      "performance",
    ]);
    expect(qoderArgs("full")).toEqual(["--acp", "--permission-mode", "bypass_permissions"]);
  });

  it("tells people how to sign in to the right edition", () => {
    expect(qoderAuthHint("qoder")).toContain("qodercli login");
    expect(qoderAuthHint("qodercn")).toContain("qoderclicn login");
    expect(qoderAuthHint("qodercn")).toContain("QODERCN_PERSONAL_ACCESS_TOKEN");
  });

  it("reports a missing sign-in without retrying", async () => {
    const createTransport = vi.fn((): StdioTransport => {
      let emit: (line: string) => void = () => undefined;
      return {
        write: (line) => {
          const message = JSON.parse(line);
          const answer = (body: Record<string, unknown>) =>
            queueMicrotask(() => emit(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body })));
          if (message.method === "initialize")
            answer({ result: { protocolVersion: 1, authMethods: [{ id: "qodercli-login" }] } });
          if (message.method === "session/new")
            answer({
              error: {
                code: -32000,
                message: "Authentication required: Authentication is required.",
              },
            });
        },
        onLine: (listener) => {
          emit = listener;
        },
        onExit: () => undefined,
        kill: () => undefined,
      };
    });
    const responder = createQoderResponder(
      { edition: "qodercn", command: "qoderclicn", cwd: "/workspace", hive },
      { createTransport },
    );
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow(
      "Qoder 国内版 还没有登录：在这台电脑的终端运行 qoderclicn login",
    );
    expect(createTransport.mock.calls[0]!.slice(0, 2)).toEqual([
      "qoderclicn",
      ["--acp", "--permission-mode", "default"],
    ]);
    await responder.close();
  });
});

/**
 * Qoder 1.1.106 的权限请求（照两个版本程序里的写法造的，没登录、没实机录过）：MCP 工具的标题是
 * 「<工具> (<服务器>)」，工具名在 _meta.qoder.toolName；选项是 proceed_always_and_save / proceed_once / cancel
 */
const QODER_OPTIONS = [
  {
    optionId: "proceed_always_and_save",
    name: 'Always allow "hive_message_send"',
    kind: "allow_always",
  },
  { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  { optionId: "cancel", name: "Reject", kind: "reject_once" },
];
const qoderToolCall = (toolCallId: string, title: string, toolName: string) => ({
  toolCallId,
  status: "pending",
  title,
  content: [],
  kind: "other",
  rawInput: {},
  _meta: { qoder: { toolName } },
});

describe("Qoder Hive tools", () => {
  it("knows Hive tools by _meta.qoder.toolName, not by the confirmation title", () => {
    expect(
      isQoderHiveTool(
        qoderToolCall("t1", "hive_message_send (hive)", "mcp__hive__hive_message_send"),
      ),
    ).toBe(true);
    expect(
      isQoderHiveTool(
        qoderToolCall("t2", "Confirm MCP Tool Execution", "mcp__hive__hive_board_update"),
      ),
    ).toBe(true);
    // 标题写成 Hive 工具名也不算：以 _meta 里的工具名为准
    expect(
      isQoderHiveTool(qoderToolCall("t3", "mcp__hive__hive_message_send", "run_shell_command")),
    ).toBe(false);
    expect(
      isQoderHiveTool(qoderToolCall("t4", "create_issue (github)", "mcp__github__create_issue")),
    ).toBe(false);
    expect(
      isQoderHiveTool(qoderToolCall("t5", "x", "mcp__hive__hive_message_send; rm -rf ~")),
    ).toBe(false);
    // 没有 _meta 时退回按整串工具名看标题
    expect(isQoderHiveTool({ kind: "other", title: "mcp__hive__hive_wait" })).toBe(true);
    expect(isQoderHiveTool({ kind: "other", title: "mcp__hive__hive_wait foo" })).toBe(false);
  });

  it("lets a read-only Qoder call Hive tools and nothing else", async () => {
    const sent: any[] = [];
    let emit: (line: string) => void = () => undefined;
    const createTransport = vi.fn((): StdioTransport => ({
      write: (line) => {
        const message = JSON.parse(line);
        sent.push(message);
        const reply = (result: unknown) =>
          queueMicrotask(() => emit(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })));
        if (message.method === "initialize") reply({ protocolVersion: 1 });
        if (message.method === "session/new") reply({ sessionId: "s1" });
        if (message.method === "session/prompt") {
          queueMicrotask(() => {
            const ask = (id: string, toolCall: unknown) =>
              emit(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  method: "session/request_permission",
                  params: { sessionId: "s1", options: QODER_OPTIONS, toolCall },
                }),
              );
            ask(
              "p1",
              qoderToolCall(
                "toolu_1",
                "Confirm MCP Tool Execution",
                "mcp__hive__hive_message_send",
              ),
            );
            ask(
              "p2",
              qoderToolCall("toolu_2", "create_issue (github)", "mcp__github__create_issue"),
            );
            emit(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "ok" },
                  },
                },
              }),
            );
            reply({ stopReason: "end_turn" });
          });
        }
      },
      onLine: (listener) => {
        emit = listener;
      },
      onExit: () => undefined,
      kill: () => undefined,
    }));
    const responder = createQoderResponder(
      { edition: "qoder", command: "qodercli", cwd: "/workspace", hive, access: "read-only" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    await vi.waitFor(() => expect(sent.find((message) => message.id === "p2")).toBeTruthy());
    // Hive 的工具只给一次性的允许；别的 MCP 工具在只读档拒绝
    expect(sent.find((message) => message.id === "p1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "proceed_once" },
    });
    expect(sent.find((message) => message.id === "p2")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "cancel" },
    });
    await responder.close();
  });
});
