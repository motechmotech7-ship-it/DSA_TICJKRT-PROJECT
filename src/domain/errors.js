// Domain error codes and a shared error type. No I/O.
export const ErrorCodes = Object.freeze({
  SOLD_OUT: 'SOLD_OUT',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  BOOKING_NOT_FOUND: 'BOOKING_NOT_FOUND',
  ALREADY_CANCELLED: 'ALREADY_CANCELLED',
  ALREADY_ON_WAITLIST: 'ALREADY_ON_WAITLIST',
  NOT_ON_WAITLIST: 'NOT_ON_WAITLIST',
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  INVALID_TICKET: 'INVALID_TICKET',
  TICKET_EXPIRED: 'TICKET_EXPIRED',
  WRONG_EVENT: 'WRONG_EVENT',
  TICKET_NOT_VALID: 'TICKET_NOT_VALID',
  ALREADY_CHECKED_IN: 'ALREADY_CHECKED_IN',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  TOO_MANY_ATTEMPTS: 'TOO_MANY_ATTEMPTS',
  PAYMENT_REQUIRED: 'PAYMENT_REQUIRED',
  PAYMENT_NOT_COMPLETED: 'PAYMENT_NOT_COMPLETED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
});

export class DomainError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'DomainError';
    this.code = code;
  }
}

export const fail = (code, message) => {
  throw new DomainError(code, message);
};
