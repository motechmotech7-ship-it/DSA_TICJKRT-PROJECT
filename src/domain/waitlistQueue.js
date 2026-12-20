// First-in-first-out waitlist for one item. No I/O.
export const createWaitlistQueue = () => {
  const queue = [];
  return {
    // false when the user is already waiting
    join(userId) {
      if (queue.includes(userId)) return false;
      queue.push(userId);
      return true;
    },
    // false when the user was not waiting
    leave(userId) {
      const i = queue.indexOf(userId);
      if (i === -1) return false;
      queue.splice(i, 1);
      return true;
    },
    // next person in line, or null when empty
    promote() {
      return queue.length === 0 ? null : queue.shift();
    },
    has: (userId) => queue.includes(userId),
    size: () => queue.length,
    toArray: () => [...queue],
  };
};
