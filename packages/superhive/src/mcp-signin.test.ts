import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { PI_VERSION } from "./pi-runtime.js";
import {
  beeSignIn,
  checkSignIn,
  type SignInRunner,
  parseClaudeGet,
  parseCodexList,
  parseOpencodeList,
  stripAnsi,
} from "./mcp-signin.js";

/** 下面的输出都是 2026-12-02 在临时 HOME 里照抄的真实输出（Claude Code 2.1.332、Codex 0.173.0、opencode 1.19.6） */
const CLAUDE_NEEDS_AUTH = `notion:
  Scope: User config (available in all your projects)
  Status: ! Needs authentication
  Type: http
  URL: https://mcp.notion.com/mcp

To remove this server, run: claude mcp remove notion -s user
`;

const CODEX_LIST = JSON.stringify([
  {
    name: "deepwiki",
    enabled: true,
    transport: { type: "streamable_http", url: "https://mcp.deepwiki.com/mcp" },
    auth_status: "unsupported",
  },
  {
    name: "notion",
    enabled: true,
    transport: { type: "streamable_http", url: "https://mcp.notion.com/mcp" },
    auth_status: "not_logged_in",
  },
]);

const OPENCODE_LIST = [
  "\u001b[0m",
  "┌  MCP Servers",
  "│",
  "●  ⚠ notion \u001b[90mneeds authentication",
  "│      \u001b[90mhttps://mcp.notion.com/mcp",
  "│",
  "●  ✓ deepwiki \u001b[90mconnected",
  "│      \u001b[90mhttps://mcp.deepwiki.com/mcp",
  "│",
  "└  2 server(s)",
].join("\n");

describe("reading a CLI's own sign-in state", () => {
  it("reads Claude Code's Status line", () => {
    expect(parseClaudeGet(CLAUDE_NEEDS_AUTH)).toEqual({ state: "needed" });
    expect(
      parseClaudeGet(CLAUDE_NEEDS_AUTH.replace("! Needs authentication", "✔ Connected")),
    ).toEqual({ state: "ok" });
    expect(
      parseClaudeGet(CLAUDE_NEEDS_AUTH.replace("! Needs authentication", "✗ Failed to connect")),
    ).toEqual({ state: "failed", reason: "Failed to connect" });
    expect(parseClaudeGet('No MCP server found with name: "notion".')).toMatchObject({
      state: "failed",
    });
  });

  it("reads Codex's auth_status", () => {
    expect(parseCodexList(CODEX_LIST, "notion")).toEqual({ state: "needed" });
    expect(parseCodexList(CODEX_LIST.replace("not_logged_in", "o_auth"), "notion")).toEqual({
      state: "ok",
    });
    expect(parseCodexList(CODEX_LIST, "deepwiki")).toMatchObject({ state: "failed" });
    expect(parseCodexList(CODEX_LIST, "missing")).toMatchObject({ state: "failed" });
    expect(parseCodexList("not json", "notion")).toMatchObject({ state: "failed" });
  });

  it("reads opencode's list through its colors", () => {
    expect(stripAnsi("\u001b[90mconnected\u001b[0m")).toBe("connected");
    expect(parseOpencodeList(OPENCODE_LIST, "notion")).toEqual({ state: "needed" });
    expect(parseOpencodeList(OPENCODE_LIST, "deepwiki")).toEqual({ state: "ok" });
    expect(parseOpencodeList(OPENCODE_LIST, "notio")).toMatchObject({ state: "failed" });
    expect(
      parseOpencodeList(
        OPENCODE_LIST.replace("needs authentication", "needs client registration"),
        "notion",
      ),
    ).toMatchObject({ state: "failed" });
    expect(
      parseOpencodeList(OPENCODE_LIST.replace("needs authentication", "disabled"), "notion"),
    ).toMatchObject({ state: "unknown" });
  });

  it("runs each CLI's read-only command and never one that signs in", async () => {
    const run = vi.fn<SignInRunner>(async (command) => {
      if (command === "claude") return { stdout: CLAUDE_NEEDS_AUTH, stderr: "" };
      if (command === "codex") return { stdout: CODEX_LIST, stderr: "" };
      return { stdout: OPENCODE_LIST, stderr: "" };
    });
    expect(await checkSignIn("claude", "notion", { run })).toEqual({ state: "needed" });
    expect(await checkSignIn("codex", "notion", { run })).toEqual({ state: "needed" });
    expect(await checkSignIn("opencode", "deepwiki", { run })).toEqual({ state: "ok" });
    expect(run.mock.calls).toEqual([
      ["claude", ["mcp", "get", "notion"]],
      ["codex", ["mcp", "list", "--json"]],
      ["opencode", ["mcp", "list"]],
    ]);
    // omp、Copilot 问不了；名字以 - 开头会被当成选项：都不跑命令
    expect(await checkSignIn("omp", "notion", { run })).toEqual({ state: "unknown" });
    expect(await checkSignIn("copilot", "notion", { run })).toEqual({ state: "unknown" });
    expect(await checkSignIn("claude", "-x", { run })).toMatchObject({ state: "failed" });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("turns a missing CLI or a timeout into a reason, not a crash", async () => {
    const missing = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    expect(
      await checkSignIn("codex", "notion", {
        run: async () => {
          throw missing;
        },
      }),
    ).toEqual({ state: "failed", reason: "没找到 codex 命令" });
    const killed = Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" });
    expect(
      await checkSignIn("claude", "notion", {
        run: async () => {
          throw killed;
        },
      }),
    ).toMatchObject({ state: "failed", reason: expect.stringContaining("没查完") });
  });
});

describe("Bee's sign-in state", () => {
  it("reads the tokens pi itself stored in mcp-auth.json, by name and URL, without running anything", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bee-signin-"));
    try {
      writeFileSync(
        path.join(dir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "team-notion": { url: "https://mcp.notion.com/mcp" },
            linear: { url: "https://mcp.linear.app/mcp" },
            keyed: { url: "https://x.example.com/mcp", headers: { authorization: "Bearer ${X}" } },
            local: { command: "npx" },
          },
        }),
      );
      // 用开发依赖里 pi 自己的凭据存储写（和随包的 bundle 是同一个版本）：pi 换了存法这里会挂
      const piDir = path.join(
        import.meta.dirname,
        "..",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
      );
      const pkg = JSON.parse(readFileSync(path.join(piDir, "package.json"), "utf8")) as {
        version: string;
      };
      expect(pkg.version).toBe(PI_VERSION);
      const { McpOAuthCredentialStore } = (await import(
        pathToFileURL(path.join(piDir, "dist", "extensions", "mcp", "oauth.js")).href
      )) as {
        McpOAuthCredentialStore: new (backend: unknown) => {
          forServer(
            name: string,
            url: string,
          ): { save(state: { tokens: { access_token: string; token_type: string } }): void };
        };
      };
      const { FileAuthStorageBackend } = (await import(
        pathToFileURL(path.join(piDir, "dist", "core", "auth-storage.js")).href
      )) as { FileAuthStorageBackend: new (file: string) => unknown };
      const store = new McpOAuthCredentialStore(
        new FileAuthStorageBackend(path.join(dir, "mcp-auth.json")),
      );
      expect(beeSignIn("team-notion", dir)).toEqual({ state: "needed" });
      store
        .forServer("team-notion", "https://mcp.notion.com/mcp")
        .save({ tokens: { access_token: "a", token_type: "Bearer" } });
      expect(beeSignIn("team-notion", dir)).toEqual({ state: "ok" });
      // 同一个地址、别的名字不算登录了（pi 按名字和地址分开存）
      expect(beeSignIn("linear", dir)).toEqual({ state: "needed" });
      expect(await checkSignIn("bee", "team-notion", { beeDir: dir })).toEqual({ state: "ok" });
      // 自带凭据的不走浏览器登录；本地命令、没配的说清楚
      expect(beeSignIn("keyed", dir).state).toBe("unknown");
      expect(beeSignIn("local", dir)).toMatchObject({ state: "failed" });
      expect(beeSignIn("missing", dir)).toMatchObject({ state: "failed" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
