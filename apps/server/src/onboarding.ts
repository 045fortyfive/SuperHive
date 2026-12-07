import type { OnboardingState } from "@superhive/protocol";
import type { HiveDatabase } from "./database.js";

/** 记在 meta 表（setting:onboarding）里的值：房主关掉引导后是 done */
const SETTING_KEY = "onboarding";

/**
 * 首次使用引导要不要出现：按 Hive 记，不按浏览器。
 * 网页只看本浏览器有没有存过昵称，换设备、换浏览器、清一次站点数据都会被当成新用户再引导一遍；
 * 这里按整个 Hive 判断，三种情况按先后：
 * 1. 房主在任意一台设备点过「开始使用」或「跳过」（PUT /api/onboarding）：记一笔，之后所有设备都不弹
 * 2. 没记过、但这个 Hive 已经在用——任一房间里有 Agent，或配过飞书 / 微信连接（没删的，暂停的也算）——也算做过，老用户升级上来不用再跳一次
 * 3. 都没有才是第一次用，交给网页按浏览器决定（网页首屏同步看本机记没记过，不等这个接口）
 */
export class Onboarding {
  constructor(
    private readonly deps: {
      database: HiveDatabase;
      /** 有没有没删的飞书 / 微信连接（暂停、授权失效的也算；连接不属于某个房间） */
      hasImConnections: () => boolean;
    },
  ) {}

  state(): OnboardingState {
    if (this.deps.database.getSetting(SETTING_KEY) === "done") return "done";
    return this.deps.database.hasAgents() || this.deps.hasImConnections() ? "done" : "pending";
  }

  /** 房主点「开始使用」或「跳过」：记下来，重复点没关系 */
  finish(): OnboardingState {
    this.deps.database.setSetting(SETTING_KEY, "done");
    return "done";
  }
}
