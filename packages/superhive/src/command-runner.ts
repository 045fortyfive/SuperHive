import { execFile } from "node:child_process";
import { AgentCancelledError } from "./responder.js";
import { assertWindowsCommandLine, commandFor } from "./windows-command.js";
import { independentProcessEnv } from "./agent-session-env.js";

export type CommandResult = { stdout: string; stderr: string };
export type CommandRunner = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    /** 非交互子命令和同一运行时使用一致的启动配置。 */
    env?: Record<string, string>;
    input?: string;
    signal?: AbortSignal;
    onStdout?: (chunk: string) => void;
    /**
     * 写完 input 后不关闭标准输入，把它交给调用方：可以中途再写（引导），由调用方决定何时 end()。
     * 只有流式 runner 支持；不支持的 runner 忽略它，照常写完 input 就关闭。
     */
    onStdin?: (stdin: { write: (text: string) => void; end: () => void }) => void;
    /**
     * 停止（signal 中止）后照样把进程退出前写出的 stdout 交给 onStdout，直到进程关闭：调用方据此核对它被结束前
     * 到底做到了哪一步。不给时中止后的输出直接丢掉。只有流式 runner 支持
     */
    readAfterAbort?: boolean;
  },
) => Promise<CommandResult>;

export const defaultCommandRunner: CommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new AgentCancelledError());
      return;
    }
    let resolved;
    try {
      resolved = commandFor(command, args);
      // Copilot / OpenClaw 把整段提示放在参数里：Windows 命令行有长度上限，超出时给出明确原因
      assertWindowsCommandLine(resolved.command, resolved.args, command);
    } catch (error) {
      reject(error);
      return;
    }
    const child = execFile(
      resolved.command,
      resolved.args,
      {
        cwd: options.cwd,
        // 不带拉起 Hive 的那个 Claude Code / Codex 会话的印记
        env: independentProcessEnv(options.env),
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          // 被"停止"按钮中断时 execFile 会以 AbortError 结束并终止子进程
          if (options.signal?.aborted) {
            reject(new AgentCancelledError());
            return;
          }
          reject(new Error(stderr.trim() || error.message, { cause: error }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin?.end(options.input);
  });
