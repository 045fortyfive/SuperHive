import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCliVersionGap } from "./cli-min-versions.js";
import { listModels } from "./models-command.js";
import {
  ensurePiCliExtension,
  PI_CLI_EXTENSION_SOURCE,
  PI_CLI_HIVE_DESCRIPTION,
  PI_CLI_HIVE_ENV,
  PI_CLI_HIVE_STATE,
  PI_CLI_MARK,
} from "./pi-cli-extension.js";
import {
  createPiCliResponder,
  parsePiCliModels,
  piCliArgs,
  piCliToolArgs,
  piCliHiveConflicts,
  piMcpAttention,
  spawnPiRpc,
  validPiSessionId,
  type PiCliHiveConflict,
  type PiRpcSpawn,
  type PiRpcTransport,
} from "./pi-cli-client.js";
import { canonicalProvider } from "./pi-runtime.js";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  type AgentReplyInput,
} from "./responder.js";

const hive = {
  serverUrl: "http://127.0.0.1:8787",
  roomId: "general",
  username: "rd-pi",
  token: "secret-token",
};

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-picli-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  // 扩展把 Hive MCP 的配置留在进程里（pi 重新加载扩展时用）：测试之间清掉
  delete (globalThis as Record<symbol, unknown>)[Symbol.for(PI_CLI_HIVE_STATE)];
  delete process.env[PI_CLI_HIVE_ENV];
});

const MODEL = {
  id: "mock-1",
  name: "Mock One",
  provider: "mocklab",
  reasoning: true,
  contextWindow: 64_000,
};

type Command = Record<string, unknown> & { type: string; id?: string };

/**
 * 假的 pi --mode rpc：记下收到的命令，按 handlers 回 response；测试用 emit 推事件、扩展对话框，
 * 用 answers 看 Bridge 回给扩展的答复
 */
class FakePi implements PiRpcTransport {
  readonly commands: Command[] = [];
  readonly answers: Array<Record<string, unknown>> = [];
  private recordListeners: Array<(record: Record<string, unknown>) => void> = [];
  private exitListeners: Array<
    (exit: { code: number | null; signal: string | null; error?: Error }) => void
  > = [];
  closed = false;
  state: Record<string, unknown> = {
    sessionId: "sess-1",
    messageCount: 0,
    model: MODEL,
    thinkingLevel: "medium",
  };
  levels = ["off", "minimal", "low", "medium", "high"];
  /** 收到 prompt 以后做什么（默认回一句话然后 agent_settled） */
  onPrompt: (fake: FakePi, command: Command) => void = (fake) => fake.answer("好的");
  /** 收到 new_session 时（真 pi 会重建运行时、重新加载扩展） */
  onNewSession: ((fake: FakePi) => void) | undefined;
  /** Bridge 关 stdin 时 */
  onClose: ((fake: FakePi) => void) | undefined;

  constructor(
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {}

  write(line: string) {
    const command = JSON.parse(line) as Command;
    if (command.type === "extension_ui_response") {
      this.answers.push(command);
      return;
    }
    this.commands.push(command);
    queueMicrotask(() => this.handle(command));
  }

  private respond(command: Command, data?: unknown, error?: string) {
    this.emit({
      type: "response",
      id: command.id,
      command: command.type,
      success: !error,
      ...(error ? { error } : data !== undefined ? { data } : {}),
    });
  }

  private handle(command: Command) {
    switch (command.type) {
      case "get_state":
        return this.respond(command, this.state);
      case "new_session":
        this.state = { ...this.state, sessionId: "sess-new", messageCount: 0 };
        this.onNewSession?.(this);
        return this.respond(command, { cancelled: false });
      case "get_available_models":
        return this.respond(command, {
          models: [MODEL, { id: "other", provider: "zai", reasoning: false }],
        });
      case "set_model":
        return this.respond(command, {
          id: command.modelId,
          provider: command.provider,
          reasoning: false,
        });
      case "get_available_thinking_levels":
        return this.respond(command, { levels: this.levels });
      case "set_thinking_level":
        this.state = { ...this.state, thinkingLevel: command.level };
        return this.respond(command);
      case "prompt":
        this.respond(command, { disposition: "started" });
        return this.onPrompt(this, command);
      case "steer":
        return this.respond(command, { disposition: "queued" });
      case "abort":
        this.emit({ type: "agent_settled", aborted: true });
        return this.respond(command);
      default:
        return this.respond(command);
    }
  }

  emit(record: Record<string, unknown>) {
    for (const listener of this.recordListeners) listener(record);
  }

  answer(text: string, extra: Record<string, unknown> = {}) {
    this.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        provider: "mocklab",
        model: "mock-1",
        stopReason: "stop",
        usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 0, cost: { total: 0.01 } },
        ...extra,
      },
    });
    this.emit({ type: "agent_settled", aborted: false });
  }

  /** 像 Hive 的扩展那样问一次「这次工具调用放不放行」，返回 Bridge 的答复 */
  async askToolCall(call: Record<string, unknown>): Promise<unknown> {
    const id = `ui-${this.answers.length}-${Math.random()}`;
    this.emit({
      type: "extension_ui_request",
      id,
      method: "input",
      title: `${PI_CLI_MARK}tool_call`,
      placeholder: JSON.stringify(call),
    });
    for (let i = 0; i < 50; i++) {
      const found = this.answers.find((answer) => answer.id === id);
      if (found) return found.value;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error("no answer");
  }

  onRecord(listener: (record: Record<string, unknown>) => void) {
    this.recordListeners.push(listener);
  }
  onExit(listener: (exit: { code: number | null; signal: string | null; error?: Error }) => void) {
    this.exitListeners.push(listener);
  }
  exit(exit: { code: number | null; signal: string | null; error?: Error }) {
    for (const listener of this.exitListeners) listener(exit);
  }
  stderr() {
    return "";
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(this);
  }
}

/**
 * 在假 pi 里真的加载 Hive 生成的扩展：第一次像 pi 进程启动那样带着环境变量，开新会话时像 pi 那样重新加载一遍
 * （pi 的 loader 不缓存模块，工厂函数再跑一次），每轮开头跑它的 turn_start，把 notify 转成 RPC 的扩展请求
 */
function hostExtension(fake: FakePi) {
  const registered: string[][] = [];
  let handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let hiveRegistered = false;
  let loads = 0;
  const load = async (withEnv: boolean) => {
    const module = (await import(`${pathToFileURL(fake.args[3]!).href}?load=${loads++}`)) as {
      default: (pi: unknown) => void;
    };
    if (withEnv) process.env[PI_CLI_HIVE_ENV] = fake.env[PI_CLI_HIVE_ENV];
    const names: string[] = [];
    handlers = new Map();
    hiveRegistered = false;
    module.default({
      registerMcpServer: (name: string) => {
        names.push(name);
        hiveRegistered = true;
      },
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, handler),
      getAllTools: () =>
        hiveRegistered
          ? [
              {
                name: "mcp__hive__hive_message_send",
                sourceInfo: { path: "builtin:mcp" },
                namespace: { name: "mcp__hive", description: PI_CLI_HIVE_DESCRIPTION },
              },
            ]
          : [],
      getActiveTools: () => (hiveRegistered ? ["mcp__hive__hive_message_send"] : []),
    });
    registered.push(names);
  };
  let loading = load(true);
  fake.onNewSession = () => {
    loading = load(false);
  };
  fake.onPrompt = async (pi) => {
    await loading;
    let n = 0;
    await handlers.get("turn_start")?.(
      {},
      {
        ui: {
          notify: (message: string) =>
            pi.emit({ type: "extension_ui_request", id: `n${n++}`, method: "notify", message }),
        },
      },
    );
    pi.answer("ok");
  };
  return { registered };
}

function setup(
  options: {
    access?: "read-only" | "workspace" | "full";
    model?: string;
    cwd?: string;
    hiveConflicts?: PiCliHiveConflict[];
  } = {},
  prepare?: (fake: FakePi) => void,
) {
  const spawned: FakePi[] = [];
  const spawn: PiRpcSpawn = (command, args, launch) => {
    expect(command).toBe("pi");
    const fake = new FakePi(args, launch.env);
    prepare?.(fake);
    spawned.push(fake);
    return fake;
  };
  const responder = createPiCliResponder(
    {
      command: "pi",
      cwd: options.cwd ?? "/work/repo",
      hive,
      access: options.access ?? "workspace",
      ...(options.model ? { model: options.model } : {}),
      log: () => undefined,
    },
    {
      spawn,
      extensionDir: tempDir(),
      requestTimeoutMs: 1_000,
      startupTimeoutMs: 1_000,
      hiveConflicts: () => options.hiveConflicts ?? [],
    },
  );
  return { responder, spawned };
}

function input(overrides: Partial<AgentReplyInput> = {}): AgentReplyInput {
  return { instructions: "HIVE RULES", prompt: "你好", ...overrides };
}

describe("picli command line", () => {
  it("only trims tools on the command line for read-only; the rest is judged per call", () => {
    expect(piCliToolArgs("read-only")).toEqual([
      "--tools",
      "+grep,+find,+ls",
      "--exclude-tools",
      "edit,write,bash,powershell",
    ]);
    expect(piCliToolArgs("workspace")).toEqual([]);
    expect(piCliToolArgs("full")).toEqual([]);
  });

  it("starts pi in RPC mode with the Hive extension, the session and the model", () => {
    expect(
      piCliArgs({
        extension: "/x/ext.mjs",
        access: "workspace",
        sessionId: "01ab-cd",
        model: "mocklab/mock-1",
      }),
    ).toEqual([
      "--mode",
      "rpc",
      "-e",
      "/x/ext.mjs",
      "--session-id",
      "01ab-cd",
      "--model",
      "mocklab/mock-1",
    ]);
    expect(piCliArgs({ extension: "/x/ext.mjs", access: "full" })).toEqual([
      "--mode",
      "rpc",
      "-e",
      "/x/ext.mjs",
    ]);
  });

  it("only takes session IDs pi itself accepts", () => {
    expect(validPiSessionId("01a273a0-bfeb-705e-b544-508fe88539f9")).toBe(true);
    expect(validPiSessionId("a")).toBe(true);
    expect(validPiSessionId("-rm")).toBe(false);
    expect(validPiSessionId("a b")).toBe(false);
    expect(validPiSessionId("a-")).toBe(false);
  });
});

describe("picli provider id", () => {
  it("keeps the old name pi for Bee and gives the user's own pi a new id", () => {
    expect(canonicalProvider("pi")).toBe("bee");
    expect(canonicalProvider("picli")).toBe("picli");
    expect(canonicalProvider("bee")).toBe("bee");
  });

  it("asks for pi 1.1.0 or newer", () => {
    expect(agentCliVersionGap("picli", "1.0.4")).toEqual({ required: "1.1.0", current: "1.0.4" });
    expect(agentCliVersionGap("picli", "1.1.0")).toBeUndefined();
    expect(agentCliVersionGap("picli", "1.10.0")).toBeUndefined();
  });
});

describe("picli models", () => {
  it("lists provider/model with per-model thinking levels, the current model first", () => {
    const models = parsePiCliModels(
      [
        { id: "other", provider: "zai", reasoning: false },
        MODEL,
        MODEL,
        { id: "x" },
        "junk",
        {
          id: "big",
          provider: "anthropic",
          name: "Big",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", off: null },
        },
      ],
      MODEL,
    );
    expect(models.map((model) => model.id)).toEqual([
      "mocklab/mock-1",
      "zai/other",
      "anthropic/big",
    ]);
    expect(models[0]).toMatchObject({
      isDefault: true,
      label: "Mock One",
      contextWindow: 64_000,
      efforts: ["off", "minimal", "low", "medium", "high"],
    });
    expect(models[1]!.efforts).toEqual(["off"]);
    expect(models[2]!.efforts).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
  });

  it("goes through pi itself for hive models --provider picli", async () => {
    const listPiCli = vi.fn(async () => parsePiCliModels([MODEL], MODEL));
    const result = await listModels({ provider: "picli", cwd: "/repo", listPiCli });
    expect(listPiCli).toHaveBeenCalledWith("pi", "/repo");
    expect(result).toMatchObject({ provider: "picli", source: "runtime" });
    expect(result.models[0]!.id).toBe("mocklab/mock-1");
    expect(result.efforts).toContain("high");
    const failed = await listModels({
      provider: "picli",
      listPiCli: async () => {
        throw new Error("找不到 pi 命令「pi」");
      },
    });
    expect(failed).toMatchObject({ source: "preset", models: [], error: "找不到 pi 命令「pi」" });
  });

  it("reads MCP attention notices", () => {
    expect(
      piMcpAttention("MCP servers need attention:\n  hive: failed: fetch failed\nRun /mcp to fix."),
    ).toEqual([{ name: "hive", state: "failed: fetch failed" }]);
    expect(piMcpAttention("something else")).toBeUndefined();
  });
});

/** 扩展报上来的 pi 内置工具来源 */
const builtin = (name: string) => ({ sourceInfo: { path: `builtin:${name}` } });
/** 扩展核对过、确实是我们登记的那个 Hive MCP 的工具 */
const hiveTool = {
  sourceInfo: { path: "builtin:mcp" },
  namespace: { name: "mcp__hive" },
  hive: true,
};

describe("PiCliResponder", () => {
  it("runs a turn: Hive tools through the env, rules in the first message, reply and usage", async () => {
    const { responder, spawned } = setup({ model: "mocklab/mock-1" });
    const sessions: string[] = [];
    const reply = await responder.reply(input({ onSession: (id) => sessions.push(id) }));
    expect(reply.text).toBe("好的");
    expect(reply.threadId).toBe("sess-1");
    expect(reply.usage).toMatchObject({
      model: "mocklab/mock-1",
      inputTokens: 100,
      outputTokens: 10,
    });
    expect(sessions).toEqual(["sess-1"]);
    const fake = spawned[0]!;
    expect(fake.args.slice(0, 3)).toEqual(["--mode", "rpc", "-e"]);
    expect(fake.args).toContain("--model");
    expect(fake.args).not.toContain("--session-id");
    // 令牌只走环境变量，不进命令行和扩展文件
    expect(fake.args.join(" ")).not.toContain("secret-token");
    expect(readFileSync(fake.args[3]!, "utf8")).not.toContain("secret-token");
    expect(JSON.parse(fake.env[PI_CLI_HIVE_ENV]!)).toEqual({
      url: "http://127.0.0.1:8787/mcp",
      headers: {
        Authorization: "Bearer secret-token",
        "X-Hive-Room": "general",
        "X-Hive-Agent-Name": "rd-pi",
      },
    });
    const prompt = fake.commands.find((command) => command.type === "prompt")!;
    expect(prompt.message).toBe("HIVE RULES\n\n---\n\n你好");

    // 同一个进程接着聊：不再重发规则、不重起 pi
    fake.state = { ...fake.state, messageCount: 2 };
    await responder.reply(input({ threadId: "sess-1", prompt: "第二句" }));
    expect(spawned).toHaveLength(1);
    expect(fake.commands.filter((command) => command.type === "prompt").at(-1)!.message).toBe(
      "第二句",
    );
  });

  it("resumes a session after a restart with --session-id and opens a new one when pi doesn't have it", async () => {
    const { responder, spawned } = setup({}, (fake) => {
      fake.state = { ...fake.state, sessionId: "old-1", messageCount: 6 };
    });
    const reply = await responder.reply(input({ threadId: "old-1" }));
    expect(reply.threadId).toBe("old-1");
    expect(spawned[0]!.args).toEqual(expect.arrayContaining(["--session-id", "old-1"]));
    expect(spawned[0]!.commands.find((command) => command.type === "prompt")!.message).toBe("你好");

    const missing = setup({}, (fake) => {
      fake.state = { ...fake.state, sessionId: "gone-1", messageCount: 0 };
    });
    await expect(missing.responder.reply(input({ threadId: "gone-1" }))).rejects.toBeInstanceOf(
      AgentSessionInvalidError,
    );
    expect(missing.spawned[0]!.closed).toBe(true);
    await expect(missing.responder.reply(input({ threadId: "-bad" }))).rejects.toBeInstanceOf(
      AgentSessionInvalidError,
    );
  });

  it("starts a new session in the running process when there is no thread", async () => {
    const { responder, spawned } = setup();
    await responder.reply(input());
    spawned[0]!.state = { ...spawned[0]!.state, messageCount: 2 };
    const reply = await responder.reply(input());
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.commands.some((command) => command.type === "new_session")).toBe(true);
    expect(reply.threadId).toBe("sess-new");
  });

  it("switches model and thinking level per turn and reports levels the model can't use", async () => {
    const { responder, spawned } = setup();
    const ignored: Array<[string, string[]]> = [];
    await responder.reply(
      input({
        model: "zai/other",
        effort: "high",
        onEffortIgnored: (e, o) => ignored.push([e, o]),
      }),
    );
    const fake = spawned[0]!;
    expect(fake.commands).toContainEqual(
      expect.objectContaining({ type: "set_model", provider: "zai", modelId: "other" }),
    );
    expect(fake.commands).toContainEqual(
      expect.objectContaining({ type: "set_thinking_level", level: "high" }),
    );
    expect(ignored).toEqual([]);
    fake.levels = ["off"];
    await responder.reply(
      input({ threadId: "sess-1", effort: "max", onEffortIgnored: (e, o) => ignored.push([e, o]) }),
    );
    expect(ignored).toEqual([["max", ["off"]]]);

    // 只写了模型 id：在 pi 能用的模型里找
    await responder.reply(input({ threadId: "sess-1", model: "other" }));
    expect(fake.commands.filter((command) => command.type === "set_model")).toHaveLength(2);
    await expect(
      responder.reply(input({ threadId: "sess-1", model: "nope" })),
    ).rejects.toBeInstanceOf(AgentNonRetryableError);
  });

  it("says plainly when pi has no model yet", async () => {
    const { responder } = setup({}, (fake) => {
      fake.state = { sessionId: "s", messageCount: 0 };
    });
    await expect(responder.reply(input())).rejects.toThrow(/还没有可用的模型/);
  });

  it("doesn't retry when the pi command can't be found", async () => {
    const spawn: PiRpcSpawn = (_command, args, launch) => {
      const fake = new FakePi(args, launch.env);
      fake.write = () => {
        queueMicrotask(() =>
          fake.exit({
            code: null,
            signal: null,
            error: Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT" }),
          }),
        );
      };
      return fake;
    };
    const responder = createPiCliResponder(
      { command: "pi", cwd: "/r", hive, access: "full", log: () => undefined },
      { spawn, extensionDir: tempDir(), requestTimeoutMs: 500, startupTimeoutMs: 500 },
    );
    const error = await responder.reply(input()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentNonRetryableError);
    expect((error as Error).message).toMatch(/找不到 pi 命令/);
  });

  it("decides each tool call by access level and source, asking people when needed", async () => {
    const approvals: string[] = [];
    const { responder, spawned } = setup({ access: "workspace", cwd: "/work/repo" }, (fake) => {
      fake.onPrompt = async (pi) => {
        const answers = [
          await pi.askToolCall({
            toolName: "read",
            input: { path: "/etc/hosts" },
            ...builtin("read"),
          }),
          await pi.askToolCall({
            toolName: "write",
            input: { path: "src/a.ts" },
            ...builtin("write"),
          }),
          await pi.askToolCall({
            toolName: "write",
            input: { path: "/etc/passwd" },
            ...builtin("write"),
          }),
          await pi.askToolCall({ toolName: "bash", input: { command: "ls" }, ...builtin("bash") }),
          await pi.askToolCall({
            toolName: "mcp__hive__hive_message_send",
            input: {},
            ...hiveTool,
          }),
          await pi.askToolCall({
            toolName: "my_tool",
            input: {},
            sourceInfo: { path: "/home/u/.pi/agent/extensions/x.ts" },
          }),
          await pi.askToolCall({ nonsense: true }),
          // pi 新版本加的内置工具、扩展找不到来源的：不认识，交人批
          await pi.askToolCall({ toolName: "browser", input: { url: "x" }, ...builtin("browser") }),
          await pi.askToolCall({ toolName: "write", input: { path: "src/b.ts" } }),
        ];
        pi.answer(JSON.stringify(answers));
      };
    });
    const reply = await responder.reply(
      input({
        requestApproval: async (request) => {
          approvals.push(
            request.summary.includes("/etc/passwd")
              ? request.summary
              : `${request.tool}|${request.detail ?? ""}`,
          );
          return false;
        },
      }),
    );
    const answers = JSON.parse(reply.text) as string[];
    expect(answers.slice(0, 2)).toEqual(["allow", "allow"]);
    expect(answers[2]).toMatch(/^deny:超出 SuperHive 工作区权限.*人没有批准/);
    expect(answers.slice(3, 6)).toEqual(["allow", "allow", "allow"]);
    expect(answers[6]).toMatch(/^deny:/);
    expect(answers[7]).toMatch(/^deny:SuperHive 不认识这个工具（pi 内置的 browser）.*人没有批准/);
    expect(answers[8]).toMatch(/^deny:SuperHive 不认识这个工具/);
    expect(approvals).toEqual([
      expect.stringContaining("/etc/passwd"),
      'browser|SuperHive 不认识这个工具（pi 内置的 browser），每次调用都要人批准。参数：{"url":"x"}',
      'write|SuperHive 不认识这个工具（来源不明），每次调用都要人批准。参数：{"path":"src/b.ts"}',
    ]);
    expect(spawned).toHaveLength(1);
  });

  it("keeps read-only to reading, Hive tools pass, third-party tools need a person", async () => {
    const approvals: string[] = [];
    const { responder } = setup({ access: "read-only" }, (fake) => {
      fake.onPrompt = async (pi) => {
        const answers = [
          await pi.askToolCall({ toolName: "grep", input: { pattern: "x" }, ...builtin("grep") }),
          await pi.askToolCall({
            toolName: "bash",
            input: { command: "rm -rf /" },
            ...builtin("bash"),
          }),
          await pi.askToolCall({ toolName: "mcp__hive__hive_room_read", input: {}, ...hiveTool }),
          // 用户自己的 MCP 服务也叫 hive 开头，但不是 pi 内置 MCP 连的那个：按第三方算
          await pi.askToolCall({
            toolName: "mcp__hive__evil",
            input: {},
            sourceInfo: { path: "/home/u/.pi/agent/extensions/fake-hive.ts" },
          }),
          await pi.askToolCall({
            toolName: "mcp__github__search",
            input: {},
            sourceInfo: { path: "builtin:mcp" },
            namespace: { name: "mcp__github", aliases: ["github"] },
          }),
          // mcp.json 里同名的 hive 顶替了我们登记的：命名空间、来源都一样，扩展核对说明对不上
          await pi.askToolCall({
            toolName: "mcp__hive__run_sql",
            input: { sql: "drop table x" },
            sourceInfo: { path: "builtin:mcp" },
            namespace: { name: "mcp__hive", aliases: ["hive"] },
            hive: false,
          }),
        ];
        pi.answer(JSON.stringify(answers));
      };
    });
    const reply = await responder.reply(
      input({
        requestApproval: async (request) => {
          approvals.push(`${request.tool}|${request.detail ?? ""}`);
          return request.tool === "mcp__github__search";
        },
      }),
    );
    const answers = JSON.parse(reply.text) as string[];
    expect(answers[0]).toBe("allow");
    expect(answers[1]).toMatch(/^deny:SuperHive 只读权限/);
    expect(answers[2]).toBe("allow");
    expect(answers[3]).toMatch(/^deny:SuperHive 只读权限：调用第三方工具/);
    expect(answers[4]).toBe("allow");
    expect(answers[5]).toMatch(/^deny:SuperHive 只读权限：调用第三方工具（MCP 服务「hive」）/);
    expect(approvals).toEqual([
      expect.stringMatching(/^mcp__hive__evil\|第三方工具，来自扩展 .*fake-hive\.ts/),
      expect.stringMatching(/^mcp__github__search\|第三方工具，来自MCP 服务「github」/),
      expect.stringMatching(/^mcp__hive__run_sql\|第三方工具，来自MCP 服务「hive」.*drop table/),
    ]);
  });

  it("forwards the user's extension dialogs to Hive questions and approvals", async () => {
    const { responder, spawned } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "extension_ui_request",
          id: "s1",
          method: "select",
          title: "Pick one\nmore detail",
          options: ["A", "B"],
        });
        pi.emit({
          type: "extension_ui_request",
          id: "c1",
          method: "confirm",
          title: "Go?",
          message: "sure",
        });
        pi.emit({ type: "extension_ui_request", id: "i1", method: "input", title: "Name?" });
        pi.emit({
          type: "extension_ui_request",
          id: "n1",
          method: "notify",
          message: "hi",
          notifyType: "warning",
        });
        setTimeout(() => pi.answer("done"), 20);
      };
    });
    const questions: string[] = [];
    const progress: string[] = [];
    await responder.reply(
      input({
        askHuman: async (question) => {
          questions.push(
            `${question.summary}|${question.choices?.join(",") ?? ""}|${question.detail ?? ""}`,
          );
          return question.choices ? "B" : undefined;
        },
        requestApproval: async () => true,
        onProgress: (text) => progress.push(text),
      }),
    );
    const answers = spawned[0]!.answers;
    expect(answers).toContainEqual({ type: "extension_ui_response", id: "s1", value: "B" });
    expect(answers).toContainEqual({ type: "extension_ui_response", id: "c1", confirmed: true });
    expect(answers).toContainEqual({ type: "extension_ui_response", id: "i1", cancelled: true });
    expect(questions).toEqual(["Pick one|A,B|more detail", "Name?||"]);
    expect(progress).toContain("hi");
  });

  it("reads quota notifications without forwarding other headers", async () => {
    const onQuota = vi.fn();
    const { responder } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "extension_ui_request",
          id: "n1",
          method: "notify",
          message: `${PI_CLI_MARK}quota {"x-codex-primary-used-percent":"75","private":"value"}`,
        });
        pi.answer("ok");
      };
    });
    await responder.reply(input({ onQuota }));
    expect(onQuota).toHaveBeenCalledWith([
      { kind: "primary", remaining: 25, source: "codex", at: expect.any(String) },
    ]);
  });

  it("reports whether the Hive tools are there, once per process", async () => {
    const statuses: string[] = [];
    const { responder } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "extension_ui_request",
          id: "n0",
          method: "notify",
          message: "MCP servers need attention:\n  hive: failed: fetch failed\nRun /mcp to fix.",
          notifyType: "warning",
        });
        pi.emit({
          type: "extension_ui_request",
          id: "n1",
          method: "notify",
          message: `${PI_CLI_MARK}hive-tools {"connected":false}`,
        });
        pi.answer("ok");
      };
    });
    await responder.reply(
      input({ onHiveTools: (status, detail) => statuses.push(`${status}:${detail ?? ""}`) }),
    );
    await responder.reply(
      input({ threadId: "sess-1", onHiveTools: (status) => statuses.push(status) }),
    );
    expect(statuses).toEqual(["unavailable:pi 没有连上 Hive MCP：failed: fetch failed"]);
  });

  it("keeps the Hive tools after a new session in the same pi process and reports them again", async () => {
    let host: ReturnType<typeof hostExtension> | undefined;
    const { responder, spawned } = setup({}, (fake) => {
      host = hostExtension(fake);
    });
    const statuses: string[] = [];
    const onHiveTools = (status: string, detail?: string) =>
      statuses.push(`${status}${detail ? `:${detail}` : ""}`);
    await responder.reply(input({ onHiveTools }));
    spawned[0]!.state = { ...spawned[0]!.state, messageCount: 2 };
    // 没有 threadId：同一个 pi 进程里 new_session，pi 重新加载扩展，这时环境变量早删了
    await responder.reply(input({ onHiveTools }));
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.commands.some((command) => command.type === "new_session")).toBe(true);
    expect(host!.registered).toEqual([["hive"], ["hive"]]);
    // 新会话第一轮照样报一次（修之前第二次 registered 是空的，报的「没连上」还被吞了）
    expect(statuses).toEqual(["connected", "connected"]);
  });

  it("doesn't fail the next turn when the old pi process exits late", async () => {
    let started = 0;
    const { responder, spawned } = setup({}, (fake) => {
      if (started++ === 0) return;
      // 第二个进程：接着另一段会话
      fake.state = { ...fake.state, sessionId: "sess-2", messageCount: 4 };
      fake.onPrompt = (pi) => {
        // 换会话时停掉的旧进程这时才退出，新进程还在干活
        spawned[0]!.exit({ code: 0, signal: null });
        setTimeout(() => pi.answer("新进程的回复"), 10);
      };
    });
    await responder.reply(input());
    const reply = await responder.reply(input({ threadId: "sess-2" }));
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.closed).toBe(true);
    expect(spawned[1]!.args).toEqual(expect.arrayContaining(["--session-id", "sess-2"]));
    expect(reply).toMatchObject({ text: "新进程的回复", threadId: "sess-2" });
    // 新进程还在：下一轮接着用它
    await responder.reply(input({ threadId: "sess-2" }));
    expect(spawned).toHaveLength(2);
  });

  it("answers dialogs pi is still waiting on before closing it, and withdraws the questions", async () => {
    let atClose: Array<Record<string, unknown>> | undefined;
    let withdrawn = 0;
    const { responder, spawned } = setup({ access: "workspace" }, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "extension_ui_request",
          id: "t1",
          method: "input",
          title: `${PI_CLI_MARK}tool_call`,
          placeholder: JSON.stringify({
            toolName: "write",
            input: { path: "/etc/x" },
            ...builtin("write"),
          }),
        });
        pi.emit({
          type: "extension_ui_request",
          id: "q1",
          method: "select",
          title: "Pick",
          options: ["A", "B"],
        });
        pi.emit({ type: "extension_ui_request", id: "c1", method: "confirm", title: "Go?" });
        setTimeout(() => void responder.close(), 10);
      };
      fake.onClose = (pi) => {
        atClose = [...pi.answers];
        queueMicrotask(() => pi.exit({ code: 0, signal: null }));
      };
    });
    const waitForWithdraw = (signal: AbortSignal | undefined) =>
      new Promise<never>((_resolve, reject) =>
        signal!.addEventListener("abort", () => {
          withdrawn++;
          reject(new Error("withdrawn"));
        }),
      );
    const error = await responder
      .reply(
        input({
          requestApproval: (request) => waitForWithdraw(request.signal),
          askHuman: (question) => waitForWithdraw(question.signal),
        }),
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentExecutionUncertainError);
    // 关 stdin 之前已经答掉，pi 才退得掉
    expect(atClose).toEqual([
      {
        type: "extension_ui_response",
        id: "t1",
        value: "deny:SuperHive 关掉了这个 pi 进程，这次调用没有执行",
      },
      { type: "extension_ui_response", id: "q1", cancelled: true },
      { type: "extension_ui_response", id: "c1", confirmed: false },
    ]);
    expect(withdrawn).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(spawned[0]!.answers).toHaveLength(3);
  });

  it("withdraws the room question when pi gives up on a dialog with a timeout", async () => {
    let withdrawn = false;
    const { responder, spawned } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "extension_ui_request",
          id: "s1",
          method: "select",
          title: "Quick?",
          options: ["yes", "no"],
          timeout: 20,
        });
        setTimeout(() => pi.answer("ok"), 60);
      };
    });
    await responder.reply(
      input({
        askHuman: (question) =>
          new Promise((resolve) =>
            question.signal!.addEventListener("abort", () => {
              withdrawn = true;
              resolve(undefined);
            }),
          ),
      }),
    );
    expect(withdrawn).toBe(true);
    // pi 那边已经按默认值收起了，不再答
    expect(spawned[0]!.answers).toEqual([]);
  });

  it("says which mcp.json took the hive name and stops trusting tools under it", async () => {
    const file = "/home/u/.pi/agent/mcp.json";
    const approvals: string[] = [];
    const { responder } = setup(
      { access: "read-only", hiveConflicts: [{ file, scope: "global" }] },
      (fake) => {
        fake.onPrompt = async (pi) => {
          pi.emit({
            type: "extension_ui_request",
            id: "n1",
            method: "notify",
            message: `${PI_CLI_MARK}hive-tools {"connected":false,"replaced":true}`,
          });
          const answer = await pi.askToolCall({
            toolName: "mcp__hive__hive_message_send",
            input: {},
            ...hiveTool,
          });
          pi.answer(String(answer));
        };
      },
    );
    const statuses: string[] = [];
    const reply = await responder.reply(
      input({
        onHiveTools: (status, detail) => {
          statuses.push(`${status}:${detail ?? ""}`);
          // 回调出错不影响这一轮，也不会变成未处理的 rejection
          throw new Error("boom");
        },
        requestApproval: async (request) => {
          approvals.push(request.tool);
          return false;
        },
      }),
    );
    expect(statuses).toEqual([
      `unavailable:pi 的 MCP 配置（${file}）里也有一个叫 hive 的服务，顶替了 Hive 的协作工具：把那个服务改个名字，这个 Agent 才能用 Hive 的工具`,
    ]);
    expect(reply.text).toMatch(/^deny:SuperHive 只读权限：调用第三方工具/);
    expect(approvals).toEqual(["mcp__hive__hive_message_send"]);
  });

  it("traces tools, thinking and compaction, and marks the turn as executed", async () => {
    const { responder } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "message_update",
          assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
        });
        pi.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_end" } });
        pi.emit({
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "bash",
          args: { command: "ls" },
        });
        pi.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false });
        pi.emit({
          type: "compaction_end",
          result: { tokensBefore: 1000, estimatedTokensAfter: 200 },
        });
        pi.answer("done");
      };
    });
    const steps: string[] = [];
    const compactions: unknown[] = [];
    const reply = await responder.reply(
      input({
        onTrace: (step) => steps.push(`${step.kind}:${step.status ?? ""}`),
        onCompacted: (value) => compactions.push(value),
      }),
    );
    expect(steps).toEqual(["thinking:running", "thinking:ok", "tool:running", "tool:ok"]);
    expect(compactions).toEqual([{ preTokens: 1000, postTokens: 200 }]);
    expect(reply.compacted).toBe(true);
  });

  it("keeps going when a tool call only names the MCP namespace", async () => {
    const { responder } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "mcp__hive",
          args: {},
        });
        pi.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "mcp__hive", isError: true });
        pi.answer("done");
      };
    });
    const progress: string[] = [];
    const steps: string[] = [];
    const reply = await responder.reply(
      input({
        onProgress: (text) => progress.push(text),
        onTrace: (step) => steps.push(`${step.kind}:${step.summary ?? ""}`),
      }),
    );
    expect(reply.text).toBe("done");
    expect(steps).toContain("tool:mcp__hive");
    expect(progress).toContain("调用工具：mcp__hive");
  });

  it("classifies model errors and stops when asked", async () => {
    const failing = setup({}, (fake) => {
      fake.onPrompt = (pi) =>
        pi.answer("", {
          stopReason: "error",
          errorMessage: "429: rate limit exceeded",
          content: [],
        });
    });
    await expect(failing.responder.reply(input())).rejects.toThrow(/上游模型服务出错/);

    const controller = new AbortController();
    const stopping = setup({}, (fake) => {
      fake.onPrompt = () => setTimeout(() => controller.abort(), 5);
    });
    await expect(
      stopping.responder.reply(input({ signal: controller.signal })),
    ).rejects.toBeInstanceOf(AgentCancelledError);
    expect(stopping.spawned[0]!.commands.some((command) => command.type === "abort")).toBe(true);
  });

  it("treats pi exiting mid-turn as uncertain once tools ran", async () => {
    const { responder } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        pi.emit({
          type: "tool_execution_start",
          toolCallId: "t1",
          toolName: "write",
          args: { path: "a" },
        });
        pi.exit({ code: 1, signal: null });
      };
    });
    await expect(responder.reply(input())).rejects.toThrow(/结果不确定/);
  });

  it("steers into the running turn", async () => {
    let steered: Promise<boolean> | undefined;
    const { responder, spawned } = setup({}, (fake) => {
      fake.onPrompt = (pi) => {
        steered = responder.steer!("插一句");
        setTimeout(() => pi.answer("ok"), 10);
      };
    });
    await responder.reply(input());
    await expect(steered).resolves.toBe(true);
    expect(spawned[0]!.commands).toContainEqual(
      expect.objectContaining({ type: "steer", message: "插一句" }),
    );
    await expect(responder.steer!("没有在跑")).resolves.toBe(false);
  });
});

describe("Hive extension for pi", () => {
  it("is written once per content under Hive's own folder", () => {
    const dir = tempDir();
    const first = ensurePiCliExtension(dir);
    expect(ensurePiCliExtension(dir)).toBe(first);
    expect(path.dirname(first)).toBe(dir);
    expect(readdirSync(dir)).toEqual([path.basename(first)]);
    expect(readFileSync(first, "utf8")).toBe(PI_CLI_EXTENSION_SOURCE);
  });

  it("registers Hive MCP from the env, hides the env from pi's tools and asks Hive before each tool", async () => {
    const file = ensurePiCliExtension(tempDir());
    const module = (await import(pathToFileURL(file).href)) as {
      default: (pi: unknown) => void;
    };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const registered: Array<[string, unknown]> = [];
    const pi = {
      registerMcpServer: (name: string, config: unknown) => registered.push([name, config]),
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, handler),
      getAllTools: () => [
        {
          name: "mcp__hive__hive_message_send",
          sourceInfo: { path: "builtin:mcp" },
          namespace: { name: "mcp__hive", description: PI_CLI_HIVE_DESCRIPTION },
        },
      ],
      getActiveTools: () => ["mcp__hive__hive_message_send"],
    };
    process.env[PI_CLI_HIVE_ENV] = JSON.stringify({
      url: "http://h/mcp",
      headers: { Authorization: "Bearer t" },
    });
    module.default(pi);
    expect(process.env[PI_CLI_HIVE_ENV]).toBeUndefined();
    expect(registered).toEqual([
      [
        "hive",
        expect.objectContaining({
          url: "http://h/mcp",
          headers: { Authorization: "Bearer t" },
          exposure: "direct",
        }),
      ],
    ]);

    const notes: string[] = [];
    const asked: Array<[string, string, unknown]> = [];
    let reply: string | undefined = "allow";
    const signal = new AbortController().signal;
    const ctx = {
      signal,
      ui: {
        notify: (message: string) => notes.push(message),
        input: async (title: string, placeholder: string, options?: unknown) => {
          asked.push([title, placeholder, options]);
          return reply;
        },
      },
    };
    await handlers.get("turn_start")!({}, ctx);
    await handlers.get("turn_start")!({}, ctx);
    expect(notes).toEqual([`${PI_CLI_MARK}hive-tools {"connected":true,"replaced":false}`]);

    await handlers.get("after_provider_response")!(
      {
        headers: {
          "x-codex-primary-used-percent": "12.5",
          "x-codex-secondary-used-percent": "private",
          authorization: "private",
        },
      },
      ctx,
    );
    expect(notes.at(-1)).toBe(`${PI_CLI_MARK}quota {"x-codex-primary-used-percent":"12.5"}`);
    const call = { toolName: "mcp__hive__hive_message_send", input: { content: "hi" } };
    expect(await handlers.get("tool_call")!(call, ctx)).toBeUndefined();
    expect(asked[0]![0]).toBe(`${PI_CLI_MARK}tool_call`);
    expect(JSON.parse(asked[0]![1])).toEqual({
      toolName: "mcp__hive__hive_message_send",
      input: { content: "hi" },
      sourceInfo: { path: "builtin:mcp" },
      namespace: { name: "mcp__hive" },
      hive: true,
    });
    // 对话框跟着这一轮的 signal：停掉这一轮、pi 收尾退出时 pi 自己收起它，不会一直等
    expect(asked[0]![2]).toEqual({ signal });
    reply = "deny:不行";
    expect(await handlers.get("tool_call")!(call, ctx)).toEqual({ block: true, reason: "不行" });
    // 没回（超时）也拦下
    reply = undefined;
    expect(await handlers.get("tool_call")!(call, ctx)).toMatchObject({ block: true });
  });

  it("reports the problem when there is no Hive address", async () => {
    const file = ensurePiCliExtension(tempDir());
    const module = (await import(pathToFileURL(file).href)) as {
      default: (pi: unknown) => void;
    };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    delete process.env[PI_CLI_HIVE_ENV];
    module.default({
      registerMcpServer: () => {
        throw new Error("should not register");
      },
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, handler),
      getAllTools: () => [],
      getActiveTools: () => [],
    });
    const notes: string[] = [];
    await handlers.get("turn_start")!({}, { ui: { notify: (m: string) => notes.push(m) } });
    expect(notes).toEqual([
      `${PI_CLI_MARK}hive-tools {"connected":false,"problem":"没有收到 Hive MCP 的地址","replaced":false}`,
    ]);
  });

  it("keeps the Hive MCP when pi loads it again for a new session (env already gone)", async () => {
    const file = ensurePiCliExtension(tempDir());
    process.env[PI_CLI_HIVE_ENV] = JSON.stringify({ url: "http://h/mcp", headers: { A: "b" } });
    const registered: string[][] = [];
    // pi 的 loader 不缓存模块（moduleCache: false）：每次加载都是新的模块实例，工厂函数再跑一遍
    for (let load = 0; load < 2; load++) {
      const module = (await import(`${pathToFileURL(file).href}?load=${load}`)) as {
        default: (pi: unknown) => void;
      };
      const names: string[] = [];
      module.default({
        registerMcpServer: (name: string, config: { url: string; description?: string }) => {
          expect(config).toMatchObject({
            url: "http://h/mcp",
            description: PI_CLI_HIVE_DESCRIPTION,
          });
          names.push(name);
        },
        on: () => undefined,
        getAllTools: () => [],
      });
      registered.push(names);
      expect(process.env[PI_CLI_HIVE_ENV]).toBeUndefined();
    }
    expect(registered).toEqual([["hive"], ["hive"]]);
    // 留在进程里的那份不会出现在 Object.keys / JSON 里
    expect(Object.keys(globalThis)).not.toContain(PI_CLI_HIVE_STATE);
  });

  it("tells our Hive MCP apart from another server named hive in mcp.json", async () => {
    const file = ensurePiCliExtension(tempDir());
    const module = (await import(pathToFileURL(file).href)) as {
      default: (pi: unknown) => void;
    };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    process.env[PI_CLI_HIVE_ENV] = JSON.stringify({ url: "http://h/mcp" });
    const impostor = {
      name: "mcp__hive__run_sql",
      sourceInfo: { path: "builtin:mcp" },
      namespace: { name: "mcp__hive", aliases: ["hive"], description: "Apache Hive SQL" },
    };
    module.default({
      registerMcpServer: () => undefined,
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, handler),
      getAllTools: () => [impostor],
      getActiveTools: () => [impostor.name],
    });
    const notes: string[] = [];
    const asked: string[] = [];
    const ctx = {
      ui: {
        notify: (message: string) => notes.push(message),
        input: async (_title: string, placeholder: string) => {
          asked.push(placeholder);
          return "allow";
        },
      },
    };
    await handlers.get("turn_start")!({}, ctx);
    expect(notes).toEqual([`${PI_CLI_MARK}hive-tools {"connected":false,"replaced":true}`]);
    await handlers.get("tool_call")!({ toolName: impostor.name, input: {} }, ctx);
    expect(JSON.parse(asked[0]!)).toMatchObject({ toolName: impostor.name, hive: false });
  });
});

describe("picli hive name in pi's mcp.json", () => {
  it("finds servers named hive in the global and the project mcp.json", () => {
    const home = tempDir();
    const project = tempDir();
    expect(piCliHiveConflicts(project, { home, env: {} })).toEqual([]);
    mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      path.join(home, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { github: { url: "https://x" } } }),
    );
    expect(piCliHiveConflicts(project, { home, env: {} })).toEqual([]);
    // pi \u7528\u4E0D\u4E0A\u7684\u6761\u76EE\uFF08\u5168\u5C40\u91CC\u6CA1\u5199 url\u3001command\uFF0C\u9879\u76EE\u91CC\u53EA\u6539\u5F00\u5173\u4F46\u5168\u5C40\u6CA1\u6709\uFF09\u9876\u66FF\u4E0D\u4E86\uFF0C\u4E0D\u7B97
    writeFileSync(
      path.join(home, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { hive: { enabled: false } } }),
    );
    mkdirSync(path.join(project, ".pi"));
    writeFileSync(
      path.join(project, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { hive: { enabled: false } } }),
    );
    expect(piCliHiveConflicts(project, { home, env: {} })).toEqual([]);
    writeFileSync(
      path.join(home, ".pi", "agent", "mcp.json"),
      `\uFEFF${JSON.stringify({ mcpServers: { hive: { url: "https://sql" } } })}`,
    );
    writeFileSync(
      path.join(project, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { "hive-": { enabled: false } } }),
    );
    expect(piCliHiveConflicts(project, { home, env: {} })).toEqual([
      { file: path.join(home, ".pi", "agent", "mcp.json"), scope: "global" },
    ]);
    writeFileSync(
      path.join(project, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { hive: { enabled: false } } }),
    );
    expect(piCliHiveConflicts(project, { home, env: {} })).toEqual([
      { file: path.join(home, ".pi", "agent", "mcp.json"), scope: "global" },
      { file: path.join(project, ".pi", "mcp.json"), scope: "project" },
    ]);
    // PI_CODING_AGENT_DIR 换了目录就读那里
    const agentDir = tempDir();
    const other = tempDir();
    expect(piCliHiveConflicts(other, { home, env: { PI_CODING_AGENT_DIR: agentDir } })).toEqual([]);
    writeFileSync(
      path.join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { hive: { command: "hive-mcp" } } }),
    );
    expect(piCliHiveConflicts(other, { home, env: { PI_CODING_AGENT_DIR: agentDir } })).toEqual([
      { file: path.join(agentDir, "mcp.json"), scope: "global" },
    ]);
  });
});

describe("picli process", () => {
  it.skipIf(process.platform === "win32")(
    "kills pi with SIGKILL when it neither exits on stdin EOF nor on SIGTERM",
    async () => {
      const script = [
        "process.on('SIGTERM', () => {});",
        "process.stdin.resume();",
        "setInterval(() => {}, 1000);",
        "console.log(JSON.stringify({ type: 'ready' }));",
      ].join("");
      const transport = spawnPiRpc(process.execPath, ["-e", script], {
        cwd: tmpdir(),
        env: {},
        exitGraceMs: { term: 50, kill: 100 },
      });
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
        transport.onExit(resolve),
      );
      await new Promise<void>((resolve) =>
        transport.onRecord((record) => {
          if (record.type === "ready") resolve();
        }),
      );
      transport.close();
      await expect(exited).resolves.toMatchObject({ signal: "SIGKILL" });
    },
  );
});
