/**
 * 附近的 SuperHive（docs/research/lan-nearby.md 第一、二步）的几块界面：
 * - NearbyInviteSection：邀请面板里的「邀请附近的人」，点「邀请」把一条只能用一次的邀请直接推到对方的 Hive；
 * - NearbyKnockSection：「加入别人的房间」面板里的「附近的 SuperHive」，向开着「允许别人申请加入」的 Hive 申请，
 *   显示配对码，对方批准后把链接交给面板接着走「一个面板加入」；
 * - NearbySettingsGroup：设置 →「这台电脑」里的「附近的人」，让附近的人看到我（关 / 1 小时 / 一直开着）、名字、
 *   收邀请、允许别人申请加入；
 * - NearbyOfferCards：别人发来的邀请（点「加入」才进）和申请（核对配对码、选好房间后批准），右上角一张张卡片。
 * - NearbyPanel：上面两个面板共用的那张能折叠的卡片：标题行（找到几台、在不在扫、再扫一遍）、名单、名单空着时的
 *   说明；最下面一行左边「找不到对方？」点开是按地址添加（组播被挡、不在一个网段时的兜底）、我的地址、扫更多网段
 *   （房主点了才在后台扫整个 /16，有进度条），右边一句我这台现在怎样，点开是我这台的开关（和设置页同一份：
 *   让附近的人看到我、收邀请、允许别人申请加入，默认都开着）。两样都是弹出的小面板，不把卡片撑高。
 * 都只给房主；Server 没有这块功能（老版本、沙箱预览）时不显示。
 */
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  Invite,
  NearbyKnock,
  NearbyOffer,
  NearbyOutgoingKnock,
  NearbyPeer,
  NearbyState,
} from "@superhive/protocol";
import { formatDeadline } from "./access-api";
import { Icon, type IconName } from "./app-icons";
import { storedBoolean, storedNearbyCollapsedKey } from "./app-storage";
import { avatarHueStyle } from "./avatar";
import { Button, IconButton } from "./button";
import { showBrowserNotification } from "./browser-notify";
import { Checkbox } from "./checkbox";
import { copyTextToClipboard } from "./clipboard";
import { ControlRow } from "./control-row";
import { desktopBridge } from "./desktop-bridge";
import { LanShareNote } from "./host-settings";
import { type Locale, t, useLocale } from "./i18n";
import { Input } from "./input";
import { DurationPicker, durationPhrase } from "./invite-dialog";
import { openJoinDialog } from "./join-dialog-events";
import { Popover } from "./popover";
import { Pressable } from "./pressable";
import {
  addNearbyPeer,
  approveNearbyKnock,
  dismissNearbyOutgoing,
  fetchNearby,
  fetchNearbyIncoming,
  fetchNearbyOutgoing,
  fetchNearbyState,
  formatKnockCode,
  nearbyUnavailable,
  onNearbyEvent,
  peerDetail,
  rejectNearbyKnock,
  resolveNearbyOffer,
  scanNearby,
  sendNearbyKnock,
  sendNearbyOffer,
  startWideScan,
  stopWideScan,
  updateNearbySettings,
} from "./nearby-api";
import { Segmented } from "./segmented";
import { SettingsSwitch } from "./settings-switch";
import { Tooltip } from "./tooltip";
import { UpdateCard, UpdateProgress } from "./update-card";
import "./styles/nearby.css";

/** 邀请面板开着时多久再要一次名单：Server 最后一次调用后约 2 分钟停止浏览 */
const KEEP_BROWSING_MS = 45_000;
/** 开始找以后多久还是空的，才说「没找到」和可能的原因 */
const EMPTY_HINT_MS = 6_000;
/** 复制我的地址后对勾亮多久 */
const COPIED_MS = 1_500;
/** 按地址添加成功后「找不到对方？」旁边的「已添加 xx」留多久 */
const FOUND_MS = 5_000;
/** 附近找到这么多台才在列表上面出搜索框：少的时候一眼就看完了 */
export const PEER_SEARCH_MIN = 6;

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** 发出去的定向邀请现在怎样：等对方加入、已加入、没用就过期了、被撤销 */
export function sentInviteStatus(
  invite: Pick<Invite, "uses" | "revokedAt" | "redeemBefore" | "expiresAt">,
  now: number,
): "waiting" | "joined" | "lapsed" | "revoked" {
  if (invite.revokedAt) return "revoked";
  if (invite.uses > 0) return "joined";
  if (
    (invite.redeemBefore && Date.parse(invite.redeemBefore) <= now) ||
    (invite.expiresAt && Date.parse(invite.expiresAt) <= now)
  )
    return "lapsed";
  return "waiting";
}

/* ---------- 找附近的人（邀请面板、加入面板共用） ---------- */

/**
 * 面板开着时找附近的人：一打开就要一次名单，并让 Server 扫一遍本网段（open）；之后每 45 秒再要一次免得停，
 * 这些保活不重扫。名单和设置的变化跟着 Server 推的事件走。rescan 是「再扫一遍」，retry 是第一次就没要到时重来
 */
function useNearbyBrowse(base: string, token: string) {
  const [state, setState] = useState<NearbyState>();
  const [received, setReceived] = useState<NearbyPeer[]>([]);
  const locale = useLocale();
  const peers = useMemo(() => sortPeers(received, locale), [received, locale]);
  const [unavailable, setUnavailable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [scanError, setScanError] = useState<string>();
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  /** 打开（或点了再扫）以后看到过一次扫完：之后名单空着就是真没有，不用再等 EMPTY_HINT_MS */
  const [scanEnded, setScanEnded] = useState(false);
  const wasScanning = useRef(false);
  /** 收到过几次推送：要名单的响应是发出去那一刻的，中间推来过新的就不拿响应盖掉（扫得极快时推送先到） */
  const pushes = useRef({ state: 0, peers: 0 });

  const applyState = useCallback((next: NearbyState) => {
    if (wasScanning.current && !next.scanning) setScanEnded(true);
    wasScanning.current = Boolean(next.scanning);
    setState(next);
  }, []);

  const load = useCallback(
    (open: boolean) => {
      const before = { ...pushes.current };
      return fetchNearby(base, token, { open }).then(
        (result) => {
          // 回的不是这个接口的内容（老版本 Server 的兜底页一类）：当没有这块功能
          if (!result?.state || !Array.isArray(result.peers)) {
            setUnavailable(true);
            return;
          }
          if (pushes.current.state === before.state) applyState(result.state);
          if (pushes.current.peers === before.peers) setReceived(result.peers);
          setLoadError(undefined);
          setLoaded(true);
        },
        (reason: unknown) => {
          if (nearbyUnavailable(reason)) setUnavailable(true);
          else setLoadError(message(reason));
        },
      );
    },
    [token, base, applyState],
  );

  useEffect(() => {
    void load(true);
    const keep = window.setInterval(() => void load(false), KEEP_BROWSING_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 2_000);
    const off = onNearbyEvent((event) => {
      if (event.type === "nearby.peers") {
        pushes.current.peers += 1;
        setReceived(event.peers);
      } else if (event.type === "nearby.state") {
        pushes.current.state += 1;
        applyState(event.state);
      }
    });
    return () => {
      window.clearInterval(keep);
      window.clearInterval(tick);
      off();
    };
  }, [load, applyState]);

  const rescan = useCallback(() => {
    setScanError(undefined);
    setStartedAt(Date.now());
    setNow(Date.now());
    setScanEnded(false);
    // 先转起来：Server 开始扫时也会推 nearby.state，但点了不能等它
    wasScanning.current = true;
    setState((current) => current && { ...current, scanning: true });
    const stop = () => {
      wasScanning.current = false;
      setScanEnded(true);
      setState((current) => current && { ...current, scanning: false });
    };
    scanNearby(base, token).then(
      (scanning) => {
        if (!scanning) stop();
      },
      (reason: unknown) => {
        setScanError(message(reason));
        stop();
      },
    );
  }, [token, base]);

  const retry = useCallback(() => {
    setLoadError(undefined);
    setStartedAt(Date.now());
    setNow(Date.now());
    void load(true);
  }, [load]);

  /** 名单空着时还算不算「正在找」：要名单、在扫，或者刚打开还没看到扫完（老版本 Server 不报扫没扫） */
  const searching =
    !loaded || Boolean(state?.scanning) || (!scanEnded && now - startedAt < EMPTY_HINT_MS);

  return {
    state,
    peers,
    unavailable,
    loaded,
    loadError,
    scanError,
    now,
    searching,
    rescan,
    retry,
    applyState,
  };
}

type NearbyBrowse = ReturnType<typeof useNearbyBrowse>;

/** 按名字或 IP 找附近的 SuperHive：不分大小写，不管空格 */
export function matchesPeer(peer: NearbyPeer, query: string): boolean {
  const normalize = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, "");
  const needle = normalize(query);
  return (
    !needle ||
    normalize(peer.user ?? "").includes(needle) ||
    normalize(peer.name).includes(needle) ||
    peer.address.includes(needle)
  );
}

/** 附近找到的多了，列表上面出一个搜索框：返回筛过的名单、搜索框和筛完一个不剩时的说明 */
function usePeerSearch(peers: readonly NearbyPeer[]) {
  const [query, setQuery] = useState("");
  // 搜着的时候名单变短了也别把框收掉：打的字和筛选会一起没了
  const visible = peers.length >= PEER_SEARCH_MIN || query !== "";
  const shown = visible ? peers.filter((peer) => matchesPeer(peer, query)) : peers;
  const box = visible ? (
    <Input
      type="search"
      size="sm"
      className="nearby-search"
      value={query}
      prefix={<Icon name="search" size={14} />}
      placeholder={t("按名字或 IP 找")}
      aria-label={t("按名字或 IP 找附近的 SuperHive")}
      onChange={(event) => setQuery(event.target.value)}
      onClear={() => setQuery("")}
      onKeyDown={(event) => {
        // 加入面板本身是个表单：回车别当成提交
        if (event.key === "Enter") event.preventDefault();
        // 有字时 Esc 只清搜索：邀请面板（window）、加入面板（document）按 Esc 关自己的监听不看
        // defaultPrevented，不拦住冒泡就连面板一起关了，粘好的链接也没了
        if (event.key === "Escape" && query) {
          event.preventDefault();
          event.stopPropagation();
          setQuery("");
        }
      }}
    />
  ) : null;
  const none =
    visible && shown.length === 0 ? (
      <p className="nearby-search-none" role="status">
        {t("没有名字或 IP 里带「{0}」的。", { 0: query.trim() })}
      </p>
    ) : null;
  return { shown, box, none, many: visible };
}

/** 标题行右边的小字：在扫、出错了、多久前扫过 */
function headStatus(browse: NearbyBrowse): { text: string; tone?: "busy" | "danger" } | undefined {
  if (browse.loadError) return { text: t("出错了"), tone: "danger" };
  if (!browse.loaded || browse.state?.scanning) return { text: t("正在扫描…"), tone: "busy" };
  const at = browse.state?.scannedAt;
  if (!at) return undefined;
  const minutes = Math.round((browse.now - Date.parse(at)) / 60_000);
  return { text: minutes < 1 ? t("刚刚扫过") : t("{0} 分钟前扫过", { 0: minutes }) };
}

/**
 * 组播好像收不到：扫完了，名单里有本网段里挨个地址问到的，却一台都不是 mDNS 找到的。问得到说明对方开着
 * 「让附近的人看到我」、和我们在一个网段，开着的都在广播，组播通的话至少有一台是 mDNS 找到的。这时只能挨个地址问，
 * 可能漏掉几台（公司 Wi-Fi 上 ARP 一多就不回），提醒找不到人时按地址添加。mDNS 本身出错时上面已经有一条提示，
 * 在扫、只有手动加的、只有别的网段的（组播本来就过不去）都不说；老版本 Server 不带 via，当作 mDNS
 */
export function multicastSeemsBlocked(
  state: NearbyState | undefined,
  peers: NearbyPeer[],
): boolean {
  if (!state || state.scanning || !state.scannedAt || state.blockedReason) return false;
  return (
    peers.some(
      (peer) =>
        (peer.via === "scan" || peer.via === "hello" || peer.via === "relay") && !peer.otherSubnet,
    ) && peers.every((peer) => peer.via !== undefined && peer.via !== "mdns")
  );
}

/** 名单空着时的那一块：左边图标，中间一句标题、一句说明，右边能直接点的按钮（一块横着放，不把卡片撑高） */
function NearbyEmpty({
  icon,
  busy = false,
  tone,
  title,
  text,
  children,
}: {
  icon: IconName;
  /** 正在找：图标外面一圈圈往外扩 */
  busy?: boolean;
  tone?: "danger";
  title: string;
  text?: string | undefined;
  children?: ReactNode;
}) {
  return (
    <div className={`nearby-empty${tone ? ` ${tone}` : ""}`} role="status">
      <span className={`nearby-empty-icon${busy ? " busy" : ""}`} aria-hidden="true">
        <Icon name={icon} size={16} />
      </span>
      <span className="nearby-empty-copy">
        <strong>{title}</strong>
        {text && <p>{text}</p>}
      </span>
      {children && <div className="nearby-empty-actions">{children}</div>}
    </div>
  );
}

/** 名单里的一台：头像（名字的第一个字）、名字、地址，右边是状态和按钮；extra 放这一行下面（出错、申请表单） */
function NearbyPeerRow({
  peer,
  fresh,
  status,
  action,
  extra,
}: {
  peer: NearbyPeer;
  /** 刚按地址加进来：亮一下，告诉人加的是哪一台 */
  fresh: boolean;
  status?: ReactNode;
  action?: ReactNode;
  extra?: ReactNode;
}) {
  // 大字是对方进 Hive 时填的名字，电脑名做标签；老版本、对方还没打开过页面的只有电脑名
  const title = peerTitle(peer);
  return (
    <li className={`nearby-peer${fresh ? " fresh" : ""}`}>
      <div className="nearby-peer-row">
        <span className="nearby-peer-avatar" style={avatarHueStyle(title)} aria-hidden="true">
          {Array.from(title.trim())[0]?.toLocaleUpperCase() ?? "?"}
        </span>
        <div className="nearby-peer-copy">
          <span className="nearby-peer-title">
            <strong>{title}</strong>
            {peer.user && (
              <Tooltip content={t("对方的电脑：{0}", { 0: peer.name })}>
                <span className="nearby-peer-device">
                  <Icon name="devices" size={12} />
                  {peer.name}
                </span>
              </Tooltip>
            )}
          </span>
          <small>
            {peerDetail(peer)}
            {peer.otherSubnet ? t(" · 其他网段") : null}
            {peer.changedId ? (
              <span className="nearby-warn">{t(" · 和以前不是同一台")}</span>
            ) : null}
          </small>
        </div>
        {status}
        {action}
      </div>
      {extra}
    </li>
  );
}

/**
 * 名单按界面语言排：中文界面按拼音，英文界面按字母。Server 推来的顺序是固定规则排的，
 * 不知道看的人用什么语言，所以这里再排一次。先比大字显示的名字，一样再比电脑名、ID
 */
export function sortPeers(peers: readonly NearbyPeer[], locale: Locale): NearbyPeer[] {
  const { compare } = new Intl.Collator(locale);
  return [...peers].sort(
    (a, b) => compare(peerTitle(a), peerTitle(b)) || compare(a.name, b.name) || compare(a.id, b.id),
  );
}

/** 名单上大字显示的：对方进 Hive 时填的名字，没有就是电脑名 */
export function peerTitle(peer: Pick<NearbyPeer, "name" | "user">): string {
  return peer.user ?? peer.name;
}

/** 行里的小标签：等对方加入、已加入、不收邀请 */
function NearbyPill({
  tone,
  icon,
  children,
}: {
  tone?: "success" | "muted";
  icon?: IconName;
  children: ReactNode;
}) {
  return (
    <span className={`nearby-pill${tone ? ` ${tone}` : ""}`}>
      {icon && <Icon name={icon} size={12} />}
      {children}
    </span>
  );
}

/**
 * 我的地址：对方找不到我时（组播被挡、不在一个网段），让对方在「找不到对方？」里按地址添加，对方问到这台时这台的名单里
 * 也会出现对方。点一下复制。别人看不到我时对方输入了也问不到，不显示（我这台的开关里能打开）
 */
function NearbyMine({ state }: { state: NearbyState | undefined }) {
  const [copied, setCopied] = useState(false);
  // 对勾亮一会儿变回去，再点还有反应
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const mine = state?.addresses?.[0];
  if (!state || !mine || state.visibility === "off") return null;
  return (
    <div className="nearby-find-section">
      <span className="nearby-find-row">
        <strong>{t("我的地址")}</strong>
        <Button
          size="sm"
          variant="ghost"
          className="nearby-mine"
          aria-label={t("复制我的地址 {0}", { 0: mine })}
          onClick={() =>
            void copyTextToClipboard(mine).then(
              () => setCopied(true),
              () => undefined,
            )
          }
        >
          <code>{mine}</code>
          <Icon name={copied ? "check" : "copy"} size={13} />
        </Button>
      </span>
      <small>
        {t("对方也找不到你时，把这个地址发给对方，让对方在「找不到对方？」里按地址添加。")}
      </small>
    </div>
  );
}

/** 「1 小时」到几点：21:58 */
function untilTime(state: NearbyState): string | undefined {
  if (state.visibility !== "hour" || !state.visibleUntil) return undefined;
  return new Date(state.visibleUntil).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 我这台的一个开关（弹出的小面板里一行）：左边名字和一句说明，右边滑块；整行可点 */
function NearbySwitch({
  checked,
  label,
  tip,
  onChange,
}: {
  checked: boolean;
  label: string;
  tip: string;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  // 整行都能点；读屏念短名字，下面那句说明当描述
  return (
    <Pressable
      role="switch"
      aria-checked={checked}
      aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-tip`}
      className="nearby-switch"
      onClick={() => onChange(!checked)}
    >
      <span className="nearby-control-copy">
        <strong id={`${id}-label`}>{label}</strong>
        <small id={`${id}-tip`}>{tip}</small>
      </span>
      <i className="switch-control" aria-hidden="true">
        <b />
      </i>
    </Pressable>
  );
}

/** 卡片最下面右边那一句：我这台现在在附近的人那边怎样（看得到、几点自动关、看不到、不收邀请） */
export function nearbyMeSummary(state: NearbyState): string {
  const until = untilTime(state);
  const seen =
    state.visibility === "off"
      ? t("附近的人看不到你")
      : until
        ? t("附近的人看得到你，{0} 自动关", { 0: until })
        : t("附近的人看得到你");
  return state.visibility !== "off" && !state.acceptOffers
    ? t("{0} · 不收邀请", { 0: seen })
    : seen;
}

/**
 * 我这台在附近的人那边怎么出现：让附近的人看到我（关 / 1 小时 / 一直开着）、收邀请、允许别人申请加入。
 * 和设置页「附近的人」是同一份设置，默认都开着；在面板里点卡片右下角那一句就能直接开关，不用去设置里找（rd-mini #613）
 */
function NearbyMyControls({
  base,
  token,
  state,
  onState,
  onError,
}: {
  base: string;
  token: string;
  state: NearbyState | undefined;
  /** 改完 Server 回的设置：直接套上，不等推送 */
  onState: (state: NearbyState) => void;
  /** 出错了写原因；再改一次时先清掉（undefined） */
  onError: (message: string | undefined) => void;
}) {
  const labelId = useId();
  /** 刚点的那一项：Server 回来之前先亮着，连按方向键时从它往后走，不从旧值算 */
  const [picked, setPicked] = useState<NearbyState["visibility"]>();
  if (!state) return null;
  const change = (patch: Parameters<typeof updateNearbySettings>[2]) => {
    onError(undefined);
    updateNearbySettings(base, token, patch).then(
      (next) => {
        // 老版本 Server 回的不是这个形状：等推送
        if (next) onState(next);
        if (patch.visibility)
          setPicked((current) => (current === patch.visibility ? undefined : current));
      },
      (reason: unknown) => {
        onError(message(reason));
        if (patch.visibility) setPicked(undefined);
      },
    );
  };
  const visibility = picked ?? state.visibility;
  const until = untilTime(state);
  return (
    <div className="nearby-controls">
      <div className="nearby-visibility">
        <span className="nearby-control-copy">
          <strong id={labelId}>{t("让附近的人看到我")}</strong>
          <small>
            {until
              ? t("{0} 自动关", { 0: until })
              : t("关掉以后附近的人找不到你，也没法给你发邀请、申请加入")}
          </small>
        </span>
        <Segmented
          variant="compact"
          aria-labelledby={labelId}
          value={visibility}
          options={[
            { value: "off", label: t("关") },
            { value: "hour", label: t("1 小时") },
            { value: "always", label: t("一直开着") },
          ]}
          onChange={(next) => {
            // 再点一下「1 小时」是从现在起再算 1 小时；另外两项点了没变的不用发
            if (next === visibility && next !== "hour") return;
            setPicked(next);
            change({ visibility: next });
          }}
        />
      </div>
      <NearbySwitch
        checked={state.acceptOffers}
        label={t("收邀请")}
        tip={t("关掉后附近的人还能看到你，但不能直接给你发邀请")}
        onChange={(acceptOffers) => change({ acceptOffers })}
      />
      {/* 老版本 Server 没有这一项 */}
      {state.acceptKnocks !== undefined && (
        <NearbySwitch
          checked={state.acceptKnocks}
          label={t("允许别人申请加入")}
          tip={t(
            "关着时附近的人能看到你，但只能等你邀请。开着时申请会弹一张卡片，核对配对码后由你选房间批准",
          )}
          onChange={(acceptKnocks) => change({ acceptKnocks })}
        />
      )}
      <small className="nearby-controls-note">
        {t("和设置 →「这台电脑」→「附近的人」是同一份设置。")}
      </small>
    </div>
  );
}

/** 按地址添加：网段太大扫不完、不在一个网段、网络把设备隔开时，输入对方的地址直接问 */
function NearbyAddressForm({
  base,
  token,
  onFound,
  onCancel,
}: {
  base: string;
  token: string;
  onFound: (peer: NearbyPeer) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const boxRef = useRef<HTMLInputElement>(null);

  const add = async () => {
    const address = value.trim();
    if (!address || adding) return;
    setAdding(true);
    setError(undefined);
    try {
      onFound(await addNearbyPeer(base, token, address));
    } catch (reason) {
      setError(message(reason));
      setAdding(false);
    }
  };

  return (
    <div
      className="nearby-address"
      role="group"
      aria-label={t("按地址添加")}
      onKeyDown={(event) => {
        // Esc 挂在整块上：焦点在「添加」上时也一样。有字先清字（焦点回到框里：「添加」清完字就灰了，
        // 焦点留在它上面会掉到页面上，再按 Esc 就把邀请面板关了），没字收起这个小面板；都别把邀请面板一起关了
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (value) {
          setValue("");
          setError(undefined);
          boxRef.current?.focus();
        } else if (!adding) onCancel();
      }}
    >
      <strong>{t("按地址添加")}</strong>
      <ControlRow size="sm">
        <Input
          ref={boxRef}
          value={value}
          autoFocus
          placeholder={t("对方的地址，比如 192.168.1.23")}
          aria-label={t("对方的地址")}
          spellCheck={false}
          autoComplete="off"
          invalid={Boolean(error)}
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            // 加入面板本身是个表单：回车别当成提交
            event.preventDefault();
            void add();
          }}
        />
        <Button
          variant="primary"
          loading={adding}
          disabled={!value.trim()}
          onClick={() => void add()}
        >
          {t("添加")}
        </Button>
      </ControlRow>
      {error ? (
        <small className="nearby-address-error" role="alert">
          {error}
        </small>
      ) : (
        <small>
          {t(
            "对方也要打开「让附近的人看到我」。端口不是 8787 时连端口一起写，比如 192.168.1.23:8797。不在同一网段也能加，加过一个，他那个网段的其他人也会出现。",
          )}
        </small>
      )}
    </div>
  );
}

/* ---------- 扫更多网段 ---------- */

/** 10.253.0.0/16 → 10.253.x.x（好几块时用 / 隔开） */
export function wideRangeText(ranges: readonly string[]): string {
  return ranges.map((range) => range.replace(/\.0\.0\/16$/, ".x.x")).join(" / ");
}

/** 10:20（24 小时制） */
function clockText(date: Date): string {
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

/** 扫更多网段里的时间：今天的写「今天 10:20」，别的写「12-15 10:20」 */
export function wideTimeText(ms: number, now: number): string {
  const date = new Date(ms);
  const time = clockText(date);
  if (date.toDateString() === new Date(now).toDateString()) return t("今天 {0}", { 0: time });
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

/** 几点以后可以再扫：进到下一分钟（10:29:12 写 10:30，免得到了 10:29 还点不了） */
function wideNextAt(state: NonNullable<NearbyState["wideScan"]>): number | undefined {
  if (!state.nextAt) return undefined;
  return Math.ceil(Date.parse(state.nextAt) / 60_000) * 60_000;
}

/**
 * 「扫更多网段」那一块（rd-mini #1158）：平常只扫本网段和记住的网段，跨网段的同事找不到时房主点这个，在后台挨个问
 * 本机所在的整个 /16。第一次点先在这里用一句话说清楚会做什么、再点「开始」；扫的时候是进度条和「停止」，面板关了也
 * 接着扫；扫完写上次扫完的时间和找到几台，10 分钟内按钮灰着。点下去马上灰掉，等 Server 回来，点得再快也只发一次。
 * 老版本 Server、只听本机地址（state 里没有 wideScan）、没有能扫的网卡时不显示
 */
function NearbyWideScan({
  base,
  token,
  state,
  now,
  onState,
  onError,
}: {
  base: string;
  token: string;
  state: NearbyState | undefined;
  now: number;
  onState: (state: NearbyState) => void;
  onError: (message: string | undefined) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 同步挡住连点：setBusy 要等下一次渲染才生效，两次点击之间还来不及 */
  const busyRef = useRef(false);
  const wide = state?.wideScan;
  if (!wide || (wide.ranges.length === 0 && wide.status !== "running")) return null;
  const range = wideRangeText(wide.ranges);

  const run = (action: "start" | "stop") => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    onError(undefined);
    (action === "start" ? startWideScan : stopWideScan)(base, token)
      .then(
        (next) => {
          setConfirming(false);
          if (next) onState(next);
        },
        (reason: unknown) => onError(message(reason)),
      )
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  if (wide.status === "running") {
    const total = wide.total ?? 0;
    const done = Math.min(wide.done ?? 0, total);
    const where = wide.current
      ? t("正在扫 {0}", { 0: wide.current.replace(/\.0$/, ".x") })
      : t("等这个网段先扫完");
    return (
      <div className="nearby-wide running" role="group" aria-label={t("扫更多网段")}>
        <UpdateProgress
          label={t("扫更多网段的进度")}
          value={total > 0 ? (done / total) * 100 : undefined}
        />
        <div className="nearby-wide-row">
          <span className="nearby-wide-text" role="status">
            {where}
            {" · "}
            {t("{0}/{1} 段", { 0: done, 1: total })}
            {" · "}
            {t("找到 {0} 台", { 0: wide.found ?? 0 })}
          </span>
          <Button size="sm" disabled={busy} onClick={() => run("stop")}>
            {t("停止")}
          </Button>
        </div>
        <small>{t("关掉面板也会接着扫，扫到的人会出现在名单里，下次打开面板也会先找他们。")}</small>
      </div>
    );
  }

  if (confirming && wide.status === "idle")
    return (
      <div className="nearby-wide confirm" role="group" aria-label={t("扫更多网段")}>
        <p>
          {t(
            "会挨个问你所在网络（{0}）里的每个地址，大约要十几分钟，可以随时停；有的公司安全软件会把这种挨个问当成扫描。",
            { 0: range },
          )}
        </p>
        <div className="nearby-wide-actions">
          <Button size="sm" disabled={busy} onClick={() => setConfirming(false)}>
            {t("取消")}
          </Button>
          <Button size="sm" variant="primary" loading={busy} onClick={() => run("start")}>
            {t("开始")}
          </Button>
        </div>
      </div>
    );

  const nextAt = wideNextAt(wide);
  const cooling = nextAt !== undefined && nextAt > now;
  const ended = wide.endedAt ? Date.parse(wide.endedAt) : undefined;
  const last =
    ended === undefined
      ? t("同事在别的网段、名单里没有？可以把整个 {0} 扫一遍。", { 0: range })
      : wide.status === "done"
        ? t("上次扫完：{0}，找到 {1} 台", { 0: wideTimeText(ended, now), 1: wide.found ?? 0 })
        : t("上次扫到一半停了：{0}，找到 {1} 台", {
            0: wideTimeText(ended, now),
            1: wide.found ?? 0,
          });
  return (
    <div className="nearby-wide" role="group" aria-label={t("扫更多网段")}>
      <div className="nearby-wide-row">
        <span className="nearby-wide-text">{last}</span>
        <Button
          size="sm"
          loading={busy}
          disabled={cooling}
          onClick={() => (wide.status === "idle" ? setConfirming(true) : run("start"))}
        >
          {t("扫更多网段")}
        </Button>
      </div>
      {cooling && <small>{t("刚扫过，{0} 后可以再扫", { 0: clockText(new Date(nextAt)) })}</small>}
      {wide.heard && (
        <small>
          {t("同事 {0} {1} 扫过整个 {2}，他最近见过的网段会转告过来。", {
            0: wide.heard.by,
            1: wideTimeText(Date.parse(wide.heard.at), now),
            2: wideRangeText([wide.heard.range]),
          })}
        </small>
      )}
    </div>
  );
}

/** 扫更多网段在后台扫着时，卡片最下面「找不到对方？」旁边写一句进度（点开小面板能看进度条、停下） */
function wideRunningText(state: NearbyState | undefined): string | undefined {
  const wide = state?.wideScan;
  if (wide?.status !== "running") return undefined;
  return t("正在扫更多网段 {0}/{1}", {
    0: Math.min(wide.done ?? 0, wide.total ?? 0),
    1: wide.total ?? 0,
  });
}

function ChevronGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="m4 6 4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 「附近的 SuperHive」这一块（邀请面板、加入面板共用）：一张能折叠的卡片。标题行写着找到几台、一句这块能干什么、
 * 在不在扫，右边「再扫一遍」；展开是名单（一台一行），名单空着时按情况（在找、没找到、出错、只听本机）给一句话和按钮。
 * 最下面一行：左边「找不到对方？」点开是按地址添加、我的地址、扫更多网段；右边一句我这台现在怎样，点开是我这台的开关。
 * 这两样都是弹出的小面板，不把卡片撑高。折没折起来记在本机，两个面板共用。
 * top 放在标题行下面、折起来也露着（加入面板发出去的申请：配对码不能藏起来）
 */
function NearbyPanel({
  browse,
  base,
  token,
  title,
  hint,
  nothing,
  top,
  renderPeer,
}: {
  browse: NearbyBrowse;
  base: string;
  token: string;
  title: string;
  /** 标题后面一句：这块能干什么 */
  hint: string;
  /** 扫完了一台也没有时的说明 */
  nothing: string;
  top?: ReactNode;
  renderPeer: (peer: NearbyPeer, fresh: boolean) => ReactNode;
}) {
  const bodyId = useId();
  const titleId = useId();
  const { state, peers } = browse;
  const search = usePeerSearch(peers);
  const [collapsed, setCollapsed] = useState(() => storedBoolean(storedNearbyCollapsedKey, false));
  /** 弹出的小面板：find=找不到对方？，me=我这台的开关 */
  const [popover, setPopover] = useState<"find" | "me">();
  const [found, setFound] = useState<NearbyPeer>();
  /** 面板里改开关、扫更多网段没成：写在名单下面，再改一次或点刷新时清掉 */
  const [settingError, setSettingError] = useState<string>();
  const findRef = useRef<HTMLButtonElement>(null);
  const meRef = useRef<HTMLButtonElement>(null);

  // 「已添加 xx」留一会儿就收起，那一行的高亮也跟着去掉
  useEffect(() => {
    if (!found) return;
    const timer = window.setTimeout(() => setFound(undefined), FOUND_MS);
    return () => window.clearTimeout(timer);
  }, [found]);

  const loopback = state?.blockedReason === "loopback";
  const status = loopback ? undefined : headStatus(browse);
  const toggle = () => {
    setCollapsed(!collapsed);
    localStorage.setItem(storedNearbyCollapsedKey, String(!collapsed));
    setPopover(undefined);
  };
  const closePopover = useCallback(() => setPopover(undefined), []);
  /** 关掉「找不到对方？」并把焦点还给它（地址框里 Esc、加上了一台）：不然焦点掉到 body，Tab 会跑到面板后面 */
  const closeFind = () => {
    setPopover(undefined);
    findRef.current?.focus();
  };
  // 点了刷新：上次改开关没成的提示一起清掉（再扫失败的 rescan 自己清）
  const rescan = () => {
    setSettingError(undefined);
    // 要名单出错了：重新要一次名单（带 open=1，照样扫），红条和标题行的「出错了」跟着消
    if (browse.loadError) browse.retry();
    else browse.rescan();
  };

  const list = loopback ? (
    <NearbyEmpty
      icon="alert"
      title={t("只能在这台电脑上用")}
      text={t("这台 Hive 只听本机地址，附近的电脑连不上。")}
    />
  ) : browse.loadError && peers.length === 0 ? (
    <NearbyEmpty icon="alert" tone="danger" title={t("没能找附近的人")} text={browse.loadError}>
      <Button size="sm" onClick={browse.retry}>
        {t("重试")}
      </Button>
    </NearbyEmpty>
  ) : peers.length > 0 ? (
    <>
      {search.box}
      {search.none}
      {search.shown.length > 0 && (
        <ul className={`nearby-peers${search.many ? " many" : ""}`}>
          {search.shown.map((peer) => renderPeer(peer, found?.id === peer.id))}
        </ul>
      )}
    </>
  ) : browse.searching ? (
    <NearbyEmpty
      icon="devices"
      busy
      title={t("正在找附近的 SuperHive…")}
      text={t("会挨个问一遍这个网段和找到过同事的网段，一般十几秒，网段多时要久一点。")}
    />
  ) : (
    <NearbyEmpty icon="search" title={t("附近没有找到")} text={nothing}>
      <Button size="sm" onClick={rescan}>
        {t("再扫一遍")}
      </Button>
    </NearbyEmpty>
  );

  const problem = browse.scanError ?? settingError;
  const problemAlert = problem && (
    <p className="nearby-alert danger" role="alert">
      <Icon name="alert" size={14} />
      <span>{problem}</span>
    </p>
  );
  const wideRunning = wideRunningText(state);
  return (
    <section className={`nearby-panel${collapsed ? " collapsed" : ""}`} aria-labelledby={titleId}>
      <div className="nearby-panel-head">
        <Pressable
          className="nearby-panel-toggle"
          aria-expanded={!collapsed}
          aria-controls={collapsed ? undefined : bodyId}
          onClick={toggle}
        >
          <span className="nearby-panel-icon" aria-hidden="true">
            <Icon name="devices" size={15} />
          </span>
          <span className="nearby-panel-titles">
            <strong id={titleId}>
              {title}
              {peers.length > 0 && <span className="nearby-count">{peers.length}</span>}
            </strong>
            <small>{hint}</small>
          </span>
          {status && (
            <span className={`nearby-panel-status${status.tone ? ` ${status.tone}` : ""}`}>
              {status.text}
            </span>
          )}
          <ChevronGlyph className="nearby-panel-chevron" />
        </Pressable>
        {!loopback && (
          <span className="nearby-panel-tools">
            <IconButton
              size="sm"
              label={state?.scanning ? t("正在扫描…") : t("再扫一遍")}
              disabled={Boolean(state?.scanning) || (!browse.loaded && !browse.loadError)}
              onClick={rescan}
            >
              <span className={`nearby-refresh${state?.scanning ? " spinning" : ""}`}>
                <Icon name="refresh" size={15} />
              </span>
            </IconButton>
          </span>
        )}
      </div>
      {top && <div className="nearby-panel-top">{top}</div>}
      {!collapsed && (
        <div id={bodyId} className="nearby-panel-body">
          {state?.blockedReason === "error" && (
            <p className="nearby-alert" role="status">
              <Icon name="alert" size={14} />
              <span>
                {t(
                  "组播用不了：{0}。Mac 上请在「系统设置 → 隐私与安全性 → 本地网络」里允许 SuperHive，打开以后点刷新再试。",
                  { 0: state.error ?? t("原因未知") },
                )}
              </span>
            </p>
          )}
          {list}
          {!loopback && multicastSeemsBlocked(state, peers) && (
            <p className="nearby-alert" role="note">
              <Icon name="info" size={14} />
              <span>
                {t(
                  "没收到附近电脑的组播（公司网络常这样），只能挨个地址去问，可能漏掉几台。找不到对方时，请对方把他那边「找不到对方？」里的「我的地址」发给你，再点下面的「找不到对方？」按地址添加。",
                )}
              </span>
            </p>
          )}
          {/* 名单已经有了、后来一次要名单失败（Server 重启、网络抖一下）：名单照常列，这里说一声、给重试 */}
          {browse.loadError && peers.length > 0 && !loopback && (
            <div className="nearby-alert danger" role="alert">
              <Icon name="alert" size={14} />
              <span>{browse.loadError}</span>
              <Button size="sm" variant="link" onClick={browse.retry}>
                {t("重试")}
              </Button>
            </div>
          )}
          {/* 小面板开着时提示写在小面板里（在那里点的开关、扫描），不然被它盖住 */}
          {!popover && problemAlert}
          {!loopback && (
            <div className="nearby-panel-foot">
              <span className="nearby-foot-ask">
                <Button
                  ref={findRef}
                  size="sm"
                  variant="ghost"
                  className="nearby-foot-trigger"
                  aria-haspopup="dialog"
                  aria-expanded={popover === "find"}
                  onClick={() => setPopover((current) => (current === "find" ? undefined : "find"))}
                >
                  {t("找不到对方？")}
                  <ChevronGlyph />
                </Button>
                {found ? (
                  <span className="nearby-found" role="status">
                    <Icon name="check" size={13} />
                    {t("已添加 {0}", { 0: peerTitle(found) })}
                  </span>
                ) : wideRunning ? (
                  <span className="nearby-foot-progress" role="status">
                    {wideRunning}
                  </span>
                ) : null}
              </span>
              {state && (
                <Tooltip content={t("让附近的人看到我、收邀请、允许别人申请加入")}>
                  <Button
                    ref={meRef}
                    size="sm"
                    variant="ghost"
                    className={`nearby-foot-trigger nearby-me${state.visibility === "off" ? " off" : ""}`}
                    aria-haspopup="dialog"
                    aria-expanded={popover === "me"}
                    onClick={() => setPopover((current) => (current === "me" ? undefined : "me"))}
                  >
                    <Icon name={state.visibility === "off" ? "eye-off" : "eye"} size={13} />
                    {nearbyMeSummary(state)}
                    <Icon name="settings" size={13} />
                  </Button>
                </Tooltip>
              )}
            </div>
          )}
          {popover === "find" && !loopback && (
            <Popover
              anchorRef={findRef}
              label={t("找不到对方？")}
              className="nearby-find"
              onClose={closePopover}
            >
              <NearbyAddressForm
                base={base}
                token={token}
                onFound={(peer) => {
                  setFound(peer);
                  closeFind();
                }}
                onCancel={closeFind}
              />
              <NearbyMine state={state} />
              <NearbyWideScan
                base={base}
                token={token}
                state={state}
                now={browse.now}
                onState={browse.applyState}
                onError={setSettingError}
              />
              {problemAlert}
            </Popover>
          )}
          {popover === "me" && !loopback && (
            <Popover
              anchorRef={meRef}
              align="end"
              label={t("我这台在附近的人那边")}
              className="nearby-me-popover"
              onClose={closePopover}
            >
              <NearbyMyControls
                base={base}
                token={token}
                state={state}
                onState={browse.applyState}
                onError={setSettingError}
              />
              {problemAlert}
            </Popover>
          )}
        </div>
      )}
    </section>
  );
}

/* ---------- 邀请面板：邀请附近的人 ---------- */

/**
 * 有效期、能不能直接让 Agent 干活、能不能看执行过程和工作区文件、能不能再邀请别人，都用面板顶部「对方进来后可以」
 * 里已经选好的；每一行的「邀请」悬停时写明按上面的设置、多久内有效。sent 是这个房间发过的定向邀请（邀请列表里来的），
 * 每一行的「已邀请，等对方加入」「已加入」按它判断
 */
export function NearbyInviteSection({
  base,
  adminToken,
  roomId,
  minutes,
  allowAgents,
  showTrace,
  showFiles = true,
  allowInvite,
  inviter,
  invites,
  onSent,
  onUnavailable,
}: {
  base: string;
  adminToken: string;
  roomId: string;
  /** undefined：自定义时长填得不对，先不让发 */
  minutes: number | null | undefined;
  allowAgents: boolean;
  showTrace: boolean;
  /** 允许对方查看工作区文件和改动（不给按开） */
  showFiles?: boolean;
  /** 允许对方再邀请别人（不给按关） */
  allowInvite?: boolean;
  /** 发邀请的人（房主在页面上用的名字），对方卡片上写「xx 邀请你」 */
  inviter?: string | undefined;
  invites: readonly Invite[];
  /** 发出去了：邀请列表刷新一下 */
  onSent: () => void;
  /** 这台 Server 没有附近的人（老版本、关掉了）：这一块不出现，面板顶部的说明跟着只说邀请链接 */
  onUnavailable?: () => void;
}) {
  const browse = useNearbyBrowse(base, adminToken);
  const validity = durationPhrase(minutes);
  const [sending, setSending] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const unavailable = Boolean(browse.unavailable);
  useEffect(() => {
    if (unavailable) onUnavailable?.();
  }, [onUnavailable, unavailable]);

  if (browse.unavailable) return null;

  // 同一台发过好几次时看最近的一条
  const latestFor = (peer: NearbyPeer) =>
    invites
      .filter((invite) => invite.sentTo?.id === peer.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

  async function send(peer: NearbyPeer) {
    if (minutes === undefined) return;
    setSending(peer.id);
    setErrors((current) => {
      const next = { ...current };
      delete next[peer.id];
      return next;
    });
    try {
      await sendNearbyOffer(base, adminToken, peer.id, {
        roomId,
        expiresInMinutes: minutes,
        allowAgents,
        showTrace,
        showFiles,
        allowInvite: allowInvite ?? false,
        ...(inviter ? { inviter } : {}),
      });
      onSent();
    } catch (reason) {
      setErrors((current) => ({ ...current, [peer.id]: message(reason) }));
    } finally {
      setSending(undefined);
    }
  }

  return (
    <NearbyPanel
      browse={browse}
      base={base}
      token={adminToken}
      title={t("邀请附近的人")}
      hint={t("按上面的设置发一条只能用一次的邀请，对方点「加入」才进来")}
      nothing={t(
        "对方要开着「让附近的人看到我」（默认开着）。不在同一网段的同事找不到时，点下面的「找不到对方？」按地址添加，填对方那边的「我的地址」；加过一个，他那个网段的其他人也会出现。也可以把邀请链接发给对方。",
      )}
      renderPeer={(peer, fresh) => {
        const invite = latestFor(peer);
        const sent = invite ? sentInviteStatus(invite, browse.now) : undefined;
        const accepts = peer.caps.includes("invite");
        return (
          <NearbyPeerRow
            key={peer.id}
            peer={peer}
            fresh={fresh}
            status={
              sent === "joined" ? (
                <NearbyPill tone="success" icon="check">
                  {t("已加入")}
                </NearbyPill>
              ) : sent === "waiting" ? (
                <NearbyPill icon="clock">{t("已邀请，等对方加入")}</NearbyPill>
              ) : !accepts ? (
                <NearbyPill tone="muted">{t("不收邀请")}</NearbyPill>
              ) : undefined
            }
            action={
              accepts && (
                <Tooltip
                  content={
                    validity
                      ? t("按上面的设置邀请 {0}，{1}；对方点「加入」才进来", {
                          0: peerTitle(peer),
                          1: validity,
                        })
                      : t("上面的自定义有效期还没填对")
                  }
                >
                  <Button
                    size="sm"
                    variant={invite ? "ghost" : "secondary"}
                    loading={sending === peer.id}
                    disabled={
                      (sending !== undefined && sending !== peer.id) || minutes === undefined
                    }
                    aria-label={
                      invite
                        ? t("再邀请 {0} 一次", { 0: peerTitle(peer) })
                        : t("邀请 {0}", { 0: peerTitle(peer) })
                    }
                    onClick={() => void send(peer)}
                  >
                    {invite ? t("再邀请一次") : t("邀请")}
                  </Button>
                </Tooltip>
              )
            }
            extra={
              errors[peer.id] && (
                <small className="nearby-peer-error" role="alert">
                  {errors[peer.id]}
                </small>
              )
            }
          />
        );
      }}
    />
  );
}

/* ---------- 设置 → 这台电脑：附近的人 ---------- */

export function NearbySettingsGroup({
  base,
  authToken,
  lanBlocked,
}: {
  base: string;
  authToken: string | undefined;
  /** 桌面端关着局域网访问：整组变灰，给「去打开」 */
  lanBlocked?: { openSettings: () => void } | undefined;
}) {
  const [state, setState] = useState<NearbyState>();
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string>();
  const [name, setName] = useState("");
  const editing = useRef(false);

  useEffect(() => {
    if (!authToken) return;
    let alive = true;
    // 只取设置，不找人：打开设置页不能就开 mDNS（Mac 上会弹本地网络权限）
    fetchNearbyState(base, authToken).then(
      (result) => {
        if (!alive) return;
        if (!result?.state) {
          setUnavailable(true);
          return;
        }
        setState(result.state);
        setName(result.state.customName ?? "");
      },
      (reason: unknown) => {
        if (!alive) return;
        if (nearbyUnavailable(reason)) setUnavailable(true);
        else setError(message(reason));
      },
    );
    const off = onNearbyEvent((event) => {
      if (event.type !== "nearby.state") return;
      setState(event.state);
      if (!editing.current) setName(event.state.customName ?? "");
    });
    return () => {
      alive = false;
      off();
    };
  }, [authToken, base]);

  if (!authToken || unavailable) return null;

  const change = (patch: Parameters<typeof updateNearbySettings>[2]) => {
    if (!authToken) return;
    setError(undefined);
    updateNearbySettings(base, authToken, patch).then(
      (next) => {
        setState(next);
        if (patch.name !== undefined) setName(next.customName ?? "");
      },
      (reason: unknown) => setError(message(reason)),
    );
  };
  const loopback = state?.blockedReason === "loopback";
  const blocked = Boolean(lanBlocked) || loopback;
  const disabled = !state || blocked;
  const trimmed = name.trim();
  const nameChanged = state !== undefined && trimmed !== (state.customName ?? "");

  // 附近的人名单上看到的：有用户名是「用户名（电脑名）」，没有就是电脑名
  const seenAs = state
    ? state.user
      ? t("{0}（{1}）", { 0: state.user, 1: state.name })
      : state.name
    : "";
  const until = state && untilTime(state);
  const status = !state
    ? undefined
    : blocked
      ? undefined
      : state.blockedReason === "error"
        ? t("没有广播出去：{0}", { 0: state.error ?? t("原因未知") })
        : state.advertising
          ? until
            ? t("附近的人能看到「{0}」，{1} 自动关", { 0: seenAs, 1: until })
            : t("附近的人能看到「{0}」", { 0: seenAs })
          : state.visibility === "off"
            ? t("附近的人看不到你；你照样能看到附近公开了的人，给他们发邀请")
            : t("正在打开…");

  return (
    <div className={`settings-group nearby-settings ${blocked ? "blocked" : ""}`}>
      <div className="settings-section-heading">
        <div>
          <h4>{t("附近的人")}</h4>
          <p>
            {t(
              "同一个网络里的 SuperHive 能看到这台电脑，可以把邀请直接发过来，不用复制链接。只广播名字和版本，不广播房间和成员。",
            )}
          </p>
        </div>
      </div>
      {lanBlocked ? (
        <LanShareNote
          message={t("局域网访问关着，附近的人看不到你。")}
          onOpen={lanBlocked.openSettings}
        />
      ) : loopback ? (
        <p className="settings-note">
          {t("这台 Hive 只听本机地址（127.0.0.1），附近的电脑连不上，所以不广播。")}
        </p>
      ) : null}
      <div className="settings-inline-row">
        <span>
          <strong>{t("让附近的人看到我")}</strong>
          <small>{t("选「1 小时」到点自己关，免得忘了关")}</small>
        </span>
        <Segmented
          variant="compact"
          aria-label={t("让附近的人看到我")}
          value={state?.visibility ?? "off"}
          options={[
            { value: "off", label: t("关") },
            { value: "hour", label: t("1 小时") },
            { value: "always", label: t("一直开着") },
          ]}
          onChange={(visibility) => {
            if (!disabled) change({ visibility });
          }}
        />
      </div>
      <form
        className="settings-inline-row nearby-name-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (nameChanged) change({ name: trimmed });
        }}
      >
        <span>
          <strong>{t("电脑名")}</strong>
          <small>
            {state?.user
              ? t("附近的人在名单里看到的是你的名字 {0}，旁边标着这个电脑名", { 0: state.user })
              : t("附近的人在名单里看到的名字，进 Hive 以后换成你的名字，这个电脑名标在旁边")}
          </small>
        </span>
        <span className="nearby-name-field">
          <Input
            value={name}
            maxLength={64}
            disabled={disabled}
            placeholder={state?.defaultName ?? ""}
            aria-label={t("电脑名")}
            onFocus={() => {
              editing.current = true;
            }}
            onBlur={() => {
              editing.current = false;
            }}
            onChange={(event) => setName(event.target.value)}
          />
          {nameChanged && (
            <Button size="sm" type="submit" disabled={disabled}>
              {t("保存")}
            </Button>
          )}
        </span>
      </form>
      <SettingsSwitch
        checked={state?.acceptOffers ?? true}
        disabled={disabled}
        label={t("收邀请")}
        description={t("关掉后附近的人还能看到你，但不能直接给你发邀请")}
        onChange={(acceptOffers) => change({ acceptOffers })}
      />
      {/* 老版本 Server 没有这一项 */}
      {state?.acceptKnocks !== undefined && (
        <SettingsSwitch
          checked={state.acceptKnocks}
          disabled={disabled}
          label={t("允许别人申请加入")}
          description={t(
            "关着时附近的人能看到你，但只能等你邀请。开着时申请会弹一张卡片，核对配对码后由你选房间批准",
          )}
          onChange={(acceptKnocks) => change({ acceptKnocks })}
        />
      )}
      {status && (
        <p className="keep-awake-status" role="status">
          {status}
        </p>
      )}
      {state && state.blocked.length > 0 && (
        <div className="settings-inline-row">
          <span>
            <strong>{t("不再接收邀请和申请的 Hive：{0} 台", { 0: state.blocked.length })}</strong>
            <small>
              {state.blocked.map((item) => `${item.name}（${item.address}）`).join(t("、"))}
            </small>
          </span>
          <Button size="sm" onClick={() => change({ unblockAll: true })}>
            {t("全部恢复")}
          </Button>
        </div>
      )}
      <p className="settings-note">
        {t(
          "只在同一个网段里有效。Mac 第一次用时会问「允许查找本地网络上的设备」，点了不允许的话，到「系统设置 → 隐私与安全性 → 本地网络」里打开 SuperHive。",
        )}
      </p>
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/* ---------- 收到的邀请：右上角的卡片 ---------- */

/**
 * 拉一次收到的邀请和申请，之后跟着 Server 推的 nearby.offers、nearby.knocks 走；新来的、页面不在前台时发系统通知
 */
export function useNearbyOffers(base: string, authToken: string | undefined, user?: string) {
  const [offers, setOffers] = useState<NearbyOffer[]>([]);
  const [knocks, setKnocks] = useState<NearbyKnock[]>([]);
  const known = useRef(new Set<string>());

  // 附近的人名单里大字显示的是房主进 Hive 时填的名字：登录、改名后报给 Server，它放进广播里。
  // 名字不合规（老数据里有空格之类）就不报，对方只看到电脑名；Server 没开附近的人（404）也不管
  const reported = user?.trim();
  useEffect(() => {
    if (!authToken || !reported || !KNOCK_NAME.test(reported)) return;
    void updateNearbySettings(base, authToken, { user: reported }).catch(() => undefined);
  }, [authToken, base, reported]);

  useEffect(() => {
    if (!authToken) return;
    let alive = true;
    fetchNearbyIncoming(base, authToken).then(
      (incoming) => {
        if (!alive) return;
        for (const item of [...incoming.offers, ...incoming.knocks]) known.current.add(item.id);
        setOffers(incoming.offers);
        setKnocks(incoming.knocks);
      },
      () => undefined,
    );
    const notify = (id: string, title: string, body: string) => {
      if (known.current.has(id)) return;
      known.current.add(id);
      if (document.visibilityState !== "visible") {
        showBrowserNotification(title, body, () => window.focus());
      }
    };
    const off = onNearbyEvent((event) => {
      if (event.type === "nearby.offers") {
        for (const offer of event.offers) notify(offer.id, offerTitle(offer), offerBody(offer));
        setOffers(event.offers);
      } else if (event.type === "nearby.knocks") {
        for (const knock of event.knocks) notify(knock.id, knockTitle(knock), knockBody(knock));
        setKnocks(event.knocks);
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [authToken, base]);

  const resolve = useCallback(
    async (offer: NearbyOffer, action: "accept" | "dismiss" | "block") => {
      if (!authToken) return;
      // 先从界面上拿掉，Server 推来的全量随后对齐
      setOffers((current) => current.filter((item) => item.id !== offer.id));
      await resolveNearbyOffer(base, authToken, offer.id, action).catch(() => undefined);
    },
    [authToken, base],
  );
  /** 批准：失败（名字被占、房间没了）时抛出，卡片留着显示原因 */
  const approve = useCallback(
    async (knock: NearbyKnock, request: Parameters<typeof approveNearbyKnock>[3]) => {
      if (!authToken) return;
      await approveNearbyKnock(base, authToken, knock.id, request);
      setKnocks((current) => current.filter((item) => item.id !== knock.id));
    },
    [authToken, base],
  );
  const reject = useCallback(
    async (knock: NearbyKnock, block: boolean) => {
      if (!authToken) return;
      setKnocks((current) => current.filter((item) => item.id !== knock.id));
      await rejectNearbyKnock(base, authToken, knock.id, block).catch(() => undefined);
    },
    [authToken, base],
  );
  return { offers, knocks, resolve, approve, reject };
}

function knockTitle(knock: NearbyKnock): string {
  return t("{0} 想加入", { 0: knock.name });
}

function knockBody(knock: NearbyKnock): string {
  return t("{0} · 配对码 {1}", { 0: knock.fromName, 1: formatKnockCode(knock.code) });
}

function offerTitle(offer: NearbyOffer): string {
  return offer.inviter
    ? t("{0}（{1}）邀请你加入房间", { 0: offer.inviter, 1: offer.fromName })
    : t("{0} 邀请你加入房间", { 0: offer.fromName });
}

function offerBody(offer: NearbyOffer): string {
  return `${t("「{0}」", { 0: offer.roomName ?? `# ${offer.roomId}` })} · ${formatDeadline(offer.expiresAt)}`;
}

/** 点「加入」：桌面端打开「一个面板加入」（链接已经填好），浏览器里在新标签页打开链接 */
export function joinNearbyOffer(
  offer: NearbyOffer,
  desktop: { remote?: unknown } | undefined = desktopBridge(),
): void {
  if (desktop?.remote) openJoinDialog(offer.url);
  else window.open(offer.url, "_blank", "noopener,noreferrer");
}

export function NearbyOfferCards({
  offers,
  onResolve,
  knocks = [],
  rooms = [],
  currentRoomId,
  onApprove,
  onReject,
}: {
  offers: readonly NearbyOffer[];
  onResolve: (offer: NearbyOffer, action: "accept" | "dismiss" | "block") => void;
  /** 收到的申请：卡片上核对配对码、选房间批准 */
  knocks?: readonly NearbyKnock[];
  /** 批准时能选的房间（没归档的） */
  rooms?: ReadonlyArray<{ id: string; name: string }>;
  /** 默认勾上的房间 */
  currentRoomId?: string;
  onApprove?: (
    knock: NearbyKnock,
    request: Parameters<typeof approveNearbyKnock>[3],
  ) => Promise<void>;
  onReject?: (knock: NearbyKnock, block: boolean) => void;
}) {
  if (offers.length === 0 && knocks.length === 0) return null;
  return (
    <div className="nearby-offers" aria-live="polite">
      {onApprove &&
        onReject &&
        knocks.map((knock) => (
          <NearbyKnockCard
            key={knock.id}
            knock={knock}
            rooms={rooms}
            {...(currentRoomId ? { currentRoomId } : {})}
            onApprove={(request) => onApprove(knock, request)}
            onReject={(block) => onReject(knock, block)}
          />
        ))}
      {offers.map((offer) => (
        <UpdateCard
          key={offer.id}
          className="nearby-offer-card"
          title={offerTitle(offer)}
          onClose={() => onResolve(offer, "dismiss")}
        >
          <p className="update-card-text">{offerBody(offer)}</p>
          <p className="update-card-text nearby-offer-from">
            {t("来自 {0}（{1}）", {
              0: offer.fromName,
              1: peerDetail({ address: offer.address, id: offer.fromId }),
            })}
            {offer.changedId ? (
              <span className="nearby-warn">{t(" · 和以前不是同一台")}</span>
            ) : null}
          </p>
          <div className="update-card-actions">
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                joinNearbyOffer(offer);
                onResolve(offer, "accept");
              }}
            >
              {t("加入")}
            </Button>
            <Button size="sm" onClick={() => onResolve(offer, "dismiss")}>
              {t("忽略")}
            </Button>
            <Button
              size="sm"
              tone="danger"
              variant="link"
              onClick={() => onResolve(offer, "block")}
            >
              {t("不再接收这台的邀请")}
            </Button>
          </div>
        </UpdateCard>
      ))}
    </div>
  );
}

/* ---------- 收到的申请：核对配对码、选房间批准 ---------- */

function NearbyKnockCard({
  knock,
  rooms,
  currentRoomId,
  onApprove,
  onReject,
}: {
  knock: NearbyKnock;
  rooms: ReadonlyArray<{ id: string; name: string }>;
  currentRoomId?: string;
  onApprove: (request: Parameters<typeof approveNearbyKnock>[3]) => Promise<void>;
  onReject: (block: boolean) => void;
}) {
  const labelId = useId();
  // 房主还没动过就默认勾当前房间：卡片常常比房间列表先到，不能只在第一次渲染时定
  const [picked, setPicked] = useState<string[]>();
  const fallback = rooms.find((room) => room.id === currentRoomId) ?? rooms[0];
  const selected = picked ?? (fallback ? [fallback.id] : []);
  const [allowAgents, setAllowAgents] = useState(knock.wantAgents);
  const [allowInvite, setAllowInvite] = useState(false);
  // 和邀请面板一样默认打开
  const [showFiles, setShowFiles] = useState(true);
  const [minutes, setMinutes] = useState<number | null | undefined>(24 * 60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // 第一个是链接里的房间：当前房间勾着就放前面，其余按侧栏顺序
  const roomIds = rooms
    .filter((room) => selected.includes(room.id))
    .map((room) => room.id)
    .sort((a, b) => Number(b === currentRoomId) - Number(a === currentRoomId));

  const approve = async () => {
    if (!roomIds.length || minutes === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await onApprove({
        roomIds,
        expiresInMinutes: minutes,
        allowAgents,
        showTrace: true,
        showFiles,
        allowInvite,
      });
    } catch (reason) {
      setError(message(reason));
      setBusy(false);
    }
  };

  return (
    <UpdateCard className="nearby-offer-card nearby-knock-card" title={knockTitle(knock)}>
      <p className="update-card-text nearby-offer-from">
        {t("来自 {0}（{1}）", {
          0: knock.fromName,
          1: peerDetail({ address: knock.address, id: knock.fromId }),
        })}
        {knock.changedId ? <span className="nearby-warn">{t(" · 和以前不是同一台")}</span> : null}
      </p>
      <p className="nearby-knock-code">
        <span>{t("配对码")}</span>
        <strong>{formatKnockCode(knock.code)}</strong>
      </p>
      <p className="update-card-text">
        {t("请对方念一下面板上的配对码，和这里对得上再批准。批准后对方只能用 {0} 这个名字进来。", {
          0: knock.name,
        })}
      </p>
      <div className="nearby-knock-rooms" role="group" aria-labelledby={labelId}>
        <span id={labelId} className="nearby-knock-label">
          {t("进哪些房间")}
        </span>
        {rooms.map((room) => (
          <label key={room.id} className="nearby-knock-check">
            <Checkbox
              checked={selected.includes(room.id)}
              disabled={busy}
              onChange={(event) =>
                setPicked(
                  event.target.checked
                    ? [...selected, room.id]
                    : selected.filter((id) => id !== room.id),
                )
              }
            />
            {`# ${room.name}`}
          </label>
        ))}
      </div>
      <label className="nearby-knock-check">
        <Checkbox
          checked={allowAgents}
          disabled={busy}
          onChange={(event) => setAllowAgents(event.target.checked)}
        />
        {/* 设的是邀请里的 allowAgents：@ 房主的 Agent 不用批准、能为对方的活开任务目录；带自己的 Agent 不看它 */}
        {knock.wantAgents
          ? t("允许对方直接让房间里的 Agent 干活（对方想带上自己的 Agent）")
          : t("允许对方直接让房间里的 Agent 干活")}
      </label>
      <label className="nearby-knock-check">
        <Checkbox
          checked={showFiles}
          disabled={busy}
          onChange={(event) => setShowFiles(event.target.checked)}
        />
        {/* 只读；疑似密钥文件的内容只有房主能看（邀请面板里那个开关的说明写全了） */}
        {t("允许对方查看工作区文件和改动（只读）")}
      </label>
      <label className="nearby-knock-check">
        <Checkbox
          checked={allowInvite}
          disabled={busy}
          onChange={(event) => setAllowInvite(event.target.checked)}
        />
        {t("允许对方再邀请别人")}
      </label>
      <DurationPicker onChange={setMinutes} />
      {error && (
        <p className="update-card-text nearby-peer-error" role="alert">
          {error}
        </p>
      )}
      <div className="update-card-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={busy || roomIds.length === 0 || minutes === undefined}
          onClick={() => void approve()}
        >
          {busy ? t("正在批准…") : t("批准")}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => onReject(false)}>
          {t("拒绝")}
        </Button>
        <Button
          size="sm"
          tone="danger"
          variant="link"
          disabled={busy}
          onClick={() => onReject(true)}
        >
          {t("不再接收这台的申请")}
        </Button>
      </div>
    </UpdateCard>
  );
}

/* ---------- 加入面板：向附近的 Hive 申请加入 ---------- */

/** 名字只能用字母、数字、下划线、点和短横线，和兑换邀请一样 */
const KNOCK_NAME = /^[\p{L}\p{N}_.-]{1,32}$/u;

/**
 * 「加入别人的房间」面板里的「附近的 SuperHive」：开着「允许别人申请加入」的显示「申请加入」，没开的写「只接受邀请」。
 * 点「申请加入」直接用现在的名字发出去，不再问名字；要换名字、想带上 Agent 点旁边的笔，展开表单再发。
 * 发出去以后显示配对码，等对方批准；批准了交给面板（onApproved）接着走「一个面板加入」，名字就是申请时用的。
 * 面板关了再开，还在等的、已经有结果的申请照样显示
 */
export function NearbyKnockSection({
  base,
  authToken,
  defaultName,
  onApproved,
}: {
  base: string;
  authToken: string;
  /** 申请用的名字：在这台 Hive 里用的名字（没有再用上次加入别人房间时填的） */
  defaultName: string;
  onApproved: (knock: NearbyOutgoingKnock & { url: string }) => void;
}) {
  const browse = useNearbyBrowse(base, authToken);
  const [knocks, setKnocks] = useState<NearbyOutgoingKnock[]>([]);
  const [form, setForm] = useState<string>();
  const [name, setName] = useState(defaultName);
  const [wantAgents, setWantAgents] = useState(false);
  /** 正在发给哪一台：那一行的按钮转圈，别的行先不能点 */
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState<string>();
  /** 这次打开面板后发的申请：批准了就自己接着加入；以前发的要点一下 */
  const sentHere = useRef(new Set<string>());
  const handedOver = useRef(new Set<string>());
  const formRef = useRef<HTMLDivElement>(null);
  /** 每一行的「申请加入」：表单收起（取消、Esc、发出去了）后焦点回到那一行的按钮，不掉到 body */
  // 现在的名字能直接用：点「申请加入」就发；不合规（没登录过、名字里有空格）还是先展开表单
  const quickName = KNOCK_NAME.test(defaultName.trim()) ? defaultName.trim() : undefined;
  const applyButtons = useRef(new Map<string, HTMLButtonElement>());
  const refocus = useRef<string>(undefined);

  // 名单在框里滚：点了靠下几行的「申请加入」，展开的表单下半截会在框外，整块滚进来
  useEffect(() => {
    if (form) {
      formRef.current?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    const id = refocus.current;
    refocus.current = undefined;
    if (id) applyButtons.current.get(id)?.focus();
  }, [form]);

  const closeForm = () => {
    refocus.current = form;
    setForm(undefined);
  };

  useEffect(() => {
    let alive = true;
    fetchNearbyOutgoing(base, authToken).then(
      (list) => {
        if (alive) setKnocks(list);
      },
      () => undefined,
    );
    const off = onNearbyEvent((event) => {
      if (event.type === "nearby.outgoing") setKnocks(event.knocks);
    });
    return () => {
      alive = false;
      off();
    };
  }, [authToken, base]);

  const current = knocks.at(-1);

  const handOver = useCallback(
    (knock: NearbyOutgoingKnock) => {
      if (knock.status !== "approved" || !knock.url || handedOver.current.has(knock.id)) return;
      handedOver.current.add(knock.id);
      onApproved({ ...knock, url: knock.url });
      // 链接已经交给面板了：这条不用再留着
      void dismissNearbyOutgoing(base, authToken, knock.id).catch(() => undefined);
    },
    [authToken, base, onApproved],
  );

  useEffect(() => {
    if (current && sentHere.current.has(current.id)) handOver(current);
  }, [current, handOver]);

  if (browse.unavailable) return null;

  const dismiss = (knock: NearbyOutgoingKnock) => {
    setKnocks((list) => list.filter((item) => item.id !== knock.id));
    void dismissNearbyOutgoing(base, authToken, knock.id).catch(() => undefined);
  };

  /** quick：行上直接点「申请加入」，用现在的名字、不带 Agent；发不出去再展开表单写原因，改了能再发 */
  const send = async (peer: NearbyPeer, quick?: string) => {
    const trimmed = quick ?? name.trim();
    if (!KNOCK_NAME.test(trimmed)) {
      setError(t("名字只能用字母、数字、下划线、点和短横线，最多 32 个字。"));
      return;
    }
    setSending(peer.id);
    setError(undefined);
    try {
      const knock = await sendNearbyKnock(base, authToken, peer.id, {
        name: trimmed,
        wantAgents: quick ? false : wantAgents,
      });
      sentHere.current.add(knock.id);
      setKnocks((list) => [...list.filter((item) => item.peerId !== peer.id), knock]);
      if (quick) applyButtons.current.get(peer.id)?.focus();
      else closeForm();
    } catch (reason) {
      if (quick) {
        setName(quick);
        setWantAgents(false);
        setForm(peer.id);
      }
      setError(message(reason));
    } finally {
      setSending(undefined);
    }
  };

  const openForm = (peer: NearbyPeer) => {
    setForm(peer.id);
    setError(undefined);
  };

  const status = current ? (
    <div
      className={`nearby-knock-status ${current.status}`}
      role="status"
      aria-label={t("申请加入")}
    >
      <div className="nearby-knock-status-copy">
        {current.status === "pending" ? (
          <>
            <strong>
              {t("已向 {0} 申请加入，等对方批准", { 0: current.peerUser ?? current.peerName })}
            </strong>
            <small>
              {t("用的名字是 {0}。对方会看到同样的数字，可以念给对方核对。5 分钟没人处理就作废。", {
                0: current.name,
              })}
            </small>
          </>
        ) : current.status === "approved" ? (
          <>
            <strong>{t("{0} 同意了", { 0: current.peerUser ?? current.peerName })}</strong>
            <small>
              {sentHere.current.has(current.id)
                ? t("正在用 {0} 加入…", { 0: current.name })
                : t("用 {0} 加入，链接 30 分钟内有效。", { 0: current.name })}
            </small>
          </>
        ) : (
          <strong>
            {current.status === "rejected"
              ? t("{0} 没有同意", { 0: current.peerUser ?? current.peerName })
              : t("{0} 没有回应", { 0: current.peerUser ?? current.peerName })}
          </strong>
        )}
      </div>
      {current.status === "pending" && (
        <p className="nearby-knock-code">
          <span>{t("配对码")}</span>
          <strong>{formatKnockCode(current.code)}</strong>
        </p>
      )}
      <div className="nearby-knock-actions">
        {current.status === "approved" && !sentHere.current.has(current.id) && (
          <Button size="sm" variant="primary" onClick={() => handOver(current)}>
            {t("加入")}
          </Button>
        )}
        <Button size="sm" onClick={() => dismiss(current)}>
          {current.status === "pending" ? t("撤回申请") : t("知道了")}
        </Button>
      </div>
    </div>
  ) : null;

  return (
    <NearbyPanel
      browse={browse}
      base={base}
      token={authToken}
      title={t("附近的 SuperHive")}
      hint={t("向对方申请加入，对方核对配对码、选好房间批准以后直接进去。")}
      nothing={t(
        "对方要开着「让附近的人看到我」和「允许别人申请加入」（默认都开着）。不在同一网段的同事找不到时，点下面的「按地址添加」，填对方面板里的「我的地址」；加过一个，他那个网段的其他人也会出现。也可以请对方发邀请链接。",
      )}
      top={status}
      renderPeer={(peer, fresh) => {
        const acceptsKnocks = peer.caps.includes("knock");
        const waiting = current?.peerId === peer.id && current.status === "pending";
        return (
          <NearbyPeerRow
            key={peer.id}
            peer={peer}
            fresh={fresh}
            status={
              !acceptsKnocks ? (
                <NearbyPill tone="muted">{t("只接受邀请")}</NearbyPill>
              ) : waiting ? (
                <NearbyPill icon="clock">{t("等对方批准")}</NearbyPill>
              ) : undefined
            }
            action={
              acceptsKnocks &&
              form !== peer.id && (
                <span className="nearby-knock-buttons">
                  {quickName && (
                    <IconButton
                      size="sm"
                      label={t("换个名字或带上 Agent")}
                      tooltip={t("现在用 {0} 申请；点这里换个名字或带上 Agent", { 0: quickName })}
                      disabled={sending !== undefined}
                      onClick={() => {
                        setName(quickName);
                        openForm(peer);
                      }}
                    >
                      <Icon name="edit" size={14} />
                    </IconButton>
                  )}
                  <Button
                    ref={(button) => {
                      if (button) applyButtons.current.set(peer.id, button);
                      else applyButtons.current.delete(peer.id);
                    }}
                    size="sm"
                    variant={waiting ? "secondary" : "primary"}
                    loading={sending === peer.id}
                    disabled={sending !== undefined}
                    aria-label={
                      quickName
                        ? waiting
                          ? t("用 {0} 重新申请", { 0: quickName })
                          : t("用 {0} 申请加入", { 0: quickName })
                        : undefined
                    }
                    onClick={() => (quickName ? void send(peer, quickName) : openForm(peer))}
                  >
                    {waiting ? t("重新申请") : t("申请加入")}
                  </Button>
                </span>
              )
            }
            extra={
              form === peer.id && (
                // 不用 <form>：加入面板本身是个表单，表单不能套表单；回车在名字框里处理
                <div
                  ref={formRef}
                  className="nearby-knock-form"
                  role="group"
                  aria-label={t("申请加入")}
                  onKeyDown={(event) => {
                    // Esc 挂在整块上（焦点在「发送申请」「取消」、勾选框上时也一样）：只收起这张表单，不关加入面板
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (sending === undefined) closeForm();
                  }}
                >
                  <label className="room-field">
                    <span>{t("你在对方房间里的名字")}</span>
                    <Input
                      value={name}
                      maxLength={32}
                      autoComplete="nickname"
                      spellCheck={false}
                      autoFocus
                      invalid={Boolean(error)}
                      placeholder={t("例如 alice")}
                      onChange={(event) => {
                        setName(event.target.value);
                        setError(undefined);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        // 别让外面的加入面板当成提交
                        event.preventDefault();
                        if (sending === undefined) void send(peer);
                      }}
                    />
                    <small>{t("对方批准的就是这个名字，进去以后改不了。")}</small>
                  </label>
                  {error && (
                    <small className="nearby-peer-error" role="alert">
                      {error}
                    </small>
                  )}
                  <div className="nearby-knock-form-foot">
                    <label className="join-remote-check">
                      <Checkbox
                        checked={wantAgents}
                        onChange={(event) => setWantAgents(event.target.checked)}
                      />
                      {t("想带上我的 Agent")}
                    </label>
                    <div className="nearby-knock-actions">
                      <Button size="sm" disabled={sending !== undefined} onClick={closeForm}>
                        {t("取消")}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={sending === peer.id}
                        disabled={!name.trim()}
                        aria-label={t("发送申请")}
                        onClick={() => void send(peer)}
                      >
                        {t("发送申请")}
                      </Button>
                    </div>
                  </div>
                </div>
              )
            }
          />
        );
      }}
    />
  );
}
