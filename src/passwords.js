import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

// Passwords are stored as scrypt$<salt>$<hash> (hex). Plain passwords are never stored or logged.
export const hashPassword = (password) => {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
};

export const verifyPassword = (password, stored) => {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
};

// Used so that logging in with an unknown username takes as long as a wrong password.
export const DUMMY_HASH = hashPassword('not-a-real-password');
