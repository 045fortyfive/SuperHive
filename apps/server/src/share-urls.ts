import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import type { ShareUrl } from "@superhive/protocol";
import { lanAddresses, VIRTUAL_INTERFACE } from "./lan-address.js";

/**
 * 发给别人的链接用哪个地址：局域网、Tailscale（不在同一局域网的伙伴经它连进来）、人配置的对外地址。
 * 只给房主看（GET /api/share-urls），访客拿到的链接一律按他们自己打开页面的地址生成。
 */

type Interfaces = ReturnType<typeof networkInterfaces>;

/** 100.64.0.0/10：Tailscale 给每台设备分的 IPv4 段（也是运营商级 NAT 的保留段） */
export function isTailscaleIPv4(address: string): boolean {
  const match = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address);
  if (!match) return false;
  const second = Number(match[1]);
  return second >= 64 && second <= 127;
}

/** fd7a:115c:a1e0::/48：Tailscale 的 IPv6 段，只有它在用 */
export function isTailscaleIPv6(address: string): boolean {
  return /^fd7a:115c:a1e0:/i.test(address.replace(/^\[|\]$/g, ""));
}

/** 隧道类网卡名：macOS 上 Tailscale 是 utunN，Linux 是 tailscale0，Windows 是「Tailscale」 */
const TUNNEL_INTERFACE = /^(utun|tun|wg|tailscale)/i;

/**
 * 本机的 Tailscale 地址。100.64.0.0/10 也是运营商级 NAT 的地址段，有的网络会直接把它分给
 * 物理网卡（en0、eth0、Wi-Fi），那不是 Tailscale：只认隧道网卡上的，或同一块网卡上还有
 * Tailscale 专用 IPv6 段（fd7a:115c:a1e0::/48）的。
 */
export function tailscaleAddresses(interfaces: Interfaces = networkInterfaces()): {
  ipv4?: string;
  ipv6?: string;
} {
  for (const [name, entries] of Object.entries(interfaces)) {
    const list = (entries ?? []).filter((entry) => !entry.internal);
    const hasTailscaleV6 = list.some(
      (entry) => entry.family === "IPv6" && isTailscaleIPv6(entry.address),
    );
    if (!hasTailscaleV6 && !TUNNEL_INTERFACE.test(name)) continue;
    const ipv4 = list.find((entry) => entry.family === "IPv4" && isTailscaleIPv4(entry.address));
    const ipv6 = list.find((entry) => entry.family === "IPv6" && isTailscaleIPv6(entry.address));
    if (ipv4 || ipv6) {
      return {
        ...(ipv4 ? { ipv4: ipv4.address } : {}),
        ...(ipv6 ? { ipv6: ipv6.address } : {}),
      };
    }
  }
  return {};
}

const urlHost = (value: string) => (value.includes(":") ? `[${value}]` : value);

/**
 * 候选地址（不含「当前地址」，那个由请求决定，见 mergeShareUrls）：
 * - public：人配置的对外地址（HIVE_PUBLIC_URL、桌面端「对外访问地址」）
 * - lan：第一个不是虚拟网卡、不是 Tailscale 的局域网地址
 * - tailscale：有 MagicDNS 名时用它（别的 tailnet 共享进来的人只能用完整域名访问），否则用 Tailscale IP
 * - tailscale-ip：有 MagicDNS 名时另给一个 IP，对方没开 MagicDNS 时用
 * 只听某一个地址（没听 0.0.0.0）时局域网、Tailscale 地址未必连得上，不推算。
 */
export function shareUrlCandidates(input: {
  port: number;
  wildcard: boolean;
  interfaces?: Interfaces;
  dnsName?: string | undefined;
  configured?: string | undefined;
}): ShareUrl[] {
  const urls: ShareUrl[] = [];
  if (input.configured) urls.push({ kind: "public", url: input.configured.replace(/\/$/, "") });
  if (!input.wildcard) return urls;
  const interfaces = input.interfaces ?? networkInterfaces();
  const tailscale = tailscaleAddresses(interfaces);
  const tailscaleSet = new Set([tailscale.ipv4, tailscale.ipv6].filter(Boolean));
  const lan = lanAddresses(interfaces).find(
    (address) => !tailscaleSet.has(address) && isLanCandidate(interfaces, address),
  );
  if (lan) urls.push({ kind: "lan", url: `http://${urlHost(lan)}:${input.port}` });
  const ip = tailscale.ipv4 ?? tailscale.ipv6;
  if (ip && input.dnsName) {
    urls.push({ kind: "tailscale", url: `http://${input.dnsName}:${input.port}` });
    urls.push({ kind: "tailscale-ip", url: `http://${urlHost(ip)}:${input.port}` });
  } else if (ip) {
    urls.push({ kind: "tailscale", url: `http://${urlHost(ip)}:${input.port}` });
  }
  return urls;
}

/** 局域网候选只要物理网卡上的：VPN、虚拟机网桥、169.254 自分配地址别的设备连不上 */
function isLanCandidate(interfaces: Interfaces, address: string): boolean {
  if (address.startsWith("169.254.")) return false;
  for (const [name, entries] of Object.entries(interfaces)) {
    if ((entries ?? []).some((entry) => entry.address === address))
      return !VIRTUAL_INTERFACE.test(name);
  }
  return false;
}

/**
 * 给这个请求的候选列表：第一项是现在默认用的地址（和 /api/meta 的 httpUrl 一样，
 * 选过别的以前链接就是它），后面是其它候选，去掉重复的。
 * 默认地址不在候选里（比如房主从云服务器公网 IP 打开）时标成 current。
 */
export function mergeShareUrls(current: string, candidates: readonly ShareUrl[]): ShareUrl[] {
  const normalized = current.replace(/\/$/, "");
  const same = (url: string) => url.replace(/\/$/, "").toLowerCase() === normalized.toLowerCase();
  const match = candidates.find((candidate) => same(candidate.url));
  const first: ShareUrl = { kind: match?.kind ?? "current", url: normalized };
  const rest: ShareUrl[] = [];
  for (const candidate of candidates) {
    if (same(candidate.url) || rest.some((item) => item.url === candidate.url)) continue;
    rest.push(candidate);
  }
  return [first, ...rest];
}

/** `tailscale status --json` 里用得到的部分 */
type TailscaleStatusJson = {
  BackendState?: unknown;
  Self?: { DNSName?: unknown };
  CurrentTailnet?: { MagicDNSEnabled?: unknown } | null;
};

/**
 * 从 `tailscale status --json` 取本机的 MagicDNS 名（Self.DNSName，去掉末尾的点）。
 * 没在运行、tailnet 关了 MagicDNS、输出不对都返回 undefined。
 */
export function parseTailscaleDnsName(output: string): string | undefined {
  let status: TailscaleStatusJson;
  try {
    status = JSON.parse(output) as TailscaleStatusJson;
  } catch {
    return undefined;
  }
  if (!status || typeof status !== "object") return undefined;
  if (status.BackendState !== "Running") return undefined;
  if (status.CurrentTailnet?.MagicDNSEnabled === false) return undefined;
  const name = status.Self?.DNSName;
  if (typeof name !== "string") return undefined;
  const trimmed = name.replace(/\.$/, "").toLowerCase();
  // 只收主机名该有的字符：要拼进链接和命令里
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(trimmed) ? trimmed : undefined;
}

/**
 * 去哪找 tailscale 命令：PATH 里的优先；Mac 上 App Store / 独立版装在 .app 里，
 * Windows 装在 Program Files 里，桌面端起的 Server 的 PATH 里未必有。
 */
export function tailscaleCommands(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
): string[] {
  const fixed =
    platform === "darwin"
      ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
      : platform === "win32"
        ? [path.win32.join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe")]
        : [];
  return [platform === "win32" ? "tailscale.exe" : "tailscale", ...fixed.filter(exists)];
}

export type RunTailscale = (command: string, args: string[], timeoutMs: number) => Promise<string>;

const runTailscale: RunTailscale = (command, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });

/**
 * 本机的 MagicDNS 名，问 tailscale CLI 拿，结果缓存一段时间。
 * 只在后台问：current() 直接给缓存，过期了顺手发起一次刷新，不等它；没装 CLI、没登录、超时都静默当没有。
 */
export class TailscaleDnsName {
  private value: string | undefined;
  private fetchedAt = Number.NEGATIVE_INFINITY;
  private pending: Promise<void> | undefined;

  constructor(
    private readonly options: {
      run?: RunTailscale;
      commands?: () => string[];
      timeoutMs?: number;
      ttlMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  current(): string | undefined {
    if (this.now() - this.fetchedAt >= (this.options.ttlMs ?? 5 * 60_000)) void this.refresh();
    return this.value;
  }

  /** 问一次（已经在问就等那一次）；永不抛错 */
  refresh(): Promise<void> {
    this.pending ??= this.query().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async query(): Promise<void> {
    const run = this.options.run ?? runTailscale;
    const commands = this.options.commands?.() ?? tailscaleCommands();
    let found: string | undefined;
    for (const command of commands) {
      try {
        const output = await run(command, ["status", "--json"], this.options.timeoutMs ?? 2_000);
        found = parseTailscaleDnsName(output);
        break;
      } catch {
        // 没装、没在运行、超时：试下一个位置，都不行就当没有
      }
    }
    this.value = found;
    this.fetchedAt = this.now();
  }
}
