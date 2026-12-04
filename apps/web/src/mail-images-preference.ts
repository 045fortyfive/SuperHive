import { useSyncExternalStore } from "react";
import { storedBoolean, storedMailRemoteImagesKey } from "./app-storage";

/**
 * 「自动显示邮件里的图片」：按浏览器记（localStorage），默认开。
 * 设置里改了，开着的阅读视图当场跟着变；别的标签页改了也一样（storage 事件）。
 * 发件人可能伪造的信不看这个开关，见 mail-reader.tsx 的 HtmlMail
 */

const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  // key 为 null 是别的标签页清空了 localStorage
  if (event.key === null || event.key === storedMailRemoteImagesKey) notify();
}

export function mailRemoteImagesEnabled(): boolean {
  return storedBoolean(storedMailRemoteImagesKey, true);
}

export function setMailRemoteImagesEnabled(enabled: boolean) {
  localStorage.setItem(storedMailRemoteImagesKey, String(enabled));
  notify();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function useMailRemoteImages(): boolean {
  return useSyncExternalStore(subscribe, mailRemoteImagesEnabled, () => true);
}
