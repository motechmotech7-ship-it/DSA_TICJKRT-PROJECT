import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createService } from '../src/service.js';
import { createApp } from '../src/server.js';

let server, base, svc, clock, mainDb;
let org, staff, ade, bayo, dayo;

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

before(async () => {
  clock = 1_000_000;
  mainDb = openDb(':memory:');
  svc = createService({ db: mainDb, secret: 'api-test-secret', now: () => clock, ticketTtlMs: 60_000, roleCodes: { organizer: 'org-code', staff: 'staff-code' } });
  [org, staff, ade, bayo, dayo] = [
    svc.createUser({ name: 'Org', role: 'organizer' }),
    svc.createUser({ name: 'Staff', role: 'staff' }),
    svc.createUser({ name: 'Ade', role: 'attendee' }),
    svc.createUser({ name: 'Bayo', role: 'attendee' }),
    svc.createUser({ name: 'Dayo', role: 'attendee' }),
  ];
  server = createApp({ service: svc });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

const newEvent = async (seats, priceKobo = 500_000) =>
  (await call('POST', '/events', { token: org.token, body: { name: 'Show', priceKobo, seats } })).body;

test('health, 404 and 405', async () => {
  assert.deepEqual((await call('GET', '/health')).body, { status: 'ok' });
  assert.equal((await call('POST', '/health')).status, 405);
  assert.equal((await call('GET', '/nope')).status, 404);
});

test('authentication and roles', async () => {
  assert.equal((await call('POST', '/events', { body: {} })).status, 401);
  assert.equal((await call('POST', '/events', { token: 'bad', body: {} })).status, 401);
  const attendeeCreate = await call('POST', '/events', { token: ade.token, body: { name: 'X', priceKobo: 1, seats: 1 } });
  assert.equal(attendeeCreate.status, 403);
  const e = await newEvent(5);
  assert.equal((await call('POST', `/events/${e.id}/bookings`, { token: org.token, body: {} })).status, 403);
});

test('event shows price in naira and booking reduces seats', async () => {
  const e = await newEvent(3, 1_500_000);
  assert.match(e.price, /₦\s?15,000\.00/);
  const b = await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: { quantity: 2 } });
  assert.equal(b.status, 201);
  assert.match(b.body.amount, /₦\s?30,000\.00/);
  assert.equal((await call('GET', `/events/${e.id}`)).body.seatsLeft, 1);
});

test('asking for more seats than left returns SOLD_OUT', async () => {
  const e = await newEvent(1);
  const r = await call('POST', `/events/${e.id}/bookings`, { token: bayo.token, body: { quantity: 2 } });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'SOLD_OUT');
  assert.equal((await call('POST', `/events/${e.id}/bookings`, { token: bayo.token, body: { quantity: 0 } })).status, 400);
});

test('booking ownership is enforced', async () => {
  const e = await newEvent(2);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).body;
  assert.equal((await call('GET', `/bookings/${b.id}`, { token: bayo.token })).status, 403);
  assert.equal((await call('GET', `/bookings/${b.id}`, { token: ade.token })).status, 200);
  assert.equal((await call('POST', `/bookings/${b.id}/cancel`, { token: bayo.token })).status, 403);
  assert.equal((await call('GET', `/bookings/${b.id}/ticket`, { token: bayo.token })).status, 403);
});

test('cancel refunds, restores seat, promotes waitlist FIFO, and rejects a second cancel', async () => {
  const e = await newEvent(1, 200_000);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).body;
  assert.equal((await call('POST', `/events/${e.id}/waitlist`, { token: bayo.token })).body.position, 1);
  assert.equal((await call('POST', `/events/${e.id}/waitlist`, { token: dayo.token })).body.position, 2);
  assert.equal((await call('POST', `/events/${e.id}/waitlist`, { token: bayo.token })).status, 409);

  const c = await call('POST', `/bookings/${b.id}/cancel`, { token: ade.token });
  assert.equal(c.status, 200);
  assert.equal(c.body.booking.status, 'refunded');
  assert.match(c.body.booking.refund, /₦\s?2,000\.00/);
  assert.equal(c.body.promoted.length, 1);
  assert.equal(c.body.promoted[0].userId, bayo.id);
  assert.equal((await call('GET', `/events/${e.id}`)).body.seatsLeft, 0);
  assert.deepEqual(svc.waitlistOf(e.id), [dayo.id]);

  const again = await call('POST', `/bookings/${b.id}/cancel`, { token: ade.token });
  assert.equal(again.body.error, 'ALREADY_CANCELLED');
  assert.equal((await call('DELETE', `/events/${e.id}/waitlist`, { token: dayo.token })).status, 200);
  assert.equal((await call('DELETE', `/events/${e.id}/waitlist`, { token: dayo.token })).body.error, 'NOT_ON_WAITLIST');
});

test('check-in: success once, repeat scan rejected, staff only', async () => {
  const e = await newEvent(2);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).body;
  const t = (await call('GET', `/bookings/${b.id}/ticket`, { token: ade.token })).body;
  assert.ok(t.qrPayload.includes('.'));

  assert.equal((await call('POST', '/checkin', { token: ade.token, body: { qrPayload: t.qrPayload } })).status, 403);
  const ok = await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload, eventId: e.id } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.booking.checkedInAt, clock);
  const repeat = await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload } });
  assert.equal(repeat.status, 409);
  assert.equal(repeat.body.error, 'ALREADY_CHECKED_IN');
  assert.equal((await call('POST', `/bookings/${b.id}/cancel`, { token: ade.token })).status, 409);
});

test('check-in rejects wrong event, tampering, expiry, and refunded tickets', async () => {
  const e = await newEvent(3);
  const other = await newEvent(3);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).body;
  const t = (await call('GET', `/bookings/${b.id}/ticket`, { token: ade.token })).body;

  const wrong = await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload, eventId: other.id } });
  assert.equal(wrong.body.error, 'WRONG_EVENT');

  const [, sig] = t.qrPayload.split('.');
  const forged = Buffer.from(JSON.stringify({ bookingId: b.id, eventId: other.id, exp: clock + 99_999 })).toString('base64url');
  const tam = await call('POST', '/checkin', { token: staff.token, body: { qrPayload: `${forged}.${sig}` } });
  assert.equal(tam.body.error, 'INVALID_TICKET');

  await call('POST', `/bookings/${b.id}/cancel`, { token: ade.token });
  const refunded = await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload } });
  assert.equal(refunded.body.error, 'TICKET_NOT_VALID');
  assert.equal((await call('GET', `/bookings/${b.id}/ticket`, { token: ade.token })).body.error, 'TICKET_NOT_VALID');

  const b2 = (await call('POST', `/events/${e.id}/bookings`, { token: bayo.token, body: {} })).body;
  const t2 = (await call('GET', `/bookings/${b2.id}/ticket`, { token: bayo.token })).body;
  clock += 61_000;
  const expired = await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t2.qrPayload } });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error, 'TICKET_EXPIRED');
});

test('frontend is served with safe headers; /me, /register, my bookings and my waitlist work', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await page.text(), /Event Tickets/);
  for (const f of ['app.js', 'qr.js']) assert.match((await fetch(`${base}/${f}`)).headers.get('content-type'), /javascript/);
  assert.equal((await fetch(`${base}/style.css`)).status, 200);
  assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 404);
  assert.equal((await fetch(`${base}/src/service.js`)).status, 404);

  assert.equal((await call('GET', '/me')).status, 401);
  assert.deepEqual((await call('GET', '/me', { token: staff.token })).body, { id: staff.id, name: 'Staff', role: 'staff', username: null });
  const reg = await call('POST', '/register', { body: { name: 'New Person', username: 'newperson', password: 'password123' } });
  assert.equal(reg.status, 201);
  assert.equal((await call('GET', '/me', { token: reg.body.token })).body.role, 'attendee');
  assert.equal((await call('POST', '/register', { body: { name: '  ', username: 'blankname', password: 'password123' } })).status, 400);

  const e = await newEvent(1, 100_000);
  const mine = (await call('POST', `/events/${e.id}/bookings`, { token: reg.body.token, body: {} })).body;
  await call('POST', `/events/${e.id}/waitlist`, { token: ade.token });
  const list = (await call('GET', '/bookings', { token: reg.body.token })).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, mine.id);
  assert.equal(list[0].eventName, 'Show');
  assert.deepEqual((await call('GET', '/waitlist', { token: ade.token })).body.filter((w) => w.eventId === e.id), [{ eventId: e.id, position: 1 }]);
  assert.deepEqual((await call('GET', '/bookings', { token: bayo.token })).body.filter((b) => b.eventId === e.id), []);
});

test('bad JSON body is a 400', async () => {
  const res = await fetch(`${base}/events`, { method: 'POST', headers: { authorization: `Bearer ${org.token}` }, body: '{oops' });
  assert.equal(res.status, 400);
});

test('data persists across service instances on a file database', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'das-'));
  let db1;
  let db2;
  try {
    const path = join(dir, 't.db');
    db1 = openDb(path);
    const s1 = createService({ db: db1, secret: 'x' });
    const o = s1.createUser({ name: 'O', role: 'organizer' });
    const ev = s1.createEvent(o, { name: 'Persist', priceKobo: 100, seats: 4 });
    db2 = openDb(path);
    const s2 = createService({ db: db2, secret: 'x' });
    assert.equal(s2.getEvent(ev.id).name, 'Persist');
    assert.equal(s2.userCount(), 1);
  } finally {
    db2?.close();
    db1?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('register and log in as attendee; passwords are hashed; usernames are unique ignoring case', async () => {
  const r = await call('POST', '/register', { body: { name: 'Chi Okoro', username: 'Chi_Okoro', password: 'correct horse' } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.user, { id: r.body.user.id, name: 'Chi Okoro', role: 'attendee', username: 'Chi_Okoro' });
  assert.equal((await call('GET', '/me', { token: r.body.token })).body.username, 'Chi_Okoro');

  const login = await call('POST', '/login', { body: { username: 'chi_okoro', password: 'correct horse' } });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, 'attendee');
  assert.notEqual(login.body.token, r.body.token);

  const row = mainDb.prepare('SELECT password_hash FROM users WHERE username = ?').get('Chi_Okoro');
  assert.match(row.password_hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.ok(!row.password_hash.includes('correct horse'));
  const dup = await call('POST', '/register', { body: { name: 'Other', username: 'CHI_OKORO', password: 'another pass' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'USERNAME_TAKEN');
});

test('register validates name, username and password', async () => {
  const bad = [
    { name: 'A', username: 'ab', password: 'password123' },
    { name: 'A', username: 'has space', password: 'password123' },
    { name: 'A', username: 'validname', password: 'short' },
    { name: '', username: 'validname', password: 'password123' },
    { name: 'A', username: 'validname', password: 'password123', role: 'admin' },
  ];
  for (const body of bad) assert.equal((await call('POST', '/register', { body })).status, 400, JSON.stringify(body));
  assert.equal((await call('POST', '/register', { body: [] })).status, 400);
});

test('organizer and staff registration needs the right access code', async () => {
  const base = { name: 'Boss', username: 'boss_one', password: 'password123' };
  const none = await call('POST', '/register', { body: { ...base, role: 'organizer' } });
  assert.equal(none.status, 403);
  const wrong = await call('POST', '/register', { body: { ...base, role: 'organizer', accessCode: 'nope' } });
  assert.equal(wrong.status, 403);
  assert.equal((await call('POST', '/login', { body: { username: 'boss_one', password: 'password123' } })).status, 401);

  const orgReg = await call('POST', '/register', { body: { ...base, role: 'organizer', accessCode: 'org-code' } });
  assert.equal(orgReg.status, 201);
  assert.equal(orgReg.body.user.role, 'organizer');
  const ev = await call('POST', '/events', { token: orgReg.body.token, body: { name: 'By Registered Org', priceKobo: 100, seats: 5 } });
  assert.equal(ev.status, 201);

  const staffCodeForOrg = await call('POST', '/register', { body: { name: 'S', username: 'staffer1', password: 'password123', role: 'organizer', accessCode: 'staff-code' } });
  assert.equal(staffCodeForOrg.status, 403);
  const staffReg = await call('POST', '/register', { body: { name: 'S', username: 'staffer1', password: 'password123', role: 'staff', accessCode: 'staff-code' } });
  assert.equal(staffReg.status, 201);
  assert.equal((await call('POST', '/checkin', { token: staffReg.body.token, body: { qrPayload: 'x' } })).body.error, 'INVALID_TICKET');
});

test('role registration is disabled when the server has no access code for it', async () => {
  const noCodes = createService({ db: openDb(':memory:'), secret: 'x' });
  assert.throws(() => noCodes.register({ name: 'A', username: 'someone', password: 'password123', role: 'staff', accessCode: 'anything' }), (e) => e.code === 'FORBIDDEN');
});

test('wrong password and unknown user get the same generic 401; logout ends the session', async () => {
  await call('POST', '/register', { body: { name: 'Lola', username: 'lola', password: 'lola-pass-1' } });
  const wrongPw = await call('POST', '/login', { body: { username: 'lola', password: 'bad password' } });
  const noUser = await call('POST', '/login', { body: { username: 'nobody', password: 'bad password' } });
  assert.equal(wrongPw.status, 401);
  assert.equal(noUser.status, 401);
  assert.equal(wrongPw.body.message, noUser.body.message);
  assert.equal((await call('POST', '/login', { body: {} })).status, 401);

  const { body } = await call('POST', '/login', { body: { username: 'lola', password: 'lola-pass-1' } });
  assert.equal((await call('GET', '/me', { token: body.token })).status, 200);
  assert.equal((await call('POST', '/logout', { token: body.token })).status, 200);
  assert.equal((await call('GET', '/me', { token: body.token })).status, 401);
});

test('sessions expire', async () => {
  const short = createService({ db: openDb(':memory:'), secret: 'x', now: () => clock, sessionTtlMs: 1000 });
  const { token } = short.register({ name: 'T', username: 'timed', password: 'password123' });
  assert.equal(short.authenticate(token).username, 'timed');
  clock += 2000;
  assert.throws(() => short.authenticate(token), (e) => e.code === 'UNAUTHENTICATED');
});

test('repeated wrong passwords lock the account for a while', async () => {
  const local = createService({ db: openDb(':memory:'), secret: 'x', now: () => clock });
  local.register({ name: 'Tolu', username: 'tolu', password: 'right-password' });
  for (let i = 0; i < 8; i++) assert.throws(() => local.login({ username: 'tolu', password: 'wrong' }), (e) => e.code === 'UNAUTHENTICATED');
  assert.throws(() => local.login({ username: 'tolu', password: 'right-password' }), (e) => e.code === 'TOO_MANY_ATTEMPTS');
  clock += 16 * 60_000;
  assert.equal(local.login({ username: 'tolu', password: 'right-password' }).user.username, 'tolu');
});

test('an older database without accounts is upgraded and keeps its data', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'das-old-'));
  let old;
  let upgraded;
  try {
    const path = join(dir, 'old.db');
    old = new DatabaseSync(path);
    old.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, token TEXT NOT NULL UNIQUE);
              INSERT INTO users VALUES ('u1', 'Legacy', 'staff', 'legacy-token');`);
    old.close();
    old = undefined;
    upgraded = openDb(path);
    const s = createService({ db: upgraded, secret: 'x' });
    assert.equal(s.authenticate('legacy-token').name, 'Legacy');
    assert.equal(s.register({ name: 'New', username: 'brandnew', password: 'password123' }).user.role, 'attendee');
  } finally {
    old?.close();
    upgraded?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- organizer manages events ----------
test('organizer can update an event; attendees cannot; past bookings keep the price they paid', async () => {
  const e = await newEvent(5, 100_000);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: { quantity: 2 } })).body;
  assert.equal((await call('PUT', `/events/${e.id}`, { token: ade.token, body: { name: 'Hacked' } })).status, 403);
  assert.equal((await call('PUT', `/events/${e.id}`, { body: { name: 'Hacked' } })).status, 401);

  const up = await call('PUT', `/events/${e.id}`, { token: org.token, body: { name: 'Renamed Show', priceKobo: 250_000, seats: 8 } });
  assert.equal(up.status, 200);
  assert.equal(up.body.name, 'Renamed Show');
  assert.match(up.body.price, /₦\s?2,500\.00/);
  assert.equal(up.body.seatsTotal, 8);
  assert.equal(up.body.seatsLeft, 6);

  const partial = await call('PUT', `/events/${e.id}`, { token: org.token, body: { name: 'Only Name Changed' } });
  assert.equal(partial.body.seatsTotal, 8);
  assert.equal(partial.body.priceKobo, 250_000);
  assert.match((await call('GET', `/bookings/${b.id}`, { token: ade.token })).body.amount, /₦\s?2,000\.00/);

  const tooFew = await call('PUT', `/events/${e.id}`, { token: org.token, body: { seats: 1 } });
  assert.equal(tooFew.status, 400);
  assert.match(tooFew.body.message, /2 already booked/);
  assert.equal((await call('PUT', `/events/${e.id}`, { token: org.token, body: { priceKobo: -5 } })).status, 400);
  assert.equal((await call('PUT', `/events/${e.id}`, { token: org.token, body: { name: '   ' } })).status, 400);
  assert.equal((await call('PUT', '/events/nope', { token: org.token, body: { name: 'x' } })).status, 404);
});

test('adding seats promotes people from the waitlist', async () => {
  const e = await newEvent(1);
  await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} });
  await call('POST', `/events/${e.id}/waitlist`, { token: bayo.token });
  await call('POST', `/events/${e.id}/waitlist`, { token: dayo.token });
  const up = await call('PUT', `/events/${e.id}`, { token: org.token, body: { seats: 2 } });
  assert.equal(up.body.promotedFromWaitlist, 1);
  assert.equal(up.body.seatsLeft, 0);
  assert.equal(up.body.waitlistSize, 1);
  const mine = (await call('GET', '/bookings', { token: bayo.token })).body.find((x) => x.eventId === e.id);
  assert.equal(mine.promoted, true);
});

test('deleting an event refunds unused tickets, keeps used ones, clears the waitlist and hides the event', async () => {
  const e = await newEvent(3, 300_000);
  const used = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).body;
  const unused = (await call('POST', `/events/${e.id}/bookings`, { token: bayo.token, body: { quantity: 2 } })).body;
  const t = (await call('GET', `/bookings/${used.id}/ticket`, { token: ade.token })).body;
  const t2 = (await call('GET', `/bookings/${unused.id}/ticket`, { token: bayo.token })).body;
  await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload } });
  await call('POST', `/events/${e.id}/waitlist`, { token: dayo.token });

  assert.equal((await call('DELETE', `/events/${e.id}`, { token: ade.token })).status, 403);
  const del = await call('DELETE', `/events/${e.id}`, { token: org.token });
  assert.equal(del.status, 200);
  assert.equal(del.body.refundedBookings, 1);
  assert.match(del.body.refunded, /₦\s?6,000\.00/);

  assert.equal((await call('GET', `/events/${e.id}`)).status, 404);
  assert.ok(!(await call('GET', '/events')).body.some((x) => x.id === e.id));
  assert.equal((await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).status, 404);
  assert.equal((await call('DELETE', `/events/${e.id}`, { token: org.token })).status, 404);
  assert.deepEqual(svc.waitlistOf(e.id), []);

  const refunded = (await call('GET', '/bookings', { token: bayo.token })).body.find((x) => x.id === unused.id);
  assert.equal(refunded.status, 'refunded');
  assert.equal(refunded.eventName, 'Show');
  assert.equal((await call('GET', '/bookings', { token: ade.token })).body.find((x) => x.id === used.id).status, 'paid');
  assert.equal((await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t2.qrPayload } })).body.error, 'TICKET_NOT_VALID');
});

// ---------- scan history is permanent ----------
test('every scan is kept in the history, accepted or rejected, and is never removed', async () => {
  const before = (await call('GET', '/scans', { token: staff.token })).body.length;
  const e = await newEvent(2);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: ade.token, body: {} })).body;
  const t = (await call('GET', `/bookings/${b.id}/ticket`, { token: ade.token })).body;

  await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload } });
  await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload } });
  await call('POST', '/checkin', { token: staff.token, body: { qrPayload: 'garbage.code' } });

  const scans = (await call('GET', '/scans', { token: staff.token })).body;
  assert.equal(scans.length, before + 3);
  const [bad, repeat, first] = scans;
  assert.equal(first.accepted, true);
  assert.equal(first.outcome, 'ACCEPTED');
  assert.equal(first.attendeeName, 'Ade');
  assert.equal(first.eventName, 'Show');
  assert.equal(first.code, t.qrPayload);
  assert.equal(first.staffName, 'Staff');
  assert.equal(repeat.outcome, 'ALREADY_CHECKED_IN');
  assert.equal(repeat.accepted, false);
  assert.equal(bad.outcome, 'INVALID_TICKET');
  assert.equal(bad.bookingId, null);
  assert.equal(bad.code, 'garbage.code');

  assert.equal((await call('GET', '/scans', { token: org.token })).status, 200);
  assert.equal((await call('GET', '/scans', { token: ade.token })).status, 403);
  assert.equal((await call('GET', '/scans')).status, 401);
  assert.equal((await call('GET', '/scans?limit=1', { token: staff.token })).body.length, 1);
  assert.equal((await call('POST', '/checkin', { token: ade.token, body: { qrPayload: t.qrPayload } })).status, 403);
  assert.equal((await call('GET', '/scans', { token: staff.token })).body.length, before + 3);
});

test('a used ticket can still be opened by its owner and shows when it was scanned', async () => {
  const e = await newEvent(1);
  const b = (await call('POST', `/events/${e.id}/bookings`, { token: bayo.token, body: {} })).body;
  const t = (await call('GET', `/bookings/${b.id}/ticket`, { token: bayo.token })).body;
  assert.equal(t.checkedInAt, null);
  await call('POST', '/checkin', { token: staff.token, body: { qrPayload: t.qrPayload } });
  const again = await call('GET', `/bookings/${b.id}/ticket`, { token: bayo.token });
  assert.equal(again.status, 200);
  assert.equal(again.body.checkedInAt, clock);
  assert.ok(again.body.qrPayload.includes('.'));
});

test('every file the page imports is actually served (a missing one leaves the page stuck on "Loading")', async () => {
  const seen = new Set();
  const queue = ['/app.js'];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    const res = await fetch(base + path);
    assert.equal(res.status, 200, `${path} must be served`);
    assert.match(res.headers.get('content-type'), /javascript/);
    const code = await res.text();
    for (const m of code.matchAll(/^\s*import\s[^'"]*['"]\.\/([^'"]+)['"]/gm)) queue.push(`/${m[1]}`);
  }
  assert.ok(seen.has('/qr.js') && seen.has('/qr-decode.js'), `expected the scanner files in the import graph, got ${[...seen]}`);
  const page = await (await fetch(`${base}/`)).text();
  for (const m of page.matchAll(/(?:src|href)="(\/[^"]+)"/g)) assert.equal((await fetch(base + m[1])).status, 200, `${m[1]} linked from index.html`);
});
