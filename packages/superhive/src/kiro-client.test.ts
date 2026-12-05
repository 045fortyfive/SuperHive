import { describe, expect, it } from "vitest";
import { KIRO_ARGS, KIRO_AUTH_HINT, createKiroResponder, kiroSteeringMeta } from "./kiro-client.js";
import { AgentNonRetryableError, AgentSessionInvalidError } from "./responder.js";
import { fakeTransport, promptWith, reply, testHive } from "./test-acp-agent.js";

describe("Kiro CLI ACP profile", () => {
  it("puts the rules into the session's steering instead of the first message", async () => {
    const { agents, createTransport } = fakeTransport({
      // 3.8.2 实测：不支持 session/load、resume
      initialize: reply({ protocolVersion: 1, agentCapabilities: {} }),
      "session/new": reply({ sessionId: "k1" }),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive, access: "workspace" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    const agent = agents[0]!;
    expect([agent.command, agent.args]).toEqual(["kiro-cli", KIRO_ARGS]);
    expect(KIRO_ARGS).toEqual(["acp", "--agent-engine", "v3", "--auth-method", "cli"]);
    expect(agent.env).toEqual({ KIRO_NO_AUTO_UPDATE: "1" });
    expect(agent.request("session/new")?.params._meta).toEqual(kiroSteeringMeta("rules"));
    expect(kiroSteeringMeta("rules")).toEqual({
      kiro: { steering: [{ name: "superhive", inclusion: "always", content: "rules" }] },
    });
    expect(agent.request("session/prompt")?.params.prompt[0].text).toBe("hi");
  });

  it("asks the bridge for full context after a restart because it can't resume", async () => {
    const { agents, createTransport } = fakeTransport({
      initialize: reply({ protocolVersion: 1, agentCapabilities: {} }),
      "session/new": reply({ sessionId: "k2" }),
      "session/prompt": promptWith([]),
    });
    const responder = createKiroResponder(
      { command: "kiro-cli", cwd: "/workspace", hive: testHive },
      { createTransport },
    );
    await expect(
      responder.reply({ instructions: "rules", prompt: "new only", threadId: "k1" }),
    ).rejects.toBeInstanceOf(AgentSessionInvalidError);
    expect(agents[0]!.request("session/new")).toBeUndefined();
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
            message: "Authentication required. Not logged in. Run `kiro-cli login` to authenticate.",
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
