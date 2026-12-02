import { describe, expect, it, vi } from "vitest";
import { decideAcpPermission } from "./acp-responder.js";
import {
  GROK_HOOK_METHOD,
  GROK_PRE_TOOL_HOOK,
  createGrokResponder,
  grokAgentArgs,
  grokHookToolCall,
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
      return createTransport.mock.calls[0] as unknown as [string, string[], { cwd: string }];
    };
    const [command, args, options] = await start("read-only");
    expect(command).toBe("grok");
    expect(args).toEqual(["agent", "--no-leader", "stdio"]);
    expect(options.cwd).toBe("/workspace");
    expect((await start("full"))[1]).toEqual(["agent", "--no-leader", "--always-approve", "stdio"]);
  });
});
