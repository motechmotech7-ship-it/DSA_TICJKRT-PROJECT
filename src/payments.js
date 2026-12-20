import { DomainError, ErrorCodes, fail } from './domain/errors.js';
import { assertEnoughSeats, assertQuantity } from './domain/rules.js';

// Stripe Checkout over plain HTTPS (no SDK, so the project stays dependency-free).
// The secret key only ever lives on the server (STRIPE_SECRET_KEY), never in the browser.
const API = 'https://api.stripe.com/v1';

// Stripe wants form-encoded bodies with bracket notation for nested values.
const encode = (obj, prefix = '', out = []) => {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') encode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
};

export const createStripeClient = ({ secretKey, fetchImpl = fetch }) => {
  const call = async (method, path, params, idempotencyKey) => {
    let res;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${secretKey}`,
          ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: method === 'POST' ? encode(params ?? {}).join('&') : undefined,
      });
    } catch (err) {
      console.error('Stripe request failed:', err.message);
      fail(ErrorCodes.PAYMENT_FAILED, 'Could not reach the payment provider. Please try again.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('Stripe error:', res.status, data?.error?.message);
      fail(ErrorCodes.PAYMENT_FAILED, data?.error?.message ?? 'The payment provider rejected the request.');
    }
    return data;
  };
  return {
    createCheckoutSession: (params) => call('POST', '/checkout/sessions', params),
    retrieveCheckoutSession: (id) => call('GET', `/checkout/sessions/${encodeURIComponent(id)}`),
    refundPaymentIntent: (paymentIntent, idempotencyKey) => call('POST', '/refunds', { payment_intent: paymentIntent }, idempotencyKey),
  };
};

// Payment layer on top of the existing service. It never changes booking rules: once a payment is
// confirmed it calls the same `service.book()` as before, and refunds follow the booking's own status.
export const createPaymentService = ({ db, service, stripe, now = () => Date.now(), publicUrl }) => {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const inFlight = new Map(); // session id -> promise, so a double-click cannot book twice

  const requireAttendee = (user) => {
    if (!user || user.role !== 'attendee') fail(ErrorCodes.FORBIDDEN, 'requires role: attendee');
  };
  const baseUrl = (origin) => (publicUrl ?? origin ?? '').replace(/\/+$/, '');

  // Sends money back for every paid-by-card booking that has since been refunded (cancelled, or the event was deleted).
  // Safe to call any time: a refund is only attempted once per payment, and a failed one is retried on the next call.
  const settleRefunds = async () => {
    const due = all(
      `SELECT p.session_id, p.payment_intent FROM payments p JOIN bookings b ON b.id = p.booking_id
       WHERE b.status = 'refunded' AND p.refunded_at IS NULL AND p.payment_intent IS NOT NULL`,
    );
    let refunded = 0;
    let failed = 0;
    for (const p of due) {
      try {
        const r = await stripe.refundPaymentIntent(p.payment_intent, `refund_${p.session_id}`);
        run('UPDATE payments SET refunded_at = ?, refund_id = ? WHERE session_id = ?', now(), r.id ?? null, p.session_id);
        refunded += 1;
      } catch (err) {
        failed += 1;
        console.error(`Card refund for ${p.session_id} failed; it will be retried:`, err.message);
      }
    }
    return { refunded, failed };
  };

  const confirmOnce = async (user, sessionId) => {
    const existing = one('SELECT booking_id FROM payments WHERE session_id = ?', sessionId);
    if (existing?.booking_id) {
      const b = service.getBooking(user, existing.booking_id);
      if (b.userId !== user.id) fail(ErrorCodes.FORBIDDEN, 'not your payment');
      return { ...b, alreadyConfirmed: true };
    }
    const session = await stripe.retrieveCheckoutSession(sessionId);
    if (session.metadata?.user_id !== user.id) fail(ErrorCodes.FORBIDDEN, 'not your payment');
    if (session.payment_status !== 'paid') fail(ErrorCodes.PAYMENT_NOT_COMPLETED, 'Payment has not been completed.');
    const paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
    const eventId = session.metadata.event_id;
    const quantity = Number(session.metadata.quantity);
    const amountKobo = Number(session.amount_total);

    const refundNow = async (reason) => {
      if (paymentIntent) await stripe.refundPaymentIntent(paymentIntent, `refund_${sessionId}`);
      run(
        `INSERT OR IGNORE INTO payments (session_id, payment_intent, booking_id, user_id, event_id, amount_kobo, created_at, refunded_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
        sessionId, paymentIntent, user.id, eventId, amountKobo, now(), now(),
      );
      fail(ErrorCodes.PAYMENT_FAILED, `${reason} Your payment has been refunded.`);
    };

    // Book with the unchanged booking rules. If it cannot be honoured now, the customer gets their money back.
    let booking;
    try {
      const event = service.getEvent(eventId);
      if (event.priceKobo * quantity !== amountKobo) await refundNow('The ticket price changed while you were paying.');
      booking = service.book(user, eventId, quantity);
    } catch (err) {
      if (err instanceof DomainError && err.code !== ErrorCodes.PAYMENT_FAILED && err.code !== ErrorCodes.FORBIDDEN) {
        await refundNow(err.code === ErrorCodes.SOLD_OUT ? 'The last seats were taken while you were paying.' : `The booking could not be completed (${err.message}).`);
      }
      throw err;
    }
    run(
      'INSERT INTO payments (session_id, payment_intent, booking_id, user_id, event_id, amount_kobo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      sessionId, paymentIntent, booking.id, user.id, eventId, amountKobo, now(),
    );
    return booking;
  };

  return {
    enabled: true,

    // With payments on, paid events must go through checkout so nobody can book them for free.
    assertDirectBookingAllowed(eventId) {
      if (service.getEvent(eventId).priceKobo > 0) fail(ErrorCodes.PAYMENT_REQUIRED, 'This event needs payment. Use checkout to pay and book.');
    },

    // Step 1: create a Stripe Checkout page for the seats the attendee wants.
    async startCheckout(user, eventId, quantity = 1, origin) {
      requireAttendee(user);
      assertQuantity(quantity);
      const event = service.getEvent(eventId);
      if (event.priceKobo === 0) fail(ErrorCodes.INVALID_ARGUMENT, 'This event is free. Book it directly.');
      assertEnoughSeats(event.seatsLeft, quantity);
      const base = baseUrl(origin);
      const session = await stripe.createCheckoutSession({
        mode: 'payment',
        client_reference_id: user.id,
        success_url: `${base}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}/?payment=cancelled`,
        line_items: [{
          quantity,
          price_data: { currency: 'ngn', unit_amount: event.priceKobo, product_data: { name: event.name } },
        }],
        metadata: { user_id: user.id, event_id: event.id, quantity },
      });
      return { sessionId: session.id, url: session.url };
    },

    // Step 2: after Stripe sends the customer back, verify the payment with Stripe and create the booking.
    confirm(user, sessionId) {
      requireAttendee(user);
      if (typeof sessionId !== 'string' || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) fail(ErrorCodes.INVALID_ARGUMENT, 'sessionId is required');
      if (!inFlight.has(sessionId)) {
        inFlight.set(sessionId, confirmOnce(user, sessionId).finally(() => inFlight.delete(sessionId)));
      }
      return inFlight.get(sessionId);
    },

    settleRefunds,
  };
};
