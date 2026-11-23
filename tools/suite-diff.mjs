#!/usr/bin/env node
// ---------------------------------------------------------------------------
// suite-diff.mjs - which suite failures a change caused, and which were the
// game's data moving under a test that did not change.
//
//   node tools/suite-diff.mjs <before> <after> [--ref <other> ...] [--json <out>]
//
// On a new game build the suite fails for two reasons that look the same in
// one run: data that moved under an unchanged test, and a change that broke
// something. Two runs on the SAME install tell them apart - <before> the tree
// as it was (or HEAD), <after> the tree with the change:
//
//   FAILING IN BOTH  moved data, or a failure that was already there
//   NEW              failing only after: the change - unless a --ref run
//                    fails it too (another lane, the same tree after
//                    --reanchor, ...), which explains it; one no --ref
//                    explains is UNEXPLAINED
//   FIXED            failing only before
//
// and the pass/fail counts of each run. Exit 1 when a new failure is
// unexplained (or the after run did not finish), 0 when none is, 2 on a
// wrong argument or an unreadable run.
//
// A run is either the JSON `node test/run.mjs --failures <file>` writes
// ([{group, name, detail}]), or the run's own text output (`node test/run.mjs
// > run.txt 2>&1`): its FAILURES list, lines "  - [group] name - detail", and
// its summary line for the counts. A failure is keyed by its group and its
// name; the detail (the numbers) may differ between the runs. The text form
// cannot tell where a name ends when the name itself holds " - ", so text is
// split at the first " - " - and when any run given is text, the JSON runs
// are keyed the same way, so the two still match. A CRASH is keyed without
// its line numbers, which move with every edit. Never compare runs made on
// two different installs.
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync } from 'node:fs';

const USAGE = 'usage: node tools/suite-diff.mjs <before> <after> [--ref <other run> ...] [--json <out>]';

function usage(msg) {
  console.error(`suite-diff: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

// --- reading a run --------------------------------------------------------------------

const DIED = 'the run DIED outside a block';

function readRun(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    usage(`cannot read ${path}: ${e.code ?? e.message}`);
  }
  const t = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).trim();   // a byte-order mark, if an editor left one
  if (t.startsWith('[')) {
    let list;
    try {
      list = JSON.parse(t);
    } catch (e) {
      usage(`${path} starts as JSON and is not: ${e.message}`);
    }
    if (!Array.isArray(list) || !list.every((x) => x && typeof x.group === 'string' && typeof x.name === 'string')) {
      usage(`${path} is not a failure list [{group, name, detail}] as test/run.mjs --failures writes it`);
    }
    const failures = list.map((x) => ({ group: x.group, name: x.name, detail: typeof x.detail === 'string' ? x.detail : '' }));
    return { path, kind: 'json', passed: null, failed: failures.length, only: null, finished: true, died: failures.some((f) => f.name === DIED), failures };
  }
  return readText(path, text);
}

function readText(path, text) {
  const lines = text.split(/\r?\n/);
  // Column-0 lines: the group titles are among them, and a failure's group is
  // the longest of them its line starts with - a title may hold "] ".
  const titles = [...new Set(lines.filter((l) => l && !/^\s/.test(l)))].sort((a, b) => b.length - a.length);
  let passed = null;
  let failed = null;
  let died = null;
  let only = null;
  for (const l of lines) {
    const m = /^(\d+) passed, (\d+) failed(?: - and the run DIED outside a block, (.*?):?)?$/.exec(l);
    if (m) {
      passed = Number(m[1]);
      failed = Number(m[2]);
      died = m[3] ?? null;
    }
    const o = /^\(\d+ of \d+ groups: --only (.*?)\. A filtered run says nothing about the rest/.exec(l);
    if (o) only = o[1];
  }
  const failures = [];
  const start = lines.lastIndexOf('FAILURES');
  if (start >= 0) {
    for (const l of lines.slice(start + 1)) {
      if (l.startsWith('  - [')) {
        const rest = l.slice(5);
        const title = titles.find((x) => rest.startsWith(`${x}] `));
        const close = title != null ? title.length : rest.indexOf('] ');
        if (close < 0) {
          failures.push({ group: '', name: rest, detail: '' });
          continue;
        }
        const body = rest.slice(close + 2);
        const cut = body.indexOf(' - ');
        failures.push({ group: rest.slice(0, close), name: cut < 0 ? body : body.slice(0, cut), detail: cut < 0 ? '' : body.slice(cut + 3) });
      } else if (failures.length && l !== '') {
        // A detail that ran over several lines.
        const last = failures[failures.length - 1];
        last.detail += `\n${l}`;
      }
    }
  }
  if (died != null) failures.push({ group: '(run)', name: DIED, detail: died });
  const finished = passed != null;
  if (!finished) failures.push({ group: '(run)', name: 'the run did not finish', detail: 'its output has no summary line' });
  return { path, kind: 'text', passed, failed, only, finished, died: died != null, failures };
}

// --- keys ---------------------------------------------------------------------------------

function stableName(name) {
  return name.replace(/^CRASH at line \d+: /, 'CRASH: ').replace(/ \(raised at [^)]*\)$/, '');
}
// A failure as the keying sees it: with any run in text, every run's name
// and detail are cut where the text form cuts them, so both sides read alike.
function asKeyed(f, textSplit) {
  if (!textSplit) return f;
  const whole = f.detail ? `${f.name} - ${f.detail}` : f.name;
  const cut = whole.split('\n')[0].indexOf(' - ');
  return cut < 0 ? { ...f, name: whole, detail: '' } : { ...f, name: whole.slice(0, cut), detail: whole.slice(cut + 3) };
}
function index(run, textSplit) {
  const m = new Map();
  for (const raw of run.failures) {
    const f = asKeyed(raw, textSplit);
    const k = `${f.group}\u0000${stableName(f.name)}`;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(f);
  }
  return m;
}

// --- the command line ---------------------------------------------------------------------

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const pos = [];
const refs = [];
let jsonOut = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--ref' || a === '--json') {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) usage(`${a} needs a file`);
    i++;
    if (a === '--ref') refs.push(v);
    else jsonOut = v;
  } else if (a.startsWith('--')) usage(`unknown argument ${a}`);
  else pos.push(a);
}
if (pos.length !== 2) usage('give two runs, <before> and <after>');

const before = readRun(pos[0]);
const after = readRun(pos[1]);
const refRuns = refs.map(readRun);
const runs = [before, after, ...refRuns];
const textSplit = runs.some((r) => r.kind === 'text');
const B = index(before, textSplit);
const A = index(after, textSplit);
const R = refRuns.map((r) => ({ run: r, keys: index(r, textSplit) }));

const both = [];
const added = [];
const fixed = [];
for (const [k, list] of A) {
  const f = list[0];
  if (B.has(k)) {
    both.push({ group: f.group, name: f.name, before: B.get(k)[0].detail, after: f.detail, countBefore: B.get(k).length, countAfter: list.length });
  } else {
    added.push({ group: f.group, name: f.name, detail: f.detail, count: list.length, explainedBy: R.filter((r) => r.keys.has(k)).map((r) => r.run.path) });
  }
}
for (const [k, list] of B) if (!A.has(k)) fixed.push({ group: list[0].group, name: list[0].name, detail: list[0].detail, count: list.length });
const unexplained = added.filter((a) => !a.explainedBy.length);

// --- the report ---------------------------------------------------------------------------

const cut = (s, n = 220) => {
  const one = String(s ?? '').replace(/\s*\n\s*/g, ' | ');
  return one.length > n ? `${one.slice(0, n)}...` : one;
};
const counts = (r) => {
  const c = r.kind === 'json'
    ? `${r.failed} failed (a --failures file holds no pass count)`
    : r.finished ? `${r.passed} passed, ${r.failed} failed` : 'no summary line - the run did not finish';
  return `${r.kind}: ${c}${r.died ? ', and the run DIED outside a block' : ''}${r.only ? `, --only ${r.only}` : ''}`;
};
const label = (f) => `[${f.group}] ${f.name}`;
const out = [];
out.push('suite-diff');
out.push(`  before  ${before.path}  ${counts(before)}`);
out.push(`  after   ${after.path}  ${counts(after)}`);
for (const r of refRuns) out.push(`  ref     ${r.path}  ${counts(r)}`);
if (textSplit) {
  out.push('note: a text output is split at its first " - " - a test whose name itself holds " - " is keyed by the part before it,');
  out.push('      and every run here is keyed that way so that the JSON and the text still match.');
}
if (before.only !== after.only && (before.kind === 'text' && after.kind === 'text')) {
  out.push(`warning: the two runs were filtered differently (${before.only ?? 'no --only'} / ${after.only ?? 'no --only'}) - a failure in a group only one of them ran reads as new or fixed.`);
}

out.push('', `FAILING IN BOTH (${both.length}) - data that moved under an unchanged test, or a failure that was already there`);
for (const f of both) {
  out.push(`  ${label(f)}${f.countBefore !== f.countAfter ? `  (x${f.countBefore} before, x${f.countAfter} after)` : ''}`);
  if (f.before !== f.after) out.push(`      before: ${cut(f.before)}`, `      after:  ${cut(f.after)}`);
}
out.push('', `NEW (${added.length}) - failing only after`);
for (const f of added) {
  out.push(`  ${f.explainedBy.length ? 'explained  ' : 'UNEXPLAINED'}  ${label(f)}${f.detail ? ` - ${cut(f.detail)}` : ''}${f.count > 1 ? `  (x${f.count})` : ''}`);
  if (f.explainedBy.length) out.push(`      fails in ${f.explainedBy.join(', ')} too`);
}
out.push('', `FIXED (${fixed.length}) - failing only before`);
for (const f of fixed) out.push(`  ${label(f)}`);
out.push('');
out.push(unexplained.length
  ? `${unexplained.length} new failure${unexplained.length === 1 ? ' is' : 's are'} UNEXPLAINED.`
  : `No new failure is unexplained${added.length ? ` (${added.length} new, each failing in a --ref run too)` : ''}.`);
console.log(out.join('\n'));

if (jsonOut) {
  const run = (r) => ({ path: r.path, kind: r.kind, passed: r.passed, failed: r.failed, only: r.only, finished: r.finished, died: r.died });
  writeFileSync(jsonOut, `${JSON.stringify({
    before: run(before), after: run(after), refs: refRuns.map(run), textSplit,
    both, new: added, fixed, unexplained: unexplained.length,
  }, null, 2)}\n`);
}
process.exit(unexplained.length ? 1 : 0);
