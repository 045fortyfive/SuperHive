/**
 * 同时最多跑 max 个异步任务，多出来的按先来先跑排队。任务出错不占着名额：结束（成功或失败）就放下一个。
 * 用在探测本机 Agent CLI 的 `--version` 上：每个都要起一个完整的 Node（或别的运行时），十几个同时起会让
 * CPU 和内存一下子飙高，有的还会因此超时、被误判成跑不起来。
 */
export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

export function limiter(max: number): Limiter {
  const limit = Math.max(1, Math.floor(max));
  let running = 0;
  const waiting: Array<() => void> = [];
  // 名额直接交给排在最前的那个（不先放回去）：不然它还没醒，新来的就可能插队把名额占了，同时在跑的超过上限
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await task();
    } finally {
      release();
    }
  };
}
