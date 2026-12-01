import { describe, expect, it } from "vitest";
import { appendTail, stderrHeadline } from "./runtime-stderr.js";

describe("stderrHeadline", () => {
  it("picks the error line out of help text printed around it", () => {
    const stderr = [
      "\x1b[90m█▀▀█ █▀▀█ █▀▀ █▀▀▄\x1b[0m",
      "Usage: opencode acp [options]",
      "Options:",
      "  --port   port to listen on",
      "\x1b[91mERROR\x1b[0m Unrecognized flag: --cwd in command opencode acp",
      "",
    ].join("\n");
    expect(stderrHeadline(stderr)).toBe("ERROR Unrecognized flag: --cwd in command opencode acp");
  });

  it("prefers the last explicit reason over a trailing stack frame", () => {
    expect(
      stderrHeadline("Error: spawn gemini ENOENT\n    at ChildProcess._handle (node:internal)\n"),
    ).toBe("Error: spawn gemini ENOENT");
  });

  it("falls back to the last non-empty line and clips long ones", () => {
    expect(stderrHeadline("starting\nsomething odd happened\n\n")).toBe("something odd happened");
    expect(stderrHeadline(`x${"y".repeat(400)}`)).toHaveLength(300);
    expect(stderrHeadline("  \n")).toBe("");
  });
});

describe("appendTail", () => {
  it("keeps only the most recent part", () => {
    const tail = appendTail("a".repeat(3_990), "b".repeat(20));
    expect(tail).toHaveLength(4_000);
    expect(tail.endsWith("b".repeat(20))).toBe(true);
  });
});
