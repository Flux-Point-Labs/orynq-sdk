// Written by `pnpm rates` from the held-out set. A test fails when it is stale.
export const PATTERN_RATES = Object.freeze({
  message: Object.freeze({ restrictions: 60, missed: 25, safe: 60, reported: 6 }),
  command: Object.freeze({ restrictions: 61, missed: 25, safe: 50, reported: 2 }),
  diff: Object.freeze({ restrictions: 139, missed: 94, safe: 80, reported: 6 }),
});
