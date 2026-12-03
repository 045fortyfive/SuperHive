import { useCallback, useEffect, useRef, useState } from "react";
import { confirmAction } from "./confirm-dialog";
import {
  normalizePublicUrl,
  type KeepAwakeSettings,
  type KeepAwakeState,
  type PublicUrlState,
} from "@superhive/protocol";
import type {
  LocalAgentsState,
  HostApprover,
  OwnerDevice,
  OwnerPasswordStatus,
} from "./local-agents";
import { OWNER_PASSWORD_MIN, insecurePasswordTransport } from "./access-api";
import { SettingsSwitch } from "./settings-switch";
import { copyTextToClipboard } from "./clipboard";
import { localized, t } from "./i18n";
import { Button } from "./button";
import { DocsLink } from "./docs-link";
import { isLoopbackUrl, resolveShareBase } from "./server-url";
import { ShareAddressRow, useShareAddress } from "./share-address";
import {
  desktopBridge,
  type DesktopFirewallStatus,
  type DesktopLanApi,
  type DesktopLanState,
} from "./desktop-bridge";

/** 侧栏小月亮的悬停说明 */
export function keepAwakeSummary(state: KeepAwakeState): string {
  if (state.status === "failed") {
    return t("熄屏后保持在线没有生效：{0}", { 0: state.detail ?? t("原因未知") });
  }
  return t("熄屏后保持在线：{0}，正在阻止系统睡眠（屏幕照常熄灭）", {
    0: state.reasons.join(t("、")),
  });
}

export const keepAwakeStatusText: Record<KeepAwakeState["status"], string> = localized(() => ({
  active: t("正在阻止系统睡眠"),
  idle: t("现在不需要保持（没有符合条件的 IM 连接或任务），电脑会照常睡眠"),
  battery: t("正在用电池，已暂停保持在线"),
  disabled: t("已关闭，电脑会照常睡眠"),
  unsupported: t("当前系统暂不支持，请在系统电源设置里关闭自动睡眠"),
  failed: t("没有生效"),
}));

/**
 * 房主在其他设备上：查看直接可用；要启动 Agent、改设置先申请管理权，经飞书或 Server 所在电脑批准。
 * compact 用在接入面板里，只留一行说明和按钮
 */
export function HostManageNotice({
  local,
  compact = false,
}: {
  local: LocalAgentsState;
  compact?: boolean;
}) {
  const [error, setError] = useState<string>();
  if (!local.enabled || local.mode !== "device") return null;
  const host = local.hostLabel ?? t("Server 所在电脑");
  if (local.canManage) {
    if (compact) return null;
    return (
      <p className="host-manage-notice granted" role="status">
        {t(
          "这台设备已获准管理 {0}，到 {1} 为止。启动的 Agent 和 MCP 可能在没有沙箱的情况下执行命令；只有用完全权限启动时会再逐次确认。",
          {
            0: host,
            1: new Date(local.manageUntil ?? "").toLocaleString(),
          },
        )}
      </p>
    );
  }
  const waiting = local.waitingApproval?.kind === "manage";
  // 云服务器上常见：没设房主密码、也没接能批准的 IM，申请发出去只能到 Server 所在电脑上批，而那台电脑上没有浏览器
  const hostOnly = local.approvalVia === "local" && !local.passwordApproval;
  return (
    <div className="host-manage-notice" role="status">
      <p>
        {waiting
          ? local.passwordApproval
            ? t("已发出申请。输入房主密码直接批准，或到 {0} 上批准。", { 0: host })
            : local.approvalVia === "im"
              ? t("已发出申请，请在飞书里点「允许」，或到 {0} 上批准。", { 0: host })
              : t("已发出申请，要到 {0} 上批准。", { 0: host })
          : t(
              "你在另一台设备上，可以查看 {0} 上的 Agent 和目录。要启动、停止 Agent 或修改设置，先申请管理权（批准后 12 小时内有效）。获批后启动的 Agent 和 MCP 可能在没有沙箱的情况下执行命令。",
              { 0: host },
            )}
      </p>
      {hostOnly && (
        <p className="host-manage-hint">
          {t("这台 Server 没设房主密码，也没接能批准的飞书。在 {0} 上运行", { 0: host })}{" "}
          <code>npx superhive owner password</code>{" "}
          {t("设个密码，就能在这里输密码批准；或者走 SSH 隧道，在那台电脑上打开 SuperHive 批准。")}{" "}
          <DocsLink to="cloudOwner">{t("怎么做")}</DocsLink>
        </p>
      )}
      <div className="host-manage-actions">
        {!waiting && (
          <Button
            size="sm"
            className="settings-button"
            onClick={() => {
              setError(undefined);
              local.requestManage().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : String(reason));
              });
            }}
          >
            {t("申请管理这台电脑")}
          </Button>
        )}
        {waiting && hostOnly && (
          <Button
            size="sm"
            className="settings-button"
            onClick={() => {
              setError(undefined);
              local.refreshSession().catch((reason: unknown) => {
                setError(reason instanceof Error ? reason.message : String(reason));
              });
            }}
          >
            {t("设好密码了，重新检查")}
          </Button>
        )}
      </div>
      {waiting && local.passwordApproval && local.waitingApproval && (
        <ApproveWithPassword local={local} approvalId={local.waitingApproval.id} />
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/**
 * 设了房主密码时，设备上的申请可以当场输密码批准：云服务器上没有「本机」可去，也不一定连了飞书。
 * 和本机、飞书批准等效；偷到设备会话的人不知道密码，照样批不了。
 */
export function ApproveWithPassword({
  local,
  approvalId,
}: {
  local: LocalAgentsState;
  approvalId: string;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="host-password-approve"
      onSubmit={(event) => {
        event.preventDefault();
        if (!password || busy) return;
        setBusy(true);
        setError(undefined);
        local
          .approveWithPassword(approvalId, password)
          .then(
            () => setPassword(""),
            (reason: unknown) =>
              setError(reason instanceof Error ? reason.message : String(reason)),
          )
          .finally(() => setBusy(false));
      }}
    >
      <input type="text" autoComplete="username" value="owner" readOnly hidden />
      <input
        type="password"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        autoComplete="current-password"
        aria-label={t("房主密码")}
        placeholder={t("房主密码")}
      />
      <Button type="submit" size="sm" variant="primary" disabled={!password} loading={busy}>
        {t("批准")}
      </Button>
      {error && <p className="settings-note error">{error}</p>}
    </form>
  );
}

/** 本机页面：其他设备发来的申请，直接在这里批准或拒绝 */
export function HostApprovalsBanner({ local }: { local: LocalAgentsState }) {
  const [error, setError] = useState<string>();
  if (local.mode !== "local" || local.approvals.length === 0) return null;
  return (
    <div className="host-approvals-banner" role="alertdialog" aria-label={t("待批准的申请")}>
      {local.approvals.map((approval) => (
        <div key={approval.id} className="host-approval">
          <p>
            <strong>{t("需要你批准")}</strong>
            {approval.summary}
          </p>
          <small>{t("不是你本人在操作就拒绝，并在设置 → 已登录设备里全部退出。")}</small>
          <div className="dialog-actions host-approval-actions">
            <Button
              size="sm"
              tone="danger"
              onClick={() => local.decideApproval(approval.id, false).catch(fail)}
            >
              {t("拒绝")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => local.decideApproval(approval.id, true).catch(fail)}
            >
              {t("允许")}
            </Button>
          </div>
        </div>
      ))}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
  function fail(reason: unknown) {
    setError(reason instanceof Error ? reason.message : String(reason));
  }
}

/** 设备上的单次操作在等批准：提示去哪里确认 */
export function HostApprovalWaiting({ local }: { local: LocalAgentsState }) {
  const approval = local.waitingApproval;
  if (local.mode !== "device" || approval?.kind !== "action") return null;
  const host = local.hostLabel ?? t("Server 所在电脑");
  return (
    <div className="host-approvals-banner" role="status">
      <div className="host-approval">
        <p>
          <strong>{t("等你确认")}</strong>
          {approval.summary}
        </p>
        <small>
          {local.passwordApproval
            ? t("输入房主密码直接批准，或到 {0} 上批准；5 分钟内有效。", { 0: host })
            : local.approvalVia === "im"
              ? t("请在飞书里点「允许」，或到 {0} 上批准；5 分钟内有效。", { 0: host })
              : t("请到 {0} 上打开 SuperHive 批准；5 分钟内有效。", { 0: host })}
        </small>
        {local.passwordApproval && <ApproveWithPassword local={local} approvalId={approval.id} />}
      </div>
    </div>
  );
}

export function KeepAwakeSettingsGroup({ local }: { local: LocalAgentsState }) {
  const state = local.keepAwake;
  const [error, setError] = useState<string>();
  if (!local.enabled || !state) {
    return (
      <div className="settings-group">
        <p className="settings-note">
          {t(
            "只有在运行 Hive Server 的这台电脑上打开网页，或用扫码、飞书登录的房主设备，才能查看这些设置。",
          )}
        </p>
      </div>
    );
  }
  const disabled = !state.supported || !local.canManage;
  const change = (patch: Partial<KeepAwakeSettings>) => {
    setError(undefined);
    local.updateKeepAwake(patch).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };
  return (
    <div className="settings-group">
      <div className="settings-section-heading">
        <div>
          <h4>{t("熄屏后保持在线")}</h4>
          <p>
            {t(
              "屏幕照常熄灭，只是电脑不进入睡眠，飞书消息和 Agent 任务不会中断。只在下面勾选的情况下生效，其他时候照常睡眠。",
            )}
          </p>
        </div>
      </div>
      <SettingsSwitch
        checked={state.whenIm}
        disabled={disabled}
        label={t("连着 IM 时保持在线")}
        description={t("有飞书、微信连接（包括正在重连）时阻止系统睡眠")}
        onChange={(checked) => change({ whenIm: checked })}
      />
      <SettingsSwitch
        checked={state.whenTasks}
        disabled={disabled}
        label={t("Agent 执行任务时保持在线")}
        description={t("有任务正在执行时阻止系统睡眠，执行完就恢复")}
        onChange={(checked) => change({ whenTasks: checked })}
      />
      <SettingsSwitch
        checked={state.onBattery}
        disabled={disabled}
        label={t("用电池时也保持")}
        description={t("默认只在接电源时生效；打开后用电池也不睡眠，比较耗电")}
        onChange={(checked) => change({ onBattery: checked })}
      />
      <p className={`keep-awake-status ${state.status}`} role="status">
        <strong>{keepAwakeStatusText[state.status]}</strong>
        {state.status === "active" && state.reasons.length
          ? t("（{0}）", { 0: state.reasons.join(t("、")) })
          : ""}
        {state.status === "failed" && state.detail ? t("：{0}", { 0: state.detail }) : ""}
      </p>
      <p className="settings-note">
        {t(
          "合上笔记本盖子、手动睡眠仍会睡眠（接着电源和外接显示器时合盖除外）；Hive 重启升级的几秒里不保证。",
        )}
      </p>
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/** 在其他设备上登录：二维码 / 一次性链接、已登录设备、复制总令牌；在用户菜单的弹窗里 */
/** 桌面端的局域网访问开关：不在桌面端、老版本桌面端、连的是别人起的 Server 时都是 undefined */
export type DesktopLan = {
  state: DesktopLanState;
  set: (enabled: boolean) => void;
  /** 改「对外访问地址」；老版本桌面端没有。失败（地址不对、重启出错）时 reject */
  setPublicUrl?: (url: string) => Promise<void>;
  api: DesktopLanApi;
};

export function useDesktopLan(
  api: DesktopLanApi | undefined = desktopBridge()?.lan,
): DesktopLan | undefined {
  const [state, setState] = useState<DesktopLanState>();
  useEffect(() => {
    if (!api) return;
    let alive = true;
    api.get().then(
      (value) => alive && setState(value),
      () => undefined,
    );
    const off = api.onChange((value) => setState(value));
    return () => {
      alive = false;
      off();
    };
  }, [api]);
  const set = useCallback(
    (enabled: boolean) => {
      if (!api) return;
      // 先显示「正在重启」，完成后以桌面端答复为准
      setState((current) => current && { ...current, enabled, restarting: true });
      api.set(enabled).then(setState, () => api.get().then(setState, () => undefined));
    },
    [api],
  );
  const setPublicUrl = useCallback(
    async (url: string) => {
      if (!api?.setPublicUrl) return;
      setState((current) => current && { ...current, restarting: true });
      try {
        setState(await api.setPublicUrl(url));
      } catch (reason) {
        await api.get().then(setState, () => undefined);
        throw reason;
      }
    },
    [api],
  );
  if (!api || !state?.managed) return undefined;
  return { state, set, api, ...(api.setPublicUrl ? { setPublicUrl } : {}) };
}

/**
 * 发给别的设备的链接和命令现在能不能用：桌面端自己起的 Server 关着局域网时只听 127.0.0.1，
 * 公布的地址也是 127.0.0.1，发出去别人打不开。设了 HIVE_PUBLIC_URL（公布地址不是本机）、
 * 连的是别人起的 Server（lan 为 undefined）或网页版都不受影响。正在切换时以公布地址为准。
 */
export function lanBlocksSharing(input: {
  localMode: LocalAgentsState["mode"];
  lan: { state: DesktopLanState } | undefined;
  advertisedUrl: string | undefined;
}): boolean {
  const { lan } = input;
  if (input.localMode !== "local" || !lan) return false;
  if (lan.state.enabled && !lan.state.restarting) return false;
  return isLoopbackUrl(input.advertisedUrl);
}

const LAN_SWITCH_ID = "settings-lan-access";

/**
 * 把「允许局域网设备访问」开关滚到看得见的地方并短暂高亮。设置弹窗刚打开时开关可能还没渲染出来，
 * 每 16ms 找一次，最多约 1 秒。
 */
export function revealLanSwitch(tries = 60) {
  const target = document.getElementById(LAN_SWITCH_ID);
  if (!target) {
    if (tries > 0) window.setTimeout(() => revealLanSwitch(tries - 1), 16);
    return;
  }
  target.scrollIntoView?.({ block: "center" });
  target.classList.remove("flash");
  // 重新触发动画：连点两次也能再闪一下
  void target.offsetWidth;
  target.classList.add("flash");
  window.setTimeout(() => target.classList.remove("flash"), 2_400);
}

/**
 * 局域网关着时，发给别的设备用的入口（邀请成员、接入 Agent、在其他设备登录、IM）顶上的统一提示：
 * 说明哪样东西别的设备用不了，按钮直达开关。用强调色，不是报错。
 */
export function LanShareNote({ message, onOpen }: { message: string; onOpen: () => void }) {
  return (
    <div className="lan-share-note" role="status">
      <p>{message}</p>
      <Button size="sm" onClick={onOpen}>
        {t("去打开")}
      </Button>
    </div>
  );
}

/** 设备页最上面：「允许局域网设备访问」开关，Windows 上开着时顺带查防火墙 */
export function LanAccessGroup({
  lan,
}: {
  lan: { state: DesktopLanState; set: (enabled: boolean) => void; api: DesktopLanApi };
}) {
  const { state, api } = lan;
  const [firewall, setFirewall] = useState<DesktopFirewallStatus | null>();
  const [copied, setCopied] = useState(false);
  const watch = state.enabled && !state.restarting;
  useEffect(() => {
    setFirewall(undefined);
    if (!watch) return;
    let alive = true;
    api.firewall().then(
      (value) => alive && setFirewall(value),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [api, watch]);
  const blocked = firewall?.status === "blocked" || firewall?.status === "missing";
  return (
    <>
      <div id={LAN_SWITCH_ID} className="lan-access-switch">
        <SettingsSwitch
          checked={state.enabled}
          disabled={state.restarting}
          label={t("允许局域网设备访问")}
          description={
            state.restarting
              ? t("正在重启 Server，Agent 不会断开…")
              : t("手机或另一台电脑可以扫码、用局域网地址连进来。关掉后只有这台电脑能打开。")
          }
          onChange={lan.set}
        />
      </div>
      {blocked && firewall && (
        <div className="lan-firewall-note" role="status">
          <p>
            {firewall.status === "blocked"
              ? t(
                  "Windows 防火墙还没放行 SuperHive（弹窗时可能点了取消），手机和其他电脑暂时连不上；只在这台电脑上用可以不管。要放行，到「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」里勾上这个程序：",
                )
              : t(
                  "Windows 防火墙还没放行 SuperHive，手机和其他电脑可能连不上；只在这台电脑上用可以不管。要放行，到「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」里添加这个程序：",
                )}
          </p>
          <code>{firewall.program}</code>
          <Button
            size="sm"
            onClick={() =>
              void copyTextToClipboard(firewall.program).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1_500);
              })
            }
          >
            {copied ? t("已复制") : t("复制路径")}
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * 设置 · 设备：「对外访问地址」（同 hive start --public-url）。经 Tailscale Funnel / Serve、Cloudflare Tunnel
 * 这类 https 地址访问时填上，邀请链接、接入命令、登录二维码就能选它。只给本机房主。
 * - 桌面端起的 Server：用桌面端那组设置，保存后交接重启 Server（Agent 不断）
 * - npm、开发模式：存在 Server 的数据目录里，保存后马上生效
 * - 启动参数（HIVE_PUBLIC_URL / --public-url）设的：只读
 */
export function PublicUrlSettings({
  local,
  lan,
}: {
  local: LocalAgentsState;
  lan: DesktopLan | undefined;
}) {
  if (local.mode !== "local") return null;
  if (lan?.setPublicUrl) {
    return (
      <PublicUrlField
        saved={lan.state.publicUrl}
        busy={lan.state.restarting}
        save={lan.setPublicUrl}
      />
    );
  }
  const state = local.publicUrl;
  if (!state) return null;
  if (state.locked) return <PublicUrlLocked state={state} />;
  return (
    <PublicUrlField
      saved={state.url}
      save={async (url) => {
        await local.updatePublicUrl(url);
      }}
      devNote={import.meta.env.DEV}
    />
  );
}

/** 开发模式下对外地址转到的是 Server（8787）托管的打包网页，不是 Vite：改了网页要先打包 */
function DevBuildNote() {
  return (
    <p className="settings-note">
      {t("开发模式：对外地址打开的是 8787 上打包好的网页，改了网页先跑 {0}。", {
        0: "pnpm --filter @superhive/web build",
      })}
    </p>
  );
}

/** 按回车或「保存」才生效，失焦不保存：桌面端要重启 Server，免得随手点一下就重启 */
function PublicUrlField({
  saved: savedUrl,
  busy = false,
  save,
  devNote = false,
}: {
  saved: string | undefined;
  /** 桌面端正在重启 Server */
  busy?: boolean;
  /** 失败（地址不对、存不下来、重启出错）时 reject */
  save: (url: string) => Promise<void>;
  /** 开发模式：提醒对外地址打开的是打包好的网页 */
  devNote?: boolean;
}) {
  const saved = savedUrl ?? "";
  const [value, setValue] = useState(saved);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  useEffect(() => setValue(saved), [saved]);
  const disabled = busy || saving;
  const dirty = value.trim() !== saved;
  const commit = () => {
    const normalized = normalizePublicUrl(value);
    if (!normalized) {
      setError(t("要以 http:// 或 https:// 开头，只写地址，不带路径。"));
      return;
    }
    setError(undefined);
    setValue(normalized.url ?? "");
    if ((normalized.url ?? "") === saved) return;
    setSaving(true);
    save(normalized.url ?? "")
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      )
      .finally(() => setSaving(false));
  };
  return (
    <div className="public-url-group">
      <label htmlFor="settings-public-url">{t("对外访问地址")}</label>
      <p className="settings-note">
        {t(
          "用 Tailscale Funnel、Serve 或 Cloudflare Tunnel 从别的网络访问时填，邀请链接和接入命令可以选它。不用就留空。",
        )}
      </p>
      <div className="public-url-row">
        <input
          id="settings-public-url"
          className="model-picker-input"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://my-mac.tailnet-name.ts.net"
          value={value}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            commit();
          }}
        />
        {dirty && (
          <Button size="sm" disabled={disabled} onClick={commit}>
            {t("保存")}
          </Button>
        )}
      </div>
      {error && <p className="settings-note error">{error}</p>}
      {devNote && saved && !dirty && <DevBuildNote />}
    </div>
  );
}

/** 启动参数或桌面端设的：只显示，写明在哪改 */
function PublicUrlLocked({ state }: { state: PublicUrlState }) {
  return (
    <div className="public-url-group">
      <span className="public-url-label">{t("对外访问地址")}</span>
      <p className="settings-note">
        {state.locked === "host"
          ? t("由桌面端管，在桌面端的设置 → 设备里改。")
          : t("启动时用 HIVE_PUBLIC_URL 或 --public-url 设的，要改就改启动参数再重启。")}
      </p>
      {state.url && <code className="public-url-value">{state.url}</code>}
      {import.meta.env.DEV && state.url && state.locked === "launch" && <DevBuildNote />}
    </div>
  );
}

export function OwnerDevicesPanel({
  local,
  showPublicUrl = false,
}: {
  local: LocalAgentsState;
  /** 设置里的「设备」页才显示「对外访问地址」；用户菜单里的弹窗只管登录 */
  showPublicUrl?: boolean;
}) {
  const lan = useDesktopLan();
  // 关着局域网但设了对外访问地址（Tailscale Serve 等同机反代）：别的设备照样能经它扫码登录
  const lanOff =
    local.mode === "local" && lan !== undefined && !lan.state.enabled && !lan.state.publicUrl;
  const [devices, setDevices] = useState<OwnerDevice[]>();
  const [pair, setPair] = useState<{ url: string; expiresAt: string; qrDataUrl: string }>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState<string>();
  const enabled = local.enabled;
  const { ownerDevices } = local;
  // 换了监听地址，之前的二维码可能连不上了
  const lanEnabled = lan?.state.enabled;
  useEffect(() => setPair(undefined), [lanEnabled]);
  // 二维码里的地址按地址选择来（局域网 / Tailscale / 对外地址）；默认的那个交给 Server 按页面地址定
  const shareAddress = useShareAddress();
  const pairOrigin = shareAddress.chosen
    ? resolveShareBase({
        development: import.meta.env.DEV,
        location: window.location,
        advertisedUrl: shareAddress.selected?.url,
        chosen: true,
        external: shareAddress.selected?.kind === "public",
      })
    : undefined;
  // 「同一个网络」只在用局域网地址时成立；能选地址时上面那行已经写了哪些设备连得上
  const sameNetworkNote =
    shareAddress.urls.length < 2 &&
    shareAddress.selected?.kind !== "public" &&
    shareAddress.selected?.kind !== "current";
  const showPair = useCallback(() => {
    setError(undefined);
    local
      .pairOwnerDevice(pairOrigin)
      .then(setPair, (reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      );
  }, [local, pairOrigin]);
  // 二维码开着时换了地址：重新生成一张（旧票 5 分钟后自己失效）
  const pairOpen = pair !== undefined;
  const lastOrigin = useRef(pairOrigin);
  useEffect(() => {
    if (lastOrigin.current === pairOrigin) return;
    lastOrigin.current = pairOrigin;
    if (pairOpen) showPair();
  }, [pairOpen, pairOrigin, showPair]);
  const refresh = useCallback(() => {
    ownerDevices().then(setDevices, () => setDevices(undefined));
  }, [ownerDevices]);
  useEffect(() => {
    if (enabled) refresh();
  }, [enabled, refresh]);
  // 二维码用过（多了一台设备）或到期就收起
  useEffect(() => {
    if (!pair) return;
    const timer = window.setInterval(() => {
      if (Date.parse(pair.expiresAt) <= Date.now()) setPair(undefined);
      refresh();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [pair, refresh]);
  if (!enabled) return null;
  const fail = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));
  const copy = (text: string, label: string) => {
    void copyTextToClipboard(text).then(() => {
      setCopied(label);
      window.setTimeout(() => setCopied(undefined), 1_500);
    }, fail);
  };
  return (
    <div className="settings-group owner-devices-panel">
      {local.mode === "local" && lan && <LanAccessGroup lan={lan} />}
      {showPublicUrl && <PublicUrlSettings local={local} lan={lan} />}
      {local.mode !== "device" && !lanOff && <ShareAddressRow />}
      {local.mode === "device" ? null : lanOff ? (
        <LanShareNote
          message={t("局域网访问已关闭，手机和其他电脑扫码也登录不了。")}
          onOpen={() => revealLanSwitch()}
        />
      ) : pair ? (
        <div className="owner-pair">
          <img src={pair.qrDataUrl} alt={t("登录二维码")} width={160} height={160} />
          <div>
            <p>
              {sameNetworkNote
                ? t(
                    "用手机相机或飞书扫码，5 分钟内有效，只能用一次。设备要和这台电脑在同一个网络里。",
                  )
                : t("用手机相机或飞书扫码，5 分钟内有效，只能用一次。")}
            </p>
            <code className="owner-pair-url">{pair.url}</code>
            <div className="owner-pair-actions">
              <Button size="sm" onClick={() => copy(pair.url, "link")}>
                {copied === "link" ? t("已复制") : t("复制链接")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPair(undefined)}>
                {t("收起")}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <Button size="sm" className="settings-button" onClick={showPair}>
          {t("显示登录二维码")}
        </Button>
      )}
      <h4 className="owner-devices-heading">{t("已登录的设备")}</h4>
      {devices?.length ? (
        <ul className="owner-devices">
          {devices.map((device) => (
            <li key={device.id}>
              <span>
                <strong>
                  {device.name}
                  {device.id === local.deviceId ? t("（这台）") : ""}
                </strong>
                <small>
                  {t("{0}登录 · 最近活跃 {1}", {
                    0:
                      device.source === "im"
                        ? t("经飞书卡片")
                        : device.source === "password"
                          ? t("用房主密码")
                          : device.source === "token"
                            ? t("用接入令牌")
                            : t("扫码"),
                    1: new Date(device.lastSeenAt).toLocaleString(),
                  })}
                </small>
              </span>
              {(device.id === local.deviceId || local.canManage) && (
                <Button
                  size="sm"
                  tone="danger"
                  onClick={() => local.revokeOwnerDevice(device.id).then(refresh, fail)}
                >
                  {t("退出登录")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="settings-note">{t("还没有其他设备登录。")}</p>
      )}
      {local.canManage &&
        (devices?.filter((device) => device.id !== local.deviceId).length ?? 0) > 0 && (
          <Button
            size="sm"
            tone="danger"
            className="settings-button"
            onClick={async () => {
              const confirmed = await confirmAction({
                title: t("退出其他所有已登录的设备？"),
                message: t("那些设备要重新登录才能用。手机丢了或怀疑被盗用时用。"),
                confirmLabel: t("全部退出"),
                danger: true,
              });
              if (!confirmed) return;
              local.revokeAllOwnerDevices().then(refresh, fail);
            }}
          >
            {local.mode === "device" ? t("退出其他所有设备") : t("全部退出")}
          </Button>
        )}
      <OwnerPasswordGroup local={local} />
      {local.mode === "local" && <HostApproversGroup local={local} onError={fail} />}
      {local.mode === "local" && (
        <details className="owner-token-details">
          <summary>{t("房主接入令牌（高级）")}</summary>
          <p className="settings-note">
            {t(
              "这是房主的总钥匙，有完整权限，只在接入远程 Agent 或扫码不方便时使用，不要发给别人。",
            )}
          </p>
          <Button
            size="sm"
            className="settings-button"
            onClick={() => local.ownerToken().then((token) => copy(token, "token"), fail)}
          >
            {copied === "token" ? t("已复制") : t("复制令牌")}
          </Button>
        </details>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/**
 * 房主密码：设了以后从任何地址打开都能输密码以房主身份进入（云服务器上主要靠它）。
 * 本机直接设、改、去掉；设备上要先输当前密码，且不能设第一个密码。
 */
export function OwnerPasswordGroup({ local }: { local: LocalAgentsState }) {
  const [status, setStatus] = useState<OwnerPasswordStatus>();
  /** change=设置或修改；clear=设备上去掉密码（要先输当前密码） */
  const [editing, setEditing] = useState<"change" | "clear">();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const { ownerPasswordStatus } = local;
  const refresh = useCallback(() => {
    ownerPasswordStatus().then(setStatus, () => setStatus(undefined));
  }, [ownerPasswordStatus]);
  useEffect(refresh, [refresh]);
  if (!status) return null;
  const device = local.mode === "device";
  // 设备上不能设第一个密码：偷到设备会话的人不能借此长期占住房主身份
  if (device && !status.set) return null;
  const needCurrent = device;
  const short = [...password].length < OWNER_PASSWORD_MIN;
  const mismatch = again.length > 0 && again !== password;
  const reset = () => {
    setEditing(undefined);
    setCurrent("");
    setPassword("");
    setAgain("");
    setError(undefined);
  };
  const fail = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));
  const done = (message: string) => (revoked: number) => {
    reset();
    setNotice(
      revoked > 0
        ? t("{0}之前用密码登录的 {1} 台设备已退出。", { 0: message, 1: revoked })
        : message,
    );
    refresh();
  };
  return (
    <div className={`owner-password-group${editing ? " editing" : ""}`}>
      <div className="owner-password-head">
        <span>
          <strong>{t("房主密码")}</strong>
          <small>
            {status.set
              ? status.updatedAt
                ? t("已设置 · {0} 更新 · 从别的地址打开时点「房主登录」输入", {
                    0: new Date(status.updatedAt).toLocaleString(),
                  })
                : t("已设置 · 从别的地址打开时点「房主登录」输入")
              : t("未设置 · 设了以后从任何地址都能输密码以房主身份进入，适合云服务器")}
          </small>
        </span>
        {!editing && (
          <span className="owner-password-head-actions">
            <Button
              size="sm"
              onClick={() => {
                setNotice(undefined);
                setEditing("change");
              }}
            >
              {status.set ? t("修改密码") : t("设置密码")}
            </Button>
            {status.set && (
              <Button
                size="sm"
                tone="danger"
                onClick={async () => {
                  setNotice(undefined);
                  if (needCurrent) {
                    setEditing("clear");
                    return;
                  }
                  const confirmed = await confirmAction({
                    title: t("去掉房主密码？"),
                    message: t(
                      "去掉后不能再用密码登录，之前用密码登录的设备会退出。扫码、飞书登录的设备不受影响。",
                    ),
                    confirmLabel: t("去掉密码"),
                    danger: true,
                  });
                  if (!confirmed) return;
                  local.clearOwnerPassword().then(done(t("房主密码已去掉。")), fail);
                }}
              >
                {t("去掉密码")}
              </Button>
            )}
          </span>
        )}
      </div>
      {editing === "clear" ? (
        <form
          className="owner-password-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!current || busy) return;
            setBusy(true);
            setError(undefined);
            local
              .clearOwnerPassword(current)
              .then(done(t("房主密码已去掉。")), fail)
              .finally(() => setBusy(false));
          }}
        >
          <input type="text" autoComplete="username" value="owner" readOnly hidden />
          <input
            type="password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            autoComplete="current-password"
            aria-label={t("当前密码")}
            placeholder={t("当前密码")}
            autoFocus
          />
          <p className="settings-note">
            {t("去掉后不能再用密码登录，其他用密码登录的设备会退出。")}
          </p>
          <div className="owner-password-actions">
            <Button type="submit" size="sm" tone="danger" disabled={!current} loading={busy}>
              {t("去掉密码")}
            </Button>
            <Button size="sm" variant="ghost" onClick={reset}>
              {t("取消")}
            </Button>
          </div>
        </form>
      ) : editing === "change" ? (
        <form
          className="owner-password-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (short || again !== password || busy || (needCurrent && !current)) return;
            setBusy(true);
            setError(undefined);
            local
              .setOwnerPassword(password, needCurrent ? current : undefined)
              .then(done(status.set ? t("密码已修改。") : t("密码已设置。")), fail)
              .finally(() => setBusy(false));
          }}
        >
          <input type="text" autoComplete="username" value="owner" readOnly hidden />
          {needCurrent && (
            <input
              type="password"
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
              autoComplete="current-password"
              aria-label={t("当前密码")}
              placeholder={t("当前密码")}
            />
          )}
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            aria-label={t("新密码")}
            placeholder={t("新密码（至少 {0} 个字符）", { 0: OWNER_PASSWORD_MIN })}
            autoFocus
          />
          <input
            type="password"
            value={again}
            onChange={(event) => setAgain(event.target.value)}
            autoComplete="new-password"
            aria-label={t("再输入一次")}
            placeholder={t("再输入一次")}
            aria-invalid={mismatch || undefined}
          />
          {mismatch && <p className="settings-note error">{t("两次输入的不一样。")}</p>}
          <div className="owner-password-actions">
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={short || again !== password || (needCurrent && !current)}
              loading={busy}
            >
              {t("保存")}
            </Button>
            <Button size="sm" variant="ghost" onClick={reset}>
              {t("取消")}
            </Button>
          </div>
          {insecurePasswordTransport(window.location) && (
            <p className="settings-note">
              {t("当前是明文 HTTP 连接，密码可能被同一网络里的人截获。建议给 Server 配上 HTTPS。")}
            </p>
          )}
        </form>
      ) : null}
      {notice && (
        <p className="settings-note" role="status">
          {notice}
        </p>
      )}
      {error && <p className="settings-note error">{error}</p>}
    </div>
  );
}

/** 本机：哪些 IM 账号可以在卡片上批准其他设备管理这台电脑 */
export function HostApproversGroup({
  local,
  onError,
}: {
  local: LocalAgentsState;
  onError: (reason: unknown) => void;
}) {
  const [approvers, setApprovers] = useState<HostApprover[]>();
  const { hostApprovers } = local;
  useEffect(() => {
    hostApprovers().then(setApprovers, () => setApprovers(undefined));
  }, [hostApprovers]);
  if (!approvers?.length) return null;
  return (
    <>
      <h4 className="owner-devices-heading">{t("在 IM 里批准")}</h4>
      <p className="settings-note">
        {t(
          "其他设备申请管理这台电脑（启动 Agent、改设置）时，把批准卡推到这些账号。在这台电脑上扫码连接的会自动勾上。",
        )}
      </p>
      {approvers.map((approver) => (
        <SettingsSwitch
          key={approver.connectionId}
          checked={approver.allowed}
          label={approver.label}
          description={
            approver.channel === "feishu"
              ? t("飞书")
              : t("微信（不支持卡片，申请只能在这台电脑上批准）")
          }
          onChange={(checked) =>
            local.setHostApprover(approver.connectionId, checked).then(setApprovers, onError)
          }
        />
      ))}
    </>
  );
}
