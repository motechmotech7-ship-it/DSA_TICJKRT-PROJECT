import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWaitlistQueue } from '../src/domain/waitlistQueue.js';
import { createInventory } from '../src/domain/inventory.js';
import { ErrorCodes } from '../src/domain/errors.js';

test('queue promotes in FIFO order', () => {
  const q = createWaitlistQueue();
  ['a', 'b', 'c'].forEach((u) => q.join(u));
  assert.deepEqual([q.promote(), q.promote(), q.promote()], ['a', 'b', 'c']);
});

test('empty queue promotes null', () => {
  assert.equal(createWaitlistQueue().promote(), null);
});

test('duplicate join returns false', () => {
  const q = createWaitlistQueue();
  assert.equal(q.join('a'), true);
  assert.equal(q.join('a'), false);
  assert.equal(q.size(), 1);
});

test('leave removes a user; leaving when absent returns false', () => {
  const q = createWaitlistQueue();
  q.join('a');
  q.join('b');
  assert.equal(q.leave('a'), true);
  assert.equal(q.leave('zzz'), false);
  assert.deepEqual(q.toArray(), ['b']);
});

test('cancellation promotes the first waiting person into an active booking', () => {
  const inv = createInventory([{ id: 'a', stock: 1 }]);
  const booking = inv.book('a', 'ade');
  inv.joinWaitlist('a', 'bayo');
  inv.joinWaitlist('a', 'dayo');
  const { promoted } = inv.cancel(booking.id);
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].userId, 'bayo');
  assert.equal(promoted[0].status, 'active');
  assert.equal(inv.stockOf('a'), 0);
  assert.deepEqual(inv.waitlistOf('a'), ['dayo']);
});

test('cancellation with an empty waitlist promotes nobody', () => {
  const inv = createInventory([{ id: 'a', stock: 1 }]);
  const { promoted } = inv.cancel(inv.book('a', 'ade').id);
  assert.deepEqual(promoted, []);
  assert.equal(inv.stockOf('a'), 1);
});

test('inventory rejects duplicate joins and leaving when not waiting', () => {
  const inv = createInventory([{ id: 'a', stock: 0 }]);
  inv.joinWaitlist('a', 'u');
  assert.throws(() => inv.joinWaitlist('a', 'u'), (e) => e.code === ErrorCodes.ALREADY_ON_WAITLIST);
  assert.throws(() => inv.leaveWaitlist('a', 'x'), (e) => e.code === ErrorCodes.NOT_ON_WAITLIST);
});

test('a multi-seat cancellation promotes several people', () => {
  const inv = createInventory([{ id: 'a', stock: 2 }]);
  const b = inv.book('a', 'ade', 2);
  inv.joinWaitlist('a', 'u1');
  inv.joinWaitlist('a', 'u2');
  inv.joinWaitlist('a', 'u3');
  const { promoted } = inv.cancel(b.id);
  assert.deepEqual(promoted.map((p) => p.userId), ['u1', 'u2']);
  assert.deepEqual(inv.waitlistOf('a'), ['u3']);
});
