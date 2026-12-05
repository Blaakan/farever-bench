// ---------------------------------------------------------------------------
// progress.mjs - the search's progress line, on stderr.
//
// `optimize` hands its caller `onProgress(n, status)` (optimize.mjs, "progress"):
// the phase, the seed and its pass, the fights priced at each count of
// timelines, the best score a finished seed reached, the time spent and the
// time left where it can be said. This turns that into a line a person reads
// while they wait.
//
// ON A TERMINAL the line is redrawn in place. OFF ONE - a pipe, a file, a CI
// log - a redrawn line is a smear of carriage returns, so a plain line is
// written instead at each change of seed or phase and once a minute between.
// Either way it is stderr and only stderr: what a command prints on stdout,
// and what --json writes, is the same with or without it.
// ---------------------------------------------------------------------------

const int = (n) => Math.round(n).toLocaleString('en-US');

/** 45s, 12m04s, 1h02m. */
export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/** "8: 1,100, 64: 120, 512: 14, once: 300" - the counts of timelines in order. */
function pricedBy(priced, sep) {
  const keys = Object.keys(priced ?? {}).sort((a, b) => (a === 'once') - (b === 'once') || Number(a) - Number(b));
  return keys.map((k) => `${int(priced[k])} ${k === 'once' ? 'played once' : `over ${k} timelines`}`).join(sep);
}

function where(st, { short }) {
  if (st.phase === 'seeds') {
    const name = st.seedName ? (short ? ` ${st.seedName}` : ` (${st.seedName})`) : '';
    return `seed ${st.seed}${short ? '/' : ' of '}${st.seeds}${name}${st.pass ? `, pass ${st.pass}` : ''}`;
  }
  if (st.phase === 'polish') {
    return st.round ? `polish round ${st.round}${short ? '/' : ' of at most '}${st.rounds}${st.pass ? `, pass ${st.pass}` : ''}`
      : 'polish: the talents re-cut against the fight';
  }
  if (st.phase === 'final') return 'final checks';
  return 'done';
}

function left(st, { short }) {
  if (st.remaining != null) {
    if (st.remainingNote === 'seeds') return short ? `~${duration(st.remaining)} left + polish` : `about ${duration(st.remaining)} left for the seeds, then the polish`;
    if (st.remainingNote === 'at most') return short ? `<= ~${duration(st.remaining)} left` : `at most about ${duration(st.remaining)} left`;
    return `~${duration(st.remaining)} left`;
  }
  if (st.phase === 'final' || st.phase === 'done') return short ? 'finishing' : 'finishing';
  return short ? 'time left unknown' : `time left ${st.remainingNote ?? 'unknown'}`;
}

/** The line, short for a terminal or whole for a log. */
export function progressLine(st, { label = 'optimize', unit = 'dps', short = false } = {}) {
  const best = st.best != null ? st.best : st.current;
  const bestText = best == null ? null
    : `best ${best.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ${unit}`
      + (st.best == null ? ' (this seed so far)' : '');
  if (short) {
    const frac = st.phase === 'seeds' ? (st.seeds ? (st.seed - 1) / st.seeds : 0)
      : st.phase === 'polish' ? 1 : 1;
    const W = 12;
    const fill = Math.max(0, Math.min(W, Math.round(frac * W)));
    const bar = '[' + '#'.repeat(fill) + '-'.repeat(W - fill) + ']';
    // What matters most first - a narrow terminal cuts the line at its end,
    // and the seed's name can run to four ratings.
    return [`${label} ${bar} ${where({ ...st, seedName: null }, { short })}`,
      `${duration(st.elapsed)}, ${left(st, { short })}`, bestText,
      `${int(st.evaluations)} evals (${pricedBy(st.priced, ', ').replace(/over (\d+) timelines/g, 'x$1').replace('played once', 'x1') || '-'})`,
      st.phase === 'seeds' ? st.seedName : null].filter(Boolean).join(' | ');
  }
  return `${label}: ${where(st, { short })}: ${int(st.evaluations)} evaluations`
    + (Object.keys(st.priced ?? {}).length ? ` (${pricedBy(st.priced, ', ')})` : '')
    + (bestText ? `, ${bestText}` : '')
    + `, ${duration(st.elapsed)} elapsed, ${left(st, { short })}`;
}

/**
 * An `onProgress` for a search, writing to `stream` (stderr): redrawn in
 * place on a terminal, plain lines off one. `finish()` clears the line and
 * writes one last plain line saying what the search took.
 */
export function progressReporter({ stream = process.stderr, label = 'optimize', unit = 'dps', everySeconds = 60 } = {}) {
  const tty = !!stream.isTTY;
  let last = null;
  let lastKey = null;
  let lastPlain = -Infinity;
  let drawn = false;
  const draw = (st) => {
    const width = Math.max(20, (stream.columns ?? 120) - 1);
    let line = progressLine(st, { label, unit, short: true });
    if (line.length > width) line = line.slice(0, width - 1) + '>';
    stream.write('\r\x1b[2K' + line);
    drawn = true;
  };
  const onProgress = (n, st) => {
    if (!st) return;
    last = st;
    if (tty) { draw(st); return; }
    // (The last word is `finish`'s.)
    if (st.phase === 'done') return;
    // Off a terminal: at each new seed, phase or polish round, and once a
    // minute between - never a line a pass.
    const key = `${st.phase}:${st.seed}:${st.round}`;
    if (key !== lastKey || st.elapsed - lastPlain >= everySeconds) {
      lastKey = key;
      lastPlain = st.elapsed;
      stream.write(progressLine(st, { label, unit }) + '\n');
    }
  };
  const finish = (res) => {
    if (tty && drawn) stream.write('\r\x1b[2K');
    const st = last;
    if (!st) return;
    const priced = res?.profile?.priced
      ? Object.fromEntries(Object.entries(res.profile.priced).map(([k, e]) => [k, e.n])) : st.priced;
    const secs = res?.profile?.ms != null ? res.profile.ms / 1000 : st.elapsed;
    // ...and on what: the worker threads that priced for it (checked against
    // this one first) of those started, or this one - and if the workers
    // were stopped, why (evalpool.mjs), since the search went on without them.
    const w = res?.profile?.workers;
    const used = w?.pool?.checked ?? w?.size;
    const lost = w?.pool?.lost ?? 0;
    const notes = [
      ...(used < w?.size ? [`${w.size - used} never priced a build`] : []),
      ...(lost ? [`${lost} let go on the way`] : []),
    ];
    const on = !res?.profile ? '' : !w ? ', on one thread'
      : `, on ${used === w.size ? '' : `${used} of `}${w.size} worker thread${w.size === 1 ? '' : 's'}`
        + (notes.length ? ` (${notes.join(', ')})` : '')
        + (w.stopped ? `, then on one thread: ${w.stopped}` : '');
    stream.write(`${label}: searched in ${duration(secs)}, ${int(res?.evaluations ?? st.evaluations)} evaluations`
      + (Object.keys(priced ?? {}).length ? ` (${pricedBy(priced, ', ')})` : '') + on + '\n');
  };
  return { onProgress, finish };
}
