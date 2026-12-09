/**
 * Zero-dependency supersampled PNG icon generator for TabSocket.
 * Renders the Obsidian Neon (dark mode) and Porcelain Indigo (light mode)
 * Plug-In Tab marks at 16, 32, 48, and 128px matching icons/logo-dark.svg
 * and icons/logo-light.svg.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(process.cwd(), 'icons');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter None
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const mix = (a, b, t) => a + (b - a) * t;
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mixRgb = (c1, c2, t) => [mix(c1[0], c2[0], t), mix(c1[1], c2[1], t), mix(c1[2], c2[2], t)];
const grad3 = (c1, c2, c3, m, t) =>
  t < m ? mixRgb(c1, c2, clamp(t / m, 0, 1)) : mixRgb(c2, c3, clamp((t - m) / (1 - m), 0, 1));

function blendOver(dst, src, a) {
  const sa = clamp(a, 0, 1);
  if (sa <= 0) return dst;
  const da = dst[3];
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return [0, 0, 0, 0];
  return [
    (src[0] * sa + dst[0] * da * (1 - sa)) / outA,
    (src[1] * sa + dst[1] * da * (1 - sa)) / outA,
    (src[2] * sa + dst[2] * da * (1 - sa)) / outA,
    outA,
  ];
}

function sdRoundRect(x, y, x0, y0, w, h, r) {
  const cx = x0 + w / 2;
  const cy = y0 + h / 2;
  const qx = Math.abs(x - cx) - (w / 2 - r);
  const qy = Math.abs(y - cy) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdPoly(px, py, pts) {
  let d2 = Infinity;
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = pts[j][0];
    const ay = pts[j][1];
    const bx = pts[i][0];
    const by = pts[i][1];
    const ex = bx - ax;
    const ey = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1);
    const dx = wx - ex * t;
    const dy = wy - ey * t;
    const dist2 = dx * dx + dy * dy;
    if (dist2 < d2) d2 = dist2;
    if ((ay > py) !== (by > py) && px < ax + ((py - ay) * (bx - ax)) / (by - ay)) {
      inside = !inside;
    }
  }
  return (inside ? -1 : 1) * Math.sqrt(d2);
}

function sampleQuad(p0, p1, p2, steps = 14) {
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push([
      u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}

function sampleCubic(p0, p1, p2, p3, steps = 18) {
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

// Vector geometry in 128x128 design coordinates (mirrors icons/logo-*.svg)
const TAB_MAIN = [
  [20, 33],
  ...sampleQuad([20, 33], [20, 22], [31, 22]),
  [53, 22],
  ...sampleCubic([53, 22], [60, 22], [61, 34], [69, 34]),
  [97, 34],
  ...sampleQuad([97, 34], [108, 34], [108, 45]),
  [108, 64],
  ...sampleQuad([108, 64], [108, 75], [97, 75]),
  [90, 75],
  ...sampleQuad([90, 75], [85, 75], [85, 70]),
  [85, 59],
  ...sampleQuad([85, 59], [85, 48], [74, 48]),
  [54, 48],
  ...sampleQuad([54, 48], [43, 48], [43, 59]),
  [43, 70],
  ...sampleQuad([43, 70], [43, 75], [38, 75]),
  [31, 75],
  ...sampleQuad([31, 75], [20, 75], [20, 64]),
];

const TAB_BACK = [
  [61, 37],
  [61, 29],
  ...sampleQuad([61, 29], [61, 24], [66, 24]),
  [90, 24],
  ...sampleQuad([90, 24], [96, 24], [98, 30]),
  [100, 37],
];

const PLUG_BODY = [
  [45, 82],
  ...sampleQuad([45, 82], [45, 77.5], [49.5, 77.5]),
  [78.5, 77.5],
  ...sampleQuad([78.5, 77.5], [83, 77.5], [83, 82]),
  [83, 84],
  ...sampleCubic([83, 84], [83, 94], [75, 98.5], [64, 98.5]),
  ...sampleCubic([64, 98.5], [53, 98.5], [45, 94], [45, 84]),
];

const C = {
  dark1: hex('#161c36'),
  dark2: hex('#090c18'),
  light1: hex('#ffffff'),
  light2: hex('#edf2ff'),
  deepIndigo: hex('#1e1b4b'),
  slateInk: hex('#0f172a'),
  indigo: hex('#4f46e5'),
  brightIndigo: hex('#6366f1'),
  lightIndigo: hex('#818cf8'),
  cyan: hex('#22d3ee'),
  emeraldCyan: hex('#06b6d4'),
  deepCyan: hex('#0891b2'),
  brightCyan: hex('#67e8f9'),
  ice: hex('#cffafe'),
  paleBlue: hex('#e0f2fe'),
  white: [255, 255, 255],
};

function sdProngs(x, y) {
  return Math.min(
    sdRoundRect(x, y, 50.5, 55, 8.5, 25, 4.25),
    sdRoundRect(x, y, 69, 55, 8.5, 25, 4.25),
  );
}

function sampleDark(x, y) {
  const dTile = sdRoundRect(x, y, 4, 4, 120, 120, 28);
  if (dTile > 0) return [0, 0, 0, 0];

  const t = clamp((x - 10 + (y - 8)) / 220, 0, 1);
  let col = [...mixRgb(C.dark1, C.dark2, t), 1];

  const hIndigo = Math.hypot((x - 64) / 64, (y - 53) / 56);
  col = blendOver(col, C.indigo, 0.38 * Math.pow(clamp(1 - hIndigo, 0, 1), 1.5));

  const hCyan = Math.hypot((x - 64) / 34, (y - 69) / 30);
  col = blendOver(col, C.cyan, 0.56 * Math.pow(clamp(1 - hCyan, 0, 1), 1.55));

  if (dTile >= -2.6) {
    const tr = clamp((x - 8 + (y - 8)) / 220, 0, 1);
    const rimCol = grad3(C.cyan, C.brightIndigo, C.cyan, 0.55, tr);
    const rimA =
      (tr < 0.55 ? mix(0.95, 0.74, tr / 0.55) : mix(0.74, 0.45, (tr - 0.55) / 0.45)) *
      smoothstep(-2.6, -0.8, dTile);
    col = blendOver(col, rimCol, rimA);
  }

  if (sdPoly(x, y, TAB_BACK) <= 0) {
    col = blendOver(col, C.lightIndigo, 0.34);
  }

  if (sdPoly(x, y, TAB_MAIN) <= 0) {
    const tt = clamp(((x - 20) * 0.4 + (y - 22) * 1.1) / 86, 0, 1);
    col = blendOver(col, mixRgb(C.white, C.paleBlue, tt), 1);
    if (sdRoundRect(x, y, 28.5, 28.5, 20, 4.5, 2.25) <= 0) {
      col = blendOver(col, mixRgb(C.emeraldCyan, C.indigo, clamp((x - 28.5) / 20, 0, 1)), 0.92);
    }
  }

  if (sdProngs(x, y) <= 0) {
    col = blendOver(col, mixRgb(C.ice, C.cyan, clamp((y - 55) / 24, 0, 1)), 1);
  }

  const dBody = sdPoly(x, y, PLUG_BODY);
  const dStem = sdRoundRect(x, y, 59.5, 95, 9, 11.5, 4.5);
  if (dStem <= 0 && dBody > 0) {
    col = blendOver(col, C.brightIndigo, 1);
  }
  if (dBody <= 0) {
    const tb = clamp(((x - 45) * 0.5 + (y - 77.5) * 1.4) / 48, 0, 1);
    let bCol = mixRgb(C.cyan, C.brightIndigo, tb);
    if (y < 80) bCol = mixRgb(bCol, C.ice, 0.52 * (1 - (y - 77.5) / 2.5));
    col = blendOver(col, bCol, 1);
  }

  return col;
}

function sampleLight(x, y) {
  const dTile = sdRoundRect(x, y, 4, 4, 120, 120, 28);
  if (dTile > 0) return [0, 0, 0, 0];

  const t = clamp((x - 10 + (y - 8)) / 220, 0, 1);
  let col = [...mixRgb(C.light1, C.light2, t), 1];

  const hCyan = Math.hypot((x - 64) / 36, (y - 68) / 32);
  col = blendOver(col, C.cyan, 0.24 * Math.pow(clamp(1 - hCyan, 0, 1), 1.5));

  if (dTile >= -2.6) {
    const tr = clamp((x - 8 + (y - 8)) / 220, 0, 1);
    const rimCol = grad3(C.emeraldCyan, C.indigo, C.emeraldCyan, 0.55, tr);
    const rimA =
      (tr < 0.55 ? mix(0.92, 0.84, tr / 0.55) : mix(0.84, 0.62, (tr - 0.55) / 0.45)) *
      smoothstep(-2.6, -0.8, dTile);
    col = blendOver(col, rimCol, rimA);
  }

  const dTabSh = sdPoly(x, y - 3, TAB_MAIN);
  if (dTabSh < 7) {
    col = blendOver(col, C.deepIndigo, 0.14 * Math.pow(clamp(1 - Math.max(dTabSh, 0) / 7, 0, 1), 2.0));
  }

  if (sdPoly(x, y, TAB_BACK) <= 0) {
    col = blendOver(col, C.brightIndigo, 0.28);
  }

  if (sdPoly(x, y, TAB_MAIN) <= 0) {
    const tt = clamp(((x - 20) * 0.4 + (y - 22) * 1.1) / 86, 0, 1);
    col = blendOver(col, mixRgb(C.deepIndigo, C.slateInk, tt), 1);
    if (sdRoundRect(x, y, 28.5, 28.5, 20, 4.5, 2.25) <= 0) {
      col = blendOver(col, mixRgb(C.cyan, C.lightIndigo, clamp((x - 28.5) / 20, 0, 1)), 0.96);
    }
  }

  if (sdProngs(x, y) <= 0) {
    col = blendOver(col, mixRgb(C.cyan, C.deepCyan, clamp((y - 55) / 24, 0, 1)), 1);
  }

  const dBody = sdPoly(x, y, PLUG_BODY);
  const dStem = sdRoundRect(x, y, 59.5, 95, 9, 11.5, 4.5);
  if (dStem <= 0 && dBody > 0) {
    col = blendOver(col, C.indigo, 1);
  }
  if (dBody <= 0) {
    const tb = clamp(((x - 45) * 0.5 + (y - 77.5) * 1.4) / 48, 0, 1);
    let bCol = mixRgb(C.emeraldCyan, C.indigo, tb);
    if (y < 80) bCol = mixRgb(bCol, C.brightCyan, 0.55 * (1 - (y - 77.5) / 2.5));
    col = blendOver(col, bCol, 1);
  }

  return col;
}

function createIconPng(sampler, size) {
  const ss = size <= 32 ? 6 : 4;
  const rgba = Buffer.alloc(size * size * 4);
  const inv = 128 / size;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) * inv;
          const y = (py + (sy + 0.5) / ss) * inv;
          const c = sampler(x, y);
          r += c[0] * c[3];
          g += c[1] * c[3];
          b += c[2] * c[3];
          a += c[3];
        }
      }

      const outA = a / (ss * ss);
      if (outA > 1e-5) {
        const idx = (py * size + px) * 4;
        rgba[idx] = Math.round(clamp(r / a, 0, 255));
        rgba[idx + 1] = Math.round(clamp(g / a, 0, 255));
        rgba[idx + 2] = Math.round(clamp(b / a, 0, 255));
        rgba[idx + 3] = Math.round(clamp(outA * 255, 0, 255));
      }
    }
  }

  return encodePng(size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

for (const size of SIZES) {
  const darkPath = path.join(OUT_DIR, `icon${size}.png`);
  fs.writeFileSync(darkPath, createIconPng(sampleDark, size));
  console.log(`Generated ${darkPath}`);

  const lightPath = path.join(OUT_DIR, `icon${size}-light.png`);
  fs.writeFileSync(lightPath, createIconPng(sampleLight, size));
  console.log(`Generated ${lightPath}`);
}
