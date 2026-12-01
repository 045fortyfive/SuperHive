import { z } from "zod";

/**
 * 没给 Agent 指定思考强度时（不传参数），它的 CLI 自己会用哪一档。
 *
 * Server 只读 CLI 配置里跟强度有关的几个值（档位、按模型的档位、上限、别名指向的模型名），
 * 按 CLI 自己的优先级排成 layers 交给网页；网页按当前选的模型用 resolveCliEffort 算出档位和来源。
 * 档位跟模型有关（Claude 的 modelSettings、旧写法只对老模型生效、各模型默认档不同），
 * 所以把规则交给网页算：网页上换了模型、手填了模型，不用再问 Server。
 *
 * Claude Code 的规则（code.claude.com/docs/en/model-config「Adjust effort level」、
 * settings-reference 的 effortLevel / modelSettings / maxEffortLevel；本机用 2.1.332 的 `/effort status` 逐条实测过）：
 * 1. 环境变量 CLAUDE_CODE_EFFORT_LEVEL（settings 的 env 块里设的也算）；auto / unset 表示不传强度、由接口按模型定；
 * 2. （会话里 /effort、--effort：Hive 不传，跳过）
 * 3. settings 各层，从高到低：托管 > 项目 local > 项目 > 用户。每层先看 modelSettings[模型].effortLevel，
 *    再看顶层 effortLevel；第一层对这个模型设了的就是它。用户配置里的顶层 effortLevel 是旧写法，
 *    Opus 5.5、Sonnet 5.5、Haiku 5.5、Fable 5.2 及之后的模型不认；其它层的顶层 effortLevel 对所有模型都算。
 *    settings 里只收 low / medium / high / xhigh，写 max 不算；
 * 4. 模型默认档：Fable 5.2、Opus 5.5、Sonnet 5.5、Haiku 5.5 是 medium，Opus 4.7 是 xhigh，
 *    其它支持强度的是 high（不认识的模型也按 high）；Haiku 4.5、Sonnet 4.5 及更早的不支持强度，不传；
 * 之后 maxEffortLevel 压到各层上限里最低的那个；模型不支持的档位降到它支持的、不高于这一档的最高档
 * （Opus 4.6、Sonnet 4.6 没有 xhigh，按 high）。
 *
 * Codex：model_reasoning_effort，按配置层合并后的值（旧版 profile 选中的 [profiles.x] 优先）；没配就是模型默认档
 * （模型列表 model/list 里的 defaultReasoningEffort）。
 */

const effort = z.string().max(32);

export const cliEffortLayerSchema = z.object({
  /** 给人看的出处：配置文件路径（家目录写成 ~）或环境变量名 */
  source: z.string().max(300),
  /** env：环境变量；file：配置文件 */
  kind: z.enum(["env", "file"]),
  /** 这一层对所有模型设的档位；Claude 的 auto 表示不传强度 */
  effort: effort.optional(),
  /** 这一层按模型设的档位（键是规范化后的模型名），比 effort 优先 */
  models: z.record(z.string().max(200), effort).optional(),
  /** Claude 用户配置里顶层 effortLevel 的旧写法：Opus 5.5 及之后的模型不认 */
  legacy: z.boolean().optional(),
  /** 档位上限（Claude 的 maxEffortLevel）；capModels 里按模型的上限比它优先 */
  cap: effort.optional(),
  capModels: z.record(z.string().max(200), effort).optional(),
  /** 生效还要满足的条件：trusted=工作目录受信任（Copilot 的仓库配置） */
  condition: z.enum(["trusted"]).optional(),
});
export type CliEffortLayer = z.infer<typeof cliEffortLayerSchema>;

export const cliEffortConfigSchema = z.object({
  /** 按优先级从高到低 */
  layers: z.array(cliEffortLayerSchema).max(20),
  /** 没指定模型时 CLI 用的模型（读不到时没有） */
  defaultModel: z.string().max(200).optional(),
  /** 模型别名指向的模型（Claude：opus → claude-opus-5-5；ANTHROPIC_DEFAULT_*_MODEL 改过的按改过的） */
  aliases: z.record(z.string().max(40), z.string().max(200)).optional(),
  /** 各层都没设时：claude=按 Claude Code 的模型默认档；model=用模型列表里这个模型的默认档；unknown=不知道 */
  fallback: z.enum(["claude", "model", "unknown"]),
  /** 文件在、但格式坏了读不出来的配置文件（这一层按没设算；Codex 碰到这种文件会起不来） */
  problems: z.array(z.string().max(300)).max(10).optional(),
});
export type CliEffortConfig = z.infer<typeof cliEffortConfigSchema>;

export type CliEffortResolution = {
  /**
   * layer：配置里设的（见 source）；default：模型的默认档；auto：Claude 设成不传强度、接口按模型定；
   * unsupported：这个模型不支持思考强度，不传；unknown：读不到是哪一档
   */
  from: "layer" | "default" | "auto" | "unsupported" | "unknown";
  /** CLI 实际会用的档位（from 为 layer、default 时有） */
  effort?: string;
  /** 出处（from 为 layer、auto 时有） */
  source?: string;
  /** 出处生效的条件 */
  condition?: CliEffortLayer["condition"];
  /** 被上限压下来之前的档位，以及上限的出处 */
  cappedFrom?: string;
  capSource?: string;
  /** 模型没有这一档、降下来之前的档位 */
  loweredFrom?: string;
  /** 有一层旧写法因为模型太新不算：说明为什么不是它 */
  ignored?: { source: string; effort: string };
  /** 按哪个模型算的（别名已解析）；不知道是哪个模型时没有 */
  model?: string;
};

/** 档位由低到高（Claude 的上限、降档用） */
const LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Claude settings 里 effortLevel 收的档位（max 只能用环境变量或在会话里选） */
const CLAUDE_SETTINGS_EFFORTS = ["low", "medium", "high", "xhigh"];
const CLAUDE_ENV_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_CAPS = ["low", "medium", "high", "xhigh", "max"];

/** Claude settings 里的档位能不能用：不能用的按没设算 */
export function claudeSettingsEffort(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return CLAUDE_SETTINGS_EFFORTS.includes(value) ? value : undefined;
}

/** CLAUDE_CODE_EFFORT_LEVEL 的值：auto、unset 都是不传强度（记作 auto）；认不出的按没设 */
export function claudeEnvEffort(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "auto" || value === "unset") return "auto";
  return CLAUDE_ENV_EFFORTS.includes(value) ? value : undefined;
}

/** Claude 的 maxEffortLevel；max 表示不设上限 */
export function claudeEffortCap(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return CLAUDE_CAPS.includes(value) && value !== "max" ? value : undefined;
}

/**
 * Claude 模型名规范化，modelSettings 的键和模型都按它对：小写，去掉 [1m] 之类的后缀、
 * 日期后缀（-20250514、@20250514）、Bedrock 的 anthropic. 前缀和 -v1:0 后缀
 */
export function canonicalClaudeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/^(?:[a-z]{2,4}\.)?anthropic\./, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/[@-]\d{8}$/, "");
}

type ClaudeFamily = { family: "opus" | "sonnet" | "haiku" | "fable"; version: number };

function claudeFamily(canonical: string): ClaudeFamily | undefined {
  const match = /^claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(?![0-9])/.exec(
    canonical,
  );
  if (!match) return undefined;
  const minor = match[3] ? Number(match[3]) : 0;
  return {
    family: match[1] as ClaudeFamily["family"],
    version: Number(match[2]) + minor / 10,
  };
}

/** 用户配置里顶层 effortLevel（旧写法）这个模型认不认：Opus / Sonnet / Haiku 5.5、Fable 5.2 及之后的不认 */
export function claudeIgnoresLegacyEffort(model: string): boolean {
  const known = claudeFamily(canonicalClaudeModel(model));
  if (!known) return false;
  return known.version >= (known.family === "fable" ? 5.2 : 5.5);
}

/** Claude Code 给这个模型的默认档；undefined 表示这个模型不支持思考强度（不传） */
export function claudeDefaultEffort(model: string): string | undefined {
  const canonical = canonicalClaudeModel(model);
  const known = claudeFamily(canonical);
  if (!known) {
    // claude-3-5-sonnet 这种老写法不支持；不认识的（网关上的其它模型、以后的新命名）按 high
    return /^claude-\d/.test(canonical) ? undefined : "high";
  }
  const { family, version } = known;
  if ((family === "fable" && version === 5.2) || (family !== "fable" && version === 5.5))
    return "medium";
  if (family === "opus" && version === 4.7) return "xhigh";
  if (family === "haiku" && version < 5.5) return undefined;
  if ((family === "opus" || family === "sonnet") && version < 4.6) return undefined;
  return "high";
}

/** 这个模型支持的最高档以内、不高于 wanted 的档（Opus 4.6、Sonnet 4.6 没有 xhigh） */
function claudeSupported(model: string, wanted: string): string {
  const known = claudeFamily(canonicalClaudeModel(model));
  if (known && known.version === 4.6 && wanted === "xhigh") return "high";
  return wanted;
}

function lower(a: string, b: string): string {
  const ia = LADDER.indexOf(a);
  const ib = LADDER.indexOf(b);
  if (ia < 0 || ib < 0) return a;
  return ib < ia ? b : a;
}

/** Claude 的别名换成具体模型：opus[1m] → claude-opus-5-5；不是别名原样返回 */
function resolveAlias(model: string, aliases: Record<string, string> | undefined): string {
  const bare = model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "");
  const name = bare === "best" ? "opus" : bare === "opusplan" ? "sonnet" : bare;
  return aliases?.[name] ?? model.trim();
}

function modelKey(models: Record<string, string> | undefined, model: string): string | undefined {
  if (!models) return undefined;
  const canonical = canonicalClaudeModel(model);
  return models[canonical];
}

/**
 * 按 CLI 自己的优先级算出：没指定强度时，用 model 这个模型会是哪一档、从哪来。
 * model 为空表示 Agent 没选模型（用 config.defaultModel）；modelDefault 是模型列表里这个模型的默认档（Codex 用）。
 */
export function resolveCliEffort(
  config: CliEffortConfig | undefined,
  model: string,
  options: { modelDefault?: string | undefined } = {},
): CliEffortResolution {
  if (!config) return { from: "unknown" };
  const claude = config.fallback === "claude";
  const picked = model.trim() || config.defaultModel || "";
  const resolved = picked ? (claude ? resolveAlias(picked, config.aliases) : picked) : "";
  const withModel = resolved ? { model: resolved } : {};
  // Haiku 4.5、Sonnet 4.5 及更早的模型不支持思考强度：配了什么都不传
  if (claude && resolved && claudeDefaultEffort(resolved) === undefined)
    return { from: "unsupported", ...withModel };
  let ignored: CliEffortResolution["ignored"];
  let chosen: { effort: string; layer: CliEffortLayer } | undefined;
  for (const layer of config.layers) {
    const perModel = resolved ? modelKey(layer.models, resolved) : undefined;
    if (perModel) {
      chosen = { effort: perModel, layer };
      break;
    }
    if (!layer.effort) continue;
    if (layer.legacy) {
      // 旧写法只对老模型生效：不知道是哪个模型就说不准
      if (!resolved) return { from: "unknown", ...withModel };
      if (claudeIgnoresLegacyEffort(resolved)) {
        ignored ??= { source: layer.source, effort: layer.effort };
        continue;
      }
    }
    chosen = { effort: layer.effort, layer };
    break;
  }
  const extra = ignored ? { ignored } : {};
  if (chosen?.effort === "auto")
    return { from: "auto", source: chosen.layer.source, ...withModel, ...extra };

  let result: CliEffortResolution;
  if (chosen) {
    result = {
      from: "layer",
      effort: chosen.effort,
      source: chosen.layer.source,
      ...(chosen.layer.condition ? { condition: chosen.layer.condition } : {}),
      ...withModel,
      ...extra,
    };
  } else if (claude) {
    if (!resolved) return { from: "unknown", ...extra };
    result = { from: "default", effort: claudeDefaultEffort(resolved)!, ...withModel, ...extra };
  } else if (config.fallback === "model" && options.modelDefault) {
    result = { from: "default", effort: options.modelDefault, ...withModel };
  } else {
    return { from: "unknown", ...withModel };
  }

  const current = result.effort;
  if (claude && current) {
    // 上限：各层里最低的那个（每层按模型的上限比顶层的优先）
    let cap: { effort: string; source: string } | undefined;
    for (const layer of config.layers) {
      const value = (resolved ? modelKey(layer.capModels, resolved) : undefined) ?? layer.cap;
      if (!value) continue;
      if (!cap || lower(cap.effort, value) === value) cap = { effort: value, source: layer.source };
    }
    let level = current;
    if (cap && lower(level, cap.effort) !== level) {
      result = { ...result, cappedFrom: level, capSource: cap.source, effort: cap.effort };
      level = cap.effort;
    }
    if (resolved) {
      const supported = claudeSupported(resolved, level);
      if (supported !== level) result = { ...result, loweredFrom: level, effort: supported };
    }
  }
  return result;
}
