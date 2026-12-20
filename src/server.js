import { createServer } from 'node:http';
import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DomainError, ErrorCodes, fail } from './domain/errors.js';
import { openDb } from './db.js';
import { createService } from './service.js';
import { createPaymentService, createStripeClient } from './payments.js';

const STATUS = {
  [ErrorCodes.INVALID_ARGUMENT]: 400,
  [ErrorCodes.UNAUTHENTICATED]: 401,
  [ErrorCodes.FORBIDDEN]: 403,
  [ErrorCodes.ITEM_NOT_FOUND]: 404,
  [ErrorCodes.BOOKING_NOT_FOUND]: 404,
  [ErrorCodes.TOO_MANY_ATTEMPTS]: 429,
  [ErrorCodes.USERNAME_TAKEN]: 409,
  [ErrorCodes.SOLD_OUT]: 409,
  [ErrorCodes.ALREADY_CANCELLED]: 409,
  [ErrorCodes.ALREADY_ON_WAITLIST]: 409,
  [ErrorCodes.NOT_ON_WAITLIST]: 409,
  [ErrorCodes.WRONG_EVENT]: 409,
  [ErrorCodes.TICKET_NOT_VALID]: 409,
  [ErrorCodes.ALREADY_CHECKED_IN]: 409,
  [ErrorCodes.INVALID_TICKET]: 400,
  [ErrorCodes.TICKET_EXPIRED]: 410,
  [ErrorCodes.PAYMENT_REQUIRED]: 402,
  [ErrorCodes.PAYMENT_NOT_COMPLETED]: 402,
  [ErrorCodes.PAYMENT_FAILED]: 402,
};

// Static frontend: every file directly inside /public is served, by exact name only (no path traversal possible).
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};
const STATIC = {};
for (const entry of readdirSync(PUBLIC_DIR, { withFileTypes: true })) {
  const type = entry.isFile() ? TYPES[entry.name.slice(entry.name.lastIndexOf('.'))] : undefined;
  if (type) STATIC[`/${entry.name}`] = [entry.name, type];
}
STATIC['/'] = STATIC['/index.html'];
const STATIC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
};

const readJson = async (req) => {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 100_000) throw new DomainError(ErrorCodes.INVALID_ARGUMENT, 'body too large');
    chunks.push(c);
  }
  if (chunks.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError(ErrorCodes.INVALID_ARGUMENT, 'body must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DomainError(ErrorCodes.INVALID_ARGUMENT, 'body must be a JSON object');
  }
  return parsed;
};

// Routes: [method, regex, handler(ctx)]. `auth: false` means public.
const routes = (svc, payments) => [
  ['GET', /^\/me$/, { run: ({ user }) => user }],
  ['POST', /^\/register$/, { auth: false, run: ({ body }) => svc.register(body), status: 201 }],
  ['POST', /^\/login$/, { auth: false, run: ({ body }) => svc.login(body) }],
  ['POST', /^\/logout$/, { run: ({ token }) => svc.logout(token) }],
  ['GET', /^\/bookings$/, { run: ({ user }) => svc.listBookings(user) }],
  ['GET', /^\/waitlist$/, { run: ({ user }) => svc.myWaitlist(user) }],
  ['GET', /^\/events$/, { auth: false, run: () => svc.listEvents() }],
  ['GET', /^\/events\/([^/]+)$/, { auth: false, run: ({ m }) => svc.getEvent(m[1]) }],
  ['POST', /^\/events$/, { run: ({ user, body }) => svc.createEvent(user, body), status: 201 }],
  ['PUT', /^\/events\/([^/]+)$/, { run: ({ user, m, body }) => svc.updateEvent(user, m[1], body) }],
  ['DELETE', /^\/events\/([^/]+)$/, { run: async ({ user, m }) => {
    const result = svc.deleteEvent(user, m[1]);
    if (payments) await payments.settleRefunds();
    return result;
  } }],
  ['GET', /^\/scans$/, { run: ({ user, query }) => svc.listScans(user, Number(query.get('limit') ?? 50)) }],
  ['POST', /^\/events\/([^/]+)\/bookings$/, { run: ({ user, m, body }) => {
    payments?.assertDirectBookingAllowed(m[1]);
    return svc.book(user, m[1], body.quantity ?? 1);
  }, status: 201 }],
  ['POST', /^\/events\/([^/]+)\/waitlist$/, { run: ({ user, m }) => svc.joinWaitlist(user, m[1]), status: 201 }],
  ['DELETE', /^\/events\/([^/]+)\/waitlist$/, { run: ({ user, m }) => svc.leaveWaitlist(user, m[1]) }],
  ['GET', /^\/bookings\/([^/]+)$/, { run: ({ user, m }) => svc.getBooking(user, m[1]) }],
  ['POST', /^\/bookings\/([^/]+)\/cancel$/, { run: async ({ user, m }) => {
    const result = svc.cancel(user, m[1]);
    if (payments) await payments.settleRefunds();
    return result;
  } }],
  ['GET', /^\/config$/, { auth: false, run: () => ({ paymentsEnabled: Boolean(payments) }) }],
  ['POST', /^\/events\/([^/]+)\/checkout$/, { run: ({ user, m, body, origin }) => {
    if (!payments) fail(ErrorCodes.INVALID_ARGUMENT, 'Online payments are not enabled on this server');
    return payments.startCheckout(user, m[1], body.quantity ?? 1, origin);
  } }],
  ['POST', /^\/payments\/confirm$/, { run: ({ user, body }) => {
    if (!payments) fail(ErrorCodes.INVALID_ARGUMENT, 'Online payments are not enabled on this server');
    return payments.confirm(user, body.sessionId);
  }, status: 201 }],
  ['GET', /^\/bookings\/([^/]+)\/ticket$/, { run: ({ user, m }) => svc.getTicket(user, m[1]) }],
  ['POST', /^\/checkin$/, { run: ({ user, body }) => svc.checkIn(user, body) }],
];

export const createApp = ({ service, payments = null }) => {
  const table = routes(service, payments);
  return createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/health') {
        if (req.method !== 'GET') return send(res, 405, { error: 'Method Not Allowed' }, { allow: 'GET' });
        return send(res, 200, { status: 'ok' });
      }
      if (req.method === 'GET' && Object.hasOwn(STATIC, pathname)) {
        const [file, type] = STATIC[pathname];
        const content = await readFile(PUBLIC_DIR + file);
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', ...STATIC_HEADERS });
        return res.end(content);
      }
      const matches = table.filter(([, re]) => re.test(pathname));
      if (matches.length === 0) return send(res, 404, { error: 'Not Found' });
      const hit = matches.find(([method]) => method === req.method);
      if (!hit) return send(res, 405, { error: 'Method Not Allowed' }, { allow: matches.map(([m]) => m).join(', ') });
      const [, re, route] = hit;
      const proto = req.headers['x-forwarded-proto'] ?? 'http';
      const ctx = { m: pathname.match(re), query: searchParams, origin: req.headers.host ? `${proto}://${req.headers.host}` : undefined, body: ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {} };
      if (route.auth !== false) {
        const header = req.headers.authorization ?? '';
        ctx.token = header.startsWith('Bearer ') ? header.slice(7) : '';
        ctx.user = service.authenticate(ctx.token);
      }
      return send(res, route.status ?? 200, await route.run(ctx));
    } catch (err) {
      if (err instanceof DomainError) return send(res, STATUS[err.code] ?? 400, { error: err.code, message: err.message });
      console.error(err);
      return send(res, 500, { error: 'INTERNAL', message: 'Something went wrong' });
    }
  });
};

const main = () => {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT: ${process.env.PORT}`);
  let secret = process.env.TICKET_SECRET;
  if (!secret) {
    secret = 'dev-only-secret-change-me';
    console.warn('WARNING: TICKET_SECRET not set; using an insecure development secret.');
  }
  const generated = {};
  const code = (role, envName) => {
    if (process.env[envName]) return process.env[envName];
    generated[role] = randomBytes(4).toString('hex');
    return generated[role];
  };
  const roleCodes = { organizer: code('organizer', 'ORGANIZER_CODE'), staff: code('staff', 'STAFF_CODE') };
  const configuredDbPath = process.env.DB_PATH ?? './data/tickets.db';
  let db;
  try {
    db = openDb(configuredDbPath);
  } catch (error) {
    if (error?.code === 'EACCES' && configuredDbPath !== ':memory:' && configuredDbPath.startsWith('/')) {
      const fallbackPath = '/tmp/tickets.db';
      console.warn(`WARNING: DB_PATH=${configuredDbPath} is not writable; using temporary storage at ${fallbackPath}. Configure a Render disk for persistent data.`);
      db = openDb(fallbackPath);
    } else {
      throw error;
    }
  }
  const service = createService({ db, secret, roleCodes });
  // Card payments are switched on only when STRIPE_SECRET_KEY is set; otherwise booking works exactly as before.
  let payments = null;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (stripeKey) {
    payments = createPaymentService({
      db, service, stripe: createStripeClient({ secretKey: stripeKey }),
      publicUrl: process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL,
    });
    console.log(`Payments: Stripe Checkout enabled (${stripeKey.includes('_test_') ? 'TEST mode' : 'LIVE mode'}).`);
    payments.settleRefunds().catch((err) => console.error('Refund retry failed:', err.message));
  } else {
    console.log('Payments: disabled (set STRIPE_SECRET_KEY to charge for paid events).');
  }
  console.log('Access codes needed to register as organizer or staff:');
  for (const role of ['organizer', 'staff']) {
    console.log(`  ${role.padEnd(9)} ${generated[role] ?? `(set by ${role.toUpperCase()}_CODE)`}`);
  }
  if (service.userCount() === 0) {
    console.log('Seeded demo accounts (passwords are shown once):');
    for (const [name, role, username] of [['Olu Organizer', 'organizer', 'olu'], ['Sade Staff', 'staff', 'sade'], ['Ade Attendee', 'attendee', 'ade'], ['Bayo Attendee', 'attendee', 'bayo']]) {
      const password = randomBytes(5).toString('hex');
      service.createUser({ name, role, username, password });
      console.log(`  ${role.padEnd(9)} username=${username.padEnd(6)} password=${password}`);
    }
  }
  // Make sure a fresh install has something to show: sample events, created by the first organizer.
  const organizer = service.firstUserWithRole('organizer');
  if (organizer && service.listEvents().length === 0) {
    service.createEvent(organizer, { name: 'Lagos Jazz Night', priceKobo: 1_500_000, seats: 50 });
    service.createEvent(organizer, { name: 'Tech Meetup Surulere', priceKobo: 0, seats: 100 });
    service.createEvent(organizer, { name: 'Sold-out Comedy Show (try the waitlist)', priceKobo: 500_000, seats: 0 });
    console.log('Created 3 sample events.');
  }
  createApp({ service, payments }).listen(port, '0.0.0.0', () => {
    console.log(`Server running on port ${port}`);
  });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
