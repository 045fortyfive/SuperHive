import {
  AGENT_CLI_MIN_VERSIONS,
  AGENT_CLI_UPGRADE_COMMANDS,
  agentCliVersionGap,
} from "./cli-min-versions.js";
import { defaultCommandRunner } from "./command-runner.js";
import {
  AgentNonRetryableError,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";

/** 有最低版本、由这里把关的运行时（Codex 自己在 CodexResponder 里看，还会提示比验证过的新） */
export type GatedCli = Exclude<keyof typeof AGENT_CLI_MIN_VERSIONS, "codex">;

export function isGatedCli(provider: string): provider is GatedCli {
  return provider !== "codex" && Object.hasOwn(AGENT_CLI_MIN_VERSIONS, provider);
}

export function cliTooOldMessage(
  provider: GatedCli,
  label: string,
  gap: { required: string; current: string },
): string {
  return `${label} 的版本是 ${gap.current}，Hive 需要 ${gap.required} 或更新。在这台电脑的终端运行 ${AGENT_CLI_UPGRADE_COMMANDS[provider]} 升级（或到设置里「Agent 运行时」点升级），下一轮就能用，不用重启这个 Agent。`;
}

/**
 * 每一轮先看一眼 CLI 版本：太旧的要到握手、跑一轮时才以看不懂的协议错误失败，这里直接在房间里说清楚
 * 怎么升级，不自动重试。不缓存「太旧」：升级后下一轮重新看，不用重启 Agent；看不到版本的不拦
 * （命令不存在等由启动时的检查、拉起 CLI 时的报错说清楚）。
 */
export class CliVersionGate implements AgentResponder {
  private version: Promise<string | undefined> | undefined;
  readonly steer?: (prompt: string) => Promise<boolean>;

  constructor(
    private readonly current: AgentResponder,
    private readonly options: {
      provider: GatedCli;
      label: string;
      command: string;
      cwd: string;
      /** 启动时已经跑过 --version 的原样输出：第一轮不用再跑一次 */
      initial?: string;
      probe?: () => Promise<string | undefined>;
    },
  ) {
    if (options.initial !== undefined) this.version = Promise.resolve(options.initial);
    // 只在里面那个能插话时才有 steer：Bridge 按有没有它决定提示「排队」还是「不支持插话」
    if (current.steer) this.steer = (prompt) => current.steer!(prompt);
  }

  private probe(): Promise<string | undefined> {
    if (this.options.probe) return this.options.probe();
    return defaultCommandRunner(this.options.command, ["--version"], {
      cwd: this.options.cwd,
    }).then(
      (result) => `${result.stdout}\n${result.stderr}`,
      () => undefined,
    );
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    this.version ??= this.probe();
    const gap = agentCliVersionGap(this.options.provider, await this.version);
    if (gap) {
      this.version = undefined;
      throw new AgentNonRetryableError(
        cliTooOldMessage(this.options.provider, this.options.label, gap),
      );
    }
    return this.current.reply(input);
  }

  async close(): Promise<void> {
    await this.current.close?.();
  }
}
