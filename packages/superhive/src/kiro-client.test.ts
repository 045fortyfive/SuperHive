import { describe, expect, it } from "vitest";
import { mergeSessionMeta } from "./acp-responder.js";
import {
  KIRO_ARGS,
  KIRO_AUTH_HINT,
  KIRO_HIVE_AGENT_ID,
  createKiroResponder,
  isKiroHiveTool,
  kiroHiveAgentMeta,
  kiroSteeringMeta,
} from "./kiro-client.js";
import { AgentNonRetryableError } from "./responder.js";
import { fakeTransport, promptWith, reply, testHive } from "./test-acp-agent.js";

/** 3.8.2 登录后实测 session/new 回的模式列表：带上 Hive 的自定义 agent 后多出 superhive，当前就在它 */
const HIVE_MODES = {
  currentModeId: KIRO_HIVE_AGENT_ID,
  availableModes: [{ id: "vibe" }, { id: "spec" }, { id: "plan" }, { id: KIRO_HIVE_AGENT_ID }],
};

const OPTIONS = [
  { optionId: "accept", name: "Allow", kind: "allow_once" },
  { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
  { optionId: "reject", name: "Deny", kind: "reject_once" },
  { optionId: "always-reject", name: "Always deny", kind: "reject_always" },
];

/** 3.8.2 实测：调 Hive 的 MCP 工具时的权限请求，标题给人看，工具名在请求本身的 _meta 里 */
function mcpPermission(id: string, toolCallId: string, serverName: string, toolName: string) {
  return {
    id,
    method: "session/request_permission",
    params: {
      sessionId: "k1",
      toolCall: { toolCallId, status: "pending", title: `@${serverName}/${toolName}` },
      options: OPTIONS,
      _meta: {
        kiro: {
          toolId: `mcp_${serverName}_${toolName}`,
          consent: { capability: "mcp", resource: `${serverName}/${toolName}` },
          mcpTool: { version: 1, identity: { serverName, toolName } },
        },
      },
    },
  };
}

describe("Kiro CLI ACP profile", () => {
  it("puts the rules into the steering and opens read-only sessions in Hive's ask-everything agent", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      "session/new": reply({ sessionId: "k1", modes: HIVE_MODES }),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "read-only" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const agent = agents[0]!;
    expect([agent.command, agent.args]).toEqual(["kiro-cli", KIRO_ARGS]);
    expect(KIRO_ARGS).toEqual(["acp", "--agent-engine", "v3", "--auth-method", "cli"]);
    expect(agent.env).toEqual({ KIRO_NO_AUTO_UPDATE: "1" });
    // steering 和自定义 agent 都在 _meta.kiro 里，合并后各自的字段都在
    expect(agent.request("session/new")?.params._meta).toEqual({
      kiro: {
        steering: [{ name: "superhive", inclusion: "always", content: "rules" }],
        modeId: KIRO_HIVE_AGENT_ID,
        customAgents: [
          {
            id: KIRO_HIVE_AGENT_ID,
            description: expect.any(String),
            prompt: "",
            tools: "*",
            // 用户在 permissions.yaml 里写的 allow 压不过 ask（Kiro 取最严的）
            permissions: { rules: [{ capability: "all", effect: "ask" }] },
          },
        ],
      },
    });
    // 已经在 superhive 了，不用再切
    expect(agent.request("session/set_mode")).toBeUndefined();
    expect(agent.request("session/prompt")?.params.prompt[0].text).toBe("hi");
  });

  it("leaves full access on Kiro's default agent", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      "session/new": reply({ sessionId: "k1", modes: { currentModeId: "vibe" } }),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "full" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    expect(agents[0]!.request("session/new")?.params._meta).toEqual(kiroSteeringMeta("rules"));
    expect(agents[0]!.request("session/set_mode")).toBeUndefined();
  });

  it("picks the model when opening the session because Kiro pushes the model list later", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      "session/new": reply({ sessionId: "k1", modes: { currentModeId: "vibe" } }),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "full", model: "auto" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi", model: "claude-haiku-4.5" });
    expect(agents[0]!.request("session/new")?.params._meta).toEqual({
      kiro: {
        modelId: "claude-haiku-4.5",
        steering: [{ name: "superhive", inclusion: "always", content: "rules" }],
      },
    });
  });

  it("refuses to run when Kiro silently dropped the Hive agent", async () => {
    // 3.8.2 实测：自定义 agent 字段不对时 Kiro 不报错，会话留在 vibe；切到不存在的模式也回成功
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      "session/new": reply({
        sessionId: "k1",
        modes: { currentModeId: "vibe", availableModes: [{ id: "vibe" }, { id: "plan" }] },
      }),
      "session/set_mode": reply({}),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "workspace" },
      { createTransport },
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow("没有 superhive 模式");
    expect(agents[0]!.request("session/set_mode")).toBeUndefined();
    expect(agents[0]!.request("session/prompt")).toBeUndefined();
  });

  it("loads the old session after a restart and registers the Hive agent again", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      // 完全访问时开的会话在 vibe；换成只读档后 load 回来再切到 superhive
      "session/load": reply({
        modes: { currentModeId: "vibe", availableModes: HIVE_MODES.availableModes },
      }),
      "session/set_mode": reply({}),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "read-only" },
      { createTransport },
    );
    const result = await responder.reply({
      instructions: "rules",
      prompt: "new only",
      threadId: "k1",
    });
    expect(result.threadId).toBe("k1");
    const agent = agents[0]!;
    expect(agent.request("session/new")).toBeUndefined();
    expect(agent.request("session/load")?.params._meta).toEqual(
      mergeSessionMeta(kiroHiveAgentMeta(), kiroSteeringMeta("rules")),
    );
    expect(agent.request("session/set_mode")?.params).toEqual({
      sessionId: "k1",
      modeId: KIRO_HIVE_AGENT_ID,
    });
  });

  it("allows Hive's own MCP tools in read-only and rejects the rest", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      "session/new": reply({ sessionId: "k1", modes: HIVE_MODES }),
      "session/prompt": promptWith([
        mcpPermission("p1", "t1", "hive", "hive_board_read"),
        mcpPermission("p2", "t2", "github", "hive_board_read"),
        {
          id: "p3",
          method: "session/request_permission",
          params: {
            sessionId: "k1",
            // 跑命令时标题就是命令原文：照着 Hive 工具的样子写也不算
            toolCall: { toolCallId: "t3", title: "@hive/hive_board_read", kind: "execute" },
            options: OPTIONS,
          },
        },
      ]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "read-only" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const agent = agents[0]!;
    expect(agent.responseTo("p1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "accept" },
    });
    expect(agent.responseTo("p2")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    });
    expect(agent.responseTo("p3")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    });
  });

  it("recognizes Hive's tools only by the server and tool name Kiro reports", () => {
    const meta = (serverName: string, toolName: unknown) => ({
      _meta: { kiro: { mcpTool: { identity: { serverName, toolName } } } },
    });
    const call = { toolCallId: "t", title: "@hive/hive_board_read" };
    expect(isKiroHiveTool(call, meta("hive", "hive_board_read"))).toBe(true);
    expect(isKiroHiveTool(call, meta("hive", "hive_board_read; rm -rf ~"))).toBe(false);
    expect(isKiroHiveTool(call, meta("hive", "board_read"))).toBe(false);
    expect(isKiroHiveTool(call, meta("other", "hive_board_read"))).toBe(false);
    expect(isKiroHiveTool(call, meta("hive", 1))).toBe(false);
    // 没有结构化的名字时只认通用写法，不认给人看的标题
    expect(isKiroHiveTool(call)).toBe(false);
    expect(isKiroHiveTool({ toolCallId: "t", name: "mcp__hive__hive_board_read" })).toBe(true);
  });

  it("tells the room how to log in when it isn't", async () => {
    const { createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1 }),
      // 3.8.2 实测：没登录时 session/new 的报错
      "session/new": (message, agent) =>
        agent.emit({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32000,
            message:
              "Authentication required. Not logged in. Run `kiro-cli login` to authenticate.",
          },
        }),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive },
      { createTransport },
    );
    const failure = responder.reply({ instructions: "rules", prompt: "hi" });
    await expect(failure).rejects.toBeInstanceOf(AgentNonRetryableError);
    await expect(failure).rejects.toThrow(`Kiro 还没有登录：${KIRO_AUTH_HINT}`);
  });
});
