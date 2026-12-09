/**
 * 「换成桌面端自带的 Server」之前先讲清楚：换完以后这台电脑的 Hive 归桌面端管——跟着客户端一起升级；关掉窗口照常
 * 在后台运行，退出桌面端才停，本机 Agent、飞书机器人、定时任务跟着断开。
 *
 * 同一个确认框里处理开机自启（一台电脑只留一个登录后拉起 Hive 的入口）：
 * - 终端开着 `hive autostart`：必须一起改成由桌面端在登录后打开（不然下次登录又会拉起旧版），确认框里写明会关掉它；
 *   不想改就取消，按状态栏里给的命令在终端里升级；
 * - 没开：默认勾上「同时开启登录后自动打开」，可以去掉；
 * - 桌面端已经开着、或这个桌面端不支持（老版本、开发版）：不提。
 */
import { Checkbox } from "./checkbox";
import { confirmAction } from "./confirm-dialog";
import type { DesktopAutostartState } from "./desktop-bridge";
import { t } from "./i18n";

export type TakeoverChoice = { autostart: boolean };

function TakeoverConfirmBody({
  platform,
  cliAutostart,
  offerAutostart,
  onAutostart,
}: {
  platform: string;
  cliAutostart: boolean;
  offerAutostart: boolean;
  onAutostart: (checked: boolean) => void;
}) {
  return (
    <span className="takeover-confirm">
      <span className="takeover-confirm-line">
        {platform === "darwin"
          ? t(
              "换完以后，这台电脑的 Hive 归桌面端管，跟着客户端一起升级。关掉窗口 Hive 照常在后台运行；退出桌面端（⌘Q 或菜单栏图标里的「退出」）时 Hive 会停止，本机 Agent、飞书机器人、定时任务跟着断开。",
            )
          : t(
              "换完以后，这台电脑的 Hive 归桌面端管，跟着客户端一起升级。关掉窗口 Hive 照常在后台运行（缩到托盘）；在托盘图标里选「退出 SuperHive」时 Hive 会停止，本机 Agent、飞书机器人、定时任务跟着断开。",
            )}
      </span>
      {cliAutostart ? (
        <span className="takeover-confirm-line takeover-confirm-strong">
          {t(
            "终端里开着 hive autostart：换完会把它关掉，改由桌面端在登录电脑后自动打开（不然下次登录又会拉起旧版）。不想改的话点「取消」，按版本面板里的命令在终端里升级。",
          )}
        </span>
      ) : (
        offerAutostart && (
          <label className="takeover-confirm-check">
            <Checkbox
              defaultChecked
              onChange={(event) => onAutostart(event.currentTarget.checked)}
            />
            <span>{t("同时开启「登录电脑后自动打开 SuperHive」，重启电脑后 Hive 自动恢复")}</span>
          </label>
        )
      )}
    </span>
  );
}

/**
 * 问人要不要换；取消返回 undefined。cliAutostart：终端开着 hive autostart（主进程给的）；
 * autostart：桌面端「登录后自动打开」的状态（老版本桌面端没有，就不提开机自启）
 */
export async function confirmTakeover(options: {
  platform: string;
  cliAutostart: boolean;
  autostart: DesktopAutostartState | undefined;
}): Promise<TakeoverChoice | undefined> {
  const { autostart } = options;
  const offerAutostart = Boolean(autostart?.supported && !autostart.enabled);
  // 终端开着自启时必须一起改；没开时跟着勾选框走（默认勾上）
  let checked = offerAutostart;
  const ok = await confirmAction({
    title: t("换成桌面端自带的 Server？"),
    message: (
      <TakeoverConfirmBody
        platform={options.platform}
        cliAutostart={options.cliAutostart}
        offerAutostart={offerAutostart}
        onAutostart={(value) => {
          checked = value;
        }}
      />
    ),
    confirmLabel: options.cliAutostart ? t("换成自带的，改由桌面端开机自启") : t("换成自带的"),
  });
  if (!ok) return undefined;
  return { autostart: options.cliAutostart || checked };
}
