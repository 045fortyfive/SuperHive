import { z } from "zod";

/**
 * Agent 头像：内置图标的标识。前 13 个是运行时的标识（和 provider 同名，bee 是内置运行时，picli 是用户自己装的 pi），后面是模型厂商的标识；
 * grok 既是厂商 xAI 的标识，也是运行时 Grok Build（provider grok）的标识，kimi、qwen 同样也是运行时 Kimi Code
 * （provider kimi）、Qwen Code（provider qwen）的标识，都放在厂商那一段。没有自己图标的运行时（Qoder 国内版、DeepSeek Harness）见 runtimeAvatar。
 * 设置里选「自动」时不存（null），由 autoAgentAvatar 按模型认厂商；只能选内置图标，不能上传图片。
 */
export const AGENT_AVATARS = [
  "claude",
  "codex",
  "copilot",
  "gemini",
  "agy",
  "opencode",
  "omp",
  "openclaw",
  "qoder",
  "codebuddy",
  "kiro",
  "bee",
  "picli",
  "anthropic",
  "openai",
  "kimi",
  "zhipu",
  "deepseek",
  "qwen",
  "grok",
  "minimax",
  "mimo",
] as const;
export const agentAvatarSchema = z.enum(AGENT_AVATARS);
export type AgentAvatar = z.infer<typeof agentAvatarSchema>;

/** 模型厂商；认不出时为 undefined */
export type ModelVendor =
  | "anthropic"
  | "openai"
  | "google"
  | "moonshot"
  | "zhipu"
  | "deepseek"
  | "qwen"
  | "xai"
  | "minimax"
  | "xiaomi";

/** 厂商对应的头像 */
const VENDOR_AVATARS: Record<ModelVendor, AgentAvatar> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gemini",
  moonshot: "kimi",
  zhipu: "zhipu",
  deepseek: "deepseek",
  qwen: "qwen",
  xai: "grok",
  minimax: "minimax",
  xiaomi: "mimo",
};

/** 运行时自己就是这家厂商的：跑自家模型时仍显示运行时的标识（Claude Code 跑 Claude 还是 Claude Code 的图标） */
const RUNTIME_VENDORS: Partial<Record<string, ModelVendor>> = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
  agy: "google",
  grok: "xai",
  kimi: "moonshot",
  dsh: "deepseek",
  qwen: "qwen",
};

/**
 * 没有单独图标的运行时用哪个图标：Qoder 国内版（qodercn）和国际版同一个标识，DeepSeek Harness（dsh）用 DeepSeek 的标识。
 * 其余运行时的图标就是和 provider 同名的那个（不在内置图标里的返回 undefined，界面写「AI」）
 */
const RUNTIME_AVATAR_ALIASES: Partial<Record<string, AgentAvatar>> = {
  qodercn: "qoder",
  dsh: "deepseek",
};

export function runtimeAvatar(provider: string | null | undefined): AgentAvatar | undefined {
  const key = provider?.trim().toLowerCase();
  if (!key) return undefined;
  const alias = Object.hasOwn(RUNTIME_AVATAR_ALIASES, key)
    ? RUNTIME_AVATAR_ALIASES[key]
    : undefined;
  if (alias) return alias;
  return (AGENT_AVATARS as readonly string[]).includes(key) ? (key as AgentAvatar) : undefined;
}

/**
 * 按词认厂商：模型名切成词（字母数字连续的一段），任一词命中就算。按顺序比，前面的先命中。
 * 只认模型名里的厂商或系列名，不认托管平台（openrouter、bedrock、together 这类）。
 */
const VENDOR_RULES: Array<[ModelVendor, (word: string) => boolean]> = [
  ["anthropic", (word) => /^(claude|opus|sonnet|haiku|opusplan|anthropic)$/.test(word)],
  ["openai", (word) => /^(gpt\d*|chatgpt|openai|codex|o[1-9])$/.test(word)],
  ["google", (word) => /^(gemini|gemma)\d*$/.test(word) || word === "google"],
  ["moonshot", (word) => /^(kimi|moonshot)/.test(word)],
  ["zhipu", (word) => /^(glm|chatglm|zhipu|bigmodel)/.test(word)],
  ["deepseek", (word) => word.startsWith("deepseek")],
  ["qwen", (word) => /^(qwen|qwq|tongyi)/.test(word)],
  ["xai", (word) => /^(grok|xai)/.test(word)],
  ["minimax", (word) => /^(minimax|abab)/.test(word)],
  // mimo-v2.6-flash、XiaomiMiMo/MiMo-V2.6-Flash、xiaomi-mimo-v2-6-flash
  ["xiaomi", (word) => /^(mimo|xiaomi)/.test(word)],
];

function vendorOfSegment(segment: string): ModelVendor | undefined {
  // x-ai/grok-4 这类前缀：拆成词后是 x 和 ai，单独认
  if (/^x-?ai$/.test(segment)) return "xai";
  if (/^z-?ai(-org)?$/.test(segment)) return "zhipu";
  const words = segment.split(/[^a-z0-9]+/).filter(Boolean);
  for (const [vendor, matches] of VENDOR_RULES) {
    if (words.some(matches)) return vendor;
  }
  return undefined;
}

/**
 * 认出模型是哪家的：`zhipu-coding-plan/glm-5.4` → zhipu，`claude-opus-5-5[1m]` → anthropic，
 * `openrouter/moonshotai/kimi-k2` → moonshot。带斜杠的从最后一段（模型本身）往前认，
 * 托管在别家平台上的模型按模型本身算（`dashscope/kimi-k2` 是 Kimi 不是千问）。
 */
export function modelVendor(model: string | null | undefined): ModelVendor | undefined {
  const normalized = model?.trim().toLowerCase();
  if (!normalized) return undefined;
  const segments = normalized.split("/").filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const vendor = vendorOfSegment(segments[index]!);
    if (vendor) return vendor;
  }
  return undefined;
}

/**
 * models.dev 资料库里的厂商（规范 id 的前缀，如 zhipuai/glm-5.3 的 zhipuai）→ 头像用的厂商。
 * 没列的（meta、mistral…）没有内置图标，当认不出
 */
const CATALOG_VENDORS: Partial<Record<string, ModelVendor>> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  zhipuai: "zhipu",
  moonshotai: "moonshot",
  deepseek: "deepseek",
  alibaba: "qwen",
  xai: "xai",
  minimax: "minimax",
  xiaomi: "xiaomi",
};

export function catalogModelVendor(vendor: string | null | undefined): ModelVendor | undefined {
  const key = vendor?.trim().toLowerCase();
  return key && Object.hasOwn(CATALOG_VENDORS, key) ? CATALOG_VENDORS[key] : undefined;
}

/**
 * 「自动」头像：按模型认出厂商、且不是运行时自家的模型时，显示厂商图标；否则返回 undefined，
 * 由界面显示运行时 CLI 的图标（再认不出就显示字母头像）。
 * 先按模型名认；认不出再看 models.dev 资料库查到的厂商（catalogVendor，查不到不传）。
 */
export function autoAgentAvatar(
  model: string | null | undefined,
  provider: string | null | undefined,
  catalogVendor?: string | null,
): AgentAvatar | undefined {
  const vendor = modelVendor(model) ?? catalogModelVendor(catalogVendor);
  if (!vendor) return undefined;
  const runtime = provider?.trim().toLowerCase();
  if (runtime && RUNTIME_VENDORS[runtime] === vendor) return undefined;
  return VENDOR_AVATARS[vendor];
}

/** 显示用的头像：设置里选了就用选的，否则按「自动」规则 */
export function resolveAgentAvatar(input: {
  avatar?: AgentAvatar | null | undefined;
  model?: string | null | undefined;
  provider?: string | null | undefined;
  /** models.dev 资料库里这个模型的厂商；只在按名字认不出时用 */
  catalogVendor?: string | null | undefined;
}): AgentAvatar | undefined {
  return input.avatar ?? autoAgentAvatar(input.model, input.provider, input.catalogVendor);
}
