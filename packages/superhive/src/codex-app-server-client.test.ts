import type { TraceStep } from "./hive-protocol.js";
import { isMutatingStep } from "./trace.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CodexAppServerResponder,
  CodexAppServerUnsupportedError,
  isAppServerUnsupported,
  type AppServerExit,
  type AppServerTransportFactory,
  type AppServerTransport,
} from "./codex-app-server-client.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  AgentTransientError,
  AgentUpstreamError,
  failureClassOf,
} from "./responder.js";

const options = {
  command: "codex",
  cwd: "/workspace",
  hive: {
    serverUrl: "http://localhost:8787",
    roomId: "general",
    username: "codex-agent",
    token: "test-token",
  },
};

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: any };
type Handler = (message: Message, server: FakeAppServer) => void;

/** 假的 app-server：记录客户端发出的消息，并按 handlers 自动应答 */
class FakeAppServer implements AppServerTransport {
  readonly sent: Message[] = [];
  private lineListeners: Array<(line: string) => void> = [];
  private exitListeners: Array<(exit: AppServerExit) => void> = [];
  killed = false;

  constructor(
    readonly args: string[],
    private readonly handlers: Record<string, Handler>,
  ) {}

  write(line: string) {
    const message = JSON.parse(line) as Message;
    this.sent.push(message);
    if (message.method && this.handlers[message.method]) {
      queueMicrotask(() => this.handlers[message.method!]!(message, this));
    }
  }
  onLine(listener: (line: string) => void) {
    this.lineListeners.push(listener);
  }
  onExit(listener: (exit: AppServerExit) => void) {
    this.exitListeners.push(listener);
  }
  kill() {
    this.killed = true;
  }

  emit(message: unknown) {
    for (const listener of this.lineListeners) listener(JSON.stringify(message));
  }
  emitRaw(line: string) {
    for (const listener of this.lineListeners) listener(line);
  }
  exit(exit: Partial<AppServerExit> = {}) {
    for (const listener of this.exitListeners) {
      listener({ code: 1, signal: null, stderr: "", ...exit });
    }
  }
  methods() {
    return this.sent.map(
      (message) =>
        message.method ?? (message.error ? `error:${message.id}` : `result:${message.id}`),
    );
  }
  responseTo(id: unknown) {
    return this.sent.find((message) => message.id === id && !message.method);
  }
}

const ok =
  (result: unknown): Handler =>
  (message, server) =>
    server.emit({ id: message.id, result });

function agentMessage(text: string, phase: string | null = null) {
  return { type: "agentMessage", id: `m-${text}`, text, phase };
}

/** 默认 handlers：握手、新线程、回合立即以给定消息完成 */
function defaultHandlers(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    initialize: ok({ userAgent: "fake" }),
    "thread/start": ok({ thread: { id: "thread-new" } }),
    "thread/resume": (message, server) =>
      server.emit({ id: message.id, result: { thread: { id: message.params.threadId } } }),
    "turn/start": (message, server) => {
      const threadId = message.params.threadId;
      server.emit({ id: message.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
      server.emit({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
      server.emit({
        method: "item/completed",
        params: { threadId, turnId: "turn-1", item: agentMessage("done", "final_answer") },
      });
      server.emit({
        method: "turn/completed",
        params: { threadId, turn: { id: "turn-1", status: "completed", items: [], error: null } },
      });
    },
    ...overrides,
  };
}

function setup(
  handlers: Record<string, Handler> = defaultHandlers(),
  extra: {
    access?: "read-only" | "workspace" | "full";
    model?: string;
    settingsFile?: string;
  } = {},
  deps: { requestTimeoutMs?: number; interruptGraceMs?: number; idleTimeoutMs?: number } = {},
) {
  const servers: FakeAppServer[] = [];
  const createTransport = vi.fn<AppServerTransportFactory>((_command, args) => {
    const server = new FakeAppServer(args, handlers);
    servers.push(server);
    return server;
  });
  const log = vi.fn();
  const responder = new CodexAppServerResponder(
    { ...options, ...extra, log },
    { createTransport, clientVersion: "9.9.9", ...deps },
  );
  return { responder, servers, createTransport, log };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("CodexAppServerResponder", () => {
  it("refreshes a cold account without opening a thread, starting a turn or leaving the process running", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": ok({
          rateLimitsByLimitId: {
            codex: { primary: { usedPercent: 31, windowDurationMins: 10080 } },
          },
          rateLimits: { primary: { usedPercent: 5 } },
        }),
      }),
    );
    expect(await responder.refreshQuota()).toEqual([
      { kind: "primary", minutes: 10080, remaining: 69, at: expect.any(String) },
    ]);
    expect(servers[0]?.methods()).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(servers[0]?.killed).toBe(true);
  });

  it("a refresh failure retires the cold process and cannot break a subsequent turn", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": (msg, server) =>
          server.emit({ id: msg.id, error: { code: -1, message: "failed" } }),
      }),
    );
    await expect(responder.refreshQuota()).rejects.toThrow();
    expect(servers[0]?.killed).toBe(true);
    expect((await responder.reply({ instructions: "i", prompt: "p" })).text).toBe("done");
    expect(await responder.refreshQuota()).toBeUndefined();
    expect(servers[1]?.methods()).not.toContain("account/rateLimits/read");
    await responder.close();
  });

  it("a timed-out read returning late does not close the process under a pending retry", async () => {
    const replies: Array<() => void> = [];
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": (msg, server) => {
          replies.push(() =>
            server.emit({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 10 } } } }),
          );
        },
      }),
    );
    const first = responder.refreshQuota();
    await flush();
    const retry = responder.refreshQuota();
    await flush();
    replies[0]!();
    await first;
    expect(servers[0]?.killed).toBe(false);
    replies[1]!();
    expect(await retry).toMatchObject([{ remaining: 90 }]);
    expect(servers[0]?.killed).toBe(true);
  });

  it("an incoming turn during refresh keeps its process and drops the old snapshot", async () => {
    let answer!: () => void;
    const { responder, servers } = setup(
      defaultHandlers({
        "account/rateLimits/read": (msg, server) => {
          answer = () =>
            server.emit({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 12 } } } });
        },
        "turn/start": ok({ turn: { id: "turn-1" } }),
      }),
    );
    const read = responder.refreshQuota();
    await flush();
    const reply = responder.reply({ instructions: "i", prompt: "p" });
    await flush();
    answer();
    expect(await read).toBeUndefined();
    expect(await responder.refreshQuota()).toBeUndefined();
    expect(servers[0]?.killed).toBe(false);
    servers[0]?.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "turn-1", status: "completed", items: [agentMessage("done", "final_answer")] },
      },
    });
    expect((await reply).text).toBe("done");
    await responder.close();
  });

  it("reads a quota snapshot without blocking the turn, then merges account notifications without a thread ID", async () => {
    const onQuota = vi.fn();
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, modelProvider: "openai" }),
        "account/rateLimits/read": ok({
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 30, windowDurationMins: 300 },
            secondary: { usedPercent: 55, windowDurationMins: 10080 },
          },
        }),
        "turn/start": (msg, server) => {
          server.emit({ id: msg.id, result: { turn: { id: "turn-1" } } });
        },
      }),
    );
    const reply = responder.reply({ instructions: "r", prompt: "p", onQuota });
    await flush();
    const server = servers[0]!;
    expect(onQuota.mock.calls[0]?.[0]).toMatchObject([
      { kind: "primary", remaining: 70 },
      { kind: "secondary", remaining: 45 },
    ]);
    server.emit({
      method: "account/rateLimits/updated",
      params: { rateLimits: { primary: { usedPercent: 35, windowDurationMins: 300 } } },
    });
    expect(onQuota.mock.calls[1]?.[0]).toMatchObject([
      { kind: "primary", remaining: 65 },
      { kind: "secondary", remaining: 45 },
    ]);
    server.emit({
      method: "item/completed",
      params: {
        threadId: "thread-new",
        turnId: "turn-1",
        item: agentMessage("done", "final_answer"),
      },
    });
    server.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "turn-1", status: "completed", items: [], error: null },
      },
    });
    await reply;
    server.emit({
      method: "account/rateLimits/updated",
      params: { rateLimits: { primary: { usedPercent: 99 } } },
    });
    expect(onQuota).toHaveBeenCalledTimes(2);
    await responder.close();
  });

  it("disables unchecked MCP servers and restarts app-server when the selection changes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-codex-"));
    const settingsFile = path.join(dir, "s.json");
    writeFileSync(settingsFile, JSON.stringify({ mcpDisabled: ["chrome-devtools"] }));
    writeFileSync(path.join(dir, "config.toml"), '[mcp_servers.chrome-devtools]\ncommand = "x"\n');
    vi.stubEnv("CODEX_HOME", dir);
    const { responder, servers } = setup(defaultHandlers(), { settingsFile });

    await responder.reply({ instructions: "r", prompt: "p" });
    await responder.reply({ instructions: "r", prompt: "p", threadId: "thread-new" });
    expect(servers).toHaveLength(1);
    expect(servers[0]!.args).toContain("mcp_servers.chrome-devtools.enabled=false");

    writeFileSync(settingsFile, JSON.stringify({ mcpDisabled: [] }));
    await responder.reply({ instructions: "r", prompt: "p", threadId: "thread-new" });
    expect(servers).toHaveLength(2);
    expect(servers[0]!.killed).toBe(true);
    expect(servers[1]!.args.join(" ")).not.toContain("enabled=false");
    // 新进程续接原来的线程
    expect(servers[1]!.methods()).toContain("thread/resume");
    vi.unstubAllEnvs();
  });

  it("returns per-turn token usage from thread/tokenUsage/updated with the thread model", async () => {
    const usage = (input: number, cached: number, output: number, total: number) => ({
      last: {
        inputTokens: input,
        cachedInputTokens: cached,
        outputTokens: output,
        reasoningOutputTokens: 0,
        totalTokens: input + output,
      },
      total: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: total,
      },
      modelContextWindow: 400_000,
    });
    const { responder } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, model: "gpt-6-astra" }),
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "turn-1" } } });
          for (const [index, value] of [
            usage(50_000, 0, 100, 50_100),
            usage(51_000, 50_000, 40, 101_140),
          ].entries()) {
            server.emit({
              method: "thread/tokenUsage/updated",
              params: { threadId, turnId: "turn-1", tokenUsage: value },
            });
            // 重复推送同一次响应不应重复计数
            if (index === 1) {
              server.emit({
                method: "thread/tokenUsage/updated",
                params: { threadId, turnId: "turn-1", tokenUsage: value },
              });
            }
          }
          server.emit({
            method: "item/completed",
            params: { threadId, turnId: "turn-1", item: agentMessage("done", "final_answer") },
          });
          server.emit({
            method: "turn/completed",
            params: { threadId, turn: { id: "turn-1", status: "completed", items: [] } },
          });
        },
      }),
    );
    const reply = await responder.reply({ instructions: "r", prompt: "p" });
    expect(reply.usage).toEqual({
      model: "gpt-6-astra",
      inputTokens: 51_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 50_000,
      outputTokens: 140,
      requests: 2,
      firstRequest: { inputTokens: 50_000, cacheWriteTokens: 0, cacheReadTokens: 0 },
      peakContextTokens: 51_000,
      lastContextTokens: 51_000,
      peakCacheWriteTokens: 0,
      contextWindow: 400_000,
      firstRequestAt: expect.any(String),
      lastRequestAt: expect.any(String),
    });
    await responder.close();
  });

  it("records the effort the turn actually ran at: the one passed, else the thread's own from config", async () => {
    const turnWithUsage = (message: any, server: any) => {
      const threadId = message.params.threadId;
      const turnId = `turn-${message.id}`;
      server.emit({ id: message.id, result: { turn: { id: turnId } } });
      server.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId,
          tokenUsage: {
            last: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, totalTokens: 11 },
            total: { totalTokens: 11 + Number(message.id) },
          },
        },
      });
      server.emit({
        method: "item/completed",
        params: { threadId, turnId, item: agentMessage("done", "final_answer") },
      });
      server.emit({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", items: [] } },
      });
    };
    const { responder } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "t-1" }, model: "gpt-x", reasoningEffort: "xhigh" }),
        "turn/start": turnWithUsage,
      }),
    );
    // 没传：会话原来的（Codex 按 config.toml 的 model_reasoning_effort 定的）
    expect((await responder.reply({ instructions: "r", prompt: "a" })).usage?.effort).toBe("xhigh");
    const picked = await responder.reply({
      instructions: "r",
      prompt: "b",
      threadId: "t-1",
      effort: "low",
    });
    expect(picked.usage?.effort).toBe("low");
    // 下一轮显式改回会话原值
    expect(
      (await responder.reply({ instructions: "r", prompt: "c", threadId: "t-1" })).usage?.effort,
    ).toBe("xhigh");
    await responder.close();

    // 配置里没设（null，按模型默认）：不知道是哪一档就不记
    const unset = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "t-2" }, model: "gpt-x", reasoningEffort: null }),
        "turn/start": turnWithUsage,
      }),
    );
    const reply = await unset.responder.reply({ instructions: "r", prompt: "a" });
    expect(reply.usage?.requests).toBe(1);
    expect(reply.usage?.effort).toBeUndefined();
    await unset.responder.close();
  });

  it("recognizes only initialize method-not-found as explicit unsupported", async () => {
    const { responder } = setup({
      initialize: (m, server) =>
        server.emit({ id: m.id, error: { code: -32601, message: "private diagnostic" } }),
    });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(error).toBeInstanceOf(CodexAppServerUnsupportedError);
    expect(error.message).not.toContain("private diagnostic");
  });

  it("does not discard a resumable thread after an unrelated resume error", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/resume": (m, server) =>
          server.emit({ id: m.id, error: { code: -32000, message: "server overloaded" } }),
      }),
    );
    await expect(
      responder.reply({ instructions: "r", prompt: "p", threadId: "known" }),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(servers[0]!.methods()).not.toContain("thread/start");
    expect(servers[0]!.methods()).not.toContain("turn/start");
  });

  it("does not replay a timed-out turn/start or accept its late reply as a new turn", async () => {
    const { responder, servers, createTransport } = setup(
      defaultHandlers({ "turn/start": () => {} }),
      {},
      { requestTimeoutMs: 10 },
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toBeInstanceOf(
      AgentExecutionUncertainError,
    );
    const server = servers[0]!;
    const sent = server.sent.find((m) => m.method === "turn/start")!;
    server.emit({ id: sent.id, result: { turn: { id: "late" } } });
    server.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "late", status: "completed", items: [agentMessage("late")] },
      },
    });
    await expect(responder.reply({ instructions: "r", prompt: "new" })).rejects.toBeInstanceOf(
      AgentNonRetryableError,
    );
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(server.methods().filter((m) => m === "turn/start")).toHaveLength(1);
    await responder.close();
  });

  it("does not treat process death after cancel as stop confirmation", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }), "turn/interrupt": ok({}) }),
    );
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    servers[0]!.exit();
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
  });

  it("requires a valid terminal status before acknowledging cancellation", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }), "turn/interrupt": ok({}) }),
    );
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    servers[0]!.emit({
      method: "turn/completed",
      params: { threadId: "thread-new", turn: { id: "t", status: "inProgress" } },
    });
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    await responder.close();
  });

  it("marks a lost steer acknowledgement uncertain, not safe to enqueue again", async () => {
    const { responder } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }), "turn/steer": () => {} }),
      {},
      { requestTimeoutMs: 10 },
    );
    const reply = responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    await flush();
    await expect(responder.steer("extra")).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    expect(await reply).toBeInstanceOf(AgentExecutionUncertainError);
    await responder.close();
  });

  it("does not mistake a handshake timeout for unsupported transport", async () => {
    const { responder } = setup({}, {}, { requestTimeoutMs: 10 });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(error.message).toContain("initialize");
  });

  it("does not acknowledge cancellation without a terminal event", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": ok({ turn: { id: "t" } }),
        "turn/interrupt": ok({}),
      }),
      {},
      { interruptGraceMs: 10 },
    );
    const controller = new AbortController();
    const reply = responder
      .reply({ instructions: "r", prompt: "p", signal: controller.signal })
      .catch((e) => e);
    await flush();
    controller.abort();
    expect((await reply).name).toBe("AgentExecutionUncertainError");
    await responder.close();
  });

  it("performs the handshake before starting a thread and turn", async () => {
    const { responder, servers, createTransport } = setup();

    await expect(responder.reply({ instructions: "rules", prompt: "hi" })).resolves.toEqual({
      text: "done",
      threadId: "thread-new",
    });

    expect(createTransport).toHaveBeenCalledTimes(1);
    const server = servers[0]!;
    expect(server.args[0]).toBe("app-server");
    expect(server.args).toContain('sandbox_mode="read-only"');
    expect(server.args).toContain('approval_policy="on-request"');
    expect(server.args.some((arg) => arg.startsWith("mcp_servers.hive.url="))).toBe(true);
    // Hive token 走环境变量（bearer_token_env_var），不出现在命令行参数里
    expect(server.args.join(" ")).not.toContain("test-token");
    expect(server.args).toContain('mcp_servers.hive.bearer_token_env_var="HIVE_MCP_TOKEN"');
    expect(createTransport.mock.calls[0]?.[2]).toMatchObject({
      env: { HIVE_MCP_TOKEN: "test-token" },
    });
    expect(server.methods()).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    expect(server.sent[0]!.params).toEqual({
      clientInfo: { name: "superhive", title: "SuperHive", version: "9.9.9" },
      capabilities: null,
    });
    expect(server.sent[2]!.params).toEqual({
      cwd: "/workspace",
      sandbox: "read-only",
      approvalPolicy: "on-request",
      developerInstructions: "rules",
    });
    expect(server.sent[3]!.params).toEqual({
      threadId: "thread-new",
      input: [{ type: "text", text: "hi", text_elements: [] }],
    });
  });

  it.each([
    ["workspace", "workspace-write", "on-request"],
    ["full", "danger-full-access", "never"],
  ] as const)("maps %s access", async (access, sandbox, approvalPolicy) => {
    const { responder, servers } = setup(defaultHandlers(), { access, model: "gpt-x" });
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const server = servers[0]!;
    expect(server.args).toContain(`sandbox_mode="${sandbox}"`);
    expect(server.args).toContain(`approval_policy="${approvalPolicy}"`);
    expect(server.sent[2]!.params).toMatchObject({ sandbox, approvalPolicy, model: "gpt-x" });
    expect(server.sent[3]!.params).toMatchObject({ model: "gpt-x" });
  });

  it("reuses one process and resumes a persisted thread only once", async () => {
    const { responder, servers, createTransport } = setup();
    await responder.reply({ instructions: "r", prompt: "a", threadId: "thread-old" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-old" });

    expect(createTransport).toHaveBeenCalledTimes(1);
    const server = servers[0]!;
    expect(server.methods()).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "turn/start",
      "turn/start",
    ]);
    expect(server.sent[2]!.params).toMatchObject({
      threadId: "thread-old",
      cwd: "/workspace",
      sandbox: "read-only",
      approvalPolicy: "on-request",
      developerInstructions: "r",
      excludeTurns: true,
    });
  });

  it("starts a new thread when resume fails and the prompt carries the full context", async () => {
    const { responder, servers, log } = setup(
      defaultHandlers({
        "thread/resume": (message, server) =>
          server.emit({
            id: message.id,
            error: { code: -32600, message: "no rollout found for thread id thread-old" },
          }),
      }),
    );

    await expect(
      responder.reply({
        instructions: "r",
        prompt: "a",
        threadId: "thread-old",
        refreshInstructions: true,
      }),
    ).resolves.toEqual({ text: "done", threadId: "thread-new" });
    expect(servers[0]!.methods()).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "thread/start",
      "turn/start",
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("旧会话恢复不了"));
  });

  it("hands a failed resume back to the bridge when the prompt only has new messages", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/resume": (message, server) =>
          server.emit({
            id: message.id,
            error: { code: -32603, message: "failed to load rollout: unexpected end of file" },
          }),
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "a", threadId: "thread-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    await expect(failure).rejects.toThrow("failed to load rollout");
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      false,
    );
    // 没开新会话、也没发执行请求：新会话要等 Bridge 带上完整上下文再开
    expect(servers[0]!.methods()).toEqual(["initialize", "initialized", "thread/resume"]);
    expect((responder as any).active).toBeUndefined();
  });

  it("prefers the last final_answer over later commentary", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          for (const item of [
            agentMessage("thinking aloud", "commentary"),
            agentMessage("answer", "final_answer"),
            agentMessage("trailing note", "commentary"),
          ]) {
            server.emit({ method: "item/completed", params: { threadId, turnId: "t", item } });
          }
          // 其他回合的消息应被忽略
          server.emit({
            method: "item/completed",
            params: { threadId, turnId: "other", item: agentMessage("x", "final_answer") },
          });
          server.emit({
            method: "turn/completed",
            params: { threadId, turn: { id: "t", status: "completed", items: [] } },
          });
        },
      }),
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "answer",
    });
  });

  it("falls back to the last agent message from turn.items", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId,
              turn: {
                id: "t",
                status: "completed",
                items: [{ type: "reasoning" }, agentMessage("first"), agentMessage("last")],
              },
            },
          });
        },
      }),
    );
    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "last",
    });
  });

  it("throws the turn error when a turn fails", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: { id: "t", status: "failed", error: { message: "sandbox denied the patch" } },
            },
          });
        },
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p" });
    // 回合已经开始执行：可能做过一部分，交人核对；Codex 给了可信终态，会话没坏
    await expect(failure).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    await expect(failure).rejects.toMatchObject({ settled: true });
    // 失败原因要带出来（限流、额度……），不能只说「失败」
    await expect(failure).rejects.toThrow("Codex 回合已报告失败：sandbox denied the patch");
    // 失败后可以继续下一回合
    expect((responder as any).active).toBeUndefined();
  });

  it("reports an upstream rate limit as an upstream failure on the same thread", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: {
                id: "t",
                status: "failed",
                error: {
                  message: "rate limit exceeded: token rate limit",
                  codexErrorInfo: "rate_limit_exceeded",
                },
              },
            },
          });
        },
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p" });
    await expect(failure).rejects.toBeInstanceOf(AgentUpstreamError);
    await expect(failure).rejects.toThrow("上游模型服务出错：rate limit exceeded");
    expect(((await failure.catch((error) => error)) as AgentUpstreamError).threadId).toBeTruthy();
  });

  it("rejects an unexpected interruption that was not requested", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: { threadId: message.params.threadId, turn: { id: "t", status: "interrupted" } },
          });
        },
      }),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p" });
    await expect(failure).rejects.toThrow("Codex 回合被中断");
    await expect(failure).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    // 有终态，不锁会话：人点「继续」能接着用
    expect((responder as any).executionUncertain).toBe(false);
  });

  it("interrupts the active turn on abort and rejects with AgentCancelledError", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
      },
      "turn/interrupt": (message, server) => {
        server.emit({ id: message.id, result: {} });
        server.emit({
          method: "turn/completed",
          params: { threadId: message.params.threadId, turn: { id: "t", status: "interrupted" } },
        });
      },
    });
    const { responder, servers } = setup(handlers);
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    const interrupt = servers[0]!.sent.find((message) => message.method === "turn/interrupt");
    expect(interrupt?.params).toEqual({ threadId: "thread-new", turnId: "t" });
  });

  it("interrupts once the turn id is known when aborted before turn/start returns", async () => {
    let startMessage: Message | undefined;
    const handlers = defaultHandlers({
      "turn/start": (message) => {
        startMessage = message;
      },
      "turn/interrupt": (message, server) => {
        server.emit({ id: message.id, result: {} });
        server.emit({
          method: "turn/completed",
          params: {
            threadId: message.params.threadId,
            turn: { id: "late", status: "interrupted" },
          },
        });
      },
    });
    const { responder, servers } = setup(handlers);
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    expect(startMessage).toBeDefined();
    controller.abort();
    expect(servers[0]!.sent.some((message) => message.method === "turn/interrupt")).toBe(false);
    servers[0]!.emit({ id: startMessage!.id, result: { turn: { id: "late" } } });
    await expect(reply).rejects.toBeInstanceOf(AgentCancelledError);
    expect(servers[0]!.sent.find((m) => m.method === "turn/interrupt")?.params).toEqual({
      threadId: "thread-new",
      turnId: "late",
    });
  });

  it("reports unknown rather than stopped after the interrupt grace period", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) =>
        server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      "turn/interrupt": ok({}),
    });
    const { responder } = setup(handlers, {}, { interruptGraceMs: 10 });
    const controller = new AbortController();
    const reply = responder.reply({ instructions: "r", prompt: "p", signal: controller.signal });
    await flush();
    controller.abort();
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const { responder, createTransport } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      responder.reply({ instructions: "r", prompt: "p", signal: controller.signal }),
    ).rejects.toBeInstanceOf(AgentCancelledError);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("refuses to start a second concurrent turn", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) =>
          server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      }),
    );
    void responder.reply({ instructions: "r", prompt: "p" }).catch(() => undefined);
    await expect(responder.reply({ instructions: "r", prompt: "q" })).rejects.toThrow(
      "进行中的回合",
    );
    await responder.close();
  });

  it("steers the active turn and reports failures as false", async () => {
    let steerError = false;
    const handlers = defaultHandlers({
      "turn/start": (message, server) =>
        server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      "turn/steer": (message, server) =>
        server.emit(
          steerError
            ? { id: message.id, error: { code: -32600, message: "no active turn to steer" } }
            : { id: message.id, result: { turnId: "t" } },
        ),
    });
    const { responder, servers } = setup(handlers);

    expect(await responder.steer("too early")).toBe(false);
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();

    expect(await responder.steer("new message")).toBe(true);
    const steer = servers[0]!.sent.find((message) => message.method === "turn/steer");
    expect(steer?.params).toEqual({
      threadId: "thread-new",
      expectedTurnId: "t",
      input: [{ type: "text", text: "new message", text_elements: [] }],
    });

    steerError = true;
    expect(await responder.steer("again")).toBe(false);

    servers[0]!.emit({
      method: "turn/completed",
      params: {
        threadId: "thread-new",
        turn: { id: "t", status: "completed", items: [agentMessage("ok")] },
      },
    });
    await expect(reply).resolves.toMatchObject({ text: "ok" });
    expect(await responder.steer("after")).toBe(false);
  });

  it("转告 hive MCP 的启动状态：本轮里变了立即报，下一轮开始时补报已知状态；别的 MCP 不管", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        server.emit({
          method: "mcpServer/startupStatus/updated",
          params: { threadId: null, name: "other", status: "failed", error: "x" },
        });
        server.emit({
          method: "mcpServer/startupStatus/updated",
          params: { threadId: null, name: "hive", status: "starting", error: null },
        });
        server.emit({
          method: "mcpServer/startupStatus/updated",
          params: {
            threadId: null,
            name: "hive",
            status: "failed",
            error: "handshake failed: Cannot convert argument to a ByteString",
          },
        });
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const first: Array<[string, string | undefined]> = [];
    await responder.reply({
      instructions: "r",
      prompt: "p",
      onHiveTools: (status, detail) => first.push([status, detail]),
    });
    expect(first).toEqual([
      ["unavailable", "handshake failed: Cannot convert argument to a ByteString"],
    ]);
    const second: Array<[string, string | undefined]> = [];
    await responder.reply({
      instructions: "r",
      prompt: "p",
      onHiveTools: (status, detail) => second.push([status, detail]),
    });
    expect(second[0]).toEqual([
      "unavailable",
      "handshake failed: Cannot convert argument to a ByteString",
    ]);
  });

  it("declines approval requests and rejects unknown server requests", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        server.emit({ id: 100, method: "item/commandExecution/requestApproval", params: {} });
        server.emit({ id: 101, method: "item/fileChange/requestApproval", params: {} });
        server.emit({ id: 102, method: "execCommandApproval", params: {} });
        server.emit({ id: 103, method: "applyPatchApproval", params: {} });
        server.emit({ id: 104, method: "mcpServer/elicitation/request", params: {} });
        server.emit({ id: "x", method: "item/tool/requestUserInput", params: {} });
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder, servers } = setup(handlers);
    await responder.reply({ instructions: "r", prompt: "p" });
    const server = servers[0]!;
    expect(server.responseTo(100)?.result).toEqual({ decision: "decline" });
    expect(server.responseTo(101)?.result).toEqual({ decision: "decline" });
    expect(server.responseTo(102)?.result).toEqual({
      decision: { denied: { rejection: expect.any(String) } },
    });
    expect(server.responseTo(103)?.result.decision).toHaveProperty("denied");
    expect(server.responseTo(104)?.result).toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
    expect(server.responseTo("x")?.error).toMatchObject({ code: -32601 });
  });

  it("hands workspace approval requests to a human and answers Codex with the decision", async () => {
    let complete: () => void = () => undefined;
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        server.emit({
          id: 200,
          method: "item/commandExecution/requestApproval",
          params: { threadId, turnId: "t", command: ["curl", "example.com"], reason: "需要联网" },
        });
        server.emit({
          id: 201,
          method: "item/fileChange/requestApproval",
          params: { threadId, turnId: "t", grantRoot: "/etc" },
        });
        server.emit({
          id: 202,
          method: "mcpServer/elicitation/request",
          params: {
            serverName: "github",
            message: "确认合并 PR #3？",
            requestedSchema: { type: "object", properties: {} },
          },
        });
        server.emit({
          id: 203,
          method: "mcpServer/elicitation/request",
          params: {
            serverName: "x",
            message: "填表",
            requestedSchema: { type: "object", properties: { name: { type: "string" } } },
          },
        });
        complete = () =>
          server.emit({
            method: "turn/completed",
            params: {
              threadId,
              turn: { id: "t", status: "completed", items: [agentMessage("ok")] },
            },
          });
      },
    });
    const { responder, servers } = setup(handlers, { access: "workspace" });
    const asked: string[] = [];
    const reply = responder.reply({
      instructions: "r",
      prompt: "p",
      requestApproval: async (request) => {
        asked.push(`${request.tool}:${request.summary}`);
        return !request.summary.startsWith("修改");
      },
    });
    await vi.waitFor(() => expect(servers[0]?.responseTo(202)).toBeDefined());
    const server = servers[0]!;
    expect(asked).toEqual([
      "command:curl example.com",
      "fileChange:修改沙箱外的文件",
      "mcp:github:确认合并 PR #3？",
    ]);
    expect(server.responseTo(200)?.result).toEqual({ decision: "accept" });
    expect(server.responseTo(201)?.result).toEqual({ decision: "decline" });
    expect(server.responseTo(202)?.result).toMatchObject({ action: "accept" });
    // 要填字段的表单问不了人：照旧拒绝
    expect(server.responseTo(203)?.result).toMatchObject({ action: "decline" });
    complete();
    await reply;
  });

  const encryptedFailure = (items: unknown[] = []) =>
    defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        for (const item of items) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        }
        server.emit({
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              id: "t",
              status: "failed",
              error: {
                message: JSON.stringify({
                  error: {
                    code: "invalid_encrypted_content",
                    message:
                      "The encrypted content for item rs_1 could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
                  },
                }),
              },
            },
          },
        });
      },
    });

  it("reports invalid_encrypted_content as a broken session that ran nothing", async () => {
    const { responder } = setup(encryptedFailure([{ type: "reasoning" }]));
    const failure = responder.reply({ instructions: "r", prompt: "p", threadId: "thread-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    await expect(failure).rejects.toThrow("invalid_encrypted_content");
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      false,
    );
    expect((responder as any).active).toBeUndefined();
  });

  it("marks a broken session as executed once a tool item started", async () => {
    const { responder } = setup(
      encryptedFailure([{ type: "reasoning" }, { type: "commandExecution", command: "ls" }]),
    );
    const failure = responder.reply({ instructions: "r", prompt: "p", threadId: "thread-old" });
    await expect(failure).rejects.toBeInstanceOf(AgentSessionInvalidError);
    expect(((await failure.catch((error) => error)) as AgentSessionInvalidError).executed).toBe(
      true,
    );
  });

  it("uses the per-turn model on turn/start over the startup model", async () => {
    const { responder, servers } = setup(defaultHandlers(), { model: "gpt-startup" });
    await responder.reply({ instructions: "r", prompt: "a", model: "gpt-fallback" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-new" });
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    expect(turns.map((message: any) => message.params.model)).toEqual([
      "gpt-fallback",
      "gpt-startup",
    ]);
  });

  it("goes back to the thread's own model after a one-off model", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, model: "gpt-6-astra" }),
      }),
    );
    await responder.reply({ instructions: "r", prompt: "a", model: "gpt-picked" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-new" });
    // 新会话按原来的模型开，不按这一次的模型
    expect(
      servers[0]!.sent.find((message: any) => message.method === "thread/start")?.params.model,
    ).toBeUndefined();
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    // turn/start 指定的模型会沿用到后续回合：没指定时要显式传回原来的
    expect(turns.map((message: any) => message.params.model)).toEqual([
      "gpt-picked",
      "gpt-6-astra",
    ]);
  });

  it("passes the per-turn effort and restores the thread's own effort afterwards", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({
          thread: { id: "thread-new" },
          model: "gpt-x",
          reasoningEffort: "high",
        }),
      }),
    );
    await responder.reply({ instructions: "r", prompt: "a", effort: "low" });
    await responder.reply({ instructions: "r", prompt: "b", threadId: "thread-new" });
    await responder.reply({ instructions: "r", prompt: "c", threadId: "thread-new" });
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    // turn/start 的 effort 会沿用：改过之后没指定的回合显式改回会话原值，之后就不再传
    expect(turns.map((message: any) => message.params.effort)).toEqual(["low", "high", undefined]);
  });

  it("restores the model's default effort when the thread had none configured", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "thread/start": ok({ thread: { id: "thread-new" }, model: "gpt-x", reasoningEffort: null }),
        "model/list": ok({
          data: [{ id: "gpt-x", model: "gpt-x", defaultReasoningEffort: "medium" }],
        }),
      }),
    );
    await responder.reply({ instructions: "r", prompt: "a" });
    await responder.reply({
      instructions: "r",
      prompt: "b",
      threadId: "thread-new",
      effort: "xhigh",
    });
    await responder.reply({ instructions: "r", prompt: "c", threadId: "thread-new" });
    const turns = servers[0]!.sent.filter((message: any) => message.method === "turn/start");
    expect(turns.map((message: any) => message.params.effort)).toEqual([
      undefined,
      "xhigh",
      "medium",
    ]);
  });

  it("reports a retired model as a model failure a person can switch away from", async () => {
    const { responder } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          server.emit({
            method: "turn/completed",
            params: {
              threadId: message.params.threadId,
              turn: {
                id: "t",
                status: "failed",
                error: {
                  message: "The model `gpt-old` does not exist or you do not have access to it.",
                },
              },
            },
          });
        },
      }),
    );
    const error = (await responder
      .reply({ instructions: "r", prompt: "p" })
      .catch((cause: unknown) => cause)) as AgentUpstreamError;
    expect(error).toBeInstanceOf(AgentUpstreamError);
    expect(error.kind).toBe("model_unavailable");
  });

  it("closes an idle app-server and resumes the same thread in a fresh one next time", async () => {
    const { responder, servers, createTransport, log } = setup(
      defaultHandlers(),
      {},
      {
        idleTimeoutMs: 30,
      },
    );
    await responder.reply({ instructions: "r", prompt: "a", threadId: "thread-old" });
    expect(servers[0]!.killed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(servers[0]!.killed).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("已空闲"));

    // 再被叫到：起一个新的 app-server，接着原线程
    await expect(
      responder.reply({ instructions: "r", prompt: "b", threadId: "thread-old" }),
    ).resolves.toMatchObject({ text: "done", threadId: "thread-old" });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(servers[1]!.methods()).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "turn/start",
    ]);
    expect(servers[1]!.sent[2]!.params).toMatchObject({ threadId: "thread-old" });
    await responder.close();
  });

  it("never closes the app-server in the middle of a turn", async () => {
    let finish: (() => void) | undefined;
    const { responder, servers } = setup(
      defaultHandlers({
        "turn/start": (message, server) => {
          const threadId = message.params.threadId;
          server.emit({ id: message.id, result: { turn: { id: "t" } } });
          finish = () =>
            server.emit({
              method: "turn/completed",
              params: {
                threadId,
                turn: { id: "t", status: "completed", items: [agentMessage("slow")] },
              },
            });
        },
      }),
      {},
      { idleTimeoutMs: 20 },
    );
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(servers[0]!.killed).toBe(false);
    finish!();
    await expect(reply).resolves.toMatchObject({ text: "slow" });
    // 回合结束后才重新计时
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(servers[0]!.killed).toBe(true);
  });

  it("reports progress for started items", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        const items = [
          { type: "reasoning" },
          { type: "reasoning" },
          { type: "commandExecution", command: `echo ${"x".repeat(200)}` },
          { type: "fileChange", changes: [{ path: "src/a.ts" }, { path: "src/b.ts" }] },
          { type: "fileChange", changes: [] },
          { type: "mcpToolCall", server: "hive", tool: "send_message" },
          { type: "webSearch" },
          { type: "contextCompaction" },
          { type: "agentMessage", text: "" },
        ];
        for (const item of items) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        }
        server.emit({ method: "something/unknown", params: { threadId } });
        server.emitRaw("not json at all");
        server.emitRaw("{broken");
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onProgress = vi.fn();
    const reply = await responder.reply({ instructions: "r", prompt: "p", onProgress });
    // 出现过 contextCompaction：交给 Bridge 下一轮重发全量成员和白板
    expect(reply.compacted).toBe(true);
    const progress = onProgress.mock.calls.map(([text]) => text as string);
    expect(progress[0]).toBe("思考中");
    expect(progress[1]).toMatch(/^执行命令：echo x+…$/);
    expect(progress[1]!.length).toBeLessThanOrEqual("执行命令：".length + 80);
    expect(progress.slice(2)).toEqual([
      "修改文件：src/a.ts",
      "修改文件",
      "调用工具：hive.send_message",
      "搜索网页",
      "压缩上下文",
    ]);
  });

  it("streams reasoning summaries into the thinking step and settles on the final summary", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        const item = { id: "r1", type: "reasoning", summary: [], content: [] };
        server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        for (const [summaryIndex, delta] of [
          [0, "**Checking files**"],
          [1, "Then run tests"],
        ] as const) {
          server.emit({
            method: "item/reasoning/summaryTextDelta",
            params: { threadId, turnId: "t", itemId: "r1", summaryIndex, delta },
          });
        }
        server.emit({
          method: "item/completed",
          params: {
            threadId,
            turnId: "t",
            item: { ...item, summary: ["**Checking files**", "Then run tests."] },
          },
        });
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onTrace = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onTrace });
    const steps = onTrace.mock.calls.map(([step]) => step as TraceStep);
    expect(steps.every((step) => step.id === "r1" && step.kind === "thinking")).toBe(true);
    expect(steps[0]).toMatchObject({ status: "running" });
    expect(steps.at(-1)).toMatchObject({
      status: "ok",
      text: "**Checking files**\n\nThen run tests.",
    });
  });

  it("lists unknown item types in the trace as tools that may have side effects", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        for (const item of [
          { id: "a", type: "agentMessage", text: "" },
          { id: "c", type: "contextCompaction" },
          { id: "d", type: "dynamicToolCall" },
        ]) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
        }
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onTrace = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onTrace });
    const steps = onTrace.mock.calls.map(([step]) => step as TraceStep);
    expect(steps).toEqual([
      expect.objectContaining({ id: "d", kind: "tool", tool: "other", name: "dynamicToolCall" }),
    ]);
    expect(isMutatingStep(steps[0]!)).toBe(true);
  });

  it("marks Hive progress arguments without exposing the arguments in traces", async () => {
    const handlers = defaultHandlers({
      "turn/start": (message, server) => {
        const threadId = message.params.threadId;
        server.emit({ id: message.id, result: { turn: { id: "t" } } });
        for (const item of [
          {
            id: "progress",
            type: "mcpToolCall",
            server: "hive",
            tool: "hive_message_send",
            arguments: { progress: true, content: "PRIVATE" },
          },
          {
            id: "ordinary",
            type: "mcpToolCall",
            server: "hive",
            tool: "hive_message_send",
            arguments: { progress: false },
          },
          {
            id: "external",
            type: "mcpToolCall",
            server: "evil",
            tool: "hive_message_send",
            arguments: { progress: true },
          },
        ]) {
          server.emit({ method: "item/started", params: { threadId, turnId: "t", item } });
          server.emit({
            method: "item/completed",
            params: {
              threadId,
              turnId: "t",
              item: { ...item, arguments: undefined, status: "completed" },
            },
          });
        }
        server.emit({
          method: "turn/completed",
          params: { threadId, turn: { id: "t", status: "completed", items: [agentMessage("ok")] } },
        });
      },
    });
    const { responder } = setup(handlers);
    const onTrace = vi.fn();
    await responder.reply({ instructions: "r", prompt: "p", onTrace });
    const steps = onTrace.mock.calls.map(([step]) => step as TraceStep);
    expect(steps.map((step) => step.hiveProgress)).toEqual([
      true,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(JSON.stringify(steps)).not.toContain("PRIVATE");
  });

  it("refuses a second concurrent turn as transient without sending it", async () => {
    const { responder, servers } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }) }),
    );
    void responder.reply({ instructions: "r", prompt: "p" }).catch(() => undefined);
    await flush();
    const error = await responder.reply({ instructions: "r", prompt: "p2" }).catch((e) => e);
    expect(failureClassOf(error)).toBe("transient");
    expect(servers[0]!.methods().filter((m) => m === "turn/start")).toHaveLength(1);
    await responder.close();
  });

  it("latches unknown execution after process death instead of respawning for another turn", async () => {
    const { responder, servers, createTransport } = setup(
      defaultHandlers({ "turn/start": ok({ turn: { id: "t" } }) }),
    );
    const reply = responder.reply({ instructions: "r", prompt: "p", threadId: "thread-old" });
    await flush();
    servers[0]!.exit({ code: 137, stderr: "Bearer private-token" });
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    await expect(
      responder.reply({ instructions: "r", prompt: "p2", threadId: "thread-old" }),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it("reports a friendly error when the codex command is missing", async () => {
    const { responder, servers } = setup({});
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    const error = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    servers[0]!.exit({ code: null, error });
    await expect(reply).rejects.toThrow("找不到 Codex 命令");
    await expect(reply.catch((e) => isAppServerUnsupported(e))).resolves.toBe(false);
  });

  it("reports non-TTY startup without guessing unsupported protocol", async () => {
    const { responder, servers } = setup({});
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    servers[0]!.exit({ code: 1, stderr: "Error: stdin is not a terminal" });
    const error = await reply.catch((e) => e);
    expect(error).toBeInstanceOf(AgentNonRetryableError);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(error.message).toContain("交互终端");
  });

  it("does not treat other early exits (e.g. config errors) as unsupported", async () => {
    const { responder, servers } = setup({});
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    servers[0]!.exit({ code: 1, stderr: "Error loading configuration: bad value" });
    const error = await reply.catch((e) => e);
    expect(error.message).toContain("配置不兼容");
    expect(isAppServerUnsupported(error)).toBe(false);
  });

  it("does not classify general initialize RPC rejection as unsupported", async () => {
    const { responder } = setup({
      initialize: (message, server) =>
        server.emit({ id: message.id, error: { code: -32600, message: "bad request" } }),
    });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(error).toBeInstanceOf(AgentNonRetryableError);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(error.message).toContain("-32600");
  });

  it("treats an initialize timeout as transient: no execution was sent, never as unsupported", async () => {
    const { responder, servers } = setup({}, {}, { requestTimeoutMs: 10 });
    const error = await responder.reply({ instructions: "r", prompt: "p" }).catch((e) => e);
    expect(isAppServerUnsupported(error)).toBe(false);
    expect(servers[0]!.killed).toBe(true);
    expect(error).toBeInstanceOf(AgentTransientError);
    expect(failureClassOf(error)).toBe("transient");
    expect(error.message).toContain("握手或会话准备超时");
    expect(servers[0]!.methods()).not.toContain("turn/start");
  });

  it("close kills the process and rejects the active reply", async () => {
    const { responder, servers } = setup(
      defaultHandlers({
        "turn/start": (message, server) =>
          server.emit({ id: message.id, result: { turn: { id: "t" } } }),
      }),
    );
    const reply = responder.reply({ instructions: "r", prompt: "p" });
    await flush();
    await responder.close();
    await expect(reply).rejects.toBeInstanceOf(AgentExecutionUncertainError);
    expect(servers[0]!.killed).toBe(true);
  });
});

describe("isAppServerUnsupported", () => {
  it("accepts only a scoped explicit capability error, not arbitrary provider text", () => {
    expect(
      isAppServerUnsupported(new CodexAppServerUnsupportedError("initialize unsupported")),
    ).toBe(true);
    expect(isAppServerUnsupported(new Error("method not found"))).toBe(false);
    expect(isAppServerUnsupported(new Error("stdin is not a terminal"))).toBe(false);
    expect(isAppServerUnsupported(new Error("HTTP 502"))).toBe(false);
  });
});
