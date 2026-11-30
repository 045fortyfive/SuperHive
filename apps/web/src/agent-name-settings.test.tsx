// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAgent } from "@superhive/protocol";
import { AgentNameSettings } from "./agent-name-settings";
import { agentNameProblem } from "./agent-name";
import { setLocalePreference, t } from "./i18n";

const agent = {
  id: "00000000-0000-4000-8000-0000000000f1",
  provider: "claude",
  name: "rd-claude",
  access: "read-only",
  cwd: null,
  model: null,
  effort: null,
  compactWindow: null,
  cacheTtl: null,
  status: "running",
  pid: 1,
  startedAt: null,
  lastExitCode: null,
  lastError: null,
  restarts: 0,
  createdAt: new Date().toISOString(),
  mcpDisabled: [],
  autoSteer: false,
  avatar: null,
} as LocalAgent;

afterEach(() => {
  cleanup();
  setLocalePreference("zh-CN");
});

describe("agentNameProblem", () => {
  it("checks the same rules the server does and ignores a case-only change of its own name", () => {
    const taken = new Set(["alice", "rd-claude"]);
    expect(agentNameProblem("  ", taken)).toBe(t("名字不能为空。"));
    expect(agentNameProblem("a".repeat(33), taken)).toBe(t("名字最多 {0} 个字符。", { 0: 32 }));
    expect(agentNameProblem("rd claude", taken)).toBe(
      t("名字只能用字母、数字和 _ . -，不能有空格。"),
    );
    expect(agentNameProblem("Alice", taken)).toBe(
      t("{0} 已经有人在用了，换一个。", { 0: "Alice" }),
    );
    expect(agentNameProblem("RD-Claude", taken, "rd-claude")).toBeUndefined();
    expect(agentNameProblem("小助手_2", taken)).toBeUndefined();
  });
});

describe("AgentNameSettings", () => {
  it("renames after a valid name is entered and says what happened", async () => {
    const user = userEvent.setup();
    // 和 App 里一样：改名成功后列表里的 Agent 换成新名字，弹窗跟着拿到新的
    let rerenderWith: (next: LocalAgent) => void = () => undefined;
    const rename = vi.fn(async (_id: string, name: string) => {
      const next = { ...agent, name };
      rerenderWith(next);
      return next;
    });
    const view = (current: LocalAgent) => (
      <AgentNameSettings
        agent={current}
        local={{ rename, canManage: true }}
        takenNames={new Set(["alice"])}
      />
    );
    const { rerender } = render(view(agent));
    rerenderWith = (next) => rerender(view(next));
    const input = screen.getByRole("textbox", { name: t("名字") });
    // 没改时不出按钮
    expect(screen.queryByRole("button", { name: t("改名") })).toBeNull();

    await user.clear(input);
    await user.type(input, "alice");
    expect(screen.getByRole("alert").textContent).toBe(
      t("{0} 已经有人在用了，换一个。", { 0: "alice" }),
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect((screen.getByRole("button", { name: t("改名") }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    await user.clear(input);
    await user.type(input, " rd-helper ");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: t("改名") }));
    await waitFor(() => expect(rename).toHaveBeenCalledWith(agent.id, "rd-helper"));
    expect(
      await screen.findByText(t("已从 {0} 改名，用新名字重启了。", { 0: "rd-claude" })),
    ).toBeTruthy();
  });

  it("does not offer to rename while the agent is busy", async () => {
    const user = userEvent.setup();
    const rename = vi.fn();
    render(
      <AgentNameSettings agent={{ ...agent, busy: true }} local={{ rename, canManage: true }} />,
    );
    const input = screen.getByRole("textbox", { name: t("名字") });
    await user.type(input, "2");
    expect(screen.getByText(t("它手上还有任务，做完后才能改名。"))).toBeTruthy();
    const button = screen.getByRole("button", { name: t("改名") }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(rename).not.toHaveBeenCalled();
  });

  it("shows the server's reason and lets Escape undo the edit without closing anything", async () => {
    const user = userEvent.setup();
    const rename = vi.fn(async () => {
      throw new Error(
        "名称 rd-x 已被使用（其他成员、本机 Agent，或房间里留下的旧成员记录），请换一个。",
      );
    });
    const onWindowEscape = vi.fn();
    window.addEventListener("keydown", onWindowEscape);
    try {
      render(<AgentNameSettings agent={agent} local={{ rename, canManage: true }} />);
      const input = screen.getByRole("textbox", { name: t("名字") }) as HTMLInputElement;
      await user.clear(input);
      await user.type(input, "rd-x{Enter}");
      expect((await screen.findByRole("alert")).textContent).toContain("rd-x 已被使用");

      onWindowEscape.mockClear();
      await user.keyboard("{Escape}");
      expect(input.value).toBe("rd-claude");
      // 弹窗在 window 上听 Esc：撤销输入时不能顺带把弹窗关了
      expect(onWindowEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowEscape);
    }
  });

  it("is read-only on a device without manage rights", () => {
    render(<AgentNameSettings agent={agent} local={{ rename: vi.fn(), canManage: false }} />);
    expect((screen.getByRole("textbox", { name: t("名字") }) as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
