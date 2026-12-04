import type { McpHealth, McpSignIn, RuntimeOverview } from "@superhive/protocol";
// 对勾 / 感叹号标记的样式（.runtime-check-mark）在这里：Bee 的 MCP 设置区不经过总览页也要用
import "./styles/runtime-overview.css";

/**
 * MCP「能不能用」的共用部分：安装抽屉、「已安装」表和状态栏角标都用。
 * 只有出了问题才显示；正常的不标。
 */
/** 测出来的问题怎么叫：一个词的状态 + 一句该怎么办 */
export const MCP_PROBLEM_LABELS: Record<
  Exclude<McpHealth, { ok: true }>["problem"],
  { label: string; hint: string }
> = {
  auth: {
    label: "需要登录",
    hint: "检查密钥填得对不对、有没有过期；要在浏览器里登录的服务，先在 CLI 里登录一次。",
  },
  unreachable: { label: "连不上", hint: "检查网址和网络，用了代理的看看代理设置。" },
  failed: { label: "起不来", hint: "看看它需要的软件装好没有，再测一次。" },
};

/** 状态前的小标记：对勾 / 感叹号，不只靠颜色区分 */
export function McpHealthMark({ ok }: { ok: boolean }) {
  return (
    <svg
      className={`runtime-check-mark ${ok ? "ok" : "problem"}`}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="7" />
      {ok ? <path d="m5 8.2 2 2 4-4.4" /> : <path d="M8 4.5v4.2M8 11.2v.3" />}
    </svg>
  );
}

/**
 * 一行 MCP 现在要不要人处理：要在浏览器里登录的，以各 CLI 自己的登录状态为准（Hive 自己连上去是 401，
 * 这是预料之中的），还没登录、登不上的 CLI 算问题，omp、Copilot 这种看不到状态的不算；其余看测试结果
 */
export type McpRowProblem =
  | { kind: "health"; health: Exclude<McpHealth, { ok: true }> }
  | { kind: "signIn"; providers: McpSignIn["providers"] };

export function mcpRowProblem(row: {
  health?: McpHealth | undefined;
  signIn?: McpSignIn | undefined;
}): McpRowProblem | undefined {
  if (row.signIn) {
    const providers = row.signIn.providers.filter(
      (item) => item.state === "needed" || item.state === "failed",
    );
    return providers.length ? { kind: "signIn", providers } : undefined;
  }
  if (row.health && !row.health.ok) return { kind: "health", health: row.health };
  return undefined;
}

/** 有问题的 MCP（测过、配置没变、没通过，或者有 CLI 还没登录）；状态栏角标数的就是这些 */
export function mcpProblems(overview: RuntimeOverview | undefined) {
  return (overview?.mcp ?? []).filter((row) => mcpRowProblem(row) !== undefined);
}
