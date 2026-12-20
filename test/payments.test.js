import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createService } from '../src/service.js';
import { createApp } from '../src/server.js';
import { createPaymentService, createStripeClient } from '../src/payments.js';

// A tiny in-memory stand-in for Stripe so tests never touch the network.
const makeFakeStripe = () => {
  const sessions = new Map();
  const refunds = [];
  let n = 0;
  const fetchImpl = async (url, { method, body, headers }) => {
    assert.match(headers.authorization, /^Bearer rk_test_/);
    const u = new URL(url);
    const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (method === 'POST' && u.pathname === '/v1/checkout/sessions') {
      const p = new URLSearchParams(body);
      n += 1;
      const s = {
        id: `cs_test_${n}`,
        url: `https://checkout.stripe.com/c/pay/cs_test_${n}`,
        payment_status: 'unpaid',
        payment_intent: `pi_test_${n}`,
        amount_total: Number(p.get('line_items[0][price_data][unit_amount]')) * Number(p.get('line_items[0][quantity]')),
        currency: p.get('line_items[0][price_data][currency]'),
        metadata: { user_id: p.get('metadata[user_id]'), event_id: p.get('metadata[event_id]'), quantity: p.get('metadata[quantity]') },
        success_url: p.get('success_url'),
      };
      sessions.set(s.id, s);
      return json(200, s);
    }
    if (method === 'GET' && u.pathname.startsWith('/v1/checkout/sessions/')) {
      const s = sessions.get(u.pathname.split('/').pop());
      return s ? json(200, s) : json(404, { error: { message: 'No such session' } });
    }
    if (method === 'POST' && u.pathname === '/v1/refunds') {
      const pi = new URLSearchParams(body).get('payment_intent');
      const key = headers['idempotency-key'];
      if (!refunds.some((r) => r.key === key)) refunds.push({ pi, key, id: `re_${refunds.length + 1}` });
      return json(200, { id: refunds.find((r) => r.key === key).id });
    }
    return json(404, { error: { message: 'unexpected call' } });
  };
  return { fetchImpl, sessions, refunds, pay: (id) => { sessions.get(id).payment_status = 'paid'; } };
};

let server, base, svc, stripe, fake, payments;
let org, ade, bayo;

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

before(async () => {
  const db = openDb(':memory:');
  svc = createService({ db, secret: 'pay-test-secret' });
  [org, ade, bayo] = [
    svc.createUser({ name: 'Org', role: 'organizer' }),
    svc.createUser({ name: 'Ade', role: 'attendee' }),
    svc.createUser({ name: 'Bayo', role: 'attendee' }),
  ];
  fake = makeFakeStripe();
  stripe = createStripeClient({ secretKey: 'rk_test_dummy', fetchImpl: fake.fetchImpl });
  payments = createPaymentService({ db, service: svc, stripe, publicUrl: 'https://tickets.example.com' });
  server = createApp({ service: svc, payments });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

const newEvent = async (seats, priceKobo = 500_000) =>
  (await call('POST', '/events', { token: org.token, body: { name: 'Show', priceKobo, seats } })).body;

test('config reports payments on, and paid events cannot be booked without paying', async () => {
  assert.deepEqual((await call('GET', '/config')).body, { paymentsEnabled: true });
  const e = await newEvent(5);
  const r = await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} });
  assert.equal(r.status, 402);
  assert.equal(r.body.error, 'PAYMENT_REQUIRED');
  assert.equal((await call('GET', `/events/${e.id}`)).body.seatsLeft, 5);
});

test('free events still book directly', async () => {
  const e = await newEvent(5, 0);
  assert.equal((await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).status, 201);
  assert.equal((await call('POST', `/events/${e.id}/checkout`, { token: ade.token, body: {} })).status, 400);
});

test('checkout -> pay -> confirm creates the booking once, in kobo/NGN', async () => {
  const e = await newEvent(5, 1_500_000);
  const c = await call('POST', `/events/${e.id}/checkout`, { token: ade.token, body: { quantity: 2 } });
  assert.equal(c.status, 200);
  assert.match(c.body.url, /^https:\/\/checkout\.stripe\.com\//);
  const session = fake.sessions.get(c.body.sessionId);
  assert.equal(session.currency, 'ngn');
  assert.equal(session.amount_total, 3_000_000);
  assert.equal(session.success_url, 'https://tickets.example.com/?payment=success&session_id={CHECKOUT_SESSION_ID}');

  // Not paid yet: no booking, seats untouched.
  const early = await call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: c.body.sessionId } });
  assert.equal(early.status, 402);
  assert.equal(early.body.error, 'PAYMENT_NOT_COMPLETED');
  assert.equal((await call('GET', `/events/${e.id}`)).body.seatsLeft, 5);

  fake.pay(c.body.sessionId);
  // Someone else cannot claim ade's payment.
  assert.equal((await call('POST', '/payments/confirm', { token: bayo.token, body: { sessionId: c.body.sessionId } })).status, 403);

  const [a, b] = await Promise.all([
    call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: c.body.sessionId } }),
    call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: c.body.sessionId } }),
  ]);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(a.body.id, b.body.id);
  assert.equal(a.body.quantity, 2);
  assert.match(a.body.amount, /₦\s?30,000\.00/);
  assert.equal((await call('GET', `/events/${e.id}`)).body.seatsLeft, 3);

  const again = await call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: c.body.sessionId } });
  assert.equal(again.body.id, a.body.id);
  assert.equal((await call('GET', `/events/${e.id}`)).body.seatsLeft, 3);
});

test('cancelling a card-paid booking refunds the card exactly once', async () => {
  const e = await newEvent(2, 200_000);
  const c = (await call('POST', `/events/${e.id}/checkout`, { token: ade.token, body: {} })).body;
  fake.pay(c.sessionId);
  const booking = (await call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: c.sessionId } })).body;
  const before = fake.refunds.length;
  const cancel = await call('POST', `/bookings/${booking.id}/cancel`, { token: ade.token });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.booking.status, 'refunded');
  assert.equal(fake.refunds.length, before + 1);
  assert.equal(fake.refunds.at(-1).pi, fake.sessions.get(c.sessionId).payment_intent);
  assert.equal((await payments.settleRefunds()).refunded, 0);
  assert.equal(fake.refunds.length, before + 1);
});

test('deleting an event refunds card payments for unused tickets', async () => {
  const e = await newEvent(3, 100_000);
  const c = (await call('POST', `/events/${e.id}/checkout`, { token: bayo.token, body: {} })).body;
  fake.pay(c.sessionId);
  await call('POST', '/payments/confirm', { token: bayo.token, body: { sessionId: c.sessionId } });
  const before = fake.refunds.length;
  const del = await call('DELETE', `/events/${e.id}`, { token: org.token });
  assert.equal(del.body.refundedBookings, 1);
  assert.equal(fake.refunds.length, before + 1);
});

test('if the seats vanish while paying, the customer is refunded and no booking is made', async () => {
  const e = await newEvent(1, 300_000);
  const c = (await call('POST', `/events/${e.id}/checkout`, { token: ade.token, body: {} })).body;
  // Bayo takes the last seat through his own paid checkout first.
  const c2 = (await call('POST', `/events/${e.id}/checkout`, { token: bayo.token, body: {} })).body;
  fake.pay(c2.sessionId);
  assert.equal((await call('POST', '/payments/confirm', { token: bayo.token, body: { sessionId: c2.sessionId } })).status, 201);
  fake.pay(c.sessionId);
  const before = fake.refunds.length;
  const r = await call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: c.sessionId } });
  assert.equal(r.status, 402);
  assert.equal(r.body.error, 'PAYMENT_FAILED');
  assert.match(r.body.message, /refunded/);
  assert.equal(fake.refunds.length, before + 1);
  assert.equal((await call('GET', '/bookings', { token: ade.token })).body.filter((b) => b.eventId === e.id).length, 0);
});

test('checkout validates: sold out, bad quantity, organizers, bad session id', async () => {
  const e = await newEvent(1, 100_000);
  assert.equal((await call('POST', `/events/${e.id}/checkout`, { token: ade.token, body: { quantity: 2 } })).body.error, 'SOLD_OUT');
  assert.equal((await call('POST', `/events/${e.id}/checkout`, { token: ade.token, body: { quantity: 0 } })).status, 400);
  assert.equal((await call('POST', `/events/${e.id}/checkout`, { token: org.token, body: {} })).status, 403);
  assert.equal((await call('POST', '/checkout', { token: ade.token, body: {} })).status, 404);
  assert.equal((await call('POST', '/payments/confirm', { token: ade.token, body: { sessionId: '../x' } })).status, 400);
  assert.equal((await call('POST', `/events/${e.id}/checkout`, { body: {} })).status, 401);
});
