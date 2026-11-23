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
// unexplained, or when the after run DIED or did not finish (unless the
// before run DIED at the same place); 0 otherwise; 2 on a wrong argument or
// an unreadable run.
//
// A run is either the JSON `node test/run.mjs --failures <file>` writes
// ([{group, name, detail}]), or the run's own text output (`node test/run.mjs
// > run.txt 2>&1`): its FAILURES list, lines "  - [group] name - detail", and
// its summary line for the counts - the first one, since a failure's detail
// may hold a child run's whole output, whose summary, FAILURES and "  - ["
// lines are read as that detail's. A failure is keyed by its group and its
// name; the detail (the numbers) may differ between the runs. The text form
// cannot tell where a name ends when the name itself holds " - ", so text is
// split at the first " - " - and when any run given is text, the JSON runs
// are keyed the same way, so the two still match. A CRASH is keyed without
// its line numbers and without where it was raised (the two trees stand at
// two paths). A name that differs only in its numbers - a count in it, as
// "(109 sites)" before and "(110 sites)" after - is the same test when it is
// the only one of its shape in its group in each run: it is listed as
// failing in both, marked. A death is keyed by where it happened (the group,
// the setup, or something asynchronous), not by its line. When the after run
// DIED or did not finish, a failure only the before run has is listed as NOT
// RUN, not as fixed: the after run may never have reached it. Never compare
// runs made on two different installs.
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
const SUMMARY = /^(\d+) passed, (\d+) failed(?: - and the run DIED outside a block, (.*?):?)?$/;

// Where a run died, from test/run.mjs's own words for it (diedIn: the same
// text on the summary line and in the --failures row) - the group, the setup
// or something asynchronous, and never the line, which moves with every edit.
function deathPlace(text) {
  const s = String(text ?? '');
  const t = /^at line \d+, in "(.*?)"(?: - |:?$)/.exec(s);
  if (t) return `in "${t[1]}"`;
  if (/^at line \d+, in the setup\b/.test(s)) return 'in the setup above the first group';
  if (/^in something asynchronous\b/.test(s)) return 'in something asynchronous';
  return 'where its output does not say';
}
const deathRow = (place, detail) => ({ group: '(run)', name: `${DIED}, ${place}`, detail });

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
    const death = failures.find((f) => f.group === '(run)' && f.name === DIED);
    const place = death ? deathPlace(death.detail) : null;
    if (death) Object.assign(death, deathRow(place, death.detail));
    return { path, kind: 'json', passed: null, failed: failures.length, only: null, finished: true, died: !!death, place, failures, warning: null };
  }
  return readText(path, text);
}

// The "  - [group] name - detail" lines of a FAILURES list, as entries. With
// `nested`, a child run's output inside a detail - a summary line, then its
// own FAILURES, then as many "  - [" lines as that summary counts - is read
// as part of the detail that holds it.
function readEntries(lines, titles, nested) {
  const failures = [];
  const open = [];         // the entries still to come of each child list, innermost last
  let childCount = null;   // the failed count of the last summary line read inside a detail
  for (const l of lines) {
    if (l.startsWith('  - [')) {
      while (open.length && open[open.length - 1] === 0) open.pop();
      if (nested && open.length) {
        open[open.length - 1]--;
        failures[failures.length - 1].detail += `\n${l}`;
        continue;
      }
      childCount = null;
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
      failures[failures.length - 1].detail += `\n${l}`;
      const s = SUMMARY.exec(l);
      if (s) childCount = Number(s[2]);
      else if (nested && l === 'FAILURES' && childCount != null) {
        open.push(childCount);
        childCount = null;
      }
    }
  }
  return failures;
}

function readText(path, text) {
  const lines = text.split(/\r?\n/);
  // The run's own summary is the first line that reads as one: a failure's
  // detail, printed after it, may hold a child run's whole output.
  const sumAt = lines.findIndex((l) => SUMMARY.test(l));
  const own = sumAt < 0 ? lines : lines.slice(0, sumAt);
  // Column-0 lines above it: the group titles are among them, and a failure's
  // group is the longest of them its line starts with - a title may hold "] ".
  const titles = [...new Set(own.filter((l) => l && !/^\s/.test(l)))].sort((a, b) => b.length - a.length);
  let passed = null;
  let failed = null;
  let died = null;
  let only = null;
  let warning = null;
  const failures = [];
  if (sumAt >= 0) {
    const m = SUMMARY.exec(lines[sumAt]);
    passed = Number(m[1]);
    failed = Number(m[2]);
    died = m[3] ?? null;
    const start = lines.indexOf('FAILURES', sumAt);
    for (const l of lines.slice(sumAt + 1, start < 0 ? undefined : start)) {
      const o = /^\(\d+ of \d+ groups: --only (.*?)\. A filtered run says nothing about the rest/.exec(l);
      if (o) {
        only = o[1];
        break;
      }
    }
    if (start >= 0) {
      // The summary counts the run's own entries. Read with the child lists
      // set apart, the list should hold that many; where it does not (a
      // detail cut short), every "  - [" line is read as an entry - a child's
      // line listed as the run's own, rather than one of the run's hidden.
      const list = lines.slice(start + 1);
      let read = readEntries(list, titles, true);
      if (read.length !== failed) {
        const flat = readEntries(list, titles, false);
        if (flat.length !== failed) warning = `its FAILURES list reads as ${flat.length} entries where its summary counts ${failed}`;
        read = flat;
      }
      failures.push(...read);
    }
  }
  const place = died != null ? deathPlace(died) : null;
  if (died != null) failures.push(deathRow(place, died));
  const finished = passed != null;
  if (!finished) failures.push({ group: '(run)', name: 'the run did not finish', detail: 'its output has no summary line' });
  return { path, kind: 'text', passed, failed, only, finished, died: died != null, place, failures, warning };
}

// --- keys ---------------------------------------------------------------------------------

// A CRASH without its line and without where it was raised: the frame names
// a path, "(raised at fn (file:///<tree>/src/x.mjs:2:18))" with a function's
// name, and the two trees compared stand at two paths.
function stableName(name) {
  return name.replace(/^CRASH at line \d+: /, 'CRASH: ').replace(/ \(raised at .*\)$/, '');
}
// A failure as the keying sees it: with any run in text, every run's name
// and detail are cut where the text form cuts them, so both sides read alike.
// A row of the run itself - a death, a run that did not finish - is this
// tool's own, the same in both forms, and is never cut.
function asKeyed(f, textSplit) {
  if (!textSplit || f.group === '(run)') return f;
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
let added = [];
let fixed = [];
for (const [k, list] of A) {
  const f = list[0];
  if (B.has(k)) {
    both.push({ group: f.group, name: f.name, before: B.get(k)[0].detail, after: f.detail, countBefore: B.get(k).length, countAfter: list.length });
  } else {
    added.push({ key: k, group: f.group, name: f.name, detail: f.detail, count: list.length, explainedBy: R.filter((r) => r.keys.has(k)).map((r) => r.run.path) });
  }
}
for (const [k, list] of B) if (!A.has(k)) fixed.push({ key: k, group: list[0].group, name: list[0].name, detail: list[0].detail, count: list.length });

// A test whose name differs only in its numbers - a count in its name, as
// "every bytecode citation in test/ resolves - name, number and body (109
// sites)" against "(110 sites)" - failing before and after is the same test
// failing in both. Paired one to one: only where that shape of name is
// failing once in its group in each run, and never a row of the run itself.
const shapeOf = (k) => {
  const at = k.indexOf('\u0000');
  return `${k.slice(0, at + 1)}${k.slice(at + 1).replace(/\d+/g, '#')}`;
};
const shapes = (m) => {
  const n = new Map();
  for (const k of m.keys()) n.set(shapeOf(k), (n.get(shapeOf(k)) ?? 0) + 1);
  return n;
};
const shapesB = shapes(B);
const shapesA = shapes(A);
for (const a of [...added]) {
  const s = shapeOf(a.key);
  if (a.group === '(run)' || shapesA.get(s) !== 1 || shapesB.get(s) !== 1) continue;
  const f = fixed.find((x) => shapeOf(x.key) === s);
  if (!f) continue;
  both.push({ group: a.group, name: a.name, nameBefore: f.name, numbersMoved: true, before: f.detail, after: a.detail, countBefore: f.count, countAfter: a.count });
  added = added.filter((x) => x !== a);
  fixed = fixed.filter((x) => x !== f);
}

// The after run DIED, or never printed its summary: what it did not reach
// was not run, and a failure only the before run has may be one of those.
const afterCut = after.died || !after.finished;
const sameEnd = afterCut && after.died && before.died && before.place === after.place;
const notRun = afterCut ? fixed : [];
if (afterCut) fixed = [];
const unexplained = added.filter((a) => !a.explainedBy.length);
const strip = ({ key, ...rest }) => rest;
added = added.map(strip);
fixed = fixed.map(strip);
const notRunOut = notRun.map(strip);

// --- the report ---------------------------------------------------------------------------

const cut = (s, n = 220) => {
  const one = String(s ?? '').replace(/\s*\n\s*/g, ' | ');
  return one.length > n ? `${one.slice(0, n)}...` : one;
};
const counts = (r) => {
  const c = r.kind === 'json'
    ? `${r.failed} failed (a --failures file holds no pass count)`
    : r.finished ? `${r.passed} passed, ${r.failed} failed` : 'no summary line - the run did not finish';
  return `${r.kind}: ${c}${r.died ? `, and the run DIED outside a block, ${r.place}` : ''}${r.only ? `, --only ${r.only}` : ''}`;
};
const label = (f) => `[${f.group}] ${f.name}`;
const out = [];
out.push('suite-diff');
out.push(`  before  ${before.path}  ${counts(before)}`);
out.push(`  after   ${after.path}  ${counts(after)}`);
for (const r of refRuns) out.push(`  ref     ${r.path}  ${counts(r)}`);
for (const r of runs) if (r.warning) out.push(`warning: ${r.path}: ${r.warning} - every "  - [" line is read as one of its own.`);
if (textSplit) {
  out.push('note: a text output is split at its first " - " - a test whose name itself holds " - " is keyed by the part before it,');
  out.push('      and every run here is keyed that way so that the JSON and the text still match.');
}
if (before.only !== after.only && (before.kind === 'text' && after.kind === 'text')) {
  out.push(`warning: the two runs were filtered differently (${before.only ?? 'no --only'} / ${after.only ?? 'no --only'}) - a failure in a group only one of them ran reads as new or fixed.`);
}

out.push('', `FAILING IN BOTH (${both.length}) - data that moved under an unchanged test, or a failure that was already there`);
for (const f of both) {
  out.push(`  ${label(f)}${f.countBefore !== f.countAfter ? `  (x${f.countBefore} before, x${f.countAfter} after)` : ''}`
    + `${f.numbersMoved ? '  (numbers in the name moved)' : ''}`);
  if (f.numbersMoved) out.push(`      before named: ${f.nameBefore}`);
  if (f.before !== f.after) out.push(`      before: ${cut(f.before)}`, `      after:  ${cut(f.after)}`);
}
out.push('', `NEW (${added.length}) - failing only after`);
for (const f of added) {
  out.push(`  ${f.explainedBy.length ? 'explained  ' : 'UNEXPLAINED'}  ${label(f)}${f.detail ? ` - ${cut(f.detail)}` : ''}${f.count > 1 ? `  (x${f.count})` : ''}`);
  if (f.explainedBy.length) out.push(`      fails in ${f.explainedBy.join(', ')} too`);
}
out.push('', `FIXED (${fixed.length}) - failing only before`);
for (const f of fixed) out.push(`  ${label(f)}`);
if (afterCut) {
  out.push('', `NOT RUN (${notRunOut.length}) - failing only before, and the after run ${after.died ? 'DIED' : 'did not finish'} before it could say`);
  for (const f of notRunOut) out.push(`  ${label(f)}`);
}
out.push('');
if (afterCut) {
  out.push(sameEnd
    ? `Both runs DIED ${after.place}: neither says anything of what comes after it.`
    : `The after run ${after.died ? `DIED ${after.place}` : 'did not finish'}${before.died ? `, where the before run DIED ${before.place}` : ''}: `
      + 'what it never reached was never compared, and the change is not cleared.');
}
out.push(unexplained.length
  ? `${unexplained.length} new failure${unexplained.length === 1 ? ' is' : 's are'} UNEXPLAINED.`
  : `No new failure is unexplained${added.length ? ` (${added.length} new, each failing in a --ref run too)` : ''}.`);
console.log(out.join('\n'));

const blocked = afterCut && !sameEnd;
if (jsonOut) {
  const run = (r) => ({ path: r.path, kind: r.kind, passed: r.passed, failed: r.failed, only: r.only, finished: r.finished, died: r.died, diedWhere: r.place });
  writeFileSync(jsonOut, `${JSON.stringify({
    before: run(before), after: run(after), refs: refRuns.map(run), textSplit,
    both, new: added, fixed, notRun: notRunOut, unexplained: unexplained.length, afterCut, cleared: !unexplained.length && !blocked,
  }, null, 2)}\n`);
}
process.exit(unexplained.length || blocked ? 1 : 0);
