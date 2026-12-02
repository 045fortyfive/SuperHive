// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invocation } from "@superhive/protocol";
import { DiagnosticsContext, type DiagnosticsActions } from "./diagnostics-context";
import { FailureHelpCard } from "./failure-help-card";
import { explainFailure } from "./failure-help";
import type { LocalAgentsState } from "./local-agents";

afterEach(cleanup);

const opencode = {
  tool: "opencode",
  name: "OpenCode",
  package: "opencode-ai",
  status: "ok",
  version: "1.0.3",
  latest: "1.19.6",
  updateAvailable: true,
  conflict: false,
  plan: { kind: "anchored", command: "'/Users/rd/.opencode/bin/opencode' upgrade" },
  installations: [],
  agents: [],
};

function local(patch: Partial<LocalAgentsState> = {}): LocalAgentsState {
  return {
    enabled: true,
    canManage: true,
    agents: [{ id: "a1", name: "rd-opencode", provider: "opencode", status: "running" }],
    agentClis: vi.fn(async () => ({ tools: [opencode], job: null, jobs: [] })),
    agentCliJob: vi.fn(),
    upgradeAgentCli: vi.fn(async () => ({
      id: "job-1",
      tool: "opencode",
      action: "upgrade",
      command: opencode.plan.command,
      state: "running",
      progress: "",
      startedAt: new Date().toISOString(),
      versionBefore: "1.0.3",
    })),
    installAgentCli: vi.fn(),
    ...patch,
  } as unknown as LocalAgentsState;
}

const failed = { status: "failed" } as Invocation;
const cliFlag = explainFailure({
  text: "ERROR Unrecognized flag: --cwd in command opencode acp",
  provider: "opencode",
})!;

function renderCard(actions: DiagnosticsActions, agentName = "rd-opencode", leave = vi.fn()) {
  render(
    <DiagnosticsContext.Provider value={actions}>
      <FailureHelpCard
        help={cliFlag}
        provider="opencode"
        agentName={agentName}
        invocation={failed}
        leave={leave}
      />
    </DiagnosticsContext.Provider>,
  );
  return leave;
}

describe("explainFailure", () => {
  it("reads the Bridge's not-signed-in stop for ACP runtimes as a sign-in problem", () => {
    const help = explainFailure({
      text: "已停下，不会自动重试：Grok Build 还没有登录：请先在这台电脑的终端运行一次 grok login 登录 Grok 账号。",
      provider: "grok",
    });
    expect(help).toMatchObject({ kind: "auth", actions: ["runtime_settings", "logs"] });
    expect(help?.text).toContain("Grok Build");
  });
});

describe("FailureHelpCard", () => {
  it("puts the plain sentence above the raw error and offers a one-click CLI upgrade for local Agents", async () => {
    const state = local();
    const openAgentLogs = vi.fn();
    const leave = renderCard({ local: state, openAgentLogs, openRuntimeSettings: vi.fn() });
    expect(screen.getByRole("region", { name: "这是什么问题" }).textContent).toContain(
      "OpenCode 不认识 SuperHive 传给它的参数",
    );
    const upgrade = await screen.findByRole("button", { name: "升级 OpenCode 到 1.19.6" });

    // 确认气泡：Esc 关上、焦点回到按钮；再点一次按钮也能关上
    fireEvent.click(upgrade);
    const popover = screen.getByRole("dialog", { name: "升级 OpenCode 到 1.19.6" });
    expect(popover.textContent).toContain("'/Users/rd/.opencode/bin/opencode' upgrade");
    fireEvent.keyDown(popover, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(upgrade);
    fireEvent.click(upgrade);
    fireEvent.click(upgrade);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(upgrade);
    fireEvent.click(screen.getByRole("button", { name: "升级" }));
    await waitFor(() =>
      expect(state.upgradeAgentCli).toHaveBeenCalledWith(
        "opencode",
        "'/Users/rd/.opencode/bin/opencode' upgrade",
      ),
    );
    expect(leave).not.toHaveBeenCalled();

    // 去看日志前先关掉所在的弹窗，日志才不会被压在下面
    fireEvent.click(screen.getByRole("button", { name: "查看日志" }));
    expect(leave).toHaveBeenCalled();
    expect(openAgentLogs).toHaveBeenCalledWith("rd-opencode");
  });

  it("does not offer local fixes for an Agent on another computer, or to someone who cannot manage it", async () => {
    const state = local();
    renderCard({ local: state, openAgentLogs: vi.fn() }, "remote-opencode");
    expect(screen.getByRole("region", { name: "这是什么问题" })).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(state.agentClis).not.toHaveBeenCalled();
    cleanup();

    const viewer = local({ canManage: false });
    renderCard({ local: viewer });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("points to runtime settings when the CLI is already the latest", async () => {
    const openRuntimeSettings = vi.fn();
    const leave = renderCard({
      local: local({
        agentClis: vi.fn(async () => ({
          tools: [{ ...opencode, version: "1.19.6", updateAvailable: false }],
          job: null,
          jobs: [],
        })) as unknown as LocalAgentsState["agentClis"],
      }),
      openRuntimeSettings,
    });
    expect(await screen.findByText("OpenCode 已是最新（1.19.6）")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "打开运行时设置" })[0]!);
    expect(leave).toHaveBeenCalled();
    expect(openRuntimeSettings).toHaveBeenCalledWith("opencode");
  });

  it("offers proxy settings for network errors and another model only for failed invocations", () => {
    const openProxySettings = vi.fn();
    const retryWithModel = vi.fn();
    render(
      <DiagnosticsContext.Provider value={{ openProxySettings, retryWithModel }}>
        <FailureHelpCard
          help={explainFailure({ text: "getaddrinfo ENOTFOUND api.anthropic.com" })!}
          provider="claude"
          agentName="rd-claude"
        />
        <FailureHelpCard
          help={explainFailure({ text: "You exceeded your current quota" })!}
          provider="claude"
          agentName="rd-claude"
          invocation={{ status: "running" } as Invocation}
        />
      </DiagnosticsContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "网络代理设置" }));
    expect(openProxySettings).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "换个模型重试" })).toBeNull();
  });
});
