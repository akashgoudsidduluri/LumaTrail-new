// Generates LumaTrail's original artwork (icons + brand wave) as PNGs from source,
// so the repository stays text-only and builds are reproducible. Pure Node, no deps.
import { mkdir, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const NAVY = [10, 18, 38, 255],
  TEAL = [45, 212, 191, 255],
  MINT = [94, 234, 212, 255],
  AMBER = [251, 191, 36, 255],
  CREAM = [255, 251, 235, 255];
function trailPoint(t, S) {
  return [(0.18 + 0.64 * t) * S, (0.72 - 0.52 * t + 0.18 * Math.sin(t * Math.PI)) * S];
}
function iconPixels(size) {
  const SS = 4,
    S = size * SS,
    px = Buffer.alloc(S * S * 4);
  const pts = Array.from({ length: 101 }, (_, i) => trailPoint(i / 100, S));
  const distSeg = (x, y, [ax, ay], [bx, by]) => {
    const dx = bx - ax,
      dy = by - ay,
      L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L)) : 0;
    return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
  };
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const r = S * 0.22,
        cx = Math.max(r, Math.min(S - r, x)),
        cy = Math.max(r, Math.min(S - r, y));
      let c = Math.hypot(x - cx, y - cy) <= r || (x >= r && x <= S - r) || (y >= r && y <= S - r) ? NAVY : [0, 0, 0, 0];
      if (c[3]) {
        let d = Infinity;
        for (let i = 0; i < 100; i += 2) d = Math.min(d, distSeg(x, y, pts[i], pts[i + 1]));
        if (d < S * 0.045) c = TEAL;
        if (d < S * 0.027) c = MINT;
        for (const [t, rr] of [
          [0.15, 0.028],
          [0.38, 0.034],
          [0.62, 0.04],
        ]) {
          const [pxx, pyy] = trailPoint(t, S);
          if (Math.hypot(x - pxx, y - pyy) < rr * S) c = TEAL;
        }
        const [hx, hy] = pts[100];
        if (Math.hypot(x - hx, y - hy) < S * 0.085) c = AMBER;
        if (Math.hypot(x - hx, y - hy) < S * 0.038) c = CREAM;
      }
      px.set(c, (y * S + x) * 4);
    }
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0, 0];
      for (let dy = 0; dy < SS; dy++)
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * S + x * SS + dx) * 4;
          for (let k = 0; k < 4; k++) acc[k] += px[i + k] / (SS * SS);
        }
      out.set(acc.map(Math.round), (y * size + x) * 4);
    }
  return png(size, size, out);
}
function wavePixels(w, h) {
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const t = y / h;
      let c = [Math.round(10 + 8 * t), Math.round(18 + 30 * t), Math.round(38 + 40 * t), 255];
      const wy = h * 0.55 + h * 0.3 * Math.sin((x / w) * Math.PI * 2);
      if (Math.abs(y - wy) < 3) c = TEAL;
      px.set(c, (y * w + x) * 4);
    }
  return png(w, h, px);
}
async function put(rel, data) {
  const p = join(root, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, data);
}
for (const s of [16, 32, 48, 128]) {
  await put(`public/icon-${s}.png`, iconPixels(s));
  await put(`reader/icons/icon${s}.png`, iconPixels(s));
}
// 128 included (.30.1 P1-6): the PWA manifest references icon-128.png, so
// a fresh checkout must regenerate it, not only the packaged packet.
for (const s of [128, 192, 512]) await put(`apps/reader-pwa/icon-${s}.png`, iconPixels(s));
await put('public/brand/wave.png', wavePixels(800, 450));
await put('public/brand/panel-wave.png', wavePixels(800, 120));
console.log('generated LumaTrail icons + brand wave');
