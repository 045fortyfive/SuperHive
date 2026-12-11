import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { confirmAction } from "./confirm-dialog";
import { FeishuLogo } from "./feishu-logo";
import { WechatLogo } from "./wechat-logo";
import type { ImChannel, ImChannelsInfo, ImConnection, ImLoginView } from "@superhive/protocol";
import {
  IM_CHANNEL_LABELS,
  IM_LEVELS,
  cancelImLogin,
  fetchImChannels,
  getImLogin,
  listAllImConnections,
  removeImConnection,
  resubmitImBotMenu,
  retryImBotMenu,
  serverMessage,
  setImConnectionPaused,
  setImDeliveryLevel,
  setImLocale,
  setImRoom,
  setImScope,
  setImAutoRoute,
  setImCrossRoomAll,
  startImLogin,
  submitImLoginCode,
} from "./im-api";
import { LOCALE_OPTIONS, getLocale, localized, t } from "./i18n";
import { Input } from "./input";
import { Select } from "./select";
import { DocsLink } from "./docs-link";
import { Button, IconButton } from "./button";
import { SettingsSwitch } from "./settings-switch";
import { Tooltip } from "./tooltip";
import {
  fullMessageTime,
  messageTimeLabel,
  useTimeOptions,
  type TimeOptions,
} from "./message-time";
import { ActivityFacts } from "./activity-facts";
import { Icon } from "./app-icons";
import { botMenuNote } from "./im-bot-menu";
import { LanShareNote } from "./host-settings";
import { canUpgrade, capabilityName, capabilityText } from "./im-capabilities";
import { Checkbox } from "./checkbox";
import { Pressable } from "./pressable";

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function BackGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path
        d="M15 6 9 12l6 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 渠道图标：飞书用官方彩色标识放在白底圆角方块里，微信是绿底白色图形；都不依赖外部图片 */
function ChannelMark({ channel }: { channel: ImChannel }) {
  return (
    <span className={`im-channel-mark ${channel}`} aria-hidden="true">
      {channel === "feishu" ? <FeishuLogo size={24} /> : <WechatLogo size={22} />}
    </span>
  );
}

const loginHints: Partial<Record<ImLoginView["status"], string>> = localized(() => ({
  starting: t("正在获取二维码…"),
  waiting_scan: "",
  scanned: t("已扫码，请在手机上确认"),
  need_code: t("请输入手机上显示的配对码"),
  connecting: t("正在连接…"),
}));

const channelIntros: Record<ImChannel, string> = localized(() => ({
  feishu: t("官方开放平台，支持卡片、按钮、图片和文件；适合长期使用"),
  wechat: t("经腾讯 iLink 通道，只有文字，有封号风险；默认不启用"),
}));

const scanGuides: Record<ImChannel, string> = localized(() => ({
  feishu: t(
    "用飞书扫码，按页面提示新建或选择一个应用并确认权限。扫码的人就是房主身份：之后私聊这个机器人，消息会以你的名义发进房间。",
  ),
  wechat: t("用微信扫码并在手机上确认登录。之后在微信里给这个账号发消息，会以你的名义发进房间。"),
}));

/** 卡片上的时间，和消息流一个写法：今天的只写时分，别的天带上哪天（昨天 14:31），跟 12/24 小时制 */
function shortTime(value: string, options: TimeOptions): string {
  return messageTimeLabel(value, { ...options, inSentence: true });
}

type Health = {
  tone: "ok" | "info" | "warning" | "danger" | "muted";
  label: string;
  /** 有问题时：出了什么事（可以分几条列出）、怎么解决 */
  problem?: { title: string; items?: string[]; fix: string; since?: string };
  /** 连接正常，只是扫码时还没有新功能：标题栏给「更新授权」 */
  upgrade?: boolean;
};

/** 一个连接现在好不好用；有问题时写清原因和怎么办 */
export function connectionHealth(connection: ImConnection): Health {
  if (connection.status === "paused") return { tone: "muted", label: t("已暂停") };
  if (connection.attention === "relogin") {
    return {
      tone: "danger",
      label: t("需要重新扫码"),
      problem: {
        title: serverMessage(connection.detailText, connection.detail ?? t("登录已失效")),
        fix: t("点「重新扫码」再连一次。推送档位、语言这些设置会保留。"),
      },
    };
  }
  if (connection.attention === "needs_message") {
    return {
      tone: "warning",
      label: t("推送暂停"),
      problem: {
        title: t("要你在微信里给机器人发一条消息"),
        fix: t(
          "个人微信只能在你给机器人发过消息之后推送，隔一阵或推了几条就得再发一次。在微信里给「{0}」随便发一句，暂停期间的推送会合成一条补发过来。",
          { 0: connection.label },
        ),
        ...(connection.heldSince ? { since: connection.heldSince } : {}),
      },
    };
  }
  if (connection.status === "error") {
    return {
      tone: "danger",
      label: t("连接异常"),
      problem: {
        title: serverMessage(connection.detailText, connection.detail ?? t("原因未知")),
        fix: t("点「重新连接」再试一次；一直不行就重新扫码。"),
      },
    };
  }
  if (connection.status === "connecting") return { tone: "info", label: t("连接中") };
  if (connection.attention === "push_failing") {
    return {
      tone: "warning",
      label: t("推送失败"),
      problem: {
        title: connection.delivery.lastError ?? t("原因未知"),
        fix: t("会自动重试。一直失败的话，检查机器人的权限，或重新扫码。"),
      },
    };
  }
  if (canUpgrade(connection)) {
    return {
      tone: "info",
      label: t("可更新授权"),
      upgrade: true,
      problem: {
        title: t("扫码时还没有这些新功能，现在这样替代："),
        items: (connection.missingCapabilities ?? []).map(capabilityText),
        fix: t("点「更新授权」用飞书扫一次码、确认新增的权限；还是这个机器人，设置都保留。"),
      },
    };
  }
  return { tone: "ok", label: t("正常") };
}

const LOGIN_DONE: ImLoginView["status"][] = ["succeeded", "failed", "cancelled"];

type RoomOption = { id: string; name: string };

/**
 * 我的 IM 连接：飞书机器人、个人微信。连接不属于某个房间——房间只是「直接发的消息进哪」，
 * 推送按接收范围来；所以不管从哪个房间打开，都列出房主的全部连接。
 */
export function ImDialog({
  base,
  adminToken,
  roomId,
  ownerName,
  rooms = [],
  focusId,
  upgrade: startUpgrade = false,
  onClose,
  lanBlocked,
}: {
  base: string;
  adminToken: string;
  roomId: string;
  ownerName: string;
  /** 从状态栏角标点进来：滚到这个要处理的连接并标出来 */
  focusId?: string;
  /** 从状态栏「可更新授权」点进来：直接进 focusId 这条连接的更新授权页（返回列表时照样标出它） */
  upgrade?: boolean;
  /** 可选的默认房间（房主所在、没归档的） */
  rooms?: RoomOption[];
  onClose: () => void;
  /** 桌面端关着局域网：卡片上的「在网页查看」指向 127.0.0.1，手机上打不开 */
  lanBlocked?: { openSettings: () => void } | undefined;
}) {
  const [channels, setChannels] = useState<ImChannelsInfo>();
  const [connections, setConnections] = useState<ImConnection[]>();
  const [view, setView] = useState<"list" | "add">(startUpgrade && focusId ? "add" : "list");
  const [channel, setChannel] = useState<ImChannel>("feishu");
  const [acceptRisk, setAcceptRisk] = useState(false);
  const [login, setLogin] = useState<ImLoginView>();
  /** 「更新授权」：给这条已有连接补开新功能（扫码页只认这个机器人，扫完设置都保留） */
  const [upgradeId, setUpgradeId] = useState(startUpgrade ? focusId : undefined);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const loginRef = useRef<ImLoginView | undefined>(undefined);
  loginRef.current = login;
  const [focused, setFocused] = useState(focusId);
  const cardsRef = useRef<HTMLUListElement>(null);
  // 定位一次：连接列表读到、显示出来后把那一张滚进视野（只滚弹窗正文），过几秒取消标记
  const located = useRef(false);
  useEffect(() => {
    if (!focused || located.current || !connections || view !== "list") return;
    located.current = true;
    [...(cardsRef.current?.querySelectorAll<HTMLElement>("li[data-id]") ?? [])]
      .find((item) => item.dataset.id === focused)
      ?.scrollIntoView?.({ block: "nearest" });
    const timer = window.setTimeout(() => setFocused(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [connections, focused, view]);
  // 直接进更新授权页的：连接读到后核对一次，已经不用更新（别处更新过、断开了、出了问题）就回到列表
  const checkUpgrade = useRef(startUpgrade && Boolean(focusId));
  useEffect(() => {
    if (!checkUpgrade.current || !connections) return;
    checkUpgrade.current = false;
    const target = connections.find((connection) => connection.id === focusId);
    if (target && canUpgrade(target)) {
      setChannel(target.channel);
      return;
    }
    setUpgradeId(undefined);
    setView("list");
  }, [connections, focusId]);

  const fail = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));

  // 迟到的旧响应别盖掉更新的（比如「立即重试」刚带回新状态，上一次轮询才到）：每次拉取记个序号，只采用最新那一次的
  const fetchSeq = useRef(0);
  const refresh = useCallback(() => {
    const seq = ++fetchSeq.current;
    return listAllImConnections(base, adminToken).then((next) => {
      if (seq === fetchSeq.current) setConnections(next);
    }, fail);
  }, [adminToken, base]);

  useEffect(() => {
    void fetchImChannels(base, adminToken).then(setChannels, fail);
    void refresh();
  }, [adminToken, base, refresh]);

  // 扫码进行中每秒查一次进度；连接状态每 3 秒刷新
  useEffect(() => {
    const active = login && !LOGIN_DONE.includes(login.status);
    const timer = window.setInterval(
      () => {
        const current = loginRef.current;
        if (current && !LOGIN_DONE.includes(current.status)) {
          void getImLogin(base, adminToken, current.id).then((next) => {
            // 扫完先拿到最新的连接再显示结果：更新授权要按刷新后的连接核对新功能开通了没有
            if (next.status === "succeeded") void refresh().then(() => setLogin(next));
            else setLogin(next);
          }, fail);
        } else {
          void refresh();
        }
      },
      active ? 1_000 : 3_000,
    );
    return () => window.clearInterval(timer);
  }, [adminToken, base, login, refresh]);

  // onClose 每次渲染都是新函数：用 ref 取最新的，监听只挂一次，按键分发途中重渲染也不会把它换掉
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 关闭弹窗时放弃还没完成的扫码
  useEffect(
    () => () => {
      const current = loginRef.current;
      if (current && !LOGIN_DONE.includes(current.status)) {
        void cancelImLogin(base, adminToken, current.id).catch(() => undefined);
      }
    },
    [adminToken, base],
  );

  const scanning = Boolean(login && !LOGIN_DONE.includes(login.status));
  const wechatEnabled = channels?.wechat.enabled ?? false;

  function openAdd(next: ImChannel = channel, upgrade?: string) {
    setError(undefined);
    setChannel(next);
    setUpgradeId(upgrade);
    setLogin(undefined);
    setCode("");
    setView("add");
  }

  async function backToList() {
    if (login && scanning) await cancelImLogin(base, adminToken, login.id).catch(() => undefined);
    setLogin(undefined);
    setUpgradeId(undefined);
    setError(undefined);
    setView("list");
    void refresh();
  }

  async function begin() {
    setError(undefined);
    setCode("");
    try {
      const started = await startImLogin(base, adminToken, roomId, {
        channel,
        ownerName,
        // 机器人先说和网页一样的语言，之后可以在这里或 IM 里用 /lang 改
        locale: getLocale(),
        ...(channel === "wechat" ? { acceptRisk } : {}),
        ...(upgradeId ? { upgradeId } : {}),
      });
      setLogin(started);
    } catch (reason) {
      fail(reason);
    }
  }

  const update = (action: Promise<unknown>) => void action.then(refresh, fail);

  const list = connections ?? [];
  const upgrading = upgradeId ? list.find((connection) => connection.id === upgradeId) : undefined;
  const title = view === "add" ? (upgradeId ? t("更新授权") : t("新增 IM 连接")) : t("IM 连接");

  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭")} onClick={onClose} />
      <div
        className="invite-dialog im-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="im-dialog-title"
      >
        <header className="invite-dialog-header im-dialog-header">
          <div className="im-dialog-heading">
            {view === "add" && (
              <IconButton
                className="im-back"
                variant="secondary"
                label={t("返回连接列表")}
                onClick={() => void backToList()}
              >
                <BackGlyph />
              </IconButton>
            )}
            <div>
              <h2 id="im-dialog-title">{title}</h2>
              <p>
                {view === "add"
                  ? upgradeId
                    ? t("给已连的机器人开通新功能，扫一次码就好。")
                    : t("扫码一次就好。之后在 IM 里发的消息以 {0} 的身份进房间。", {
                        0: ownerName,
                      })
                  : t(
                      "在飞书、微信里给房间发消息、收推送。这里是你的全部连接，和从哪个房间打开无关。",
                    )}{" "}
                <DocsLink to="im">{t("飞书和微信指南")}</DocsLink>
              </p>
            </div>
          </div>
          <div className="im-dialog-tools">
            {view === "list" && list.length > 0 && (
              <Button variant="primary" onClick={() => openAdd()}>
                {t("新增连接")}
              </Button>
            )}
            <IconButton label={t("关闭")} onClick={onClose}>
              <CloseGlyph />
            </IconButton>
          </div>
        </header>

        <div className="invite-dialog-body im-dialog-body">
          {lanBlocked && (
            <LanShareNote
              message={t("局域网访问已关闭，手机和其他电脑打不开 IM 卡片上的网页链接。")}
              onOpen={lanBlocked.openSettings}
            />
          )}
          {error && (
            <p className="room-dialog-error" role="alert">
              {error}
            </p>
          )}

          {view === "list" ? (
            connections === undefined ? (
              <p className="im-loading">{t("正在加载…")}</p>
            ) : list.length === 0 ? (
              <EmptyState wechatEnabled={wechatEnabled} onAdd={openAdd} />
            ) : (
              <ul className="im-cards" aria-label={t("我的 IM 连接")} ref={cardsRef}>
                {list.map((connection) => (
                  <ConnectionCard
                    key={connection.id}
                    connection={connection}
                    focused={focused === connection.id}
                    rooms={rooms}
                    onPause={(paused) =>
                      update(setImConnectionPaused(base, adminToken, connection.id, paused))
                    }
                    onRescan={() => openAdd(connection.channel)}
                    onUpgrade={() => openAdd(connection.channel, connection.id)}
                    onRemove={async () => {
                      const confirmed = await confirmAction({
                        title: t("断开这个 IM？"),
                        message: t("它发来的消息不再进入房间，保存的凭据也会删除。"),
                        confirmLabel: t("断开"),
                        danger: true,
                      });
                      if (confirmed) update(removeImConnection(base, adminToken, connection.id));
                    }}
                    onLevel={(level) =>
                      update(setImDeliveryLevel(base, adminToken, connection.id, level))
                    }
                    onLocale={(locale) =>
                      update(setImLocale(base, adminToken, connection.id, locale))
                    }
                    onScope={(scope) => update(setImScope(base, adminToken, connection.id, scope))}
                    onCrossRoomAll={(enabled) =>
                      update(setImCrossRoomAll(base, adminToken, connection.id, enabled))
                    }
                    onAutoRoute={(enabled) =>
                      update(setImAutoRoute(base, adminToken, connection.id, enabled))
                    }
                    onRoom={(room) => update(setImRoom(base, adminToken, connection.id, room))}
                    onMenuAction={(id, action) =>
                      (action === "resubmit" ? resubmitImBotMenu : retryImBotMenu)(
                        base,
                        adminToken,
                        id,
                      ).then((result) => {
                        // 接口带回刷新后的连接：这张卡片马上按它改文案，不用等下一次轮询
                        fetchSeq.current += 1;
                        setConnections((list) =>
                          list?.map((item) => (item.id === id ? result.connection : item)),
                        );
                        void refresh();
                      }, fail)
                    }
                  />
                ))}
              </ul>
            )
          ) : upgradeId && connections === undefined ? (
            <p className="im-loading">{t("正在加载…")}</p>
          ) : (
            <AddConnection
              channel={channel}
              {...(upgradeId
                ? {
                    upgrade: {
                      label: upgrading?.label ?? IM_CHANNEL_LABELS[channel],
                      missing: upgrading?.missingCapabilities ?? [],
                    },
                  }
                : {})}
              wechatEnabled={wechatEnabled}
              acceptRisk={acceptRisk}
              login={login}
              scanning={scanning}
              code={code}
              onChannel={(next) => {
                setChannel(next);
                setLogin(undefined);
              }}
              onAcceptRisk={setAcceptRisk}
              onCode={setCode}
              onBegin={() => void begin()}
              onCancel={() =>
                login && void cancelImLogin(base, adminToken, login.id).then(setLogin, fail)
              }
              onSubmitCode={() =>
                login &&
                void submitImLoginCode(base, adminToken, login.id, code).then(setLogin, fail)
              }
              onDone={() => void backToList()}
              onBack={() => void backToList()}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function EmptyState({
  wechatEnabled,
  onAdd,
}: {
  wechatEnabled: boolean;
  onAdd: (channel: ImChannel) => void;
}) {
  return (
    <div className="im-empty">
      <div className="im-empty-marks" aria-hidden="true">
        <ChannelMark channel="feishu" />
        <ChannelMark channel="wechat" />
      </div>
      <strong>{t("还没有连接 IM")}</strong>
      <p>
        {t(
          "连上之后，不开网页也能在手机上派活、回答 Agent 的提问；你所在的所有房间里和你有关的结果都会推过来。",
        )}
      </p>
      <div className="dialog-actions center im-empty-actions">
        {wechatEnabled && <Button onClick={() => onAdd("wechat")}>{t("连接个人微信")}</Button>}
        <Button variant="primary" onClick={() => onAdd("feishu")}>
          {t("连接飞书")}
        </Button>
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="im-fact">
      <span className="im-fact-label" aria-hidden="true">
        {label}
      </span>
      {children}
    </div>
  );
}

function ConnectionCard({
  connection,
  focused,
  rooms,
  onPause,
  onRescan,
  onUpgrade,
  onRemove,
  onLevel,
  onLocale,
  onScope,
  onCrossRoomAll,
  onAutoRoute,
  onRoom,
  onMenuAction,
}: {
  connection: ImConnection;
  focused: boolean;
  rooms: RoomOption[];
  onPause: (paused: boolean) => void;
  onRescan: () => void;
  onUpgrade: () => void;
  onRemove: () => void;
  onLevel: (level: ImConnection["level"]) => void;
  onLocale: (locale: NonNullable<ImConnection["locale"]>) => void;
  onScope: (scope: NonNullable<ImConnection["scope"]>) => void;
  onCrossRoomAll: (enabled: boolean) => void;
  onAutoRoute: (enabled: boolean) => void;
  onRoom: (roomId: string) => void;
  /** 固定按钮的两个按钮：等批准时的「我已批准，立即重试」、被驳回后的「重新提交」；服务端跑完整条链才回，期间按钮转圈 */
  onMenuAction: (id: string, action: "retry" | "resubmit") => Promise<void>;
}) {
  const health = connectionHealth(connection);
  const timeOptions = useTimeOptions();
  // 飞书固定按钮弄到哪一步：等批准、等重试、已提交版本、已生效、这个应用改不了、版本被驳回
  const menuNote = botMenuNote(connection.botMenu, (iso) =>
    messageTimeLabel(iso, { ...timeOptions, inSentence: true }),
  );
  const menuAction = menuNote?.action;
  const [menuBusy, setMenuBusy] = useState(false);
  const scope = connection.scope ?? "all";
  const locale = connection.locale ?? "zh-CN";
  const roomName = connection.roomName ?? connection.roomId;
  // 默认房间的候选：当前这个一定在里面
  const roomOptions = rooms.some((room) => room.id === connection.roomId)
    ? rooms
    : [{ id: connection.roomId, name: roomName }, ...rooms];
  return (
    <li data-id={connection.id} className={`im-card ${health.tone}${focused ? " focused" : ""}`}>
      <div className="im-card-head">
        <ChannelMark channel={connection.channel} />
        <div className="im-card-title">
          <strong>{connection.label}</strong>
          {/* 个人微信的名称就是「个人微信」，不再重复一遍渠道 */}
          {connection.label !== IM_CHANNEL_LABELS[connection.channel] && (
            <small>{IM_CHANNEL_LABELS[connection.channel]}</small>
          )}
        </div>
        <span className={`im-health ${health.tone}`}>
          <span className="im-health-dot" aria-hidden="true" />
          {health.label}
        </span>
        {/* 常用操作放在标题栏右侧，不再单独占一行 */}
        <div className="im-card-actions">
          {/* 要你处理的那一步用主要按钮，其余是描边小按钮；断开放最后、红字 */}
          {connection.attention === "relogin" && (
            <Button variant="primary" size="sm" onClick={onRescan}>
              {t("重新扫码")}
            </Button>
          )}
          {health.upgrade && (
            <Button variant="primary" size="sm" onClick={onUpgrade}>
              {t("更新授权")}
            </Button>
          )}
          {connection.status === "error" && connection.attention !== "relogin" && (
            <Button variant="primary" size="sm" onClick={() => onPause(false)}>
              {t("重新连接")}
            </Button>
          )}
          <Button size="sm" onClick={() => onPause(connection.status !== "paused")}>
            {connection.status === "paused" ? t("继续") : t("暂停")}
          </Button>
          <Button size="sm" tone="danger" onClick={onRemove}>
            {t("断开")}
          </Button>
        </div>
      </div>

      {menuNote && (
        <div className={`im-bot-menu ${menuNote.tone}`} role="status">
          <span className="im-bot-menu-dot" aria-hidden="true" />
          <span className="im-bot-menu-text">
            {/* 结尾那一小段（「08:07 会自动再试」）不拆开：窄屏下整个挪到下一行，最后一行不只剩一个字 */}
            {menuNote.keep && menuNote.text.endsWith(menuNote.keep) ? (
              <>
                {menuNote.text.slice(0, menuNote.text.length - menuNote.keep.length)}
                <span className="nowrap">{menuNote.keep}</span>
              </>
            ) : (
              menuNote.text
            )}
          </span>
          {menuNote.reason && (
            <IconButton size="sm" label={t("原因")} tooltip={menuNote.reason}>
              <Icon name="info" size={13} />
            </IconButton>
          )}
          {menuAction && (
            <Button
              variant="primary"
              size="sm"
              loading={menuBusy}
              onClick={() => {
                setMenuBusy(true);
                void onMenuAction(connection.id, menuAction).finally(() => setMenuBusy(false));
              }}
            >
              {menuAction === "resubmit" ? t("重新提交") : t("我已批准，立即重试")}
            </Button>
          )}
        </div>
      )}

      {/* 四项设置直接做成下拉：一眼看到当前值，点开就能改，不用再展开「设置」 */}
      <div className="im-card-facts">
        <Fact label={t("默认房间")}>
          <Select
            className="im-fact-select"
            aria-label={t("默认房间")}
            value={connection.roomId}
            options={roomOptions.map((room) => ({
              value: room.id,
              label: `# ${room.name}`,
            }))}
            onChange={(next) => {
              if (next !== connection.roomId) onRoom(next);
            }}
          />
        </Fact>
        <Fact label={t("接收")}>
          <Select
            className="im-fact-select"
            aria-label={t("接收哪些房间")}
            value={scope}
            options={[
              {
                value: "all",
                label: t("所有房间"),
                description: t(
                  "你所在的所有房间都会推过来，其他房间的卡片标成橙色；直接回复卡片会发到那个房间",
                ),
              },
              { value: "current", label: t("仅默认房间"), description: t("只推默认房间的消息") },
            ]}
            onChange={(next) => {
              if (next !== scope) onScope(next);
            }}
          />
        </Fact>
        <Fact label={t("推送")}>
          <Select
            className="im-fact-select"
            aria-label={t("推送档位")}
            value={connection.level}
            options={IM_LEVELS.map((item) => ({
              value: item.level,
              label: item.label,
              description: item.hint,
            }))}
            onChange={(next) => {
              if (next !== connection.level) onLevel(next);
            }}
          />
        </Fact>
        <Fact label={t("语言")}>
          <Select
            className="im-fact-select"
            aria-label={t("机器人语言")}
            value={locale}
            options={LOCALE_OPTIONS.flatMap((option) =>
              option.value === "system"
                ? []
                : [
                    {
                      value: option.value,
                      label: option.label,
                      description: t("卡片、按钮和提示用这个语言；在 IM 里发 /lang 也能切换"),
                    },
                  ],
            )}
            onChange={(next) => {
              if (next !== locale) onLocale(next);
            }}
          />
        </Fact>
      </div>

      <div className="im-card-policy">
        <p>{IM_LEVELS.find((item) => item.level === connection.level)?.hint}</p>
        <p>
          {t(
            "所有档位均不推定时触发备忘、你自己的消息回显、Agent 内部派活和回执（提到你除外）、非你任务的进度。提到你、问你和需要处理的通知立即推送。",
          )}
        </p>
        {(connection.level === "all" || connection.level === "agents") && (
          <p>
            {t(
              "普通消息每个活跃房间约每 3 分钟一张摘要；约 20 张/小时，长消息可能拆分，紧急通知和附件另计。",
            )}
          </p>
        )}
        {connection.level === "all" && scope === "all" && (
          <SettingsSwitch
            checked={connection.crossRoomAll ?? false}
            label={t("其它房间也推全部")}
            description={t(
              "默认关闭：其它房间只推与你相关的；开启后其它房间的普通消息也按 3 分钟合并，仍过滤噪音。",
            )}
            onChange={onCrossRoomAll}
          />
        )}
      </div>

      {/* 发进来的消息进哪个房间：和上面的推送设置分开 */}
      <div className="im-card-policy">
        <SettingsSwitch
          checked={connection.autoRoute ?? true}
          label={t("自动分房间")}
          description={t(
            "私聊里没写 #房间、也没引用推送的消息，自动分到对的房间。需要判断时在本机调一次 Claude Code 小模型，会多等几秒。",
          )}
          onChange={onAutoRoute}
        />
      </div>

      <ActivityFacts
        className="im-card-activity"
        options={timeOptions}
        facts={[
          connection.lastInboundAt
            ? {
                text: t("最近收到 {0}", { 0: shortTime(connection.lastInboundAt, timeOptions) }),
                at: connection.lastInboundAt,
              }
            : { text: t("还没收到过你的消息") },
          connection.delivery.lastSentAt
            ? {
                text: t("最近推送成功 {0}", {
                  0: shortTime(connection.delivery.lastSentAt, timeOptions),
                }),
                at: connection.delivery.lastSentAt,
              }
            : { text: t("还没推送成功过") },
          ...(connection.delivery.pending
            ? [{ text: t("待发 {0} 条", { 0: connection.delivery.pending }) }]
            : []),
        ]}
      />

      {health.problem && (
        <div className={`im-problem ${health.tone}`} role="status">
          <strong>
            {health.problem.title}
            {health.problem.since && (
              <Tooltip content={fullMessageTime(health.problem.since, timeOptions)}>
                <span>{t("（{0} 起）", { 0: shortTime(health.problem.since, timeOptions) })}</span>
              </Tooltip>
            )}
          </strong>
          {health.problem.items && (
            <ul>
              {health.problem.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
          <p>{health.problem.fix}</p>
        </div>
      )}
    </li>
  );
}

function AddConnection({
  channel,
  upgrade,
  wechatEnabled,
  acceptRisk,
  login,
  scanning,
  code,
  onChannel,
  onAcceptRisk,
  onCode,
  onBegin,
  onCancel,
  onSubmitCode,
  onDone,
  onBack,
}: {
  channel: ImChannel;
  /** 更新授权：只认这个已有的机器人，不让选渠道 */
  upgrade?: { label: string; missing: string[] };
  wechatEnabled: boolean;
  acceptRisk: boolean;
  login: ImLoginView | undefined;
  scanning: boolean;
  code: string;
  onChannel: (channel: ImChannel) => void;
  onAcceptRisk: (value: boolean) => void;
  onCode: (value: string) => void;
  onBegin: () => void;
  onCancel: () => void;
  onSubmitCode: () => void;
  onDone: () => void;
  onBack: () => void;
}) {
  const channels = (["feishu", "wechat"] as const).filter(
    (item) => item === "feishu" || wechatEnabled,
  );
  if (login?.status === "succeeded" && upgrade) {
    return (
      <div className="im-added" role="status">
        <ChannelMark channel={login.channel} />
        <strong>{t("「{0}」已更新授权", { 0: upgrade.label })}</strong>
        <p>
          {upgrade.missing.length
            ? t("还有没开通的：{0}。确认页上可能没勾全，再更新一次试试。", {
                0: upgrade.missing.map(capabilityText).join(t("；")),
              })
            : t("新功能都开通了，原来的设置没变。")}
        </p>
        <div className="dialog-actions center">
          <Button variant="primary" onClick={onDone}>
            {t("完成")}
          </Button>
        </div>
      </div>
    );
  }
  if (login?.status === "succeeded") {
    return (
      <div className="im-added" role="status">
        <ChannelMark channel={login.channel} />
        <strong>{t("{0}已连接", { 0: IM_CHANNEL_LABELS[login.channel] })}</strong>
        <p>
          {login.channel === "wechat"
            ? t("先在微信里给机器人发一条消息（比如 /help），之后才收得到推送。")
            : t("在飞书里私聊机器人发 /help 看看能做什么。")}
        </p>
        <div className="dialog-actions center">
          <Button variant="primary" onClick={onDone}>
            {t("完成")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="im-add-flow">
      {upgrade ? (
        <p className="im-guide">
          {/* 从状态栏直接进来的没看过卡片：先一句话说清这次开通什么 */}
          {upgrade.missing.length > 0 && (
            <>
              <strong className="im-upgrade-gains">
                {t("这次开通：{0}", { 0: upgrade.missing.map(capabilityName).join(t("、")) })}
              </strong>
              <br />
            </>
          )}
          {t(
            "用飞书扫码，在确认页上同意给「{0}」新增的权限和事件。扫完还是这个机器人，默认房间、推送档位、语言都不变。",
            { 0: upgrade.label },
          )}
        </p>
      ) : (
        <>
          <div className="im-channel-picker" role="radiogroup" aria-label={t("渠道")}>
            {channels.map((item) => (
              <Pressable
                key={item}
                role="radio"
                aria-checked={channel === item}
                className={channel === item ? "on" : ""}
                disabled={scanning}
                onClick={() => onChannel(item)}
              >
                <ChannelMark channel={item} />
                <span>
                  <strong>{IM_CHANNEL_LABELS[item]}</strong>
                  <small>{channelIntros[item]}</small>
                </span>
              </Pressable>
            ))}
          </div>

          <p className="im-guide">{scanGuides[channel]}</p>
        </>
      )}

      {channel === "wechat" && (
        <div className="im-risk" role="note">
          <strong>{t("个人微信有风险，默认不启用")}</strong>
          <p>
            {t(
              "个人微信没有面向第三方的公开开放平台，这里经腾讯 iLink 通道接入，可能违反平台规则，有被限制或封号的风险； 消息内容会经过微信服务器。只支持你本人在私聊里发的文字。",
            )}
          </p>
          <label>
            <Checkbox
              checked={acceptRisk}
              disabled={scanning}
              onChange={(event) => onAcceptRisk(event.target.checked)}
            />
            {t("我了解风险，仍要连接")}
          </label>
        </div>
      )}

      {login && (scanning || login.status === "failed") && (
        <div className="im-login" role="status">
          {login.qrDataUrl && scanning ? (
            <img
              className="im-qr"
              src={login.qrDataUrl}
              alt={t("{0}扫码二维码", { 0: IM_CHANNEL_LABELS[login.channel] })}
            />
          ) : null}
          <div className="im-login-copy">
            {login.status === "failed" ? (
              <strong className="im-failed">
                {t("连接失败：{0}", { 0: serverMessage(login.errorText, login.error ?? "") })}
              </strong>
            ) : (
              <>
                <strong>
                  {login.status === "waiting_scan"
                    ? t("请用{0}扫描二维码", { 0: IM_CHANNEL_LABELS[login.channel] })
                    : loginHints[login.status]}
                </strong>
                {login.qrUrl && login.channel === "feishu" && (
                  <small>
                    {t("也可以在手机上直接打开")}
                    <a href={login.qrUrl} target="_blank" rel="noreferrer">
                      {t("这个链接")}
                    </a>
                  </small>
                )}
                {login.error && (
                  <small className="im-failed">{serverMessage(login.errorText, login.error)}</small>
                )}
              </>
            )}
            {login.status === "need_code" && (
              <form
                className="im-code"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSubmitCode();
                }}
              >
                <Input
                  className="im-code-input"
                  numeric="code"
                  inputMode="numeric"
                  autoFocus
                  value={code}
                  maxLength={8}
                  aria-label={t("配对码")}
                  onChange={(event) => onCode(event.target.value.replace(/\D/g, ""))}
                />
                <Button type="submit" variant="primary" disabled={code.length < 4}>
                  {t("提交")}
                </Button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* 底部操作区：主要按钮在最右；扫码进行中只剩「取消扫码」 */}
      <div className="dialog-actions">
        {scanning ? (
          <Button onClick={onCancel}>{t("取消扫码")}</Button>
        ) : (
          <>
            <Button onClick={onBack}>{t("返回")}</Button>
            <Button
              variant="primary"
              disabled={channel === "wechat" && !acceptRisk}
              onClick={onBegin}
            >
              {login?.status === "failed"
                ? t("重新扫码")
                : upgrade
                  ? t("扫码更新授权")
                  : t("扫码连接{0}", { 0: IM_CHANNEL_LABELS[channel] })}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
