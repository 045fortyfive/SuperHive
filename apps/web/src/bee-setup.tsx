import type { LocalAgentModelsResponse, RuntimeConfig } from "@superhive/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { ModelPicker } from "./model-picker";
import { optionLabel } from "./bee-providers";
import type { LocalAgentsState } from "./local-agents";
import "./styles/bee-setup.css";

/**
 * 内置 Bee 的「服务商 → API key（自定义地址再填 URL）→ 模型」，每一步选完就存：
 * - wizard：接入向导第 1 步选了 Bee，全齐了才能「下一步」；已经配好的只显示一行摘要，要改再展开；
 * - settings：设置 → Agent 运行时 → Bee →「接入」，一直展开。
 * 两处写的是同一份配置（~/.superhive/bee），走运行时配置同样的接口：打码、备份、改动审计都一样。
 */

export type BeeSetupApi = Pick<
  LocalAgentsState,
  "runtimeConfig" | "runtimeModels" | "updateRuntimeFields" | "updateRuntimeCredentials"
>;

const CUSTOM = "custom";

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

function fieldValue(config: RuntimeConfig, id: string): string {
  const value = config.fields.find((field) => field.id === id)?.value;
  return typeof value === "string" ? value : "";
}

/** 服务商、key（自定义地址还有 URL）、模型都有了：Bee 能跑 */
export function beeReady(config: RuntimeConfig | undefined): boolean {
  if (!config?.credentials.configured) return false;
  const { credentials } = config;
  if (!credentials.apiKey.set) return false;
  if (credentials.providerId === CUSTOM && !credentials.baseUrl.set) return false;
  return fieldValue(config, "model") !== "";
}

export function BeeSetup({
  api,
  variant = "wizard",
  onReadyChange,
  onSaved,
  reveal = false,
}: {
  api: BeeSetupApi;
  variant?: "wizard" | "settings";
  onReadyChange?: (ready: boolean) => void;
  /** 任何一步存好了（设置里据此提示「不用重启」） */
  onSaved?: () => void;
  /** 刚点选了 Bee：读到配置后把这一块滚进可视区（已经看得见就不动） */
  reveal?: boolean;
}) {
  const wizard = variant === "wizard";
  const idBase = useId();
  const { runtimeConfig, runtimeModels, updateRuntimeFields, updateRuntimeCredentials } = api;
  const [config, setConfig] = useState<RuntimeConfig>();
  const [loadError, setLoadError] = useState<string>();
  /** 已经配好的先收起来；没配好的直接展开 */
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"provider" | "credentials" | "model">();
  const [error, setError] = useState<string>();
  const [keyDraft, setKeyDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  /** 已经填过的 key / 地址：点「更换」才出输入框 */
  const [replacing, setReplacing] = useState(false);
  const [modelDraft, setModelDraft] = useState<string>();
  const [models, setModels] = useState<{ key: string; data: LocalAgentModelsResponse }>();
  const keyInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    runtimeConfig("bee").then(
      (result) => {
        if (!alive) return;
        setConfig(result.config);
        setEditing(!wizard || !beeReady(result.config));
      },
      (reason: unknown) => alive && setLoadError(errorMessage(reason)),
    );
    return () => {
      alive = false;
    };
  }, [runtimeConfig, wizard]);

  const sectionRef = useRef<HTMLElement>(null);
  const loaded = config !== undefined || loadError !== undefined;
  useEffect(() => {
    if (!reveal || !loaded) return;
    sectionRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [reveal, loaded]);

  const ready = beeReady(config);
  useEffect(() => onReadyChange?.(ready), [ready, onReadyChange]);

  const credentials = config?.credentials;
  const provider = credentials?.providerId ?? "";
  const custom = provider === CUSTOM;
  const keySet = Boolean(credentials?.apiKey.set);
  const urlSet = Boolean(credentials?.baseUrl.set);
  const needsCredentials = !keySet || (custom && !urlSet);
  const model = config ? fieldValue(config, "model") : "";

  // 模型列表跟着服务商、key 和地址走：换了就重新拉（Server 那边的缓存也已经作废）
  const modelsKey =
    credentials?.configured && keySet
      ? JSON.stringify([provider, credentials.apiKey.masked, credentials.baseUrl.masked])
      : undefined;
  const latest = useRef(0);
  const loadModels = useCallback(
    (key: string, refresh: boolean) => {
      const id = ++latest.current;
      const done = (data: LocalAgentModelsResponse) => {
        if (latest.current === id) setModels({ key, data });
      };
      runtimeModels("bee", refresh).then(done, (reason: unknown) =>
        done({ source: "preset", models: [], efforts: [], error: errorMessage(reason) }),
      );
    },
    [runtimeModels],
  );
  useEffect(() => {
    if (modelsKey && editing) loadModels(modelsKey, false);
  }, [modelsKey, editing, loadModels]);
  const modelData = models && models.key === modelsKey ? models.data : undefined;

  const run = useCallback(
    async (kind: NonNullable<typeof busy>, action: () => Promise<RuntimeConfig>) => {
      setBusy(kind);
      setError(undefined);
      try {
        setConfig(await action());
        onSaved?.();
        return true;
      } catch (reason) {
        setError(errorMessage(reason));
        return false;
      } finally {
        setBusy(undefined);
      }
    },
    [onSaved],
  );

  const chooseProvider = (next: string) => {
    void run("provider", async () => (await updateRuntimeFields("bee", { provider: next })).config);
    setKeyDraft("");
    setUrlDraft("");
    setReplacing(false);
    setModelDraft(undefined);
  };

  const saveCredentials = async () => {
    const apiKey = keyDraft.trim();
    const baseUrl = urlDraft.trim();
    const ok = await run("credentials", async () => {
      await updateRuntimeCredentials("bee", {
        ...(apiKey ? { apiKey } : {}),
        ...(custom && baseUrl ? { baseUrl } : {}),
      });
      return (await runtimeConfig("bee")).config;
    });
    if (ok) {
      setKeyDraft("");
      setUrlDraft("");
      setReplacing(false);
    }
  };

  const saveModel = (next: string) => {
    const value = next.trim();
    setModelDraft(undefined);
    if (!value || value === model) return;
    void run("model", async () => (await updateRuntimeFields("bee", { model: value })).config);
  };

  if (!config) {
    return (
      <section
        ref={sectionRef}
        className={wizard ? "bee-setup" : "bee-setup bee-setup-plain"}
        aria-busy={!loadError}
      >
        <p
          className={loadError ? "bee-setup-error" : "bee-setup-hint"}
          role={loadError ? "alert" : undefined}
        >
          {loadError ? t("读不到 Bee 的配置：{0}", { 0: loadError }) : t("正在读取 Bee 的配置…")}
        </p>
      </section>
    );
  }

  const providerField = config.fields.find((field) => field.id === "provider");
  const providerOptions = providerField?.options ?? [];
  const providerName = provider ? optionLabel("bee", "provider", provider) : "";
  const showUrlInput = custom && (!urlSet || replacing);
  const showKeyInput = !keySet || replacing;
  const canSaveCredentials =
    !busy &&
    (keyDraft.trim() !== "" || (custom && urlDraft.trim() !== "")) &&
    (keySet || keyDraft.trim() !== "") &&
    (!custom || urlSet || urlDraft.trim() !== "");
  const ids = {
    provider: `${idBase}-provider`,
    url: `${idBase}-url`,
    key: `${idBase}-key`,
  };

  if (wizard && !editing && ready) {
    return (
      <section
        ref={sectionRef}
        className="bee-setup bee-setup-summary"
        aria-label={t("Bee 用的模型")}
      >
        <span className="bee-setup-check" aria-hidden="true">
          <Icon name="check" size={16} />
        </span>
        <span className="bee-setup-summary-text">
          {t("用 {0} 的 {1}", { 0: providerName, 1: model.slice(model.indexOf("/") + 1) })}
        </span>
        <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
          {t("修改")}
        </Button>
      </section>
    );
  }

  return (
    <section
      ref={sectionRef}
      className={wizard ? "bee-setup" : "bee-setup bee-setup-plain"}
      aria-labelledby={`${idBase}-title`}
    >
      <div className="bee-setup-head">
        <strong id={`${idBase}-title`}>{t("Bee 用哪家的模型")}</strong>
        <small>
          {t("key 存在这台电脑的 {0}，只在 Bee 调模型时用。", { 0: "~/.superhive/bee" })}
        </small>
      </div>

      <label className="runtime-config-field" htmlFor={ids.provider}>
        <span>{t("服务商")}</span>
        <select
          id={ids.provider}
          value={provider}
          disabled={busy !== undefined || providerField?.editable === false}
          onChange={(event) => chooseProvider(event.target.value)}
        >
          {!provider && <option value="">{t("（选一个）")}</option>}
          {providerOptions.map((option) => (
            <option key={option} value={option}>
              {optionLabel("bee", "provider", option)}
            </option>
          ))}
        </select>
      </label>

      {credentials?.configured && (
        <form
          className="bee-setup-credentials"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSaveCredentials) void saveCredentials();
          }}
        >
          {custom && (
            <div className="runtime-config-field">
              <label htmlFor={ids.url}>{t("接口地址")}</label>
              {showUrlInput ? (
                <input
                  id={ids.url}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.com/v1"
                  value={urlDraft}
                  disabled={busy !== undefined}
                  onChange={(event) => setUrlDraft(event.target.value)}
                />
              ) : (
                <code className="bee-setup-masked">{credentials.baseUrl.masked}</code>
              )}
            </div>
          )}
          <div className="runtime-config-field">
            <label htmlFor={ids.key}>API key</label>
            {showKeyInput && credentials.apiKey.editable ? (
              <input
                ref={keyInputRef}
                id={ids.key}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  replacing && keySet
                    ? t("留空则不换 key")
                    : custom
                      ? t("粘贴这个接口的 API key")
                      : t("粘贴 {0} 的 API key", { 0: providerName })
                }
                value={keyDraft}
                disabled={busy !== undefined}
                onChange={(event) => setKeyDraft(event.target.value)}
              />
            ) : (
              <span className="bee-setup-current">
                <code className="bee-setup-masked">
                  {credentials.apiKey.masked ?? (keySet ? t("已填") : t("未填"))}
                </code>
                {credentials.apiKey.editable && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== undefined}
                    onClick={() => {
                      setReplacing(true);
                      requestAnimationFrame(() => keyInputRef.current?.focus());
                    }}
                  >
                    {t("更换")}
                  </Button>
                )}
              </span>
            )}
            {!credentials.apiKey.editable && credentials.apiKey.note && (
              <small>{credentials.apiKey.note}</small>
            )}
          </div>
          {(showKeyInput || showUrlInput) && credentials.apiKey.editable && (
            <div className="bee-setup-actions">
              {replacing && (
                <Button
                  size="sm"
                  disabled={busy !== undefined}
                  onClick={() => {
                    setReplacing(false);
                    setKeyDraft("");
                    setUrlDraft("");
                  }}
                >
                  {t("取消")}
                </Button>
              )}
              <Button type="submit" size="sm" variant="primary" disabled={!canSaveCredentials}>
                {busy === "credentials" ? t("正在保存…") : t("保存")}
              </Button>
            </div>
          )}
        </form>
      )}

      {credentials?.configured && !needsCredentials && (
        <div className="runtime-config-field picker">
          <span>{t("模型")}</span>
          <ModelPicker
            aria-label={t("模型")}
            data={modelData}
            value={modelDraft ?? model}
            disabled={busy !== undefined}
            showValueWhileLoading
            {...(modelsKey ? { onRefresh: () => loadModels(modelsKey, true) } : {})}
            onChange={setModelDraft}
            onCommit={saveModel}
          />
        </div>
      )}

      {error && (
        <p className="bee-setup-error" role="alert">
          {error}
        </p>
      )}
      {wizard && ready && (
        <div className="bee-setup-done">
          <span>
            <span className="bee-setup-check" aria-hidden="true">
              <Icon name="check" size={14} />
            </span>
            {t("配好了，可以下一步")}
          </span>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            {t("收起")}
          </Button>
        </div>
      )}
    </section>
  );
}
