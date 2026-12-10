/**
 * 附近的 SuperHive（docs/research/lan-nearby.md 第一步）的三块界面：
 * - NearbyInviteSection：邀请面板里的「发给附近的人」，点「发送」把一条只能用一次的邀请直接推到对方的 Hive；
 * - NearbySettingsGroup：设置 →「这台电脑」里的「附近的人」，让附近的人看到我（关 / 1 小时 / 一直开着）、名字、收邀请；
 * - NearbyOfferCards：别人发来的邀请，右上角一张卡片，点「加入」才进（桌面端走「一个面板加入」，浏览器开新标签页）。
 * 都只给房主；Server 没有这块功能（老版本、沙箱预览）时不显示。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Invite, NearbyOffer, NearbyPeer, NearbyState } from "@superhive/protocol";
import { formatDeadline } from "./access-api";
import { Button } from "./button";
import { showBrowserNotification } from "./browser-notify";
import { desktopBridge } from "./desktop-bridge";
import { LanShareNote } from "./host-settings";
import { t } from "./i18n";
import { Input } from "./input";
import { openJoinDialog } from "./join-dialog-events";
import {
  fetchNearby,
  fetchNearbyOffers,
  fetchNearbyState,
  nearbyUnavailable,
  onNearbyEvent,
  peerDetail,
  resolveNearbyOffer,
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
  const [state, setState] = useState<NearbyState>();
  const [peers, setPeers] = useState<NearbyPeer[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [sending, setSending] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});

  const load = useCallback(
    () =>
      fetchNearby(base, adminToken).then(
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
    [adminToken, base],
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
          {loadError
            ? loadError
            : now - startedAt < EMPTY_HINT_MS
              ? t("正在找附近的 SuperHive…")
              : t(
                  "附近没有找到。对方要在设置里打开「让附近的人看到我」，而且和你在同一个网络里；公司网络、访客 Wi-Fi 常把设备隔开，这时用下面的邀请链接。",
                )}
        </p>
      ) : (
        <ul className="nearby-peers">
          {peers.map((peer) => {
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
      )}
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
      {status && (
        <p className="keep-awake-status" role="status">
          {status}
        </p>
      )}
      {state && state.blocked.length > 0 && (
        <div className="settings-inline-row">
          <span>
            <strong>{t("不再接收邀请的 Hive：{0} 台", { 0: state.blocked.length })}</strong>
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

/** 拉一次收到的邀请，之后跟着 Server 推的 nearby.offers 走；新来的、页面不在前台时发系统通知 */
export function useNearbyOffers(base: string, authToken: string | undefined) {
  const [offers, setOffers] = useState<NearbyOffer[]>([]);
  const known = useRef(new Set<string>());

  useEffect(() => {
    if (!authToken) return;
    let alive = true;
    fetchNearbyOffers(base, authToken).then(
      (list) => {
        if (!alive || !Array.isArray(list)) return;
        for (const offer of list) known.current.add(offer.id);
        setOffers(list);
      },
      () => undefined,
    );
    const off = onNearbyEvent((event) => {
      if (event.type !== "nearby.offers") return;
      for (const offer of event.offers) {
        if (known.current.has(offer.id)) continue;
        known.current.add(offer.id);
        if (document.visibilityState !== "visible") {
          showBrowserNotification(offerTitle(offer), offerBody(offer), () => window.focus());
        }
      }
      setOffers(event.offers);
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
  return { offers, resolve };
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
}: {
  offers: readonly NearbyOffer[];
  onResolve: (offer: NearbyOffer, action: "accept" | "dismiss" | "block") => void;
}) {
  if (offers.length === 0) return null;
  return (
    <div className="nearby-offers" aria-live="polite">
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
