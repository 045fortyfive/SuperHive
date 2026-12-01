import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { SlowOperation, SlowOperationsResponse } from "@superhive/protocol";

/**
 * 慢操作记录：锁、git 子进程、重查询、HTTP 请求超过阈值时写一条结构化日志，并在内存里留最近 N 条，
 * 主线程（事件循环）卡住超过阈值也记一条，写明那段时间在跑什么（#8976：发消息要等一会才显示）。
 * 供本机房主页面查看（#3944：锁被占 110 秒，当时只能靠读代码推断）。新记的一条经 subscribe()
 * 实时推给本机房主的页面；特别慢的（默认合计 15 秒或等锁 10 秒）标上 alert，页面据此弹一次提示。
 *
 * 只记操作名、耗时、仓库/房间和调用来源；git 只记子命令，HTTP 只记路由模板，不记参数、查询串和内容。
 * 调用来源经 AsyncLocalStorage 传下去：HTTP 请求、MCP 工具和 track() 包住的操作会成为里面
 * 锁和 git 调用的 source。
 */

type Logger = { warn: (object: Record<string, unknown>, message: string) => void };

export type SlowOpsSettings = {
  /** 锁、git、重查询的阈值（毫秒） */
  thresholdMs: number;
  /** HTTP 请求的阈值（毫秒） */
  requestThresholdMs: number;
  /** 内存里最多保留几条 */
  capacity: number;
  /** 合计耗时到这个值就标 alert（毫秒） */
  alertMs: number;
  /** 等锁到这个值就标 alert（毫秒） */
  lockWaitAlertMs: number;
  /** 主线程（事件循环）卡住超过这个值记一条（毫秒） */
  stallThresholdMs: number;
  /** 卡住超过这个值标 alert（毫秒） */
  stallAlertMs: number;
};

export const DEFAULT_SLOW_OPS: SlowOpsSettings = {
  thresholdMs: 3_000,
  requestThresholdMs: 5_000,
  capacity: 200,
  alertMs: 15_000,
  lockWaitAlertMs: 10_000,
  stallThresholdMs: 500,
  stallAlertMs: 5_000,
};

/** 卡顿检测的心跳间隔：定时器晚到多少就是主线程被占了多久 */
const STALL_TICK_MS = 100;
/** 晚到这么久不是卡住，是电脑睡眠（合盖）后醒来，不记 */
const STALL_SUSPEND_MS = 60_000;
/** 同步代码跑了这么久才留下记录，供卡顿时说明当时在做什么 */
const SEGMENT_MIN_MS = 20;
/** 最多留多少段同步代码的记录 */
const SEGMENT_CAPACITY = 64;

type Segment = { name: string; start: number; end: number; roomId?: string | undefined };
type Inflight = { name: string; start: number; roomId?: string | undefined };

type Context = { source: string; roomId?: string | undefined };

type Entry = Omit<SlowOperation, "id" | "at">;

function positive(value: string | undefined): number | undefined {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * 从环境变量读阈值：HIVE_SLOW_OP_MS、HIVE_SLOW_REQUEST_MS、HIVE_SLOW_OP_HISTORY，
 * 提醒阈值 HIVE_SLOW_ALERT_MS、HIVE_SLOW_LOCK_ALERT_MS，主线程卡顿 HIVE_SLOW_STALL_MS、HIVE_SLOW_STALL_ALERT_MS
 */
export function slowOpsSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): SlowOpsSettings {
  return {
    thresholdMs: positive(env.HIVE_SLOW_OP_MS) ?? DEFAULT_SLOW_OPS.thresholdMs,
    requestThresholdMs: positive(env.HIVE_SLOW_REQUEST_MS) ?? DEFAULT_SLOW_OPS.requestThresholdMs,
    capacity: positive(env.HIVE_SLOW_OP_HISTORY) ?? DEFAULT_SLOW_OPS.capacity,
    alertMs: positive(env.HIVE_SLOW_ALERT_MS) ?? DEFAULT_SLOW_OPS.alertMs,
    lockWaitAlertMs: positive(env.HIVE_SLOW_LOCK_ALERT_MS) ?? DEFAULT_SLOW_OPS.lockWaitAlertMs,
    stallThresholdMs: positive(env.HIVE_SLOW_STALL_MS) ?? DEFAULT_SLOW_OPS.stallThresholdMs,
    stallAlertMs: positive(env.HIVE_SLOW_STALL_ALERT_MS) ?? DEFAULT_SLOW_OPS.stallAlertMs,
  };
}

export class SlowOps {
  private settings: SlowOpsSettings = { ...DEFAULT_SLOW_OPS };
  private logger: Logger | undefined;
  private entries: SlowOperation[] = [];
  private readonly context = new AsyncLocalStorage<Context>();
  private readonly listeners = new Set<(operation: SlowOperation) => void>();
  /** 最近跑得久的同步代码段（WebSocket 事件、HTTP 处理、定时任务），卡顿时据此说明当时在做什么 */
  private segments: Segment[] = [];
  /** 正在进行的 track() 操作：跨了好几次 await 的（比如列任务目录），卡顿时一并列出 */
  private readonly inflight = new Map<number, Inflight>();
  private inflightSeq = 0;
  private stallTimer: NodeJS.Timeout | undefined;
  private stallWatchers = 0;

  configure(settings: Partial<SlowOpsSettings>, logger?: Logger): void {
    this.settings = { ...this.settings, ...settings };
    if (logger) this.logger = logger;
    if (this.entries.length > this.settings.capacity)
      this.entries = this.entries.slice(-this.settings.capacity);
  }

  current(): Context | undefined {
    return this.context.getStore();
  }

  /** 在给定的调用来源下执行：里面的锁、git 调用都记成这个来源 */
  within<Result>(context: Context, operation: () => Result): Result {
    return this.context.run(context, operation);
  }

  /** 每记一条就通知一次；返回取消订阅 */
  subscribe(listener: (operation: SlowOperation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 超过阈值就记一条；返回是否记了 */
  record(entry: Entry): boolean {
    const total = entry.durationMs + (entry.waitMs ?? 0);
    const threshold =
      entry.kind === "request"
        ? this.settings.requestThresholdMs
        : entry.kind === "stall"
          ? this.settings.stallThresholdMs
          : this.settings.thresholdMs;
    if (total < threshold) return false;
    const context = this.current();
    const item: SlowOperation = {
      id: randomUUID(),
      at: new Date().toISOString(),
      ...entry,
      durationMs: Math.round(entry.durationMs),
      ...(entry.waitMs !== undefined ? { waitMs: Math.round(entry.waitMs) } : {}),
      ...(entry.source === undefined && context?.source && context.source !== entry.name
        ? { source: context.source }
        : {}),
      ...(entry.roomId === undefined && context?.roomId ? { roomId: context.roomId } : {}),
      ...((entry.kind === "stall"
        ? total >= this.settings.stallAlertMs
        : total >= this.settings.alertMs) || (entry.waitMs ?? 0) >= this.settings.lockWaitAlertMs
        ? { alert: true }
        : {}),
    };
    this.entries.push(item);
    if (this.entries.length > this.settings.capacity) this.entries.shift();
    this.logger?.warn({ slowOp: item }, "slow operation");
    for (const listener of this.listeners) {
      try {
        listener(item);
      } catch {
        // 推送失败不影响记录，也不影响被计时的操作本身
      }
    }
    return true;
  }

  /**
   * 记一个操作的耗时（出错也记），并让它成为里面锁和 git 调用的来源。
   * 外层已有来源时，这个操作本身记在外层来源下。
   */
  async track<Result>(
    name: string,
    detail: { repo?: string | undefined; roomId?: string | undefined; kind?: Entry["kind"] },
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const started = performance.now();
    const inflightId = ++this.inflightSeq;
    this.inflight.set(inflightId, {
      name,
      start: started,
      roomId: detail.roomId ?? this.current()?.roomId,
    });
    let failed = false;
    try {
      return await this.within(
        { source: name, roomId: detail.roomId ?? this.current()?.roomId },
        operation,
      );
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      this.inflight.delete(inflightId);
      this.record({
        kind: detail.kind ?? "operation",
        name,
        durationMs: performance.now() - started,
        ...(detail.repo ? { repo: detail.repo } : {}),
        ...(detail.roomId ? { roomId: detail.roomId } : {}),
        ...(failed ? { failed } : {}),
      });
    }
  }

  /** 同步版 track：数据库查询这类不让出事件循环的操作 */
  measure<Result>(
    name: string,
    detail: { repo?: string | undefined; roomId?: string | undefined },
    operation: () => Result,
  ): Result {
    const started = performance.now();
    let failed = false;
    try {
      return operation();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      this.record({
        kind: "operation",
        name,
        durationMs: performance.now() - started,
        ...(detail.repo ? { repo: detail.repo } : {}),
        ...(detail.roomId ? { roomId: detail.roomId } : {}),
        ...(failed ? { failed } : {}),
      });
    }
  }

  /**
   * 跑一段同步代码，跑得久（≥ 20 毫秒）就记下名字和起止时间，主线程卡顿时据此说明当时在做什么。
   * name 可以是函数：只有真跑得久才求值（比如要从原始消息里解析事件类型）
   */
  sync<Result>(
    name: string | (() => string),
    operation: () => Result,
    roomId?: string | undefined,
  ): Result {
    const start = performance.now();
    try {
      return operation();
    } finally {
      const end = performance.now();
      if (end - start >= SEGMENT_MIN_MS) {
        let label: string;
        try {
          label = typeof name === "function" ? name() : name;
        } catch {
          label = "unknown";
        }
        this.segments.push({ name: label, start, end, ...(roomId ? { roomId } : {}) });
        if (this.segments.length > SEGMENT_CAPACITY) this.segments.shift();
      }
    }
  }

  /**
   * 主线程卡顿：定时器每 100 毫秒跳一次，晚到超过 stallThresholdMs 就记一条 kind=stall，
   * 名字是那段时间里跑得最久的同步代码（WebSocket 事件、HTTP 路由、定时任务），during 列出同时在做的其它事
   * （包括还没做完的 track() 操作）。电脑睡眠醒来那一下（晚到一分钟以上）不算。返回停止函数
   */
  watchStalls(): () => void {
    // 进程里共用一个检测定时器（测试里会同时建好几个 app），最后一个停了才停
    this.stallWatchers++;
    if (!this.stallTimer) {
      let last = performance.now();
      this.stallTimer = setInterval(() => {
        const now = performance.now();
        const late = now - last - STALL_TICK_MS;
        const since = last;
        last = now;
        if (late < this.settings.stallThresholdMs || late >= STALL_SUSPEND_MS) return;
        this.recordStall(since, now, late);
      }, STALL_TICK_MS);
      this.stallTimer.unref();
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      if (--this.stallWatchers > 0 || !this.stallTimer) return;
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    };
  }

  /** 记一次主线程卡顿：since～now 之间定时器没能按时跳，卡了 blockedMs */
  recordStall(since: number, now: number, blockedMs: number): boolean {
    const overlapping = this.segments
      .filter((segment) => segment.end > since && segment.start < now)
      .sort((a, b) => b.end - b.start - (a.end - a.start));
    const running = [...this.inflight.values()].filter((item) => item.start < now);
    const top = overlapping[0];
    const names = [
      ...overlapping.map((segment) => segment.name),
      ...running.map((item) => item.name),
    ];
    const name = top?.name ?? running[0]?.name ?? "unknown";
    const during = [...new Set(names)].filter((item) => item !== name).slice(0, 5);
    const roomId = top?.roomId ?? running.find((item) => item.roomId)?.roomId;
    // 定时器回调可能带着创建它时的调用来源，卡顿不归它：在来源之外记
    return this.context.exit(() =>
      this.record({
        kind: "stall",
        name,
        durationMs: blockedMs,
        ...(during.length ? { during } : {}),
        ...(roomId ? { roomId } : {}),
      }),
    );
  }

  /** 最近的慢操作，新的在前 */
  list(): SlowOperationsResponse {
    return { operations: [...this.entries].reverse(), ...this.settings };
  }

  clear(): void {
    this.entries = [];
    this.segments = [];
  }
}

/** 进程内共用一份：git 子进程这类没有 app 上下文的地方也能记 */
export const slowOps = new SlowOps();

/** git 只记子命令（跳过 -c 配置），不记分支名、路径等参数 */
export function gitOperationName(args: string[]): string {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-c" || arg === "-C") {
      index++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return `git ${arg}`;
  }
  return "git";
}
