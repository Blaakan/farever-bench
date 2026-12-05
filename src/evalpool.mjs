// ---------------------------------------------------------------------------
// evalpool.mjs - the search's builds priced on worker threads.
//
// WHY. A search prices tens of thousands of builds, one fight after another,
// on one core: the Priest's default search took 76 minutes and the Warrior's
// was not done after eleven hours, on a machine with sixteen. Most of those
// fights do not depend on each other - every piece a slot could hold is priced
// against the same build - so they can be played at once.
//
// WHAT IT MUST NOT DO is change the answer. The search's decisions stay where
// they are, in order, on the caller's thread (optimize.mjs); only the PRICE of
// a build - one engine.evaluate of it, at one count of timelines - is ever
// asked of a worker, and a price is a function of the build and the count
// alone: the fight is deterministic, its rolls seeded (sim.mjs
// `giveBackDie`). So a price a worker hands back is the number the caller
// would have computed, and the caller takes it in place of computing it. The
// search asks the pool for prices AHEAD of needing them - the builds it is
// about to compare - and asks for one it was not offered when it needs it;
// what it decides is the same either way, and so is the order it decides in.
//
// THE CHECKS THAT HOLD IT TO THAT. A worker builds its engine from the
// caller's recipe and settings (engine.mjs `recipe`, its `opts`, the
// catalog's include-all), and a setting missed there would price another
// fight. So the first price each worker hands back is priced again on the
// caller's own engine and compared field by field, every timeline included,
// and only a worker that matches is used; one that does not stops the pool,
// and the search goes on on its own thread, as it always ran. A price that
// throws in a worker is not taken either: the caller prices that build
// itself, and throws where it would have thrown.
//
// HOW THE CALLER WAITS. The search is a plain synchronous function with a
// dozen callers, so the pool does not make it async: answers come back on a
// MessagePort per worker, read with receiveMessageOnPort, and the caller
// blocks on a shared counter (Atomics.wait) the workers bump with each answer.
// ---------------------------------------------------------------------------

import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { availableParallelism, cpus, freemem } from 'node:os';

/** The record the search keeps of a price (optimize.mjs `scoreOf`), from an evaluation. */
export function priceRecord(scorer, ev, ms = 0) {
  const gb = !!ev.throughput?.giveBack;
  // Ties are broken by the total magnitude of everything the build grants
  // (optimize.mjs, the ladder in `better`), summed in the engine's own order.
  let tie = 0;
  for (const x of ev.mods.flat.values()) tie += Math.abs(x);
  const sets = (ev.infusions?.sets ?? []).reduce((n, s) => n + s.rank, 0);
  return {
    score: scorer.scoreFrom(ev), se: scorer.seFrom(ev),
    series: gb ? scorer.seriesFrom?.(ev) ?? null : null, tie, sets, gb, ms,
  };
}

/** Two records are one price: every field, every timeline, to the bit. */
export function samePrice(a, b) {
  if (!a || !b) return false;
  for (const k of ['score', 'se', 'tie', 'sets', 'gb']) if (!Object.is(a[k], b[k])) return false;
  if ((a.series == null) !== (b.series == null)) return false;
  if (a.series) {
    if (a.series.length !== b.series.length) return false;
    for (let i = 0; i < a.series.length; i++) if (!Object.is(a.series[i], b.series[i])) return false;
  }
  return true;
}

// What one worker costs, measured (build 27121859, a level-35 Warrior and a
// level-35 Priest): about 550 MB once its engine is built, about 1 GB once it
// has priced fights over 512 timelines, and it stays there. The pool is sized
// to the cores and to the memory free when the search starts, whichever
// allows fewer: a gigabyte a worker out of HALF of what is free - a search is
// often run beside the game, and a pool that took all of it would push the
// game, and everything else, out to disk.
const WORKER_BYTES = 2 ** 30;
const MAX_WORKERS = 15;
const STALL_MS = 180_000;

/** How many workers a search gets by default: one a core but the caller's, as memory allows. */
export function defaultPoolSize() {
  const n = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length;
  return Math.max(0, Math.min(n - 1, Math.floor(freemem() / 2 / WORKER_BYTES), MAX_WORKERS));
}

/**
 * A pool of `size` workers pricing builds for one search.
 *
 * @param engine   the caller's engine; its `recipe`, `opts` and the catalog's
 *                 include-all are what each worker builds its own from
 * @param search   { target, rank, mix, goal, weights, simGoal, refLoadout, full }
 * @param onPrice  (key, count, record) for every price a verified worker hands back
 * @param check    (key, count, record) -> true when the caller's own engine
 *                 prices it the same; asked of each worker's first price
 */
export function createEvalPool({ size, engine, search, onPrice, check }) {
  if (!(size > 0) || !engine.recipe) return null;
  const signal = new SharedArrayBuffer(4);
  const sig = new Int32Array(signal);
  const workers = [];
  // Jobs not yet handed to a worker, in four tiers taken in this order:
  //   now    what the caller is waiting on
  //   next   the caller's plan, in the order it will need them (`plan`)
  //   soon   other prices asked ahead of need, first asked first
  //   later  the cheap ones asked widest, first asked first
  // A job moved between tiers keeps a stale place in the one it left, which
  // is passed over (`take`): a job is in the tier its `tier` names.
  const TIERS = ['now', 'next', 'soon', 'later'];
  const queues = { now: [], next: [], soon: [], later: [] };
  const jobs = new Map();           // id -> {id, key, count, loadout, worker, tier}
  const byKey = new Map();          // `${key}@${count}` -> id, while queued or out
  let nextId = 1;
  let plans = 0;                    // how many plans the caller has laid (`plan`)
  let disabled = null;              // why the pool stopped, once it has
  let longest = 0;                  // the longest a price has taken, ms
  const stats = { sent: 0, priced: 0, checked: 0, dropped: 0, failed: 0, lost: 0 };

  // The engine as the caller's stands now: built on the same install with the
  // same assumptions and fight, then every other run setting laid on its
  // `opts` as the caller's carries it (the infusions a search may hand out,
  // say), and the catalog's include-all.
  const o = engine.opts;
  const recipe = {
    ...engine.recipe, assume: o.assume,
    fight: {
      seconds: o.fight, count: o.fights, giveBackFights: o.giveBackFights, targets: o.targets,
      lookahead: o.lookahead, targetHealth: o.targetHealth, seed: o.seed,
    },
  };
  const opts = Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'assume'));
  const includeUnreleased = engine.cat.includesUnreleased?.() ?? false;
  for (let i = 0; i < size; i++) {
    const { port1, port2 } = new MessageChannel();
    const w = new Worker(new URL('./evalpool-worker.mjs', import.meta.url), {
      workerData: { recipe, opts, includeUnreleased, search, port: port2, signal },
      transferList: [port2],
      // A worker's own console goes where the caller's does; nothing it
      // prints is part of an answer.
      stdout: false, stderr: false,
    });
    w.unref();
    const x = { w, port: port1, state: 'starting', job: null };
    w.on('error', () => lose(x));
    workers.push(x);
  }

  // One worker gone - it failed, or stopped answering: it is let go, and the
  // price it held goes back to the front of the queue for another. The pool
  // stops only when none is left.
  function lose(x) {
    if (disabled || x.state === 'dead') return;
    x.state = 'dead';
    stats.lost++;
    const job = x.job != null ? jobs.get(x.job) : null;
    x.job = null;
    x.port.close();
    x.w.terminate();
    if (job) { job.worker = null; enqueue(job, 'now'); }
    if (!workers.some((y) => y.state !== 'dead')) stop('every pricing worker failed or stopped answering');
  }

  function stop(why) {
    if (disabled) return;
    disabled = why;
    for (const x of workers) { x.state = 'dead'; x.port.close(); x.w.terminate(); }
    for (const t of TIERS) queues[t].length = 0;
    jobs.clear();
    byKey.clear();
  }

  const queued = (job) => !job.worker && jobs.get(job.id) === job;
  function take() {
    for (const t of TIERS) {
      const q = queues[t];
      while (q.length) {
        const job = q.shift();
        if (job.tier === t && queued(job)) return job;
      }
    }
    return null;
  }
  function enqueue(job, tier) {
    job.tier = tier;
    if (tier === 'now') queues.now.unshift(job); else queues[tier].push(job);
  }
  function forget(job) {
    jobs.delete(job.id);
    byKey.delete(`${job.key}@${job.count}`);
    job.tier = null;
    stats.dropped++;
  }
  function dispatch() {
    if (disabled) return;
    for (const x of workers) {
      if (x.state !== 'ready' && x.state !== 'verify') continue;
      if (x.job != null) continue;
      // A worker not yet checked gets one job and no more until it is.
      if (x.state === 'verify' && x.sent) continue;
      const job = take();
      if (!job) return;
      job.worker = x;
      job.sentAt = performance.now();
      x.job = job.id;
      x.sent = true;
      stats.sent++;
      x.port.postMessage({ id: job.id, loadout: job.loadout, count: job.count });
    }
  }

  // Read every answer waiting on every port; true when there was one.
  function drain() {
    let got = false;
    for (const x of workers) {
      if (x.state === 'dead') continue;
      for (let m; (m = receiveMessageOnPort(x.port));) {
        got = true;
        const msg = m.message;
        if ('ready' in msg) {
          if (!msg.ready) { stop(`a pricing worker could not start: ${msg.error}`); return true; }
          x.state = 'verify';
          continue;
        }
        const job = jobs.get(msg.id);
        x.job = null;
        if (!job) continue;
        jobs.delete(msg.id);
        byKey.delete(`${job.key}@${job.count}`);
        longest = Math.max(longest, performance.now() - job.sentAt);
        // A build the worker could not price: the caller prices it itself (and
        // meets the same error). A worker still to be checked is checked on
        // its next price instead.
        if (msg.error || !msg.record) {
          stats.failed++;
          if (x.state === 'verify') x.sent = false;
          continue;
        }
        if (x.state === 'verify') {
          stats.checked++;
          if (!check(job.key, job.count, msg.record, job.loadout)) {
            stop('a pricing worker priced a build differently from this engine');
            return true;
          }
          x.state = 'ready';
        }
        stats.priced++;
        onPrice(job.key, job.count, msg.record);
      }
      if (disabled) return true;
    }
    return got;
  }

  // The job for a price, made (with a copy of the build, taken now: the build
  // is the caller's, and a price must be of the build as it stood when it
  // was asked for, under that key) if it was not asked for yet.
  function jobFor(key, count, loadout) {
    const k = `${key}@${count}`;
    const had = byKey.get(k);
    if (had != null) return jobs.get(had);
    const job = { id: nextId++, key, count, loadout: structuredClone(loadout), worker: null, tier: null };
    jobs.set(job.id, job);
    byKey.set(k, job.id);
    return job;
  }

  return {
    get disabled() { return disabled; },
    get size() { return workers.length; },
    /** How many workers are pricing for the search: checked, and not lost since. */
    get live() { return workers.filter((x) => x.state === 'ready').length; },
    stats,
    /** Is this price asked for and not yet back? */
    pending: (key, count) => byKey.has(`${key}@${count}`),
    /** ...and handed to a worker already? */
    out: (key, count) => !!jobs.get(byKey.get(`${key}@${count}`))?.worker,
    /** How many workers can take a price now: checked (or about to be) and not pricing one. */
    get idle() {
      if (disabled) return 0;
      drain();
      dispatch();
      return workers.filter((x) => x.job == null && (x.state === 'ready' || (x.state === 'verify' && !x.sent))).length;
    },
    /**
     * Ask for a price: `tier` 'now' (the caller waits on it), 'soon' or
     * 'later' (see TIERS). A price already asked for moves up to `tier`,
     * never down.
     */
    request(key, count, loadout, { tier = 'later' } = {}) {
      if (disabled) return false;
      const job = jobFor(key, count, loadout);
      if (!job.worker && (job.tier == null || TIERS.indexOf(tier) < TIERS.indexOf(job.tier))) enqueue(job, tier);
      dispatch();
      return true;
    },
    /**
     * The caller's plan: the prices it will need, in the order it will need
     * them, ahead of everything but what it waits on. Each call replaces the
     * last; what the last asked for and this one does not is forgotten, if no
     * worker has it yet.
     */
    plan(list) {
      if (disabled) return;
      const keep = new Set(list.map((x) => `${x.key}@${x.count}`));
      for (const job of queues.next) {
        if (job.tier === 'next' && queued(job) && !keep.has(`${job.key}@${job.count}`)) forget(job);
      }
      queues.next = [];
      const epoch = ++plans;
      for (const { key, count, loadout } of list) {
        const job = jobFor(key, count, loadout);
        // (One already in hand, or waited on, stays where it is; one named
        // twice keeps its first place.)
        if (job.worker || job.tier === 'now' || job.planned === epoch) continue;
        job.planned = epoch;
        enqueue(job, 'next');
      }
      dispatch();
    },
    /** Take in what has come back and hand out what is waiting, without blocking. */
    poll() { if (!disabled) { drain(); dispatch(); } },
    /**
     * Block until this price is back (it then went through `onPrice`), or
     * until the pool cannot give it - false: the caller prices it itself.
     */
    wait(key, count) {
      const k = `${key}@${count}`;
      for (;;) {
        if (disabled) return false;
        const seen = Atomics.load(sig, 0);
        drain();
        dispatch();
        if (disabled) return false;
        if (!byKey.has(k)) return true;
        // Nobody can take it: every worker is gone or still starting and none
        // will be checked - the caller prices it.
        if (!workers.some((x) => x.state !== 'dead')) return false;
        // A worker that dies (out of memory, say) says nothing this thread
        // can hear while it waits. So a worker holding a price far longer
        // than any yet taken is let go, and the price goes to another; with
        // none left the caller prices it itself.
        const now = performance.now();
        for (const x of workers) {
          if (x.job != null && x.state !== 'dead' && now - (jobs.get(x.job)?.sentAt ?? now) > Math.max(STALL_MS, 20 * longest)) lose(x);
        }
        if (disabled) return false;
        Atomics.wait(sig, 0, seen, 1000);
      }
    },
    /** Forget one price asked for and not yet handed out (the caller takes it itself). */
    drop(key, count) {
      const id = byKey.get(`${key}@${count}`);
      const job = id != null ? jobs.get(id) : null;
      if (job && !job.worker) forget(job);
    },
    /** Forget the queued prices of `tiers` that `drop` names. */
    dropQueued(drop, tiers = ['soon', 'later']) {
      for (const t of tiers) {
        const q = queues[t];
        let w = 0;
        for (const job of q) {
          if (job.tier !== t || !queued(job)) continue;
          if (drop(job)) forget(job); else q[w++] = job;
        }
        q.length = w;
      }
    },
    close() {
      if (!disabled) stop('closed');
    },
  };
}
