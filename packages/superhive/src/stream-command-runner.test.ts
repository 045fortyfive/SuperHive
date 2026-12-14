import { describe, expect, it, vi } from "vitest";
import { streamCommandRunner, type RunnerFailure } from "./stream-command-runner.js";
import { AgentCancelledError } from "./responder.js";

describe("streamCommandRunner", () => {
  it("delivers stdout before exit without retaining private output", async () => {
    let received!: () => void;
    const first = new Promise<void>((resolve) => {
      received = resolve;
    });
    let finished = false;
    let text = "";
    const run = streamCommandRunner(
      process.execPath,
      ["-e", "process.stdout.write('first');setTimeout(()=>process.stdout.write('last'),150)"],
      {
        cwd: process.cwd(),
        onStdout: (chunk) => {
          text += chunk;
          received();
        },
      },
    ).then((result) => {
      finished = true;
      return result;
    });
    await first;
    expect(finished).toBe(false);
    expect(await run).toEqual({ stdout: "", stderr: "" });
    expect(text).toBe("firstlast");
  });
  it("keeps stderr out of the message, but logs it and hands the tail to the caller", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const failure = await streamCommandRunner(
        process.execPath,
        ["-e", "process.stderr.write('error: unknown option --foo');process.exit(2)"],
        { cwd: process.cwd() },
      ).catch((error: RunnerFailure) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe("运行进程异常退出（2）。");
      expect((failure as RunnerFailure).stderr).toBe("error: unknown option --foo");
      // 进了 Bridge 的 stderr，也就是这个 Agent 的日志
      expect(written.join("")).toContain("error: unknown option --foo");
    } finally {
      write.mockRestore();
    }
  });
  it("reports a missing command as ENOENT", async () => {
    const failure = await streamCommandRunner("superhive-no-such-command", [], {
      cwd: process.cwd(),
    }).catch((error: RunnerFailure) => error);
    expect((failure as RunnerFailure).code).toBe("ENOENT");
    expect((failure as Error).message).toContain("superhive-no-such-command");
  });
  it("waits for child closure on cancellation and rejects with the cancellation type", async () => {
    const controller = new AbortController();
    const run = streamCommandRunner(
      process.execPath,
      ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"],
      {
        cwd: process.cwd(),
        signal: controller.signal,
        onStdout: () => controller.abort(),
      },
    );
    await expect(run).rejects.toBeInstanceOf(AgentCancelledError);
  });
  // Windows 上结束进程不经过信号处理，子进程来不及再写
  it.skipIf(process.platform === "win32")(
    "drops output after cancellation unless the caller asks to read until the process closes",
    async () => {
      const script =
        "process.on('SIGTERM',()=>process.stdout.write('|last-words',()=>process.exit(0)));" +
        "process.stdout.write('ready');setInterval(()=>{},1000)";
      const read = async (readAfterAbort: boolean) => {
        const controller = new AbortController();
        let text = "";
        const run = streamCommandRunner(process.execPath, ["-e", script], {
          cwd: process.cwd(),
          signal: controller.signal,
          readAfterAbort,
          onStdout: (chunk) => {
            text += chunk;
            if (chunk.includes("ready")) controller.abort();
          },
        });
        // 照样以停止收尾
        await expect(run).rejects.toBeInstanceOf(AgentCancelledError);
        return text;
      };
      expect(await read(false)).toBe("ready");
      expect(await read(true)).toBe("ready|last-words");
    },
  );
});
