#!/usr/bin/env node
// ---------------------------------------------------------------------------
// capture-archive.mjs - copy what play sessions recorded out of the game
// folder, into a private archive, before the next session or patch moves it.
//
//   node tools/capture-archive.mjs --to <archive root> [--game <dir>]
//                                  [--steam <steam folder>] [--dry-run]
//
// The captures are the only record of what the game did, and they live in
// one copy, in the game folder: hlx/logs/*.csv (the HLX probe's rows and its
// bakes), hlx/logs/hlx.log, game.log, farever-modkit.log and the modkit's
// inventory dumps (farever-inventory-*.json). This copies every one of them
// that exists into
//
//   <root>/<YYYY-MM-DD>_build-<buildid>/      (today; _2, _3 ... when taken)
//
// at the paths they have in the install, and writes capture-archive.json
// beside them: each file's size, time and sha256, and what Steam says of the
// installed build (src/lib/steam.mjs: build, branch, live or preview). A file
// an earlier archive under the same root holds byte for byte is hard-linked
// to it rather than copied again (copied where a link cannot be made), so an
// old 1.8 GB capture is not written anew after every session; each folder
// still holds every file. Every copy is read back against the hash taken as
// it was written, and a source file that changed while it was copied (the
// game still running) is said.
//
// PRIVATE. The logs carry other players' names and the account's ids, so a
// --to inside a git work tree is refused, as is one inside the install, any
// steamapps folder above it or Steam's own folder - where the path really
// is, a junction or a link followed. Never share or commit the archive. An
// earlier archive's record names its files; one whose path would lead out
// of that archive is never linked to.
//
// Read-only on the install: nothing in it is deleted, moved or changed.
// Exit 0 when every file was archived and checked; 1 when there was nothing
// to archive or a check failed (what was written stays); 2 on a wrong
// argument.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { findGame, isGameDir } from '../src/lib/game.mjs';
import { steamState } from '../src/lib/steam.mjs';
import { copyHashed, gitWorkTreeOf, hashFile, human, isInside, localDate, steamappsAbove, tryLink } from './lib/files.mjs';

const USAGE = 'usage: node tools/capture-archive.mjs --to <archive root> [--game <dir>] [--steam <steam folder>] [--dry-run]';
const MANIFEST = 'capture-archive.json';

function refuse(msg, code = 1) {
  console.error(`capture-archive: ${msg}`);
  process.exit(code);
}
function usage(msg) {
  console.error(`capture-archive: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

const argv = process.argv.slice(2);
const opts = { to: null, game: null, steam: null, dryRun: false };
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
  } else if (a === '--to') opts.to = value();
  else if (a === '--game') opts.game = value();
  else if (a === '--steam') opts.steam = value();
  else if (a === '--dry-run') opts.dryRun = true;
  else usage(`unknown argument ${a}`);
}
if (!opts.to) usage('--to <archive root> is required: a private folder outside any repository');

const game = findGame(opts.game ? ['--game', opts.game] : []);
if (!game) refuse('no Farever install found - name it with --game <dir> or FAREVER_DIR', 2);
if (!isGameDir(game)) refuse(`${game} is not a Farever install (no hlboot.dat and Farever.exe in it)`);
const root = resolve(opts.to);
const tree = gitWorkTreeOf(root);
if (tree) {
  refuse(`--to ${root} is inside the git work tree ${tree}. The captures name other players and carry the account's ids: `
    + 'the archive is private, and goes in a folder outside every repository.');
}
if (isInside(root, game)) refuse(`--to ${root} is inside the install ${game} - the archive goes outside the game folder`);
for (const steamapps of steamappsAbove(game)) {
  if (isInside(root, steamapps)) refuse(`--to ${root} is inside the Steam library's ${steamapps} - Steam manages that folder`);
}

// --- what a session leaves ---------------------------------------------------------
const wanted = [];
const absent = [];
const logs = join(game, 'hlx', 'logs');
let logNames = [];
try {
  logNames = readdirSync(logs);
} catch {
  absent.push('hlx/logs/ (no HLX probe logs in this install)');
}
for (const n of logNames.filter((x) => /\.csv$/i.test(x)).sort()) wanted.push(`hlx/logs/${n}`);
if (logNames.includes('hlx.log')) wanted.push('hlx/logs/hlx.log');
else if (logNames.length) absent.push('hlx/logs/hlx.log');
for (const n of ['game.log', 'farever-modkit.log']) {
  if (existsSync(join(game, n))) wanted.push(n);
  else absent.push(n);
}
const dumps = readdirSync(game).filter((n) => /^farever-inventory-.+\.json$/i.test(n)).sort();
if (dumps.length) wanted.push(...dumps);
else absent.push('farever-inventory-*.json (no modkit inventory dump)');

const files = [];
for (const rel of wanted) {
  const abs = join(game, ...rel.split('/'));
  const st = statSync(abs);
  if (st.isFile()) files.push({ rel, abs, size: st.size, mtimeMs: st.mtimeMs });
}
if (!files.length) refuse(`nothing to archive in ${game}: ${absent.join('; ')}`);
const total = files.reduce((a, f) => a + f.size, 0);

// --- where ---------------------------------------------------------------------------
const state = steamState(game, { steamRoot: opts.steam });
if (state.files.steamRoot && isInside(root, state.files.steamRoot)) {
  refuse(`--to ${root} is inside Steam's own folder ${state.files.steamRoot} - Steam manages that folder`);
}
if (state.files.library && isInside(root, join(state.files.library, 'steamapps'))) {
  refuse(`--to ${root} is inside the Steam library's ${join(state.files.library, 'steamapps')} - Steam manages that folder`);
}
const build = state.installed?.buildid ?? 'unknown';
const base = `${localDate()}_build-${build}`;
let name = base;
for (let k = 2; existsSync(join(root, name)); k++) name = `${base}_${k}`;
const target = join(root, name);

console.log(`capture-archive: ${game}`);
console.log(`              -> ${target}`);
console.log(`  steam: ${state.verdict} - ${state.why}`);
if (absent.length) console.log(`  not in the install: ${absent.join('; ')}`);
if (opts.dryRun) {
  console.log(`\nwould archive ${files.length} files, ${human(total)}:`);
  for (const f of files) console.log(`${f.size.toLocaleString('en-US').padStart(15)}  ${f.rel}`);
  console.log('\ndry run: nothing was written.');
  process.exit(0);
}

// What earlier archives under this root hold, by size and hash, for linking.
const held = new Map();
if (existsSync(root)) {
  for (const n of readdirSync(root).sort()) {
    let m;
    try {
      m = JSON.parse(readFileSync(join(root, n, MANIFEST), 'utf8'));
    } catch {
      continue;
    }
    for (const e of Array.isArray(m?.files) ? m.files : []) {
      if (typeof e?.sha256 !== 'string' || typeof e?.path !== 'string') continue;
      // The record is a file anyone can edit: a path that climbs out of its
      // archive - "..", a drive, a link - could name the install's live log,
      // and a link to that is no copy.
      const parts = e.path.split(/[\\/]/);
      if (isAbsolute(e.path) || parts.some((p) => p === '' || p === '.' || p === '..' || /^[A-Za-z]:/.test(p))) continue;
      const abs = join(root, n, ...parts);
      if (!isInside(abs, join(root, n)) || !isInside(abs, root) || isInside(abs, game)) continue;
      if (!held.has(`${e.size}:${e.sha256}`)) held.set(`${e.size}:${e.sha256}`, { abs, at: `${n}/${e.path}` });
    }
  }
}

// --- the copy ------------------------------------------------------------------------
mkdirSync(target, { recursive: true });
const problems = [];
const out = [];
const heldSizes = new Set([...held.keys()].map((k) => k.split(':')[0]));
for (const f of files) {
  const dst = join(target, ...f.rel.split('/'));
  let entry = null;
  try {
    mkdirSync(dirname(dst), { recursive: true });
    // A link only to an earlier copy that still reads as the same bytes.
    if (heldSizes.has(String(f.size))) {
      const sha = hashFile(f.abs);
      const prior = held.get(`${f.size}:${sha}`);
      if (prior && existsSync(prior.abs) && hashFile(prior.abs) === sha && tryLink(prior.abs, dst)) {
        entry = { path: f.rel, size: f.size, mtime: new Date(f.mtimeMs).toISOString(), sha256: sha, linkedTo: prior.at };
      }
    }
    if (!entry) {
      const r = copyHashed(f.abs, dst);
      entry = { path: f.rel, size: r.size, mtime: new Date(f.mtimeMs).toISOString(), sha256: r.sha256 };
      if (hashFile(dst) !== r.sha256) problems.push(`${f.rel}: the copy reads back with another hash than the one written`);
    }
  } catch (e) {
    refuse(`the archive stopped at ${f.rel}: ${e.message}. ${target} holds what was copied before it, and no ${MANIFEST} - nothing was removed`);
  }
  const now = statSync(f.abs);
  if (now.size !== f.size || now.mtimeMs !== f.mtimeMs || entry.size !== f.size) {
    problems.push(`${f.rel}: written to in the install while it was archived (the game may be running) - the archive holds the bytes read`);
  }
  out.push(entry);
  console.log(`  ${entry.linkedTo ? 'linked' : 'copied'}  ${human(entry.size).padStart(10)}  ${f.rel}${entry.linkedTo ? `  (= ${entry.linkedTo})` : ''}`);
}

const record = {
  tool: 'tools/capture-archive.mjs',
  made: new Date().toISOString(),
  private: 'These files name other players and carry the account\'s ids. Never commit or share this folder.',
  game,
  steam: {
    verdict: state.verdict, why: state.why, buildid: state.installed?.buildid ?? null, branch: state.installed?.branch ?? null,
    manifest: state.installed?.manifest ?? null, live: state.live?.buildid ?? null, appinfoUpdated: state.appinfoUpdated,
  },
  files: out,
  absent,
  problems,
};
writeFileSync(join(target, MANIFEST), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });

if (problems.length) {
  console.error(`\ncapture-archive: ${target} was written, and ${problems.length} check(s) failed - nothing was removed:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`\ncapture-archive: ${out.length} files, ${human(total)}, in ${target} - private: never commit or share it.`);
