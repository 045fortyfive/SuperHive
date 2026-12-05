import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claudeConfiguredModel, listModels, removeDshProbeSession } from "./models-command.js";

describe("listModels", () => {
  it("reads Codex models from app-server model/list, skipping hidden ones", async () => {
    const listCodex = vi.fn(async () => ({
      data: [
        {
          id: "gpt-a",
          model: "gpt-a",
          displayName: "GPT A",
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "xhigh", description: "Deep" },
          ],
          defaultReasoningEffort: "xhigh",
        },
        { id: "gpt-b", model: "gpt-b", displayName: "gpt-b", hidden: false },
        { id: "gpt-secret", model: "gpt-secret", hidden: true },
      ],
    }));
    const codexConfig = () => ({ providerId: "openai", codexHome: "/nonexistent" });
    await expect(listModels({ provider: "codex", listCodex, codexConfig })).resolves.toEqual({
      provider: "codex",
      source: "runtime",
      models: [
        {
          id: "gpt-a",
          label: "GPT A",
          isDefault: true,
          efforts: ["low", "xhigh"],
          defaultEffort: "xhigh",
        },
        { id: "gpt-b" },
      ],
      efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    });
    expect(listCodex).toHaveBeenCalledWith("codex");
  });

  it("parses opencode, omp and openclaw output", async () => {
    const run = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "models" && args.length === 1)
        return "opencode/big-pickle\nzhipu-coding/glm-5.3\nsome log line\n";
      if (args.join(" ") === "models --json")
        return JSON.stringify({
          models: [
            {
              kind: "chat",
              selector: "zhipu/glm-5",
              name: "GLM-5",
              reasoning: true,
              thinking: ["low", "high", "max"],
              contextWindow: 204800,
            },
            { kind: "chat", selector: "zhipu/flat", reasoning: false, thinking: [] },
            { kind: "embedding", selector: "zhipu/embed", name: "Embed" },
          ],
        });
      return `🦞 banner\n${JSON.stringify({
        models: [
          { key: "codex/gpt-5.5", name: "gpt-5.5", available: true, tags: ["default"] },
          { key: "x/gone", name: "gone", available: false, tags: [] },
        ],
      })}`;
    });
    expect(
      (await listModels({ provider: "opencode", run, configuredDefault: () => undefined })).models,
    ).toEqual([{ id: "opencode/big-pickle" }, { id: "zhipu-coding/glm-5.3" }]);
    expect(
      (await listModels({ provider: "omp", run, configuredDefault: () => undefined })).models,
    ).toEqual([
      // omp 报了上下文窗口就带上（models.dev 只在 CLI 没给时兜底）
      {
        id: "zhipu/glm-5",
        label: "GLM-5",
        efforts: ["off", "low", "high", "max", "auto"],
        contextWindow: 204800,
      },
      { id: "zhipu/flat" },
    ]);
    expect(
      (await listModels({ provider: "opencode", run, configuredDefault: () => undefined })).efforts,
    ).toEqual([]);
    expect((await listModels({ provider: "openclaw", run })).models).toEqual([
      { id: "codex/gpt-5.5", label: "gpt-5.5", isDefault: true },
    ]);
    // 列表里没标默认的：按运行时自己的配置文件标上
    expect(
      (
        await listModels({
          provider: "opencode",
          run,
          configuredDefault: () => "zhipu-coding/glm-5.3",
        })
      ).models,
    ).toEqual([{ id: "opencode/big-pickle" }, { id: "zhipu-coding/glm-5.3", isDefault: true }]);
  });

  it("reads gemini and agy models from an ACP session", async () => {
    const listAcp = vi.fn(async (provider: "gemini" | "agy") =>
      provider === "gemini"
        ? {
            sessionId: "s",
            models: {
              currentModelId: "gemini-2.5-pro",
              availableModels: [
                { modelId: "auto", name: "Auto" },
                { modelId: "gemini-2.5-pro", name: "gemini-2.5-pro" },
              ],
            },
          }
        : {
            sessionId: "s",
            configOptions: [
              {
                id: "model",
                currentValue: "gemini-3.1-pro",
                options: [
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
                ],
              },
            ],
            models: { availableModels: [{ modelId: "ignored-when-config-options-exist" }] },
          },
    );
    await expect(listModels({ provider: "gemini", listAcp })).resolves.toEqual({
      provider: "gemini",
      source: "runtime",
      models: [
        { id: "auto", label: "Auto" },
        { id: "gemini-2.5-pro", isDefault: true },
      ],
      efforts: [],
    });
    expect((await listModels({ provider: "agy", listAcp, command: "/bin/agy" })).models).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", isDefault: true },
    ]);
    expect(listAcp).toHaveBeenLastCalledWith("agy", "/bin/agy");

    const failed = await listModels({
      provider: "agy",
      listAcp: async () => {
        throw new Error("Authentication required");
      },
    });
    expect(failed).toMatchObject({
      source: "preset",
      models: [],
      error: "Authentication required",
    });
  });

  it("reads dsh's grouped models as provider/model with the current model's efforts", async () => {
    // dsh 0.2.2-rc.5 实测的 session/new（节选）
    const listAcp = vi.fn(async () => ({
      sessionId: "s",
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: '["deepseek-official","deepseek-v4-flash"]',
          options: [
            {
              group: "deepseek-official",
              name: "deepseek-official",
              options: [
                { value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
              ],
            },
            {
              group: "zhipu-coding",
              name: "zhipu-coding",
              options: [{ value: '["zhipu-coding","glm-5.1"]', name: "glm-5.1" }],
            },
          ],
        },
        {
          id: "reasoning_effort",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "off", name: "Off" },
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ],
        },
      ],
    }));
    await expect(listModels({ provider: "dsh", listAcp })).resolves.toEqual({
      provider: "dsh",
      source: "runtime",
      models: [
        {
          id: "deepseek-official/deepseek-v4-flash",
          label: "deepseek-v4-flash",
          isDefault: true,
          efforts: ["off", "low", "high", "max"],
          defaultEffort: "high",
        },
        { id: "zhipu-coding/glm-5.1", label: "glm-5.1" },
      ],
      efforts: ["off", "low", "high", "max"],
    });
    expect(listAcp).toHaveBeenLastCalledWith("dsh", "dsh");
  });

  it("reads Kimi Code and Qoder models from an ACP session, with their own command names", async () => {
    const listAcp = vi.fn(async (provider: string) =>
      provider === "kimi"
        ? {
            sessionId: "s",
            configOptions: [
              {
                id: "model",
                category: "model",
                currentValue: "kimi-code/k3",
                options: [
                  { value: "kimi-code/k3", name: "K3" },
                  { value: "zhipu/glm-5.1", name: "glm-5.1" },
                ],
              },
              {
                id: "thinking",
                category: "thought_level",
                currentValue: "high",
                options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }],
              },
            ],
          }
        : {
            sessionId: "s",
            configOptions: [
              { id: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
            ],
          },
    );
    expect((await listModels({ provider: "kimi", listAcp })).models).toEqual([
      {
        id: "kimi-code/k3",
        label: "K3",
        isDefault: true,
        efforts: ["off", "low", "high", "max"],
        defaultEffort: "high",
      },
      { id: "zhipu/glm-5.1", label: "glm-5.1" },
    ]);
    expect(listAcp).toHaveBeenLastCalledWith("kimi", "kimi");
    const qoder = await listModels({ provider: "qodercn", listAcp });
    expect(qoder).toMatchObject({
      models: [{ id: "auto", label: "Auto", isDefault: true }],
      efforts: [],
    });
    expect(listAcp).toHaveBeenLastCalledWith("qodercn", "qoderclicn");
    await listModels({ provider: "qoder", listAcp });
    expect(listAcp).toHaveBeenLastCalledWith("qoder", "qodercli");
  });

  it("reads Qwen Code models from an ACP session as bare names", async () => {
    const listAcp = vi.fn(async () => ({
      sessionId: "q",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "$runtime|openai|glm-4.7(openai)",
          options: [
            { value: "$runtime|openai|glm-4.7(openai)", name: "[Runtime] glm-4.7" },
            { value: "qwen3.5-plus(dashscope)", name: "Qwen 3.5 Plus" },
          ],
        },
      ],
    }));
    expect(await listModels({ provider: "qwen", listAcp })).toMatchObject({
      source: "runtime",
      models: [
        { id: "glm-4.7", label: "[Runtime] glm-4.7", isDefault: true },
        { id: "qwen3.5-plus", label: "Qwen 3.5 Plus" },
      ],
    });
    expect(listAcp).toHaveBeenLastCalledWith("qwen", "qwen");
  });

  it("reads Kiro models from kiro-cli chat --list-models without opening a session", async () => {
    const run = vi.fn(async () =>
      JSON.stringify({
        models: [
          { model_id: "auto", model_name: "auto", description: "Picks a model per prompt" },
          { model_id: "claude-sonnet-4.5", model_name: "claude-sonnet-4.5" },
        ],
        default_model: "auto",
      }),
    );
    expect(await listModels({ provider: "kiro", run })).toMatchObject({
      source: "runtime",
      models: [
        { id: "auto", isDefault: true, description: "Picks a model per prompt" },
        { id: "claude-sonnet-4.5" },
      ],
    });
    expect(run).toHaveBeenLastCalledWith("kiro-cli", ["chat", "--list-models", "--format", "json"]);
    // 没登录时它打印一句话、退出码 0：原话交给人看
    const loggedOut = vi.fn(
      async () =>
        "Not logged in. Set the KIRO_API_KEY environment variable or run `kiro-cli login` first.\n",
    );
    expect(await listModels({ provider: "kiro", run: loggedOut })).toMatchObject({
      source: "preset",
      models: [],
      error: expect.stringContaining("kiro-cli login"),
    });
  });

  it("reads CodeBuddy models from the --model line of codebuddy --help", async () => {
    // 2.189.0 实测的写法：一行很长，括号里逗号分隔
    const run = vi.fn(
      async () =>
        "  --model <model>      Model for the current session. Please provide the model ID. Currently supported:\n" +
        "                       (default-model, fast-model, glm-5.3, kimi-k3)\n  --add-dir <dirs...>\n",
    );
    expect(await listModels({ provider: "codebuddy", run })).toMatchObject({
      source: "runtime",
      models: [
        { id: "default-model", isDefault: true },
        { id: "fast-model" },
        { id: "glm-5.3" },
        { id: "kimi-k3" },
      ],
    });
    expect(run).toHaveBeenLastCalledWith("codebuddy", ["--help"]);
  });

  it("removes only dsh's empty probe session", () => {
    const home = mkdtempSync(path.join(tmpdir(), "dsh-home-"));
    try {
      const empty = path.join(
        home,
        "sessions",
        "--probe--",
        "06ae39f8-791e-4ddb-a1ba-11dd8ae0596d",
      );
      const used = path.join(home, "sessions", "--probe--", "5be709fd-34c7-44e4-b13b-e73ceae4e254");
      for (const dir of [empty, used]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), "x".repeat(310));
        writeFileSync(path.join(dir, "session.lock"), "");
      }
      writeFileSync(path.join(used, "attachments.json"), "[]");
      removeDshProbeSession({ sessionId: "06ae39f8-791e-4ddb-a1ba-11dd8ae0596d" }, home);
      removeDshProbeSession({ sessionId: "5be709fd-34c7-44e4-b13b-e73ceae4e254" }, home);
      removeDshProbeSession({ sessionId: "../../etc" }, home);
      expect(existsSync(empty)).toBe(false);
      expect(existsSync(used)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads grok models and per-model efforts from the ACP handshake", async () => {
    // grok 1.0.98 登录后 initialize 的 _meta.modelState（节选）
    const initialize = (defaultAuthMethodId: string | null) => ({
      protocolVersion: 1,
      authMethods: [{ id: "grok.com" }],
      _meta: {
        defaultAuthMethodId,
        modelState: {
          currentModelId: "grok-4.7",
          availableModels: [
            {
              modelId: "grok-4.7",
              name: "Grok 4.7",
              description: "SpaceXAI's latest frontier model",
              _meta: {
                totalContextTokens: 256000,
                reasoningEfforts: [
                  { id: "xhigh", value: "xhigh", default: false },
                  { id: "high", value: "high", default: true },
                  { id: "medium", value: "medium", default: false },
                  { id: "low", value: "low", default: false },
                ],
              },
            },
            {
              modelId: "grok-4.5",
              name: "Grok 4.5",
              _meta: {
                reasoningEfforts: [
                  { value: "high", default: true },
                  { value: "low", default: false },
                ],
              },
            },
          ],
        },
      },
    });
    const listAcp = vi.fn(async () => initialize("cached_token"));
    await expect(listModels({ provider: "grok", listAcp, command: "/bin/grok" })).resolves.toEqual({
      provider: "grok",
      source: "runtime",
      models: [
        {
          id: "grok-4.7",
          label: "Grok 4.7",
          description: "SpaceXAI's latest frontier model",
          isDefault: true,
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "high",
          contextWindow: 256000,
        },
        {
          id: "grok-4.5",
          label: "Grok 4.5",
          efforts: ["low", "high"],
          defaultEffort: "high",
        },
      ],
      efforts: ["low", "medium", "high", "xhigh"],
    });
    expect(listAcp).toHaveBeenLastCalledWith("grok", "/bin/grok");

    // 没登录：grok 只给内置的模型，照样列出并提示去登录
    const signedOut = await listModels({
      provider: "grok",
      listAcp: async () => initialize(null),
    });
    expect(signedOut).toMatchObject({
      source: "preset",
      error: "Grok Build 还没登录，在终端运行 grok login",
    });
    expect(signedOut.models.map((model) => model.id)).toEqual(["grok-4.7", "grok-4.5"]);

    const failed = await listModels({
      provider: "grok",
      listAcp: async () => {
        throw new Error("spawn grok ENOENT");
      },
    });
    expect(failed).toMatchObject({ source: "preset", models: [], error: "spawn grok ENOENT" });
  });

  it("gives common options for runtimes without a model list command", async () => {
    const run = vi.fn();
    const claude = await listModels({
      provider: "claude",
      run,
      configuredDefault: () => undefined,
      claudeApi: async () => ({ kind: "oauth" }),
    });
    expect(claude.source).toBe("preset");
    expect(claude.presetReason).toBe("oauth");
    expect(claude.error).toBeUndefined();
    expect(claude.models.map((model) => model.id)).toEqual(["opus", "sonnet", "haiku", "opusplan"]);
    expect(claude.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(run).not.toHaveBeenCalled();
  });

  it("marks the model Claude Code is configured to use as the runtime default", async () => {
    const claudeApi = async () => ({ kind: "oauth" as const });
    const listed = await listModels({
      provider: "claude",
      configuredDefault: () => "claude-opus-5-5[1M]",
      claudeApi,
    });
    expect(listed.models[0]).toEqual({ id: "claude-opus-5-5[1M]", isDefault: true });
    const alias = await listModels({
      provider: "claude",
      configuredDefault: () => "sonnet",
      claudeApi,
    });
    expect(alias.models.find((model) => model.isDefault)?.id).toBe("sonnet");
    expect(claudeConfiguredModel({ ANTHROPIC_MODEL: " haiku " })).toBe("haiku");
    expect(claudeConfiguredModel({ CLAUDE_CONFIG_DIR: "/nonexistent-claude-dir" })).toBeUndefined();
  });

  it("reports why the list could not be fetched instead of failing", async () => {
    const result = await listModels({
      provider: "opencode",
      run: async () => {
        throw new Error("spawn opencode ENOENT");
      },
    });
    expect(result).toEqual({
      provider: "opencode",
      source: "preset",
      models: [],
      efforts: [],
      error: "spawn opencode ENOENT",
    });
  });
});

describe("runtime default model from config files", () => {
  it("reads OpenCode's top-level model and omp's default role", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { ompConfiguredModel, opencodeConfiguredModel } = await import("./models-command.js");
    const root = mkdtempSync(path.join(tmpdir(), "models-default-"));
    mkdirSync(path.join(root, "opencode"));
    writeFileSync(
      path.join(root, "opencode", "opencode.jsonc"),
      '{\n  // 注释\n  "agent": { "x": {\n      "model": "nested/one" } },\n  "model": "zhipu-coding/glm-5.3"\n}\n',
    );
    expect(opencodeConfiguredModel({ XDG_CONFIG_HOME: root })).toBe("zhipu-coding/glm-5.3");
    expect(opencodeConfiguredModel({ XDG_CONFIG_HOME: path.join(root, "none") })).toBeUndefined();
    mkdirSync(path.join(root, ".omp", "agent"), { recursive: true });
    writeFileSync(
      path.join(root, ".omp", "agent", "config.yml"),
      "modelRoles:\n  default: zhipu-coding-plan/glm-5.3:max\n  smol: other/x\ntheme:\n  dark: t\n",
    );
    expect(ompConfiguredModel(root)).toBe("zhipu-coding-plan/glm-5.3");
    expect(ompConfiguredModel(path.join(root, "none"))).toBeUndefined();
  });
});
