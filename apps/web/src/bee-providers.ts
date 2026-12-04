import { t } from "./i18n";

/** 内置 Bee 的「服务商」下拉：服务商 id（pi 里的 provider 名）对应的名字（品牌名不翻译） */
export const BEE_PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  "moonshotai-cn": "Kimi · Moonshot（国内）",
  moonshotai: "Kimi · Moonshot（海外）",
  "kimi-coding": "Kimi For Coding",
  "zai-coding-cn": "GLM · 智谱 Coding Plan（国内）",
  zai: "GLM · Z.ai Coding Plan（海外）",
  google: "Gemini",
  xai: "xAI",
  mistral: "Mistral",
  groq: "Groq",
  "minimax-cn": "MiniMax（国内）",
  minimax: "MiniMax（海外）",
  custom: "自定义（OpenAI 兼容地址）",
};

/** 下拉里一个选项显示什么：Bee 的服务商用名字，其余照原样（配置里的原值） */
export function optionLabel(provider: string, fieldId: string, option: string): string {
  if (provider === "bee" && fieldId === "provider") {
    const label = BEE_PROVIDER_LABELS[option];
    return label ? t(label) : option;
  }
  return option;
}
