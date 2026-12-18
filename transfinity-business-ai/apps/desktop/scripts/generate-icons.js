'use strict';
/**
 * Draws the application icons programmatically (original artwork: a glowing orb with an
 * infinity loop) and writes real PNG and ICO files into ./build. No third-party artwork and no
 * image library: the PNG encoder below only needs zlib.
 *
 *   build/icon.png            512×512  (electron-builder, window icon)
 *   build/icon.ico            16…256   (Windows executable, installer, tray)
 *   build/tray.png, tray@2x.png        (tray, normal)
 *   build/tray-attention.png (+@2x)    (tray, approvals waiting)
 *   build/tray-offline.png (+@2x)      (tray, signed out / offline)
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT = path.join(__dirname, '..', 'build');

// ---------------------------------------------------------------- PNG / ICO encoders
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** @param {Uint8Array} rgba width*height*4 */
function encodePng(rgba, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** ICO container with PNG-compressed entries (supported since Windows Vista). */
function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(e.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

// ---------------------------------------------------------------- drawing
const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (edge0, edge1, x) => {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

const PALETTES = {
  normal: { inner: [56, 214, 255], outer: [91, 76, 255], deep: [18, 16, 68], stroke: [255, 255, 255] },
  attention: { inner: [255, 214, 102], outer: [255, 140, 26], deep: [92, 38, 4], stroke: [255, 255, 255] },
  offline: { inner: [150, 160, 180], outer: [92, 100, 122], deep: [34, 38, 52], stroke: [236, 240, 248] },
};

/** Sampled lemniscate (infinity loop) in unit coordinates, centred on 0,0, half-width `a`. */
function lemniscate(a) {
  const pts = [];
  for (let i = 0; i < 360; i++) {
    const t = (i / 360) * Math.PI * 2;
    const d = 1 + Math.sin(t) * Math.sin(t);
    pts.push([(a * Math.cos(t)) / d, (a * Math.sin(t) * Math.cos(t)) / d]);
  }
  return pts;
}

/**
 * Colour of one sample at unit coordinates (x,y in -1…1). Returns premultiplied-free [r,g,b,a].
 */
function shade(x, y, palette, loop, strokeWidth) {
  const r = Math.hypot(x, y);
  const edge = 0.94;
  if (r > edge + 0.02) return [0, 0, 0, 0];
  // body: radial gradient with the light source top-left
  const lx = x + 0.32;
  const ly = y + 0.38;
  const lr = clamp01(Math.hypot(lx, ly) / 1.45);
  let cr = mix(palette.inner[0], palette.outer[0], smooth(0, 0.75, lr));
  let cg = mix(palette.inner[1], palette.outer[1], smooth(0, 0.75, lr));
  let cb = mix(palette.inner[2], palette.outer[2], smooth(0, 0.75, lr));
  const dark = smooth(0.55, 1.05, lr);
  cr = mix(cr, palette.deep[0], dark);
  cg = mix(cg, palette.deep[1], dark);
  cb = mix(cb, palette.deep[2], dark);
  // thin bright rim
  const rim = smooth(edge - 0.1, edge - 0.02, r) * 0.35;
  cr = mix(cr, 255, rim);
  cg = mix(cg, 255, rim);
  cb = mix(cb, 255, rim);
  // infinity loop
  let dmin = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const dx = x - loop[i][0];
    const dy = y - loop[i][1];
    const d = dx * dx + dy * dy;
    if (d < dmin) dmin = d;
  }
  const s = 1 - smooth(strokeWidth * 0.8, strokeWidth * 1.15, Math.sqrt(dmin));
  cr = mix(cr, palette.stroke[0], s);
  cg = mix(cg, palette.stroke[1], s);
  cb = mix(cb, palette.stroke[2], s);
  const alpha = 1 - smooth(edge - 0.015, edge + 0.015, r);
  return [cr, cg, cb, alpha];
}

function drawIcon(size, variant = 'normal') {
  const palette = PALETTES[variant];
  const ss = size <= 32 ? 6 : size <= 64 ? 4 : 3; // supersampling
  const loop = lemniscate(0.6);
  const strokeWidth = size <= 24 ? 0.115 : size <= 48 ? 0.095 : 0.075;
  const out = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = ((px + (sx + 0.5) / ss) / size) * 2 - 1;
          const y = ((py + (sy + 0.5) / ss) / size) * 2 - 1;
          const c = shade(x, y, palette, loop, strokeWidth);
          r += c[0] * c[3];
          g += c[1] * c[3];
          b += c[2] * c[3];
          a += c[3];
        }
      }
      const o = (py * size + px) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
        out[o + 3] = Math.round((a / (ss * ss)) * 255);
      }
    }
  }
  return out;
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const written = [];
  const write = (name, data) => {
    fs.writeFileSync(path.join(OUT, name), data);
    written.push(`${name} (${data.length} bytes)`);
  };

  write('icon.png', encodePng(drawIcon(512), 512, 512));
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  write('icon.ico', encodeIco(icoSizes.map((size) => ({ size, png: encodePng(drawIcon(size), size, size) }))));
  for (const variant of ['normal', 'attention', 'offline']) {
    const base = variant === 'normal' ? 'tray' : `tray-${variant}`;
    write(`${base}.png`, encodePng(drawIcon(16, variant), 16, 16));
    write(`${base}@2x.png`, encodePng(drawIcon(32, variant), 32, 32));
  }
  if (require.main === module) console.log(`Icons written to ${OUT}:\n  ${written.join('\n  ')}`);
  return written;
}

if (require.main === module) main();

module.exports = { encodePng, encodeIco, drawIcon, crc32, main };
