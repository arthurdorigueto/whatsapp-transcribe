// Regenerates apps/extension/public/icons/{16,32,48,96,128}.png from assets/icon.svg
// using headless Chrome (no dependencies). Usage:
//   CHROME=/path/to/chrome node apps/extension/scripts/build-icons.mjs
// The PNGs are committed; CI does not run this.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateSync, inflateSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((entry) => typeof entry === 'string' && entry !== '');
const chrome = candidates.find((entry) => existsSync(entry));
if (chrome === undefined) {
  throw new Error(`Chrome not found. Set CHROME=/path/to/chrome (tried: ${candidates.join(', ')}).`);
}
const svg = readFileSync(join(root, 'assets/icon.svg'), 'utf8');
const out = join(root, 'public/icons');
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), 'icons-'));

// Headless Chrome adds window chrome to `--window-size`, so a small window gives
// a viewport smaller than the icon (96 and 128 px came out blank or cut). Render
// in a big window with the icon in the top-left corner and crop that corner.
const WINDOW = 1000;

function readPng(buffer) {
  let pos = 8;
  let width = 0;
  let height = 0;
  const data = [];
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('latin1', pos + 4, pos + 8);
    const body = buffer.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 6 || body[12] !== 0) throw new Error('expected 8-bit RGBA, not interlaced');
    }
    if (type === 'IDAT') data.push(body);
    pos += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const cur = raw[y * (stride + 1) + 1 + x];
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
      let value;
      if (filter === 0) value = cur;
      else if (filter === 1) value = cur + left;
      else if (filter === 2) value = cur + up;
      else if (filter === 3) value = cur + ((left + up) >> 1);
      else {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value = cur + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      }
      pixels[y * stride + x] = value & 255;
    }
  }
  return { width, height, pixels };
}

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, tail]);
}

function cropTopLeft({ width, pixels }, size) {
  const rows = [];
  for (let y = 0; y < size; y++) {
    rows.push(Buffer.from([0]), pixels.subarray(y * width * 4, y * width * 4 + size * 4));
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [16, 32, 48, 96, 128]) {
  const page = join(tmp, `${size}.html`);
  const shot = join(tmp, `shot-${size}.png`);
  writeFileSync(
    page,
    `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
  );
  execFileSync(chrome, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox',
    `--user-data-dir=${join(tmp, 'profile')}`,
    '--default-background-color=00000000',
    `--window-size=${WINDOW},${WINDOW}`,
    `--screenshot=${shot}`,
    `file://${page}`,
  ], { stdio: 'ignore' });
  const decoded = readPng(readFileSync(shot));
  writeFileSync(join(out, `${size}.png`), cropTopLeft(decoded, size));
  console.log(`wrote ${size}.png`);
}
rmSync(tmp, { recursive: true, force: true });
