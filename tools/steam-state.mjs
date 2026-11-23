#!/usr/bin/env node
// ---------------------------------------------------------------------------
// steam-state.mjs - which build the install is, from which branch, and
// whether it is the live update or a test-branch preview.
//
//   node tools/steam-state.mjs [--game <dir>] [--steam <steam folder>] [--json]
//                              [--require <verdict>[,<verdict>...]]
//
// Reads Steam's own files, offline and read-only (src/lib/steam.mjs): the
// install's app manifest, appcache/appinfo.vdf and logs/content_log.txt.
// Prints the installed build, branch and manifest, the live (public) build
// and every other branch Steam lists, when appinfo.vdf was last refreshed,
// and the verdict:
//
//   live         the public branch, at the build Steam lists as live, and
//                Steam done with the install
//   live-behind  the public branch, and Steam lists a newer live build
//   preview      a test branch - never accept or release on it as live
//   unknown      something is missing, or Steam is still at work on the
//                install; the output says what
//
// --require exits 1 unless the verdict is one of those named (so a script
// can stop on anything but `live`). --json prints the whole state. --steam
// names Steam's folder where the registry and the install's library do not.
// Exit 2 on a wrong argument - a --game, or a FAREVER_DIR, that names no
// install among them - or when no install is found: never 1, which says a
// verdict was read and was not the one required.
// ---------------------------------------------------------------------------

import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { findGame, isGameDir } from '../src/lib/game.mjs';
import { steamState, VERDICTS } from '../src/lib/steam.mjs';

const USAGE = 'usage: node tools/steam-state.mjs [--game <dir>] [--steam <steam folder>] [--json] [--require live|live-behind|preview|unknown[,...]]';

function fail(msg) {
  console.error(`steam-state: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

const argv = process.argv.slice(2);
const opts = { game: null, steam: null, json: false, require: null };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const value = () => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
    i++;
    return v;
  };
  if (a === '--help' || a === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (a === '--game') opts.game = value();
  else if (a === '--steam') opts.steam = value();
  else if (a === '--json') opts.json = true;
  else if (a === '--require') {
    opts.require = value().split(',').map((v) => v.trim()).filter(Boolean);
    const wrong = opts.require.filter((v) => !VERDICTS.includes(v));
    if (wrong.length || !opts.require.length) fail(`--require takes ${VERDICTS.join(', ')}, got ${wrong.join(', ') || 'nothing'}`);
  } else fail(`unknown argument ${a}`);
}

// The folder named is held to isGameDir here, before findGame, which stops on
// one that is no install with exit 1 - the code --require gives a verdict.
// A file in the folder names the folder, as findGame takes it.
const named = opts.game ? ['--game', opts.game] : process.env.FAREVER_DIR ? ['FAREVER_DIR', process.env.FAREVER_DIR] : null;
if (named) {
  let dir = resolve(named[1]);
  try {
    if (statSync(dir).isFile()) dir = dirname(dir);
  } catch {
    // Not there: isGameDir says so.
  }
  if (!isGameDir(dir)) fail(`${named[0]} names ${dir}, which is not a Farever install - no hlboot.dat and Farever.exe in it`);
}

const game = findGame(opts.game ? ['--game', opts.game] : []);
if (!game) fail('no Farever install found - name it with --game <dir> or FAREVER_DIR');
const s = steamState(game, { steamRoot: opts.steam });

if (opts.json) {
  console.log(JSON.stringify(s, null, 2));
} else {
  const i = s.installed;
  const lines = [`Farever (app ${s.appid}, depot ${s.depot}) at ${s.game}`];
  lines.push(i
    ? `  installed  build ${i.buildid} from ${i.branch}, manifest ${i.manifest ?? 'unknown'}`
      + (i.installedAt ? `, installed ${i.installedAt}` : '')
      + (i.selectedBranch !== i.branch ? ` (${i.selectedBranch} selected)` : '')
    : '  installed  unknown');
  if (i?.updatePending) lines.push(`  pending    ${i.pendingWhy.join('; ')}`);
  lines.push(s.live?.buildid ? `  live       build ${s.live.buildid} (public${s.live.timebuildupdated ? `, since ${s.live.timebuildupdated}` : ''})` : '  live       unknown');
  for (const [name, b] of Object.entries(s.branches ?? {})) {
    if (name === 'public') continue;
    lines.push(`  branch     ${name}: build ${b.buildid ?? '?'}${b.description ? ` "${b.description}"` : ''}${b.timebuildupdated ? `, since ${b.timebuildupdated}` : ''}`);
  }
  lines.push(`  appinfo    ${s.appinfoUpdated ? `refreshed ${s.appinfoUpdated} (${s.appinfoFormat})` : 'not read'}`);
  for (const m of s.missing) lines.push(`  missing    ${m}`);
  lines.push(`  verdict    ${s.verdict} - ${s.why}`);
  console.log(lines.join('\n'));
}

if (opts.require && !opts.require.includes(s.verdict)) {
  console.error(`steam-state: the verdict is ${s.verdict}, not ${opts.require.join(' or ')} - ${s.why}`);
  process.exit(1);
}
