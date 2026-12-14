import { spawn } from "node:child_process";
import { AgentCancelledError } from "./responder.js";
import type { CommandRunner } from "./command-runner.js";
import { trackRuntimeProcess } from "./runtime-processes.js";
import { commandFor } from "./windows-command.js";
import { appendTail } from "./runtime-stderr.js";
import { independentProcessEnv } from "./agent-session-env.js";

/** 失败时 stderr 末尾挂在 stderr 上：调用方挑一行、脱敏后写进原因（不往房间里贴整段 stderr） */
export type RunnerFailure = Error & { code?: string; stderr?: string };

/**
 * 边读 stdout 边交给调用方，不在内存里攒工具输出。stderr 原样写进 Bridge 自己的 stderr
 * （即这个 Agent 的日志，只有这台电脑的房主看得到），并保留末尾一段，异常退出时带在报错上。
 */
export const streamCommandRunner: CommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new AgentCancelledError());
    const resolved = commandFor(command, args);
    const child = spawn(resolved.command, resolved.args, {
      cwd: options.cwd,
      // 各家 CLI 是独立进程：不带拉起 Hive 的那个 Claude Code / Codex 会话的印记
      env: independentProcessEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    trackRuntimeProcess(child);
    let failure: RunnerFailure | undefined;
    let stderrTail = "";
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure =
        error.code === "ENOENT"
          ? Object.assign(new Error(`找不到命令 “${command}”。`), { code: "ENOENT" })
          : new Error("运行进程无法启动或已中断。");
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      // 停止后默认丢掉；readAfterAbort 时照样交出去直到进程关闭（中止时 Node 在 child 上报的 AbortError 不算处理失败）
      if (options.signal?.aborted ? !options.readAfterAbort : failure) return;
      try {
        options.onStdout?.(chunk);
      } catch {
        failure = new Error("无法处理运行事件。");
        child.kill();
      }
    });
    // 进日志、留末尾；不经 stdout 回调发出去，房间里只会看到挑出来的一行原因
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderrTail = appendTail(stderrTail, chunk.toString("utf8"));
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") failure = new Error("无法发送运行输入。");
    });
    child.once("close", (code, signal) => {
      if (options.signal?.aborted) reject(new AgentCancelledError());
      else if (failure) reject(Object.assign(failure, { stderr: stderrTail }));
      else if (code !== 0) {
        // 报错正文里不带 stderr：调用方挑一行、脱敏后再决定写不写进给人看的原因
        reject(
          Object.assign(new Error(`运行进程异常退出（${signal ?? code ?? "unknown"}）。`), {
            stderr: stderrTail,
          }),
        );
      } else resolve({ stdout: "", stderr: "" });
    });
    if (options.onStdin) {
      if (options.input) child.stdin.write(options.input);
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        child.stdin.end();
      };
      child.once("close", end);
      options.onStdin({
        write: (text) => {
          if (!ended) child.stdin.write(text);
        },
        end,
      });
    } else {
      child.stdin.end(options.input);
    }
  });
