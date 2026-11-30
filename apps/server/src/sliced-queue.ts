/**
 * 分片执行的任务队列：按先后顺序执行，每一片最多占用主线程 sliceMs，用完就让出一拍（setImmediate），
 * 让事件循环先去接新连接、处理别的请求，再接着做剩下的。
 *
 * 用在 WebSocket 加入房间上：Server 换代后十来个 Agent 同时重连、每个进二十多个房间，两百多个加入
 * 在同一轮 I/O 里一口气算快照，主线程会被占住一两秒；macOS 的监听队列只有 128，期间新来的连接
 * （Agent 补拉消息、网页、Hive MCP）直接被重置（ECONNRESET），重试又让这一波拖得更久。
 */
export type SlicedQueueOptions = {
  /** 每一片最多执行多久（毫秒），默认 15 */
  sliceMs?: number;
  /** 测试注入 */
  now?: () => number;
  defer?: (run: () => void) => void;
  onError?: (error: unknown) => void;
};

export class SlicedQueue {
  private readonly tasks: Array<() => void> = [];
  private scheduled = false;
  private readonly sliceMs: number;
  private readonly now: () => number;
  private readonly defer: (run: () => void) => void;
  private readonly onError: (error: unknown) => void;

  constructor(options: SlicedQueueOptions = {}) {
    this.sliceMs = options.sliceMs ?? 15;
    this.now = options.now ?? (() => performance.now());
    this.defer = options.defer ?? ((run) => setImmediate(run));
    this.onError = options.onError ?? (() => undefined);
  }

  get size(): number {
    return this.tasks.length;
  }

  push(task: () => void): void {
    this.tasks.push(task);
    if (this.scheduled) return;
    this.scheduled = true;
    this.defer(() => this.drain());
  }

  private drain(): void {
    const until = this.now() + this.sliceMs;
    // 至少执行一个：单个任务超过一片也要往前走
    do {
      const task = this.tasks.shift();
      if (!task) break;
      try {
        task();
      } catch (error) {
        this.onError(error);
      }
    } while (this.tasks.length > 0 && this.now() < until);
    if (this.tasks.length > 0) this.defer(() => this.drain());
    else this.scheduled = false;
  }
}
