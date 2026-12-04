import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ModelCatalogInfo } from "@superhive/protocol";
import type { FetchFn } from "./proxy-fetch.js";

/**
 * models.dev 模型资料库：每个模型的官方价、上下文/输出上限、思考强度、厂商。
 * 只作兜底——各 CLI 实际返回的永远优先；对不上的不给数据（宁缺勿错）。
 *
 * 数据从 https://models.dev/api.json 拉（约 7MB，不进安装包），裁剪成用得到的字段后存到数据目录，
 * 一天刷新一次；拉不到就用上次的缓存，连缓存也没有就当没有这份数据。
 * 没用 @opencode-ai/models：它把 8.5MB 的全量快照打进包里，0.0.x 几乎每天发版，接口随时会变；
 * 这里只校验用到的几个字段，单个模型格式不对就跳过那一条。
 */

export const MODELS_DEV_URL = "https://models.dev/api.json";
const FILE_VERSION = 1;
const REFRESH_MS = 24 * 60 * 60_000;
/** 拉失败后多久再试（不每次请求都去撞） */
const RETRY_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BYTES = 64 * 1024 * 1024;

/** 裁剪后的一条：provider/id 是 models.dev 里的位置，canonical 是它指向的规范模型 */
export type CatalogEntry = {
  provider: string;
  id: string;
  name: string;
  family?: string;
  context?: number;
  output?: number;
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  efforts?: string[];
  canonical?: string;
};

const positive = z.number().finite().positive();
const price = z.number().finite().nonnegative();
const rawModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  family: z.string().optional(),
  limit: z
    .object({ context: positive.optional(), output: positive.optional() })
    .partial()
    .optional(),
  cost: z
    .object({
      input: price,
      output: price,
      cache_read: price.optional(),
      cache_write: price.optional(),
    })
    .optional(),
  reasoning_options: z
    .array(z.object({ type: z.string(), values: z.array(z.string()).optional() }))
    .optional(),
  canonical_model_id: z.string().optional(),
});

/** api.json → 裁剪后的条目；整体不是对象时返回 undefined，单个模型不合格就跳过 */
export function parseModelsDev(raw: unknown): CatalogEntry[] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries: CatalogEntry[] = [];
  for (const [provider, value] of Object.entries(raw as Record<string, unknown>)) {
    const models = (value as { models?: unknown } | null)?.models;
    if (!models || typeof models !== "object") continue;
    for (const [key, model] of Object.entries(models as Record<string, unknown>)) {
      const parsed = rawModelSchema.safeParse(model);
      if (!parsed.success) continue;
      const m = parsed.data;
      const efforts = m.reasoning_options?.find((option) => option.type === "effort")?.values;
      entries.push({
        provider,
        id: key || m.id,
        name: m.name,
        ...(m.family ? { family: m.family } : {}),
        ...(m.limit?.context ? { context: m.limit.context } : {}),
        ...(m.limit?.output ? { output: m.limit.output } : {}),
        ...(m.cost
          ? {
              cost: {
                input: m.cost.input,
                output: m.cost.output,
                ...(m.cost.cache_read !== undefined ? { cacheRead: m.cost.cache_read } : {}),
                ...(m.cost.cache_write !== undefined ? { cacheWrite: m.cost.cache_write } : {}),
              },
            }
          : {}),
        ...(efforts?.length ? { efforts } : {}),
        ...(m.canonical_model_id ? { canonical: m.canonical_model_id } : {}),
      });
    }
  }
  return entries.length ? entries : undefined;
}

/* ---------------- 匹配：各 CLI 的模型名 → models.dev 的规范模型 ---------------- */

/** 模型名前缀里的 provider 写法 → models.dev 的 provider（omp、opencode、openclaw 的 selector 带前缀） */
const PROVIDER_ALIASES: Record<string, string> = {
  "zhipu-coding-plan": "zhipuai-coding-plan",
  "zhipu-coding": "zhipuai-coding-plan",
  zhipu: "zhipuai",
  glm: "zhipuai",
  moonshot: "moonshotai",
  kimi: "moonshotai",
  "kimi-coding": "kimi-code-plan-global",
  claude: "anthropic",
  gemini: "google",
  copilot: "github-copilot",
  qwen: "alibaba",
  dashscope: "alibaba",
  grok: "xai",
  "x-ai": "xai",
  "deepseek-official": "deepseek",
};

/** 运行时 CLI → 它的模型名默认对应的 models.dev provider */
const RUNTIME_PROVIDERS: Record<string, string> = {
  claude: "anthropic",
  codex: "openai",
  copilot: "github-copilot",
  gemini: "google",
  agy: "google",
  grok: "xai",
  dsh: "deepseek",
};

/** 规整写法：小写，点、下划线、空格都当连字符（Copilot 的 claude-sonnet-5.5 ↔ claude-sonnet-5-5） */
export function normalizeModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/[._\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export type CatalogIndex = {
  byKey: Map<string, CatalogEntry>;
  /** 规整后的模型名 → 条目（跨 provider） */
  byNorm: Map<string, CatalogEntry[]>;
  /** provider → 规整后的模型名 → 条目 */
  byProvider: Map<string, Map<string, CatalogEntry[]>>;
  /** 规范 id → 同一模型的所有条目 */
  groups: Map<string, CatalogEntry[]>;
  /** 被别的条目指为规范模型的 id，以及出现过的规范厂商 */
  referenced: Set<string>;
  vendors: Set<string>;
};

const keyOf = (entry: CatalogEntry) => `${entry.provider}/${entry.id}`.toLowerCase();
const groupOf = (entry: CatalogEntry) => (entry.canonical ?? keyOf(entry)).toLowerCase();
const vendorOf = (group: string) => group.split("/")[0]!;
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

export function buildCatalogIndex(entries: readonly CatalogEntry[]): CatalogIndex {
  const index: CatalogIndex = {
    byKey: new Map(),
    byNorm: new Map(),
    byProvider: new Map(),
    groups: new Map(),
    referenced: new Set(),
    vendors: new Set(),
  };
  for (const entry of entries) {
    const norm = normalizeModelId(entry.id);
    index.byKey.set(keyOf(entry), entry);
    push(index.byNorm, norm, entry);
    let provider = index.byProvider.get(entry.provider.toLowerCase());
    if (!provider) index.byProvider.set(entry.provider.toLowerCase(), (provider = new Map()));
    push(provider, norm, entry);
    push(index.groups, groupOf(entry), entry);
    if (entry.canonical) {
      index.referenced.add(entry.canonical.toLowerCase());
      index.vendors.add(vendorOf(entry.canonical.toLowerCase()));
    }
  }
  return index;
}

/**
 * 一个规范模型是不是「正主」：被别的条目指过，或者厂商自己的 provider 里就有它。
 * 转售平台（nano-gpt 之类）自己起的、没人指向的条目不算，免得和正主撞名时选错。
 */
function authoritative(index: CatalogIndex, group: string): boolean {
  if (index.referenced.has(group)) return true;
  const vendor = vendorOf(group);
  return (
    index.vendors.has(vendor) &&
    (index.groups.get(group) ?? []).some((entry) => entry.provider.toLowerCase() === vendor)
  );
}

/**
 * 候选里只有一个规范模型时才算对上。不止一个时：先看厂商自己的 provider 里列的那条
 * （deepseek/deepseek-v4-pro，转售平台可能指向别的版本），再看正主；还分不出来就放弃
 */
function pickUnique(index: CatalogIndex, candidates: readonly CatalogEntry[]) {
  const groups = [...new Set(candidates.map(groupOf))];
  if (groups.length === 1) return candidates[0];
  const listed = candidates.filter(
    (entry) => entry.provider.toLowerCase() === vendorOf(groupOf(entry)),
  );
  if (listed.length && new Set(listed.map(groupOf)).size === 1) return listed[0];
  const firstParty = groups.filter((group) => authoritative(index, group));
  if (firstParty.length === 1) return candidates.find((entry) => groupOf(entry) === firstParty[0]);
  return undefined;
}

function findIn(index: CatalogIndex, provider: string | undefined, name: string) {
  const norm = normalizeModelId(name);
  const tries = [norm, norm.replace(DATE_SUFFIX, "")].filter(
    (value, i, all) => value && all.indexOf(value) === i,
  );
  for (const value of tries) {
    if (provider) {
      const exact = index.byKey.get(`${provider}/${name}`.toLowerCase());
      if (exact) return exact;
      const scoped = index.byProvider.get(provider)?.get(value);
      if (scoped?.length) {
        const hit = pickUnique(index, scoped);
        if (hit) return hit;
      }
      continue;
    }
    // 不限 provider 时只认带版本号的名字：auto、default、opus 这类别名在各家含义不同
    if (!/\d/.test(value)) continue;
    const global = index.byNorm.get(value);
    if (global?.length) {
      const hit = pickUnique(index, global);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * 按模型名找 models.dev 里的那条。runtime 是 Agent 的运行时（claude、codex、copilot…），用来先在对应 provider 里找。
 * 支持的写法：claude-opus-5-5[1m]（去掉 [1m]、上下文按 1M）、Copilot 的 claude-sonnet-5.5、
 * omp/opencode 的 provider/model（zhipu-coding-plan/glm-5.3）、带日期后缀的版本。
 * 对不上或有歧义（几个不同的规范模型都像）返回 undefined。
 */
export function matchModel(
  index: CatalogIndex,
  model: string,
  runtime?: string,
): ModelCatalogInfo | undefined {
  let name = model.trim();
  if (!name || name.length > 200) return undefined;
  const oneM = /\[1m\]$/i.test(name);
  if (oneM) name = name.slice(0, -4);
  // 带 :思考档 后缀（omp 的 modelRoles 写法）
  name = name.replace(/:(off|minimal|low|medium|high|xhigh|max|auto)$/i, "");
  const scopes: Array<string | undefined> = [];
  const slash = name.indexOf("/");
  if (slash > 0) {
    const prefix = name.slice(0, slash).toLowerCase();
    const rest = name.slice(slash + 1);
    const provider = PROVIDER_ALIASES[prefix] ?? prefix;
    const exact = index.byKey.get(`${provider}/${rest}`.toLowerCase());
    if (exact) return describe(index, exact, oneM);
    if (index.byProvider.has(provider)) scopes.push(provider);
    name = rest.slice(rest.lastIndexOf("/") + 1);
  }
  const hint = runtime ? RUNTIME_PROVIDERS[runtime] : undefined;
  if (hint && !scopes.includes(hint)) scopes.push(hint);
  scopes.push(undefined);
  for (const scope of scopes) {
    const hit = findIn(index, scope, name);
    if (hit) return describe(index, hit, oneM);
  }
  return undefined;
}

/** 对上的条目 → 给网页的信息：名称、价格取规范模型（厂商自己的价），上下文、档位优先取对上的那条（如 Copilot 的限制） */
function describe(index: CatalogIndex, hit: CatalogEntry, oneM: boolean): ModelCatalogInfo {
  const group = groupOf(hit);
  const vendor = vendorOf(group);
  const members = index.groups.get(group) ?? [hit];
  const groupId = group.slice(vendor.length + 1);
  const primary =
    index.byKey.get(group) ??
    members.find(
      (entry) =>
        entry.provider.toLowerCase() === vendor &&
        normalizeModelId(entry.id) === normalizeModelId(groupId),
    ) ??
    members.find((entry) => entry.provider.toLowerCase() === vendor) ??
    hit;
  const cost = primary.cost;
  // 输入输出都是 0 多半是包月套餐或没填，不当成「免费」
  const usableCost = cost && (cost.input > 0 || cost.output > 0) ? cost : undefined;
  let context = hit.context ?? primary.context;
  if (oneM) context = Math.max(context ?? 0, 1_000_000);
  const output = hit.output ?? primary.output;
  const efforts = hit.efforts ?? primary.efforts;
  const family = primary.family ?? hit.family;
  return {
    id: primary.canonical ?? `${primary.provider}/${primary.id}`,
    name: primary.name,
    vendor,
    ...(family ? { family } : {}),
    ...(context ? { contextWindow: context } : {}),
    ...(output ? { outputLimit: output } : {}),
    ...(usableCost
      ? {
          price: {
            input: usableCost.input,
            output: usableCost.output,
            // 没单列缓存价的按输入价算（OpenAI、Google 写缓存不另收费）
            cacheRead: usableCost.cacheRead ?? usableCost.input,
            cacheWrite: usableCost.cacheWrite ?? usableCost.input,
          },
        }
      : {}),
    ...(efforts?.length ? { efforts: [...efforts] } : {}),
  };
}

/* ---------------- 缓存与刷新 ---------------- */

type StoredCatalog = { version: number; fetchedAt: string; entries: CatalogEntry[] };

export type ModelCatalogOptions = {
  /** 缓存文件；不给就只放内存 */
  file?: string;
  /** 拉数据；不给就不联网（只用缓存） */
  fetch?: FetchFn;
  url?: string;
  now?: () => number;
  log?: (message: string) => void;
};

export class ModelCatalog {
  private index: CatalogIndex | undefined;
  private fetchedAt: number | undefined;
  private loaded = false;
  private inflight: Promise<boolean> | undefined;
  private lastAttempt = 0;
  private readonly memo = new Map<string, ModelCatalogInfo | null>();

  constructor(private readonly options: ModelCatalogOptions = {}) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.options.file) return;
    try {
      const stored = JSON.parse(readFileSync(this.options.file, "utf8")) as StoredCatalog;
      const at = Date.parse(stored.fetchedAt);
      if (stored.version !== FILE_VERSION || !Array.isArray(stored.entries) || !Number.isFinite(at))
        return;
      this.use(stored.entries, at);
    } catch {
      // 没有缓存或坏了：当没有
    }
  }

  private use(entries: CatalogEntry[], at: number) {
    this.index = buildCatalogIndex(entries);
    this.fetchedAt = at;
    this.memo.clear();
  }

  /** 上次成功拉取的时间 */
  updatedAt(): string | undefined {
    this.load();
    return this.fetchedAt ? new Date(this.fetchedAt).toISOString() : undefined;
  }

  /** 查一个模型；数据过期时顺手在后台刷新（这次照样用旧的） */
  lookup(model: string, runtime?: string): ModelCatalogInfo | undefined {
    this.load();
    this.refreshIfStale();
    if (!this.index) return undefined;
    const key = `${runtime ?? ""}\u0000${model}`;
    const cached = this.memo.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const info = matchModel(this.index, model, runtime);
    if (this.memo.size > 5000) this.memo.clear();
    this.memo.set(key, info ?? null);
    return info;
  }

  refreshIfStale(): void {
    this.load();
    if (!this.options.fetch || this.inflight) return;
    const now = this.now();
    if (this.fetchedAt !== undefined && now - this.fetchedAt < REFRESH_MS) return;
    if (this.lastAttempt && now - this.lastAttempt < RETRY_MS) return;
    void this.refresh();
  }

  /** 现在就拉一次；成功返回 true。失败保留原来的数据 */
  refresh(): Promise<boolean> {
    this.load();
    if (this.inflight) return this.inflight;
    const fetchFn = this.options.fetch;
    if (!fetchFn) return Promise.resolve(false);
    this.lastAttempt = this.now();
    const run = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const response = await fetchFn(this.options.url ?? MODELS_DEV_URL, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const length = Number(response.headers.get("content-length") ?? 0);
        if (length > MAX_BYTES) throw new Error("too large");
        const text = await response.text();
        if (text.length > MAX_BYTES) throw new Error("too large");
        const entries = parseModelsDev(JSON.parse(text));
        if (!entries) throw new Error("unexpected format");
        const at = this.now();
        this.use(entries, at);
        this.save({ version: FILE_VERSION, fetchedAt: new Date(at).toISOString(), entries });
        return true;
      } catch (error) {
        this.options.log?.(
          `models.dev catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      } finally {
        clearTimeout(timer);
        this.inflight = undefined;
      }
    };
    this.inflight = run();
    return this.inflight;
  }

  private save(stored: StoredCatalog) {
    const file = this.options.file;
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(stored));
      renameSync(temp, file);
    } catch (error) {
      this.options.log?.(
        `models.dev catalog save failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
