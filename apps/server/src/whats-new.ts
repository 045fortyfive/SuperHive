import { compareVersionStrings, type OnboardingState } from "@superhive/protocol";
import type { HiveDatabase } from "./database.js";

/** 记在 meta 表（setting:whats-new）里：房主看过（点 × 或展开过）的版本；第一次用时记下当时的版本 */
const SETTING_KEY = "whats-new";

/**
 * 更新后右下角「已更新到 x · 看看更新了什么」那张卡片，房主这边要不要出。按 Hive 记、不按浏览器
 * （同首次引导，见 onboarding.ts），换设备、换浏览器不重复出：
 * - 第一次用（首次引导还没做完）：启动时记下现在的版本，不出；以后版本变新了才出
 * - 没记过、但这个 Hive 已经在用：老用户从还没有这张卡片的版本升级上来，出这一版
 * - 版本比记下的新：出；一样，或者更旧（降级）：不出
 * - 房主在任意一台设备上点 × 或展开看过：记下这一版，之后都不出，直到再更新
 * 访客不看这里：访客那边按设备记（网页的 whats-new.tsx）。
 */
export class WhatsNew {
  constructor(
    private readonly deps: {
      database: HiveDatabase;
      /** 这个 Hive 现在的版本（superhive 包的版本）；拿不到时不出卡片 */
      version: string | undefined;
      onboarding: () => OnboardingState;
    },
  ) {
    // 启动时就记：等首次引导做完再看，就分不清是第一次用还是老用户升级了
    if (!deps.version || this.seen() !== undefined) return;
    if (deps.onboarding() === "pending") deps.database.setSetting(SETTING_KEY, deps.version);
  }

  private seen(): string | undefined {
    return this.deps.database.getSetting(SETTING_KEY);
  }

  /** 房主还没看过的这一版（就是这个 Hive 现在的版本）；不用出时是 undefined */
  pending(): string | undefined {
    const { version } = this.deps;
    if (!version) return undefined;
    const seen = this.seen();
    if (seen === undefined) return this.deps.onboarding() === "done" ? version : undefined;
    return (compareVersionStrings(version, seen) ?? 0) > 0 ? version : undefined;
  }

  /** 房主看过了这一版。只认这个 Hive 现在的版本；记下的比它新（降级了）时不往回改 */
  markSeen(version: string): boolean {
    if (!this.deps.version || version !== this.deps.version) return false;
    const seen = this.seen();
    if (seen !== undefined && (compareVersionStrings(seen, version) ?? 0) > 0) return true;
    this.deps.database.setSetting(SETTING_KEY, version);
    return true;
  }
}
