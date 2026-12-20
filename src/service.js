import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DomainError, ErrorCodes, fail } from './domain/errors.js';
import { newId } from './domain/ids.js';
import { formatNaira, isKobo } from './domain/money.js';
import { assertEnoughSeats, assertNonEmptyString, assertPassword, assertQuantity, assertUsername } from './domain/rules.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './passwords.js';
import { signTicket, verifyTicket } from './domain/ticket.js';

const ROLES = ['attendee', 'organizer', 'staff'];
const HOUR = 3_600_000;
const MAX_FAILED_ATTEMPTS = 8;
const LOCK_WINDOW_MS = 15 * 60_000;
const digest = (v) => createHash('sha256').update(String(v ?? '')).digest();
const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b));

// Business operations on SQLite, applying the same domain rules plus roles and ownership.
// roleCodes: { organizer, staff } access codes required to register for those roles (a missing code disables that role).
export const createService = ({ db, secret, now = () => Date.now(), ticketTtlMs = 24 * HOUR, sessionTtlMs = 12 * HOUR, roleCodes = {} }) => {
  if (!secret) throw new Error('A ticket secret is required');

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);

  // Failed-attempt limiter (in memory): blocks guessing passwords and access codes.
  const failures = new Map();
  const checkNotLocked = (key) => {
    const f = failures.get(key);
    if (f && f.resetAt > now() && f.count >= MAX_FAILED_ATTEMPTS) fail(ErrorCodes.TOO_MANY_ATTEMPTS, 'Too many failed attempts. Please try again in a few minutes.');
  };
  const recordFailure = (key) => {
    const f = failures.get(key);
    if (!f || f.resetAt <= now()) failures.set(key, { count: 1, resetAt: now() + LOCK_WINDOW_MS });
    else f.count += 1;
  };
  const startSession = (u) => {
    run('DELETE FROM sessions WHERE expires_at <= ?', now());
    const token = randomBytes(32).toString('hex');
    run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', digest(token).toString('hex'), u.id, now() + sessionTtlMs);
    return { token, user: { id: u.id, name: u.name, role: u.role, username: u.username ?? null } };
  };

  const requireRole = (user, ...roles) => {
    if (!user || !roles.includes(user.role)) fail(ErrorCodes.FORBIDDEN, `requires role: ${roles.join(' or ')}`);
  };
  const getEvent = (id) => {
    const e = one('SELECT * FROM events WHERE id = ? AND deleted_at IS NULL', id);
    if (!e) fail(ErrorCodes.ITEM_NOT_FOUND, `unknown event ${id}`);
    return e;
  };
  const getBookingRow = (id) => {
    const b = one('SELECT * FROM bookings WHERE id = ?', id);
    if (!b) fail(ErrorCodes.BOOKING_NOT_FOUND, `unknown booking ${id}`);
    return b;
  };
  const presentBooking = (b) => ({
    id: b.id,
    eventId: b.event_id,
    userId: b.user_id,
    quantity: b.quantity,
    status: b.status,
    amount: formatNaira(b.amount_kobo),
    amountKobo: b.amount_kobo,
    refund: formatNaira(b.refund_kobo),
    promoted: Boolean(b.promoted),
    checkedInAt: b.checked_in_at ?? null,
  });
  const insertBooking = (event, userId, quantity, promoted) => {
    const id = newId('bk');
    run(
      `INSERT INTO bookings (id, event_id, user_id, quantity, amount_kobo, status, promoted, created_at)
       VALUES (?, ?, ?, ?, ?, 'paid', ?, ?)`,
      id, event.id, userId, quantity, event.price_kobo * quantity, promoted ? 1 : 0, now(),
    );
    run('UPDATE events SET seats_left = seats_left - ? WHERE id = ?', quantity, event.id);
    return id;
  };

  // Gives freed seats to people waiting, first in first out. Returns the bookings it created.
  const promoteWaitlist = (eventId) => {
    const promoted = [];
    for (;;) {
      const event = getEvent(eventId);
      const next = event.seats_left > 0 ? one('SELECT seq, user_id FROM waitlist WHERE event_id = ? ORDER BY seq LIMIT 1', eventId) : null;
      if (!next) break;
      run('DELETE FROM waitlist WHERE seq = ?', next.seq);
      promoted.push(presentBooking(getBookingRow(insertBooking(event, next.user_id, 1, true))));
    }
    return promoted;
  };

  return {
    // Creates an account. With username + password it can log in; the legacy `token` also works as a bearer token.
    createUser({ name, role, username, password }) {
      assertNonEmptyString(name, 'name');
      if (!ROLES.includes(role)) fail(ErrorCodes.INVALID_ARGUMENT, `role must be one of ${ROLES.join(', ')}`);
      const hasLogin = username !== undefined || password !== undefined;
      if (hasLogin) {
        assertUsername(username);
        assertPassword(password);
      }
      const user = { id: newId('usr'), name: name.trim(), role, token: randomBytes(24).toString('hex'), username: hasLogin ? username : null };
      try {
        run('INSERT INTO users (id, name, role, token, username, password_hash) VALUES (?, ?, ?, ?, ?, ?)',
          user.id, user.name, user.role, user.token, user.username, hasLogin ? hashPassword(password) : null);
      } catch (err) {
        if (/UNIQUE/i.test(String(err.message)) && hasLogin) fail(ErrorCodes.USERNAME_TAKEN, 'That username is already taken');
        throw err;
      }
      return user;
    },
    // Public sign-up for any role. Organizer and staff need the access code configured on the server.
    register({ name, username, password, role = 'attendee', accessCode } = {}) {
      assertNonEmptyString(name, 'name');
      assertUsername(username);
      assertPassword(password);
      if (!ROLES.includes(role)) fail(ErrorCodes.INVALID_ARGUMENT, `role must be one of ${ROLES.join(', ')}`);
      if (role !== 'attendee') {
        const key = `code:${role}`;
        checkNotLocked(key);
        if (!roleCodes[role]) fail(ErrorCodes.FORBIDDEN, `Registration as ${role} is not enabled on this server`);
        if (!safeEqual(accessCode, roleCodes[role])) {
          recordFailure(key);
          fail(ErrorCodes.FORBIDDEN, 'Invalid access code');
        }
      }
      return startSession(this.createUser({ name, role, username, password }));
    },

    login({ username, password } = {}) {
      const key = `login:${String(username ?? '').toLowerCase()}`;
      checkNotLocked(key);
      const row = typeof username === 'string' ? one('SELECT * FROM users WHERE username = ? COLLATE NOCASE', username) : null;
      const passwordOk = verifyPassword(password ?? '', row?.password_hash ?? DUMMY_HASH);
      if (!row || !passwordOk) {
        recordFailure(key);
        fail(ErrorCodes.UNAUTHENTICATED, 'Invalid username or password');
      }
      failures.delete(key);
      return startSession(row);
    },

    logout(token) {
      run('DELETE FROM sessions WHERE token_hash = ?', digest(token).toString('hex'));
      return { loggedOut: true };
    },

    userCount: () => one('SELECT COUNT(*) AS n FROM users').n,
    firstUserWithRole: (role) => one('SELECT id, name, role FROM users WHERE role = ? ORDER BY rowid LIMIT 1', role) ?? null,

    // Accepts a login-session token, or a legacy per-user token (seeded/test accounts).
    authenticate(token) {
      let user = null;
      if (token) {
        user = one(
          `SELECT u.id, u.name, u.role, u.username FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ? AND s.expires_at > ?`,
          digest(token).toString('hex'), now(),
        ) ?? one('SELECT id, name, role, username FROM users WHERE token = ?', token);
      }
      if (!user) fail(ErrorCodes.UNAUTHENTICATED, 'missing or invalid token');
      return { id: user.id, name: user.name, role: user.role, username: user.username };
    },

    createEvent(user, { name, priceKobo, seats }) {
      requireRole(user, 'organizer');
      assertNonEmptyString(name, 'name');
      if (!isKobo(priceKobo)) fail(ErrorCodes.INVALID_ARGUMENT, 'priceKobo must be a non-negative integer');
      if (!Number.isInteger(seats) || seats < 0) fail(ErrorCodes.INVALID_ARGUMENT, 'seats must be a whole number >= 0');
      const id = newId('evt');
      run('INSERT INTO events (id, name, price_kobo, seats_total, seats_left, created_by) VALUES (?, ?, ?, ?, ?, ?)',
        id, name.trim(), priceKobo, seats, seats, user.id);
      return this.getEvent(id);
    },
    getEvent(id) {
      const e = getEvent(id);
      return {
        id: e.id,
        name: e.name,
        price: formatNaira(e.price_kobo),
        priceKobo: e.price_kobo,
        seatsTotal: e.seats_total,
        seatsLeft: e.seats_left,
        waitlistSize: one('SELECT COUNT(*) AS n FROM waitlist WHERE event_id = ?', id).n,
      };
    },
    listEvents() {
      return all('SELECT id FROM events WHERE deleted_at IS NULL ORDER BY rowid').map((r) => this.getEvent(r.id));
    },

    // Organizers can change an event's name, price or seat count. Past bookings keep the price they paid.
    updateEvent(user, eventId, changes = {}) {
      requireRole(user, 'organizer');
      return tx(() => {
        const e = getEvent(eventId);
        const name = changes.name === undefined ? e.name : assertNonEmptyString(changes.name, 'name');
        const priceKobo = changes.priceKobo === undefined ? e.price_kobo : changes.priceKobo;
        const seats = changes.seats === undefined ? e.seats_total : changes.seats;
        if (!isKobo(priceKobo)) fail(ErrorCodes.INVALID_ARGUMENT, 'priceKobo must be a non-negative integer');
        if (!Number.isInteger(seats) || seats < 0) fail(ErrorCodes.INVALID_ARGUMENT, 'seats must be a whole number >= 0');
        const sold = e.seats_total - e.seats_left;
        if (seats < sold) fail(ErrorCodes.INVALID_ARGUMENT, `seats cannot be lower than the ${sold} already booked`);
        run('UPDATE events SET name = ?, price_kobo = ?, seats_total = ?, seats_left = ? WHERE id = ?', name.trim(), priceKobo, seats, seats - sold, eventId);
        const promoted = promoteWaitlist(eventId);
        return { ...this.getEvent(eventId), promotedFromWaitlist: promoted.length };
      });
    },

    // Deleting an event refunds every ticket that has not been used and clears the waitlist.
    // The event disappears from lists; bookings and the scan history are kept.
    deleteEvent(user, eventId) {
      requireRole(user, 'organizer');
      return tx(() => {
        const e = getEvent(eventId);
        const open = all("SELECT * FROM bookings WHERE event_id = ? AND status = 'paid' AND checked_in_at IS NULL", eventId);
        let refundedKobo = 0;
        for (const b of open) {
          run("UPDATE bookings SET status = 'refunded', refund_kobo = amount_kobo WHERE id = ?", b.id);
          refundedKobo += b.amount_kobo;
        }
        run('DELETE FROM waitlist WHERE event_id = ?', eventId);
        run('UPDATE events SET deleted_at = ?, seats_left = 0 WHERE id = ?', now(), eventId);
        return { deleted: true, name: e.name, refundedBookings: open.length, refunded: formatNaira(refundedKobo) };
      });
    },

    book(user, eventId, quantity = 1) {
      requireRole(user, 'attendee');
      assertQuantity(quantity);
      return tx(() => {
        const event = getEvent(eventId);
        assertEnoughSeats(event.seats_left, quantity);
        return presentBooking(getBookingRow(insertBooking(event, user.id, quantity, false)));
      });
    },

    getBooking(user, bookingId) {
      const b = getBookingRow(bookingId);
      if (b.user_id !== user.id && !['organizer', 'staff'].includes(user.role)) fail(ErrorCodes.FORBIDDEN, 'not your booking');
      return presentBooking(b);
    },

    listBookings(user) {
      return all(
        `SELECT b.*, e.name AS event_name FROM bookings b JOIN events e ON e.id = b.event_id
         WHERE b.user_id = ? ORDER BY b.created_at DESC, b.rowid DESC`,
        user.id,
      ).map((b) => ({ ...presentBooking(b), eventName: b.event_name }));
    },

    // Cancel = full refund + seats restored + FIFO promotion from the waitlist.
    cancel(user, bookingId) {
      return tx(() => {
        const b = getBookingRow(bookingId);
        if (b.user_id !== user.id) fail(ErrorCodes.FORBIDDEN, 'not your booking');
        if (b.status === 'refunded') fail(ErrorCodes.ALREADY_CANCELLED, 'booking already cancelled');
        if (b.checked_in_at) fail(ErrorCodes.TICKET_NOT_VALID, 'cannot cancel a ticket that was already used');
        run("UPDATE bookings SET status = 'refunded', refund_kobo = amount_kobo WHERE id = ?", b.id);
        run('UPDATE events SET seats_left = seats_left + ? WHERE id = ?', b.quantity, b.event_id);
        const promoted = promoteWaitlist(b.event_id);
        return { booking: presentBooking(getBookingRow(b.id)), promoted };
      });
    },

    joinWaitlist(user, eventId) {
      requireRole(user, 'attendee');
      return tx(() => {
        getEvent(eventId);
        try {
          run('INSERT INTO waitlist (event_id, user_id, joined_at) VALUES (?, ?, ?)', eventId, user.id, now());
        } catch {
          fail(ErrorCodes.ALREADY_ON_WAITLIST, 'already on the waitlist');
        }
        const position = one('SELECT COUNT(*) AS n FROM waitlist WHERE event_id = ?', eventId).n;
        return { eventId, position };
      });
    },
    leaveWaitlist(user, eventId) {
      requireRole(user, 'attendee');
      getEvent(eventId);
      if (run('DELETE FROM waitlist WHERE event_id = ? AND user_id = ?', eventId, user.id).changes === 0) {
        fail(ErrorCodes.NOT_ON_WAITLIST, 'not on the waitlist');
      }
      return { eventId, left: true };
    },
    myWaitlist: (user) => all(
      `SELECT w.event_id AS eventId,
              (SELECT COUNT(*) FROM waitlist x WHERE x.event_id = w.event_id AND x.seq <= w.seq) AS position
       FROM waitlist w WHERE w.user_id = ? ORDER BY w.seq`,
      user.id,
    ).map((r) => ({ eventId: r.eventId, position: r.position })),
    waitlistOf: (eventId) => all('SELECT user_id FROM waitlist WHERE event_id = ? ORDER BY seq', eventId).map((r) => r.user_id),

    // Signed QR payload for a paid ticket (owner only).
    getTicket(user, bookingId) {
      const b = getBookingRow(bookingId);
      if (b.user_id !== user.id) fail(ErrorCodes.FORBIDDEN, 'not your booking');
      if (b.status !== 'paid') fail(ErrorCodes.TICKET_NOT_VALID, 'ticket is not valid (cancelled or refunded)');
      const exp = now() + ticketTtlMs;
      return { bookingId: b.id, eventId: b.event_id, expiresAt: exp, checkedInAt: b.checked_in_at ?? null, qrPayload: signTicket({ bookingId: b.id, eventId: b.event_id, exp }, secret) };
    },

    // Staff scan: signature -> expiry -> event match -> ticket state -> atomic first check-in.
    // Every scan, accepted or rejected, is kept in the scan log and never removed.
    checkIn(user, { qrPayload, eventId } = {}) {
      requireRole(user, 'staff');
      const code = typeof qrPayload === 'string' ? qrPayload.slice(0, 500) : null;
      let payload = null;
      const record = (outcome, bookingId, evId) => run(
        'INSERT INTO scan_log (staff_id, booking_id, event_id, outcome, code, at) VALUES (?, ?, ?, ?, ?, ?)',
        user.id, bookingId ?? null, evId ?? null, outcome, code, now(),
      );
      try {
        payload = verifyTicket(qrPayload, secret, now());
        if (eventId && payload.eventId !== eventId) fail(ErrorCodes.WRONG_EVENT, 'ticket is for a different event');
        return tx(() => {
          const b = one('SELECT * FROM bookings WHERE id = ?', payload.bookingId);
          if (!b || b.event_id !== payload.eventId) fail(ErrorCodes.INVALID_TICKET, 'ticket does not match a booking');
          if (b.status !== 'paid') fail(ErrorCodes.TICKET_NOT_VALID, 'ticket cancelled or refunded');
          const res = run('UPDATE bookings SET checked_in_at = ? WHERE id = ? AND status = ? AND checked_in_at IS NULL', now(), b.id, 'paid');
          if (res.changes !== 1) fail(ErrorCodes.ALREADY_CHECKED_IN, 'ticket already used');
          record('ACCEPTED', b.id, b.event_id);
          const who = one('SELECT u.name AS attendee, e.name AS event FROM bookings x JOIN users u ON u.id = x.user_id JOIN events e ON e.id = x.event_id WHERE x.id = ?', b.id);
          return { checkedIn: true, attendeeName: who.attendee, eventName: who.event, booking: presentBooking(getBookingRow(b.id)) };
        });
      } catch (err) {
        if (err instanceof DomainError) {
          try { record(err.code, payload?.bookingId, payload?.eventId); } catch { /* logging must never hide the real error */ }
        }
        throw err;
      }
    },

    // Newest first. Staff see every scan; organizers can review them too.
    listScans(user, limit = 50) {
      requireRole(user, 'staff', 'organizer');
      const n = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50;
      return all(
        `SELECT l.seq, l.outcome, l.code, l.at, l.booking_id, s.name AS staff_name,
                e.name AS event_name, b.quantity, u.name AS attendee_name
         FROM scan_log l
         JOIN users s ON s.id = l.staff_id
         LEFT JOIN events e ON e.id = l.event_id
         LEFT JOIN bookings b ON b.id = l.booking_id
         LEFT JOIN users u ON u.id = b.user_id
         ORDER BY l.seq DESC LIMIT ?`,
        n,
      ).map((r) => ({
        id: r.seq, at: r.at, outcome: r.outcome, accepted: r.outcome === 'ACCEPTED', code: r.code,
        bookingId: r.booking_id, eventName: r.event_name, attendeeName: r.attendee_name, quantity: r.quantity, staffName: r.staff_name,
      }));
    },
  };
};

export { DomainError };
