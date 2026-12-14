import { useCallback, useEffect, useState } from "react";
import { confirmAction } from "./confirm-dialog";
import type { Invite, Participant } from "@superhive/protocol";
import {
  DURATION_PRESETS,
  createGuestAgent,
  createInvite,
  expiresSoon,
  formatDeadline,
  formatRemaining,
  listInvites,
  renewInvite,
  revokeInvite,
} from "./access-api";
import { copyTextToClipboard } from "./clipboard";
import { agentJoinLink, parseJoinInput } from "./join-link";
import { agentProviderLabel, guestAgentCommand, selectableAgentProviders } from "./agent-setup";
import { agentNameFor, type SelectableAgentProvider } from "./agent-name";
import { localized, t } from "./i18n";
import { Button, IconButton, buttonClass } from "./button";
import { Input } from "./input";
import { Select } from "./select";
import { LanShareNote } from "./host-settings";
import { NearbyInviteSection, sentInviteStatus } from "./nearby";
import { ShareAddressField, ShareAddressTailscaleTip } from "./share-address";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";

type DurationChoice = { kind: "preset"; minutes: number | null } | { kind: "custom" };

const CUSTOM_LIMITS = { hours: { min: 1, max: 24 * 365 }, days: { min: 1, max: 365 } } as const;

/** 1 小时 / 12 小时 / 24 小时 / 永久 / 自定义（步进器 + 小时/天），返回分钟数，null 为永久 */
export function DurationPicker({
  onChange,
  defaultMinutes = 24 * 60,
}: {
  onChange: (minutes: number | null | undefined) => void;
  defaultMinutes?: number | null;
}) {
  const [choice, setChoice] = useState<DurationChoice>({ kind: "preset", minutes: defaultMinutes });
  const [amount, setAmount] = useState(3);
  const [unit, setUnit] = useState<"hours" | "days">("days");
  const limits = CUSTOM_LIMITS[unit];
  const customMinutes = amount * (unit === "days" ? 24 * 60 : 60);
  // 上限（365 天）与服务端 LIMITS.maxInviteMinutes 一致
  const customValid = Number.isInteger(amount) && amount >= limits.min && amount <= limits.max;

  useEffect(() => {
    if (choice.kind === "preset") onChange(choice.minutes);
    // 无效的自定义时长返回 undefined，调用方据此禁用提交
    else onChange(customValid ? customMinutes : undefined);
  }, [choice, customMinutes, customValid, onChange]);

  const clamp = (value: number) => Math.min(limits.max, Math.max(limits.min, value));

  return (
    <div className="duration-picker">
      <div className="duration-segments" role="radiogroup" aria-label={t("有效期")}>
        {DURATION_PRESETS.map((preset) => {
          const on = choice.kind === "preset" && choice.minutes === preset.minutes;
          return (
            <Pressable
              key={preset.label}
              role="radio"
              aria-checked={on}
              className={on ? "on" : ""}
              onClick={() => setChoice({ kind: "preset", minutes: preset.minutes })}
            >
              {preset.label}
            </Pressable>
          );
        })}
        <Pressable
          role="radio"
          aria-checked={choice.kind === "custom"}
          className={choice.kind === "custom" ? "on" : ""}
          onClick={() => setChoice({ kind: "custom" })}
        >
          {t("自定义")}
        </Pressable>
      </div>
      {choice.kind === "custom" && (
        <div className="duration-custom">
          {/* −/+ 放在同一个输入框里（前后缀），数字居中 */}
          <Input
            className="duration-stepper"
            numeric="tabular"
            inputMode="numeric"
            value={amount}
            aria-label={t("自定义时长")}
            style={{ textAlign: "center" }}
            onChange={(event) => {
              const digits = event.target.value.replace(/\D/g, "");
              setAmount(digits ? Number(digits) : 0);
            }}
            onBlur={() => setAmount((value) => clamp(value || limits.min))}
            prefix={
              <Pressable
                className="duration-stepper-step"
                aria-label={t("减少")}
                disabled={amount <= limits.min}
                onClick={() => setAmount((value) => clamp(value - 1))}
              >
                −
              </Pressable>
            }
            suffix={
              <Pressable
                className="duration-stepper-step"
                aria-label={t("增加")}
                disabled={amount >= limits.max}
                onClick={() => setAmount((value) => clamp(value + 1))}
              >
                +
              </Pressable>
            }
          />
          <div className="duration-unit" role="radiogroup" aria-label={t("时长单位")}>
            {(["hours", "days"] as const).map((value) => (
              <Pressable
                key={value}
                role="radio"
                aria-checked={unit === value}
                className={unit === value ? "on" : ""}
                onClick={() => {
                  setUnit(value);
                  setAmount((current) =>
                    Math.min(CUSTOM_LIMITS[value].max, Math.max(CUSTOM_LIMITS[value].min, current)),
                  );
                }}
              >
                {value === "hours" ? t("小时") : t("天")}
              </Pressable>
            ))}
          </div>
          <span className="duration-preview">
            {customValid
              ? formatDeadline(new Date(Date.now() + customMinutes * 60_000).toISOString())
              : t("请输入 {0}–{1}", { 0: limits.min, 1: limits.max })}
          </span>
        </div>
      )}
    </div>
  );
}

function inviteState(invite: Invite, now: number): "revoked" | "expired" | "active" {
  if (invite.revokedAt) return "revoked";
  if (invite.expiresAt && Date.parse(invite.expiresAt) <= now) return "expired";
  // 发给附近的人的定向邀请：30 分钟内没人用就作废了；用过的照样算有效（续期、撤销作用在加入的人身上）
  if (invite.sentTo && sentInviteStatus(invite, now) === "lapsed") return "expired";
  return "active";
}

const inviteStateLabels = localized(
  () => ({ revoked: t("已撤销"), expired: t("已到期"), active: t("有效") }) as const,
);

function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** 打开邀请面板的访客（房主允许他再邀请别人）在这个房间的期限和权限 */
export type InvitingGuest = {
  expiresAt: string | null;
  allowAgents: boolean;
  showTrace: boolean;
  showFiles: boolean;
};

/**
 * 生成限时邀请：选有效期与是否允许调度 Agent，复制链接发给任意多人。
 * 下方是本房间的邀请链接：有效的可复制、续期、撤销（对凭它进来的所有人一起生效），失效的默认收起。
 *
 * guest：房主允许再邀请别人的访客打开的。只发这个房间；期限和权限不超过他自己的（他没有的开关不出现，
 * Server 也会压），没有「允许对方再邀请别人」、附近的人和续期；列表里只有他自己发的。
 */
export function InviteDialog({
  base,
  adminToken,
  roomId,
  linkFor,
  onClose,
  lanBlocked,
  inviter,
  guest,
}: {
  base: string;
  /** 房主的令牌；访客打开时是访客自己的 */
  adminToken: string;
  roomId: string;
  linkFor: (token: string) => string;
  onClose: () => void;
  /** 桌面端关着局域网：链接只能本机打开，不生成新的、不给复制；已有的照样能续期、撤销 */
  lanBlocked?: { openSettings: () => void } | undefined;
  /** 房主在页面上用的名字：发给附近的人时，对方卡片上写「xx 邀请你」 */
  inviter?: string | undefined;
  guest?: InvitingGuest | undefined;
}) {
  const [minutes, setMinutes] = useState<number | null | undefined>(24 * 60);
  const [allowAgents, setAllowAgents] = useState(false);
  const [showTrace, setShowTrace] = useState(guest ? guest.showTrace : true);
  // 默认打开（rd-mini #1134）：都邀请进来了，一般就是要一起看代码的；访客自己不能看的给不出去
  const [showFiles, setShowFiles] = useState(guest ? guest.showFiles : true);
  const [allowInvite, setAllowInvite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // 存令牌不存链接：生成后换了地址，显示和复制的链接跟着换
  const [created, setCreated] = useState<{ token: string; invite: Invite; copied: boolean }>();
  const [invites, setInvites] = useState<Invite[]>([]);
  const [renewing, setRenewing] = useState<string>();
  const [renewMinutes, setRenewMinutes] = useState<number | null | undefined>(24 * 60);
  const [copiedId, setCopiedId] = useState<string>();
  const [showInactive, setShowInactive] = useState(false);
  const now = Date.now();

  const refresh = useCallback(
    () =>
      listInvites(base, adminToken, roomId).then(
        (payload) => setInvites(payload.invites ?? []),
        (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)),
      ),
    [adminToken, base, roomId],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // 发给附近的人、对方还没加入时，隔几秒刷一下：对方加入了这一行就变成「已加入」
  const waitingDirected = invites.some(
    (invite) => invite.sentTo && sentInviteStatus(invite, Date.now()) === "waiting",
  );
  useEffect(() => {
    if (!waitingDirected) return;
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => window.clearInterval(timer);
  }, [refresh, waitingDirected]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const fail = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));

  async function copy(id: string, link: string) {
    try {
      await copyTextToClipboard(link);
      setCopiedId(id);
      window.setTimeout(
        () => setCopiedId((current) => (current === id ? undefined : current)),
        2000,
      );
    } catch {
      setError(t("浏览器未允许自动复制，请手动复制：{0}", { 0: link }));
    }
  }

  async function submit() {
    if (minutes === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await createInvite(base, adminToken, roomId, minutes, {
        allowAgents,
        showTrace,
        showFiles,
        allowInvite: !guest && allowInvite,
      });
      const link = linkFor(result.token);
      const copied = await copyTextToClipboard(link).then(
        () => true,
        () => false,
      );
      setCreated({ token: result.token, invite: result.invite, copied });
      void refresh();
    } catch (reason) {
      fail(reason);
    } finally {
      setBusy(false);
    }
  }

  const active = invites.filter((invite) => inviteState(invite, now) === "active");
  const inactive = invites.filter((invite) => inviteState(invite, now) !== "active");

  const renderInvite = (invite: Invite) => {
    const state = inviteState(invite, now);
    const link = invite.token ? linkFor(invite.token) : undefined;
    return (
      <li key={invite.id} className={`invite-item ${state}`}>
        <div className="invite-item-main">
          <span className={`invite-dot ${state}`} aria-hidden="true" />
          <div className="invite-item-copy">
            <strong>{formatDeadline(invite.expiresAt)}</strong>
            <small>
              {inviteStateLabels[state]}
              {state === "active" && invite.expiresAt
                ? ` · ${formatRemaining(invite.expiresAt, now)}`
                : ""}
              {invite.sentTo
                ? invite.uses > 0
                  ? t(" · 发给 {0}，已加入", { 0: invite.sentTo.name })
                  : state === "active"
                    ? t(" · 发给 {0}，等对方加入", { 0: invite.sentTo.name })
                    : t(" · 发给 {0}，没有用", { 0: invite.sentTo.name })
                : t(" · 已有 {0} 人加入", { 0: invite.uses })}
              {invite.allowAgents ? t(" · 可直接调度 Agent") : ""}
              {invite.showTrace === false ? t(" · 只看精简状态") : ""}
              {invite.showFiles === false ? t(" · 不能看工作区文件") : ""}
              {invite.allowInvite ? t(" · 可再邀请别人") : ""}
              {/* 房主看访客发的：标出是谁发的（访客自己只看得到自己发的，不用标） */}
              {!guest && invite.createdBy ? t(" · {0} 发的", { 0: invite.createdBy.name }) : ""}
            </small>
          </div>
          {state !== "revoked" && renewing !== invite.id && (
            <div className="invite-item-actions">
              {/* 定向邀请只能用一次、是给那一台的，不给复制 */}
              {link && state === "active" && !lanBlocked && !invite.sentTo && (
                <Button size="sm" onClick={() => void copy(invite.id, link)}>
                  {copiedId === invite.id ? t("已复制") : t("复制链接")}
                </Button>
              )}
              {/* 续期只有房主能做：访客发的链接最长到他自己到期 */}
              {!guest && (
                <Button size="sm" onClick={() => setRenewing(invite.id)}>
                  {t("续期")}
                </Button>
              )}
              <Button
                size="sm"
                tone="danger"
                onClick={async () => {
                  if (
                    invite.uses === 0 ||
                    (await confirmAction({
                      title: t("撤销这个邀请链接？"),
                      message: t("凭它加入的 {0} 人会立即被断开。", { 0: invite.uses }),
                      confirmLabel: t("撤销"),
                      danger: true,
                    }))
                  ) {
                    void revokeInvite(base, adminToken, invite.id).then(refresh, fail);
                  }
                }}
              >
                {t("撤销")}
              </Button>
            </div>
          )}
        </div>
        {renewing === invite.id && (
          <div className="invite-renew">
            <span>{t("从现在起续期，凭这个链接已加入的人一起延长：")}</span>
            <DurationPicker onChange={setRenewMinutes} />
            <div className="dialog-actions">
              <Button size="sm" onClick={() => setRenewing(undefined)}>
                {t("取消")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={renewMinutes === undefined}
                onClick={() =>
                  void renewInvite(base, adminToken, invite.id, renewMinutes ?? null)
                    .then(() => {
                      setRenewing(undefined);
                      return refresh();
                    })
                    .catch(fail)
                }
              >
                {t("确认续期")}
              </Button>
            </div>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭邀请弹窗")} onClick={onClose} />
      <div
        className="invite-dialog invite-members-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="invite-dialog-title"
      >
        <header className="invite-dialog-header">
          <div>
            <h2 id="invite-dialog-title">{t("邀请成员")}</h2>
            <p>
              {t("邀请别人加入")} <b># {roomId}</b>
              {guest
                ? t(
                    "。链接有效期内谁拿到都能用。凭它进来的人不能再邀请别人；你被移出或到期时，他们一起离开。房主能看到、撤销你发的链接。",
                  )
                : t("。链接有效期内谁拿到都能用，到期后所有人一起失效。")}
            </p>
          </div>
          <IconButton className="dialog-close" label={t("关闭")} onClick={onClose}>
            <CloseGlyph />
          </IconButton>
        </header>

        <div className="invite-dialog-body">
          {lanBlocked ? (
            <LanShareNote
              message={t("局域网访问已关闭，别的设备上的人打不开邀请链接。")}
              onOpen={lanBlocked.openSettings}
            />
          ) : (
            <form
              className="invite-create"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <ShareAddressField />
              <div className="invite-field">
                <span className="invite-label">{t("有效期")}</span>
                <DurationPicker onChange={setMinutes} />
                <small>
                  {t("到期后，凭这个链接进来的人和他们带进来的 Agent 会被断开，已发的消息保留。")}
                  {guest?.expiresAt
                    ? t("最长到你自己到期的时候（{0}），选得更长也按这个算。", {
                        0: formatDeadline(guest.expiresAt),
                      })
                    : ""}
                </small>
              </div>

              {/* 访客自己没有的权限给不出去：那个开关不出现 */}
              {(!guest || guest.allowAgents) && (
                <Pressable
                  role="switch"
                  aria-checked={allowAgents}
                  className="invite-switch"
                  onClick={() => setAllowAgents((value) => !value)}
                >
                  <span>
                    <strong>{t("允许对方直接让房间里的 Agent 干活")}</strong>
                    <small>
                      {guest
                        ? t(
                            "关闭时，对方 @ 房间里的 Agent 要房主批准才执行；打开时直接执行。房主的 Agent 可能有房主电脑的完全权限。",
                          )
                        : t(
                            "关闭时，对方 @ 你的 Agent 要你点「批准」才执行；打开时直接执行，Agent 也能为对方的活开任务目录。建房间、往别的房间派活、邮箱、发飞书群仍只听你的。你的 Agent 可能有本机完全权限。",
                          )}
                    </small>
                  </span>
                  <i className="switch-control" aria-hidden="true">
                    <b />
                  </i>
                </Pressable>
              )}

              {(!guest || guest.showTrace) && (
                <Pressable
                  role="switch"
                  aria-checked={showTrace}
                  className="invite-switch"
                  onClick={() => setShowTrace((value) => !value)}
                >
                  <span>
                    <strong>{t("让对方看到 Agent 的执行过程")}</strong>
                    <small>
                      {t(
                        "打开时，对方在「详情」里能实时看到 Agent 跑的命令、读写的文件和中途说的话（已遮掉密钥）。关闭时只看到「执行中」这类精简状态。",
                      )}
                    </small>
                  </span>
                  <i className="switch-control" aria-hidden="true">
                    <b />
                  </i>
                </Pressable>
              )}

              {(!guest || guest.showFiles) && (
                <Pressable
                  role="switch"
                  aria-checked={showFiles}
                  className="invite-switch"
                  onClick={() => setShowFiles((value) => !value)}
                >
                  <span>
                    <strong>{t("允许对方查看工作区文件和改动")}</strong>
                    <small>
                      {t(
                        "只读：对方能在「代码」里浏览文件、看 git 变更和提交，不能修改；疑似密钥文件（.env、私钥等）的内容只有房主能看。",
                      )}
                    </small>
                  </span>
                  <i className="switch-control" aria-hidden="true">
                    <b />
                  </i>
                </Pressable>
              )}

              {/* 只有房主发的邀请能打开：访客邀请来的人不能再邀请别人，只往下传一层 */}
              {!guest && (
                <Pressable
                  role="switch"
                  aria-checked={allowInvite}
                  className="invite-switch"
                  onClick={() => setAllowInvite((value) => !value)}
                >
                  <span>
                    <strong>{t("允许对方再邀请别人")}</strong>
                    <small>
                      {t(
                        "打开时，对方能给这个房间发邀请链接，期限和权限不超过他自己的；他邀请来的人不能再邀请别人。他发的链接会出现在下面的列表里，你随时能撤销；他被移出或到期时，他邀请来的人一起离开。",
                      )}
                    </small>
                  </span>
                  <i className="switch-control" aria-hidden="true">
                    <b />
                  </i>
                </Pressable>
              )}

              {error && (
                <p className="room-dialog-error" role="alert">
                  {error}
                </p>
              )}

              {created && (
                <div className="invite-created" role="status">
                  <div className="invite-created-head">
                    <strong>
                      {created.copied ? t("已复制邀请链接") : t("邀请链接已生成，请手动复制")}
                    </strong>
                    <small>
                      {t("{0} · 可以发给多人", { 0: formatDeadline(created.invite.expiresAt) })}
                    </small>
                  </div>
                  <div className="invite-link-row">
                    <code>{linkFor(created.token)}</code>
                    <Button
                      size="sm"
                      onClick={() => void copy(created.invite.id, linkFor(created.token))}
                    >
                      {copiedId === created.invite.id ? t("已复制") : t("复制")}
                    </Button>
                  </div>
                </div>
              )}

              <div className="dialog-actions">
                <ShareAddressTailscaleTip className="dialog-actions-start" />
                <Button type="submit" variant="primary" disabled={busy || minutes === undefined}>
                  {busy ? t("正在生成…") : created ? t("再生成一个链接") : t("生成并复制链接")}
                </Button>
              </div>
            </form>
          )}

          {/* 和上面的设置分开一张卡片：用上面选好的有效期、开关，直接发给附近的人 */}
          {/* 附近的人列的是房主电脑看得到的局域网设备，不给访客看 */}
          {!lanBlocked && !guest && (
            <NearbyInviteSection
              base={base}
              adminToken={adminToken}
              roomId={roomId}
              minutes={minutes}
              allowAgents={allowAgents}
              showTrace={showTrace}
              showFiles={showFiles}
              allowInvite={allowInvite}
              inviter={inviter}
              invites={invites}
              onSent={() => void refresh()}
            />
          )}

          <section className="invite-list" aria-label={guest ? t("我发的邀请") : t("本房间的邀请")}>
            <h3>
              {guest ? t("我发的有效链接") : t("有效的链接")}
              <span>{active.length}</span>
            </h3>
            {active.length === 0 ? (
              <p className="invite-empty">{t("还没有有效的邀请链接。")}</p>
            ) : (
              <ul>{active.map(renderInvite)}</ul>
            )}
            {inactive.length > 0 && (
              <>
                <Button
                  variant="link"
                  className="invite-toggle"
                  aria-expanded={showInactive}
                  onClick={() => setShowInactive((value) => !value)}
                >
                  {t("{0}已到期 / 已撤销的链接 · {1}", {
                    0: showInactive ? t("收起") : t("显示"),
                    1: inactive.length,
                  })}
                </Button>
                {showInactive && <ul className="inactive">{inactive.map(renderInvite)}</ul>}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/** 成员列表里访客的期限（嵌在成员第二行）：不到 1 小时高亮，结束后显示已到期或已移除 */
export function GuestAccessBadge({ participant, now }: { participant: Participant; now: number }) {
  const access = participant.access;
  if (!access) return null;
  const ended = access.ended || (access.expiresAt !== null && Date.parse(access.expiresAt) <= now);
  const state = ended
    ? access.revoked
      ? t("已移除")
      : t("已到期")
    : access.paused
      ? t("已暂停")
      : undefined;
  // 房主接入的远端 Agent 没有期限，只在暂停、移除时多写一句
  const origin = access.sponsorName
    ? t("{0} 带入", { 0: access.sponsorName })
    : access.inviterName
      ? t("{0} 邀请", { 0: access.inviterName })
      : t("访客");
  const label = access.remote
    ? state
      ? `${t("远端")} · ${state}`
      : t("远端")
    : `${origin} · ${state ?? formatRemaining(access.expiresAt, now)}`;
  return (
    <Tooltip content={access.remote ? t("房主接入的远端 Agent") : formatDeadline(access.expiresAt)}>
      <span
        className={`guest-badge ${ended || access.paused ? "ended" : expiresSoon(access.expiresAt, now) ? "soon" : ""}`}
      >
        {label}
      </span>
    </Tooltip>
  );
}

/**
 * 访客带入自己的 Agent（浏览器里、老版本桌面端里；新版桌面端里点这个按钮由桌面端弹面板，见 App 的 openGuestAgentDialog）：
 * 一个对话框里填好名字、选好用什么跑，点「生成接入命令」，命令就在下面；装了客户端的点「用客户端带进来」，
 * 在客户端里选一个本机 Agent，不用开终端。凭证只能进本房间、与访客同期限
 */
export function GuestAgentDialog({
  base,
  guestToken,
  roomId,
  username,
  expiresAt,
  onClose,
}: {
  base: string;
  guestToken: string;
  /** 带进哪个房间：访客能进好几个房间时是现在开着的这个 */
  roomId: string;
  /** 访客自己的名字：Agent 的名字默认是「名字-运行时」 */
  username: string;
  expiresAt: string | null;
  onClose: () => void;
}) {
  const [provider, setProvider] = useState<SelectableAgentProvider>("claude");
  // 人改过就不再替他填；没改过时跟着选的运行时换
  const [typedName, setTypedName] = useState<string>();
  const name = typedName ?? agentNameFor(username, provider);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [baseCommand, setBaseCommand] = useState<string>();
  const [copied, setCopied] = useState(false);
  // 服务端给的命令没有运行时和后台参数：在这里补上。--background 让它关掉终端也在线
  const command = baseCommand && guestAgentCommand(baseCommand, provider);
  const target = command ? parseJoinInput(command) : undefined;
  return (
    <div className="room-dialog-layer">
      <Pressable className="room-dialog-scrim" aria-label={t("关闭")} onClick={onClose} />
      <div
        className="room-dialog invite-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guest-agent-title"
      >
        <header className="room-dialog-header">
          <div>
            <h2 id="guest-agent-title">{t("带入我的 Agent")}</h2>
          </div>
          <IconButton className="dialog-close" label={t("关闭")} onClick={onClose}>
            <CloseGlyph />
          </IconButton>
        </header>
        <form
          className="room-dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            if (command) {
              onClose();
              return;
            }
            const clean = name.trim();
            if (!clean) return;
            setBusy(true);
            setError(undefined);
            void createGuestAgent(base, guestToken, clean, roomId)
              .then((result) => setBaseCommand(result.command))
              .catch((reason: unknown) =>
                setError(reason instanceof Error ? reason.message : String(reason)),
              )
              .finally(() => setBusy(false));
          }}
        >
          <label className="room-field">
            <span>{t("Agent 名字")}</span>
            <Input
              value={name}
              maxLength={32}
              spellCheck={false}
              placeholder={t("例如 alice-claude")}
              // 命令里已经是这个名字了：要换名字就关掉重新生成
              disabled={Boolean(command)}
              onChange={(event) => {
                setTypedName(event.target.value);
                setError(undefined);
              }}
            />
            <small>
              {t("它只能进入这个房间，和你一样{0} ；你到期或被移除时，它也会一起离开。", {
                0: formatDeadline(expiresAt),
              })}
            </small>
          </label>
          {/* 下拉不套在 <label> 里：点标签文字不该直接打开下拉 */}
          <div className="room-field" role="group" aria-labelledby="guest-agent-provider-label">
            <span id="guest-agent-provider-label">{t("用哪个 Agent")}</span>
            <Select
              aria-labelledby="guest-agent-provider-label"
              value={provider}
              options={selectableAgentProviders.map((value) => ({
                value,
                label: agentProviderLabel(value),
              }))}
              onChange={(next) => {
                setProvider(next);
                setCopied(false);
              }}
            />
          </div>
          {error && (
            <p className="room-dialog-error" role="alert">
              {error}
            </p>
          )}
          {command && (
            <div className="invite-created" role="status">
              <strong>{t("在你自己的电脑上运行，它在后台运行，关掉终端也在线：")}</strong>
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
              <small>
                {t(
                  "之后在客户端的 设置 →「这台电脑」→「带到别处的 Agent」里管理；只用命令行的，运行 npx superhive agents 查看、npx superhive leave 名字 让它离线（装了 hive 就把 npx superhive 换成 hive）。",
                )}
              </small>
              {target?.kind === "agent" && (
                <p className="guest-agent-client">
                  <span>{t("装了 SuperHive 客户端？不用开终端：")}</span>
                  <a
                    className={buttonClass({ size: "sm" }, "invite-client-link")}
                    href={agentJoinLink(target)}
                  >
                    {t("用客户端带进来")}
                  </a>
                </p>
              )}
            </div>
          )}
          <footer className="room-dialog-footer dialog-actions">
            {command ? (
              <Button type="submit" variant="primary">
                {t("完成")}
              </Button>
            ) : (
              <>
                <Button onClick={onClose}>{t("取消")}</Button>
                <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
                  {busy ? t("正在生成…") : t("生成接入命令")}
                </Button>
              </>
            )}
          </footer>
        </form>
      </div>
    </div>
  );
}
