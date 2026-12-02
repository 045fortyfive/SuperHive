import { readFileSync, writeFileSync } from "node:fs";

/**
 * 「允许局域网设备访问」：桌面端内置 Server 默认听 0.0.0.0（主打协同，手机、别的电脑能直接连进来），
 * 用户可以在设置里关掉，关掉后只听 127.0.0.1。没存过选择时按开启处理。
 * 开着时 Windows 防火墙按 exe 路径问要不要放行（exe 在 app-<版本> 目录里，每升一版会再问一次），
 * 设备页会只读检查一下，被拦或还没放行时提示去哪里放行。
 */

export const LOOPBACK_HOST = "127.0.0.1";
export const LAN_HOST = "0.0.0.0";

export function hostFor(enabled: boolean): string {
  return enabled ? LAN_HOST : LOOPBACK_HOST;
}

/** 存下来的选择；没存过（升级前的版本、新装）是 undefined，调用方按开启处理 */
export function loadLanSetting(file: string): boolean | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { enabled?: unknown };
    return typeof value.enabled === "boolean" ? value.enabled : undefined;
  } catch {
    return undefined;
  }
}

export function saveLanSetting(file: string, enabled: boolean): void {
  try {
    writeFileSync(file, `${JSON.stringify({ enabled })}\n`);
  } catch {
    /* 存不下来：这次照常切换，下次启动按没存过处理 */
  }
}

/**
 * 启动时用哪个：存过的（开或关）按存的来；没存过（新装、从老版本升上来）一律开启并存下来，
 * 和老版本一直听 0.0.0.0 一致，不用先只听本机再查一遍、白白多重启一次。
 */
export function resolveLanSetting(file: string): boolean {
  const saved = loadLanSetting(file);
  if (saved !== undefined) return saved;
  saveLanSetting(file, true);
  return true;
}

/**
 * 「对外访问地址」：同 hive start --public-url。经 Tailscale Serve（https://<机器>.<tailnet>.ts.net）、
 * Cloudflare Tunnel 等反代访问时，邀请链接、接入命令、登录二维码用它。
 * 只收 http(s) 的协议加主机（可带端口）：路径、查询串、账号密码都不要（链接是在后面拼 /#房间、/mcp 的）。
 * 空的表示不设。返回 undefined 是格式不对。
 */
export function normalizePublicUrl(input: string): { url: string | undefined } | undefined {
  const value = input.trim();
  if (!value) return { url: undefined };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (!parsed.hostname || parsed.username || parsed.password) return undefined;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
  return { url: parsed.origin };
}

/** 存下来的对外访问地址；没存过、存的不对都是 undefined */
export function loadPublicUrlSetting(file: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown };
    return typeof value.url === "string" ? normalizePublicUrl(value.url)?.url : undefined;
  } catch {
    return undefined;
  }
}

export function savePublicUrlSetting(file: string, url: string | undefined): void {
  try {
    writeFileSync(file, `${JSON.stringify(url ? { url } : {})}\n`);
  } catch {
    /* 存不下来：这次照常生效，下次启动按没设过处理 */
  }
}

/** 给网页看的状态 */
export type LanAccessState = {
  enabled: boolean;
  /** 连的是别人起的 Server（hive start）时不由桌面端管，开关不显示 */
  managed: boolean;
  /** 正在换监听地址重启 Server */
  restarting: boolean;
  /** 设置里填的对外访问地址；没填时没有这一项 */
  publicUrl?: string;
};

/**
 * Windows 防火墙对这个 exe 的入站规则。只读检查，不加规则（按用户安装的没有管理员权限，
 * 也不该替用户改防火墙）。
 * - ok：当前网络类型上有启用的允许规则，也没有拦截
 * - blocked：有启用的拦截规则（拦截优先于允许）
 * - missing：没有允许规则，第一次有设备连进来时 Windows 会弹窗
 * - unknown：查不了（PowerShell 出错、被策略禁用）
 */
export type FirewallStatus = {
  status: "ok" | "blocked" | "missing" | "unknown";
  program: string;
};

/** PowerShell 里 NetFirewallRule 的枚举值（ConvertTo-Json 输出数字，不随系统语言变） */
const ACTION_ALLOW = 2;
const ACTION_BLOCK = 4;
const PROFILE_ANY = 0;
/** NetConnectionProfile.NetworkCategory：0 公用、1 专用、2 域 → 防火墙配置文件位 */
const CATEGORY_TO_PROFILE: Record<number, number> = { 0: 4, 1: 2, 2: 1 };

type RawRule = { Action?: unknown; Enabled?: unknown; Profile?: unknown };
type RawResult = { rules?: unknown; categories?: unknown };

/**
 * 查规则的 PowerShell 脚本：程序路径经环境变量传入，不拼进命令行（路径里有引号、空格也没事）。
 * 只取入站（Direction=1），输出 JSON：{ rules: [{Action,Enabled,Profile}], categories: [0|1|2] }。
 */
export const FIREWALL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  "$p=$env:SUPERHIVE_FIREWALL_PROGRAM",
  "$rules=@(Get-NetFirewallApplicationFilter -PolicyStore ActiveStore | Where-Object { $_.Program -ieq $p } | Get-NetFirewallRule | Where-Object { $_.Direction -eq 1 } | ForEach-Object { @{ Action=[int]$_.Action; Enabled=[int]$_.Enabled; Profile=[int]$_.Profile } })",
  "$cats=@(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.NetworkCategory })",
  "ConvertTo-Json -Compress -Depth 3 @{ rules=$rules; categories=$cats }",
].join("; ");

function profileCovers(ruleProfile: number, profile: number): boolean {
  return ruleProfile === PROFILE_ANY || (ruleProfile & profile) !== 0;
}

/** 解析脚本输出。Enabled 在 PowerShell 里是 1=True、2=False */
export function parseFirewallResult(output: string, program: string): FirewallStatus {
  let parsed: RawResult;
  try {
    // 只认 JSON 那一行：PowerShell 偶尔会在前后打出别的东西（模块首次加载的进度）
    const line = output
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item.startsWith("{"))
      .pop();
    parsed = JSON.parse(line ?? "") as RawResult;
  } catch {
    return { status: "unknown", program };
  }
  const asArray = (value: unknown): unknown[] =>
    Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const rules = asArray(parsed.rules)
    .map((rule) => rule as RawRule)
    .filter((rule) => Number(rule.Enabled) === 1)
    .map((rule) => ({ action: Number(rule.Action), profile: Number(rule.Profile) || 0 }));
  const categories = asArray(parsed.categories)
    .map((value) => CATEGORY_TO_PROFILE[Number(value)])
    .filter((value): value is number => value !== undefined);
  // 没连网络（拿不到当前网络类型）时按三种都算
  const profiles = categories.length ? [...new Set(categories)] : [1, 2, 4];
  const covered = (action: number, profile: number) =>
    rules.some((rule) => rule.action === action && profileCovers(rule.profile, profile));
  if (profiles.some((profile) => covered(ACTION_BLOCK, profile)))
    return { status: "blocked", program };
  if (profiles.every((profile) => covered(ACTION_ALLOW, profile))) return { status: "ok", program };
  return { status: "missing", program };
}

export type RunPowerShell = (script: string, env: Record<string, string>) => Promise<string>;

/** 只在 Windows 上查；其它平台返回 null（Mac 的「接受传入连接」没有能只读查询的接口） */
export async function checkFirewall(options: {
  platform: NodeJS.Platform;
  program: string;
  run: RunPowerShell;
}): Promise<FirewallStatus | null> {
  if (options.platform !== "win32") return null;
  try {
    const output = await options.run(FIREWALL_SCRIPT, {
      SUPERHIVE_FIREWALL_PROGRAM: options.program,
    });
    return parseFirewallResult(output, options.program);
  } catch {
    return { status: "unknown", program: options.program };
  }
}
