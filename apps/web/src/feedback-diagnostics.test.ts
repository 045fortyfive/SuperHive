import { describe, expect, it } from "vitest";
import type { FeedbackFailure, Invocation, LocalAgent, Participant } from "@superhive/protocol";
import {
  agentDiagnostics,
  agentFacts,
  buildFeedbackReport,
  composeDiagnostics,
  failuresDiagnostics,
  feedbackTime,
  firstLine,
  invocationDiagnostics,
  logDiagnostics,
  redactFeedback,
  targetPrefill,
} from "./feedback";
import { explainFailure, invocationFailureHelp } from "./failure-help";

const OPENCODE_ERROR =
  "连续失败 3 次：OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd in command opencode acp";

function invocation(patch: Partial<Invocation> = {}): Invocation {
  return {
    id: "6f1d2c1e-6b44-4f0e-9b7d-0f6a3a2b1c00",
    roomId: "private-room",
    messageId: "0b0b7a8e-2a1e-4c55-8f7b-1f4a7a0d7e01",
    agentId: "2c9e8e3a-0e9f-4b0b-9c39-3f0f0b8d4a02",
    agentName: "rd-opencode",
    requesterName: "alice",
    requesterType: "human",
    status: "failed",
    detail: OPENCODE_ERROR,
    attempts: 3,
    createdAt: "2026-12-01T17:30:00.000Z",
    updatedAt: "2026-12-01T17:32:01.000Z",
    finishedAt: "2026-12-01T17:32:01.000Z",
    ...patch,
  };
}

const participant = (patch: Partial<Participant> = {}): Participant => ({
  id: "2c9e8e3a-0e9f-4b0b-9c39-3f0f0b8d4a02",
  roomId: "private-room",
  username: "rd-opencode",
  type: "agent",
  status: "online",
  provider: "opencode",
  joinedAt: "2026-12-01T10:00:00.000Z",
  lastSeenAt: "2026-12-01T17:00:00.000Z",
  version: { package: "0.6.0", commit: "277e2c5aa1" },
  outdated: true,
  ...patch,
});

const opencode = {
  tool: "opencode" as const,
  name: "OpenCode",
  status: "ok" as const,
  version: "1.0.3",
  latest: "1.19.6",
  updateAvailable: true,
  installations: [
    {
      path: "/Users/alice/.nvm/versions/node/v22.11.0/bin/opencode",
      realPath: "/Users/alice/.nvm/x",
      version: "1.0.3",
      runnable: true,
      source: "nvm" as const,
      pathDefault: true,
    },
  ],
};

describe("feedback redaction covers every key shape", () => {
  it.each([
    "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
    "sk-proj-abcdefghijklmnop",
    "sk_live_abcdefghijklmnop",
    "Bearer abcdef.ghijk-lmnop",
    "ghp_abcdefghijklmnopqrstuv",
    "github_pat_11ABCDEFG_abcdefghijk",
    "glpat-abcdefghijklmnopqrst",
    "xoxb-1234567890-abcdefghij",
    "AKIAABCDEFGHIJKLMNOP",
    "AIzaSyAbcdefghijklmnopqrstuvwxyz012345",
    "hf_abcdefghijklmnopqrstuv",
    "npm_abcdefghijklmnopqrstuvwxyz0123",
    "hvi_inviteabcdef",
    "hvs_sessionabcdef",
    "hod_deviceabcdef",
    "hop_pairabcdef",
    "hoi_loginticketabcdef.signature",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    "Zk3QmX9vLp2RtY7wNc4HbJ8sDf6GaK1e",
  ])("removes %s", (secret) => {
    const result = redactFeedback(`before ${secret} after`);
    expect(result).not.toContain(secret);
    expect(result).toMatch(/^before .* after$/);
  });

  it("removes key=value pairs, env vars, tickets in scheme-less links and e-mails", () => {
    const text = [
      "ANTHROPIC_API_KEY=sk-live-secret-value",
      "OPENAI_ACCESS_KEY: my-private-key",
      "private_key='-----BEGIN'",
      "localhost:8787/?login=hoi_abc.def&room=x",
      "127.0.0.1:8787/#/r?setup=setup-secret&ticket=ticket-secret",
      "alice@example.cn",
    ].join("\n");
    const result = redactFeedback(text);
    for (const secret of [
      "sk-live-secret-value",
      "my-private-key",
      "BEGIN",
      "hoi_abc",
      "setup-secret",
      "ticket-secret",
      "alice@",
    ])
      expect(result).not.toContain(secret);
    expect(result).toContain("login=[redacted]");
  });

  it("keeps what maintainers need: public service hosts, commits, UUIDs, times and versions", () => {
    const result = redactFeedback(
      [
        "getaddrinfo ENOTFOUND api.anthropic.com",
        "https://api.anthropic.com/v1/messages?key=secret",
        "https://gateway.mycorp.cn/v1?token=secret",
        "Commit: d1e0499a0123456789abcdef0123456789abcdef",
        "6f1d2c1e-6b44-4f0e-9b7d-0f6a3a2b1c00",
        "2026-12-01 17:32:01 UTC",
        "superhive@0.6.0 node v22.11.0",
      ].join("\n"),
    );
    expect(result).toContain("ENOTFOUND api.anthropic.com");
    expect(result).toContain("https://api.anthropic.com\n");
    expect(result).not.toContain("secret");
    expect(result).not.toContain("mycorp");
    expect(result).toContain("d1e0499a0123456789abcdef0123456789abcdef");
    expect(result).toContain("6f1d2c1e-6b44-4f0e-9b7d-0f6a3a2b1c00");
    expect(result).toContain("17:32:01");
    expect(result).toContain("superhive@0.6.0 node v22.11.0");
  });
});

describe("prefill from where the problem happened", () => {
  const facts = agentFacts({
    name: "RD-OpenCode",
    participants: [participant()],
    localAgents: [{ name: "rd-opencode", provider: "opencode", model: null } as LocalAgent],
    localMode: "local",
    runtimes: [opencode],
    server: "0.6.1",
  });

  it("collects the Agent's provider, CLI path and version, Bridge version and where it runs", () => {
    expect(facts).toMatchObject({
      name: "rd-opencode",
      provider: "opencode",
      providerLabel: "OpenCode",
      location: "local",
      outdated: true,
    });
    const text = agentDiagnostics(facts);
    expect(text).toContain("Agent: rd-opencode");
    expect(text).toContain("运行时: OpenCode");
    expect(text).toContain("本机 Agent");
    expect(text).toContain(
      "CLI: OpenCode: 1.0.3 · 正常 · ~/.nvm/versions/node/v22.11.0/bin/opencode · 可升级到 1.19.6",
    );
    expect(text).toContain("Bridge: superhive 0.6.0 · 277e2c5 · 旧版，重启后才用上新代码");
    expect(text).toContain("Server: superhive 0.6.1");
    expect(text).not.toContain("alice");
  });

  it("tells local, remote, guest and unknown Agents apart", () => {
    const base = { participants: [participant()], runtimes: [opencode], localAgents: [] };
    expect(agentFacts({ ...base, name: "rd-opencode", localMode: "local" }).location).toBe(
      "remote",
    );
    expect(agentFacts({ ...base, name: "rd-opencode", localMode: undefined }).location).toBe(
      "unknown",
    );
    expect(
      agentFacts({
        ...base,
        participants: [participant({ access: { kind: "guest", sessionId: "s", expiresAt: null } })],
        name: "rd-opencode",
        localMode: "local",
      }).location,
    ).toBe("guest");
    // 不在这台电脑上的 Agent 不拿本机的 CLI 版本冒充
    expect(
      agentDiagnostics(agentFacts({ ...base, name: "rd-opencode", localMode: "local" })),
    ).toContain("CLI: 未知（不在这台电脑上）");
  });

  it("prefills the title, description and the invocation block with the error and a plain sentence", () => {
    const target = { kind: "invocation" as const, invocation: invocation() };
    const help = invocationFailureHelp(target.invocation, "opencode");
    expect(help?.kind).toBe("cli_flag");
    expect(targetPrefill(target, facts, help)).toEqual({
      title: "OpenCode: CLI 版本对不上",
      description:
        "@rd-opencode 的调用失败：连续失败 3 次：OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd in command opencode acp",
    });
    const block = invocationDiagnostics(target.invocation, help);
    expect(block).toContain("状态: 失败 · 第 3 次执行");
    expect(block).toContain("时间: 2026-12-01 17:32 UTC");
    expect(block).toContain("说明: OpenCode 不认识 SuperHive 传给它的参数");
    expect(block).toContain(`报错: ${OPENCODE_ERROR}`);
    expect(block).not.toContain("private-room");
  });

  it("prefills from an Agent card with its last crash, or leaves the description blank", () => {
    const target = { kind: "agent" as const, agentName: "rd-opencode" };
    expect(targetPrefill(target, facts, undefined, "spawn opencode ENOENT")).toEqual({
      title: "OpenCode: Agent 进程退出",
      description: "@rd-opencode 的进程退出了：spawn opencode ENOENT",
    });
    expect(targetPrefill(target, facts, undefined, null)).toEqual({
      title: "OpenCode: ",
      description: "",
    });
  });

  it("attaches the last 40 log lines, redacted, room names removed and seq numbers kept", () => {
    const lines = [
      ...Array.from({ length: 50 }, (_, index) => `line ${index}`),
      "[hive] 已加入 #private-room，公共消息最新 seq=9053",
      "[hive] 处理 @mention 失败：#9053 token=abc /Users/alice/project",
    ];
    const text = logDiagnostics(lines);
    expect(text.split("\n")).toHaveLength(40);
    expect(text).not.toContain("line 11");
    expect(text).toContain("#[room]");
    expect(text).toContain("#9053");
    expect(text).not.toMatch(/private-room|abc|alice/);
  });
});

describe("recent failures summary", () => {
  const failure = (patch: Partial<FeedbackFailure> = {}): FeedbackFailure => ({
    at: "2026-12-01T17:32:01.000Z",
    agentName: "rd-opencode",
    provider: "opencode",
    status: "failed",
    attempts: 3,
    detail: `${OPENCODE_ERROR}\nERROR second line token=abc`,
    ...patch,
  });

  it("lists time, Agent, runtime with version, status and only the first error line", () => {
    const text = failuresDiagnostics(
      [failure(), failure({ agentName: "remote", provider: "claude", attempts: 1, detail: "" })],
      (item) => (item.agentName === "rd-opencode" ? "1.0.3" : undefined),
    );
    expect(text.split("\n")).toEqual([
      `- 2026-12-01 17:32 UTC · rd-opencode · OpenCode 1.0.3 · 失败 · 第 3 次执行 · ${OPENCODE_ERROR}`,
      "- 2026-12-01 17:32 UTC · remote · Claude Code · 失败 · （没有报错原文）",
    ]);
    expect(text).not.toContain("second line");
    expect(failuresDiagnostics([], () => undefined)).toBe("最近没有失败的调用");
  });

  it("clips long first lines and formats unknown times", () => {
    expect(firstLine(`\n  ${"x".repeat(300)}\nnext`)).toHaveLength(200);
    expect(feedbackTime(undefined)).toBe("未知");
  });
});

describe("diagnostics body", () => {
  it("gives each checked block a heading, fences logs and survives the final redaction", () => {
    const diagnostics = composeDiagnostics([
      { id: "invocation", title: "这次调用", text: "报错: boom" },
      { id: "logs", title: "Agent 日志", text: "a ```\nb", code: true },
      { id: "failures", title: "最近失败的调用", text: "" },
    ]);
    expect(diagnostics).toBe(
      "#### 这次调用\n\n报错: boom\n\n#### Agent 日志\n\n```text\na ˋˋˋ\nb\n```",
    );
    const report = buildFeedbackReport(
      { type: "bug", title: "t", description: "d", steps: "", expected: "", actual: "" },
      diagnostics,
    );
    expect(report.fields.diagnostics).toBe(diagnostics);
  });
});

describe("common errors in plain words", () => {
  it.each([
    ["ERROR Unrecognized flag: --cwd in command opencode acp", "cli_flag", ["upgrade_cli", "logs"]],
    ["error: unknown option '--fancy'", "cli_flag", ["upgrade_cli", "logs"]],
    ["找不到 OpenCode 命令 “opencode”。请先安装 CLI", "not_installed", ["install_cli", "logs"]],
    ["spawn opencode ENOENT", "not_installed", ["install_cli", "logs"]],
    ["zsh: command not found: opencode", "not_installed", ["install_cli", "logs"]],
    [
      "'opencode' is not recognized as an internal or external command",
      "not_installed",
      ["install_cli", "logs"],
    ],
    ["Error: EACCES: permission denied, open '/etc/x'", "permission", ["logs"]],
    ["opencode requires Node.js >= 20", "node_version", ["logs"]],
    ["getaddrinfo ENOTFOUND api.anthropic.com", "dns", ["proxy"]],
    ["connect ECONNREFUSED 127.0.0.1:443", "network", ["proxy"]],
    ["Invalid API key · Please run /login", "auth", ["runtime_settings", "logs"]],
    ["You exceeded your current quota", "quota", ["retry_model"]],
    ["Your credit balance is too low", "billing", ["retry_model"]],
    ["429 Too Many Requests: rate limit", "rate_limited", []],
    ["model gpt-9 does not exist", "model_unavailable", ["retry_model"]],
    ["prompt is too long: 250000 tokens", "context_overflow", ["retry_model"]],
  ])("%s → %s", (text, kind, actions) => {
    const help = explainFailure({ text, provider: "opencode" });
    expect(help?.kind).toBe(kind);
    expect(help?.actions).toEqual(actions);
    expect(help?.text).toBeTruthy();
    expect(help?.fix).toBeTruthy();
  });

  it("trusts the Bridge's failure kind, and DNS wording when the text says so", () => {
    expect(explainFailure({ text: "fetch failed", failure: "auth" })?.kind).toBe("auth");
    expect(explainFailure({ text: "getaddrinfo ENOTFOUND x", failure: "network" })?.kind).toBe(
      "dns",
    );
    expect(explainFailure({ text: "socket hang up", failure: "network" })?.kind).toBe("network");
    expect(explainFailure({ text: "boom", failure: "overloaded" })?.kind).toBe("overloaded");
    expect(explainFailure({ text: "boom", failure: "session_invalid" })).toBeUndefined();
  });

  it("names the CLI, and drops CLI buttons for runtimes without one", () => {
    expect(explainFailure({ text: "unknown option", provider: "claude" })?.text).toContain(
      "Claude Code 不认识",
    );
    expect(explainFailure({ text: "unknown option", provider: "echo" })?.actions).toEqual(["logs"]);
  });

  it("does not translate what it cannot recognise, or a missing file that is not a missing CLI", () => {
    expect(explainFailure({ text: "something odd happened" })).toBeUndefined();
    expect(
      explainFailure({ text: "ENOENT: no such file or directory, open '/tmp/x.json'" }),
    ).toBeUndefined();
  });

  it("only explains failed, unknown-result and retrying invocations", () => {
    expect(invocationFailureHelp(invocation(), "opencode")?.kind).toBe("cli_flag");
    expect(invocationFailureHelp(invocation({ status: "completed" }), "opencode")).toBeUndefined();
    expect(
      invocationFailureHelp(
        invocation({
          status: "running",
          detail: "OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd",
          progress: "第 1 次尝试失败，稍后自动重试",
          finishedAt: undefined,
        }),
        "opencode",
      )?.kind,
    ).toBe("cli_flag");
    expect(
      invocationFailureHelp(
        invocation({ status: "running", detail: "unknown option", progress: "执行命令" }),
        "opencode",
      ),
    ).toBeUndefined();
  });
});
