import type { MetaResponse, RemovedLocalAgent } from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { DocsLink } from "./docs-link";
import {
  agentSetupSteps,
  agentProviderLabel,
  agentAccessOptions,
  AgentSetupStep,
  type AgentAccessMode,
} from "./agent-setup";
import { agentNameFor, type SelectableAgentProvider } from "./agent-name";
import { LocalLaunch, type LocalAgentsState } from "./local-agents";
import { ProviderChoices, providerMissing } from "./agent-setup-providers";
import { hasRuntimeConfig } from "./runtime-credentials";
import { LanShareNote } from "./host-settings";
import { useCallback, useState, type RefObject, type Dispatch, type SetStateAction } from "react";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { AccessSelector } from "./access-selector";
import { ShareAddressSelect, useShareAddress } from "./share-address";
import { BeeCard, BeeCardShell } from "./bee-card";
import { Pressable } from "./pressable";
import { Disclosure } from "./disclosure";

/** 接入 Agent 弹窗：选 Agent、设置权限、复制命令 */
export function AgentSetupDialog({
  agentAccess,
  agentConnected,
  agentDialogCloseRef,
  agentDialogRef,
  agentProvider,
  agentProviderChosen,
  agentStep,
  agentStepHeadingRef,
  base,
  chooseAgentAccess,
  closeAgentDialog,
  commandCopied,
  copyCommand,
  copyError,
  goToAgentStep,
  local,
  meta,
  openRuntimeSettings,
  selectedAgentCommand,
  setAgentConnected,
  setAgentProvider,
  setAgentProviderChosen,
  takenAgentNames,
  username,
  lanBlocked,
  rejoin,
}: {
  rejoin?: RemovedLocalAgent & { participantId: string };
  agentAccess: AgentAccessMode;
  agentConnected: boolean;
  agentDialogCloseRef: RefObject<HTMLButtonElement | null>;
  agentDialogRef: RefObject<HTMLDivElement | null>;
  agentProvider: SelectableAgentProvider;
  agentProviderChosen: boolean;
  agentStep: AgentSetupStep;
  agentStepHeadingRef: RefObject<HTMLHeadingElement | null>;
  base: string;
  chooseAgentAccess: (access: AgentAccessMode) => void;
  closeAgentDialog: () => void;
  commandCopied: boolean;
  copyCommand: () => Promise<void>;
  copyError: string | undefined;
  goToAgentStep: (step: AgentSetupStep) => void;
  local: LocalAgentsState;
  meta: MetaResponse | undefined;
  openRuntimeSettings: (provider: SelectableAgentProvider | undefined) => void;
  selectedAgentCommand: string;
  setAgentConnected: Dispatch<SetStateAction<boolean>>;
  setAgentProvider: Dispatch<SetStateAction<SelectableAgentProvider>>;
  setAgentProviderChosen: Dispatch<SetStateAction<boolean>>;
  takenAgentNames: Set<string>;
  username: string;
  /** 桌面端关着局域网：命令里的地址是 127.0.0.1，只能在这台电脑上跑，提示去打开 */
  lanBlocked?: { openSettings: () => void } | undefined;
}) {
  const shareAddress = useShareAddress();
  // 没装的不能选：之前选过、后来发现没装（或重新接入时运行时已经卸了）也当没选，「下一步」不可用
  const chosen = agentProviderChosen && !providerMissing(local, agentProvider);
  // 内置的 Bee 不用装，但要先有服务商、key 和模型：在这台电脑上能就地配的，配齐了才能下一步
  const [beeReady, setBeeReady] = useState(false);
  const beeChosen = chosen && agentProvider === "bee";
  const beeBlocked = agentStep === 1 && beeChosen && local.enabled === true && !beeReady;
  // Bee 卡片里选的模型：只给这次接入的 Bee 用（空串表示跟着 Bee 的默认模型）
  const [beeModel, setBeeModel] = useState("");
  const chooseProvider = useCallback(
    (provider: SelectableAgentProvider) => {
      setAgentProvider(provider);
      setAgentProviderChosen(true);
    },
    [setAgentProvider, setAgentProviderChosen],
  );
  const chooseBee = useCallback(() => chooseProvider("bee"), [chooseProvider]);
  return (
    <div className="agent-dialog-layer">
      <Pressable
        className="agent-dialog-scrim"
        aria-label={t("关闭 Agent 接入弹窗")}
        onClick={closeAgentDialog}
      />
      <div
        ref={agentDialogRef}
        className="agent-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-dialog-title"
        aria-describedby="agent-dialog-description"
      >
        <header className="agent-dialog-header">
          <div>
            <h2 id="agent-dialog-title">
              {rejoin ? t("重新接入 {0}", { 0: rejoin.name }) : t("把 Agent 接入 Hive")}
            </h2>
            <p id="agent-dialog-description">
              {rejoin
                ? t("重新确认运行时、权限和工作目录，然后用原名字接入。")
                : local.enabled
                  ? local.mode === "device"
                    ? t(
                        "三步完成：选择 Agent、设置权限，然后一键在 {0} 上启动（也可以复制命令）。",
                        {
                          0: local.hostLabel ?? t("Server 所在电脑"),
                        },
                      )
                    : t(
                        "三步完成：选择 Agent、设置本机权限，然后一键在本机启动（也可以复制命令）。",
                      )
                  : t("三步完成：选择 Agent、设置本机权限，然后把命令复制到终端运行。")}
            </p>
          </div>
          <IconButton
            ref={agentDialogCloseRef}
            className="dialog-close"
            label={t("关闭")}
            onClick={closeAgentDialog}
          >
            <Icon name="close" />
          </IconButton>
        </header>
        {rejoin && (
          <p className="agent-rejoin-note">
            {t("使用原名称重新接入，保留成员身份、历史消息和白板署名。请重新确认权限和工作目录。")}
          </p>
        )}

        <ol className="agent-steps" aria-label={t("接入步骤")}>
          {agentSetupSteps.map(({ step, label: baseLabel }) => {
            const label = step === 3 && local.enabled ? t("启动 Agent") : baseLabel;
            const state = step === agentStep ? "current" : step < agentStep ? "done" : "upcoming";
            return (
              <li
                key={step}
                className={state}
                aria-current={state === "current" ? "step" : undefined}
              >
                {state === "done" ? (
                  <Pressable
                    className="agent-step-back"
                    aria-label={t("返回第 {0} 步：{1}", { 0: step, 1: label })}
                    onClick={() => goToAgentStep(step)}
                  >
                    <span className="agent-step-index" aria-hidden="true">
                      <Icon name="check" size={12} />
                    </span>
                    <span>{label}</span>
                  </Pressable>
                ) : (
                  <span>
                    <span className="agent-step-index" aria-hidden="true">
                      {step}
                    </span>
                    <span>{label}</span>
                  </span>
                )}
              </li>
            );
          })}
        </ol>

        <div className="agent-dialog-body">
          <div className="agent-step-heading">
            <h3 id="agent-step-title" ref={agentStepHeadingRef} tabIndex={-1}>
              {agentStep === 1
                ? t("选择要接入的 Agent")
                : agentStep === 2
                  ? t("允许 {0} 在本机做什么？", { 0: agentProviderLabel(agentProvider) })
                  : local.enabled
                    ? local.mode === "device"
                      ? t("在 {0} 上启动", { 0: local.hostLabel ?? t("Server 所在电脑") })
                      : t("在本机启动")
                    : t("复制命令，到终端运行")}
            </h3>
            {agentStep === 1 && (
              <p>
                {t(
                  "内置的 Bee 不用另装，填好 API key 就能用；其它的是各家的命令行工具（CLI），要先在这台电脑装好并登录，Codex、Claude 等的桌面 App 和网页版接不进来。选好后点「下一步」。",
                )}{" "}
                <DocsLink to="agentSetup">{t("接入指南")}</DocsLink>
              </p>
            )}
            {agentStep === 2 && (
              <p>
                {t("权限只在 Agent 所在电脑生效，Hive Server 始终只转发消息。默认完全访问。")}{" "}
                <DocsLink to="permissions">{t("权限说明")}</DocsLink>
              </p>
            )}
            {agentStep === 3 && (
              <p>
                {t("将以")}{" "}
                <code>
                  {rejoin?.name ?? agentNameFor(username, agentProvider, takenAgentNames)}
                </code>{" "}
                {rejoin && <span>({agentProviderLabel(agentProvider)}) </span>}
                {t("身份加入 · 权限：")}
                <strong className={`agent-access-label ${agentAccess}`}>
                  {agentAccessOptions.find((option) => option.id === agentAccess)?.label}
                </strong>
              </p>
            )}
          </div>

          {agentStep === 1 && (
            <ProviderChoices
              local={local}
              provider={agentProvider}
              chosen={chosen}
              choose={chooseProvider}
              openRuntimeSettings={openRuntimeSettings}
              labelledBy="agent-step-title"
              renderBee={(radio) =>
                local.enabled === true ? (
                  <BeeCard
                    radio={radio}
                    chosen={beeChosen}
                    choose={chooseBee}
                    api={local}
                    model={beeModel}
                    onModelChange={setBeeModel}
                    onReadyChange={setBeeReady}
                  />
                ) : (
                  <BeeCardShell radio={radio} chosen={beeChosen} choose={chooseBee}>
                    {beeChosen && local.enabled === false && (
                      <p className="openclaw-access-note">
                        {t(
                          "Bee 的服务商、API key 和模型配在运行 Agent 的那台电脑上：在那台电脑打开 Hive 网页的 设置 → Agent 运行时 → Bee 填好，或编辑它的 ~/.superhive/bee。",
                        )}
                      </p>
                    )}
                  </BeeCardShell>
                )
              }
            />
          )}
          {agentStep === 1 && chosen && agentProvider === "agy" && (
            <p className="openclaw-access-note">
              {t(
                "agy 要先登录：在这台电脑的终端运行一次 agy，用 Google 账号登录。不想用 Google 账号的，可以在 ~/.gemini/.env 里配置 GEMINI_API_KEY（自建接口再加 GOOGLE_GEMINI_BASE_URL），Hive 会改用 API key。没登录时它会在房间里说明原因，不会卡住。",
              )}
            </p>
          )}
          {agentStep === 1 && chosen && agentProvider === "grok" && (
            <p className="openclaw-access-note">
              {t(
                "Grok Build 要先登录：在这台电脑的终端运行一次 grok login。用 xAI API key 的，在启动 Hive 的环境里设好 XAI_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
              )}
            </p>
          )}
          {agentStep === 1 && chosen && agentProvider === "qoder" && (
            <p className="openclaw-access-note">
              {t(
                "Qoder 要先登录：在这台电脑的终端运行一次 qodercli login，用 qoder.com 账号登录；也可以在启动 Hive 的环境里设 QODER_PERSONAL_ACCESS_TOKEN。自带的模型 key（BYOK）也要先登录账号才能加。没登录时它会在房间里说明原因，不会卡住。",
              )}
            </p>
          )}
          {agentStep === 1 && chosen && agentProvider === "qodercn" && (
            <p className="openclaw-access-note">
              {t(
                "Qoder 国内版要先登录：在这台电脑的终端运行一次 qoderclicn login，用 qoder.cn 账号登录；也可以在启动 Hive 的环境里设 QODERCN_PERSONAL_ACCESS_TOKEN。没登录时它会在房间里说明原因，不会卡住。",
              )}
            </p>
          )}
          {agentStep === 1 && chosen && agentProvider === "kimi" && (
            <p className="openclaw-access-note">
              {t(
                "Kimi Code 要先登录：在这台电脑的终端运行一次 kimi login（国内账号加 --region mainland-cn）。不想登录的，在 ~/.kimi-code/config.toml 里配上自己的服务商和 API key（如智谱、DeepSeek）也能用。没登录时它会在房间里说明原因，不会卡住。",
              )}
            </p>
          )}
          {agentStep === 1 && chosen && agentProvider === "dsh" && (
            <p className="openclaw-access-note">
              {t(
                "DeepSeek Harness 不用登录，要有模型的 API key：在终端运行一次 dsh web，在「模型」页填好 DeepSeek 的 key，或在启动 Hive 的环境里设 DEEPSEEK_API_KEY；别家服务商要写进 ~/.dsh/profiles/acp/cordis.patch.yml。Hive 拉起的 dsh 不上传会话日志、不发遥测。",
              )}
            </p>
          )}
          {agentStep === 1 && chosen && agentProvider === "gemini" && (
            <p className="openclaw-access-note">
              {t(
                "Gemini CLI 用 ~/.gemini/.env 里的 GEMINI_API_KEY（自建接口再加 GOOGLE_GEMINI_BASE_URL），Hive 启动它时会自动带上；也可以先在终端运行一次 gemini 完成登录。",
              )}
            </p>
          )}
          {agentStep === 1 && local.enabled && (
            <Button
              variant="link"
              className="agent-runtime-link"
              onClick={() => openRuntimeSettings(chosen ? agentProvider : undefined)}
            >
              {chosen && agentProvider === "bee"
                ? t("Bee 的更多配置（思考档位、技能、提示词等）→")
                : chosen
                  ? hasRuntimeConfig(agentProvider)
                    ? t("升级或调整 {0} 的配置（接口地址、密钥、模型等）→", {
                        0: agentProviderLabel(agentProvider),
                      })
                    : t("升级 {0} →", { 0: agentProviderLabel(agentProvider) })
                  : t("升级 Agent 或调整它们的配置 →")}
            </Button>
          )}

          {agentStep === 2 && (
            <>
              <div>
                <AccessSelector
                  value={agentAccess}
                  onChange={chooseAgentAccess}
                  provider={agentProvider}
                  hostPlatform={local.hostPlatform}
                  labelledBy="agent-step-title"
                />
              </div>
              {agentProvider === "openclaw" && (
                <p className="openclaw-access-note">
                  {t(
                    "OpenClaw 的实际权限还需在其 Agent / Gateway 中设置；Hive 不会自动改写全局策略。",
                  )}
                </p>
              )}
              {agentProvider === "bee" && agentAccess === "workspace" && (
                <p className="openclaw-access-note">
                  {t(
                    "内置的 Bee 在工作区档只让 edit/write 改工作目录里的文件（越界的先问你），bash 命令不受目录限制；需要命令也隔离时请选择 Codex 或 Claude Code。",
                  )}
                </p>
              )}
              {agentProvider === "omp" && agentAccess === "workspace" && (
                <p className="openclaw-access-note">
                  {t(
                    "omp 不会把文件写入限制在当前目录内；需要目录隔离时请选择 OpenCode、Codex 或 Claude Code。",
                  )}
                </p>
              )}
            </>
          )}

          {agentStep === 3 &&
            (() => {
              // 复制命令这一整段：本机模式下折叠为"或复制命令"，否则直接展示
              const commandSection = (
                <>
                  {lanBlocked && (
                    <LanShareNote
                      message={t(
                        "局域网访问已关闭，别的电脑连不上，下面的命令只能在这台电脑上运行。",
                      )}
                      onOpen={lanBlocked.openSettings}
                    />
                  )}
                  <div className="command">
                    <div className="command-heading">
                      <span className="terminal-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <small>{t("终端")}</small>
                      <ShareAddressSelect className="command-share-address" />
                    </div>
                    <code>{selectedAgentCommand}</code>
                    <Button
                      variant="primary"
                      size="sm"
                      className="command-copy"
                      disabled={!meta}
                      onClick={() => void copyCommand()}
                    >
                      <Icon name={commandCopied ? "check" : "copy"} size={16} />
                      <span>{commandCopied ? t("已复制到剪贴板") : t("复制命令")}</span>
                    </Button>
                  </div>
                  {copyError && (
                    <p className="command-copy-error" role="alert">
                      {copyError}
                    </p>
                  )}
                  {meta?.agentCommand && !meta.agentCommand.startsWith("npx") && (
                    <p className="command-dev-note">
                      {t(
                        "开发模式命令：请在 superhive 仓库根目录的终端运行，使用的是当前仓库代码， 而非已发布的 npm 包。",
                      )}
                    </p>
                  )}
                  <ol className="agent-next-steps" aria-label={t("接入后的操作")}>
                    <li>
                      {t(
                        "在 {0} 所在电脑的终端运行这条命令，Agent 会加入所有房间并保持每个房间的独立上下文。",
                        { 0: agentProviderLabel(agentProvider) },
                      )}
                    </li>
                    <li>
                      {t("在消息中输入")}{" "}
                      <code>@{agentNameFor(username, agentProvider, takenAgentNames)}</code>{" "}
                      {t("即可让它响应；没被 @ 时它只会旁听。")}
                    </li>
                    <li>
                      {t("终端按")} <kbd>Ctrl + C</kbd>{" "}
                      {t("即可让它离线。只想加入单个房间可在命令后追加")}{" "}
                      <code>{t("--room 房间ID")}</code>
                      {t("。")}
                    </li>
                  </ol>
                </>
              );
              return local.enabled ? (
                <>
                  <LocalLaunch
                    local={local}
                    provider={agentProvider}
                    access={agentAccess}
                    defaultName={
                      rejoin?.name ?? agentNameFor(username, agentProvider, takenAgentNames)
                    }
                    rejoin={rejoin}
                    takenNames={takenAgentNames}
                    providerLabel={agentProviderLabel(agentProvider)}
                    {...(agentProvider === "bee" && beeModel ? { model: beeModel } : {})}
                    onLaunched={() => setAgentConnected(true)}
                  >
                    {rejoin ? null : commandSection}
                  </LocalLaunch>
                </>
              ) : (
                <>
                  {/* 房主找「在本机启动」找不到时：说清为什么，免得以为功能坏了 */}
                  {local.enabled === false && local.reason && (
                    <p className="local-launch-unavailable" role="note">
                      {t("不能在 Server 所在电脑上一键启动：{0}", { 0: local.reason })}
                    </p>
                  )}
                  {commandSection}
                </>
              );
            })()}
        </div>

        <footer className="agent-dialog-footer">
          {agentStep === 3 && (
            <div className="agent-dialog-links">
              <Disclosure
                className="connection-details"
                chevron={false}
                summary={t("查看连接信息")}
              >
                <dl>
                  <div>
                    <dt>{t("服务地址")}</dt>
                    <dd>
                      <code>{shareAddress.selected?.url ?? meta?.httpUrl ?? base}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Hive MCP</dt>
                    <dd>
                      <code>{meta?.mcpUrl ?? `${base}/mcp`}</code>
                    </dd>
                  </div>
                </dl>
              </Disclosure>
              <a className="agent-doc" href={`${base}/agent.md`} target="_blank" rel="noreferrer">
                {t("行为与安全规则")} <Icon name="external" size={15} />
              </a>
            </div>
          )}
          <div className="agent-dialog-nav dialog-actions">
            {agentStep > 1 && (
              <Button onClick={() => goToAgentStep((agentStep - 1) as AgentSetupStep)}>
                {t("上一步")}
              </Button>
            )}
            {agentStep < 3 ? (
              <Tooltip
                content={
                  agentStep === 1 && !chosen
                    ? t("先选一个 Agent")
                    : beeBlocked
                      ? t("先填好 Bee 的服务商、API key 和模型")
                      : undefined
                }
              >
                <Button
                  variant="primary"
                  disabled={(agentStep === 1 && !chosen) || beeBlocked}
                  onClick={() => goToAgentStep((agentStep + 1) as AgentSetupStep)}
                >
                  <span>{t("下一步")}</span>
                  <Icon name="arrow-right" size={16} />
                </Button>
              </Tooltip>
            ) : (
              agentConnected && (
                <Button variant="primary" onClick={closeAgentDialog}>
                  {t("完成")}
                </Button>
              )
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
