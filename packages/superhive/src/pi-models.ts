import type { FetchLike } from "./claude-models.js";
import type { ModelEntry, ModelList } from "./models-command.js";
import { PI_EFFORTS, piConfiguredModel, piModelEfforts, readPiSettings } from "./pi-client.js";
import { beeHome, loadPi, piPaths, type PiSdk } from "./pi-runtime.js";

const FETCH_TIMEOUT_MS = 10_000;

type PiModelInfo = {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<string, unknown>>;
  contextWindow?: number;
};

type CustomProvider = { baseUrl?: unknown; apiKey?: unknown; api?: unknown; models?: unknown };

export type PiModelsOptions = {
  /** 测试注入 */
  loadPi?: () => Promise<PiSdk>;
  fetch?: FetchLike;
  /** Bee 的数据目录（默认 ~/.superhive/bee，HIVE_BEE_HOME 可改） */
  dir?: string;
  /** 测试注入：建好 ModelRuntime 后再登记 provider（例如 faux） */
  prepareRuntime?: (runtime: unknown) => void | Promise<void>;
};

function entryOf(model: PiModelInfo, defaultModel: string | undefined): ModelEntry {
  const id = `${model.provider}/${model.id}`;
  return {
    id,
    ...(model.name && model.name !== model.id ? { label: model.name } : {}),
    ...(id === defaultModel ? { isDefault: true } : {}),
    efforts: piModelEfforts(model),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
  };
}

/** auth.json 里写的是字面 key 才拿来拉模型列表（! 开头的命令、OAuth 不在这里执行） */
function literalKey(
  auth: Record<string, unknown>,
  custom: CustomProvider | undefined,
  provider: string,
) {
  const stored = auth[provider] as { type?: unknown; key?: unknown } | undefined;
  const key = stored?.type === "api_key" ? stored.key : custom?.apiKey;
  return typeof key === "string" && key && !key.startsWith("!") && !key.startsWith("$")
    ? key
    : undefined;
}

/** 自定义 OpenAI 兼容地址：GET {baseUrl}/models（标准的 data[].id） */
async function fetchCustomModels(
  baseUrl: string,
  key: string | undefined,
  fetchImpl: FetchLike,
): Promise<string[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} 的 /models 返回 HTTP ${response.status}`);
  const body = (await response.json()) as { data?: unknown };
  const data = Array.isArray(body.data) ? body.data : [];
  return data
    .map((item) => (item && typeof item === "object" ? (item as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Bee 能选的模型：用 pi 自己的模型表（和它的 /model 一样），默认服务商（settings.json 的 defaultProvider）
 * 的模型在最前，后面是其它已经配好 key 的服务商；模型名写成「服务商/模型」。自定义地址（models.json 里
 * pi 不认识的 provider）请求它的 /models 列出网关上的模型，拉不到时只列 models.json 里登记过的。
 * 每个模型带它能选的思考档位（pi 按模型判断，不推理的模型只有 off）。
 */
export async function listPiModels(options: PiModelsOptions = {}): Promise<ModelList> {
  const efforts = [...PI_EFFORTS];
  const base = { provider: "bee" as const, efforts };
  let pi: PiSdk;
  try {
    pi = await (options.loadPi ?? loadPi)();
  } catch (error) {
    return { ...base, source: "preset", models: [], error: (error as Error).message };
  }
  const paths = piPaths(options.dir ?? beeHome());
  const runtime = await pi.ModelRuntime.create({ authPath: paths.auth, modelsPath: paths.models });
  await options.prepareRuntime?.(runtime);
  const settings = readPiSettings(paths.settings);
  const defaultProvider =
    typeof settings.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
  const defaultModel = piConfiguredModel(settings);
  const customs = (readPiSettings(paths.models).providers ?? {}) as Record<string, CustomProvider>;
  const auth = readPiSettings(paths.auth);

  const providers = new Set<string>();
  if (defaultProvider) providers.add(defaultProvider);
  const others = runtime
    .getProviders()
    .map((provider) => provider.id)
    .filter((id) => id !== defaultProvider && runtime.hasConfiguredAuth(id))
    .sort((a, b) => a.localeCompare(b));
  for (const id of others) providers.add(id);
  if (!providers.size) {
    return {
      ...base,
      source: "preset",
      models: [],
      error: "还没有选服务商：先在 设置 → Agent 运行时 → Bee 选服务商并填好 API key。",
    };
  }

  const models: ModelEntry[] = [];
  let error: string | undefined;
  for (const provider of providers) {
    const known: readonly PiModelInfo[] = runtime.getModels(provider);
    const custom = customs[provider];
    const baseUrl = typeof custom?.baseUrl === "string" ? custom.baseUrl.trim() : "";
    // 自定义地址（models.json 里自己写了 api 的 provider；只改内置 provider 地址的不写 api）：
    // 先列网关上的，再补 models.json 里登记过、网关没列的
    if (baseUrl && typeof custom?.api === "string") {
      try {
        const ids = await fetchCustomModels(
          baseUrl,
          literalKey(auth, custom, provider),
          options.fetch ?? fetch,
        );
        const registered = new Map(known.map((model) => [model.id, model]));
        for (const id of ids) {
          models.push(entryOf(registered.get(id) ?? { id, provider }, defaultModel));
          registered.delete(id);
        }
        for (const model of registered.values()) models.push(entryOf(model, defaultModel));
        continue;
      } catch (cause) {
        error ??= `拉取 ${provider} 的模型列表失败：${(cause as Error).message}`;
      }
    }
    for (const model of known) models.push(entryOf(model, defaultModel));
  }
  // 配置里的默认模型不在列表里（自定义地址拉不到、或模型改名了）也补在最前
  if (defaultModel && !models.some((model) => model.id === defaultModel)) {
    models.unshift({ id: defaultModel, isDefault: true });
  }
  return { ...base, source: "runtime", models, ...(error ? { error } : {}) };
}
