/**
 * 加入别人的房间：
 * - 侧栏「加入别人的房间」按钮、桌面端菜单、superhive:// 链接都会打开同一个对话框（开关见 join-dialog-events.ts）；
 * - 粘贴邀请链接：新版桌面端在同一个面板里查清是哪台服务器、哪个房间、什么时候到期，填好名字、
 *   可以顺手带上本机 Agent，点一次「加入」就进去，对方页面上不用再填名字（见 apps/desktop/src/remote-join.ts）。
 *   老版本桌面端、对方是老版本 Hive、连不上时照旧打开链接，由对方页面问名字；浏览器里开新标签页；
 * - 粘贴房主登录链接（自己那台 Hive「在其他设备登录」里复制的 `/?login=`）：桌面端拿票换成房主设备，
 *   换掉这台电脑在那边原来的访客身份，再打开；名字不能用当访客时的那个（对方按名字认人，用它还算访客）；
 * - 粘贴接入命令或 superhive://agent-join：选一个本机 Agent，由本机 Hive 在后台把它带进去；
 * - 嵌在主窗口右边的别人的房间里点「带入我的 Agent」（桌面端转来，见 BringAgentDialog）：一个面板选本机 Agent、
 *   名字默认就用它的，点「带进去」由桌面端拿你在那边的访客身份要一个接入凭证，再交给本机 Hive 带进去；
 * - 桌面端侧栏列出打开过的别人的服务器和里面的房间（remote-servers-list.tsx），点一下切过去；
 * - 附近的 SuperHive（nearby.tsx 的 NearbyKnockSection）：向同一个网络里开着「允许别人申请加入」的 Hive 申请，
 *   对方核对配对码批准后，链接和名字自动填好，接着走上面的一个面板加入。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { LocalAgent, NearbyOutgoingKnock } from "@superhive/protocol";
import { t } from "./i18n";
import { Button, IconButton } from "./button";
import { Icon } from "./app-icons";
import { Input, TextArea } from "./input";
import { Checkbox } from "./checkbox";
import { Select, type SelectOption } from "./select";
import { agentProviderLabel } from "./agent-setup";
import { copyTextToClipboard } from "./clipboard";
import { formatDeadline } from "./access-api";
import { storedRemoteJoinNameKey, storedUsernameKey } from "./app-storage";
import {
  desktopBridge,
  ipcMessage,
  sanitizeBringAgentRequest,
  sanitizeJoinResult,
  sanitizeJoinView,
  type DesktopBringAgentRequest,
  type DesktopJoinError,
  type DesktopJoinRequest,
  type DesktopJoinView,
} from "./desktop-bridge";
import { onJoinDialogRequest } from "./join-dialog-events";
import { parseJoinInput, type JoinTarget } from "./join-link";
import { LocalApiError, type LocalAgentsState } from "./local-agents";
import { NearbyKnockSection } from "./nearby";
import { Pressable } from "./pressable";
import { notifyGuestRoomsChanged, type GuestRoomsApi } from "./guest-rooms-api";
import { openPendingTab, type PendingTab } from "./pending-tab";

export { openJoinDialog } from "./join-dialog-events";

type AgentTarget = Extract<JoinTarget, { kind: "agent" }>;
type DialogState =
  | { kind: "paste"; initial?: string; fromLink?: boolean }
  /** fromPaste：从粘贴面板「下一步」过来的，可以「返回」；superhive:// 链接唤起的只有「取消」 */
  | { kind: "agent"; target: AgentTarget; fromPaste?: boolean }
  | { kind: "bring"; request: DesktopBringAgentRequest };

function fromDesktop(request: DesktopJoinRequest): DialogState | undefined {
  if (request.kind === "room") return { kind: "paste" };
  const target = parseJoinInput(
    `superhive://agent-join?${new URLSearchParams({
      server: request.server,
      ...(request.roomId ? { room: request.roomId } : {}),
      name: request.name,
      token: request.token,
    }).toString()}`,
  );
  return target?.kind === "agent" ? { kind: "agent", target } : undefined;
}

/** 挂在页面上一次：监听打开请求，渲染对话框 */
export function JoinRemoteHost({
  local,
  nearby,
}: {
  local: LocalAgentsState;
  /** 房主页面：面板里列出附近的 SuperHive，可以直接申请加入 */
  nearby?: { base: string; authToken: string };
}) {
  const [state, setState] = useState<DialogState>();
  useEffect(() => {
    const offDialog = onJoinDialogRequest((request) => setState({ kind: "paste", ...request }));
    const remote = desktopBridge()?.remote;
    const off = remote?.onJoinRequest((request) => {
      const next = fromDesktop(request);
      if (next) setState(next);
    });
    // 登记了桌面端才让嵌着的对方页面把「带入我的 Agent」交过来（见 preload 的 onBringAgent）
    const offBring = remote?.onBringAgent?.((value) => {
      const request = sanitizeBringAgentRequest(value);
      if (request) setState({ kind: "bring", request });
    });
    return () => {
      offDialog();
      off?.();
      offBring?.();
    };
  }, []);
  if (!state) return null;
  const close = () => setState(undefined);
  if (state.kind === "bring")
    return (
      <BringAgentDialog
        // 又点了一次（可能是别的房间）：换成新的，前面选的不留
        key={`${state.request.origin}#${state.request.roomId}`}
        request={state.request}
        local={local}
        onClose={close}
      />
    );
  return state.kind === "agent" ? (
    <AgentJoinDialog
      target={state.target}
      local={local}
      onClose={close}
      {...(state.fromPaste ? { onBack: () => setState({ kind: "paste" }) } : {})}
    />
  ) : (
    <PasteDialog
      // 又来了一个链接（又点了一次 superhive://）：换成新的，前面填的不留
      key={`${state.initial ?? ""}|${state.fromLink ? "link" : ""}`}
      initial={state.initial ?? ""}
      fromLink={state.fromLink === true}
      local={local}
      onClose={close}
      onAgent={(target) => setState({ kind: "agent", target, fromPaste: true })}
      {...(nearby ? { nearby } : {})}
    />
  );
}

function DialogFrame({
  title,
  subtitle,
  onClose,
  busy = false,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** 正在加入：Esc、点遮罩、点 × 都不关，不然结果（比如「人进去了、Agent 没带成」）会跟着面板一起没了 */
  busy?: boolean;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const dismiss = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [dismiss]);
  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭")} onClick={dismiss} />
      <div
        className="room-dialog invite-dialog join-remote-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
      >
        <header className="room-dialog-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <IconButton className="dialog-close" label={t("关闭")} onClick={dismiss} disabled={busy}>
            <Icon name="close" />
          </IconButton>
        </header>
        {children}
      </div>
    </div>
  );
}

/* ---------- 选哪个本机 Agent：「带 Agent 加入」和一个面板加入共用 ---------- */

/** 不沿用本机 Agent，直接用某个运行时（只读） */
const RUNTIME_PREFIX = "runtime:";
const AGENT_NAME = /^[\p{L}\p{N}_.-]{1,32}$/u;

function useAgentChoices(local: LocalAgentsState, active = true): SelectOption[] {
  const options = useMemo<SelectOption[]>(() => {
    const agents: SelectOption[] = local.agents.map((agent: LocalAgent) => ({
      value: agent.id,
      label: agent.name,
      description: t("沿用它的运行时、模型、工作目录和权限 · {0}", {
        0: agentProviderLabel(agent.provider),
      }),
      group: t("沿用本机 Agent 的设置"),
    }));
    const runtimes: SelectOption[] = (local.providers ?? [])
      .filter((provider) => provider.installed)
      .map((provider) => ({
        value: `${RUNTIME_PREFIX}${provider.provider}`,
        label: agentProviderLabel(provider.provider),
        description: t("只读权限，不改这台电脑上的文件"),
        group: t("直接用运行时"),
      }));
    return [...agents, ...runtimes];
  }, [local.agents, local.providers]);
  const { refreshAgents, refreshProviders, enabled } = local;
  useEffect(() => {
    if (!enabled || !active) return;
    void refreshAgents().catch(() => undefined);
    void refreshProviders().catch(() => undefined);
  }, [enabled, active, refreshAgents, refreshProviders]);
  return options;
}

/** 选中的那一项交给本机 Hive 的哪个字段 */
function agentSource(choice: string): { agentId: string } | { runtime: string } {
  return choice.startsWith(RUNTIME_PREFIX)
    ? { runtime: choice.slice(RUNTIME_PREFIX.length) }
    : { agentId: choice };
}

/** Agent 在对方房间里的名字默认用什么：沿用本机 Agent 的用它的名字，直接用运行时的是「你的名字-运行时」 */
function defaultAgentName(choice: string, local: LocalAgentsState, owner: string): string {
  const fit = (value: string) =>
    Array.from(value.replace(/[^\p{L}\p{N}_.-]+/gu, "-").replace(/^-+|-+$/g, ""))
      .slice(0, 32)
      .join("");
  if (choice.startsWith(RUNTIME_PREFIX)) {
    const runtime = choice.slice(RUNTIME_PREFIX.length);
    return fit(owner ? `${owner}-${runtime}` : runtime);
  }
  return fit(local.agents.find((agent) => agent.id === choice)?.name ?? "");
}

/** 本机 Hive 太旧、不能在后台带 Agent：给一条终端命令 */
function AgentCommandFallback({ target }: { target: Omit<AgentTarget, "kind"> }) {
  const [copied, setCopied] = useState(false);
  const command = `npx --yes superhive@latest join --server ${target.server}${
    target.roomId ? ` --room ${target.roomId}` : ""
  } --name ${target.name} --token ${target.token}`;
  return (
    <div className="invite-created" role="status">
      <strong>{t("本机 Hive 版本较旧，不能在后台加入。可以在终端里运行：")}</strong>
      <code>{command}</code>
      <Button
        size="sm"
        className="invite-created-copy"
        onClick={() =>
          void copyTextToClipboard(command).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? t("已复制") : t("复制命令")}
      </Button>
    </div>
  );
}

/** 本机 Hive 在后台带 Agent 加入失败时的说明；本机 Hive 太旧（没有这个接口）回 undefined，改给终端命令 */
function localJoinProblem(reason: unknown, name: string, host: string): string | undefined {
  if (reason instanceof LocalApiError && reason.status === 404) return undefined;
  if (reason instanceof LocalApiError && reason.code === "REMOTE_JOIN_RUNNING")
    return t("{0} 已经在 {1} 里了。", { 0: name, 1: host });
  return reason instanceof Error ? reason.message : String(reason);
}

/* ---------- 一个面板加入：粘贴邀请链接（或 superhive:// 唤起） ---------- */

type Inspection =
  | { status: "loading"; url: string }
  | { status: "ready"; url: string; view: DesktopJoinView }
  | { status: "failed"; url: string };

/**
 * 桌面端去对方服务器上查这个链接；地址一变就重查，旧的结果作废。粘贴、打字时等一下再查；
 * 从链接唤起的第一次马上查
 */
function useJoinInspection(
  url: string | undefined,
  immediate: boolean,
  inspector: ((url: string) => Promise<unknown>) | undefined,
): Inspection | undefined {
  const [inspection, setInspection] = useState<Inspection>();
  const first = useRef(immediate);
  const inspectRef = useRef(inspector);
  inspectRef.current = inspector;
  useEffect(() => {
    const inspect = inspectRef.current;
    if (!url || !inspect) return;
    let cancelled = false;
    // 每查一次桌面端都要开一个看不见的页面（最长等 8 秒）：粘贴的整条邀请链接很快查，手打的地址多等一会儿
    const delay = first.current ? 0 : url.includes("invite=") ? 300 : 800;
    first.current = false;
    const timer = window.setTimeout(() => {
      void inspect(url).then(
        (value) => {
          if (cancelled) return;
          const view = sanitizeJoinView(value);
          setInspection(view ? { status: "ready", url, view } : { status: "failed", url });
        },
        () => {
          if (!cancelled) setInspection({ status: "failed", url });
        },
      );
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [url]);
  if (!url) return undefined;
  // 查回来的是别的地址（刚改了链接）：这个地址还在查
  return inspection?.url === url ? inspection : { status: "loading", url };
}

/** 人在对方房间里的名字出了问题 */
function joinErrorText(error: DesktopJoinError, host: string, username: string): string {
  switch (error.code) {
    case "USERNAME_TAKEN":
      return t("{0} 这个名字在对方房间里已经有人用了，换一个吧。", { 0: username });
    case "INVALID_NAME":
      return t("名字只能用字母、数字、下划线、点和短横线，最多 32 个字。");
    case "INVITE_EXPIRED":
      return t("这个邀请已经过期，请向对方要一个新的。");
    case "INVITE_REVOKED":
      return t("这个邀请已被对方撤销。");
    case "INVITE_INVALID":
      return t("这个邀请链接无效，可能没复制完整。请向对方要一个新的。");
    case "UNREACHABLE":
      return t("连不上 {0}，请检查网络后再试。", { 0: host });
    case "STORAGE":
      return t(
        "已经用 {0} 加入了，但身份没能存进对方的页面。点「打开链接」，在对方页面上换一个名字加入。",
        { 0: username },
      );
    case "LOGIN_INVALID":
      return t(
        "这个登录链接用不了了：它 5 分钟内有效，只能用一次。请在运行 Hive 的那台电脑上点左下角头像 →「在其他设备登录」→「显示登录二维码」，复制新的链接再粘贴。",
      );
    case "GUEST_NAME":
      return t(
        "{0} 是你在 {1} 上当访客时的名字，用它进去还算访客。换一个，比如你在运行 Hive 的那台电脑上用的名字。",
        { 0: username, 1: host },
      );
    default:
      // 只有对方服务器给的原话会带 message：标明是谁说的，别当成本机的提示
      return error.message
        ? t("对方服务器说：{0}", { 0: error.message })
        : t("没能加入，请再试一次。");
  }
}

/** 人加入了、Agent 没带进去 */
function agentErrorText(error: DesktopJoinError): string {
  switch (error.code) {
    case "USERNAME_TAKEN":
      return t("这个名字在对方房间里已经有人用了，换一个再试。");
    case "INVALID_NAME":
      return t("名字只能用字母、数字、下划线、点和短横线，最多 32 个字。");
    case "UNSUPPORTED":
      return t("对方的 Hive 版本较旧，进房间后用「带入我的 Agent」。");
    case "GUEST_ONLY":
      return t("你在对方那里是房主，进房间后用「接入 Agent」。");
    case "UNREACHABLE":
      return t("连不上对方的服务器，请检查网络后再试。");
    case "NOT_IN_ROOM":
      return t("你现在进不了这个房间（可能被移出了），Agent 也带不进去。");
    default:
      return error.message
        ? t("对方服务器说：{0}", { 0: error.message })
        : t("没能带进去，请再试一次。");
  }
}

/** 人加入了，Agent 没带进去：面板留着，给「打开房间」和「重新带 Agent」 */
type Joined = {
  openUrl: string;
  roomId?: string;
  agentName: string;
  problem?: string;
  /** 本机 Hive 太旧：给终端命令 */
  fallback?: Omit<AgentTarget, "kind">;
};

function PasteDialog({
  initial,
  fromLink,
  local,
  onClose,
  onAgent,
  nearby,
}: {
  initial: string;
  fromLink: boolean;
  local: LocalAgentsState;
  onClose: () => void;
  onAgent: (target: AgentTarget) => void;
  nearby?: { base: string; authToken: string };
}) {
  const [text, setText] = useState(initial);
  /** 附近的 Hive 批准了申请：链接已经填好，名字定死成申请时的（对方只认这个名字），查完就自己加入 */
  const [approved, setApproved] = useState<{ url: string; name: string }>();
  const [autoJoinUrl, setAutoJoinUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState<Joined>();
  /** 换了邀请、身份却存不进对方页面的链接：再走面板只会在对方房间里多占一个名字，改成照原来的方式打开 */
  const [storageFailedUrl, setStorageFailedUrl] = useState<string>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const remote = desktopBridge()?.remote;
  /**
   * 浏览器里（网页版）由本机 Hive 代查、代换邀请，点开时带交接码，对方页面不用再填名字。
   * 房主登录链接不走这里：照旧在新标签页打开，由对方页面自己登录
   */
  const viaHive: GuestRoomsApi | undefined =
    !remote && local.ownerAccess ? local.guestRooms : undefined;
  const joiner =
    remote?.inspect && remote.join ? { inspect: remote.inspect, join: remote.join } : viaHive;
  const target = parseJoinInput(text);
  const roomTarget = target?.kind === "room" ? target : undefined;
  const panel = Boolean(joiner) && !(viaHive && roomTarget?.hasLogin);
  const inspection = useJoinInspection(
    panel ? roomTarget?.url : undefined,
    fromLink,
    joiner?.inspect,
  );
  const view = inspection?.status === "ready" ? inspection.view : undefined;
  const identity = view?.identity;
  const canJoinWithName = identity?.kind === "invite" && identity.state === "valid";
  /** 房主登录链接：点了换成房主设备，也要填名字 */
  const ownerLogin = identity?.kind === "ownerLogin" ? identity : undefined;
  /** 在那边当访客时的名字：房主登录不能再用它（对方按名字认人，用它进去还算访客） */
  const guestName = ownerLogin?.previous?.username;
  const asksName = canJoinWithName || ownerLogin !== undefined;
  const joinable = canJoinWithName || identity?.kind === "guest" || ownerLogin !== undefined;
  const previous = identity?.kind === "invite" ? identity.previous : undefined;
  const storageFailed = roomTarget !== undefined && storageFailedUrl === roomTarget.url;
  const boundName = approved && roomTarget?.url === approved.url ? approved.name : undefined;

  // 名字：上次在这台服务器上用的 → 在这台 Hive 里用的名字 → 上次加入别人房间时填的；人改过就不再替他填。
  // 跟着 view 在同一帧算出来：要是等 effect 再填，查完的第一帧名字是空的、输入框展开，下一帧又收起，
  // 从链接唤起时放进去的焦点就跟着掉到 body（rd-mini-bee review）
  const [typedName, setTypedName] = useState<string>();
  const isGuestName = (value: string | null | undefined) =>
    Boolean(guestName && value?.trim().toLocaleLowerCase() === guestName.toLocaleLowerCase());
  const defaultName = view
    ? ownerLogin
      ? // 房主登录：当访客时的名字不拿来当默认
        ([
          view.lastName,
          localStorage.getItem(storedUsernameKey),
          localStorage.getItem(storedRemoteJoinNameKey),
        ].find((value): value is string => Boolean(value) && !isGuestName(value)) ?? "")
      : (view.lastName ??
        localStorage.getItem(storedUsernameKey) ??
        localStorage.getItem(storedRemoteJoinNameKey) ??
        "")
    : "";
  const name = typedName ?? defaultName;
  const nameIsGuest = ownerLogin !== undefined && isGuestName(name);
  /**
   * 名字默认不出输入框，只写「用 xx 加入」和「改名」：现成的名字能用就不用再确认一遍。
   * 点了「改名」、名字不合规、对方说名字被占了才展开输入框
   */
  const [editingName, setEditingName] = useState(false);
  const nameReady = AGENT_NAME.test(name.trim()) && !nameIsGuest;
  const showNameInput = boundName === undefined && (editingName || !nameReady);
  const focusName = useRef(false);
  useEffect(() => {
    if (!showNameInput || !focusName.current) return;
    focusName.current = false;
    nameRef.current?.focus();
  }, [showNameInput]);
  const editName = () => {
    focusName.current = true;
    setEditingName(true);
  };

  // 带 Agent：本机 Hive 能管 Agent、有能选的才给；房主登录不给（房主在自己那边用「接入 Agent」）
  const canBring =
    local.enabled === true && local.canManage && (canJoinWithName || identity?.kind === "guest");
  const options = useAgentChoices(local, canBring);
  const [bring, setBring] = useState(false);
  const [choice, setChoice] = useState("");
  const selected = choice || options[0]?.value || "";
  const ownerName = identity?.kind === "guest" ? identity.username : name.trim();
  const [agentName, setAgentName] = useState("");
  const agentNameEdited = useRef(false);
  const suggestedAgentName = selected ? defaultAgentName(selected, local, ownerName) : "";
  const effectiveAgentName = agentNameEdited.current ? agentName : suggestedAgentName;

  useEffect(() => {
    if (fromLink) return;
    inputRef.current?.focus();
  }, [fromLink]);
  // 从链接唤起：链接已经填好，查完以后焦点放到名字框上；名字收着（现成的能用）就放到「加入」上，回车就进
  const primaryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!fromLink || !asksName) return;
    (showNameInput ? nameRef : primaryRef).current?.focus();
  }, [fromLink, asksName, showNameInput]);

  const host = roomTarget ? new URL(roomTarget.origin).host : "";

  /**
   * 浏览器里点的那一刻先开的空白标签页（地址要等本机 Hive 回来才知道，那时再开会被拦）：
   * 打开房间时跳过去，这次没用上就关掉
   */
  const tabRef = useRef<PendingTab | undefined>(undefined);
  /** 照原来的方式打开链接：对方页面自己问名字（老版本、连不上、没有邀请、房主） */
  const openPlain = async (url: string) => {
    if (remote) {
      if (!(await remote.open(url))) throw new Error(t("这个地址打不开。"));
    } else if (tabRef.current) {
      tabRef.current.navigate(url);
      tabRef.current = undefined;
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };
  /** 人已经进去了的房间再打开一次：本机 Hive 代加入的要一个新的交接码（原来那个只能用一次、60 秒就过期） */
  const openJoined = async (current: Joined) => {
    if (viaHive && current.roomId) {
      const fresh = await viaHive
        .open(new URL(current.openUrl).origin, current.roomId)
        .catch(() => undefined);
      return openPlain(fresh?.url ?? current.openUrl);
    }
    return openPlain(current.openUrl);
  };

  /** 交给本机 Hive 带 Agent 进去；没带成时返回要显示的问题 */
  const bringAgent = async (
    agent: Omit<AgentTarget, "kind">,
  ): Promise<Pick<Joined, "problem" | "fallback">> => {
    try {
      await local.joinRemote({ ...agent, ...agentSource(selected) });
      return {};
    } catch (reason) {
      const problem = localJoinProblem(reason, agent.name, host);
      return problem ? { problem } : { fallback: agent };
    }
  };

  /** 人已经进去了：有 Agent 的问题就留在面板上说，没有就打开房间、关掉面板 */
  const finish = async (next: Joined) => {
    // 本机 Hive 记下了这个房间：侧栏马上拉一次
    if (viaHive) notifyGuestRoomsChanged();
    if (next.problem || next.fallback) {
      setJoined(next);
      return;
    }
    await openPlain(next.openUrl);
    onClose();
  };

  const join = async () => {
    if (!roomTarget || !joiner || !view) return;
    const username = name.trim();
    const withAgent = bring && canBring && Boolean(selected);
    const agentLabel = effectiveAgentName.trim();
    if (withAgent && !AGENT_NAME.test(agentLabel)) {
      setError(t("Agent 的名字只能用字母、数字、下划线、点和短横线，最多 32 个字。"));
      return;
    }
    const raw = await joiner.join({
      url: roomTarget.url,
      ...(asksName ? { username } : {}),
      ...(withAgent ? { agentName: agentLabel } : {}),
    });
    const result = sanitizeJoinResult(raw, view.origin);
    if (result.status === "failed") {
      if (ownerLogin) {
        // 登录票只能用一次：不照原来的方式带着它打开（对方页面会再用一次，也会把票放进地址里）
        setError(
          result.code === "STORAGE"
            ? t(
                "登录成功了，但没能存进 {0} 的页面。请在运行 Hive 的那台电脑上再生成一个登录链接，重新粘贴。",
                { 0: host },
              )
            : result.code === "UNSUPPORTED"
              ? t("{0} 的 Hive 版本较旧，不能在这里用登录链接。", { 0: host })
              : joinErrorText(result, host, username),
        );
        if (result.code === "GUEST_NAME" || result.code === "INVALID_NAME") {
          if (showNameInput) nameRef.current?.focus();
          else editName();
        }
        return;
      }
      // 对方其实是老版本：照原来的方式打开，在对方页面上填名字
      if (result.code === "UNSUPPORTED") {
        await openPlain(roomTarget.url);
        // 本机 Hive 代加入时已经把房间记进侧栏了
        if (viaHive) notifyGuestRoomsChanged();
        onClose();
        return;
      }
      setError(joinErrorText(result, host, username));
      if (result.code === "STORAGE") setStorageFailedUrl(roomTarget.url);
      if (result.code === "USERNAME_TAKEN" || result.code === "INVALID_NAME") {
        // 收着的名字也要展开，好改
        if (showNameInput) nameRef.current?.focus();
        else editName();
      }
      return;
    }
    if (result.identity.kind === "guest") {
      localStorage.setItem(storedRemoteJoinNameKey, result.identity.username);
    }
    const base: Joined = {
      openUrl: result.openUrl,
      ...(result.identity.kind === "guest" ? { roomId: result.identity.roomId } : {}),
      agentName: agentLabel,
    };
    if (!withAgent) return finish(base);
    if (result.agentError) return finish({ ...base, problem: agentErrorText(result.agentError) });
    if (!result.agent) return finish({ ...base, problem: t("没能带进去，请再试一次。") });
    return finish({ ...base, ...(await bringAgent(result.agent)) });
  };

  /** 人已经进去了，只重新带 Agent */
  const retryAgent = async (current: Joined) => {
    if (!joiner || !view) return;
    const agentLabel = effectiveAgentName.trim();
    if (!AGENT_NAME.test(agentLabel)) {
      setError(t("Agent 的名字只能用字母、数字、下划线、点和短横线，最多 32 个字。"));
      return;
    }
    const result = sanitizeJoinResult(
      await joiner.join({ url: current.openUrl, agentName: agentLabel }),
      view.origin,
    );
    if (result.status === "failed") {
      setJoined({ ...current, agentName: agentLabel, problem: joinErrorText(result, host, "") });
      return;
    }
    const outcome: Pick<Joined, "problem" | "fallback"> = result.agentError
      ? { problem: agentErrorText(result.agentError) }
      : result.agent
        ? await bringAgent(result.agent)
        : { problem: t("没能带进去，请再试一次。") };
    await finish({
      openUrl: current.openUrl,
      agentName: agentLabel,
      ...(current.roomId ? { roomId: current.roomId } : {}),
      ...outcome,
    });
  };

  /** 附近的 Hive 批准了：填好链接和名字，要带 Agent 就勾上，查完这个链接自己接着加入 */
  const onKnockApproved = useCallback((knock: NearbyOutgoingKnock & { url: string }) => {
    setText(knock.url);
    setTypedName(knock.name);
    setApproved({ url: knock.url, name: knock.name });
    setBring(Boolean(knock.wantAgents && knock.allowAgents));
    setError(undefined);
    setAutoJoinUrl(knock.url);
  }, []);

  const run = async (work: () => Promise<void>, options: { opensTab?: boolean } = {}) => {
    // 浏览器里这一下要打开房间：空白标签页在点的这一刻开好，等本机 Hive 回来再跳过去
    if (options.opensTab && !remote) tabRef.current = openPendingTab();
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (reason) {
      setError(ipcMessage(reason));
    } finally {
      tabRef.current?.close();
      tabRef.current = undefined;
      setBusy(false);
    }
  };
  /** 对方老版本、连不上：照原来的方式打开链接，本机 Hive 照样把房间记进侧栏（只有房间，没有身份） */
  const rememberPlain = async (url: string) => {
    if (!viaHive) return;
    await viaHive.remember(url).catch(() => undefined);
    notifyGuestRoomsChanged();
  };

  const submit = () => {
    if (joined) return run(() => retryAgent(joined), { opensTab: true });
    if (!target) {
      setError(t("没认出来。请粘贴对方发来的邀请链接，或者「带入我的 Agent」生成的接入命令。"));
      return;
    }
    if (target.kind === "agent") {
      onAgent(target);
      return;
    }
    if (storageFailed) {
      return run(
        async () => {
          await openPlain(target.url);
          onClose();
        },
        { opensTab: true },
      );
    }
    if (panel && joinable) return run(join, { opensTab: true });
    const legacy = identity?.kind === "unknown" || inspection?.status === "failed";
    return run(
      async () => {
        await openPlain(target.url);
        // 只记带邀请的：查不到的随手一个网址（比如 github 的 #readme）不是谁的房间
        if (legacy && target.hasInvite && !target.hasLogin) void rememberPlain(target.url);
        onClose();
      },
      { opensTab: true },
    );
  };

  // 对方能让一个身份进好几个房间、名字也没改：只是把这个房间加到原来的身份上，不算换身份
  const keepsIdentity = Boolean(
    previous?.multiRoom &&
    name.trim().toLocaleLowerCase() === previous.username.toLocaleLowerCase(),
  );
  /** 这台电脑在对方那边已经有别的名字的身份：加入就换成新身份，原来进过的房间要重新要邀请 */
  const replacesIdentity = canJoinWithName && previous !== undefined && !keepsIdentity;

  // 批准回来的链接查完了：能在面板里加入就直接加入；浏览器里要人点（新标签页要人点才开得了），查不到也等人点。
  // 会换掉原来的身份时也等人点：「换成新身份加入」和那句提醒要让人看到（rd-mini-bee review）
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const autoJoinReady =
    autoJoinUrl !== undefined &&
    roomTarget?.url === autoJoinUrl &&
    !busy &&
    (!panel || inspection?.status !== "loading");
  useEffect(() => {
    if (!autoJoinReady) return;
    setAutoJoinUrl(undefined);
    if (panel && joinable && view && !replacesIdentity) void submitRef.current();
    else primaryRef.current?.focus();
  }, [autoJoinReady, panel, joinable, view, replacesIdentity]);

  const checking = panel && roomTarget !== undefined && inspection?.status === "loading";
  // 带着登录票、却没查出能用它（连不上、对方太旧）：不照原来的方式打开，免得票被放进对方页面的地址
  const loginUnusable =
    panel &&
    roomTarget?.hasLogin === true &&
    identity !== undefined &&
    identity.kind !== "ownerLogin" &&
    identity.kind !== "owner";
  const blocked = storageFailed
    ? false
    : identity?.kind === "invite" && identity.state !== "valid"
      ? true
      : loginUnusable || (asksName && (!name.trim() || nameIsGuest));
  const primaryLabel = busy
    ? t("正在加入…")
    : storageFailed
      ? t("打开链接")
      : target?.kind === "agent"
        ? t("下一步")
        : ownerLogin
          ? t("以房主身份打开")
          : panel && roomTarget && identity && identity.kind !== "invite" && !joinable
            ? t("打开")
            : replacesIdentity
              ? t("换成新身份加入")
              : t("加入");

  return (
    <DialogFrame
      title={t("加入别人的房间")}
      subtitle={
        fromLink
          ? t("这是从链接打开的。先确认服务器和房间没错，再点「加入」。")
          : t("粘贴对方发来的邀请链接，或者对方房间里「带入我的 Agent」生成的接入命令。")
      }
      onClose={onClose}
      busy={busy}
    >
      <form
        className="room-dialog-body"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {joined ? (
          <JoinedAgentProblem joined={joined} host={host} />
        ) : (
          <>
            <label className="room-field">
              <span>{t("邀请链接或接入命令")}</span>
              <TextArea
                ref={inputRef}
                monospace
                rows={fromLink ? 2 : 3}
                value={text}
                spellCheck={false}
                placeholder="http://192.168.1.8:8787/#room?invite=hvi_…"
                onChange={(event) => {
                  setText(event.target.value);
                  setError(undefined);
                }}
              />
              <small>
                {target?.kind === "agent"
                  ? t(
                      "这是带 Agent 加入的命令：下一步选一个本机 Agent，由这台电脑在后台把它带进去。",
                    )
                  : roomTarget
                    ? checking
                      ? t("正在向 {0} 查这个邀请…", { 0: host })
                      : panel && inspection?.status === "failed"
                        ? t("没查到这个链接的情况，可以先打开看看。")
                        : remote?.show
                          ? t("会在这个窗口里打开 {0} 的房间，左边的房间列表不变。", { 0: host })
                          : remote
                            ? t("会在单独的窗口里打开 {0} 的房间，和本机的房间分开。", { 0: host })
                            : t("会在新标签页里打开 {0} 的房间。", { 0: host })
                    : t("链接在对方的「邀请成员」里生成；没有邀请的话，对方的服务器会要求登录。")}
              </small>
            </label>
            {view && (
              <JoinSummary view={view} keepsIdentity={keepsIdentity} viaHive={Boolean(viaHive)} />
            )}
            {asksName &&
              (showNameInput ? (
                <label className="room-field">
                  <span>{ownerLogin ? t("你在那边用的名字") : t("你在对方房间里的名字")}</span>
                  <Input
                    ref={nameRef}
                    value={name}
                    maxLength={32}
                    autoComplete="nickname"
                    spellCheck={false}
                    placeholder={t("例如 alice")}
                    onChange={(event) => {
                      // 打了字就算在改：不然名字从空的变成能用的那一下，输入框会收起来
                      setEditingName(true);
                      setTypedName(event.target.value);
                      setError(undefined);
                    }}
                  />
                  <small>
                    {ownerLogin
                      ? guestName
                        ? t(
                            "用你在运行 Hive 的那台电脑上的名字。{0} 是你当访客时的名字，用它进去还算访客。",
                            { 0: guestName },
                          )
                        : t("用你在运行 Hive 的那台电脑上的名字，房间里的人会看到它。")
                      : t("对方房间里的人会看到这个名字。")}
                  </small>
                </label>
              ) : (
                <div className="room-field join-remote-name">
                  <span>{ownerLogin ? t("你在那边用的名字") : t("你在对方房间里的名字")}</span>
                  <p className="join-remote-name-row">
                    <strong>{boundName ?? name.trim()}</strong>
                    {boundName === undefined && (
                      <Button size="sm" variant="link" onClick={editName}>
                        {t("改名")}
                      </Button>
                    )}
                  </p>
                  <small>
                    {boundName !== undefined
                      ? t("对方批准的是这个名字，换不了。")
                      : ownerLogin
                        ? t("以房主身份用这个名字，房间里的人会看到它。")
                        : typedName === undefined && view?.lastName
                          ? // 有上次的名字不代表还是原来的身份（老版本对方没有 multiRoom、原来的会话过期了）：
                            // 只有真的接着用原来的身份时才这么说，不然和上面「换成新身份」的提醒说反
                            keepsIdentity
                            ? t("上次在这台服务器上用的就是这个名字，接着用还是原来的身份。")
                            : t("上次在这台服务器上用的名字，对方房间里的人会看到它。")
                          : t("就用你现在的名字，对方房间里的人会看到它。")}
                  </small>
                </div>
              ))}
            {canBring && options.length > 0 && (
              <div className="join-remote-agent">
                <label className="join-remote-check">
                  <Checkbox checked={bring} onChange={(event) => setBring(event.target.checked)} />
                  {t("同时带上我的 Agent")}
                </label>
                {bring && (
                  <AgentFields
                    options={options}
                    selected={selected}
                    onSelect={(value) => {
                      setChoice(value);
                      setError(undefined);
                    }}
                    agentName={effectiveAgentName}
                    onAgentName={(value) => {
                      agentNameEdited.current = true;
                      setAgentName(value);
                      setError(undefined);
                    }}
                  />
                )}
              </div>
            )}
            {nearby && (
              <NearbyKnockSection
                base={nearby.base}
                authToken={nearby.authToken}
                defaultName={
                  localStorage.getItem(storedUsernameKey) ??
                  localStorage.getItem(storedRemoteJoinNameKey) ??
                  ""
                }
                onApproved={onKnockApproved}
              />
            )}
          </>
        )}
        {joined && (
          <AgentFields
            options={options}
            selected={selected}
            onSelect={setChoice}
            agentName={effectiveAgentName}
            onAgentName={(value) => {
              agentNameEdited.current = true;
              setAgentName(value);
            }}
          />
        )}
        {error && (
          <p className="room-dialog-error" role="alert">
            {error}
          </p>
        )}
        <footer className="room-dialog-footer dialog-actions">
          {joined ? (
            <>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(
                    async () => {
                      await openJoined(joined);
                      onClose();
                    },
                    { opensTab: true },
                  )
                }
              >
                {t("先打开房间")}
              </Button>
              <Button type="submit" variant="primary" disabled={busy || !selected}>
                {busy ? t("正在带进去…") : t("重新带 Agent")}
              </Button>
            </>
          ) : (
            <>
              <Button onClick={onClose}>{t("取消")}</Button>
              <Button
                ref={primaryRef}
                type="submit"
                variant="primary"
                disabled={busy || !text.trim() || checking || blocked}
              >
                {primaryLabel}
              </Button>
            </>
          )}
        </footer>
      </form>
    </DialogFrame>
  );
}

/** 这个链接会把你带到哪里：服务器、房间、到期时间、用什么身份进去 */
function JoinSummary({
  view,
  keepsIdentity = false,
  viaHive = false,
}: {
  view: DesktopJoinView;
  /** 名字没改、对方能让一个身份进好几个房间：这个房间加到原来的身份上 */
  keepsIdentity?: boolean;
  /** 浏览器里由本机 Hive 代查的：连不上说的是本机 Hive 连不上，浏览器自己可能连得上 */
  viaHive?: boolean;
}) {
  const identity = view.identity;
  const roomId =
    (identity.kind === "invite" || identity.kind === "guest" ? identity.roomId : undefined) ??
    view.roomId;
  const roomName = identity.kind === "invite" ? identity.roomName : undefined;
  const expiresAt =
    identity.kind === "invite" || identity.kind === "guest" ? identity.expiresAt : undefined;
  const note = (() => {
    switch (identity.kind) {
      case "invite":
        if (identity.state === "expired") return t("这个邀请已经过期，请向对方要一个新的。");
        if (identity.state === "revoked") return t("这个邀请已被对方撤销。");
        if (identity.state === "invalid")
          return t("这个邀请链接无效，可能没复制完整。请向对方要一个新的。");
        if (!identity.previous) return undefined;
        if (keepsIdentity)
          return t("你在 {0} 上已经是 {1}。这个房间会加到这个身份上，原来进过的房间照旧能进。", {
            0: view.host,
            1: identity.previous.username,
          });
        return identity.previous.multiRoom
          ? t(
              "这台电脑在 {0} 上已经是 {1}。换了名字会换成新的身份，原来进过的房间要重新要邀请；名字不变就加到原来的身份上。",
              { 0: view.host, 1: identity.previous.username },
            )
          : t(
              "这台电脑在 {0} 上已经是 # {1} 的访客（{2}）。加入这个房间后换成新的身份，再进 # {1} 要重新要邀请。",
              { 0: view.host, 1: identity.previous.roomId, 2: identity.previous.username },
            );
      case "guest":
        return t("你之前以 {0} 加入过，会直接用这个身份进去。", { 0: identity.username });
      case "owner":
        return t("你是这台 Hive 的房主，会直接打开。");
      case "ownerLogin":
        return identity.previous
          ? t(
              "这是 {0} 的房主登录链接。这台电脑现在在那边是访客 {1}；点「以房主身份打开」后换成房主，Agent 能替你改代码、开任务目录，不再用访客身份。",
              { 0: view.host, 1: identity.previous.username },
            )
          : t(
              "这是 {0} 的房主登录链接。点「以房主身份打开」后，这台电脑在那边就是房主，Agent 能替你改代码、开任务目录。",
              { 0: view.host },
            );
      case "none":
        return t("链接里没有邀请。打开后，对方的服务器会要求邀请或登录。");
      case "unknown":
        return identity.reason === "unreachable"
          ? viaHive
            ? t(
                "本机 Hive 现在连不上 {0}。可以先在新标签页里打开看看，在对方页面上填名字加入；房间会记进侧栏。",
                { 0: view.host },
              )
            : t("现在连不上 {0}。可以先打开看看，连上以后在对方页面上填名字加入。", {
                0: view.host,
              })
          : viaHive
            ? t(
                "{0} 的 Hive 版本较旧，打开后在对方页面上填名字加入；房间会记进侧栏，之后点开由对方页面认出你。",
                { 0: view.host },
              )
            : t("{0} 的 Hive 版本较旧，打开后在对方页面上填名字加入。", { 0: view.host });
    }
  })();
  const problem = identity.kind === "invite" && identity.state !== "valid";
  // 加入后会丢掉这台服务器上原来的访客身份：醒目一点
  const replacing =
    (identity.kind === "invite" &&
      identity.state === "valid" &&
      identity.previous &&
      !keepsIdentity) ||
    (identity.kind === "ownerLogin" && identity.previous !== undefined);
  return (
    <div className="join-remote-summary" aria-label={t("要加入的房间")}>
      <dl>
        <div>
          <dt>{t("服务器")}</dt>
          <dd>
            <span className="join-remote-host">{view.host}</span>
            {view.serverName && <span className="join-remote-muted"> · {view.serverName}</span>}
          </dd>
        </div>
        {roomId && (
          <div>
            <dt>{t("房间")}</dt>
            <dd>
              {roomName ? `# ${roomName}` : `# ${roomId}`}
              {roomName && roomName !== roomId && (
                <span className="join-remote-muted"> · {roomId}</span>
              )}
            </dd>
          </div>
        )}
        {expiresAt !== undefined && !problem && (
          <div>
            <dt>{identity.kind === "guest" ? t("身份") : t("邀请")}</dt>
            <dd>{formatDeadline(expiresAt)}</dd>
          </div>
        )}
        {identity.kind === "ownerLogin" && (
          <div>
            <dt>{t("身份")}</dt>
            <dd>{t("房主（登录链接 5 分钟内有效，只能用一次）")}</dd>
          </div>
        )}
      </dl>
      {note && (
        <p
          className={
            problem ? "room-dialog-error" : replacing ? "join-remote-warning" : "join-remote-note"
          }
          {...(problem ? { role: "alert" } : {})}
        >
          {note}
        </p>
      )}
    </div>
  );
}

function AgentFields({
  options,
  selected,
  onSelect,
  agentName,
  onAgentName,
}: {
  options: SelectOption[];
  selected: string;
  onSelect: (value: string) => void;
  agentName: string;
  onAgentName: (value: string) => void;
}) {
  const labelId = useId();
  return (
    <>
      <div className="room-field" role="group" aria-labelledby={labelId}>
        <span id={labelId}>{t("用哪个本机 Agent")}</span>
        <Select
          value={selected}
          options={options}
          onChange={onSelect}
          aria-labelledby={labelId}
          menuMinWidth={320}
        />
      </div>
      <label className="room-field">
        <span>{t("Agent 在对方房间里的名字")}</span>
        <Input
          value={agentName}
          maxLength={32}
          spellCheck={false}
          onChange={(event) => onAgentName(event.target.value)}
        />
        <small>
          {t(
            "它只能进这个房间，你到期或被移除时一起离开。在 设置 →「这台电脑」→「带到别处的 Agent」里管理。",
          )}
        </small>
      </label>
    </>
  );
}

function JoinedAgentProblem({ joined, host }: { joined: Joined; host: string }) {
  return (
    <>
      <div className="invite-created" role="status">
        <strong>
          {joined.roomId
            ? t("你已经加入了 {0} 的 # {1}。", { 0: host, 1: joined.roomId })
            : t("你已经加入了 {0}。", { 0: host })}
        </strong>
        {joined.problem && (
          <span>{t("{0} 没带进去：{1}", { 0: joined.agentName, 1: joined.problem })}</span>
        )}
      </div>
      {joined.fallback && <AgentCommandFallback target={joined.fallback} />}
    </>
  );
}

/* ---------- 嵌着的对方页面点了「带入我的 Agent」：一个面板带进去 ---------- */

/** 带进去以后面板自己关掉之前停多久：够看清一句话，和底部提示一样长 */
export const AGENT_DONE_CLOSE_MS = 2_500;

/**
 * 带进去了：就在这个面板里说一句，一会儿自己关掉（也可以点「完成」）。
 * 不关面板改用底部提示：别人的房间开着时，桌面端把那一页摆在本机页面上面，底部提示会被它挡住
 */
function AgentOnItsWay({ text, onClose }: { text: string; onClose: () => void }) {
  const doneRef = useRef<HTMLButtonElement>(null);
  // 上层每次重画都给一个新的 onClose（本机房间有消息、状态在变时很频繁）：放进 ref，计时只在出现时开始一次，
  // 不然每重画一次就从头算、焦点也被拉回「完成」，面板一直关不掉（rd-mini-claude review）
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    doneRef.current?.focus();
    const timer = window.setTimeout(() => closeRef.current(), AGENT_DONE_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div className="room-dialog-body">
      <div className="invite-created" role="status">
        <div className="invite-created-head">
          <strong>{text}</strong>
        </div>
      </div>
      <footer className="room-dialog-footer dialog-actions">
        <Button ref={doneRef} variant="primary" onClick={onClose}>
          {t("完成")}
        </Button>
      </footer>
    </div>
  );
}

/** 桌面端没能用你在那边的身份要到接入凭证（人这一步没过，跟 Agent 无关的那些） */
function bringErrorText(error: DesktopJoinError, host: string): string {
  switch (error.code) {
    case "INVITE_INVALID":
      return t("你在 {0} 上的访客身份已经失效（到期或被移出了），带不了 Agent。", { 0: host });
    case "UNREACHABLE":
      return t("连不上 {0}，请检查网络后再试。", { 0: host });
    case "UNSUPPORTED":
      return t("{0} 的 Hive 版本较旧，这里带不进去。", { 0: host });
    default:
      return agentErrorText(error);
  }
}

/**
 * 别人的房间里点了「带入我的 Agent」：选一个本机 Agent（或直接用运行时），名字默认用它的，点「带进去」就好。
 * 桌面端拿对方页面存的访客身份去对方服务器上要一个只能进这个房间的接入凭证（joinRun，不带邀请），
 * 再交给本机 Hive 在后台带进去；成功了面板关掉，底下提示一句
 */
function BringAgentDialog({
  request,
  local,
  onClose,
}: {
  request: DesktopBringAgentRequest;
  local: LocalAgentsState;
  onClose: () => void;
}) {
  const remote = desktopBridge()?.remote;
  const options = useAgentChoices(local);
  const [choice, setChoice] = useState("");
  const selected = choice || options[0]?.value || "";
  const owner = request.username ?? localStorage.getItem(storedUsernameKey) ?? "";
  // 人改过就不再替他填；没改过时跟着选的 Agent 换
  const [typedName, setTypedName] = useState<string>();
  const name = typedName ?? (selected ? defaultAgentName(selected, local, owner) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [fallback, setFallback] = useState<Omit<AgentTarget, "kind">>();
  const [done, setDone] = useState<string>();
  const nameRef = useRef<HTMLInputElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const agentLabelId = useId();
  const room = `# ${request.roomName ?? request.roomId}`;
  const canManage = local.enabled === true && local.canManage;
  const ready = canManage && Boolean(selected) && Boolean(remote?.join) && !fallback;

  // 名字是现成的：焦点放在「带进去」上，回车就带
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || !ready) return;
    focused.current = true;
    primaryRef.current?.focus();
  }, [ready]);

  const submit = async () => {
    if (!ready || !remote?.join) return;
    const agentName = name.trim();
    if (!AGENT_NAME.test(agentName)) {
      setError(t("Agent 的名字只能用字母、数字、下划线、点和短横线，最多 32 个字。"));
      nameRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = sanitizeJoinResult(
        // exactRoom：身份进不去这个房间就不带，不往他别的房间带
        await remote.join({
          url: `${request.origin}/#${request.roomId}`,
          agentName,
          exactRoom: true,
        }),
        request.origin,
      );
      if (result.status === "failed") {
        setError(bringErrorText(result, request.host));
        return;
      }
      if (!result.agent) {
        const code = result.agentError?.code;
        setError(
          result.agentError ? agentErrorText(result.agentError) : t("没能带进去，请再试一次。"),
        );
        if (code === "USERNAME_TAKEN" || code === "INVALID_NAME") nameRef.current?.focus();
        return;
      }
      try {
        await local.joinRemote({ ...result.agent, ...agentSource(selected) });
      } catch (reason) {
        const problem = localJoinProblem(reason, result.agent.name, request.host);
        if (problem === undefined) setFallback(result.agent);
        else setError(problem);
        return;
      }
      setDone(t("{0} 正在加入 {1}，一会儿就出现在成员列表里。", { 0: result.agent.name, 1: room }));
    } catch (reason) {
      setError(ipcMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const deadline =
    request.expiresAt === undefined
      ? t("它只能进这个房间；你到期或被移除时，它也会一起离开。")
      : t("它只能进这个房间，和你一样{0}；你到期或被移除时，它也会一起离开。", {
          0: formatDeadline(request.expiresAt),
        });
  return (
    <DialogFrame
      title={t("带我的 Agent 进 {0}", { 0: room })}
      subtitle={request.serverName ? `${request.serverName} · ${request.host}` : request.host}
      onClose={onClose}
      busy={busy}
    >
      {done ? (
        <AgentOnItsWay text={done} onClose={onClose} />
      ) : (
        <form
          className="room-dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="room-field" role="group" aria-labelledby={agentLabelId}>
            <span id={agentLabelId}>{t("用哪个本机 Agent")}</span>
            {options.length ? (
              <Select
                value={selected}
                options={options}
                onChange={(value) => {
                  setChoice(value);
                  setError(undefined);
                }}
                aria-labelledby={agentLabelId}
                menuMinWidth={320}
              />
            ) : local.enabled === false || local.providers === undefined ? null : (
              <small>
                {t("这台电脑上还没有可用的 Agent 或运行时，先在「接入 Agent」里装一个。")}
              </small>
            )}
          </div>
          <label className="room-field">
            <span>{t("它在房间里的名字")}</span>
            <Input
              ref={nameRef}
              value={name}
              maxLength={32}
              spellCheck={false}
              onChange={(event) => {
                setTypedName(event.target.value);
                setError(undefined);
              }}
            />
            <small>{deadline}</small>
          </label>
          {!canManage && local.enabled !== undefined && (
            <p className="room-dialog-error" role="alert">
              {local.reason ?? t("只有在 Hive 所在的电脑上才能带本机 Agent 加入。")}
            </p>
          )}
          {error && (
            <p className="room-dialog-error" role="alert">
              {error}
            </p>
          )}
          {fallback && <AgentCommandFallback target={fallback} />}
          <footer className="room-dialog-footer dialog-actions">
            <Button onClick={onClose} disabled={busy}>
              {fallback ? t("完成") : t("取消")}
            </Button>
            {!fallback && (
              <Button
                ref={primaryRef}
                type="submit"
                variant="primary"
                disabled={busy || !ready || !name.trim()}
              >
                {busy ? t("正在带进去…") : t("带进去")}
              </Button>
            )}
          </footer>
        </form>
      )}
    </DialogFrame>
  );
}

/* ---------- 粘贴接入命令、superhive://agent-join：带 Agent 加入 ---------- */

function AgentJoinDialog({
  target,
  local,
  onClose,
  onBack,
}: {
  target: AgentTarget;
  local: LocalAgentsState;
  onClose: () => void;
  /** 从粘贴面板过来的：回去改链接 */
  onBack?: () => void;
}) {
  const host = new URL(target.server).host;
  const options = useAgentChoices(local);
  const [choice, setChoice] = useState("");
  const selected = choice || options[0]?.value || "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [fallback, setFallback] = useState(false);
  const [done, setDone] = useState<string>();
  const agentLabelId = useId();
  const room = target.roomId ? `# ${target.roomId}` : host;

  const submit = useCallback(async () => {
    if (!selected) return;
    setBusy(true);
    setError(undefined);
    try {
      await local.joinRemote({
        server: target.server,
        ...(target.roomId ? { roomId: target.roomId } : {}),
        name: target.name,
        token: target.token,
        ...agentSource(selected),
      });
      setDone(t("{0} 正在加入 {1}，一会儿就出现在成员列表里。", { 0: target.name, 1: room }));
    } catch (reason) {
      const problem = localJoinProblem(reason, target.name, host);
      if (problem === undefined) setFallback(true);
      else setError(problem);
    } finally {
      setBusy(false);
    }
  }, [local, selected, target, host, room]);

  const canManage = local.enabled === true && local.canManage;
  return (
    <DialogFrame
      title={t("带 {0} 进 {1}", { 0: target.name, 1: room })}
      subtitle={target.roomId ? host : t("{0} · 所有房间", { 0: host })}
      onClose={onClose}
      busy={busy}
    >
      {done ? (
        <AgentOnItsWay text={done} onClose={onClose} />
      ) : (
        <form
          className="room-dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="room-field" role="group" aria-labelledby={agentLabelId}>
            <span id={agentLabelId}>{t("用哪个本机 Agent")}</span>
            {options.length ? (
              <Select
                value={selected}
                options={options}
                onChange={setChoice}
                aria-labelledby={agentLabelId}
                menuMinWidth={320}
              />
            ) : local.enabled === false || local.providers === undefined ? null : (
              <small>
                {t("这台电脑上还没有可用的 Agent 或运行时，先在「接入 Agent」里装一个。")}
              </small>
            )}
          </div>
          {!canManage && local.enabled !== undefined && (
            <p className="room-dialog-error" role="alert">
              {local.reason ?? t("只有在 Hive 所在的电脑上才能带本机 Agent 加入。")}
            </p>
          )}
          {error && (
            <p className="room-dialog-error" role="alert">
              {error}
            </p>
          )}
          {fallback && <AgentCommandFallback target={target} />}
          <footer className="room-dialog-footer dialog-actions">
            <Button onClick={onBack ?? onClose} disabled={busy}>
              {onBack ? t("返回") : t("取消")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !selected || !canManage || fallback}
            >
              {busy ? t("正在带进去…") : t("带进去")}
            </Button>
          </footer>
        </form>
      )}
    </DialogFrame>
  );
}
