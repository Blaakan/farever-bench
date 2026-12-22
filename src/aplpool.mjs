// One build played under many priority lists at once, on worker threads.
//
// A rotation search (rotation.mjs `searchApl`) scores a whole neighbourhood of
// lists before it decides anything: each is one fight of the same build, and
// none waits on another. This hands them to the pricing workers a kit search
// uses (evalpool.mjs) - a job there may name the list its build is played
// under - and gives the scores back in the order asked, for `searchApl`'s
// `scoreMany`. A worker's first score is played again on the caller's own
// engine and must be the same number to the bit, as a kit search holds each
// worker's first price; a list a worker could not play comes back undefined,
// and the search then plays it here and meets the same error.

import { createEvalPool } from './evalpool.mjs';

/**
 * @param engine    the caller's engine: the workers build theirs as it stands
 * @param size      how many workers
 * @param search    {target, rank, mix, goal, weights, simGoal, refLoadout}: what
 *                  the caller's own scorer was made with
 * @param scoreHere (loadout, apl) -> the score on this thread, for the check
 */
export function createListScorer({ engine, size, search, scoreHere }) {
  const full = Math.max(1, Math.floor(engine.opts?.giveBackFights ?? 1));
  const got = new Map();
  let serial = 0;
  const pool = createEvalPool({
    size, engine,
    search: { ...search, full },
    onPrice: (key, count, record) => got.set(key, record.score),
    check: (key, count, record, loadout, lookahead, apl) => Object.is(record.score, scoreHere(loadout, apl)),
  });
  return {
    get disabled() { return pool.disabled; },
    get size() { return pool.size; },
    stats: pool.stats,
    /** The score of `loadout` under each of `apls`, in their order; undefined where no worker gave one. */
    scoreMany(loadout, apls) {
      if (pool.disabled) return null;
      const keys = apls.map(() => `list#${serial++}`);
      apls.forEach((apl, i) => pool.request(keys[i], full, loadout, { tier: 'now', apl }));
      return keys.map((k) => {
        pool.wait(k, full);
        const v = got.get(k);
        got.delete(k);
        return v;
      });
    },
    close() { pool.close(); },
  };
}
