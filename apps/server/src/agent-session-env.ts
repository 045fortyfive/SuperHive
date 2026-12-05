/**
 * 父会话印记：拉起 Hive 的那个 Claude Code / Codex 会话留在环境变量里的身份、消息通道和运行时选择。
 * 与 packages/superhive/src/agent-session-env.ts 相同（两个包分别发布，各带一份；agent-session-env.test.ts 校验两份一致）。
 *
 * Hive Server、Bridge 和它们拉起的各家 CLI 都是独立进程，不是那个会话的子会话。在 Claude Code 的终端里
 * 跑 `pnpm dev`、`hive start`、`hive join` 时，这些变量会一路传下去：每个本机 Agent 的 claude 都以为自己是
 * 同一个外部会话的子会话（同一个 CLAUDE_CODE_SESSION_ID），还拿着它的消息 socket 和 token。
 * 所以 Server、Bridge 一启动就从自己的环境里删掉，拉起 Agent 和 CLI 的地方再删一遍（这些函数也会被不经入口的代码调用）。
 *
 * 名单照 Orca（stablyai/orca）的 src/shared/agent-launch/startup/parent-agent-session-env.ts。
 * 不在名单里的照旧继承：CLAUDE_CODE_MAX_OUTPUT_TOKENS、CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC 这类是人有意设的行为开关。
 * 这次拉起显式给的同名变量（launchEnv）不删：印记只认继承来的。
 */
export const PARENT_AGENT_SESSION_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_TOOL_CALL_ID",
  "CODEX_VERSION",
  "CODEX_CI",
  "CODEX_PERMISSION_PROFILE",
  "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
  "CODEX_PLUGIN_METRICS_OUTPUT",
  // Codex 桌面版在 Windows 上的注册核心：要它的包身份，Hive 拉起的进程都没有
  "CODEX_WINDOWS_REGISTERED_CORE",
] as const;

const STAMPS = new Set<string>(PARENT_AGENT_SESSION_ENV_KEYS);

type Env = Record<string, string | undefined>;

/** 名单里的变量名；Windows 上环境变量名不分大小写，按大写比对 */
function stampName(key: string, platform: NodeJS.Platform): string | undefined {
  const name = platform === "win32" ? key.toUpperCase() : key;
  return STAMPS.has(name) ? name : undefined;
}

/**
 * 就地删掉 env 里的父会话印记并返回它。launchEnv 是这次拉起显式给的变量（不是继承来的）：
 * 里面的印记名照样保留（Windows 上写成大写的规范名，免得和继承来的另一种大小写并存）。
 */
export function stripParentAgentSession<T extends Env>(
  env: T,
  options: { launchEnv?: Env | undefined; platform?: NodeJS.Platform } = {},
): T {
  const platform = options.platform ?? process.platform;
  for (const key of Object.keys(env)) {
    if (stampName(key, platform)) delete env[key];
  }
  for (const [key, value] of Object.entries(options.launchEnv ?? {})) {
    const name = stampName(key, platform);
    if (name && value !== undefined) (env as Env)[name] = value;
  }
  return env;
}

/**
 * 拉起独立进程用的环境：继承来的（默认 Hive 自己的环境）去掉父会话印记，再盖上这次拉起显式给的变量。
 * 不改传入的对象。
 */
export function independentProcessEnv(
  launchEnv?: Env,
  options: { base?: Env | undefined; platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
  return stripParentAgentSession(
    { ...(options.base ?? process.env), ...launchEnv },
    { launchEnv, ...(options.platform ? { platform: options.platform } : {}) },
  ) as NodeJS.ProcessEnv;
}
