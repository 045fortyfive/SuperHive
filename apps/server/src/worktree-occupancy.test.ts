import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ManagedWorktree, Participant } from "@superhive/protocol";
import { HiveDatabase } from "./database.js";
import { worktreeOccupancy } from "./worktree-occupancy.js";

describe("任务目录有没有任务在用", () => {
  let dir: string;
  let database: HiveDatabase;
  let alice: Participant;
  let worker: Participant;
  let other: Participant;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-occupancy-"));
    database = new HiveDatabase(path.join(dir, "hive.sqlite"));
    alice = database.upsertParticipant({ roomId: "build", username: "alice", type: "human" });
    worker = database.upsertParticipant({ roomId: "build", username: "worker", type: "agent" });
    other = database.upsertParticipant({ roomId: "build", username: "other", type: "agent" });
  });

  afterEach(() => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const invoke = (agent: Participant, extra: { parentInvocationId?: string } = {}) => {
    const { message } = database.createMessage(alice, {
      content: `@${agent.username} 干活`,
      clientMessageId: randomUUID(),
    });
    return database.createInvocation({ message, agent, status: "queued", ...extra }).invocation;
  };
  const record = (invocationIds: string[]): ManagedWorktree => ({
    id: randomUUID(),
    repo: "/repo",
    commonDir: "/repo/.git",
    path: "/repo-wt/worker-x",
    branch: "feat/worker-x",
    base: "main",
    baseCommit: "0".repeat(40),
    target: "main",
    slug: "x",
    roomId: "build",
    agentName: "worker",
    ownerName: "alice",
    invocationIds,
    createdAt: new Date().toISOString(),
    phase: "ready",
  });

  it("算绑定的、同一个 Agent 排队的和接着绑定调用往下走的；别的 Agent、已结束、已处理的不算", () => {
    const bound = invoke(worker);
    database.updateInvocation(bound.id, { status: "running" });
    const queued = invoke(worker);
    // 子任务回执唤醒的那一轮：接着绑定的调用往下走
    const continued = invoke(worker, { parentInvocationId: bound.id });
    database.updateInvocation(continued.id, { status: "running" });
    // 别的 Agent 的、和这条任务线无关的
    const foreign = invoke(other);
    database.updateInvocation(foreign.id, { status: "running" });
    // 同一个 Agent 另一件在跑的活：上游不是绑定的调用
    const unrelated = invoke(worker);
    database.updateInvocation(unrelated.id, { status: "running" });
    // 超时但已经被人处理掉的绑定调用
    const dismissed = invoke(worker);
    database.updateInvocation(dismissed.id, { status: "timed_out" });
    database.dismissInvocations("build", [dismissed.id], "alice");
    const finished = invoke(worker);
    database.updateInvocation(finished.id, { status: "completed" });

    const occupancy = worktreeOccupancy(database);
    const worktree = record([bound.id, dismissed.id, finished.id]);
    expect(occupancy(worktree)).toEqual([bound.id, queued.id, continued.id]);
    // 别的房间的任务线不看这个房间排队的
    expect(occupancy({ ...worktree, roomId: "other", invocationIds: [] })).toEqual([]);
  });

  it("库里写过就重算：调用结束后马上不再算占用，不读到缓存里的旧状态", () => {
    const bound = invoke(worker);
    database.updateInvocation(bound.id, { status: "running" });
    const occupancy = worktreeOccupancy(database);
    const worktree = record([bound.id]);
    expect(occupancy(worktree)).toEqual([bound.id]);
    // 没写过库：复用同一份结果
    const version = database.writeVersion();
    expect(occupancy(worktree)).toEqual([bound.id]);
    expect(database.writeVersion()).toBe(version);

    database.updateInvocation(bound.id, { status: "completed" });
    expect(database.writeVersion()).not.toBe(version);
    expect(occupancy(worktree)).toEqual([]);
    const next = invoke(worker);
    expect(occupancy(worktree)).toEqual([next.id]);
  });
});
