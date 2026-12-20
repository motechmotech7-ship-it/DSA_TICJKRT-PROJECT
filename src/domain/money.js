import { ErrorCodes, fail } from './errors.js';

// Money is stored as integer kobo (1 naira = 100 kobo) to avoid float errors.
const naira = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' });

export const isKobo = (v) => Number.isSafeInteger(v) && v >= 0;

export const formatNaira = (kobo) => {
  if (!isKobo(kobo)) fail(ErrorCodes.INVALID_ARGUMENT, 'amount must be a non-negative integer (kobo)');
  return naira.format(kobo / 100);
};
