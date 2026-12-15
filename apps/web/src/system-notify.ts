/**
 * 消息通知（@ 我、当前房间的新消息）怎么弹：开在 SuperHive 客户端「别人的服务器」里时交给客户端弹
 * （见 desktop-rooms-report.ts 的 desktopToastAvailable），不然页面自己弹（要有通知权限）。
 * 任务提醒（等你回答、做完了）在 attention-alerts.tsx 里，走同一套判断。
 */
import { t } from "./i18n";
import { showBrowserNotification } from "./browser-notify";
import { announceNotification, announceToast, desktopToastAvailable } from "./desktop-rooms-report";

/**
 * 系统通知从哪来：
 * - desktop：开在 SuperHive 客户端「别人的服务器」里，客户端替页面弹（页面自己的权限是不是 denied 都不要紧）
 * - insecure：浏览器里用局域网 IP 加 http 这类不安全的地址打开，浏览器不让页面弹；用客户端打开就能收到
 * - page：页面自己弹，看浏览器授权
 */
export type SystemNoticeSource = "desktop" | "insecure" | "page";

export function systemNoticeSource(): SystemNoticeSource {
  if (desktopToastAvailable()) return "desktop";
  if (typeof window !== "undefined" && window.isSecureContext === false) return "insecure";
  return "page";
}

/**
 * 人正在看这一页：页面可见，而且窗口有焦点。Mac 上窗口露出一角就算「可见」，只看可见会把被别的窗口盖着的
 * 当成在看，不弹通知。嵌在客户端主窗口里时焦点可能在客户端自己的侧栏上，这时由客户端按窗口焦点再判断一次
 */
export function pageLooking(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

export type MessageNotice = {
  roomId: string;
  /** 别的房间的 @ 写上房间名；当前房间的不写 */
  roomName?: string;
  senderName: string;
  mentioned: boolean;
  content: string;
  attachmentCount?: number;
  /** 这一条：客户端替页面弹的，点了打开房间以后跳到它 */
  messageId?: string;
  messageSeq?: number;
  /** 点了通知：回到页面、切到那个房间（客户端替页面弹的，客户端自己打开房间） */
  onClick: () => void;
};

/** 弹一条消息通知；返回有没有弹出去（客户端替弹的算弹出去了，人正看着那个房间时客户端会不弹） */
export function showMessageNotice(notice: MessageNotice): boolean {
  const title = notice.mentioned
    ? notice.roomName
      ? t("{0} 在 # {1} 提到了你", { 0: notice.senderName, 1: notice.roomName })
      : t("{0} 在 SuperHive 提到了你", { 0: notice.senderName })
    : `${notice.senderName} · # ${notice.roomName ?? notice.roomId}`;
  const body =
    Array.from(notice.content).slice(0, 180).join("") ||
    (notice.attachmentCount ? t("[{0} 个附件]", { 0: notice.attachmentCount }) : "");
  if (desktopToastAvailable())
    return announceToast({
      roomId: notice.roomId,
      title,
      body,
      // 同一个房间的 @ 合成一条，新的顶掉旧的；「任意消息」另算一条
      tag: `${notice.mentioned ? "mention" : "message"}-${notice.roomId}`,
      waiting: false,
      ...(notice.messageId ? { messageId: notice.messageId } : {}),
      ...(notice.messageSeq !== undefined ? { messageSeq: notice.messageSeq } : {}),
    });
  const shown = showBrowserNotification(title, body, notice.onClick);
  // 开在老版本客户端「别人的服务器」窗口里时告诉主进程一声：之后点这条通知打开这个房间才肯把窗口提到前面
  if (shown) announceNotification(notice.roomId);
  return shown;
}
