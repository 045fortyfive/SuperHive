import type { ManagedWorktree } from "@superhive/protocol";
import type { HiveDatabase, OpenInvocationRef } from "./database.js";

type Snapshot = {
  version: string;
  open: OpenInvocationRef[];
  openIds: Set<string>;
  /** 没落定的调用 → 它这件活的上游（workAncestors），按需算 */
  ancestors: Map<string, string[]>;
};

/**
 * 任务目录有没有任务在用：绑定在这条任务线上还没落定的调用，加上同一个 Agent 在这个房间里排队的、
 * 以及接着绑定调用往下走的（例如子任务回执唤醒的那一轮）。委派给别的 Agent 的调用不会用这个目录，不算占用。
 *
 * 列任务目录时每条任务线要问好几遍（检查、配上最新记录、共用扫描结果时各一遍），几十条任务线就是上百次。
 * 以前每次都把房间最近两百条调用整行读出来、逐条过 schema，一次列表在主线程上卡半秒到一秒，
 * 网页每 15 秒轮询一次，发消息就会时不时等一下。现在只读没落定的那几条的几列，
 * 并按库的写入版本缓存：库没写过就直接复用，写过（调用状态变了、来了新消息）马上重算，不会读到旧状态
 */
export function worktreeOccupancy(database: HiveDatabase): (record: ManagedWorktree) => string[] {
  let snapshot: Snapshot | undefined;
  const current = (): Snapshot => {
    const version = database.writeVersion();
    if (snapshot?.version !== version) {
      const open = database.listOpenInvocationRefs();
      snapshot = {
        version,
        open,
        openIds: new Set(open.map((item) => item.id)),
        ancestors: new Map(),
      };
    }
    return snapshot;
  };
  return (record) => {
    const { open, openIds, ancestors } = current();
    const active = new Set<string>();
    for (const id of record.invocationIds) if (openIds.has(id)) active.add(id);
    for (const invocation of open) {
      if (invocation.roomId !== record.roomId || invocation.agentName !== record.agentName)
        continue;
      if (invocation.status === "queued") {
        active.add(invocation.id);
        continue;
      }
      let chain = ancestors.get(invocation.id);
      if (!chain) {
        chain = database.workAncestors(invocation.id).map((item) => item.id);
        ancestors.set(invocation.id, chain);
      }
      if (chain.some((id) => record.invocationIds.includes(id))) active.add(invocation.id);
    }
    return [...active];
  };
}
