#!/usr/bin/env node
// ---------------------------------------------------------------------------
// custody.mjs - keep a copy of the installed game build before Steam replaces
// it.
//
//   node tools/custody.mjs --to <custody root> [--game <dir>] [--dry-run]
//   node tools/custody.mjs --to <custody root> --game <a folder with no app
//        manifest> --buildid <n> --manifest <m> [--branch <b>] [--date YYYY-MM-DD]
//
// Steam keeps one build of a game: the next update overwrites it, and an old
// test-branch build cannot be downloaded again (its manifest answers Access
// Denied). Every comparison across a patch - `bench update --against <old
// install>`, re-stamping a tree on the build the model is accepted on - needs
// the old build on disk, so it is copied the day it is installed, into
//
//   <root>/<buildid>_<YYYY-MM-DD>_manifest-<manifest>/
//
// the naming the custody folder already uses: the build, the day this
// machine installed it (Steam's content log; else the day appinfo.vdf says
// the branch got that build; else the app manifest's LastUpdated), and the
// depot manifest. custody.json, written in the folder beside the game's
// files, records the build, branch, manifest and date, the sha256 of
// hlboot.dat, Farever.exe, libhl.dll and every .pak (`sha256`) and of every
// file copied (`list`), the bench's own cdbSha and bootSha (src/cdb.mjs), and
// what Steam said of the build (tools/steam-state.mjs) - so a folder is
// matched to model/accepted-build.json by its hashes, not by its name.
//
// Left out, because they are not the game's: hlx/ (the HLX loader, its mods
// and the probe's captures), the modkit's dxgi.dll and farever-* files (and
// _farever-* backups), libhl64.* (HLX's runtime and its kept copies), any
// *.log, save/, the caches the game rebuilds on each machine (shadercache.dx,
// psoconfig.dx12), options.ini, and an earlier custody.json. refshadercache.dx
// and refpsoconfig.dx12 ship with the game and are kept. --dry-run lists what
// would be copied and left out, with sizes, and writes nothing.
//
// Refused, with nothing written: a target that exists, or the same build and
// manifest already held under another date; a <name>.partial folder of that
// build and manifest, under any date, said for what its custody.json and its
// files show - a whole one that never took its name, which needs only that;
// one kept from its name only by Steam's state moving during it, which needs
// only that too; one only src/cdb.mjs cannot load, which is to be kept; one
// changed after its checks; one that failed a check; one that never
// finished; one whose record is not custody's of it; a
// source Steam is not done with (an update queued, running or paused, a
// branch switch); a source whose build or manifest cannot be told - unless
// --buildid and --manifest say it, for a download_depot folder (no app
// manifest stands above one; a value that contradicts Steam's is refused); a
// --to that is a file or lies under one, that is or lies under a link to what
// is not there, or that is on a drive that is not there (exit 2); a
// --to inside the install, inside any steamapps folder above it, inside
// Steam's own folder or inside a git work tree - where the path really is, a
// junction or a link followed; too little free space.
//
// The copy is made in <name>.partial/ and checked there: every file is read
// back against the hash taken while it was copied, every source file against
// the size and time it had before, the folder is held to isGameDir (what
// FAREVER_DIR needs) and loaded by src/cdb.mjs, and Steam's state is read
// again after. Only when every check has passed and custody.json is written
// is the folder renamed to <name>/: a copy that was stopped half way passes
// isGameDir and loadCdb as soon as its first files are in, and FAREVER_DIR
// and `bench update --against` must never be handed one as a build kept
// whole. That rename is the one move made, of the folder custody made
// itself; nothing is ever deleted or changed. A copy that fails keeps its
// .partial name, says why, and exits 1, and the next run will not start
// beside it. One stopped after its custody.json was written - the rename
// refused for half a minute, or the run killed just before it - is whole and
// checked: the next run says so, and that it needs only its name, given by
// hand. So is one whose only failed check is Steam's state moving during the
// copy - Steam queued the next build, say - since every file was read back
// and unchanged in the install while it was copied; the run that made it says
// so too. One whose only failed check is that src/cdb.mjs cannot load it -
// Steam's state moving too, or not - holds its build as Steam had installed
// it all the same, perhaps in a shape the bench does not read yet: the run
// that made it and every run after say to keep it and never delete it, and it
// keeps its .partial name, since FAREVER_DIR on it fails until the bench
// reads that build. One of another build, left before Steam moved the install
// on, is named in a note by every run that reads --to - a dry run too, and
// one refused for what --to holds - when it may hold its build whole: whole,
// kept from its name by Steam, one only src/cdb.mjs cannot load, changed
// after its checks, or with a record that cannot be told; so is one of this
// build when the run is refused for a
// folder that already has its name. Beside a folder that already has a name
// of its build, a whole one is never said to need only its name: renaming it
// there would put it inside that folder, or be refused.
// ---------------------------------------------------------------------------

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { findGame, isGameDir } from '../src/lib/game.mjs';
import { steamState } from '../src/lib/steam.mjs';
import { loadCdb } from '../src/cdb.mjs';
import { copyHashed, freeBytes, gitWorkTreeOf, hashFile, human, isInside, localDate, steamappsAbove, walkFiles } from './lib/files.mjs';

const USAGE = [
  'usage: node tools/custody.mjs --to <custody root> [--game <dir>] [--steam <steam folder>] [--dry-run]',
  '       node tools/custody.mjs --to <custody root> --game <dir> --buildid <n> --manifest <m> [--branch <b>] [--date YYYY-MM-DD]',
].join('\n');

function refuse(msg, code = 1) {
  console.error(`custody: ${msg}`);
  process.exit(code);
}
function usage(msg) {
  console.error(`custody: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

// Gives the finished copy its name: true, or why it could not. Windows will
// not rename a folder while a file in it is open - a virus scanner reading
// what was just written, an indexer - so a refusal of that kind is tried
// again for half a minute. A folder that already has the name is never
// renamed over.
function renameFolder(from, to) {
  const until = Date.now() + 30_000;
  for (let wait = 100; ; wait = Math.min(wait * 2, 2000)) {
    if (existsSync(to)) return `${to} appeared while the copy was made`;
    try {
      renameSync(from, to);
      return true;
    } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || Date.now() + wait > until) return e.message;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  }
}

// The one check that is not of the copy: Steam's state read again after it.
// A copy that failed only this one holds the files Steam had installed - each
// read back against its hash, and unchanged in the install while it was
// copied - so it is said to need only its name.
const STEAM_MOVED = "Steam's state moved during the copy";
const steamMoved = (problem) => String(problem).startsWith(STEAM_MOVED);
// The one check of the bench's reader, not of the copy: src/cdb.mjs loading
// it. A copy that failed only this one (and Steam's, or not) holds its build
// as Steam had installed it too, perhaps in a shape the bench does not read
// yet: it is to be kept, never deleted, and it keeps its .partial name, since
// FAREVER_DIR on it fails until the bench reads that build.
const CDB_UNLOADED = 'src/cdb.mjs cannot load the copy';
const cdbUnloaded = (problem) => String(problem).startsWith(`${CDB_UNLOADED}: `);

// Whether a custody.json that does not parse was cut short - the start of a
// record, as a write stopped part way leaves it - rather than damaged: some
// ending closes it into an object. An empty one was cut before its first byte.
function cutShort(text) {
  if (!text.trim()) return true;
  if (!/^\s*\{/.test(text)) return false;
  const open = [];
  let quoted = false;
  let escape = 0; // -1 just after a backslash; n > 0, hex digits a \u escape still needs
  for (const c of text) {
    if (!quoted) {
      if (c === '"') quoted = true;
      else if (c === '{' || c === '[') open.push(c === '{' ? '}' : ']');
      else if ((c === '}' || c === ']') && open.pop() !== c) return false;
    } else if (escape === -1) escape = c === 'u' ? 4 : 0;
    else if (escape > 0) escape--;
    else if (c === '\\') escape = -1;
    else if (c === '"') quoted = false;
  }
  const string = quoted ? `${escape === -1 ? 'n' : '0'.repeat(escape)}"` : '';
  const close = open.reverse().join('');
  // What the cut may have stopped in: a value, a key, a number or a word.
  return ['', '0', ':0', '"":0', 'rue', 'ue', 'e', 'alse', 'lse', 'se', 'ull', 'll', 'l'].some((rest) => {
    try {
      const o = JSON.parse(`${text}${string}${rest}${close}`);
      return o !== null && typeof o === 'object' && !Array.isArray(o);
    } catch {
      return false;
    }
  });
}

// What a <name>.partial folder holds, as its custody.json and its files say
// (`own` is the name without .partial). It reads and stats only. `whole`: the
// record names this folder, records no problem, and every file it lists is
// there at its size - a run stopped after the record was written, its rename
// refused or killed just before it, left a copy that needs nothing but its
// name. `moved`: so recorded, but for the one problem that Steam's state
// moved during the copy - its files passed every check, and it too needs
// only its name. `unloaded`: so recorded, but for src/cdb.mjs failing to load
// it (Steam's state moving too, or not) - its files passed every check, and
// it is to be kept as it is. `changed`: any of these, but a listed file is
// gone or another size - changed after it was checked. `failed`: the record
// lists a check of its files that failed. `unfinished`: no record, or one cut short - a run stopped half way,
// or killed while writing it. `untold`: a record that cannot be read, does
// not read as JSON, or is not custody's record of this folder. A record saved
// again with a byte-order mark - as a Windows editor or PowerShell's
// Set-Content -Encoding utf8 writes it - is read as it was written.
function partialRecord(folder, own) {
  let text;
  try {
    text = readFileSync(join(folder, 'custody.json'), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? { state: 'unfinished', why: 'it holds no custody.json' } : { state: 'untold', why: `cannot be read (${e.code ?? e.message})` };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    return cutShort(text) ? { state: 'unfinished', why: 'its custody.json does not read whole' } : { state: 'untold', why: 'does not read as JSON' };
  }
  if (rec?.tool !== 'tools/custody.mjs') return { state: 'untold', why: rec?.tool ? `was made by ${rec.tool}` : 'names no tool that made it' };
  const recorded = `${rec.buildid}_${rec.date}_manifest-${rec.manifest}`;
  if (recorded !== own) return { state: 'untold', why: `records ${recorded}, not this folder` };
  const problems = Array.isArray(rec.problems) ? rec.problems.map(String) : [];
  const moved = problems.filter(steamMoved);
  const unloaded = problems.filter(cdbUnloaded);
  if (problems.length > moved.length + unloaded.length) return { state: 'failed', problems };
  if (!Array.isArray(rec.problems) || !Array.isArray(rec.list) || !rec.list.length || rec.files !== rec.list.length
    || !rec.list.every((e) => typeof e?.path === 'string' && Number.isInteger(e.size))) {
    return { state: 'untold', why: 'does not record its checks and files as custody writes them' };
  }
  const off = [];
  for (const e of rec.list) {
    try {
      const size = statSync(join(folder, ...e.path.split('/'))).size;
      if (size !== e.size) off.push({ path: e.path, how: `${size} bytes, recorded ${e.size}` });
    } catch (err) {
      off.push({ path: e.path, how: err.code === 'ENOENT' ? 'gone' : `cannot be read: ${err.code ?? err.message}` });
    }
  }
  const why = { moved: moved.length ? moved : null, unloaded: unloaded.length ? unloaded[0].slice(CDB_UNLOADED.length + 2) : null };
  if (off.length) return { state: 'changed', off, ...why };
  if (why.unloaded) return { state: 'unloaded', ...why };
  return why.moved ? { state: 'moved', moved: why.moved } : { state: 'whole' };
}

// A <name>.partial folder said for what it holds, and what to do with it.
// `here`: it is of the build this run copies, which the install still holds,
// and this run refuses for it. `named`: the folders beside it that already
// have a name of its build - renaming it to one would put it inside that
// folder or be refused, so it is never said to need only its name. `note`:
// said in a note, with nothing refused for it.
function partialSaid(at, own, r, build, man, { here = false, named = [], note = false } = {}) {
  const is = `${at} is a copy of build ${build} (manifest ${man})`;
  const aside = 'Look at it, then move it aside or remove it before trying again';
  const beside = named.length
    ? `build ${build} already has a folder beside it, ${named.join(' and ')}: look at ${named.length === 1 ? 'both before renaming either' : 'all of them before renaming any'}`
    : null;
  if (r.state === 'whole') {
    return `${is} that is whole and passed every check - its custody.json says so, and every file it lists is there at its size - but never took its name`
      + `${beside ? `, and ${beside}` : `. It needs only that: rename it ${own} by hand`}`;
  }
  if (r.state === 'moved') {
    return `${is} whose files passed every check - its custody.json says so, and every file it lists is there at its size - but which was kept from its name `
      + `only because ${r.moved[0]}. Each file was read back against its hash and was unchanged in the install while it was copied: it holds build ${build} `
      + `as Steam had installed it${beside ? `, and ${beside}` : `. It needs only its name: rename it ${own} by hand`
        + `${here ? ', or move it aside for a fresh copy of this build' : ''}`}`;
  }
  if (r.state === 'unloaded') {
    // Never told to take its name, beside a folder of its build or not:
    // FAREVER_DIR on it fails until the bench reads its build.
    return `${is} whose files passed every check - its custody.json says so, and every file it lists is there at its size - but which src/cdb.mjs cannot load `
      + `(${r.unloaded})${r.moved ? `, and ${r.moved[0]}` : ''}. Each file was read back against its hash and was unchanged in the install while it was copied: `
      + `it holds build ${build} as Steam had installed it, perhaps in a shape the bench does not read yet. Keep it, and never delete it: it keeps its .partial name `
      + `only because FAREVER_DIR on it fails until the bench reads build ${build}`
      + `${here ? '; a fresh copy of this build fails the same check until then, and can be made once it is moved aside' : ''}`;
  }
  if (r.state === 'changed') {
    const [first, ...more] = r.off;
    return `${is} that finished and passed every check${r.moved || r.unloaded ? ' of its files' : ''} - its custody.json says so - but ${first.path} is no longer as recorded (${first.how})`
      + `${more.length ? `, nor ${more.length === 1 ? 'is 1 more' : `are ${more.length} more`} of the files it lists` : ''}: it was changed after. `
      + `${beside ? `${beside[0].toUpperCase()}${beside.slice(1)}` : `Look at it before anything else${here ? '; a fresh copy of this build can be made once it is moved aside' : ''}`}`;
  }
  if (r.state === 'failed') {
    const n = r.problems.length;
    return `${is} that failed ${n === 1 ? 'a check' : `${n} checks`} when it was made - its custody.json lists ${n === 1 ? 'it' : 'them'}: ${r.problems[0]}`
      + `${n > 1 ? `, and ${n - 1} more` : ''}. ${aside}`;
  }
  if (r.state === 'unfinished') return `${is} that never finished - stopped half way: ${r.why}. ${aside}`;
  return `${is} whose custody.json ${r.why}, so what it holds cannot be told. `
    + `${beside ? `${beside[0].toUpperCase()}${beside.slice(1)}` : note ? 'Look at it before anything else' : 'Look at it, then move it aside before trying again'}`;
}

// --- what is not the game's ------------------------------------------------------
// Matched on the first path segment (lower case), except *.log at any depth.
function notTheGames(rel, isDir) {
  const parts = rel.toLowerCase().split('/');
  const top = parts[0];
  const atTop = parts.length === 1;
  if (top === 'hlx') return 'the HLX loader, its mods and its captures';
  if (top === 'save') return "the player's saves";
  if (/^_?farever-/.test(top)) return "the modkit's files";
  if (atTop && !isDir && top === 'dxgi.dll') return "the modkit's loader";
  if (/^libhl64\./.test(top)) return "HLX's libhl64 and its kept copies";
  if (!isDir && /\.log$/.test(parts[parts.length - 1])) return 'a log';
  if (atTop && !isDir && (top === 'shadercache.dx' || top === 'psoconfig.dx12')) return 'a cache the game rebuilds on each machine';
  if (atTop && !isDir && top === 'options.ini') return "the player's settings";
  if (atTop && !isDir && top === 'custody.json') return 'an earlier custody record';
  return null;
}

// --- the command line ------------------------------------------------------------
const argv = process.argv.slice(2);
const opts = { to: null, game: null, steam: null, dryRun: false, buildid: null, manifest: null, branch: null, date: null };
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
  else if (a === '--buildid') opts.buildid = value();
  else if (a === '--manifest') opts.manifest = value();
  else if (a === '--branch') opts.branch = value();
  else if (a === '--date') opts.date = value();
  else usage(`unknown argument ${a}`);
}
if (!opts.to) usage('--to <custody root> is required: the folder the build folders go in');
for (const [flag, v] of [['--buildid', opts.buildid], ['--manifest', opts.manifest]]) {
  if (v != null && !/^\d{1,20}$/.test(v)) usage(`${flag} is digits, got ${v}`);
}
if (opts.date != null && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) usage(`--date is YYYY-MM-DD, got ${opts.date}`);
if (opts.branch != null && !/^[\w.-]+$/.test(opts.branch)) usage(`--branch is a Steam branch name, got ${opts.branch}`);

const game = findGame(opts.game ? ['--game', opts.game] : []);
if (!game) refuse('no Farever install found - name it with --game <dir> or FAREVER_DIR', 2);
if (!isGameDir(game)) refuse(`${game} is not a Farever install (no hlboot.dat and Farever.exe in it)`);
const root = resolve(opts.to);

// --- where the copy may go -------------------------------------------------------
// A --to that is a file, or lies under one, can hold no folder; nor can one
// that is, or lies under, a link (a junction) to what is not there - a folder
// since removed, a disk unplugged - nor one on a drive that is not there. It
// is walked up to the first part of it that is there, a link counted whether
// its target is there or not: making the folder through such a link would
// stop on node's own error, or make its removed target again.
const linkOf = (at) => {
  try {
    return lstatSync(at);
  } catch {
    return null;
  }
};
for (let at = root; ; at = dirname(at)) {
  const st = linkOf(at);
  if (st?.isSymbolicLink() && !existsSync(at)) {
    let target = '?';
    try {
      target = readlinkSync(at);
    } catch { /* said as ? */ }
    refuse(`${at === root ? `--to ${root} is` : `--to ${root} lies under ${at},`} a link to ${target}, which is not there`, 2);
  }
  if (st) {
    if (!statSync(at).isDirectory()) refuse(at === root ? `--to ${root} is a file, not a folder` : `--to ${root} lies under ${at}, a file, not a folder`, 2);
    break;
  }
  if (dirname(at) === at) refuse(`--to ${root} is on ${at}, which is not there`, 2);
}
if (isInside(root, game)) refuse(`--to ${root} is inside the install ${game} - the copy would land in what it copies`);
for (const steamapps of steamappsAbove(game)) {
  if (isInside(root, steamapps)) refuse(`--to ${root} is inside the Steam library's ${steamapps} - Steam manages that folder`);
}
const tree = gitWorkTreeOf(root);
if (tree) refuse(`--to ${root} is inside the git work tree ${tree} - the game's files are Shiro Games', never committed; keep custody outside any repository`);

// --- which build -----------------------------------------------------------------
const state = steamState(game, { steamRoot: opts.steam });
if (state.files.steamRoot && isInside(root, state.files.steamRoot)) {
  refuse(`--to ${root} is inside Steam's own folder ${state.files.steamRoot} - Steam manages that folder`);
}
if (state.files.library && isInside(root, join(state.files.library, 'steamapps'))) {
  refuse(`--to ${root} is inside the Steam library's ${join(state.files.library, 'steamapps')} - Steam manages that folder`);
}
const inst = state.installed;
if (inst?.updatePending) refuse(`Steam is not done with ${game}: ${inst.pendingWhy.join('; ')}. Let the update finish, then copy.`);
const pick = (flag, given, fromSteam, what) => {
  if (given != null && fromSteam != null && given !== fromSteam) refuse(`${flag} ${given} contradicts Steam, which says the ${what} is ${fromSteam}`);
  return given ?? fromSteam ?? null;
};
const buildid = pick('--buildid', opts.buildid, inst?.buildid ?? null, 'installed build');
const manifest = pick('--manifest', opts.manifest, inst?.manifest ?? null, 'depot manifest');
const branch = pick('--branch', opts.branch, inst?.branch ?? null, 'branch');
if (!buildid || !manifest) {
  refuse(`the ${!buildid ? 'build' : 'depot manifest'} of ${game} cannot be told - ${state.missing.join('; ') || state.why}. `
    + 'A folder with no app manifest (a download_depot folder) is named with --buildid <n> --manifest <m>.');
}

// The day the build came: this machine's first install of it, as Steam's log
// says; else when appinfo.vdf says a branch got it; else the manifest's time.
function buildDate() {
  if (opts.date) return { date: opts.date, from: '--date' };
  const first = state.installs.find((e) => e.buildid === buildid);
  if (first) return { date: first.at.slice(0, 10), from: `Steam's content log: installed ${first.at}` };
  // Said with the date that stands in for it: the day this machine installed
  // the build is what the folder's name means, and the log that knows it
  // could not be read.
  const unread = state.missing.filter((m) => /content log/.test(m));
  const instead = unread.length ? ` - not the day it was installed: missing ${unread.join('; ')}` : '';
  for (const [name, b] of Object.entries(state.branches ?? {})) {
    const when = b.buildid === buildid ? (b.timebuildupdated ?? b.timeupdated) : null;
    if (when) return { date: localDate(Date.parse(when)), from: `appinfo.vdf: the ${name} branch got this build at ${when}${instead}` };
  }
  if (inst?.buildid === buildid && inst.lastUpdated) {
    return { date: localDate(Date.parse(inst.lastUpdated)), from: `the app manifest's LastUpdated, ${inst.lastUpdated}${instead}` };
  }
  return null;
}
const dated = buildDate();
if (!dated) refuse(`no record says when build ${buildid} came - name the day with --date YYYY-MM-DD`);

const name = `${buildid}_${dated.date}_manifest-${manifest}`;
const target = join(root, name);
// Where the copy is made. It takes the build's name only when it is whole.
const PARTIAL = '.partial';
const partial = `${target}${PARTIAL}`;
if (existsSync(root)) {
  const names = readdirSync(root);
  const thisBuild = (n) => n.startsWith(`${buildid}_`) && n.endsWith(`_manifest-${manifest}`);
  const held = names.filter((n) => n !== name && thisBuild(n));
  const refused = existsSync(target) || held.length > 0;
  // A copy left as .partial that may hold its build whole - its rename
  // refused, its run killed after its record was written, or kept from its
  // name by Steam moving during it, before Steam moved the install on - is
  // said by every run that reads --to, a dry run too, and one refused for
  // what --to holds: it may be the only one of a build Steam will not serve
  // again, and nothing else looks for it. So is one only src/cdb.mjs cannot
  // load, and one whose record cannot be told. A half copy, or one that failed
  // a check of its files, is not said, nor one of this build when the run is
  // refused for it below.
  for (const n of names) {
    const own = n.endsWith(PARTIAL) ? n.slice(0, -PARTIAL.length) : null;
    const [, build, , man] = own?.match(/^(\d+)_(\d{4}-\d{2}-\d{2})_manifest-(\d+)$/) ?? [];
    if (!build || (thisBuild(own) && !refused)) continue;
    const r = partialRecord(join(root, n), own);
    if (r.state === 'failed' || r.state === 'unfinished') continue;
    const named = names.filter((m) => m.startsWith(`${build}_`) && m.endsWith(`_manifest-${man}`)).map((m) => join(root, m));
    console.error(`custody: note: ${partialSaid(join(root, n), own, r, build, man, { named, note: true })}.`);
  }
  if (existsSync(target)) refuse(`${target} exists - custody never writes into or over a folder`);
  if (held.length) refuse(`build ${buildid} (manifest ${manifest}) is already held in ${held.map((n) => join(root, n)).join(', ')}`);
  const unfinished = names.filter((n) => n.endsWith(PARTIAL) && thisBuild(n.slice(0, -PARTIAL.length)));
  if (unfinished.length) {
    // Each said for what it holds: a whole, checked copy is not to be
    // removed, nor one changed after its checks before it is looked at -
    // either may be the only one of a build Steam will not serve again.
    const each = unfinished.map((n) => {
      const own = n.slice(0, -PARTIAL.length);
      return partialSaid(join(root, n), own, partialRecord(join(root, n), own), buildid, manifest, { here: true });
    });
    refuse(`${each.join('.\n  ')}.\n  custody never writes into or over a folder: this run did not start, and nothing was written`);
  }
}

// --- what is copied --------------------------------------------------------------
const { files, left, links } = walkFiles(game, notTheGames);
const total = files.reduce((a, f) => a + f.size, 0);
const pad = (n) => n.toLocaleString('en-US').padStart(15);

console.log(`custody: ${game}`);
console.log(`      -> ${target}`);
console.log(`  build ${buildid} from ${branch ?? 'an unknown branch'}, manifest ${manifest}, dated ${dated.date} (${dated.from})`);
console.log(`  steam: ${state.verdict} - ${state.why}`);
if (links.length) console.log(`  symbolic links, not followed or copied: ${links.join(', ')}`);

if (opts.dryRun) {
  console.log(`\nwould copy ${files.length} files, ${human(total)}:`);
  for (const f of files) console.log(`${pad(f.size)}  ${f.rel}`);
  console.log(`\nwould leave out ${left.length} entries, ${human(left.reduce((a, l) => a + l.size, 0))}:`);
  for (const l of left) console.log(`${pad(l.size)}  ${l.rel}  (${l.why})`);
  console.log('\ndry run: nothing was written.');
  process.exit(0);
}

const free = freeBytes(root);
if (free != null && free < total + 64 * 1024 * 1024) refuse(`the copy needs ${human(total)} and the volume holding ${root} has ${human(free)} free`);

// --- the copy ----------------------------------------------------------------------
// A copy that stops here - killed, or failed - is left as <name>.partial, a
// name nothing takes for a build kept whole; the next run names it and stops.
const unfinishedWhy = `it keeps the ${PARTIAL} name, so nothing takes it for build ${buildid} kept whole, and nothing was removed`;
mkdirSync(root, { recursive: true });
mkdirSync(partial);
console.log(`  copying into ${name}${PARTIAL} - it takes the build's name when every check has passed`);
const problems = [];
const list = [];
const started = Date.now();
for (const f of files) {
  const dst = join(partial, ...f.rel.split('/'));
  const t0 = Date.now();
  let r;
  try {
    mkdirSync(dirname(dst), { recursive: true });
    r = copyHashed(f.abs, dst);
  } catch (e) {
    refuse(`the copy stopped at ${f.rel}: ${e.message}. ${partial} holds what was copied before it, and no custody.json - ${unfinishedWhy}; `
      + 'move it aside before trying again');
  }
  list.push({ path: f.rel, size: r.size, sha256: r.sha256 });
  if (r.size !== f.size) problems.push(`${f.rel}: ${r.size} bytes copied of the ${f.size} it had when listed`);
  if (f.size >= 256 * 1024 * 1024) console.log(`  ${f.rel}  ${human(f.size)}  ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}
console.log(`  copied ${list.length} files, ${human(total)}, in ${((Date.now() - started) / 1000).toFixed(1)} s`);

// --- the checks ----------------------------------------------------------------------
for (const [i, f] of files.entries()) {
  let st = null;
  try {
    st = statSync(f.abs);
  } catch (e) {
    problems.push(`${f.rel}: gone from the source during the copy (${e.code ?? e.message})`);
  }
  if (st && (st.size !== f.size || st.mtimeMs !== f.mtimeMs)) problems.push(`${f.rel}: changed in the source during the copy`);
  let again = null;
  try {
    again = hashFile(join(partial, ...f.rel.split('/')));
  } catch (e) {
    problems.push(`${f.rel}: the copy cannot be read back (${e.code ?? e.message})`);
    continue;
  }
  if (again !== list[i].sha256) problems.push(`${f.rel}: the copy reads back as ${again.slice(0, 12)}, not the ${list[i].sha256.slice(0, 12)} written`);
}
console.log(`  read back ${list.length} files${problems.length ? '' : ': every hash matches'}`);

const sha256 = {};
for (const e of list) {
  if (['hlboot.dat', 'farever.exe', 'libhl.dll'].includes(e.path.toLowerCase()) || /\.pak$/i.test(e.path)) sha256[e.path] = e.sha256;
}
for (const need of ['hlboot.dat', 'Farever.exe', 'libhl.dll']) {
  if (!Object.keys(sha256).some((k) => k.toLowerCase() === need.toLowerCase())) problems.push(`${need} is not in the copy`);
}
if (!Object.keys(sha256).some((k) => /\.pak$/i.test(k))) problems.push('no .pak is in the copy');
if (!isGameDir(partial)) problems.push(`${partial} is not a game folder FAREVER_DIR can point at (isGameDir: no hlboot.dat and Farever.exe)`);
let cdbSha = null;
let bootSha = null;
try {
  const meta = loadCdb({ game: partial, quiet: true }).meta;
  cdbSha = meta.cdbSha;
  bootSha = meta.bootSha;
} catch (e) {
  problems.push(`${CDB_UNLOADED}: ${String(e?.message ?? e).split('\n')[0]}`);
}
const after = steamState(game, { steamRoot: opts.steam });
if (inst && (after.installed?.buildid !== inst.buildid || after.installed?.manifest !== inst.manifest || after.installed?.updatePending)) {
  problems.push(`${STEAM_MOVED}: build ${after.installed?.buildid ?? '?'}, manifest ${after.installed?.manifest ?? '?'}`
    + (after.installed?.updatePending ? `, ${after.installed.pendingWhy.join('; ')}` : ''));
}

const record = {
  tool: 'tools/custody.mjs',
  made: new Date().toISOString(),
  source: game,
  buildid, branch, manifest, depot: state.depot,
  branchDescription: (branch && state.branches?.[branch]?.description) ?? null,
  date: dated.date, dateFrom: dated.from,
  steam: { verdict: state.verdict, why: state.why, live: state.live?.buildid ?? null, appinfoUpdated: state.appinfoUpdated },
  sha256, cdbSha, bootSha,
  files: list.length, bytes: total,
  leftOut: left.map((l) => l.rel),
  problems,
  list,
};
try {
  writeFileSync(join(partial, 'custody.json'), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
} catch (e) {
  refuse(`custody.json could not be written in ${partial}: ${e.message} - ${unfinishedWhy}`);
}

if (problems.length) {
  console.error(`\ncustody: ${partial} was written, and ${problems.length} check(s) failed - ${unfinishedWhy}:`);
  for (const p of problems) console.error(`  - ${p}`);
  if (problems.every(steamMoved)) {
    console.error(`  It failed no other check: each file was read back against its hash and was unchanged in the install while it was copied, `
      + `so it holds build ${buildid} as Steam had installed it. It needs only its name: rename it ${name} by hand. Once Steam is done, each custody run that reads --to says so too.`);
  } else if (problems.every((p) => steamMoved(p) || cdbUnloaded(p))) {
    console.error(`  It failed no check of its files: each file was read back against its hash and was unchanged in the install while it was copied, `
      + `so it holds build ${buildid} as Steam had installed it, perhaps in a shape the bench does not read yet. Keep it, and never delete it: it keeps the `
      + `${PARTIAL} name only because FAREVER_DIR on it fails until the bench reads build ${buildid}. `
      + `${problems.some(steamMoved) ? 'Once Steam is done, each' : 'Each'} custody run that reads --to says so too.`);
  }
  process.exit(1);
}

// Whole, checked and recorded: the copy takes the build's name.
const renamed = renameFolder(partial, target);
if (renamed !== true) {
  refuse(`${partial} is whole and passed every check, but could not take the name ${name}: ${renamed} - ${unfinishedWhy}. `
    + 'Its custody.json says what it is; give it that name by hand once nothing stands in the way');
}
console.log(`\ncustody: ${target} holds build ${buildid} - cdb ${cdbSha.slice(0, 12)}, boot ${bootSha?.slice(0, 12) ?? 'none'}.`);
console.log(`  FAREVER_DIR=${target} runs the bench on it; custody.json says what it is.`);
