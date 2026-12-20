# AI Log entries: Builds 2 to 8 (paste into docs/ai-log.md)

How to use: send the prompt, run the commands, then replace every `<<FILL IN>>`
with what really happened. Do not paste anything you have not actually run.
Log failed prompts too.

---

### <<DATE>> | Build 2 | FIFO waitlist and promotion

**What I asked:**
"In src/domain/waitlistQueue.js implement join, leave and FIFO promotion. Block
duplicate joins, handle an empty queue safely, and make a cancellation in
inventory.js promote the next person. Keep src/domain free of I/O."

**What came back:**
<<FILL IN: short summary of the code>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN: the bug or bad assumption, how you found it, what you told the AI>>

**How I verified it:** `npm run demo` (cancellation promotes the first waiting person); <<FILL IN other checks>>

---

### <<DATE>> | Build 3 | node:test coverage

**What I asked:**
"Write node:test tests in test/ for inventory.js and waitlistQueue.js: booking
reduces stock, SOLD_OUT at 0 and when quantity > seats left, cancel restores
stock, double cancel, FIFO order, duplicate join, empty queue. Set npm test to
node --test."

**What came back:**
<<FILL IN>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN: e.g. a test that passed for the wrong reason>>

**How I verified it:** `npm test` -> <<PASTE real pass/fail counts>>

---

### <<DATE>> | Build 4 | Map vs Array.find benchmark

**What I asked:**
"Store BOOKINGS in a Map. Update scripts/benchmark-lookup.js to compare
Array.find with Map.get at several sizes and explain the output in plain words."

**What came back:**
<<FILL IN>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN: e.g. whether the benchmark searched the last item, not the first>>

**How I verified it:** `npm run benchmark` -> <<PASTE real output>>

---

### <<DATE>> | Build 5 | Demo script and /health server

**What I asked:**
"Make scripts/demo.js show: book, SOLD_OUT, join waitlist, cancel, promotion.
Add src/server.js using node:http with GET /health returning {"status":"ok"},
port from process.env.PORT (default 3000), a start script, and
scripts/check-health.js using async/await and fetch."

**What came back:**
<<FILL IN>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN>>

**How I verified it:** `npm run demo`, `npm start` then `npm run check-health` -> <<PASTE output>>

---

### <<DATE>> | Build 6 | SQLite persistence

**What I asked:**
"Add SQLite persistence (Node built-in, no packages) for events, bookings and
the waitlist in a new folder outside src/domain. Domain functions must stay
pure. Data must survive a server restart."

**What came back:**
<<FILL IN>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN: e.g. did any I/O leak into src/domain?>>

**How I verified it:** book a ticket, restart `npm start`, confirm the booking is still there; `npm test` -> <<PASTE>>

---

### <<DATE>> | Build 7 | Roles and ownership

**What I asked:**
"Add roles attendee, organizer and staff. Attendees can only view and cancel
their own bookings; only organizers create events; only staff check tickets in.
Reject everything else with a clear error. Add tests for each rule."

**What came back:**
<<FILL IN>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN: e.g. a route that skipped the ownership check>>

**How I verified it:** `npm test` -> <<PASTE>>; tried another user's booking ID -> <<RESULT>>

---

### <<DATE>> | Build 8 | Cancel, refund and Naira

**What I asked:**
"Add refunds on cancellation and show all prices in Nigerian Naira (₦) using
Intl.NumberFormat with en-NG and NGN. A refunded or cancelled ticket must never
be usable for entry. Add tests."

**What came back:**
<<FILL IN>>

**What was wrong with it (or "nothing") and what I changed:**
<<FILL IN: e.g. float rounding on money; store amounts in kobo?>>

**How I verified it:** `npm test` -> <<PASTE>>; <<manual check of ₦ display>>

---

## Reminder: Build 9 and Build 1 already exist in your log

Build 9 (signed ticket payload and Naira display, 2026-12-13) and Build 1
(booking refused when seats run short, 2026-12-06) are already written.
Stop after Build 9: run `npm test`, `npm run demo`, `npm run benchmark` and
`npm start`, check `.env` is git-ignored, then submit.
