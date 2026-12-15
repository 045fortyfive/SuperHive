/**
 * 更新后右下角的「已更新到 x · 看看更新了什么」：人更新完、重新打开以后，提醒这一版多了什么。
 * 位置和「有新版本」「已是最新版本」那些提示一样（UpdateCorner，和任务提醒共用右下角一列），不挡别的东西；
 * 有检查更新的提示、下载进度卡片时先让位（见 update-corner.css）。
 *
 * 谁更新了（同时都更新了只出一张，看过时两边都记）：
 * - 桌面客户端自己更新了：比客户端版本，主进程记（apps/desktop/src/whats-new.ts）。优先出这一张
 * - Hive 更新了（npm 版在网页里更新，或客户端把 Hive 换新）：房主看 /api/meta 的 whatsNew，记在 Hive 上，
 *   换设备、换浏览器不重复出（apps/server/src/whats-new.ts）；这台设备上也记一份，Hive 上没记成时这里不再出
 * - 访客用的是别人的 Hive：那边更新了也出一张，写「这个 Hive 更新到了 x」，没有更新按钮；按这台设备记，
 *   第一次打开时只记下当时的版本
 * 第一次用（首次引导还在）、降级都不出。点 × 或展开看过一次，这一版就不再出现。
 *
 * 展开的几条改动和更新前弹窗里的「本版改动」是同一份（Server 从 GitHub 拿、同一套解析，见 release-notes.ts），
 * 一条里中英用「 / 」隔开、按界面语言取一半。拿不到（离线、被 GitHub 限流、老 Server）时只写版本号和「看完整说明」。
 */
import { useEffect, useRef, useState } from "react";
import { compareVersionStrings, releasePageUrl, type WhatsNewResponse } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button, buttonClass, IconButton } from "./button";
import type { DesktopUpdatesApi } from "./desktop-bridge";
import { noteForLocale } from "./desktop-update";
import { getLocale, t } from "./i18n";
import { setWhatsNewShown } from "./update-center";

/** 房主这台设备上看过的版本（Hive 上记失败时兜底）；按页面来源分开，一个 Hive 一份 */
export const OWNER_SEEN_KEY = "superhive.whats-new.seen";
/** 访客这台设备上记下的版本：第一次打开时的版本，之后是看过的 */
export const GUEST_SEEN_KEY = "superhive.whats-new.guest";

export type WhatsNewSource = "client" | "hive" | "guest";
export type WhatsNewPick = { version: string; source: WhatsNewSource };

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function newer(version: string, than: string | null | undefined): boolean {
  if (!than) return true;
  return (compareVersionStrings(version, than) ?? 0) > 0;
}

/** 房主：Hive 说没看过的这一版，这台设备上也没看过才出 */
export function ownerHivePending(
  pending: string | undefined,
  storage: StorageLike,
): string | undefined {
  if (!pending) return undefined;
  return newer(pending, storage.getItem(OWNER_SEEN_KEY)) ? pending : undefined;
}

/**
 * 访客：这个 Hive 比这台设备上记下的新才出。第一次打开（没记过）只记下现在的版本，不出；
 * 降级了也不往回记
 */
export function guestHivePending(
  version: string | undefined,
  storage: StorageLike,
): string | undefined {
  if (!version) return undefined;
  const seen = storage.getItem(GUEST_SEEN_KEY);
  if (!seen) {
    storage.setItem(GUEST_SEEN_KEY, version);
    return undefined;
  }
  return newer(version, seen) ? version : undefined;
}

/** 客户端和 Hive 都更新了只出一张：客户端那张优先（人刚装的就是它） */
export function pickWhatsNew(options: {
  client: string | undefined;
  hive: string | undefined;
  guest: boolean;
}): WhatsNewPick | undefined {
  if (options.client) return { version: options.client, source: "client" };
  if (options.hive) return { version: options.hive, source: options.guest ? "guest" : "hive" };
  return undefined;
}

export type WhatsNewOptions = {
  base: string;
  /** 房主的令牌或访客的凭证；没有时不出 */
  token: string | undefined;
  /** 这个页面是谁：房主、访客；meta 还没拿到时 undefined，先不出 */
  role: "owner" | "guest" | undefined;
  /** 这个 Hive 现在的版本（/api/meta 的 version） */
  hiveVersion: string | undefined;
  /** 房主：/api/meta 的 whatsNew（Hive 更新到了这一版、还没在哪台设备上看过） */
  ownerPending: string | undefined;
  /** 首次引导还在、沙箱：不出 */
  suppressed: boolean;
  /** 单测里注入；默认用桌面端 preload 暴露的 */
  desktopApi?: DesktopUpdatesApi | undefined;
  storage?: StorageLike;
};

/** 某一版的几条改动：null=拿不到（只给「看完整说明」） */
async function fetchNotes(
  base: string,
  token: string,
  version: string,
  askVersion: boolean,
): Promise<string[] | null> {
  try {
    const query = askVersion ? `?version=${encodeURIComponent(version)}` : "";
    const response = await fetch(`${base}/api/whats-new${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const value = (await response.json()) as Partial<WhatsNewResponse>;
    if (value.version !== version || !Array.isArray(value.notes)) return null;
    const notes = value.notes.filter((note): note is string => typeof note === "string");
    return notes.length ? notes : null;
  } catch {
    return null;
  }
}

/** 要不要出、出哪一张、展开后的几条改动，以及「看过了」 */
export function useWhatsNew(options: WhatsNewOptions) {
  const { base, token, role, hiveVersion, ownerPending, suppressed, desktopApi } = options;
  const storage = options.storage ?? localStorage;
  // 客户端那边：主进程说的、还没看过的版本（不在桌面端、老版本桌面端没有）
  const [client, setClient] = useState<string>();
  useEffect(() => {
    if (!desktopApi?.whatsNew) return;
    let alive = true;
    desktopApi
      .whatsNew()
      .then((version) => {
        if (alive && typeof version === "string") setClient(version);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [desktopApi]);
  // Hive 那边：房主听 Hive 的，访客按这台设备比（第一次打开时记下版本，要写存储，放在 effect 里）
  const [hive, setHive] = useState<string>();
  useEffect(() => {
    if (role === "owner") setHive(ownerHivePending(ownerPending, storage));
    else if (role === "guest") setHive(guestHivePending(hiveVersion, storage));
    else setHive(undefined);
    // storage 只在单测里换，不跟着它重算
  }, [role, ownerPending, hiveVersion]);
  const ready = Boolean(role && token) && !suppressed;
  // 桌面端自带的 Hive 和客户端是同一版、Hive 上已经记成看过（比如先在浏览器里看过）：内容一样，客户端这边也算看过
  const clientSeenOnHive =
    ready && role === "owner" && client !== undefined && client === hiveVersion && !ownerPending;
  useEffect(() => {
    if (clientSeenOnHive && client) void desktopApi?.seenWhatsNew?.(client).catch(() => undefined);
  }, [clientSeenOnHive, client, desktopApi]);
  const pick = ready
    ? pickWhatsNew({
        client: role === "owner" && !clientSeenOnHive ? client : undefined,
        hive,
        guest: role === "guest",
      })
    : undefined;
  const [notes, setNotes] = useState<{ version: string; notes: string[] | null }>();
  const version = pick?.version;
  // 客户端和 Hive 版本不同时问客户端那一版的（只有房主能问）
  const askVersion = pick?.source === "client" && pick.version !== hiveVersion;
  useEffect(() => {
    if (!version || !token) return;
    let alive = true;
    void fetchNotes(base, token, version, askVersion).then((value) => {
      if (alive) setNotes({ version, notes: value });
    });
    return () => {
      alive = false;
    };
  }, [base, token, version, askVersion]);
  const seen = useRef<string>(undefined);
  /** 看过了：客户端、Hive 两边都记，之后这一版不再出 */
  const markSeen = () => {
    if (!pick || seen.current === pick.version) return;
    seen.current = pick.version;
    if (client) void desktopApi?.seenWhatsNew?.(client).catch(() => undefined);
    if (role === "guest" && hiveVersion) {
      storage.setItem(GUEST_SEEN_KEY, hiveVersion);
    } else if (role === "owner" && hive && token) {
      storage.setItem(OWNER_SEEN_KEY, hive);
      void fetch(`${base}/api/whats-new`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ version: hive }),
      }).catch(() => undefined);
    }
  };
  return {
    pick,
    /** undefined=还在拿 */
    notes: pick && notes?.version === pick.version ? notes.notes : undefined,
    markSeen,
  };
}

/** 卡片标题：客户端、房主写「已更新到 x」，访客写清是这个 Hive 更新了 */
export function whatsNewTitle(pick: WhatsNewPick): string {
  return pick.source === "guest"
    ? t("这个 Hive 更新到了 {0}", { 0: pick.version })
    : t("已更新到 {0}", { 0: pick.version });
}

/** 右下角那张卡片：一行「已更新到 x · 看看更新了什么」和 ×，点开是这一版的几条改动和「看完整说明」 */
export function WhatsNewCard({
  hidden = false,
  ...options
}: WhatsNewOptions & { hidden?: boolean }) {
  const { pick, notes, markSeen } = useWhatsNew(options);
  const [expanded, setExpanded] = useState(false);
  const [closed, setClosed] = useState<string>();
  const showing = pick && closed !== pick.version ? pick : undefined;
  // 网页版更新完成的那张「已更新到 x」让给这一张（见 npm-update.tsx）；这一张关掉以后也不再冒出来
  useEffect(() => {
    setWhatsNewShown(pick?.version);
    return () => setWhatsNewShown(undefined);
  }, [pick?.version]);
  if (!showing || hidden) return null;
  const title = whatsNewTitle(showing);
  const locale = getLocale();
  const releaseLink = (
    <a
      className={buttonClass({ variant: "link", size: "sm" })}
      href={releasePageUrl(showing.version)}
      target="_blank"
      rel="noreferrer"
      // 去看了完整说明也算看过
      onClick={markSeen}
    >
      {t("看完整说明")}
      <Icon name="external" size={12} />
    </a>
  );
  const items = (notes ?? []).map((note) => noteForLocale(note, locale)).filter(Boolean);
  return (
    <section className="update-card whats-new-card" aria-label={title}>
      <div className="whats-new-head">
        <span className="whats-new-icon" aria-hidden="true">
          <Icon name="star" size={13} />
        </span>
        <span className="whats-new-line">
          <strong className="whats-new-title">{title}</strong>
          {!expanded && (
            <>
              <span className="whats-new-dot" aria-hidden="true">
                ·
              </span>
              {notes === null ? (
                releaseLink
              ) : (
                <Button
                  variant="link"
                  size="sm"
                  aria-expanded={false}
                  onClick={() => {
                    setExpanded(true);
                    markSeen();
                  }}
                >
                  {t("看看更新了什么")}
                </Button>
              )}
            </>
          )}
        </span>
        <IconButton
          size="sm"
          label={t("关闭")}
          onClick={() => {
            markSeen();
            setClosed(showing.version);
            setExpanded(false);
          }}
        >
          <Icon name="close" size={14} />
        </IconButton>
      </div>
      {expanded && (
        <div className="whats-new-body">
          {notes === undefined ? (
            <p className="update-card-text">{t("正在读取这一版的改动…")}</p>
          ) : (
            items.length > 0 && (
              <ul className="whats-new-notes">
                {items.map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            )
          )}
          <div className="update-card-actions">{releaseLink}</div>
        </div>
      )}
    </section>
  );
}
