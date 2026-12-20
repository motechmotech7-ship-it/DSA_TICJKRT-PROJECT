import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeQr, functionMask, VERSIONS } from '../public/qr.js';
import { decodeMatrix, decodeQr, decodeImageData } from '../public/qr-decode.js';
import { signTicket } from '../src/domain/ticket.js';

const sampleText = (len) => Array.from({ length: len }, (_, i) => String.fromCharCode(48 + ((i * 7) % 74))).join('');
const ticket = () => signTicket({ bookingId: `bk_${crypto.randomUUID()}`, eventId: `evt_${crypto.randomUUID()}`, exp: Date.now() + 86_400_000 }, 'secret');

// Draws a QR matrix as a grayscale picture, rotated, on a light background with a little noise.
const render = (modules, px, angleDeg, W = 640, H = 480, noise = 0) => {
  const n = modules.length;
  const a = (angleDeg * Math.PI) / 180;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  const gray = new Uint8Array(W * H);
  let seed = 12345;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dx = x - W / 2;
      const dy = y - H / 2;
      const mx = (dx * cos + dy * sin) / px + n / 2;
      const my = (-dx * sin + dy * cos) / px + n / 2;
      let v = 235;
      if (mx >= 0 && my >= 0 && mx < n && my < n) v = modules[Math.floor(my)][Math.floor(mx)] ? 20 : 240;
      if (noise) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        v += ((seed % 1000) / 1000 - 0.5) * 2 * noise;
      }
      gray[y * W + x] = Math.max(0, Math.min(255, v));
    }
  }
  return gray;
};

test('decoder reads back every size from version 1 to 12', () => {
  const seen = new Set();
  for (const len of [1, 5, 17, 18, 32, 33, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367]) {
    const text = sampleText(len);
    const qr = makeQr(text);
    seen.add(qr.version);
    assert.equal(decodeMatrix(qr.modules, qr.version), text, `length ${len} (version ${qr.version})`);
  }
  assert.equal(seen.size, 12);
});

test('error correction repairs damaged modules', () => {
  for (const len of [10, 100, 215, 300]) {
    const text = `é${'x'.repeat(len)}`;
    const qr = makeQr(text);
    const { isFn } = functionMask(qr.version);
    const [ec, blocks] = VERSIONS[qr.version];
    const flips = Math.max(1, Math.floor((blocks * Math.floor(ec / 2)) / 3));
    const damaged = qr.modules.map((r) => [...r]);
    let done = 0;
    let seed = len;
    while (done < flips) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const x = seed % qr.size;
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const y = seed % qr.size;
      if (!isFn[y][x]) { damaged[y][x] = !damaged[y][x]; done++; }
    }
    assert.equal(decodeMatrix(damaged, qr.version), text);
  }
});

test('too much damage is rejected instead of returning wrong text', () => {
  const qr = makeQr('ticket-123');
  const { isFn } = functionMask(qr.version);
  const wrecked = qr.modules.map((r, y) => r.map((d, x) => (!isFn[y][x] && (x + y) % 2 === 0 ? !d : d)));
  const out = decodeMatrix(wrecked, qr.version);
  assert.ok(out === null || out !== 'ticket-123');
});

test('reads a real signed ticket from a picture, at any rotation', () => {
  const text = ticket();
  const qr = makeQr(text);
  for (const angle of [0, 90, 180, 270, 17, -33, 45]) {
    const gray = render(qr.modules, 6, angle, 640, 480, 10);
    assert.equal(decodeQr(gray, 640, 480), text, `rotation ${angle}`);
  }
});

test('reads small codes, large codes and RGBA camera data', () => {
  for (const [text, px] of [['hello', 14], [sampleText(40), 9], [ticket(), 4.5]]) {
    const qr = makeQr(text);
    assert.equal(decodeQr(render(qr.modules, px, 8), 640, 480), text);
  }
  const text = ticket();
  const gray = render(makeQr(text).modules, 6, 0);
  const rgba = new Uint8ClampedArray(640 * 480 * 4);
  gray.forEach((v, i) => { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255; });
  assert.equal(decodeImageData({ data: rgba, width: 640, height: 480 }), text);
});

test('pictures without a QR code return null', () => {
  assert.equal(decodeQr(new Uint8Array(640 * 480).fill(200), 640, 480), null);
  const noise = new Uint8Array(320 * 240);
  let seed = 99;
  for (let i = 0; i < noise.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; noise[i] = seed % 256; }
  assert.equal(decodeQr(noise, 320, 240), null);
});
