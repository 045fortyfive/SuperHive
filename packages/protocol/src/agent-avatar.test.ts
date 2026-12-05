import { describe, expect, it } from "vitest";
import {
  AGENT_AVATARS,
  autoAgentAvatar,
  catalogModelVendor,
  localAgentSchema,
  modelVendor,
  participantSchema,
  resolveAgentAvatar,
  runtimeAvatar,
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
    // models.dev 里真实出现的 MiMo 写法
    ["mimo-v2.6-flash", "xiaomi"],
    ["xiaomi/mimo-v2.6-pro", "xiaomi"],
    ["XiaomiMiMo/MiMo-V2.6-Flash", "xiaomi"],
    ["xiaomimimo/mimo-v2-flash", "xiaomi"],
    ["xiaomi-mimo-v2-6-flash", "xiaomi"],
    ["openrouter/xiaomi/mimo-v2.5", "xiaomi"],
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
    ["mi-flash"],
    // 豆包已不在内置图标里：认不出，交给运行时图标
    ["doubao-seed-code-preview-latest"],
    ["bytedance-seed/seed-oss-36b-instruct"],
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
    expect(autoAgentAvatar("mimo-v2.6-flash", "opencode")).toBe("mimo");
    expect(autoAgentAvatar("doubao-seed-code", "omp")).toBeUndefined();
  });

  it("运行时跑自家模型时不换图标，跑别家的才换", () => {
    expect(autoAgentAvatar("claude-opus-5-5[1m]", "claude")).toBeUndefined();
    expect(autoAgentAvatar("gpt-6.1-sol", "codex")).toBeUndefined();
    expect(autoAgentAvatar("gemini-4-hydrogen", "gemini")).toBeUndefined();
    expect(autoAgentAvatar("gemini-4-hydrogen", "agy")).toBeUndefined();
    expect(autoAgentAvatar("grok-4.7", "grok")).toBeUndefined();
    expect(autoAgentAvatar("claude-sonnet-4.5", "copilot")).toBe("anthropic");
    expect(autoAgentAvatar("gpt-5", "copilot")).toBe("openai");
    expect(autoAgentAvatar("gemini-4-hydrogen", "copilot")).toBe("gemini");
    expect(autoAgentAvatar("glm-4.6", "claude")).toBe("zhipu");
    // Kimi Code 跑 Kimi、dsh 跑 DeepSeek 用运行时的图标；跑智谱的才换
    expect(autoAgentAvatar("kimi-code/k3", "kimi")).toBeUndefined();
    expect(autoAgentAvatar("deepseek-official/deepseek-v4-flash", "dsh")).toBeUndefined();
    expect(autoAgentAvatar("zhipu-coding/glm-5.1", "dsh")).toBe("zhipu");
    expect(autoAgentAvatar("zhipu/glm-5.1", "kimi")).toBe("zhipu");
    // Qwen Code 跑通义用 Qwen 的图标；配了别家的服务商就换成那家的
    expect(autoAgentAvatar("qwen3-coder-plus", "qwen")).toBeUndefined();
    expect(autoAgentAvatar("glm-4.7", "qwen")).toBe("zhipu");
    // CodeBuddy、Kiro 没有自家模型：跑谁家的就显示谁家
    expect(autoAgentAvatar("claude-sonnet-4.5", "kiro")).toBe("anthropic");
    expect(autoAgentAvatar("glm-4.6", "codebuddy")).toBe("zhipu");
  });

  it("没有自己图标的运行时用别名，其余用同名的图标", () => {
    expect(runtimeAvatar("qodercn")).toBe("qoder");
    expect(runtimeAvatar("dsh")).toBe("deepseek");
    expect(runtimeAvatar("qoder")).toBe("qoder");
    expect(runtimeAvatar("kimi")).toBe("kimi");
    expect(runtimeAvatar("qwen")).toBe("qwen");
    expect(runtimeAvatar("codebuddy")).toBe("codebuddy");
    expect(runtimeAvatar("kiro")).toBe("kiro");
    expect(runtimeAvatar(" Grok ")).toBe("grok");
    expect(runtimeAvatar("echo")).toBeUndefined();
    expect(runtimeAvatar("constructor")).toBeUndefined();
    expect(runtimeAvatar("toString")).toBeUndefined();
    expect(runtimeAvatar(undefined)).toBeUndefined();
  });

  it("认不出模型时交给运行时图标", () => {
    expect(autoAgentAvatar(undefined, "omp")).toBeUndefined();
    expect(autoAgentAvatar("llama-4", "opencode")).toBeUndefined();
  });

  it("按名字认不出时，用 models.dev 资料库查到的厂商", () => {
    // 名字里没有厂商字样：Kimi Code 套餐里的 k3、转售平台起的别名
    expect(autoAgentAvatar("k3.1-pro", "claude", "moonshotai")).toBe("kimi");
    expect(autoAgentAvatar("mi-flash", "omp", "xiaomi")).toBe("mimo");
    expect(autoAgentAvatar("nw-small", "opencode", "alibaba")).toBe("qwen");
    expect(autoAgentAvatar("dsv4", "omp", "deepseek")).toBe("deepseek");
    expect(autoAgentAvatar("ambient/large", "omp", "zhipuai")).toBe("zhipu");
    // 运行时自家的模型照样不换图标
    expect(autoAgentAvatar("duo-chat-fable-5", "claude", "anthropic")).toBeUndefined();
    expect(autoAgentAvatar("green-r", "codex", "openai")).toBeUndefined();
    // 资料库的厂商没有内置图标：交给运行时图标（豆包已去掉）
    expect(autoAgentAvatar("llama-5-70b", "omp", "meta")).toBeUndefined();
    expect(autoAgentAvatar("seed-2.0-code", "omp", "bytedance-seed")).toBeUndefined();
    expect(autoAgentAvatar("mi-flash", "omp", undefined)).toBeUndefined();
  });

  it("名字认得出就不看资料库", () => {
    expect(autoAgentAvatar("kimi-k3", "omp", "alibaba")).toBe("kimi");
    expect(resolveAgentAvatar({ model: "glm-5.3", provider: "omp", catalogVendor: "openai" })).toBe(
      "zhipu",
    );
    expect(
      resolveAgentAvatar({ model: "mi-flash", provider: "omp", catalogVendor: "xiaomi" }),
    ).toBe("mimo");
    expect(
      resolveAgentAvatar({
        avatar: "grok",
        model: "mi-flash",
        provider: "omp",
        catalogVendor: "xiaomi",
      }),
    ).toBe("grok");
  });

  it("设置里选了就用选的", () => {
    expect(resolveAgentAvatar({ avatar: "kimi", model: "glm-4.6", provider: "omp" })).toBe("kimi");
    expect(resolveAgentAvatar({ avatar: null, model: "glm-4.6", provider: "omp" })).toBe("zhipu");
    expect(resolveAgentAvatar({ provider: "claude" })).toBeUndefined();
  });

  it("厂商图标都在可选的头像里", () => {
    for (const model of [
      "claude",
      "gpt",
      "gemini",
      "kimi",
      "glm",
      "deepseek",
      "qwen",
      "grok",
      "minimax",
      "mimo",
    ]) {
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
    ["xiaomi", "xiaomi"],
    [" ZhipuAI ", "zhipu"],
  ])("%s → %s", (vendor, expected) => {
    expect(catalogModelVendor(vendor)).toBe(expected);
  });

  it.each([
    ["meta"],
    ["mistral"],
    ["nvidia"],
    ["constructor"],
    ["bytedance-seed"],
    ["bytedance"],
    [""],
    [undefined],
    [null],
  ])("没有内置图标：%s", (vendor) => {
    expect(catalogModelVendor(vendor)).toBeUndefined();
  });
});

describe("头像字段", () => {
  it("设置接口只收内置图标或 null", () => {
    expect(updateLocalAgentSettingsRequestSchema.safeParse({ avatar: "zhipu" }).success).toBe(true);
    expect(updateLocalAgentSettingsRequestSchema.safeParse({ avatar: null }).success).toBe(true);
    expect(updateLocalAgentSettingsRequestSchema.safeParse({ avatar: "mimo" }).success).toBe(true);
    expect(
      updateLocalAgentSettingsRequestSchema.safeParse({ avatar: "https://x/a.png" }).success,
    ).toBe(false);
    // 豆包已去掉，不能再选
    expect(updateLocalAgentSettingsRequestSchema.safeParse({ avatar: "doubao" }).success).toBe(
      false,
    );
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
    for (const avatar of ["future-logo", "doubao"]) {
      const parsed = participantSchema.safeParse({ ...base, avatar });
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.avatar).toBeUndefined();
    }
  });

  it("本机 Agent 没存过头像、或存的是已去掉的豆包时是 null（自动）", () => {
    const fields = {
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
    };
    expect(localAgentSchema.parse(fields).avatar).toBeNull();
    expect(localAgentSchema.parse({ ...fields, avatar: "doubao" }).avatar).toBeNull();
    expect(localAgentSchema.parse({ ...fields, avatar: "mimo" }).avatar).toBe("mimo");
  });
});
