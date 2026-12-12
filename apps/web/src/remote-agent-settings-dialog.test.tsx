// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAgentModelsResponse, RemoteAgentState } from "@superhive/protocol";
import { RemoteAgentSettingsDialog } from "./remote-agent-settings-dialog";

/** 房主自己用 hive join 接进来的 Agent：网页上改模型、思考强度，旧版 Bridge、不在线都说清楚 */

const online: RemoteAgentState = {
  name: "rd-remote",
  provider: "claude",
  online: true,
  supported: true,
  version: "0.9.0",
  settings: { model: null, effort: null },
};

const models: LocalAgentModelsResponse = {
  source: "runtime",
  models: [{ id: "claude-sonnet-5-5", isDefault: true }, { id: "claude-opus-5-5" }],
  efforts: ["low", "medium", "high", "xhigh", "max"],
};

function setup(state: RemoteAgentState) {
  const local = {
    remoteAgent: vi.fn(async () => state),
    updateRemoteAgent: vi.fn(
      async (
        _roomId: string,
        _name: string,
        patch: { model?: string | null; effort?: string | null },
      ) => ({
        ...state,
        settings: {
          model: patch.model === undefined ? state.settings.model : patch.model,
          effort: patch.effort === undefined ? state.settings.effort : patch.effort,
        },
      }),
    ),
    remoteAgentModels: vi.fn(async () => models),
  };
  const onClose = vi.fn();
  render(
    <RemoteAgentSettingsDialog roomId="general" name="rd-remote" local={local} onClose={onClose} />,
  );
  return { local, onClose };
}

describe("hive join 接进来的 Agent 的设置", () => {
  afterEach(() => cleanup());

  it("在线、Bridge 是新版：列它那台电脑上的模型，选了就存，下一次回复起生效", async () => {
    const { local, onClose } = setup(online);
    await screen.findByRole("combobox", { name: "模型" });
    expect(
      screen.getByText(/在线 · Claude Code · 用 hive join 接入 · Bridge 0\.9\.0/),
    ).toBeTruthy();
    // 按钮上的「按启动命令」在模型列表到之前就有，那时下拉还是禁用的、点了打不开：
    // 先等它去问模型列表、列表到了下拉能点，再点开
    await waitFor(() =>
      expect(local.remoteAgentModels).toHaveBeenCalledWith("general", "rd-remote", false),
    );
    await waitFor(() =>
      expect((screen.getByRole("combobox", { name: "模型" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    const picker = screen.getByRole("combobox", { name: "模型" });
    expect(picker.textContent).toContain("按启动命令");
    fireEvent.click(picker);
    expect(
      await screen.findByRole("option", { name: /按启动命令.*现在是.*claude-sonnet-5-5/ }),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole("option", { name: /^claude-opus-5-5/ }));
    await waitFor(() =>
      expect(local.updateRemoteAgent).toHaveBeenCalledWith("general", "rd-remote", {
        model: "claude-opus-5-5",
      }),
    );
    expect(
      await screen.findByText(/^已保存。从下一次回复开始生效/, undefined, { timeout: 5_000 }),
    ).toBeTruthy();
    // 刷新：让它的 Bridge 重新查一次。保存后设置变了，对话框会再按不刷新问一次列表，
    // 那次可能晚于点「刷新」才发出，所以不看最后一次，只看有没有带 refresh 问过
    expect(local.remoteAgentModels).not.toHaveBeenCalledWith("general", "rd-remote", true);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() =>
      expect(local.remoteAgentModels).toHaveBeenCalledWith("general", "rd-remote", true),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("旧版 Bridge：写明先到它所在的电脑上更新，设置不能点", async () => {
    const { local } = setup({ ...online, supported: false });
    expect(
      await screen.findByText(/这个 Agent 的 Bridge 是旧版，先在它所在的电脑上更新/),
    ).toBeTruthy();
    expect(screen.getByText("旧版本")).toBeTruthy();
    const picker = screen.getByRole("combobox", { name: "模型" }) as HTMLButtonElement;
    expect(picker.disabled).toBe(true);
    expect(local.remoteAgentModels).not.toHaveBeenCalled();
  });

  it("不在线：照样能改，写明它下次接入时用上；不去问它要模型列表", async () => {
    const { local } = setup({ ...online, online: false, supported: null });
    const notice = (await screen.findByText(/^它现在不在线/)).closest("p")!;
    expect(notice.textContent).toBe(
      "它现在不在线：改了以后，它下次接入时用上。到它那台电脑上，在 SuperHive 客户端的 设置 →「这台电脑」→「带到别处的 Agent」里点「重新上线」；只用命令行的，运行这条命令：npx superhive agents start rd-remote",
    );
    // 命令单独成块，好复制
    expect(notice.querySelector("code")?.textContent).toBe("npx superhive agents start rd-remote");
    await waitFor(() =>
      expect((screen.getByRole("combobox", { name: "模型" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.queryByText(/没有列模型的命令/)).toBeNull();
    expect(local.remoteAgentModels).not.toHaveBeenCalled();
  });

  it("读不到（访客带进来的、旧版 Server）：把原因写出来", async () => {
    const local = {
      remoteAgent: vi.fn(async () => {
        throw new Error(
          "rd-remote 是访客 alice 带进来的 Agent，用的是 alice 自己电脑上的设置，房主改不了。",
        );
      }),
      updateRemoteAgent: vi.fn(),
      remoteAgentModels: vi.fn(),
    };
    render(
      <RemoteAgentSettingsDialog
        roomId="general"
        name="rd-remote"
        local={local}
        onClose={() => undefined}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("房主改不了");
    expect(screen.queryByRole("combobox", { name: "模型" })).toBeNull();
  });
});
