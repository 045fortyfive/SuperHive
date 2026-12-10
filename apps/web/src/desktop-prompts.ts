/**
 * 桌面端要问人、要「检查新版本…」时交给网页做，不弹 macOS / Windows 的系统对话框（不跟主题、样子和网页不一样）：
 * - confirm：二次确认（superhive:// 链接要不要加入别人的房间、退出后 Hive 会停止），用统一的确认弹窗
 *   confirmAction；acknowledge 的只告诉人一件事（开机自启没改成），只有一个按钮；
 *   文案由桌面端中英文各给一份，按网页自己的界面语言挑；
 * - update-check：菜单「检查新版本…」，和状态栏「检查更新」同一套（右下角提示、更新弹窗、进度卡片）；
 * - join：superhive:// 链接要加入别人的房间：弹出「加入别人的房间」面板，链接填好，等人点「加入」。
 *   面板没挂上（停在首次填名字的页面）、桌面端没有一个面板加入的接口时交回去，桌面端照旧先问要不要加入。
 *
 * 只在桌面端、页面是本机 Hive 时有；页面一载入就登记（不等 React 画好），桌面端等网页说「画好了」才发请求。
 * 做不了的（右下角还没挂上、请求形状认不出）回 unsupported，桌面端自己退回系统对话框。
 */
import { confirmAction } from "./confirm-dialog";
import { desktopBridge, type DesktopBridge } from "./desktop-bridge";
import { checkDesktopUpdatesNow } from "./desktop-update";
import { getLocale } from "./i18n";
import { joinDialogMounted, openJoinDialog } from "./join-dialog-events";
import { updateCenter } from "./update-center";

type PromptTexts = {
  title: string;
  message?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** 只是告诉人一件事：只留确认那一个按钮 */
  acknowledge?: boolean;
};

function parseTexts(value: unknown): PromptTexts | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { title, message, confirmLabel, cancelLabel, acknowledge } = value as Record<
    string,
    unknown
  >;
  if (typeof title !== "string" || !title || typeof confirmLabel !== "string" || !confirmLabel)
    return undefined;
  return {
    title,
    confirmLabel,
    ...(typeof message === "string" && message ? { message } : {}),
    ...(typeof cancelLabel === "string" && cancelLabel ? { cancelLabel } : {}),
    ...(acknowledge === true ? { acknowledge: true } : {}),
  };
}

/** 按网页的界面语言挑一份；那一份认不出时用另一份 */
function textsFor(value: unknown): PromptTexts | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { zh, en } = value as { zh?: unknown; en?: unknown };
  return getLocale() === "en"
    ? (parseTexts(en) ?? parseTexts(zh))
    : (parseTexts(zh) ?? parseTexts(en));
}

/** 登记接桌面端的请求；返回取消登记。浏览器里、老版本桌面端什么都不做 */
export function installDesktopPrompts(
  bridge: DesktopBridge | undefined = desktopBridge(),
): () => void {
  const prompts = bridge?.prompts;
  if (!prompts) return () => undefined;
  return prompts.onRequest((raw) => {
    if (!raw || typeof raw !== "object") return;
    const { id, kind, texts } = raw as { id?: unknown; kind?: unknown; texts?: unknown };
    if (typeof id !== "number" || !Number.isFinite(id)) return;
    if (kind === "confirm") {
      const chosen = textsFor(texts);
      if (!chosen) {
        prompts.answer(id, "unsupported");
        return;
      }
      void confirmAction(chosen).then((ok) => prompts.answer(id, ok ? "confirmed" : "canceled"));
      return;
    }
    if (kind === "update-check") {
      const updates = bridge.updates;
      // 结果要在右下角说：右下角还没挂上（比如停在首次填名字的页面）就交回桌面端
      if (!updates?.checkNow || !updateCenter().slot) {
        prompts.answer(id, "unsupported");
        return;
      }
      prompts.answer(id, "started");
      void checkDesktopUpdatesNow(updates);
      return;
    }
    if (kind === "join") {
      const { url } = raw as { url?: unknown };
      const remote = bridge.remote;
      if (
        typeof url !== "string" ||
        !url ||
        url.length > 4_096 ||
        !remote?.inspect ||
        !remote.join ||
        !joinDialogMounted()
      ) {
        prompts.answer(id, "unsupported");
        return;
      }
      openJoinDialog(url, { fromLink: true });
      prompts.answer(id, "started");
      return;
    }
    prompts.answer(id, "unsupported");
  });
}
