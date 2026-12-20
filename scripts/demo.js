import { createInventory } from '../src/domain/inventory.js';
import { DomainError } from '../src/domain/errors.js';

const say = (msg) => console.log(msg);
const inv = createInventory([{ id: 'concert', name: 'Lagos Jazz Night', stock: 2 }]);

say('1. Event "Lagos Jazz Night" created with 2 seats');
const ade = inv.book('concert', 'Ade', 1);
const chi = inv.book('concert', 'Chi', 1);
say(`2. Ade and Chi booked. Seats left: ${inv.stockOf('concert')}`);

try {
  inv.book('concert', 'Bayo', 1);
} catch (err) {
  if (!(err instanceof DomainError)) throw err;
  say(`3. Bayo tried to book 1 more -> ${err.code} (${err.message})`);
}

inv.joinWaitlist('concert', 'Bayo');
inv.joinWaitlist('concert', 'Dayo');
say(`4. Bayo and Dayo joined the waitlist: ${inv.waitlistOf('concert').join(' -> ')}`);

const { promoted } = inv.cancel(ade.id);
say(`5. Ade cancelled -> ${promoted.map((b) => b.userId).join(', ')} promoted automatically (FIFO)`);
say(`   Seats left: ${inv.stockOf('concert')}, still waiting: ${inv.waitlistOf('concert').join(', ')}`);

try {
  inv.cancel(ade.id);
} catch (err) {
  say(`6. Ade cancelling twice -> ${err.code}`);
}
say(`Done. Chi's booking ${chi.id} is still active.`);
