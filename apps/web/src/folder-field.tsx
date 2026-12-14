import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalDirectoryListing } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { desktopBridge } from "./desktop-bridge";
import { t } from "./i18n";
import { Input } from "./input";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";

/**
 * 选工作区、工作目录：小白也要一眼看懂（mac-book #774）。
 * - 字段是一张文件夹卡片：大字文件夹名，小字完整路径，旁边「选择文件夹…」/「更换…」；手输路径收在「手动输入路径」里。
 * - 在桌面端、页面是本机 Hive 时，点「选择文件夹…」弹系统自己的选文件夹窗口（访达 / 资源管理器）；
 * - 浏览器里（局域网、远程管理）浏览器拿不到真实路径，由 Server 列目录，在卡片下面展开 FolderBrowser。
 */

export type LoadDirectories = (
  path?: string,
  options?: { drives?: boolean },
) => Promise<LocalDirectoryListing>;

const SEPARATORS = /[\\/]+/;

/** Windows 风格的路径：C:\…、D:/…、\\server\share\… */
export function isWindowsPath(target: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(target) || target.startsWith("\\\\");
}

/** 卡片上的大字：路径最后一段。D:\Projects\my-app → my-app；C:\ → C:；/ → /；~ → 主文件夹 */
export function folderName(target: string): string {
  const trimmed = target.trim();
  if (trimmed === "~" || trimmed === "~/" || trimmed === "~\\") return t("主文件夹");
  const drive = /^([A-Za-z]:)[\\/]*$/.exec(trimmed);
  if (drive) return drive[1]!.toUpperCase();
  const parts = trimmed.split(SEPARATORS).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}

export type Crumb = { label: string; path?: string; drives?: true };

/**
 * 顶上那一行能点的路径：在主文件夹里从「主文件夹」开始；Windows 上从「此电脑 › D:」开始；其它从「/」开始。
 * 最后一段是当前所在的文件夹。
 */
export function breadcrumbs(listing: LocalDirectoryListing): Crumb[] {
  if (listing.drives) return [{ label: t("此电脑"), drives: true }];
  const target = listing.path;
  const home = listing.defaults.home;
  const windows = isWindowsPath(target);
  const separator = windows ? "\\" : "/";
  const join = (base: string, name: string) =>
    base.endsWith("\\") || base.endsWith("/") ? `${base}${name}` : `${base}${separator}${name}`;
  const walk = (start: Crumb[], base: string, rest: string): Crumb[] => {
    const crumbs = [...start];
    let current = base;
    for (const part of rest.split(SEPARATORS).filter(Boolean)) {
      current = join(current, part);
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  };
  if (home && (target === home || target.startsWith(`${home}${separator}`))) {
    return walk([{ label: t("主文件夹"), path: home }], home, target.slice(home.length));
  }
  if (windows) {
    const unc = /^(\\\\[^\\]+\\[^\\]+)\\?/.exec(target);
    if (unc) {
      return walk(
        [{ label: unc[1]!, path: `${unc[1]}\\` }],
        `${unc[1]}\\`,
        target.slice(unc[0].length),
      );
    }
    const drive = /^([A-Za-z]:)[\\/]?/.exec(target)!;
    const root = `${drive[1]!.toUpperCase()}\\`;
    return walk(
      [
        { label: t("此电脑"), drives: true },
        { label: drive[1]!.toUpperCase(), path: root },
      ],
      root,
      target.slice(drive[0].length),
    );
  }
  return walk([{ label: "/", path: "/" }], "/", target);
}

/**
 * 页面里的选文件夹（浏览器里用；桌面端有系统窗口时不用它）。
 * 顶上是快捷位置（主文件夹、桌面、文档、下载，Windows 上还有「此电脑」）和能点的路径；
 * 点文件夹进去，主按钮写明会用哪个文件夹。盘的根目录、文件系统根目录当不了工作目录。
 */
export function FolderBrowser({
  load,
  value,
  onPick,
  onClose,
}: {
  load: LoadDirectories;
  value: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [listing, setListing] = useState<LocalDirectoryListing>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  // 只认最后一次点的：「此电脑」要等各个盘查完（最多 1.5 秒），晚回来的不能盖掉后点的
  const latest = useRef(0);
  // 已经列出过文件夹没有：列出过以后，手输框里没打完的路径打不开就别跳回默认位置
  const shown = useRef(false);
  const browse = useCallback(
    (target?: string, options?: { drives?: boolean; start?: boolean; notice?: string }) => {
      const ticket = ++latest.current;
      setError(options?.notice);
      setLoading(true);
      load(target, options?.drives ? { drives: true } : undefined).then(
        (next) => {
          if (ticket !== latest.current) return;
          shown.current = true;
          setListing(next);
          setLoading(false);
        },
        (cause: unknown) => {
          if (ticket !== latest.current) return;
          if (options?.start && target) {
            // 手输框里还没打完的路径：留在现在列着的地方，不跳也不报错
            if (shown.current) {
              setLoading(false);
              return;
            }
            // 一打开就失败（原来的文件夹被删了、手输了相对路径）：说一声，从默认位置开始选，不卡在空面板上
            browse(undefined, {
              notice: t("原来的文件夹「{0}」打不开了，先从默认位置开始选。", { 0: target }),
            });
            return;
          }
          setError(cause instanceof Error ? cause.message : String(cause));
          setLoading(false);
        },
      );
    },
    [load],
  );
  useEffect(() => browse(value || undefined, { start: true }), [browse, value]);

  const home = listing?.defaults.home ?? "";
  const windowsHost = isWindowsPath(home) || Boolean(listing?.drives || listing?.drivesAbove);
  const places: Array<{ key: string; label: string; path?: string; drives?: true }> = listing
    ? [
        { key: "home", label: t("主文件夹"), path: home },
        ...(listing.places?.desktop
          ? [{ key: "desktop", label: t("桌面"), path: listing.places.desktop }]
          : []),
        ...(listing.places?.documents
          ? [{ key: "documents", label: t("文档"), path: listing.places.documents }]
          : []),
        ...(listing.places?.downloads
          ? [{ key: "downloads", label: t("下载"), path: listing.places.downloads }]
          : []),
        // Windows 上从「此电脑」换盘；macOS、Linux 从「整台电脑」（/）进外接盘、/srv、/opt 这些主文件夹以外的地方
        windowsHost
          ? { key: "drives", label: t("此电脑"), drives: true as const }
          : { key: "root", label: t("整台电脑"), path: "/" },
        ...(listing.defaults.launch && listing.defaults.launch !== home
          ? [{ key: "launch", label: t("启动 Hive 的文件夹"), path: listing.defaults.launch }]
          : []),
      ]
    : [];
  const crumbs = listing ? breadcrumbs(listing) : [];
  // 盘的根目录、文件系统根目录当不了工作目录，保存时会被拒：先点进一个文件夹
  const atRoot = !!listing && !listing.drives && listing.parent === null;
  const pickable = !!listing && !listing.drives && !atRoot;
  const go = (crumb: { path?: string; drives?: true }) =>
    crumb.drives ? browse(undefined, { drives: true }) : browse(crumb.path);

  return (
    <div className="folder-browser" role="group" aria-label={t("选择文件夹")} aria-busy={loading}>
      {places.length > 0 && (
        <div className="folder-browser-places" aria-label={t("常用位置")} role="toolbar">
          {places.map((place) => {
            const current = place.drives ? !!listing?.drives : listing?.path === place.path;
            return (
              <Button
                key={place.key}
                size="sm"
                variant={current ? "secondary" : "ghost"}
                aria-pressed={current}
                onClick={() => go(place)}
              >
                {place.label}
              </Button>
            );
          })}
        </div>
      )}
      <nav className="folder-browser-crumbs" aria-label={t("当前位置")}>
        {!listing && !error && <span>{t("加载中…")}</span>}
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          return (
            <span key={`${index}:${crumb.label}`} className="folder-browser-crumb">
              {index > 0 && <span aria-hidden="true">›</span>}
              {last ? (
                <strong aria-current="location">{crumb.label}</strong>
              ) : (
                <Pressable className="folder-browser-crumb-link" onClick={() => go(crumb)}>
                  {crumb.label}
                </Pressable>
              )}
            </span>
          );
        })}
      </nav>
      {error && <p className="local-agent-error">{error}</p>}
      <ul className="folder-browser-list" aria-label={t("文件夹")}>
        {listing?.entries.map((entry) => (
          <li key={entry.path}>
            <Pressable className="folder-browser-entry" onClick={() => browse(entry.path)}>
              <Icon name="folder" size={16} />
              <span>{entry.name}</span>
            </Pressable>
          </li>
        ))}
        {listing && listing.entries.length === 0 && (
          <li className="folder-browser-empty">
            {listing.drives
              ? t("没找到能打开的盘，可以点下面的「手动输入路径」填完整路径。")
              : t("这里面没有文件夹")}
          </li>
        )}
      </ul>
      {listing?.truncated && (
        <p className="folder-browser-empty">{t("子目录过多，只列出了前 500 个。")}</p>
      )}
      {listing?.drives && (
        <p className="folder-browser-hint">{t("先点一个盘，再进到要用的文件夹。")}</p>
      )}
      {atRoot && listing && (
        <p className="folder-browser-hint">
          {isWindowsPath(listing.path)
            ? t("这是整个盘的最上面一层，不能直接用，点进一个文件夹再选。")
            : t("这是整台电脑的最上面一层，不能直接用，点进一个文件夹再选。")}
        </p>
      )}
      <div className="dialog-actions">
        <Button size="sm" onClick={onClose}>
          {t("取消")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!pickable || loading}
          onClick={() => {
            if (listing && pickable) onPick(listing.path);
          }}
        >
          {pickable && listing
            ? t("用「{0}」这个文件夹", { 0: folderName(listing.path) })
            : t("用这个文件夹")}
        </Button>
      </div>
    </div>
  );
}

/**
 * 工作区 / 工作目录字段：一张文件夹卡片。
 * optional：房间工作区可以不设，多一个「不设置」，没设时写 emptyText；
 * load 不在（没有本机管理权限）又没有系统窗口时，只能手输，输入框直接展开。
 */
export function FolderField({
  label,
  value,
  onChange,
  load,
  native = true,
  optional = false,
  emptyText,
  placeholder,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (path: string) => void;
  load?: LoadDirectories;
  /** 能不能用桌面端的系统选文件夹窗口：只有页面是本机 Hive、选的是这台电脑上的目录时才行 */
  native?: boolean;
  optional?: boolean;
  emptyText: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const system = native ? desktopBridge()?.folders : undefined;
  const canChoose = Boolean(system || load);
  const [browsing, setBrowsing] = useState(false);
  const [typing, setTyping] = useState(!canChoose);
  const [error, setError] = useState<string>();
  const trimmed = value.trim();

  const choose = async () => {
    setError(undefined);
    if (!system) {
      setBrowsing((current) => !current);
      return;
    }
    try {
      const result = await system.pick({ defaultPath: trimmed || null });
      if (!result.canceled && result.path) onChange(result.path);
    } catch (cause) {
      // 系统窗口打不开（老版本、被系统拦了）：退回页面里的选择；原始报错（Error invoking remote method…）没人看得懂
      console.warn("[folder-field] native folder dialog failed", cause);
      if (load) {
        setError(t("系统的选文件夹窗口打不开，在下面选。"));
        setBrowsing(true);
      } else {
        setError(t("系统的选文件夹窗口打不开，在下面填完整路径。"));
        setTyping(true);
      }
    }
  };

  return (
    <div className="folder-field" role="group" aria-label={label}>
      <div className={trimmed ? "folder-card" : "folder-card empty"}>
        <span className="folder-card-icon" aria-hidden="true">
          <Icon name="folder" size={20} />
        </span>
        <span className="folder-card-text">
          {trimmed ? (
            <>
              <strong>{folderName(trimmed)}</strong>
              <Tooltip content={trimmed} overflowOnly>
                <small>{trimmed}</small>
              </Tooltip>
            </>
          ) : (
            <span className="folder-card-empty">{emptyText}</span>
          )}
        </span>
        {canChoose && (
          <Button
            size="sm"
            disabled={disabled}
            aria-expanded={system ? undefined : browsing}
            onClick={() => void choose()}
          >
            {trimmed ? t("更换…") : t("选择文件夹…")}
          </Button>
        )}
        {optional && trimmed && (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onChange("")}>
            {t("不设置")}
          </Button>
        )}
      </div>
      {error && <p className="local-agent-error">{error}</p>}
      {browsing && load && (
        <FolderBrowser
          load={load}
          value={trimmed}
          onPick={(picked) => {
            onChange(picked);
            setBrowsing(false);
            setError(undefined);
          }}
          onClose={() => {
            setBrowsing(false);
            setError(undefined);
          }}
        />
      )}
      {canChoose && (
        <Button
          size="sm"
          variant="link"
          className="folder-field-type"
          aria-expanded={typing}
          disabled={disabled}
          onClick={() => setTyping((current) => !current)}
        >
          {typing ? t("收起手动输入") : t("手动输入路径")}
        </Button>
      )}
      {(typing || !canChoose) && (
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          maxLength={4096}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          aria-label={label}
        />
      )}
    </div>
  );
}
