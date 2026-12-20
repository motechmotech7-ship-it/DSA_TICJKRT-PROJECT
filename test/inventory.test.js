import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInventory } from '../src/domain/inventory.js';
import { ErrorCodes } from '../src/domain/errors.js';

const make = (stock = 2) => createInventory([{ id: 'a', stock }]);
const code = (c) => (e) => e.code === c;

test('booking reduces stock', () => {
  const inv = make();
  inv.book('a', 'u1');
  assert.equal(inv.stockOf('a'), 1);
});

test('booking with stock 0 throws SOLD_OUT', () => {
  const inv = make(0);
  assert.throws(() => inv.book('a', 'u1'), code(ErrorCodes.SOLD_OUT));
});

test('requesting more seats than are left throws SOLD_OUT and changes nothing', () => {
  const inv = make(1);
  assert.throws(() => inv.book('a', 'bayo', 2), code(ErrorCodes.SOLD_OUT));
  assert.equal(inv.stockOf('a'), 1);
});

test('cancelling restores stock', () => {
  const inv = make();
  const b = inv.book('a', 'u1', 2);
  inv.cancel(b.id);
  assert.equal(inv.stockOf('a'), 2);
});

test('cancelling twice throws ALREADY_CANCELLED', () => {
  const inv = make();
  const b = inv.book('a', 'u1');
  inv.cancel(b.id);
  assert.throws(() => inv.cancel(b.id), code(ErrorCodes.ALREADY_CANCELLED));
  assert.equal(inv.stockOf('a'), 2);
});

test('invalid quantities and unknown ids are rejected', () => {
  const inv = make();
  for (const q of [0, -1, 1.5, '2', null]) {
    assert.throws(() => inv.book('a', 'u1', q), code(ErrorCodes.INVALID_ARGUMENT));
  }
  assert.throws(() => inv.book('nope', 'u1'), code(ErrorCodes.ITEM_NOT_FOUND));
  assert.throws(() => inv.cancel('missing'), code(ErrorCodes.BOOKING_NOT_FOUND));
});

test('invalid initial items are rejected', () => {
  assert.throws(() => createInventory([]), code(ErrorCodes.INVALID_ARGUMENT));
  assert.throws(() => createInventory([{ id: 'a', stock: -1 }]), code(ErrorCodes.INVALID_ARGUMENT));
  assert.throws(() => createInventory([{ id: 'a', stock: 1 }, { id: 'a', stock: 1 }]), code(ErrorCodes.INVALID_ARGUMENT));
});

test('bookings are found by ID', () => {
  const inv = make();
  const b = inv.book('a', 'u1');
  assert.equal(inv.getBooking(b.id).userId, 'u1');
  assert.equal(inv.getBooking('nope'), null);
});
