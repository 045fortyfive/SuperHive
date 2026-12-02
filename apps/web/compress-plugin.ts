import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { Logger, Plugin } from "vite";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** 文本类和 wasm 才压；图片、字体这类本来就压过 */
const COMPRESSIBLE = /\.(?:js|mjs|cjs|css|html|svg|json|webmanifest|txt|xml|wasm)$/i;
/** 太小的文件压了省不了几个字节，还多两个文件 */
const MIN_BYTES = 1024;
const COMPRESSED = /\.(?:br|gz)$/;

/**
 * 给目录里每个文本文件旁边放一份 .br 和 .gz。Server 的 fastifyStatic 开了 preCompressed，
 * 按浏览器的 Accept-Encoding 直接发压好的文件，运行时不用再算。
 * 压完不比原文件小 10% 的不放，Server 照发原文件。
 * 先写临时文件再改名：运行中重新构建时，Server 不会读到写了一半的 .br
 */
export async function precompressDir(dir: string): Promise<{ files: number; written: number }> {
  const entries = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  const present = new Set(entries);
  // 原文件已经没了的旧 .br / .gz 删掉：Server 会先找压缩文件，留着的话旧哈希的地址还能取到旧内容。
  // 只认我们压出来的那种（x.js.br、x.css.gz），public 里放的 foo.tar.gz 这类不动
  await Promise.all(
    entries
      .filter((file) => {
        const original = file.replace(COMPRESSED, "");
        return original !== file && COMPRESSIBLE.test(original) && !present.has(original);
      })
      .map((file) => rm(file, { force: true })),
  );
  const files = entries.filter((file) => COMPRESSIBLE.test(file));
  let written = 0;
  await Promise.all(
    files.map(async (file) => {
      const source = await readFile(file);
      const variants: Array<[string, Promise<Buffer>]> = [
        [
          ".br",
          brotli(source, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
              [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
              [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
            },
          }),
        ],
        [".gz", gzipAsync(source, { level: constants.Z_BEST_COMPRESSION })],
      ];
      for (const [extension, pending] of variants) {
        const target = file + extension;
        const compressed = await pending;
        if (source.length < MIN_BYTES || compressed.length > source.length * 0.9) {
          // 上一次构建留下的旧压缩文件不能留着，否则 Server 会发出和原文件对不上的内容
          await rm(target, { force: true });
          continue;
        }
        const temporary = `${target}.${process.pid}.tmp`;
        await writeFile(temporary, compressed);
        await rename(temporary, target);
        written += 1;
      }
    }),
  );
  return { files: files.length, written };
}

/** 构建结束后给产物目录预压缩（只在 vite build 时跑，开发服务器不用） */
export function hivePrecompress(): Plugin {
  let outDir: string;
  let logger: Logger;
  return {
    name: "hive-precompress",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      logger = config.logger;
    },
    async closeBundle() {
      if (!(await stat(outDir).catch(() => undefined))?.isDirectory()) return;
      const started = Date.now();
      const { files, written } = await precompressDir(outDir);
      logger.info(`precompressed ${files} files: ${written} .br/.gz in ${Date.now() - started}ms`);
    },
  };
}
