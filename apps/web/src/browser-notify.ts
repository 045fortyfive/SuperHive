import { desktopBridge } from "./desktop-bridge";

export type BrowserNotificationPermission = NotificationPermission | "unsupported";

export function browserNotificationPermission(): BrowserNotificationPermission {
  return "Notification" in window ? Notification.permission : "unsupported";
}

/**
 * 点了通知：把窗口提到前面。在 SuperHive 客户端里由客户端来做，最小化了也恢复出来
 * （页面里的 window.focus() 在 Windows 上恢复不了最小化的窗口）；浏览器里就是 window.focus()
 */
export function bringWindowForward(): void {
  window.focus();
  const showWindow = desktopBridge()?.showWindow;
  if (typeof showWindow === "function") showWindow();
}

/**
 * onClick：点了通知要做的事（切到那个房间、跳到那一条）；点了总会先把窗口提到前面（bringWindowForward）。
 * 没给 onClick 就只是收掉。返回有没有真的弹出来（没授权、浏览器不让时是 false）
 */
export function showBrowserNotification(
  title: string,
  body: string,
  onClick?: () => void,
): boolean {
  if (!("Notification" in window) || Notification.permission !== "granted") return false;
  try {
    const notification = new Notification(title, { body, tag: "superhive" });
    if (onClick)
      notification.onclick = () => {
        bringWindowForward();
        onClick();
      };
    return true;
  } catch {
    // Notification support can be restricted by browser or embedding context.
    return false;
  }
}

// AudioContext 是稀缺资源（Chrome 有并发上限），全局复用一个而不是每次提示音都新建
export let sharedToneContext: AudioContext | undefined;

export function playNotificationTone(): void {
  const AudioContextConstructor =
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).AudioContext ??
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextConstructor) return;
  try {
    sharedToneContext ??= new AudioContextConstructor();
    const context = sharedToneContext;
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 620;
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.08, context.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.16);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.17);
    oscillator.addEventListener("ended", () => {
      oscillator.disconnect();
      gain.disconnect();
    });
  } catch {
    // Audio playback can be blocked until the page receives a user gesture.
  }
}
