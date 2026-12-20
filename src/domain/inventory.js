import { ErrorCodes, fail } from './errors.js';
import { newId } from './ids.js';
import { createWaitlistQueue } from './waitlistQueue.js';
import { assertEnoughSeats, assertNonEmptyString, assertQuantity } from './rules.js';

// In-memory booking inventory with a FIFO waitlist. Pure business rules, no I/O.
// items: [{ id, name, stock }]
export const createInventory = (items) => {
  if (!Array.isArray(items) || items.length === 0) fail(ErrorCodes.INVALID_ARGUMENT, 'items must be a non-empty array');
  const stock = new Map();
  const names = new Map();
  const queues = new Map();
  for (const item of items) {
    const id = assertNonEmptyString(item?.id, 'item id');
    if (stock.has(id)) fail(ErrorCodes.INVALID_ARGUMENT, `duplicate item id ${id}`);
    if (!Number.isInteger(item.stock) || item.stock < 0) fail(ErrorCodes.INVALID_ARGUMENT, 'stock must be a whole number >= 0');
    stock.set(id, item.stock);
    names.set(id, item.name ?? id);
    queues.set(id, createWaitlistQueue());
  }
  const BOOKINGS = new Map(); // bookingId -> booking (Map lookup, not Array.find)

  const need = (itemId) => {
    if (!stock.has(itemId)) fail(ErrorCodes.ITEM_NOT_FOUND, `unknown item ${itemId}`);
  };
  const createBooking = (itemId, userId, quantity, promoted = false) => {
    const booking = { id: newId('bk'), itemId, userId, quantity, status: 'active', promoted };
    BOOKINGS.set(booking.id, booking);
    stock.set(itemId, stock.get(itemId) - quantity);
    return booking;
  };

  return {
    book(itemId, userId, quantity = 1) {
      need(itemId);
      assertNonEmptyString(userId, 'userId');
      assertQuantity(quantity);
      assertEnoughSeats(stock.get(itemId), quantity);
      return createBooking(itemId, userId, quantity);
    },
    // Returns { booking, promoted } where promoted is the new booking(s) created from the waitlist.
    cancel(bookingId) {
      const booking = BOOKINGS.get(bookingId);
      if (!booking) fail(ErrorCodes.BOOKING_NOT_FOUND, `unknown booking ${bookingId}`);
      if (booking.status === 'cancelled') fail(ErrorCodes.ALREADY_CANCELLED, 'booking already cancelled');
      booking.status = 'cancelled';
      stock.set(booking.itemId, stock.get(booking.itemId) + booking.quantity);
      const queue = queues.get(booking.itemId);
      const promoted = [];
      while (stock.get(booking.itemId) > 0 && queue.size() > 0) {
        promoted.push(createBooking(booking.itemId, queue.promote(), 1, true));
      }
      return { booking, promoted };
    },
    joinWaitlist(itemId, userId) {
      need(itemId);
      assertNonEmptyString(userId, 'userId');
      const ok = queues.get(itemId).join(userId);
      if (!ok) fail(ErrorCodes.ALREADY_ON_WAITLIST, `${userId} is already waiting`);
      return true;
    },
    leaveWaitlist(itemId, userId) {
      need(itemId);
      if (!queues.get(itemId).leave(userId)) fail(ErrorCodes.NOT_ON_WAITLIST, `${userId} is not waiting`);
      return true;
    },
    getBooking: (id) => BOOKINGS.get(id) ?? null,
    stockOf(itemId) {
      need(itemId);
      return stock.get(itemId);
    },
    waitlistOf(itemId) {
      need(itemId);
      return queues.get(itemId).toArray();
    },
    nameOf: (itemId) => names.get(itemId),
    bookingCount: () => BOOKINGS.size,
  };
};
