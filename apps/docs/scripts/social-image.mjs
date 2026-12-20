import sharp from "sharp";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const mark = await readFile(new URL("../src/assets/hive-mark.svg", import.meta.url), "utf8");
const embeddedMark = Buffer.from(
  mark.replace('<g stroke="currentColor"', '<g color="#0d0d0d" stroke="currentColor"'),
).toString("base64");

for (const name of ["social-card", "social-card.en"]) {
  const card = await readFile(new URL(`../src/assets/${name}.svg`, import.meta.url), "utf8");
  const image = card.replace(
    'href="hive-mark.svg"',
    `href="data:image/svg+xml;base64,${embeddedMark}"`,
  );
  const output = fileURLToPath(new URL(`../public/${name}.png`, import.meta.url));
  const render = sharp(Buffer.from(image));
  // 保留 ImgBot 已压缩的另一种语言的图片，像素没变就不重写。
  if (existsSync(output)) {
    const previous = await sharp(output).ensureAlpha().raw().toBuffer();
    if (previous.equals(await render.clone().ensureAlpha().raw().toBuffer())) continue;
  }
  await render.png().toFile(output);
  console.log(`Generated public/${name}.png (1200 × 630)`);
}
