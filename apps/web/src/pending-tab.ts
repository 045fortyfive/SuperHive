/**
 * 浏览器里点了要在新标签页打开、地址却要等一会儿才知道（本机 Hive 去别人的服务器上换邀请、要交接码）：
 * 先在点击的同一刻开一个空白标签页（等拿到地址再开会被拦成弹窗），拿到地址再让它跳过去。
 * 新标签页拿不到这一页（opener 清掉），用不上就关掉。
 */
import { t } from "./i18n";

export type PendingTab = {
  /** 跳到这个地址；开不出空白页时（被拦了）再直接开一次新标签页 */
  navigate(url: string): void;
  /** 用不上了：还没跳走就关掉 */
  close(): void;
};

export function openPendingTab(): PendingTab {
  let tab: Window | null = null;
  try {
    tab = window.open("", "_blank");
  } catch {
    tab = null;
  }
  if (tab) {
    try {
      tab.opener = null;
      tab.document.title = t("正在打开房间…");
      tab.document.body.textContent = t("正在打开房间…");
    } catch {
      // 写不进去只是空白页上没字
    }
  }
  let done = false;
  return {
    navigate(url) {
      if (done) return;
      done = true;
      if (tab && !tab.closed) {
        try {
          tab.location.replace(url);
          return;
        } catch {
          tab.close();
        }
      }
      window.open(url, "_blank", "noopener,noreferrer");
    },
    close() {
      if (done) return;
      done = true;
      if (tab && !tab.closed) tab.close();
    },
  };
}
