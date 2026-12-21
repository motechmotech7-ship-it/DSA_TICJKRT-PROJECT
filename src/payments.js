import { randomBytes } from 'node:crypto';
import { DomainError, ErrorCodes, fail } from './domain/errors.js';
import { assertEnoughSeats, assertQuantity } from './domain/rules.js';

const API = 'https://api.paystack.co';

export const createPaystackClient = ({ secretKey, fetchImpl = fetch }) => {
  if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(secretKey ?? '')) {
    throw new Error('Invalid PAYSTACK_SECRET_KEY; use a Paystack secret key beginning with sk_test_ or sk_live_.');
  }

  const call = async (method, path, body) => {
    let res;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${secretKey}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      console.error('Paystack request failed:', err.message);
      fail(ErrorCodes.PAYMENT_FAILED, 'Could not reach the payment provider. Please try again.');
    }
    const response = await res.json().catch(() => ({}));
    if (!res.ok || response.status !== true) {
      const message = response.message ?? response.data?.message ?? 'The payment provider rejected the request.';
      console.error('Paystack error:', res.status, message);
      fail(ErrorCodes.PAYMENT_FAILED, message);
    }
    return response.data;
  };

  return {
    initializeTransaction: (params) => call('POST', '/transaction/initialize', params),
    verifyTransaction: (reference) => call('GET', `/transaction/verify/${encodeURIComponent(reference)}`),
    refundTransaction: (reference) => call('POST', '/refund', { transaction: reference }),
  };
};

export const createPaymentService = ({ db, service, paystack, now = () => Date.now(), publicUrl }) => {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const inFlight = new Map();

  const requireAttendee = (user) => {
    if (!user || user.role !== 'attendee') fail(ErrorCodes.FORBIDDEN, 'requires role: attendee');
  };
  const baseUrl = (origin) => (publicUrl ?? origin ?? '').replace(/\/+$/, '');
  const validEmail = (email) => typeof email === 'string'
    && email.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const settleRefunds = async () => {
    const due = all(
      `SELECT p.session_id, p.payment_intent FROM payments p JOIN bookings b ON b.id = p.booking_id
       WHERE b.status = 'refunded' AND p.refunded_at IS NULL AND substr(p.payment_intent, 1, 3) = 'pt_'`,
    );
    let refunded = 0;
    let failed = 0;
    for (const payment of due) {
      try {
        const result = await paystack.refundTransaction(payment.payment_intent);
        run('UPDATE payments SET refunded_at = ?, refund_id = ? WHERE session_id = ?', now(), result.id ?? result.refund_reference ?? null, payment.session_id);
        refunded += 1;
      } catch (err) {
        failed += 1;
        console.error(`Paystack refund for ${payment.session_id} failed; it will be retried:`, err.message);
      }
    }
    return { refunded, failed };
  };

  const confirmOnce = async (user, reference) => {
    const existing = one('SELECT booking_id FROM payments WHERE session_id = ?', reference);
    if (existing?.booking_id) {
      const booking = service.getBooking(user, existing.booking_id);
      if (booking.userId !== user.id) fail(ErrorCodes.FORBIDDEN, 'not your payment');
      return { ...booking, alreadyConfirmed: true };
    }

    const transaction = await paystack.verifyTransaction(reference);
    if (transaction.reference !== reference || transaction.metadata?.user_id !== user.id) {
      fail(ErrorCodes.FORBIDDEN, 'not your payment');
    }
    if (transaction.status !== 'success') fail(ErrorCodes.PAYMENT_NOT_COMPLETED, 'Payment has not been completed.');

    const eventId = transaction.metadata.event_id;
    const quantity = Number(transaction.metadata.quantity);
    const amountKobo = Number(transaction.amount);
    const paymentReference = transaction.reference;
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(amountKobo) || amountKobo < 0
      || transaction.currency !== 'NGN') {
      fail(ErrorCodes.PAYMENT_FAILED, 'The payment details could not be verified.');
    }

    const refundNow = async (reason) => {
      await paystack.refundTransaction(paymentReference);
      run(
        `INSERT OR IGNORE INTO payments (session_id, payment_intent, booking_id, user_id, event_id, amount_kobo, created_at, refunded_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
        reference, paymentReference, user.id, eventId, amountKobo, now(), now(),
      );
      fail(ErrorCodes.PAYMENT_FAILED, `${reason} Your payment has been refunded.`);
    };

    let booking;
    try {
      const event = service.getEvent(eventId);
      if (event.priceKobo * quantity !== amountKobo) await refundNow('The ticket price changed while you were paying.');
      booking = service.book(user, eventId, quantity);
    } catch (err) {
      if (err instanceof DomainError && err.code !== ErrorCodes.PAYMENT_FAILED && err.code !== ErrorCodes.FORBIDDEN) {
        await refundNow(err.code === ErrorCodes.SOLD_OUT
          ? 'The last seats were taken while you were paying.'
          : `The booking could not be completed (${err.message}).`);
      }
      throw err;
    }
    run(
      'INSERT INTO payments (session_id, payment_intent, booking_id, user_id, event_id, amount_kobo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      reference, paymentReference, booking.id, user.id, eventId, amountKobo, now(),
    );
    return booking;
  };

  return {
    enabled: true,

    assertDirectBookingAllowed(eventId) {
      if (service.getEvent(eventId).priceKobo > 0) fail(ErrorCodes.PAYMENT_REQUIRED, 'This event needs payment. Use checkout to pay and book.');
    },

    async startCheckout(user, eventId, quantity = 1, email, origin) {
      requireAttendee(user);
      assertQuantity(quantity);
      if (!validEmail(email)) fail(ErrorCodes.INVALID_ARGUMENT, 'A valid email address is required for Paystack checkout.');
      const event = service.getEvent(eventId);
      if (event.priceKobo === 0) fail(ErrorCodes.INVALID_ARGUMENT, 'This event is free. Book it directly.');
      assertEnoughSeats(event.seatsLeft, quantity);
      const reference = `pt_${randomBytes(16).toString('hex')}`;
      const transaction = await paystack.initializeTransaction({
        email: email.trim(),
        amount: event.priceKobo * quantity,
        currency: 'NGN',
        reference,
        callback_url: `${baseUrl(origin)}/?payment=success`,
        metadata: { user_id: user.id, event_id: event.id, quantity },
      });
      if (transaction.reference !== reference || typeof transaction.authorization_url !== 'string') {
        fail(ErrorCodes.PAYMENT_FAILED, 'The payment provider returned an invalid checkout response.');
      }
      return { reference, url: transaction.authorization_url };
    },

    confirm(user, reference) {
      requireAttendee(user);
      if (typeof reference !== 'string' || !/^pt_[a-f0-9]{32}$/.test(reference)) {
        fail(ErrorCodes.INVALID_ARGUMENT, 'A valid payment reference is required.');
      }
      if (!inFlight.has(reference)) {
        inFlight.set(reference, confirmOnce(user, reference).finally(() => inFlight.delete(reference)));
      }
      return inFlight.get(reference);
    },

    settleRefunds,
  };
};
