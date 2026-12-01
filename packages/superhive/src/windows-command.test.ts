import { afterEach, describe, expect, it, vi } from "vitest";
import * as serverCommands from "../../../apps/server/src/windows-command.js";
import * as cliCommands from "./windows-command.js";

const npm = "C:\\Users\\me\\AppData\\Roaming\\npm";
const env = { Path: `C:\\Windows\\system32;${npm}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

const exeShim = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*
`;
const jsShim = `@ECHO off
IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*
`;

function fs(files: Record<string, string>) {
  const lower = new Map(Object.entries(files).map(([name, text]) => [name.toLowerCase(), text]));
  return {
    isFile: (file: string) => lower.has(file.toLowerCase()),
    readFile: (file: string) => {
      const text = lower.get(file.toLowerCase());
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe.each([
  { name: "CLI", commands: cliCommands },
  { name: "Server", commands: serverCommands },
])("$name resolveCommand（Windows）", ({ commands }) => {
  const { findWindowsCommand, resolveCommand, windowsCommandLineLength } = commands;
  it("leaves other platforms untouched", () => {
    expect(resolveCommand("claude", { platform: "darwin" })).toEqual({
      command: "claude",
      args: [],
    });
  });

  it("runs the exe behind an npm .cmd shim directly, without cmd.exe", () => {
    const files = fs({ [`${npm}\\claude.cmd`]: exeShim });
    expect(
      resolveCommand("claude", { platform: "win32", env, isElectron: true, ...files }),
    ).toEqual({
      command: `${npm}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`,
      args: [],
    });
  });

  it("runs a .js shim target with node, preferring the node.exe next to the shim", () => {
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim });
    expect(
      resolveCommand("codex", { platform: "win32", env, nodePath: "C:\\node\\node.exe", ...files }),
    ).toEqual({
      command: "C:\\node\\node.exe",
      args: [`${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`],
    });
    const withLocalNode = fs({ [`${npm}\\codex.cmd`]: jsShim, [`${npm}\\node.exe`]: "" });
    expect(resolveCommand("codex", { platform: "win32", env, ...withLocalNode }).command).toBe(
      `${npm}\\node.exe`,
    );
  });

  it("uses a real node.exe from a quoted, mixed-case PATH in Electron", () => {
    const nodeDir = "D:\\Program Files\\nodejs";
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim, [`${nodeDir}\\node.exe`]: "" });
    expect(
      resolveCommand("codex", {
        platform: "win32",
        env: { ...env, Path: `"${nodeDir}";${env.Path}` },
        isElectron: true,
        ...files,
      }),
    ).toEqual({
      command: `${nodeDir}\\node.exe`,
      args: [`${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`],
    });
  });

  it("runs a bun shim's script with bun, not node (omp on nvm-windows)", () => {
    // npm cmd-shim 按 `#!/usr/bin/env bun` 生成的垫片：旁边没有 bun.exe 时用 PATH 里的 bun
    const bunShim = jsShim
      .replace(/node\.exe/g, "bun.exe")
      .replace('"_prog=node"', '"_prog=bun"')
      .replace("@openai\\codex\\bin\\codex.js", "@oh-my-pi\\pi-coding-agent\\dist\\cli.js");
    const bunDir = "C:\\Users\\me\\.bun\\bin";
    const script = `${npm}\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js`;
    const onPath = fs({
      [`${npm}\\omp.cmd`]: bunShim,
      [`${bunDir}\\bun.exe`]: "",
      [`${npm}\\node.exe`]: "",
    });
    expect(
      resolveCommand("omp", {
        platform: "win32",
        env: { ...env, Path: `${env.Path};${bunDir}` },
        nodePath: "C:\\node\\node.exe",
        ...onPath,
      }),
    ).toEqual({ command: `${bunDir}\\bun.exe`, args: [script] });
    const adjacent = fs({ [`${npm}\\omp.cmd`]: bunShim, [`${npm}\\bun.exe`]: "" });
    expect(resolveCommand("omp", { platform: "win32", env, ...adjacent })).toEqual({
      command: `${npm}\\bun.exe`,
      args: [script],
    });
    expect(() =>
      resolveCommand("omp", { platform: "win32", env, ...fs({ [`${npm}\\omp.cmd`]: bunShim }) }),
    ).toThrow(/需要 bun/);
  });

  it("prefers adjacent Node over an explicit runtime and PATH in Electron", () => {
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim, [`${npm}\\node.exe`]: "" });
    expect(
      resolveCommand("codex", {
        platform: "win32",
        env,
        nodePath: "C:\\node\\node.exe",
        isElectron: true,
        ...files,
      }).command,
    ).toBe(`${npm}\\node.exe`);
  });

  it("supports an explicitly supplied Node runtime in Electron", () => {
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim });
    expect(
      resolveCommand("codex", {
        platform: "win32",
        env,
        nodePath: "C:\\node\\node.exe",
        isElectron: true,
        ...files,
      }).command,
    ).toBe("C:\\node\\node.exe");
  });

  it("keeps using the current Node runtime outside Electron when PATH has no Node", () => {
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim });
    expect(
      resolveCommand("codex", { platform: "win32", env, isElectron: false, ...files }).command,
    ).toBe(process.execPath);
  });

  it("reports missing Node instead of launching Electron, including automatic detection", () => {
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim });
    vi.stubGlobal("process", {
      ...process,
      platform: "win32",
      env,
      execPath: "C:\\SuperHive\\SuperHive.exe",
      versions: { ...process.versions, electron: "45.4.1" },
    });
    expect(() => resolveCommand("codex", files)).toThrow(/没有在启动器目录或 PATH 中找到 node.exe/);
  });

  it("does not mistake node.exe.cmd on PATH for a real Node executable", () => {
    const files = fs({ [`${npm}\\codex.cmd`]: jsShim, [`${npm}\\node.exe.cmd`]: jsShim });
    expect(() =>
      resolveCommand("codex", { platform: "win32", env, isElectron: true, ...files }),
    ).toThrow(/需要 Node.js/);
  });

  describe("node lookup order in the desktop app: adjacent → agent-clis → PATH → bundled → error", () => {
    const bundled =
      "C:\\Users\\me\\AppData\\Local\\SuperHive\\app-0.5.0\\resources\\node\\node.exe";
    const pathNode = "C:\\Program Files\\nodejs\\node.exe";
    const clis = "C:\\Users\\me\\AppData\\Roaming\\SuperHive\\agent-clis";
    const pathEnv = {
      ...env,
      Path: `C:\\Program Files\\nodejs;${env.Path}`,
      SUPERHIVE_BUNDLED_NODE: bundled,
      SUPERHIVE_AGENT_CLIS_DIR: clis,
    };
    const resolve = (files: Record<string, string>, extra: Record<string, string> = {}) =>
      resolveCommand("codex", {
        platform: "win32",
        env: { ...pathEnv, ...extra },
        isElectron: true,
        ...fs({ [`${npm}\\codex.cmd`]: jsShim, ...files }),
      });

    it("1. uses node.exe next to the shim first", () => {
      expect(resolve({ [`${npm}\\node.exe`]: "", [bundled]: "", [pathNode]: "" }).command).toBe(
        `${npm}\\node.exe`,
      );
    });

    it("2. runs CLIs SuperHive installed into agent-clis with the bundled Node that installed them", () => {
      const shim = `${clis}\\codex.cmd`;
      expect(
        resolveCommand(shim, {
          platform: "win32",
          env: pathEnv,
          isElectron: true,
          ...fs({ [shim]: jsShim, [bundled]: "", [pathNode]: "" }),
        }),
      ).toEqual({
        command: bundled,
        args: [`${clis}\\node_modules\\@openai\\codex\\bin\\codex.js`],
      });
      // 目录比较不分大小写、不管结尾的反斜杠；也可以显式传 agentClisDir / bundledNode
      expect(
        resolveCommand(shim, {
          platform: "win32",
          env,
          isElectron: true,
          bundledNode: bundled,
          agentClisDir: `${clis.toUpperCase()}\\`,
          ...fs({ [shim]: jsShim, [bundled]: "", [pathNode]: "" }),
        }).command,
      ).toBe(bundled);
    });

    it("3. otherwise the user's own node.exe on PATH wins over the bundled Node", () => {
      expect(resolve({ [bundled]: "", [pathNode]: "" })).toEqual({
        command: pathNode,
        args: [`${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`],
      });
    });

    it("4. falls back to the bundled Node when PATH has none", () => {
      expect(resolve({ [bundled]: "" }).command).toBe(bundled);
      // 变量名不分大小写；也可以显式传 bundledNode
      expect(
        resolveCommand("codex", {
          platform: "win32",
          env,
          isElectron: true,
          bundledNode: bundled,
          ...fs({ [`${npm}\\codex.cmd`]: jsShim, [bundled]: "" }),
        }).command,
      ).toBe(bundled);
    });

    it("5. reports a missing bundled Node (reinstall), not 'install Node.js'", () => {
      expect(() => resolve({})).toThrow(/桌面端自带的 Node.js 不见了.*请重新安装 SuperHive 桌面端/);
      // agent-clis 里的 CLI 也一样：自带的不见了、PATH 里也没有才报错
      const shim = `${clis}\\codex.cmd`;
      expect(() =>
        resolveCommand(shim, {
          platform: "win32",
          env: pathEnv,
          isElectron: true,
          ...fs({ [shim]: jsShim }),
        }),
      ).toThrow(/桌面端自带的 Node.js 不见了/);
      // 没有自带 Node（开发版、npm 版）才提示自己装 Node.js
      expect(() =>
        resolveCommand("codex", {
          platform: "win32",
          env,
          isElectron: true,
          ...fs({ [`${npm}\\codex.cmd`]: jsShim }),
        }),
      ).toThrow(/请安装 Node.js 并重新打开桌面端/);
    });
  });

  it("runs native Codex directly in Electron without Node", () => {
    const files = fs({ [`${npm}\\codex.exe`]: "" });
    expect(resolveCommand("codex", { platform: "win32", env, isElectron: true, ...files })).toEqual(
      {
        command: `${npm}\\codex.exe`,
        args: [],
      },
    );
  });

  it("prefers a real .exe on PATH and refuses unknown batch files", () => {
    const files = fs({
      [`${npm}\\tool.exe`]: "",
      [`${npm}\\tool.cmd`]: exeShim,
      [`${npm}\\odd.bat`]: "echo hi",
    });
    expect(resolveCommand("tool", { platform: "win32", env, ...files }).command).toBe(
      `${npm}\\tool.exe`,
    );
    expect(() => resolveCommand("odd", { platform: "win32", env, ...files })).toThrow(
      /无法安全地直接运行/,
    );
  });

  it("leaves unknown commands as is so spawn reports ENOENT", () => {
    expect(resolveCommand("missing", { platform: "win32", env, ...fs({}) })).toEqual({
      command: "missing",
      args: [],
    });
    expect(findWindowsCommand("missing", env, () => false)).toBeUndefined();
  });

  it("estimates the command line length including quoting overhead", () => {
    expect(windowsCommandLineLength("a", ["b c", 'd"e'])).toBe(4 + 6 + 7);
  });
});
