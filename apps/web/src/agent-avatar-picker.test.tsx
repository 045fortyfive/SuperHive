// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { AgentAvatarPicker, avatarPopoverPosition } from "./agent-avatar-picker";
import { t } from "./i18n";
import { resetModelCatalog, setModelCatalogLoader } from "./model-catalog";

afterEach(() => {
  cleanup();
  resetModelCatalog();
});

const agent = {
  id: "00000000-0000-4000-8000-0000000000a1",
  name: "kimi-plan",
  provider: "omp",
  avatar: null,
} as const;

/** 「自动」时按钮里显示的就是自动认出的图标 */
function autoLogo() {
  const trigger = screen.getByRole("button", { name: t("更换头像") });
  return trigger.querySelector("svg")?.getAttribute("data-logo");
}

describe("AgentAvatarPicker 的「自动」", () => {
  it("名字认不出时按 models.dev 资料库的厂商显示，认得出的不去查", async () => {
    const load = vi.fn(async (models: string[]) => ({
      models: Object.fromEntries(
        models
          .filter((model) => model === "k3.1-pro")
          .map((model) => [
            model,
            { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", vendor: "moonshotai" },
          ]),
      ),
    }));
    setModelCatalogLoader(load);
    const { rerender } = render(
      <AgentAvatarPicker agent={agent} model="k3.1-pro" disabled={false} onSave={vi.fn()} />,
    );
    // 资料库还没回来：先按运行时图标（Kimi Code 套餐里的 k3.1-pro 名字里没有 kimi 字样）
    expect(autoLogo()).toBe("omp");
    await waitFor(() => expect(autoLogo()).toBe("kimi"));
    expect(load).toHaveBeenCalledWith(["k3.1-pro"]);

    load.mockClear();
    rerender(<AgentAvatarPicker agent={agent} model="glm-5.3" disabled={false} onSave={vi.fn()} />);
    expect(autoLogo()).toBe("zhipu");
    rerender(
      <AgentAvatarPicker
        agent={agent}
        model="xiaomi/mimo-v2.6-flash"
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    expect(autoLogo()).toBe("mimo");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(load).not.toHaveBeenCalled();
  });

  it("没设模型、这个房间也没跑过时，按运行时的默认模型认（和成员列表写的模型一致）", () => {
    const { rerender } = render(
      <AgentAvatarPicker
        agent={agent}
        model=""
        defaultModelId="zhipu-coding-plan/glm-5.3"
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    expect(autoLogo()).toBe("zhipu");
    // 上一轮实际用的、设置里选的优先
    rerender(
      <AgentAvatarPicker
        agent={agent}
        model=""
        lastModelId="kimi-k3"
        defaultModelId="zhipu-coding-plan/glm-5.3"
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    expect(autoLogo()).toBe("kimi");
    rerender(
      <AgentAvatarPicker
        agent={agent}
        model="deepseek-chat"
        lastModelId="kimi-k3"
        defaultModelId="zhipu-coding-plan/glm-5.3"
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    expect(autoLogo()).toBe("deepseek");
  });

  it("资料库也认不出时用运行时图标", async () => {
    const load = vi.fn(async () => ({ models: {} }));
    setModelCatalogLoader(load);
    render(
      <AgentAvatarPicker agent={agent} model="llama-5-70b" disabled={false} onSave={vi.fn()} />,
    );
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(autoLogo()).toBe("omp");
  });
});

describe("AgentAvatarPicker 的网格浮层", () => {
  it("「自动」格子悬停时说明现在认出的是哪家，认不出时说用运行时的图标", () => {
    const { rerender } = render(
      <AgentAvatarPicker agent={agent} model="glm-5.3" disabled={false} onSave={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: t("更换头像") }));
    let auto = screen.getByRole("option", { name: t("自动") });
    expect(auto.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(auto.getAttribute("aria-describedby")!)?.textContent).toBe(
      t("按模型认厂商，现在认出的是 {0}", { 0: t("智谱") }),
    );
    rerender(
      <AgentAvatarPicker
        agent={{ ...agent, provider: "claude" }}
        model="claude-opus-5-5"
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    auto = screen.getByRole("option", { name: t("自动") });
    expect(document.getElementById(auto.getAttribute("aria-describedby")!)?.textContent).toBe(
      t("按模型认厂商，现在认不出，用运行时 {0} 的图标", { 0: "Claude Code" }),
    );
  });

  it("方向键按网格移动焦点（上下跨一行、到边停住），只移动不选；Tab 收起回到按钮", async () => {
    const user = userEvent.setup();
    // jsdom 不排版：按一行 6 格假装出每格的 offsetTop
    const offsetTop = vi
      .spyOn(HTMLElement.prototype, "offsetTop", "get")
      .mockImplementation(function (this: HTMLElement) {
        const cells = this.parentElement?.querySelectorAll('[role="option"]') ?? [];
        const index = Array.from(cells).indexOf(this);
        return Math.floor(index / 6) * 80;
      });
    const onSave = vi.fn(async (avatar: string | null) => ({ avatar }) as never);
    render(
      <AgentAvatarPicker
        agent={{ ...agent, avatar: "codex" }}
        model=""
        disabled={false}
        onSave={onSave}
      />,
    );
    const trigger = screen.getByRole("button", { name: t("更换头像") });
    await user.click(trigger);
    const options = within(screen.getByRole("listbox", { name: t("头像") })).getAllByRole("option");
    // 自动、claude、codex……：打开时焦点在选中的 codex（第 3 格）
    expect(document.activeElement).toBe(options[2]);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(options[3]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(options[9]);
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    // 第四行（22 格的最后一行）下面没有了，停在原地
    expect(document.activeElement).toBe(options[21]);
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    expect(document.activeElement).toBe(options[14]);
    // 移到哪格那格就是唯一能 Tab 到的
    expect(options.filter((option) => option.tabIndex === 0)).toEqual([options[14]]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(options[options.length - 1]);
    await user.keyboard("{Home}{ArrowLeft}");
    expect(document.activeElement).toBe(options[0]);
    // 只移动焦点，没选也没存
    expect(options[2]!.getAttribute("aria-selected")).toBe("true");
    expect(onSave).not.toHaveBeenCalled();

    await user.keyboard("{Tab}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 空格也能选
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowRight}{ }");
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("copilot"));
    expect(screen.queryByRole("listbox")).toBeNull();
    offsetTop.mockRestore();
  });
});

describe("avatarPopoverPosition", () => {
  const dialog = { left: 100, top: 20, right: 800, bottom: 700 };

  it("默认在按钮下方左对齐，宽度不超过 452", () => {
    expect(avatarPopoverPosition({ left: 140, top: 100, bottom: 138 }, dialog, 240)).toEqual({
      left: 140,
      top: 144,
      width: 452,
      maxHeight: 548,
    });
  });

  it("右边放不下往左收，不撑出弹窗", () => {
    const placed = avatarPopoverPosition({ left: 700, top: 100, bottom: 138 }, dialog, 240);
    expect(placed.left + placed.width).toBe(dialog.right - 8);
  });

  it("下方放不下、上方更宽裕时翻到上方", () => {
    const placed = avatarPopoverPosition({ left: 140, top: 600, bottom: 638 }, dialog, 240);
    expect(placed.top).toBe(600 - 6 - 240);
    expect(placed.maxHeight).toBe(600 - 6 - 20 - 8);
  });

  it("窄屏：宽度收到弹窗宽减两边留白，上下都放不下时自己滚动", () => {
    const phone = { left: 0, top: 0, right: 360, bottom: 300 };
    const placed = avatarPopoverPosition({ left: 16, top: 100, bottom: 138 }, phone, 400);
    expect(placed.width).toBe(344);
    expect(placed.left).toBe(8);
    expect(placed.maxHeight).toBe(300 - 8 - 138 - 6);
  });
});
