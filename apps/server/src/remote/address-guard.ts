/**
 * 连别人的 Hive 之前先查地址（docs/research/remote-rooms-native-ui.md「防止本机 Hive 被拿去访问别的地址」）：
 *
 * - 先把主机名解析成 IP，这次连接固定用这个 IP（pinnedLookup），防止解析完以后被改指到别处（DNS 重绑定）；
 * - 不连 0.0.0.0、`::`、组播、广播、链路本地（169.254.x.x、fe80::，云服务器的元数据接口就在这里）；
 * - 不连本机 Hive 自己正在听的端口（回环地址和本机网卡上的地址都算），免得自己连自己、转个没完；
 * - 局域网地址、127.0.0.1 的其他端口照常能连：别人的 Hive 大多就在局域网里，开发时也常在本机跑两台。
 *
 * 主机名解析出好几个地址时，用第一个能连的（.local 这类名字常常先给一个 fe80:: 再给局域网地址）。
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";

export type PeerAddress = { address: string; family: 4 | 6 };

/** UNRESOLVABLE：解析不出地址；BLOCKED：只解析出不让连的地址；SELF：是本机 Hive 自己 */
export type PeerAddressProblem = "UNRESOLVABLE" | "BLOCKED" | "SELF";

export class PeerAddressError extends Error {
  constructor(
    readonly problem: PeerAddressProblem,
    host: string,
  ) {
    super(`${problem}: ${host}`);
    this.name = "PeerAddressError";
  }
}

export type AddressGuardOptions = {
  /** 本机 Hive 正在听的端口 */
  selfPorts: () => readonly number[];
  /** 解析主机名（测试里换掉）；默认系统解析，要全部地址 */
  resolve?: (hostname: string) => Promise<PeerAddress[]>;
  /** 本机网卡上的地址（测试里换掉）；默认 os.networkInterfaces() */
  localAddresses?: () => readonly string[];
};

const blocked = new BlockList();
// 0.0.0.0/8：「本网络」，连 0.0.0.0 在不少系统上就是连本机
blocked.addSubnet("0.0.0.0", 8, "ipv4");
// 链路本地：云服务器的元数据接口 169.254.169.254 在这里
blocked.addSubnet("169.254.0.0", 16, "ipv4");
// 组播、广播
blocked.addSubnet("224.0.0.0", 4, "ipv4");
blocked.addAddress("255.255.255.255", "ipv4");
blocked.addAddress("::", "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");

function toFamily(address: string): 4 | 6 | undefined {
  const family = isIP(address);
  return family === 4 || family === 6 ? family : undefined;
}

/**
 * 规整成能比较的样子：去掉 IPv6 的方括号和网卡后缀（fe80::1%en0），IPv4 映射的 IPv6（::ffff:a.b.c.d、
 * ::ffff:7f00:1）换回 IPv4，免得绕过上面的名单
 */
export function normalizeAddress(raw: string): PeerAddress | undefined {
  let address = raw.trim().replace(/^\[|\]$/g, "");
  address = address.replace(/%.*$/, "").toLowerCase();
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (dotted) address = dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (hex) {
    const high = Number.parseInt(hex[1]!, 16);
    const low = Number.parseInt(hex[2]!, 16);
    address = [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  const family = toFamily(address);
  return family ? { address, family } : undefined;
}

function isBlocked(peer: PeerAddress): boolean {
  return blocked.check(peer.address, peer.family === 4 ? "ipv4" : "ipv6");
}

function isLoopback(peer: PeerAddress): boolean {
  return peer.family === 4 ? peer.address.startsWith("127.") : peer.address === "::1";
}

const defaultResolve = async (hostname: string): Promise<PeerAddress[]> =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).flatMap((entry) => {
    const family = entry.family === 4 || entry.family === 6 ? entry.family : undefined;
    return family ? [{ address: entry.address, family }] : [];
  });

const defaultLocalAddresses = (): string[] =>
  Object.values(networkInterfaces()).flatMap((items) => (items ?? []).map((item) => item.address));

function portOf(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80;
}

/** 解析对方地址并检查：返回这次连接要固定用的 IP；不让连时抛 PeerAddressError */
export async function resolvePeerAddress(
  url: URL,
  options: AddressGuardOptions,
): Promise<PeerAddress> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = normalizeAddress(host);
  let candidates: PeerAddress[];
  if (literal) candidates = [literal];
  else {
    try {
      candidates = (await (options.resolve ?? defaultResolve)(host)).flatMap((entry) => {
        const normalized = normalizeAddress(entry.address);
        return normalized ? [normalized] : [];
      });
    } catch {
      candidates = [];
    }
  }
  if (!candidates.length) throw new PeerAddressError("UNRESOLVABLE", host);
  const port = portOf(url);
  const selfPorts = options.selfPorts();
  const local = new Set(
    (options.localAddresses ?? defaultLocalAddresses)().flatMap((address) => {
      const normalized = normalizeAddress(address);
      return normalized ? [normalized.address] : [];
    }),
  );
  let problem: PeerAddressProblem = "BLOCKED";
  for (const candidate of candidates) {
    if (isBlocked(candidate)) continue;
    if ((isLoopback(candidate) || local.has(candidate.address)) && selfPorts.includes(port)) {
      problem = "SELF";
      continue;
    }
    return candidate;
  }
  throw new PeerAddressError(problem, host);
}

/** 给 http(s).request / ws 的 lookup：不再解析，一律用查过的那个 IP */
export function pinnedLookup(peer: PeerAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: peer.address, family: peer.family }]);
    else callback(null, peer.address, peer.family);
  };
}
