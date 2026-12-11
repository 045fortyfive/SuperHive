import { randomUUID } from "node:crypto";

/**
 * 等 Bridge 回一条带 requestId 的事件（见 agent.new-session）：一次请求一个 requestId，
 * 超时、连接断开、发不出去都按失败收尾。owner 是发给的那条连接，只认它回的。
 */

export class BridgeRequests<T> {
  private readonly pending = new Map<
    string,
    {
      owner: object;
      resolve: (value: T) => void;
      reject: (error: BridgeRequestError) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly what: string,
    private readonly timeoutMs: number,
  ) {}

  /** send 把 requestId 发出去；返回 Bridge 的回答 */
  request(owner: object, send: (requestId: string) => void): Promise<T> {
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new BridgeRequestError(this.what, "timeout"));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { owner, resolve, reject, timer });
      try {
        send(requestId);
      } catch (error) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(new BridgeRequestError(this.what, "sendFailed", { cause: error }));
      }
    });
  }

  /** Bridge 回了：只认发给它的那条连接回的。返回认没认 */
  resolve(owner: object, requestId: string, value: T): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.owner !== owner) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(value);
    return true;
  }

  /** 连接断开：发给它、还没回的都按失败收尾 */
  dropFor(owner: object): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.owner !== owner) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.reject(new BridgeRequestError(this.what, "disconnected"));
    }
  }
}

export class BridgeRequestError extends Error {
  constructor(
    readonly what: string,
    readonly reason: "timeout" | "disconnected" | "sendFailed",
    options?: ErrorOptions,
  ) {
    super(`${what} ${reason}`, options);
  }
}
