#!/usr/bin/env node
// ---------------------------------------------------------------------------
// smoke.mjs - run every command a patch-day agent relies on against the
// installed build, and fail on what a new build breaks without anyone
// noticing: a crash, a template the bench prints raw, a number gone NaN.
//
//   node tools/smoke.mjs [--game <dir>] [--out <dir>] [--quick] [--only <list>]
//                        [--repo <dir>] [--timeout <s>] [--list]
//
// Each run is one bench command (or bin/capture.mjs, bin/hl.mjs, a tool)
// with bounded flags - the run list the audit of the PTR build made by hand
// - started as its own node process: in a fresh folder of its own as the
// working directory (under --out, kept only when the command wrote into it),
// with FAREVER_BENCH_UPLOAD_LINK=none, NO_COLOR=1, FAREVER_DIR set to the
// install, BENCH_DEBUG unset, a timeout, and a network guard preloaded that
// refuses every fetch and says so on stderr. Its stdout, stderr, exit and
// time are saved under --out (runs/<name>.out, .err, .meta.json), and
// smoke.json sums them up. A run FAILS on:
//
//   - an exit that is not the refusal the run is there to see (each run that
//     expects one names the sentence), or exit 0 where a refusal was due;
//     a timeout; a kill
//   - a stack trace, or an internal error (TypeError, "Cannot read
//     properties of", ...) printed as if it were a refusal
//   - a template marker (::ref_name::, ::ref1_damage%::), the bare word
//     undefined, NaN or Infinity, or [object Object], anywhere outside
//     "double-quoted" text (where the bench quotes a row's own text) - in a
//     JSON stdout or --json file, in any string of it, a key or a value, and
//     outside the quotes inside that string (a file that holds the game's
//     own rows, as update --json writes, is not judged)
//   - a fetch the network guard refused
//   - a --json file it was told to write that is missing or not JSON
//
// and smoke prints one line per failure and exits 1; 0 when every run
// passed; 2 on a wrong argument.
//
// The characters come from the install: every modkit inventory dump is
// imported (the class the bench's refusal names, then that class), and every
// dump with something equipped gives a character for verify, bin/capture.mjs
// and the capture tools - those only where the install holds the HLX probe's
// bench-probe.csv. A run that others are built from (the import of a dump,
// the rotation refusal that names a weapon pair) FAILS when its output no
// longer names what they need, and a run --only asks for that never ran
// fails too. --quick leaves out optimize, rotation, weapons and layouts
// (minutes each); --only takes run names, comma-separated, a trailing * for
// a prefix, and --list prints them. --repo runs another tree's bench and
// tools (a lane, or a stand-in in the suite); --timeout caps every run's
// timeout, in seconds. The outputs carry the install's capture rows, which
// name other players: keep --out private (the default, bench-smoke-<time>/
// in the current folder, is git-ignored). An --out inside the install, a
// steamapps folder above it, Steam's own folder, or a git work tree that
// does not ignore it is refused.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findGame, isGameDir } from '../src/lib/game.mjs';
import { steamState } from '../src/lib/steam.mjs';
import { gitIgnoresFolder, gitWorkTreeOf, isInside, steamappsAbove } from './lib/files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = 'usage: node tools/smoke.mjs [--game <dir>] [--out <dir>] [--quick] [--only <name,name*,...>] [--repo <dir>] [--timeout <s>] [--list]';
const CLASSES = ['Warrior', 'Mage', 'Priest', 'Rogue'];
const GUARD_TAG = '[smoke: network guard]';

function usage(msg) {
  console.error(`smoke: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

// --- the command line ------------------------------------------------------------------
const argv = process.argv.slice(2);
const opts = { game: null, out: null, quick: false, only: null, repo: resolve(HERE, '..'), timeout: null, list: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const value = () => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) usage(`${a} needs a value`);
    i++;
    return v;
  };
  if (a === '--help' || a === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (a === '--game') opts.game = value();
  else if (a === '--out') opts.out = value();
  else if (a === '--quick') opts.quick = true;
  else if (a === '--only') opts.only = value().split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--repo') opts.repo = resolve(value());
  else if (a === '--timeout') {
    opts.timeout = Number(value());
    if (!(opts.timeout > 0)) usage('--timeout is a number of seconds above 0');
  } else if (a === '--list') opts.list = true;
  else usage(`unknown argument ${a}`);
}
if (opts.only && !opts.only.length) usage('--only needs run names, comma-separated');
if (!existsSync(join(opts.repo, 'bin', 'bench.mjs'))) usage(`--repo ${opts.repo} holds no bin/bench.mjs`);

const game = findGame(opts.game ? ['--game', opts.game] : []);
if (!game || !isGameDir(game)) usage('no Farever install found - name it with --game <dir> or FAREVER_DIR');

// --- what is in the install ---------------------------------------------------------------
const safe = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '_');
const dumps = [];
const characters = [];
for (const n of readdirSync(game).filter((x) => /^farever-inventory-.+\.json$/i.test(x)).sort()) {
  const path = join(game, n);
  dumps.push({ label: safe(n.replace(/^farever-inventory-/i, '').replace(/\.json$/i, '')), path });
  try {
    const d = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof d?.character === 'string' && d.character && Array.isArray(d.equipped) && d.equipped.length && !characters.includes(d.character)) {
      characters.push(d.character);
    }
  } catch {
    // not a dump the modkit finished writing: imported below all the same
  }
}
const hasCapture = existsSync(join(game, 'hlx', 'logs', 'bench-probe.csv'));
const hasBakes = existsSync(join(game, 'hlx', 'logs', 'bench-probe-bakes.csv'));
// `bench update --row` diffs a row against the accepted build's own rows,
// which the machine that ran the last --accept keeps (.cache/, never
// committed): a tree that holds none for the accepted build - a fresh clone,
// a lane's worktree - answers with its refusal, and that is the answer due.
const rowsHeld = await (async () => {
  try {
    const d = await import(pathToFileURL(join(opts.repo, 'src', 'drift.mjs')).href);
    const fp = d.loadFingerprint(opts.repo);
    return !!(fp && d.loadAcceptedRows(opts.repo, fp.cdbSha));
  } catch {
    return false;
  }
})();

// --- the runs ---------------------------------------------------------------------------------
// args is a list, or a function of the run's own folder for the files it writes.
const BENCH = 'bin/bench.mjs';
const CAPTURE = 'bin/capture.mjs';
const HL = 'bin/hl.mjs';
const ex = (n) => join(opts.repo, 'docs', 'examples', n);
function R(name, script, args, more = {}) {
  return { name, script, args, timeout: 180, heavy: false, refuses: null, mayPass: false, writes: [], stdoutJson: false, ...more };
}

function plan() {
  const runs = [
    R('version', BENCH, ['--version']),
    R('help', BENCH, ['--help']),
    R('classes', BENCH, ['classes']),
    R('slots', BENCH, ['slots']),
    R('rarity', BENCH, ['rarity']),
    R('targets', BENCH, ['targets']),
    R('profiles', BENCH, ['profiles']),
    R('audit', BENCH, ['audit']),
    R('audit-json', BENCH, (d) => ['audit', '--json', join(d, 'audit.json')], { writes: ['audit.json'] }),
    ...CLASSES.map((c) => R(`talents-${c}`, BENCH, ['talents', '--class', c])),
    R('talents-json', BENCH, (d) => ['talents', '--class', 'Warrior', '--json', join(d, 'talents.json')], { writes: ['talents.json'] }),
    R('items-chest-mage', BENCH, ['items', '--slot', 'Chest', '--class', 'Mage']),
    R('items-weapon1-warrior', BENCH, ['items', '--slot', 'Weapon1', '--class', 'Warrior']),
    R('rank-chest-warrior', BENCH, ['rank', '--slot', 'Chest', '--class', 'Warrior']),
    R('rank-json', BENCH, (d) => ['rank', '--slot', 'Neck', '--class', 'Warrior', '--json', join(d, 'rank.json')], { writes: ['rank.json'] }),
    // What can be obtained, and where: the record a session that buys gear
    // plans from, judged for live and for the public test branch's server.
    R('shops', BENCH, ['shops']),
    R('shops-beta', BENCH, ['shops', '--branch', 'public-test-branch', '--all']),
    R('shops-json', BENCH, (d) => ['shops', '--json', join(d, 'shops.json')], { writes: ['shops.json'] }),
    // The sessions this build owes in game, planned off the protocols, the
    // ledger and the install's capture (where it holds one).
    R('sessions', BENCH, ['sessions'], { timeout: 600 }),
    R('sessions-json', BENCH, (d) => ['sessions', '--json', join(d, 'sessions.json')], { writes: ['sessions.json'], timeout: 600 }),
    ...CLASSES.map((c) => R(`sheet-${c}`, BENCH, ['sheet', '--class', c])),
    ...['sheet-warrior.json', 'sheet-full.json', 'sheet-minimal.json', 'combat-log.jsonl'].map((n) => R(`import-${n}`, BENCH, ['import', ex(n)])),
    R('import-check-sheet-warrior.json', BENCH, ['import', ex('sheet-warrior.json'), '--check']),
    R('import-check-combat-log.jsonl', BENCH, ['import', ex('combat-log.jsonl'), '--check']),
    // `then` builds a run's follow-ups from its output: {runs, problem}, the
    // problem failing the run when its output no longer names what they need.
    ...dumps.map((dump) => R(`import-dump-${dump.label}`, BENCH, ['import', dump.path], {
      refuses: /does not say which class|lists nothing equipped/, mayPass: true,
      yields: [`import-dump-${dump.label}-class`],
      then: (res) => {
        const m = /every weapon it lists fits an? (\w+)|its weapons fit an? (\w+)/.exec(res.stderr);
        const cls = m?.[1] ?? m?.[2];
        if (cls) return { runs: [R(`import-dump-${dump.label}-class`, BENCH, ['import', dump.path, '--class', cls])], problem: null };
        return {
          runs: [],
          problem: /does not say which class/.test(res.stderr)
            ? `the refusal names no class the dump's weapons fit, so import-dump-${dump.label}-class cannot run` : null,
        };
      },
    })),
    R('submit-dry', BENCH, ['submit', '--import', ex('sheet-warrior.json'), '--log', ex('combat-log.jsonl')]),
    R('verify-example', BENCH, ['verify', '--capture', ex('combat-log.jsonl'), '--import', ex('sheet-warrior.json')]),
    R('verify-example-dummy', BENCH, ['verify', '--capture', ex('combat-log.jsonl'), '--import', ex('sheet-warrior.json'), '--target', 'Dummy']),
    // With no capture on the install, verify stops at the capture first.
    R('verify-nochar', BENCH, ['verify', '--character', 'NoSuchCharacter'], { refuses: hasCapture ? /no inventory dump for "NoSuchCharacter"/ : /^no capture at /m }),
    R('cap-noarg', CAPTURE, [], { refuses: /^usage: capture\.mjs/m }),
    R('cap-missing', CAPTURE, ['info', '--file', 'nosuch.csv'], { refuses: /^no capture at nosuch\.csv/m }),
    R('hl-info', HL, ['info']),
    R('hl-find', HL, ['find', 'Std\\.string']),
    R('hl-disasm', HL, ['disasm', 'Std.string']),
    R('hl-grepstr', HL, ['grep-str', 'data\\.cdb']),
    R('hl-noarg', HL, [], { refuses: /^usage: hl\.mjs/m }),
    R('inbox-empty', 'tools/inbox.mjs', (d) => [join(d, 'empty')], { prepare: (d) => mkdirSync(join(d, 'empty')) }),
    R('inbox-empty-json', 'tools/inbox.mjs', (d) => [join(d, 'empty'), '--json'], { prepare: (d) => mkdirSync(join(d, 'empty')) }),
    R('inbox-missing', 'tools/inbox.mjs', (d) => [join(d, 'no-such-folder')], { refuses: /is not a folder/ }),
    R('inbox-noarg', 'tools/inbox.mjs', [], { refuses: /node tools\/inbox\.mjs <folder>/ }),
    R('questlog-help', 'tools/questlog-import.mjs', ['--help']),
    R('release-check', 'tools/release.mjs', ['--check'], { refuses: /^release: /m, mayPass: true }),
    R('update', BENCH, ['update'], { timeout: 600 }),
    // What these write holds the game's own rows, templates and all: it is
    // held to being JSON, and its text is not judged.
    R('update-json', BENCH, ['update', '--json'], { timeout: 600, writes: ['bench-drift.json'], rawRows: true }),
    R('update-reanchor', BENCH, ['update', '--reanchor'], { timeout: 600 }),
    R('update-reanchor-json', BENCH, ['update', '--reanchor', '--json'], { timeout: 600, writes: ['bench-reanchor.json'], rawRows: true }),
    R('update-row-unit', BENCH, ['update', '--row', 'unit:Warrior'], rowsHeld ? {} : { refuses: /^--row needs the old rows, and the fingerprint keeps hashes only/m }),
    R('unknown-flag', BENCH, ['classes', '--bogus-flag', '1'], { refuses: /^unknown flag --bogus-flag/m }),
    R('unknown-flag-opt', BENCH, ['sheet', '--class', 'Warrior', '--restart', '1'], { refuses: /^unknown flag --restart - did you mean --restarts\?/m }),
  ];
  if (hasCapture) {
    runs.push(
      R('cap-info', CAPTURE, ['info']),
      R('cap-sources', CAPTURE, ['sources', '--top', '10']),
      R('cap-sources-json', CAPTURE, ['sources', '--top', '3', '--json'], { stdoutJson: true }),
    );
    for (const ch of characters) {
      const s = safe(ch);
      runs.push(
        R(`verify-${s}`, BENCH, ['verify', '--character', ch]),
        R(`verify-${s}-dummy-json`, BENCH, ['verify', '--character', ch, '--target', 'Dummy', '--json'], { stdoutJson: true }),
        R(`cap-sessions-${s}`, CAPTURE, ['sessions', '--source', ch]),
        R(`cap-skills-${s}`, CAPTURE, ['skills', '--source', ch]),
        R(`cap-skills-json-${s}`, CAPTURE, ['skills', '--source', ch, '--json'], { stdoutJson: true }),
        // Both read only the rows recorded on the installed boot, and refuse
        // when the log holds none of them - which is every patch day, before
        // a session: so each runs once more over the whole log (--all, said
        // so in its `read:` line), for the analysis itself to meet this
        // build's data.
        R(`hook-coverage-${s}`, 'tools/hook-coverage.mjs', ['--source', ch], { refuses: /^no rows recorded on this build/m, mayPass: true }),
        R(`timing-audit-${s}`, 'tools/timing-audit.mjs', [ch], { refuses: /^no rows recorded on this build/m, mayPass: true }),
        R(`hook-coverage-all-${s}`, 'tools/hook-coverage.mjs', ['--source', ch, '--all']),
        R(`timing-audit-all-${s}`, 'tools/timing-audit.mjs', [ch, '--all']),
      );
    }
  }
  if (hasBakes) runs.push(R('bake-diff', 'tools/bake-diff.mjs', []));
  // The heavy ones: minutes each, left out by --quick.
  runs.push(
    ...CLASSES.map((c) => R(`optimize-${c}`, BENCH, (d) => ['optimize', '--class', c, '--restarts', '1', '--lookahead', '0', '--json', join(d, 'optimize.json')],
      { heavy: true, timeout: 1800, writes: ['optimize.json'] })),
    R('weapons-warrior', BENCH, ['weapons', '--class', 'Warrior', '--profile', 'armorpen', '--lookahead', '0'], { heavy: true, timeout: 1800 }),
    // The bench's own refusal names a weapon pair; the rotation and the
    // layouts are run on that pair, so no weapon id is written here.
    R('rotation-nopin', BENCH, ['rotation', '--class', 'Warrior', '--rounds', '1', '--restarts', '2', '--validate', '1'], {
      heavy: true, refuses: /needs a mainhand pinned/, yields: ['rotation-warrior', 'layouts-warrior'],
      then: (res) => {
        const pins = [...res.stderr.matchAll(/--pin (weapon\d=\S+)/g)].map((m) => m[1]);
        const profile = /--profile (\S+)/.exec(res.stderr)?.[1];
        const w1 = pins.find((p) => p.startsWith('weapon1='))?.slice(8);
        const w2 = pins.find((p) => p.startsWith('weapon2='))?.slice(8);
        if (!w1) return { runs: [], problem: 'the refusal names no --pin weapon1=<id>, so rotation-warrior and layouts-warrior cannot run' };
        return {
          runs: [
            R('rotation-warrior', BENCH, (d) => ['rotation', '--class', 'Warrior', ...(profile ? ['--profile', profile] : []), ...pins.flatMap((p) => ['--pin', p]),
              '--rounds', '1', '--restarts', '2', '--validate', '1', '--json', join(d, 'rotation.json')], { heavy: true, timeout: 1800, writes: ['rotation.json'] }),
            ...(w2 ? [R('layouts-warrior', BENCH, (d) => ['layouts', '--class', 'Warrior', '--main', w1, '--arsenal', w2, '--restarts', '1', '--lookahead', '0',
              '--out', join(d, 'layouts')], { heavy: true, timeout: 3600 })] : []),
          ],
          problem: w2 ? null : 'the refusal names no --pin weapon2=<id>, so layouts-warrior cannot run',
        };
      },
    }),
  );
  return runs;
}

// --- which runs ---------------------------------------------------------------------------
const all = plan().filter((r) => !(opts.quick && r.heavy));
const matches = (pattern, name) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern);
const wanted = (name) => !opts.only || opts.only.some((p) => matches(p, name));
if (opts.only) {
  const known = all.flatMap((r) => [r.name, ...(r.yields ?? [])]);
  const none = opts.only.filter((p) => !known.some((n) => matches(p, n)));
  if (none.length) usage(`no run is named ${none.join(', ')}${opts.quick ? ' (--quick leaves out optimize, rotation, weapons and layouts)' : ''} - --list prints the names`);
}
// A run whose follow-up was asked for runs too: the follow-up is built from its output.
const queue = all.filter((r) => wanted(r.name) || (r.yields ?? []).some(wanted));

if (opts.list) {
  for (const r of all) {
    console.log(`${r.name}${r.heavy ? '  (heavy)' : ''}`);
    for (const y of r.yields ?? []) console.log(`  ${y}  (after ${r.name})`);
  }
  process.exit(0);
}

// --- where the outputs go -----------------------------------------------------------------
const stamp = new Date();
const p2 = (n) => String(n).padStart(2, '0');
const out = resolve(opts.out ?? `bench-smoke-${stamp.getFullYear()}${p2(stamp.getMonth() + 1)}${p2(stamp.getDate())}-${p2(stamp.getHours())}${p2(stamp.getMinutes())}${p2(stamp.getSeconds())}`);
if (isInside(out, game)) usage(`--out ${out} is inside the install ${game} - nothing is written in the game folder; run from another folder or give --out`);
const state = steamState(game);
for (const steamapps of [...steamappsAbove(game), ...(state.files.library ? [join(state.files.library, 'steamapps')] : [])]) {
  if (isInside(out, steamapps)) usage(`--out ${out} is inside the Steam library's ${steamapps} - Steam manages that folder; give another --out`);
}
if (state.files.steamRoot && isInside(out, state.files.steamRoot)) {
  usage(`--out ${out} is inside Steam's own folder ${state.files.steamRoot} - Steam manages that folder; give another --out`);
}
// The runs hold capture rows that name other players: in a repository, only
// where git ignores the folder whole (the default bench-smoke-*/ is).
const tree = gitWorkTreeOf(out);
if (tree && !gitIgnoresFolder(tree, out)) {
  usage(`--out ${out} is inside the git work tree ${tree} and not ignored by it - the runs name other players; give an --out outside it, or one it ignores`);
}
if (existsSync(join(out, 'smoke.json'))) usage(`${out} already holds a smoke run - give another --out`);
mkdirSync(join(out, 'runs'), { recursive: true });

// The network guard: preloaded with --require (CommonJS, so every Node from
// 18 takes it). The bench reaches the network through fetch alone - the
// suite's call-site scan holds src/, bin/ and tools/ to that - so fetch is
// replaced by a refusal, which also says on stderr that it was asked.
const guard = join(out, 'smoke-network-guard.cjs');
writeFileSync(guard, [
  "'use strict';",
  '// Written by tools/smoke.mjs: no smoke run reaches the network.',
  `const tag = ${JSON.stringify(GUARD_TAG)};`,
  "Object.defineProperty(globalThis, 'fetch', {",
  '  configurable: true, writable: true,',
  '  value: async function refused(input) {',
  "    const what = typeof input === 'string' ? input : String((input && input.url) || input);",
  "    process.stderr.write(tag + ' refused ' + what + '\\n');",
  "    throw new Error('the smoke network guard refused ' + what);",
  '  },',
  '});',
  '',
].join('\n'));

const env = { ...process.env, FAREVER_BENCH_UPLOAD_LINK: 'none', NO_COLOR: '1', FAREVER_DIR: game, FAREVER_BENCH_CACHE: join(out, 'bench-cache') };
delete env.BENCH_DEBUG;
delete env.FORCE_COLOR;

// --- what a run's output must not hold -------------------------------------------------------
const STACK = /^ {4}at .+:\d+:\d+\)?$/m;
const INTERNAL = /\b(?:TypeError|ReferenceError|RangeError|SyntaxError)\b|Cannot read propert(?:y|ies) of|\bis not a function\b|\bis not iterable\b|Maximum call stack size exceeded|\bERR_[A-Z][A-Z_]{3,}\b/;
const WORDS = [
  ['a template marker', /::[A-Za-z0-9_%#-]+::/g],
  ['the bare word undefined', /\bundefined\b/g],
  ['NaN', /\bNaN\b/g],
  ['Infinity', /\bInfinity\b/g],
  ['[object Object]', /\[object Object\]/g],
];
// Text the bench quotes as a row's own: "..." on one line, or between curly
// quotes (U+201C, U+201D).
const [OPEN, CLOSE] = [String.fromCharCode(0x201c), String.fromCharCode(0x201d)];
const CURLY = new RegExp(`${OPEN}[^${CLOSE}]*${CLOSE}`, 'g');
const unquote = (line) => line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(CURLY, '""');
function scanText(stream, text, problems) {
  const lines = text.split(/\r?\n/);
  for (const [what, re] of WORDS) {
    let count = 0;
    let first = null;
    lines.forEach((line, i) => {
      const hits = unquote(line).match(re);
      if (!hits) return;
      count += hits.length;
      if (first) return;
      // The part of the line around the hit: a table row is wider than a FAIL line.
      const at = Math.max(0, line.indexOf(hits[0]));
      const from = Math.max(0, at - 70);
      const to = at + hits[0].length + 70;
      first = { line: i + 1, hit: hits[0], text: `${from ? '...' : ''}${line.slice(from, to).trim()}${to < line.trimEnd().length ? '...' : ''}` };
    });
    if (count) problems.push(`${what}${count > 1 ? ` x${count}` : ''} (${first.hit}) - ${stream} line ${first.line}: ${first.text}`);
  }
}
// JSON is quoted text throughout - every value stands in "..." - so the
// quote rule would pass a raw template that is a value of its own ("name":
// "::ref_name::") unseen. JSON is read as JSON: each string in it, key or
// value, is scanned as a line of its own, the quotes inside it (a row's own
// text the bench quotes) still passed over.
function scanJson(stream, value, problems) {
  const strings = [];
  const walk = (v, at) => {
    if (typeof v === 'string') strings.push({ at, s: v });
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        strings.push({ at: `${at}, the key ${JSON.stringify(k).slice(0, 60)}`, s: k });
        walk(x, `${at}.${k}`);
      }
    }
  };
  walk(value, '$');
  for (const [what, re] of WORDS) {
    let count = 0;
    let first = null;
    for (const { at, s } of strings) {
      const hits = unquote(s).match(re);
      if (!hits) continue;
      count += hits.length;
      if (!first) first = { at, hit: hits[0], text: `${s.slice(0, 140).trim()}${s.length > 140 ? '...' : ''}` };
    }
    if (count) problems.push(`${what}${count > 1 ? ` x${count}` : ''} (${first.hit}) - ${stream} at ${first.at}: ${first.text}`);
  }
}
// A stdout that is JSON is read as JSON; any other, line by line.
function scanOut(stream, text, problems) {
  if (/^\s*[[{]/.test(text)) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (value !== undefined) return scanJson(stream, value, problems);
  }
  return scanText(stream, text, problems);
}
const firstLine = (s) => String(s).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';

function judge(run, res, dir) {
  const problems = [];
  const { stdout, stderr } = res;
  const both = `${stdout}\n${stderr}`;
  if (res.error && res.error.code !== 'ETIMEDOUT') problems.push(`did not start: ${res.error.message}`);
  else if (res.timedOut) problems.push(`timed out after ${res.limit} s`);
  else if (res.status === null) problems.push(`killed by ${res.signal}`);
  else if (res.status === 0) {
    if (run.refuses && !run.mayPass) problems.push(`exit 0 where the bench is to refuse (${run.refuses})`);
  } else if (!(run.refuses && run.refuses.test(both))) {
    problems.push(`exit ${res.status}${run.refuses ? `, not the refusal expected (${run.refuses})` : ', not a refusal this run expects'}: ${firstLine(stderr) || firstLine(stdout)}`);
  }
  const traced = [stderr, stdout].find((s) => STACK.test(s));
  if (traced != null) {
    // The error's own line is the last one above its first frame.
    const above = traced.slice(0, traced.search(STACK)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    problems.push(`a stack trace: ${(above[above.length - 1] ?? '').slice(0, 160)}`);
  } else if (INTERNAL.test(stderr)) {
    const line = stderr.split(/\r?\n/).find((l) => INTERNAL.test(l)).trim();
    problems.push(`an internal error printed as if it were a refusal: ${line.slice(0, 160)}`);
  }
  (run.rawRows ? scanText : scanOut)('stdout', stdout, problems);
  scanText('stderr', stderr, problems);
  if (stderr.includes(GUARD_TAG)) problems.push(`reached for the network: ${stderr.split(/\r?\n/).find((l) => l.includes(GUARD_TAG)).trim()}`);
  if (res.status === 0) {
    for (const w of run.writes) {
      const p = join(dir, w);
      if (!existsSync(p)) problems.push(`wrote no ${w}: the --json it was given was taken and not acted on`);
      else {
        let value;
        try {
          value = JSON.parse(readFileSync(p, 'utf8'));
        } catch (e) {
          problems.push(`${w} is not JSON: ${e.message}`);
          continue;
        }
        if (!run.rawRows) scanJson(w, value, problems);
      }
    }
    if (run.stdoutJson) {
      try {
        JSON.parse(stdout);
      } catch (e) {
        problems.push(`stdout is not JSON: ${e.message}`);
      }
    }
  }
  return problems;
}

// --- the run ------------------------------------------------------------------------------
console.log(`smoke: ${opts.repo} against ${game}`);
console.log(`  steam: ${state.verdict} - ${state.why}`);
console.log(`  ${characters.length} character(s) from the modkit's dumps; ${hasCapture ? 'a probe capture' : 'no probe capture: the capture runs are left out'}; outputs in ${out}`);
if (hasCapture) console.log('  the outputs hold capture rows that name other players: keep that folder private');

const results = [];
const pending = [...queue];
while (pending.length) {
  const run = pending.shift();
  const dir = join(out, 'runs', run.name);
  mkdirSync(dir, { recursive: true });
  run.prepare?.(dir);
  const args = typeof run.args === 'function' ? run.args(dir) : run.args;
  const limit = Math.min(run.timeout, opts.timeout ?? Infinity);
  const cmd = [process.execPath, '--require', guard, join(opts.repo, run.script), ...args];
  const t0 = Date.now();
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: dir, env, encoding: 'utf8', timeout: limit * 1000, maxBuffer: 512 * 1024 * 1024, windowsHide: true,
  });
  const seconds = (Date.now() - t0) / 1000;
  const res = {
    status: r.status, signal: r.signal, error: r.error, stdout: r.stdout ?? '', stderr: r.stderr ?? '', limit,
    timedOut: r.error?.code === 'ETIMEDOUT' || (r.status === null && seconds >= limit),
  };
  const problems = judge(run, res, dir);
  // The follow-ups this run's output names - and, when it names none of
  // what they need, a problem of this run's own, so the gate cannot stay
  // green with them never run.
  let next = [];
  if (run.then) {
    const t = run.then(res);
    next = t.runs.filter((n) => !opts.only || wanted(n.name));
    if (t.problem) problems.push(t.problem);
  }
  try {
    if (!readdirSync(dir).length) rmdirSync(dir);
  } catch {
    // kept
  }
  writeFileSync(join(out, 'runs', `${run.name}.out`), res.stdout);
  writeFileSync(join(out, 'runs', `${run.name}.err`), res.stderr);
  const meta = {
    name: run.name, cmd: [run.script, ...args].join(' '), exit: res.status, signal: res.signal, timedOut: res.timedOut,
    seconds: Number(seconds.toFixed(1)), refusal: !!(run.refuses && res.status !== 0 && !problems.length), ok: !problems.length, problems,
  };
  writeFileSync(join(out, 'runs', `${run.name}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
  results.push(meta);
  console.log(`  ${meta.ok ? 'ok  ' : 'FAIL'}  ${run.name.padEnd(36)} ${String(meta.seconds).padStart(7)} s  exit ${res.status ?? res.signal}${meta.refusal ? ' (refused, as it should)' : ''}`);
  pending.unshift(...next);
}
// A run --only asked for by name that never ran - a follow-up its parent's
// output gave nothing to build from - fails: asked for, and not done.
for (const p of opts.only ?? []) {
  if (results.some((r) => matches(p, r.name))) continue;
  results.push({ name: p, cmd: null, exit: null, signal: null, timedOut: false, seconds: 0, refusal: false, ok: false, neverRan: true,
    problems: ['asked for with --only, and never ran: the run it is built from did not name what it needs'] });
  console.log(`  FAIL  ${p.padEnd(36)} never ran`);
}

const failed = results.filter((r) => !r.ok);
const never = results.filter((r) => r.neverRan);
writeFileSync(join(out, 'smoke.json'), `${JSON.stringify({
  tool: 'tools/smoke.mjs', made: stamp.toISOString(), repo: opts.repo, game,
  steam: { verdict: state.verdict, why: state.why, buildid: state.installed?.buildid ?? null, branch: state.installed?.branch ?? null, live: state.live?.buildid ?? null },
  quick: opts.quick, only: opts.only, timeoutCap: opts.timeout, characters, capture: hasCapture,
  passed: results.length - failed.length, failed: failed.length, neverRan: never.map((r) => r.name), runs: results,
}, null, 2)}\n`);

console.log('');
for (const r of failed) for (const p of r.problems) console.log(`FAIL ${r.name}: ${p}`);
console.log(`smoke: ${results.length - never.length} runs, ${failed.length - never.length} failed${never.length ? `, and ${never.length} asked for never ran` : ''} - ${join(out, 'smoke.json')}`);
process.exit(failed.length ? 1 : 0);
