import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// SQLite persistence (Node built-in). All I/O lives here, never in src/domain.
export const openDb = (path = ':memory:') => {
  if (path !== ':memory:') {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (error) {
      if (error?.code === 'EACCES') {
        error.message = `Cannot create the SQLite directory for DB_PATH=${path}. Make sure the directory is mounted and writable by the app.`;
      }
      throw error;
    }
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('attendee','organizer','staff')),
      token TEXT NOT NULL UNIQUE,
      username TEXT,
      password_hash TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price_kobo INTEGER NOT NULL CHECK (price_kobo >= 0),
      seats_total INTEGER NOT NULL CHECK (seats_total >= 0),
      seats_left INTEGER NOT NULL CHECK (seats_left >= 0),
      created_by TEXT NOT NULL REFERENCES users(id),
      deleted_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      amount_kobo INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('paid','refunded')),
      refund_kobo INTEGER NOT NULL DEFAULT 0,
      promoted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      checked_in_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS scan_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      staff_id TEXT NOT NULL REFERENCES users(id),
      booking_id TEXT,
      event_id TEXT,
      outcome TEXT NOT NULL,
      code TEXT,
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS waitlist (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL REFERENCES events(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      joined_at INTEGER NOT NULL,
      UNIQUE (event_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS payments (
      session_id TEXT PRIMARY KEY,
      payment_intent TEXT,
      booking_id TEXT REFERENCES bookings(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      event_id TEXT NOT NULL REFERENCES events(id),
      amount_kobo INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      refunded_at INTEGER,
      refund_id TEXT
    );
  `);
  // Upgrade databases created before accounts existed (adds the columns, keeps all data).
  const columns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!columns.includes('username')) db.exec('ALTER TABLE users ADD COLUMN username TEXT');
  if (!columns.includes('password_hash')) db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
  const eventColumns = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
  if (!eventColumns.includes('deleted_at')) db.exec('ALTER TABLE events ADD COLUMN deleted_at INTEGER');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users (username COLLATE NOCASE)');
  return db;
};
