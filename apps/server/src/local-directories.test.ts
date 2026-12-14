import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commonPlaces,
  expandHome,
  isWindowsSystemFolder,
  isDesktopInstallDirectory,
  launchDirectory,
  listDirectories,
  listDrives,
} from "./local-directories.js";

describe("local directory browsing", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("expands ~ so typed paths work", () => {
    expect(expandHome("~")).toBe(homedir());
    expect(expandHome("~/project")).toBe(path.join(homedir(), "project"));
    expect(expandHome(" /tmp/x ")).toBe("/tmp/x");
    expect(expandHome("~user/x")).toBe("~user/x");
  });

  it("lists only directories, skips hidden ones and follows directory symlinks", () => {
    root = mkdtempSync(path.join(tmpdir(), "hive-dirs-"));
    mkdirSync(path.join(root, "apps"));
    mkdirSync(path.join(root, "packages"));
    mkdirSync(path.join(root, ".git"));
    writeFileSync(path.join(root, "README.md"), "x");
    symlinkSync(path.join(root, "apps"), path.join(root, "link-to-apps"));
    symlinkSync(path.join(root, "README.md"), path.join(root, "link-to-file"));

    const resolvedRoot = realpathSync(root);
    const listing = listDirectories(root);
    expect(listing.entries.map((entry) => entry.name)).toEqual([
      "apps",
      "link-to-apps",
      "packages",
    ]);
    expect(listing.path).toBe(resolvedRoot);
    expect(listing.parent).toBe(path.dirname(resolvedRoot));
    expect(listing.truncated).toBe(false);
    expect(listing.defaults.launch).toBe(launchDirectory());
  });

  it("Windows: system folders like $Recycle.Bin are hidden only at a drive root", () => {
    for (const name of [
      "$Recycle.Bin",
      "$WinREAgent",
      "System Volume Information",
      "Recovery",
      "PerfLogs",
    ])
      expect(isWindowsSystemFolder(name)).toBe(true);
    for (const name of ["Projects", "Users", "recovery-tools", "Program Files"])
      expect(isWindowsSystemFolder(name)).toBe(false);
    // 不在盘根：项目里叫 recovery、$build 的照常列出
    root = mkdtempSync(path.join(tmpdir(), "hive-dirs-"));
    for (const name of ["$build", "Recovery", "Projects"]) mkdirSync(path.join(root, name));
    expect(listDirectories(root, "win32").entries.map((entry) => entry.name)).toEqual([
      "$build",
      "Projects",
      "Recovery",
    ]);
  });

  it("offers Desktop, Documents and Downloads that exist; Windows also looks in OneDrive", () => {
    root = mkdtempSync(path.join(tmpdir(), "hive-home-"));
    const home = realpathSync(root);
    mkdirSync(path.join(home, "Desktop"));
    mkdirSync(path.join(home, "Downloads"));
    expect(commonPlaces(home, "darwin")).toEqual({
      desktop: path.join(home, "Desktop"),
      downloads: path.join(home, "Downloads"),
    });
    mkdirSync(path.join(home, "OneDrive", "Documents"), { recursive: true });
    expect(commonPlaces(home, "darwin").documents).toBeUndefined();
    expect(commonPlaces(home, "win32", {}).documents).toBe(
      path.join(home, "OneDrive", "Documents"),
    );
    // 企业版 OneDrive 的文件夹叫「OneDrive - 公司名」：按环境变量找，排在主目录下的 OneDrive 前面
    mkdirSync(path.join(home, "OneDrive - Acme", "Documents"), { recursive: true });
    expect(
      commonPlaces(home, "win32", { OneDriveCommercial: path.join(home, "OneDrive - Acme") })
        .documents,
    ).toBe(path.join(home, "OneDrive - Acme", "Documents"));
    // 主目录下本来就有的优先
    expect(
      commonPlaces(home, "win32", { OneDriveCommercial: path.join(home, "OneDrive - Acme") })
        .desktop,
    ).toBe(path.join(home, "Desktop"));
    expect(listDirectories(home).places).toEqual(commonPlaces());
  });

  it("defaults to the directory Hive was started in and reports the filesystem root", () => {
    expect(listDirectories().path).toBe(launchDirectory());
    expect(listDirectories("/").parent).toBeNull();
    // 只有 Windows 的根目录往上还有一级「此电脑」
    expect(listDirectories("/", "darwin").drivesAbove).toBeUndefined();
  });

  it("Windows: a drive root can go up to This PC; other folders go up as usual", () => {
    expect(listDirectories("/", "win32")).toMatchObject({ parent: null, drivesAbove: true });
    expect(listDirectories(tmpdir(), "win32").drivesAbove).toBeUndefined();
  });

  it("Windows This PC lists the drives that answer, in order; missing, failing and hung ones are left out", async () => {
    const probed: string[] = [];
    const listing = await listDrives({
      platform: "win32",
      timeoutMs: 20,
      exists: async (root) => {
        probed.push(root);
        if (root === "C:\\" || root === "D:\\") return true;
        // 断开的网络盘：一直不回
        if (root === "Z:\\") return new Promise<boolean>(() => undefined);
        if (root === "E:\\") throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return false;
      },
    });
    expect(probed).toHaveLength(26);
    expect(listing).toMatchObject({ path: "", parent: null, truncated: false, drives: true });
    expect(listing.entries).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "D:", path: "D:\\" },
    ]);
    expect(listing.defaults).toEqual({ launch: launchDirectory(), home: realpathSync(homedir()) });
  });

  it("a hung drive is probed once at a time: opening This PC again reuses the pending probe", async () => {
    let calls = 0;
    let finish: (value: boolean) => void = () => undefined;
    const exists = (root: string) => {
      if (root !== "Z:\\") return Promise.resolve(root === "C:\\");
      calls += 1;
      return new Promise<boolean>((resolve) => {
        finish = resolve;
      });
    };
    const first = await listDrives({ platform: "win32", timeoutMs: 20, exists });
    const second = await listDrives({ platform: "win32", timeoutMs: 20, exists });
    expect(calls).toBe(1);
    expect(first.entries.map((entry) => entry.name)).toEqual(["C:"]);
    expect(second.entries.map((entry) => entry.name)).toEqual(["C:"]);
    // 那次终于回来了：下次进「此电脑」会重新查一次（这次又卡住，所以还是只有 C:）
    finish(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const third = await listDrives({ platform: "win32", timeoutMs: 20, exists });
    expect(calls).toBe(2);
    expect(third.entries.map((entry) => entry.name)).toEqual(["C:"]);
  });

  it("This PC on macOS and Linux is just the filesystem root", async () => {
    const listing = await listDrives({ platform: "darwin" });
    expect(listing).toMatchObject({ path: "/", parent: null });
    expect(listing.drives).toBeUndefined();
  });

  it("lets the launch directory be pinned, so dev mode can point at the repo root", () => {
    const original = process.env.HIVE_LAUNCH_DIR;
    try {
      process.env.HIVE_LAUNCH_DIR = tmpdir();
      expect(launchDirectory()).toBe(realpathSync(tmpdir()));
      expect(listDirectories().path).toBe(realpathSync(tmpdir()));
    } finally {
      if (original === undefined) delete process.env.HIVE_LAUNCH_DIR;
      else process.env.HIVE_LAUNCH_DIR = original;
    }
  });

  it("never defaults to the filesystem root or a desktop install directory", () => {
    const original = process.env.HIVE_LAUNCH_DIR;
    const home = realpathSync(homedir());
    try {
      // Mac 上双击打开 .app，cwd 是 /
      process.env.HIVE_LAUNCH_DIR = "/";
      expect(launchDirectory()).toBe(home);
      expect(listDirectories().defaults.launch).toBe(home);
      process.env.HIVE_LAUNCH_DIR = "/Applications/SuperHive.app/Contents/Resources";
      expect(launchDirectory()).toBe(home);
    } finally {
      if (original === undefined) delete process.env.HIVE_LAUNCH_DIR;
      else process.env.HIVE_LAUNCH_DIR = original;
    }
  });

  it("recognizes desktop install directories by path shape, even after they are gone", () => {
    expect(isDesktopInstallDirectory("C:\\Users\\zphz\\AppData\\Local\\SuperHive\\app-0.4.4")).toBe(
      true,
    );
    expect(
      isDesktopInstallDirectory("C:\\Users\\zphz\\AppData\\Local\\SuperHive\\app-0.4.5\\resources"),
    ).toBe(true);
    expect(isDesktopInstallDirectory("/Applications/SuperHive.app/Contents/Resources")).toBe(true);
    expect(isDesktopInstallDirectory("/Applications/SuperHive.app/Contents")).toBe(true);
    expect(isDesktopInstallDirectory("/Users/rd/Coding/my.app")).toBe(false);
    expect(isDesktopInstallDirectory("/Users/rd/Coding/superhive/apps")).toBe(false);
    expect(isDesktopInstallDirectory("C:\\Users\\zphz\\SuperHive\\application")).toBe(false);
    expect(isDesktopInstallDirectory("/Users/rd/Coding/ai-hive")).toBe(false);
  });

  it("reports missing, relative and non-directory paths", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-dirs-"));
    root = directory;
    writeFileSync(path.join(directory, "file.txt"), "x");
    expect(() => listDirectories("relative/dir")).toThrow("绝对路径");
    expect(() => listDirectories(path.join(directory, "nope"))).toThrow("找不到目录");
    expect(() => listDirectories(path.join(directory, "file.txt"))).toThrow("不是目录");
  });
});
