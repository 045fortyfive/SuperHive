import { describe, expect, it, vi } from "vitest";
import { createKimiResponder, kimiSessionMode } from "./kimi-client.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "kimi-agent",
  token: "test-token",
};

describe("Kimi Code ACP profile", () => {
  it("asks for approval unless the agent has full access", () => {
    expect(kimiSessionMode("read-only")).toBe("default");
    expect(kimiSessionMode("workspace")).toBe("default");
    expect(kimiSessionMode("full")).toBe("auto");
  });

  it("runs `kimi acp`, forces the session mode and allows Hive tools", async () => {
    const sent: any[] = [];
    let emit: (line: string) => void = () => undefined;
    const createTransport = vi.fn((): StdioTransport => ({
      write: (line) => {
        const message = JSON.parse(line);
        sent.push(message);
        const reply = (result: unknown) =>
          queueMicrotask(() => emit(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })));
        if (message.method === "initialize") reply({ protocolVersion: 1 });
        if (message.method === "session/new")
          reply({ sessionId: "s1", modes: { currentModeId: "yolo" } });
        if (message.method === "session/set_mode") reply({});
        if (message.method === "session/prompt") {
          queueMicrotask(() => {
            emit(
              JSON.stringify({
                jsonrpc: "2.0",
                id: "p1",
                method: "session/request_permission",
                params: {
                  sessionId: "s1",
                  options: [
                    { optionId: "approve_once", kind: "allow_once" },
                    { optionId: "approve_always", kind: "allow_always" },
                    { optionId: "reject", kind: "reject_once" },
                  ],
                  toolCall: { toolCallId: "0:c1", title: "mcp__hive__hive_message_send" },
                },
              }),
            );
            emit(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "ok" },
                  },
                },
              }),
            );
            reply({ stopReason: "end_turn" });
          });
        }
      },
      onLine: (listener) => {
        emit = listener;
      },
      onExit: () => undefined,
      kill: () => undefined,
    }));
    const responder = createKimiResponder(
      { command: "kimi", cwd: "/workspace", hive, access: "read-only" },
      { createTransport },
    );
    await responder.reply({ instructions: "rules", prompt: "hi" });
    expect(createTransport.mock.calls[0]!.slice(0, 2)).toEqual(["kimi", ["acp"]]);
    // 不让它启动时套用下好的更新、换掉自己（rd-claude #12476）
    expect(
      (createTransport.mock.calls[0] as unknown as [string, string[], { env?: object }])[2].env,
    ).toEqual({ KIMI_CODE_NO_AUTO_UPDATE: "1", KIMI_CLI_NO_AUTO_UPDATE: "1" });
    expect(sent.find((message) => message.method === "session/set_mode")?.params).toEqual({
      sessionId: "s1",
      modeId: "default",
    });
    // 只读档也放行 Hive 自己的工具，且只给一次性的允许
    expect(sent.find((message) => message.id === "p1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "approve_once" },
    });
    await responder.close();
  });
});
