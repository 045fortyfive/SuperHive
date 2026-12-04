// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAgentModelsResponse, RuntimeConfig } from "@superhive/protocol";
import type { RuntimeConfigResult } from "./local-agents";
import { BeeSetup, beeReady, type BeeSetupApi } from "./bee-setup";

afterEach(cleanup);

const PROVIDERS = ["anthropic", "deepseek", "openrouter", "custom"];

/** 和 Server 的 RuntimeConfigStore 给内置 Bee 的形状一致 */
function piConfig({
  provider,
  key,
  url,
  model,
}: { provider?: string; key?: string; url?: string; model?: string } = {}): RuntimeConfig {
  const field = (set: boolean, masked: string | undefined, location: string) => ({
    set,
    masked: masked ?? null,
    editable: true,
    location,
  });
  return {
    provider: "bee",
    credentials: {
      provider: "bee",
      files: ["~/.superhive/bee/auth.json", "~/.superhive/bee/models.json"],
      configured: Boolean(provider),
      ...(provider ? { providerId: provider } : { note: "还没选服务商" }),
      effect: "nextTurn",
      baseUrl: field(Boolean(url), url, "models.json"),
      apiKey: field(Boolean(key), key, "auth.json"),
    },
    fields: [
      {
        id: "provider",
        group: "access",
        kind: "select",
        options: PROVIDERS,
        value: provider ?? null,
        editable: true,
        location: "settings.json → defaultProvider",
      },
      {
        id: "model",
        group: "access",
        kind: "model",
        value: provider && model ? `${provider}/${model}` : null,
        editable: true,
        location: "settings.json → defaultModel",
      },
    ],
    mcp: { supported: false, file: "", canToggle: false, servers: [] },
    prompt: null,
    rawFiles: [],
  };
}

const result = (config: RuntimeConfig): RuntimeConfigResult => ({ config, agents: [] });

const MODELS: LocalAgentModelsResponse = {
  source: "runtime",
  efforts: ["off", "low", "medium", "high"],
  models: [
    { id: "deepseek/deepseek-chat", label: "DeepSeek V3" },
    { id: "deepseek/deepseek-reasoner", label: "DeepSeek R1" },
  ],
};

function api(initial: RuntimeConfig) {
  let current = initial;
  const client = {
    runtimeConfig: vi.fn(async () => result(current)),
    runtimeModels: vi.fn(async () => MODELS),
    updateRuntimeFields: vi.fn(async (_provider: string, values: Record<string, unknown>) => {
      const provider = typeof values.provider === "string" ? values.provider : undefined;
      if (provider) current = piConfig({ provider });
      if (typeof values.model === "string") {
        const [id, ...rest] = values.model.split("/");
        current = piConfig({
          provider: id!,
          key: current.credentials.apiKey.masked ?? undefined,
          url: current.credentials.baseUrl.masked ?? undefined,
          model: rest.join("/"),
        });
      }
      return result(current);
    }),
    updateRuntimeCredentials: vi.fn(
      async (_provider: string, input: { apiKey?: string; baseUrl?: string }) => {
        const provider = current.credentials.providerId!;
        current = piConfig({
          provider,
          key: input.apiKey ? "sk-d••••6789" : (current.credentials.apiKey.masked ?? undefined),
          url: input.baseUrl ?? current.credentials.baseUrl.masked ?? undefined,
        });
        return { ...current.credentials, agents: [] };
      },
    ),
  };
  return client as typeof client & BeeSetupApi;
}

describe("beeReady", () => {
  it("needs a provider, a key, a model, and a base URL for a custom endpoint", () => {
    expect(beeReady(undefined)).toBe(false);
    expect(beeReady(piConfig())).toBe(false);
    expect(beeReady(piConfig({ provider: "deepseek", key: "sk" }))).toBe(false);
    expect(beeReady(piConfig({ provider: "deepseek", key: "sk", model: "deepseek-chat" }))).toBe(
      true,
    );
    expect(beeReady(piConfig({ provider: "custom", key: "sk", model: "qwen" }))).toBe(false);
    expect(
      beeReady(piConfig({ provider: "custom", key: "sk", url: "https://x/v1", model: "qwen" })),
    ).toBe(true);
  });
});

describe("BeeSetup (agent setup step 1)", () => {
  it("walks through provider → API key → model, saving each step, and only then reports ready", async () => {
    const client = api(piConfig());
    const ready = vi.fn();
    render(<BeeSetup api={client} onReadyChange={ready} />);

    const select = (await screen.findByRole("combobox", { name: "服务商" })) as HTMLSelectElement;
    expect(ready).toHaveBeenLastCalledWith(false);
    // 还没选服务商：没有 key 和模型可填
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "模型" })).toBeNull();
    expect(within(select).getByRole("option", { name: "DeepSeek" })).toBeTruthy();
    expect(within(select).getByRole("option", { name: "自定义（OpenAI 兼容地址）" })).toBeTruthy();

    fireEvent.change(select, { target: { value: "deepseek" } });
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("bee", { provider: "deepseek" });
    const key = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(key.type).toBe("password");
    expect(key.placeholder).toBe("粘贴 DeepSeek 的 API key");
    // 没填 key：保存按钮不可用，也不拉模型列表
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(client.runtimeModels).not.toHaveBeenCalled();

    fireEvent.change(key, { target: { value: " sk-deepseek-0123456789 " } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(client.updateRuntimeCredentials).toHaveBeenCalledWith("bee", {
        apiKey: "sk-deepseek-0123456789",
      }),
    );
    // 存好了只显示打码后的值，模型列表按新 key 拉
    expect(await screen.findByText("sk-d••••6789")).toBeTruthy();
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledWith("bee", false));
    expect(ready).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.click(await screen.findByRole("option", { name: /^DeepSeek V3/ }));
    await waitFor(() =>
      expect(client.updateRuntimeFields).toHaveBeenLastCalledWith("bee", {
        model: "deepseek/deepseek-chat",
      }),
    );
    await waitFor(() => expect(ready).toHaveBeenLastCalledWith(true));
    expect(screen.getByText("配好了，可以下一步")).toBeTruthy();

    // 收起后是一行摘要，能再展开改
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.getByText("用 DeepSeek 的 deepseek-chat")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "修改" }));
    expect(screen.getByRole("combobox", { name: "服务商" })).toBeTruthy();
  });

  it("starts collapsed when Bee is already set up, and replacing the key keeps the old one until saved", async () => {
    const client = api(
      piConfig({ provider: "deepseek", key: "sk-d••••6789", model: "deepseek-chat" }),
    );
    const ready = vi.fn();
    render(<BeeSetup api={client} onReadyChange={ready} />);
    expect(await screen.findByText("用 DeepSeek 的 deepseek-chat")).toBeTruthy();
    expect(ready).toHaveBeenLastCalledWith(true);
    // 收起时不拉模型列表
    expect(client.runtimeModels).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "修改" }));
    fireEvent.click(screen.getByRole("button", { name: "更换" }));
    const key = screen.getByLabelText("API key") as HTMLInputElement;
    expect(key.placeholder).toBe("留空则不换 key");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByText("sk-d••••6789")).toBeTruthy();
    expect(client.updateRuntimeCredentials).not.toHaveBeenCalled();
  });

  it("asks for the base URL of a custom OpenAI-compatible endpoint together with the key", async () => {
    const client = api(piConfig({ provider: "custom" }));
    render(<BeeSetup api={client} onReadyChange={() => {}} />);
    const url = (await screen.findByLabelText("接口地址")) as HTMLInputElement;
    const key = screen.getByLabelText("API key") as HTMLInputElement;
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    fireEvent.change(key, { target: { value: "sk-gateway-0123456789" } });
    // 自定义地址没填 URL 不能存
    expect(save.disabled).toBe(true);
    fireEvent.change(url, { target: { value: "https://gateway.example.com/v1" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(client.updateRuntimeCredentials).toHaveBeenCalledWith("bee", {
        apiKey: "sk-gateway-0123456789",
        baseUrl: "https://gateway.example.com/v1",
      }),
    );
    expect(await screen.findByRole("combobox", { name: "模型" })).toBeTruthy();
  });

  it("shows why it can't save", async () => {
    const client = api(piConfig({ provider: "deepseek" }));
    client.updateRuntimeCredentials.mockRejectedValueOnce(new Error("写不进 auth.json"));
    render(<BeeSetup api={client} onReadyChange={() => {}} />);
    fireEvent.change(await screen.findByLabelText("API key"), {
      target: { value: "sk-deepseek-0123456789" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toBe("写不进 auth.json");
  });
});

describe("BeeSetup (settings → Agent runtimes)", () => {
  it("stays open when already set up, has no wizard hints, and tells the panel after each save", async () => {
    const client = api(
      piConfig({ provider: "deepseek", key: "sk-d••••6789", model: "deepseek-chat" }),
    );
    const saved = vi.fn();
    render(<BeeSetup api={client} variant="settings" onSaved={saved} />);
    const select = (await screen.findByRole("combobox", { name: "服务商" })) as HTMLSelectElement;
    expect(select.value).toBe("deepseek");
    expect(screen.getByText("sk-d••••6789")).toBeTruthy();
    expect(screen.queryByText("用 DeepSeek 的 deepseek-chat")).toBeNull();
    expect(screen.queryByText("配好了，可以下一步")).toBeNull();
    // 配好了就拉模型列表，下拉里是当前模型
    await waitFor(() => expect(client.runtimeModels).toHaveBeenCalledWith("bee", false));

    fireEvent.change(select, { target: { value: "anthropic" } });
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(client.updateRuntimeFields).toHaveBeenCalledWith("bee", { provider: "anthropic" });
  });
});
