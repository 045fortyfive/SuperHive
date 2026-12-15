import { execFile } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { NpmUpdateChoice, NpmUpdateInfo, NpmUpdateJob } from "@superhive/protocol";
import type { AgentCli } from "./local-agents.js";

export interface NpmUpdates {
  inspect(refresh?: boolean): Promise<NpmUpdateInfo>;
  /** 网页「检查更新」：绕开这里和 CLI 的两层缓存，马上联网查一次 */
  checkNow(): Promise<NpmUpdateInfo>;
  launch(target: string, choice?: NpmUpdateChoice): Promise<NpmUpdateJob>;
  current(): NpmUpdateJob | null;
  /**
   * 更新弹窗的「本版改动」从哪拿：Server 的 ReleaseNotes（和桌面端、更新后的卡片同一套解析）。
   * 不给时（测试）用 CLI 报的
   */
  useReleaseNotes?(notes: (version: string) => Promise<string[] | null>): void;
}

/** 检查更新时最多等发布说明多久（和以前 CLI 自己拿时一样） */
const NOTES_WAIT_MS = 1_500;

export class NpmUpdateManager implements NpmUpdates {
  private cached: { value: NpmUpdateInfo; at: number } | undefined;
  private pending: Promise<NpmUpdateInfo> | undefined;
  private checking: Promise<NpmUpdateInfo> | undefined;
  private launching = false;
  private notes: ((version: string) => Promise<string[] | null>) | undefined;

  constructor(
    private readonly cli: AgentCli,
    private readonly dataDir: string,
    private readonly run: (args: string[]) => Promise<string> = (args) =>
      new Promise((resolve, reject) => {
        execFile(
          cli.command,
          [...cli.args, ...args],
          {
            windowsHide: true,
            timeout: 20_000,
            maxBuffer: 128 * 1024,
          },
          (error, stdout) =>
            error
              ? reject(
                  new Error(
                    "Could not check or start the Hive update. Check web-update.log on the Server.",
                  ),
                )
              : resolve(stdout),
        );
      }),
    private readonly processAlive: (pid: number) => boolean = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  ) {}

  useReleaseNotes(notes: (version: string) => Promise<string[] | null>): void {
    this.notes = notes;
  }

  /**
   * CLI 报的检查结果，补上 npm 上最新那一版的说明摘要（拿不到就是空的，弹窗里给「完整发布说明」链接）。
   * 最多等 NOTES_WAIT_MS，GitHub 连不上时不拖慢「检查更新」；没等到的在后台接着拿，打开弹窗时（inspect(true)）就有了
   */
  private async parse(output: string): Promise<NpmUpdateInfo> {
    const value = JSON.parse(output) as NpmUpdateInfo;
    if (!this.notes) return { ...value, notes: value.notes ?? [] };
    if (!value.latest) return { ...value, notes: [] };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const notes = await Promise.race([
      this.notes(value.latest).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), NOTES_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    return { ...value, notes: notes ?? [] };
  }

  private args() {
    return ["web-update", "--data-dir", this.dataDir, "--server-pid", String(process.pid)];
  }

  inspect(refresh = false): Promise<NpmUpdateInfo> {
    if (!refresh && this.cached && Date.now() - this.cached.at < 60 * 60_000)
      return Promise.resolve(this.cached.value);
    if (this.pending) return this.pending;
    this.pending = this.run(this.args())
      .then((output) => this.parse(output))
      .then((value) => {
        this.cached = { value, at: Date.now() };
        return value;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  checkNow(): Promise<NpmUpdateInfo> {
    this.checking ??= this.run([...this.args(), "--refresh"])
      .then((output) => this.parse(output))
      .then((value) => {
        this.cached = { value, at: Date.now() };
        return value;
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  current(): NpmUpdateJob | null {
    try {
      const file = path.join(this.dataDir, "web-update.json");
      const job = JSON.parse(readFileSync(file, "utf8")) as NpmUpdateJob;
      if (
        job.workerPid &&
        !["completed", "failed"].includes(job.phase) &&
        Date.now() - job.updatedAt > 5_000 &&
        !this.processAlive(job.workerPid)
      ) {
        job.phase = "failed";
        job.error =
          "Update worker stopped unexpectedly. Check Hive status and web-update.log before updating manually.";
        job.updatedAt = Date.now();
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(job), { mode: 0o600 });
        renameSync(temporary, file);
      }
      return job;
    } catch {
      return null;
    }
  }

  async launch(target: string, choice?: NpmUpdateChoice): Promise<NpmUpdateJob> {
    const current = this.current();
    if (current?.error?.startsWith("Update worker stopped unexpectedly"))
      throw new Error(current.error);
    if (this.launching || (current && !["completed", "failed"].includes(current.phase)))
      throw new Error("An update is already running");
    this.launching = true;
    try {
      const output = await this.run([
        ...this.args(),
        "--launch",
        "--target",
        target,
        ...(choice ? ["--choice", choice] : []),
      ]);
      return JSON.parse(output) as NpmUpdateJob;
    } finally {
      this.launching = false;
    }
  }
}
