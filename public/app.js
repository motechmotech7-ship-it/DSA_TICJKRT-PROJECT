import { makeQr, qrPathData } from './qr.js';
import { decodeImageData } from './qr-decode.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
let token = sessionStorage.getItem('token') ?? '';
let user = null;
let paymentsEnabled = false;
let toastTimer;

// ---------- helpers ----------
// h('div', { class: 'x', onclick: fn }, 'text', child) builds DOM safely (never uses innerHTML).
const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
};

const toast = (msg, isError = false) => {
  toastEl.textContent = msg;
  toastEl.className = isError ? 'error' : '';
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 4500);
};

const FRIENDLY = {
  SOLD_OUT: 'Not enough seats left for that quantity.',
  UNAUTHENTICATED: 'Invalid username or password, or your session ended. Please log in again.',
  USERNAME_TAKEN: 'That username is already taken. Try another one.',
  TOO_MANY_ATTEMPTS: 'Too many failed attempts. Please wait a few minutes and try again.',
  ALREADY_ON_WAITLIST: 'You are already on the waitlist.',
  PAYMENT_REQUIRED: 'This event needs payment. Use the Pay & book button.',
  ALREADY_CANCELLED: 'That booking is already cancelled.',
  ALREADY_CHECKED_IN: 'This ticket was already used.',
  TICKET_EXPIRED: 'This ticket has expired. Ask the attendee to open it again.',
  WRONG_EVENT: 'This ticket is for a different event.',
  INVALID_TICKET: 'Invalid ticket: the signature does not match.',
  TICKET_NOT_VALID: 'This ticket is not valid (cancelled, refunded, or already used).',
};
const describe = (err) => (err.code === 'UNAUTHENTICATED' && /username/i.test(err.message) ? err.message : FRIENDLY[err.code] ?? err.message);

const api = async (method, path, body) => {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message ?? res.statusText), { code: data.error, status: res.status });
  return data;
};

// Run an action, show errors as a toast, then refresh the screen.
const act = (fn, successMsg) => async () => {
  try {
    const out = await fn();
    if (successMsg) toast(typeof successMsg === 'function' ? successMsg(out) : successMsg);
  } catch (err) {
    toast(describe(err), true);
    if (err.code === 'UNAUTHENTICATED') { clearSession(); return render(); }
  }
  render();
};

const qrSvg = (text) => {
  const qr = makeQr(text);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `-4 -4 ${qr.size + 8} ${qr.size + 8}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Ticket QR code');
  const bg = document.createElementNS(ns, 'rect');
  for (const [k, v] of Object.entries({ x: -4, y: -4, width: qr.size + 8, height: qr.size + 8, fill: '#ffffff' })) bg.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', qrPathData(qr));
  path.setAttribute('fill', '#000000');
  path.setAttribute('shape-rendering', 'crispEdges');
  svg.append(bg, path);
  return svg;
};

const clearSession = () => {
  sessionStorage.removeItem('token');
  token = '';
  user = null;
};

const logout = async () => {
  try { await api('POST', '/logout'); } catch { /* already logged out */ }
  clearSession();
  render();
};

// ---------- log in / register ----------
let authTab = 'login';

const beginSession = (result) => {
  token = result.token;
  user = result.user;
  sessionStorage.setItem('token', token);
  return render();
};

// Disables the button while the request runs, shows errors as a toast.
const onSubmit = (button, fn) => async (e) => {
  e.preventDefault();
  button.disabled = true;
  try { await fn(); } catch (err) { toast(describe(err), true); } finally { button.disabled = false; }
};

const field = (label, input) => h('label', {}, label, input);

const loginForm = () => {
  const username = h('input', { type: 'text', autocomplete: 'username', required: true, maxlength: '30', autocapitalize: 'none' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const button = h('button', { type: 'submit' }, 'Log in');
  return h('form', { class: 'stack', onsubmit: onSubmit(button, async () => {
    beginSession(await api('POST', '/login', { username: username.value.trim(), password: password.value }));
  }) }, field('Username', username), field('Password', password), button);
};

const registerForm = () => {
  const name = h('input', { type: 'text', autocomplete: 'name', required: true, maxlength: '60' });
  const username = h('input', { type: 'text', autocomplete: 'username', required: true, minlength: '3', maxlength: '30', autocapitalize: 'none' });
  const password = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: '8', maxlength: '200' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: '8', maxlength: '200' });
  const role = h('select', {},
    h('option', { value: 'attendee' }, 'Attendee (book tickets)'),
    h('option', { value: 'organizer' }, 'Organizer (create events)'),
    h('option', { value: 'staff' }, 'Staff (check tickets in)'));
  const code = h('input', { type: 'password', autocomplete: 'off', maxlength: '100' });
  const codeField = field('Access code (from the administrator)', code);
  codeField.hidden = true;
  role.addEventListener('change', () => {
    codeField.hidden = role.value === 'attendee';
    code.required = role.value !== 'attendee';
  });
  const button = h('button', { type: 'submit' }, 'Create account');
  return h('form', { class: 'stack', onsubmit: onSubmit(button, async () => {
    if (password.value !== confirm.value) { toast('Passwords do not match.', true); return; }
    beginSession(await api('POST', '/register', {
      name: name.value.trim(),
      username: username.value.trim(),
      password: password.value,
      role: role.value,
      accessCode: role.value === 'attendee' ? undefined : code.value,
    }));
  }) },
  field('Full name', name),
  field('Username (3 to 30 letters, numbers, . - _)', username),
  field('Password (at least 8 characters)', password),
  field('Confirm password', confirm),
  field('I am registering as', role),
  codeField,
  button);
};

const authView = () => {
  const tab = (id, label) => h('button', {
    type: 'button', role: 'tab', 'aria-selected': String(authTab === id),
    class: authTab === id ? 'tab active' : 'tab',
    onclick: () => { authTab = id; render(); },
  }, label);
  return h('div', { class: 'auth' },
    h('header', { class: 'top' }, h('h1', {}, 'Event Tickets')),
    h('div', { class: 'card stack' },
      h('div', { class: 'tabs', role: 'tablist' }, tab('login', 'Log in'), tab('register', 'Register')),
      authTab === 'login' ? loginForm() : registerForm()));
};

// ---------- events ----------
const organizerControls = (ev) => {
  const name = h('input', { type: 'text', value: ev.name, maxlength: '100', required: true });
  const price = h('input', { type: 'number', min: '0', step: '0.01', value: String(ev.priceKobo / 100), required: true });
  const sold = ev.seatsTotal - ev.seatsLeft;
  const seats = h('input', { type: 'number', min: String(sold), step: '1', value: String(ev.seatsTotal), required: true });
  const save = h('button', { type: 'submit' }, 'Save changes');
  const form = h('form', { class: 'stack editform', hidden: true, onsubmit: onSubmit(save, async () => {
    const r = await api('PUT', `/events/${ev.id}`, { name: name.value, priceKobo: Math.round(Number(price.value) * 100), seats: Number(seats.value) });
    toast(r.promotedFromWaitlist > 0 ? `Saved. ${r.promotedFromWaitlist} waiting ${r.promotedFromWaitlist > 1 ? 'people were' : 'person was'} given a seat.` : 'Saved.');
    await render();
  }) },
  field('Event name', name),
  h('div', { class: 'row' }, field('Price (₦)', price), field(`Seats (at least ${sold} booked)`, seats)),
  h('div', { class: 'row' }, save, h('button', { type: 'button', class: 'secondary', onclick: () => { form.hidden = true; } }, 'Cancel')));
  const buttons = h('div', { class: 'row' },
    h('button', { class: 'secondary', onclick: () => { form.hidden = !form.hidden; if (!form.hidden) name.focus(); } }, 'Edit'),
    h('button', {
      class: 'danger',
      onclick: act(async () => {
        if (!confirm(`Delete "${ev.name}"?\n\nEveryone who booked and has not been scanned in yet will be refunded, and the waitlist will be cleared. This cannot be undone.`)) return null;
        const r = await api('DELETE', `/events/${ev.id}`);
        toast(`Deleted "${r.name}". Refunded ${r.refundedBookings} booking${r.refundedBookings === 1 ? '' : 's'} (${r.refunded}).`);
        return r;
      }),
    }, 'Delete'));
  return [h('div', { class: 'muted small' }, `${sold} of ${ev.seatsTotal} booked · ${ev.waitlistSize} on the waitlist`), buttons, form];
};

const eventCard = (ev, waitlistMap) => {
  const qty = h('input', { type: 'number', min: '1', value: '1', 'aria-label': 'Quantity' });
  const paymentEmail = h('input', { type: 'email', autocomplete: 'email', placeholder: 'Email for receipt', 'aria-label': 'Email for payment' });
  const soldOut = ev.seatsLeft === 0;
  const spot = waitlistMap.get(ev.id);
  const actions = [];
  if (user.role === 'attendee') {
    if (!soldOut) {
      if (paymentsEnabled && ev.priceKobo > 0) {
        actions.push(qty, paymentEmail, h('button', {
          onclick: act(async () => {
            const { url } = await api('POST', `/events/${ev.id}/checkout`, {
              quantity: Number(qty.value),
              email: paymentEmail.value,
            });
            window.location.href = url;
            return new Promise(() => {}); // stay put while the browser navigates
          }),
        }, 'Pay & book'));
      } else {
        actions.push(qty, h('button', {
          onclick: act(() => api('POST', `/events/${ev.id}/bookings`, { quantity: Number(qty.value) }), (b) => `Booked! You paid ${b.amount}.`),
        }, 'Book'));
      }
    }
    if (spot) {
      actions.push(h('button', { class: 'secondary', onclick: act(() => api('DELETE', `/events/${ev.id}/waitlist`), 'You left the waitlist.') },
        `Leave waitlist (#${spot.position})`));
    } else if (soldOut) {
      actions.push(h('button', { class: 'secondary', onclick: act(() => api('POST', `/events/${ev.id}/waitlist`), (r) => `You are #${r.position} on the waitlist.`) },
        'Join waitlist'));
    }
  }
  return h('div', { class: 'event' },
    h('h3', {}, ev.name),
    h('div', { class: 'price' }, ev.price),
    h('div', { class: 'row' },
      h('span', { class: soldOut ? 'badge soldout' : 'badge paid' }, soldOut ? 'SOLD OUT' : `${ev.seatsLeft} of ${ev.seatsTotal} seats left`)),
    h('div', { class: 'row' }, actions),
    user.role === 'organizer' && organizerControls(ev));
};

const eventsSection = (events, waitlist) => {
  const map = new Map(waitlist.map((w) => [w.eventId, w]));
  return h('section', { class: 'card' },
    h('h2', {}, 'Events'),
    events.length === 0 ? h('p', { class: 'muted' }, user.role === 'organizer' ? 'No events yet. Create one above.' : 'No events yet. An organizer needs to create one first.') : h('div', { class: 'grid' }, events.map((e) => eventCard(e, map))));
};

const createEventSection = () => {
  const name = h('input', { type: 'text', placeholder: 'Event name', maxlength: '100', required: true });
  const price = h('input', { type: 'number', min: '0', step: '0.01', placeholder: '5000', required: true });
  const seats = h('input', { type: 'number', min: '0', step: '1', placeholder: '100', required: true });
  const button = h('button', { type: 'submit' }, 'Add event');
  return h('section', { class: 'card' },
    h('h2', {}, 'Add an event'),
    h('form', { class: 'stack', onsubmit: onSubmit(button, async () => {
      const created = await api('POST', '/events', { name: name.value, priceKobo: Math.round(Number(price.value) * 100), seats: Number(seats.value) });
      toast(`Added "${created.name}".`);
      await render();
    }) },
    field('Name', name),
    h('div', { class: 'row' }, field('Price (₦)', price), field('Seats', seats)),
    button));
};

// ---------- bookings and tickets ----------
const bookingRow = (b) => {
  const panel = h('div', { hidden: true });
  const status = b.status === 'refunded' ? h('span', { class: 'badge refunded' }, 'REFUNDED')
    : b.checkedInAt ? h('span', { class: 'badge used' }, 'USED')
    : h('span', { class: 'badge paid' }, 'PAID');
  const showTicket = async () => {
    if (!panel.hidden) { panel.hidden = true; return; }
    try {
      const t = await api('GET', `/bookings/${b.id}/ticket`);
      const payload = h('textarea', { readonly: true, 'aria-label': 'Ticket payload' }, t.qrPayload);
      const qr = qrSvg(t.qrPayload);
      if (t.checkedInAt) qr.setAttribute('class', 'dim');
      panel.replaceChildren(h('div', { class: 'ticket' },
        qr,
        h('div', { class: 'stack' },
          t.checkedInAt
            ? h('p', { class: 'used-note' }, `USED. This ticket was scanned at the door on ${new Date(t.checkedInAt).toLocaleString()}. It stays here as your record.`)
            : h('p', { class: 'muted small' }, `Show this to staff at the door. Valid until ${new Date(t.expiresAt).toLocaleString()}.`),
          payload,
          h('button', { class: 'secondary', onclick: async () => {
            try { await navigator.clipboard.writeText(t.qrPayload); toast('Ticket code copied.'); } catch { payload.select(); toast('Press Ctrl+C to copy.'); }
          } }, 'Copy ticket code'))));
      panel.hidden = false;
    } catch (err) { toast(describe(err), true); }
  };
  const canUse = b.status === 'paid';
  return h('div', { class: 'booking' },
    h('div', { class: 'row' },
      h('strong', {}, b.eventName), status,
      b.promoted && h('span', { class: 'badge' }, 'from waitlist')),
    h('div', { class: 'muted small' }, `${b.quantity} ticket${b.quantity > 1 ? 's' : ''} · ${b.amount}${b.status === 'refunded' ? ` · refunded ${b.refund}` : ''}`),
    h('div', { class: 'row' },
      canUse && h('button', { class: 'secondary', onclick: showTicket }, b.checkedInAt ? 'View ticket (used)' : 'Show ticket'),
      canUse && !b.checkedInAt && h('button', {
        class: 'danger',
        onclick: act(async () => {
          if (!confirm('Cancel this booking and get a full refund?')) return null;
          const r = await api('POST', `/bookings/${b.id}/cancel`);
          toast(`Cancelled. Refund: ${r.booking.refund}.`);
          return r;
        }),
      }, 'Cancel & refund')),
    panel);
};

const bookingsSection = (bookings) => h('section', { class: 'card' },
  h('h2', {}, 'My bookings'),
  bookings.length === 0 ? h('p', { class: 'muted' }, 'You have no bookings yet.') : bookings.map(bookingRow));

// ---------- staff check-in ----------
const OUTCOME_LABEL = {
  ACCEPTED: 'Accepted',
  ALREADY_CHECKED_IN: 'Already used',
  INVALID_TICKET: 'Invalid',
  TICKET_EXPIRED: 'Expired',
  WRONG_EVENT: 'Wrong event',
  TICKET_NOT_VALID: 'Refunded / cancelled',
};

const scanRow = (r) => h('div', { class: 'scan' },
  h('div', { class: 'row' },
    h('span', { class: r.accepted ? 'badge paid' : 'badge refunded' }, OUTCOME_LABEL[r.outcome] ?? r.outcome),
    h('strong', {}, r.attendeeName ?? 'Unknown ticket'),
    h('span', { class: 'muted small' }, new Date(r.at).toLocaleString())),
  h('div', { class: 'muted small' },
    [r.eventName, r.quantity ? `${r.quantity} ticket${r.quantity > 1 ? 's' : ''}` : null, `scanned by ${r.staffName}`].filter(Boolean).join(' · ')),
  r.code && h('code', { class: 'small codeline', title: r.code }, r.code.length > 28 ? `${r.code.slice(0, 28)}…` : r.code));

const checkInSection = (events) => {
  const code = h('input', {
    type: 'text', class: 'scanfield', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none',
    placeholder: 'Scan with a USB scanner, or paste the ticket code, then press Enter', 'aria-label': 'Ticket code',
  });
  const eventSel = h('select', {}, h('option', { value: '' }, 'Any event'), events.map((e) => h('option', { value: e.id }, e.name)));
  const result = h('div', { hidden: true, role: 'status' });
  const historyBox = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
  const video = h('video', { playsinline: true, muted: true, hidden: true });
  const photo = h('input', { type: 'file', accept: 'image/*', hidden: true });
  const stopButton = h('button', { class: 'secondary', hidden: true, onclick: () => stopCamera() }, 'Stop camera');
  const canvas = document.createElement('canvas');
  let stream = null;
  let timer = null;
  let lastText = '';
  let lastAt = 0;

  const loadHistory = async () => {
    try {
      const rows = await api('GET', '/scans?limit=50');
      historyBox.replaceChildren(...(rows.length === 0 ? [h('p', { class: 'muted' }, 'Nothing scanned yet.')] : rows.map(scanRow)));
    } catch (err) { historyBox.replaceChildren(h('p', { class: 'muted' }, describe(err))); }
  };

  // The scanned code stays in the box after a scan; typing or pasting the next ticket replaces it.
  const submit = async (value) => {
    if (value !== undefined) code.value = value;
    const text = code.value.trim();
    if (!text) { toast('Scan or paste a ticket code first.', true); return; }
    code.dataset.done = '1';
    try {
      const r = await api('POST', '/checkin', { qrPayload: text, eventId: eventSel.value || undefined });
      result.className = 'result ok';
      result.textContent = `✅ Welcome in! ${r.attendeeName} · ${r.eventName} · ${r.booking.quantity} ticket${r.booking.quantity > 1 ? 's' : ''}`;
    } catch (err) {
      if (err.code === 'UNAUTHENTICATED') { clearSession(); render(); return; }
      result.className = 'result bad';
      result.textContent = `❌ ${describe(err)}`;
    }
    result.hidden = false;
    await loadHistory();
  };

  code.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); return; }
    if (code.dataset.done && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { code.value = ''; delete code.dataset.done; }
  });
  code.addEventListener('paste', () => { if (code.dataset.done) { code.value = ''; delete code.dataset.done; } });
  code.addEventListener('focus', () => { if (code.dataset.done) code.select(); });

  const stopCamera = () => {
    clearTimeout(timer);
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    video.hidden = true;
    stopButton.hidden = true;
  };

  const loop = () => {
    if (!stream) return;
    let delay = 120;
    if (video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, 640 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const text = decodeImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
      if (text && !(text === lastText && Date.now() - lastAt < 4000)) {
        lastText = text;
        lastAt = Date.now();
        submit(text);
        delay = 1500; // pause so staff can read the result before the next ticket
      }
    }
    timer = setTimeout(loop, delay);
  };

  const startCamera = async () => {
    if (stream) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      toast('The camera needs https:// or localhost. Use a USB scanner, "Scan from photo", or paste the code.', true);
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
    } catch (err) {
      toast(err.name === 'NotAllowedError' ? 'Camera permission was denied.' : 'Could not open a camera.', true);
      return;
    }
    video.srcObject = stream;
    video.hidden = false;
    stopButton.hidden = false;
    await video.play().catch(() => {});
    loop();
  };

  const readPicture = async (file) => {
    if ('createImageBitmap' in window) return createImageBitmap(file);
    const url = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = reject;
      fr.readAsDataURL(file);
    });
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
  };

  photo.addEventListener('change', async () => {
    const file = photo.files[0];
    photo.value = '';
    if (!file) return;
    try {
      const img = await readPicture(file);
      const w0 = img.width;
      const h0 = img.height;
      let text = null;
      for (const maxSide of [1000, 640, 1600]) {
        const scale = Math.min(1, maxSide / Math.max(w0, h0));
        canvas.width = Math.max(1, Math.round(w0 * scale));
        canvas.height = Math.max(1, Math.round(h0 * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        text = decodeImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
        if (text) break;
      }
      if (text) await submit(text);
      else toast('No QR code found in that picture. Try a clearer, closer photo.', true);
    } catch { toast('Could not read that picture.', true); }
  });

  loadHistory();
  setTimeout(() => code.focus(), 0);
  return h('section', { class: 'card stack' },
    h('h2', {}, 'Check in a ticket'),
    h('label', {}, 'Event (optional: rejects tickets for other events)', eventSel),
    code,
    h('div', { class: 'row' },
      h('button', { onclick: () => submit() }, 'Check in'),
      h('button', { class: 'secondary', onclick: startCamera }, 'Scan with camera'),
      h('button', { class: 'secondary', onclick: () => photo.click() }, 'Scan from photo'),
      stopButton),
    photo, video, result,
    h('h2', { class: 'spaced' }, 'Scan history'),
    h('p', { class: 'muted small' }, 'Every scan is kept here, accepted or rejected.'),
    historyBox);
};

// ---------- main ----------
const mainView = async () => {
  const events = await api('GET', '/events');
  const parts = [
    h('header', { class: 'top' },
      h('h1', {}, 'Event Tickets'),
      h('div', { class: 'who' },
        h('span', {}, user.name, ' ', h('span', { class: 'badge' }, user.role)),
        h('button', { class: 'secondary', onclick: logout }, 'Log out'))),
  ];
  if (user.role === 'staff') parts.push(checkInSection(events));
  if (user.role === 'organizer') parts.push(createEventSection());
  if (user.role === 'attendee') {
    const [bookings, waitlist] = await Promise.all([api('GET', '/bookings'), api('GET', '/waitlist')]);
    parts.push(eventsSection(events, waitlist), bookingsSection(bookings));
  } else {
    parts.push(eventsSection(events, []));
  }
  return h('div', {}, parts);
};

// Paystack returns a transaction reference; the server verifies it before creating the booking.
const takePaymentReturn = () => {
  const params = new URLSearchParams(window.location.search);
  const status = params.get('payment');
  if (!status) return;
  if (status === 'success' && params.get('reference')) sessionStorage.setItem('pendingPaystackReference', params.get('reference'));
  else if (status === 'cancelled') toast('Payment cancelled. You have not been charged.');
  window.history.replaceState({}, '', window.location.pathname);
};
const confirmPendingPayment = async () => {
  const reference = sessionStorage.getItem('pendingPaystackReference');
  if (!reference || !user || user.role !== 'attendee') return;
  sessionStorage.removeItem('pendingPaystackReference');
  try {
    const b = await api('POST', '/payments/confirm', { reference });
    toast(b.alreadyConfirmed ? 'Your booking is confirmed.' : `Payment received. Booked! You paid ${b.amount}.`);
  } catch (err) {
    if (err.code === 'PAYMENT_NOT_COMPLETED') sessionStorage.setItem('pendingPaystackReference', reference);
    toast(describe(err), true);
  }
};

async function render() {
  try {
    if (token && !user) user = await api('GET', '/me');
    paymentsEnabled = (await api('GET', '/config').catch(() => ({}))).paymentsEnabled === true;
    await confirmPendingPayment();
    app.replaceChildren(user ? await mainView() : authView());
  } catch (err) {
    if (err.code === 'UNAUTHENTICATED') { clearSession(); app.replaceChildren(authView()); return; }
    app.replaceChildren(h('div', { class: 'card' }, h('p', {}, `Could not load: ${err.message}`), h('button', { onclick: render }, 'Retry')));
  }
}

takePaymentReturn();
render();
