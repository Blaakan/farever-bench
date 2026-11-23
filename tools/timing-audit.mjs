// ---------------------------------------------------------------------------
// timing-audit.mjs - the capture polices the model's clock, with no hypothesis.
//
// For every skill a character actually pressed, measure the smallest gap the
// live game allowed between that skill's damage and the player's OTHER damage
// events, and hold it against the occupancy the model bills for the same cast.
// A skill whose events sit closer to its neighbours than its billed occupancy
// allows is a scheduling divergence - the game let the player act while the
// model says the hero was committed.
//
// This is the evidence-first lens: it found nothing by being asked a clever
// question, it flags whatever the log contradicts. The parallel-cast finding
// (Swirling Embers and Depth Shield riding alongside the swing chain) was
// reported from play and confirmed by exactly this arithmetic; this tool runs
// it over everything, always.
//
//   node tools/timing-audit.mjs <character> [--capture <path>] [--all] [--game <path>]
//
// Reads the same bench-probe.csv `bench verify` does, and says - as verify
// does, off the capture's own session rows - which build the character's rows
// were recorded on: the occupancy each skill is billed is today's row, and
// rows of another build are held to timings the patch may have moved. Zero
// dependencies, streaming, never loads the log into memory.
//
// WHICH ROWS. The probe appends every launch to one file, across builds. By
// default only the rows recorded on the INSTALLED hlboot.dat are read: the
// sessions, counted back from the last, whose row names it (drift.mjs
// bootRun) - a session that names another file ends them. When the log holds
// none, nothing is read and the tool exits 1: it never falls back to another
// build's rows on its own. --all reads the whole log, and --capture <file>
// reads the file named whole (an archived capture is named on purpose); a log
// written before session rows existed is read whole too. Either way the first
// line says which build the rows are of.
// ---------------------------------------------------------------------------
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { createEngine } from '../src/engine.mjs';
import { freeFrame } from '../src/capture.mjs';
import { requireGame } from '../src/lib/game.mjs';
import { resolveCapture, describeMissingCapture, describeOtherCaptures, parseSession, captureEra, bootFacts } from '../src/capture.mjs';
import { bootRun } from '../src/drift.mjs';

const args = process.argv.slice(2);
const flagOf = (name) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : null;
};
const valued = new Set(['--capture', '--game']);
const character = args.find((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]));
if (!character) {
  console.error('usage: node tools/timing-audit.mjs <character> [--capture <path>] [--all]');
  process.exit(2);
}

const game = requireGame(flagOf('game') ? ['--game', flagOf('game')] : []);
// The file `bench verify` would read: the live log, or the one named - a bare
// name is looked up in the install's log folder. Never another one on its own.
const resolved = resolveCapture(game, flagOf('capture'));
if (!resolved.exists) {
  console.error(describeMissingCapture(resolved));
  process.exit(2);
}
const capture = resolved.path;

// Where to start reading: the first row of this boot's run (see the header).
const boot = bootFacts(game);
const whole = args.includes('--all') || !resolved.defaulted;
const run = whole ? null : bootRun(capture, boot);
let start = 0;
let read = whole ? `the whole log (${args.includes('--all') ? '--all' : 'the file named'})` : null;
if (!whole) {
  if (run?.sessionRows === false) read = 'the whole log: it has no session row (probe v9 or older), so only dates can place its rows';
  else if (!run?.run) {
    const last = run?.last;
    console.error(`no rows recorded on this build in ${capture}: its last session row names ${last ? `another hlboot.dat (${last.bootBytes ?? '?'} bytes, `
      + `${last.bootMtimeMs ? new Date(last.bootMtimeMs).toISOString().slice(0, 10) : '?'})` : 'no hlboot.dat'} and the installed one is ${boot ? `${boot.bytes} bytes` : 'unreadable'}.`);
    console.error('Nothing of another build is read on its own: --all reads the whole log, --capture <file> reads one named.');
    console.error(describeOtherCaptures(resolved));
    process.exit(1);
  } else {
    start = run.run.offset;
    read = `the ${run.run.sessions} session${run.run.sessions === 1 ? '' : 's'} recorded on this hlboot.dat${run.run.capped ? ' (in the last 256 MB: there may be more before)' : ''} - --all reads the whole log`;
  }
}

// A cast holds the hero 1.5 frames past its span (damage.mjs `frameCost`;
// `stepLate` where a step's clock ends it), so
// the occupancy billed here is the one at the frame this capture ran at - the
// character's mean Free state before an action (capture.mjs `freeFrame`) -
// not the engine's default 60. Over the same rows as the rest.
const frame = await freeFrame(capture, { source: character, windows: run?.run ? [{ from: run.run.firstTs }] : null });
const engine = createEngine({ quiet: true, game, assume: frame.n >= 20 ? { fps: 1000 / frame.meanMs } : {} });

// One pass: every inflict row this character produced, in order - and every
// session row, which is what says which build a stretch of the log is of.
const events = [];
const sessionRows = [];
let firstTs = null, lastTs = null;
const isAction = new Map();
const actionOf = (skill) => {
  if (isAction.has(skill)) return isAction.get(skill);
  let a = false;
  try { const p = engine.combat.profile(skill, 3); a = !!p && p.isStatusTick !== true; } catch { a = false; }
  isAction.set(skill, a);
  return a;
};
await new Promise((resolve, reject) => {
  const rl = createInterface({ input: createReadStream(capture, { start }) });
  rl.on('line', (line) => {
    const c = line.split(',');
    if (c[1] === 'session') { sessionRows.push(parseSession({ ts: +c[0], extra: c.slice(9).join(',') })); return; }
    if (c[1] !== 'inflict' || c[2] !== character) return;
    // The span the era is dated by: every row of the character, ticks too.
    if (firstTs === null) firstTs = +c[0];
    lastTs = +c[0];
    // Only ACTIONS enter the timeline: a dot tick landing mid-cast is the
    // game's clock, not the player's, and holding casts against tick
    // neighbours flagged everything.
    if (!actionOf(c[4])) return;
    events.push({ t: +c[0], skill: c[4] });
  });
  rl.on('close', resolve);
  rl.on('error', reject);
});
if (!events.length) {
  console.error(`no inflict rows for "${character}" in ${read} - check the name (sources are player handles)`);
  process.exit(1);
}

// Which build those rows were recorded on, before anything is judged by them.
const era = captureEra({ sessionRows, from: firstTs, to: lastTs, boot });
console.log(capture);
console.log(`read: ${read}`);
if (era.onThisBuild === true) console.log(`capture: ${era.reason}`);
else {
  console.log(`${era.onThisBuild === false ? 'this capture is not this build\'s' : 'this capture cannot be placed on a build'} - ${era.reason}.`);
  console.log('The occupancy each skill is billed below is THIS install\'s row: a skill the patch re-timed is held');
  console.log('to its new timing over rows the old one dealt.');
}

// Per skill: the distribution of gaps from this skill's events to the NEAREST
// other-skill event by the same player, both directions. Cluster same-skill
// hits within 150ms as one cast so a multi-hit cast is one event.
const CLUSTER = 150;
const bySkill = new Map();
for (let i = 0; i < events.length; i++) {
  const e = events[i];
  let s = bySkill.get(e.skill);
  if (!s) bySkill.set(e.skill, s = { casts: 0, lastT: -Infinity, gaps: [] });
  if (e.t - s.lastT > CLUSTER) s.casts++;
  s.lastT = e.t;
  // nearest other-skill action, either side, per event
  let near = Infinity;
  for (let j = i - 1; j >= 0 && e.t - events[j].t <= 5000; j--) {
    if (events[j].skill === e.skill) continue;
    near = Math.min(near, e.t - events[j].t); break;
  }
  for (let j = i + 1; j < events.length && events[j].t - e.t <= 5000; j++) {
    if (events[j].skill === e.skill) continue;
    near = Math.min(near, events[j].t - e.t); break;
  }
  if (Number.isFinite(near)) s.gaps.push(near);
}

// Hold each against the model's billed occupancy. The judgement is a
// FRACTION, not a minimum: over a thousand events, one same-millisecond
// coincidence (a swing and its proc attributing under two ids) is guaranteed,
// while impacts landing consistently closer than the billed commitment is a
// law. Damage lands mid-swing, so even honest chains put SOME impacts nearer
// than the swing period - the flag needs a majority-grade signal.
const rows = [];
for (const [skill, s] of bySkill) {
  if (s.casts < 20) continue;                      // too thin to judge
  let prof = null;
  try { prof = engine.combat.profile(skill, 3); } catch { /* not a skill row */ }
  if (!prof) continue;
  const billed = prof.takesControl === false ? 0 : Math.max(prof.occupancy ?? 0, engine.combat.clock.holdFloor);
  if (!s.gaps.length) continue;
  const sorted = s.gaps.slice().sort((a, b) => a - b);
  const p25 = sorted[Math.floor(sorted.length * 0.25)] / 1000;
  const median = sorted[Math.floor(sorted.length * 0.5)] / 1000;
  const frac = billed > 0 ? s.gaps.filter((g) => g / 1000 + 0.12 < billed).length / s.gaps.length : 0;
  // The QUARTILE of neighbour gaps sits inside the billed commitment for
  // most events: the game demonstrably lets the player act through it.
  const violates = billed > 0.3 && frac > 0.5;
  rows.push({ skill, casts: s.casts, billed, p25, median, frac, violates });
}
rows.sort((a, b) => (b.violates - a.violates) || b.frac - a.frac);

console.log(`${character}: ${events.length} action events, ${rows.length} skills with n >= 20`
  + (frame.n >= 20 ? `, billed at ${(1000 / frame.meanMs).toFixed(1)} frames a second (the capture's Free state, ${frame.meanMs.toFixed(1)}ms)`
    : `, billed at ${engine.combat.clock.fps} frames a second (too few Free states in the capture to read its own)`) + '\n');
console.log('SKILL                                   CASTS  BILLED  GAP-P25  GAP-MED  INSIDE%  VERDICT');
for (const r of rows) {
  console.log(
    r.skill.padEnd(40)
    + String(r.casts).padStart(5)
    + (r.billed.toFixed(2) + 's').padStart(8)
    + (r.p25.toFixed(2) + 's').padStart(9)
    + (r.median.toFixed(2) + 's').padStart(9)
    + (Math.round(r.frac * 100) + '%').padStart(8)
    + '   ' + (r.violates ? 'VIOLATION - most events land inside the billed occupancy' : 'ok'),
  );
}
const bad = rows.filter((r) => r.violates);
console.log(`\n${bad.length} scheduling divergence${bad.length === 1 ? '' : 's'}.`
  + (bad.length ? ' Each is a skill the live game let the player act through while the model billed a commitment - the parallel-cast class, or an occupancy read high.' : ''));
