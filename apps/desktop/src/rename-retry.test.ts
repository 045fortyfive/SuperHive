import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

type Rename = (from: string, to: string) => Promise<void>;
type Options = {
  delays?: number[];
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

const require = createRequire(import.meta.url);
const { RETRY_DELAYS_MS, INSTALLED, PRELOAD, renameWithRetry, installRenameRetry, forgeNodeArgs } =
  require("../scripts/rename-retry.cjs") as {
    RETRY_DELAYS_MS: number[];
    INSTALLED: symbol;
    PRELOAD: string;
    renameWithRetry: (rename: Rename, from: string, to: string, options?: Options) => Promise<void>;
    installRenameRetry: (fsPromises: { rename: Rename }, options?: Options) => void;
    forgeNodeArgs: (platform: string) => string[];
  };

const fsError = (code: string) => Object.assign(new Error(`${code}: rename`), { code });

/** 前 failures 次按 code 失败，之后成功；记下调用次数和每次等了多久 */
function flaky(code: string, failures: number) {
  const calls: Array<[string, string]> = [];
  const waits: number[] = [];
  const logs: string[] = [];
  const rename: Rename = async (from, to) => {
    calls.push([from, to]);
    if (calls.length <= failures) throw fsError(code);
  };
  const options: Options = {
    sleep: async (ms) => {
      waits.push(ms);
    },
    log: (line) => logs.push(line),
  };
  return { rename, options, calls, waits, logs };
}

describe("rename-retry", () => {
  it("EPERM 时按退避重试，过了就正常返回", async () => {
    const { rename, options, calls, waits, logs } = flaky("EPERM", 4);
    await renameWithRetry(rename, "tmp/template", "tmp/staging", options);
    expect(calls).toHaveLength(5);
    expect(calls.every(([from, to]) => from === "tmp/template" && to === "tmp/staging")).toBe(true);
    expect(waits).toEqual(RETRY_DELAYS_MS.slice(0, 4));
    expect(logs[0]).toContain("EPERM");
    expect(logs[0]).toContain("tmp/template -> tmp/staging");
  });

  it.each(["EBUSY", "EACCES"])("%s 同样重试", async (code) => {
    const { rename, options, calls } = flaky(code, 1);
    await renameWithRetry(rename, "a", "b", options);
    expect(calls).toHaveLength(2);
  });

  it("一次就成功时不等也不打日志", async () => {
    const { rename, options, waits, logs } = flaky("EPERM", 0);
    await renameWithRetry(rename, "a", "b", options);
    expect(waits).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("次数用完照常抛出原来的错误", async () => {
    const error = fsError("EPERM");
    let calls = 0;
    const waits: number[] = [];
    const logs: string[] = [];
    const rename: Rename = async () => {
      calls += 1;
      throw error;
    };
    await expect(
      renameWithRetry(rename, "a", "b", {
        sleep: async (ms) => {
          waits.push(ms);
        },
        log: (line) => logs.push(line),
      }),
    ).rejects.toBe(error);
    expect(calls).toBe(RETRY_DELAYS_MS.length + 1);
    expect(waits).toEqual(RETRY_DELAYS_MS);
    expect(logs.at(-1)).toContain("放弃");
  });

  it("别的错误一次也不拦：EXDEV 要留给 packager 自己改用复制", async () => {
    for (const code of ["EXDEV", "ENOENT", "EEXIST", "ENOTEMPTY"]) {
      const { rename, options, calls, waits } = flaky(code, 1);
      await expect(renameWithRetry(rename, "a", "b", options)).rejects.toMatchObject({ code });
      expect(calls).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  });

  it("没有 code 的错误也原样抛出", async () => {
    const error = new Error("boom");
    const rename: Rename = async () => {
      throw error;
    };
    await expect(renameWithRetry(rename, "a", "b", { sleep: async () => {} })).rejects.toBe(error);
  });

  it("总共最多等十几秒：实测 Defender 约 3 秒放开，留够余量又不会卡很久", () => {
    const total = RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(6_000);
    expect(total).toBeLessThanOrEqual(15_000);
    expect(RETRY_DELAYS_MS.every((ms, i) => i === 0 || ms >= RETRY_DELAYS_MS[i - 1]!)).toBe(true);
  });

  it("installRenameRetry 换掉 rename、转发参数和返回值，重复调用不套两层", async () => {
    const calls: Array<[unknown, string, string]> = [];
    const fsPromises = {
      rename(this: unknown, from: string, to: string) {
        calls.push([this, from, to]);
        if (calls.length === 1) return Promise.reject(fsError("EBUSY"));
        return Promise.resolve();
      },
    };
    const original = fsPromises.rename;
    installRenameRetry(fsPromises, { sleep: async () => {}, log: () => {} });
    const wrapped = fsPromises.rename;
    expect(wrapped).not.toBe(original);
    expect((wrapped as unknown as Record<symbol, unknown>)[INSTALLED]).toBe(true);
    installRenameRetry(fsPromises);
    expect(fsPromises.rename).toBe(wrapped);

    await fsPromises.rename("x", "y");
    expect(calls).toEqual([
      [fsPromises, "x", "y"],
      [fsPromises, "x", "y"],
    ]);
  });

  it("forge.mjs 只在 Windows 上预加载", () => {
    expect(forgeNodeArgs("win32")).toEqual(["--require", PRELOAD]);
    expect(existsSync(PRELOAD)).toBe(true);
    expect(forgeNodeArgs("darwin")).toEqual([]);
    expect(forgeNodeArgs("linux")).toEqual([]);
    const forge = readFileSync(path.join(import.meta.dirname, "../scripts/forge.mjs"), "utf8");
    expect(forge).toMatch(/\.\.\.forgeNodeArgs\(process\.platform\), cli, command/);
  });

  it("预加载后 require 和 ESM 拿到的都是带重试的 rename，真改名照常工作", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "rename-retry-"));
    try {
      writeFileSync(path.join(dir, "from.txt"), "ok");
      const script = `
        import fs from "node:fs";
        import fsp, { rename } from "node:fs/promises";
        const key = Symbol.for("superhive.renameRetry");
        await rename(${JSON.stringify(path.join(dir, "from.txt"))}, ${JSON.stringify(path.join(dir, "to.txt"))});
        console.log(JSON.stringify([fs.promises.rename[key], fsp.rename[key], rename[key]]));
      `;
      const out = execFileSync(
        process.execPath,
        ["--require", PRELOAD, "--input-type=module", "-e", script],
        { encoding: "utf8" },
      );
      expect(JSON.parse(out)).toEqual([true, true, true]);
      expect(readFileSync(path.join(dir, "to.txt"), "utf8")).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
