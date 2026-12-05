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
 * Qoder 国内版 1.1.106 登录后实机录下的权限请求（只换了 toolCallId 和参数）：MCP 工具走内置的 mcp_call，
 * _meta.qoder.toolName 是 mcp_call，真正的工具名在 rawInput.toolName；标题是给人看的确认文字。
 * 选项是 proceed_always / proceed_once / cancel
 */
const QODER_OPTIONS = [
  { optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  { optionId: "cancel", name: "Reject", kind: "reject_once" },
];
const qoderMcpCall = (toolCallId: string, toolName: string, title: string) => ({
  toolCallId,
  status: "pending",
  title,
  content: [{ type: "content", content: { type: "text", text: title } }],
  kind: "other",
  rawInput: { arguments: { key: "qcn-check", slot: "in_progress", summary: "自检" }, toolName },
  _meta: { qoder: { toolName: "mcp_call" } },
});
const HIVE_BOARD_UPDATE = qoderMcpCall(
  "call_00_hive",
  "mcp__hive__hive_board_update",
  "Allow MCP tool hive/hive_board_update?",
);
const GITHUB_CREATE_ISSUE = qoderMcpCall(
  "call_01_github",
  "mcp__github__create_issue",
  "Allow MCP tool github/create_issue?",
);
const qoderWrite = (toolCallId: string, path: string) => ({
  toolCallId,
  status: "pending",
  title: `Edit ${path.split("/").pop()}`,
  content: [{ type: "diff", path, oldText: null, newText: "hi", _meta: { kind: "add" } }],
  kind: "edit",
  rawInput: { content: "hi", file_path: path },
  _meta: { qoder: { toolName: "Write" } },
});

/** 让假的 Qoder 一轮里依次来问这些工具调用，返回 Hive 给每个请求选的选项 */
async function qoderDecisions(
  access: "read-only" | "workspace",
  toolCalls: unknown[],
): Promise<(string | undefined)[]> {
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
          toolCalls.forEach((toolCall, index) =>
            emit(
              JSON.stringify({
                jsonrpc: "2.0",
                id: index,
                method: "session/request_permission",
                params: { sessionId: "s1", options: QODER_OPTIONS, toolCall },
              }),
            ),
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
    { edition: "qodercn", command: "qoderclicn", cwd: "/workspace", hive, access },
    { createTransport },
  );
  await responder.reply({ instructions: "rules", prompt: "hi" });
  await vi.waitFor(() =>
    expect(
      sent.filter((message) => typeof message.id === "number" && !message.method),
    ).toHaveLength(toolCalls.length),
  );
  await responder.close();
  return toolCalls.map(
    (_, index) =>
      sent.find((message) => message.id === index && !message.method)?.result?.outcome?.optionId,
  );
}

describe("Qoder Hive tools", () => {
  it("knows a Hive tool by the tool mcp_call is about to run, not by the confirmation title", () => {
    expect(isQoderHiveTool(HIVE_BOARD_UPDATE)).toBe(true);
    expect(isQoderHiveTool(GITHUB_CREATE_ISSUE)).toBe(false);
    // mcp_call 要调的工具名后面带了别的字、或者根本没写，都不算；标题写得再像也不看
    expect(
      isQoderHiveTool(
        qoderMcpCall("c1", "mcp__hive__hive_x; rm -rf ~", "Allow MCP tool hive/hive_board_update?"),
      ),
    ).toBe(false);
    expect(
      isQoderHiveTool({
        ...HIVE_BOARD_UPDATE,
        rawInput: { arguments: {} },
        title: "mcp__hive__hive_wait",
      }),
    ).toBe(false);
    // 不是 mcp_call 的内置工具（Write、Bash……）一律不算，标题是 Hive 工具名也一样
    expect(
      isQoderHiveTool({
        ...qoderWrite("c2", "/workspace/a.txt"),
        title: "mcp__hive__hive_message_send",
      }),
    ).toBe(false);
    // MCP 工具直接挂在模型上时（_meta 里就是 mcp__ 工具名）照样认
    expect(
      isQoderHiveTool({
        kind: "other",
        title: "x",
        _meta: { qoder: { toolName: "mcp__hive__hive_wait" } },
      }),
    ).toBe(true);
    // 没有 _meta 时退回按整串工具名看标题
    expect(isQoderHiveTool({ kind: "other", title: "mcp__hive__hive_wait" })).toBe(true);
    expect(isQoderHiveTool({ kind: "other", title: "mcp__hive__hive_wait foo" })).toBe(false);
  });

  it("lets a read-only Qoder call Hive tools and nothing else", async () => {
    // Hive 的工具只给一次性的允许；别的 MCP 工具、改文件在只读档都拒绝
    expect(
      await qoderDecisions("read-only", [
        HIVE_BOARD_UPDATE,
        GITHUB_CREATE_ISSUE,
        qoderWrite("call_02_write", "/workspace/hello.txt"),
      ]),
    ).toEqual(["proceed_once", "cancel", "cancel"]);
  });

  it("lets a workspace Qoder edit files in its folder and call Hive tools", async () => {
    expect(
      await qoderDecisions("workspace", [
        HIVE_BOARD_UPDATE,
        qoderWrite("call_02_write", "/workspace/hello.txt"),
      ]),
    ).toEqual(["proceed_once", "proceed_once"]);
  });
});
