/**
 * 桌面端自己更新了没有：更新后右下角「已更新到 x · 看看更新了什么」卡片的客户端那一半
 * （Hive 那一半在 apps/server/src/whats-new.ts；两边同时更新时网页只出一张，看过时两边都记）。
 * 记在 userData/whats-new.json：{ "seen": 看过的版本 }。
 *
 * - 没记过：之前用过这个客户端（userData 里有窗口位置、更新检查的记录）就是老用户从还没有这张卡片的版本升级上来，
 *   出这一版；都没有是第一次装，记下现在的版本，不出
 * - 版本比记下的新：出；一样，或者更旧（降级）：不出
 * - 网页说看过了（点 × 或展开）：记下这一版，直到再更新
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { compareVersions, isValidVersion } from "./update-check.js";

export type WhatsNewStore = {
  /** 还没看过的这一版（就是客户端现在的版本）；不用出时是 undefined */
  pending(): string | undefined;
  /** 网页说看过了；只认客户端现在的版本 */
  markSeen(version: unknown): boolean;
};

function readSeen(file: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { seen?: unknown };
    return typeof value.seen === "string" ? value.seen : undefined;
  } catch {
    return undefined;
  }
}

function writeSeen(file: string, version: string): void {
  try {
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ seen: version })}\n`);
    renameSync(temporary, file);
  } catch {
    // 写不进去就算了：大不了下次再出一次
  }
}

export function createWhatsNew(options: {
  file: string;
  /** 客户端现在的版本（app.getVersion()） */
  version: string;
  /** 之前用过这个客户端：这些文件有一个在，就不是第一次装 */
  usedBefore: readonly string[];
}): WhatsNewStore {
  const { file, version } = options;
  const valid = isValidVersion(version);
  // 启动时就记：第一次装的这一版不出
  if (valid && !existsSync(file) && !options.usedBefore.some((path) => existsSync(path)))
    writeSeen(file, version);
  return {
    pending() {
      if (!valid) return undefined;
      const seen = readSeen(file);
      if (seen === undefined) return version;
      return isValidVersion(seen) && compareVersions(version, seen) > 0 ? version : undefined;
    },
    markSeen(value) {
      if (!valid || value !== version) return false;
      const seen = readSeen(file);
      // 降级后看了旧版本的卡片，不把记下的新版本往回改
      if (seen && isValidVersion(seen) && compareVersions(seen, version) > 0) return true;
      writeSeen(file, version);
      return true;
    },
  };
}
