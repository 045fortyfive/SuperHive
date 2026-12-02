import { z } from "zod";

/**
 * 「对外访问地址」（同 HIVE_PUBLIC_URL / hive start --public-url）：经 Tailscale Funnel / Serve、
 * Cloudflare Tunnel、反向代理从别的网络访问时用的地址。邀请链接、接入命令、登录二维码、飞书卡片外链用它。
 *
 * 设置 → 设备里能填（GET / PUT /api/local/public-url，只限本机房主），存在 Server 数据目录的
 * public-url.json，存好马上生效、不用重启。两种情况网页上只读：
 * - launch：启动时带了 HIVE_PUBLIC_URL / --public-url，以启动参数为准
 * - host：桌面端起的 Server，由桌面端自己的设置管（它改完会平滑重启 Server）
 */
export const publicUrlLockSchema = z.enum(["launch", "host"]);
export type PublicUrlLock = z.infer<typeof publicUrlLockSchema>;

export const publicUrlStateSchema = z.object({
  /** 现在生效的对外地址；没设时没有这一项 */
  url: z.string().url().optional(),
  /** 网页上改不了的原因；能改时没有这一项 */
  locked: publicUrlLockSchema.optional(),
});
export type PublicUrlState = z.infer<typeof publicUrlStateSchema>;

/** 空字符串表示清掉 */
export const updatePublicUrlRequestSchema = z.object({ url: z.string().max(2048) });
export type UpdatePublicUrlRequest = z.infer<typeof updatePublicUrlRequestSchema>;

/**
 * 只收 http(s) 的协议加主机（可带端口）：路径、查询串、账号密码都不要（链接是在后面拼 /#房间、/mcp 的）。
 * 空的表示不设（url 为 undefined）；返回 undefined 是格式不对。
 * 和桌面端的校验（apps/desktop/src/lan-access.ts）一样，桌面端不依赖这个包，各留一份。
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
