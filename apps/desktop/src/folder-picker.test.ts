import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_DEFAULT_PATH,
  createPickFolderHandler,
  folderDialogDefaultPath,
  normalizePickFolderRequest,
  withTimeout,
} from "./folder-picker.js";

const HOME = path.resolve("/home/me");
const PROJECT = path.join(HOME, "proj");
const WORKSPACE = path.resolve("/work/repo");

describe("normalizePickFolderRequest", () => {
  it("只收字符串，去掉首尾空白", () => {
    expect(normalizePickFolderRequest({ defaultPath: " /work/repo " })).toEqual({
      defaultPath: "/work/repo",
    });
    expect(normalizePickFolderRequest({ defaultPath: "~" })).toEqual({ defaultPath: "~" });
  });

  it("不是字符串、空的、超过 4096 个字符、带 NUL：按没传处理", () => {
    for (const defaultPath of [undefined, null, 42, {}, ["/tmp"], "", "   ", "/a\0b"])
      expect(normalizePickFolderRequest({ defaultPath })).toEqual({});
    expect(normalizePickFolderRequest({ defaultPath: "/" + "x".repeat(MAX_DEFAULT_PATH) })).toEqual(
      {},
    );
    expect(
      normalizePickFolderRequest({ defaultPath: "/" + "x".repeat(MAX_DEFAULT_PATH - 1) }),
    ).toEqual({ defaultPath: "/" + "x".repeat(MAX_DEFAULT_PATH - 1) });
    for (const input of [null, undefined, "x", 1])
      expect(normalizePickFolderRequest(input)).toEqual({});
  });
});

describe("folderDialogDefaultPath", () => {
  const dirs = new Set([HOME, PROJECT, WORKSPACE, path.resolve("/work"), path.resolve("/")]);
  const isDirectory = vi.fn(async (target: string) => dirs.has(target));

  it("是存在的目录就用它（末尾的分隔符去掉）", async () => {
    for (const input of [WORKSPACE, WORKSPACE + path.sep])
      expect(await folderDialogDefaultPath({ defaultPath: input, home: HOME, isDirectory })).toBe(
        WORKSPACE,
      );
    expect(
      await folderDialogDefaultPath({ defaultPath: path.resolve("/"), home: HOME, isDirectory }),
    ).toBe(path.resolve("/"));
  });

  it("~、~/、~\\ 展开成主目录", async () => {
    for (const [input, expected] of [
      ["~", HOME],
      ["~/", HOME],
      ["~/proj", PROJECT],
      ["~\\proj", PROJECT],
    ] as const)
      expect(await folderDialogDefaultPath({ defaultPath: input, home: HOME, isDirectory })).toBe(
        expected,
      );
  });

  it("不存在就往上找，用最近一个存在的上级", async () => {
    expect(
      await folderDialogDefaultPath({
        defaultPath: path.join(WORKSPACE, "gone", "deeper"),
        home: HOME,
        isDirectory,
      }),
    ).toBe(WORKSPACE);
    expect(
      await folderDialogDefaultPath({ defaultPath: "~/proj/new-app", home: HOME, isDirectory }),
    ).toBe(PROJECT);
    // 先规整：.. 和多余的分隔符不留在路径里
    expect(
      await folderDialogDefaultPath({
        defaultPath: path.join(WORKSPACE, "a") + "/../gone//x",
        home: HOME,
        isDirectory,
      }),
    ).toBe(WORKSPACE);
  });

  it("查的时候出错（没权限、是文件）也接着往上找", async () => {
    const failing = vi.fn(async (target: string) => {
      if (target === path.join(WORKSPACE, "locked")) throw new Error("EACCES");
      return dirs.has(target);
    });
    expect(
      await folderDialogDefaultPath({
        defaultPath: path.join(WORKSPACE, "locked"),
        home: HOME,
        isDirectory: failing,
      }),
    ).toBe(WORKSPACE);
  });

  it("没传、相对路径、~user、一路查到根都不是目录：用主目录", async () => {
    for (const defaultPath of [undefined, "", "  ", "relative/dir", "~other/proj"])
      expect(await folderDialogDefaultPath({ defaultPath, home: HOME, isDirectory })).toBe(HOME);
    // 相对路径不去查：主进程的当前目录下碰巧有同名目录也不用
    const everything = vi.fn(async () => true);
    for (const defaultPath of ["relative/dir", ".", "~other/proj"])
      expect(
        await folderDialogDefaultPath({ defaultPath, home: HOME, isDirectory: everything }),
      ).toBe(HOME);
    expect(everything).not.toHaveBeenCalled();
    const nothing = vi.fn<(target: string) => Promise<boolean>>(async () => false);
    expect(
      await folderDialogDefaultPath({ defaultPath: WORKSPACE, home: HOME, isDirectory: nothing }),
    ).toBe(HOME);
    // 一直查到根为止，不会转圈
    expect(nothing.mock.calls.map(([target]) => target)).toEqual([
      WORKSPACE,
      path.dirname(WORKSPACE),
      path.dirname(path.dirname(WORKSPACE)),
    ]);
  });

  describe("Windows 的路径", () => {
    const win = path.win32;
    const winHome = "C:\\Users\\me";
    const winDirs = new Set([
      "C:\\",
      winHome,
      "C:\\Users\\me\\proj",
      "D:\\",
      "D:\\Projects",
      "\\\\server\\share\\",
      "\\\\server\\share\\team",
    ]);
    const winIsDirectory = async (target: string) => winDirs.has(target);
    const pick = (defaultPath: string) =>
      folderDialogDefaultPath({
        defaultPath,
        home: winHome,
        isDirectory: winIsDirectory,
        pathApi: win,
      });

    it("盘符路径、正斜杠、UNC 共享", async () => {
      expect(await pick("D:\\Projects")).toBe("D:\\Projects");
      expect(await pick("D:/Projects/")).toBe("D:\\Projects");
      expect(await pick("\\\\server\\share\\team")).toBe("\\\\server\\share\\team");
    });

    it("~\\ 和 ~/ 展开成主目录", async () => {
      expect(await pick("~\\proj")).toBe("C:\\Users\\me\\proj");
      expect(await pick("~/proj")).toBe("C:\\Users\\me\\proj");
    });

    it("往上找到盘根、共享根为止", async () => {
      expect(await pick("D:\\Projects\\new\\app")).toBe("D:\\Projects");
      expect(await pick("D:\\gone")).toBe("D:\\");
      expect(await pick("\\\\server\\share\\gone\\x")).toBe("\\\\server\\share\\");
    });

    it("盘不在（没插的 U 盘）、只写了盘符没写根、相对路径：用主目录", async () => {
      expect(await pick("E:\\Projects\\app")).toBe(winHome);
      expect(await pick("D:Projects")).toBe(winHome);
      expect(await pick("Projects\\app")).toBe(winHome);
      expect(await pick("\\\\other\\share\\x")).toBe(winHome);
    });
  });
});

describe("withTimeout", () => {
  it("按时回来用结果，超时或出错用兜底", async () => {
    expect(await withTimeout(Promise.resolve("a"), "home", 50)).toBe("a");
    expect(await withTimeout(Promise.reject(new Error("x")), "home", 50)).toBe("home");
    expect(await withTimeout(new Promise<string>(() => {}), "home", 5)).toBe("home");
  });
});

describe("createPickFolderHandler", () => {
  type Event = { sender: { id: number }; ok: boolean };
  function setup(overrides: Partial<Parameters<typeof createPickFolderHandler<Event>>[0]> = {}) {
    const showDialog = vi.fn(async () => ({ canceled: false, filePaths: [PROJECT] }));
    const isDirectory = vi.fn(async (target: string) => target === WORKSPACE || target === HOME);
    const handler = createPickFolderHandler<Event>({
      trusted: (event) => event.ok,
      home: () => HOME,
      isDirectory,
      title: () => "选择文件夹",
      showDialog,
      ...overrides,
    });
    return { handler, showDialog, isDirectory };
  }
  const ok = (): Event => ({ sender: { id: 1 }, ok: true });

  it("不可信来源直接拒绝，不开对话框", async () => {
    const { handler, showDialog } = setup();
    await expect(
      handler({ sender: { id: 1 }, ok: false }, { defaultPath: WORKSPACE }),
    ).rejects.toThrow("Forbidden");
    expect(showDialog).not.toHaveBeenCalled();
  });

  it("从网页给的目录打开，返回选中的第一个文件夹", async () => {
    const showDialog = vi.fn(async () => ({ canceled: false, filePaths: [PROJECT, WORKSPACE] }));
    const { handler } = setup({ showDialog });
    expect(await handler(ok(), { defaultPath: WORKSPACE })).toEqual({
      canceled: false,
      path: PROJECT,
    });
    expect(showDialog).toHaveBeenCalledWith(expect.anything(), {
      title: "选择文件夹",
      defaultPath: WORKSPACE,
    });
  });

  it("没传、坏输入、不存在：从最近的上级或主目录打开", async () => {
    const { handler, showDialog, isDirectory } = setup();
    await handler(ok(), {});
    await handler(ok(), null);
    await handler(ok(), { defaultPath: 42 });
    await handler(ok(), { defaultPath: "x".repeat(MAX_DEFAULT_PATH + 1) });
    // 没传、坏输入不去查
    expect(isDirectory).not.toHaveBeenCalled();
    await handler(ok(), { defaultPath: path.join(WORKSPACE, "new-app") });
    expect(showDialog.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { title: "选择文件夹", defaultPath: HOME },
      { title: "选择文件夹", defaultPath: HOME },
      { title: "选择文件夹", defaultPath: HOME },
      { title: "选择文件夹", defaultPath: HOME },
      { title: "选择文件夹", defaultPath: WORKSPACE },
    ]);
  });

  it("取消、没选、或者对话框关上时页面已经不可信：canceled，不带路径", async () => {
    const canceled = setup({
      showDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    });
    expect(await canceled.handler(ok(), {})).toEqual({ canceled: true });
    const empty = setup({ showDialog: vi.fn(async () => ({ canceled: false, filePaths: [] })) });
    expect(await empty.handler(ok(), {})).toEqual({ canceled: true });

    const event = ok();
    const navigated = setup({
      showDialog: vi.fn(async () => {
        event.ok = false;
        return { canceled: false, filePaths: [PROJECT] };
      }),
    });
    expect(await navigated.handler(event, {})).toEqual({ canceled: true });
  });

  it("同一页面已经开着对话框时不叠第二个，关上之后可以再开", async () => {
    type Picked = { canceled: boolean; filePaths: string[] };
    let release!: (value: Picked) => void;
    const showDialog = vi.fn(() => new Promise<Picked>((resolve) => (release = resolve)));
    const { handler } = setup({ showDialog });
    const first = handler(ok(), {});
    await vi.waitFor(() => expect(showDialog).toHaveBeenCalledTimes(1));
    expect(await handler(ok(), {})).toEqual({ canceled: true });
    expect(showDialog).toHaveBeenCalledTimes(1);
    release({ canceled: false, filePaths: [PROJECT] });
    expect(await first).toEqual({ canceled: false, path: PROJECT });
    const again = handler(ok(), {});
    await vi.waitFor(() => expect(showDialog).toHaveBeenCalledTimes(2));
    release({ canceled: true, filePaths: [] });
    expect(await again).toEqual({ canceled: true });
  });

  it("查起始目录卡住（断开的网络盘）：到时从主目录打开；没查完之前不再查", async () => {
    let blocked = true;
    let unblock!: (value: boolean) => void;
    const isDirectory = vi.fn(
      (target: string) =>
        new Promise<boolean>((resolve) => {
          if (blocked && target.startsWith(path.resolve("/net"))) unblock = resolve;
          else resolve(target === WORKSPACE);
        }),
    );
    const { handler, showDialog } = setup({ isDirectory, timeoutMs: 10 });
    const dialogPath = () => (showDialog.mock.calls.at(-1) as unknown[])[1];

    expect(await handler(ok(), { defaultPath: path.resolve("/net/share/proj") })).toEqual({
      canceled: false,
      path: PROJECT,
    });
    expect(dialogPath()).toEqual({ title: "选择文件夹", defaultPath: HOME });
    expect(isDirectory).toHaveBeenCalledTimes(1);

    // 还卡着：不再查，直接从主目录打开
    await handler(ok(), { defaultPath: WORKSPACE });
    expect(isDirectory).toHaveBeenCalledTimes(1);
    expect(dialogPath()).toEqual({ title: "选择文件夹", defaultPath: HOME });

    // 那次回来了（不是目录，接着往上查完）以后照常查
    blocked = false;
    unblock(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await handler(ok(), { defaultPath: WORKSPACE });
    expect(dialogPath()).toEqual({ title: "选择文件夹", defaultPath: WORKSPACE });
  });
});
