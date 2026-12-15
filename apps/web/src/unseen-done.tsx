import type { HTMLAttributes, MouseEvent as ReactMouseEvent, Ref } from "react";
import type { Invocation } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { t } from "./i18n";

/**
 * 侧栏房间行、折叠的分组标题上的绿色 ✓：这个房间里有任务做完了，你还没看它的结果。
 * 点 ✓ 跳到最早那条回复，短时间内再点跳下一条；回复在屏幕上停够时间就算看过（见 seen-on-screen.ts），
 * 右键「标为已看」一次清掉。和转圈（进行中）、橙色数字（需要处理）分开画：绿底白勾，后面跟条数
 */

/** 悬停说明的第一行：谁做完了几个。agents 是每条做完的任务的 Agent 名，最早做完的在前，可以重复 */
export function unseenDoneTitle(agents: readonly string[]): string {
  const names = [...new Set(agents)];
  const count = agents.length;
  if (count === 1) return t("{0} 做完了一个任务，你还没看结果", { 0: names[0] ?? "" });
  if (names.length <= 3)
    return t("{0} 做完了 {1} 个任务，你还没看结果", { 0: names.join(t("、")), 1: count });
  return t("{0} 等 {1} 个 Agent 做完了 {2} 个任务，你还没看结果", {
    0: names.slice(0, 2).join(t("、")),
    1: names.length,
    2: count,
  });
}

/** 悬停说明的第二行：点了会怎样、它什么时候消失 */
export function unseenDoneHint(count: number): string {
  return count > 1
    ? t("点 ✓ 从最早那条看起，再点跳下一条。回复在屏幕上停一会儿就算看过，也可以右键「标为已看」")
    : t("点 ✓ 跳到它的回复。回复在屏幕上停一会儿就算看过，也可以右键「标为已看」");
}

/**
 * 房间行、分组标题上的那个 ✓：点它的判断见 isUnseenDoneClick。
 * 其余属性（Tooltip 挂上的 ref、悬停事件、说明）照样落到这个 span 上
 */
export function UnseenDoneMark({
  count,
  label,
  ...rest
}: {
  count: number;
  label?: string;
  ref?: Ref<HTMLSpanElement>;
} & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...rest}
      className="room-task done"
      data-unseen-done=""
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <Icon name="check" size={10} />
      {count > 1 && <span className="room-task-count">{count > 99 ? "99+" : count}</span>}
    </span>
  );
}

/**
 * 点的是不是 ✓：它在房间行（分组标题）那个按钮里面，按钮里不能再套按钮，所以由外面的按钮看点在了哪。
 * 键盘回车、空格点的是按钮本身，照旧是切房间（展开分组）；✓ 的事键盘走右键菜单
 */
export function isUnseenDoneClick(event: ReactMouseEvent<HTMLElement>): boolean {
  const target = event.target;
  return target instanceof Element && Boolean(target.closest("[data-unseen-done]"));
}

/** 一条调用是什么时候做完的 */
function finishedTime(invocation: Invocation): string {
  return invocation.finishedAt ?? invocation.updatedAt;
}

/**
 * 点 ✓ 跳哪一条：几个房间里还没看的按做完的先后排；上一次跳的那条还在、又是短时间内再点，跳它后面那条，
 * 到头了回到最早的；上一次那条已经看过（不在了）就从现在最早的那条起
 */
export function nextUnseenDone(
  invocations: readonly Invocation[],
  lastId: string | undefined,
): { invocation: Invocation; index: number; total: number } | undefined {
  if (invocations.length === 0) return undefined;
  const sorted = [...invocations].sort((a, b) => finishedTime(a).localeCompare(finishedTime(b)));
  const last = lastId ? sorted.findIndex((item) => item.id === lastId) : -1;
  const index = last < 0 ? 0 : (last + 1) % sorted.length;
  return { invocation: sorted[index]!, index, total: sorted.length };
}
