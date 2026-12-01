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
});
