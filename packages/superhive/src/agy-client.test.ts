import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "./command-runner.js";
import { acpHiveMcpServer } from "./hive-mcp-config.js";
import {
  agyAccessArgs,
  agyEagerHiveMcpMeta,
  agySystemPromptMeta,
  createAgyResponder,
  isAgyHiveTool,
} from "./agy-client.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "agy-agent",
  token: "test-token",
};

type Message = { id?: number; method?: string; params?: any };

/** 假的 agy：应答握手、开会话和回合，记下怎么被拉起的和客户端发来的请求。resume 为真时声明支持 session/resume */
class FakeAgy implements StdioTransport {
  readonly sent: Message[] = [];
  private lines: Array<(line: string) => void> = [];

  constructor(
    readonly command: string,
    readonly args: string[],
    readonly options: { cwd: string; env?: Record<string, string> },
    private readonly resume: boolean,
    private readonly replyText = "ok",
  ) {}

  write(line: string) {
    const message = JSON.parse(line) as Message;
    this.sent.push(message);
    const reply = (result: unknown) => this.emit({ id: message.id, result });
    switch (message.method) {
      case "initialize":
        reply({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            ...(this.resume ? { sessionCapabilities: { resume: {} } } : {}),
          },
        });
        return;
      case "session/new":
        reply({ sessionId: "ses-agy" });
        return;
      case "session/resume":
      case "session/load":
      case "session/set_config_option":
        reply({});
        return;
      case "session/prompt":
        this.emit({
          method: "session/update",
          params: {
            sessionId: message.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: this.replyText },
            },
          },
        });
        reply({ stopReason: "end_turn" });
        return;
      default:
    }
  }
  onLine(listener: (line: string) => void) {
    this.lines.push(listener);
  }
  onExit() {}
  kill() {}
  emit(message: unknown) {
    for (const listener of [...this.lines]) listener(JSON.stringify(message));
  }
  request(method: string) {
    return this.sent.find((message) => message.method === method);
  }
}

/**
 * 假 agy 的 AcpResponder。agents 是拉起的进程（一次 reply 拉起一个，close 之后再 reply 会再拉起一个）；
 * resume 为真时它声明支持 session/resume，否则只能 session/load
 */
function setupAgy(
  resume: boolean,
  options: { access?: "read-only" | "full"; model?: string; replyText?: string } = {},
) {
  const agents: FakeAgy[] = [];
  const createTransport = vi.fn(
    (
      command: string,
      args: string[],
      spawnOptions: { cwd: string; env?: Record<string, string> },
    ): StdioTransport => {
      const agent = new FakeAgy(command, args, spawnOptions, resume, options.replyText);
      agents.push(agent);
      return agent;
    },
  );
  const responder = createAgyResponder(
    {
      command: "agy",
      cwd: "/workspace",
      hive,
      access: options.access ?? "read-only",
      ...(options.model ? { model: options.model } : {}),
    },
    { createTransport, requestTimeoutMs: 1_000 },
  );
  return { responder, agents };
}

describe("agy ACP profile", () => {
  it("only offers manual usage on supported CLI versions without API-key mode, never opens an ACP session", async () => {
    vi.stubEnv("GEMINI_CLI_HOME", import.meta.dirname);
    vi.stubEnv("GEMINI_API_KEY", "");
    try {
      const createTransport = vi.fn();
      const data = { groups: [{ buckets: [{ id: "3p-weekly", remaining_fraction: 0.5 }] }] };
      const usageRunner = vi
        .fn<CommandRunner>()
        .mockResolvedValueOnce({ stdout: "1.5.22", stderr: "" })
        .mockResolvedValueOnce({ stdout: JSON.stringify(data), stderr: "" })
        .mockResolvedValueOnce({ stdout: "1.5.21", stderr: "Available 1.5.25" })
        .mockResolvedValueOnce({ stdout: "1.5.23", stderr: "" })
        .mockResolvedValueOnce({ stdout: "unexpected", stderr: "" });
      const make = (startupVersion: string) =>
        createAgyResponder(
          { command: "agy", cwd: "/workspace", hive, startupVersion },
          { createTransport, usageRunner },
        );
      for (const version of ["unknown", "Node 23.1.2", "1.5.21", "1.5.22-rc1"])
        expect(make(version).refreshQuota).toBeUndefined();
      const ready = make("Antigravity CLI v1.5.22");
      expect(usageRunner).not.toHaveBeenCalled();
      expect(await ready.refreshQuota?.()).toEqual([
        {
          kind: "secondary",
          pool: "claude-gpt",
          minutes: 10080,
          remaining: 50,
          at: expect.any(String),
        },
      ]);
      expect(usageRunner.mock.calls.map(([, args]) => args)).toEqual([
        ["--version"],
        ["usage", "--json"],
      ]);
      const [, , opts] = usageRunner.mock.calls[1]!;
      expect(opts.env).toMatchObject({
        NO_BROWSER: "1",
        CI: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      });
      expect(opts.cwd).not.toBe("/workspace");
      expect(opts.input).toBeUndefined();
      expect(opts.signal).toBeDefined();
      expect(await ready.refreshQuota?.()).toBeUndefined();
      expect(usageRunner).toHaveBeenCalledTimes(3);
      expect(await ready.refreshQuota?.()).toBeUndefined();
      expect(usageRunner).toHaveBeenCalledTimes(5);
      vi.stubEnv("GEMINI_API_KEY", "mock");
      expect(make("1.5.30").refreshQuota).toBeUndefined();
      expect(createTransport).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("rejects an executor warning even when agy reports end_turn", async () => {
    const warning =
      "⚠ agent executor error: generating and executing: serializing trajectory: maxMessageTokens must be positive, got 0";
    const { responder } = setupAgy(true, { replyText: `\n${warning}\n` });
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toMatchObject({
      name: "AgentUpstreamError",
      reason: warning,
      kind: "context_overflow",
      threadId: "ses-agy",
    });
  });

  it.each([
    ["no messages fit within the context token budget", "context_overflow"],
    ["unexpected executor failure", "provider_error"],
  ])("uses the upstream failure policy for %s", async (detail, kind) => {
    const replyText = `⚠ agent executor error: ${detail}`;
    const { responder } = setupAgy(true, { replyText });
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toMatchObject({
      name: "AgentUpstreamError",
      kind,
    });
  });

  it("keeps an explanation quoting an executor warning as a normal reply", async () => {
    const replyText = "The log said: ⚠ agent executor error: example";
    const { responder } = setupAgy(true, { replyText });
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      text: replyText,
    });
  });

  it("only skips permission prompts in full access", () => {
    expect(agyAccessArgs("read-only")).toEqual([]);
    expect(agyAccessArgs("workspace")).toEqual([]);
    expect(agyAccessArgs("full")).toEqual(["--dangerously-skip-permissions"]);
  });

  it("recognises Hive MCP tools by agy's mcp_<server>_<tool> name", () => {
    expect(isAgyHiveTool({ kind: "other", name: "mcp_hive_hive_board_update" })).toBe(true);
    expect(isAgyHiveTool({ kind: "other", name: "mcp_hivex_tool" })).toBe(false);
    expect(isAgyHiveTool({ kind: "other", title: "Run mcp_hive_hive_board_update" })).toBe(false);
  });

  it("appends the Hive rules to agy's own system prompt", () => {
    expect(agySystemPromptMeta("rules")).toEqual({
      antigravity: { systemPrompt: { append: "rules" } },
    });
  });

  it("only makes the injected Hive MCP eager", () => {
    expect(agyEagerHiveMcpMeta()).toEqual({ antigravity: { eagerMcpServers: ["hive"] } });
    expect(agyEagerHiveMcpMeta().antigravity).not.toHaveProperty("forceAllToolsEager");
    // 名单里的名字就是随会话注入的那个服务
    const meta = agyEagerHiveMcpMeta() as { antigravity: { eagerMcpServers: string[] } };
    expect(meta.antigravity.eagerMcpServers).toEqual([acpHiveMcpServer(hive).name]);
  });

  it.each([
    ["read-only", ["acp"]],
    ["full", ["acp", "--dangerously-skip-permissions"]],
  ] as const)(
    "starts `agy acp` in %s access with the workspace and auto-update off",
    async (access, args) => {
      const { responder, agents } = setupAgy(false, { access, model: "gemini-3.1-pro" });
      await responder.reply({ instructions: "rules", prompt: "hi" });

      expect(agents).toHaveLength(1);
      expect(agents[0]!.command).toBe("agy");
      expect(agents[0]!.args).toEqual(args);
      expect(agents[0]!.options.cwd).toBe("/workspace");
      expect(agents[0]!.options.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    },
  );

  // agy 1.5.26 起 Hive 的工具要经 call_mcp_tool 转调，模型把参数写成文本时 MCP 拒收，所以要每次打开会话都声明
  it("hands the Hive tools to the model directly when the session opens", async () => {
    const { responder, agents } = setupAgy(true);
    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toMatchObject({
      threadId: "ses-agy",
    });

    const opened = agents[0]!.request("session/new")!;
    expect(opened.params._meta).toEqual({
      antigravity: { eagerMcpServers: ["hive"], systemPrompt: { append: "rules" } },
    });
    // 只开了注入的那一个服务
    expect(opened.params.mcpServers.map((server: { name: string }) => server.name)).toEqual([
      "hive",
    ]);
  });

  it.each(["session/resume", "session/load"] as const)(
    "keeps the Hive tools direct when a session is reopened in a new process (%s)",
    async (method) => {
      const { responder, agents } = setupAgy(method === "session/resume");
      await responder.reply({ instructions: "rules", prompt: "first" });
      await responder.close();

      await responder.reply({
        instructions: "rules",
        prompt: "second",
        threadId: "ses-agy",
        refreshInstructions: true,
      });

      const reopened = agents[1]!.request(method)!;
      expect(reopened).toBeTruthy();
      expect(reopened.params._meta).toEqual({
        antigravity: { eagerMcpServers: ["hive"], systemPrompt: { append: "rules" } },
      });
      expect(reopened.params.mcpServers).toHaveLength(1);
      // 续接的回合只发新消息：规则在会话的系统提示里
      expect(agents[1]!.request("session/prompt")?.params.prompt[0].text).toBe("second");
    },
  );
});
