import { createContext, useContext, useState, type ReactNode } from "react";
import type { ChatMessage } from "@superhive/protocol";
import { t } from "./i18n";
import { Button } from "./button";
import { Tooltip } from "./tooltip";

/**
 * 别人的房间用本机界面画时，对方发来的内容怎么画（docs/research/remote-rooms-native-ui.md「对方发来的内容都不可信」）：
 * - 原始 HTML 本来就不渲染（没开 rehype-raw）；链接在新标签页打开、带 noopener；
 * - 外链图片不自动加载：显示「外链图片 · 点一下加载」，点了才加载（自动加载等于把你的 IP、看的时间告诉贴图的人）；
 * - 提交号、分支名不变成链接：指的是对方的仓库（RoomWorkspace 不给 WorkspaceRefsContext）；
 * - 不认识的消息种类：一行「这条消息要新版 SuperHive 才能看」。
 * RoomWorkspace 按来源在外面包一层 RemoteContentProvider，message-markdown、message-list 读它
 */
export type RemoteContent = {
  /** 「在对方页面打开」：不认识的消息下面放这个按钮 */
  openOnPeer?: () => void;
};

const RemoteContentContext = createContext<RemoteContent | undefined>(undefined);

export function RemoteContentProvider({
  value,
  children,
}: {
  value: RemoteContent | undefined;
  children: ReactNode;
}) {
  return <RemoteContentContext.Provider value={value}>{children}</RemoteContentContext.Provider>;
}

/** 正在画别人的房间：不是的话为空 */
export function useRemoteContent(): RemoteContent | undefined {
  return useContext(RemoteContentContext);
}

/** 这一版认识的消息种类；对方更新、多出来的种类不按普通消息画 */
const KNOWN_KINDS: ReadonlySet<string> = new Set([
  "topic",
  "delegation",
  "receipt",
  "question",
  "schedule",
  "progress",
  "notice",
  "mail",
]);

export function isUnknownMessageKind(message: Pick<ChatMessage, "kind">): boolean {
  const kind = (message as { kind?: unknown }).kind;
  return kind !== undefined && kind !== null && !KNOWN_KINDS.has(String(kind));
}

/** 不认识的消息：只说要新版才能看，不画正文 */
export function UnknownMessageNote({ messageId }: { messageId: string }) {
  const remote = useRemoteContent();
  return (
    <div className="room-notice unknown-message" role="note" data-message-id={messageId}>
      <span>{t("这条消息要新版 SuperHive 才能看")}</span>
      {remote?.openOnPeer && (
        <Button size="sm" variant="link" onClick={remote.openOnPeer}>
          {t("在对方页面打开")}
        </Button>
      )}
    </div>
  );
}

/** 外链图片：先显示占位，点了才加载；只认 http(s)，别的（data:、javascript: 等）一律只显示替代文字 */
export function ExternalImage({ src, alt }: { src: string | undefined; alt: string | undefined }) {
  const [loaded, setLoaded] = useState(false);
  const safe = typeof src === "string" && /^https?:\/\//i.test(src) ? src : undefined;
  if (loaded && safe)
    return <img src={safe} alt={alt ?? ""} loading="lazy" referrerPolicy="no-referrer" />;
  const label = t("外链图片 · 点一下加载");
  if (!safe) return <span className="md-inert-image">{alt ? `[${alt}]` : t("[图片]")}</span>;
  return (
    <Tooltip content={safe}>
      <Button
        size="sm"
        variant="ghost"
        className="external-image-placeholder"
        aria-label={alt ? `${label}：${alt}` : label}
        onClick={(event) => {
          event.stopPropagation();
          setLoaded(true);
        }}
      >
        {label}
        {alt ? <span className="external-image-alt">{alt}</span> : null}
      </Button>
    </Tooltip>
  );
}
