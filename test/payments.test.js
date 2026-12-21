import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createService } from '../src/service.js';
import { createApp } from '../src/server.js';
import { createPaymentService, createPaystackClient } from '../src/payments.js';

const makeFakePaystack = () => {
  const transactions = new Map();
  const refunds = [];
  const fetchImpl = async (url, { method, body, headers }) => {
    assert.match(headers.authorization, /^Bearer sk_test_/);
    const request = body ? JSON.parse(body) : {};
    const u = new URL(url);
    const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (method === 'POST' && u.pathname === '/transaction/initialize') {
      const transaction = {
        reference: request.reference,
        status: 'ongoing',
        amount: request.amount,
        currency: request.currency,
        metadata: request.metadata,
        callback_url: request.callback_url,
      };
      transactions.set(request.reference, transaction);
      return json(200, {
        status: true,
        data: { reference: request.reference, authorization_url: `https://checkout.paystack.com/${request.reference}` },
      });
    }
    if (method === 'GET' && u.pathname.startsWith('/transaction/verify/')) {
      const transaction = transactions.get(decodeURIComponent(u.pathname.split('/').pop()));
      return transaction
        ? json(200, { status: true, data: transaction })
        : json(404, { status: false, message: 'Transaction not found' });
    }
    if (method === 'POST' && u.pathname === '/refund') {
      const reference = request.transaction;
      if (!refunds.some((refund) => refund.reference === reference)) {
        refunds.push({ reference, id: `rf_${refunds.length + 1}` });
      }
      return json(200, { status: true, data: { id: refunds.find((refund) => refund.reference === reference).id } });
    }
    return json(404, { status: false, message: 'unexpected call' });
  };
  return {
    fetchImpl,
    transactions,
    refunds,
    pay: (reference) => { transactions.get(reference).status = 'success'; },
  };
};

let server, base, svc, paystack, fake, payments;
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
  fake = makeFakePaystack();
  paystack = createPaystackClient({ secretKey: 'sk_test_dummy', fetchImpl: fake.fetchImpl });
  payments = createPaymentService({ db, service: svc, paystack, publicUrl: 'https://tickets.example.com' });
  server = createApp({ service: svc, payments });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

const newEvent = async (seats, priceKobo = 500_000) =>
  (await call('POST', '/events', { token: org.token, body: { name: 'Show', priceKobo, seats } })).body;
const checkout = (eventId, token = ade.token, extra = {}) => call('POST', `/events/${eventId}/checkout`, {
  token,
  body: { email: 'attendee@example.com', ...extra },
});

test('Paystack client rejects non-Paystack secret keys', () => {
  assert.throws(
    () => createPaystackClient({ secretKey: 'rk_test_not_a_paystack_key' }),
    /Paystack secret key beginning with sk_test_ or sk_live_/,
  );
});

test('config reports payments on, and paid events cannot be booked without paying', async () => {
  assert.deepEqual((await call('GET', '/config')).body, { paymentsEnabled: true });
  const event = await newEvent(5);
  const response = await call('POST', `/events/${event.id}/bookings`, { token: ade.token, body: {} });
  assert.equal(response.status, 402);
  assert.equal(response.body.error, 'PAYMENT_REQUIRED');
  assert.equal((await call('GET', `/events/${event.id}`)).body.seatsLeft, 5);
});

test('free events still book directly', async () => {
  const event = await newEvent(5, 0);
  assert.equal((await call('POST', `/events/${event.id}/bookings`, { token: ade.token, body: {} })).status, 201);
  assert.equal((await checkout(event.id)).body.error, 'INVALID_ARGUMENT');
});

test('checkout -> pay -> verify creates the booking once in kobo/NGN', async () => {
  const event = await newEvent(5, 1_500_000);
  const response = await checkout(event.id, ade.token, { quantity: 2 });
  assert.equal(response.status, 200);
  assert.match(response.body.url, /^https:\/\/checkout\.paystack\.com\//);
  const transaction = fake.transactions.get(response.body.reference);
  assert.equal(transaction.currency, 'NGN');
  assert.equal(transaction.amount, 3_000_000);
  assert.equal(transaction.callback_url, 'https://tickets.example.com/?payment=success');
  assert.equal(transaction.metadata.user_id, ade.id);
  assert.equal(transaction.metadata.event_id, event.id);
  assert.equal(transaction.metadata.quantity, 2);

  const early = await call('POST', '/payments/confirm', { token: ade.token, body: { reference: response.body.reference } });
  assert.equal(early.status, 402);
  assert.equal(early.body.error, 'PAYMENT_NOT_COMPLETED');
  assert.equal((await call('GET', `/events/${event.id}`)).body.seatsLeft, 5);

  fake.pay(response.body.reference);
  assert.equal((await call('POST', '/payments/confirm', {
    token: bayo.token,
    body: { reference: response.body.reference },
  })).status, 403);

  const [first, second] = await Promise.all([
    call('POST', '/payments/confirm', { token: ade.token, body: { reference: response.body.reference } }),
    call('POST', '/payments/confirm', { token: ade.token, body: { reference: response.body.reference } }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(first.body.id, second.body.id);
  assert.equal(first.body.quantity, 2);
  assert.match(first.body.amount, /₦\s?30,000\.00/);
  assert.equal((await call('GET', `/events/${event.id}`)).body.seatsLeft, 3);

  const again = await call('POST', '/payments/confirm', { token: ade.token, body: { reference: response.body.reference } });
  assert.equal(again.body.id, first.body.id);
  assert.equal((await call('GET', `/events/${event.id}`)).body.seatsLeft, 3);
});

test('cancelling a Paystack-paid booking refunds the transaction exactly once', async () => {
  const event = await newEvent(2, 200_000);
  const response = (await checkout(event.id)).body;
  fake.pay(response.reference);
  const booking = (await call('POST', '/payments/confirm', { token: ade.token, body: { reference: response.reference } })).body;
  const before = fake.refunds.length;
  const cancel = await call('POST', `/bookings/${booking.id}/cancel`, { token: ade.token });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.booking.status, 'refunded');
  assert.equal(fake.refunds.length, before + 1);
  assert.equal(fake.refunds.at(-1).reference, response.reference);
  assert.equal((await payments.settleRefunds()).refunded, 0);
  assert.equal(fake.refunds.length, before + 1);
});

test('deleting an event refunds Paystack transactions for unused tickets', async () => {
  const event = await newEvent(3, 100_000);
  const response = (await checkout(event.id, bayo.token)).body;
  fake.pay(response.reference);
  await call('POST', '/payments/confirm', { token: bayo.token, body: { reference: response.reference } });
  const before = fake.refunds.length;
  const deleted = await call('DELETE', `/events/${event.id}`, { token: org.token });
  assert.equal(deleted.body.refundedBookings, 1);
  assert.equal(fake.refunds.length, before + 1);
});

test('if seats vanish while paying, customer is refunded and no booking is made', async () => {
  const event = await newEvent(1, 300_000);
  const first = (await checkout(event.id)).body;
  const second = (await checkout(event.id, bayo.token)).body;
  fake.pay(second.reference);
  assert.equal((await call('POST', '/payments/confirm', {
    token: bayo.token,
    body: { reference: second.reference },
  })).status, 201);
  fake.pay(first.reference);
  const before = fake.refunds.length;
  const response = await call('POST', '/payments/confirm', { token: ade.token, body: { reference: first.reference } });
  assert.equal(response.status, 402);
  assert.equal(response.body.error, 'PAYMENT_FAILED');
  assert.match(response.body.message, /refunded/);
  assert.equal(fake.refunds.length, before + 1);
  assert.equal((await call('GET', '/bookings', { token: ade.token })).body.filter((booking) => booking.eventId === event.id).length, 0);
});

test('checkout validates email, sold out, quantity, role, and payment reference', async () => {
  const event = await newEvent(1, 100_000);
  assert.equal((await checkout(event.id, ade.token, { quantity: 2 })).body.error, 'SOLD_OUT');
  assert.equal((await checkout(event.id, ade.token, { quantity: 0 })).status, 400);
  assert.equal((await call('POST', `/events/${event.id}/checkout`, {
    token: ade.token,
    body: { quantity: 1, email: 'not-an-email' },
  })).status, 400);
  assert.equal((await checkout(event.id, org.token)).status, 403);
  assert.equal((await call('POST', '/checkout', { token: ade.token, body: {} })).status, 404);
  assert.equal((await call('POST', '/payments/confirm', { token: ade.token, body: { reference: '../x' } })).status, 400);
  assert.equal((await call('POST', `/events/${event.id}/checkout`, {
    body: { email: 'attendee@example.com' },
  })).status, 401);
});
