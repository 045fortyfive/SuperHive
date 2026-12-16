import type { ShareUrl, ShareUrlKind } from "@superhive/protocol";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState } from "react";
import { DocsLink } from "./docs-link";
import { t } from "./i18n";
import { Segmented } from "./segmented";
import { Select } from "./select";

/**
 * 发给别人的链接用哪个地址：局域网、Tailscale、对外地址。Server 只给房主列候选（GET /api/share-urls），
 * 第一项是默认的；房主挑过别的就按浏览器记住（存种类不存地址：换了 Wi-Fi 局域网 IP 会变）。
 * 只有一个候选时不给选，链接和以前一样；只有局域网时邀请弹窗给一行 Tailscale 提示。
 */

export const storedShareAddressKey = "superhive.share-address";

export function shareUrlLabel(kind: ShareUrlKind): string {
  if (kind === "lan") return t("局域网");
  if (kind === "tailscale") return "Tailscale";
  if (kind === "tailscale-ip") return "Tailscale IP";
  if (kind === "public") return t("对外地址");
  return t("当前地址");
}

/** 记住的种类还在候选里就用它，否则用默认（第一项） */
export function pickShareUrl(
  urls: readonly ShareUrl[],
  stored: string | null | undefined,
): ShareUrl | undefined {
  return urls.find((item) => item.kind === stored) ?? urls[0];
}

function readStored(): string | null {
  try {
    return localStorage.getItem(storedShareAddressKey);
  } catch {
    return null;
  }
}

export type ShareAddress = {
  urls: readonly ShareUrl[];
  /** 现在用的那个；还没取到候选时是 undefined（链接照旧用 Server 公布的地址） */
  selected: ShareUrl | undefined;
  /** 挑的不是默认那个 */
  chosen: boolean;
  select(kind: ShareUrlKind): void;
  /** 重新取一次候选：打开邀请、接入、登录二维码时取，换了网络、MagicDNS 名刚拿到也跟得上 */
  refresh(): void;
};

const EMPTY: ShareAddress = {
  urls: [],
  selected: undefined,
  chosen: false,
  select: () => undefined,
  refresh: () => undefined,
};

export const ShareAddressContext = createContext<ShareAddress>(EMPTY);

export function useShareAddress(): ShareAddress {
  return useContext(ShareAddressContext);
}

/** App 里用：只有房主取候选，访客、还没确定身份时什么都不做 */
export function useShareAddressState(input: {
  base: string;
  authToken: string | undefined;
  enabled: boolean;
  fetcher?: typeof fetch;
}): ShareAddress {
  const { base, authToken, enabled } = input;
  const fetcher = input.fetcher ?? fetch;
  const [urls, setUrls] = useState<readonly ShareUrl[]>([]);
  const [stored, setStored] = useState<string | null>(readStored);
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setUrls([]);
      return;
    }
    let alive = true;
    fetcher(`${base}/api/share-urls`, {
      ...(authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {}),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as { urls?: ShareUrl[] };
        if (alive) setUrls(Array.isArray(body.urls) ? body.urls : []);
      })
      .catch(() => {
        // 老版本 Server 没有这个接口、网络抖一下：照旧用默认地址
        if (alive) setUrls([]);
      });
    return () => {
      alive = false;
    };
  }, [authToken, base, enabled, epoch, fetcher]);

  // 别的标签页改了选择也跟着变
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === storedShareAddressKey) setStored(event.newValue);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const select = useCallback((kind: ShareUrlKind) => {
    setStored(kind);
    try {
      localStorage.setItem(storedShareAddressKey, kind);
    } catch {
      /* 存不下来：这次照样生效 */
    }
  }, []);
  const refresh = useCallback(() => setEpoch((value) => value + 1), []);

  return useMemo(() => {
    const selected = pickShareUrl(urls, stored);
    return {
      urls,
      selected,
      chosen: Boolean(selected && urls[0] && selected !== urls[0]),
      select,
      refresh,
    };
  }, [refresh, select, stored, urls]);
}

/** 选项的固定顺序（由近到远），不随房主从哪个地址打开页面而变；默认选哪个仍是 Server 给的第一项 */
const KIND_ORDER: readonly ShareUrlKind[] = [
  "current",
  "lan",
  "tailscale",
  "tailscale-ip",
  "public",
];

export function orderedShareUrls(urls: readonly ShareUrl[]): ShareUrl[] {
  return [...urls].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/** 邀请弹窗：选中的地址发出去谁能打开 */
export function shareUrlAudience(kind: ShareUrlKind): string {
  if (kind === "lan") return t("对方要和这台电脑在同一网络里");
  if (kind === "tailscale") return t("对方也得装 Tailscale，并加入你的网络或接受你共享的这台电脑");
  if (kind === "tailscale-ip") return t("同样走 Tailscale，对方打不开域名时用这个");
  if (kind === "public") return t("你设的对外访问地址，能连上它的人都能打开");
  return t("和你现在打开 Hive 的地址一样");
}

/** 接入命令、登录二维码（都是房主自己的设备）：哪些设备连得上 */
export function shareUrlDeviceHint(kind: ShareUrlKind): string {
  if (kind === "lan") return t("同一网络里的设备能连上");
  if (kind === "tailscale") return t("登录了你 Tailscale 的设备能连上");
  if (kind === "tailscale-ip") return t("Tailscale 域名打不开时用这个");
  if (kind === "public") return t("经你设的对外访问地址连上");
  return t("和你现在打开 Hive 的地址一样");
}

/** 候选不止一个时才给选；打开邀请、接入、登录二维码时顺手重新取一次候选 */
function useShareAddressChoice() {
  const address = useShareAddress();
  const { refresh } = address;
  useEffect(() => {
    refresh();
  }, [refresh]);
  const options = useMemo(
    () =>
      orderedShareUrls(address.urls).map((item) => ({
        value: item.kind,
        label: shareUrlLabel(item.kind),
        description: shareUrlDeviceHint(item.kind),
      })),
    [address.urls],
  );
  return { ...address, options, visible: address.urls.length > 1 && Boolean(address.selected) };
}

/**
 * 邀请弹窗「邀请链接」那一行的「地址」：小号分段（右边，和按钮一排），一行小字写选中的地址和谁能打开
 * （选了 Tailscale 时带一个「怎么共享」，链到远程访问指南）。两样各自是那一行网格里的一格
 * （share-address-choice、share-address-hint），所以不包外层；hint=false（链接已经生成，那一格放链接）时不写小字
 */
export function ShareAddressField({ hint = true }: { hint?: boolean }) {
  const { options, selected, select, visible } = useShareAddressChoice();
  const id = useId();
  if (!visible || !selected) return null;
  const viaTailscale = selected.kind === "tailscale" || selected.kind === "tailscale-ip";
  return (
    <>
      <Segmented
        variant="compact"
        className={`share-address-choice${options.length > 3 ? " many" : ""}`}
        value={selected.kind}
        options={options}
        onChange={select}
        aria-label={t("地址")}
        {...(hint ? { "aria-describedby": `${id}-hint` } : {})}
      />
      {hint && (
        <small className="share-address-hint" id={`${id}-hint`}>
          <code>{selected.url}</code>
          <span>{shareUrlAudience(selected.kind)}</span>
          {viaTailscale && <DocsLink to="remoteAccessShare">{t("怎么共享")}</DocsLink>}
        </small>
      )}
    </>
  );
}

/** 只有局域网一个地址时（没装 Tailscale、也没设对外地址）：一行不显眼的提示，链到远程访问指南 */
export function ShareAddressTailscaleTip({ className }: { className?: string }) {
  const { urls } = useShareAddress();
  if (urls.length !== 1 || urls[0]!.kind !== "lan") return null;
  return (
    <small className={`share-address-tip${className ? ` ${className}` : ""}`}>
      {t("不在同一局域网？")}
      <DocsLink to="remoteAccess">{t("用 Tailscale")}</DocsLink>
    </small>
  );
}

/** 接入 Agent 终端标题栏右边：地方小，用自绘下拉，选项下面写哪些设备连得上（地址就在下面的命令里） */
export function ShareAddressSelect({ className }: { className?: string }) {
  const { options, selected, select, visible } = useShareAddressChoice();
  const id = useId();
  if (!visible || !selected) return null;
  return (
    <span className={`share-address-select${className ? ` ${className}` : ""}`}>
      <span id={`${id}-label`}>{t("地址")}</span>
      <Select
        value={selected.kind}
        options={options}
        onChange={select}
        size="sm"
        aria-labelledby={`${id}-label`}
        menuMinWidth={240}
      />
    </span>
  );
}

/** 设置 · 设备：「显示登录二维码」上面一行，左边标题和哪些设备连得上，右边小号分段 */
export function ShareAddressRow() {
  const { options, selected, select, visible } = useShareAddressChoice();
  const id = useId();
  if (!visible || !selected) return null;
  return (
    <div className="settings-inline-row share-address-row">
      <span>
        <strong id={`${id}-label`}>{t("二维码里的地址")}</strong>
        <small id={`${id}-hint`}>{shareUrlDeviceHint(selected.kind)}</small>
      </span>
      <Segmented
        variant="compact"
        className={`share-address-choice${options.length > 3 ? " many" : ""}`}
        value={selected.kind}
        options={options}
        onChange={select}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
      />
    </div>
  );
}

/** 接入命令里的 --server 换成挑的地址 */
export function withServerUrl(command: string, from: string | undefined, to: string | undefined) {
  if (!from || !to || from === to) return command;
  return command.replace(`--server ${from}`, `--server ${to}`);
}
