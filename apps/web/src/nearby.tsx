/**
 * 附近的 SuperHive（docs/research/lan-nearby.md 第一、二步）的几块界面：
 * - NearbyInviteSection：邀请面板里的「发给附近的人」，点「发送」把一条只能用一次的邀请直接推到对方的 Hive；
 * - NearbyKnockSection：「加入别人的房间」面板里的「附近的 SuperHive」，向开着「允许别人申请加入」的 Hive 申请，
 *   显示配对码，对方批准后把链接交给面板接着走「一个面板加入」；
 * - NearbySettingsGroup：设置 →「这台电脑」里的「附近的人」，让附近的人看到我（关 / 1 小时 / 一直开着）、名字、
 *   收邀请、允许别人申请加入；
 * - NearbyOfferCards：别人发来的邀请（点「加入」才进）和申请（核对配对码、选好房间后批准），右上角一张张卡片。
 * - NearbyAddressBox：两个面板的名单下面，组播被挡时的兜底：输入对方的地址、我的地址、再扫一遍。
 * 都只给房主；Server 没有这块功能（老版本、沙箱预览）时不显示。
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  Invite,
  NearbyKnock,
  NearbyOffer,
  NearbyOutgoingKnock,
  NearbyPeer,
  NearbyState,
} from "@superhive/protocol";
import { formatDeadline } from "./access-api";
import { Button } from "./button";
import { showBrowserNotification } from "./browser-notify";
import { Checkbox } from "./checkbox";
import { desktopBridge } from "./desktop-bridge";
import { LanShareNote } from "./host-settings";
import { t } from "./i18n";
import { Input } from "./input";
import { DurationPicker } from "./invite-dialog";
import { openJoinDialog } from "./join-dialog-events";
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
  updateNearbySettings,
} from "./nearby-api";
import { Segmented } from "./segmented";
import { SettingsSwitch } from "./settings-switch";
import { UpdateCard } from "./update-card";
import "./styles/nearby.css";

/** 邀请面板开着时多久再要一次名单：Server 最后一次调用后约 2 分钟停止浏览 */
const KEEP_BROWSING_MS = 45_000;
/** 开始找以后多久还是空的，才说「没找到」和可能的原因 */
const EMPTY_HINT_MS = 6_000;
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
 * 面板开着时找附近的人：一打开就要一次名单（Server 从这时开始浏览），之后每 45 秒再要一次免得停，
 * 名单和设置的变化跟着 Server 推的事件走
 */
function useNearbyBrowse(base: string, token: string) {
  const [state, setState] = useState<NearbyState>();
  const [peers, setPeers] = useState<NearbyPeer[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(
    () =>
      fetchNearby(base, token).then(
        (result) => {
          // 回的不是这个接口的内容（老版本 Server 的兜底页一类）：当没有这块功能
          if (!result?.state || !Array.isArray(result.peers)) {
            setUnavailable(true);
            return;
          }
          setState(result.state);
          setPeers(result.peers);
          setLoadError(undefined);
        },
        (reason: unknown) => {
          if (nearbyUnavailable(reason)) setUnavailable(true);
          else setLoadError(message(reason));
        },
      ),
    [token, base],
  );

  useEffect(() => {
    void load();
    const keep = window.setInterval(() => void load(), KEEP_BROWSING_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 2_000);
    const off = onNearbyEvent((event) => {
      if (event.type === "nearby.peers") setPeers(event.peers);
      else if (event.type === "nearby.state") setState(event.state);
    });
    return () => {
      window.clearInterval(keep);
      window.clearInterval(tick);
      off();
    };
  }, [load]);

  return { state, peers, unavailable, loadError, startedAt, now };
}

/** 按名字或 IP 找附近的 SuperHive：不分大小写，不管空格 */
export function matchesPeer(peer: NearbyPeer, query: string): boolean {
  const normalize = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, "");
  const needle = normalize(query);
  return !needle || normalize(peer.name).includes(needle) || peer.address.includes(needle);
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
      <p className="nearby-note" role="status">
        {t("没有名字或 IP 里带「{0}」的。", { 0: query.trim() })}
      </p>
    ) : null;
  return { shown, box, none, many: visible };
}

/** 名单是空的时候写什么：刚开始找、出错了，还是找了一会儿也没有 */
function emptyPeersText(browse: ReturnType<typeof useNearbyBrowse>, nothing: string): string {
  if (browse.loadError) return browse.loadError;
  // 组播没找到、正在挨个问这个网段（几秒到十几秒）：还不能说「没有」。mDNS 出错时也照样在问
  if (browse.state?.scanning) return t("正在找附近的 SuperHive…（正在挨个问这个网段）");
  // mDNS 出错（多半是 Mac 没给本地网络权限；Windows 上 5353 被别的程序独占时单播照样通）：说清原因，
  // 别写「正在找」「附近没有」
  if (browse.state?.blockedReason === "error") {
    const reason = { 0: browse.state.error ?? t("原因未知") };
    return browse.state.scannedAt
      ? t(
          "组播用不了：{0}。按地址问过这个网段也没找到，可以在下面输入对方的地址。Mac 上请在「系统设置 → 隐私与安全性 → 本地网络」里允许 SuperHive；1 分钟后会自动再试。",
          reason,
        )
      : t(
          "组播用不了：{0}。Mac 上请在「系统设置 → 隐私与安全性 → 本地网络」里允许 SuperHive；1 分钟后会自动再试。",
          reason,
        );
  }
  return browse.now - browse.startedAt < EMPTY_HINT_MS ? t("正在找附近的 SuperHive…") : nothing;
}

/**
 * 名单下面的兜底：公司 Wi-Fi 常把设备之间的组播挡掉（单播照样通），Server 会自己挨个问本网段；
 * 网段太大、不在一个网段时输入对方的地址。我的地址给对方输入：对方问到这台时，这台的名单里也会出现对方
 */
function NearbyAddressBox({
  base,
  token,
  state,
}: {
  base: string;
  token: string;
  state: NearbyState | undefined;
}) {
  const [value, setValue] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const [found, setFound] = useState<string>();
  const [scanError, setScanError] = useState<string>();

  const add = async () => {
    const address = value.trim();
    if (!address || adding) return;
    setAdding(true);
    setError(undefined);
    setFound(undefined);
    try {
      const peer = await addNearbyPeer(base, token, address);
      setFound(t("找到了 {0}，在上面的名单里。", { 0: peer.name }));
      setValue("");
    } catch (reason) {
      setError(message(reason));
    } finally {
      setAdding(false);
    }
  };

  const scan = () => {
    setScanError(undefined);
    void scanNearby(base, token).catch((reason: unknown) => setScanError(message(reason)));
  };

  const mine = state?.addresses?.[0];
  return (
    <div className="nearby-address" role="group" aria-label={t("按地址找")}>
      <div className="nearby-address-row">
        <Input
          size="sm"
          value={value}
          placeholder={t("找不到对方？输入对方的地址，比如 192.168.1.23")}
          aria-label={t("对方的地址")}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            // 有字时 Esc 只清这个框，别把面板一起关了
            if (event.key === "Escape" && value) {
              event.preventDefault();
              event.stopPropagation();
              setValue("");
              return;
            }
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            // 加入面板本身是个表单：回车别当成提交
            event.preventDefault();
            void add();
          }}
        />
        <Button size="sm" disabled={adding || !value.trim()} onClick={() => void add()}>
          {adding ? t("正在连…") : t("添加")}
        </Button>
      </div>
      {error ? (
        <small className="nearby-peer-error" role="alert">
          {error}
        </small>
      ) : found ? (
        <small className="nearby-address-found" role="status">
          {found}
        </small>
      ) : null}
      <small className="nearby-address-hint">
        {mine
          ? state?.visibility === "off"
            ? t("我的地址 {0}：对方要输入它，你得先在设置里打开「让附近的人看到我」。", {
                0: mine,
              })
            : t("我的地址 {0}：对方找不到你时，让对方输入这个。", { 0: mine })
          : null}{" "}
        {state?.scanning ? (
          <span>{t("正在挨个问这个网段…")}</span>
        ) : (
          <Button size="sm" variant="link" onClick={scan}>
            {t("再扫一遍")}
          </Button>
        )}
      </small>
      {scanError && (
        <small className="nearby-peer-error" role="alert">
          {scanError}
        </small>
      )}
    </div>
  );
}

/* ---------- 邀请面板：发给附近的人 ---------- */

/**
 * 有效期、能不能带 Agent、能不能看执行过程用面板里已经选好的。sent 是这个房间发过的定向邀请（邀请列表里来的），
 * 每一行的「已发给 xx，等对方加入」「已加入」按它判断
 */
export function NearbyInviteSection({
  base,
  adminToken,
  roomId,
  minutes,
  allowAgents,
  showTrace,
  inviter,
  invites,
  onSent,
}: {
  base: string;
  adminToken: string;
  roomId: string;
  /** undefined：自定义时长填得不对，先不让发 */
  minutes: number | null | undefined;
  allowAgents: boolean;
  showTrace: boolean;
  /** 发邀请的人（房主在页面上用的名字），对方卡片上写「xx 邀请你」 */
  inviter?: string | undefined;
  invites: readonly Invite[];
  /** 发出去了：邀请列表刷新一下 */
  onSent: () => void;
}) {
  const browse = useNearbyBrowse(base, adminToken);
  const { state, peers, unavailable, now } = browse;
  const search = usePeerSearch(peers);
  const [sending, setSending] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (unavailable) return null;

  const loopback = state?.blockedReason === "loopback";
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
        ...(inviter ? { inviter } : {}),
      });
      onSent();
    } catch (reason) {
      setErrors((current) => ({ ...current, [peer.id]: message(reason) }));
    } finally {
      setSending(undefined);
    }
  }

  const statusText = (invite: Invite | undefined, peer: NearbyPeer) => {
    if (!invite) return undefined;
    switch (sentInviteStatus(invite, now)) {
      case "joined":
        return t("{0} 已加入", { 0: peer.name });
      case "waiting":
        return t("已发给 {0}，等对方加入", { 0: peer.name });
      default:
        return undefined;
    }
  };

  return (
    <section className="nearby-send" aria-label={t("发给附近的人")}>
      <div className="nearby-send-head">
        <span className="invite-label">{t("发给附近的人")}</span>
        <small>
          {t("同一个网络里打开了「让附近的人看到我」的 SuperHive。对方点「加入」才会进来。")}
        </small>
      </div>
      {loopback ? (
        <p className="nearby-note">{t("这台 Hive 只听本机地址，附近的电脑连不上。")}</p>
      ) : peers.length === 0 ? (
        <p className="nearby-note" role="status">
          {emptyPeersText(
            browse,
            t(
              "附近没有找到。对方要在设置里打开「让附近的人看到我」；不在同一个网段、或者网络把设备隔开时，在下面输入对方的地址，或者用下面的邀请链接。",
            ),
          )}
        </p>
      ) : (
        <>
          {search.box}
          {search.none}
          <ul className={`nearby-peers${search.many ? " many" : ""}`}>
            {search.shown.map((peer) => {
              const invite = latestFor(peer);
              const status = statusText(invite, peer);
              const accepts = peer.caps.includes("invite");
              const joined = invite && sentInviteStatus(invite, now) === "joined";
              return (
                <li key={peer.id} className="nearby-peer">
                  <div className="nearby-peer-copy">
                    <strong>{peer.name}</strong>
                    <small>
                      {peerDetail(peer)}
                      {peer.changedId ? (
                        <span className="nearby-warn">{t(" · 和以前不是同一台")}</span>
                      ) : null}
                    </small>
                    {status && (
                      <small className={`nearby-peer-status ${joined ? "joined" : ""}`}>
                        {status}
                      </small>
                    )}
                    {errors[peer.id] && (
                      <small className="nearby-peer-error" role="alert">
                        {errors[peer.id]}
                      </small>
                    )}
                  </div>
                  {accepts ? (
                    <Button
                      size="sm"
                      variant={invite ? "secondary" : "primary"}
                      disabled={sending !== undefined || minutes === undefined}
                      onClick={() => void send(peer)}
                    >
                      {sending === peer.id ? t("正在发送…") : invite ? t("再发一次") : t("发送")}
                    </Button>
                  ) : (
                    <small className="nearby-peer-off">{t("不收邀请")}</small>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {!loopback && <NearbyAddressBox base={base} token={adminToken} state={state} />}
    </section>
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

  const status = !state
    ? undefined
    : blocked
      ? undefined
      : state.blockedReason === "error"
        ? t("没有广播出去：{0}", { 0: state.error ?? t("原因未知") })
        : state.advertising
          ? state.visibility === "hour" && state.visibleUntil
            ? t("附近的人能看到「{0}」，{1} 自动关", {
                0: state.name,
                1: new Date(state.visibleUntil).toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              })
            : t("附近的人能看到「{0}」", { 0: state.name })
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
          <strong>{t("显示的名字")}</strong>
          <small>{t("别人在列表里看到的名字，默认是电脑名")}</small>
        </span>
        <span className="nearby-name-field">
          <Input
            value={name}
            maxLength={64}
            disabled={disabled}
            placeholder={state?.defaultName ?? ""}
            aria-label={t("显示的名字")}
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
export function useNearbyOffers(base: string, authToken: string | undefined) {
  const [offers, setOffers] = useState<NearbyOffer[]>([]);
  const [knocks, setKnocks] = useState<NearbyKnock[]>([]);
  const known = useRef(new Set<string>());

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
      await onApprove({ roomIds, expiresInMinutes: minutes, allowAgents, showTrace: true });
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
        {knock.wantAgents ? t("允许带上自己的 Agent（对方想带）") : t("允许带上自己的 Agent")}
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
 * 发出去以后显示配对码，等对方批准；批准了交给面板（onApproved）接着走「一个面板加入」，名字就是申请时填的。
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
  /** 名字默认填什么：上次加入别人房间时填的、本机的名字 */
  defaultName: string;
  onApproved: (knock: NearbyOutgoingKnock & { url: string }) => void;
}) {
  const browse = useNearbyBrowse(base, authToken);
  const { peers, unavailable } = browse;
  const search = usePeerSearch(peers);
  const [knocks, setKnocks] = useState<NearbyOutgoingKnock[]>([]);
  const [form, setForm] = useState<string>();
  const [name, setName] = useState(defaultName);
  const [wantAgents, setWantAgents] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  /** 这次打开面板后发的申请：批准了就自己接着加入；以前发的要点一下 */
  const sentHere = useRef(new Set<string>());
  const handedOver = useRef(new Set<string>());
  const formRef = useRef<HTMLDivElement>(null);

  // 名单在框里滚：点了靠下几行的「申请加入」，展开的表单下半截会在框外，整块滚进来
  useEffect(() => {
    if (form) formRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [form]);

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

  if (unavailable) return null;

  const dismiss = (knock: NearbyOutgoingKnock) => {
    setKnocks((list) => list.filter((item) => item.id !== knock.id));
    void dismissNearbyOutgoing(base, authToken, knock.id).catch(() => undefined);
  };

  const send = async (peer: NearbyPeer) => {
    const trimmed = name.trim();
    if (!KNOCK_NAME.test(trimmed)) {
      setError(t("名字只能用字母、数字、下划线、点和短横线，最多 32 个字。"));
      return;
    }
    setSending(true);
    setError(undefined);
    try {
      const knock = await sendNearbyKnock(base, authToken, peer.id, {
        name: trimmed,
        wantAgents,
      });
      sentHere.current.add(knock.id);
      setKnocks((list) => [...list.filter((item) => item.peerId !== peer.id), knock]);
      setForm(undefined);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setSending(false);
    }
  };

  const status = current ? (
    <div
      className={`nearby-knock-status ${current.status}`}
      role="status"
      aria-label={t("申请加入")}
    >
      {current.status === "pending" ? (
        <>
          <strong>{t("已向 {0} 申请加入，等对方批准", { 0: current.peerName })}</strong>
          <p className="nearby-knock-code">
            <span>{t("配对码")}</span>
            <strong>{formatKnockCode(current.code)}</strong>
          </p>
          <small>{t("对方会看到同样的数字，可以念给对方核对。5 分钟没人处理就作废。")}</small>
        </>
      ) : current.status === "approved" ? (
        <>
          <strong>{t("{0} 同意了", { 0: current.peerName })}</strong>
          <small>
            {sentHere.current.has(current.id)
              ? t("正在用 {0} 加入…", { 0: current.name })
              : t("用 {0} 加入，链接 30 分钟内有效。", { 0: current.name })}
          </small>
        </>
      ) : (
        <strong>
          {current.status === "rejected"
            ? t("{0} 没有同意", { 0: current.peerName })
            : t("{0} 没有回应", { 0: current.peerName })}
        </strong>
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
    <section className="nearby-send nearby-knock" aria-label={t("附近的 SuperHive")}>
      <div className="nearby-send-head">
        <span className="invite-label">{t("附近的 SuperHive")}</span>
        <small>
          {t("同一个网络里打开了「让附近的人看到我」的 SuperHive。对方批准以后直接进房间。")}
        </small>
      </div>
      {status}
      {browse.state?.blockedReason === "loopback" ? (
        <p className="nearby-note">{t("这台 Hive 只听本机地址，附近的电脑连不上。")}</p>
      ) : peers.length === 0 ? (
        <p className="nearby-note" role="status">
          {emptyPeersText(
            browse,
            t(
              "附近没有找到。对方要在设置里打开「让附近的人看到我」；不在同一个网段、或者网络把设备隔开时，在下面输入对方的地址，或者请对方发邀请链接。",
            ),
          )}
        </p>
      ) : (
        <>
          {search.box}
          {search.none}
          <ul className={`nearby-peers${search.many ? " many" : ""}`}>
            {search.shown.map((peer) => {
              const acceptsKnocks = peer.caps.includes("knock");
              const waiting = current?.peerId === peer.id && current.status === "pending";
              return (
                <li key={peer.id} className="nearby-peer nearby-knock-peer">
                  <div className="nearby-peer-row">
                    <div className="nearby-peer-copy">
                      <strong>{peer.name}</strong>
                      <small>
                        {peerDetail(peer)}
                        {peer.changedId ? (
                          <span className="nearby-warn">{t(" · 和以前不是同一台")}</span>
                        ) : null}
                      </small>
                    </div>
                    {!acceptsKnocks ? (
                      <small className="nearby-peer-off">{t("只接受邀请")}</small>
                    ) : form !== peer.id ? (
                      <Button
                        size="sm"
                        variant={waiting ? "secondary" : "primary"}
                        disabled={sending}
                        onClick={() => {
                          setForm(peer.id);
                          setError(undefined);
                        }}
                      >
                        {waiting ? t("重新申请") : t("申请加入")}
                      </Button>
                    ) : null}
                  </div>
                  {form === peer.id && (
                    // 不用 <form>：加入面板本身是个表单，表单不能套表单；回车在名字框里处理
                    <div
                      ref={formRef}
                      className="nearby-knock-form"
                      role="group"
                      aria-label={t("申请加入")}
                    >
                      <label className="room-field">
                        <span>{t("你在对方房间里的名字")}</span>
                        <Input
                          value={name}
                          maxLength={32}
                          autoComplete="nickname"
                          spellCheck={false}
                          autoFocus
                          placeholder={t("例如 alice")}
                          onChange={(event) => {
                            setName(event.target.value);
                            setError(undefined);
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                            // 别让外面的加入面板当成提交
                            event.preventDefault();
                            if (!sending) void send(peer);
                          }}
                        />
                        <small>{t("对方批准的就是这个名字，进去以后改不了。")}</small>
                      </label>
                      <label className="join-remote-check">
                        <Checkbox
                          checked={wantAgents}
                          onChange={(event) => setWantAgents(event.target.checked)}
                        />
                        {t("想带上我的 Agent")}
                      </label>
                      {error && (
                        <small className="nearby-peer-error" role="alert">
                          {error}
                        </small>
                      )}
                      <div className="nearby-knock-actions">
                        <Button size="sm" disabled={sending} onClick={() => setForm(undefined)}>
                          {t("取消")}
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={sending || !name.trim()}
                          onClick={() => void send(peer)}
                        >
                          {sending ? t("正在发送…") : t("发送申请")}
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {browse.state?.blockedReason !== "loopback" && (
        <NearbyAddressBox base={base} token={authToken} state={browse.state} />
      )}
    </section>
  );
}
