import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signTicket, verifyTicket } from '../src/domain/ticket.js';
import { formatNaira } from '../src/domain/money.js';
import { ErrorCodes } from '../src/domain/errors.js';

const S = 'test-secret';
const payload = { bookingId: 'bk_1', eventId: 'evt_1', exp: 10_000 };

test('a signed ticket verifies and returns its payload', () => {
  assert.deepEqual(verifyTicket(signTicket(payload, S), S, 5_000), payload);
});

test('tampered payload is rejected', () => {
  const [, sig] = signTicket(payload, S).split('.');
  const forged = Buffer.from(JSON.stringify({ ...payload, eventId: 'evt_2' })).toString('base64url');
  assert.throws(() => verifyTicket(`${forged}.${sig}`, S, 5_000), (e) => e.code === ErrorCodes.INVALID_TICKET);
});

test('wrong secret and malformed tokens are rejected', () => {
  assert.throws(() => verifyTicket(signTicket(payload, S), 'other', 5_000), (e) => e.code === ErrorCodes.INVALID_TICKET);
  for (const bad of ['', 'abc', 'a.b.c', null, 42]) {
    assert.throws(() => verifyTicket(bad, S, 5_000), (e) => e.code === ErrorCodes.INVALID_TICKET);
  }
});

test('expired ticket is rejected', () => {
  assert.throws(() => verifyTicket(signTicket(payload, S), S, 10_000), (e) => e.code === ErrorCodes.TICKET_EXPIRED);
});

test('formatNaira shows the naira sign from kobo', () => {
  assert.match(formatNaira(1_500_000), /₦\s?15,000\.00/);
  assert.match(formatNaira(250), /₦\s?2\.50/);
  assert.throws(() => formatNaira(1.5), (e) => e.code === ErrorCodes.INVALID_ARGUMENT);
});
