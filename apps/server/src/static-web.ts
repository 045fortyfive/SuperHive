import type { FastifyReply } from "fastify";

/**
 * 网页静态文件的缓存头。relativePath 是相对网页根目录的路径，可能是发出去的 .br / .gz。
 * assets/ 下是 Vite 构建出来的文件，文件名带内容哈希，内容一变名字就变：浏览器缓存一年、期间不再来问。
 * 其它（index.html、boot-theme.js、favicon.svg）名字不变，每次用之前都要问一下有没有更新（没变回 304）
 */
export function staticCacheControl(relativePath: string): string {
  const [top] = relativePath.split(/[\\/]/);
  return top === "assets" ? "public, max-age=31536000, immutable" : "no-cache";
}

/** 在 Vary 里加一项，已有的保留（cors 设的 Origin） */
export function appendVary(reply: FastifyReply, field: string): void {
  const current = reply.getHeader("vary");
  const value = Array.isArray(current) ? current.join(", ") : String(current ?? "");
  const fields = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (fields.some((item) => item === "*" || item.toLowerCase() === field.toLowerCase())) return;
  reply.header("Vary", [...fields, field].join(", "));
}
