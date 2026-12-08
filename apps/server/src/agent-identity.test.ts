import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Participant, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

type Snapshot = Extract<ServerEvent, { type: "room.snapshot" }>;
type Result = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ text: string }>;
};

async function room() {
  const app = await buildApp({
    databasePath: ":memory:",
    token: "test-token",
    staticDir: "/definitely-not-present",
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const join = async (
    username: string,
    participantType: "human" | "agent",
    persona?: string,
  ): Promise<{ peer: Peer; snapshot: Snapshot }> => {
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username,
      participantType,
      roomId: "general",
      token: "test-token",
      ...(persona ? { persona } : {}),
    });
    const snapshot = (await peer.next((event) => event.type === "room.snapshot")) as Snapshot;
    return { peer, snapshot };
  };
  const mcp = async (agentName: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": agentName,
        },
      },
    });
    const client = new Client({ name: "hive-identity-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    cleanup.push(() => client.close());
    return async (args: Record<string, unknown>) =>
      (await client.callTool({ name: "hive_identity_set", arguments: args })) as Result;
  };
  const put = (participantId: string, payload: unknown, token = "test-token") =>
    app.inject({
      method: "PUT",
      url: `/api/rooms/general/participants/${participantId}/identity`,
      headers: { authorization: `Bearer ${token}` },
      payload: payload as Record<string, unknown>,
    });
  return { app, join, mcp, put };
}

const presenceOf = (peer: Peer, username: string, persona?: string) =>
  peer.next(
    (event) =>
      event.type === "presence.changed" &&
      event.participant.username === username &&
      (persona === undefined || event.participant.persona === persona),
  ) as Promise<Extract<ServerEvent, { type: "presence.changed" }>>;

const memberOf = (snapshot: Snapshot, username: string): Participant =>
  snapshot.participants.find((participant) => participant.username === username)!;

describe("agent identity", () => {
  it("lets an agent set its own identity any time and keeps it across reconnects", async () => {
    const { join, mcp } = await room();
    const { peer: alice } = await join("Alice", "human");
    const { peer: helper } = await join("helper", "agent", "通用协作 Agent");
    const set = await mcp("helper");

    const changed = presenceOf(alice, "helper", "负责桌面端和发版");
    const result = await set({ identity: "  负责桌面端和发版  " });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      agent: "helper",
      identity: "负责桌面端和发版",
      setBy: "helper",
    });
    const { participant } = await changed;
    expect(participant.personaEdited).toMatchObject({ by: "helper", at: expect.any(String) });

    // 重连时报的 --persona 不会把设好的身份改回去；房间快照里也是设好的那条
    const offline = alice.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "helper" &&
        event.participant.status === "offline",
    );
    helper.socket.close();
    await offline;
    const { snapshot } = await join("helper", "agent", "通用协作 Agent");
    expect(memberOf(snapshot, "helper")).toMatchObject({
      persona: "负责桌面端和发版",
      personaEdited: { by: "helper" },
    });

    // 清空回到接入时报的
    const cleared = await set({ identity: "" });
    expect(cleared.structuredContent).toMatchObject({ identity: "通用协作 Agent", cleared: true });
  });

  it("only lets an agent set another agent's identity inside a task the owner started", async () => {
    const { join, mcp } = await room();
    const { peer: alice } = await join("Alice", "human");
    const { peer: helper } = await join("helper", "agent");
    await join("worker", "agent");
    const set = await mcp("helper");

    const outside = await set({ agent: "@worker", identity: "负责测试" });
    expect(outside.isError).toBe(true);
    alice.send({
      type: "message.send",
      clientMessageId: "root",
      content: "@helper 让 worker 负责测试",
    });
    const mentioned = await helper.next((event) => event.type === "agent.mentioned");
    const trigger = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );

    // 人不是 Agent，不能设身份；不存在的名字直接报错
    expect((await set({ agent: "Alice", identity: "x" })).isError).toBe(true);
    expect((await set({ agent: "nobody", identity: "x" })).isError).toBe(true);

    const changed = presenceOf(alice, "worker", "负责测试");
    const inside = await set({ agent: "Worker", identity: "负责测试" });
    expect(inside.isError).toBeFalsy();
    expect(inside.structuredContent).toMatchObject({
      agent: "worker",
      identity: "负责测试",
      setBy: "helper",
    });
    expect((await changed).participant.personaEdited?.by).toBe("helper");
  });

  it("lets the owner edit and reset an agent's identity over REST", async () => {
    const { join, put } = await room();
    const { peer: alice, snapshot } = await join("Alice", "human");
    const { snapshot: joined } = await join("helper", "agent", "代码审查");
    const helper = memberOf(joined, "helper");
    const human = memberOf(snapshot, "Alice");

    const changed = presenceOf(alice, "helper", "负责 Server 和协议");
    const saved = await put(helper.id, { identity: "负责 Server 和协议", ownerName: "Alice" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().participant).toMatchObject({
      persona: "负责 Server 和协议",
      personaEdited: { by: "Alice" },
    });
    await changed;

    // 恢复默认：回到接入时报的，不再带「谁设的」
    const reset = await put(helper.id, { identity: "", ownerName: "Alice" });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().participant.persona).toBe("代码审查");
    expect(reset.json().participant.personaEdited).toBeUndefined();

    // 带换行、连续空白的压成一行：身份会写进这个 Agent 提示词里的角色描述
    const oneLine = await put(helper.id, { identity: " 负责 A\n\n负责 B ", ownerName: "Alice" });
    expect(oneLine.json().participant).toMatchObject({
      persona: "负责 A 负责 B",
      personaEdited: { by: "Alice" },
    });
    expect((await put(helper.id, { identity: "", ownerName: "Alice" })).statusCode).toBe(200);

    // 人不用设身份；房主名字得是房间里的人；超长、坏参数拒绝
    expect((await put(human.id, { identity: "x", ownerName: "Alice" })).statusCode).toBe(400);
    expect((await put(helper.id, { identity: "x", ownerName: "helper" })).statusCode).toBe(400);
    expect(
      (await put(helper.id, { identity: "x".repeat(201), ownerName: "Alice" })).statusCode,
    ).toBe(400);
    expect((await put("not-a-uuid", { identity: "x", ownerName: "Alice" })).statusCode).toBe(400);
    expect(
      (await put("00000000-0000-4000-8000-000000000000", { identity: "x", ownerName: "Alice" }))
        .statusCode,
    ).toBe(404);
  });
});
