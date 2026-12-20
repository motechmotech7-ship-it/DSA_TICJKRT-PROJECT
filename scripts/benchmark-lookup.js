// Compares Array.find (scans the list, O(n)) with Map.get (hash lookup, O(1)) for booking IDs.
const SIZES = [
  { size: 100, lookups: 5000 },
  { size: 1000, lookups: 500 },
  { size: 10000, lookups: 100 },
  { size: 50000, lookups: 100 },
];
const RUNS = 5;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const time = (fn, lookups) => {
  const start = process.hrtime.bigint();
  let found;
  for (let i = 0; i < lookups; i++) found = fn();
  const us = Number(process.hrtime.bigint() - start) / 1000 / lookups;
  return { us, found };
};

console.log('Lookup benchmark (median microseconds per lookup; target is last in array)');
console.log(['size', 'lookups', 'Array.find', 'Map.get', 'Map speedup'].join('\t'));
for (const { size, lookups } of SIZES) {
  const bookings = Array.from({ length: size }, (_, i) => ({ id: `bk_${i}`, userId: `u${i}` }));
  const map = new Map(bookings.map((b) => [b.id, b]));
  const target = bookings[size - 1].id;
  const arr = [];
  const mp = [];
  for (let r = 0; r < RUNS; r++) {
    const a = time(() => bookings.find((b) => b.id === target), lookups);
    const m = time(() => map.get(target), lookups);
    if (a.found?.id !== target || m.found?.id !== target) throw new Error('lookup returned the wrong booking');
    arr.push(a.us);
    mp.push(m.us);
  }
  const a = median(arr);
  const m = median(mp);
  console.log([size, lookups, `${a.toFixed(3)} µs`, `${m.toFixed(3)} µs`, `${(a / m).toFixed(1)}x`].join('\t'));
}
