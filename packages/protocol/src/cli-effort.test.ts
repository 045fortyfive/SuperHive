import { describe, expect, it } from "vitest";
import {
  canonicalClaudeModel,
  claudeDefaultEffort,
  claudeIgnoresLegacyEffort,
  resolveCliEffort,
  type CliEffortConfig,
} from "./index.js";

const USER = "~/.claude/settings.json";

function claude(layers: CliEffortConfig["layers"], extra: Partial<CliEffortConfig> = {}) {
  return { layers, fallback: "claude", ...extra } satisfies CliEffortConfig;
}

describe("Claude 模型规则（与 Claude Code 2.1.332 的 /effort status 实测一致）", () => {
  it("规范化模型名：大小写、[1m]、日期、Bedrock 写法", () => {
    expect(canonicalClaudeModel("claude-opus-5-5[1M]")).toBe("claude-opus-5-5");
    expect(canonicalClaudeModel("claude-opus-5-5-20261001")).toBe("claude-opus-5-5");
    expect(canonicalClaudeModel("us.anthropic.claude-opus-5-5-v1:0")).toBe("claude-opus-5-5");
    expect(canonicalClaudeModel("claude-opus-4-1@20250805")).toBe("claude-opus-4-1");
  });

  it("用户配置的旧写法 effortLevel：Opus 5.5 / Sonnet 5.5 / Haiku 5.5 / Fable 5.2 及之后不认", () => {
    for (const model of [
      "claude-opus-5-5",
      "claude-opus-5-5[1m]",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "claude-opus-6",
      "claude-opus-5-6",
      "claude-sonnet-6-0",
    ])
      expect(claudeIgnoresLegacyEffort(model), model).toBe(true);
    for (const model of [
      "claude-fable-5-1",
      "claude-fable-5-cc",
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-sonnet-5",
      "claude-haiku-4-5-20251001-cc",
      "deepseek-v4-pro",
      "gpt-x",
    ])
      expect(claudeIgnoresLegacyEffort(model), model).toBe(false);
  });

  it("模型默认档", () => {
    expect(claudeDefaultEffort("claude-opus-5-5")).toBe("medium");
    expect(claudeDefaultEffort("claude-fable-5-2")).toBe("medium");
    expect(claudeDefaultEffort("claude-sonnet-5-5")).toBe("medium");
    expect(claudeDefaultEffort("claude-haiku-5-5")).toBe("medium");
    expect(claudeDefaultEffort("claude-opus-4-7")).toBe("xhigh");
    expect(claudeDefaultEffort("claude-opus-5")).toBe("high");
    expect(claudeDefaultEffort("claude-opus-4-6")).toBe("high");
    expect(claudeDefaultEffort("claude-fable-5-1")).toBe("high");
    expect(claudeDefaultEffort("claude-opus-6")).toBe("high");
    expect(claudeDefaultEffort("deepseek-v4-pro")).toBe("high");
    // 不支持思考强度
    expect(claudeDefaultEffort("claude-haiku-4-5")).toBeUndefined();
    expect(claudeDefaultEffort("claude-sonnet-4-5")).toBeUndefined();
    expect(claudeDefaultEffort("claude-3-5-sonnet-20241022")).toBeUndefined();
  });
});

describe("resolveCliEffort：Claude", () => {
  const legacyUser = { source: USER, kind: "file", effort: "xhigh", legacy: true } as const;

  it("Opus 5.5 不认用户配置的旧写法，用模型默认档，并说明为什么", () => {
    expect(resolveCliEffort(claude([legacyUser]), "claude-opus-5-5[1M]")).toEqual({
      from: "default",
      effort: "medium",
      model: "claude-opus-5-5[1M]",
      ignored: { source: USER, effort: "xhigh" },
    });
  });

  it("老模型认旧写法", () => {
    expect(resolveCliEffort(claude([legacyUser]), "claude-opus-5")).toMatchObject({
      from: "layer",
      effort: "xhigh",
      source: USER,
    });
  });

  it("没选模型时按默认模型算；默认模型也不知道又只有旧写法时说读不准", () => {
    expect(
      resolveCliEffort(claude([legacyUser], { defaultModel: "claude-opus-5-5[1M]" }), ""),
    ).toMatchObject({ from: "default", effort: "medium" });
    expect(resolveCliEffort(claude([legacyUser]), "")).toEqual({ from: "unknown" });
  });

  it("别名按 ANTHROPIC_DEFAULT_*_MODEL 指向的模型算", () => {
    const config = claude([legacyUser], {
      aliases: { opus: "claude-opus-5-5[1M]", sonnet: "claude-fable-5-cc[1M]" },
    });
    expect(resolveCliEffort(config, "opus")).toMatchObject({ from: "default", effort: "medium" });
    expect(resolveCliEffort(config, "sonnet")).toMatchObject({ from: "layer", effort: "xhigh" });
    expect(resolveCliEffort(config, "opusplan")).toMatchObject({ effort: "xhigh" });
  });

  it("优先级：环境变量 > 托管 > local > 项目 > 用户；每层按模型的比顶层优先", () => {
    const layers: CliEffortConfig["layers"] = [
      { source: "CLAUDE_CODE_EFFORT_LEVEL", kind: "env", effort: "low" },
      { source: "managed-settings.json", kind: "file", effort: "high" },
      {
        source: ".claude/settings.local.json",
        kind: "file",
        models: { "claude-opus-5-5": "medium" },
      },
      { source: ".claude/settings.json", kind: "file", effort: "xhigh" },
      legacyUser,
    ];
    const model = "claude-opus-5-5";
    expect(resolveCliEffort(claude(layers), model)).toMatchObject({
      from: "layer",
      effort: "low",
      source: "CLAUDE_CODE_EFFORT_LEVEL",
    });
    expect(resolveCliEffort(claude(layers.slice(1)), model)).toMatchObject({
      source: "managed-settings.json",
      effort: "high",
    });
    expect(resolveCliEffort(claude(layers.slice(2)), model)).toMatchObject({
      source: ".claude/settings.local.json",
      effort: "medium",
    });
    // 按模型的只对那个模型：别的模型落到下一层
    expect(resolveCliEffort(claude(layers.slice(2)), "claude-opus-5")).toMatchObject({
      source: ".claude/settings.json",
      effort: "xhigh",
    });
    // 项目层的顶层 effortLevel 对所有模型都算（不是旧写法）
    expect(resolveCliEffort(claude(layers.slice(3)), model)).toMatchObject({
      source: ".claude/settings.json",
      effort: "xhigh",
    });
  });

  it("用户配置里按模型存的档位对 Opus 5.5 有效", () => {
    const layer = {
      source: USER,
      kind: "file",
      effort: "xhigh",
      legacy: true,
      models: { "claude-opus-5-5": "high" },
    } as const;
    expect(resolveCliEffort(claude([layer]), "claude-opus-5-5[1M]")).toMatchObject({
      from: "layer",
      effort: "high",
      source: USER,
    });
  });

  it("环境变量 auto：不传强度", () => {
    const config = claude([
      { source: "CLAUDE_CODE_EFFORT_LEVEL", kind: "env", effort: "auto" },
      legacyUser,
    ]);
    expect(resolveCliEffort(config, "claude-opus-5")).toEqual({
      from: "auto",
      source: "CLAUDE_CODE_EFFORT_LEVEL",
      model: "claude-opus-5",
    });
  });

  it("maxEffortLevel 取各层最低的上限；按模型的上限比顶层优先", () => {
    const config = claude([
      { source: "managed-settings.json", kind: "file", cap: "high" },
      { source: USER, kind: "file", effort: "xhigh", legacy: true, cap: "medium" },
    ]);
    expect(resolveCliEffort(config, "claude-opus-5")).toMatchObject({
      effort: "medium",
      cappedFrom: "xhigh",
      capSource: USER,
    });
    const exempt = claude([
      {
        source: USER,
        kind: "file",
        effort: "xhigh",
        legacy: true,
        cap: "medium",
        capModels: { "claude-opus-5": "max" },
      },
    ]);
    // 按模型写 max：这个模型免掉这一层的上限
    expect(resolveCliEffort(exempt, "claude-opus-5").effort).toBe("xhigh");
  });

  it("模型没有 xhigh 时降到 high；不支持思考强度的模型不传", () => {
    expect(resolveCliEffort(claude([legacyUser]), "claude-opus-4-6")).toMatchObject({
      effort: "high",
      loweredFrom: "xhigh",
    });
    expect(resolveCliEffort(claude([legacyUser]), "claude-haiku-4-5")).toEqual({
      from: "unsupported",
      model: "claude-haiku-4-5",
    });
  });

  it("什么都没配：模型默认档", () => {
    expect(resolveCliEffort(claude([]), "claude-opus-4-7")).toMatchObject({
      from: "default",
      effort: "xhigh",
    });
    expect(resolveCliEffort(claude([]), "deepseek-v4-pro")).toMatchObject({
      from: "default",
      effort: "high",
    });
  });
});

describe("resolveCliEffort：其它运行时", () => {
  it("Codex：配置里的档位优先，没配用模型列表里的默认档，都没有就是读不到", () => {
    const set: CliEffortConfig = {
      layers: [{ source: "~/.codex/config.toml", kind: "file", effort: "xhigh" }],
      fallback: "model",
    };
    expect(resolveCliEffort(set, "gpt-6.1-sol", { modelDefault: "medium" })).toMatchObject({
      from: "layer",
      effort: "xhigh",
      source: "~/.codex/config.toml",
    });
    const unset: CliEffortConfig = { layers: [], fallback: "model" };
    expect(resolveCliEffort(unset, "gpt-6.1-sol", { modelDefault: "medium" })).toMatchObject({
      from: "default",
      effort: "medium",
    });
    expect(resolveCliEffort(unset, "kimi-k3")).toEqual({ from: "unknown", model: "kimi-k3" });
  });

  it("没有配置（拿不到）就是读不到", () => {
    expect(resolveCliEffort(undefined, "x")).toEqual({ from: "unknown" });
    expect(resolveCliEffort({ layers: [], fallback: "unknown" }, "")).toEqual({ from: "unknown" });
  });

  it("Copilot 仓库配置带上生效条件", () => {
    const config: CliEffortConfig = {
      layers: [
        {
          source: ".github/copilot/settings.json",
          kind: "file",
          effort: "low",
          condition: "trusted",
        },
        { source: "~/.copilot/settings.json", kind: "file", effort: "high" },
      ],
      fallback: "unknown",
    };
    expect(resolveCliEffort(config, "")).toEqual({
      from: "layer",
      effort: "low",
      source: ".github/copilot/settings.json",
      condition: "trusted",
    });
  });
});
