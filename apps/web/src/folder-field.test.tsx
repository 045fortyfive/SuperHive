// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalDirectoryListing } from "@superhive/protocol";
import { breadcrumbs, FolderBrowser, FolderField, folderName } from "./folder-field";

afterEach(() => {
  cleanup();
  delete window.superhiveDesktop;
});

const defaults = { launch: "C:\\Users\\rd", home: "C:\\Users\\rd" };

function listing(overrides: Partial<LocalDirectoryListing>): LocalDirectoryListing {
  return { path: "C:\\", parent: null, entries: [], truncated: false, defaults, ...overrides };
}

const noop = () => () => undefined;

/** 装一个桌面端：只给选文件夹需要的那几样，其余能力不在 */
function installDesktop(pick: (request: { defaultPath?: string | null }) => Promise<unknown>) {
  window.superhiveDesktop = {
    version: 1,
    platform: "darwin",
    terminal: {
      create: noop,
      write: noop,
      resize: noop,
      kill: noop,
      onData: noop,
      onExit: noop,
      onNewRequest: noop,
    },
    folders: { pick },
  } as unknown as NonNullable<typeof window.superhiveDesktop>;
}

/** 受控用法：和房间设置、接入表单里一样，值放在外面的 state 里 */
function Field(props: Partial<Parameters<typeof FolderField>[0]> & { initial?: string }) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <>
      <FolderField
        label="工作区"
        emptyText="没设置：每个 Agent 用自己的文件夹"
        {...props}
        value={value}
        onChange={(next) => {
          setValue(next);
          props.onChange?.(next);
        }}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

describe("文件夹卡片上的名字和顶上的路径", () => {
  it("卡片大字是最后一段；盘根写盘符，~ 写主文件夹", () => {
    expect(folderName("D:\\Projects\\my-app")).toBe("my-app");
    expect(folderName("/Users/rd/Coding/hive/")).toBe("hive");
    expect(folderName("c:\\")).toBe("C:");
    expect(folderName("~")).toBe("主文件夹");
    expect(folderName("/")).toBe("/");
  });

  it("主文件夹里从「主文件夹」开始，Windows 别的盘从「此电脑 › D:」开始", () => {
    expect(
      breadcrumbs(
        listing({ path: "/Users/rd/Coding/hive", defaults: { launch: "/", home: "/Users/rd" } }),
      ),
    ).toEqual([
      { label: "主文件夹", path: "/Users/rd" },
      { label: "Coding", path: "/Users/rd/Coding" },
      { label: "hive", path: "/Users/rd/Coding/hive" },
    ]);
    expect(breadcrumbs(listing({ path: "D:\\Projects\\app" }))).toEqual([
      { label: "此电脑", drives: true },
      { label: "D:", path: "D:\\" },
      { label: "Projects", path: "D:\\Projects" },
      { label: "app", path: "D:\\Projects\\app" },
    ]);
    expect(
      breadcrumbs(listing({ path: "/srv/data", defaults: { launch: "/", home: "/home/rd" } })),
    ).toEqual([
      { label: "/", path: "/" },
      { label: "srv", path: "/srv" },
      { label: "data", path: "/srv/data" },
    ]);
    expect(breadcrumbs(listing({ path: "", drives: true }))).toEqual([
      { label: "此电脑", drives: true },
    ]);
    // /Users/rdx 不在 /Users/rd 里面
    expect(
      breadcrumbs(listing({ path: "/Users/rdx", defaults: { launch: "/", home: "/Users/rd" } }))[0],
    ).toEqual({ label: "/", path: "/" });
  });
});

describe("页面里的选文件夹", () => {
  it("Windows：点「此电脑」换到 D 盘，盘根不能选，进到文件夹后按钮写明文件夹名", async () => {
    const user = userEvent.setup();
    const load = vi.fn(async (target?: string, options?: { drives?: boolean }) => {
      if (options?.drives) {
        return listing({
          path: "",
          drives: true,
          entries: [
            { name: "C:", path: "C:\\" },
            { name: "D:", path: "D:\\" },
          ],
        });
      }
      if (target === "D:\\Projects") {
        return listing({ path: "D:\\Projects", parent: "D:\\", entries: [] });
      }
      if (target === "D:\\") {
        return listing({
          path: "D:\\",
          drivesAbove: true,
          entries: [{ name: "Projects", path: "D:\\Projects" }],
        });
      }
      return listing({
        path: defaults.home,
        parent: "C:\\Users",
        entries: [{ name: "Coding", path: "C:\\Users\\rd\\Coding" }],
        places: { desktop: "C:\\Users\\rd\\Desktop", documents: "C:\\Users\\rd\\Documents" },
      });
    });
    const onPick = vi.fn();
    render(<FolderBrowser load={load} value="" onPick={onPick} onClose={() => undefined} />);

    await screen.findByText("Coding");
    const places = screen.getByRole("toolbar", { name: "常用位置" });
    expect(
      within(places)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["主文件夹", "桌面", "文档", "此电脑"]);
    // 已经在主文件夹：快捷位置里它是按下的，按钮直接能用
    expect(
      within(places).getByRole("button", { name: "主文件夹" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.getByRole("button", { name: "用「rd」这个文件夹" })).toBeTruthy();

    await user.click(within(places).getByRole("button", { name: "此电脑" }));
    expect(load).toHaveBeenLastCalledWith(undefined, { drives: true });
    await screen.findByText("先点一个盘，再进到要用的文件夹。");
    // 「此电脑」不是文件夹，选不了
    expect(
      (screen.getByRole("button", { name: "用这个文件夹" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: "D:" }));
    await screen.findByText("Projects");
    expect(load).toHaveBeenLastCalledWith("D:\\", undefined);
    expect(
      screen.getByText("这是整个盘的最上面一层，不能直接用，点进一个文件夹再选。"),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "用这个文件夹" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: "Projects" }));
    const choose = await screen.findByRole("button", { name: "用「Projects」这个文件夹" });
    expect(
      screen.queryByText("这是整个盘的最上面一层，不能直接用，点进一个文件夹再选。"),
    ).toBeNull();
    // 顶上的路径能点回去
    const crumbs = screen.getByRole("navigation", { name: "当前位置" });
    expect(crumbs.textContent).toBe("此电脑›D:›Projects");
    await user.click(choose);
    expect(onPick).toHaveBeenCalledWith("D:\\Projects");

    await user.click(within(crumbs).getByRole("button", { name: "D:" }));
    expect(load).toHaveBeenLastCalledWith("D:\\", undefined);
  });

  it("「此电脑」查得慢，等不及又点了「主文件夹」：晚回来的此电脑不会把主文件夹盖掉", async () => {
    const user = userEvent.setup();
    let drives: (value: LocalDirectoryListing) => void = () => undefined;
    const load = vi.fn((target?: string, options?: { drives?: boolean }) => {
      if (options?.drives)
        return new Promise<LocalDirectoryListing>((resolve) => {
          drives = resolve;
        });
      if (target === defaults.home)
        return Promise.resolve(
          listing({
            path: defaults.home,
            parent: "C:\\Users",
            entries: [{ name: "Coding", path: "C:\\Users\\rd\\Coding" }],
          }),
        );
      return Promise.resolve(
        listing({ drivesAbove: true, entries: [{ name: "Users", path: "C:\\Users" }] }),
      );
    });
    render(
      <FolderBrowser load={load} value="C:\" onPick={() => undefined} onClose={() => undefined} />,
    );
    await screen.findByText("Users");
    const places = screen.getByRole("toolbar", { name: "常用位置" });
    await user.click(within(places).getByRole("button", { name: "此电脑" }));
    await user.click(within(places).getByRole("button", { name: "主文件夹" }));
    await screen.findByText("Coding");
    drives(listing({ path: "", drives: true, entries: [{ name: "D:", path: "D:\\" }] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("Coding")).toBeTruthy();
    expect(screen.queryByText("先点一个盘，再进到要用的文件夹。")).toBeNull();
  });

  it("「此电脑」一个盘都没查到：告诉人可以直接填路径", async () => {
    const load = vi.fn(async () => listing({ path: "", drives: true, entries: [] }));
    render(
      <FolderBrowser load={load} value="" onPick={() => undefined} onClose={() => undefined} />,
    );
    expect(
      await screen.findByText("没找到能打开的盘，可以点下面的「手动输入路径」填完整路径。"),
    ).toBeTruthy();
  });

  it("macOS、Linux：「整台电脑」打开 /，能走到主文件夹以外（外接盘、/srv）；Hive 不在主文件夹里启动时多一个「启动 Hive 的文件夹」", async () => {
    const user = userEvent.setup();
    const posix = { launch: "/Users/rd/Coding/hive", home: "/Users/rd" };
    const load = vi.fn(async (target?: string) =>
      target === "/"
        ? listing({
            path: "/",
            parent: null,
            entries: [{ name: "Volumes", path: "/Volumes" }],
            defaults: posix,
          })
        : listing({
            path: "/Users/rd",
            parent: "/Users",
            entries: [{ name: "Coding", path: "/Users/rd/Coding" }],
            defaults: posix,
            places: { downloads: "/Users/rd/Downloads" },
          }),
    );
    render(
      <FolderBrowser load={load} value="" onPick={() => undefined} onClose={() => undefined} />,
    );
    await screen.findByText("Coding");
    const places = screen.getByRole("toolbar", { name: "常用位置" });
    expect(
      within(places)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["主文件夹", "下载", "整台电脑", "启动 Hive 的文件夹"]);
    await user.click(within(places).getByRole("button", { name: "整台电脑" }));
    await screen.findByText("Volumes");
    expect(load).toHaveBeenLastCalledWith("/", undefined);
    // / 当不了工作目录
    expect(
      screen.getByText("这是整台电脑的最上面一层，不能直接用，点进一个文件夹再选。"),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "用这个文件夹" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("原来的文件夹打不开了（被删了、手输了相对路径）：说一声，从默认位置开始选，不卡在空面板上", async () => {
    const load = vi.fn(async (target?: string) => {
      if (target) throw new Error("目录不存在：/Users/rd/gone");
      return listing({
        path: "/Users/rd",
        parent: "/Users",
        entries: [{ name: "Coding", path: "/Users/rd/Coding" }],
        defaults: { launch: "/Users/rd", home: "/Users/rd" },
      });
    });
    render(
      <FolderBrowser
        load={load}
        value="/Users/rd/gone"
        onPick={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText("Coding")).toBeTruthy();
    expect(
      screen.getByText("原来的文件夹「/Users/rd/gone」打不开了，先从默认位置开始选。"),
    ).toBeTruthy();
    expect(screen.getByRole("toolbar", { name: "常用位置" })).toBeTruthy();
    expect(screen.queryByText("加载中…")).toBeNull();
    expect(load).toHaveBeenLastCalledWith(undefined, undefined);
  });

  it("一个子文件夹都没有：照实说", async () => {
    const load = vi.fn(async () =>
      listing({
        path: "/Users/rd/empty",
        parent: "/Users/rd",
        defaults: { launch: "/", home: "/Users/rd" },
      }),
    );
    render(
      <FolderBrowser
        load={load}
        value="/Users/rd/empty"
        onPick={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText("这里面没有文件夹")).toBeTruthy();
    expect(screen.getByRole("button", { name: "用「empty」这个文件夹" })).toBeTruthy();
  });
});

describe("文件夹卡片", () => {
  it("桌面端：点「选择文件夹…」弹系统窗口，选好的文件夹显示在卡片上；取消什么都不改", async () => {
    const user = userEvent.setup();
    const pick = vi
      .fn()
      .mockResolvedValueOnce({ canceled: false, path: "/Users/rd/Coding/hive" })
      .mockResolvedValueOnce({ canceled: true });
    installDesktop(pick);
    const load = vi.fn();
    render(<Field load={load} optional />);

    expect(screen.getByText("没设置：每个 Agent 用自己的文件夹")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "选择文件夹…" }));
    expect(pick).toHaveBeenLastCalledWith({ defaultPath: null });
    await screen.findByText("hive");
    expect(
      within(screen.getByRole("group", { name: "工作区" })).getByText("/Users/rd/Coding/hive"),
    ).toBeTruthy();
    expect(screen.getByTestId("value").textContent).toBe("/Users/rd/Coding/hive");
    // 有系统窗口就不用页面里的目录浏览
    expect(load).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "选择文件夹" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "更换…" }));
    expect(pick).toHaveBeenLastCalledWith({ defaultPath: "/Users/rd/Coding/hive" });
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("value").textContent).toBe("/Users/rd/Coding/hive");

    // 房间工作区可以不设
    await user.click(screen.getByRole("button", { name: "不设置" }));
    expect(screen.getByTestId("value").textContent).toBe("");
    expect(screen.getByText("没设置：每个 Agent 用自己的文件夹")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "不设置" })).toBeNull();
  });

  it("系统窗口打不开：说一声，退回页面里的选择", async () => {
    const user = userEvent.setup();
    installDesktop(vi.fn().mockRejectedValue(new Error("打不开选文件夹窗口")));
    const load = vi.fn(async (target?: string) =>
      target === "/Users/rd/Coding"
        ? listing({
            path: "/Users/rd/Coding",
            parent: "/Users/rd",
            defaults: { launch: "/Users/rd", home: "/Users/rd" },
          })
        : listing({
            path: "/Users/rd",
            parent: "/Users",
            entries: [{ name: "Coding", path: "/Users/rd/Coding" }],
            defaults: { launch: "/Users/rd", home: "/Users/rd" },
          }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(<Field load={load} />);
    await user.click(screen.getByRole("button", { name: "选择文件夹…" }));
    // 原始报错（Error invoking remote method…）不给人看，换成一句人话
    expect(await screen.findByText("系统的选文件夹窗口打不开，在下面选。")).toBeTruthy();
    expect(screen.queryByText("打不开选文件夹窗口")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Coding" }));
    await user.click(await screen.findByRole("button", { name: "用「Coding」这个文件夹" }));
    expect(screen.getByTestId("value").textContent).toBe("/Users/rd/Coding");
    // 选好了，那句提示也收起来
    expect(screen.queryByText("系统的选文件夹窗口打不开，在下面选。")).toBeNull();
    warn.mockRestore();
  });

  it("系统窗口打不开、页面里也不能选：展开手动输入", async () => {
    const user = userEvent.setup();
    installDesktop(vi.fn().mockRejectedValue(new Error("打不开选文件夹窗口")));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(<Field />);
    await user.click(screen.getByRole("button", { name: "选择文件夹…" }));
    expect(await screen.findByText("系统的选文件夹窗口打不开，在下面填完整路径。")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "工作区" })).toBeTruthy();
    warn.mockRestore();
  });

  it("浏览器里（或 native=false 选的是别的电脑）：在卡片下面展开页面里的选择，选完收起", async () => {
    const user = userEvent.setup();
    const pick = vi.fn();
    installDesktop(pick);
    const load = vi.fn(async (target?: string) =>
      target === "/srv/hive"
        ? listing({
            path: "/srv/hive",
            parent: "/srv",
            defaults: { launch: "/", home: "/home/rd" },
          })
        : listing({
            path: "/home/rd",
            parent: "/home",
            entries: [],
            defaults: { launch: "/", home: "/home/rd" },
          }),
    );
    render(<Field load={load} native={false} initial="/srv/hive" />);

    const toggle = screen.getByRole("button", { name: "更换…" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(load).toHaveBeenLastCalledWith("/srv/hive", undefined);
    await user.click(await screen.findByRole("button", { name: "用「hive」这个文件夹" }));
    expect(screen.queryByRole("group", { name: "选择文件夹" })).toBeNull();
    expect(pick).not.toHaveBeenCalled();
  });

  it("面板开着时在手输框里打字：没打完的路径打不开，面板留在原地，不跳回默认位置", async () => {
    const user = userEvent.setup();
    const load = vi.fn(async (target?: string) => {
      if (target === "/Users/rd/Coding") {
        return listing({
          path: "/Users/rd/Coding",
          parent: "/Users/rd",
          entries: [{ name: "hive", path: "/Users/rd/Coding/hive" }],
          defaults: { launch: "/Users/rd", home: "/Users/rd" },
        });
      }
      if (target) throw new Error(`目录不存在：${target}`);
      return listing({
        path: "/Users/rd",
        parent: "/Users",
        entries: [{ name: "Coding", path: "/Users/rd/Coding" }],
        defaults: { launch: "/Users/rd", home: "/Users/rd" },
      });
    });
    render(<Field load={load} initial="/Users/rd/Coding" />);
    await user.click(screen.getByRole("button", { name: "更换…" }));
    await screen.findByRole("button", { name: "hive" });
    await user.click(screen.getByRole("button", { name: "手动输入路径" }));
    await user.type(screen.getByRole("textbox", { name: "工作区" }), "/x");
    await waitFor(() => expect(load).toHaveBeenLastCalledWith("/Users/rd/Coding/x", undefined));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole("button", { name: "hive" })).toBeTruthy();
    expect(screen.queryByText(/打不开了/)).toBeNull();
  });

  it("手动输入路径收在链接后面；什么都选不了时输入框直接展开", async () => {
    const user = userEvent.setup();
    const load = vi.fn(async () => listing({}));
    const { unmount } = render(<Field load={load} />);
    expect(screen.queryByRole("textbox", { name: "工作区" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "手动输入路径" }));
    await user.type(screen.getByRole("textbox", { name: "工作区" }), "D:\\Work\\app");
    expect(screen.getByTestId("value").textContent).toBe("D:\\Work\\app");
    expect(screen.getByText("app")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "收起手动输入" }));
    expect(screen.queryByRole("textbox", { name: "工作区" })).toBeNull();
    unmount();

    render(<Field />);
    expect(screen.getByRole("textbox", { name: "工作区" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选择文件夹…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "手动输入路径" })).toBeNull();
  });

  it("没有管理权限时按钮都是灰的", () => {
    render(<Field load={vi.fn()} disabled initial="/Users/rd/app" />);
    expect((screen.getByRole("button", { name: "更换…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: "手动输入路径" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
