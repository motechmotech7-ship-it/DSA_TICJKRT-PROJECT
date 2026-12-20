import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeQr, qrPathData } from '../public/qr.js';
import { signTicket } from '../src/domain/ticket.js';

// A finder pattern is a 7x7 dark ring, a light ring, and a 3x3 dark centre.
const hasFinder = (m, x0, y0) => {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      if (m[y0 + dy][x0 + dx] !== (ring !== 2)) return false;
    }
  }
  return true;
};

test('QR size follows the version and has three finder patterns', () => {
  const { size, version, modules } = makeQr('hello');
  assert.equal(version, 1);
  assert.equal(size, 21);
  assert.ok(hasFinder(modules, 0, 0) && hasFinder(modules, size - 7, 0) && hasFinder(modules, 0, size - 7));
});

test('a real signed ticket payload fits in a QR code', () => {
  const token = signTicket({ bookingId: `bk_${crypto.randomUUID()}`, eventId: `evt_${crypto.randomUUID()}`, exp: Date.now() }, 's');
  const qr = makeQr(token);
  assert.ok(qr.version >= 8 && qr.version <= 10, `unexpected version ${qr.version}`);
  assert.equal(qr.size, 17 + 4 * qr.version);
  assert.ok(qrPathData(qr).startsWith('M'));
});

test('is deterministic and rejects text that is too long', () => {
  assert.deepEqual(makeQr('same').modules, makeQr('same').modules);
  assert.throws(() => makeQr('x'.repeat(400)), RangeError);
});
