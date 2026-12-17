import { tourIdSchema, type TourId } from "@superhive/protocol";
import type { HiveDatabase } from "./database.js";

/** 记在 meta 表（setting:tours-seen）里：房主看过的界面导览编号，JSON 数组 */
const SETTING_KEY = "tours-seen";

/**
 * 界面导览（把界面上的区域圈亮、挨个带着看）房主看没看过：按 Hive 记、不按浏览器（同首次引导，见 onboarding.ts）。
 * 房主在任意一台设备上看完或跳过一段（PUT /api/tours），之后换设备、换浏览器登录都不再自动出；
 * 状态栏里的「导览」随时能重看，不受这里影响。访客不看这里：访客那边按设备记（网页的 tour.ts）。
 * 和首次引导不同，老用户升级上来也要看一次主界面导览（界面导览是新加的），所以没有「已经在用就算看过」这一条
 */
export class Tours {
  constructor(private readonly database: HiveDatabase) {}

  /** 看过的导览编号；库里的值坏了当作都没看过 */
  seen(): TourId[] {
    const raw = this.database.getSetting(SETTING_KEY);
    if (!raw) return [];
    try {
      const value: unknown = JSON.parse(raw);
      if (!Array.isArray(value)) return [];
      return value.filter((item): item is TourId => tourIdSchema.safeParse(item).success);
    } catch {
      return [];
    }
  }

  /** 房主看完或跳过了这一段：记下来，重复记没关系 */
  markSeen(tour: TourId): TourId[] {
    const seen = this.seen();
    if (seen.includes(tour)) return seen;
    const next = [...seen, tour];
    this.database.setSetting(SETTING_KEY, JSON.stringify(next));
    return next;
  }
}
