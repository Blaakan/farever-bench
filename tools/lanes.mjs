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
//         which `bench update` diffs against; copied when the source has it)
//         and .cache/game-path.txt (the install, written from the source's
//         own answer: --game, else FAREVER_DIR, else the source's
//         .cache/game-path.txt, else the same search every tool makes). The
//         clone holds the source's last commit: uncommitted changes in the
//         source are counted and said, not carried. Refuses a <dir> that
//         exists and is not empty.
//
// markers every file git tracks in <dir> that holds a conflict marker line -
//         a line starting "<<<<<<< ", "||||||| " (diff3's base) or ">>>>>>> ",
//         or a line that is exactly "=======" - printed as path:line. Binary
//         files (a NUL byte) are passed over. Exit 1 when any is found, 0
//         when none, 2 when <dir> is not a git work tree. A Markdown heading
//         underlined with exactly seven '=' reads as a marker too: rewrite
//         the underline.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { copyFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findGame, isGameDir } from '../src/lib/game.mjs';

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

  const head = git(repo, ['rev-parse', 'HEAD']);
  if (head.status !== 0) refuse(`git cannot read ${repo}: ${String(head.stderr).trim()}`);
  const dirty = git(repo, ['status', '--porcelain']).stdout.split('\n').filter(Boolean).length;
  const r = spawnSync('git', ['clone', '--no-hardlinks', repo, dir], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) refuse(`git clone failed:\n${String(r.stderr).trim()}`);
  console.log(`lanes: cloned ${repo} at ${head.stdout.trim().slice(0, 12)} into ${dir} (objects copied, no hard links)`);
  if (dirty) console.log(`  the source has ${dirty} uncommitted path(s): the clone holds its last commit, not those`);

  mkdirSync(join(dir, '.cache'), { recursive: true });
  const rows = join(repo, '.cache', 'accepted-rows.json.gz');
  if (existsSync(rows)) {
    copyFileSync(rows, join(dir, '.cache', 'accepted-rows.json.gz'), constants.COPYFILE_EXCL);
    console.log('  copied .cache/accepted-rows.json.gz (the accepted build\'s rows bench update diffs against)');
  } else {
    console.log('  the source has no .cache/accepted-rows.json.gz - bench update --accept has not run there, and the clone has none either');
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
  const ls = git(dir, ['ls-files', '-z']);
  if (ls.status !== 0) refuse(`${dir} is not a git work tree: ${String(ls.stderr).trim()}`, 2);
  const MARK = /^(?:<{7} |\|{7} |>{7} |={7}$)/;
  const found = [];
  const files = new Set();
  let read = 0;
  for (const rel of ls.stdout.split('\0').filter(Boolean)) {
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
    console.error(`lanes: ${found.length} conflict marker line(s) in ${files.size} tracked file(s) of ${dir}`);
    process.exit(1);
  }
  console.log(`lanes: no conflict marker in the ${read} tracked text files of ${dir}`);
  process.exit(0);
}

usage(`unknown command ${cmd}`);
