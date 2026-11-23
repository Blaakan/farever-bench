#!/usr/bin/env node
// ---------------------------------------------------------------------------
// hook-coverage.mjs - how much of the damage the game actually dealt flows
// through skill scripts the bench does not execute.
//
//   node tools/hook-coverage.mjs [--source <name>] [--since <ms>] [--top <n>] [--capture <file>] [--all]
//
// Close to half of the game's skill rows carry a `script` column of live Haxe
// (427 of 962 in August 2026, 508 of 1098 after the October patch), and
// the bench reads four things out of that text with regexes: addStatus, the
// event predicate, checkProba, and vars.chance. Everything else in those
// scripts is not executed. The open question has always been whether that
// matters - whether the model's residual error is formula-shaped, input-shaped
// or script-shaped - and until there was a capture to weigh it against, the
// answer was a guess.
//
// This weighs it. For every skill that actually dealt damage in a capture, it
// asks whether that skill's script declares a hook whose name appears nowhere
// in the bench's source, and sums the damage on each side.
//
// TWO HONEST CAVEATS, because the headline number is only as good as these:
//
//   * "Declares an unread hook" is not "its damage comes from that hook". A
//     skill whose script only decides whether to highlight an icon is counted
//     as unread here. So the aggregate is an UPPER BOUND on script-shaped
//     error, not a measurement of it.
//
//   * The per-hook table is worse: a skill's whole damage is credited to EVERY
//     unread hook it declares, so a UI hook riding on a big skill scores as
//     highly as the hook doing the damage. Read that table as "which names to
//     go and read next", ranked, and nothing more. shouldHighlightSkill scoring
//     8% is the tell.
//
// A skill counts as read if its hook name appears literally anywhere in a
// module of the bench that reads the scripts - every file under src/ whose
// code asks a row for its `script` column (drift.mjs `scriptReaders`, the
// citation gate's walk), printed with the result - deliberately generous, so
// this cannot flatter itself. It was a list of six files, which a reader
// added since (infusion.mjs) was never on.
//
// And it says which BUILD the rows it weighed were recorded on, off the
// capture's own session rows, the way `bench verify` does: the scripts are
// this install's, so rows of another build are weighed against scripts that
// may not be the ones that dealt them. By default it weighs only the rows
// recorded on the INSTALLED hlboot.dat - the sessions counted back from the
// last that name it (drift.mjs bootRun) - and with none it says so and exits
// 1, never falling back to another build's rows on its own. --all weighs the
// whole log, --capture <file> the file named, and a log written before
// session rows existed is weighed whole; the first lines say which.
// ---------------------------------------------------------------------------

import { fileURLToPath } from 'node:url';
import { loadCdb } from '../src/cdb.mjs';
import { scriptReaders, bootRun } from '../src/drift.mjs';
import { aggregate, resolveCapture, describeMissingCapture, describeOtherCaptures, captureEra, bootFacts } from '../src/capture.mjs';
import { requireGame } from '../src/lib/game.mjs';

const argv = process.argv.slice(2);
const opt = (n, d = null) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d;
};

const game = requireGame(argv);
// The file `bench verify` would read: the live log, or the one named - a bare
// name is looked up in the install's log folder. Never another one on its own.
const resolved = resolveCapture(game, opt('capture'));
if (!resolved.exists) {
  console.error(describeMissingCapture(resolved));
  process.exit(2);
}
const capture = resolved.path;
const source = opt('source');
const asked = opt('since') ? Number(opt('since')) : null;
const top = Number(opt('top', '15'));

// Which rows: this boot's run of sessions, unless --all or a file named.
const boot = bootFacts(game);
const whole = argv.includes('--all') || !resolved.defaulted;
const run = whole ? null : bootRun(capture, boot);
let from = null;
let rowsRead = whole ? `the whole log (${argv.includes('--all') ? '--all' : 'the file named'})` : null;
if (!whole) {
  if (run?.sessionRows === false) rowsRead = 'the whole log: it has no session row (probe v9 or older), so only dates can place its rows';
  else if (!run?.run) {
    const last = run?.last;
    console.error(`no rows recorded on this build in ${capture}: its last session row names ${last ? `another hlboot.dat (${last.bootBytes ?? '?'} bytes, `
      + `${last.bootMtimeMs ? new Date(last.bootMtimeMs).toISOString().slice(0, 10) : '?'})` : 'no hlboot.dat'} and the installed one is ${boot ? `${boot.bytes} bytes` : 'unreadable'}.`);
    console.error('Nothing of another build is weighed on its own: --all weighs the whole log, --capture <file> one named.');
    console.error(describeOtherCaptures(resolved));
    process.exit(1);
  } else {
    from = run.run.firstTs;
    rowsRead = `the ${run.run.sessions} session${run.run.sessions === 1 ? '' : 's'} recorded on this hlboot.dat${run.run.capped ? ' (in the last 256 MB: there may be more before)' : ''} - --all weighs the whole log`;
  }
}
// A --since of the caller's own narrows it further, never wider.
const since = from != null && asked != null ? Math.max(from, asked) : from ?? asked;

const cdb = loadCdb({ game, quiet: true });

// Every `function name(` in a script body. The scripts are Haxe-shaped, and a
// hook is always a top-level function declaration.
function hooksOf(row) {
  const out = new Set();
  if (!row?.script) return out;
  const re = /function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(String(row.script)))) out.add(m[1]);
  return out;
}

const readers = scriptReaders(fileURLToPath(new URL('../src', import.meta.url)));
const SRC = readers.map((r) => r.text).join('\n');

const skills = cdb.lines('skill');
const declared = new Set();
for (const s of skills) for (const h of hooksOf(s)) declared.add(h);
const read = new Set([...declared].filter((h) => SRC.includes(h)));
const unread = [...declared].filter((h) => !read.has(h));

const byId = cdb.byId('skill');
const agg = await aggregate(capture, { source, since, groupBy: 'skill' });

let total = 0;
let noScript = 0;
let allRead = 0;
let hasUnread = 0;
const perHook = new Map();
const perHookSkills = new Map();
const offenders = [];

for (const g of agg.groups) {
  total += g.total;
  const row = byId.get(g.key);
  if (!row?.script) { noScript += g.total; continue; }
  const hs = [...hooksOf(row)];
  const u = hs.filter((h) => !read.has(h));
  if (!u.length) { allRead += g.total; continue; }
  hasUnread += g.total;
  offenders.push({ id: g.key, damage: g.total, hits: g.hits, hooks: u });
  for (const h of u) {
    perHook.set(h, (perHook.get(h) ?? 0) + g.total);
    if (!perHookSkills.has(h)) perHookSkills.set(h, new Set());
    perHookSkills.get(h).add(g.key);
  }
}

const pc = (x) => (total ? `${((100 * x) / total).toFixed(1)}%` : '-');

// Which build the rows that matched were recorded on, dated by those rows.
const era = captureEra({ sessionRows: agg.sessionRows, from: agg.firstTs, to: agg.lastTs, boot });

console.log(`${capture}`);
console.log(`read: ${rowsRead}`);
if (era.onThisBuild === true) console.log(`capture: ${era.reason}`);
else {
  console.log(`${era.onThisBuild === false ? 'this capture is not this build\'s' : 'this capture cannot be placed on a build'} - ${era.reason}.`);
  console.log('The hooks below are read from THIS install\'s scripts: a skill the patch rescripted is weighed by');
  console.log('today\'s text, not by the one that dealt these rows.');
}
console.log(`scope: ${source ?? 'everyone'}${since ? ` since ${since}` : ''}`);
console.log(`${agg.matched.toLocaleString()} damage events over ${agg.groups.length} skills, `
  + `${Math.round(total).toLocaleString()} damage`);
console.log('');
console.log(`script hooks declared in data.cdb: ${declared.size}`);
console.log(`  named in a script reader:        ${read.size}`);
console.log(`  never named:                     ${unread.length}`);
console.log(`  (the readers: ${readers.map((r) => r.label).join(', ')})`);
console.log('');
console.log('WHERE THE DAMAGE CAME FROM');
console.log(`  skills with no script at all:            ${pc(noScript).padStart(7)}`);
console.log(`  skills whose every hook is read:         ${pc(allRead).padStart(7)}`);
console.log(`  skills declaring an UNREAD hook:         ${pc(hasUnread).padStart(7)}   <- upper bound`);
console.log('');
console.log('SKILLS, worst first');
console.log(`  ${'SHARE'.padStart(7)}  ${'HITS'.padStart(8)}  SKILL / unread hooks`);
for (const o of offenders.sort((a, b) => b.damage - a.damage).slice(0, top)) {
  console.log(`  ${pc(o.damage).padStart(7)}  ${String(o.hits).padStart(8)}  ${o.id}`);
  console.log(`  ${''.padStart(17)}  ${o.hooks.join(', ')}`);
}
console.log('');
console.log('HOOKS, by the damage of every skill declaring them (over-attributed - see header)');
console.log(`  ${'SHARE'.padStart(7)}  ${'SKILLS'.padStart(6)}  HOOK`);
for (const [h, v] of [...perHook.entries()].sort((a, b) => b[1] - a[1]).slice(0, top)) {
  console.log(`  ${pc(v).padStart(7)}  ${String(perHookSkills.get(h).size).padStart(6)}  ${h}`);
}
