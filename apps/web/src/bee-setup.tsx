import type { LocalAgentModelsResponse, RuntimeConfig } from "@superhive/protocol";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { t } from "./i18n";
import { Button } from "./button";
import { ModelPicker } from "./model-picker";
import { ControlRow } from "./control-row";
import { Input, ReadonlyValue } from "./input";
import { Select } from "./select";
import { optionLabel } from "./bee-providers";
import type { LocalAgentsState } from "./local-agents";
import "./styles/bee-setup.css";

/**
 * 内置 Bee 的「服务商 → API key（自定义地址再填 URL）→ 模型」，每一步选完就存：
 * - 设置 → Agent 运行时 → Bee →「接入」：BeeSetup，一直展开，模型是 Bee 的默认模型；
 * - 接入向导第 1 步的 Bee 卡片（bee-card.tsx）：展开后是同一份表单，模型换成给这个新 Agent 用的。
 * 两处写的是同一份配置（~/.superhive/bee），走运行时配置同样的接口：打码、备份、改动审计都一样。
 */

export type BeeSetupApi = Pick<
  LocalAgentsState,
  "runtimeConfig" | "runtimeModels" | "updateRuntimeFields" | "updateRuntimeCredentials"
>;

const CUSTOM = "custom";

export const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

function fieldValue(config: RuntimeConfig, id: string): string {
  const value = config.fields.find((field) => field.id === id)?.value;
  return typeof value === "string" ? value : "";
}

/** Bee 的默认模型（服务商/模型），没设过是空串 */
export function beeDefaultModel(config: RuntimeConfig | undefined): string {
  return config ? fieldValue(config, "model") : "";
}

/** 选了服务商、填了它的 key（自定义地址还有 URL）：能拉模型列表、能选模型了 */
export function beeCredentialsReady(config: RuntimeConfig | undefined): boolean {
  if (!config?.credentials.configured) return false;
  const { credentials } = config;
  if (!credentials.apiKey.set) return false;
  return credentials.providerId !== CUSTOM || credentials.baseUrl.set;
}

/** 服务商、key（自定义地址还有 URL）、默认模型都有了：Bee 能跑 */
export function beeReady(config: RuntimeConfig | undefined): boolean {
  return beeCredentialsReady(config) && beeDefaultModel(config) !== "";
}

/**
 * 读 Bee 的配置和能选的模型（默认服务商的在前，再列其它填了 key 的服务商）。
 * 模型列表跟着服务商、key 和地址走：换了就重新拉（Server 那边的缓存也已经作废）。
 */
export function useBeeConfig(api: Pick<BeeSetupApi, "runtimeConfig" | "runtimeModels">) {
  const { runtimeConfig, runtimeModels } = api;
  const [config, setConfig] = useState<RuntimeConfig>();
  const [loadError, setLoadError] = useState<string>();
  const [models, setModels] = useState<{ key: string; data: LocalAgentModelsResponse }>();

  useEffect(() => {
    let alive = true;
    runtimeConfig("bee").then(
      (result) => alive && setConfig(result.config),
      (reason: unknown) => alive && setLoadError(errorMessage(reason)),
    );
    return () => {
      alive = false;
    };
  }, [runtimeConfig]);

  const credentials = config?.credentials;
  const modelsKey =
    credentials?.configured && credentials.apiKey.set
      ? JSON.stringify([
          credentials.providerId ?? "",
          credentials.apiKey.masked,
          credentials.baseUrl.masked,
        ])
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
    if (modelsKey) loadModels(modelsKey, false);
  }, [modelsKey, loadModels]);

  return {
    config,
    setConfig,
    loadError,
    modelData: models && models.key === modelsKey ? models.data : undefined,
    refreshModels: modelsKey ? () => loadModels(modelsKey, true) : undefined,
  };
}

/** 设置 → Agent 运行时 → Bee：一直展开，模型是 Bee 的默认模型 */
export function BeeSetup({
  api,
  onSaved,
}: {
  api: BeeSetupApi;
  /** 任何一步存好了（设置里据此提示「不用重启」） */
  onSaved?: () => void;
}) {
  const { config, setConfig, loadError, modelData, refreshModels } = useBeeConfig(api);
  if (!config) return <BeeSetupLoading className="bee-setup bee-setup-plain" error={loadError} />;
  return (
    <BeeSetupForm
      api={api}
      config={config}
      setConfig={setConfig}
      modelData={modelData}
      refreshModels={refreshModels}
      onSaved={onSaved}
    />
  );
}

export function BeeSetupLoading({ className, error }: { className: string; error?: string }) {
  return (
    <section className={className} aria-busy={!error}>
      <p
        className={error ? "bee-setup-error" : "bee-setup-hint"}
        role={error ? "alert" : undefined}
      >
        {error ? t("读不到 Bee 的配置：{0}", { 0: error }) : t("正在读取 Bee 的配置…")}
      </p>
    </section>
  );
}

/**
 * 服务商、key、模型三栏。compact：接入向导里的 Bee 卡片展开后，横排、不再重复标题；
 * renderModel 换掉模型那一栏（向导里选的是给新 Agent 用的模型，不是 Bee 的默认模型）
 */
export function BeeSetupForm({
  api,
  config,
  setConfig,
  modelData,
  refreshModels,
  onSaved,
  compact = false,
  renderModel,
}: {
  api: BeeSetupApi;
  config: RuntimeConfig;
  setConfig: (config: RuntimeConfig) => void;
  modelData: LocalAgentModelsResponse | undefined;
  refreshModels: (() => void) | undefined;
  onSaved?: (() => void) | undefined;
  compact?: boolean;
  renderModel?: (busy: boolean) => ReactNode;
}) {
  const idBase = useId();
  const { runtimeConfig, updateRuntimeFields, updateRuntimeCredentials } = api;
  const [busy, setBusy] = useState<"provider" | "credentials" | "model">();
  const [error, setError] = useState<string>();
  const [keyDraft, setKeyDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  /** 已经填过的 key / 地址：点「更换」才出输入框 */
  const [replacing, setReplacing] = useState(false);
  const [modelDraft, setModelDraft] = useState<string>();
  const keyInputRef = useRef<HTMLInputElement>(null);

  const credentials = config.credentials;
  const provider = credentials.providerId ?? "";
  const custom = provider === CUSTOM;
  const keySet = credentials.apiKey.set;
  const urlSet = credentials.baseUrl.set;
  const needsCredentials = !keySet || (custom && !urlSet);
  const model = beeDefaultModel(config);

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
    [onSaved, setConfig],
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
  const keyNote = t("key 存在这台电脑的 {0}，只在 Bee 调模型时用。", { 0: "~/.superhive/bee" });
  // 「取消 / 保存」跟着最后一个输入框，在它那一行的右边（收起时「更换」的位置）；窄了整组换到下一行（ControlRow）
  const actions =
    (showKeyInput || showUrlInput) && credentials.apiKey.editable
      ? [
          replacing && (
            <Button
              key="cancel"
              disabled={busy !== undefined}
              onClick={() => {
                setReplacing(false);
                setKeyDraft("");
                setUrlDraft("");
              }}
            >
              {t("取消")}
            </Button>
          ),
          <Button key="save" type="submit" variant="primary" disabled={!canSaveCredentials}>
            {busy === "credentials" ? t("正在保存…") : t("保存")}
          </Button>,
        ]
      : [];

  return (
    <section
      className={compact ? "bee-setup bee-setup-compact" : "bee-setup bee-setup-plain"}
      {...(compact ? { "aria-label": t("Bee 的配置") } : { "aria-labelledby": `${idBase}-title` })}
    >
      {compact ? (
        <small className="bee-setup-hint">{keyNote}</small>
      ) : (
        <div className="bee-setup-head">
          <strong id={`${idBase}-title`}>{t("Bee 用哪家的模型")}</strong>
          <small>{keyNote}</small>
        </div>
      )}

      {/* 下拉不套 <label>：点标签文字会直接把它打开 */}
      <div className="runtime-config-field" role="group" aria-labelledby={`${ids.provider}-label`}>
        <span id={`${ids.provider}-label`}>{t("服务商")}</span>
        {/* 服务商有十几家（超过 8 项），打开后顶上自动有过滤框；只能从列表里选 */}
        <Select
          id={ids.provider}
          aria-labelledby={`${ids.provider}-label`}
          value={provider}
          options={providerOptions.map((option) => ({
            value: option,
            label: optionLabel("bee", "provider", option),
          }))}
          placeholder={t("（选一个）")}
          filterLabel={t("过滤服务商")}
          filterPlaceholder={t("过滤 {0} 个服务商", { 0: providerOptions.length })}
          disabled={busy !== undefined || providerField?.editable === false}
          onChange={chooseProvider}
        />
      </div>

      {credentials.configured && (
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
                <ControlRow>
                  <Input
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
                  {/* 只差地址、key 已经有了：没有 key 输入框，按钮跟在地址后面 */}
                  {!showKeyInput && actions}
                </ControlRow>
              ) : (
                <ReadonlyValue title={credentials.baseUrl.masked ?? undefined}>
                  {credentials.baseUrl.masked}
                </ReadonlyValue>
              )}
            </div>
          )}
          <div className="runtime-config-field">
            <label htmlFor={ids.key}>API key</label>
            {showKeyInput && credentials.apiKey.editable ? (
              <ControlRow>
                <Input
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
                {actions}
              </ControlRow>
            ) : (
              <ControlRow>
                <ReadonlyValue>
                  {credentials.apiKey.masked ?? (keySet ? t("已填") : t("未填"))}
                </ReadonlyValue>
                {credentials.apiKey.editable && (
                  <Button
                    disabled={busy !== undefined}
                    onClick={() => {
                      setReplacing(true);
                      requestAnimationFrame(() => keyInputRef.current?.focus());
                    }}
                  >
                    {t("更换")}
                  </Button>
                )}
              </ControlRow>
            )}
            {!credentials.apiKey.editable && credentials.apiKey.note && (
              <small>{credentials.apiKey.note}</small>
            )}
          </div>
        </form>
      )}

      {credentials.configured && !needsCredentials && (
        <div className="runtime-config-field picker">
          <span>{t("模型")}</span>
          {renderModel ? (
            renderModel(busy !== undefined)
          ) : (
            <ModelPicker
              aria-label={t("模型")}
              data={modelData}
              value={modelDraft ?? model}
              disabled={busy !== undefined}
              showValueWhileLoading
              {...(refreshModels ? { onRefresh: refreshModels } : {})}
              onChange={setModelDraft}
              onCommit={saveModel}
            />
          )}
        </div>
      )}

      {error && (
        <p className="bee-setup-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
