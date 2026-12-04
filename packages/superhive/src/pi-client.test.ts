import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BEE_IDENTITY,
  BEE_PREAMBLE,
  beeSystemPrompt,
  customPiModel,
  decidePiToolCall,
  parsePiModelRef,
  PiResponder,
  piConfiguredModel,
  piModelEfforts,
  piSessionDir,
  piToolNames,
  piToolTargetPath,
  type PiResponderDependencies,
} from "./pi-client.js";
import { listPiModels } from "./pi-models.js";
import {
  adoptLegacyBeeHome,
  beeHome,
  canonicalProvider,
  PI_VERSION,
  piNodeProblem,
  pinPiEnv,
} from "./pi-runtime.js";
import {
  AgentCancelledError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  type AgentReplyInput,
} from "./responder.js";

describe("Pi helpers", () => {
  it("gives read-only only the reading tools", () => {
    expect(piToolNames("read-only")).toEqual(["read", "grep", "find", "ls"]);
    expect(piToolNames("workspace")).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "edit",
      "write",
      "bash",
    ]);
    expect(piToolNames("full")).toEqual(piToolNames("workspace"));
  });

  it("lists the thinking levels a model supports, like pi does", () => {
    expect(piModelEfforts({ reasoning: false })).toEqual(["off"]);
    expect(piModelEfforts({ reasoning: true })).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(
      piModelEfforts({ reasoning: true, thinkingLevelMap: { minimal: null, xhigh: "xhigh" } }),
    ).toEqual(["off", "low", "medium", "high", "xhigh"]);
  });

  it("splits provider/model at the first slash only (OpenRouter ids have slashes)", () => {
    expect(parsePiModelRef("openrouter/anthropic/claude-sonnet-4")).toEqual({
      provider: "openrouter",
      id: "anthropic/claude-sonnet-4",
    });
    expect(parsePiModelRef("deepseek-chat", "deepseek")).toEqual({
      provider: "deepseek",
      id: "deepseek-chat",
    });
    expect(parsePiModelRef("deepseek-chat")).toBeUndefined();
    expect(parsePiModelRef("  ")).toBeUndefined();
    expect(piConfiguredModel({ defaultProvider: "openrouter", defaultModel: "a/b" })).toBe(
      "openrouter/a/b",
    );
    expect(piConfiguredModel({ defaultProvider: "x" })).toBeUndefined();
  });

  it("decides tool calls per access mode; workspace asks before editing outside the directory", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "hive-pi-decide-"));
    try {
      const cwd = path.join(root, "work");
      const outside = path.join(root, "outside");
      mkdirSync(cwd);
      mkdirSync(outside);
      symlinkSync(outside, path.join(cwd, "escape"));
      expect(decidePiToolCall("full", cwd, "write", { path: "/etc/x" })).toBe("allow");
      expect(decidePiToolCall("read-only", cwd, "read", { path: "/etc/hosts" })).toBe("allow");
      expect(decidePiToolCall("read-only", cwd, "bash", { command: "ls" })).toBe("deny");
      expect(decidePiToolCall("read-only", cwd, "write", { path: `${cwd}/a` })).toBe("deny");
      // Hive 自己的工具各档都放行
      expect(decidePiToolCall("read-only", cwd, "mcp__hive__hive_message_send", {})).toBe("allow");
      expect(decidePiToolCall("workspace", cwd, "write", { path: path.join(cwd, "a.txt") })).toBe(
        "allow",
      );
      expect(decidePiToolCall("workspace", cwd, "edit", { path: "a.txt" })).toBe("allow");
      expect(decidePiToolCall("workspace", cwd, "write", { path: path.join(outside, "a") })).toBe(
        "ask",
      );
      // 软链指到外面也算外面
      expect(decidePiToolCall("workspace", cwd, "write", { path: "escape/a.txt" })).toBe("ask");
      expect(decidePiToolCall("workspace", cwd, "write", {})).toBe("ask");
      // bash 没有目录隔离（界面和文档里写明了）
      expect(decidePiToolCall("workspace", cwd, "bash", { command: "rm -rf /tmp/x" })).toBe(
        "allow",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves edit/write paths exactly like pi's own resolveToCwd before judging them", async () => {
    // 对拍开发依赖里 pi 自己的实现（和随包的 bundle 是同一个版本）：升级 pi 后规则变了这里会挂，
    // 照着改 pi-client.ts 里照抄的那段
    const dir = path.join(
      import.meta.dirname,
      "..",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe(PI_VERSION);
    const pi = (await import(
      pathToFileURL(path.join(dir, "dist", "core", "tools", "path-utils.js")).href
    )) as { resolveToCwd(filePath: string, cwd: string): string };
    const theirs = (input: string, cwd: string) => {
      try {
        return pi.resolveToCwd(input, cwd);
      } catch {
        return undefined;
      }
    };
    const cwd = "/work/project";
    const inputs = [
      "a.txt",
      "./sub/../b.txt",
      "../outside.txt",
      "/etc/hosts",
      "~",
      "~/.zshrc",
      "~other/x",
      "~\\.zshrc",
      " ~/x",
      "@/etc/hosts",
      "@a.txt",
      "@~/.zshrc",
      "@@x",
      "file:///etc/hosts",
      "@file:///etc/hosts",
      "file:///tmp/a%20b.txt",
      "file://host/share/x",
      "\u00A0x",
      "a\u3000b.txt",
      "\u2003@/etc/hosts",
      "/c/Users/x",
      "/mnt/d/x",
      "/cygdrive/e",
      "//server/share/x",
      "C:\\Users\\x",
    ];
    for (const value of inputs)
      expect(piToolTargetPath(value, cwd), value).toBe(theirs(value, cwd));
    // Windows 上多出来的：~\ 和 Git Bash / WSL 式的盘符路径（pi 运行时读 process.platform）
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      for (const value of inputs)
        expect(piToolTargetPath(value, cwd), `win32 ${value}`).toBe(theirs(value, cwd));
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("asks before edit/write that pi would resolve outside the directory (~, @, file://, Unicode spaces)", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "hive-pi-paths-"));
    try {
      const cwd = path.join(root, "work");
      const outside = path.join(root, "outside");
      mkdirSync(cwd);
      mkdirSync(outside);
      symlinkSync(outside, path.join(cwd, "escape"));
      symlinkSync(outside, path.join(cwd, "out x"));
      // 主目录换成 root：工作目录在主目录里面，~ 开头的既有里面的也有外面的
      const home = { home: root };
      const decide = (target: string, tool = "write", context: object = home) =>
        decidePiToolCall("workspace", cwd, tool, { path: target }, context);
      expect(decide("~/.zshrc")).toBe("ask");
      expect(decide("~/.zshrc", "edit")).toBe("ask");
      expect(decide("~")).toBe("ask");
      expect(decide("~/work/a.txt")).toBe("allow");
      expect(decide("~/work/escape/a.txt")).toBe("ask");
      expect(decide("@/etc/hosts")).toBe("ask");
      expect(decide("@a.txt")).toBe("allow");
      expect(decide("@escape/a.txt")).toBe("ask");
      expect(decide("@~/.zshrc")).toBe("ask");
      expect(decide("file:///etc/hosts")).toBe("ask");
      expect(decide(pathToFileURL(path.join(cwd, "a.txt")).href)).toBe("allow");
      expect(decide(pathToFileURL(path.join(cwd, "escape", "a.txt")).href)).toBe("ask");
      // 不合法的 file:// 网址算不出位置：当成外面
      expect(decide("file://host/share/x")).toBe("ask");
      // Unicode 空格先换成普通空格：「out x」是指到外面的软链
      expect(decide("out\u00A0x/a.txt")).toBe("ask");
      expect(decide("a\u3000b.txt")).toBe("allow");
      // Windows 上 ~\ 也展开成主目录；别的系统上反斜杠是普通文件名字符，pi 也写在工作目录里
      expect(decide("~\\.zshrc", "write", { ...home, platform: "win32" })).toBe("ask");
      expect(decide("~\\.zshrc", "write", { ...home, platform: "linux" })).toBe("allow");
      // 原来的几种照旧
      expect(decide("../outside.txt")).toBe("ask");
      expect(decide("/etc/hosts")).toBe("ask");
      expect(decide("sub/../a.txt")).toBe("allow");
      // 只读档、完全访问档不变
      expect(decidePiToolCall("full", cwd, "write", { path: "~/.zshrc" }, home)).toBe("allow");
      expect(decidePiToolCall("read-only", cwd, "write", { path: "@a.txt" }, home)).toBe("deny");
      expect(decidePiToolCall("read-only", cwd, "read", { path: "~/.zshrc" }, home)).toBe("allow");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stores sessions per working directory like pi itself", () => {
    expect(piSessionDir("/h/sessions", "/Users/me/work")).toBe("/h/sessions/--Users-me-work--");
  });

  it("builds a model for an unregistered id on a custom endpoint with models.json defaults", () => {
    const model = customPiModel("custom", "qwen3", "https://gw.example.com/v1", undefined);
    expect(model).toMatchObject({
      id: "qwen3",
      provider: "custom",
      api: "openai-completions",
      baseUrl: "https://gw.example.com/v1",
      contextWindow: 128_000,
      reasoning: false,
    });
  });

  it("pins pi's own env to Hive's data dir and keeps it offline unless the user says otherwise", () => {
    const env: NodeJS.ProcessEnv = {};
    pinPiEnv(env, "/x/.superhive/bee");
    expect(env).toEqual({ PI_CODING_AGENT_DIR: "/x/.superhive/bee", PI_OFFLINE: "1" });
    const mine: NodeJS.ProcessEnv = { PI_OFFLINE: "0" };
    pinPiEnv(mine, "/y");
    expect(mine.PI_OFFLINE).toBe("0");
  });

  it("explains an old Node instead of crashing in the bundle", () => {
    expect(piNodeProblem("22.19.0")).toBeUndefined();
    expect(piNodeProblem("24.1.0")).toBeUndefined();
    expect(piNodeProblem("20.18.1")).toContain("Node 22.19.0");
    expect(piNodeProblem("20.18.1")).toContain("内置的 Bee");
    expect(piNodeProblem("20.18.1")).not.toMatch(/\bpi\b/i);
  });

  it("keeps Bee's data in ~/.superhive/bee and treats the old pi name as bee", () => {
    expect(beeHome({}, "/home/u")).toBe(path.join("/home/u", ".superhive", "bee"));
    expect(beeHome({ HIVE_BEE_HOME: "/tmp/b" }, "/home/u")).toBe(path.resolve("/tmp/b"));
    expect(canonicalProvider("pi")).toBe("bee");
    expect(canonicalProvider("bee")).toBe("bee");
    expect(canonicalProvider("codex")).toBe("codex");
  });

  it("moves the data dir left from before the rename (~/.superhive/pi) once", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "hive-bee-home-"));
    try {
      const legacy = path.join(home, ".superhive", "pi");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(path.join(legacy, "settings.json"), '{"defaultProvider":"deepseek"}');
      // 设了 HIVE_BEE_HOME 的不动
      adoptLegacyBeeHome({ HIVE_BEE_HOME: "/elsewhere" }, home);
      expect(existsSync(legacy)).toBe(true);
      adoptLegacyBeeHome({}, home);
      expect(existsSync(legacy)).toBe(false);
      expect(readFileSync(path.join(home, ".superhive", "bee", "settings.json"), "utf8")).toContain(
        "deepseek",
      );
      // 新目录已经有了：旧的留着不动，不覆盖
      mkdirSync(legacy, { recursive: true });
      adoptLegacyBeeHome({}, home);
      expect(existsSync(legacy)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("introduces itself as Bee and keeps pi's own tool and rule sections", async () => {
    // 拿开发依赖里 pi 自己拼系统提示的函数（版本须和随包的一样）拼一份默认的
    const dir = path.join(
      import.meta.dirname,
      "..",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const pi = (await import(
      pathToFileURL(path.join(dir, "dist", "core", "system-prompt.js")).href
    )) as {
      buildSystemPrompt(input: {
        selectedTools: string[];
        toolSnippets: Record<string, string>;
        cwd: string;
      }): string;
    };
    const piPrompt = pi.buildSystemPrompt({
      selectedTools: ["read", "bash", "edit", "write"],
      toolSnippets: { read: "Read file contents", bash: "Execute bash commands" },
      cwd: "/work",
    });
    expect(piPrompt).toContain("running inside pi");
    expect(piPrompt).toContain("Pi documentation");
    const prompt = beeSystemPrompt(piPrompt, "你在 Hive 房间里。");
    expect(prompt.startsWith(BEE_PREAMBLE)).toBe(true);
    expect(prompt).not.toContain("running inside pi");
    expect(prompt).not.toContain("Pi documentation");
    expect(prompt).not.toContain("<docs>");
    // pi 自带的能力说明原样保留
    expect(prompt).toContain("Help users inspect files, run commands, and modify code.");
    expect(prompt).toContain("- read: Read file contents");
    expect(prompt).toContain("Be concise in your responses");
    expect(prompt).toContain("<cwd>\n/work\n</cwd>");
    // 身份说明在 pi 的说明之后、Hive 的规则之前
    expect(prompt.indexOf(BEE_IDENTITY)).toBeGreaterThan(prompt.indexOf("<cwd>"));
    expect(prompt.endsWith(`${BEE_IDENTITY}\n\n你在 Hive 房间里。`)).toBe(true);
    // pi 升级后开头换了说法：不改它，身份说明照样接上
    expect(beeSystemPrompt("You are pi.", "")).toBe(`You are pi.\n\n${BEE_IDENTITY}`);
  });
});

/*
 * 端到端：真的加载随包的 pi bundle，用 pi-ai 的 faux provider 代替模型服务（不联网、不要 key），
 * Hive MCP 换成进程内的 MCP Server。数据目录是临时目录，不碰 ~/.superhive/bee 和 ~/.pi。
 */
describe("PiResponder with the faux provider", () => {
  let root: string;
  let home: string;
  let cwd: string;
  const savedEnv = { ...process.env };
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "faux-1", name: "Faux One", contextWindow: 64_000 },
      { id: "faux-think", reasoning: true },
    ],
  });
  let hiveCalls: string[];

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "hive-pi-e2e-"));
    process.env.HIVE_BEE_HOME = path.join(root, "pinned-home");
    process.env.PI_OFFLINE = "1";
  });

  afterAll(() => {
    process.env = savedEnv;
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    const id = Math.random().toString(36).slice(2);
    home = path.join(root, `home-${id}`);
    cwd = path.join(root, `work-${id}`);
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      path.join(home, "auth.json"),
      JSON.stringify({ faux: { type: "api_key", key: "test-key" } }),
    );
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
    );
    hiveCalls = [];
    faux.setResponses([]);
  });

  /**
   * 进程内的 Hive MCP：官方 SDK 的 McpServer（和 Hive Server 一样）挂一个 hive_board_read 工具，
   * 经 InMemoryTransport 接到 pi 自己的 MCP 客户端（pi-mcp 的传输接口是 onMessage/onError/onClose 订阅式）
   */
  const hiveTransport = () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = new McpServer({ name: "hive", version: "0.0.0" });
    mcp.tool("hive_board_read", "读白板", async () => {
      hiveCalls.push("hive_board_read");
      return { content: [{ type: "text" as const, text: "白板：空" }] };
    });
    void mcp.connect(server);
    type Listener = (value?: unknown) => void;
    const listeners = {
      message: new Set<Listener>(),
      error: new Set<Listener>(),
      close: new Set<Listener>(),
    };
    client.onmessage = (message) => listeners.message.forEach((listener) => listener(message));
    client.onerror = (error) => listeners.error.forEach((listener) => listener(error));
    client.onclose = () => listeners.close.forEach((listener) => listener());
    const subscribe = (set: Set<Listener>) => (listener: Listener) => {
      set.add(listener);
      return () => set.delete(listener);
    };
    return {
      start: () => client.start(),
      send: (message: never) => client.send(message),
      close: () => client.close(),
      onMessage: subscribe(listeners.message),
      onError: subscribe(listeners.error),
      onClose: subscribe(listeners.close),
    };
  };

  const dependencies = (): PiResponderDependencies => ({
    prepareRuntime: (runtime) => runtime.registerNativeProvider(faux.provider as never),
    mcpStartupWaitMs: 5_000,
    mcpTransport: () => hiveTransport() as never,
  });

  const responder = (access: "read-only" | "workspace" | "full" = "workspace") =>
    new PiResponder(
      {
        cwd,
        access,
        home,
        hive: { serverUrl: "http://127.0.0.1:1", roomId: "build", username: "pi", token: "t" },
        log: () => {},
      },
      dependencies(),
    );

  const input = (overrides: Partial<AgentReplyInput> = {}): AgentReplyInput => ({
    instructions: "你在 Hive 房间里。",
    prompt: "你好",
    ...overrides,
  });

  it("replies, appends Hive's rules to pi's system prompt, reports usage and the session id", async () => {
    let seenSystemPrompt = "";
    faux.setResponses([
      (context) => {
        // pi 的系统提示和工具声明都在 transcript 的 system 消息里
        seenSystemPrompt = JSON.stringify(
          context.messages.filter((message) => (message.role as string) === "system"),
        );
        return fauxAssistantMessage("你好，我是 Bee");
      },
    ]);
    const pi = responder();
    const onSession = vi.fn();
    const onUsage = vi.fn();
    const onHiveTools = vi.fn();
    const reply = await pi.reply(input({ onSession, onUsage, onHiveTools }));
    expect(reply.text).toBe("你好，我是 Bee");
    expect(reply.threadId).toBeTruthy();
    expect(onSession).toHaveBeenCalledWith(reply.threadId);
    expect(seenSystemPrompt).toContain("你在 Hive 房间里。");
    // 自我介绍是 Bee，不说自己跑在 pi 里，也不指向 pi 的文档
    expect(seenSystemPrompt).toContain(BEE_PREAMBLE);
    expect(seenSystemPrompt).toContain("Your name is Bee");
    expect(seenSystemPrompt).not.toContain("running inside pi");
    expect(seenSystemPrompt).not.toContain("Pi documentation");
    expect(reply.usage).toMatchObject({ model: "faux/faux-1" });
    expect(onUsage).toHaveBeenCalled();
    expect(onHiveTools).toHaveBeenCalledWith("connected", undefined);
    // Hive MCP 的工具直接声明给模型
    expect(seenSystemPrompt).toContain("mcp__hive__hive_board_read");
    // 会话写在 Hive 自己的目录里
    expect(existsSync(piSessionDir(path.join(home, "sessions"), cwd))).toBe(true);
    await pi.close();
  });

  it("calls Hive's MCP tools directly as mcp__hive__*", async () => {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("mcp__hive__hive_board_read", {}), {
        stopReason: "toolUse",
      }),
      (context) => {
        const result = context.messages.at(-1) as { role: string; content?: unknown };
        expect(result.role).toBe("toolResult");
        expect(JSON.stringify(result.content)).toContain("白板：空");
        return fauxAssistantMessage("白板是空的");
      },
    ]);
    const pi = responder("read-only");
    const steps: string[] = [];
    const reply = await pi.reply(
      input({
        onTrace: (step) => step.kind === "tool" && steps.push(`${step.name}:${step.status}`),
      }),
    );
    expect(reply.text).toBe("白板是空的");
    expect(hiveCalls).toEqual(["hive_board_read"]);
    expect(steps).toContain("mcp__hive__hive_board_read:ok");
    await pi.close();
  });

  it("blocks writes in read-only mode and tells the model why", async () => {
    const target = path.join(cwd, "a.txt");
    let toolResult = "";
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: target, content: "x" }), {
        stopReason: "toolUse",
      }),
      (context) => {
        toolResult = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("改不了");
      },
    ]);
    const pi = responder("read-only");
    expect((await pi.reply(input())).text).toBe("改不了");
    expect(existsSync(target)).toBe(false);
    // 只读档根本没把 write 给模型（找不到工具），或者钩子拦下：两种都不能写进去
    expect(toolResult).toMatch(/只读权限|not found|Tool write/);
    await pi.close();
  });

  it("asks before writing outside the working directory in workspace mode, and honors the answer", async () => {
    const tag = Math.random().toString(36).slice(2);
    const outside = path.join(root, `outside-${tag}.txt`);
    // 「@绝对路径」按字面像工作目录里的相对路径，pi 实际去掉 @ 写到外面
    const outsideAt = path.join(root, `outside-at-${tag}.txt`);
    const inside = path.join(cwd, "inside.txt");
    const script = (): FauxResponseStep[] => [
      fauxAssistantMessage(fauxToolCall("write", { path: inside, content: "in" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxToolCall("write", { path: outside, content: "out" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxToolCall("write", { path: `@${outsideAt}`, content: "at" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("写完了"),
    ];
    const requestApproval = vi.fn(async () => false);
    faux.setResponses(script());
    const pi = responder("workspace");
    await pi.reply(input({ requestApproval }));
    expect(readFileSync(inside, "utf8")).toBe("in");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(outsideAt)).toBe(false);
    expect(existsSync(path.join(cwd, `@${outsideAt}`))).toBe(false);
    expect(requestApproval).toHaveBeenCalledTimes(2);
    expect(requestApproval.mock.calls[0]![0]).toMatchObject({ tool: "write" });
    // 批准单上写的是 pi 实际要写的位置
    expect(requestApproval.mock.calls[1]![0]).toMatchObject({ detail: `涉及：${outsideAt}` });

    requestApproval.mockResolvedValue(true);
    faux.setResponses(script());
    await pi.reply(input({ requestApproval }));
    expect(readFileSync(outside, "utf8")).toBe("out");
    expect(readFileSync(outsideAt, "utf8")).toBe("at");
    await pi.close();
  });

  it("resumes the same pi session by threadId in a new process, and rejects an unknown one", async () => {
    faux.setResponses([fauxAssistantMessage("记住了：42")]);
    const first = responder();
    const { threadId } = await first.reply(input({ prompt: "记住 42" }));
    await first.close();

    let history = 0;
    faux.setResponses([
      (context) => {
        history = context.messages.length;
        return fauxAssistantMessage("是 42");
      },
    ]);
    const second = responder();
    const reply = await second.reply(input({ prompt: "是多少？", threadId: threadId! }));
    expect(reply.text).toBe("是 42");
    expect(reply.threadId).toBe(threadId);
    // 上一轮的问答 + 这一轮的问题
    expect(history).toBeGreaterThanOrEqual(3);
    await expect(second.reply(input({ threadId: "no-such-session" }))).rejects.toBeInstanceOf(
      AgentSessionInvalidError,
    );
    await second.close();
  });

  it("switches model and thinking level per turn, and says when a level isn't available", async () => {
    const seen: string[] = [];
    const record =
      (text: string): FauxResponseStep =>
      (_context, options, _state, model) => {
        seen.push(
          `${model.id}:${(options as { reasoning?: string } | undefined)?.reasoning ?? "off"}`,
        );
        return fauxAssistantMessage(text);
      };
    faux.setResponses([record("one"), record("two")]);
    const pi = responder();
    const onEffortIgnored = vi.fn();
    await pi.reply(input({ effort: "high", onEffortIgnored }));
    // faux-1 不推理：只有 off，high 不生效并告诉 Bridge
    expect(onEffortIgnored).toHaveBeenCalledWith("high", ["off"]);
    const reply = await pi.reply(input({ model: "faux/faux-think", effort: "high" }));
    expect(reply.usage).toMatchObject({ model: "faux/faux-think", effort: "high" });
    expect(seen).toEqual(["faux-1:off", "faux-think:high"]);
    await pi.close();
  });

  it("picks up a new default model from settings.json without restarting", async () => {
    faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
    const pi = responder();
    const first = await pi.reply(input());
    expect(first.usage).toMatchObject({ model: "faux/faux-1" });
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-think" }),
    );
    const second = await pi.reply(input({ threadId: first.threadId! }));
    expect(second.usage).toMatchObject({ model: "faux/faux-think" });
    // 换了运行时也还是同一个会话
    expect(second.threadId).toBe(first.threadId);
    await pi.close();
  });

  it("stops on abort and accepts a steer message during the turn", async () => {
    let release: () => void = () => {};
    let steered = "";
    faux.setResponses([
      (_context, options) =>
        new Promise((resolve) => {
          release = () => resolve(fauxAssistantMessage("第一段"));
          options?.signal?.addEventListener("abort", () =>
            resolve(fauxAssistantMessage("", { stopReason: "aborted" })),
          );
        }),
      (context) => {
        steered = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("收到补充");
      },
    ]);
    const pi = responder();
    const calls = faux.state.callCount;
    const turn = pi.reply(input());
    await vi.waitFor(() => expect(faux.state.callCount).toBe(calls + 1));
    expect(await pi.steer("补充：用中文")).toBe(true);
    release();
    expect((await turn).text).toBe("收到补充");
    expect(steered).toContain("补充：用中文");

    faux.setResponses([
      (_context, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener("abort", () =>
            resolve(fauxAssistantMessage("", { stopReason: "aborted" })),
          );
        }),
    ]);
    const controller = new AbortController();
    const aborted = pi.reply(input({ signal: controller.signal }));
    await vi.waitFor(() => expect(faux.state.callCount).toBe(calls + 3));
    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(AgentCancelledError);
    await pi.close();
  });

  it("explains a missing model or key instead of retrying", async () => {
    writeFileSync(path.join(home, "settings.json"), "{}");
    const pi = responder();
    await expect(pi.reply(input())).rejects.toThrow(/还没有选模型/);
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
    );
    writeFileSync(path.join(home, "auth.json"), "{}");
    const error = await pi.reply(input()).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AgentNonRetryableError);
    expect((error as Error).message).toContain("还没有 API key");
    await pi.close();
  });

  it("lists pi's models with the default provider first", async () => {
    const list = await listPiModels({
      dir: home,
      prepareRuntime: (runtime) =>
        (runtime as { registerNativeProvider(p: unknown): void }).registerNativeProvider(
          faux.provider,
        ),
    });
    expect(list.provider).toBe("bee");
    expect(list.models.slice(0, 2)).toEqual([
      expect.objectContaining({
        id: "faux/faux-1",
        label: "Faux One",
        isDefault: true,
        efforts: ["off"],
      }),
      expect.objectContaining({ id: "faux/faux-think", efforts: expect.arrayContaining(["high"]) }),
    ]);
  });
});
