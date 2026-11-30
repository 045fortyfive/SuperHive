import { describe, expect, it } from "vitest";
import {
  AGENT_AVATARS,
  autoAgentAvatar,
  catalogModelVendor,
  localAgentSchema,
  modelVendor,
  participantSchema,
  resolveAgentAvatar,
  updateLocalAgentSettingsRequestSchema,
} from "./index.js";

describe("modelVendor", () => {
  it.each([
    // 本机 Hive 账本里真实出现过的模型名
    ["zhipu-coding-plan/glm-5.4", "zhipu"],
    ["zhipu-coding-plan/glm-5.3-flash", "zhipu"],
    ["claude-opus-5-5[1m]", "anthropic"],
    ["claude-opus-5-5[1M]", "anthropic"],
    ["opus", "anthropic"],
    ["sonnet[1m]", "anthropic"],
    ["opusplan", "anthropic"],
    ["gpt-6.1-sol", "openai"],
    ["gemini-4-hydrogen", "google"],
    // 常见写法
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "anthropic"],
    ["openai/gpt-5", "openai"],
    ["o3", "openai"],
    ["o4-mini", "openai"],
    ["gpt-oss-120b", "openai"],
    ["gpt-5.1-codex", "openai"],
    ["gemma-3-27b", "google"],
    ["kimi-k2-0905-preview", "moonshot"],
    ["openrouter/moonshotai/kimi-k2", "moonshot"],
    ["moonshot-v1-128k", "moonshot"],
    ["glm-4.6", "zhipu"],
    ["z-ai/glm-4.6", "zhipu"],
    ["zai-org/GLM-4.5-Air", "zhipu"],
    ["deepseek-chat", "deepseek"],
    ["deepseek-ai/DeepSeek-V3.1", "deepseek"],
    ["deepseek-reasoner", "deepseek"],
    ["qwen3-coder-plus", "qwen"],
    ["Qwen/Qwen3-235B-A22B", "qwen"],
    ["qwq-32b", "qwen"],
    ["grok-code-fast-1", "xai"],
    ["x-ai/grok-4", "xai"],
    ["xai/grok-4-fast", "xai"],
    ["MiniMax-M2", "minimax"],
    ["minimax/minimax-m2", "minimax"],
    ["doubao-seed-code-preview-latest", "doubao"],
    ["bytedance-seed/seed-oss-36b-instruct", "doubao"],
  ])("%s → %s", (model, vendor) => {
    expect(modelVendor(model)).toBe(vendor);
  });

  it("托管在别家平台上的模型按模型本身算", () => {
    expect(modelVendor("dashscope/kimi-k2")).toBe("moonshot");
    expect(modelVendor("bedrock/anthropic.claude-3-haiku")).toBe("anthropic");
    expect(modelVendor("together/deepseek-ai/DeepSeek-R1")).toBe("deepseek");
  });

  it.each([
    [undefined],
    [null],
    [""],
    ["   "],
    ["default"],
    ["llama-4-maverick"],
    ["mistral-large-latest"],
    ["openrouter/auto"],
    ["omp"],
    // 只是包含厂商名的字母，不是一个词
    ["solo3"],
    ["glimmer"],
  ])("认不出：%s", (model) => {
    expect(modelVendor(model)).toBeUndefined();
  });
});

describe("autoAgentAvatar", () => {
  it("omp、opencode 上跑的模型显示厂商图标", () => {
    expect(autoAgentAvatar("zhipu-coding-plan/glm-5.3", "omp")).toBe("zhipu");
    expect(autoAgentAvatar("kimi-k2", "opencode")).toBe("kimi");
    expect(autoAgentAvatar("deepseek-chat", "openclaw")).toBe("deepseek");
    expect(autoAgentAvatar("qwen3-coder-plus", "omp")).toBe("qwen");
    expect(autoAgentAvatar("grok-code-fast-1", "opencode")).toBe("grok");
    expect(autoAgentAvatar("MiniMax-M2", "omp")).toBe("minimax");
    expect(autoAgentAvatar("doubao-seed-code", "omp")).toBe("doubao");
  });

  it("运行时跑自家模型时不换图标，跑别家的才换", () => {
    expect(autoAgentAvatar("claude-opus-5-5[1m]", "claude")).toBeUndefined();
    expect(autoAgentAvatar("gpt-6.1-sol", "codex")).toBeUndefined();
    expect(autoAgentAvatar("gemini-4-hydrogen", "gemini")).toBeUndefined();
    expect(autoAgentAvatar("gemini-4-hydrogen", "agy")).toBeUndefined();
    expect(autoAgentAvatar("claude-sonnet-4.5", "copilot")).toBe("anthropic");
    expect(autoAgentAvatar("gpt-5", "copilot")).toBe("openai");
    expect(autoAgentAvatar("gemini-4-hydrogen", "copilot")).toBe("gemini");
    expect(autoAgentAvatar("glm-4.6", "claude")).toBe("zhipu");
  });

  it("认不出模型时交给运行时图标", () => {
    expect(autoAgentAvatar(undefined, "omp")).toBeUndefined();
    expect(autoAgentAvatar("llama-4", "opencode")).toBeUndefined();
  });

  it("按名字认不出时，用 models.dev 资料库查到的厂商", () => {
    // 名字里没有厂商字样：豆包的 seed、Kimi Code 套餐里的 k3、转售平台起的别名
    expect(autoAgentAvatar("seed-2.0-code", "omp", "bytedance-seed")).toBe("doubao");
    expect(autoAgentAvatar("k3.1-pro", "claude", "moonshotai")).toBe("kimi");
    expect(autoAgentAvatar("nw-small", "opencode", "alibaba")).toBe("qwen");
    expect(autoAgentAvatar("dsv4", "omp", "deepseek")).toBe("deepseek");
    expect(autoAgentAvatar("ambient/large", "omp", "zhipuai")).toBe("zhipu");
    // 运行时自家的模型照样不换图标
    expect(autoAgentAvatar("duo-chat-fable-5", "claude", "anthropic")).toBeUndefined();
    expect(autoAgentAvatar("green-r", "codex", "openai")).toBeUndefined();
    // 资料库的厂商没有内置图标：交给运行时图标
    expect(autoAgentAvatar("llama-5-70b", "omp", "meta")).toBeUndefined();
    expect(autoAgentAvatar("seed-2.0-code", "omp", undefined)).toBeUndefined();
  });

  it("名字认得出就不看资料库", () => {
    expect(autoAgentAvatar("kimi-k3", "omp", "alibaba")).toBe("kimi");
    expect(resolveAgentAvatar({ model: "glm-5.3", provider: "omp", catalogVendor: "openai" })).toBe(
      "zhipu",
    );
    expect(
      resolveAgentAvatar({ model: "seed-2.0-code", provider: "omp", catalogVendor: "bytedance" }),
    ).toBe("doubao");
    expect(
      resolveAgentAvatar({
        avatar: "grok",
        model: "seed-2.0-code",
        provider: "omp",
        catalogVendor: "bytedance-seed",
      }),
    ).toBe("grok");
  });

  it("设置里选了就用选的", () => {
    expect(resolveAgentAvatar({ avatar: "kimi", model: "glm-4.6", provider: "omp" })).toBe("kimi");
    expect(resolveAgentAvatar({ avatar: null, model: "glm-4.6", provider: "omp" })).toBe("zhipu");
    expect(resolveAgentAvatar({ provider: "claude" })).toBeUndefined();
  });

  it("厂商图标都在可选的头像里", () => {
    for (const model of ["claude", "gpt", "gemini", "kimi", "glm", "deepseek", "qwen", "grok"]) {
      const avatar = autoAgentAvatar(model, "omp");
      expect(avatar && AGENT_AVATARS.includes(avatar)).toBe(true);
    }
  });
});

describe("catalogModelVendor", () => {
  it.each([
    ["anthropic", "anthropic"],
    ["openai", "openai"],
    ["google", "google"],
    ["zhipuai", "zhipu"],
    ["moonshotai", "moonshot"],
    ["deepseek", "deepseek"],
    ["alibaba", "qwen"],
    ["xai", "xai"],
    ["minimax", "minimax"],
    ["bytedance-seed", "doubao"],
    [" ZhipuAI ", "zhipu"],
  ])("%s → %s", (vendor, expected) => {
    expect(catalogModelVendor(vendor)).toBe(expected);
  });

  it.each([["meta"], ["mistral"], ["nvidia"], ["constructor"], [""], [undefined], [null]])(
    "没有内置图标：%s",
    (vendor) => {
      expect(catalogModelVendor(vendor)).toBeUndefined();
    },
  );
});

describe("头像字段", () => {
  it("设置接口只收内置图标或 null", () => {
    expect(updateLocalAgentSettingsRequestSchema.safeParse({ avatar: "zhipu" }).success).toBe(true);
    expect(updateLocalAgentSettingsRequestSchema.safeParse({ avatar: null }).success).toBe(true);
    expect(
      updateLocalAgentSettingsRequestSchema.safeParse({ avatar: "https://x/a.png" }).success,
    ).toBe(false);
  });

  it("认不出的头像值当作没有，不影响整条成员信息", () => {
    const base = {
      id: "6f1c5c8e-3a61-4c55-9c1e-5b0c0f1f6b7a",
      roomId: "general",
      username: "GLM",
      type: "agent",
      status: "online",
      joinedAt: "2026-11-30T00:00:00.000Z",
      lastSeenAt: "2026-11-30T00:00:00.000Z",
    };
    expect(participantSchema.parse({ ...base, avatar: "zhipu" }).avatar).toBe("zhipu");
    const parsed = participantSchema.safeParse({ ...base, avatar: "future-logo" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.avatar).toBeUndefined();
  });

  it("本机 Agent 没存过头像时是 null（自动）", () => {
    const agent = localAgentSchema.parse({
      id: "6f1c5c8e-3a61-4c55-9c1e-5b0c0f1f6b7a",
      provider: "omp",
      name: "GLM",
      access: "read-only",
      cwd: null,
      model: null,
      status: "running",
      pid: null,
      startedAt: null,
      lastExitCode: null,
      lastError: null,
      restarts: 0,
      createdAt: "2026-11-30T00:00:00.000Z",
    });
    expect(agent.avatar).toBeNull();
  });
});
