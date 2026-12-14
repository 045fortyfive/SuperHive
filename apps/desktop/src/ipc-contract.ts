import type { ProxyView } from "./update-install.js";
import type { BringAgentAsk, RemoteRoomView } from "./remote-rooms.js";
import type { TakeoverView } from "./version-skew.js";

/** 主进程与 preload 共用的 IPC 通道名和数据形状（preload 只引类型和常量，打包时内联） */
export const IPC = {
  terminalCreate: "superhive:terminal:create",
  terminalWrite: "superhive:terminal:write",
  terminalResize: "superhive:terminal:resize",
  terminalKill: "superhive:terminal:kill",
  /** 页面刷新后列出这个页面名下还在跑的终端 */
  terminalList: "superhive:terminal:list",
  /** 接回一个终端，拿到最近的输出用来回放 */
  terminalAttach: "superhive:terminal:attach",
  terminalData: "superhive:terminal:data",
  terminalExit: "superhive:terminal:exit",
  /** 主进程菜单「新建终端」通知页面 */
  terminalNewRequest: "superhive:terminal:new-request",
  /** 主进程菜单「最大化终端」「切换终端位置」通知页面 */
  terminalLayoutRequest: "superhive:terminal:layout-request",
  /** 网页把顶栏高度和主题颜色同步给主进程（overlay 配色、红黄绿按钮位置） */
  titlebarAppearance: "superhive:titlebar:appearance",
  /** 主进程通知页面进出全屏 */
  windowFullscreen: "superhive:window:fullscreen",
  /** preload 同步问主进程：这个页面能不能拿到桌面端能力（答本机 Hive 的地址，或 null） */
  originQuery: "superhive:origin:query",
  /** 网页首屏画好了：主进程收起启动加载画面 */
  appReady: "superhive:app:ready",
  /** 输入框「添加附件」：系统选文件窗口，起始目录是房间工作区 */
  pickFiles: "superhive:files:pick",
  /** 工作区、工作目录「选择文件夹…」：系统选文件夹窗口，网页给的路径只用作起始位置（见 folder-picker.ts） */
  pickFolder: "superhive:folder:pick",
  /** 有没有新版（主进程缓存的检查结果，没有就是 null） */
  updateGet: "superhive:update:get",
  /** 打开新版的下载地址或发布页：网页只说打开哪个，地址由主进程自己取 */
  updateOpen: "superhive:update:open",
  /** 「忽略这个版本」 */
  updateDismiss: "superhive:update:dismiss",
  /** 「下载并更新」：网页只给版本号，要下载什么由主进程从检查结果里挑 */
  updateInstall: "superhive:update:install",
  /** 「取消」下载（Windows 下载完、Squirrel 在装时不能取消） */
  updateCancel: "superhive:update:cancel",
  /** 「重启以更新」：先看有没有本机 Agent 在执行任务，有就等人选等它们做完还是立即重启 */
  updateRestart: "superhive:update:restart",
  /** 取消「等任务做完再重启」 */
  updateCancelRestart: "superhive:update:cancel-restart",
  /** 网页「检查更新」：马上查一次，结果交给网页自己显示（不弹系统对话框） */
  updateCheckNow: "superhive:update:check-now",
  /** 主进程查到新版、安装进度变了（或提示该收起）时通知页面 */
  updateChanged: "superhive:update:changed",
  /** 打开过的别人的服务器 */
  remoteList: "superhive:remote:list",
  /** 打开（或切到）别人的服务器：网页只给地址，主进程自己校验 */
  remoteOpen: "superhive:remote:open",
  /** 忘掉一个服务器（关窗口、清掉访客凭证） */
  remoteRemove: "superhive:remote:remove",
  /** 打开、关掉一台服务器的系统通知（客户端替它的页面弹的那些，见 remote-toast.ts） */
  remoteNotify: "superhive:remote:notify",
  /**
   * 在主窗口右边显示别人的房间（左侧栏不变），或切回本机房间（null）。
   * 那个服务器开着单独的窗口时照旧切到那个窗口
   */
  remoteShow: "superhive:remote:show",
  /** 本机页面右边留给别人房间的那块的位置（见 remote-embed.ts 的 EmbedFrame），没有了发 null */
  remoteFrame: "superhive:remote:frame",
  /** 右键「在新窗口打开」：在单独的窗口里打开（主窗口里嵌着的那一页收掉） */
  remoteOpenWindow: "superhive:remote:open-window",
  /** 嵌在主窗口里的对方页面点了「收起左侧栏」：本机页面切自己的左侧栏 */
  remoteSidebarToggle: "superhive:remote:sidebar-toggle",
  /** 服务器列表或窗口开关变了 */
  remoteChanged: "superhive:remote:changed",
  /** 「允许局域网设备访问」开关：读、改（改了会重启内置 Server）、状态变了时推给页面 */
  lanGet: "superhive:lan:get",
  lanSet: "superhive:lan:set",
  lanChanged: "superhive:lan:changed",
  /** 「对外访问地址」（同 hive start --public-url）：改了会交接重启内置 Server */
  lanPublicUrl: "superhive:lan:public-url",
  /** Windows 上只读检查防火墙有没有拦这个 exe */
  lanFirewall: "superhive:lan:firewall",
  /** 窗口里的 Hive 是桌面端自己起的还是连上已有的（状态栏写明，免得看到陌生房间不知道为什么） */
  serverInfo: "superhive:server:info",
  /**
   * 连着的 Server 比客户端旧：就地换成桌面端自带的（旧 Server 交接退出，本机 Agent 不下线），网页换成新 Server 的。
   * 带 { autostart: true } 时换好后打开「登录后自动打开」，终端的 hive autostart 开着就一起关掉（见 TakeoverRequest）
   */
  serverTakeover: "superhive:server:takeover",
  /** 「登录电脑后自动打开 SuperHive」：读、改、状态变了时推给页面（见 login-item.ts） */
  autostartGet: "superhive:autostart:get",
  autostartSet: "superhive:autostart:set",
  autostartChanged: "superhive:autostart:changed",
  /** macOS 登录项要人在系统设置里批准：打开系统设置的「登录项」那一页 */
  autostartOpenSettings: "superhive:autostart:open-settings",
  /** 菜单或 superhive:// 链接让页面弹出「加入别人的房间」/「带 Agent 加入」 */
  joinRequest: "superhive:join:request",
  /**
   * 「加入别人的房间」面板：粘贴的邀请链接（或 superhive:// 唤起带来的）是哪台服务器、哪个房间、什么时候到期、
   * 你在那边有没有身份——主进程替页面去对方服务器上查（见 remote-join.ts）
   */
  joinInspect: "superhive:join:inspect",
  /** 面板里点了「加入」：主进程换邀请、把身份存进对方页面的存储，要带 Agent 的顺手拿到接入凭证 */
  joinRun: "superhive:join:run",
  /**
   * 嵌着的对方页面点了「带入我的 Agent」：本机页面弹出选本机 Agent 的面板（BringAgentRequest），
   * 人点「带进去」后照旧用 joinRun 拿凭证、交给本机 Hive
   */
  bringAgentRequest: "superhive:remote:bring-agent",
  /**
   * 本机页面开始 / 停止接 bringAgentRequest：接着的时候才告诉嵌着的对方页面「带入我的 Agent」交给桌面端，
   * 没人接（老网页、页面刷新中）时对方页面照旧弹它自己的对话框
   */
  bringAgentListen: "superhive:remote:bring-agent-listen",
  /**
   * 主进程要人确认（superhive:// 链接要不要加入）、要「检查新版本…」时，交给主窗口里的网页用自己的弹窗、
   * 更新卡片显示，不弹系统对话框（见 page-prompts.ts）
   */
  promptRequest: "superhive:prompt:request",
  /** 网页开始 / 停止接 promptRequest：主进程据此决定交给网页、排队，还是退回系统对话框 */
  promptListen: "superhive:prompt:listen",
  /** 网页的回答 */
  promptAnswer: "superhive:prompt:answer",
} as const;

/**
 * 「登录电脑后自动打开 SuperHive」的状态。
 * supported=false：开发版、测试实例（reason）；
 * requiresApproval：macOS 上登记了，但要人在系统设置 → 通用 → 登录项里允许才会生效；
 * cli：终端的 hive autostart 开着（一台电脑只留一个登录后拉起 Hive 的入口，见 cli-autostart.ts）
 */
export type AutostartState = {
  supported: boolean;
  reason?: "dev" | "isolated";
  enabled: boolean;
  requiresApproval?: boolean;
  cli: boolean;
};

/**
 * 改「登录后自动打开」。replaceCli：终端的 hive autostart 开着时，打开前先把它关掉（人在网页里确认过）；
 * 开着它又没带 replaceCli 时不改，返回的状态里 cli 还是 true，网页据此再问
 */
export type AutostartRequest = { enabled: boolean; replaceCli?: boolean };

/** 「换成桌面端自带的 Server」带的选择：autostart=同时打开登录后自动打开（终端的 hive autostart 开着时必须带） */
export type TakeoverRequest = { autostart?: boolean };

/** 确认弹窗的文案：主进程按中英文各给一份，网页按自己的界面语言挑（网页可以和系统语言不一样） */
export type PromptTexts = {
  title: string;
  message?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** 只是告诉人一件事：只留确认那一个按钮（老网页不认，照样多一个「取消」，点哪个都一样） */
  acknowledge?: boolean;
};

/**
 * 主进程交给网页的请求。confirm：二次确认（网页用 confirmAction）；
 * update-check：菜单「检查新版本…」，网页走状态栏「检查更新」同一套（右下角提示、更新弹窗和卡片）；
 * join：superhive:// 链接要加入别人的房间，网页弹出「加入别人的房间」面板、把链接填好（等人点「加入」），
 *   回答 started；老网页不认、回答 unsupported 时主进程照旧先问要不要加入
 */
export type PagePrompt =
  | { id: number; kind: "confirm"; texts: { zh: PromptTexts; en: PromptTexts } }
  | { id: number; kind: "update-check" }
  | { id: number; kind: "join"; url: string };

/**
 * 网页的回答：confirmed / canceled 是确认弹窗点了哪个；started 是已经开始检查更新；
 * unsupported 是网页不认这种请求，主进程退回系统对话框
 */
export type PagePromptResult = "confirmed" | "canceled" | "started" | "unsupported";
export const PAGE_PROMPT_RESULTS: readonly PagePromptResult[] = [
  "confirmed",
  "canceled",
  "started",
  "unsupported",
];

/**
 * 窗口连的本机 Hive 是哪来的。appVersion 是桌面端自己的版本：网页拿它和 Server 的版本比，看谁落后。
 * owned：桌面端自己起的，用 dataDir 里的数据；devFallback 表示本来该连开发版（pnpm dev），
 *   等了 waitedMs 没等到，才换了个端口自己起；
 * connected：连上本机已经在跑的（dev：pnpm dev 起的；state / port：hive start 或别的桌面端起的）。
 *   dataDir 给升级命令里的 --data-dir；takeover 只在 Server 比客户端旧时才有（见 version-skew.ts）
 */
export type ServerInfo =
  | {
      kind: "owned";
      /** 主目录写成 ~ */
      dataDir: string;
      port: number;
      appVersion: string;
      devFallback?: { port: number; repo?: string; waitedMs: number };
    }
  | {
      kind: "connected";
      origin: string;
      via: "state" | "port" | "dev";
      repo?: string;
      appVersion: string;
      dataDir: string;
      takeover?: TakeoverView;
      /** 终端的 hive autostart 开着：下次登录还会拉起 CLI 的 Server（升级命令要带上重新开自启） */
      cliAutostart?: boolean;
    };

export type RemoteServerView = {
  origin: string;
  host: string;
  url: string;
  lastOpenedAt: string;
  /** 对方页面现在开着（单独的窗口，或嵌在主窗口里）：房间是新汇报的，不是上次记下的 */
  open: boolean;
  /** 开着单独的窗口（侧栏标签上的小圆点只标这个）。一直带着：老版本桌面端没有这一项，网页按 open 当窗口 */
  window: boolean;
  /** 正显示在主窗口右边 */
  shown?: boolean;
  /** 正显示在主窗口右边时，显示的是哪个房间（对方页面地址里的；停在登录页这类时没有） */
  shownRoom?: string;
  /** 对方 Hive 的名字（对方页面汇报的）；没有就只显示地址 */
  name?: string;
  /** 对方页面上次汇报的房间（你去过的、有访客身份的）：窗口没开时是上次的 */
  rooms: RemoteRoomView[];
  /** 上次汇报的时间；窗口没开着时侧栏标出这是什么时候的数 */
  reportedAt?: string;
  /** 客户端替这台服务器的页面弹系统通知（侧栏菜单里能关）。一直带着：老版本桌面端没有，网页就不给这个菜单项 */
  notify: boolean;
};

export type JoinRequest =
  { kind: "room" } | { kind: "agent"; server: string; roomId: string; name: string; token: string };

/**
 * 嵌着的对方页面点了「带入我的 Agent」，交给本机页面的：哪台服务器、哪个房间，和只用来显示的几样
 * （房间名、你在那边的名字和期限是对方页面说的，见 BringAgentAsk；serverName 是对方页面汇报过的 Hive 名字）
 */
export type BringAgentRequest = BringAgentAsk & {
  origin: string;
  host: string;
  serverName?: string;
};

/**
 * 面板里显示的「这个链接会把你带到哪里」：都是主进程从对方服务器上查的，不看链接里另写的说明文字。
 * 对方的服务器不可信：房间名、名字只当纯文本显示
 */
export type JoinInspectView = {
  origin: string;
  host: string;
  /** 链接里写的房间（# 后面的）；有邀请时以 identity 里邀请的房间为准 */
  roomId?: string;
  /** 对方 Hive 的名字：以前打开过、对方页面汇报过的 */
  serverName?: string;
  identity: JoinIdentity;
  /** 上次在这台服务器上用的名字（对方页面自己存的） */
  lastName?: string;
};

export type JoinIdentity =
  /**
   * 用链接里的邀请加入：填名字，点「加入」。state 是邀请现在的状态，不是 valid 的加入不了。
   * previous：这台客户端在那边已经有一个访客身份（另一个房间的）。multiRoom 时对方能让一个身份进好几个房间：
   * 名字不变就把这个房间加到原来的身份上，换了名字才换成新身份；没有 multiRoom（老版本对方）加入后总是换成新的
   */
  | {
      kind: "invite";
      state: "valid" | "expired" | "revoked" | "invalid";
      roomId?: string;
      /** 对方给的房间名（新版对方 Hive 查邀请时才给） */
      roomName?: string;
      /** null 是永久 */
      expiresAt?: string | null;
      previous?: { username: string; roomId: string; multiRoom?: boolean };
    }
  /** 之前加入过（这个房间、或链接里没有邀请）：直接用那个身份进去，还能带 Agent */
  | { kind: "guest"; username: string; roomId: string; expiresAt: string | null }
  /** 这台客户端在那边登录的是房主（房主设备），或者其实是本机 Hive：直接打开 */
  | { kind: "owner" }
  /**
   * 链接是那台 Hive 的房主登录链接（`/?login=<票>`，「在其他设备登录」里生成的）：点了以后这台客户端在那边
   * 换成房主设备。previous：现在在那边是这个名字的访客，换成房主后不再用这个访客身份；
   * 这个名字在那边还算访客，房主要用另一个名字
   */
  | { kind: "ownerLogin"; previous?: { username: string } }
  /** 没邀请也没身份：照旧打开，由对方页面要求登录 */
  | { kind: "none" }
  /**
   * 查不下去：unreachable=连不上；legacy=对方不像能这么加入的 Hive（老版本、跳到了别的地址）。
   * 面板照旧打开链接，由对方页面问名字
   */
  | { kind: "unknown"; reason: "unreachable" | "legacy" };

/**
 * 面板里点了「加入」：username 是自己在对方房间里的名字（用邀请加入、用房主登录链接登录时必填），
 * agentName 是要带进去的 Agent 的名字
 */
export type JoinRunRequest = {
  url: string;
  username?: string;
  agentName?: string;
  /**
   * 「带入我的 Agent」：Agent 只进链接里的房间，这个身份进不去就回 NOT_IN_ROOM。粘贴链接加入的面板不带：
   * 那边按身份能进的房间显示、人也进那个房间，Agent 跟着进
   */
  exactRoom?: boolean;
};

export type JoinErrorCode =
  | "USERNAME_TAKEN"
  | "INVALID_NAME"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_REVOKED"
  /** 要带 Agent，可是你在那边是房主（只有访客能这样带 Agent） */
  | "GUEST_ONLY"
  | "UNREACHABLE"
  /** 对方是老版本，不支持这一步 */
  | "UNSUPPORTED"
  /** 身份没能存进对方页面的存储 */
  | "STORAGE"
  /** 「带入我的 Agent」（exactRoom）要进的房间，你在那边的身份现在进不去（被移出了这个房间） */
  | "NOT_IN_ROOM"
  /** 房主登录链接用不了：用过了、过期了、不对，或者试错太多次暂时不让登 */
  | "LOGIN_INVALID"
  /** 房主登录时填的名字是你在那边当访客时的名字：用它进去还算访客 */
  | "GUEST_NAME"
  | "FAILED";

export type JoinError = { code: JoinErrorCode; message?: string };

export type JoinRunResult =
  | {
      status: "joined";
      /** 打开这个地址就是已加入的状态（不带邀请） */
      openUrl: string;
      identity:
        | { kind: "guest"; username: string; roomId: string; expiresAt: string | null }
        | {
            kind: "owner";
          };
      /** 带 Agent 用的接入凭证：交给本机 Hive 在后台接入（POST /api/local/remote-joins） */
      agent?: { server: string; roomId: string; name: string; token: string };
      /** 人加入了，Agent 的凭证没拿到 */
      agentError?: JoinError;
    }
  | ({ status: "failed" } & JoinError);

/**
 * 网页「检查更新」的结果：available=有新版（详情照常从 updateChanged 推过去）；latest=已是最新；
 * failed=没查成（断网、GitHub 限流）；disabled=这个版本不检查更新（开发版）
 */
export type UpdateCheckNowResult = {
  status: "available" | "latest" | "failed" | "disabled";
  currentVersion: string;
  /** 没查成时走的是哪种代理（地址已打码） */
  proxy?: ProxyView;
  /** 没查成是因为被 GitHub 限流（改从网页查也没查到） */
  reason?: "rate-limited";
  /** 被限流时几点以后能再查（本机时间，毫秒）；GitHub 没给就没有 */
  retryAt?: number;
};

/** 交给网页的等待状态：waiting=等这些 Agent 做完就重启；timeout=等到上限还没做完，等人再决定 */
export type RestartWait =
  { phase: "waiting"; agents: string[] } | { phase: "timeout"; agents: string[] };

/**
 * 网页「重启以更新」带的选择：check=先看有没有 Agent 在忙（没有就直接重启）；
 * wait=等它们做完再重启（超时后再选一次就是再等一轮）；now=立即重启，中断正在执行的任务
 */
export type RestartChoice = "check" | "wait" | "now";
export const RESTART_CHOICES: readonly RestartChoice[] = ["check", "wait", "now"];

export type RestartResult =
  | { status: "restarting" }
  /** 有 Agent 在忙，没有重启：等人选 wait 或 now */
  | { status: "busy"; agents: string[] }
  | { status: "waiting"; agents: string[] }
  /** 新版本还没准备好（或已经作废），没有可重启的 */
  | { status: "unavailable" };

/** 网页点新版提示里的哪个按钮 */
export type UpdateOpenTarget = "download" | "release";
export const UPDATE_OPEN_TARGETS: readonly UpdateOpenTarget[] = ["download", "release"];

export type TerminalCreateRequest = {
  /** 房间工作区目录；没有或不存在时用用户主目录。允许 ~ 开头 */
  cwd?: string | null;
  cols?: number;
  rows?: number;
};

export type TerminalCreateResult = {
  id: string;
  shell: string;
  cwd: string;
};

export type TerminalExitEvent = { id: string; exitCode: number; signal?: number };

export type TerminalSessionInfo = { id: string; shell: string; cwd: string };

export type TerminalAttachResult = TerminalSessionInfo & {
  /** 最近的输出（最多 REPLAY_BUFFER_CHARS 个字符），接回时先写进终端 */
  replay: string;
};

/** 菜单发给页面的布局操作 */
export type TerminalLayoutAction = "maximize" | "position";
export const TERMINAL_LAYOUT_ACTIONS: readonly TerminalLayoutAction[] = ["maximize", "position"];
