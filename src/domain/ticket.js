import { createHmac, timingSafeEqual } from 'node:crypto';
import { ErrorCodes, fail } from './errors.js';

// Signed ticket payloads: base64url(JSON).base64url(HMAC-SHA256). Pure computation, no I/O.
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const mac = (body, secret) => createHmac('sha256', secret).update(body).digest();

export const signTicket = ({ bookingId, eventId, exp }, secret) => {
  if (!secret) fail(ErrorCodes.INVALID_ARGUMENT, 'secret is required');
  const body = b64(JSON.stringify({ bookingId, eventId, exp }));
  return `${body}.${b64(mac(body, secret))}`;
};

// Returns the payload when the signature is valid and not expired; throws otherwise.
export const verifyTicket = (token, secret, now = Date.now()) => {
  if (typeof token !== 'string' || token.split('.').length !== 2) fail(ErrorCodes.INVALID_TICKET, 'malformed ticket');
  const [body, sig] = token.split('.');
  const expected = mac(body, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    fail(ErrorCodes.INVALID_TICKET, 'bad signature');
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    fail(ErrorCodes.INVALID_TICKET, 'unreadable payload');
  }
  if (!payload?.bookingId || !payload?.eventId || !Number.isFinite(payload.exp)) fail(ErrorCodes.INVALID_TICKET, 'incomplete payload');
  if (payload.exp <= now) fail(ErrorCodes.TICKET_EXPIRED, 'ticket expired');
  return payload;
};
