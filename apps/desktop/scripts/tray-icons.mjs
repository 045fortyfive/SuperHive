#!/usr/bin/env node
/**
 * 生成托盘（macOS 是菜单栏）图标：build/trayTemplate*.png（macOS 模板图，黑色加透明度，系统按深浅色自己染）
 * 和 build/tray*.png（Windows / Linux，带颜色）。图形是应用图标里的蜂巢外框加中间的点，小尺寸下去掉内圈。
 * 不依赖任何图像库：按距离算覆盖率（4×4 超采样抗锯齿），zlib 压成 PNG。图标改了才需要重跑，生成的文件随源码提交。
 *
 * 用法：node scripts/tray-icons.mjs
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const buildDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../build");

/** 48×48 坐标里的蜂巢外框（同 build/icon.svg） */
const HEX = [
  [24, 3],
  [42, 13.5],
  [42, 34.5],
  [24, 45],
  [6, 34.5],
  [6, 13.5],
];

function segmentDistance(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** 这个点（48×48 坐标）在不在图形上 */
function inside(x, y, stroke, dot) {
  if (Math.hypot(x - 24, y - 24) <= dot) return true;
  for (let i = 0; i < HEX.length; i += 1) {
    if (segmentDistance(x, y, HEX[i], HEX[(i + 1) % HEX.length]) <= stroke / 2) return true;
  }
  return false;
}

/** 从蓝到橙的对角渐变（同 build/icon.svg 的 #g） */
function gradient(x, y) {
  const t = Math.max(0, Math.min(1, (x + y - 12) / 72));
  const from = [0x2b, 0x8f, 0xf0];
  const to = [0xe5, 0x94, 0x0f];
  return from.map((value, index) => Math.round(value + (to[index] - value) * t));
}

function render(size, template) {
  const unit = 48 / size;
  // 线宽和点按像素定：16px 时线宽 1.6px、点半径 2px，放大时等比
  const stroke = 1.6 * (size / 16) * unit;
  const dot = 2 * (size / 16) * unit;
  const samples = 4;
  const rows = [];
  for (let py = 0; py < size; py += 1) {
    const row = Buffer.alloc(1 + size * 4);
    for (let px = 0; px < size; px += 1) {
      let hit = 0;
      for (let sy = 0; sy < samples; sy += 1)
        for (let sx = 0; sx < samples; sx += 1) {
          const x = (px + (sx + 0.5) / samples) * unit;
          const y = (py + (sy + 0.5) / samples) * unit;
          if (inside(x, y, stroke, dot)) hit += 1;
        }
      const alpha = Math.round((hit / (samples * samples)) * 255);
      const [r, g, b] = template ? [0, 0, 0] : gradient((px + 0.5) * unit, (py + 0.5) * unit);
      row.set([r, g, b, alpha], 1 + px * 4);
    }
    rows.push(row);
  }
  return png(size, size, Buffer.concat(rows));
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(width, height, raw) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8); // 每通道 8 位
  header.writeUInt8(6, 9); // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// macOS 菜单栏图标 18pt；Windows 托盘 16px、Linux 一般 22～24px：按 @2x 给高分屏
const outputs = [
  ["trayTemplate.png", 18, true],
  ["trayTemplate@2x.png", 36, true],
  ["tray.png", 16, false],
  ["tray@2x.png", 32, false],
];
for (const [name, size, template] of outputs) {
  writeFileSync(path.join(buildDir, name), render(size, template));
  console.log(`[tray-icons] ${name} ${size}×${size}`);
}
