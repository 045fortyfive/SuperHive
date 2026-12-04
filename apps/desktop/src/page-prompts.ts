/**
 * 主进程要问人、要「检查新版本…」时，交给主窗口里的网页用它自己的弹窗和更新卡片显示，不弹系统对话框
 * （系统对话框不跟主题、样子和网页不一样）。网页的确认弹窗是 confirmAction，检查更新和状态栏的「检查更新」同一套。
 *
 * 什么时候交给网页：主窗口在，网页说过「画好了」（appReady；老网页没有这个接口时由载入后的兜底计时代替），
 * 并且网页在接（preload 的 prompts.onRequest 登记过）。
 * - 网页还没画好（刚启动、刷新、换代重连）：先排队，画好了再问。加载画面盖在网页上面，这时在网页里弹也看不见；
 * - 问到一半网页刷新或崩溃：没回答的重新排队，新页面画好了再问一遍；
 *
 * 退回系统对话框（ask 返回 handled:false，由调用方自己弹）只有这几种，都是网页里确实弹不出来的：
 * 1. 没有主窗口：应用刚启动还没建窗口，或者窗口已经销毁；
 * 2. 加载画面停在出错页上（本机 Hive 没起来、被停掉）：网页被盖住，要等人点「重试」，不能让请求一直挂着没反应；
 * 3. 网页画好了却没人接：连的是老版本 Hive 的网页，不认这个接口；
 * 4. 网页回答「不认这种请求」（unsupported）。
 *
 * 这里只有不碰 Electron 的状态，方便单测；和窗口、IPC 打交道的部分在 main.ts。
 */
import { PAGE_PROMPT_RESULTS, type PagePrompt, type PagePromptResult } from "./ipc-contract.js";

/** 不带 id 的请求，id 由这里发 */
export type PagePromptRequest = PagePrompt extends infer P
  ? P extends unknown
    ? Omit<P, "id">
    : never
  : never;

export type PromptOutcome =
  /** 网页处理了：点了哪个（确认弹窗），或者已经开始检查更新 */
  | { handled: true; result: Exclude<PagePromptResult, "unsupported"> }
  /** 网页里弹不出来，调用方退回系统对话框 */
  | { handled: false };

type Pending = { prompt: PagePrompt; resolve: (outcome: PromptOutcome) => void };

export class PagePrompts {
  private nextId = 1;
  /** 网页登记了几次在接（React 严格模式会先登记、取消、再登记，按次数算） */
  private listeners = 0;
  private state: "loading" | "ready" | "failed" = "loading";
  private disposed = false;
  /** 等网页画好再问的 */
  private queue: Pending[] = [];
  /** 已经发给网页、还没回答的 */
  private inflight = new Map<number, Pending>();

  constructor(
    private readonly options: {
      /** 发给主窗口里的网页；发不出去（窗口没了、在销毁）返回 false */
      send: (prompt: PagePrompt) => boolean;
      hasWindow: () => boolean;
    },
  ) {}

  /** 问一次；网页里弹不出来时 handled 为 false，调用方自己退回系统对话框 */
  ask(request: PagePromptRequest): Promise<PromptOutcome> {
    if (this.disposed) return Promise.resolve({ handled: true, result: "canceled" });
    if (!this.options.hasWindow() || this.state === "failed") {
      return Promise.resolve({ handled: false });
    }
    return new Promise((resolve) => {
      const pending = { prompt: { ...request, id: this.nextId++ } as PagePrompt, resolve };
      if (this.state === "loading") this.queue.push(pending);
      else if (this.listeners > 0) this.deliver(pending);
      else resolve({ handled: false });
    });
  }

  /** 网页登记 / 取消登记在接 */
  listen(on: boolean): void {
    this.listeners = on ? this.listeners + 1 : Math.max(0, this.listeners - 1);
    if (on && this.state === "ready") this.flush();
  }

  /** 网页画好了：排着的交给网页；网页没在接（老网页）就全部退回 */
  ready(): void {
    if (this.state !== "loading") return;
    this.state = "ready";
    this.flush();
  }

  /**
   * 网页要重新加载（刷新、换地址、崩溃）：等新页面登记、画好。问到一半的重新排队、画好后再问一遍；
   * 排队期间旧页面迟到的回答对不上号，不算数
   */
  reset(): void {
    this.listeners = 0;
    this.state = "loading";
    this.queue = [...this.inflight.values(), ...this.queue];
    this.inflight.clear();
  }

  /** 加载画面停在出错页上：网页被盖住，排着的都退回系统对话框；重新加载（reset）后恢复 */
  fail(): void {
    this.state = "failed";
    this.fallbackAll();
  }

  /** 主窗口没了：排着的、问到一半的都退回系统对话框 */
  windowGone(): void {
    this.listeners = 0;
    this.state = "loading";
    this.fallbackAll();
  }

  /** 退出应用：没回答的当取消，不再弹任何框 */
  dispose(): void {
    this.disposed = true;
    for (const pending of [...this.inflight.values(), ...this.queue])
      pending.resolve({ handled: true, result: "canceled" });
    this.inflight.clear();
    this.queue = [];
  }

  /** 网页交回的回答：形状不对、对不上号的不理，同一条只认第一次 */
  answer(input: unknown): void {
    if (!input || typeof input !== "object") return;
    const { id, result } = input as { id?: unknown; result?: unknown };
    if (typeof id !== "number" || !PAGE_PROMPT_RESULTS.includes(result as PagePromptResult)) return;
    const pending = this.inflight.get(id);
    if (!pending) return;
    this.inflight.delete(id);
    pending.resolve(
      result === "unsupported"
        ? { handled: false }
        : { handled: true, result: result as Exclude<PagePromptResult, "unsupported"> },
    );
  }

  private flush(): void {
    const queued = this.queue;
    this.queue = [];
    for (const pending of queued) {
      if (this.listeners > 0) this.deliver(pending);
      else pending.resolve({ handled: false });
    }
  }

  private deliver(pending: Pending): void {
    this.inflight.set(pending.prompt.id, pending);
    if (this.options.send(pending.prompt)) return;
    this.inflight.delete(pending.prompt.id);
    pending.resolve({ handled: false });
  }

  private fallbackAll(): void {
    const all = [...this.inflight.values(), ...this.queue];
    this.inflight.clear();
    this.queue = [];
    for (const pending of all) pending.resolve({ handled: false });
  }
}
