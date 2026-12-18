import type { MetaResponse, RemovedLocalAgent } from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { DocsLink } from "./docs-link";
import {
  agentSetupSteps,
  agentCommandFor,
  agentProviderLabel,
  agentAccessOptions,
  AgentSetupStep,
  type AgentAccessMode,
} from "./agent-setup";
import { AgentIdentityField } from "./agent-identity";
import { agentNameFor, agentNameProblem, type SelectableAgentProvider } from "./agent-name";
import { LocalLaunch, providerInfo, type LocalAgentsState } from "./local-agents";
import { ProviderChoices, providerSelectable } from "./agent-setup-providers";
import { apiKeyBillingNote } from "./agent-clis";
import { hasRuntimeConfig } from "./runtime-credentials";
import { LanShareNote } from "./host-settings";
import { useCallback, useState, type RefObject, type Dispatch, type SetStateAction } from "react";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { AccessSelector } from "./access-selector";
import { ShareAddressSelect, useShareAddress, withServerUrl } from "./share-address";
import { BeeCard, BeeCardShell } from "./bee-card";
import { Pressable } from "./pressable";
import { Disclosure } from "./disclosure";

/** 第 1 步选中的第三方 CLI 要先登录（或配好 key）的说明；不用的返回 undefined */
function cliLoginNote(provider: SelectableAgentProvider): string | undefined {
  switch (provider) {
    case "agy":
      return t(
        "agy 要先登录：在这台电脑的终端运行一次 agy，用 Google 账号登录。不想用 Google 账号的，可以在 ~/.gemini/.env 里配置 GEMINI_API_KEY（自建接口再加 GOOGLE_GEMINI_BASE_URL），Hive 会改用 API key。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "grok":
      return t(
        "Grok Build 要先登录：在这台电脑的终端运行一次 grok login。用 xAI API key 的，在启动 Hive 的环境里设好 XAI_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "qoder":
      return t(
        "Qoder 要先登录：在这台电脑的终端运行一次 qodercli login，用 qoder.com 账号登录；也可以在启动 Hive 的环境里设 QODER_PERSONAL_ACCESS_TOKEN。自带的模型 key（BYOK）也要先登录账号才能加。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "qodercn":
      return t(
        "Qoder 国内版要先登录：在这台电脑的终端运行一次 qoderclicn login，用 qoder.cn 账号登录；也可以在启动 Hive 的环境里设 QODERCN_PERSONAL_ACCESS_TOKEN。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "kimi":
      return t(
        "Kimi Code 要先登录：在这台电脑的终端运行一次 kimi login（国内账号加 --region mainland-cn）。不想登录的，在 ~/.kimi-code/config.toml 里配上自己的服务商和 API key（如智谱、DeepSeek）也能用。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "dsh":
      return t(
        "DeepSeek Harness 不用登录，要有模型的 API key：在终端运行一次 dsh web，在「模型」页填好 DeepSeek 的 key，或在启动 Hive 的环境里设 DEEPSEEK_API_KEY；别家服务商要写进 ~/.dsh/profiles/acp/cordis.patch.yml。Hive 拉起的 dsh 不上传会话日志、不发遥测。",
      );
    case "qwen":
      return t(
        "Qwen Code 要配好模型：在这台电脑的终端运行一次 qwen，输入 /auth 选一个服务商并填好 API key（阿里云百炼、ModelScope、OpenRouter 或任意 OpenAI 兼容接口都行，Qwen OAuth 的免费额度已停）；也可以在启动 Hive 的环境里设 OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL。没配好时它会在房间里说明原因，不会卡住。",
      );
    case "codebuddy":
      return t(
        "CodeBuddy 要先登录：在这台电脑的终端运行一次 codebuddy，输入 /login 登录 CodeBuddy 账号（国内版用微信，国际版用 Google 或 GitHub）；也可以在启动 Hive 的环境里设 CODEBUDDY_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "kiro":
      return t(
        "Kiro CLI 要先登录：在这台电脑的终端运行一次 kiro-cli login（Builder ID、Google 或 GitHub 都行）；也可以在启动 Hive 的环境里设 KIRO_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "picli":
      return t(
        "这里跑的是你自己装的 pi（终端里的 pi 命令），不是内置的 Bee：模型、key、设置、扩展、skills、AGENTS.md 都用你 ~/.pi 里的，Hive 不改。先在终端运行一次 pi，用 /login 登录或配好 API key、选好模型。Hive 每次启动它时临时挂上房间的工具，不往 ~/.pi 里写东西。",
      );
    case "gemini":
      return t(
        "Gemini CLI 用 ~/.gemini/.env 里的 GEMINI_API_KEY（自建接口再加 GOOGLE_GEMINI_BASE_URL），Hive 启动它时会自动带上；也可以先在终端运行一次 gemini 完成登录。",
      );
    default:
      return undefined;
  }
}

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
  copiedCommand,
  copyCommand,
  copyError,
  goToAgentStep,
  local,
  meta,
  openRuntimeSettings,
  roomId,
  setAgentConnected,
  setAgentProvider,
  setAgentProviderChosen,
  takenAgentNames,
  username,
  lanBlocked,
  rejoin,
}: {
  rejoin?: RemovedLocalAgent & { participantId: string; identity: string };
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
  copiedCommand: string | undefined;
  copyCommand: (command: string) => Promise<void>;
  copyError: string | undefined;
  goToAgentStep: (step: AgentSetupStep) => void;
  local: LocalAgentsState;
  meta: MetaResponse | undefined;
  /** returnFocus：回到接入弹窗时把焦点放回去的元素（CSS 选择器），不给就落在「关闭」上 */
  openRuntimeSettings: (
    provider: SelectableAgentProvider | undefined,
    returnFocus?: string,
  ) => void;
  roomId: string;
  setAgentConnected: Dispatch<SetStateAction<boolean>>;
  setAgentProvider: Dispatch<SetStateAction<SelectableAgentProvider>>;
  setAgentProviderChosen: Dispatch<SetStateAction<boolean>>;
  takenAgentNames: Set<string>;
  username: string;
  /** 桌面端关着局域网：命令里的地址是 127.0.0.1，只能在这台电脑上跑，提示去打开 */
  lanBlocked?: { openSettings: () => void } | undefined;
}) {
  const shareAddress = useShareAddress();
  // 名字和身份都留在向导里，往返权限步骤不会丢；换运行时后重新建议。
  const [customName, setCustomName] = useState<string>();
  const [identity, setIdentity] = useState(rejoin?.identity ?? "");
  const name = rejoin?.name ?? customName ?? agentNameFor(username, agentProvider, takenAgentNames);
  const nameProblem = agentNameProblem(name);
  const selectedAgentCommand = !meta
    ? t("加载中…")
    : (nameProblem ??
      withServerUrl(
        agentCommandFor(meta, agentProvider, username, agentAccess, takenAgentNames, {
          name: name.trim(),
          roomId,
          identity,
        }),
        meta.httpUrl,
        shareAddress.selected?.url,
      ));
  const commandCopied = copiedCommand === selectedAgentCommand;
  function changeIdentity(next: string) {
    setIdentity(next);
    setAgentConnected(false);
  }
  // 没装、装了跑不起来、版本太旧的不能选：之前选过、后来发现用不了（或重新接入时运行时已经卸了）也当没选，
  // 「下一步」不可用
  const chosen = agentProviderChosen && providerSelectable(local, agentProvider);
  // Claude Code 会按环境里的 API key 计费（不走订阅）：选中它时说一声
  const apiKeyEnv = providerInfo(local, agentProvider)?.apiKeyEnv;
  const billingNote = apiKeyEnv ? apiKeyBillingNote(apiKeyEnv) : undefined;
  // 内置的 Bee 不用装，但要先有服务商、key 和模型：在这台电脑上能就地配的，配齐了才能下一步
  const [beeReady, setBeeReady] = useState(false);
  const beeChosen = chosen && agentProvider === "bee";
  const beeBlocked = agentStep === 1 && beeChosen && local.enabled === true && !beeReady;
  // Bee 卡片里选的模型：只给这次接入的 Bee 用（空串表示跟着 Bee 的默认模型）
  const [beeModel, setBeeModel] = useState("");
  const chooseProvider = useCallback(
    (provider: SelectableAgentProvider) => {
      if (provider !== agentProvider) {
        setCustomName(undefined);
        setIdentity(rejoin?.identity ?? "");
      }
      setAgentProvider(provider);
      setAgentProviderChosen(true);
    },
    [agentProvider, rejoin, setAgentProvider, setAgentProviderChosen],
  );
  const chooseBee = useCallback(() => chooseProvider("bee"), [chooseProvider]);
  // 第 3 步「在本机启动」放进底栏，和前两步的「下一步」在同一个位置
  const [launchSlot, setLaunchSlot] = useState<HTMLElement | null>(null);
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
        {...(rejoin ? { "aria-describedby": "agent-dialog-description" } : {})}
      >
        <header className="agent-dialog-header">
          <div>
            <h2 id="agent-dialog-title">
              {rejoin ? t("重新接入 {0}", { 0: rejoin.name }) : t("把 Agent 接入 Hive")}
            </h2>
            {/* 普通接入不另写说明：下面的步骤条就是 */}
            {rejoin && (
              <p id="agent-dialog-description">
                {t("重新确认运行时、权限和工作目录，然后用原名字接入。")}
              </p>
            )}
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
            <div className="agent-step-title">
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
              {agentStep === 1 && <DocsLink to="agentSetup">{t("接入指南")}</DocsLink>}
              {agentStep === 2 && <DocsLink to="permissions">{t("权限说明")}</DocsLink>}
            </div>
            {agentStep === 2 && <p>{t("只在 Agent 所在的电脑上生效，Hive Server 只转发消息。")}</p>}
            {agentStep === 3 && (
              <p>
                {local.enabled ? agentProviderLabel(agentProvider) : <code>{name}</code>}
                {" · "}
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
              cliNote={
                chosen && (cliLoginNote(agentProvider) || billingNote) ? (
                  <>
                    {cliLoginNote(agentProvider) && (
                      <p className="agent-setup-hint">{cliLoginNote(agentProvider)}</p>
                    )}
                    {billingNote && <p className="agent-setup-hint warning">{billingNote}</p>}
                  </>
                ) : undefined
              }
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
                          "Bee 的服务商、API key 和模型配在运行 Agent 的那台电脑上：在那台电脑打开 Hive 网页的 设置 → Agent 运行时 → Bee 填好。",
                        )}
                      </p>
                    )}
                  </BeeCardShell>
                )
              }
            />
          )}

          {agentStep === 2 && (
            <>
              <AccessSelector
                className="agent-access-choices"
                value={agentAccess}
                onChange={chooseAgentAccess}
                provider={agentProvider}
                hostPlatform={local.hostPlatform}
                labelledBy="agent-step-title"
              />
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
              {agentProvider === "picli" && agentAccess === "workspace" && (
                <p className="openclaw-access-note">
                  {t(
                    "你自己装的 pi 在工作区档只让 edit/write 改工作目录里的文件（越界的先问你），bash 命令不受目录限制；你装的扩展和 MCP 工具照常能用。需要命令也隔离时请选择 Codex 或 Claude Code。",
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
                      disabled={!meta || !selectedAgentCommand || Boolean(nameProblem)}
                      onClick={() => void copyCommand(selectedAgentCommand)}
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
                      {t("在消息中输入")} <code>@{name.trim()}</code>{" "}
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
                    defaultName={name}
                    onNameChange={(next) => {
                      setCustomName(next);
                      setAgentConnected(false);
                    }}
                    identity={{
                      roomId,
                      ownerName: username,
                      value: identity,
                      onChange: changeIdentity,
                    }}
                    rejoin={rejoin}
                    takenNames={takenAgentNames}
                    providerLabel={agentProviderLabel(agentProvider)}
                    {...(agentProvider === "bee" && beeModel ? { model: beeModel } : {})}
                    onLaunched={() => {
                      setAgentConnected(true);
                      setCustomName(undefined);
                      setIdentity(rejoin?.identity ?? "");
                    }}
                    submitSlot={launchSlot}
                  >
                    {rejoin || !meta?.agentCommand ? null : commandSection}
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
                  <AgentIdentityField
                    value={identity}
                    onChange={changeIdentity}
                    hint={t("选填，仅本房间")}
                  />
                  {commandSection}
                </>
              );
            })()}
        </div>

        <footer className="agent-dialog-footer">
          {agentStep === 1 && local.enabled && (
            <div className="agent-dialog-links">
              <Button
                variant="ghost"
                size="sm"
                className="agent-runtime-link"
                onClick={() => openRuntimeSettings(chosen ? agentProvider : undefined)}
              >
                <Icon name="settings" size={15} />
                <span>
                  {chosen && agentProvider === "bee"
                    ? t("Bee 的更多配置")
                    : chosen
                      ? hasRuntimeConfig(agentProvider)
                        ? t("升级或调整 {0} 的配置", { 0: agentProviderLabel(agentProvider) })
                        : t("升级 {0}", { 0: agentProviderLabel(agentProvider) })
                      : t("升级 Agent 或调整配置")}
                </span>
              </Button>
            </div>
          )}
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
            ) : agentConnected ? (
              <Button variant="primary" onClick={closeAgentDialog}>
                {t("完成")}
              </Button>
            ) : (
              local.enabled && <span ref={setLaunchSlot} className="agent-launch-slot" />
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
