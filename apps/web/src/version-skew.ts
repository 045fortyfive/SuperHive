/**
 * 客户端和 Server 的版本偏差在状态栏里怎么说（比较本身在 protocol 的 versionSkew / serverUpgradeCommand，
 * 桌面端那边的判断在 apps/desktop/src/version-skew.ts）。
 *
 * 归属规则（#51）：每个组件只有一个升级入口，升级完的那个负责把另一个拉齐；拉不动就把偏差亮出来并给出口。
 * - Server 比客户端旧（npx / hive start 起的不会跟着客户端升）：配置是默认的就给「换成桌面端自带的」
 *   （旧 Server 交接退出，Agent 不下线）；带自定义配置的不替人做主，给在终端里跑的准确命令。
 *   换之前先讲清楚：换完 Hive 归桌面端管，退出桌面端才停；终端开着 hive autostart 的要一起改成由桌面端在登录后
 *   打开（见 takeover-confirm.tsx）；npx 起的又开着自启的，升级命令要带上让自启改用全局安装的那一步；
 * - Server 比客户端新：放行，提示重启客户端检查更新（客户端的 autoUpdater 是它唯一的入口）；
 * - 客户端老到报不出版本：一定比这个 Server 旧，标红提示更新，不给它要新版主进程才能做的事。
 * 开发版（pnpm dev）的 Server 版本跟仓库走，没有对应的客户端发布版，不进这套比较。
 */
import {
  serverUpgradeCommand,
  shellQuote,
  versionSkew,
  type InstallKind,
  type MetaResponse,
  type VersionSkew,
} from "@superhive/protocol";
import type { DesktopServerInfo, DesktopTakeoverView } from "./desktop-bridge";
import { t } from "./i18n";

export const NO_SKEW: VersionSkew = { kind: "none" };

/** 桌面端里 Server 和客户端谁落后；网页版、桌面端还没答话、开发版、任一边不知道版本就是 none */
export function desktopSkew(
  desktop: boolean,
  info: DesktopServerInfo | undefined,
  meta: MetaResponse | undefined,
): VersionSkew {
  // info 还没回来（或没答话）：这时说不出客户端的版本，不能当成「报不出版本的老客户端」
  if (desktop && !info) return NO_SKEW;
  if (info?.kind === "connected" && info.via === "dev") return NO_SKEW;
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
  if (skew.kind === "client-behind") return t("桌面端待更新");
  if (skew.kind === "client-unknown") return t("桌面端太旧");
  return undefined;
}

/** 弹层里说清谁比谁旧、该怎么办的一段；takeover=能不能就地换成自带的（不能时别提这一步） */
export function skewNote(skew: VersionSkew, options: { takeover: boolean }): string | undefined {
  switch (skew.kind) {
    case "server-behind":
      return options.takeover
        ? t(
            "Server {0} 比桌面端 {1} 旧：桌面端升级后，用 npx / hive start 起的 Server 不会跟着变。换成桌面端自带的 Server，或在跑 Server 的电脑上升级。",
            { 0: skew.server, 1: skew.client },
          )
        : t(
            "Server {0} 比桌面端 {1} 旧：桌面端升级后，用 npx / hive start 起的 Server 不会跟着变。在跑 Server 的电脑上升级，再打开桌面端就连上新的了。",
            {
              0: skew.server,
              1: skew.client,
            },
          );
    case "client-behind":
      return t("Server 比桌面端新（{0} > {1}）：重启桌面端，打开时会自动检查更新。", {
        0: skew.server,
        1: skew.client,
      });
    case "client-unknown":
      return t("桌面端比这个 Server（{0}）旧，报不出自己的版本：请重启桌面端检查更新。", {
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
      return t("这个 Server 不比桌面端旧，不用换。");
    case "no-handover":
      return t(
        "这个 Hive 是旧版本，换掉它会让本机 Agent 下线：在终端里升级，或等 Agent 空闲再换。",
      );
    case "cli-autostart":
      return t(
        "终端里开着 hive autostart，这个桌面端（开发版或测试实例）接不了开机自启，换了下次登录还是旧版：在终端里升级。",
      );
    case "systemd":
      return t(
        "这个 Hive 是老版本的 hive autostart 用 systemd 拉起的，换掉它时 systemd 会把本机 Agent 一起停掉：按下面的命令在终端里升级（新版会先把自启改好），或等 Agent 空闲再换。",
      );
  }
}

function dataDirOf(info: DesktopServerInfo | undefined): string | undefined {
  return info?.kind === "connected" ? info.dataDir : undefined;
}

/** 该在跑 Server 的那台电脑的终端里执行的命令；Server 没说安装方式时 undefined */
export function serverCommand(
  info: DesktopServerInfo | undefined,
  install: InstallKind | undefined,
  platform?: string,
): string | undefined {
  if (!install) return undefined;
  return serverUpgradeCommand(install, {
    dataDir: dataDirOf(info),
    ...(platform ? { platform: platform as NodeJS.Platform } : {}),
  });
}

/**
 * 老版本 Server 不说安装方式（只有 runMode=npm）：npx 起的和全局装的各给一条，让人按自己怎么装的挑
 */
export function legacyServerCommands(
  info: DesktopServerInfo | undefined,
  runMode: "source" | "npm" | undefined,
  platform?: string,
): { label: string; command: string }[] {
  if (runMode !== "npm") return [];
  const dataDir = dataDirOf(info);
  const suffix = dataDir?.trim()
    ? ` --data-dir ${shellQuote(dataDir.trim(), platform as NodeJS.Platform)}`
    : "";
  return [
    { label: t("npx 起的："), command: `npx superhive@latest restart${suffix}` },
    { label: t("全局安装的："), command: `hive update${suffix}` },
  ];
}

/** 用哪个包管理器全局装的，就用它装最新版（npx、不知道的用 npm） */
const GLOBAL_INSTALL: Partial<Record<InstallKind, string>> = {
  pnpm: "pnpm add -g superhive",
  bun: "bun add -g superhive",
  yarn: "yarn global add superhive",
};

/**
 * npx 起的、终端又开着 hive autostart：自启文件记的是 npx 缓存里那份的路径，`npx superhive@latest restart`
 * 不会改它，下次登录还是旧版。要先全局安装，重新开一次自启让它指向全局安装的，再用全局那份换代重启
 * （hive update 看到已是最新会直接返回，不重启）。自启放在重启前面：Linux 上老版本写的 systemd 服务没有
 * KillMode=process，旧 Server 交接退出时 systemd 会把本机 Agent 一起结束；新版 hive autostart on 先把它改好
 */
export function npxAutostartSteps(
  info: DesktopServerInfo | undefined,
  platform?: string,
  install: InstallKind | undefined = "npx",
): { label: string; command: string }[] {
  const dataDir = dataDirOf(info);
  const suffix = dataDir?.trim()
    ? ` --data-dir ${shellQuote(dataDir.trim(), platform as NodeJS.Platform)}`
    : "";
  return [
    { label: t("1. 全局安装最新版："), command: GLOBAL_INSTALL[install] ?? "npm i -g superhive" },
    { label: t("2. 让开机自启改用全局安装的："), command: `hive autostart on${suffix}` },
    { label: t("3. 用全局安装的新版换代重启（Agent 不下线）："), command: `hive restart${suffix}` },
  ];
}

/**
 * 在终端里升级要跑的命令，一条或几步：Server 说了安装方式就按它（npx 又开着自启的给三步），
 * 老版本 Server 不说安装方式时 npx 起的和全局装的各给一份，让人按自己怎么装的挑
 */
export function upgradeSteps(
  info: DesktopServerInfo | undefined,
  install: InstallKind | undefined,
  runMode: "source" | "npm" | undefined,
  platform?: string,
): { command?: string; steps: { label: string; command?: string }[] } {
  const cliAutostart = info?.kind === "connected" && info.cliAutostart === true;
  if (install === "npx" && cliAutostart) return { steps: npxAutostartSteps(info, platform) };
  // Linux 上老版本 hive autostart 的 systemd 服务：hive update 直接换代重启的话 systemd 会把 Agent 一起结束，
  // 全局装的也要先装新版、用新版重新开一次自启（改好 KillMode），再换代重启
  const systemd =
    info?.kind === "connected" && info.takeover?.ok === false && info.takeover.reason === "systemd";
  if (systemd && install !== "source" && install !== "desktop")
    return { steps: npxAutostartSteps(info, platform, install) };
  const command = serverCommand(info, install, platform);
  if (command) return { command, steps: [] };
  const legacy = legacyServerCommands(info, runMode, platform);
  if (!cliAutostart || !legacy.length) return { steps: legacy };
  return {
    steps: [
      { label: t("npx 起的（依次执行）：") },
      ...npxAutostartSteps(info, platform),
      ...legacy.filter((item) => !item.command.startsWith("npx ")),
    ],
  };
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
