#!/usr/bin/env node
/**
 * 发版时把这台机器打出来的安装包和应用内更新包收到一个目录里，算好 sha256，
 * 并打印上传到 GitHub Release 的命令（只打印，不上传）。
 *
 *   pnpm --filter @superhive/desktop make        # 先打包
 *   node apps/desktop/scripts/release-assets.mjs # 再收集
 *
 * Mac 上收：SuperHive-<版本>-arm64.dmg（第一次安装）和 SuperHive-darwin-arm64-<版本>.zip（应用内更新）；
 * Windows 上收：SuperHive-<版本>-win-x64-Setup.exe（第一次安装）、RELEASES 和 SuperHive-<版本>-full.nupkg（应用内更新）。
 * 少了应用内更新要用的文件时报错退出：没传它们，客户端只能退回「打开下载页」。
 * Mac 上还要确认 dmg 和 zip 里的 .app 都签过名、公证过（Gatekeeper 放行）：没设签名环境变量打的包
 * 会被拦下，发出去用户又得去「隐私与安全性」点「仍要打开」。只是自己试的包加 --allow-unsigned。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8"));
const make = path.join(desktopDir, "out/make");
const args = process.argv.slice(2);
const allowUnsigned = args.includes("--allow-unsigned");
const platform = args.find((arg) => !arg.startsWith("--")) ?? process.platform;

/** 每个平台要上传的文件：[打包产物路径, 是否应用内更新要用] */
export function expectedAssets(platformName, ver) {
  if (platformName === "darwin") {
    return [
      [`dmg/arm64/SuperHive-${ver}-arm64.dmg`, false],
      [`zip/darwin/arm64/SuperHive-darwin-arm64-${ver}.zip`, true],
    ];
  }
  if (platformName === "win32") {
    return [
      [`squirrel.windows/x64/SuperHive-${ver}-win-x64-Setup.exe`, false],
      ["squirrel.windows/x64/RELEASES", true],
      [`squirrel.windows/x64/SuperHive-${ver}-full.nupkg`, true],
    ];
  }
  return [];
}

/** 系统命令；失败时把输出带进错误里 */
function check(command, commandArgs) {
  try {
    execFileSync(command, commandArgs, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim();
    throw new Error(`${command} ${commandArgs.join(" ")}\n${output}`);
  }
}

/** Mac：dmg 和 zip 里的 .app 都要签名完整、钉了公证票据、Gatekeeper 放行（模拟从网上下载后打开） */
function verifyMacAssets(dmg, zip) {
  check("xcrun", ["stapler", "validate", dmg]);
  check("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", dmg]);
  const dir = mkdtempSync(path.join(tmpdir(), "superhive-release-"));
  try {
    check("ditto", ["-x", "-k", zip, dir]);
    const apps = readdirSync(dir).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) throw new Error(`${path.basename(zip)} 里应该正好有一个 .app`);
    const app = path.join(dir, apps[0]);
    check("codesign", ["--verify", "--deep", "--strict", app]);
    check("xcrun", ["stapler", "validate", app]);
    check("spctl", ["--assess", "--type", "execute", app]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** 标签构建和 GitHub Release 创建并行。只选比候选版低的正式版，防止同版互测。 */
export function previousAsset(releases, platformName, candidate) {
  const compare = (a, b) => a.localeCompare(b, "en", { numeric: true });
  const previous = releases
    .filter(
      (r) =>
        !r.draft &&
        !r.prerelease &&
        /^v\d+\.\d+\.\d+$/.test(r.tag_name) &&
        compare(r.tag_name, "v" + candidate) < 0,
    )
    .sort((a, b) => compare(b.tag_name, a.tag_name))[0];
  if (!previous) throw new Error("GitHub 没有找到早于候选版的正式版");
  const ver = previous.tag_name.slice(1);
  const [file] = expectedAssets(platformName, ver).find(([name]) => /\.(zip|nupkg)$/.test(name));
  const asset = previous.assets.find((a) => a.name === path.basename(file));
  if (!asset || !/^sha256:[0-9a-f]{64}$/.test(asset.digest) || !(asset.size > 0))
    throw new Error(`上一正式版 ${ver} 缺少更新包或 SHA-256`);
  return { version: ver, name: asset.name, size: asset.size, digest: asset.digest };
}

export async function matchesAsset(file, asset) {
  return (
    existsSync(file) &&
    statSync(file).size === asset.size &&
    `sha256:${await sha256(file)}` === asset.digest
  );
}

async function getPrevious() {
  const repo = "wangrongding/SuperHive";
  const releases = JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        `repos/${repo}/releases?per_page=30`,
        "--jq",
        "[.[] | {tag_name, draft, prerelease, assets: [.assets[] | {name, size, digest}]}]",
      ],
      { encoding: "utf8", timeout: 60_000 },
    ),
  );
  const asset = previousAsset(releases, platform, version);
  const cache = path.join(desktopDir, ".cache", "release");
  const archive = path.join(cache, asset.name);
  for (const file of [
    process.env.SUPERHIVE_PREVIOUS_ARCHIVE,
    path.join(desktopDir, "out/release", asset.version, asset.name),
    archive,
  ]) {
    if (file && (await matchesAsset(file, asset)))
      return { archive: path.resolve(file), version: asset.version };
  }
  mkdirSync(cache, { recursive: true });
  const partial = archive + ".partial";
  try {
    execFileSync(
      "gh",
      [
        "release",
        "download",
        "v" + asset.version,
        "--repo",
        repo,
        "--pattern",
        asset.name,
        "--output",
        partial,
        "--clobber",
      ],
      { stdio: "inherit", timeout: 600_000 },
    );
    if (!(await matchesAsset(partial, asset)))
      throw new Error(`${asset.name} 和 GitHub 校验和不一致`);
    renameSync(partial, archive);
  } finally {
    rmSync(partial, { force: true });
  }
  return { archive, version: asset.version };
}

async function main() {
  const assets = expectedAssets(platform, version);
  if (!assets.length) {
    console.error(`${platform} 现在没有要发的安装包（只发 mac arm64 和 Windows x64）`);
    process.exit(1);
  }
  const missing = assets.filter(([file]) => !existsSync(path.join(make, file)));
  if (missing.length) {
    console.error(`缺少这些打包产物（先运行 pnpm --filter @superhive/desktop make）：`);
    for (const [file, forUpdate] of missing)
      console.error(`  out/make/${file}${forUpdate ? "  ← 应用内更新要用" : ""}`);
    process.exit(1);
  }
  if (platform === "darwin" && process.platform === "darwin" && !allowUnsigned) {
    const [[dmg], [zip]] = assets;
    try {
      verifyMacAssets(path.join(make, dmg), path.join(make, zip));
    } catch (error) {
      console.error("Mac 安装包没有正式签名、公证，或者核对没通过：");
      console.error(String(error?.message ?? error));
      console.error(
        "发版要先设好签名环境变量再打包（见 apps/desktop/README.md「Mac 签名和公证」）；只是自己试的包加 --allow-unsigned",
      );
      process.exit(1);
    }
    console.log("Mac：dmg 和 zip 里的 .app 都已签名、公证，Gatekeeper 放行");
  }
  if (platform !== process.platform) throw new Error("需要在目标平台上运行成品检查");
  const previous = await getPrevious();
  const outRoot = path.join(desktopDir, "out/release");
  const outDir = path.join(outRoot, version);
  mkdirSync(outRoot, { recursive: true });
  const staged = mkdtempSync(path.join(outRoot, ".check-"));
  const names = [];
  try {
    for (const [file] of assets) {
      const name = path.basename(file);
      const dest = path.join(staged, name);
      copyFileSync(path.join(make, file), dest);
      names.push(name);
      console.log(`${await sha256(dest)}  ${name}`);
    }
    console.info(`检查成品，上一正式版 ${previous.version} → ${version}`);
    const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
    execFileSync(process.execPath, [cli, "test", "test/release.spec.ts"], {
      cwd: desktopDir,
      stdio: "inherit",
      env: {
        ...process.env,
        SUPERHIVE_RELEASE_DIR: staged,
        SUPERHIVE_RELEASE_VERSION: version,
        SUPERHIVE_PREVIOUS_ARCHIVE: previous.archive,
        SUPERHIVE_PREVIOUS_VERSION: previous.version,
      },
    });
    rmSync(outDir, { recursive: true, force: true });
    renameSync(staged, outDir);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  console.log(`\n已收集到 ${path.relative(process.cwd(), outDir) || "."}`);
  console.log("确认无误后上传（会覆盖同名文件）：");
  const quoted = names.map((name) => JSON.stringify(path.join(outDir, name))).join(" ");
  console.log(`  gh release upload v${version} ${quoted} --clobber`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
