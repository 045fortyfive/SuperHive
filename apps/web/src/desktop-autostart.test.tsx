// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopAutostartApi, DesktopAutostartState } from "./desktop-bridge";
import { DesktopAutostartGroup } from "./desktop-autostart";

function fakeApi(initial: Partial<DesktopAutostartState> = {}) {
  let state: DesktopAutostartState = { supported: true, enabled: false, cli: false, ...initial };
  const api = {
    get: vi.fn(async () => state),
    set: vi.fn(async ({ enabled, replaceCli }: { enabled: boolean; replaceCli?: boolean }) => {
      // 主进程的规矩：终端的开着、没带 replaceCli 就不改
      if (enabled && state.cli && !replaceCli) return state;
      state = { ...state, enabled, cli: replaceCli ? false : state.cli };
      return state;
    }),
    onChange: vi.fn(() => () => undefined),
    openSettings: vi.fn(async () => true),
  } satisfies DesktopAutostartApi;
  return api;
}

afterEach(() => cleanup());

describe("DesktopAutostartGroup", () => {
  it("说清关窗口留在后台、退出才停；打开开关后提示没人登录要系统自动登录", async () => {
    const api = fakeApi();
    render(<DesktopAutostartGroup api={api} platform="darwin" />);
    const toggle = await screen.findByRole("switch", { name: /登录电脑后自动打开 SuperHive/ });
    expect(screen.getByText(/关掉窗口 Hive 照常在后台运行/)).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(api.set).toHaveBeenCalledWith({ enabled: true, replaceCli: false });
    expect(screen.getByText(/用户与群组」里打开自动登录/)).toBeTruthy();
  });

  it("连着终端里起的 Hive：说清退出 SuperHive 不会停它", async () => {
    const api = fakeApi();
    const server = {
      info: vi.fn(async () => ({
        kind: "connected" as const,
        origin: "http://127.0.0.1:8787",
        via: "state" as const,
      })),
    };
    render(<DesktopAutostartGroup api={api} platform="darwin" server={server} />);
    expect(await screen.findByText(/现在连着的是终端里起的 Hive/)).toBeTruthy();
    expect(screen.queryByText(/退出 SuperHive（⌘Q/)).toBeNull();
  });

  it("终端的 hive autostart 开着：先问，同意了才关掉它改由桌面端负责；不同意什么都不改", async () => {
    const api = fakeApi({ cli: true });
    render(<DesktopAutostartGroup api={api} platform="linux" />);
    const toggle = await screen.findByRole("switch", { name: /登录电脑后自动打开 SuperHive/ });
    expect(
      screen.getByText(/终端里开着 hive autostart，登录后由命令行那份 Hive 负责/),
    ).toBeTruthy();

    fireEvent.click(toggle);
    let dialog = await screen.findByRole("alertdialog", { name: "改成由桌面端在登录后打开？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.set).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "关掉终端的，改由桌面端负责" }));
    await waitFor(() => expect(api.set).toHaveBeenCalledWith({ enabled: true, replaceCli: true }));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByText(/终端里开着 hive autostart/)).toBeNull();
  });

  it("macOS 要人在系统设置里允许：给「打开系统设置」", async () => {
    const api = fakeApi({ enabled: true, requiresApproval: true });
    render(<DesktopAutostartGroup api={api} platform="darwin" />);
    fireEvent.click(await screen.findByRole("button", { name: "打开系统设置" }));
    expect(api.openSettings).toHaveBeenCalledOnce();
  });

  it("开发版、测试实例：没有开关，只说明", async () => {
    render(
      <DesktopAutostartGroup
        api={fakeApi({ supported: false, reason: "dev" })}
        platform="darwin"
      />,
    );
    expect(await screen.findByText("开发版和测试实例不支持登录后自动打开。")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("改不成：把主进程说的原因写出来，开关回到实际状态", async () => {
    const api = fakeApi();
    api.set.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'superhive:autostart:set': Error: 没能改「登录后自动打开」：EACCES",
      ),
    );
    render(<DesktopAutostartGroup api={api} platform="win32" />);
    fireEvent.click(await screen.findByRole("switch"));
    expect((await screen.findByRole("alert")).textContent).toBe("没能改「登录后自动打开」：EACCES");
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  });

  it("老版本桌面端、网页版：什么都不显示", () => {
    const { container } = render(<DesktopAutostartGroup api={undefined} platform="darwin" />);
    expect(container.textContent).toBe("");
  });
});
