import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build } from "vite";
import { afterEach, expect, it } from "vitest";
import { hivePrecompress, precompressDir } from "./compress-plugin";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function tempDir(): string {
  root = mkdtempSync(path.join(tmpdir(), "hive-precompress-"));
  return root;
}

it("给文本文件旁边放能解回原文的 .br 和 .gz，小文件和图片不放", async () => {
  const dir = tempDir();
  const script = "export const hive = 'hive';\n".repeat(400);
  const css = "body { color: red; }\n".repeat(400);
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "assets/main-abc.js"), script);
  writeFileSync(path.join(dir, "assets/main-abc.css"), css);
  writeFileSync(path.join(dir, "index.html"), `<!doctype html>${"<p>hive</p>".repeat(200)}`);
  writeFileSync(path.join(dir, "tiny.js"), "x()");
  writeFileSync(path.join(dir, "logo.png"), Buffer.alloc(4096, 1));

  await precompressDir(dir);

  expect(
    brotliDecompressSync(readFileSync(path.join(dir, "assets/main-abc.js.br"))).toString(),
  ).toBe(script);
  expect(gunzipSync(readFileSync(path.join(dir, "assets/main-abc.js.gz"))).toString()).toBe(script);
  expect(
    brotliDecompressSync(readFileSync(path.join(dir, "assets/main-abc.css.br"))).toString(),
  ).toBe(css);
  expect(existsSync(path.join(dir, "index.html.br"))).toBe(true);
  expect(existsSync(path.join(dir, "index.html.gz"))).toBe(true);
  for (const skipped of ["tiny.js.br", "tiny.js.gz", "logo.png.br", "logo.png.gz"]) {
    expect(existsSync(path.join(dir, skipped)), skipped).toBe(false);
  }
});

it("删掉原文件已经没了、或已经不值得压的旧压缩文件，别的 .gz 不动", async () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "assets/index-old.js.br"), "stale");
  writeFileSync(path.join(dir, "assets/index-old.js.gz"), "stale");
  writeFileSync(path.join(dir, "boot-theme.js"), "short");
  writeFileSync(path.join(dir, "boot-theme.js.br"), "stale");
  writeFileSync(path.join(dir, "release.tar.gz"), "archive");

  await precompressDir(dir);

  expect(existsSync(path.join(dir, "assets/index-old.js.br"))).toBe(false);
  expect(existsSync(path.join(dir, "assets/index-old.js.gz"))).toBe(false);
  expect(existsSync(path.join(dir, "boot-theme.js.br"))).toBe(false);
  expect(readFileSync(path.join(dir, "release.tar.gz"), "utf8")).toBe("archive");
});

it("vite build 结束后产物（含 public 里复制的文件）都有压缩版本", async () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, "public"));
  writeFileSync(path.join(dir, "public/boot-theme.js"), "document.title = 'hive';\n".repeat(100));
  writeFileSync(
    path.join(dir, "index.html"),
    `<!doctype html><script src="/boot-theme.js"></script><script type="module" src="/main.js"></script>${"<p>hive</p>".repeat(100)}`,
  );
  writeFileSync(
    path.join(dir, "main.js"),
    Array.from({ length: 300 }, (_, i) => `console.log("line ${i}");`).join("\n"),
  );

  await build({ root: dir, configFile: false, logLevel: "silent", plugins: [hivePrecompress()] });

  const out = path.join(dir, "dist");
  const scripts = readdirSync(path.join(out, "assets")).filter((name) => name.endsWith(".js"));
  expect(scripts).toHaveLength(1);
  const [script] = scripts;
  for (const file of ["index.html", "boot-theme.js", `assets/${script}`]) {
    const original = readFileSync(path.join(out, file), "utf8");
    expect(brotliDecompressSync(readFileSync(path.join(out, `${file}.br`))).toString(), file).toBe(
      original,
    );
    expect(gunzipSync(readFileSync(path.join(out, `${file}.gz`))).toString(), file).toBe(original);
  }
});
