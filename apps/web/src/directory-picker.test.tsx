// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalDirectoryListing } from "@superhive/protocol";
import { DirectoryPicker, shortenPath } from "./local-agents";

afterEach(cleanup);

const defaults = { launch: "C:\\Users\\rd", home: "C:\\Users\\rd" };

function listing(overrides: Partial<LocalDirectoryListing>): LocalDirectoryListing {
  return { path: "C:\\", parent: null, entries: [], truncated: false, defaults, ...overrides };
}

describe("工作目录选择器", () => {
  it("Windows：走到 C:\\ 还能往上到「此电脑」，在那里换到 D 盘再选", async () => {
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
      return listing({ drivesAbove: true, entries: [{ name: "Users", path: "C:\\Users" }] });
    });
    const onPick = vi.fn();
    render(<DirectoryPicker load={load} value="C:\" onPick={onPick} onClose={() => undefined} />);

    await screen.findByText("Users");
    const up = screen.getByRole("button", { name: "上一级目录" });
    expect((up as HTMLButtonElement).disabled).toBe(false);
    await user.click(up);
    expect(load).toHaveBeenLastCalledWith(undefined, { drives: true });

    await screen.findByText("此电脑");
    // 「此电脑」不是目录：不能选，也没有再往上
    const choose = screen.getByRole("button", { name: "选择当前目录" }) as HTMLButtonElement;
    expect(choose.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "上一级目录" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    await user.click(screen.getByText("D:"));
    await screen.findByText("Projects");
    expect(load).toHaveBeenLastCalledWith("D:\\", undefined);
    // 盘根当不了工作目录：先点进一个文件夹
    expect(choose.disabled).toBe(true);
    expect(screen.getByText("根目录不能当工作目录，点进一个文件夹再选。")).toBeTruthy();
    await user.click(screen.getByText("Projects"));
    await waitFor(() => expect(choose.disabled).toBe(false));
    expect(screen.queryByText("根目录不能当工作目录，点进一个文件夹再选。")).toBeNull();
    await user.click(choose);
    expect(onPick).toHaveBeenCalledWith("D:\\Projects");
  });

  it("「此电脑」查得慢，等不及又点了「家目录」：晚回来的此电脑不会把家目录盖掉", async () => {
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
      <DirectoryPicker
        load={load}
        value="C:\"
        onPick={() => undefined}
        onClose={() => undefined}
      />,
    );
    await screen.findByText("Users");
    await user.click(screen.getByRole("button", { name: "上一级目录" }));
    await user.click(screen.getByRole("button", { name: "家目录" }));
    await screen.findByText("Coding");
    drives(listing({ path: "", drives: true, entries: [{ name: "D:", path: "D:\\" }] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("Coding")).toBeTruthy();
    expect(screen.queryByText("此电脑")).toBeNull();
  });

  it("「此电脑」一个盘都没查到：告诉人可以直接填路径", async () => {
    const load = vi.fn(async () => listing({ path: "", drives: true, entries: [] }));
    render(
      <DirectoryPicker load={load} value="" onPick={() => undefined} onClose={() => undefined} />,
    );
    expect(
      await screen.findByText("没找到能打开的盘，可以在输入框里直接填完整路径。"),
    ).toBeTruthy();
  });

  it("macOS 和 Linux 的根目录没有「此电脑」：上一级是灰的", async () => {
    const load = vi.fn(async () =>
      listing({
        path: "/",
        entries: [{ name: "Users", path: "/Users" }],
        defaults: { launch: "/", home: "/Users/rd" },
      }),
    );
    render(
      <DirectoryPicker load={load} value="/" onPick={() => undefined} onClose={() => undefined} />,
    );
    await screen.findByText("Users");
    expect((screen.getByRole("button", { name: "上一级目录" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("家目录下的路径缩成 ~，Windows 的反斜杠也认", () => {
    expect(shortenPath("/Users/rd", "/Users/rd")).toBe("~");
    expect(shortenPath("/Users/rd/Coding", "/Users/rd")).toBe("~/Coding");
    expect(shortenPath("C:\\Users\\rd\\Coding", "C:\\Users\\rd")).toBe("~\\Coding");
    expect(shortenPath("C:\\Users\\rdx", "C:\\Users\\rd")).toBe("C:\\Users\\rdx");
    expect(shortenPath("D:\\Projects", "C:\\Users\\rd")).toBe("D:\\Projects");
  });
});
