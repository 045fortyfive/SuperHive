import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ModelCatalog,
  buildCatalogIndex,
  matchModel,
  normalizeModelId,
  parseModelsDev,
} from "./model-catalog.js";
import { bypassesProxy, hostBypassesProxy } from "./proxy-fetch.js";
import { buildApp } from "./app.js";

/** 从 models.dev api.json 里摘的一小份（结构照原样，字段只留用得到的和几个用不到的） */
const API = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    models: {
      "claude-opus-5-5": {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        family: "claude-opus",
        attachment: true,
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
        limit: { context: 200000, output: 128000 },
        cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
        canonical_model_id: "anthropic/claude-opus-5-5",
      },
      "claude-haiku-4-5-20251001": {
        id: "claude-haiku-4-5-20251001",
        name: "Claude Haiku 4.5",
        limit: { context: 200000, output: 64000 },
        cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
      },
      broken: { id: "broken", name: 42 },
    },
  },
  "github-copilot": {
    models: {
      "claude-opus-5.5": {
        id: "claude-opus-5.5",
        name: "Claude Opus 5.5",
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
        limit: { context: 128000, output: 32000 },
        cost: { input: 0, output: 0 },
        canonical_model_id: "anthropic/claude-opus-5-5",
      },
    },
  },
  openai: {
    models: {
      "gpt-6.1-sol": {
        id: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        reasoning_options: [{ type: "toggle" }],
        limit: { context: 1050000, output: 128000 },
        cost: { input: 2, output: 10 },
      },
    },
  },
  zhipuai: {
    models: {
      "glm-5.3": {
        id: "glm-5.3",
        name: "GLM-5.3",
        limit: { context: 1000000, output: 131072 },
        cost: { input: 1.2, output: 4.2, cache_read: 0.3, cache_write: 0 },
      },
    },
  },
  "zhipuai-coding-plan": {
    models: {
      "glm-5.3": {
        id: "glm-5.3",
        name: "GLM-5.3",
        limit: { context: 200000, output: 131072 },
        cost: { input: 0, output: 0 },
        canonical_model_id: "zhipuai/glm-5.3",
      },
    },
  },
  deepseek: {
    models: {
      "deepseek-v4-pro": {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        limit: { context: 1048576 },
        cost: { input: 0.66, output: 1.98 },
        canonical_model_id: "deepseek/deepseek-v4-pro-0813",
      },
    },
  },
  // 转售平台：同名模型可能指向别的版本，或干脆没写规范 id
  reseller: {
    models: {
      "deepseek-v4-pro": {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro (reseller)",
        cost: { input: 9, output: 9 },
        canonical_model_id: "deepseek/deepseek-v4-pro",
      },
      "glm-5.3": { id: "glm-5.3", name: "GLM 5.3 resold", cost: { input: 9, output: 9 } },
      "mystery-7": { id: "mystery-7", name: "Mystery 7 A", cost: { input: 1, output: 1 } },
      auto: { id: "auto", name: "Auto", cost: { input: 1, output: 1 } },
    },
  },
  other: {
    models: {
      "mystery-7": { id: "mystery-7", name: "Mystery 7 B", cost: { input: 2, output: 2 } },
    },
  },
};

const index = () => buildCatalogIndex(parseModelsDev(API)!);

describe("parseModelsDev", () => {
  it("keeps the fields it uses and skips models in an unexpected shape", () => {
    const entries = parseModelsDev(API)!;
    expect(entries.find((entry) => entry.id === "broken")).toBeUndefined();
    expect(entries.find((entry) => entry.id === "claude-opus-5-5")).toEqual({
      provider: "anthropic",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      family: "claude-opus",
      context: 200000,
      output: 128000,
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      efforts: ["low", "medium", "high", "xhigh", "max"],
      canonical: "anthropic/claude-opus-5-5",
    });
    // 只认 effort 型的思考选项
    expect(entries.find((entry) => entry.id === "gpt-6.1-sol")?.efforts).toBeUndefined();
  });

  it("rejects payloads that are not a provider map", () => {
    expect(parseModelsDev(null)).toBeUndefined();
    expect(parseModelsDev([])).toBeUndefined();
    expect(parseModelsDev({ a: { models: {} } })).toBeUndefined();
  });
});

describe("matchModel", () => {
  it("normalizes dots, underscores and case", () => {
    expect(normalizeModelId(" Claude_Sonnet-5.5 ")).toBe("claude-sonnet-5-5");
  });

  it("matches Claude ids, including the [1m] variant and dated versions", () => {
    const opus = matchModel(index(), "claude-opus-5-5", "claude");
    expect(opus).toMatchObject({
      id: "anthropic/claude-opus-5-5",
      name: "Claude Opus 5.5",
      vendor: "anthropic",
      contextWindow: 200000,
      price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    });
    expect(matchModel(index(), "claude-opus-5-5[1m]", "claude")?.contextWindow).toBe(1_000_000);
    expect(matchModel(index(), "claude-haiku-4-5-20251001", "claude")?.name).toBe(
      "Claude Haiku 4.5",
    );
  });

  it("uses Copilot's own limits and efforts but the vendor's name and price", () => {
    expect(matchModel(index(), "claude-opus-5.5", "copilot")).toMatchObject({
      id: "anthropic/claude-opus-5-5",
      contextWindow: 128000,
      efforts: ["low", "medium", "high"],
      price: { input: 4, output: 20 },
    });
  });

  it("matches provider-prefixed ids from omp / opencode", () => {
    const glm = matchModel(index(), "zhipu-coding-plan/glm-5.3", "omp");
    expect(glm).toMatchObject({ id: "zhipuai/glm-5.3", vendor: "zhipuai", contextWindow: 200000 });
    // 包月套餐里价格是 0：参考价取厂商自己的
    expect(glm?.price).toEqual({ input: 1.2, output: 4.2, cacheRead: 0.3, cacheWrite: 0 });
    // omp modelRoles 里带的 :思考档 后缀
    expect(matchModel(index(), "zhipuai/glm-5.3:high", "omp")?.id).toBe("zhipuai/glm-5.3");
  });

  it("prefers the vendor's own listing over resellers", () => {
    expect(matchModel(index(), "glm-5.3")?.id).toBe("zhipuai/glm-5.3");
    expect(matchModel(index(), "deepseek-v4-pro")?.id).toBe("deepseek/deepseek-v4-pro-0813");
  });

  it("returns nothing when unsure", () => {
    // 两家各有一个，谁都不是正主
    expect(matchModel(index(), "mystery-7")).toBeUndefined();
    // 别名在各家含义不同：不限 provider 时不认
    expect(matchModel(index(), "auto", "copilot")).toBeUndefined();
    expect(matchModel(index(), "opus", "claude")).toBeUndefined();
    expect(matchModel(index(), "")).toBeUndefined();
    expect(matchModel(index(), "something-new-9")).toBeUndefined();
  });

  it("does not report a price when the vendor lists none", () => {
    const info = matchModel(index(), "gpt-6.1-sol", "codex");
    expect(info).toMatchObject({ id: "openai/gpt-6.1-sol", contextWindow: 1050000 });
    // 没单列缓存价的按输入价
    expect(info?.price).toEqual({ input: 2, output: 10, cacheRead: 2, cacheWrite: 2 });
  });
});

describe("ModelCatalog", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("fetches, caches to disk, and works offline from the cache", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-models-dev-"));
    const file = path.join(dir, "models-dev.json");
    let now = Date.parse("2026-11-30T00:00:00Z");
    const fetch = vi.fn(async () => response(API));
    const catalog = new ModelCatalog({ file, fetch, now: () => now });
    // 还没有数据：查不到，但顺手开始拉
    expect(catalog.lookup("glm-5.3")).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(catalog.updatedAt()).toBe("2026-11-30T00:00:00.000Z"));
    expect(catalog.lookup("glm-5.3")?.name).toBe("GLM-5.3");
    expect(JSON.parse(readFileSync(file, "utf8")).entries.length).toBeGreaterThan(5);

    // 新进程、不联网：直接用缓存
    const offline = new ModelCatalog({ file, now: () => now });
    expect(offline.lookup("claude-opus-5-5", "claude")?.id).toBe("anthropic/claude-opus-5-5");

    // 一天内不再拉；过了一天查询时在后台刷新
    now += 60 * 60_000;
    catalog.lookup("glm-5.3");
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 24 * 60 * 60_000;
    catalog.lookup("glm-5.3");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the old data when a refresh fails and backs off before retrying", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-models-dev-"));
    const file = path.join(dir, "models-dev.json");
    let now = Date.parse("2026-11-30T00:00:00Z");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        fetchedAt: "2026-11-20T00:00:00.000Z",
        entries: parseModelsDev(API),
      }),
    );
    const fetch = vi.fn(async () => response({ error: "nope" }, 503));
    const log = vi.fn();
    const catalog = new ModelCatalog({ file, fetch, now: () => now, log });
    expect(await catalog.refresh()).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("HTTP 503"));
    expect(catalog.lookup("glm-5.3")?.id).toBe("zhipuai/glm-5.3");
    expect(catalog.updatedAt()).toBe("2026-11-20T00:00:00.000Z");
    // 刚失败过：一小时内查询不再去撞
    catalog.lookup("glm-5.3");
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 61 * 60_000;
    catalog.lookup("glm-5.3");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("treats unexpected payloads and unreadable caches as no data", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "hive-models-dev-"));
    const file = path.join(dir, "models-dev.json");
    writeFileSync(file, "{not json");
    const catalog = new ModelCatalog({ file, fetch: async () => response(["not", "a", "map"]) });
    expect(await catalog.refresh()).toBe(false);
    expect(catalog.lookup("glm-5.3")).toBeUndefined();
    expect(catalog.updatedAt()).toBeUndefined();
    // 没给 fetch：只看缓存，不联网
    expect(await new ModelCatalog({ file }).refresh()).toBe(false);
  });
});

describe("bypassesProxy", () => {
  it("honors NO_PROXY hosts, suffixes, ports and *", () => {
    const url = new URL("https://models.dev/api.json");
    expect(bypassesProxy(url, undefined)).toBe(false);
    expect(bypassesProxy(url, "localhost,127.0.0.1")).toBe(false);
    expect(bypassesProxy(url, "localhost, models.dev")).toBe(true);
    expect(bypassesProxy(new URL("https://api.models.dev/x"), ".models.dev")).toBe(true);
    expect(bypassesProxy(new URL("https://api.models.dev/x"), "*.models.dev")).toBe(true);
    expect(bypassesProxy(url, "models.dev:8443")).toBe(false);
    expect(bypassesProxy(url, "models.dev:443")).toBe(true);
    expect(bypassesProxy(url, "*")).toBe(true);
    expect(bypassesProxy(url, "notmodels.dev")).toBe(false);
  });

  it("checks a bare host and port the same way (mail servers aren't URLs)", () => {
    expect(hostBypassesProxy("smtp.gmail.com", 465, undefined)).toBe(false);
    expect(hostBypassesProxy("smtp.gmail.com", 465, "localhost,.qq.com")).toBe(false);
    expect(hostBypassesProxy("imap.qq.com", 993, "localhost,.qq.com")).toBe(true);
    expect(hostBypassesProxy("IMAP.QQ.COM", 993, "qq.com")).toBe(true);
    expect(hostBypassesProxy("smtp.qq.com", 465, "smtp.qq.com:587")).toBe(false);
    expect(hostBypassesProxy("smtp.qq.com", 465, "smtp.qq.com:465")).toBe(true);
  });
});

describe("GET /api/model-catalog", () => {
  it("looks up several models at once, leaves out the unmatched, and needs a token", async () => {
    const catalog = new ModelCatalog({
      now: () => Date.parse("2026-11-30T00:00:00Z"),
      fetch: async () => new Response(JSON.stringify(API)),
    });
    await catalog.refresh();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      modelCatalog: catalog,
    });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/model-catalog?model=claude-opus-5.5&model=opus&runtime=copilot",
        headers: { authorization: "Bearer test-token" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updatedAt: "2026-11-30T00:00:00.000Z",
        models: {
          "claude-opus-5.5": expect.objectContaining({
            id: "anthropic/claude-opus-5-5",
            contextWindow: 128000,
          }),
        },
      });
      const anonymous = await app.inject({ method: "GET", url: "/api/model-catalog?model=x" });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
