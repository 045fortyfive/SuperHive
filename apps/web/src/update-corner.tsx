/**
 * 右下角「更新」位置：和任务提醒共用右下角一列（在它下面），检查更新的轻提示和下载 / 安装进度卡片
 * 都摆在这里，同一时间只摆一样。桌面端的更新弹窗、进度卡片也在这里挂一份。
 */
import { useCallback } from "react";
import { desktopBridge, type DesktopUpdatesApi } from "./desktop-bridge";
import { DesktopUpdateLayer } from "./desktop-update";
import { UpdateNoticeCard } from "./update-card";
import { setUpdateCornerSlot, useUpdateCenter } from "./update-center";
import { WhatsNewCard, type WhatsNewOptions } from "./whats-new";

export function UpdateCorner({
  desktopApi,
  platform,
  openProxySettings,
  whatsNew,
}: {
  /** 单测里注入；默认用桌面端 preload 暴露的 */
  desktopApi?: DesktopUpdatesApi;
  platform?: string;
  /** 桌面端更新因为网络、代理失败时，卡片里的「网络代理设置」（只给本机房主） */
  openProxySettings?: () => void;
  /** 更新后的「已更新到 x」卡片要的（见 whats-new.tsx）；不给就不出 */
  whatsNew?: Omit<WhatsNewOptions, "desktopApi">;
}) {
  const { notice } = useUpdateCenter();
  const slot = useCallback((node: HTMLDivElement | null) => setUpdateCornerSlot(node), []);
  return (
    <div className="update-corner">
      {notice && <UpdateNoticeCard notice={notice} />}
      {/* 「已更新到 x」：有提示时先让位（一直挂着，展开的状态不丢）；有进度卡片时也让位（见 update-corner.css） */}
      {whatsNew && (
        <WhatsNewCard
          {...whatsNew}
          desktopApi={desktopApi ?? desktopBridge()?.updates}
          hidden={Boolean(notice)}
        />
      )}
      {/* 进度卡片 portal 进这里（网页版的在状态栏里算出来，桌面端的在下面的 DesktopUpdateLayer） */}
      <div className="update-corner-slot" ref={slot} />
      <DesktopUpdateLayer
        api={desktopApi}
        platform={platform}
        openProxySettings={openProxySettings}
      />
    </div>
  );
}
