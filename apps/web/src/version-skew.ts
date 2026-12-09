/**
 * 客户端和 Server 的版本偏差在状态栏里怎么说（比较本身在 protocol 的 versionSkew / serverUpgradeCommand，
 * 桌面端那边的判断在 apps/desktop/src/version-skew.ts）。
 *
 * 归属规则（#51）：每个组件只有一个升级入口，升级完的那个负责把另一个拉齐；拉不动就把偏差亮出来并给出口。
 * - Server 比客户端旧（npx / hive start 起的不会跟着客户端升）：配置是默认的就给「换成桌面端自带的」
 *   （旧 Server 交接退出，Agent 不下线）；带自定义配置的不替人做主，给在终端里跑的准确命令；
 * - Server 比客户端新：放行，提示重启客户端检查更新（客户端的 autoUpdater 是它唯一的入口）；
 * - 客户端老到报不出版本：一定比这个 Server 旧，标红提示更新，不给它要新版主进程才能做的事。
 */
import {
  serverUpgradeCommand,
  versionSkew,
  type InstallKind,
  type MetaResponse,
  type VersionSkew,
} from "@superhive/protocol";
import type { DesktopServerInfo, DesktopTakeoverView } from "./desktop-bridge";
import { t } from "./i18n";

/** 桌面端里 Server 和客户端谁落后；网页版、任一边不知道版本就是 none */
export function desktopSkew(
  desktop: boolean,
  info: DesktopServerInfo | undefined,
  meta: MetaResponse | undefined,
): VersionSkew {
  return versionSkew({
    desktop,
    appVersion: info?.appVersion,
    serverVersion: meta?.feedback?.version,
  });
}

/** 状态栏那一项的颜色：Server 落后标黄；客户端落后不挡（info）；客户端老到报不出版本标红 */
export function skewTone(skew: VersionSkew): "warning" | "info" | "danger" | undefined {
  if (skew.kind === "server-behind") return "warning";
  if (skew.kind === "client-behind") return "info";
  if (skew.kind === "client-unknown") return "danger";
  return undefined;
}

/** 状态栏上跟在版本后面的一小句 */
export function skewShortLabel(skew: VersionSkew): string | undefined {
  if (skew.kind === "server-behind") return t("Server 待更新");
  if (skew.kind === "client-behind") return t("客户端待更新");
  if (skew.kind === "client-unknown") return t("客户端太旧");
  return undefined;
}

/** 弹层里说清谁比谁旧、该怎么办的一段 */
export function skewNote(skew: VersionSkew): string | undefined {
  switch (skew.kind) {
    case "server-behind":
      return t(
        "Server {0} 比客户端 {1} 旧：客户端升级后，用 npx / hive start 起的 Server 不会跟着变。换成桌面端自带的 Server，或在跑 Server 的电脑上升级。",
        { 0: skew.server, 1: skew.client },
      );
    case "client-behind":
      return t("Server 比客户端新（{0} > {1}）：重启客户端，打开时会自动检查更新。", {
        0: skew.server,
        1: skew.client,
      });
    case "client-unknown":
      return t("桌面客户端比这个 Server（{0}）旧，报不出自己的版本：请重启客户端检查更新。", {
        0: skew.server,
      });
    default:
      return undefined;
  }
}

/** 不能换成自带 Server 的原因（一句话） */
export function takeoverBlockerText(
  reason: Exclude<DesktopTakeoverView, { ok: true }>["reason"],
): string {
  switch (reason) {
    case "dev":
      return t("开发版 Hive（pnpm dev）由开发环境管，在这里升级 superhive 后它会自己换代码。");
    case "no-token":
      return t("这个 Hive 是老版本起的，桌面端请不动它：升级后在终端里重启一次。");
    case "custom-config":
      return t(
        "这个 Hive 带自定义配置（端口、对外地址或关闭了本机 Agent），桌面端不替你改：在终端里升级，配置会沿用。",
      );
    case "server-newer":
      return t("这个 Server 不比客户端旧，不用换。");
    case "no-handover":
      return t(
        "这个 Hive 是旧版本，换掉它会让本机 Agent 下线：在终端里升级，或等 Agent 空闲再换。",
      );
  }
}

/** 该在跑 Server 的那台电脑的终端里执行的命令；Server 没说安装方式时 undefined */
export function serverCommand(
  info: DesktopServerInfo | undefined,
  install: InstallKind | undefined,
): string | undefined {
  if (!install) return undefined;
  return serverUpgradeCommand(install, {
    dataDir: info?.kind === "connected" ? info.dataDir : undefined,
  });
}

/** 换成自带 Server 的按钮文字：答应交接就说 Agent 不下线，不然说明会重新上线 */
export function takeoverLabel(handover: boolean, client: string): string {
  return handover
    ? t("换成桌面端自带的 Server {0}（Agent 不下线）", { 0: client })
    : t("换成桌面端自带的 Server {0}（本机 Agent 会重新上线）", { 0: client });
}

/** 弹层里「运行方式」一行：Server 报了安装方式按它，老 Server 只分 npm / 源码 */
export function installLabel(
  install: InstallKind | undefined,
  runMode: "source" | "npm" | undefined,
): string | undefined {
  if (install) {
    switch (install) {
      case "npm":
        return t("npm 安装");
      case "pnpm":
        return t("pnpm 安装");
      case "bun":
        return t("bun 安装");
      case "yarn":
        return t("yarn 安装");
      case "npx":
        return t("npx 临时运行");
      case "source":
        return t("源码运行");
      case "desktop":
        return t("桌面端自带");
    }
  }
  if (runMode === "npm") return t("npm 安装");
  if (runMode === "source") return t("源码运行");
  return undefined;
}
