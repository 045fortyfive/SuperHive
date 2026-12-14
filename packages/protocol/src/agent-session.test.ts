import { describe, expect, it } from "vitest";
import { resumeCommand } from "./agent-session.js";

describe("resumeCommand", () => {
  it("builds a per-provider resume command run in the agent's working directory", () => {
    expect(resumeCommand({ provider: "claude", sessionId: "abc-1", cwd: "/repo/web" })).toBe(
      "cd /repo/web && claude --resume abc-1",
    );
    expect(resumeCommand({ provider: "codex", sessionId: "t1", cwd: "/a b" })).toBe(
      "cd '/a b' && codex resume t1",
    );
    expect(
      resumeCommand({
        provider: "opencode",
        sessionId: "s",
        cwd: "C:\\Work\\x",
        platform: "win32",
      }),
    ).toBe("cd /d C:\\Work\\x && opencode --session s");
    expect(resumeCommand({ provider: "gemini", sessionId: "fc8c1139-640e", cwd: "/r" })).toBe(
      "cd /r && gemini --resume fc8c1139-640e",
    );
    expect(resumeCommand({ provider: "agy", sessionId: "98f7295e-c7bf", cwd: "/r" })).toBe(
      "cd /r && agy --conversation 98f7295e-c7bf",
    );
    expect(
      resumeCommand({ provider: "grok", sessionId: "01a236c7-6199-7c10-8a8c", cwd: "/r" }),
    ).toBe("cd /r && grok --resume 01a236c7-6199-7c10-8a8c");
    expect(resumeCommand({ provider: "qoder", sessionId: "6f1c2d3e-aaaa-bbbb", cwd: "/r" })).toBe(
      "cd /r && qodercli --resume 6f1c2d3e-aaaa-bbbb",
    );
    expect(resumeCommand({ provider: "qodercn", sessionId: "6f1c2d3e", cwd: "/r" })).toBe(
      "cd /r && qoderclicn --resume 6f1c2d3e",
    );
    // Kimi Code 的会话 ID 带下划线
    expect(resumeCommand({ provider: "kimi", sessionId: "session_c8b9f97c-9284", cwd: "/r" })).toBe(
      "cd /r && kimi --session session_c8b9f97c-9284",
    );
    expect(resumeCommand({ provider: "qwen", sessionId: "4d3c2b1a-1111", cwd: "/r" })).toBe(
      "cd /r && qwen --resume 4d3c2b1a-1111",
    );
    expect(resumeCommand({ provider: "codebuddy", sessionId: "cb-1f2e", cwd: "/r" })).toBe(
      "cd /r && codebuddy --resume cb-1f2e",
    );
    // Kiro CLI 的 --resume 是「这个目录最近的一次」，指定会话用 chat --resume-id
    expect(resumeCommand({ provider: "kiro", sessionId: "7a8b9c0d-2222", cwd: "/r" })).toBe(
      "cd /r && kiro-cli chat --resume-id 7a8b9c0d-2222",
    );
    // 用户自己装的 pi；"pi" 是内置 Bee 的旧名字，Bee 的会话在 Hive 自己的目录里，终端里的 pi 接不上
    expect(resumeCommand({ provider: "picli", sessionId: "0b9f4c2e-3333", cwd: "/r" })).toBe(
      "cd /r && pi --session 0b9f4c2e-3333",
    );
    expect(
      resumeCommand({ provider: "pi", sessionId: "0b9f4c2e-3333", cwd: "/r" }),
    ).toBeUndefined();
    // dsh 没有能接着会话的终端界面
    expect(
      resumeCommand({ provider: "dsh", sessionId: "08775853-621f", cwd: "/r" }),
    ).toBeUndefined();
    // 会话 ID 只收常见字符：shell 元字符、以 - 开头（会被当成别的选项）都不接
    expect(
      resumeCommand({ provider: "claude", sessionId: "x';rm -rf ~'", cwd: "/r" }),
    ).toBeUndefined();
    expect(
      resumeCommand({ provider: "claude", sessionId: "--dangerously-skip-permissions", cwd: "/r" }),
    ).toBeUndefined();
    // cmd 在引号里也会展开 % 和 !：带这些的目录不接
    expect(
      resumeCommand({ provider: "codex", sessionId: "t", cwd: "C:\\%TEMP%", platform: "win32" }),
    ).toBeUndefined();
    expect(resumeCommand({ provider: "openclaw", sessionId: "s", cwd: "/r" })).toBeUndefined();
  });
});
