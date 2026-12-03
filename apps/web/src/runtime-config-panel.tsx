import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  LocalAgentModelsResponse,
  RuntimeConfig,
  RuntimeConfigField,
  RuntimeConfigFile,
  RuntimeCredentialProvider,
  RuntimeMcpServer,
  RuntimeMcpServerInput,
} from "@superhive/protocol";
import { ConfirmPopover } from "./confirm-popover";
import { t } from "./i18n";
import type { LocalAgentsState, RuntimeConfigResult } from "./local-agents";
import {
  CredentialRow,
  isBuiltinRuntime,
  RestartNotice,
  RUNTIME_LABELS,
} from "./runtime-credentials";
import "./styles/runtime-config.css";
import { Button } from "./button";
import { SkillsSection, type RuntimeSkillsApi } from "./runtime-skills-panel";
import { ProfilesSection, type RuntimeProfilesApi } from "./runtime-profiles";
import { ModelPicker } from "./model-picker";

/**
 * Agent CLI 卡片上「配置」点开的面板（只给 Server 所在电脑上的本机房主）：分接入、行为、MCP、提示词、
 * 高级五组，读写的都是这个 CLI 自己的全局配置，终端里的 CLI 也一起变。密钥默认打码，原始配置整份原文
 * 要先确认才显示；每次保存前提示会影响终端里的 CLI，保存后按运行时说明要不要重启。
 */

export type RuntimeConfigApi = Pick<
  LocalAgentsState,
  | "runtimeConfig"
  | "runtimeModels"
  | "updateRuntimeFields"
  | "putRuntimeMcp"
  | "deleteRuntimeMcp"
  | "toggleRuntimeMcp"
  | "readRuntimeFile"
  | "writeRuntimeFile"
  | "revealRuntimeCredential"
  | "updateRuntimeCredentials"
  | "act"
> &
  RuntimeSkillsApi &
  RuntimeProfilesApi;

export type RuntimeConfigSection = "access" | "behavior" | "mcp" | "skills" | "prompt" | "advanced";
type Section = RuntimeConfigSection;

const SECTIONS: Array<{ id: Section; label: string }> = [
  { id: "access", label: "接入" },
  { id: "behavior", label: "行为" },
  { id: "mcp", label: "MCP" },
  { id: "skills", label: "技能" },
  { id: "prompt", label: "提示词" },
  { id: "advanced", label: "高级" },
];

/** 字段的中文名；键是服务端的字段 id */
const FIELD_LABELS: Record<string, string> = {
  model: "模型",
  fableModel: "Fable 档默认模型",
  opusModel: "Opus 档默认模型",
  sonnetModel: "Sonnet 档默认模型",
  haikuModel: "Haiku 档默认模型",
  subagentModel: "子 Agent 用的模型",
  permissionMode: "默认权限模式",
  model_provider: "使用的 provider",
  wire_api: "接口协议",
  model_reasoning_effort: "推理强度",
  approval_policy: "审批策略",
  sandbox_mode: "沙箱",
  small_model: "小模型",
  toolsProfile: "工具档位",
  provider: "服务商",
  thinking: "默认思考档位",
};

/** 内置 Pi 的「服务商」下拉：pi 的 provider id 对应的名字（品牌名不翻译） */
export const PI_PROVIDER_LABELS: Record<string, string> = {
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

/** 下拉里一个选项显示什么：Pi 的服务商用名字，其余照原样（配置里的原值） */
export function optionLabel(provider: string, fieldId: string, option: string): string {
  if (provider === "pi" && fieldId === "provider") {
    const label = PI_PROVIDER_LABELS[option];
    return label ? t(label) : option;
  }
  return option;
}

const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

export function RuntimeConfigPanel({
  api,
  provider,
  initialSection = "access",
}: {
  api: RuntimeConfigApi;
  provider: RuntimeCredentialProvider;
  /** 从总览跳过来时直接打开的那一组 */
  initialSection?: RuntimeConfigSection;
}) {
  const [result, setResult] = useState<RuntimeConfigResult>();
  const [section, setSection] = useState<Section>(initialSection);
  useEffect(() => setSection(initialSection), [initialSection]);
  const [saved, setSaved] = useState(0);
  const [error, setError] = useState<string>();
  const { runtimeConfig } = api;

  const reload = useCallback(() => {
    runtimeConfig(provider).then(setResult, (reason: unknown) => setError(errorMessage(reason)));
  }, [runtimeConfig, provider]);
  useEffect(reload, [reload]);

  /** 任何一项保存成功：换上最新配置，显示要不要重启 */
  const onSaved = useCallback((next?: RuntimeConfigResult) => {
    if (next) setResult(next);
    setSaved((count) => count + 1);
  }, []);

  const models = useRuntimeModels(
    api,
    provider,
    // 只在「接入」里有能改的模型项时才拉：Codex 要起一次 app-server
    section === "access" &&
      Boolean(result?.config.fields.some((field) => field.kind === "model" && field.editable))
      ? result?.config
      : undefined,
  );

  if (!result) {
    return (
      <div className="runtime-config">
        {error ? (
          <p className="settings-note error">{error}</p>
        ) : (
          <p className="settings-note">{t("正在读取配置…")}</p>
        )}
      </div>
    );
  }
  const { config, agents } = result;
  const label = RUNTIME_LABELS[provider];
  const props = { api, provider, label, config, onSaved, models };

  return (
    <div className="runtime-config">
      <div className="runtime-config-tabs" role="tablist" aria-label={t("{0} 配置", { 0: label })}>
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={section === item.id}
            className={section === item.id ? "active" : ""}
            onClick={() => setSection(item.id)}
          >
            {item.id === "mcp" ? item.label : t(item.label)}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {section === "access" && <AccessSection {...props} />}
        {section === "behavior" && <FieldsSection {...props} group="behavior" />}
        {section === "mcp" && <McpSection {...props} />}
        {section === "skills" && <SkillsSection api={api} provider={provider} />}
        {section === "prompt" && <PromptSection {...props} />}
        {section === "advanced" && <AdvancedSection {...props} />}
      </div>
      {saved > 0 && (
        <RestartNotice
          key={saved}
          api={api}
          provider={provider}
          effect={config.credentials.effect}
          agents={agents}
        />
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

type SectionProps = {
  api: RuntimeConfigApi;
  provider: RuntimeCredentialProvider;
  label: string;
  config: RuntimeConfigResult["config"];
  onSaved: (next?: RuntimeConfigResult) => void;
  models: RuntimeModels;
};

type RuntimeModels = {
  /** 还在读时 undefined */
  data: LocalAgentModelsResponse | undefined;
  refresh: () => void;
};

/**
 * 决定模型列表从哪个网关拉的配置：地址、key、当前 provider（Codex 还有 model_provider）。这些变了就重新拉
 * （Server 那边这个运行时的缓存也已作废），切换供应商、改了 base URL 或 model_provider 后列表跟着新网关走；
 * 只改了模型、推理强度这类不影响列表的，不再起一次 CLI
 */
function modelsRevision(config: RuntimeConfig): string {
  const { credentials } = config;
  return JSON.stringify([
    credentials.configured,
    credentials.providerId ?? null,
    credentials.baseUrl.masked,
    credentials.apiKey.masked,
    config.fields.find((field) => field.id === "model_provider")?.value ?? null,
  ]);
}

/** 「接入」里模型下拉的列表：config 为 undefined 时不拉；拉不到不挡路，带上原因、照样能手填 */
function useRuntimeModels(
  api: RuntimeConfigApi,
  provider: RuntimeCredentialProvider,
  config: RuntimeConfig | undefined,
): RuntimeModels {
  const { runtimeModels } = api;
  const [loaded, setLoaded] = useState<{ key: string; data: LocalAgentModelsResponse }>();
  const latest = useRef(0);
  const requested = useRef<string>(undefined);
  const key = config ? `${provider}\u0000${modelsRevision(config)}` : undefined;
  const load = useCallback(
    (target: string, refresh: boolean) => {
      const id = ++latest.current;
      // 只认最后一次：连着保存几次时，先发的慢请求回来不会盖掉新的
      const done = (data: LocalAgentModelsResponse) => {
        if (latest.current === id) setLoaded({ key: target, data });
      };
      runtimeModels(provider, refresh).then(done, (reason: unknown) =>
        done({ source: "preset", models: [], efforts: [], error: errorMessage(reason) }),
      );
    },
    [runtimeModels, provider],
  );
  useEffect(() => {
    if (!key || requested.current === key) return;
    requested.current = key;
    load(key, false);
  }, [key, load]);
  const refresh = useCallback(() => {
    if (!key) return;
    setLoaded(undefined);
    load(key, true);
  }, [key, load]);
  // 配置变了、新列表还没到：按还在读显示，不拿上一个网关的列表给人选
  return { data: loaded && loaded.key === key ? loaded.data : undefined, refresh };
}

/**
 * 运行时报的 isDefault 就是配置里现在写的那个模型：「（CLI 默认）」是删掉这一项，后面不能再说「现在是」它
 */
function withoutDefault(data: LocalAgentModelsResponse | undefined) {
  return (
    data && {
      ...data,
      models: data.models.map((model) => {
        const copy = { ...model };
        delete copy.isDefault;
        return copy;
      }),
    }
  );
}

function AccessSection(props: SectionProps) {
  const { api, provider, label, config, onSaved } = props;
  const credentials = config.credentials;
  const builtin = isBuiltinRuntime(provider);
  return (
    <>
      {/* 内置 Pi 每个服务商的 key 各存一份，换服务商就是换下拉，不用「供应商」那套切换 */}
      {!builtin && (
        <ProfilesSection
          // 下面直接改了地址或 key 之后重新读一遍，「当前」标记跟着变
          revision={`${credentials.baseUrl.masked}|${credentials.apiKey.masked}`}
          api={api}
          provider={provider}
          label={label}
          file={credentials.files[0] ?? ""}
          onSaved={onSaved}
        />
      )}
      {credentials.configured ? (
        <div className="runtime-config-block">
          <small className="runtime-credentials-files">
            {credentials.providerId
              ? builtin
                ? t("当前服务商：{0}", {
                    0: optionLabel(provider, "provider", credentials.providerId),
                  })
                : t("当前 provider：{0}", { 0: credentials.providerId })
              : credentials.files.join(t("、"))}
          </small>
          {(["baseUrl", "apiKey"] as const).map((field) => (
            <CredentialRow
              key={field}
              api={api}
              provider={provider}
              runtimeLabel={label}
              field={field}
              info={credentials[field]}
              onSaved={() => {
                void api.runtimeConfig(provider).then(onSaved, () => onSaved());
              }}
            />
          ))}
        </div>
      ) : (
        <p className="settings-note">
          {builtin ? null : t("接口地址和密钥：未配置。")}
          {credentials.note}
        </p>
      )}
      <FieldsSection {...props} group="access" />
    </>
  );
}

function FieldsSection({
  api,
  provider,
  label,
  config,
  onSaved,
  models,
  group,
}: SectionProps & { group: RuntimeConfigField["group"] }) {
  const fields = config.fields.filter((field) => field.group === group);
  const builtin = isBuiltinRuntime(provider);
  const idBase = useId();
  const modelData = useMemo(() => withoutDefault(models.data), [models.data]);
  // 几个模型项共用一份列表：「刷新」和列表从哪来的说明只放在第一个
  const firstPicker = fields.find((field) => field.kind === "model" && field.editable)?.id;
  const [draft, setDraft] = useState<Record<string, string | boolean | null>>({});
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const saveRef = useRef<HTMLButtonElement>(null);
  if (!fields.length) {
    return (
      <p className="settings-note">
        {group === "behavior"
          ? t("这个 CLI 没有可以在这里改的行为设置，需要时到「高级」里直接改配置文件。")
          : null}
      </p>
    );
  }
  const changed = Object.keys(draft).length > 0;
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api.updateRuntimeFields(provider, draft));
      setDraft({});
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  const change = (field: RuntimeConfigField, value: string | boolean | null) => {
    setDraft((current) => {
      const next = { ...current };
      if (value === field.value) delete next[field.id];
      else next[field.id] = value;
      return next;
    });
  };
  return (
    <div className="runtime-config-block">
      {fields.map((field) => {
        const value = field.id in draft ? draft[field.id]! : field.value;
        const name = t(FIELD_LABELS[field.id] ?? field.id);
        const notes = (
          <>
            <small>{field.location}</small>
            {field.note && <small className="runtime-credential-note">{field.note}</small>}
            {field.shadowedBy && (
              <small className="runtime-credential-note">
                {t("被 {0} 覆盖，改这里不生效", { 0: field.shadowedBy })}
              </small>
            )}
          </>
        );
        if (field.kind === "model" && field.editable) {
          // 下拉里有按钮和输入框：不能包在 <label> 里（点名字会点到第一个按钮）
          const labelId = `${idBase}-${field.id}`;
          const first = field.id === firstPicker;
          return (
            <div
              key={field.id}
              className="runtime-config-field picker"
              role="group"
              aria-labelledby={labelId}
            >
              <span id={labelId}>{name}</span>
              <ModelPicker
                aria-label={name}
                data={modelData}
                value={typeof value === "string" ? value : ""}
                allowDefault={!builtin}
                defaultLabel={{
                  label: t("（CLI 默认）"),
                  description: t("删掉这一项，用 CLI 自己的默认"),
                }}
                showValueWhileLoading
                listHint={first}
                {...(first ? { onRefresh: models.refresh } : {})}
                onChange={(next) => change(field, next.trim() ? next : null)}
              />
              {notes}
            </div>
          );
        }
        return (
          <label key={field.id} className="runtime-config-field">
            <span>{name}</span>
            {field.kind === "boolean" ? (
              <input
                type="checkbox"
                checked={value === true}
                disabled={!field.editable}
                onChange={(event) => change(field, event.target.checked)}
              />
            ) : field.kind === "select" ? (
              <select
                value={typeof value === "string" ? value : ""}
                disabled={!field.editable}
                onChange={(event) => change(field, event.target.value || null)}
              >
                <option value="">
                  {builtin
                    ? field.id === "provider"
                      ? t("（未选）")
                      : t("（默认）")
                    : t("（CLI 默认）")}
                </option>
                {[
                  ...(field.options ?? []),
                  ...(typeof field.value === "string" && !field.options?.includes(field.value)
                    ? [field.value]
                    : []),
                ].map((option) => (
                  <option key={option} value={option}>
                    {optionLabel(provider, field.id, option)}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                spellCheck={false}
                autoComplete="off"
                value={typeof value === "string" ? value : ""}
                placeholder={t("（CLI 默认）")}
                disabled={!field.editable}
                onChange={(event) =>
                  change(field, event.target.value.trim() ? event.target.value : null)
                }
              />
            )}
            {notes}
          </label>
        );
      })}
      <div className="runtime-config-actions">
        <Button
          ref={saveRef}
          size="sm"
          variant="primary"
          disabled={!changed || busy}
          aria-expanded={builtin ? undefined : confirming}
          // 内置 Pi 的配置只给 Hive 用：不用先确认会不会影响终端里的 CLI
          onClick={() => (builtin ? void save() : setConfirming(true))}
        >
          {t("保存")}
        </Button>
        {changed && (
          <Button size="sm" onClick={() => setDraft({})}>
            {t("撤销修改")}
          </Button>
        )}
      </div>
      {confirming && (
        <ConfirmPopover
          ariaLabel={t("确认保存 {0} 的配置", { 0: label })}
          title={t("会同时影响终端里的 {0}", { 0: label })}
          message={t(
            "改的是这台电脑上 {0} 的全局配置（原文件先备份）。留空的项会删掉，回到 CLI 默认。",
            {
              0: label,
            },
          )}
          confirmLabel={t("保存")}
          cancelLabel={t("取消")}
          anchorRef={saveRef}
          busy={busy}
          onConfirm={() => void save()}
          onCancel={() => setConfirming(false)}
        />
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/* ---------- MCP ---------- */

export type McpDraft = {
  previousName?: string;
  name: string;
  transport: RuntimeMcpServer["transport"];
  command: string;
  args: string;
  url: string;
  /** 一行一个 KEY=VALUE；原有变量显示成 KEY=，留空表示沿用原值 */
  env: string;
  existingEnv: string[];
};

export const emptyDraft = (): McpDraft => ({
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  url: "",
  env: "",
  existingEnv: [],
});

function draftOf(server: RuntimeMcpServer): McpDraft {
  return {
    previousName: server.name,
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    url: server.url ?? "",
    env: server.envKeys.map((key) => `${key}=`).join("\n"),
    existingEnv: server.envKeys,
  };
}

/** 表单 → 接口参数；env 里原有变量留空就传 null（沿用原值） */
export function mcpInput(draft: McpDraft, enabled: boolean): RuntimeMcpServerInput {
  const env: Record<string, string | null> = {};
  for (const line of draft.env.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const key = (eq < 0 ? trimmed : trimmed.slice(0, eq)).trim();
    const value = eq < 0 ? "" : trimmed.slice(eq + 1);
    env[key] = !value && draft.existingEnv.includes(key) ? null : value;
  }
  return draft.transport === "stdio"
    ? {
        transport: "stdio",
        command: draft.command.trim(),
        args: draft.args
          .split("\n")
          .map((arg) => arg.trim())
          .filter(Boolean),
        env,
        enabled,
      }
    : { transport: draft.transport, url: draft.url.trim(), env, enabled };
}

function McpSection({ api, provider, label, config, onSaved }: SectionProps) {
  const mcp = config.mcp;
  const [editing, setEditing] = useState<McpDraft>();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const deleteRefs = useRef(new Map<string, HTMLButtonElement | null>());
  if (!mcp.supported) {
    return <p className="settings-note">{mcp.note}</p>;
  }
  const run = async (action: () => Promise<RuntimeConfigResult>) => {
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await action());
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="runtime-config-block">
      <small className="runtime-credentials-files">{mcp.file}</small>
      {mcp.servers.length === 0 && <p className="settings-note">{t("还没有全局 MCP 服务器。")}</p>}
      <ul className="runtime-mcp-list">
        {mcp.servers.map((server) => (
          <li key={server.name} className={server.enabled ? "" : "disabled"}>
            <div>
              <strong>{server.name}</strong>
              <span className="runtime-credentials-badge">{server.transport}</span>
              {!server.enabled && <span className="runtime-credentials-badge">{t("已停用")}</span>}
              <code>
                {server.transport === "stdio"
                  ? [server.command, ...(server.args ?? [])].join(" ")
                  : server.url}
              </code>
              {server.envKeys.length > 0 && (
                <small>{t("环境变量：{0}", { 0: server.envKeys.join("、") })}</small>
              )}
            </div>
            <div className="runtime-config-actions">
              {mcp.canToggle && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(() => api.toggleRuntimeMcp(provider, server.name, !server.enabled))
                  }
                >
                  {server.enabled ? t("停用") : t("启用")}
                </Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => setEditing(draftOf(server))}>
                {t("编辑")}
              </Button>
              <Button
                size="sm"
                tone="danger"
                ref={(element) => {
                  deleteRefs.current.set(server.name, element);
                }}
                disabled={busy}
                aria-expanded={deleting === server.name}
                onClick={() => setDeleting(server.name)}
              >
                {t("删除")}
              </Button>
            </div>
            {deleting === server.name && (
              <ConfirmPopover
                ariaLabel={t("确认删除 MCP {0}", { 0: server.name })}
                message={t("从 {0} 的全局配置里删掉 {1}（原文件先备份）。", {
                  0: label,
                  1: server.name,
                })}
                confirmLabel={t("删除")}
                cancelLabel={t("取消")}
                danger
                busy={busy}
                anchorRef={{ current: deleteRefs.current.get(server.name) ?? null }}
                onConfirm={() =>
                  void run(() => api.deleteRuntimeMcp(provider, server.name)).then(() =>
                    setDeleting(undefined),
                  )
                }
                onCancel={() => setDeleting(undefined)}
              />
            )}
          </li>
        ))}
      </ul>
      {!mcp.canToggle && mcp.servers.length > 0 && (
        <p className="settings-note">
          {t("{0} 的全局配置没有单独停用的开关，不用了就删掉。", { 0: label })}
        </p>
      )}
      {editing ? (
        <McpForm
          draft={editing}
          busy={busy}
          onChange={setEditing}
          onCancel={() => setEditing(undefined)}
          onSave={() => {
            const enabled =
              mcp.servers.find((server) => server.name === editing.previousName)?.enabled ?? true;
            void run(() =>
              api.putRuntimeMcp(
                provider,
                editing.name.trim(),
                mcpInput(editing, enabled),
                editing.previousName,
              ),
            ).then((ok) => ok && setEditing(undefined));
          }}
        />
      ) : (
        <Button
          size="sm"
          className="settings-button"
          disabled={busy}
          onClick={() => setEditing(emptyDraft())}
        >
          {t("添加 MCP 服务器")}
        </Button>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

export function McpForm({
  draft,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  draft: McpDraft;
  busy: boolean;
  onChange: (draft: McpDraft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const set = (patch: Partial<McpDraft>) => onChange({ ...draft, ...patch });
  const valid =
    /^[A-Za-z0-9_.-]+$/.test(draft.name.trim()) &&
    (draft.transport === "stdio"
      ? Boolean(draft.command.trim())
      : /^https?:\/\/\S+$/.test(draft.url.trim()));
  return (
    <form
      className="runtime-mcp-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onSave();
      }}
    >
      <label>
        <span>{t("名称")}</span>
        <input value={draft.name} onChange={(event) => set({ name: event.target.value })} />
      </label>
      <label>
        <span>{t("连接方式")}</span>
        <select
          value={draft.transport}
          onChange={(event) =>
            set({ transport: event.target.value as RuntimeMcpServer["transport"] })
          }
        >
          <option value="stdio">{t("本机命令（stdio）")}</option>
          <option value="http">{t("远程地址（HTTP）")}</option>
          <option value="sse">SSE</option>
        </select>
      </label>
      {draft.transport === "stdio" ? (
        <>
          <label>
            <span>{t("命令")}</span>
            <input
              value={draft.command}
              spellCheck={false}
              onChange={(event) => set({ command: event.target.value })}
            />
          </label>
          <label>
            <span>{t("参数（一行一个）")}</span>
            <textarea
              rows={3}
              value={draft.args}
              spellCheck={false}
              onChange={(event) => set({ args: event.target.value })}
            />
          </label>
        </>
      ) : (
        <label>
          <span>URL</span>
          <input
            value={draft.url}
            spellCheck={false}
            placeholder="https://"
            onChange={(event) => set({ url: event.target.value })}
          />
        </label>
      )}
      <label>
        <span>{t("环境变量（一行一个 KEY=VALUE；原有的留空表示不改）")}</span>
        <textarea
          rows={3}
          value={draft.env}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => set({ env: event.target.value })}
        />
      </label>
      <div className="runtime-config-actions">
        <Button type="submit" size="sm" variant="primary" disabled={!valid || busy}>
          {t("保存")}
        </Button>
        <Button size="sm" onClick={onCancel}>
          {t("取消")}
        </Button>
      </div>
    </form>
  );
}

/* ---------- 整份文件：提示词与原始配置 ---------- */

function FileEditor({
  api,
  provider,
  file,
  onSaved,
  onClose,
}: {
  api: RuntimeConfigApi;
  provider: RuntimeCredentialProvider;
  file: RuntimeConfigFile;
  onSaved: (next: RuntimeConfigResult) => void;
  onClose?: () => void;
}) {
  const [loaded, setLoaded] = useState<{ content: string; hash: string | null }>();
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { readRuntimeFile } = api;
  useEffect(() => {
    readRuntimeFile(provider, file.id).then(
      (value) => {
        setLoaded(value);
        setContent(value.content);
      },
      (reason: unknown) => setError(errorMessage(reason)),
    );
  }, [readRuntimeFile, provider, file.id]);
  const save = async () => {
    if (!loaded) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await api.writeRuntimeFile(provider, file.id, content, loaded.hash);
      setLoaded({ content, hash: next.hash });
      onSaved(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="runtime-file-editor">
      {loaded ? (
        <textarea
          aria-label={t("{0} 的内容", { 0: file.path })}
          value={content}
          spellCheck={false}
          rows={14}
          onChange={(event) => setContent(event.target.value)}
        />
      ) : (
        !error && <p className="settings-note">{t("正在读取…")}</p>
      )}
      <div className="runtime-config-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={!loaded || busy || content === loaded.content}
          onClick={() => void save()}
        >
          {busy ? t("正在保存…") : t("保存")}
        </Button>
        {onClose && (
          <Button size="sm" onClick={onClose}>
            {t("收起")}
          </Button>
        )}
      </div>
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

function PromptSection({ api, provider, config, onSaved }: SectionProps) {
  const prompt = config.prompt;
  if (!prompt) return <p className="settings-note">{t("这个 CLI 没有全局提示词文件。")}</p>;
  return (
    <div className="runtime-config-block">
      <small className="runtime-credentials-files">
        {prompt.exists ? prompt.path : t("{0}（还没有，保存后新建）", { 0: prompt.path })}
      </small>
      <p className="settings-note">
        {isBuiltinRuntime(provider)
          ? t("对这台电脑上内置 Pi 的所有会话生效。")
          : t("对这台电脑上这个 CLI 的所有会话生效，包括 Hive 里的 Agent 和终端里的 CLI。")}
      </p>
      <FileEditor api={api} provider={provider} file={prompt} onSaved={onSaved} />
    </div>
  );
}

function AdvancedSection({ api, provider, label, config, onSaved }: SectionProps) {
  const [open, setOpen] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const refs = useRef(new Map<string, HTMLButtonElement | null>());
  return (
    <div className="runtime-config-block">
      <p className="settings-note">
        {t(
          "直接编辑整份配置文件。保存前会检查语法，有错不会写入；打开后文件被别处改过也不会覆盖。",
        )}
      </p>
      {config.rawFiles.map((file) => (
        <div key={file.id} className="runtime-raw-file">
          <div className="runtime-config-actions">
            <code>{file.path}</code>
            {!file.exists && <span className="runtime-credentials-badge">{t("不存在")}</span>}
            {open !== file.id && (
              <Button
                size="sm"
                ref={(element) => {
                  refs.current.set(file.id, element);
                }}
                aria-expanded={confirming === file.id}
                onClick={() => setConfirming(file.id)}
              >
                {t("查看并编辑")}
              </Button>
            )}
          </div>
          {confirming === file.id && (
            <ConfirmPopover
              ariaLabel={t("确认显示 {0}", { 0: file.path })}
              message={
                isBuiltinRuntime(provider)
                  ? t("原文里可能有密钥，会完整显示在这个页面上。确认身边没有别人在看屏幕。")
                  : t(
                      "原文里可能有密钥，会完整显示在这个页面上。确认身边没有别人在看屏幕；改动会影响终端里的 {0}。",
                      { 0: label },
                    )
              }
              confirmLabel={t("显示")}
              cancelLabel={t("取消")}
              anchorRef={{ current: refs.current.get(file.id) ?? null }}
              onConfirm={() => {
                setConfirming(undefined);
                setOpen(file.id);
              }}
              onCancel={() => setConfirming(undefined)}
            />
          )}
          {open === file.id && (
            <FileEditor
              api={api}
              provider={provider}
              file={file}
              onSaved={onSaved}
              onClose={() => setOpen(undefined)}
            />
          )}
        </div>
      ))}
    </div>
  );
}
