import type { ShareUrl, ShareUrlKind } from "@superhive/protocol";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { t } from "./i18n";

/**
 * 发给别人的链接用哪个地址：局域网、Tailscale、对外地址。Server 只给房主列候选（GET /api/share-urls），
 * 第一项是默认的；房主挑过别的就按浏览器记住（存种类不存地址：换了 Wi-Fi 局域网 IP 会变）。
 * 只有一个候选时界面上什么都不显示，链接和以前一样。
 */

export const storedShareAddressKey = "superhive.share-address";

export function shareUrlLabel(kind: ShareUrlKind): string {
  if (kind === "lan") return t("局域网");
  if (kind === "tailscale") return "Tailscale";
  if (kind === "tailscale-ip") return "Tailscale IP";
  if (kind === "public") return t("对外地址");
  return t("当前地址");
}

/** 选项上显示的主机名：协议、端口不写（同一种类端口都一样） */
export function shareUrlHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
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

/**
 * 地址选择：候选不止一个时才出现，打开时顺手重新取一次候选。
 * 原生下拉框：键盘、读屏、点外面关上都由浏览器管，选项多了也不撑宽弹窗。
 */
export function ShareAddressPicker({ className }: { className?: string }) {
  const { urls, selected, select, refresh } = useShareAddress();
  useEffect(() => {
    refresh();
  }, [refresh]);
  if (urls.length < 2 || !selected) return null;
  return (
    <label className={`share-address-picker${className ? ` ${className}` : ""}`}>
      <span>{t("地址")}</span>
      <select
        value={selected.kind}
        onChange={(event) => select(event.target.value as ShareUrlKind)}
      >
        {urls.map((item) => (
          <option key={item.kind} value={item.kind}>
            {`${shareUrlLabel(item.kind)} · ${shareUrlHost(item.url)}`}
          </option>
        ))}
      </select>
    </label>
  );
}

/** 接入命令里的 --server 换成挑的地址 */
export function withServerUrl(command: string, from: string | undefined, to: string | undefined) {
  if (!from || !to || from === to) return command;
  return command.replace(`--server ${from}`, `--server ${to}`);
}
