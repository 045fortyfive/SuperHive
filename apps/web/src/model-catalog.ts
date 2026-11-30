import { useEffect, useMemo, useSyncExternalStore } from "react";
import { modelCatalogResponseSchema, type ModelCatalogInfo } from "@superhive/protocol";

/**
 * models.dev 资料库在网页这边的缓存：按模型名向 Server 查（GET /api/model-catalog），查过的记住，
 * 同一时刻要查的合并成一次请求。只作兜底（参考价、上下文窗口），对不上的就是没有。
 * App 连上 Server 后用 setModelCatalogLoader 接上；没接时什么都查不到，界面照旧。
 */
export type ModelCatalogLoader = (models: string[]) => Promise<unknown>;

/** 查不到的过一会儿再试（资料库可能刚拉到） */
const MISS_RETRY_MS = 10 * 60_000;

let loader: ModelCatalogLoader | undefined;
const known = new Map<string, ModelCatalogInfo>();
const missedAt = new Map<string, number>();
const pending = new Set<string>();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
let scheduled = false;

function notify() {
  version += 1;
  for (const listener of listeners) listener();
}

export function setModelCatalogLoader(next: ModelCatalogLoader | undefined): void {
  if (loader === next) return;
  loader = next;
  missedAt.clear();
  // 换了 Server 连接：让用到的地方重新查一遍
  notify();
}

/** 测试用：清空缓存 */
export function resetModelCatalog(): void {
  loader = undefined;
  known.clear();
  missedAt.clear();
  pending.clear();
  inflight.clear();
  notify();
}

function flush() {
  scheduled = false;
  const current = loader;
  const models = [...pending];
  pending.clear();
  if (!current || models.length === 0) return;
  for (const model of models) inflight.add(model);
  current(models).then(
    (payload) => {
      const parsed = modelCatalogResponseSchema.safeParse(payload);
      const found = parsed.success ? parsed.data.models : {};
      const now = Date.now();
      for (const model of models) {
        inflight.delete(model);
        const info = found[model];
        if (info) known.set(model, info);
        else missedAt.set(model, now);
      }
      notify();
    },
    () => {
      const now = Date.now();
      for (const model of models) {
        inflight.delete(model);
        missedAt.set(model, now);
      }
    },
  );
}

function request(models: readonly string[]) {
  if (!loader) return;
  const now = Date.now();
  for (const model of models) {
    if (!model || known.has(model) || inflight.has(model)) continue;
    const missed = missedAt.get(model);
    if (missed !== undefined && now - missed < MISS_RETRY_MS) continue;
    pending.add(model);
  }
  if (pending.size && !scheduled) {
    scheduled = true;
    queueMicrotask(flush);
  }
}

/** 查到的（没查到、还在查的不在里面） */
export function catalogInfo(model: string | undefined): ModelCatalogInfo | undefined {
  return model ? known.get(model) : undefined;
}

/** 这些模型在资料库里的信息；会在需要时向 Server 查，查到后重新渲染 */
export function useModelCatalog(
  models: readonly (string | undefined)[],
): ReadonlyMap<string, ModelCatalogInfo> {
  const ids = models.filter((model): model is string => Boolean(model));
  const key = [...new Set(ids)].sort().join("\u0000");
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
  useEffect(() => {
    if (key) request(key.split("\u0000"));
  }, [key, current]);
  return useMemo(() => {
    const result = new Map<string, ModelCatalogInfo>();
    if (!key) return result;
    for (const model of key.split("\u0000")) {
      const info = known.get(model);
      if (info) result.set(model, info);
    }
    return result;
    // current：资料库有新结果时重算
  }, [key, current]);
}
