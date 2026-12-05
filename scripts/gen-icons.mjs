#!/usr/bin/env node
/**
 * Generate Mina Android mipmap launcher icons (#FAF6F2 warm ivory tile + #E15B64 coral-rose heart & sparkle).
 * Uses only Node built-ins (no native dependencies).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const RES_DIR = path.resolve('src/main/res');

const DENSITIES = [
  { dir: 'mipmap-mdpi', size: 48 },
  { dir: 'mipmap-hdpi', size: 72 },
  { dir: 'mipmap-xhdpi', size: 96 },
  { dir: 'mipmap-xxhdpi', size: 144 },
  { dir: 'mipmap-xxxhdpi', size: 192 },
];

const BG = [250, 246, 242];    // #FAF6F2 warm ivory
const CORAL = [225, 91, 100];  // #E15B64 coral-rose

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function heartField(px, py, size) {
  const scale = size * 0.255;
  const x = (px - size * 0.48) / scale;
  const y = (size * 0.53 - py) / scale;
  const a = x * x + y * y - 1;
  return a * a * a - x * x * y * y * y;
}

function sparkleField(px, py, size) {
  const sx = size * 0.77;
  const sy = size * 0.25;
  const r = size * 0.085;
  const dx = Math.abs(px - sx) / r;
  const dy = Math.abs(py - sy) / r;
  // 4-point astroid star: x^(2/3) + y^(2/3) <= 1
  return Math.pow(dx, 0.65) + Math.pow(dy, 0.65) - 1;
}

function renderIcon(size, round) {
  const buf = Buffer.alloc(size * size * 4);
  const subs = 4;
  const invSubs2 = 1 / (subs * subs);
  const radius = size * 0.48;
  const cx = size * 0.5;
  const cy = size * 0.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let emblemCov = 0;
      let circleCov = 0;
      let minField = Infinity;

      for (let sy = 0; sy < subs; sy++) {
        for (let sx = 0; sx < subs; sx++) {
          const px = x + (sx + 0.5) / subs;
          const py = y + (sy + 0.5) / subs;

          const fh = heartField(px, py, size);
          const fs = sparkleField(px, py, size);
          const f = Math.min(fh, fs);
          if (f <= 0) emblemCov += 1;
          if (fh < minField) minField = fh;

          if (round) {
            const dx = px - cx;
            const dy = py - cy;
            if (dx * dx + dy * dy <= radius * radius) {
              circleCov += 1;
            }
          } else {
            circleCov += 1;
          }
        }
      }

      emblemCov *= invSubs2;
      circleCov *= invSubs2;

      const glow = minField > 0 ? Math.exp(-minField * 3.8) * 0.12 : 0;
      const mix = Math.min(1, emblemCov + glow * (1 - emblemCov));

      const r = Math.round(BG[0] * (1 - mix) + CORAL[0] * mix);
      const g = Math.round(BG[1] * (1 - mix) + CORAL[1] * mix);
      const b = Math.round(BG[2] * (1 - mix) + CORAL[2] * mix);
      const a = Math.round(255 * circleCov);

      const idx = (y * size + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }

  return encodePng(size, size, buf);
}

for (const { dir, size } of DENSITIES) {
  const outDir = path.join(RES_DIR, dir);
  fs.mkdirSync(outDir, { recursive: true });

  const squarePath = path.join(outDir, 'ic_launcher.png');
  const roundPath = path.join(outDir, 'ic_launcher_round.png');

  fs.writeFileSync(squarePath, renderIcon(size, false));
  fs.writeFileSync(roundPath, renderIcon(size, true));
  console.log(`Generated ${dir}/ic_launcher.png & ic_launcher_round.png (${size}x${size})`);
}
