import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  independentProcessEnv,
  PARENT_AGENT_SESSION_ENV_KEYS,
  stripParentAgentSession,
} from "./agent-session-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("two copies", () => {
  it("apps/server and packages/superhive ship the same agent-session-env.ts", () => {
    const strip = (text: string) =>
      text
        .split("\n")
        .filter((line) => !line.includes("agent-session-env.test.ts 校验两份一致"))
        .join("\n");
    const mine = readFileSync(path.join(here, "agent-session-env.ts"), "utf8");
    const server = readFileSync(
      path.join(here, "../../../apps/server/src/agent-session-env.ts"),
      "utf8",
    );
    expect(strip(server)).toBe(strip(mine));
  });
});

describe("stripParentAgentSession", () => {
  it("drops every Claude and Codex session stamp but keeps deliberate switches", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      HOME: "/home/a",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: "/tmp/claude",
      CODEX_HOME: "/tmp/codex",
      ANTHROPIC_BASE_URL: "https://example.test",
    };
    for (const key of PARENT_AGENT_SESSION_ENV_KEYS) env[key] = "stamp";
    const result = stripParentAgentSession(env, { platform: "darwin" });
    expect(result).toBe(env);
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/a",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: "/tmp/claude",
      CODEX_HOME: "/tmp/codex",
      ANTHROPIC_BASE_URL: "https://example.test",
    });
  });

  it("covers both families Orca lists", () => {
    expect(PARENT_AGENT_SESSION_ENV_KEYS).toHaveLength(23);
    expect(PARENT_AGENT_SESSION_ENV_KEYS).toEqual(
      expect.arrayContaining([
        "CLAUDECODE",
        "CLAUDE_CODE_SESSION_ID",
        "CLAUDE_CODE_MESSAGING_SOCKET",
        "CLAUDE_CODE_MESSAGING_TOKEN",
        "CODEX_THREAD_ID",
        "CODEX_WINDOWS_REGISTERED_CORE",
      ]),
    );
  });

  it("keeps a value the launch sets on purpose", () => {
    const env = { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "deliberate", PATH: "/bin" };
    stripParentAgentSession(env, { launchEnv: { CLAUDE_CODE_ENTRYPOINT: "deliberate" } });
    expect(env).toEqual({ CLAUDE_CODE_ENTRYPOINT: "deliberate", PATH: "/bin" });
  });

  it("matches names case-insensitively on Windows only", () => {
    const windows: Record<string, string | undefined> = {
      ClaudeCode: "1",
      claude_code_session_id: "x",
      Path: "C:\\bin",
    };
    stripParentAgentSession(windows, { platform: "win32" });
    expect(windows).toEqual({ Path: "C:\\bin" });

    const posix: Record<string, string | undefined> = { claudecode: "1", CLAUDECODE: "1" };
    stripParentAgentSession(posix, { platform: "linux" });
    // 大小写不同在 macOS / Linux 上是另一个变量，不是印记
    expect(posix).toEqual({ claudecode: "1" });
  });

  it("writes a deliberate Windows value under the canonical name, replacing inherited twins", () => {
    const env: Record<string, string | undefined> = { Claude_Code_Entrypoint: "inherited" };
    stripParentAgentSession(env, {
      platform: "win32",
      launchEnv: { claude_code_entrypoint: "deliberate" },
    });
    expect(env).toEqual({ CLAUDE_CODE_ENTRYPOINT: "deliberate" });
  });
});

describe("independentProcessEnv", () => {
  it("builds from the base without stamps, overlays the launch values and leaves the base alone", () => {
    const base = { PATH: "/bin", CLAUDECODE: "1", CODEX_THREAD_ID: "t", HTTPS_PROXY: "http://a" };
    const env = independentProcessEnv(
      { HTTPS_PROXY: "http://b", HIVE_AGENT_TOKEN: "k" },
      { base, platform: "darwin" },
    );
    expect(env).toEqual({ PATH: "/bin", HTTPS_PROXY: "http://b", HIVE_AGENT_TOKEN: "k" });
    expect(base).toEqual({
      PATH: "/bin",
      CLAUDECODE: "1",
      CODEX_THREAD_ID: "t",
      HTTPS_PROXY: "http://a",
    });
  });

  it("keeps a stamp name only when the launch gives it", () => {
    const env = independentProcessEnv(
      { CLAUDE_CODE_ENTRYPOINT: "hive" },
      { base: { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDECODE: "1" }, platform: "darwin" },
    );
    expect(env).toEqual({ CLAUDE_CODE_ENTRYPOINT: "hive" });
  });

  it("defaults to this process's environment", () => {
    const saved = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "parent";
    try {
      const env = independentProcessEnv({ EXTRA: "1" });
      expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
      expect(env.EXTRA).toBe("1");
      expect(env.PATH).toBe(process.env.PATH);
      expect(process.env.CLAUDE_CODE_SESSION_ID).toBe("parent");
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = saved;
    }
  });
});

describe("Bridge launches", () => {
  // 在 Claude Code 的终端里跑 hive join：Bridge 拉起的各家 CLI 不带那个会话的印记（rd-claude #12476）
  const inherited = {
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: "parent-session",
    CLAUDE_CODE_MESSAGING_TOKEN: "parent-token",
    CODEX_THREAD_ID: "parent-thread",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000",
  };
  const stamps = [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CODEX_THREAD_ID",
  ];
  const printNames = 'process.stdout.write(JSON.stringify(Object.keys(process.env))+"\\n")';

  async function withInherited<T>(run: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(inherited).map((key) => [key, process.env[key]]));
    Object.assign(process.env, inherited);
    try {
      return await run();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  function expectClean(names: string[]) {
    for (const name of stamps) expect(names).not.toContain(name);
    expect(names).toContain("CLAUDE_CODE_MAX_OUTPUT_TOKENS");
    expect(names).toContain("PATH");
  }

  it("streamCommandRunner (claude --print)", async () => {
    const { streamCommandRunner } = await import("./stream-command-runner.js");
    let out = "";
    await withInherited(() =>
      streamCommandRunner(process.execPath, ["-e", printNames], {
        cwd: process.cwd(),
        onStdout: (chunk) => (out += chunk),
      }),
    );
    expectClean(JSON.parse(out) as string[]);
  });

  it("defaultCommandRunner (copilot, openclaw)", async () => {
    const { defaultCommandRunner } = await import("./command-runner.js");
    const { stdout } = await withInherited(() =>
      defaultCommandRunner(process.execPath, ["-e", printNames], { cwd: process.cwd() }),
    );
    expectClean(JSON.parse(stdout) as string[]);
  });

  it("spawnStdioTransport (codex app-server, ACP) keeps the runtime's own variables", async () => {
    const { spawnStdioTransport } = await import("./stdio-transport.js");
    const names = await withInherited(
      () =>
        new Promise<string[]>((resolve, reject) => {
          const transport = spawnStdioTransport(process.execPath, ["-e", printNames], {
            cwd: process.cwd(),
            env: { GEMINI_CLI_HOME: "/tmp/g", CLAUDE_CODE_ENTRYPOINT: "deliberate" },
          });
          transport.onLine((line) => resolve(JSON.parse(line) as string[]));
          transport.onExit((exit) => reject(exit.error ?? new Error(`exited ${exit.code}`)));
        }),
    );
    expectClean(names);
    expect(names).toEqual(expect.arrayContaining(["GEMINI_CLI_HOME", "CLAUDE_CODE_ENTRYPOINT"]));
  });
});
