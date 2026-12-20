// QR Code reader for the codes made by qr.js (byte mode, level L, versions 1-12).
// Input is a grayscale image (Uint8Array, one byte per pixel). Dependency-free.
import { ALIGN, VERSIONS, functionMask } from './qr.js';

// ---------- Galois field + Reed-Solomon error correction ----------
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 256) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const div = (a, b) => (a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255]);
const polyEval = (poly, x) => {
  let y = 0;
  for (let i = poly.length - 1; i >= 0; i--) y = mul(y, x) ^ poly[i];
  return y;
};

// Corrects `cw` (data then check bytes, highest degree first) in place. Returns false if it cannot.
const rsCorrect = (cw, ec) => {
  const n = cw.length;
  const syndromes = () => {
    const S = new Array(ec).fill(0);
    for (let j = 0; j < ec; j++) {
      let s = 0;
      for (let k = 0; k < n; k++) s = mul(s, EXP[j]) ^ cw[k];
      S[j] = s;
    }
    return S;
  };
  const S = syndromes();
  if (S.every((v) => v === 0)) return true;

  // Berlekamp-Massey: find the error locator polynomial C (lowest degree first)
  let C = [1];
  let B = [1];
  let L = 0;
  let m = 1;
  let b = 1;
  for (let i = 0; i < ec; i++) {
    let d = S[i];
    for (let j = 1; j <= L; j++) d ^= mul(C[j] ?? 0, S[i - j]);
    if (d === 0) {
      m++;
      continue;
    }
    const T = C.slice();
    const coef = div(d, b);
    while (C.length < B.length + m) C.push(0);
    for (let j = 0; j < B.length; j++) C[j + m] ^= mul(coef, B[j]);
    if (2 * L <= i) {
      L = i + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else {
      m++;
    }
  }
  if (L === 0 || 2 * L > ec) return false;

  // Chien search for error positions, Forney for their values
  const positions = [];
  for (let p = 0; p < n; p++) if (polyEval(C, EXP[(255 - (p % 255)) % 255]) === 0) positions.push(p);
  if (positions.length !== L) return false;
  const omega = new Array(ec).fill(0);
  for (let i = 0; i < ec; i++) for (let j = 0; j < C.length && i + j < ec; j++) omega[i + j] ^= mul(S[i], C[j]);
  for (const p of positions) {
    const xInv = EXP[(255 - (p % 255)) % 255];
    let den = 0;
    for (let i = 1; i < C.length; i += 2) den ^= mul(C[i], EXP[(LOG[xInv] * (i - 1)) % 255]);
    if (den === 0) return false;
    cw[n - 1 - p] ^= mul(EXP[p % 255], div(polyEval(omega, xInv), den));
  }
  return syndromes().every((v) => v === 0);
};

// ---------- reading a sampled module matrix ----------
const FORMAT_L_CODES = (() => {
  // All 32 valid format words for error correction level L (bits 01) are enough: we only make level L.
  const out = [];
  for (let mask = 0; mask < 8; mask++) {
    const data = (0b01 << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    out.push({ mask, word: ((data << 10) | rem) ^ 0x5412 });
  }
  return out;
})();
const popcount = (n) => {
  let c = 0;
  for (; n; n &= n - 1) c++;
  return c;
};

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const readFormat = (mod, size) => {
  const get = (x, y) => (mod[y][x] ? 1 : 0);
  let a = 0;
  let b = 0;
  const first = [];
  for (let i = 0; i <= 5; i++) first.push([8, i]);
  first.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) first.push([14 - i, 8]);
  const second = [];
  for (let i = 0; i < 8; i++) second.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) second.push([8, size - 15 + i]);
  first.forEach(([x, y], i) => { a |= get(x, y) << i; });
  second.forEach(([x, y], i) => { b |= get(x, y) << i; });
  let best = null;
  for (const f of FORMAT_L_CODES) {
    const dist = Math.min(popcount(f.word ^ a), popcount(f.word ^ b));
    if (dist <= 3 && (!best || dist < best.dist)) best = { mask: f.mask, dist };
  }
  return best?.mask ?? null;
};

export const decodeMatrix = (mod, version) => {
  const size = 17 + 4 * version;
  const mask = readFormat(mod, size);
  if (mask === null) return null;
  const { isFn } = functionMask(version);
  const [ec, numBlocks, total] = VERSIONS[version];

  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFn[y][x]) bits.push(mod[y][x] !== MASKS[mask](x, y) ? 1 : 0);
      }
    }
  }
  if (bits.length < total * 8) return null;
  const codewords = [];
  for (let i = 0; i < total; i++) {
    let v = 0;
    for (let k = 0; k < 8; k++) v = (v << 1) | bits[i * 8 + k];
    codewords.push(v);
  }

  // undo the block interleaving
  const shortLen = Math.floor(total / numBlocks);
  const numShort = numBlocks - (total % numBlocks);
  const dataLens = Array.from({ length: numBlocks }, (_, i) => shortLen - ec + (i < numShort ? 0 : 1));
  const blocks = dataLens.map(() => []);
  const eccs = dataLens.map(() => []);
  let idx = 0;
  for (let i = 0; i <= shortLen - ec; i++) for (let b = 0; b < numBlocks; b++) if (i < dataLens[b]) blocks[b].push(codewords[idx++]);
  for (let i = 0; i < ec; i++) for (let b = 0; b < numBlocks; b++) eccs[b].push(codewords[idx++]);

  const data = [];
  for (let b = 0; b < numBlocks; b++) {
    const cw = [...blocks[b], ...eccs[b]];
    if (!rsCorrect(cw, ec)) return null;
    data.push(...cw.slice(0, dataLens[b]));
  }

  // byte-mode payload: 0100, length, bytes
  const stream = [];
  for (const byte of data) for (let k = 7; k >= 0; k--) stream.push((byte >> k) & 1);
  const take = (pos, n) => stream.slice(pos, pos + n).reduce((acc, bit) => (acc << 1) | bit, 0);
  if (take(0, 4) !== 0b0100) return null;
  const lenBits = version < 10 ? 8 : 16;
  const length = take(4, lenBits);
  if ((4 + lenBits + length * 8) > stream.length) return null;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = take(4 + lenBits + i * 8, 8);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

// ---------- finding the code in a picture ----------
const binarize = (gray, w, h) => {
  const stride = w + 1;
  const integral = new Uint32Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + row;
    }
  }
  const half = Math.max(6, Math.floor(Math.min(w, h) / 16));
  const bin = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(h, y + half + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(w, x + half + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum = integral[y1 * stride + x1] - integral[y0 * stride + x1] - integral[y1 * stride + x0] + integral[y0 * stride + x0];
      bin[y * w + x] = gray[y * w + x] * area < sum * 0.85 ? 1 : 0;
    }
  }
  return bin;
};

// Runs of equal pixels through (x, y) along (dx, dy); the centre run holds (x, y) and must be dark.
const readRuns = (bin, w, h, x, y, dx, dy, half) => {
  const n = 2 * half + 1;
  const runs = new Array(n).fill(0);
  const at = (t) => {
    const xx = x + dx * t;
    const yy = y + dy * t;
    return xx < 0 || yy < 0 || xx >= w || yy >= h ? -1 : bin[yy * w + xx];
  };
  let t = 0;
  let i = half;
  let color = 1;
  let forward = 0;
  while (i < n) {
    const v = at(t);
    if (v === -1) return null;
    if (v === color) {
      runs[i]++;
      if (i === half) forward++;
      t++;
    } else {
      i++;
      color ^= 1;
    }
  }
  t = -1;
  i = half;
  color = 1;
  let backward = 0;
  while (i >= 0) {
    const v = at(t);
    if (v === -1) return null;
    if (v === color) {
      runs[i]++;
      if (i === half) backward++;
      t--;
    } else {
      i--;
      color ^= 1;
    }
  }
  return { runs, centre: (forward - backward) / 2 };
};

const matches = (runs, ratios) => {
  const total = runs.reduce((a, b) => a + b, 0);
  const units = ratios.reduce((a, b) => a + b, 0);
  if (total < units) return 0;
  const unit = total / units;
  for (let i = 0; i < ratios.length; i++) if (Math.abs(runs[i] - ratios[i] * unit) > ratios[i] * unit * 0.6 + 0.5) return 0;
  return unit;
};

// Looks for 1:1:3:1:1 finder patterns anywhere in the image; returns centres with module size.
const FINDER = [1, 1, 3, 1, 1];
const findFinders = (bin, w, h) => {
  const found = [];
  for (let y = 0; y < h; y++) {
    const starts = [];
    const lens = [];
    const cols = [];
    let x = 0;
    while (x < w) {
      const c = bin[y * w + x];
      const s0 = x;
      while (x < w && bin[y * w + x] === c) x++;
      starts.push(s0);
      lens.push(x - s0);
      cols.push(c);
    }
    for (let k = 4; k < lens.length; k++) {
      if (cols[k] !== 1) continue;
      const runs = lens.slice(k - 4, k + 1);
      if (!matches(runs, FINDER)) continue;
      const total = runs.reduce((p, q) => p + q, 0);
      const cx = Math.floor(starts[k - 4] + total / 2);
      const v = readRuns(bin, w, h, cx, y, 0, 1, 2);
      if (!v || !matches(v.runs, FINDER)) continue;
      const cy = Math.floor(y + v.centre);
      const hz = readRuns(bin, w, h, cx, cy, 1, 0, 2);
      if (!hz || !matches(hz.runs, FINDER)) continue;
      const vTotal = v.runs.reduce((p, q) => p + q, 0);
      const hTotal = hz.runs.reduce((p, q) => p + q, 0);
      if (Math.abs(vTotal - hTotal) > 0.5 * Math.max(vTotal, hTotal)) continue;
      const mod = (vTotal + hTotal) / 14;
      const px = cx + hz.centre;
      const py = y + v.centre;
      const near = found.find((f) => Math.hypot(f.x - px, f.y - py) < Math.max(f.m, mod) * 3);
      if (near) {
        near.x = (near.x * near.count + px) / (near.count + 1);
        near.y = (near.y * near.count + py) / (near.count + 1);
        near.m = (near.m * near.count + mod) / (near.count + 1);
        near.count++;
      } else {
        found.push({ x: px, y: py, m: mod, count: 1 });
      }
    }
  }
  return found;
};

// Finds the small alignment square near (px, py) by matching its 5x5 look along the code's own axes.
const locateAlignment = (bin, w, h, px, py, ux, uy) => {
  const dark = (x, y) => {
    const xi = Math.round(x - 0.5);
    const yi = Math.round(y - 0.5);
    return xi < 0 || yi < 0 || xi >= w || yi >= h ? -1 : bin[yi * w + xi];
  };
  const score = (cx, cy) => {
    let ok = 0;
    for (let j = -2; j <= 2; j++) {
      for (let i = -2; i <= 2; i++) {
        const want = Math.max(Math.abs(i), Math.abs(j)) !== 1 ? 1 : 0;
        if (dark(cx + i * ux[0] + j * uy[0], cy + i * ux[1] + j * uy[1]) === want) ok++;
      }
    }
    return ok;
  };
  let best = null;
  const search = (centreX, centreY, radius, step) => {
    for (let b = -radius; b <= radius + 1e-9; b += step) {
      for (let a = -radius; a <= radius + 1e-9; a += step) {
        const x = centreX + a * ux[0] + b * uy[0];
        const y = centreY + a * ux[1] + b * uy[1];
        const sc = score(x, y) - 0.05 * Math.hypot(a, b);
        if (!best || sc > best.score) best = { x, y, score: sc };
      }
    }
  };
  search(px, py, 3, 0.5);
  if (!best) return null;
  search(best.x, best.y, 0.5, 0.2);
  return best.score >= 21 ? [best.x, best.y] : null;
};

// Solve for the 3x3 projective transform taking module coordinates to image coordinates.
const homography = (src, dst) => {
  const A = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  const hm = A.map((row, i) => row[8] / row[i]);
  return (x, y) => {
    const d = hm[6] * x + hm[7] * y + 1;
    return [(hm[0] * x + hm[1] * y + hm[2]) / d, (hm[3] * x + hm[4] * y + hm[5]) / d];
  };
};

const tryTriple = (bin, w, h, tl, tr, bl) => {
  const a = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const b = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  // Runs measured along the image's rows and columns look longer when the code is rotated; undo that.
  let phi = Math.abs(Math.atan2(tr.y - tl.y, tr.x - tl.x)) % (Math.PI / 2);
  if (phi > Math.PI / 4) phi = Math.PI / 2 - phi;
  const m = ((tl.m + tr.m + bl.m) / 3) * Math.cos(phi);
  const dim = ((a + b) / 2) / m + 7;
  const guess = Math.round((dim - 17) / 4);
  for (const version of [guess, guess - 1, guess + 1]) {
    if (version < 1 || version > 12) continue;
    const size = 17 + 4 * version;
    const centres = [[3.5, 3.5], [size - 3.5, 3.5], [3.5, size - 3.5]];
    const dst = [[tl.x, tl.y], [tr.x, tr.y], [bl.x, bl.y]];
    // Fourth reference point: the alignment square when found, else assume a plain parallelogram.
    const plain = [[size - 3.5, size - 3.5], [tr.x + bl.x - tl.x, tr.y + bl.y - tl.y]];
    const options = [];
    if (version >= 2) {
      const pos = ALIGN[version];
      const last = pos[pos.length - 1];
      const f = (last - 3.5) / (size - 7);
      const px = tl.x + f * (tr.x - tl.x) + f * (bl.x - tl.x);
      const py = tl.y + f * (tr.y - tl.y) + f * (bl.y - tl.y);
      const ux = [(tr.x - tl.x) / (size - 7), (tr.y - tl.y) / (size - 7)];
      const uy = [(bl.x - tl.x) / (size - 7), (bl.y - tl.y) / (size - 7)];
      const spot = locateAlignment(bin, w, h, px, py, ux, uy);
      if (spot) options.push([[last, last], spot]);
    }
    options.push(plain);
    for (const fourth of options) {
      const map = homography([...centres, fourth[0]], [...dst, fourth[1]]);
      if (!map) continue;
      const sample = (u, v) => {
        const [x, y] = map(u, v);
        const xi = Math.round(x - 0.5);
        const yi = Math.round(y - 0.5);
        return xi < 0 || yi < 0 || xi >= w || yi >= h ? 0 : bin[yi * w + xi];
      };
      const mod = Array.from({ length: size }, (_, r) => Array.from({ length: size }, (_, c) => {
        const cx = c + 0.5;
        const cy = r + 0.5;
        const votes = sample(cx, cy) * 2 + sample(cx - 0.22, cy) + sample(cx + 0.22, cy) + sample(cx, cy - 0.22) + sample(cx, cy + 0.22);
        return votes >= 4;
      }));
      const text = decodeMatrix(mod, version);
      if (text !== null) return text;
    }
  }
  return null;
};

// Returns the text in the first readable QR code, or null.
export const decodeQr = (gray, w, h) => {
  const bin = binarize(gray, w, h);
  const finders = findFinders(bin, w, h)
    .filter((f) => f.count >= 2)
    .sort((p, q) => q.count - p.count)
    .slice(0, 8);
  if (finders.length < 3) return null;

  const options = [];
  for (let i = 0; i < finders.length; i++) {
    for (let j = i + 1; j < finders.length; j++) {
      for (let k = j + 1; k < finders.length; k++) {
        const trio = [finders[i], finders[j], finders[k]];
        for (let t = 0; t < 3; t++) {
          const tl = trio[t];
          const [p, q] = trio.filter((_, n) => n !== t);
          const ax = p.x - tl.x;
          const ay = p.y - tl.y;
          const bx = q.x - tl.x;
          const by = q.y - tl.y;
          const la = Math.hypot(ax, ay);
          const lb = Math.hypot(bx, by);
          if (la < 1 || lb < 1) continue;
          const cos = Math.abs((ax * bx + ay * by) / (la * lb));
          const ratio = Math.max(la, lb) / Math.min(la, lb);
          const msize = Math.max(tl.m, p.m, q.m) / Math.min(tl.m, p.m, q.m);
          if (cos > 0.35 || ratio > 1.4 || msize > 1.6) continue;
          const cross = ax * by - ay * bx;
          options.push({ score: cos + (ratio - 1) + (msize - 1), tl, tr: cross > 0 ? p : q, bl: cross > 0 ? q : p });
        }
      }
    }
  }
  options.sort((p, q) => p.score - q.score);
  for (const o of options.slice(0, 6)) {
    const text = tryTriple(bin, w, h, o.tl, o.tr, o.bl);
    if (text !== null) return text;
  }
  return null;
};

// Same, for RGBA pixel data from a canvas.
export const decodeImageData = ({ data, width, height }) => {
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  return decodeQr(gray, width, height);
};
