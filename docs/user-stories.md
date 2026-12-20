# User Stories: Event Ticketing and Booking

Epic: let attendees book event tickets, join a waitlist when sold out, and let staff check tickets in at the door.

## Milestones

| Milestone | Builds | Outcome |
|---|---|---|
| M1 Domain core | 1-2 | Booking, cancellation, SOLD_OUT, FIFO waitlist |
| M2 Quality | 3-4 | Automated tests, Map-based lookup, benchmark |
| M3 Running system | 5-6 | Demo, /health server, SQLite persistence |
| M4 Access and money | 7-8 | Roles, ownership, cancel/refund, Naira |
| M5 Entry control | 9 | Signed tickets, staff check-in, final review (STOP here) |

## Stories

### US-1: Book a ticket (Builds 1, 6)
As an attendee, I want to book tickets for an event so that I get a guaranteed seat.
- Booking reduces seats left by the requested quantity.
- If seats left < quantity, booking fails with `SOLD_OUT` (2 requested, 1 left is refused).
- Quantity must be a positive whole number; the event must exist.

### US-2: Join the waitlist (Build 2)
As an attendee, I want to join a waitlist when an event is sold out so that I get a seat if someone cancels.
- First-in-first-out order.
- No duplicate joins for the same event.
- I can leave the waitlist.
- An empty queue is handled safely (no error, nobody promoted).

### US-3: Cancel a booking (Builds 1, 2, 8)
As an attendee, I want to cancel my booking so that my seat is released.
- Cancelling restores the seat.
- Cancelling twice gives an explicit error.
- A cancellation promotes the next waitlisted person automatically.

### US-4: Fast booking lookup (Build 4)
As staff, I want lookups by booking ID to stay fast as bookings grow.
- Bookings are stored in a `Map`, not searched with `Array.find`.
- `npm run benchmark` shows the difference at several sizes.

### US-5: Health check (Build 5)
As an operator, I want `GET /health` to return `{"status":"ok"}` so I know the server is alive.
- Port comes from `process.env.PORT` (default 3000).
- Unknown paths return 404; wrong methods return 405.

### US-6: Persistent data (Build 6)
As an organizer, I want events, bookings and the waitlist saved in SQLite so data survives a restart.
- `src/domain` stays free of I/O; persistence lives outside it.

### US-6b: Scanning at the door (Build 9, extended)
As event staff, I want to scan tickets with a camera, a photo or a USB scanner and keep a record of every scan.
- The scanned code stays visible after the scan; the next scan replaces it.
- Every scan (accepted or rejected, with the reason) is kept permanently in a scan history.
- A used ticket stays in the attendee's list, marked USED with the scan time.

### US-7: Roles and ownership (Build 7)
As an organizer, I want roles (attendee, organizer, staff) so people only do what they are allowed to.
- Attendees can only view and cancel their own bookings.
- Only organizers create events; only staff check tickets in.

### US-8: Refunds and Naira (Build 8)
As an attendee, I want to see prices in Naira (₦) and be refunded when I cancel so that checkout is clear and fair.
- Prices display in ₦.
- A refunded or cancelled ticket can never be used for entry.

### US-9: Signed tickets and check-in (Build 9)
As event staff, I want to scan a signed ticket QR payload so only valid tickets get in, once.
- Payload is signed with HMAC-SHA256.
- Tampered, expired, wrong-event, cancelled, refunded or already-scanned tickets are rejected.
- First check-in time is stored.

### US-10: Accounts and login (all roles)
As a visitor, I want to register and log in with a username and password, so that my bookings and permissions belong to me.
- Attendees register freely; organizers and staff need an access code from the administrator.
- Passwords are stored hashed; usernames are unique ignoring case.
- Wrong password and unknown user give the same error; repeated failures lock the account for 15 minutes.
- Logging out ends the session on the server; sessions expire after 12 hours.

### US-11: Organizers manage events
As an organizer, I want to add, edit and delete events so that listings stay correct.
- Editing keeps the price that earlier bookings paid, and cannot reduce seats below the number booked.
- Adding seats gives them to the waitlist in order.
- Deleting refunds every unused ticket, clears the waitlist and hides the event.

## Definition of done (every build)
- `npm test`, `npm run demo` and `npm run benchmark` pass or run.
- `src/domain` has no I/O, HTTP or console output.
- Only Node built-ins are used.
- `.env` is git-ignored and never pasted into a prompt.
- A `docs/ai-log.md` entry is written with real output and an honest review.
