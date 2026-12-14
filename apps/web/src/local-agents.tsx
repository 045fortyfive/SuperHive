import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { localizeServerPayload, serverError } from "./server-text";
import type {
  AgentCodeVersion,
  AgentCliInfo,
  AgentCliJob,
  AgentCliTool,
  CreateLocalAgentRequest,
  Incident,
  IncidentActionRequest,
  IncidentSettings,
  IncidentsResponse,
  LocalPlugin,
  PluginMcpProvider,
  KeepAwakeSettings,
  KeepAwakeState,
  NetworkProxySettings,
  NetworkProxyState,
  PublicUrlState,
  TelemetryStatus,
  AgentTunnel,
  AgentTunnelListResponse,
  AgentTunnelResponse,
  CreateAgentTunnelRequest,
  UpdateAgentTunnelRequest,
  CreateRemoteJoinRequest,
  RemoteJoin,
  RemoteJoinListResponse,
  RemoteJoinRemoveResponse,
  RemoteJoinResponse,
  LocalAgent,
  RemovedLocalAgent,
  LocalAgentsResponse,
  LocalAgentMcpResponse,
  LocalAgentModelsResponse,
  LocalAgentProvider,
  RemoteAgentState,
  UpdateRemoteAgentSettingsRequest,
  ClaudeCacheTtl,
  ClaudeCompactWindow,
  LocalDirectoryListing,
  LocalProviderInfo,
  LocalSessionResponse,
  RoomClearOptions,
  RoomDeletePreview,
  RoomDeleteResponse,
  RoomPrunePreview,
  RoomPruneResult,
  RoomRetention,
  RoomRetentionScope,
  RoomStorage,
  DataUsage,
  RuleProposal,
  RuleProposalDecisionRequest,
  RuntimeCredentialField,
  RuntimeCredentialProvider,
  RuntimeConfig,
  RuntimeCredentials,
  McpCatalog,
  RuntimeInstallPlan,
  RuntimeInstallRequest,
  RuntimeInstallResult,
  SkillInstallPreview,
  SkillInstallResult,
  SkillSearchResponse,
  RuntimeMcpServerInput,
  RuntimeMcpStatus,
  RuntimeOverview,
  VerifyRuntimeMcpResult,
  RuntimeSkills,
  UpdateIncidentSettingsRequest,
  UpdateRuntimeCredentialsRequest,
  CreateRuntimeProfileRequest,
  RuntimeProfiles,
  SwitchRuntimeProfileRequest,
  UpdateRuntimeProfileRequest,
  WorktreeDiscardPreview,
  WorktreeStatus,
  AgentAvatar,
} from "@superhive/protocol";
import { localized, t } from "./i18n";
import { McpChecklist } from "./agent-settings-dialog";
import { agentBatchNames } from "./agent-name";
import { Stepper } from "./stepper";
import { Button } from "./button";
import { ControlRow } from "./control-row";
import { Input } from "./input";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import { Disclosure } from "./disclosure";
import { keepFlagsWhole } from "./agent-clis";

/**
 * 管理 Hive Server 所在电脑（本机 Agent、目录、保持在线…）：
 * - 页面就开在这台电脑上（local）：服务端下发进程房主凭证（X-Hive-Owner），全部可用；
 * - 房主凭房主凭据（房主密码、接入令牌、本机扫码、飞书卡片）在其他设备上登录（device）：凭设备令牌
 *   （Authorization）使用，和本机一样能启动、停止、改设置，不用申请或批准；只有会在 Server 所在电脑屏幕上
 *   弹窗口的（开终端、在访达中显示）限本机。
 * 其他访问者看到的仍是"复制命令"。
 */

type AgentAction = "start" | "stop" | "restart";

/** 带 Agent 进别人房间的请求（字段与 remote-join-win 约定的 POST /api/local/remote-joins 一致） */
export type RemoteJoinRequest = {
  server: string;
  roomId?: string;
  name: string;
  token: string;
  /** 沿用这个本机 Agent 的运行时、模型、工作目录和权限档 */
  agentId?: string;
  /** 不沿用本机 Agent 时必填 */
  runtime?: string;
  /** 默认只读；workspace / full 时必须给 cwd */
  access?: "read-only" | "workspace" | "full";
  cwd?: string;
  model?: string;
};

export type LocalAgentsState = {
  worktrees(roomId: string): Promise<{
    worktrees: WorktreeStatus[];
    autoCleanup: boolean;
    cleanupBatch?: { id: string; count: number } | null;
  }>;
  cleanupWorktrees(
    roomId: string,
    input: { items: Array<{ id: string; headCommit: string }>; deleteBranch: boolean },
  ): Promise<{
    results: Array<{
      id: string;
      removed: boolean;
      branchDeleted?: boolean;
      branchError?: string;
      error?: string;
    }>;
  }>;
  configureWorktreeCleanup(roomId: string, autoCleanup: boolean): Promise<void>;
  cleanWorktreeBatch(roomId: string, batchId: string): Promise<void>;
  /** 被换了分支的任务目录：restore=切回登记分支，adopt=按当前分支重新登记 */
  repairWorktree(roomId: string, id: string, action: "restore" | "adopt"): Promise<void>;
  /** 尚未合入的任务线丢弃前要确认的提交 */
  worktreeDiscardPreview(roomId: string, id: string): Promise<WorktreeDiscardPreview>;
  /** 丢弃并删除尚未合入的任务线；headCommit 是确认时看到的分支提交，变了 Server 会拒绝 */
  discardWorktree(
    roomId: string,
    id: string,
    headCommit: string,
  ): Promise<{ branchDeleted: boolean; branchError?: string; discarded: string[] }>;
  /** undefined：还在确认；false：不是本机或房主设备，或服务端已关闭 */
  enabled: boolean | undefined;
  reason?: string | undefined;
  /** local：页面开在 Server 所在电脑上；device：房主登录的其他设备 */
  mode: "local" | "device" | undefined;
  /** Server 所在电脑的名字 */
  hostLabel: string | undefined;
  /** Server 所在电脑（本机 Agent 跑在这里）的平台，process.platform 的值；旧版 Server 不给 */
  hostPlatform: string | undefined;
  /** 房主设备模式下这台设备的 ID */
  deviceId: string | undefined;
  /** 能不能启动 Agent、改设置：本机和房主凭据登录的设备都可以，确认过身份就是 true */
  canManage: boolean;
  /**
   * 不用本机 Agent 的房主操作（消息保留、手动清理、数据占用）能不能用：确认过是房主就行，
   * 本机 Agent 关着（--no-local-agents）时也可以——自动删照样在跑，改成永久的入口不能跟着没了
   */
  ownerAccess: boolean;
  revokeAllOwnerDevices(): Promise<number>;
  /** 房主密码设了没有 */
  ownerPasswordStatus(): Promise<OwnerPasswordStatus>;
  /** 设置或修改房主密码；设备上改已有的密码要带当前密码。返回退出了几台用旧密码登录的设备 */
  setOwnerPassword(password: string, current?: string): Promise<number>;
  /** 去掉房主密码；设备上要带当前密码 */
  clearOwnerPassword(current?: string): Promise<number>;
  /** 本机：装了哪些 Agent CLI、版本、来源和升级命令；refresh 时重新探测 */
  agentClis(
    refresh?: boolean,
  ): Promise<{ tools: AgentCliWithAgents[]; job: AgentCliJob | null; jobs?: AgentCliJob[] }>;
  /** 本机：执行页面确认过的升级命令（服务端重新算一遍，对不上不执行） */
  upgradeAgentCli(tool: AgentCliTool, command: string): Promise<AgentCliJob>;
  /** 本机：执行页面确认过的全局安装命令 */
  installAgentCli(tool: AgentCliTool, command: string): Promise<AgentCliJob>;
  /** 本机：正在跑（或最近一次）的安装、升级任务 */
  /** 各 CLI 还没结束（或最近一次）的任务 */
  agentCliCurrent(): Promise<AgentCliJob[]>;
  agentCliJob(id: string): Promise<AgentCliJob>;
  providers: LocalProviderInfo[] | undefined;
  agents: LocalAgent[];
  /** 本机 Agent 列表至少拿到过一次：之前不知道哪些 Agent 归这台 Server 管 */
  agentsLoaded: boolean;
  /** 重新拉一次本机 Agent 列表（接入面板打开时另有定时刷新） */
  refreshAgents(): Promise<void>;
  /** 代码更新后在空闲时自动重启落后的本机 Agent；旧版 Server 不返回时为 undefined */
  autoUpdate: boolean | undefined;
  setAutoUpdate(enabled: boolean): Promise<void>;
  /** 本机 Agent 用的这份代码当前的版本 */
  currentVersion: AgentCodeVersion | undefined;
  create(request: CreateLocalAgentRequest): Promise<LocalAgent>;
  /**
   * 把本机 Agent 带进别人的房间：Server 在后台跑 `hive join`，清单在设置 →「这台电脑」里。
   * 接口由 remote-join-win 提供；旧版 Server 没有时抛 404 的 LocalApiError。
   */
  joinRemote(request: RemoteJoinRequest): Promise<{ id: string; status: string }>;
  /** 接入面板没开时也要知道装了哪些运行时（「带 Agent 加入」里选） */
  refreshProviders(): Promise<void>;
  removedAgents?: RemovedLocalAgent[];
  hideMember(id: string): Promise<void>;
  /** restart 默认等它手上的任务做完再重启；now 立即重启（会中断正在做的任务，调用方先让人确认） */
  act(id: string, action: AgentAction, options?: { now?: boolean }): Promise<void>;
  /**
   * 给本机 Agent 在这个房间换新会话：丢掉它当前的会话，下一轮带完整上下文从新会话开始，聊天记录不动。
   * 返回 true 表示已安排（它手上有任务，做完再换）；它不在线、还是不认这条消息的旧版程序、没回应时抛错
   */
  newSession(id: string, roomId: string): Promise<boolean>;
  /**
   * 在 Server 所在电脑上开终端，接着 Agent 在这个房间的同一个会话（只限本机）；
   * 返回执行的命令。还没有会话、正在执行或在别的设备上时抛错，错误里带 command 时可以复制手动运行。
   */
  openTerminal(id: string, roomId: string, force?: boolean): Promise<string>;
  /** 接着这个会话要运行的命令（在别的设备上复制到 Server 所在电脑运行）；没有会话时为 undefined */
  sessionCommand(id: string, roomId: string): Promise<string | undefined>;
  /** 在这台电脑的访达 / 资源管理器里选中工作区里的文件（只限本机） */
  revealWorkspaceFile(roomId: string, source: string, path: string): Promise<void>;
  /** 产物 / 聊天附件：按原文件名放一份副本，用本机应用打开或在访达里选中（只限本机） */
  openAttachment(roomId: string, attachmentId: string, mode: "open" | "reveal"): Promise<void>;
  remove(id: string): Promise<void>;
  logs(id: string): Promise<string[]>;
  /** 列目录；drives 是 Windows 的「此电脑」（列出所有盘，盘符根目录往上一级） */
  directories(path?: string, options?: { drives?: boolean }): Promise<LocalDirectoryListing>;
  /** 清空房间的消息和调用记录，默认同时归档白板；只有本机房主可用 */
  clearRoom(roomId: string, username: string, options?: RoomClearOptions): Promise<void>;
  /** 彻底删除前看一眼会删多少、什么会转走；只有房主（本机或房主设备）可用，不用先归档，默认房间不能删 */
  roomDeletePreview(roomId: string): Promise<RoomDeletePreview>;
  /** 彻底删除已归档的房间，confirmName 是人输入的房间名；不可恢复 */
  deleteRoom(
    roomId: string,
    username: string,
    confirmName: string,
  ): Promise<RoomDeleteResponse["deleted"]>;
  /** 房间占多大、按什么保留（房间设置里的「消息保留」）；只有房主可用 */
  roomStorage(roomId: string): Promise<RoomStorage>;
  /** 改消息保留；null 回到默认。改短了 Server 会马上按新设置删一次 */
  setRoomRetention(roomId: string, retention: RoomRetention | null): Promise<RoomStorage>;
  /** 删除 days 天前的消息之前：会删多少 */
  roomPrunePreview(
    roomId: string,
    input: { days: number; scope: RoomRetentionScope },
  ): Promise<RoomPrunePreview>;
  /** 删除 days 天前的消息；before 是预览时算的截止时间（之后过了一会儿也只删预览里说的） */
  pruneRoom(
    roomId: string,
    input: { username: string; days: number; scope: RoomRetentionScope; before?: string },
  ): Promise<RoomPruneResult>;
  /** 数据目录里数据库、附件、日志各多大 */
  dataUsage(): Promise<DataUsage>;
  /** 老库手动整理（期间 Hive 暂停响应几秒），返回整理后的用量 */
  compactDatabase(): Promise<DataUsage>;
  /** Agent 会加载的本机 MCP；measure 时逐个连上估算开局 token */
  mcpServers(id: string, measure?: boolean): Promise<LocalAgentMcpResponse>;
  /** 接入前预览：provider 在该目录下会加载的本机 MCP */
  mcpCandidates(
    provider: LocalAgentProvider,
    cwd: string | undefined,
    measure?: boolean,
  ): Promise<LocalAgentMcpResponse>;
  updateSettings(
    id: string,
    settings: {
      mcpDisabled?: string[];
      autoSteer?: boolean;
      model?: string | null;
      effort?: string | null;
      compactWindow?: ClaudeCompactWindow | null;
      cacheTtl?: ClaudeCacheTtl | null;
      access?: LocalAgent["access"];
      cwd?: string;
      avatar?: AgentAvatar | null;
    },
  ): Promise<LocalAgent>;
  /** 改名：它手上有任务时 Server 拒绝；改好后用新名字重启 */
  rename(id: string, name: string): Promise<LocalAgent>;
  /** 这个 Agent 的运行时能用的模型；refresh 时让 Server 重新拉 */
  models(id: string, refresh?: boolean): Promise<LocalAgentModelsResponse>;
  /** 房主自己用 hive join 接进来的 Agent：网页上设的模型、思考强度，它在不在线、Bridge 认不认 */
  remoteAgent(roomId: string, name: string): Promise<RemoteAgentState>;
  /** 改它的模型、思考强度：Server 存下、推给它的 Bridge，下一轮起生效 */
  updateRemoteAgent(
    roomId: string,
    name: string,
    patch: UpdateRemoteAgentSettingsRequest,
  ): Promise<RemoteAgentState>;
  /** 它那台电脑上能用的模型（Server 转问它的 Bridge）；refresh 时不用 Bridge 的缓存 */
  remoteAgentModels(
    roomId: string,
    name: string,
    refresh?: boolean,
  ): Promise<LocalAgentModelsResponse>;
  /** 熄屏后保持在线：这台电脑的设置与实际状态（不是本机房主时为 undefined） */
  keepAwake: KeepAwakeState | undefined;
  updateKeepAwake(patch: Partial<KeepAwakeSettings>): Promise<void>;
  /** 网络代理：本机 Agent 子进程走不走代理（设置 → 这台电脑） */
  networkProxy(): Promise<NetworkProxyState>;
  updateNetworkProxy(patch: Partial<NetworkProxySettings>): Promise<NetworkProxyState>;
  /**
   * 对外访问地址（设置 → 设备）：只有本机房主取得到，其它情况（设备上、老版本 Server）是 undefined。
   * 改了马上生效，不用重启
   */
  publicUrl: PublicUrlState | undefined;
  /** 空字符串是清掉；地址不对、启动参数或桌面端设的改不了时 reject */
  updatePublicUrl(url: string): Promise<PublicUrlState>;
  /** 匿名使用统计（设置 → 这台电脑）：状态；改开关、重置安装 ID、标记首次告知只限本机 */
  telemetry(): Promise<TelemetryStatus>;
  updateTelemetry(enabled: boolean): Promise<TelemetryStatus>;
  resetTelemetryId(): Promise<TelemetryStatus>;
  telemetryNoticeShown(): Promise<TelemetryStatus>;
  /** 下一次要发送的请求体（原始 JSON）；没在记录时为 null */
  telemetryPreview(): Promise<unknown>;
  /** 带到别人房间的 Agent（设置 → 这台电脑 → 带到别处的 Agent）；旧版 Server 没有这个接口时抛 404 */
  remoteJoins(): Promise<RemoteJoin[]>;
  createRemoteJoin(body: CreateRemoteJoinRequest): Promise<RemoteJoin>;
  remoteJoinAction(id: string, action: "stop" | "start"): Promise<RemoteJoin>;
  /** 从清单里删掉；leave 时先请对方 Server 把它移出房间 */
  removeRemoteJoin(id: string, leave: boolean): Promise<RemoteJoinRemoveResponse>;
  /** 接入的远端 Agent（设置 → 这台电脑 → 接入远端 Agent）；Server 没开这个功能（沙箱、旧版）时抛 404 */
  agentTunnels(): Promise<AgentTunnel[]>;
  /** 贴接入串接入：等远端配对完才返回（最多约 20 秒） */
  createAgentTunnel(body: CreateAgentTunnelRequest): Promise<AgentTunnel>;
  /** 换房间；enabled false 断开、true 重新连 */
  updateAgentTunnel(id: string, patch: UpdateAgentTunnelRequest): Promise<AgentTunnel>;
  /** 解除配对并删掉 */
  removeAgentTunnel(id: string): Promise<void>;
  /** 本机：插件列表、批准、撤销、MCP 确认（设置 → 插件）；旧版 Server 没有时抛 404 */
  plugins(): Promise<{ dir: string; mcpProviders: PluginMcpProvider[]; plugins: LocalPlugin[] }>;
  grantPlugin(id: string): Promise<LocalPlugin>;
  revokePlugin(id: string): Promise<void>;
  setPluginMcp(id: string, name: string, providers: PluginMcpProvider[]): Promise<LocalPlugin>;
  /** 本机：故障单、经验库、规则提议与派修设置 */
  incidents(): Promise<IncidentsResponse>;
  updateIncidentSettings(patch: UpdateIncidentSettingsRequest): Promise<IncidentSettings>;
  incidentAction(id: string, action: IncidentActionRequest["action"]): Promise<Incident>;
  decideRuleProposal(
    id: string,
    decision: RuleProposalDecisionRequest["decision"],
  ): Promise<RuleProposal>;
  /** 房主在其他设备上的登录 */
  ownerDevices(): Promise<OwnerDevice[]>;
  revokeOwnerDevice(id: string): Promise<void>;
  /** origin：链接用哪个网页地址；不传用当前页面的（开在 localhost 上时 Server 换成它公布的地址） */
  pairOwnerDevice(origin?: string): Promise<{ url: string; expiresAt: string; qrDataUrl: string }>;
  ownerToken(): Promise<string>;
  /** 本机：运行时全局配置里的接口地址和密钥（打码），以及用这个运行时的本机 Agent */
  runtimeCredentials(): Promise<RuntimeCredentialsWithAgents[]>;
  /** 本机：确认后取完整值 */
  revealRuntimeCredential(
    provider: RuntimeCredentialProvider,
    field: RuntimeCredentialField,
  ): Promise<string | null>;
  updateRuntimeCredentials(
    provider: RuntimeCredentialProvider,
    input: UpdateRuntimeCredentialsRequest,
  ): Promise<RuntimeCredentialsWithAgents>;
  /** 本机：Agent CLI 的配置面板（附加项、行为、MCP、提示词、原始文件） */
  runtimeConfig(provider: RuntimeCredentialProvider): Promise<RuntimeConfigResult>;
  /** 本机：这个运行时按全局配置能选的模型（「接入」里的模型下拉）；refresh 让 Server 重新拉 */
  runtimeModels(
    provider: RuntimeCredentialProvider,
    refresh?: boolean,
  ): Promise<LocalAgentModelsResponse>;
  updateRuntimeFields(
    provider: RuntimeCredentialProvider,
    values: Record<string, string | boolean | null>,
  ): Promise<RuntimeConfigResult>;
  putRuntimeMcp(
    provider: RuntimeCredentialProvider,
    name: string,
    server: RuntimeMcpServerInput,
    previousName?: string,
  ): Promise<RuntimeConfigResult>;
  deleteRuntimeMcp(provider: RuntimeCredentialProvider, name: string): Promise<RuntimeConfigResult>;
  toggleRuntimeMcp(
    provider: RuntimeCredentialProvider,
    name: string,
    enabled: boolean,
  ): Promise<RuntimeConfigResult>;
  /** 「检查连接」：按运行时自己的连接代码把它的 MCP 逐个连一遍（目前只有 Bee；stdio 会真的启动，人点了才调） */
  checkRuntimeMcp(provider: RuntimeCredentialProvider): Promise<RuntimeMcpStatus>;
  /** 整份原文（原始配置里有密钥，确认后才调） */
  readRuntimeFile(
    provider: RuntimeCredentialProvider,
    file: string,
  ): Promise<{ content: string; hash: string | null; exists: boolean }>;
  writeRuntimeFile(
    provider: RuntimeCredentialProvider,
    file: string,
    content: string,
    baseHash: string | null,
  ): Promise<RuntimeConfigResult & { hash: string | null }>;
  /** 本机：运行时的多套供应商与官方订阅 */
  runtimeProfiles(provider: RuntimeCredentialProvider): Promise<RuntimeProfilesResult>;
  createRuntimeProfile(
    provider: RuntimeCredentialProvider,
    input: CreateRuntimeProfileRequest,
  ): Promise<RuntimeProfilesResult>;
  updateRuntimeProfile(
    provider: RuntimeCredentialProvider,
    id: string,
    input: UpdateRuntimeProfileRequest,
  ): Promise<RuntimeProfilesResult>;
  deleteRuntimeProfile(
    provider: RuntimeCredentialProvider,
    id: string,
  ): Promise<RuntimeProfilesResult>;
  switchRuntimeProfile(
    provider: RuntimeCredentialProvider,
    target: SwitchRuntimeProfileRequest,
  ): Promise<RuntimeProfilesResult>;
  importCcSwitchProviders(
    provider: RuntimeCredentialProvider,
    ids: string[],
  ): Promise<RuntimeProfilesResult>;
  /** 在这台电脑上开终端运行登录命令 */
  openRuntimeLogin(provider: RuntimeCredentialProvider): Promise<void>;
  /** 本机：各 CLI 的全局 skills */
  runtimeSkills(provider: RuntimeCredentialProvider): Promise<RuntimeSkillsResult>;
  readRuntimeSkill(
    provider: RuntimeCredentialProvider,
    id: string,
  ): Promise<{ content: string; path: string }>;
  toggleRuntimeSkill(
    provider: RuntimeCredentialProvider,
    id: string,
    enabled: boolean,
  ): Promise<RuntimeSkillsResult>;
  deleteRuntimeSkill(
    provider: RuntimeCredentialProvider,
    id: string,
  ): Promise<RuntimeSkillsResult & { backup: string }>;
  /** 跨运行时总览：同一个 MCP / skill 在哪些 CLI 里有 */
  runtimeOverview(): Promise<RuntimeOverview>;
  syncRuntimeSkill(
    provider: RuntimeCredentialProvider,
    id: string,
    targets: RuntimeCredentialProvider[],
  ): Promise<RuntimeOverview>;
  syncRuntimeMcp(
    provider: RuntimeCredentialProvider,
    name: string,
    targets: RuntimeCredentialProvider[],
  ): Promise<RuntimeOverview>;
  /** 统一管理里新增 MCP，一次写进多个 CLI */
  addRuntimeMcp(
    name: string,
    server: RuntimeMcpServerInput,
    targets: RuntimeCredentialProvider[],
  ): Promise<RuntimeOverview>;
  /** MCP 快速安装：精选清单、预览冻结的计划、按计划写（参数里的密钥只在请求里） */
  runtimeInstallCatalog(): Promise<McpCatalog>;
  previewRuntimeInstall(request: RuntimeInstallRequest): Promise<RuntimeInstallPlan>;
  applyRuntimeInstall(
    request: RuntimeInstallRequest & { planId: string },
  ): Promise<RuntimeInstallResult>;
  /**
   * 测一个已写进 CLI 配置的 MCP 能不能用（stdio 会真的运行那条命令，调用前要人同意）；
   * 要在浏览器里登录的，signIn 里是各 CLI 自己的登录状态
   */
  verifyRuntimeMcp(
    name: string,
    provider?: RuntimeCredentialProvider,
  ): Promise<VerifyRuntimeMcpResult>;
  /** 要在浏览器里登录的远程 MCP：在这台电脑上开终端运行这个 CLI 的登录命令（命令由 Server 拼） */
  openMcpSignIn(name: string, provider: RuntimeCredentialProvider): Promise<void>;
  /** 从网上装 skill：skills.sh 搜索、下载到 Server 内存里预览、按预览的那一份装进勾选的 CLI */
  searchSkillMarket(query: string): Promise<SkillSearchResponse>;
  previewSkillInstall(source: string, skillId: string): Promise<SkillInstallPreview>;
  applySkillInstall(
    planId: string,
    targets: RuntimeCredentialProvider[],
  ): Promise<SkillInstallResult>;
};

export type RuntimeSkillsResult = {
  skills: RuntimeSkills;
  agents: RuntimeCredentialsWithAgents["agents"];
};

export type RuntimeCredentialsWithAgents = RuntimeCredentials & {
  agents: Array<{ id: string; name: string; status: LocalAgent["status"] }>;
};

/** 模型列表接口的响应补齐：旧版 Server 不报思考强度，当作不支持 */
function modelsResponse(data: Partial<LocalAgentModelsResponse>): LocalAgentModelsResponse {
  return {
    ...data,
    source: data.source === "runtime" ? "runtime" : "preset",
    models: Array.isArray(data.models) ? data.models : [],
    efforts: Array.isArray(data.efforts) ? data.efforts : [],
  };
}

export type RuntimeConfigResult = {
  config: RuntimeConfig;
  agents: RuntimeCredentialsWithAgents["agents"];
};

export type RuntimeProfilesResult = RuntimeConfigResult & {
  profiles: RuntimeProfiles;
  /** 切换前自动存下的原配置的名字 */
  saved?: string;
  /** 从 cc-switch 导入了几套 */
  imported?: number;
};

export type AgentCliWithAgents = AgentCliInfo & {
  agents: Array<{ id: string; name: string; status: LocalAgent["status"] }>;
};

export type OwnerPasswordStatus = { set: boolean; updatedAt?: string };

export type OwnerDevice = {
  id: string;
  name: string;
  source: "pair" | "im" | "password" | "token";
  createdAt: string;
  lastSeenAt: string;
};

/** 接口返回的错误：带上服务端的错误码和正文，便于按码处理（例如设备会话失效） */
export class LocalApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** 保持在线状态的刷新间隔（侧栏小月亮用） */
const KEEP_AWAKE_POLL_MS = 30_000;

const POLL_MS = 2_000;
/** 「接入 Agent」面板没打开时本机 Agent 列表的刷新间隔 */
const BACKGROUND_POLL_MS = 15_000;

async function readError(response: Response): Promise<LocalApiError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // 非 JSON 响应
  }
  const message = serverError(body) ?? t("请求失败（{0}）", { 0: response.status });
  return new LocalApiError(
    message,
    response.status,
    typeof body.code === "string" ? body.code : undefined,
    body,
  );
}

/**
 * active 为 true（接入面板打开）时每 2 秒刷新状态；关闭后保留最后一次结果。
 * authToken 是这个页面的登录凭证：房主设备的令牌（hod_）用来在其他设备上管理 Server 所在电脑。
 */
export function useLocalAgents(
  base: string,
  active: boolean,
  authToken?: string,
): LocalAgentsState {
  const [session, setSession] = useState<LocalSessionResponse | undefined>();
  const [providers, setProviders] = useState<LocalProviderInfo[] | undefined>();
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [removedAgents, setRemovedAgents] = useState<RemovedLocalAgent[]>([]);
  const tokenRef = useRef<string | undefined>(undefined);
  const deviceToken = authToken?.startsWith("hod_") ? authToken : undefined;
  const deviceRef = useRef(deviceToken);
  deviceRef.current = deviceToken;

  const loadSession = useCallback(async () => {
    try {
      const response = await fetch(`${base}/api/local/session`, {
        ...(deviceToken ? { headers: { Authorization: `Bearer ${deviceToken}` } } : {}),
      });
      const value = response.ok
        ? localizeServerPayload((await response.json()) as LocalSessionResponse)
        : null;
      const resolved = value ?? { enabled: false as const, reason: t("无法确认是否在本机") };
      tokenRef.current = resolved.enabled
        ? resolved.mode !== "device"
          ? resolved.ownerToken
          : undefined
        : resolved.owner?.ownerToken;
      setSession(resolved);
    } catch {
      setSession({ enabled: false, reason: t("无法连接 Hive Server") });
    }
  }, [base, deviceToken]);
  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  // 旧版 Server 不返回 mode：那时只有本机这一种
  const mode = session?.enabled ? (session.mode ?? "local") : undefined;
  // 带哪种凭证：本机 Agent 关着时按房主身份（owner）走，只用于不需要本机 Agent 的房主操作
  const credentialMode = mode ?? (session && !session.enabled ? session.owner?.mode : undefined);
  const request = useCallback(
    async (path: string, init: RequestInit = {}, extra: Record<string, string> = {}) => {
      const response = await fetch(`${base}${path}`, {
        ...init,
        headers: {
          ...(credentialMode === "device" && deviceRef.current
            ? { Authorization: `Bearer ${deviceRef.current}` }
            : { "X-Hive-Owner": tokenRef.current ?? "" }),
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...extra,
        },
      });
      if (!response.ok) {
        const error = await readError(response);
        // 设备被退出或会话过期：本机功能整体收起，停掉轮询
        if (error.code === "DEVICE_SESSION_INVALID") {
          setSession({ enabled: false, reason: error.message });
        }
        throw error;
      }
      return response;
    },
    [base, credentialMode],
  );

  const worktrees = useCallback(
    async (roomId: string) => {
      const response = await request(`/api/local/worktrees/${encodeURIComponent(roomId)}`);
      return response.json();
    },
    [request],
  );
  const cleanupWorktrees = useCallback(
    async (
      roomId: string,
      input: { items: Array<{ id: string; headCommit: string }>; deleteBranch: boolean },
    ) => {
      const response = await request(`/api/local/worktrees/${encodeURIComponent(roomId)}/cleanup`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      return response.json();
    },
    [request],
  );
  const configureWorktreeCleanup = useCallback(
    async (roomId: string, autoCleanup: boolean) => {
      await request(`/api/local/worktrees/${encodeURIComponent(roomId)}/settings`, {
        method: "PUT",
        body: JSON.stringify({ autoCleanup }),
      });
    },
    [request],
  );
  const cleanWorktreeBatch = useCallback(
    async (roomId: string, batchId: string) => {
      await request(
        `/api/local/worktrees/${encodeURIComponent(roomId)}/batches/${encodeURIComponent(batchId)}`,
        { method: "POST" },
      );
    },
    [request],
  );

  const repairWorktree = useCallback(
    async (roomId: string, id: string, action: "restore" | "adopt") => {
      await request(
        `/api/local/worktrees/${encodeURIComponent(roomId)}/items/${encodeURIComponent(id)}/repair`,
        { method: "POST", body: JSON.stringify({ action }) },
      );
    },
    [request],
  );

  const worktreeDiscardPreview = useCallback(
    async (roomId: string, id: string) => {
      const response = await request(
        `/api/local/worktrees/${encodeURIComponent(roomId)}/items/${encodeURIComponent(id)}/discard`,
      );
      return response.json();
    },
    [request],
  );
  const discardWorktree = useCallback(
    async (roomId: string, id: string, headCommit: string) => {
      const response = await request(
        `/api/local/worktrees/${encodeURIComponent(roomId)}/items/${encodeURIComponent(id)}/discard`,
        { method: "POST", body: JSON.stringify({ headCommit }) },
      );
      return response.json();
    },
    [request],
  );

  const [autoUpdate, setAutoUpdateState] = useState<boolean | undefined>();
  const [currentVersion, setCurrentVersion] = useState<AgentCodeVersion | undefined>();
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const refreshAgents = useCallback(async () => {
    const response = await request("/api/local/agents");
    const body = (await response.json()) as LocalAgentsResponse;
    setAgents(body.agents);
    setAgentsLoaded(true);
    setRemovedAgents(body.removedAgents ?? []);
    setAutoUpdateState(body.autoUpdate);
    setCurrentVersion(body.currentVersion);
  }, [request]);
  const setAutoUpdate = useCallback(
    async (next: boolean) => {
      const response = await request("/api/local/agents/auto-update", {
        method: "PUT",
        body: JSON.stringify({ enabled: next }),
      });
      setAutoUpdateState(((await response.json()) as { autoUpdate: boolean }).autoUpdate);
    },
    [request],
  );

  const enabled = session?.enabled;
  useEffect(() => {
    if (!enabled) return;
    void refreshAgents().catch(() => undefined);
    // 面板没打开时也要慢速刷新：成员列表的设置齿轮、模型标签都靠这份列表，
    // 首次拉取正好碰上 Server 换代失败时，不刷新就一直是空的，齿轮全部消失
    if (!active) {
      const timer = window.setInterval(
        () => void refreshAgents().catch(() => undefined),
        BACKGROUND_POLL_MS,
      );
      return () => window.clearInterval(timer);
    }
    void request("/api/local/providers")
      .then((response) => response.json() as Promise<{ providers: LocalProviderInfo[] }>)
      .then((value) => setProviders(value.providers))
      .catch(() => undefined);
    const timer = window.setInterval(() => void refreshAgents().catch(() => undefined), POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, enabled, refreshAgents, request]);

  const refreshProviders = useCallback(async () => {
    const response = await request("/api/local/providers");
    setProviders(((await response.json()) as { providers: LocalProviderInfo[] }).providers);
  }, [request]);

  const create = useCallback(
    async (input: CreateLocalAgentRequest) => {
      const response = await request("/api/local/agents", {
        method: "POST",
        body: JSON.stringify(input),
      });
      const { agent } = (await response.json()) as { agent: LocalAgent };
      setAgents((current) => [...current.filter((item) => item.id !== agent.id), agent]);
      setRemovedAgents((current) =>
        current.filter((item) => item.name.toLocaleLowerCase() !== agent.name.toLocaleLowerCase()),
      );
      return agent;
    },
    [request],
  );

  const joinRemote = useCallback(
    async (input: RemoteJoinRequest) => {
      const response = await request("/api/local/remote-joins", {
        method: "POST",
        body: JSON.stringify(input),
      });
      const { join } = (await response.json()) as { join: { id: string; status: string } };
      return join;
    },
    [request],
  );

  const act = useCallback(
    async (id: string, action: AgentAction, options: { now?: boolean } = {}) => {
      const response = await request(`/api/local/agents/${id}/${action}`, {
        method: "POST",
        ...(action === "restart"
          ? { body: JSON.stringify({ when: options.now ? "now" : "idle" }) }
          : {}),
      });
      const { agent } = (await response.json()) as { agent: LocalAgent };
      setAgents((current) => current.map((item) => (item.id === id ? agent : item)));
    },
    [request],
  );

  const newSession = useCallback(
    async (id: string, roomId: string) => {
      const response = await request(`/api/local/agents/${id}/new-session`, {
        method: "POST",
        body: JSON.stringify({ roomId }),
      });
      const { agent, queued } = (await response.json()) as {
        agent: LocalAgent;
        queued: boolean;
      };
      setAgents((current) => current.map((item) => (item.id === id ? agent : item)));
      return queued;
    },
    [request],
  );

  const openTerminal = useCallback(
    async (id: string, roomId: string, force = false) => {
      const response = await request(`/api/local/agents/${id}/terminal`, {
        method: "POST",
        body: JSON.stringify({ roomId, ...(force ? { force } : {}) }),
      });
      return ((await response.json()) as { command: string }).command;
    },
    [request],
  );

  const revealWorkspaceFile = useCallback(
    async (roomId: string, source: string, path: string) => {
      await request(`/api/local/rooms/${encodeURIComponent(roomId)}/workspace/reveal`, {
        method: "POST",
        body: JSON.stringify({ source, path }),
      });
    },
    [request],
  );

  const openAttachment = useCallback(
    async (roomId: string, attachmentId: string, mode: "open" | "reveal") => {
      await request(
        `/api/local/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}/open`,
        { method: "POST", body: JSON.stringify({ mode }) },
      );
    },
    [request],
  );

  const sessionCommand = useCallback(
    async (id: string, roomId: string) => {
      const response = await request(
        `/api/local/agents/${id}/session?roomId=${encodeURIComponent(roomId)}`,
      );
      const body = (await response.json()) as { available: boolean; command?: string };
      return body.available ? body.command : undefined;
    },
    [request],
  );

  const remove = useCallback(
    async (id: string) => {
      await request(`/api/local/agents/${id}`, { method: "DELETE" });
      setAgents((current) => current.filter((item) => item.id !== id));
      await refreshAgents();
    },
    [request, refreshAgents],
  );

  const hideMember = useCallback(
    async (id: string) => {
      await request(`/api/local/members/${id}/hide`, { method: "POST" });
    },
    [request],
  );

  const logs = useCallback(
    async (id: string) => {
      const response = await request(`/api/local/agents/${id}/logs`);
      return ((await response.json()) as { lines: string[] }).lines;
    },
    [request],
  );

  const directories = useCallback(
    async (target?: string, options?: { drives?: boolean }) => {
      const query = options?.drives
        ? "?drives=1"
        : target
          ? `?path=${encodeURIComponent(target)}`
          : "";
      const response = await request(`/api/local/directories${query}`);
      return (await response.json()) as LocalDirectoryListing;
    },
    [request],
  );

  const clearRoom = useCallback(
    async (roomId: string, username: string, options?: RoomClearOptions) => {
      await request(`/api/local/rooms/${encodeURIComponent(roomId)}/clear`, {
        method: "POST",
        body: JSON.stringify({ username, ...options }),
      });
    },
    [request],
  );

  const roomDeletePreview = useCallback(
    async (roomId: string) => {
      const response = await request(
        `/api/local/rooms/${encodeURIComponent(roomId)}/delete-preview`,
      );
      return localizeServerPayload((await response.json()) as RoomDeletePreview);
    },
    [request],
  );

  const deleteRoom = useCallback(
    async (roomId: string, username: string, confirmName: string) => {
      const response = await request(`/api/local/rooms/${encodeURIComponent(roomId)}/delete`, {
        method: "POST",
        body: JSON.stringify({ username, confirmName }),
      });
      return ((await response.json()) as RoomDeleteResponse).deleted;
    },
    [request],
  );

  const roomStorage = useCallback(
    async (roomId: string) => {
      const response = await request(`/api/local/rooms/${encodeURIComponent(roomId)}/storage`);
      return (await response.json()) as RoomStorage;
    },
    [request],
  );

  const setRoomRetention = useCallback(
    async (roomId: string, retention: RoomRetention | null) => {
      const response = await request(`/api/local/rooms/${encodeURIComponent(roomId)}/retention`, {
        method: "PUT",
        body: JSON.stringify(retention ?? { reset: true }),
      });
      return (await response.json()) as RoomStorage;
    },
    [request],
  );

  const roomPrunePreview = useCallback(
    async (roomId: string, input: { days: number; scope: RoomRetentionScope }) => {
      const response = await request(
        `/api/local/rooms/${encodeURIComponent(roomId)}/prune-preview`,
        { method: "POST", body: JSON.stringify(input) },
      );
      return (await response.json()) as RoomPrunePreview;
    },
    [request],
  );

  const pruneRoom = useCallback(
    async (
      roomId: string,
      input: { username: string; days: number; scope: RoomRetentionScope; before?: string },
    ) => {
      const response = await request(`/api/local/rooms/${encodeURIComponent(roomId)}/prune`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      return (await response.json()) as RoomPruneResult;
    },
    [request],
  );

  const dataUsage = useCallback(async () => {
    const response = await request("/api/local/storage");
    return (await response.json()) as DataUsage;
  }, [request]);
  const compactDatabase = useCallback(async () => {
    const response = await request("/api/local/storage/compact", { method: "POST" });
    return (await response.json()) as DataUsage;
  }, [request]);

  const mcpServers = useCallback(
    async (id: string, measure = false) => {
      // 测量会在 Server 所在电脑上真的连上各个 MCP（起进程），走 POST
      const response = measure
        ? await request(`/api/local/agents/${id}/mcp/measure`, { method: "POST" })
        : await request(`/api/local/agents/${id}/mcp`);
      return (await response.json()) as LocalAgentMcpResponse;
    },
    [request],
  );

  const mcpCandidates = useCallback(
    async (provider: LocalAgentProvider, cwd: string | undefined, measure = false) => {
      const query = new URLSearchParams({ provider });
      if (cwd) query.set("cwd", cwd);
      const response = measure
        ? await request("/api/local/mcp/measure", {
            method: "POST",
            body: JSON.stringify({ provider, ...(cwd ? { cwd } : {}) }),
          })
        : await request(`/api/local/mcp?${query.toString()}`);
      return (await response.json()) as LocalAgentMcpResponse;
    },
    [request],
  );

  const models = useCallback(
    async (id: string, refresh = false) => {
      const response = await request(
        `/api/local/agents/${id}/models${refresh ? "?refresh=1" : ""}`,
      );
      return modelsResponse((await response.json()) as Partial<LocalAgentModelsResponse>);
    },
    [request],
  );

  const remoteAgentPath = (roomId: string, name: string) =>
    `/api/local/rooms/${encodeURIComponent(roomId)}/remote-agents/${encodeURIComponent(name)}`;
  const remoteAgent = useCallback(
    async (roomId: string, name: string) =>
      (await (await request(remoteAgentPath(roomId, name))).json()) as RemoteAgentState,
    [request],
  );
  const updateRemoteAgent = useCallback(
    async (roomId: string, name: string, patch: UpdateRemoteAgentSettingsRequest) =>
      (await (
        await request(`${remoteAgentPath(roomId, name)}/settings`, {
          method: "PUT",
          body: JSON.stringify(patch),
        })
      ).json()) as RemoteAgentState,
    [request],
  );
  const remoteAgentModels = useCallback(
    async (roomId: string, name: string, refresh = false) => {
      const response = await request(
        `${remoteAgentPath(roomId, name)}/models${refresh ? "?refresh=1" : ""}`,
      );
      return modelsResponse((await response.json()) as Partial<LocalAgentModelsResponse>);
    },
    [request],
  );

  const updateSettings = useCallback(
    async (
      id: string,
      settings: {
        mcpDisabled?: string[];
        autoSteer?: boolean;
        model?: string | null;
        effort?: string | null;
        compactWindow?: ClaudeCompactWindow | null;
        cacheTtl?: ClaudeCacheTtl | null;
        access?: LocalAgent["access"];
        cwd?: string;
        avatar?: AgentAvatar | null;
      },
    ) => {
      const response = await request(`/api/local/agents/${id}/settings`, {
        method: "PUT",
        body: JSON.stringify(settings),
      });
      const { agent } = (await response.json()) as { agent: LocalAgent };
      setAgents((current) => current.map((item) => (item.id === id ? agent : item)));
      return agent;
    },
    [request],
  );

  const rename = useCallback(
    async (id: string, name: string) => {
      const response = await request(`/api/local/agents/${id}/rename`, {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      const { agent } = (await response.json()) as { agent: LocalAgent };
      setAgents((current) => current.map((item) => (item.id === id ? agent : item)));
      return agent;
    },
    [request],
  );

  const [keepAwake, setKeepAwake] = useState<KeepAwakeState | undefined>();
  const refreshKeepAwake = useCallback(async () => {
    const response = await request("/api/local/keep-awake");
    setKeepAwake((await response.json()) as KeepAwakeState);
  }, [request]);
  useEffect(() => {
    if (!enabled) return;
    void refreshKeepAwake().catch(() => setKeepAwake(undefined));
    const timer = window.setInterval(
      () => void refreshKeepAwake().catch(() => undefined),
      KEEP_AWAKE_POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [enabled, refreshKeepAwake]);
  const updateKeepAwake = useCallback(
    async (patch: Partial<KeepAwakeSettings>) => {
      const response = await request("/api/local/keep-awake", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      setKeepAwake((await response.json()) as KeepAwakeState);
    },
    [request],
  );

  /* ---------- 网络代理 ---------- */

  const networkProxy = useCallback(async () => {
    const response = await request("/api/local/network-proxy");
    return (await response.json()) as NetworkProxyState;
  }, [request]);
  const updateNetworkProxy = useCallback(
    async (patch: Partial<NetworkProxySettings>) => {
      const response = await request("/api/local/network-proxy", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      return (await response.json()) as NetworkProxyState;
    },
    [request],
  );

  /* ---------- 对外访问地址 ---------- */

  const [publicUrl, setPublicUrl] = useState<PublicUrlState | undefined>();
  useEffect(() => {
    if (!mode) {
      setPublicUrl(undefined);
      return;
    }
    let alive = true;
    request("/api/local/public-url")
      .then(async (response) => (await response.json()) as PublicUrlState)
      .then(
        (value) => alive && setPublicUrl(value),
        // 老版本 Server 没有这个接口：不显示
        () => alive && setPublicUrl(undefined),
      );
    return () => {
      alive = false;
    };
  }, [mode, request]);
  const updatePublicUrl = useCallback(
    async (url: string) => {
      const response = await request("/api/local/public-url", {
        method: "PUT",
        body: JSON.stringify({ url }),
      });
      const next = (await response.json()) as PublicUrlState;
      setPublicUrl(next);
      return next;
    },
    [request],
  );

  /* ---------- 匿名使用统计 ---------- */

  const telemetryRequest = useCallback(
    async (path: string, init?: RequestInit) => {
      const response = await request(`/api/local/telemetry${path}`, init);
      return (await response.json()) as TelemetryStatus;
    },
    [request],
  );
  const telemetry = useCallback(() => telemetryRequest(""), [telemetryRequest]);
  const updateTelemetry = useCallback(
    (enabled: boolean) =>
      telemetryRequest("", { method: "PUT", body: JSON.stringify({ enabled }) }),
    [telemetryRequest],
  );
  const resetTelemetryId = useCallback(
    () => telemetryRequest("/reset", { method: "POST" }),
    [telemetryRequest],
  );
  const telemetryNoticeShown = useCallback(
    () => telemetryRequest("/notice", { method: "POST" }),
    [telemetryRequest],
  );
  const telemetryPreview = useCallback(async () => {
    const response = await request("/api/local/telemetry/preview");
    return ((await response.json()) as { payload: unknown }).payload;
  }, [request]);

  /* ---------- 插件 ---------- */

  const plugins = useCallback(async () => {
    const response = await request("/api/local/plugins");
    return (await response.json()) as {
      dir: string;
      mcpProviders?: PluginMcpProvider[];
      plugins: LocalPlugin[];
    };
  }, [request]);
  const pluginsWithProviders = useCallback(async () => {
    const result = await plugins();
    return { ...result, mcpProviders: result.mcpProviders ?? [] };
  }, [plugins]);
  const grantPlugin = useCallback(
    async (id: string) => {
      const response = await request(`/api/local/plugins/${encodeURIComponent(id)}/grant`, {
        method: "POST",
      });
      return ((await response.json()) as { plugin: LocalPlugin }).plugin;
    },
    [request],
  );
  const revokePlugin = useCallback(
    async (id: string) => {
      await request(`/api/local/plugins/${encodeURIComponent(id)}/grant`, { method: "DELETE" });
    },
    [request],
  );
  const setPluginMcp = useCallback(
    async (id: string, name: string, providers: PluginMcpProvider[]) => {
      const response = await request(
        `/api/local/plugins/${encodeURIComponent(id)}/mcp/${encodeURIComponent(name)}`,
        { method: "PUT", body: JSON.stringify({ providers }) },
      );
      return ((await response.json()) as { plugin: LocalPlugin }).plugin;
    },
    [request],
  );

  /* ---------- 带到别人房间的 Agent ---------- */

  const remoteJoins = useCallback(async () => {
    const response = await request("/api/local/remote-joins");
    return ((await response.json()) as RemoteJoinListResponse).joins;
  }, [request]);
  const createRemoteJoin = useCallback(
    async (body: CreateRemoteJoinRequest) => {
      const response = await request("/api/local/remote-joins", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ((await response.json()) as RemoteJoinResponse).join;
    },
    [request],
  );
  const remoteJoinAction = useCallback(
    async (id: string, action: "stop" | "start") => {
      const response = await request(
        `/api/local/remote-joins/${encodeURIComponent(id)}/${action}`,
        { method: "POST" },
      );
      return ((await response.json()) as RemoteJoinResponse).join;
    },
    [request],
  );
  const removeRemoteJoin = useCallback(
    async (id: string, leave: boolean) => {
      const response = await request(
        `/api/local/remote-joins/${encodeURIComponent(id)}${leave ? "?leave=1" : ""}`,
        { method: "DELETE" },
      );
      return (await response.json()) as RemoteJoinRemoveResponse;
    },
    [request],
  );

  /* ---------- 接入的远端 Agent ---------- */

  const agentTunnels = useCallback(async () => {
    const response = await request("/api/local/agent-tunnels");
    return ((await response.json()) as AgentTunnelListResponse).tunnels;
  }, [request]);
  const createAgentTunnel = useCallback(
    async (body: CreateAgentTunnelRequest) => {
      const response = await request("/api/local/agent-tunnels", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ((await response.json()) as AgentTunnelResponse).tunnel;
    },
    [request],
  );
  const updateAgentTunnel = useCallback(
    async (id: string, patch: UpdateAgentTunnelRequest) => {
      const response = await request(`/api/local/agent-tunnels/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      return ((await response.json()) as AgentTunnelResponse).tunnel;
    },
    [request],
  );
  const removeAgentTunnel = useCallback(
    async (id: string) => {
      await request(`/api/local/agent-tunnels/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    [request],
  );

  /* ---------- 故障单（只限本机） ---------- */

  const incidents = useCallback(async () => {
    const response = await request("/api/local/incidents");
    return (await response.json()) as IncidentsResponse;
  }, [request]);
  const updateIncidentSettings = useCallback(
    async (patch: UpdateIncidentSettingsRequest) => {
      const response = await request("/api/local/incidents/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      return ((await response.json()) as { settings: IncidentSettings }).settings;
    },
    [request],
  );
  const incidentAction = useCallback(
    async (id: string, action: IncidentActionRequest["action"]) => {
      const response = await request(`/api/local/incidents/${encodeURIComponent(id)}/action`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      return ((await response.json()) as { incident: Incident }).incident;
    },
    [request],
  );
  const decideRuleProposal = useCallback(
    async (id: string, decision: RuleProposalDecisionRequest["decision"]) => {
      const response = await request(
        `/api/local/rule-proposals/${encodeURIComponent(id)}/decision`,
        { method: "POST", body: JSON.stringify({ decision }) },
      );
      return ((await response.json()) as { proposal: RuleProposal }).proposal;
    },
    [request],
  );

  const ownerDevices = useCallback(async () => {
    const response = await request("/api/local/owner-devices");
    return ((await response.json()) as { devices: OwnerDevice[] }).devices;
  }, [request]);
  const revokeOwnerDevice = useCallback(
    async (id: string) => {
      await request(`/api/local/owner-devices/${id}`, { method: "DELETE" });
    },
    [request],
  );
  const pairOwnerDevice = useCallback(
    async (origin?: string) => {
      const response = await request("/api/local/owner-devices/pair", {
        method: "POST",
        body: JSON.stringify({ origin: origin ?? window.location.origin }),
      });
      return (await response.json()) as { url: string; expiresAt: string; qrDataUrl: string };
    },
    [request],
  );
  const ownerToken = useCallback(async () => {
    const response = await request("/api/local/owner-token");
    return ((await response.json()) as { token: string }).token;
  }, [request]);
  const runtimeCredentials = useCallback(async () => {
    const response = await request("/api/local/runtime-credentials");
    return localizeServerPayload(
      ((await response.json()) as { runtimes: RuntimeCredentialsWithAgents[] }).runtimes,
    );
  }, [request]);
  const revealRuntimeCredential = useCallback(
    async (provider: RuntimeCredentialProvider, field: RuntimeCredentialField) => {
      const response = await request(`/api/local/runtime-credentials/${provider}/reveal`, {
        method: "POST",
        cache: "no-store",
        body: JSON.stringify({ field }),
      });
      return ((await response.json()) as { value: string | null }).value;
    },
    [request],
  );
  const updateRuntimeCredentials = useCallback(
    async (provider: RuntimeCredentialProvider, input: UpdateRuntimeCredentialsRequest) => {
      const response = await request(`/api/local/runtime-credentials/${provider}`, {
        method: "PUT",
        body: JSON.stringify(input),
      });
      return localizeServerPayload(
        ((await response.json()) as { runtime: RuntimeCredentialsWithAgents }).runtime,
      );
    },
    [request],
  );
  const agentClis = useCallback(
    async (refresh = false) => {
      const response = await request(`/api/local/agent-clis${refresh ? "?refresh=1" : ""}`);
      return localizeServerPayload(
        (await response.json()) as {
          tools: AgentCliWithAgents[];
          job: AgentCliJob | null;
          jobs?: AgentCliJob[];
        },
      );
    },
    [request],
  );
  const startAgentCli = useCallback(
    async (tool: AgentCliTool, action: "install" | "upgrade", command: string) => {
      const response = await request(`/api/local/agent-clis/${tool}/${action}`, {
        method: "POST",
        body: JSON.stringify({ command }),
      });
      return localizeServerPayload(((await response.json()) as { job: AgentCliJob }).job);
    },
    [request],
  );
  const upgradeAgentCli = useCallback(
    (tool: AgentCliTool, command: string) => startAgentCli(tool, "upgrade", command),
    [startAgentCli],
  );
  const installAgentCli = useCallback(
    (tool: AgentCliTool, command: string) => startAgentCli(tool, "install", command),
    [startAgentCli],
  );
  const agentCliCurrent = useCallback(async () => {
    const response = await request("/api/local/agent-clis/current");
    const body = localizeServerPayload(
      (await response.json()) as { job: AgentCliJob | null; jobs?: AgentCliJob[] },
    );
    // 老服务端只有 job 一个
    return body.jobs ?? (body.job ? [body.job] : []);
  }, [request]);
  const agentCliJob = useCallback(
    async (id: string) => {
      const response = await request(`/api/local/agent-clis/jobs/${encodeURIComponent(id)}`);
      return localizeServerPayload(((await response.json()) as { job: AgentCliJob }).job);
    },
    [request],
  );
  const configRequest = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const response = await request(`/api/local/runtime-config/${path}`, init);
      return localizeServerPayload((await response.json()) as RuntimeConfigResult);
    },
    [request],
  );
  const runtimeConfig = useCallback(
    (provider: RuntimeCredentialProvider) => configRequest(provider),
    [configRequest],
  );
  const runtimeModels = useCallback(
    async (provider: RuntimeCredentialProvider, refresh = false) => {
      const response = await request(
        `/api/local/runtime-config/${provider}/models${refresh ? "?refresh=1" : ""}`,
      );
      return modelsResponse((await response.json()) as Partial<LocalAgentModelsResponse>);
    },
    [request],
  );
  const updateRuntimeFields = useCallback(
    (provider: RuntimeCredentialProvider, values: Record<string, string | boolean | null>) =>
      configRequest(`${provider}/fields`, { method: "PUT", body: JSON.stringify({ values }) }),
    [configRequest],
  );
  const putRuntimeMcp = useCallback(
    (
      provider: RuntimeCredentialProvider,
      name: string,
      server: RuntimeMcpServerInput,
      previousName?: string,
    ) =>
      configRequest(`${provider}/mcp`, {
        method: "PUT",
        body: JSON.stringify({ name, server, ...(previousName ? { previousName } : {}) }),
      }),
    [configRequest],
  );
  const deleteRuntimeMcp = useCallback(
    (provider: RuntimeCredentialProvider, name: string) =>
      configRequest(`${provider}/mcp/${encodeURIComponent(name)}`, { method: "DELETE" }),
    [configRequest],
  );
  const toggleRuntimeMcp = useCallback(
    (provider: RuntimeCredentialProvider, name: string, enabled: boolean) =>
      configRequest(`${provider}/mcp/${encodeURIComponent(name)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      }),
    [configRequest],
  );
  const checkRuntimeMcp = useCallback(
    async (provider: RuntimeCredentialProvider) => {
      const response = await request(`/api/local/runtime-config/${provider}/mcp/status`, {
        method: "POST",
        cache: "no-store",
      });
      return ((await response.json()) as { status: RuntimeMcpStatus }).status;
    },
    [request],
  );
  const readRuntimeFile = useCallback(
    async (provider: RuntimeCredentialProvider, file: string) => {
      const response = await request(
        `/api/local/runtime-config/${provider}/files/${encodeURIComponent(file)}/read`,
        { method: "POST", cache: "no-store" },
      );
      return (await response.json()) as { content: string; hash: string | null; exists: boolean };
    },
    [request],
  );
  const writeRuntimeFile = useCallback(
    async (
      provider: RuntimeCredentialProvider,
      file: string,
      content: string,
      baseHash: string | null,
    ) => {
      const response = await request(
        `/api/local/runtime-config/${provider}/files/${encodeURIComponent(file)}`,
        { method: "PUT", body: JSON.stringify({ content, baseHash }) },
      );
      return localizeServerPayload(
        (await response.json()) as RuntimeConfigResult & { hash: string | null },
      );
    },
    [request],
  );
  const profilesRequest = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const response = await request(`/api/local/runtime-config/${path}`, {
        cache: "no-store",
        ...init,
      });
      return localizeServerPayload((await response.json()) as RuntimeProfilesResult);
    },
    [request],
  );
  const runtimeProfiles = useCallback(
    (provider: RuntimeCredentialProvider) => profilesRequest(`${provider}/profiles`),
    [profilesRequest],
  );
  const createRuntimeProfile = useCallback(
    (provider: RuntimeCredentialProvider, input: CreateRuntimeProfileRequest) =>
      profilesRequest(`${provider}/profiles`, { method: "POST", body: JSON.stringify(input) }),
    [profilesRequest],
  );
  const updateRuntimeProfile = useCallback(
    (provider: RuntimeCredentialProvider, id: string, input: UpdateRuntimeProfileRequest) =>
      profilesRequest(`${provider}/profiles/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    [profilesRequest],
  );
  const deleteRuntimeProfile = useCallback(
    (provider: RuntimeCredentialProvider, id: string) =>
      profilesRequest(`${provider}/profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
    [profilesRequest],
  );
  const switchRuntimeProfile = useCallback(
    (provider: RuntimeCredentialProvider, target: SwitchRuntimeProfileRequest) =>
      profilesRequest(`${provider}/profiles/switch`, {
        method: "POST",
        body: JSON.stringify(target),
      }),
    [profilesRequest],
  );
  const importCcSwitchProviders = useCallback(
    (provider: RuntimeCredentialProvider, ids: string[]) =>
      profilesRequest(`${provider}/profiles/import`, {
        method: "POST",
        body: JSON.stringify({ ids }),
      }),
    [profilesRequest],
  );
  const openRuntimeLogin = useCallback(
    async (provider: RuntimeCredentialProvider) => {
      await request(`/api/local/runtime-config/${provider}/login`, { method: "POST" });
    },
    [request],
  );
  const skillsRequest = useCallback(
    async <T,>(path: string, init: RequestInit = {}) => {
      const response = await request(`/api/local/runtime-skills/${path}`, init);
      return localizeServerPayload((await response.json()) as T);
    },
    [request],
  );
  const skillPath = (provider: RuntimeCredentialProvider, id: string) =>
    `${provider}/${encodeURIComponent(id)}`;
  const runtimeSkills = useCallback(
    (provider: RuntimeCredentialProvider) => skillsRequest<RuntimeSkillsResult>(provider),
    [skillsRequest],
  );
  const readRuntimeSkill = useCallback(
    (provider: RuntimeCredentialProvider, id: string) =>
      skillsRequest<{ content: string; path: string }>(`${skillPath(provider, id)}/read`, {
        method: "POST",
        cache: "no-store",
      }),
    [skillsRequest],
  );
  const toggleRuntimeSkill = useCallback(
    (provider: RuntimeCredentialProvider, id: string, enabled: boolean) =>
      skillsRequest<RuntimeSkillsResult>(`${skillPath(provider, id)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      }),
    [skillsRequest],
  );
  const deleteRuntimeSkill = useCallback(
    (provider: RuntimeCredentialProvider, id: string) =>
      skillsRequest<RuntimeSkillsResult & { backup: string }>(skillPath(provider, id), {
        method: "DELETE",
      }),
    [skillsRequest],
  );
  const runtimeOverview = useCallback(async () => {
    const response = await request("/api/local/runtime-overview");
    return localizeServerPayload(
      ((await response.json()) as { overview: RuntimeOverview }).overview,
    );
  }, [request]);
  const syncRuntimeSkill = useCallback(
    async (provider: RuntimeCredentialProvider, id: string, targets: RuntimeCredentialProvider[]) =>
      (
        await skillsRequest<{ overview: RuntimeOverview }>(`${skillPath(provider, id)}/sync`, {
          method: "POST",
          body: JSON.stringify({ targets }),
        })
      ).overview,
    [skillsRequest],
  );
  const syncRuntimeMcp = useCallback(
    async (
      provider: RuntimeCredentialProvider,
      name: string,
      targets: RuntimeCredentialProvider[],
    ) => {
      const response = await request(
        `/api/local/runtime-config/${provider}/mcp/${encodeURIComponent(name)}/sync`,
        { method: "POST", body: JSON.stringify({ targets }) },
      );
      return localizeServerPayload(
        ((await response.json()) as { overview: RuntimeOverview }).overview,
      );
    },
    [request],
  );
  const addRuntimeMcp = useCallback(
    async (name: string, server: RuntimeMcpServerInput, targets: RuntimeCredentialProvider[]) => {
      const response = await request("/api/local/runtime-overview/mcp", {
        method: "POST",
        body: JSON.stringify({ name, server, targets }),
      });
      return localizeServerPayload(
        ((await response.json()) as { overview: RuntimeOverview }).overview,
      );
    },
    [request],
  );
  const runtimeInstallCatalog = useCallback(async () => {
    const response = await request("/api/local/runtime-install/catalog");
    return (await response.json()) as McpCatalog;
  }, [request]);
  const previewRuntimeInstall = useCallback(
    async (body: RuntimeInstallRequest) => {
      const response = await request("/api/local/runtime-install/preview", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ((await response.json()) as { plan: RuntimeInstallPlan }).plan;
    },
    [request],
  );
  const applyRuntimeInstall = useCallback(
    async (body: RuntimeInstallRequest & { planId: string }) => {
      const response = await request("/api/local/runtime-install/apply", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return localizeServerPayload((await response.json()) as RuntimeInstallResult);
    },
    [request],
  );
  const verifyRuntimeMcp = useCallback(
    async (name: string, provider?: RuntimeCredentialProvider) => {
      const response = await request("/api/local/runtime-overview/mcp/verify", {
        method: "POST",
        body: JSON.stringify({ name, ...(provider ? { provider } : {}) }),
      });
      return (await response.json()) as VerifyRuntimeMcpResult;
    },
    [request],
  );
  const openMcpSignIn = useCallback(
    async (name: string, provider: RuntimeCredentialProvider) => {
      await request("/api/local/runtime-overview/mcp/signin", {
        method: "POST",
        body: JSON.stringify({ name, provider }),
      });
    },
    [request],
  );
  const searchSkillMarket = useCallback(
    async (query: string) => {
      const response = await request(
        `/api/local/skill-market/search?${new URLSearchParams({ q: query })}`,
      );
      return (await response.json()) as SkillSearchResponse;
    },
    [request],
  );
  const previewSkillInstall = useCallback(
    async (source: string, skillId: string) => {
      const response = await request("/api/local/skill-market/preview", {
        method: "POST",
        body: JSON.stringify({ source, skillId }),
      });
      return ((await response.json()) as { preview: SkillInstallPreview }).preview;
    },
    [request],
  );
  const applySkillInstall = useCallback(
    async (planId: string, targets: RuntimeCredentialProvider[]) => {
      const response = await request("/api/local/skill-market/apply", {
        method: "POST",
        body: JSON.stringify({ planId, targets }),
      });
      return localizeServerPayload((await response.json()) as SkillInstallResult);
    },
    [request],
  );
  const revokeAllOwnerDevices = useCallback(async () => {
    const response = await request("/api/local/owner-devices/revoke-all", { method: "POST" });
    return ((await response.json()) as { revoked: number }).revoked;
  }, [request]);

  /* ---------- 房主密码 ---------- */

  const ownerPasswordStatus = useCallback(async () => {
    const response = await request("/api/local/owner-password");
    return (await response.json()) as OwnerPasswordStatus;
  }, [request]);
  const setOwnerPassword = useCallback(
    async (password: string, current?: string) => {
      const response = await request("/api/local/owner-password", {
        method: "PUT",
        body: JSON.stringify({ password, ...(current !== undefined ? { current } : {}) }),
      });
      return ((await response.json()) as { revoked?: number }).revoked ?? 0;
    },
    [request],
  );
  const clearOwnerPassword = useCallback(
    async (current?: string) => {
      const response = await request("/api/local/owner-password", {
        method: "DELETE",
        body: JSON.stringify(current !== undefined ? { current } : {}),
      });
      return ((await response.json()) as { revoked?: number }).revoked ?? 0;
    },
    [request],
  );
  const canManage = Boolean(session?.enabled);
  const ownerAccess = Boolean(session?.enabled || (session && !session.enabled && session.owner));

  return {
    worktrees,
    cleanupWorktrees,
    configureWorktreeCleanup,
    cleanWorktreeBatch,
    repairWorktree,
    worktreeDiscardPreview,
    discardWorktree,
    enabled,
    reason: session && !session.enabled ? session.reason : undefined,
    mode,
    hostLabel: session?.enabled ? session.hostLabel : undefined,
    hostPlatform: session?.enabled ? session.hostPlatform : undefined,
    deviceId: session?.enabled && session.mode === "device" ? session.deviceId : undefined,
    canManage,
    ownerAccess,
    revokeAllOwnerDevices,
    ownerPasswordStatus,
    setOwnerPassword,
    clearOwnerPassword,
    agentClis,
    upgradeAgentCli,
    installAgentCli,
    agentCliCurrent,
    agentCliJob,
    keepAwake,
    updateKeepAwake,
    networkProxy,
    updateNetworkProxy,
    publicUrl,
    updatePublicUrl,
    telemetry,
    updateTelemetry,
    resetTelemetryId,
    telemetryNoticeShown,
    telemetryPreview,
    remoteJoins,
    plugins: pluginsWithProviders,
    grantPlugin,
    revokePlugin,
    setPluginMcp,
    createRemoteJoin,
    remoteJoinAction,
    removeRemoteJoin,
    agentTunnels,
    createAgentTunnel,
    updateAgentTunnel,
    removeAgentTunnel,
    incidents,
    updateIncidentSettings,
    incidentAction,
    decideRuleProposal,
    ownerDevices,
    revokeOwnerDevice,
    pairOwnerDevice,
    ownerToken,
    runtimeCredentials,
    revealRuntimeCredential,
    updateRuntimeCredentials,
    runtimeConfig,
    runtimeModels,
    updateRuntimeFields,
    putRuntimeMcp,
    deleteRuntimeMcp,
    toggleRuntimeMcp,
    checkRuntimeMcp,
    readRuntimeFile,
    writeRuntimeFile,
    runtimeProfiles,
    createRuntimeProfile,
    updateRuntimeProfile,
    deleteRuntimeProfile,
    switchRuntimeProfile,
    importCcSwitchProviders,
    openRuntimeLogin,
    runtimeSkills,
    readRuntimeSkill,
    toggleRuntimeSkill,
    deleteRuntimeSkill,
    runtimeOverview,
    syncRuntimeSkill,
    syncRuntimeMcp,
    addRuntimeMcp,
    runtimeInstallCatalog,
    previewRuntimeInstall,
    applyRuntimeInstall,
    verifyRuntimeMcp,
    openMcpSignIn,
    searchSkillMarket,
    previewSkillInstall,
    applySkillInstall,
    providers,
    agents,
    agentsLoaded,
    removedAgents,
    hideMember,
    refreshAgents,
    autoUpdate,
    setAutoUpdate,
    currentVersion,
    create,
    joinRemote,
    refreshProviders,
    act,
    newSession,
    openTerminal,
    sessionCommand,
    revealWorkspaceFile,
    openAttachment,
    remove,
    logs,
    directories,
    clearRoom,
    roomDeletePreview,
    deleteRoom,
    roomStorage,
    setRoomRetention,
    roomPrunePreview,
    pruneRoom,
    dataUsage,
    compactDatabase,
    mcpServers,
    mcpCandidates,
    updateSettings,
    rename,
    models,
    remoteAgent,
    updateRemoteAgent,
    remoteAgentModels,
  };
}

/**
 * 工作目录选择器：浏览器拿不到真实路径，所以由本机 Server 列目录。
 * 默认停在启动 Hive 的目录，可往上走、点进子目录，也可以直接手输（支持 ~）。
 */
/** 家目录开头的路径显示成 ~/...（Windows 上是 ~\...），避免长路径把选择器挤爆 */
export function shortenPath(target: string, home: string): string {
  if (target === home) return "~";
  return target.startsWith(`${home}/`) || target.startsWith(`${home}\\`)
    ? `~${target.slice(home.length)}`
    : target;
}

export function DirectoryPicker({
  load,
  value,
  onPick,
  onClose,
}: {
  load: LocalAgentsState["directories"];
  value: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [listing, setListing] = useState<LocalDirectoryListing>();
  const [error, setError] = useState<string>();
  // 只认最后一次点的：「此电脑」要等各个盘查完（最多 1.5 秒），等不及又点了别处时，晚回来的不能把它盖掉
  const latest = useRef(0);
  const browse = useCallback(
    (target?: string, options?: { drives?: boolean }) => {
      const ticket = ++latest.current;
      setError(undefined);
      load(target, options).then(
        (next) => {
          if (ticket === latest.current) setListing(next);
        },
        (cause: unknown) => {
          if (ticket === latest.current)
            setError(cause instanceof Error ? cause.message : String(cause));
        },
      );
    },
    [load],
  );
  // 文件系统根目录（C:\、D:\、/）当不了工作目录，保存时会被拒：先点进一个文件夹
  const atRoot = !!listing && !listing.drives && listing.parent === null;
  useEffect(() => browse(value || undefined), [browse, value]);

  return (
    <div className="directory-picker" role="group" aria-label={t("选择工作目录")}>
      <div className="directory-picker-bar">
        <Button
          size="sm"
          variant="ghost"
          // Windows 盘符根目录（C:\）往上一级是「此电脑」，在那里换盘
          disabled={!listing?.parent && !listing?.drivesAbove}
          aria-label={t("上一级目录")}
          onClick={() => {
            if (listing?.parent) browse(listing.parent);
            else if (listing?.drivesAbove) browse(undefined, { drives: true });
          }}
        >
          {t("↑ 上一级")}
        </Button>
        <Tooltip content={listing?.drives ? undefined : listing?.path}>
          <code>
            {!listing
              ? t("加载中…")
              : listing.drives
                ? t("此电脑")
                : shortenPath(listing.path, listing.defaults.home)}
          </code>
        </Tooltip>
        {listing && (
          <>
            <Button size="sm" variant="ghost" onClick={() => browse(listing.defaults.launch)}>
              {t("Hive 目录")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => browse(listing.defaults.home)}>
              {t("家目录")}
            </Button>
          </>
        )}
      </div>
      {error && <p className="local-agent-error">{error}</p>}
      <ul className="directory-picker-list">
        {listing?.entries.map((entry) => (
          <li key={entry.path}>
            <Pressable className="directory-picker-entry" onClick={() => browse(entry.path)}>
              {entry.name}
            </Pressable>
          </li>
        ))}
        {listing && listing.entries.length === 0 && (
          <li className="directory-picker-empty">
            {listing.drives
              ? t("没找到能打开的盘，可以在输入框里直接填完整路径。")
              : t("（没有子目录）")}
          </li>
        )}
      </ul>
      {atRoot && (
        <p className="directory-picker-empty">{t("根目录不能当工作目录，点进一个文件夹再选。")}</p>
      )}
      {listing?.truncated && (
        <p className="directory-picker-empty">{t("子目录过多，只列出了前 500 个。")}</p>
      )}
      <div className="dialog-actions">
        <Button size="sm" onClick={onClose}>
          {t("取消")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          // 「此电脑」不是目录，根目录当不了工作目录
          disabled={!listing || listing.drives || atRoot}
          onClick={() => {
            if (listing && !listing.drives && !atRoot) onPick(listing.path);
          }}
        >
          {t("选择当前目录")}
        </Button>
      </div>
    </div>
  );
}

export function providerInfo(
  local: LocalAgentsState,
  provider: string,
): LocalProviderInfo | undefined {
  return local.providers?.find((item) => item.provider === provider);
}

/**
 * 版本比 Hive 要求的还旧（装了、能跑，但接不进来）怎么说：启动表单和设置里的卡片用这一句。
 * 版本号只留数字部分（「kiro-cli 3.0.1」写成 3.0.1）
 */
export function cliTooOldText(name: string, tooOld: { required: string; current: string }): string {
  return t("{0} 的版本是 {1}，需要 {2} 或更新，升级后才能接入。", {
    0: name,
    1: tooOld.current,
    2: tooOld.required,
  });
}

/** 名字就在旁边时（向导里的卡片、状态栏的一行）的短说法 */
export function cliTooOldShort(tooOld: { required: string; current: string }): string {
  return t("版本是 {0}，需要 {1} 或更新", { 0: tooOld.current, 1: tooOld.required });
}

/**
 * 内置的 Bee 为什么用不了、怎么办（和设置里「Agent 运行时」的 Bee 卡片同一套说法）；能用或不是 Bee 时为 undefined。
 * 它不用另装，所以不说「没装」「去安装」
 */
export function builtinBeeProblem(info: LocalProviderInfo | undefined): string | undefined {
  if (info?.provider !== "bee" || info.installed) return undefined;
  return info.nodeGap
    ? t(
        "内置的 Bee 需要 Node {0}，跑 Agent 的是 Node {1}。升级 Node 后重启 Hive，或改用桌面版（自带新版 Node）。",
        { 0: info.nodeGap.required, 1: info.nodeGap.current },
      )
    : t("这个 Hive 安装包里缺少内置的 Bee，重新安装 Hive 即可。");
}

export const localAgentStatusLabels: Record<LocalAgent["status"], string> = localized(() => ({
  starting: t("启动中"),
  running: t("运行中"),
  restarting: t("重启中"),
  stopped: t("已下线"),
  crashed: t("已崩溃"),
}));

/** 本机 Agent 的最近日志，定时刷新；打开时停在最后（报错在最后几行），停在底部时跟着新输出走，往上翻了就不动 */
export function LogViewer({
  load: fetchLogs,
  agentId,
}: {
  load: LocalAgentsState["logs"];
  agentId: string;
}) {
  const [lines, setLines] = useState<string[] | undefined>();
  const [error, setError] = useState<string>();
  const ref = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [lines]);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetchLogs(agentId).then(
        (value) => !cancelled && setLines(value),
        (cause: unknown) =>
          !cancelled && setError(cause instanceof Error ? cause.message : String(cause)),
      );
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [agentId, fetchLogs]);
  if (error) return <p className="local-agent-error">{error}</p>;
  return (
    <pre
      ref={ref}
      className="local-agent-logs"
      aria-label={t("最近日志")}
      onScroll={(event) => {
        const element = event.currentTarget;
        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
      }}
    >
      {lines === undefined ? t("加载中…") : lines.slice(-200).join("\n") || t("（暂无输出）")}
    </pre>
  );
}

/** 第 3 步：在本机启动；下方保留"复制命令"作为备选 */
/** 一次最多接入几个：再多就该考虑别的方式了，也避免手滑一次拉起几十个进程 */
const MAX_BATCH = 5;

export function LocalLaunch({
  local,
  provider,
  access,
  defaultName,
  takenNames,
  providerLabel,
  children,
  onLaunched,
  rejoin,
  model,
  submitSlot,
}: {
  /**
   * 「在本机启动」放到哪：接入向导把它放进底栏，和前两步的「下一步」同一个位置（按钮用 form 属性
   * 关联表单，回车照样提交）；不给就在表单最后占满一行
   */
  submitSlot?: HTMLElement | null;
  rejoin?: { participantId: string; name: string; cwd: string | null };
  /** 这次接入的 Agent 用的模型（写进它自己的模型设置）；不给就跟着运行时的默认模型 */
  model?: string;
  /** 房间里已有的成员名（小写）：一次接入多个时给后面几个自增取名用 */
  takenNames?: ReadonlySet<string>;
  /** 已经在本机启动：弹窗据此显示「完成」 */
  onLaunched?: () => void;
  local: LocalAgentsState;
  provider: LocalAgentProvider;
  access: "read-only" | "workspace" | "full";
  defaultName: string;
  providerLabel: string;
  /** 命令区块，折叠在"或复制命令"里 */
  children: ReactNode;
}) {
  const formId = useId();
  const [name, setName] = useState(defaultName);
  // 用户手动改过名字后，自动建议（含重名自增）不再覆盖输入；切换 provider 时重新采用建议
  const nameEditedRef = useRef(false);
  const lastProviderRef = useRef(provider);
  const [cwd, setCwd] = useState(rejoin?.cwd ?? "");
  const [picking, setPicking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [launchedIds, setLaunchedIds] = useState<string[]>([]);
  // 一次接入几个同类 Agent（同样的权限、目录和 MCP 设置），名字按第一个往后自增
  const [count, setCount] = useState(1);
  useEffect(() => {
    if (provider !== lastProviderRef.current) {
      lastProviderRef.current = provider;
      nameEditedRef.current = false;
    }
    if (!nameEditedRef.current) setName(defaultName);
  }, [defaultName, provider]);
  // 默认用启动 Hive 服务的目录，省掉大多数情况下的输入
  const { directories } = local;
  useEffect(() => {
    if (access === "read-only") return;
    let cancelled = false;
    directories().then(
      (listing) => !cancelled && setCwd((current) => current || listing.defaults.launch),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [access, directories]);

  const info = providerInfo(local, provider);
  const beeProblem = builtinBeeProblem(info);
  const launchedAgents = launchedIds
    .map((id) => local.agents.find((agent) => agent.id === id))
    .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent));
  const batchNames = rejoin
    ? [rejoin.name]
    : name.trim()
      ? agentBatchNames(name.trim(), count, takenNames)
      : [];
  const nameTaken = rejoin && takenNames?.has(rejoin.name.toLocaleLowerCase());

  // Claude Code / Codex 接入时就能选加载哪些本机 MCP，不必先接入再去设置里改
  const mcpSelectable = provider === "claude" || provider === "codex";
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpData, setMcpData] = useState<LocalAgentMcpResponse | undefined>();
  const [mcpFailed, setMcpFailed] = useState(false);
  const [mcpMeasuring, setMcpMeasuring] = useState(false);
  const [mcpDisabled, setMcpDisabled] = useState<Set<string>>(() => new Set());
  const { mcpCandidates, canManage } = local;
  const mcpCwd = access === "read-only" ? undefined : cwd.trim() || undefined;
  useEffect(() => {
    if (!mcpSelectable || !mcpOpen) return;
    let cancelled = false;
    setMcpFailed(false);
    const load = async () => {
      try {
        const listed = await mcpCandidates(provider, mcpCwd);
        if (cancelled) return;
        setMcpData(listed);
        // 估算大小要在 Server 所在电脑上起进程：没有管理权的设备只列出来
        if (!canManage) return;
        setMcpMeasuring(true);
        const measured = await mcpCandidates(provider, mcpCwd, true);
        if (!cancelled) setMcpData(measured);
      } catch {
        if (!cancelled) setMcpFailed(true);
      } finally {
        if (!cancelled) setMcpMeasuring(false);
      }
    };
    // 手输目录时等停下来再读
    const timer = window.setTimeout(() => void load(), 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [canManage, mcpCandidates, mcpCwd, mcpOpen, mcpSelectable, provider]);

  const submit = async () => {
    setSubmitting(true);
    setError(undefined);
    const created: string[] = [];
    try {
      // 逐个创建：某一个失败（比如重名）就停下，已经启动的照常显示
      for (const agentName of batchNames) {
        const agent = await local.create({
          provider,
          name: agentName,
          access,
          ...(rejoin ? { rejoinParticipantId: rejoin.participantId } : {}),
          ...(access === "read-only" ? {} : { cwd: cwd.trim() }),
          ...(model ? { model } : {}),
          ...(mcpSelectable && mcpDisabled.size > 0 ? { mcpDisabled: [...mcpDisabled] } : {}),
        });
        created.push(agent.id);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (created.length) {
        setLaunchedIds(created);
        onLaunched?.();
      }
      setSubmitting(false);
    }
  };

  const submitButton = (
    <Button
      type="submit"
      form={formId}
      variant="primary"
      block={!submitSlot}
      disabled={
        submitting ||
        !canManage ||
        !name.trim() ||
        Boolean(nameTaken) ||
        (info !== undefined && (!info.installed || Boolean(info.tooOld)))
      }
    >
      {submitting
        ? t("正在启动…")
        : rejoin
          ? t("确认重新接入")
          : local.mode === "device"
            ? t("在 {0} 上启动", { 0: local.hostLabel ?? t("Server 所在电脑") })
            : t("在本机启动")}
      {!submitting && count > 1 ? ` ×${count}` : ""}
    </Button>
  );

  return (
    <div className="local-launch">
      {launchedAgents.length > 0 && (
        <div className="local-launch-results">
          {launchedAgents.map((launched) => (
            <div
              key={launched.id}
              className={`local-launch-result ${launched.status}`}
              role="status"
            >
              {launched.status === "running" ? (
                <p>
                  <strong>{launched.name}</strong> {t("已上线，在消息里输入")}{" "}
                  <code>@{launched.name}</code> {t("试试。")}
                </p>
              ) : launched.status === "crashed" ? (
                <p>
                  <strong>{launched.name}</strong> {t("启动失败：")}
                  {launched.lastError ?? t("请查看上方的日志")}
                </p>
              ) : (
                <p>
                  {t("正在启动")} <strong>{launched.name}</strong>
                  {t("…首次启动可能需要十几秒。")}
                </p>
              )}
            </div>
          ))}
          {error && (
            <p className="local-agent-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      {launchedAgents.length === 0 && (
        <form
          id={formId}
          className="local-launch-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="local-launch-name-row">
            <label>
              <span>{t("名称")}</span>
              <Input
                value={name}
                readOnly={Boolean(rejoin)}
                onChange={(event) => {
                  nameEditedRef.current = true;
                  setName(event.target.value);
                }}
                maxLength={32}
                required
                aria-label={t("Agent 名称")}
              />
            </label>
            {!rejoin && (
              <div className="local-launch-count">
                <span aria-hidden="true">{t("数量")}</span>
                <Stepper
                  value={count}
                  min={1}
                  max={MAX_BATCH}
                  onChange={setCount}
                  label={t("一次接入几个")}
                  disabled={submitting}
                />
              </div>
            )}
          </div>
          {count > 1 && batchNames.length > 1 && (
            <p className="local-launch-batch">
              {t("将依次启动：{0}", { 0: batchNames.join("、") })}
            </p>
          )}
          {access === "full" && (
            <p className="local-launch-warning" role="note">
              {t(
                "完全访问没有任何沙箱：Agent 可以执行你这个系统用户能做的一切，包括读写任意文件、运行命令和联网。",
              )}
            </p>
          )}
          {access !== "read-only" && (
            <div className="local-launch-cwd">
              <label>
                <span>{t("工作目录")}</span>
                <ControlRow>
                  <Input
                    value={cwd}
                    onChange={(event) => setCwd(event.target.value)}
                    placeholder={t("默认使用启动 Hive 的目录，也可输入 ~/project")}
                    required
                    aria-label={t("工作目录")}
                  />
                  <Button aria-expanded={picking} onClick={() => setPicking((current) => !current)}>
                    {t("选择…")}
                  </Button>
                </ControlRow>
              </label>
              {picking && (
                <DirectoryPicker
                  load={local.directories}
                  value={cwd}
                  onPick={(picked) => {
                    setCwd(picked);
                    setPicking(false);
                  }}
                  onClose={() => setPicking(false)}
                />
              )}
            </div>
          )}
          {mcpSelectable && (
            <Disclosure
              className="local-launch-mcp"
              onToggle={(event) => setMcpOpen((event.currentTarget as HTMLDetailsElement).open)}
              summary={
                mcpDisabled.size > 0
                  ? t("本机 MCP：已关闭 {0} 个", { 0: mcpDisabled.size })
                  : t("本机 MCP：全部加载（可选择）")
              }
            >
              <McpChecklist
                data={mcpData}
                failed={mcpFailed}
                disabled={mcpDisabled}
                measuring={mcpMeasuring}
                busy={submitting}
                onToggle={(name) =>
                  setMcpDisabled((current) => {
                    const next = new Set(current);
                    if (next.has(name)) next.delete(name);
                    else next.add(name);
                    return next;
                  })
                }
              />
              {mcpFailed && <p className="agent-mcp-hint">{t("没能读取 MCP 列表。")}</p>}
            </Disclosure>
          )}
          {beeProblem && <p className="local-agent-error">{beeProblem}</p>}
          {info && !info.installed && !beeProblem && info.error && (
            <p className="local-agent-error">
              {keepFlagsWhole(
                t("找到了 {0}，但运行 {1} 失败：{2}", {
                  0: info.path ?? info.command,
                  1: "--version",
                  2: info.error.trim().split("\n")[0]!,
                }),
              )}
            </p>
          )}
          {info && !info.installed && !beeProblem && !info.error && (
            <p className="local-agent-error">
              {local.mode === "device"
                ? t("{0} 上没有找到", { 0: local.hostLabel ?? t("Server 所在电脑") })
                : t("本机没有找到")}{" "}
              <code>{info.command}</code> {t("命令，请先安装")} {providerLabel} {t("并完成登录。")}
            </p>
          )}
          {info?.installed && info.tooOld && (
            <p className="local-agent-error">{cliTooOldText(providerLabel, info.tooOld)}</p>
          )}
          {error && (
            <p className="local-agent-error" role="alert">
              {error}
            </p>
          )}
          {nameTaken && (
            <p className="local-agent-error" role="alert">
              {t("名称 {0} 已被占用，请关闭表单并刷新成员列表。", { 0: rejoin.name })}
            </p>
          )}
          {!submitSlot && submitButton}
        </form>
      )}
      {!rejoin && (
        <Disclosure className="local-launch-command" summary={t("或复制命令，到其他终端运行")}>
          {children}
        </Disclosure>
      )}
      {submitSlot && launchedAgents.length === 0 && createPortal(submitButton, submitSlot)}
    </div>
  );
}
