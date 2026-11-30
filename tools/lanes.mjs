#!/usr/bin/env node
// ---------------------------------------------------------------------------
// lanes.mjs - working copies of the repository for parallel work, and the
// check that a merged copy holds no conflict marker.
//
//   node tools/lanes.mjs clone <repo> <dir> [--game <install>]
//   node tools/lanes.mjs markers <dir>
//
// clone   `git clone --no-hardlinks <repo> <dir>` - a full copy of the
//         objects, because hard links fail across drives - plus the two
//         machine-local files a copy needs to run the bench, which git does
//         not carry: .cache/accepted-rows.json.gz (the accepted build's rows,
//         which `bench update` diffs against; copied when the source has it,
//         with .cache/accepted-rows/, the rows of the builds accepted before)
//         and .cache/game-path.txt (the install, written from the source's
//         own answer: --game, else FAREVER_DIR, else the source's
//         .cache/game-path.txt, else the same search every tool makes). The
//         source's own user.name and user.email (its local git config, which
//         a clone does not carry either) are set in the clone's, so the lane
//         commits under the identity the repository commits under and not
//         this machine's global one - a private address, where a public
//         repository's own may be a no-reply one. When the source sets none,
//         a line says the lane's commits will carry the machine's global
//         identity; no address is printed. The
//         clone holds the source's last commit: uncommitted changes in the
//         source are counted and said, not carried - asked without the
//         index lock, so the source's .git is never written. Refuses a <dir>
//         that exists and is not empty, one inside a git work tree that does
//         not ignore it (git add -A there would take the lane in as an
//         embedded repository), and one inside a game install or a
//         steamapps folder.
//
// markers every file in <dir> git tracks, or would take in (new and not
//         ignored: what a merge wrote before `git add`), that holds a
//         conflict marker line - a line starting "<<<<<<< ", "||||||| "
//         (diff3's base) or ">>>>>>> ", or a line that is exactly "=======" -
//         printed as path:line, once each, however many stages an unmerged
//         path has in the index. Binary files (a NUL byte) are passed over.
//         Exit 1 when any is found, 0 when none, 2 when <dir> is not a git
//         work tree. A Markdown heading underlined with exactly seven '='
//         reads as a marker too: rewrite the underline.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { copyFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { findGame, isGameDir } from '../src/lib/game.mjs';
import { gitIgnoresFolder, gitWorkTreeOf, realOf, steamappsAbove } from './lib/files.mjs';

const USAGE = [
  'usage: node tools/lanes.mjs clone <repo> <dir> [--game <install>]',
  '       node tools/lanes.mjs markers <dir>',
].join('\n');

function usage(msg) {
  console.error(`lanes: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}
function refuse(msg, code = 1) {
  console.error(`lanes: ${msg}`);
  process.exit(code);
}
function git(cwd, args, opts = {}) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, ...opts });
}

const argv = process.argv.slice(2);
if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
  console.log(USAGE);
  process.exit(argv.length ? 0 : 2);
}
const [cmd, ...rest] = argv;

// --- clone -----------------------------------------------------------------------------
if (cmd === 'clone') {
  const pos = [];
  let gameArg = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--game') {
      gameArg = rest[i + 1];
      if (!gameArg || gameArg.startsWith('--')) usage('--game needs a value');
      i++;
    } else if (rest[i].startsWith('--')) usage(`unknown argument ${rest[i]}`);
    else pos.push(rest[i]);
  }
  if (pos.length !== 2) usage('clone takes <repo> <dir>');
  const repo = resolve(pos[0]);
  const dir = resolve(pos[1]);
  if (!existsSync(join(repo, '.git'))) refuse(`${repo} is not a git work tree (no .git in it) - clone takes the repository's folder`);
  if (existsSync(dir) && readdirSync(dir).length) refuse(`${dir} exists and is not empty - a lane is cloned into a new folder`);
  const tree = gitWorkTreeOf(dir);
  if (tree && !gitIgnoresFolder(tree, dir)) {
    refuse(`${dir} is inside the git work tree ${tree}, which does not ignore it - git add -A there would take the lane in as an embedded repository; `
      + 'clone it outside, or into a folder that tree ignores');
  }
  for (let at = realOf(dir); ; at = dirname(at)) {
    if (isGameDir(at)) refuse(`${dir} is inside the game install ${at} - nothing is written in the game folder`);
    if (dirname(at) === at) break;
  }
  const steamapps = steamappsAbove(dir);
  if (steamapps.length) refuse(`${dir} is inside ${steamapps[0]} - Steam manages that folder`);

  const head = git(repo, ['rev-parse', 'HEAD']);
  if (head.status !== 0) refuse(`git cannot read ${repo}: ${String(head.stderr).trim()}`);
  // --no-optional-locks: status refreshes the index and writes it back when
  // it can take the lock; the source may be a tree nothing may write in.
  const dirty = git(repo, ['--no-optional-locks', 'status', '--porcelain']).stdout.split('\n').filter(Boolean).length;
  const r = spawnSync('git', ['clone', '--no-hardlinks', repo, dir], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) refuse(`git clone failed:\n${String(r.stderr).trim()}`);
  console.log(`lanes: cloned ${repo} at ${head.stdout.trim().slice(0, 12)} into ${dir} (objects copied, no hard links)`);
  if (dirty) console.log(`  the source has ${dirty} uncommitted path(s): the clone holds its last commit, not those`);

  // The identity the source commits under lives in its local config, which
  // git clone does not carry: without it the lane's commits take this
  // machine's global user.name and user.email. Read and set by key, never
  // printed.
  const KEYS = ['user.name', 'user.email'];
  const own = KEYS.map((key) => [key, git(repo, ['config', '--local', '--get', key])]).filter(([, r]) => r.status === 0 && r.stdout.trim());
  for (const [key, r] of own) {
    const set = git(dir, ['config', '--local', key, r.stdout.trim()]);
    if (set.status !== 0) refuse(`git config ${key} in the clone failed: ${String(set.stderr).trim()}`);
  }
  const none = KEYS.filter((key) => !own.some(([k]) => k === key));
  if (!none.length) console.log("  set the source's own user.name and user.email (its local git config) in the clone's: the lane commits as the source does");
  else {
    console.log(`  the source's own git config sets no ${none.join(' or ')}: the lane's commits will carry this machine's global `
      + `${none.length === KEYS.length ? 'identity' : none[0]} unless the lane sets one`);
  }

  mkdirSync(join(dir, '.cache'), { recursive: true });
  const rows = join(repo, '.cache', 'accepted-rows.json.gz');
  if (existsSync(rows)) {
    copyFileSync(rows, join(dir, '.cache', 'accepted-rows.json.gz'), constants.COPYFILE_EXCL);
    console.log('  copied .cache/accepted-rows.json.gz (the accepted build\'s rows bench update diffs against)');
  } else {
    console.log('  the source has no .cache/accepted-rows.json.gz - bench update --accept has not run there, and the clone has none either');
  }
  // ...and the rows of the builds accepted before it, which an --accept keeps
  // by their cdbSha instead of overwriting them (drift.mjs acceptedRowsArchive).
  const older = join(repo, '.cache', 'accepted-rows');
  if (existsSync(older)) {
    const files = readdirSync(older).filter((f) => f.endsWith('.json.gz'));
    mkdirSync(join(dir, '.cache', 'accepted-rows'), { recursive: true });
    for (const f of files) copyFileSync(join(older, f), join(dir, '.cache', 'accepted-rows', f), constants.COPYFILE_EXCL);
    if (files.length) console.log(`  copied .cache/accepted-rows/ (the rows of ${files.length} build${files.length === 1 ? '' : 's'} accepted before)`);
  }

  // The source's own answer to "where is the game".
  let game = null;
  let from = null;
  if (gameArg) {
    game = resolve(gameArg);
    from = '--game';
    if (!isGameDir(game)) refuse(`--game ${game} is not a Farever install (no hlboot.dat and Farever.exe in it)`);
  } else if (process.env.FAREVER_DIR && isGameDir(resolve(process.env.FAREVER_DIR))) {
    game = resolve(process.env.FAREVER_DIR);
    from = 'FAREVER_DIR';
  } else {
    let cached = null;
    try {
      cached = readFileSync(join(repo, '.cache', 'game-path.txt'), 'utf8').trim();
    } catch {
      cached = null;
    }
    if (cached && isGameDir(cached)) {
      game = cached;
      from = "the source's .cache/game-path.txt";
    } else {
      game = findGame([]);
      from = 'the search every tool makes';
    }
  }
  if (game) {
    writeFileSync(join(dir, '.cache', 'game-path.txt'), `${game}\n`, { flag: 'wx' });
    console.log(`  wrote .cache/game-path.txt: ${game} (from ${from})`);
  } else {
    console.log('  no Farever install found: .cache/game-path.txt not written - set FAREVER_DIR in the lane');
  }
  process.exit(0);
}

// --- markers -------------------------------------------------------------------------
if (cmd === 'markers') {
  if (rest.length !== 1 || rest[0].startsWith('--')) usage('markers takes <dir>');
  const dir = resolve(rest[0]);
  // What git tracks, and what it would take in that is new and not ignored.
  // An unmerged path is listed once per stage: each is read once.
  const ls = git(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (ls.status !== 0) refuse(`${dir} is not a git work tree: ${String(ls.stderr).trim()}`, 2);
  const MARK = /^(?:<{7} |\|{7} |>{7} |={7}$)/;
  const found = [];
  const files = new Set();
  let read = 0;
  for (const rel of [...new Set(ls.stdout.split('\0').filter(Boolean))]) {
    let buf;
    try {
      buf = readFileSync(join(dir, rel));
    } catch {
      continue;   // deleted in the work tree, or a submodule's folder
    }
    if (buf.includes(0)) continue;
    read++;
    buf.toString('utf8').split('\n').forEach((line, i) => {
      const l = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (!MARK.test(l)) return;
      found.push(`${rel}:${i + 1}: ${l.slice(0, 80)}`);
      files.add(rel);
    });
  }
  for (const f of found) console.log(f);
  if (found.length) {
    console.error(`lanes: ${found.length} conflict marker line(s) in ${files.size} file(s) of ${dir} (tracked, or new and not ignored)`);
    process.exit(1);
  }
  console.log(`lanes: no conflict marker in the ${read} text files of ${dir} (tracked, or new and not ignored)`);
  process.exit(0);
}

usage(`unknown command ${cmd}`);
