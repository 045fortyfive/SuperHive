/**
 * 桌面端常驻后台（做法和 Docker Desktop、Ollama 这类应用一样）：
 * - 关窗口不停 Hive：macOS 本来就是这样；Windows / Linux 关窗口后缩到托盘（屏幕角落的小图标），Hive 照常跑；
 * - 真要退出时（Cmd+Q、菜单或托盘里的「退出」），如果 Hive 归桌面端管、退出会让东西断掉，先说清后果再退：
 *   「退出后 Hive 会停止：3 个本机 Agent 下线、2 个飞书 / 微信连接断开」，可以选「只关窗口，留在后台」。
 *
 * 为什么不做成「退出桌面端、Hive 还在跑」：Hive 的程序文件在客户端的安装包里，客户端升级时要替换安装包——
 * Windows 上正在运行的文件替换不了，Mac 上旧包被挪走后还在跑的 Hive 用的是已经删掉的文件。所以用
 * 「常驻后台 + 登录后自动打开（login-item.ts）」达到同样的效果：没有明确退出，Hive 就一直在。
 *
 * 这里只有不碰 Electron 的判断和文案，方便单测；托盘、窗口、退出流程在 main.ts。
 */
import { text, type Lang } from "./texts.js";

/**
 * 为什么退出：user=人点了退出（Cmd+Q、菜单、托盘）；update=「重启以更新」；
 * system=关机、注销（不能拦，拦了系统会提示「SuperHive 阻止了注销」）
 */
export type QuitReason = "user" | "update" | "system";

/** 退出会让哪些东西断掉；查不到的是 undefined */
export type QuitImpact = {
  /** 在运行的本机 Agent 数（/api/local/agents） */
  localAgents?: number | undefined;
  /** 飞书 / 微信连接数（/api/local/stop-impact） */
  imConnections?: number | undefined;
};

/**
 * 退出前要不要先问：只有 Hive 是桌面端自己起的（退出会停掉它）、人主动退出、有东西会断（或者查不到）时才问。
 * 连着别人起的 Hive（hive start）时退出不会停它，不问；更新重启、关机注销也不问
 */
export function needsQuitConfirm(input: {
  owned: boolean;
  reason: QuitReason;
  impact: QuitImpact;
}): boolean {
  if (!input.owned || input.reason !== "user") return false;
  const { localAgents, imConnections } = input.impact;
  if (localAgents === undefined || imConnections === undefined) return true;
  return localAgents > 0 || imConnections > 0;
}

export type QuitPromptTexts = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
};

/** 「退出后 Hive 会停止」的一份文案：说清会断掉什么、怎么留在后台 */
export function quitPromptTexts(lang: Lang, impact: QuitImpact): QuitPromptTexts {
  const { localAgents, imConnections } = impact;
  const parts: string[] = [];
  if (localAgents === undefined) parts.push(text(lang, "quitImpactAgentsUnknown"));
  else if (localAgents > 0)
    parts.push(
      text(lang, localAgents === 1 ? "quitImpactAgent" : "quitImpactAgents", {
        count: String(localAgents),
      }),
    );
  if (imConnections === undefined) parts.push(text(lang, "quitImpactImUnknown"));
  else if (imConnections > 0)
    parts.push(
      text(lang, imConnections === 1 ? "quitImpactIm" : "quitImpactIms", {
        count: String(imConnections),
      }),
    );
  const list = parts.join(lang === "zh" ? "，" : ", ");
  return {
    title: text(lang, "quitConfirmTitle"),
    message: text(lang, "quitConfirmDetail", { impact: list }),
    confirmLabel: text(lang, "quitConfirm"),
    cancelLabel: text(lang, "quitStayInBackground"),
  };
}

/** 托盘里写的 Hive 状态 */
export type TrayHive = "owned" | "connected" | "starting" | "stopped";

export type TrayItem =
  | { id: "open" | "quit" | "autostart"; label: string; checked?: boolean }
  | { id: "status"; label: string }
  | { id: "separator" };

/**
 * 托盘（macOS 是菜单栏）图标的菜单：打开窗口、Hive 现在的状态、登录后自动打开、退出。
 * autostart 为 undefined 时（开发版、测试实例）不显示那一项
 */
export function trayMenuItems(
  lang: Lang,
  state: { hive: TrayHive; autostart?: boolean | undefined },
): TrayItem[] {
  const status: Record<TrayHive, Parameters<typeof text>[1]> = {
    owned: "trayHiveOwned",
    connected: "trayHiveConnected",
    starting: "trayHiveStarting",
    stopped: "trayHiveStopped",
  };
  return [
    { id: "open", label: text(lang, "trayOpen") },
    { id: "separator" },
    { id: "status", label: text(lang, status[state.hive]) },
    ...(state.autostart === undefined
      ? []
      : [
          { id: "separator" as const },
          {
            id: "autostart" as const,
            label: text(lang, "trayAutostart"),
            checked: state.autostart,
          },
        ]),
    { id: "separator" },
    { id: "quit", label: text(lang, "trayQuit") },
  ];
}

/** 第一次缩到托盘时提示一句「还在后台运行」（之后不再提示）；只有 Windows / Linux 关窗口会缩到托盘 */
export function backgroundNotice(
  lang: Lang,
  platform: NodeJS.Platform,
): { title: string; body: string } {
  return {
    title: text(lang, "backgroundNoticeTitle"),
    body: text(lang, platform === "win32" ? "backgroundNoticeBodyWin" : "backgroundNoticeBody"),
  };
}
