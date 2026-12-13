import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error 构建脚本是纯 .mjs，没有类型声明
import * as buildInputs from "../scripts/build-inputs.mjs";

type Status = { fresh: boolean; reason?: string };
const {
  BUILD_OUTPUTS,
  STAMP_FILE,
  beginBuild,
  buildStatus,
  collectBuildInputs,
  endBuild,
  ensureBuild,
} = buildInputs as {
  BUILD_OUTPUTS: string[];
  STAMP_FILE: string;
  beginBuild: (repoRoot: string) => void;
  buildStatus: (repoRoot: string) => Status;
  collectBuildInputs: (repoRoot: string) => Record<string, string>;
  endBuild: (repoRoot: string) => { recorded: boolean; reason?: string };
  ensureBuild: (
    repoRoot: string,
    options: {
      force?: boolean;
      build: () => void;
      log?: (line: string) => void;
      warn?: (line: string) => void;
    },
  ) => boolean;
};

const SCRIPT = path.join(import.meta.dirname, "../scripts/build-inputs.mjs");
const PACKAGE_JSON = path.join(import.meta.dirname, "../package.json");

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function write(root: string, rel: string, content: string) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
}

/** 一个只有构建会读到的几类文件的假仓库 */
function fakeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "build-inputs-"));
  dirs.push(root);
  const files: Record<string, string> = {
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "tsconfig.base.json": "{}\n",
    "skills/superhive/SKILL.md": "# skill\n",
    "packages/protocol/src/index.ts": "export const a = 1;\n",
    "packages/superhive/src/cli.ts": "console.log('cli');\n",
    "packages/superhive/package.json": '{ "version": "0.9.5" }\n',
    "apps/server/src/app.ts": "export const health = { ok: true };\n",
    "apps/server/tsconfig.json": "{}\n",
    "apps/web/index.html": "<div id=root></div>\n",
    "apps/web/vite.config.ts": "export default {};\n",
    "apps/web/src/main.tsx": "export {};\n",
    "apps/web/public/favicon.svg": "<svg/>\n",
    // 下面这些不算构建的源码
    "apps/server/src/app.test.ts": "test\n",
    "apps/web/src/main.test.tsx": "test\n",
    "apps/web/node_modules/react/index.js": "module.exports = {};\n",
    "apps/web/dist/index.html": "built\n",
    "apps/web/tsconfig.tsbuildinfo": "{}\n",
    "apps/web/.ai-ins/cache.json": "{}\n",
    "apps/server/data/hive.sqlite": "db\n",
    "apps/server/scripts/sync-skill.ts": "x\n",
  };
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  return root;
}

/** 假装跑了一遍完整构建：产物写出来，开头结尾各记一次 */
function fakeBuild(root: string, during?: () => void) {
  beginBuild(root);
  for (const rel of BUILD_OUTPUTS) {
    if (rel.endsWith("/skills")) write(root, `${rel}/superhive/SKILL.md`, "# skill\n");
    else write(root, rel, `built ${Date.now()}\n`);
  }
  during?.();
  return endBuild(root);
}

describe("collectBuildInputs", () => {
  it("只算构建会读的源码，按路径排好；测试、依赖、构建产物、点开头的不算", () => {
    const root = fakeRepo();
    expect(Object.keys(collectBuildInputs(root))).toEqual([
      "apps/server/src/app.ts",
      "apps/server/tsconfig.json",
      "apps/web/index.html",
      "apps/web/public/favicon.svg",
      "apps/web/src/main.tsx",
      "apps/web/vite.config.ts",
      "packages/protocol/src/index.ts",
      "packages/superhive/package.json",
      "packages/superhive/src/cli.ts",
      "pnpm-lock.yaml",
      "skills/superhive/SKILL.md",
      "tsconfig.base.json",
    ]);
  });

  it("superhive 自己的构建产物（dist、web、skills）和构建记录不算源码", () => {
    const root = fakeRepo();
    const before = collectBuildInputs(root);
    fakeBuild(root);
    expect(existsSync(path.join(root, STAMP_FILE))).toBe(true);
    expect(collectBuildInputs(root)).toEqual(before);
  });
});

describe("buildStatus", () => {
  it("完整构建过、源码没动：不用重新构建", () => {
    const root = fakeRepo();
    expect(fakeBuild(root)).toEqual({ recorded: true });
    expect(buildStatus(root)).toEqual({ fresh: true });
  });

  it("改了源码（比如 Server 的 /health）：要重新构建，并说出改了哪个文件", () => {
    const root = fakeRepo();
    fakeBuild(root);
    write(root, "apps/server/src/app.ts", "export const health = { ok: true, extra: 1 };\n");
    expect(buildStatus(root)).toEqual({
      fresh: false,
      reason: "源码比构建产物新：apps/server/src/app.ts（改了）",
    });
  });

  it("新增、删掉源码文件，网页、skills、依赖锁文件变了，都要重新构建", () => {
    for (const change of [
      (root: string) => write(root, "apps/web/src/new-panel.tsx", "export {};\n"),
      (root: string) => rmSync(path.join(root, "packages/protocol/src/index.ts")),
      (root: string) => write(root, "apps/web/index.html", "<div id=app></div>\n"),
      (root: string) => write(root, "skills/superhive/SKILL.md", "# skill v2\n"),
      (root: string) => write(root, "pnpm-lock.yaml", "lockfileVersion: '9.1'\n"),
    ]) {
      const root = fakeRepo();
      fakeBuild(root);
      change(root);
      expect(buildStatus(root).fresh).toBe(false);
    }
    const root = fakeRepo();
    fakeBuild(root);
    write(root, "apps/web/src/new-panel.tsx", "export {};\n");
    rmSync(path.join(root, "packages/protocol/src/index.ts"));
    expect(buildStatus(root).reason).toBe(
      "源码比构建产物新：apps/web/src/new-panel.tsx（新增）、packages/protocol/src/index.ts（删了）",
    );
  });

  it("改动多时只列前 3 个，再说一共几个", () => {
    const root = fakeRepo();
    fakeBuild(root);
    for (const name of ["a", "b", "c", "d", "e"])
      write(root, `apps/server/src/${name}.ts`, `export const ${name} = 1;\n`);
    expect(buildStatus(root).reason).toBe(
      "源码比构建产物新：apps/server/src/a.ts（新增）、apps/server/src/b.ts（新增）、apps/server/src/c.ts（新增） 等 5 个文件",
    );
  });

  it("只改了测试文件、依赖目录，或者文件只是被重写成同样的内容（切分支又切回来）：不用重新构建", () => {
    const root = fakeRepo();
    fakeBuild(root);
    write(root, "apps/server/src/app.test.ts", "test changed\n");
    write(root, "apps/web/node_modules/react/index.js", "changed\n");
    const app = path.join(root, "apps/server/src/app.ts");
    writeFileSync(app, readFileSync(app));
    utimesSync(app, new Date(), new Date(Date.now() + 60_000));
    expect(buildStatus(root)).toEqual({ fresh: true });
  });

  it("没有构建记录（比如这份 dist 是加记录之前构建的）：要重新构建", () => {
    const root = fakeRepo();
    fakeBuild(root);
    rmSync(path.join(root, STAMP_FILE));
    expect(buildStatus(root)).toEqual({
      fresh: false,
      reason: "没有构建记录，不知道现在的 dist 是用哪份源码构建的",
    });
  });

  it("产物缺了：要重新构建", () => {
    const root = fakeRepo();
    fakeBuild(root);
    rmSync(path.join(root, "packages/superhive/dist/vendor"), { recursive: true });
    expect(buildStatus(root)).toEqual({
      fresh: false,
      reason: "构建产物不全，缺 packages/superhive/dist/vendor/pi/dist/bundle/index.js",
    });
  });

  it("完整构建之后又单独重新生成过某个产物（比如只跑了 build:server）：不再信这条记录", () => {
    const root = fakeRepo();
    fakeBuild(root);
    write(root, "packages/superhive/dist/server/index.js", "built from another checkout\n");
    expect(buildStatus(root)).toEqual({
      fresh: false,
      reason: "packages/superhive/dist/server/index.js 在上次完整构建之后被单独重新生成过",
    });
    // 大小没变、只是重写过一遍也算
    const root2 = fakeRepo();
    fakeBuild(root2);
    const index = path.join(root2, "packages/superhive/web/index.html");
    const { mtime } = statSync(index);
    utimesSync(index, mtime, new Date(mtime.getTime() + 5_000));
    expect(buildStatus(root2).fresh).toBe(false);
  });

  it("构建中途失败（只跑了 begin）：要重新构建", () => {
    const root = fakeRepo();
    fakeBuild(root);
    beginBuild(root);
    expect(buildStatus(root)).toEqual({ fresh: false, reason: "上次构建没有正常做完" });
  });

  it("认不出的记录文件（坏的 JSON、别的版本）当作没有记录", () => {
    for (const content of ["{not json", '{"version": 999, "state": "built"}']) {
      const root = fakeRepo();
      fakeBuild(root);
      writeFileSync(path.join(root, STAMP_FILE), content);
      expect(buildStatus(root).reason).toBe("没有构建记录，不知道现在的 dist 是用哪份源码构建的");
    }
  });
});

describe("endBuild", () => {
  it("构建期间改了源码：不记录，下次照样重新构建", () => {
    const root = fakeRepo();
    const result = fakeBuild(root, () =>
      write(root, "apps/web/src/main.tsx", "export const edited = 1;\n"),
    );
    expect(result).toEqual({
      recorded: false,
      reason: "构建期间源码改了：apps/web/src/main.tsx（改了）",
    });
    expect(existsSync(path.join(root, STAMP_FILE))).toBe(false);
    expect(buildStatus(root).fresh).toBe(false);
  });

  it("没跑 begin 就 end：不记录", () => {
    const root = fakeRepo();
    expect(endBuild(root)).toEqual({
      recorded: false,
      reason: "构建开头没有记下源码指纹（没跑 begin）",
    });
    expect(existsSync(path.join(root, STAMP_FILE))).toBe(false);
  });
});

describe("ensureBuild（桌面端 stage 用）", () => {
  function run(root: string, force = false) {
    const lines: string[] = [];
    const warnings: string[] = [];
    let builds = 0;
    const built = ensureBuild(root, {
      force,
      build: () => {
        builds += 1;
        fakeBuild(root);
      },
      log: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
    });
    return { built, builds, lines, warnings };
  }

  it("改了源码才重新构建，说明原因；没改就直接用，不白白多构建一次", () => {
    const root = fakeRepo();
    expect(run(root)).toMatchObject({
      built: true,
      builds: 1,
      lines: ["[stage] 重新构建 superhive：构建产物不全，缺 packages/superhive/dist/cli.js"],
      warnings: [],
    });
    expect(run(root)).toMatchObject({
      built: false,
      builds: 0,
      lines: ["[stage] superhive 的构建产物和源码一致，不重新构建"],
    });
    write(root, "apps/server/src/app.ts", "export const health = { ok: true, extra: 1 };\n");
    expect(run(root)).toMatchObject({
      built: true,
      builds: 1,
      lines: ["[stage] 重新构建 superhive：源码比构建产物新：apps/server/src/app.ts（改了）"],
      warnings: [],
    });
    expect(run(root).builds).toBe(0);
  });

  it("--rebuild 一律重新构建", () => {
    const root = fakeRepo();
    fakeBuild(root);
    expect(run(root, true)).toMatchObject({
      builds: 1,
      lines: ["[stage] 重新构建 superhive：带了 --rebuild"],
    });
  });

  it("构建完还对不上（构建期间改了源码）时提醒一声", () => {
    const root = fakeRepo();
    const warnings: string[] = [];
    ensureBuild(root, {
      build: () => {
        fakeBuild(root, () => write(root, "apps/server/src/app.ts", "edited during build\n"));
      },
      log: () => {},
      warn: (line) => warnings.push(line),
    });
    expect(warnings).toEqual([
      "[stage] superhive 构建完还是对不上：没有构建记录，不知道现在的 dist 是用哪份源码构建的",
    ]);
  });
});

describe("接进构建流程", () => {
  it("build:distribution 开头 begin、结尾 end（stage、pnpm build、发 npm 包都走它）", () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as {
      scripts: Record<string, string>;
      files: string[];
    };
    const steps = pkg.scripts["build:distribution"]!.split(" && ");
    expect(steps[0]).toBe("node scripts/build-inputs.mjs begin");
    expect(steps.at(-1)).toBe("node scripts/build-inputs.mjs end");
    expect(pkg.scripts.build).toBe("pnpm build:distribution");
    // 记录文件不进 npm 包
    expect(pkg.files).not.toContain(path.basename(STAMP_FILE));
    expect(STAMP_FILE.startsWith("packages/superhive/dist/")).toBe(false);
  });

  it("直接用 node 跑 begin、end 能写出记录（临时目录在链接后面也认得出是直接跑的）", () => {
    const root = fakeRepo();
    const scriptDir = path.join(root, "packages/superhive/scripts");
    mkdirSync(scriptDir, { recursive: true });
    cpSync(SCRIPT, path.join(scriptDir, "build-inputs.mjs"));
    execFileSync(process.execPath, ["scripts/build-inputs.mjs", "begin"], {
      cwd: path.join(root, "packages/superhive"),
    });
    expect(JSON.parse(readFileSync(path.join(root, STAMP_FILE), "utf8"))).toMatchObject({
      state: "building",
    });
    for (const rel of BUILD_OUTPUTS) {
      if (rel.endsWith("/skills")) write(root, `${rel}/superhive/SKILL.md`, "# skill\n");
      else write(root, rel, "built\n");
    }
    execFileSync(process.execPath, [path.join(scriptDir, "build-inputs.mjs"), "end"]);
    expect(buildStatus(root)).toEqual({ fresh: true });
    expect(() =>
      execFileSync(process.execPath, [path.join(scriptDir, "build-inputs.mjs"), "oops"], {
        stdio: "pipe",
      }),
    ).toThrow();
  });
});
