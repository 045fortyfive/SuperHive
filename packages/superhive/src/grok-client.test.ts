import { describe, expect, it, vi } from "vitest";
import { decideAcpPermission } from "./acp-responder.js";
import {
  GROK_HOOK_METHOD,
  GROK_PRE_TOOL_HOOK,
  createGrokResponder,
  grokAgentArgs,
  grokHookToolCall,
  grokSupportsPreToolHook,
  isGrokHiveTool,
} from "./grok-client.js";
import type { StdioTransport } from "./stdio-transport.js";

const hive = {
  serverUrl: "http://localhost:8787",
  roomId: "general",
  username: "grok-agent",
  token: "test-token",
};

/** grok 1.0.98 实测的 _x.ai/hooks/run 参数（只保留用得到的字段） */
const hookParams = (toolName: string, toolInput: Record<string, unknown>) => ({
  hookCallbackId: "superhive-access",
  hookEventName: "pre_tool_use",
  sessionId: "01a236c6-0fe9-7e02-99c2-d0369eb16f0e",
  cwd: "/workspace",
  permissionMode: "default",
  toolName,
  toolUseId: "call_1",
  toolInput,
  toolInputTruncated: false,
});

describe("grok ACP profile", () => {
  it("runs its own agent process and only skips approvals in full access", () => {
    expect(grokAgentArgs("read-only")).toEqual(["agent", "--no-leader", "stdio"]);
    expect(grokAgentArgs("workspace")).toEqual(["agent", "--no-leader", "stdio"]);
    expect(grokAgentArgs("full")).toEqual(["agent", "--no-leader", "--always-approve", "stdio"]);
  });

  it("recognises Hive MCP tools by grok's <server>__<tool> name", () => {
    expect(isGrokHiveTool({ name: "hive__hive_message_send" })).toBe(true);
    expect(
      isGrokHiveTool({
        kind: "other",
        _meta: { "x.ai/tool": { name: "hive__hive_board_read", namespace: "mcp" } },
      }),
    ).toBe(true);
    expect(isGrokHiveTool({ name: "hivex__hive_message_send" })).toBe(false);
    expect(isGrokHiveTool({ name: "github__create_issue" })).toBe(false);
    expect(isGrokHiveTool({ title: "hive__hive_message_send" })).toBe(false);
  });

  it("turns hook callbacks into tool calls the access rules understand", () => {
    expect(
      grokHookToolCall(hookParams("write", { file_path: "/etc/x", content: "x" })),
    ).toMatchObject({
      name: "write",
      kind: "edit",
      toolCallId: "call_1",
      locations: [{ path: "/etc/x" }],
      title: "write: /etc/x",
    });
    expect(
      grokHookToolCall(hookParams("run_terminal_command", { command: "ls", description: "x" })),
    ).toMatchObject({ kind: "execute", title: "run_terminal_command: ls" });
    expect(grokHookToolCall(hookParams("read_file", { target_file: "/etc/hosts" }))?.kind).toBe(
      "read",
    );
    expect(grokHookToolCall(hookParams("grep", { pattern: "x", path: "/" }))?.kind).toBe("search");
    // MCP 工具（use_tool 调的也会换成 <server>__<tool>）、子 Agent：其他类
    expect(grokHookToolCall(hookParams("github__create_issue", {}))?.kind).toBe("other");
    expect(grokHookToolCall(hookParams("spawn_subagent", { prompt: "x" }))?.kind).toBe("other");
    // 不认识但带路径的工具按改文件算
    expect(grokHookToolCall(hookParams("multi_edit", { file_path: "a.ts" }))?.kind).toBe("edit");
    // 不是工具事件的回调不归 Hive 管
    expect(grokHookToolCall({ hookEventName: "session_start" })).toBeUndefined();
    expect(grokHookToolCall(undefined)).toBeUndefined();
  });

  it("blocks writes in read-only and outside the workspace", () => {
    const decide = (access: "read-only" | "workspace", name: string, input = {}) =>
      decideAcpPermission(access, "/workspace", grokHookToolCall(hookParams(name, input))!);
    expect(decide("read-only", "read_file", { target_file: "/etc/hosts" })).toBe("allow");
    expect(decide("read-only", "write", { file_path: "/workspace/a" })).toBe("reject");
    expect(decide("read-only", "run_terminal_command", { command: "ls" })).toBe("reject");
    expect(decide("read-only", "web_fetch", { url: "https://x.ai" })).toBe("reject");
    expect(decide("workspace", "write", { file_path: "/workspace/a" })).toBe("allow");
    expect(decide("workspace", "search_replace", { file_path: "src/a.ts" })).toBe("allow");
    expect(decide("workspace", "write", { file_path: "/etc/x" })).toBe("reject");
    expect(decide("workspace", "run_terminal_command", { command: "ls" })).toBe("allow");
  });

  it("registers the pre-tool hook long enough to wait for a human", () => {
    expect(GROK_PRE_TOOL_HOOK.method).toBe(GROK_HOOK_METHOD);
    expect(GROK_PRE_TOOL_HOOK.sessionMeta).toEqual({
      "x.ai/hooks": {
        pre_tool_use: [{ hookCallbackIds: ["superhive-access"], timeout: 600 }],
      },
    });
    // 早于 grok 的超时回拒绝（超时后 grok 会直接执行）
    expect(GROK_PRE_TOOL_HOOK.approvalTimeoutMs).toBeLessThan(600_000);
    expect(GROK_PRE_TOOL_HOOK.reply(true)).toEqual({ decision: "allow" });
    expect(GROK_PRE_TOOL_HOOK.reply(false, "no")).toEqual({ decision: "deny", reason: "no" });
  });

  /** initialize 的 agentCapabilities（实测，只留相关字段） */
  const grok1 = {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {}, close: {} },
      _meta: {
        "x.ai/fs_notify": true,
        "x.ai/hooks": {
          blockingEvents: ["pre_tool_use", "stop", "subagent_stop"],
          decisions: ["deny", "block"],
          stopSignals: ["continue", "stopReason", "additionalContext"],
        },
      },
    },
    _meta: { agentVersion: "1.0.98" },
  };
  const grok0 = {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, _meta: { "x.ai/fs_notify": true } },
    _meta: { agentVersion: "0.1.219" },
  };

  it("reads only the Grok billing extension when asked, without creating a session or falling back to a prompt", async () => {
    const methods: string[] = [];
    let emit!: (line: string) => void;
    let supported = true;
    const responder = createGrokResponder(
      { command: "grok", cwd: "/workspace", hive },
      {
        requestTimeoutMs: 500,
        createTransport: () => ({
          onLine: (receive) => {
            emit = receive;
          },
          onExit: () => undefined,
          kill: () => undefined,
          write(line) {
            const { id, method } = JSON.parse(line);
            methods.push(method);
            const result =
              method === "initialize"
                ? grok1
                : { config: { creditUsagePercent: 67, prepaidBalance: { val: 25 } } };
            emit(
              JSON.stringify(
                supported
                  ? { id, result }
                  : { id, error: { code: -32601, message: "unsupported" } },
              ),
            );
          },
        }),
      },
    );
    expect(methods).toEqual([]);
    expect(await responder.refreshQuota?.()).toEqual([
      { kind: "primary", remaining: 33, at: expect.any(String) },
    ]);
    supported = false;
    await expect(responder.refreshQuota?.()).rejects.toThrow("unsupported");
    expect(methods).toEqual(["initialize", "_x.ai/billing", "_x.ai/billing"]);
    await responder.close();
  });

  it("needs a version whose pre_tool_use hook can deny", () => {
    expect(grokSupportsPreToolHook(grok1)).toBe(true);
    expect(grokSupportsPreToolHook(grok0)).toBe(false);
    const hooks = grok1.agentCapabilities._meta["x.ai/hooks"];
    const withHooks = (value: unknown) => ({
      ...grok1,
      agentCapabilities: { ...grok1.agentCapabilities, _meta: { "x.ai/hooks": value } },
    });
    expect(grokSupportsPreToolHook(withHooks({ ...hooks, blockingEvents: ["stop"] }))).toBe(false);
    expect(grokSupportsPreToolHook(withHooks({ ...hooks, decisions: ["block"] }))).toBe(false);
    expect(grokSupportsPreToolHook(withHooks({ blockingEvents: ["pre_tool_use"] }))).toBe(false);
    expect(grokSupportsPreToolHook(undefined)).toBe(false);
  });

  it("does not open a session on an old grok unless it has full access", async () => {
    const run = async (access: "read-only" | "workspace" | "full") => {
      const methods: string[] = [];
      const createTransport = (): StdioTransport => {
        let listener: (line: string) => void = () => undefined;
        const answer = (id: unknown, result: unknown) =>
          queueMicrotask(() => listener(JSON.stringify({ jsonrpc: "2.0", id, result })));
        return {
          write: (line) => {
            const message = JSON.parse(line);
            if (!message.method) return;
            methods.push(message.method);
            if (message.method === "initialize") answer(message.id, grok0);
            if (message.method === "session/new") answer(message.id, { sessionId: "s1" });
            if (message.method === "session/prompt") {
              queueMicrotask(() =>
                listener(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "s1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "hi" },
                      },
                    },
                  }),
                ),
              );
              answer(message.id, { stopReason: "end_turn" });
            }
          },
          onLine: (next) => void (listener = next),
          onExit: () => undefined,
          kill: () => undefined,
        };
      };
      const responder = createGrokResponder(
        { command: "grok", cwd: "/workspace", hive, access },
        { createTransport },
      );
      return { reply: responder.reply({ instructions: "rules", prompt: "hi" }), methods };
    };
    for (const access of ["read-only", "workspace"] as const) {
      const { reply, methods } = await run(access);
      await expect(reply).rejects.toThrow(
        "这个版本的 grok 不支持执行前钩子，只读、工作区权限拦不住写文件。请在这台电脑上运行 grok update 升级，或把这个 Agent 改成完全访问",
      );
      expect(methods).toEqual(["initialize"]);
    }
    const full = await run("full");
    await expect(full.reply).resolves.toMatchObject({ text: "hi" });
    expect(full.methods).toEqual(["initialize", "session/new", "session/prompt"]);
  });

  it("starts `grok agent stdio` and registers the hook outside full access", async () => {
    const start = async (access: "read-only" | "full") => {
      const sent: string[] = [];
      const createTransport = vi.fn((): StdioTransport => ({
        write: (line) => void sent.push(line),
        onLine: () => undefined,
        onExit: () => undefined,
        kill: () => undefined,
      }));
      const responder = createGrokResponder(
        { command: "grok", cwd: "/workspace", hive, access, model: "grok-4.7" },
        { createTransport, requestTimeoutMs: 1 },
      );
      await expect(responder.reply({ instructions: "rules", prompt: "hi" })).rejects.toThrow();
      return createTransport.mock.calls[0] as unknown as [
        string,
        string[],
        { cwd: string; env?: object },
      ];
    };
    const [command, args, options] = await start("read-only");
    expect(command).toBe("grok");
    expect(args).toEqual(["agent", "--no-leader", "stdio"]);
    expect(options.cwd).toBe("/workspace");
    // 不在后台下新版、改软链（rd-claude #12476）
    expect(options.env).toEqual({ GROK_DISABLE_AUTOUPDATER: "1" });
    expect((await start("full"))[1]).toEqual(["agent", "--no-leader", "--always-approve", "stdio"]);
  });
});
