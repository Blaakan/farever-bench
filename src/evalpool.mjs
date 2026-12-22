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
import { execFileSync } from 'node:child_process';
import { codeFactsRead } from './codefacts.mjs';
import { codeLiteralsRead } from './sources.mjs';

/** The record the search keeps of a price (optimize.mjs `scoreOf`), from an evaluation. */
export function priceRecord(scorer, ev, ms = 0) {
  const gb = !!ev.throughput?.giveBack;
  // Ties are broken by the total magnitude of everything the build grants
  // (optimize.mjs, the ladder in `better`), summed in the engine's own order.
  let tie = 0;
  for (const x of ev.mods.flat.values()) tie += Math.abs(x);
  const sets = (ev.infusions?.sets ?? []).reduce((n, s) => n + s.rank, 0);
  // How far plain priority order beat the look-ahead, as a share of its own
  // total (negative where the look-ahead won), when the fight played both.
  const rs = ev.throughput?.rotationSearched;
  const lead = rs?.lookahead > 0 && rs.sequenced != null
    ? (rs.greedy - rs.sequenced) / Math.max(Math.abs(rs.greedy), 1e-9) : null;
  return {
    score: scorer.scoreFrom(ev), se: scorer.seFrom(ev),
    series: gb ? scorer.seriesFrom?.(ev) ?? null : null, tie, sets, gb, ms, lead,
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

// ON WINDOWS IT IS THE COMMIT LIMIT THAT RUNS OUT, not the memory free:
// every byte a process may touch is promised up front against RAM plus the
// page file, and once those promises reach the limit the next allocation
// fails, whatever is free. With the game open it is the first to go
// (measured 2026-12-05: 9.2 GB free, 3.65 GB of commit left), and Node reads
// only the memory free (os.freemem). So on Windows the pool also leaves
// COMMIT_FLOOR of the commit limit unpromised: sized to it at the start, and
// read again while the search runs (`commit` below). Read through CIM, whose
// names do not change with the system's language.
const COMMIT_FLOOR = 2 * 2 ** 30;
const COMMIT_EVERY = 15_000;
const CIM = ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory'];

/** What is left of the commit limit, in bytes: Windows only, null elsewhere or unread. */
export function commitFree() {
  if (process.platform !== 'win32') return null;
  try {
    const kb = Number(execFileSync('powershell', CIM, { encoding: 'utf8', windowsHide: true, timeout: 15_000 }).trim());
    return kb > 0 ? kb * 1024 : null;
  } catch { return null; }
}

/** How many workers a search gets by default: one a core but the caller's, as memory and commit allow. */
export function defaultPoolSize() {
  const n = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length;
  let fit = Math.floor(freemem() / 2 / WORKER_BYTES);
  const c = commitFree();
  if (c != null) fit = Math.min(fit, Math.floor((c - COMMIT_FLOOR) / WORKER_BYTES));
  return Math.max(0, Math.min(n - 1, fit, MAX_WORKERS));
}

// The commit left, read every `every` ms on a thread of its own - the search's
// thread blocks while it waits on a price, and runs no timer - into a shared
// [megabytes left, readings taken].
const WATCH = `
const { workerData: { buf, every, args } } = require('node:worker_threads');
const { execFile } = require('node:child_process');
const a = new Int32Array(buf);
(function read() {
  execFile('powershell', args, { windowsHide: true, timeout: 15000 }, (err, out) => {
    const kb = Number(String(out).trim());
    if (!err && kb > 0) { Atomics.store(a, 0, Math.round(kb / 1024)); Atomics.add(a, 1, 1); }
    setTimeout(read, every);
  });
})();`;

/**
 * A pool of `size` workers pricing builds for one search.
 *
 * @param engine   the caller's engine; its `recipe`, `opts` and the catalog's
 *                 include-all are what each worker builds its own from
 * @param search   { target, rank, mix, goal, weights, simGoal, refLoadout, full }
 * @param onPrice  (key, count, record) for every price a verified worker hands back
 * @param check    (key, count, record) -> true when the caller's own engine
 *                 prices it the same; asked of each worker's first price
 * @param lookaheadOf (key) -> the look-ahead a price under that key is played
 *                 with, or null for the engine's own (optimize.mjs, SCREEN_LEAD)
 */
export function createEvalPool({ size, engine, search, onPrice, check, depth = 1, commit = {}, heapMb = null, lookaheadOf = null }) {
  if (!(size > 0) || !engine.recipe) return null;
  const signal = new SharedArrayBuffer(4);
  const sig = new Int32Array(signal);
  const workers = [];
  // COMMIT WATCHED (Windows, see COMMIT_FLOOR): read on a thread of its own,
  // or handed in as `commit.reading` (an Int32Array on shared memory:
  // [megabytes left, readings taken]); `commit: null` watches nothing. Under
  // the floor, workers are let go between prices, enough to cover the
  // shortfall at WORKER_BYTES each, one round a reading (what they held comes
  // back only once they are gone); never the last. A price is the same
  // whichever worker takes it, so this changes no answer.
  let watch = null, reading = commit?.reading ?? null, readSeen = 0;
  const floor = commit?.floor ?? COMMIT_FLOOR;
  if (commit && !reading && process.platform === 'win32') {
    reading = new Int32Array(new SharedArrayBuffer(8));
    watch = new Worker(WATCH, { eval: true, workerData: { buf: reading.buffer, every: commit.every ?? COMMIT_EVERY, args: CIM }, stdout: false, stderr: false });
    watch.unref();
    watch.on('error', () => {});
  }
  // Jobs not yet handed to a worker, in five tiers taken in this order:
  //   now    what the caller is waiting on
  //   next   the caller's plan, in the order it will need them (`plan`)
  //   soon   other prices asked ahead of need, first asked first
  //   later  the cheap ones asked widest, first asked first
  //   spare  prices that may never be needed, taken only when nothing else
  //          is (after the `feed` too), and by all the workers but one, so
  //          a price the caller comes to wait on finds a worker free for it
  // A job moved between tiers keeps a stale place in the one it left, which
  // is passed over (`take`): a job is in the tier its `tier` names.
  const TIERS = ['now', 'next', 'soon', 'later', 'spare'];
  const queues = { now: [], next: [], soon: [], later: [], spare: [] };
  const jobs = new Map();           // id -> {id, key, count, loadout, worker, tier}
  const byKey = new Map();          // `${key}@${count}` -> id, while queued or out
  let nextId = 1;
  let plans = 0;                    // how many plans the caller has laid (`plan`)
  let disabled = null;              // why the pool stopped, once it has
  let longest = 0;                  // the longest a price has taken, ms
  // ...and where the workers' time went: pricing (`busyMs`, what the
  // prices took), idle with nothing asked of the pool (`noWorkMs`), and idle
  // while a price it could have taken was waiting to be handed out
  // (`starvedMs`) - which this thread does only when it calls into the pool.
  // `parses`: how many times the workers parsed the game's compiled code to
  // build their engines - none, when what this thread read was enough.
  // `retired`: workers let go for want of commit; `commitLowMb`: the least
  // commit left that a reading saw (null: none read).
  const stats = { sent: 0, priced: 0, checked: 0, dropped: 0, failed: 0, lost: 0, retired: 0, commitLowMb: null, spare: 0, busyMs: 0, noWorkMs: 0, starvedMs: 0, copyMs: 0, postMs: 0, parses: 0 };
  const abs = () => performance.timeOrigin + performance.now();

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
  // WHAT THE ENGINE READ OFF THE GAME'S COMPILED CODE, handed over as read.
  // An engine reads a few facts off the install's hlboot.dat as it is built
  // (codefacts.mjs, sources.mjs `readCodeLiterals`) - a few kilobytes, read
  // off a parse that is three hundred megabytes of objects. A worker handed
  // what this thread read builds its engine without that parse, which it
  // would otherwise make at start and then hold the room for while it prices
  // (measured on build 27147161: 352 MB more heap at the end of the build,
  // 22 MB once the parse is let go). The same file under the same key, so a
  // worker on another install misses, and reads its own.
  const facts = { code: codeFactsRead(), literals: codeLiteralsRead() };
  for (let i = 0; i < size; i++) {
    const { port1, port2 } = new MessageChannel();
    const w = new Worker(new URL('./evalpool-worker.mjs', import.meta.url), {
      workerData: { recipe, opts, includeUnreleased, search, facts, port: port2, signal },
      transferList: [port2],
      // A worker's own console goes where the caller's does; nothing it
      // prints is part of an answer.
      stdout: false, stderr: false,
      // (`heapMb`: the most old-generation heap a worker may hold before it
      // collects - V8 otherwise sizes it to the machine, not to what the
      // worker keeps.)
      ...(heapMb ? { resourceLimits: { maxOldGenerationSizeMb: heapMb } } : {}),
    });
    w.unref();
    // `jobs`: the prices handed to it and not yet back, in the order sent
    // (`depth` at most: the first it is pricing, the rest waiting on its port).
    const x = { w, port: port1, state: 'starting', jobs: [] };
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
    const held = x.jobs.map((id) => jobs.get(id)).filter(Boolean);
    x.jobs = [];
    x.port.close();
    x.w.terminate();
    for (const job of held.reverse()) { job.worker = null; enqueue(job, 'now'); }
    if (!workers.some((y) => y.state !== 'dead')) stop('every pricing worker failed or stopped answering');
  }

  // A worker let go for want of commit: handed nothing more, and ended once
  // what it holds is back (`drain`).
  function end(x) { x.state = 'dead'; x.port.close(); x.w.terminate(); }
  function retireIfShort() {
    if (!reading) return;
    const n = Atomics.load(reading, 1);
    if (n === readSeen) return;
    readSeen = n;
    const mb = Atomics.load(reading, 0);
    stats.commitLowMb = stats.commitLowMb == null ? mb : Math.min(stats.commitLowMb, mb);
    const short = floor - mb * 2 ** 20;
    if (short <= 0) return;
    const keep = workers.filter((x) => x.state !== 'dead' && !x.retiring);
    let k = Math.min(keep.length - 1, Math.max(1, Math.ceil(short / WORKER_BYTES)));
    // (The ones holding least first: their prices are the soonest back.)
    for (const x of keep.sort((a, b) => a.jobs.length - b.jobs.length)) {
      if (k-- <= 0) break;
      x.retiring = true;
      stats.retired++;
      if (!x.jobs.length) end(x);
    }
  }

  function stop(why) {
    if (disabled) return;
    disabled = why;
    watch?.terminate();
    for (const x of workers) { x.state = 'dead'; x.port.close(); x.w.terminate(); }
    for (const t of TIERS) queues[t].length = 0;
    feed = null;
    jobs.clear();
    byKey.clear();
  }

  // ...and behind them all, where the caller's widest asks are to be found
  // (`feed`): an iterator of {key, count, loadout}, read only when a worker
  // is free and nothing above is waiting, so an ask the search moves on from
  // before any worker could take it is never made at all.
  let feed = null, feedAt = 0;
  const queued = (job) => !job.worker && jobs.get(job.id) === job;
  const first = (t) => {
    const q = queues[t];
    while (q.length) {
      const job = q.shift();
      if (job.tier === t && queued(job)) return job;
    }
    return null;
  };
  function take() {
    for (const t of TIERS) {
      if (t === 'spare') break;
      const job = first(t);
      if (job) return job;
    }
    while (feed) {
      const n = feed.next();
      if (n.done) { feed = null; break; }
      const { key, count, loadout } = n.value;
      if (byKey.has(`${key}@${count}`)) continue;
      const job = jobFor(key, count, loadout);
      job.tier = 'later';
      // (Asked for when the source was handed over, for the idle count.)
      job.enqAt = feedAt;
      return job;
    }
    if (!queues.spare.length) return null;
    let out = 0, up = 0;
    for (const x of workers) {
      if (x.state === 'dead' || x.retiring) continue;
      up++;
      for (const id of x.jobs) if (jobs.get(id)?.tier === 'spare') out++;
    }
    return out < up - 1 ? first('spare') : null;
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
  // A WORKER HOLDS UP TO `depth` PRICES: the one it is pricing and the next,
  // waiting on its port, so it starts the next the moment it is done instead
  // of standing idle until this thread next calls into the pool - which it
  // does not while it prices a build itself or decides between them. Each
  // worker is handed one before any is handed a second.
  function dispatch() {
    if (disabled) return;
    retireIfShort();
    for (let d = 1; d <= depth; d++) {
      for (const x of workers) {
        if ((x.state !== 'ready' && x.state !== 'verify') || x.retiring) continue;
        // A worker not yet checked gets one job and no more until it is.
        const room = x.state === 'verify' ? (x.sent ? 0 : 1) : d;
        if (x.jobs.length >= room) continue;
        const job = take();
        if (!job) return;
        send(x, job);
      }
    }
  }
  function send(x, job) {
    job.worker = x;
    job.sentAt = performance.now();
    if (x.freeSince != null) {
      const now = abs();
      stats.starvedMs += Math.max(0, now - Math.max(x.freeSince, job.enqAt));
      stats.noWorkMs += Math.max(0, Math.min(now, job.enqAt) - x.freeSince);
      x.freeSince = null;
    }
    x.jobs.push(job.id);
    x.sent = true;
    stats.sent++;
    if (job.tier === 'spare') stats.spare++;
    const t = performance.now();
    x.port.postMessage({ id: job.id, loadout: job.loadout, count: job.count, lookahead: lookaheadOf?.(job.key) ?? null, ...(job.apl ? { apl: job.apl } : {}) });
    stats.postMs += performance.now() - t;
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
          x.freeSince = msg.doneAt;
          stats.parses += msg.parses ?? 0;
          continue;
        }
        const job = jobs.get(msg.id);
        x.jobs = x.jobs.filter((id) => id !== msg.id);
        // (Idle from here only if nothing waits on its port.)
        if (!x.jobs.length) x.freeSince = msg.doneAt;
        if (msg.record) stats.busyMs += msg.record.ms;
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
          if (!check(job.key, job.count, msg.record, job.loadout, lookaheadOf?.(job.key) ?? null, job.apl ?? null)) {
            stop('a pricing worker priced a build differently from this engine');
            return true;
          }
          x.state = 'ready';
        }
        stats.priced++;
        onPrice(job.key, job.count, msg.record);
      }
      if (disabled) return true;
      if (x.retiring && !x.jobs.length && x.state !== 'dead') end(x);
    }
    return got;
  }

  // The job for a price, made (with a copy of the build, taken now: the build
  // is the caller's, and a price must be of the build as it stood when it
  // was asked for, under that key) if it was not asked for yet.
  // (`apl`: a priority list the build is played under in place of the
  // search's own rotation - a rotation search asks for one build under many
  // lists. Part of the job, so its key must tell the lists apart.)
  function jobFor(key, count, loadout, apl = null) {
    const k = `${key}@${count}`;
    const had = byKey.get(k);
    if (had != null) return jobs.get(had);
    const t = performance.now();
    const job = { id: nextId++, key, count, loadout: structuredClone(loadout), ...(apl ? { apl: structuredClone(apl) } : {}), worker: null, tier: null, enqAt: abs() };
    stats.copyMs += performance.now() - t;
    jobs.set(job.id, job);
    byKey.set(k, job.id);
    return job;
  }

  return {
    get disabled() { return disabled; },
    get size() { return workers.length; },
    /** How many workers are pricing for the search: checked, and not lost since. */
    get live() { return workers.filter((x) => x.state === 'ready' && !x.retiring).length; },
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
      return workers.filter((x) => !x.jobs.length && (x.state === 'ready' || (x.state === 'verify' && !x.sent))).length;
    },
    /**
     * Ask for a price: `tier` 'now' (the caller waits on it), 'soon' or
     * 'later' (see TIERS). A price already asked for moves up to `tier`,
     * never down.
     */
    request(key, count, loadout, { tier = 'later', apl = null } = {}) {
      if (disabled) return false;
      const job = jobFor(key, count, loadout, apl);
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
    /**
     * Where the widest asks are to be found, in the order they are asked:
     * an iterator of {key, count, loadout}, read one at a time when a worker
     * is free and no other price is waiting (`take`). Each call replaces the
     * last.
     */
    feed(source) {
      if (disabled) return;
      feed = source?.[Symbol.iterator]?.() ?? null;
      feedAt = abs();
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
          if (x.jobs.length && x.state !== 'dead' && now - (jobs.get(x.jobs[0])?.sentAt ?? now) > Math.max(STALL_MS, 20 * depth * longest)) lose(x);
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
    dropQueued(drop, tiers = ['soon', 'later', 'spare']) {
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
    /** Each live worker's V8 heap statistics (asynchronous: for a caller whose thread is free to wait). */
    heaps() {
      return Promise.all(workers.filter((x) => x.state !== 'dead').map((x) => x.w.getHeapStatistics?.() ?? null));
    },
  };
}
