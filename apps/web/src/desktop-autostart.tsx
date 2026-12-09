/**
 * 设置 · 这台电脑：「登录电脑后自动打开 SuperHive」（桌面端的开机自启）和常驻后台的说明。
 *
 * 桌面端起的 Hive 跟着桌面端走：关窗口不停（Windows / Linux 缩到托盘），退出桌面端才停。打开这个开关后，
 * 登录电脑时桌面端在后台把 Hive 跑起来，不弹窗口。一台电脑只留一个登录后拉起 Hive 的入口：终端的
 * `hive autostart` 开着时，先问要不要改成由桌面端负责（同意就把终端那个关掉）。
 *
 * 只在桌面端、页面是本机 Hive、桌面端有这个接口时显示（见 desktop-bridge.ts 的 DesktopAutostartApi）。
 */
import { useCallback, useEffect, useState } from "react";
import { confirmAction } from "./confirm-dialog";
import {
  desktopBridge,
  ipcMessage,
  type DesktopAutostartApi,
  type DesktopAutostartState,
} from "./desktop-bridge";
import { SettingsSwitch } from "./settings-switch";
import { Button } from "./button";
import { t } from "./i18n";

/** 终端的 hive autostart 开着时问一句：同意就关掉它、改由桌面端负责 */
export function confirmReplaceCliAutostart(): Promise<boolean> {
  return confirmAction({
    title: t("改成由桌面端在登录后打开？"),
    message: t(
      "终端里开着 hive autostart，登录后会拉起命令行那份 Hive。两个都开着时谁先起来就用谁的，桌面端可能又连回旧版。确认后会关掉终端的开机自启（同 hive autostart off），改由桌面端负责。",
    ),
    confirmLabel: t("关掉终端的，改由桌面端负责"),
  });
}

/** 登录后没人也能起来要系统自动登录：按系统说怎么开 */
function autoLoginNote(platform: string): string {
  if (platform === "darwin")
    return t(
      "电脑重启后要有人登录才会打开。想让没人登录也能起来，在「系统设置 → 用户与群组」里打开自动登录（开着文件保险箱时 macOS 不允许自动登录）。",
    );
  if (platform === "win32")
    return t("电脑重启后要有人登录才会打开。想让没人登录也能起来，要在 Windows 里设置自动登录。");
  return t("电脑重启后要有人登录才会打开。想让没人登录也能起来，在桌面环境的设置里打开自动登录。");
}

function backgroundNote(platform: string): string {
  if (platform === "darwin")
    return t(
      "关掉窗口 Hive 照常在后台运行，点 Dock 或菜单栏里的 SuperHive 图标回到窗口。退出 SuperHive（⌘Q 或菜单栏图标里的「退出」）才会停止 Hive，本机 Agent 跟着下线。",
    );
  return t(
    "关掉窗口 Hive 照常在后台运行，点托盘里的 SuperHive 图标回到窗口。在托盘图标里选「退出 SuperHive」才会停止 Hive，本机 Agent 跟着下线。",
  );
}

export function useDesktopAutostart(api: DesktopAutostartApi | undefined) {
  const [state, setState] = useState<DesktopAutostartState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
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
    async (enabled: boolean) => {
      if (!api || busy) return;
      setError(undefined);
      let replaceCli = false;
      if (enabled && state?.cli) {
        replaceCli = await confirmReplaceCliAutostart();
        if (!replaceCli) return;
      }
      setBusy(true);
      try {
        setState(await api.set({ enabled, replaceCli }));
      } catch (reason) {
        setError(ipcMessage(reason));
        await api.get().then(setState, () => undefined);
      } finally {
        setBusy(false);
      }
    },
    [api, busy, state?.cli],
  );
  return { state, busy, error, set };
}

export function DesktopAutostartGroup({
  api = desktopBridge()?.autostart,
  platform = desktopBridge()?.platform ?? "",
}: {
  api?: DesktopAutostartApi | undefined;
  platform?: string;
}) {
  const { state, busy, error, set } = useDesktopAutostart(api);
  if (!api || !state) return null;
  return (
    <div className="settings-group desktop-autostart-group">
      <div className="settings-section-heading">
        <div>
          <h4>{t("后台运行和开机自启")}</h4>
          <p>{backgroundNote(platform)}</p>
        </div>
      </div>
      {state.supported ? (
        <>
          <SettingsSwitch
            checked={state.enabled}
            disabled={busy}
            label={t("登录电脑后自动打开 SuperHive")}
            description={t(
              "登录后在后台把 Hive 跑起来，不弹窗口；本机 Agent、飞书机器人、定时任务跟着恢复。",
            )}
            onChange={(checked) => void set(checked)}
          />
          {state.enabled && <p className="settings-note">{autoLoginNote(platform)}</p>}
          {state.enabled && state.requiresApproval && (
            <div className="desktop-autostart-approval" role="status">
              <p>
                {t(
                  "macOS 还没允许 SuperHive 在登录时打开：到「系统设置 → 通用 → 登录项」里把 SuperHive 打开。",
                )}
              </p>
              <Button size="sm" onClick={() => void api.openSettings()}>
                {t("打开系统设置")}
              </Button>
            </div>
          )}
          {state.cli && state.enabled && (
            <div className="desktop-autostart-approval" role="status">
              <p>
                {t(
                  "终端里也开着 hive autostart：登录后两个都会去起 Hive，谁先起来就用谁的。留一个就够了。",
                )}
              </p>
              <Button size="sm" onClick={() => void set(true)}>
                {t("关掉终端的，改由桌面端负责")}
              </Button>
            </div>
          )}
          {state.cli && !state.enabled && (
            <p className="settings-note">
              {t(
                "终端里开着 hive autostart，登录后由命令行那份 Hive 负责。打开上面的开关会先问你要不要改成由桌面端负责。",
              )}
            </p>
          )}
        </>
      ) : (
        <p className="settings-note">{t("开发版和测试实例不支持登录后自动打开。")}</p>
      )}
      {error && (
        <p className="settings-note error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
