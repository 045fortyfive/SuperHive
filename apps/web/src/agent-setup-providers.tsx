import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AgentCliJob } from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { Tooltip } from "./tooltip";
import { ProviderLogo, RuntimeLogo } from "./provider-logos";
import { moveRadioSelection } from "./ui-utils";
import {
  agentProviderDescriptions,
  agentProviderLabel,
  selectableAgentProviders,
} from "./agent-setup";
import type { SelectableAgentProvider } from "./agent-name";
import {
  builtinBeeProblem,
  providerInfo,
  type AgentCliWithAgents,
  type LocalAgentsState,
} from "./local-agents";
import { isBuiltinRuntime } from "./runtime-credentials";
import {
  CliConfirm,
  JobStatus,
  cliPlan,
  pending,
  useAgentCliJobs,
  type AgentCliActivity,
} from "./agent-clis";
import { Pressable } from "./pressable";

/**
 * 接入向导第 1 步「选择 Agent」。装了的是单选卡片；内置的 Bee 独占最上面一整行，配置收在它的卡片里
 * （renderBee，见 bee-card.tsx）。Server 所在电脑上没装的不能选（不是单选项，方向键也跳过它），
 * 放在下面「未安装」一组，右侧给「安装」：和设置里「Agent 运行时」同一套
 * （确认要执行的命令 → 安装 → 卡片里显示进度、失败原因和重试），装好后变成可选并直接选中。
 * 一键装不了（没有能执行的命令、Node 不够新、检测不到）给「去安装」，打开设置里这个 CLI。
 * Bee 不用装：用不了时（包里缺了它、跑 Agent 的 Node 太旧）照样在最上面一行，写明原因和怎么办，不能选。
 * 宽屏排 3 列，中等宽度 2 列，窄屏 1 列（按这一块的宽度，见 dialogs.css）。
 */

/** 这台电脑（Server 所在电脑）上没装这个 CLI：不能选，只能先装 */
export function providerMissing(local: LocalAgentsState, provider: string): boolean {
  return providerInfo(local, provider)?.installed === false;
}

export function ProviderChoices({
  local,
  provider,
  chosen,
  choose,
  openRuntimeSettings,
  labelledBy,
  renderBee,
}: {
  local: LocalAgentsState;
  provider: SelectableAgentProvider;
  /** 选过、并且装了（没装的就算之前选过也不算） */
  chosen: boolean;
  choose: (provider: SelectableAgentProvider) => void;
  openRuntimeSettings: (provider: SelectableAgentProvider) => void;
  labelledBy: string;
  /** Bee 那一整行：拿到它的单选项（不带勾），包成带配置的卡片；不给就只是一张占满一行的单选卡片 */
  renderBee?: (radio: ReactNode) => ReactNode;
}) {
  const ready = selectableAgentProviders.filter((item) => !providerMissing(local, item));
  // 内置的 Bee 不进「未安装」：用不了也在最上面一行说明原因
  const missing = selectableAgentProviders.filter(
    (item) => providerMissing(local, item) && !isBuiltinRuntime(item),
  );
  const beeProblem = builtinBeeProblem(providerInfo(local, "bee"));
  const beeUnavailable = beeProblem && (
    <div className="provider-bee-row">
      <div className="provider-missing-card provider-bee-unavailable" data-provider="bee">
        <span className="provider-monogram" aria-hidden="true">
          <ProviderLogo provider="bee" />
        </span>
        <span className="provider-copy">
          <strong>{agentProviderLabel("bee")}</strong>
          <small>{beeProblem}</small>
        </span>
      </div>
    </div>
  );
  const groupRef = useRef<HTMLDivElement>(null);
  const tabStop = chosen ? provider : ready[0];

  // 刚装好的：等「装了哪些运行时」重新探测到它，再选中它
  const [installed, setInstalled] = useState<SelectableAgentProvider>();
  const installedReady = installed !== undefined && !providerMissing(local, installed);
  useEffect(() => {
    if (!installed || !installedReady) return;
    setInstalled(undefined);
    choose(installed);
    // 安装按钮随卡片一起挪走了，焦点掉到了页面上：放到新的单选项上。人已经在别处操作就不抢
    const active = document.activeElement;
    const dialog = groupRef.current?.closest('[role="dialog"]');
    if (!active || active === document.body || !dialog?.contains(active)) {
      groupRef.current?.querySelector<HTMLElement>(`[data-provider="${installed}"]`)?.focus();
    }
  }, [installed, installedReady, choose]);

  return (
    <div className="provider-choices">
      {ready.length === 0 && beeUnavailable && (
        <div className="provider-selector">{beeUnavailable}</div>
      )}
      {ready.length > 0 && (
        <div
          ref={groupRef}
          className="provider-selector"
          role="radiogroup"
          aria-labelledby={labelledBy}
          onKeyDown={(event) => {
            // Bee 卡片里的输入框、下拉也在这一组里：在它们上面按方向键不换选中的 Agent
            const target = event.target as Element;
            if (target !== event.currentTarget && target.getAttribute("role") !== "radio") return;
            moveRadioSelection(event, Math.max(0, ready.indexOf(tabStop!)), (index) =>
              choose(ready[index]!),
            );
          }}
        >
          {beeUnavailable}
          {ready.map((item) => {
            const info = providerInfo(local, item);
            const checked = chosen && provider === item;
            const bee = isBuiltinRuntime(item);
            const radio = (
              <Pressable
                role="radio"
                aria-checked={checked}
                tabIndex={item === tabStop ? 0 : -1}
                className={checked ? "active" : undefined}
                data-provider={item}
                // 只选中，不自动跳步：选好后由人点「下一步」，可以先比较、改主意
                onClick={() => choose(item)}
                key={item}
              >
                <span className="provider-monogram" aria-hidden="true">
                  <RuntimeLogo provider={item} />
                </span>
                <span className="provider-copy">
                  <strong>{agentProviderLabel(item)}</strong>
                  <small>
                    {agentProviderDescriptions[item]}
                    {/* 内置的 Bee 跟着 Hive 升级，不单独写版本 */}
                    {info?.version && !bee ? ` · ${info.version}` : ""}
                  </small>
                </span>
                {/* Bee 卡片的勾在整张卡片的右上角，不在单选项里 */}
                {!(bee && renderBee) && (
                  <span className="provider-check" aria-hidden="true">
                    <Icon name="check" size={15} />
                  </span>
                )}
              </Pressable>
            );
            if (!bee) return radio;
            return (
              <div className="provider-bee-row" key={item}>
                {renderBee ? renderBee(radio) : radio}
              </div>
            );
          })}
        </div>
      )}
      {missing.length > 0 && (
        <MissingProviders
          local={local}
          providers={missing}
          onInstalled={setInstalled}
          openRuntimeSettings={openRuntimeSettings}
        />
      )}
    </div>
  );
}

/** 「未安装」一组：检测结果和安装任务整组共用一份，几个可以同时装 */
function MissingProviders({
  local,
  providers,
  onInstalled,
  openRuntimeSettings,
}: {
  local: LocalAgentsState;
  providers: SelectableAgentProvider[];
  onInstalled: (provider: SelectableAgentProvider) => void;
  openRuntimeSettings: (provider: SelectableAgentProvider) => void;
}) {
  const titleId = useId();
  const { refreshProviders } = local;
  const onSettled = useCallback(
    (finished: AgentCliJob[]) => {
      const done = finished.filter((job) => job.state === "succeeded");
      if (!done.length) return;
      // 服务端在任务结束时已作废「装了哪些运行时」的缓存，这里重新问一次就是新结果
      void refreshProviders().catch(() => undefined);
      for (const job of done) {
        if (job.action === "install" && job.versionAfter) onInstalled(job.tool);
      }
    },
    [refreshProviders, onInstalled],
  );
  const { tools, jobs, error, activities, start } = useAgentCliJobs(local, onSettled);

  // 检测到已经装上、这边还当没装（离开这一步时、或在别处装好的）：重新问一次，每个只问一回
  const asked = useRef(new Set<string>());
  const key = providers.join(",");
  useEffect(() => {
    const stale = tools?.filter(
      (tool) =>
        key.split(",").includes(tool.tool) &&
        tool.status !== "notInstalled" &&
        !asked.current.has(tool.tool),
    );
    if (!stale?.length) return;
    for (const tool of stale) asked.current.add(tool.tool);
    void refreshProviders().catch(() => undefined);
  }, [tools, key, refreshProviders]);

  return (
    <div className="provider-missing">
      <p id={titleId} className="provider-missing-title">
        {t("未安装")}
      </p>
      <div className="provider-missing-list" role="group" aria-labelledby={titleId}>
        {providers.map((provider) => (
          <MissingProviderCard
            key={provider}
            local={local}
            provider={provider}
            info={tools?.find((tool) => tool.tool === provider)}
            detecting={!tools && !error}
            job={jobs[provider]}
            activity={activities.find((item) => item.tool === provider)}
            start={start}
            openRuntimeSettings={openRuntimeSettings}
          />
        ))}
      </div>
      {error && activities.length > 0 && <p className="settings-note error">{error}</p>}
    </div>
  );
}

function MissingProviderCard({
  local,
  provider,
  info,
  detecting,
  job,
  activity,
  start,
  openRuntimeSettings,
}: {
  local: LocalAgentsState;
  provider: SelectableAgentProvider;
  /** 设置里同一份检测结果：有没有能一键执行的安装命令 */
  info: AgentCliWithAgents | undefined;
  /** 检测结果还没回来 */
  detecting: boolean;
  job: AgentCliJob | undefined;
  /** 刚点了确认（服务端在核对命令），或者任务还没结束 */
  activity: AgentCliActivity | undefined;
  start: ReturnType<typeof useAgentCliJobs>["start"];
  openRuntimeSettings: (provider: SelectableAgentProvider) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const label = agentProviderLabel(provider);
  const plan = info ? cliPlan(info) : undefined;
  // 只有「没装、能直接执行」的才一键装；Server 认为没装、检测却找到了的，交给设置里看
  const command = plan?.offered && plan.action === "install" ? plan.command : undefined;
  const running = Boolean(job && pending(job));
  const failed = job?.state === "failed";
  // 装好了、等重新探测把它挪到上面可选的一组：不再给按钮（重新检测后它已经不是「安装」了）
  const installed = job?.state === "succeeded" && Boolean(job.versionAfter);

  // 确认框关上后焦点放哪：等这一轮渲染完再放（提交时按钮在转圈、不可聚焦）。开始装了按钮就收起来，
  // 焦点留在这张卡片上，读屏接着念进度；没装成按钮还在，回到按钮上
  const [refocus, setRefocus] = useState(0);
  useEffect(() => {
    if (!refocus) return;
    const button = buttonRef.current;
    (button && !button.disabled ? button : cardRef.current)?.focus();
  }, [refocus]);

  const confirm = async () => {
    if (!info || !command) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await start(info, "install", command);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSubmitting(false);
      setConfirming(false);
      setRefocus((count) => count + 1);
    }
  };

  // 一键装不了的原因：去设置里也能看到，这里只在悬停时提一句
  const manualReason = info?.nodeGap
    ? t("新版需要 Node {0}，这台电脑用的是 Node {1}。先升级 Node 再来。", {
        0: info.nodeGap.required,
        1: info.nodeGap.current,
      })
    : info?.plan?.kind === "manual"
      ? info.plan.reason
      : undefined;

  const action =
    running || installed ? null : command || detecting ? (
      failed ? null : (
        <Button
          ref={buttonRef}
          size="sm"
          className="provider-install"
          aria-label={t("安装 {0}", { 0: label })}
          aria-expanded={confirming}
          loading={detecting || Boolean(activity) || submitting}
          onClick={() => setConfirming(true)}
        >
          {t("安装")}
        </Button>
      )
    ) : (
      <Tooltip content={manualReason ?? t("这里不能一键安装，到设置里看看怎么装")}>
        <Button
          size="sm"
          className="provider-install"
          aria-label={t("去设置里安装 {0}", { 0: label })}
          onClick={() => openRuntimeSettings(provider)}
        >
          {t("去安装")}
          <Icon name="arrow-right" size={14} />
        </Button>
      </Tooltip>
    );

  return (
    <div
      ref={cardRef}
      className={`provider-missing-card${job || error ? " wide" : ""}`}
      data-provider={provider}
      tabIndex={-1}
      aria-busy={running || Boolean(activity)}
    >
      <span className="provider-monogram" aria-hidden="true">
        <RuntimeLogo provider={provider} />
      </span>
      <span className="provider-copy">
        <strong>{label}</strong>
        <small>{agentProviderDescriptions[provider]}</small>
      </span>
      {action}
      {job && info && (
        <div className="provider-install-status">
          <JobStatus
            api={local}
            info={info}
            job={job}
            {...(failed && command && !activity
              ? { onRetry: () => start(info, "install", command) }
              : {})}
          />
        </div>
      )}
      {error && <p className="provider-install-status settings-note error">{error}</p>}
      {confirming && info && command && (
        <CliConfirm
          name={info.name}
          action="install"
          command={command}
          anchorRef={buttonRef}
          busy={submitting}
          onConfirm={() => void confirm()}
          onCancel={() => {
            setConfirming(false);
            buttonRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
