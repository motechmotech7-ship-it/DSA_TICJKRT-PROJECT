import { randomUUID } from 'node:crypto';

// Random UUIDs are unique and unpredictable, which is what booking IDs need.
export const newId = (prefix = '') => (prefix ? `${prefix}_${randomUUID()}` : randomUUID());
