import { describe, expect, it } from "vitest";
import { independentProcessEnv, stripParentAgentSession } from "./agent-session-env.js";

// 两份是否一致、各种边界在 packages/superhive/src/agent-session-env.test.ts 里核对；这里只确认 Server 这份能用
describe("agent-session-env (server copy)", () => {
  it("drops inherited session stamps and keeps what the launch sets", () => {
    const env: Record<string, string | undefined> = {
      CLAUDECODE: "1",
      CODEX_SESSION_ID: "s",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    stripParentAgentSession(env, { platform: "linux" });
    expect(env).toEqual({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    expect(
      independentProcessEnv(
        { CLAUDE_CODE_ENTRYPOINT: "hive" },
        { base: { CLAUDE_CODE_ENTRYPOINT: "cli", PATH: "/bin" }, platform: "linux" },
      ),
    ).toEqual({ CLAUDE_CODE_ENTRYPOINT: "hive", PATH: "/bin" });
  });
});
