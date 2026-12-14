/**
 * 房间工作区、Agent 工作目录的「选择文件夹…」在桌面端弹系统自己的选文件夹窗口（访达 / 资源管理器）：
 * 所有盘、桌面、最近用过的位置、新建文件夹都在里面，不用在网页里一层层点。
 *
 * 安全边界：
 * - 只给本机 Hive 的页面（trusted 按 senderFrame 校验），别的一律拒绝。
 * - 网页可以给起始目录（输入框里现在填的路径），只用来决定对话框打开在哪：
 *   主进程只查它和它的上级是不是目录，不读、不列内容。本机 Hive 的页面本来就能经
 *   /api/local/directories 列目录，这里不多给它什么。
 * - 交回网页的只有用户在对话框里亲手选的那个文件夹的绝对路径；对话框关上时页面已经跳走就什么都不交。
 * - 同一页面同时只开一个对话框。
 */
import path from "node:path";

/** 起始目录最长收多少个字符，再长按没传处理 */
export const MAX_DEFAULT_PATH = 4096;

/** 起始目录最多等多久：断开的网络盘查一次可能卡几十秒，等不到就从主目录打开 */
export const DEFAULT_PATH_TIMEOUT_MS = 1500;

export type PickFolderRequest = { defaultPath?: string | null };

export type PickFolderResult = { canceled: boolean; path?: string };

/** 网页传来的起始目录：不是字符串、空的、太长、带 NUL 的按没传处理 */
export function normalizePickFolderRequest(input: unknown): { defaultPath?: string } {
  const value = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const raw = value.defaultPath;
  if (typeof raw !== "string" || raw.length > MAX_DEFAULT_PATH || raw.includes("\0")) return {};
  const trimmed = raw.trim();
  return trimmed ? { defaultPath: trimmed } : {};
}

/**
 * 对话框从哪打开：网页给的路径先展开 ~、~/、~\，是存在的目录就用它；
 * 不存在就往上找，用最近一个存在的上级目录；相对路径、都找不到、查出错就用主目录。
 * pathApi 默认跟着本机系统，测试里换成 path.win32 验 Windows 的路径。
 */
export async function folderDialogDefaultPath(options: {
  defaultPath: string | undefined;
  home: string;
  isDirectory: (target: string) => Promise<boolean>;
  pathApi?: path.PlatformPath;
}): Promise<string> {
  const p = options.pathApi ?? path;
  const raw = options.defaultPath?.trim();
  if (!raw) return options.home;
  const expanded =
    raw === "~" ? options.home : /^~[\\/]/.test(raw) ? p.join(options.home, raw.slice(2)) : raw;
  if (!p.isAbsolute(expanded)) return options.home;
  // 规整掉 ..、多余的分隔符和末尾的分隔符（盘根、共享根这种根目录留着）
  let current = p.normalize(expanded);
  const root = p.parse(current).root;
  while (current.length > root.length && current.endsWith(p.sep)) current = current.slice(0, -1);
  for (;;) {
    try {
      if (await options.isDirectory(current)) return current;
    } catch {
      // 不存在、没权限、不是目录：接着往上找
    }
    const parent = p.dirname(current);
    if (parent === current) return options.home;
    current = parent;
  }
}

/** 超时就用主目录：查起始目录不能让对话框迟迟弹不出来 */
export function withTimeout<T>(work: Promise<T>, fallback: T, ms: number): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export type PickFolderDialog = (options: {
  title: string;
  defaultPath: string;
}) => Promise<{ canceled: boolean; filePaths: string[] }>;

/**
 * IPC 处理：来源不可信直接拒绝；同一页面同时只开一个对话框；对话框关上时页面已经跳走就什么都不交。
 * 依赖都从外面传进来，主进程接 Electron，测试里替换掉。
 */
export function createPickFolderHandler<E extends { sender: { id: number } }>(deps: {
  trusted: (event: E) => boolean;
  home: () => string;
  isDirectory: (target: string) => Promise<boolean>;
  title: () => string;
  showDialog: (event: E, options: Parameters<PickFolderDialog>[0]) => ReturnType<PickFolderDialog>;
  pathApi?: path.PlatformPath;
  timeoutMs?: number;
}): (event: E, input: unknown) => Promise<PickFolderResult> {
  const picking = new Set<number>();
  // 还没查完的起始目录。上一次超时了还没回来（断开的网络盘）时不再查，直接从主目录打开，
  // 免得连点几次把主进程查文件的线程都卡在那个盘上
  let checking: Promise<string> | undefined;
  return async (event, input) => {
    if (!deps.trusted(event)) throw new Error("Forbidden");
    const senderId = event.sender.id;
    if (picking.has(senderId)) return { canceled: true };
    picking.add(senderId);
    try {
      const request = normalizePickFolderRequest(input);
      const home = deps.home();
      let defaultPath = home;
      if (request.defaultPath && !checking) {
        const lookup = folderDialogDefaultPath({
          defaultPath: request.defaultPath,
          home,
          isDirectory: deps.isDirectory,
          ...(deps.pathApi ? { pathApi: deps.pathApi } : {}),
        });
        checking = lookup;
        void lookup
          .finally(() => {
            if (checking === lookup) checking = undefined;
          })
          .catch(() => undefined);
        defaultPath = await withTimeout(lookup, home, deps.timeoutMs ?? DEFAULT_PATH_TIMEOUT_MS);
      }
      const picked = await deps.showDialog(event, { title: deps.title(), defaultPath });
      const chosen = picked.filePaths[0];
      if (picked.canceled || !chosen || !deps.trusted(event)) return { canceled: true };
      return { canceled: false, path: chosen };
    } finally {
      picking.delete(senderId);
    }
  };
}
