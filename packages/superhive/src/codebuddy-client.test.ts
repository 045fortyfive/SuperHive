import { describe, expect, it } from "vitest";
import {
  CODEBUDDY_AUTH_HINT,
  CODEBUDDY_READ_ONLY_TOOLS,
  codebuddyArgs,
  codebuddyPermissionMode,
  codebuddySessionMode,
  createCodebuddyResponder,
  isCodebuddyHiveTool,
} from "./codebuddy-client.js";
import { AgentNonRetryableError } from "./responder.js";
import { fakeTransport, promptWith, reply, testHive } from "./test-acp-agent.js";

const OPTIONS = [
  { optionId: "allow", kind: "allow_once", name: "Allow" },
  { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
];

describe("CodeBuddy Code ACP profile", () => {
  it("pins the permission mode at launch and switches full access to fullAccess", () => {
    expect(codebuddyPermissionMode("read-only")).toBe("default");
    expect(codebuddyPermissionMode("workspace")).toBe("default");
    expect(codebuddyPermissionMode("full")).toBe("bypassPermissions");
    expect(codebuddySessionMode("workspace")).toBe("default");
    // bypassPermissions 在高危命令前还会来问，ACP 里的 fullAccess 什么都不问
    expect(codebuddySessionMode("full")).toBe("fullAccess");
    // 只读档只给读文件、搜索和调 MCP 工具要用的内置工具：settings.json 里放行了 Write、Bash 也调不到
    expect(codebuddyArgs("read-only", "glm-5.3")).toEqual([
      "--acp",
      "--permission-mode",
      "default",
      "--tools",
      "Read,Glob,Grep,LSP,ViewImage,ToolSearch,DeferExecuteTool,WaitForMcpServers",
      "--model",
      "glm-5.3",
    ]);
    expect(CODEBUDDY_READ_ONLY_TOOLS).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(Write|Edit|MultiEdit|NotebookEdit|Bash)$/)]),
    );
    expect(codebuddyArgs("workspace")).toEqual(["--acp", "--permission-mode", "default"]);
    expect(codebuddyArgs("full")).toEqual(["--acp", "--permission-mode", "bypassPermissions"]);
  });

  it("recognizes Hive's own tools by _meta codebuddy.ai/toolName", () => {
    expect(
      isCodebuddyHiveTool({
        toolCallId: "t",
        title: "{}",
        _meta: { "codebuddy.ai/toolName": "mcp__hive__hive_board_read" },
      }),
    ).toBe(true);
    expect(
      isCodebuddyHiveTool({
        toolCallId: "t",
        title: "mcp__hive__hive_board_read",
        _meta: { "codebuddy.ai/toolName": "Bash" },
      }),
    ).toBe(false);
    // 2.189.0 登录后实测：MCP 工具经 DeferExecuteTool 调用，真正的工具名在 rawInput.toolName
    const deferred = (toolName: unknown) => ({
      toolCallId: "t",
      rawInput: { params: {}, toolName },
      _meta: { "codebuddy.ai/toolName": "DeferExecuteTool" },
    });
    expect(isCodebuddyHiveTool(deferred("mcp__hive__hive_board_read"))).toBe(true);
    expect(isCodebuddyHiveTool(deferred("mcp__github__create_issue"))).toBe(false);
    expect(isCodebuddyHiveTool(deferred("Write"))).toBe(false);
    expect(isCodebuddyHiveTool(deferred(undefined))).toBe(false);
  });

  it("launches without self-update, forces the session mode and judges a read-only shell request", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      "session/new": reply({ sessionId: "c1", modes: { currentModeId: "acceptEdits" } }),
      "session/set_mode": reply({}),
      "session/prompt": promptWith([
        {
          id: "p1",
          method: "session/request_permission",
          params: {
            sessionId: "c1",
            options: OPTIONS,
            toolCall: {
              toolCallId: "t1",
              title: "{}",
              kind: "other",
              _meta: { "codebuddy.ai/toolName": "mcp__hive__hive_board_read" },
            },
          },
        },
        {
          id: "p2",
          method: "session/request_permission",
          params: {
            sessionId: "c1",
            options: OPTIONS,
            toolCall: {
              toolCallId: "t2",
              title: "`rm -rf build`",
              kind: "execute",
              _meta: { "codebuddy.ai/toolName": "Bash" },
            },
          },
        },
      ]),
    });
    const responder = createCodebuddyResponder(
      { command: "codebuddy", cwd: "/workspace", hive: testHive, access: "read-only" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const agent = agents[0]!;
    expect(agent.args).toEqual(codebuddyArgs("read-only"));
    expect(agent.env).toEqual({ DISABLE_AUTOUPDATER: "1" });
    expect(agent.request("session/set_mode")?.params).toEqual({
      sessionId: "c1",
      modeId: "default",
    });
    expect(agent.responseTo("p1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    // 只读档不能跑命令
    expect(agent.responseTo("p2")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    });
  });

  it("switches full access to fullAccess after opening the session", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      "session/new": reply({ sessionId: "c1", modes: { currentModeId: "bypassPermissions" } }),
      "session/set_mode": reply({}),
      "session/prompt": promptWith([]),
    });
    const responder = createCodebuddyResponder(
      { command: "codebuddy", cwd: "/workspace", hive: testHive, access: "full" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    expect(agents[0]!.args).toEqual(["--acp", "--permission-mode", "bypassPermissions"]);
    expect(agents[0]!.request("session/set_mode")?.params).toEqual({
      sessionId: "c1",
      modeId: "fullAccess",
    });
  });

  it("tells the room how to log in when it isn't", async () => {
    const { createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      // 2.189.0 实测：没登录时 session/new 的报错
      "session/new": (message, agent) =>
        agent.emit({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: "Authentication required", data: { category: "auth" } },
        }),
    });
    const responder = createCodebuddyResponder(
      { command: "codebuddy", cwd: "/workspace", hive: testHive },
      { createTransport },
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow(`CodeBuddy 还没有登录：${CODEBUDDY_AUTH_HINT}`);
  });
});
