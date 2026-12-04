// ---------------------------------------------------------------------------
// evalpool-worker.mjs - one worker of the search's pricing pool (evalpool.mjs).
//
// A node:worker_threads Worker holding an engine of its own, built from the
// recipe of the engine the search runs on, with the run's settings laid over
// it as the caller laid them. It prices what it is sent - a build, at a count
// of timelines - into the record the search keeps of a build (optimize.mjs
// `scoreOf`): the score, its error, its timelines, the tiebreaks. It answers
// on its port and counts each answer on the shared signal, so the search can
// wait for answers without leaving the call it is in.
// ---------------------------------------------------------------------------

import { workerData } from 'node:worker_threads';
import { createEngine } from './engine.mjs';
import { priceRecord } from './evalpool.mjs';

const { recipe, opts, includeUnreleased, search, port, signal } = workerData;
const sig = new Int32Array(signal);
const post = (msg) => {
  port.postMessage(msg);
  Atomics.add(sig, 0, 1);
  Atomics.notify(sig, 0);
};

try {
  const engine = createEngine({ ...recipe, quiet: true });
  for (const [k, v] of Object.entries(opts)) engine.opts[k] = v;
  engine.cat.setIncludeUnreleased(!!includeUnreleased);
  const { target, rank, mix, goal, weights, simGoal, refLoadout, full } = search;
  // The scorer as the search makes it: normalised, for a blend, against the
  // build it started from, priced here as there.
  const refEval = engine.evaluate(refLoadout, { target, rank, mix, goal: simGoal });
  const scorer = engine.makeScorer({ goal, weights, target, rank, mix, ref: refEval });
  port.on('message', (job) => {
    try {
      const t = performance.now();
      const ev = engine.evaluate(job.loadout, {
        target, rank, mix, policy: null, goal: simGoal, ...(job.count < full ? { giveBackFights: job.count } : {}),
      });
      post({ id: job.id, record: priceRecord(scorer, ev, performance.now() - t) });
    } catch (e) {
      post({ id: job.id, error: String(e?.message ?? e) });
    }
  });
  post({ ready: true });
} catch (e) {
  post({ ready: false, error: String(e?.stack ?? e) });
}
