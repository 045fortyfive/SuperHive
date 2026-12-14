import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * remote-join-core.ts 有两份：桌面端主进程用的（apps/desktop/src）和本机 Hive 替网页版用的（这里）。
 * 两边查邀请、换邀请的规矩要一模一样，所以逐字核对：改一边忘了改另一边，这条就挂。
 */
describe("remote-join-core 的两份副本", () => {
  it("逐字相同", () => {
    const here = readFileSync(path.join(import.meta.dirname, "remote-join-core.ts"), "utf8");
    const desktop = readFileSync(
      path.join(import.meta.dirname, "../../desktop/src/remote-join-core.ts"),
      "utf8",
    );
    expect(here).toBe(desktop);
  });

  it("不 import 任何东西：两边的依赖不一样，副本里只能用自己写的", () => {
    const here = readFileSync(path.join(import.meta.dirname, "remote-join-core.ts"), "utf8");
    expect(here).not.toMatch(/^\s*import\s/m);
    expect(here).not.toMatch(/^\s*export\s+(\*|\{[^}]*\})\s+from\s/m);
  });
});
