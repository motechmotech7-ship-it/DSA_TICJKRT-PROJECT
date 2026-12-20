import { ErrorCodes, fail } from './errors.js';

// Shared validation used by the in-memory domain and the SQLite service.
export const assertQuantity = (q) => {
  if (!Number.isInteger(q) || q <= 0) fail(ErrorCodes.INVALID_ARGUMENT, 'quantity must be a positive whole number');
  return q;
};

export const assertNonEmptyString = (v, name) => {
  if (typeof v !== 'string' || v.trim() === '') fail(ErrorCodes.INVALID_ARGUMENT, `${name} must be a non-empty string`);
  return v.trim();
};

// Booking is allowed only when seats left >= requested quantity.
export const assertEnoughSeats = (seatsLeft, quantity) => {
  if (seatsLeft < quantity) fail(ErrorCodes.SOLD_OUT, `only ${seatsLeft} left, ${quantity} requested`);
};

export const assertUsername = (u) => {
  const v = assertNonEmptyString(u, 'username');
  if (!/^[A-Za-z0-9_.-]{3,30}$/.test(v)) {
    fail(ErrorCodes.INVALID_ARGUMENT, 'username must be 3 to 30 characters: letters, numbers, dot, dash or underscore');
  }
  return v;
};

export const assertPassword = (p) => {
  if (typeof p !== 'string' || p.length < 8 || p.length > 200) fail(ErrorCodes.INVALID_ARGUMENT, 'password must be 8 to 200 characters');
  return p;
};
