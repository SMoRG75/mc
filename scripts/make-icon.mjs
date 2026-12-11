// Draws images/icon.png, the Marketplace icon: two panes, the active one lit.
//
//   node scripts/make-icon.mjs
//
// Sample each rounded rectangle 8 x 8 times per pixel for smooth edges.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

const SIZE = 128;
const SAMPLES = 8;

const BACKGROUND = [7, 14, 39];
const ACTIVE_TEXT = [252, 252, 255];
const INACTIVE_TEXT = [144, 209, 255];

function gradient(top, bottom) {
  return (y) => {
    const t = Math.max(0, Math.min(1, (y - 19) / 90));
    return top.map((value, i) => value + (bottom[i] - value) * t);
  };
}

const MINT = gradient([94, 249, 174], [0, 237, 216]);
const BLUE = gradient([50, 201, 255], [0, 139, 255]);

/** A rounded rectangle: [x0, x1) × [y0, y1), corners of radius r. */
const rect = (x0, y0, x1, y1, r) => ({ x0, y0, x1, y1, r });

function inside({ x0, y0, x1, y1, r }, x, y) {
  if (x < x0 || x >= x1 || y < y0 || y >= y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

const layers = [];
const fill = (shape, color) => layers.push({ shape, color });
const frame = (outer, stroke, color) => layers.push({
  shape: outer,
  hole: rect(outer.x0 + stroke, outer.y0 + stroke, outer.x1 - stroke, outer.y1 - stroke, Math.max(outer.r - stroke, 0)),
  color,
});

fill(rect(4, 4, 124, 124, 20), BACKGROUND);
frame(rect(13, 19, 62.5, 109, 10), 5, MINT);
frame(rect(65.5, 19, 115, 109, 10), 5, BLUE);

[33, 24, 33, 24].forEach((width, row) => {
  const top = 35.5 + row * 16.5;
  fill(rect(74, top, 74 + width, top + 7, 3.5), INACTIVE_TEXT);
  if (row === 1) {
    // Selected file in the active pane.
    fill(rect(20, top - 2, 55, top + 9, 4), [87, 249, 166]);
    fill(rect(25, top + 1.75, 43, top + 5.25, 1.75), BACKGROUND);
  } else {
    fill(rect(21, top, row === 2 ? 47.5 : 54, top + 7, 3.5), ACTIVE_TEXT);
  }
});

const pixels = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    // Each layer's coverage of the pixel, put over what is below it.
    let [r, g, b, a] = [0, 0, 0, 0];
    for (const { shape, hole, color } of layers) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const px = x + (sx + 0.5) / SAMPLES;
          const py = y + (sy + 0.5) / SAMPLES;
          if (inside(shape, px, py) && !(hole && inside(hole, px, py))) hits++;
        }
      }
      const cover = hits / (SAMPLES * SAMPLES);
      if (cover === 0) continue;
      const rgb = typeof color === 'function' ? color(y + 0.5) : color;
      const out = cover + a * (1 - cover);
      [r, g, b] = [r, g, b].map((v, i) => (rgb[i] * cover + v * a * (1 - cover)) / out);
      a = out;
    }
    pixels.set([r, g, b, a * 255].map(Math.round), (y * SIZE + x) * 4);
  }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'images', 'icon.png');
fs.writeFileSync(target, png(SIZE, SIZE, pixels));
console.log(`Wrote ${path.relative(root, target)}`);

/** An 8-bit RGBA PNG, no filtering. */
function png(width, height, rgba) {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = table[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
