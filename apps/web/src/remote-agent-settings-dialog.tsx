import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  runtimeReasoningEfforts,
  type AgentCliTool,
  type AgentLastModel,
  type LocalAgentModelsResponse,
  type RemoteAgentState,
} from "@superhive/protocol";
import { t } from "./i18n";
import { IconButton } from "./button";
import { EffortPicker, ModelPicker, fitEffort } from "./model-picker";
import { SaveStatus, useAutoSave } from "./auto-save";
import { CurrentModelNote, useAgentSettingsFocus } from "./agent-settings-dialog";
import { TOOL_NAMES } from "./agent-clis";
import { trapTab } from "./app-dialog";
import type { LocalAgentsState } from "./local-agents";
import { Pressable } from "./pressable";

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * 房主自己用 hive join 接进来的 Agent（别的电脑上的，或服务器上用命令行、systemd 跑的）的设置：
 * 模型、思考强度由 Server 存下推给它的 Bridge，下一次回复起生效，重连、重启后照样用。
 * 权限、工作目录、MCP 仍由它的启动命令决定（那台电脑上的事，Server 不替它改）。
 */
export function RemoteAgentSettingsDialog({
  roomId,
  name,
  identity,
  lastModel,
  local,
  onClose,
}: {
  roomId: string;
  name: string;
  /** 它在当前房间最近一轮实际用的模型和思考强度 */
  lastModel?: AgentLastModel | undefined;
  identity?: ReactNode;
  /** 访客的 Agent 或没有本机管理入口时，房主仍能设置房间身份。 */
  local:
    Pick<LocalAgentsState, "remoteAgent" | "updateRemoteAgent" | "remoteAgentModels"> | undefined;
  onClose: () => void;
}) {
  const [remoteState, setState] = useState<RemoteAgentState | undefined>();
  const state = local ? remoteState : undefined;
  const [loadError, setLoadError] = useState<string | undefined>();
  const [models, setModels] = useState<LocalAgentModelsResponse | undefined>();
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const confirmed = useRef<{ model: string | null; effort: string | null }>({
    model: null,
    effort: null,
  });
  // App 每次重渲染传进来的 local 都是新对象：effect 不依赖它，用 ref 取最新的函数
  const canConfigure = Boolean(local);
  const localRef = useRef(local);
  localRef.current = local;

  useEffect(() => {
    if (!canConfigure || !localRef.current) return;
    let cancelled = false;
    localRef.current
      .remoteAgent(roomId, name)
      .then((next) => {
        if (cancelled) return;
        setState(next);
        confirmed.current = { ...next.settings };
        setModel(next.settings.model ?? "");
        setEffort(next.settings.effort ?? "");
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(errorMessage(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [roomId, name, canConfigure]);

  const outdated = state?.supported === false;
  const loadModels = useCallback(
    async (refresh: boolean) => {
      if (!localRef.current) return;
      if (refresh) setModels(undefined);
      try {
        setModels(await localRef.current.remoteAgentModels(roomId, name, refresh));
      } catch (cause) {
        // 不在线、超时：照样能手填模型名
        setModels({ source: "preset", models: [], efforts: [], error: errorMessage(cause) });
      }
    },
    [roomId, name],
  );
  const online = state?.online === true;
  useEffect(() => {
    // 旧版 Bridge 问不了；不在线时也问不了，直接给手填
    if (!state || outdated) return;
    if (online) void loadModels(false);
    else
      // source 记成 runtime：不在线不是「运行时没有列模型的命令」，上面已经写明不在线
      setModels({
        source: "runtime",
        models: [],
        efforts: [...runtimeReasoningEfforts(state.provider ?? "")],
      });
  }, [state, outdated, online, loadModels]);

  const closeRef = useAgentSettingsFocus(onClose);

  const provider = state?.provider;
  const effortSupported = models
    ? models.efforts.length > 0
    : runtimeReasoningEfforts(provider ?? "").length > 0;
  const editable = state !== undefined && !outdated;

  const save = useAutoSave((ok) => {
    const current = confirmed.current;
    if (ok) {
      if (model.trim() === (current.model ?? "")) setModel(current.model ?? "");
      return;
    }
    setModel(current.model ?? "");
    setEffort(current.effort ?? "");
  });
  function saveModel(nextModel: string, nextEffort: string) {
    if (!editable || !local) return;
    const withEffort = effortSupported;
    save.save(async () => {
      const current = confirmed.current;
      const patch: { model?: string | null; effort?: string | null } = {};
      const modelValue = nextModel.trim() || null;
      if (modelValue !== current.model) patch.model = modelValue;
      if (withEffort && (nextEffort || null) !== current.effort) patch.effort = nextEffort || null;
      if (Object.keys(patch).length === 0) return false;
      const next = await local.updateRemoteAgent(roomId, name, patch);
      confirmed.current = { ...next.settings };
      setState(next);
    });
  }

  const runtime =
    provider && provider in TOOL_NAMES ? TOOL_NAMES[provider as AgentCliTool] : provider;
  const status = !state
    ? undefined
    : [
        state.online ? t("在线") : t("离线"),
        runtime,
        t("用 hive join 接入"),
        state.version ? t("Bridge {0}", { 0: state.version }) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭")} onClick={onClose} />
      <div
        className="invite-dialog agent-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-agent-settings-title"
        onKeyDown={(event) => {
          if (event.key === "Tab") trapTab(event, event.currentTarget);
        }}
      >
        <header className="invite-dialog-header">
          <div>
            <h2 id="remote-agent-settings-title">{t("{0} 的设置", { 0: name })}</h2>
            {status && (
              <div
                className={`agent-run-control local-agent ${state?.online ? "running" : "stopped"}`}
              >
                <span className="local-agent-dot" aria-hidden="true" />
                <span className="agent-run-status">
                  <strong>
                    {status}
                    {outdated && <span className="agent-update-badge">{t("旧版本")}</span>}
                  </strong>
                </span>
              </div>
            )}
            {canConfigure && !outdated && (
              <p>
                {t(
                  "模型和思考强度在这里改，下一次回复起生效，重新接入后照样用。权限、工作目录和 MCP 由启动命令决定。",
                )}
              </p>
            )}
          </div>
          <IconButton ref={closeRef} className="dialog-close" label={t("关闭")} onClick={onClose}>
            <CloseGlyph />
          </IconButton>
        </header>

        <div className="invite-dialog-body">
          {identity && <section className="agent-access">{identity}</section>}
          {canConfigure && loadError && (
            <p className="room-dialog-error" role="alert">
              {loadError}
            </p>
          )}
          {canConfigure && !state && !loadError && (
            <p className="agent-mcp-hint">{t("正在读取…")}</p>
          )}
          {outdated && (
            <p className="local-agent-notice" role="status">
              {t(
                "这个 Agent 的 Bridge 是旧版，先在它所在的电脑上更新：全局安装的跑 hive update，用 npx 的重新跑一遍 npx --yes superhive@latest join …。重新接入后就能在这里改。",
              )}
            </p>
          )}
          {state && !state.online && (
            <p className="local-agent-notice" role="status">
              {t(
                "它现在不在线：改了以后，它下次接入时用上。到它那台电脑上，在 SuperHive 客户端的 设置 →「这台电脑」→「带到别处的 Agent」里点「重新上线」；只用命令行的，运行这条命令：",
              )}
              {/* 命令单独一行，只在空格处折行：窄屏下不会把 start 拆成两半 */}
              <code className="local-agent-notice-command">npx superhive agents start {name}</code>
            </p>
          )}
          {state && (
            <section className="agent-model" aria-labelledby="remote-agent-model-title">
              <h3 id="remote-agent-model-title">
                {effortSupported ? t("模型与思考强度") : t("模型")}
              </h3>
              <div className={effortSupported ? "agent-settings-fields" : "agent-settings-field"}>
                <div className="agent-settings-field">
                  {effortSupported && <h4>{t("模型")}</h4>}
                  <ModelPicker
                    aria-label={t("模型")}
                    data={outdated ? { source: "runtime", models: [], efforts: [] } : models}
                    value={model}
                    allowDefault
                    defaultLabel={{
                      label: t("按启动命令"),
                      description: t("用它启动命令里的 --model，没写就用那台电脑上 CLI 配置的模型"),
                    }}
                    disabled={!editable}
                    onChange={setModel}
                    onCommit={(next) => {
                      const fitted = fitEffort(models, next, effort);
                      if (fitted !== effort) setEffort(fitted);
                      saveModel(next, fitted);
                    }}
                    {...(online && !outdated ? { onRefresh: () => void loadModels(true) } : {})}
                  />
                  <CurrentModelNote
                    lastModel={lastModel}
                    selected={model}
                    models={models}
                    launched
                  />
                </div>
                {effortSupported && (
                  <div className="agent-settings-field">
                    <h4>{t("思考强度")}</h4>
                    <EffortPicker
                      data={models}
                      model={model}
                      value={effort}
                      reported={lastModel}
                      elsewhere
                      disabled={!editable}
                      onChange={(next) => {
                        setEffort(next);
                        saveModel(model, next);
                      }}
                    />
                  </div>
                )}
              </div>
              {editable && (
                <SaveStatus
                  state={save.state}
                  hint={t("选了就保存，从下一次回复开始生效，不用重启。")}
                  savedHint={t("从下一次回复开始生效，不用重启。")}
                />
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
