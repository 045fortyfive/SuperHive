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
    await waitFor(() => expect(choose.disabled).toBe(false));
    await user.click(choose);
    expect(onPick).toHaveBeenCalledWith("D:\\");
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
