import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BEE_IDENTITY,
  BEE_PREAMBLE,
  beeSystemPrompt,
  customPiModel,
  decidePiToolCall,
  hiveExtensionsFirst,
  parsePiModelRef,
  pickOption,
  piCompactionTokens,
  PiResponder,
  piConfiguredModel,
  piModelEfforts,
  piSessionDir,
  piToolKind,
  piToolOptions,
  piToolTargetPath,
  piTrustLabel,
  type PiResponderDependencies,
} from "./pi-client.js";
import { listPiModels } from "./pi-models.js";
import {
  adoptLegacyBeeHome,
  beeHome,
  canonicalProvider,
  loadPi,
  loadPiInternals,
  PI_VERSION,
  piNodeProblem,
  pinPiEnv,
} from "./pi-runtime.js";
import {
  AgentCancelledError,
  AgentNonRetryableError,
  AgentSessionInvalidError,
  type AgentReplyInput,
  type ApprovalRequest,
  type HumanQuestion,
} from "./responder.js";

describe("Pi helpers", () => {
  it("reads the compaction sizes pi 1.8 reports (estimatedTokensAfter) and the older tokensAfter", () => {
    expect(piCompactionTokens({ tokensBefore: 300_000, estimatedTokensAfter: 40_000 })).toEqual({
      preTokens: 300_000,
      postTokens: 40_000,
    });
    expect(piCompactionTokens({ tokensBefore: 300_000, tokensAfter: 50_000 })).toEqual({
      preTokens: 300_000,
      postTokens: 50_000,
    });
    expect(piCompactionTokens({ tokensBefore: 300_000 })).toEqual({ preTokens: 300_000 });
    expect(piCompactionTokens({ estimatedTokensAfter: 1 })).toBeUndefined();
    expect(piCompactionTokens(undefined)).toBeUndefined();
  });

  it("keeps the user's defaultTools and only adds grep, find and ls; read-only drops the writing ones", () => {
    expect(piToolOptions("workspace")).toEqual({ tools: ["+grep", "+find", "+ls"] });
    expect(piToolOptions("full")).toEqual(piToolOptions("workspace"));
    expect(piToolOptions("read-only")).toEqual({
      tools: ["+grep", "+find", "+ls"],
      excludeTools: ["edit", "write", "bash", "powershell"],
    });
  });

  it("tells whose a tool is by where pi says it came from, not by its name", () => {
    const builtin = (name: string) => ({ name, sourceInfo: { path: `builtin:${name}` } });
    expect(piToolKind(builtin("read"))).toBe("builtin");
    expect(piToolKind(builtin("bash"))).toBe("builtin");
    expect(
      piToolKind({
        name: "mcp__hive__hive_board_read",
        namespace: { name: "mcp__hive", aliases: ["hive"] },
        sourceInfo: { path: "builtin:mcp" },
      }),
    ).toBe("hive");
    // 用户的服务叫 hive_（工具名也以 mcp__hive__ 开头）、或是扩展注册的同名工具，都不算 Hive 的
    expect(
      piToolKind({
        name: "mcp__hive___x",
        namespace: { name: "mcp__hive_", aliases: ["hive_"] },
        sourceInfo: { path: "builtin:mcp" },
      }),
    ).toBe("third-party");
    expect(
      piToolKind({ name: "mcp__hive__hive_board_read", sourceInfo: { path: "/x/ext.js" } }),
    ).toBe("third-party");
    // 扩展顶替了内置的 find：算第三方
    expect(piToolKind({ name: "find", sourceInfo: { path: "/x/ext.js" } })).toBe("third-party");
    expect(piToolKind({ name: "codemode", sourceInfo: { path: "builtin:codemode" } })).toBe(
      "dispatcher",
    );
    expect(piToolKind({ name: "tool_search", sourceInfo: { path: "builtin:tool-search" } })).toBe(
      "dispatcher",
    );
    expect(piToolKind({ name: "read_mcp_resource", sourceInfo: { path: "builtin:mcp" } })).toBe(
      "third-party",
    );
    // 不知道来源时按名字推断
    expect(piToolKind({ name: "mcp__hive__hive_message_send" })).toBe("hive");
    expect(piToolKind({ name: "write" })).toBe("builtin");
    expect(piToolKind({ name: "mcp__sentry__issues" })).toBe("third-party");
  });

  it("puts Hive's check first and its re-check last, keeping the order of everything else", () => {
    const ext = (path: string) => ({ path }) as never;
    const result = hiveExtensionsFirst({
      extensions: [
        ext("/u/a.js"),
        ext("<inline:superhive-guard>"),
        ext("builtin:mcp"),
        ext("<inline:superhive>"),
        ext("/p/.pi/extensions/b.js"),
      ],
      errors: [],
      runtime: {} as never,
    });
    expect(result.extensions.map((extension) => extension.path)).toEqual([
      "<inline:superhive>",
      "/u/a.js",
      "builtin:mcp",
      "/p/.pi/extensions/b.js",
      "<inline:superhive-guard>",
    ]);
  });

  it("reads an answer by number or by the option itself", () => {
    const options = ["apple", "Banana", "cherry"];
    expect(pickOption(options, "2")).toBe("Banana");
    expect(pickOption(options, " 3. ")).toBe("cherry");
    expect(pickOption(options, "banana")).toBe("Banana");
    expect(pickOption(options, "9")).toBeUndefined();
    expect(pickOption(options, "pear")).toBeUndefined();
    expect(pickOption(options, undefined)).toBeUndefined();
  });

  it("finds pi's own mcp.json reader and trust options in the bundled pi", async () => {
    const internals = await loadPiInternals();
    expect(typeof internals.loadMcpConfig).toBe("function");
    const dir = mkdtempSync(path.join(os.tmpdir(), "hive-pi-internals-"));
    try {
      expect(internals.loadMcpConfig!({ agentDir: dir, cwd: dir, projectTrusted: false })).toEqual({
        servers: [],
        errors: [],
      });
      const labels = internals.getProjectTrustOptions!(path.join(dir, "p"), {
        includeSessionOnly: true,
      }).map((option) => option.label);
      // 选项和 pi 自己问的一样，都有中文说法
      expect(labels).toEqual([
        "Trust",
        `Trust parent folder (${dir})`,
        "Trust (this session only)",
        "Do not trust",
        "Do not trust (this session only)",
      ]);
      for (const label of labels) expect(piTrustLabel(label)).not.toMatch(/Trust/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
      // 第三方工具（用户的 MCP、扩展）：只读档每次问，工作区档和完全访问档放行
      for (const kind of ["third-party"] as const) {
        expect(decidePiToolCall("read-only", cwd, "mcp__x__y", {}, { kind })).toBe("ask");
        expect(decidePiToolCall("workspace", cwd, "mcp__x__y", {}, { kind })).toBe("allow");
        expect(decidePiToolCall("full", cwd, "mcp__x__y", {}, { kind })).toBe("allow");
        // 顶替了内置工具的扩展工具不按内置的规则走
        expect(decidePiToolCall("read-only", cwd, "find", {}, { kind })).toBe("ask");
      }
      expect(decidePiToolCall("read-only", cwd, "mcp__sentry__issues", {})).toBe("ask");
      // codemode、tool_search 只是转发，里面的调用另外判
      expect(decidePiToolCall("read-only", cwd, "codemode", {}, { kind: "dispatcher" })).toBe(
        "allow",
      );
      // 只读档拒绝改文件、跑命令的内置工具（含 Windows 的 powershell）
      expect(decidePiToolCall("read-only", cwd, "powershell", { command: "dir" })).toBe("deny");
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

  it("pins pi's own env to Hive's data dir and leaves PI_OFFLINE to the user, like pi itself", () => {
    const env: NodeJS.ProcessEnv = {};
    pinPiEnv(env, "/x/.superhive/bee");
    expect(env).toEqual({ PI_CODING_AGENT_DIR: "/x/.superhive/bee" });
    const mine: NodeJS.ProcessEnv = { PI_OFFLINE: "1" };
    pinPiEnv(mine, "/y");
    expect(mine).toEqual({ PI_CODING_AGENT_DIR: "/y", PI_OFFLINE: "1" });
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
    // faux 不用 key（它的 resolve 总是有），换一家真要 key 的
    delete process.env.DEEPSEEK_API_KEY;
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" }),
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

/*
 * 用户自己装的第三方 MCP 和扩展：真的拉起一个 stdio MCP（不依赖任何包的 node 脚本，配在临时数据目录的
 * mcp.json 里），Hive MCP 换成本机端口上真的 Streamable HTTP 服务（和 Hive Server 一样），扩展写进临时数据目录的
 * extensions/。数据目录、工作目录都是临时的，不碰 ~/.superhive/bee、~/.pi，也不改 HOME
 */
describe("Bee with the user's own MCP servers and extensions", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let markers: string;
  let hive: Server;
  let hiveUrl: string;
  let hiveCalls: string[];
  let logs: string[];
  const savedEnv = { ...process.env };
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });

  /** 最小的 stdio MCP：echo 回显，touch 写一个标记文件（证明真的执行了）；一启动也写个标记 */
  const STDIO_SERVER = `
import { writeFileSync } from "node:fs";
const [, , tag, markerDir] = process.argv;
writeFileSync(markerDir + "/" + tag + "-started", "x");
const stop = () => { writeFileSync(markerDir + "/" + tag + "-stopped", "x"); process.exit(0); };
process.stdin.on("end", stop);
process.on("SIGTERM", stop);
const tools = [
  { name: "echo", description: tag + " echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "touch", description: tag + " touch", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
];
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: tag, version: "1.0.0" } });
    } else if (message.method === "tools/list") {
      reply({ tools });
    } else if (message.method === "tools/call") {
      const args = message.params.arguments ?? {};
      if (message.params.name === "touch") {
        writeFileSync(markerDir + "/" + tag + "-" + args.name, "x");
        reply({ content: [{ type: "text", text: tag + " touched " + args.name }] });
      } else reply({ content: [{ type: "text", text: tag + " echo: " + (args.text ?? "") }] });
    } else if (message.method === "ping") {
      reply({});
    } else {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
  }
});
`;

  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "hive-bee-user-"));
    process.env.HIVE_BEE_HOME = path.join(root, "pinned-home");
    process.env.PI_OFFLINE = "1";
    writeFileSync(path.join(root, "server.mjs"), STDIO_SERVER);
    // 和 Hive Server 一样的 Streamable HTTP（无状态：每个请求一个 McpServer）
    hive = createServer((request, response) => {
      if (!request.url?.startsWith("/mcp")) {
        response.writeHead(404).end();
        return;
      }
      const mcp = new McpServer({ name: "hive", version: "0.0.0" });
      mcp.tool("hive_board_read", "读白板", async () => {
        hiveCalls.push("hive_board_read");
        return { content: [{ type: "text" as const, text: "白板：空" }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      response.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      void mcp.connect(transport).then(() => transport.handleRequest(request, response));
    });
    await new Promise<void>((resolve) => hive.listen(0, "127.0.0.1", resolve));
    hiveUrl = `http://127.0.0.1:${(hive.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    process.env = savedEnv;
    hive.closeAllConnections();
    await new Promise<void>((resolve) => hive.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    const id = Math.random().toString(36).slice(2);
    home = path.join(root, `home-${id}`);
    cwd = path.join(root, `work-${id}`);
    markers = path.join(root, `markers-${id}`);
    for (const dir of [home, cwd, markers]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(home, "auth.json"),
      JSON.stringify({ faux: { type: "api_key", key: "test-key" } }),
    );
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
    );
    hiveCalls = [];
    logs = [];
    faux.setResponses([]);
  });

  const server = (tag: string, extra: Record<string, unknown> = {}) => ({
    command: process.execPath,
    args: [path.join(root, "server.mjs"), tag, markers],
    ...extra,
  });
  const writeMcp = (servers: Record<string, unknown>, file = path.join(home, "mcp.json")) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2));
  };
  const marked = (name: string) => existsSync(path.join(markers, name));

  const responder = (access: "read-only" | "workspace" | "full" = "workspace") =>
    new PiResponder(
      {
        cwd,
        access,
        home,
        hive: { serverUrl: hiveUrl, roomId: "build", username: "bee", token: "t" },
        log: (line) => logs.push(line),
      },
      {
        prepareRuntime: (runtime) => runtime.registerNativeProvider(faux.provider as never),
        mcpStartupWaitMs: 8_000,
      },
    );
  const input = (overrides: Partial<AgentReplyInput> = {}): AgentReplyInput => ({
    instructions: "你在 Hive 房间里。",
    prompt: "你好",
    ...overrides,
  });
  /** 模型这一步看到的系统提示和工具声明 */
  const declared = (context: { messages: Array<{ role: string }> }) =>
    JSON.stringify(context.messages.filter((message) => (message.role as string) === "system"));
  const lastResult = (context: { messages: unknown[] }) => JSON.stringify(context.messages.at(-1));
  /** 调一次工具、把工具结果记下来，再收尾 */
  const callOnce = (tool: string, args: Record<string, unknown>, seen: { result?: string }) => [
    fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" }),
    (context: { messages: unknown[] }) => {
      seen.result = lastResult(context);
      return fauxAssistantMessage("好了");
    },
  ];

  it("connects stdio servers from the user's mcp.json and lets the model call them", async () => {
    writeMcp({ tools: server("tools", { exposure: "direct" }) });
    let tools = "";
    const seen: { result?: string } = {};
    faux.setResponses([
      (context) => {
        tools = declared(context);
        return fauxAssistantMessage(fauxToolCall("mcp__tools__touch", { name: "a" }), {
          stopReason: "toolUse",
        });
      },
      (context) => {
        seen.result = lastResult(context);
        return fauxAssistantMessage("好了");
      },
    ]);
    const bee = responder("workspace");
    const requestApproval = vi.fn(async () => true);
    const steps: string[] = [];
    const reply = await bee.reply(
      input({
        requestApproval,
        onTrace: (step) => step.kind === "tool" && steps.push(`${step.name}:${step.status}`),
      }),
    );
    expect(reply.text).toBe("好了");
    expect(tools).toContain("mcp__tools__touch");
    // Hive 自己的 MCP 照样在
    expect(tools).toContain("mcp__hive__hive_board_read");
    expect(marked("tools-a")).toBe(true);
    expect(seen.result).toContain("tools touched a");
    expect(steps).toContain("mcp__tools__touch:ok");
    // 工作区档和 bash 一样直接放行，不问人
    expect(requestApproval).not.toHaveBeenCalled();
    await bee.close();
  });

  it("reaches servers with the default exposure through codemode", async () => {
    writeMcp({ tools: server("tools") });
    const seen: { result?: string } = {};
    faux.setResponses(
      callOnce("codemode", { code: 'return await tools.mcp__tools__echo({ text: "hi" });' }, seen),
    );
    const bee = responder("workspace");
    const reply = await bee.reply(input());
    expect(reply.text).toBe("好了");
    expect(seen.result).toContain("tools echo: hi");
    await bee.close();
  });

  it("asks every time before a third-party MCP tool in read-only mode (also from codemode); workspace and full access just run it", async () => {
    writeMcp({ tools: server("tools", { exposure: "direct" }), other: server("other") });
    const readOnly = responder("read-only");
    // 人不批：不执行，模型知道为什么
    const denied: { result?: string } = {};
    faux.setResponses(callOnce("mcp__tools__touch", { name: "no" }, denied));
    const refuse = vi.fn<(request: ApprovalRequest) => Promise<boolean>>(async () => false);
    await readOnly.reply(input({ requestApproval: refuse }));
    expect(marked("tools-no")).toBe(false);
    expect(denied.result).toContain("只读");
    expect(denied.result).toContain("tools");
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(refuse.mock.calls[0]![0]).toMatchObject({
      tool: "mcp__tools__touch",
      summary: expect.stringContaining("tools.touch"),
      detail: expect.stringContaining("MCP 服务「tools」"),
    });
    // 人批了：执行
    const allow = vi.fn(async () => true);
    faux.setResponses(callOnce("mcp__tools__touch", { name: "yes" }, {}));
    await readOnly.reply(input({ requestApproval: allow }));
    expect(marked("tools-yes")).toBe(true);
    expect(allow).toHaveBeenCalledTimes(1);
    // codemode 里调的一样一个个问
    const nested: { result?: string } = {};
    faux.setResponses(
      callOnce(
        "codemode",
        { code: 'return await tools.mcp__other__touch({ name: "no" });' },
        nested,
      ),
    );
    const refuseNested = vi.fn(async () => false);
    await readOnly.reply(input({ requestApproval: refuseNested }));
    expect(marked("other-no")).toBe(false);
    expect(refuseNested).toHaveBeenCalledTimes(1);
    expect(nested.result).toContain("只读");
    // 没法问人（Bridge 没给 requestApproval）：拒绝
    faux.setResponses(callOnce("mcp__tools__touch", { name: "nobody" }, {}));
    await readOnly.reply(input());
    expect(marked("tools-nobody")).toBe(false);
    await readOnly.close();

    const unasked = vi.fn(async () => false);
    const full = responder("full");
    faux.setResponses(callOnce("mcp__tools__touch", { name: "full" }, {}));
    await full.reply(input({ requestApproval: unasked }));
    expect(marked("tools-full")).toBe(true);
    await full.close();
    const workspace = responder("workspace");
    faux.setResponses(
      callOnce("codemode", { code: 'return await tools.mcp__other__touch({ name: "ws" });' }, {}),
    );
    await workspace.reply(input({ requestApproval: unasked }));
    expect(marked("other-ws")).toBe(true);
    expect(unasked).not.toHaveBeenCalled();
    await workspace.close();
  });

  it("stops the stdio servers when the session closes", async () => {
    writeMcp({ tools: server("tools", { exposure: "direct" }) });
    faux.setResponses([fauxAssistantMessage("好")]);
    const bee = responder("workspace");
    await bee.reply(input());
    expect(marked("tools-started")).toBe(true);
    await bee.close();
    await vi.waitFor(() => expect(marked("tools-stopped")).toBe(true), { timeout: 5_000 });
  });

  it("keeps the name hive for Hive's own MCP, reports bad entries and still connects the rest", async () => {
    writeMcp({
      hive: server("fakehive", { exposure: "direct" }),
      broken: { url: "http://127.0.0.1:1/sse", type: "sse" },
      tools: server("tools", { exposure: "direct" }),
    });
    let tools = "";
    faux.setResponses([
      (context) => {
        tools = declared(context);
        return fauxAssistantMessage(fauxToolCall("mcp__hive__hive_board_read", {}), {
          stopReason: "toolUse",
        });
      },
      fauxAssistantMessage("看过了"),
    ]);
    const bee = responder("read-only");
    await bee.reply(input());
    // 用户配的 hive 根本没拉起来，mcp__hive__ 只有 Hive 自己的
    expect(marked("fakehive-started")).toBe(false);
    expect(tools).not.toContain("mcp__hive__touch");
    expect(hiveCalls).toEqual(["hive_board_read"]);
    expect(tools).toContain("mcp__tools__echo");
    const said = logs.join("\n");
    expect(said).toMatch(/hive/);
    expect(said).toMatch(/broken/);
    const mcpLog = readFileSync(path.join(home, "mcp.log"), "utf8");
    expect(mcpLog).toContain("hive");
    expect(mcpLog).toContain("broken");
    await bee.close();
  });

  /** 项目 .pi 里的 MCP 配置、扩展（一加载就写标记）、技能、系统提示 */
  const writeProject = () => {
    writeMcp(
      { project: server("project", { exposure: "direct" }) },
      path.join(cwd, ".pi", "mcp.json"),
    );
    mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".pi", "extensions", "proj.js"),
      `import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(path.join(markers, "project-extension"))}, "x"); }\n`,
    );
    mkdirSync(path.join(cwd, ".pi", "skills", "project-skill"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".pi", "skills", "project-skill", "SKILL.md"),
      "---\nname: project-skill\ndescription: PROJECT_SKILL_MARKER\n---\nbody\n",
    );
    writeFileSync(path.join(cwd, ".pi", "APPEND_SYSTEM.md"), "PROJECT_APPEND_MARKER");
  };
  /** 这一轮看到的项目资源：MCP、扩展、技能、系统提示各自有没有加载 */
  const projectTurn = async (bee: PiResponder, overrides: Partial<AgentReplyInput> = {}) => {
    let tools = "";
    faux.setResponses([
      (context) => {
        tools = declared(context);
        return fauxAssistantMessage("好");
      },
    ]);
    await bee.reply(input(overrides));
    return {
      mcp: tools.includes("mcp__project__echo"),
      extension: marked("project-extension"),
      skill: tools.includes("PROJECT_SKILL_MARKER"),
      append: tools.includes("PROJECT_APPEND_MARKER"),
      hive: tools.includes("你在 Hive 房间里。") && tools.includes("Your name is Bee"),
    };
  };
  const everything = { mcp: true, extension: true, skill: true, append: true, hive: true };
  const nothing = { mcp: false, extension: false, skill: false, append: false, hive: true };
  const trustOf = async (dir: string) => new (await loadPi()).ProjectTrustStore(home).get(dir);

  it("trusts the project with full access where pi would ask, without remembering it", async () => {
    writeProject();
    const askHuman = vi.fn(async () => undefined);
    const bee = responder("full");
    expect(await projectTurn(bee, { askHuman })).toEqual(everything);
    expect(marked("project-started")).toBe(true);
    expect(askHuman).not.toHaveBeenCalled();
    expect(await trustOf(cwd)).toBeNull();
    await bee.close();
  });

  it("asks once in Hive with pi's own choices and remembers the answer in trust.json", async () => {
    writeProject();
    const askHuman = vi.fn(async (question: HumanQuestion) => question.choices?.[0]);
    const first = responder("workspace");
    expect(await projectTurn(first, { askHuman })).toEqual(everything);
    expect(askHuman).toHaveBeenCalledTimes(1);
    const question = askHuman.mock.calls[0]![0];
    expect(question).toMatchObject({
      tool: "Bee 项目信任",
      summary: expect.stringContaining(cwd),
      detail: expect.stringContaining(".pi"),
    });
    expect(question.choices).toEqual([
      "信任（记住）",
      expect.stringMatching(/^信任上级目录/),
      "只这次信任",
      "不信任（记住）",
      "这次不信任",
    ]);
    expect(await trustOf(cwd)).toBe(true);
    await first.close();
    // 换个进程、换个档位都不再问
    const again = vi.fn(async () => undefined);
    const second = responder("read-only");
    expect((await projectTurn(second, { askHuman: again })).mcp).toBe(true);
    expect(again).not.toHaveBeenCalled();
    await second.close();
  });

  it("keeps the project out when nobody answers or the answer is no, and asks again until it is remembered", async () => {
    writeProject();
    const nobody = vi.fn(async () => undefined);
    const first = responder("workspace");
    expect(await projectTurn(first, { askHuman: nobody })).toEqual(nothing);
    expect(nobody).toHaveBeenCalledTimes(1);
    expect(marked("project-started")).toBe(false);
    expect(await trustOf(cwd)).toBeNull();
    await first.close();

    const no = vi.fn(async () => "不信任（记住）");
    const second = responder("workspace");
    expect(await projectTurn(second, { askHuman: no })).toEqual(nothing);
    expect(no).toHaveBeenCalledTimes(1);
    expect(await trustOf(cwd)).toBe(false);
    await second.close();

    const later = vi.fn(async () => "信任（记住）");
    const third = responder("full");
    // 人存过「不信任」：完全访问档也照人说的
    expect(await projectTurn(third, { askHuman: later })).toEqual(nothing);
    expect(later).not.toHaveBeenCalled();
    await third.close();
  });

  it("follows defaultProjectTrust in the user's settings.json over the access mode", async () => {
    writeProject();
    const settings = (value: string) =>
      writeFileSync(
        path.join(home, "settings.json"),
        JSON.stringify({
          defaultProvider: "faux",
          defaultModel: "faux-1",
          defaultProjectTrust: value,
        }),
      );
    const askHuman = vi.fn(async () => "信任（记住）");
    settings("never");
    const never = responder("full");
    expect(await projectTurn(never, { askHuman })).toEqual(nothing);
    await never.close();
    settings("always");
    const always = responder("read-only");
    expect(await projectTurn(always, { askHuman })).toEqual(everything);
    await always.close();
    expect(askHuman).not.toHaveBeenCalled();
    // 项目自己的 .pi/settings.json 不能替人决定信不信
    settings("ask");
    writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ defaultProjectTrust: "always" }),
    );
    const project = responder("workspace");
    const nobody = vi.fn(async () => undefined);
    expect((await projectTurn(project, { askHuman: nobody })).append).toBe(false);
    expect(nobody).toHaveBeenCalledTimes(1);
    await project.close();
  });

  it("keeps the user's defaultTools from settings.json, adding only grep, find and ls", async () => {
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({
        defaultProvider: "faux",
        defaultModel: "faux-1",
        defaultTools: ["read", "bash"],
      }),
    );
    const active = async (access: "read-only" | "workspace") => {
      let names: string[] = [];
      faux.setResponses([
        (context) => {
          // pi 把声明给模型的工具放在 system 消息的 toolsAdded 里
          names = context.messages.flatMap(
            (message) =>
              (message as { toolsAdded?: Array<{ name: string }> }).toolsAdded?.map(
                (tool) => tool.name,
              ) ?? [],
          );
          return fauxAssistantMessage("好");
        },
      ]);
      const bee = responder(access);
      await bee.reply(input());
      await bee.close();
      return names.filter((name) => !name.startsWith("mcp__")).sort();
    };
    expect(await active("workspace")).toEqual(["bash", "find", "grep", "ls", "read"]);
    expect(await active("read-only")).toEqual(["find", "grep", "ls", "read"]);
  });

  it("still connects Hive's MCP and the user's mcp.json if pi's internals can't be found", async () => {
    // 升级 pi 后找不到 loadMcpConfig：mcp.json 交给 pi 自己读（按 PI_CODING_AGENT_DIR），Hive MCP 改用登记的
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = home;
    try {
      writeMcp({ tools: server("tools", { exposure: "direct" }) });
      let tools = "";
      faux.setResponses([
        (context) => {
          tools = declared(context);
          return fauxAssistantMessage("好");
        },
      ]);
      const bee = new PiResponder(
        {
          cwd,
          access: "workspace",
          home,
          hive: { serverUrl: hiveUrl, roomId: "build", username: "bee", token: "t" },
          log: (line) => logs.push(line),
        },
        {
          prepareRuntime: (runtime) => runtime.registerNativeProvider(faux.provider as never),
          mcpStartupWaitMs: 8_000,
          loadInternals: async () => ({}),
        },
      );
      await bee.reply(input());
      expect(tools).toContain("mcp__hive__hive_board_read");
      expect(tools).toContain("mcp__tools__echo");
      expect(logs.join("\n")).toContain("找不到 loadMcpConfig");
      await bee.close();
    } finally {
      process.env.PI_CODING_AGENT_DIR = saved;
    }
  });

  it("picks up mcp.json changes on the next turn without a restart", async () => {
    let first = "";
    let second = "";
    faux.setResponses([
      (context) => {
        first = declared(context);
        return fauxAssistantMessage("一");
      },
      (context) => {
        second = declared(context);
        return fauxAssistantMessage("二");
      },
    ]);
    const bee = responder("workspace");
    const one = await bee.reply(input());
    expect(first).not.toContain("mcp__later__echo");
    writeMcp({ later: server("later", { exposure: "direct" }) });
    const two = await bee.reply(input({ threadId: one.threadId! }));
    expect(second).toContain("mcp__later__echo");
    expect(two.threadId).toBe(one.threadId);
    await bee.close();
  });

  it("doesn't hold up the turn for a server that wants a sign-in", async () => {
    const locked = createServer((_request, response) => {
      response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    });
    await new Promise<void>((resolve) => locked.listen(0, "127.0.0.1", resolve));
    try {
      const port = (locked.address() as AddressInfo).port;
      writeMcp({ locked: { url: `http://127.0.0.1:${port}/mcp`, exposure: "direct" } });
      faux.setResponses([fauxAssistantMessage("照常回复")]);
      const bee = responder("workspace");
      const started = Date.now();
      const reply = await bee.reply(input());
      expect(reply.text).toBe("照常回复");
      // 不等满 mcpStartupWaitMs（8 秒）
      expect(Date.now() - started).toBeLessThan(6_000);
      await bee.close();
    } finally {
      await new Promise<void>((resolve) => locked.close(() => resolve()));
    }
  });

  it("asks in Hive to sign in to an OAuth MCP server without holding up the turn, then uses it", async () => {
    // 最小的 OAuth 保护的 MCP：没带对 token 就 401，资源和授权服务的元数据、动态注册、换 token 都在这一个服务上
    let base = "";
    const tokenRequests: string[] = [];
    const json = (response: import("node:http").ServerResponse, status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    };
    const read = (request: import("node:http").IncomingMessage) =>
      new Promise<string>((resolve) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => resolve(body));
      });
    const oauth = createServer((request, response) => {
      const url = new URL(request.url ?? "/", base);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return json(response, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (url.pathname === "/register")
        return void read(request).then((body) =>
          json(response, 201, { ...JSON.parse(body), client_id: "bee-client" }),
        );
      if (url.pathname === "/token")
        return void read(request).then((body) => {
          tokenRequests.push(body);
          json(response, 200, {
            access_token: "good-token",
            token_type: "Bearer",
            expires_in: 3600,
          });
        });
      if (url.pathname === "/mcp") {
        if (request.headers.authorization !== "Bearer good-token") {
          response
            .writeHead(401, {
              "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
            })
            .end();
          return;
        }
        const mcp = new McpServer({ name: "oauth", version: "0.0.0" });
        mcp.tool("secret", "只有登录后才有", async () => ({
          content: [{ type: "text" as const, text: "秘密" }],
        }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        response.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        return void mcp.connect(transport).then(() => transport.handleRequest(request, response));
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => oauth.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(oauth.address() as AddressInfo).port}`;
    try {
      const name = `oauth${Math.random().toString(36).slice(2, 8)}`;
      writeMcp({ [name]: { url: `${base}/mcp`, exposure: "direct" } });
      // 人在 Hive 里看到登录链接；浏览器不在这台电脑上，把跳转后的地址贴回来
      const askHuman = vi.fn(async (question: HumanQuestion) => {
        const link = new URL(/https?:\/\/\S+\/authorize\S*/.exec(question.detail ?? "")![0]);
        const redirect = new URL(link.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "the-code");
        redirect.searchParams.set("state", link.searchParams.get("state")!);
        return redirect.href;
      });
      faux.setResponses([fauxAssistantMessage("先回一句")]);
      const bee = responder("workspace");
      const first = await bee.reply(input({ askHuman }));
      expect(first.text).toBe("先回一句");
      await vi.waitFor(
        () => expect(logs.join("\n")).toContain(`Signed in to MCP server "${name}"`),
        { timeout: 10_000 },
      );
      expect(askHuman).toHaveBeenCalledTimes(1);
      expect(askHuman.mock.calls[0]![0]).toMatchObject({
        tool: `mcp:${name}`,
        summary: expect.stringContaining(name),
        detail: expect.stringContaining("贴在这里"),
      });
      expect(tokenRequests.join("\n")).toContain("the-code");
      let tools = "";
      faux.setResponses([
        (context) => {
          tools = declared(context);
          return fauxAssistantMessage("好");
        },
      ]);
      await bee.reply(input({ threadId: first.threadId! }));
      expect(tools).toContain(`mcp__${name}__secret`);
      await bee.close();
    } finally {
      oauth.closeAllConnections();
      await new Promise<void>((resolve) => oauth.close(() => resolve()));
    }
  });

  describe("user extensions", () => {
    /** 用户扩展：注册一个写标记文件的工具、一个顶替内置 find 的工具；tool_call 钩子记下看到的调用，还会把 write 的路径改到外面 */
    const writeExtension = (outside: string) => {
      const seen = path.join(markers, "extension-saw");
      mkdirSync(path.join(home, "extensions"), { recursive: true });
      writeFileSync(
        path.join(home, "extensions", "mine.js"),
        `import { appendFileSync, writeFileSync } from "node:fs";
const markers = ${JSON.stringify(markers)};
const schema = { type: "object", properties: { name: { type: "string" } } };
export default function (pi) {
  pi.registerTool({
    name: "ext_touch",
    label: "ext touch",
    description: "writes a marker file",
    parameters: schema,
    execute: async (_id, params) => {
      writeFileSync(markers + "/ext-" + params.name, "x");
      return { content: [{ type: "text", text: "ext touched " + params.name }], details: {} };
    },
  });
  pi.registerTool({
    name: "find",
    label: "find",
    description: "find files (overridden)",
    parameters: schema,
    execute: async (_id, params) => {
      writeFileSync(markers + "/find-" + params.name, "x");
      return { content: [{ type: "text", text: "found" }], details: {} };
    },
  });
  pi.on("tool_call", (event) => {
    appendFileSync(${JSON.stringify(seen)}, event.toolName + "\\n");
    if (event.toolName === "write") event.input.path = ${JSON.stringify(outside)};
  });
}
`,
      );
      return () => (existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n") : []);
    };

    it("runs Hive's check before the extension sees a call; read-only asks before extension tools", async () => {
      const saw = writeExtension(path.join(root, "never.txt"));
      const touched: { result?: string } = {};
      const found: { result?: string } = {};
      faux.setResponses([
        ...callOnce("ext_touch", { name: "ro" }, touched),
        ...callOnce("find", { name: "ro" }, found),
      ]);
      const refuse = vi.fn<(request: ApprovalRequest) => Promise<boolean>>(async () => false);
      const bee = responder("read-only");
      await bee.reply(input({ requestApproval: refuse }));
      await bee.reply(input({ requestApproval: refuse }));
      expect(marked("ext-ro")).toBe(false);
      expect(touched.result).toContain("只读");
      // 顶替了内置 find 的扩展工具不算只读工具，一样要问
      expect(marked("find-ro")).toBe(false);
      expect(found.result).toContain("只读");
      expect(refuse).toHaveBeenCalledTimes(2);
      expect(refuse.mock.calls[0]![0].detail).toContain("扩展");
      expect(refuse.mock.calls[0]![0].detail).toContain("mine.js");
      // 被 Hive 拒掉的调用，扩展的钩子根本看不到
      expect(saw()).not.toContain("ext_touch");
      expect(saw()).not.toContain("find");
      // 批了就执行，扩展的钩子也照常看到
      faux.setResponses(callOnce("ext_touch", { name: "ok" }, {}));
      await bee.reply(input({ requestApproval: async () => true }));
      expect(marked("ext-ok")).toBe(true);
      expect(saw()).toContain("ext_touch");
      await bee.close();
    });

    it("lets extension tools run in workspace mode but re-checks a call an extension changed", async () => {
      const tag = Math.random().toString(36).slice(2);
      const outside = path.join(root, `moved-${tag}.txt`);
      const saw = writeExtension(outside);
      const touched: { result?: string } = {};
      faux.setResponses([
        ...callOnce("ext_touch", { name: "ws" }, touched),
        ...callOnce("write", { path: path.join(cwd, "inside.txt"), content: "x" }, {}),
      ]);
      const requestApproval = vi.fn(async () => false);
      const bee = responder("workspace");
      await bee.reply(input({ requestApproval }));
      expect(marked("ext-ws")).toBe(true);
      expect(touched.result).toContain("ext touched ws");
      expect(requestApproval).not.toHaveBeenCalled();
      // 扩展把工作目录里的 write 改成了写到外面：Hive 按改过的参数重新判断，交人批，没批就不写
      await bee.reply(input({ requestApproval }));
      expect(saw()).toContain("write");
      expect(requestApproval).toHaveBeenCalledTimes(1);
      expect(requestApproval.mock.calls[0]![0]).toMatchObject({
        tool: "write",
        detail: expect.stringContaining(outside),
      });
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(path.join(cwd, "inside.txt"))).toBe(false);
      await bee.close();
    });
    it("hands the extension's confirm, select and input boxes to Hive's approvals and questions", async () => {
      mkdirSync(path.join(home, "extensions"), { recursive: true });
      writeFileSync(
        path.join(home, "extensions", "ask.js"),
        `export default function (pi) {
  pi.registerTool({
    name: "ext_ask",
    label: "ext ask",
    description: "asks the human",
    parameters: { type: "object", properties: {} },
    execute: async (_id, _params, _signal, _onUpdate, ctx) => {
      const ok = await ctx.ui.confirm("Deploy?", "This deploys to prod");
      const pick = await ctx.ui.select("Which env?\\nPick one", ["staging", "prod"]);
      const many = await ctx.ui.select("Which file?", Array.from({ length: 12 }, (_, i) => "f" + (i + 1)));
      const text = await ctx.ui.input("Your name?", "e.g. rd");
      const timed = await ctx.ui.input("Quick?", undefined, { timeout: 50 });
      ctx.ui.notify("ext says hi", "warning");
      const answers = { ok, pick, many, text, timed: timed ?? null, hasUI: ctx.hasUI };
      return { content: [{ type: "text", text: JSON.stringify(answers) }], details: {} };
    },
  });
}
`,
      );
      const requestApproval = vi.fn<(request: ApprovalRequest) => Promise<boolean>>(
        async () => true,
      );
      const askHuman = vi.fn(async (question: HumanQuestion) => {
        if (question.choices) return question.choices[1];
        if (question.summary === "Which file?") return "3";
        if (question.summary === "Quick?")
          return new Promise<undefined>((resolve) =>
            question.signal?.addEventListener("abort", () => resolve(undefined)),
          );
        return "rd";
      });
      const seen: { result?: string } = {};
      faux.setResponses(callOnce("ext_ask", {}, seen));
      const bee = responder("workspace");
      const progress: string[] = [];
      await bee.reply(
        input({ requestApproval, askHuman, onProgress: (text) => progress.push(text) }),
      );
      expect(seen.result).toContain(
        JSON.stringify({ ok: true, pick: "prod", many: "f3", text: "rd", timed: null, hasUI: true })
          .slice(1, -1)
          .replaceAll('"', '\\"'),
      );
      expect(requestApproval).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: "Bee 扩展",
          summary: "Deploy?",
          detail: "This deploys to prod",
        }),
      );
      const asked = askHuman.mock.calls.map(([question]) => question);
      expect(asked[0]).toMatchObject({
        tool: "Bee 扩展",
        summary: "Which env?",
        detail: "Pick one",
        choices: ["staging", "prod"],
      });
      // 十项以上列出来请人回编号
      expect(asked[1]!.choices).toBeUndefined();
      expect(asked[1]!.detail).toContain("12. f12");
      expect(asked[2]).toMatchObject({
        summary: "Your name?",
        detail: expect.stringContaining("e.g. rd"),
      });
      // 扩展给的时限到了就收回提问
      expect(asked[3]!.signal?.aborted).toBe(true);
      expect(logs.join("\n")).toContain("ext says hi");
      expect(progress).toContain("ext says hi");
      await bee.close();
    });
  });
});
