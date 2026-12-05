import type { LocalAgentModelsResponse } from "@superhive/protocol";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { Chevron } from "./select";
import { ModelPicker } from "./model-picker";
import { modelDisplayName } from "./agent-models";
import { optionLabel } from "./bee-providers";
import {
  BeeSetupForm,
  beeCredentialsReady,
  beeDefaultModel,
  beeReady,
  errorMessage,
  useBeeConfig,
  type BeeSetupApi,
} from "./bee-setup";

/**
 * 接入向导第 1 步里内置的 Bee：独占顶上一整行，配置收在这张卡片里。
 * - 配好了：一行摘要（服务商、模型下拉）+「配置」，点了原地展开服务商、API key、模型，再点收起；
 * - 没配好（没 key 或没模型）：选中 Bee 时直接展开；
 * - 模型下拉选的是给这次接入的 Bee 用的（写进这个 Agent 自己的模型设置），不改 Bee 的默认模型，
 *   这样开几个 Bee 能各用各的模型；默认模型还没设过时顺带写成默认。
 * 点卡片上任何地方都算选中 Bee；单选项本身只有左边的图标和名字，键盘照常用方向键换。
 */

/** 模型 id 是「服务商/模型」：前半段是服务商（OpenRouter 的模型 id 自带斜杠，只按第一个拆） */
function modelProvider(id: string): string {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : "";
}

/** 下拉和摘要里的模型名：列表里有名字用名字，没有就去掉前面的服务商 */
function modelName(id: string, data: LocalAgentModelsResponse | undefined): string {
  const name = modelDisplayName(id, data);
  return name === id ? id.slice(id.indexOf("/") + 1) : name;
}

/** 列表里「默认」那个模型的标记去掉：默认由下拉第一项「默认：xxx」表示，说明也用这边的 */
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

/** 卡片外壳：选中态、点哪儿都选中 Bee、右上角的勾 */
export function BeeCardShell({
  radio,
  chosen,
  choose,
  controls,
  children,
  cardRef,
}: {
  radio: ReactNode;
  chosen: boolean;
  choose: () => void;
  controls?: ReactNode;
  /** 展开的内容（配置、说明） */
  children?: ReactNode;
  cardRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={cardRef}
      className={chosen ? "provider-bee active" : "provider-bee"}
      onClick={(event) => {
        // 单选项自己会选中；下拉面板渲染在弹窗外面，点里面的选项也冒泡到这里，同样算选中 Bee
        if (chosen || (event.target as Element).closest?.('[role="radio"]')) return;
        choose();
      }}
    >
      <div className="provider-bee-head">
        {radio}
        {controls && <div className="provider-bee-controls">{controls}</div>}
        <span className="provider-check" aria-hidden="true">
          <Icon name="check" size={12} />
        </span>
      </div>
      {children && <div className="provider-bee-body">{children}</div>}
    </div>
  );
}

/** 在 Server 所在电脑上：就地配服务商、key，选这个 Bee 用的模型 */
export function BeeCard({
  radio,
  chosen,
  choose,
  api,
  model,
  onModelChange,
  onReadyChange,
}: {
  radio: ReactNode;
  chosen: boolean;
  choose: () => void;
  api: BeeSetupApi;
  /** 给这次接入的 Bee 用的模型（服务商/模型）；空串表示跟着 Bee 的默认模型 */
  model: string;
  onModelChange: (model: string) => void;
  /** 能不能「下一步」：服务商、key 有了，并且选了模型（或有默认模型） */
  onReadyChange: (ready: boolean) => void;
}) {
  const bodyId = useId();
  const { config, setConfig, loadError, modelData, refreshModels } = useBeeConfig(api);
  const [open, setOpen] = useState(false);
  const settled = useRef(false);
  useEffect(() => {
    if (!config || settled.current) return;
    settled.current = true;
    // 没配好的先展开（选中 Bee 才看得到），配好了的收成一行摘要
    setOpen(!beeReady(config));
  }, [config]);
  const shown = chosen && open && config !== undefined;

  // 展开时整张卡片滚进可视区（已经看得见就不动）；打开向导时就展开着的不滚
  const cardRef = useRef<HTMLDivElement>(null);
  const wasShown = useRef(shown);
  useEffect(() => {
    if (shown && !wasShown.current) {
      cardRef.current?.scrollIntoView?.({ block: "nearest" });
    }
    wasShown.current = shown;
  }, [shown]);

  const defaultModel = beeDefaultModel(config);
  const ready = model !== "" || beeReady(config);
  useEffect(() => onReadyChange(ready), [ready, onReadyChange]);

  const list = useMemo(() => withoutDefault(modelData), [modelData]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const commitModel = (next: string) => {
    // 只给这次接入的 Bee 用；Bee 还没有默认模型时顺带写成默认，设置里和以后接入的也有个能用的
    if (!next.trim() || defaultModel || !config) return;
    setSaving(true);
    setError(undefined);
    api.updateRuntimeFields("bee", { model: next.trim() }).then(
      (result) => {
        setConfig(result.config);
        setSaving(false);
      },
      (reason: unknown) => {
        setError(errorMessage(reason));
        setSaving(false);
      },
    );
  };
  const picker = (busy: boolean, inForm: boolean) => (
    <ModelPicker
      aria-label={t("模型")}
      data={list}
      value={model}
      allowDefault={defaultModel !== ""}
      defaultLabel={{
        label: t("默认：{0}", { 0: modelName(defaultModel, modelData) }),
        description: t("跟着 Bee 的默认模型走"),
      }}
      disabled={busy || saving}
      showValueWhileLoading
      listHint={inForm}
      {...(inForm && refreshModels ? { onRefresh: refreshModels } : {})}
      onChange={onModelChange}
      onCommit={commitModel}
    />
  );

  const credentials = config?.credentials;
  const providerId = modelProvider(model || defaultModel) || credentials?.providerId || "";
  const providerName = providerId ? optionLabel("bee", "provider", providerId) : "";
  const missing = !credentials?.configured
    ? t("还没选服务商")
    : !credentials.apiKey.set
      ? t("还没填 API key")
      : t("还没填接口地址");

  const toggle = config && (
    <Button
      size="sm"
      variant="ghost"
      className="provider-bee-toggle"
      aria-expanded={shown}
      aria-controls={bodyId}
      onClick={() => setOpen(chosen ? !open : true)}
    >
      {t("配置")}
      <Chevron />
    </Button>
  );

  // 「配置」一直在同一个位置：展开、收起时不重新挂载，键盘焦点留在它上面
  const controls = (
    <>
      {!config ? (
        <span className={loadError ? "provider-bee-status error" : "provider-bee-status"}>
          {loadError ? t("读不到 Bee 的配置：{0}", { 0: loadError }) : t("正在读取 Bee 的配置…")}
        </span>
      ) : shown ? null : (
        <>
          {providerName && <span className="provider-bee-provider">{providerName}</span>}
          {beeCredentialsReady(config) ? (
            <div className="provider-bee-model">{picker(false, false)}</div>
          ) : (
            <span className="provider-bee-status warn">{missing}</span>
          )}
        </>
      )}
      {toggle}
    </>
  );

  return (
    <BeeCardShell
      radio={radio}
      chosen={chosen}
      choose={choose}
      controls={controls}
      cardRef={cardRef}
    >
      {(shown || error) && (
        <>
          {shown && (
            <div id={bodyId}>
              <BeeSetupForm
                api={api}
                config={config}
                setConfig={setConfig}
                modelData={modelData}
                refreshModels={refreshModels}
                compact
                renderModel={(busy) => picker(busy, true)}
              />
            </div>
          )}
          {error && (
            <p className="bee-setup-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </BeeCardShell>
  );
}
