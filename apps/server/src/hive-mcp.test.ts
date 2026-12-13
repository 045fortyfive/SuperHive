import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ChatMessage } from "@superhive/protocol";
import { createHiveMcpServer, type HiveMcpContext } from "./hive-mcp.js";

const MESSAGE_ID = "00000000-0000-4000-8000-000000000001";
const TODO_ID = "00000000-0000-4000-8000-000000000009";

function message(content: string): ChatMessage {
  return {
    id: MESSAGE_ID,
    roomId: "general",
    seq: 1,
    senderId: "00000000-0000-4000-8000-000000000002",
    senderName: "writer",
    senderType: "human",
    content,
    mentions: [],
    traceId: "00000000-0000-4000-8000-000000000003",
    hopCount: 0,
    createdAt: "2026-10-31T00:00:00.000Z",
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** 只给用到的几项；reportError 记下 Server 会不会把这次报错当成自己的 bug 归档成故障单 */
async function connect(overrides: Partial<HiveMcpContext>) {
  const reportError = vi.fn();
  const server = createHiveMcpServer({
    roomId: "general",
    username: "helper",
    listMembers: () => [],
    takeInbox: () => undefined,
    markRead: () => undefined,
    now: () => Date.now(),
    timeZone: "UTC",
    formatScheduleTime: (iso: string) => iso,
    reportError,
    ...overrides,
  } as unknown as HiveMcpContext);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "hive-mcp-test", version: "0.1.0" });
  await client.connect(clientTransport);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
  return { call, reportError };
}

describe("Agent 传错参数不记故障单", () => {
  it("补读的 offset 超出正文时把原话告诉 Agent，不当成 Hive 的问题", async () => {
    const { call, reportError } = await connect({ readMessage: () => message("hi") });
    const result = await call("hive_room_read", { messageId: MESSAGE_ID, offset: 3 });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "offset 超出正文范围；请使用返回的 nextOffset，或从 0 开始读取。" },
    ]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("offset 落在 emoji 中间时同样只提示 Agent", async () => {
    const { call, reportError } = await connect({ readMessage: () => message("a😀b") });
    const result = await call("hive_room_read", { messageId: MESSAGE_ID, offset: 2 });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "offset 不能落在字符的 UTF-16 代理对中间；请使用返回的 nextOffset。" },
    ]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("改待办一项都没给时说清要给什么，不调更新、不记故障单", async () => {
    const updateTodo = vi.fn();
    const { call, reportError } = await connect({ updateTodo });
    const result = await call("hive_todo_update", { todoId: TODO_ID });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "至少要改一项：title、notes、assigneeId 或 completed。" },
    ]);
    expect(updateTodo).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("工具里真出了异常照旧记故障单", async () => {
    const { call, reportError } = await connect({
      readMessage: () => {
        throw new TypeError("Cannot read properties of undefined (reading 'content')");
      },
    });
    const result = await call("hive_room_read", { messageId: MESSAGE_ID });
    expect(result.isError).toBe(true);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0]![0]).toBeInstanceOf(TypeError);
    expect(reportError.mock.calls[0]![1]).toBe("hive_room_read");
  });
});
