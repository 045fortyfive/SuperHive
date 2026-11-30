// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentAvatarSettings } from "./agent-avatar-settings";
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

function autoLogo() {
  const group = screen.getByRole("radiogroup", { name: t("头像") });
  const auto = within(group).getByRole("radio", { name: t("自动") });
  return auto.querySelector("svg")?.getAttribute("data-logo");
}

describe("AgentAvatarSettings 的「自动」格子", () => {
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
      <AgentAvatarSettings agent={agent} model="k3.1-pro" disabled={false} onSave={vi.fn()} />,
    );
    // 资料库还没回来：先按运行时图标（Kimi Code 套餐里的 k3.1-pro 名字里没有 kimi 字样）
    expect(autoLogo()).toBe("omp");
    await waitFor(() => expect(autoLogo()).toBe("kimi"));
    expect(load).toHaveBeenCalledWith(["k3.1-pro"]);

    load.mockClear();
    rerender(
      <AgentAvatarSettings agent={agent} model="glm-5.3" disabled={false} onSave={vi.fn()} />,
    );
    expect(autoLogo()).toBe("zhipu");
    rerender(
      <AgentAvatarSettings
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
      <AgentAvatarSettings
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
      <AgentAvatarSettings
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
      <AgentAvatarSettings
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
      <AgentAvatarSettings agent={agent} model="llama-5-70b" disabled={false} onSave={vi.fn()} />,
    );
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(autoLogo()).toBe("omp");
  });
});
