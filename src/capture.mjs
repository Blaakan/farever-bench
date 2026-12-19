// ---------------------------------------------------------------------------
// capture.mjs - read what the game actually did, out of an HLX bench-probe log.
//
// The probe writes one CSV row per observed event:
//
//   ts_ms,event,source,target,skill_id,amount,crit,stacks,max_stacks,extra
//
// Probe v7 (2026-08-23) enriches inflict rows with the TARGET's live facts in
// extra: tlvl (the level the target stands at - the unit row, the difficulty
// and the activity decide it between them, and the log is the only place all
// three are already resolved), thp (current health - every execute clause),
// tmax/tarm/tmarm/tdtm (MaxHealth, Armor, MagicArmor, DamageTakenModifier off
// the live attribute map - group shreds and taken-amps included; asked for,
// and never once written in the 20M rows of the pre-patch capture). And a
// snapshot event snap_buff: every active status on the hero (ore buffs, food,
// flasks - the consumables that were invisible). Rows older than v7 simply
// lack the keys; parseExtra is tolerant either way.
//
// Probe v10 (2026-10-08) opens every log, at every boot, with a `session`
// row: skill_id "bench-probe", amount the schema number, and in extra the
// probe version and two cheap facts about the hlboot.dat it booted from -
// `probe=v10;boot_bytes=<n>;boot_mtime_ms=<n>`. That row is what says which
// BUILD a stretch of the log was recorded on; v9 and older wrote none, so a
// log without one predates this probe. See captureEra below.
//
// Probe v15 and v16 (2026-11-29) run on any build of the game, each hook
// checked against the running game's own function at load, and their
// session row names the build outright: `boot_sha256`, `steam_build`,
// `branch`, `gated=0|1` (the boot the probe was built against or not), and
// the hooks the loader installed (`hooks=<installed>/<declared>`,
// `hooks_off`, `hooks_via=<role>:<Class.method#variant>|...`). parseSession
// reads them, and captureEra holds the hash to the loaded data's. What the
// rows carry differs by branch, not by probe:
//
//   * an `inflict` row on the public branch (Steam build 26297974) comes from
//     ent.Unit.rpcReceiveDamage__impl, whose DamageResult carries the skill:
//     skill_id names it - a status's own id for its tick - and extra adds
//     `step=<the step's index>;hits=<the hit's count>` and `kill=1`, and no
//     `attack=`. On the PTR the skill column is empty and the reader below
//     names it from the step, hit and proj_hit rows around it. A named row
//     never reaches that reader.
//   * `heal` and `step` rows come from the public branch's variants of the
//     same targets (`rpcDisplayHeal__impl#damageResult`,
//     `clientsPlayStep__impl#noStartPos`) with the PTR's columns.
//   * snap_gear adds `flags=<raw bits>` (Flawless bit 1, Prismatic bit 2),
//     `prismatic=1`, `infusion=` and `infusion_stat=`, each written when set;
//     a `snap_infusion` row per infusion worn gives the piece count and the
//     passive's rank; and v16 writes the gear carried in the bag (`bag`, then
//     `snap_bag` with snap_gear's fields and the bag position in `stacks`).
//     See snapshots().
//
// This file is the only authoritative thing the bench has. Everything else in
// src/ is a claim about how Farever computes damage; this is a record of what
// Farever computed. Where the two disagree, this wins.
//
// Four properties of the format are easy to get wrong, and three of them have
// already produced a wrong answer in this project:
//
//   * The head of the file is unattributed. `source` and `target` read "???"
//     until the client has resolved names - 2727 rows in the reference capture,
//     0.29% of the inflict stream. Every row after that is attributed. An
//     analysis that samples the first N lines concludes the whole capture is
//     anonymous, which is false.
//
//   * `applyDamage` never fires. The probe hooks it on both Unit and Hero, and
//     it logged zero rows in 4.5M. Damage is computed server-side and the
//     client's copy throws unless `simulatingServer || Config.server`. The
//     `inflict` stream - what the server told the client it did - is the only
//     damage channel there is.
//
//   * `amount` is NOT uniformly an integer, and that is a finding rather than a
//     nuisance. Direct hits arrive whole - Rogue_Sig_Finisher's whole
//     distribution is integral - while several status/tick streams arrive
//     fractional (AcidicSplatter p95 = 75.13, VirulentMagic mean 23.8 with
//     fractional tails). So the game rounds on some paths and not others, and a
//     model that applies one convention everywhere is wrong on half the stream.
//     Which paths round is an open question this reader is meant to answer;
//     `integrality()` below measures it per skill rather than assuming it.
//
//   * Targets carry an instance suffix: "Spirit_Z2W_Claws#9279". The archetype
//     is the part before the '#'. Sources do not - they are player handles.
//
// Zero dependencies, streaming, and it never loads the file into memory: the
// reference capture is 400 MB and streams end to end in about ten seconds.
// ---------------------------------------------------------------------------

import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isAbsolute, join } from 'node:path';
// The combat-log hook (see "combat logs" above streamCapture).
import { openSync, readSync, closeSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { readCombatLog, captureRows, MAX_LOG_BYTES, SUMMARY_ONLY, CombatLogError } from './combatlog.mjs';

export const COLUMNS = [
  'ts_ms', 'event', 'source', 'target', 'skill_id',
  'amount', 'crit', 'stacks', 'max_stacks', 'extra',
];

// The placeholder the probe writes before the client has resolved a name.
export const UNATTRIBUTED = '???';

// Split one line into the fixed ten columns. `extra` is the only field that may
// itself contain a comma, so anything past the tenth is rejoined into it rather
// than dropped. A row that arrives with too FEW fields is malformed and is
// counted, never guessed at - a shifted field would silently mis-attribute a
// hit, which is exactly the class of error this file exists to prevent.
export function splitRow(line) {
  const p = line.split(',');
  if (p.length < COLUMNS.length) return null;
  if (p.length > COLUMNS.length) {
    p[COLUMNS.length - 1] = p.slice(COLUMNS.length - 1).join(',');
    p.length = COLUMNS.length;
  }
  return p;
}

// `extra` is a ";"-separated bag of "k=v" - "affinity=Magic;hits=1". Absent and
// empty both read as an empty bag.
export function parseExtra(s) {
  const out = {};
  if (!s) return out;
  for (const part of s.split(';')) {
    if (!part) continue;
    const i = part.indexOf('=');
    if (i < 0) out[part] = true;
    else out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

// "Spirit_Z2W_Claws#9279" -> "Spirit_Z2W_Claws". Player sources have no suffix,
// so this is safe to apply to either column.
export function archetype(name) {
  if (!name) return name;
  const i = name.indexOf('#');
  return i < 0 ? name : name.slice(0, i);
}

function num(s) {
  if (s === '' || s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// A level -> rows tally of logged `tlvl`, as a caller reads it: the level most
// rows stood at, how many of the matched rows said so, and the whole spread.
// `mode` is null when no matched row carried a level (a pre-v7 window, or a
// filter that matched nothing) - absence is not level 0.
function loggedLevels(tally, matched) {
  const levels = [...tally].map(([level, rows]) => ({ level, rows }))
    .sort((x, y) => y.rows - x.rows || x.level - y.level);
  const logged = levels.reduce((n, l) => n + l.rows, 0);
  return { mode: levels.length ? levels[0].level : null, modeRows: levels[0]?.rows ?? 0, logged, matched, levels };
}

// --- which file ------------------------------------------------------------
// The probe appends to ONE file, <game>/hlx/logs/bench-probe.csv, across
// builds, and opens every boot with a session row naming the hlboot.dat it
// ran on. A log is only evidence about the build it was recorded on, so the
// readers split it by those rows (captureEra below). A person may move an old
// log aside - the pre-patch capture is
// bench-probe.2026-08-02_2026-08-29.build-2026-07-29.csv - and nothing has to:
// then the default path does not exist until the probe's next boot, and right
// after it the file is a header and a session row. Neither is an error; both
// have to be said.
export const CAPTURE_LOG = 'bench-probe.csv';

export function captureLogDir(gameDir) {
  return join(gameDir, 'hlx', 'logs');
}

// Every damage log in the install's log folder, newest first. The bake log
// (bench-probe-bakes*.csv) has other columns and is not one of them.
export function listCaptures(gameDir) {
  const dir = captureLogDir(gameDir);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!/^bench-probe.*\.csv$/i.test(name) || /^bench-probe-bakes/i.test(name)) continue;
    try {
      const st = statSync(join(dir, name));
      if (st.isFile()) out.push({ name, path: join(dir, name), bytes: st.size, mtimeMs: st.mtimeMs });
    } catch { /* vanished between the listing and the stat */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// The capture a command should read: the one it was told, else the live log.
// A bare file name is looked up in the log folder too, so a log moved aside
// can be named without its path. Never falls back to another file on its own:
// an older log is another build's, and reading it has to be a decision.
export function resolveCapture(gameDir, named = null) {
  const dir = captureLogDir(gameDir);
  let path = join(dir, CAPTURE_LOG);
  if (named) {
    path = named;
    if (!existsSync(path) && !isAbsolute(named) && existsSync(join(dir, named))) path = join(dir, named);
  }
  return {
    path,
    exists: existsSync(path),
    defaulted: !named,
    others: listCaptures(gameDir).filter((c) => c.path !== path),
  };
}

// The sentences for a capture that is not there, or holds nothing a command
// can use - one wording for every reader (`bench verify`, bin/capture.mjs).
// `flag` is how that command names a file.
export function describeOtherCaptures(resolved, flag = '--capture') {
  if (!resolved.others.length) return 'No other bench-probe log is in that folder.';
  return 'Other logs in that folder (each one another stretch of play, and an older one another build):\n'
    + resolved.others.map((c) => `  ${c.name}   ${(c.bytes / 1e6).toFixed(1)} MB, `
      + `last written ${new Date(c.mtimeMs).toISOString().slice(0, 10)}`).join('\n')
    + `\nName one with ${flag} <file>.`;
}
export function describeMissingCapture(resolved, flag = '--capture') {
  return `no capture at ${resolved.path}\n`
    + (resolved.defaulted
      ? 'The probe appends every boot to this one file, each opened by a session row that names the hlboot.dat it ran on - '
        + 'nothing has been recorded since it was started, or since a person last moved it aside.\n'
      : 'That file does not exist, here or in the install\'s hlx/logs folder.\n')
    + describeOtherCaptures(resolved, flag);
}

// --- which build -----------------------------------------------------------
// A `session` row, as probe v10 writes it at every boot (see the header).
export function parseSession(r) {
  const x = parseExtra(r.extra);
  const n = (v) => (typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    ts: r.ts,
    probe: typeof x.probe === 'string' ? x.probe : null,
    bootBytes: n(x.boot_bytes),
    bootMtimeMs: n(x.boot_mtime_ms),
    // The probe could not stat the file it booted from, and said so.
    bootUnreadable: x.boot === 'unreadable',
    // A combat log's synthetic session row (combatlog.mjs captureRows): the
    // build its header names, and whether the log records presses at all
    // (0 or 1). Only on the rows that carry them: a probe's session row
    // parses to the object it always did, so `--json` output is unchanged.
    ...(typeof x.build === 'string' && x.build !== '' ? { build: x.build } : {}),
    ...(x.presses !== undefined ? { presses: n(x.presses) } : {}),
    // Probe v15 on: the build by hash, Steam's build id and branch, and the
    // hooks (see the header). Again only on the rows that carry them.
    ...probeBuildOf(x),
  };
}

// The build and hooks a v15+ session row names. A sha256 that is not 64 hex
// digits and a build id that is not a number are not kept.
function probeBuildOf(x) {
  const out = {};
  if (typeof x.boot_sha256 === 'string' && /^[0-9a-f]{64}$/i.test(x.boot_sha256)) out.bootSha256 = x.boot_sha256.toLowerCase();
  if (typeof x.steam_build === 'string' && /^\d{1,12}$/.test(x.steam_build)) out.steamBuild = x.steam_build;
  if (typeof x.branch === 'string' && x.branch !== '') out.branch = x.branch;
  if (x.gated === '0' || x.gated === '1') out.gated = x.gated === '1';
  const hooks = typeof x.hooks === 'string' ? /^(\d+)\/(\d+)$/.exec(x.hooks) : null;
  if (hooks) out.hooks = { installed: Number(hooks[1]), declared: Number(hooks[2]) };
  // `<role>:<why>|...` and `<role>:<target>|...`, cut at each entry's first
  // colon: a target is `Class.method` or `Class.method#variant`.
  const pairs = (s) => (typeof s === 'string' ? s.split('|').filter(Boolean).map((e) => {
    const i = e.indexOf(':');
    return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)];
  }) : null);
  const off = pairs(x.hooks_off);
  if (off) out.hooksOff = off.map(([role, why]) => ({ role, why }));
  const via = pairs(x.hooks_via);
  if (via) out.hooksVia = Object.fromEntries(via);
  return out;
}

// A build as a session row names it, in words: "Steam build 26297974
// (public), hlboot.dat sha256 5133f32393ca". Null when the row names none.
export function describeSessionBuild(s) {
  if (!s?.bootSha256 && !s?.steamBuild) return null;
  const steam = s.steamBuild ? `Steam build ${s.steamBuild}${s.branch ? ` (${s.branch})` : ''}` : null;
  return [steam, s.bootSha256 ? `hlboot.dat sha256 ${s.bootSha256.slice(0, 12)}` : null].filter(Boolean).join(', ');
}

// The two facts a session row carries, off the installed bytecode.
export function bootFacts(gameDir) {
  try {
    const st = statSync(join(gameDir, 'hlboot.dat'));
    return { bytes: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

// Was this stretch of a capture recorded on the INSTALLED build?
//
//   sessionRows   every session row of the file (any reader's receipt has them)
//   from, to      the window's first and last event, in ms
//   boot          bootFacts() of the install, or null when it cannot be read
//   bootSha       the installed hlboot.dat's sha256 (engine.meta.bootSha), for
//                 a combat log's session row, which names a build by hash
//
// A window is spoken for by the session row that opened the boot it started in
// - the last one at or before `from` - and by every session row inside it. If
// those name the installed hlboot.dat (same size, same modification second: the
// probe's stat has no milliseconds), it is this build. If one names another
// file, it is not. And if there is no session row at all the log was written
// by probe v9 or older, which leaves only dates: a window that ended before the
// installed hlboot.dat was written was recorded before this boot was installed
// - another build, unless Steam merely re-verified the file - and one that did
// not is an old probe running on this boot, about which nothing can be said.
//
// A session row of probe v15 or later names its hlboot.dat by sha256, and the
// loaded data's own hash (`bootSha`) is then the whole answer: the same hash
// is this build, any other is another build, and the sentence names both -
// the capture's Steam build and branch as its row says them, and the loaded
// data's where the caller knows them (`bootBuild`: { steamBuild, branch }).
// The size-and-date rule below stays for the rows that name no hash, and for
// a caller with no hash of its own.
//
// `onThisBuild` is true, false, or null for "cannot tell"; `reason` is the
// sentence to print. Pure, so it can be tested without a game.
export function captureEra({ sessionRows = [], from = null, to = null, boot = null, bootSha = null, bootBuild = null } = {}) {
  const day = (ms) => (ms == null ? '?' : new Date(ms).toISOString().slice(0, 10));
  const sorted = [...sessionRows].filter((s) => s.ts != null).sort((a, b) => a.ts - b.ts);
  const opener = from == null ? null : sorted.filter((s) => s.ts <= from).pop() ?? null;
  const inside = sorted.filter((s) => (from == null || s.ts > from) && (to == null || s.ts <= to));
  const sessions = opener ? [opener, ...inside] : inside;
  const out = { sessions, from, to, boot, probe: sessions.length ? sessions[sessions.length - 1].probe : null };
  // --- a combat log's session row (combatlog.mjs) ---------------------------
  // A log some other tool wrote names its build by what its header carried -
  // the hlboot.dat sha256, a Steam build, a game version - and never by a
  // file on this machine, so the size-and-date rule below cannot speak for
  // it. The sha matching the installed one is this build; anything else is
  // "cannot tell", with both named. Never "another build": that answer would
  // price the training Dummy at the armour it had before the 2026-10 build
  // (verify.mjs TARGET_HISTORY) off nothing but a date.
  const named = sessions.filter((s) => s.build != null);
  if (named.length) {
    const want = typeof bootSha === 'string' && bootSha !== '' ? bootSha.toLowerCase() : null;
    if (want && named.every((s) => s.build.toLowerCase() === want)) {
      return { ...out, onThisBuild: true,
        reason: `recorded on this build (the ${out.probe ?? 'log'} header names the installed hlboot.dat, sha256 ${want.slice(0, 12)})` };
    }
    const said = [...new Set(named.map((s) => s.build))].join(', ');
    // A Wink timeline's header carries no build: what its session row names
    // is the game version of the summary beside it (combatlog.mjs buildOf),
    // and the sentence sends a reader to that file, not to the header.
    const whose = out.probe === 'wink-timeline'
      ? (said === 'unknown' ? 'the Wink timeline names no build, and no summary beside it names a game version'
        : `its Wink summary names the game version ${said}`)
      : `the ${out.probe ?? 'log'} header names its build as ${said === 'unknown' ? 'nothing (no bootSha256, steamBuild or gameVersion)' : said}`;
    return { ...out, onThisBuild: null,
      reason: `${whose}, `
        + `and the installed hlboot.dat is ${want ? `sha256 ${want.slice(0, 12)}` : 'not hashed here'} - a combat log's dates never place it on a build, `
        + 'so which build it describes cannot be told' };
  }
  // --- end of the combat-log branch -------------------------------------------
  // --- a probe's session row that names its hlboot.dat by hash (v15 on) -------
  const loaded = typeof bootSha === 'string' && /^[0-9a-f]{64}$/i.test(bootSha) ? bootSha.toLowerCase() : null;
  const hashed = sessions.filter((s) => typeof s.bootSha256 === 'string');
  if (loaded && hashed.length) {
    const theirs = bootBuild?.steamBuild
      ? `Steam build ${bootBuild.steamBuild}${bootBuild.branch ? ` (${bootBuild.branch})` : ''}, hlboot.dat sha256 ${loaded.slice(0, 12)}`
      : `hlboot.dat sha256 ${loaded.slice(0, 12)}`;
    const other = hashed.find((s) => s.bootSha256 !== loaded);
    if (other) {
      return { ...out, onThisBuild: false, captureBuild: describeSessionBuild(other),
        reason: `recorded on another build: its session row (${other.probe ?? 'probe ?'}, ${day(other.ts)}) names ${describeSessionBuild(other)}, `
          + `and the loaded data is ${theirs}` };
    }
    // Every row of the window names the loaded hash, and nothing of the
    // window lies before the first of them.
    if (hashed.length === sessions.length && (opener || from == null)) {
      const last = sessions[sessions.length - 1];
      return { ...out, onThisBuild: true, captureBuild: describeSessionBuild(last),
        reason: `recorded on this build (${last.probe ?? 'probe ?'} session row of ${day(last.ts)} names ${describeSessionBuild(last)}, the loaded data's)` };
    }
  }
  if (!boot) {
    return { ...out, onThisBuild: null, reason: 'the installed hlboot.dat could not be read, so the capture\'s build cannot be told' };
  }
  const same = (s) => s.bootBytes === boot.bytes && s.bootMtimeMs != null && Math.abs(s.bootMtimeMs - boot.mtimeMs) < 2000;
  // A window that starts in rows no session row opens and only later crosses
  // one is two builds' worth of rows whenever its head is older than the boot.
  if (!opener && sessions.length && from != null && from < boot.mtimeMs) {
    return { ...out, onThisBuild: false,
      reason: `it starts (${day(from)}) before its first session row, in rows written before this boot was installed `
        + `(${day(boot.mtimeMs)}) - the head of the window is another build's` };
  }
  if (sessions.length) {
    const other = sessions.find((s) => !s.bootUnreadable && !same(s));
    if (other) {
      return { ...out, onThisBuild: false,
        reason: `recorded on another build: its session row (${other.probe ?? 'probe ?'}, ${day(other.ts)}) names an hlboot.dat of `
          + `${other.bootBytes ?? '?'} bytes written ${day(other.bootMtimeMs)}, and the installed one is ${boot.bytes} bytes written ${day(boot.mtimeMs)}` };
    }
    if (sessions.some((s) => s.bootUnreadable)) {
      return { ...out, onThisBuild: null, reason: 'its session row says the probe could not read hlboot.dat, so the build cannot be told' };
    }
    return { ...out, onThisBuild: true,
      reason: `recorded on this build (${out.probe ?? 'probe ?'} session row of ${day(sessions[sessions.length - 1].ts)} names the installed hlboot.dat)` };
  }
  if (to != null && to < boot.mtimeMs) {
    return { ...out, onThisBuild: false,
      reason: `written before this boot was installed: no session row (probe v9 or older) and its last row is ${day(to)}, `
        + `the installed hlboot.dat ${day(boot.mtimeMs)}` };
  }
  return { ...out, onThisBuild: null,
    reason: 'no session row (probe v9 or older) on rows newer than the installed hlboot.dat - which build they describe cannot be told' };
}

// --- combat logs (src/combatlog.mjs) -----------------------------------------
// `--capture` takes a combat log as well as a probe CSV: a farever-combat-log
// or a Wink DPS Meter timeline, gzip or not (docs/COMBAT-LOG.md). Such a file
// is not streamed line by line - its rows have to be sorted, a use's target
// sits on a later row, and gzip has no lines at all - so it is read WHOLE by
// combatlog.mjs, turned into the rows below once, and replayed to `onRow`.
// What tells the two apart is the first bytes: gzip's magic, or a '{' as the
// first character that is not blank. A probe CSV opens with its column names
// and goes the old way, untouched.
//
// A command reads one capture several times (verify streams it six to eight
// times), so the parsed log is kept per path, size and modification time -
// and the sibling summary's, for a Wink timeline - and the rows are frozen:
// every reader gets the same objects, and none of them may change one.
const COMBAT_LOGS = new Map();   // path -> { key, log, rows }

function sniffCombatLog(path) {
  let fd = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return true;
    let i = n >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
    while (i < n && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++;
    return i < n && buf[i] === 0x7b;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// The Wink summary beside a timeline: `<id>.json.timeline` -> `<id>.json`,
// as every reader of a log takes it (`--capture`, `bench import`, `bench
// submit`). Null when the path is no timeline or nothing that is a FILE stands
// there - a folder of that name is not a summary. A file that cannot be read
// (past the reader's size guard, or the read fails) comes back with `why` and
// no `data`: it costs the log its summary, never the log.
//
//   { path, name, size, mtimeMs, data: Buffer | null, why: string | null }
//
// `read: false` stats it and reads nothing (data stays null): what a cache
// key needs.
export function winkCompanion(path, { read = true } = {}) {
  if (typeof path !== 'string' || !/\.timeline$/i.test(path)) return null;
  const p = path.replace(/\.timeline$/i, '');
  let st;
  try { st = statSync(p); } catch { return null; }
  if (!st.isFile()) return null;
  const out = { path: p, name: basename(p), size: st.size, mtimeMs: st.mtimeMs, data: null, why: null };
  if (st.size > MAX_LOG_BYTES) return { ...out, why: `it is larger than ${MAX_LOG_BYTES / 1024 / 1024} MB, which no Wink summary is` };
  if (!read) return out;
  try { return { ...out, data: readFileSync(p) }; } catch (e) { return { ...out, why: e.message }; }
}

// One combat log read from disk with the Wink summary beside it: what
// readCombatLog returns, with a summary that stood there and could not be
// read named among its problems. `data` is the file's bytes when the caller
// has them already; `name` what the sentences call it (its base name).
// Throws CombatLogError, as the reader does.
export function readCombatLogAt(path, { data = null, name = basename(path) } = {}) {
  const side = winkCompanion(path);
  const log = readCombatLog({
    name,
    data: data ?? readFileSync(path),
    mtimeMs: statSync(path).mtimeMs,
    companion: side?.data ? { name: side.name, data: side.data } : null,
  });
  if (side?.why) log.problems.push(`${side.name} is beside the timeline and could not be read (${side.why}), so it was not used`);
  return log;
}

// The rows of the header's initial[] - what stood when the recording opened -
// carry `initial=1`, so that openingState holds them as standing at an
// opening at or before them: an entry written without a time stands at the
// log's first row (combatlog.mjs), which is exactly where a window over the
// whole log, or one cut from its start, opens. They are told by their line:
// combatlog.mjs gives every row the line its event was read from, the
// header's to initial[], and no event of the file shares it. (A row already
// tagged by the reader is left as it is.)
function initialTagged(log, rows) {
  if (!log.initial.length) return rows;
  const head = new Set(captureRows({ ...log, events: [] }).filter((r) => r.event !== 'session').map((r) => r.line));
  return rows.map((r) => (r.event !== 'session' && head.has(r.line) && parseExtra(r.extra).initial === undefined
    ? { ...r, extra: r.extra ? `${r.extra};initial=1` : 'initial=1' } : r));
}
export const isInitialRow = (r) => r?.event === 'status_on' && parseExtra(r.extra).initial === '1';

// The parsed log and its rows for a capture path, or null when the file is a
// probe CSV. Throws CombatLogError - the reader's sentence when the file
// cannot be read, and the refusal of a summary on its own: its rows are
// per-skill totals over every target, and every reader here needs rows.
//
// `heroKinds`: the unit ids a player can be (the game's classes, from an
// engine), for a caller that has one at hand - a uid of such a kind is a
// player, named by its handle in the rows (combatlog.mjs captureRows), even
// where the log itself names no player of that class. Without them the
// kinds come from the log alone. The rows are read once per file and kept:
// a later caller with no engine at hand (streamCapture, and every reader
// under it) takes the rows the last caller that gave kinds read.
export function combatLogOf(path, { heroKinds = null } = {}) {
  if (!existsSync(path) || !sniffCombatLog(path)) return null;
  const st = statSync(path);
  const side = winkCompanion(path, { read: false });
  const key = `${st.size}\t${st.mtimeMs}\t${side ? `${side.path}\t${side.size}\t${side.mtimeMs}` : ''}`;
  const kinds = Array.isArray(heroKinds) && heroKinds.length ? [...new Set(heroKinds)].sort().join(',') : null;
  const hit = COMBAT_LOGS.get(path);
  if (hit && hit.key === key && (kinds === null || hit.kinds === kinds)) return hit;
  // Refused before it is read into memory: the reader's own guard is on
  // the text it would parse, and a gzip larger than that inflates past it.
  if (st.size > MAX_LOG_BYTES) {
    throw new CombatLogError(`capture: ${path} is larger than ${MAX_LOG_BYTES / 1024 / 1024} MB, which no one fight's combat log is`);
  }
  const log = readCombatLogAt(path);
  if (!log.perEvent) {
    const timeline = existsSync(`${path}.timeline`) ? `${path}.timeline` : null;
    throw new CombatLogError(`capture: ${path} is a Wink fight summary - ${SUMMARY_ONLY}`
      + (timeline ? `. Its timeline is ${timeline}: read that one` : ''));
  }
  const rows = initialTagged(log, captureRows(log, { heroKinds: kinds === null ? null : kinds.split(',') })).map((r) => Object.freeze(r));
  const entry = { key, kinds, log, rows };
  COMBAT_LOGS.set(path, entry);
  while (COMBAT_LOGS.size > 4) COMBAT_LOGS.delete(COMBAT_LOGS.keys().next().value);
  return entry;
}

function replayCombatLog(path, onRow) {
  const { log, rows } = combatLogOf(path);
  const sessionRows = [];
  for (const r of rows) {
    if (r.event === 'session') sessionRows.push(parseSession(r));
    onRow(r);
  }
  return { header: JSON.stringify(log.header), lines: log.lineCount, rows: rows.length, malformed: log.malformed, sessionRows };
}
// --- end of the combat-log hook ------------------------------------------------

// Stream every row, newest work first: `onRow` is called with a plain object
// per data line. Returns the counts that let a caller trust the read - a
// capture with malformed rows is a capture with a broken probe - and the
// file's session rows, which every reader passes on in its receipt.
// A hit the game sends names no skill on build 26954612: the client's
// DamageInfo.unserialize reads source, amount, affinity, blocker, critical,
// attack and log, and never the skill, so a probe's `inflict` row carries an
// empty skill_id there. What the game sends around the hit still names it.
// Since v12 the probe writes those signals, and this puts the skill back:
// - `attack=1` on the hit is a basic attack or a combo. It takes the `hit`
//   row that leads it (below), whose skill names it; without one, it is named
//   by the next skill of the source to end, within SWING_END_MS, that no
//   press started. Taking the row matters as much as the name: left unused,
//   a swing's row would name the next proc's hit on that target.
// - a `hit` row (v13: the client's BaseSkill.onHit) of the source on the
//   same target names the skill whose step landed it, a pressed skill's own
//   steps among them. The client plays its hit before the server's number
//   reaches it: on the first v13 session (2026-11-27) the number came 25 ms
//   after the hit row at the median, and nearly always within HIT_LEAD_MS.
//   So the oldest unused hit row from HIT_LEAD_MS before the number to
//   SAME_INSTANT_MS after it is the one.
// - a `proj_hit` row of the source on the same target, within
//   SAME_INSTANT_MS, comes just after its hit. It names the projectile's
//   skill.
// - a `step` row of the source on the same target, within SAME_INSTANT_MS,
//   comes just before its hit. It names the skill whose step dealt it: a
//   passive's damage step, a talent's.
// - otherwise, a hit while a pressed skill is casting (from its `press` to
//   its `skill_end`, plus CAST_TAIL_MS for what is in flight) is that skill's.
// Each signal names one hit: a hit, step or projectile row is used once.
// What none of them names (a status's tick, a summon's hit) stays empty -
// unless the caller handed `affinities` (below): then a number none of them
// names, while a status the source laid on that target stands and that
// status can deal the number's type, is that status's tick (`by: 'status'`;
// the latest laid where two stand).
//
// A SUMMON'S HIT, where the caller hands the marks its owner's build lays
// (`marks`, skills.mjs `sparkGolemOf`). The Spark Golem's hits reach the log
// as the Mage's own - source the owner, no skill, and no hit, proj_hit or
// step row of their own - but each runs its owner's proxy hooks on the
// server, and the statuses those lay on the target are written just before
// the hit's own row, on its target, at its millisecond or the one before
// (2026-11-27: Static Affliction refreshed ahead of every golem hit,
// Conductive Vulnerability and Symbiotic Charge ahead of every Spark Bolt;
// now and then the stamp ticks over between them). So the status rows
// between the previous hit and this one, within SAME_INSTANT_MS before it,
// are its own (`lead`), and:
// - a status only the summon's attack lays (`marks.skill`: a hook guarded by
//   `dmg.skillId == Skill.<attack>`) names that attack (`by: 'mark'`);
// - a status every hit of the summon lays (`marks.summon`: a hook guarded by
//   `dmg.instigator == golem`) makes it the summon's: a tick of one of the
//   summon's own statuses on that target where one is due on that status's
//   clock (`marks.dots`: from the status_on the summon laid, a tick every
//   `tick` seconds, within DOT_JITTER_MS - a refresh keeps the clock; by:
//   'tick'), else the one other skill the summon casts (`marks.rest`; by:
//   'summon'). The tick nearest its due time takes it, so a skill tick that
//   lands nearer a due tick than the tick itself can take the tick's name
//   (two at one millisecond are told apart by nothing in the row). On the
//   2026-11-27 rows a burn tick came 64 ms before to 2 ms after its due time
//   (p1-p99 of 711): the status_on row reaches the client a little after the
//   clock starts.
// These come first: a summon's hit is never a hit row's, and left to them
// it took one (by=hit) - on 2026-11-27 two thirds of the golem's hits were
// filed under the Mage's own skills.
// A build that lays none of those still names them, where the caller says
// whose numbers they are (`marks.owner`, `aggregate`'s source) and where
// each of the summon's casts lands from its own skill_end row (`marks.lands`:
// a bolt over its flight after the row, a beam's ticks before it):
// - a status laid as a summon's hit spends a mark (`marks.spent`: Magic Burn
//   Mark's Burn) proves the number after it the summon's - a tick of its
//   status on that status's clock, else the cast that lands there, else its
//   attack (`marks.attack`; by: 'summon');
// - a number nothing above names, and no status's tick, that lands where one
//   of the summon's casts lands is that cast's (by: 'summon'), ahead of any
//   cast window of the owner's;
// - and a status the summon laid ticks on the owner's clock: its status_on
//   row names the summon, its tick's number the owner.
// MEASURED on Emsay's 33 boss windows of 2026-12-03/04 (build 27121859),
// where none of her talents lays a summon mark: 2,332 numbers had no name and
// about 1,000 were filed under Dash, Spark Shield, Withstand and Blink (her
// golem's bolts and its Spark Burn ticks), and Blazing Beam - which always
// crits from rank 2 - read 56% crits. Named this way, 54 have no name, none
// is filed under a skill that deals nothing, and Blazing Beam reads 95%.
// THE NUMBER'S OWN DAMAGE TYPE, where the caller hands what each skill can
// deal (`affinities`: `of`, a Map from a skill to the roots its Damage
// effects carry, and `root`, the root of a logged affinity). Every signal
// above skips a skill that cannot deal the type the number was logged with,
// so the number goes to the next signal that can. A status's tick has no hit
// row of its own, and the oldest unused hit row before it - another skill's
// - took it: on Emsai's rows of 2026-11-28 Hemorrhage's Raw bleed ticks were
// filed under Rage Strike and the Katana's thrust, and Chasm-Carver's Magic
// passive under base attacks that deal Physical only. A skill `of` does not
// list is not judged.
// A STATUS'S TICK BY ITS CLOCK, where `affinities` carries `tick` (the period
// of each row whose Damage plays on a loop). A status ticks on its own clock
// from where its source laid it, and its tick has no row: on Emsey's rows of
// 2026-11-28 three Raw poisons of 2 s each stood on the target together,
// their ticks 2 s apart each and out of step with one another. A number none
// of the rows above named, due on one of their clocks (within DOT_JITTER_MS),
// is that status's (`by: 'dot'`) - before the cast window, which had filed
// them under the press they fell in (Void Fangs' channel took 3 874 of them,
// Raw, Magic and Physical alike, 13.6% of the Rogue's damage). The nearest
// due clock takes it, and a later number of its type still in hand nearer
// that due time is the tick instead. The clock is set again from each tick
// it names, so it follows the game's own (the first tick can come up to
// 50 ms early on the status_on row). A refresh keeps the clock, except on a
// loop the refresh itself starts (`affinities.restarts`: its dealing step
// fires on Refresh), where the reader holds both phases until a tick says
// which. Measured over the live capture's sessions whose damage rows name
// their skill (probes v10 to v16): of 16 statuses whose step fires on Start,
// 4,273 ticks after a refresh came on the kept clock and none on a restarted
// one (859 on neither, 730 of them Lethal Poison's),
// the Daggers' duplicate poison, Hemorrhage and Hive Venom among them, while
// Daggers_Demondash_Passive_Status, the one status whose loop fires on
// Refresh, restarted 321 times and kept 2. Holding the restart phase for every
// status let one clock take another's ticks: on a Mage dummy run of 2026-12-09
// (build 27235224) Spark Burn ticks every second and is refreshed about as
// often, and the restart phase of its refreshes took 9 of Hive Venom's 2 s
// ticks (136 each against the burn's 63) - the burn read 37 hits, 21% over
// its model a hit, and Hive Venom 5 - while all 28 of the burn's own ticks
// sat on the clock set where it was first laid, through 25 refreshes. A
// number due on no clock goes on to the cast window as before.
// A THROW THAT BOUNCES IN A GROUND, where the caller hands the build's
// (`bounces`, skills.mjs `groundBounceOf`: Steel Storm on Electrified Ground
// at rank 3). Its tornado holds a ground of its source's - one standing at its
// spawn or one put down while it lives - and lands a pass over its target
// every bounce until the ground ends, then flies on for what is left of its
// life; the client logs a hit row for its first hit and none for the passes
// after (on Emsai's rows of 2026-11-28, 39 numbers of 2 x WeaponPower with no
// row, each inside such a life, at the 0.9 / 1.7 s spacing of a diameter's
// passes). Nothing else the data gives deals a number there with no row:
// Electrified Ground's damage is one Area step at its start, and its ground
// carries no Damage effect. So a number no row names, of a type the throw
// can deal, from a held throw's latch to its end is the throw's (`by:
// 'bounce'`) - before the cast window, which filed eleven of the 39 under
// Raging Smash, Glacial Sash and Battle Shout - unless an unused hit row of
// its target comes up to TRAIL_MS after it: Raging Smash's own number comes
// 7-9 ms ahead of its row now and then, and stays the cast's.
// A STEP A SCRIPT PLAYS AT ONCE, where `affinities` carries `atOnce` and
// `steps` (damage.mjs `hitAffinities`: each step a row's script plays with
// playStep or chainStep in a hook - not from onStep, not inside a wait - that
// deals damage and is not a projectile; and what each step's own Damage
// effects deal). Such a step's number lands at its step row's instant, and
// the client's hit row for it comes 0-10 ms AFTER the number: on Emsei's rows
// of 2026-11-28, 691 of Purging Strikes' 789 within 3 ms, 96 more within 10.
// That is past the hit-row window, so the number fell to the next signal - a
// hit row another skill's number had left unused 20 ms before it (Swirling
// Embers' tick took Purging Strikes' 36, and Purging Strikes the tick's 152),
// or the first step row at its instant, the Light Chain's played from the
// same swing - and Purging Strikes' line read 50.5 a hit with 39 of its 359
// numbers over 120, where its own band is 25-40 (44-60 critical). So a number
// at the instant of such a step row on its target, of a type that step deals,
// is that step's (`by: 'step'`), before any hit row, and the step's own hit
// row - the first of its skill on that target from the step to
// STEP_HIT_TRAIL_MS after it - is used with it. A chain plays its step on the
// unit it starts from at once and on the others from a wait
// (SkillScript.chainStep@39038 op 146 against the wait at op 174, build
// 26954612, the build those rows are of): those land
// 37-39 ms after their step rows, so only the first row of a chain's burst at
// one instant is taken this way, and the others' numbers are left to their
// hit rows as before. So is Sunlight's Damage step, played from onStep when
// its Trigger plays: it lands 29-38 ms after its row.
// A PROJECTILE'S OWN ROW. The client writes a projectile's `proj_hit` row
// just after its number, before the next number of that source on that
// target (on the 2026-11-28 rows: 5 248 of Shadow Blades' 5 263, 1 932 of the
// conduit's 1 934, all 288 of Blizzard's, 164 of Ice Lance's 165), while its
// hit rows come 20-35 ms ahead - the conduit writes two. The oldest unused
// hit row went first, so Ice Lance's crit took the conduit's row 20 ms before
// it and the conduit's number Ice Lance's (the conduit read 232.8 a crit, its
// own 128-142). So a proj_hit row after a number, within SAME_INSTANT_MS and
// before the next number, names it before anything else, and the oldest
// unused hit row of that projectile's skill in the hit-row window is spent
// with it. And a hit row of a row whose every Damage only a projectile lands
// (`affinities.projectile`: a Projectile step's own effects, or a step played
// on ProjectileHit) names no number - once this capture has written that
// projectile's rows for that source, so a capture without them reads as it
// did: the conduit's spare row and the Snowballs' named Frozen Orb's, Snow
// Dance's and the base attacks' numbers.
// A LOOP THAT DEALS NOTHING, where `affinities` carries `idle` (damage.mjs
// `hitAffinities`: a row that deals damage and loops a step that deals
// nothing, with the periods of both kinds of loop). The client writes a hit
// row for each tick of each looping step, and a hit row's `n` counts that
// step's hits so far over all its targets: n climbs by one per target hit
// at each tick. So a hit row whose n follows a row of its skill and source
// (any target) by at most IDLE_N_SPAN, one idle period before it
// (IDLE_JITTER_MS), and no row one dealing period before it, is a tick of
// the loop that deals nothing, and names no number; and of two rows of the
// skill on one target with the same n at one instant (the loops start
// together), the second is. MEASURED 2026-12-06 (Emsay, six boss fights on
// build 27147161, Dazzling Storm at rank 3, whose Debuff Area loops every
// 0.2 s beside its Damage loop's 1 s): of 37 908 hit rows of the storm,
// 26 688 followed their n - 1 by 0.2 s and 18 108 of those had no number
// within 60 ms; 5 287 followed it by 1 s and all but 66 had one, 10-30 ms
// after, of the storm's own size (89-96, 151 critical). Left free, the
// 0.2 s rows - two storms up at once is a row every 0.1 s - named Spark
// Burn's ticks (47) and the golem's and the conduit's numbers: the storm
// read 1.7 times its hits at 124 a hit, and Lightning Strike, Snow Dance 2
// and 3 and Power-driven Current took the 47s in their place and read 13-26%
// under the model a hit.
const IDLE_JITTER_MS = 50;
const IDLE_N_SPAN = 8;
const TRAIL_MS = 20;
const SAME_INSTANT_MS = 3;
const HIT_LEAD_MS = 100;
// A hit row a little older than that names a number nothing else names. The
// client writes Prayer: Smite's row as its area lands on its own copy, and on
// the level-35 Priest's Yet'Ina pull of 2026-12-19 its number came 102 to
// 111 ms later ten times in seventeen: nine were left unnamed and one went to
// the cast under way (a Blinding Light, half its size).
const LATE_LEAD_MS = 150;
const CAST_TAIL_MS = 150;
const SWING_END_MS = 600;
const ATTRIBUTION_HORIZON_MS = SWING_END_MS + 100;
const DOT_JITTER_MS = 75;
const FIRST_TICK_LEAD_MS = 85;
const FIRST_TICK_EARLY_MS = 150;
const STEP_HIT_TRAIL_MS = 10;
// A press whose end the log never wrote (cut by a death, a log restart)
// stops naming hits this long after it started.
const MAX_CAST_MS = 8000;
// How far ahead of a summon's cast end its number may land (`summonEnd`).
const SUMMON_EARLY_MS = 40;

// TWO HITS OF ONE INSTANT, EACH NAMED FOR THE OTHER. The game writes a frame's
// hit rows and its numbers in orders that do not always agree, and a tick
// named by its clock takes whichever number comes first. So two numbers of one
// source on one target within HIT_LEAD_MS, the reach the reader pairs a number
// and a hit row over, trade names where the log's own sizes make the trade
// SWAP_ODDS times likelier than the names as given: of each line's last
// SWAP_KEEP numbers, the share within SWAP_NEAR of a size is how likely that
// line is to send it, so the odds are the two shares under the traded names
// over the two under the given (each with half a number added, so none is
// nothing).
// MEASURED against names the game wrote: the probe of 2026-11-29 (build
// 26297974, two boots) named every one of its 22,722 numbers beside the rows
// this reader works from. With the names hidden from it and then compared, the
// trade at 30 set 215 right and 4 wrong; at 10, 213 and 34; at 100, 185 and
// none. The rule before it - each foreign to its own line (2% of the last
// sixty at most) and at home in the other's (10% or more) - set 37 right and
// none wrong: a line that already held a few strays of a size was no longer
// foreign to it, and kept the next one.
// Never against a size the model gives. MEASURED on the level-35 Priest's log
// of 2026-12-18: 59 such pairs in 23,193 numbers, 1 ms apart at the median;
// one of them, a Smite of 526 filed as a Swarm Poison tick (32 to 47) with
// the tick filed as the Smite, put the poison's mean over a whole pull 25% up.
const SWAP_KEEP = 60, SWAP_LEAST = 12, SWAP_NEAR = Math.log(1.2), SWAP_ODDS = 30;
// (A critical is compared as the ordinary hit it was, at about the game's own
// critical multiplier: SWAP_NEAR is wider than any gear's difference in it.)
const SWAP_CRIT = 1.55;
export function nameSwapper(onRow) {
  const held = [];              // rows not yet handed on, of the last HIT_LEAD_MS
  const sizes = new Map();      // "<source>\t<skill>" -> its last SWAP_KEEP sizes, as logarithms
  const lineOf = (r) => `${r.source}\t${r.skill}`;
  const sizeOf = (r) => Math.log(r.amount / (Number(r.crit) ? SWAP_CRIT : 1));
  const nearIn = (x, line) => {
    const list = sizes.get(line);
    if (!list || list.length < SWAP_LEAST) return null;
    let n = 0;
    for (const y of list) if (Math.abs(x - y) <= SWAP_NEAR) n++;
    return n / list.length;
  };
  const counted = (r) => r.event === 'inflict' && r.skill && r.amount > 0 && r.source && r.target && r.ts != null;
  const likely = (share) => share + 1 / (2 * SWAP_KEEP);
  let swaps = 0;
  const hand = (r) => {
    if (counted(r)) {
      const line = lineOf(r);
      const list = sizes.get(line) ?? sizes.set(line, []).get(line);
      list.push(sizeOf(r));
      if (list.length > SWAP_KEEP) list.shift();
    }
    onRow(r);
  };
  return {
    push(r) {
      if (r.ts != null) while (held.length && (held[0].ts == null || r.ts - held[0].ts > HIT_LEAD_MS)) hand(held.shift());
      // (Names this reader gave, `by`: one the probe wrote is the game's.)
      if (counted(r) && r.by) {
        const x = sizeOf(r);
        for (const q of held) {
          if (!counted(q) || !q.by || q.source !== r.source || q.target !== r.target || q.skill === r.skill) continue;
          const y = sizeOf(q);
          if (Math.abs(x - y) <= SWAP_NEAR) continue;
          const a = lineOf(r), b = lineOf(q);
          const xa = nearIn(x, a), yb = nearIn(y, b);
          if (xa == null || yb == null) continue;
          if (likely(nearIn(x, b)) * likely(nearIn(y, a)) < SWAP_ODDS * likely(xa) * likely(yb)) continue;
          [r.skill, q.skill] = [q.skill, r.skill];
          [r.by, q.by] = [q.by, r.by];
          swaps++;
          break;
        }
      }
      held.push(r);
    },
    end() { while (held.length) hand(held.shift()); return swaps; },
  };
}
export function hitAttributor(onRow, { marks = null, affinities = null, bounces = null } = {}) {
  const buf = [];               // rows not yet handed on, in file order
  const recent = [];            // hit, step and proj_hit rows handed on in the last HIT_LEAD_MS
  const late = [];              // ...and the unused hit rows it let go of, to LATE_LEAD_MS
  const casts = new Map();      // source -> Map(skill -> { start, end })
  const pressed = new Map();    // source -> Set(skill)
  // (The summon's three signals are counted where marks were handed in, and
  // a bouncing throw's where bounces were.)
  const counts = marks
    ? { attack: 0, hit: 0, proj: 0, step: 0, cast: 0, mark: 0, tick: 0, summon: 0, none: 0 }
    : { attack: 0, hit: 0, proj: 0, step: 0, cast: 0, none: 0 };
  if (bounces?.length) counts.bounce = 0;
  // Each source's grounds ({ ground, from, until }) and its throws that hold
  // one ({ skill, from, until }), in ms; and its throws no ground holds yet.
  const grounds = new Map(), held = new Map(), loose = new Map();
  const listOf = (m, k) => { if (!m.has(k)) m.set(k, []); return m.get(k); };
  function bounceSeen(r) {
    for (const b of bounces ?? []) {
      if (r.skill === b.ground) {
        const g = { ground: b.ground, from: r.ts + b.groundDelay * 1000, until: r.ts + (b.groundDelay + b.groundLife) * 1000 };
        listOf(grounds, r.source).push(g);
        const free = listOf(loose, r.source);
        for (let i = free.length - 1; i >= 0; i--) {
          const w = free[i];
          if (w.skill !== b.skill || w.dies < g.from) continue;
          listOf(held, r.source).push({ skill: b.skill, from: g.from, until: g.until + b.throwLife * 1000, rowed: w.rowed });
          free.splice(i, 1);
        }
      }
      if (r.skill === b.skill) {
        const spawn = r.ts + b.throwDelay * 1000, dies = spawn + b.throwLife * 1000;
        const g = (grounds.get(r.source) ?? []).filter((x) => x.ground === b.ground && x.from <= dies && x.until >= spawn).pop();
        if (g) listOf(held, r.source).push({ skill: b.skill, from: Math.max(spawn, g.from), until: g.until + b.throwLife * 1000, rowed: false });
        else {
          const free = listOf(loose, r.source).filter((w) => w.dies >= r.ts);
          free.push({ skill: b.skill, dies, rowed: false });
          loose.set(r.source, free);
        }
      }
    }
  }
  // A throw's own first hit is logged with a hit row; a capture that writes
  // none (a probe before v13) names no pass, so a throw counts only once its
  // row is seen.
  function bounceRow(r) {
    for (const m of [held, loose]) {
      const w = (m.get(r.source) ?? []).filter((x) => x.skill === r.skill).pop();
      if (w) w.rowed = true;
    }
  }
  // (The data's own hook marks first, the summon's after them: where both
  // name a status, the summon's reading stands.)
  // (...and those the hook lays on the owner apart: their rows name the hero.)
  const skillMark = new Map([...(affinities?.marks ?? []).filter((m) => m.on !== 'owner'), ...(marks?.skill ?? [])].map((m) => [m.status, m.skill]));
  const ownerMark = new Map((affinities?.marks ?? []).filter((m) => m.on === 'owner').map((m) => [m.status, m.skill]));
  // The statuses that deal as they are consumed (`affinities.consumes`), each
  // as it came off a target before its time: { ts, status, target, source }.
  const consumes = affinities?.consumes?.size ? affinities.consumes : null;
  const eaten = [];
  const eatable = new Map();    // "<target>\t<status>" -> { source, at }
  const summonMark = new Set(marks?.summon ?? []);
  const dotOf = new Map((marks?.dots ?? []).map((d) => [d.status, d]));
  const clocks = new Map();     // "<status>\t<target>" -> next tick's ms
  const standing = new Map();   // "<target>\t<status>" -> { source, at }: what a source laid, until it ends
  // "<target>\t<status>" -> { source, tick (ms), next, alt }: a looping
  // status's clock, `alt` the phase a refresh would restart it on.
  const dotClocks = new Map();
  // How far a number sits from a due tick, or null where it is not that tick.
  // A clock set from a tick it named holds DOT_JITTER_MS either side; one set
  // from a status row has not seen its tick yet, and the first tick comes
  // FIRST_TICK_LEAD_MS ahead of row + tick or on it (on 2026-11-28, of 5 094
  // first ticks of Emsey's 2 s poisons 4 108 came 75-100 ms early; the
  // Priest's swarm poison came on time), so it holds back to FIRST_TICK_EARLY_MS.
  const tickCost = (off, anchored) => (anchored
    ? (Math.abs(off) <= DOT_JITTER_MS ? Math.abs(off) : null)
    : (off >= -FIRST_TICK_EARLY_MS && off <= DOT_JITTER_MS ? Math.min(Math.abs(off), Math.abs(off + FIRST_TICK_LEAD_MS)) : null));
  const tickOf = affinities?.tick ?? null;
  const restartsOf = affinities?.restarts ?? null;
  if (tickOf) counts.dot = 0;
  function dotDue(r, root) {
    let best = null;
    for (const [key, c] of dotClocks) {
      if (c.source !== r.source || !key.startsWith(`${r.target}\t`)) continue;
      const status = key.slice(r.target.length + 1);
      if (!affinities.of.get(status)?.has(root)) continue;
      for (const phase of ['next', 'alt']) {
        if (c[phase] == null) continue;
        while (r.ts - c[phase] > DOT_JITTER_MS) c[phase] += c.tick;
        const anchored = phase === 'next' && c.anchored;
        const cost = tickCost(r.ts - c[phase], anchored);
        if (cost != null && (!best || cost < best.cost)) best = { c, status, cost, due: c[phase], anchored };
      }
    }
    if (!best) return null;
    // A later number of that type still in hand, nearer the due time, is the
    // tick, and this one is not.
    if (buf.some((q) => q.event === 'inflict' && q.skill === '' && q.source === r.source && q.target === r.target
      && q.ts > r.ts && (tickCost(q.ts - best.due, best.anchored) ?? Infinity) < best.cost
      && affinities.root(parseExtra(q.extra).affinity ?? '') === root)) return null;
    best.c.next = r.ts + best.c.tick;
    best.c.anchored = true;
    best.c.alt = null;
    return best.status;
  }
  const MARKED = new Set(['status_on', 'status_refresh']);
  // THE SUMMON'S OWN CASTS, by their ends (`marks.lands`, skills.mjs
  // `sparkGolemOf`): the probe writes a skill_end row as each of the
  // summon's casts ends, and a number of its owner's that no row of its own
  // names, landing where that cast lands - over a bolt's flight after it, or
  // at a beam's tick before it - is that cast's. Each end names one number
  // (a bolt) or one a tick (a beam), the nearest. Only with `marks.owner`,
  // the source whose numbers they are (`aggregate`'s `source`), and
  // `marks.lands`; without them none of this runs.
  const owner = marks?.owner ?? null;
  const spentMark = new Set(marks?.spent ?? []);
  const landsOf = new Map((marks?.lands ?? []).map((l) => [l.skill, l]));
  // (Rows are held long enough for a beam's first tick to meet its end.)
  const horizon = Math.max(ATTRIBUTION_HORIZON_MS,
    ...[...landsOf.values()].map((l) => (l.ticks ? -Math.min(...l.ticks) * 1000 + DOT_JITTER_MS + 50 : 0)));
  // A loop that deals nothing (above): its hit rows are spent as they come.
  const idleOf = affinities?.idle ?? null;
  const idleSeen = new Map();   // "<source>\t<skill>" -> its last hit rows ({ ts, n, target })
  function idleTick(r) {
    const loops = idleOf.get(r.skill);
    const n = Number(parseExtra(r.extra).n);
    const seen = listOf(idleSeen, `${r.source}\t${r.skill}`);
    const keep = Math.max(...loops.idle, ...loops.dealing) + IDLE_JITTER_MS;
    while (seen.length && r.ts - seen[0].ts > keep) seen.shift();
    let idle = false;
    if (Number.isInteger(n) && n >= 1) {
      // The row's own loop is the one whose row of the nearest n below it
      // came a period before it; a dealing period wins a tie. (A loop that
      // deals nothing at 0.2 s has its row of n - 5 one second back, so
      // whether ANY row sits a dealing period back says nothing.)
      let best = null;
      for (const q of seen) {
        if (!(q.n < n && n - q.n <= IDLE_N_SPAN)) continue;
        const dt = r.ts - q.ts;
        const dealing = loops.dealing.some((p) => Math.abs(dt - p) <= IDLE_JITTER_MS);
        const quiet = !dealing && loops.idle.some((p) => Math.abs(dt - p) <= IDLE_JITTER_MS);
        if (!dealing && !quiet) continue;
        if (!best || q.n > best.n || (q.n === best.n && dealing)) best = { n: q.n, quiet };
      }
      idle = seen.some((q) => q.target === r.target && q.n === n && r.ts - q.ts <= SAME_INSTANT_MS) || best?.quiet === true;
    }
    seen.push({ ts: r.ts, n, target: r.target });
    return idle;
  }
  const summonEnds = [];
  // (`only`: a number already named after one of the summon's skills by a
  // status its hit lays - the Spark Bolt's by Conductive Vulnerability -
  // claims that skill's nearest end, so the end knows where it landed.)
  function summonEnd(r, root, only = null) {
    if (!landsOf.size || !owner || r.source !== owner) return null;
    let best = null;
    for (const e of summonEnds) {
      if (only && e.skill !== only) continue;
      const l = landsOf.get(e.skill);
      if (root && affinities?.of?.has(e.skill) && !affinities.of.get(e.skill).has(root)) continue;
      if (l.ticks) {
        l.ticks.forEach((t, k) => {
          if (e.used.has(k)) return;
          const off = Math.abs(r.ts - (e.ts + t * 1000));
          if (off <= DOT_JITTER_MS && (!best || off < best.cost)) best = { e, k, cost: off };
        });
      } else if (e.left > 0) {
        const off = r.ts - e.ts;
        if (off >= -SUMMON_EARLY_MS && off <= l.after * 1000 + DOT_JITTER_MS) {
          const cost = DOT_JITTER_MS + Math.max(0, off);
          if (!best || cost < best.cost) best = { e, k: null, cost };
        }
      }
    }
    if (!best) return null;
    if (best.k != null) best.e.used.add(best.k); else best.e.left--;
    // (...and the end's own row keeps where its numbers landed: `aggregate`'s
    // summonCasts, a cast whose number fell on another unit.)
    if (best.e.row && r.target) (best.e.row.landedOn ??= new Set()).add(r.target);
    return best.e.skill;
  }
  const summonsOwn = (q) => q.event === 'inflict' && q.skill === '' && q.lead
    && q.lead.some((s) => summonMark.has(s)) && !q.lead.some((s) => skillMark.has(s));
  function summonHit(r) {
    for (const d of dotOf.values()) {
      const key = `${d.status}\t${r.target}`;
      let due = clocks.get(key);
      if (due == null) continue;
      while (r.ts - due > DOT_JITTER_MS) due += d.tick * 1000;
      clocks.set(key, due);
      if (Math.abs(r.ts - due) > DOT_JITTER_MS) continue;
      // A later hit of the summon's, still in hand, nearer the due time is
      // the tick, and this one is not.
      if (buf.some((q) => q.target === r.target && summonsOwn(q) && Math.abs(q.ts - due) < Math.abs(r.ts - due))) continue;
      clocks.set(key, due + d.tick * 1000);
      // ...and the status's own clock (`dotClocks`, by its type) is set from
      // this tick as from one it named: left where its status row put it, it
      // waited for a tick this clock had already taken. On the rot6 dummy
      // run of 2026-12-09 (build 27235224) the burn's ticks came 6-53 ms
      // before the clock its status row set, the golem's clock named every
      // one, and the other clock, still due 40 ms on, took Snow Dance 3's
      // critical 1,557 - 105 ms after its hit row, past HIT_LEAD_MS - as a
      // burn tick.
      const own = dotClocks.get(`${r.target}\t${d.status}`);
      if (own) { own.next = r.ts + own.tick; own.anchored = true; own.alt = null; }
      return ['tick', d.status];
    }
    if (marks.rest && landsOf.has(marks.rest)) summonEnd(r, null, marks.rest);
    return ['summon', marks.rest ?? null];
  }
  // A row is spent once it named a number - unless one step of its skill
  // deals two roots (`affinities.multi`): then it names one number of each.
  const multi = affinities?.multi ?? null;
  const free = (q, root) => !q.used || (!!root && multi?.has(q.skill) === true && !q.roots?.has(root));
  const spend = (q, root) => { q.used = true; if (root) (q.roots ??= new Set()).add(root); };
  const sameInstant = (q, r, root) => free(q, root) && q.source === r.source && q.target === r.target
    && Math.abs(q.ts - r.ts) <= SAME_INSTANT_MS;
  const leading = (q, r, root) => free(q, root) && q.source === r.source && q.target === r.target
    && q.ts >= r.ts - HIT_LEAD_MS && q.ts <= r.ts + SAME_INSTANT_MS;
  // A step row's step, as the data keys it: "<skill>\t<step id>".
  const stepKeys = new WeakMap();
  const stepKey = (q) => {
    let k = stepKeys.get(q);
    if (k === undefined) { k = `${q.skill}\t${parseExtra(q.extra).k ?? ''}`; stepKeys.set(q, k); }
    return k;
  };
  const atOnce = affinities?.atOnce ?? null;
  const projectileOnly = affinities?.projectile ?? null;
  const landing = new Set();    // "<source>\t<skill>" whose proj_hit rows this capture writes
  const stepped = new Map();    // "<source>\t<skill>" -> when the last step row of a dealing step of it was written
  const stepless = (x) => {
    const reach = affinities?.scripted?.get(x.skill);
    const at = reach == null ? undefined : stepped.get(`${x.source}\t${x.skill}`);
    if (at === undefined || (at <= x.ts + SAME_INSTANT_MS && x.ts - at <= reach + HIT_LEAD_MS)) return false;
    return !buf.some((q) => q.event === 'step' && q.source === x.source && q.skill === x.skill && q.ts <= x.ts + SAME_INSTANT_MS);
  };
  // An earlier row of the same chain at the same instant, on another unit:
  // this row is one of the chain's later links, which land a frame later.
  const chainLink = (q, pool) => {
    const at = pool.indexOf(q);
    return pool.some((y, i) => i < at && y.event === 'step' && y.source === q.source && y.target !== q.target
      && q.ts - y.ts <= SAME_INSTANT_MS && stepKey(y) === stepKey(q));
  };
  // The proj_hit row of the number's source on its target that comes after it
  // in the file, within SAME_INSTANT_MS and before their next number.
  function projAfter(r, root, deals) {
    for (const x of buf) {
      if (x.ts != null && x.ts - r.ts > SAME_INSTANT_MS) return null;
      if (x.source !== r.source || x.target !== r.target) continue;
      if (x.event === 'inflict') return null;
      if (x.event === 'proj_hit' && free(x, root) && deals(x.skill)) return x;
    }
    return null;
  }
  // The skill whose cast a number of the source falls in: the latest press
  // whose window (press to skill_end, plus CAST_TAIL_MS) holds it.
  const castAt = (source, ts, fits) => {
    let best = null;
    for (const [skill, w] of casts.get(source) ?? []) {
      if (!fits(skill)) continue;
      if (w.start <= ts && ts <= Math.min(w.end, w.start + MAX_CAST_MS) + CAST_TAIL_MS && (!best || w.start > best.start)) best = { skill, start: w.start };
    }
    return best?.skill ?? null;
  };
  // The last number of each source on each target handed on, for a number
  // that opens a group at one instant.
  const lastNumber = new Map();
  const lastAttack = new Map();
  function place(r) {
    const extra = parseExtra(r.extra);
    const root = affinities && extra.affinity ? affinities.root(extra.affinity) : null;
    const fits = (skill) => !root || !affinities.of.has(skill) || affinities.of.get(skill).has(root);
    // AN ATTACK'S NUMBER AND ANOTHER'S. A number is an attack (`attack=1`)
    // or it is not, and a row deals the one or the other (`affinities.attacks`,
    // `attackOnly`): a hit row of a row that cannot deal the number's kind
    // names nothing. On Emsai's rows of 2026-11-28 two swings took Slam's
    // hit row at their instant (a 644 of Ice Smash's and a 199 of a base
    // attack filed under Slam, whose hits are 168-202), and Slam's own
    // number went to its step; one of Hemorrhage's or the passive's took a
    // base attack's (83 among swings of 128-308).
    const isAttack = extra.attack === '1';
    if (isAttack) lastAttack.set(`${r.source}\t${r.target}`, r.ts);
    const kindFits = (skill) => !affinities?.attacks || !affinities.of.has(skill)
      || (isAttack ? affinities.attacks.has(skill) : !affinities.attackOnly.has(skill));
    // (Whether this number opens a group of its type at its instant: see
    // "two numbers at one instant" below.)
    // (...and whether a number of the source on this target came at this
    // instant before it: see "an inflict hook's step" below.)
    let firstHere = true;
    const opens = (() => {
      const k = `${r.source}	${r.target}`;
      const prev = lastNumber.get(k);
      firstHere = prev == null || r.ts - prev > SAME_INSTANT_MS;
      lastNumber.set(k, r.ts);
      if (prev != null && r.ts - prev <= SAME_INSTANT_MS) return false;
      return buf.some((q) => q.event === 'inflict' && q.skill === '' && q.source === r.source && q.target === r.target
        && q.ts != null && q.ts - r.ts <= SAME_INSTANT_MS && (!affinities || affinities.root(parseExtra(q.extra).affinity ?? '') === root));
    })();
    // ...and a hit, step or projectile row of a row that deals nothing is
    // never a number's (`affinities.none`).
    const deals = (skill) => fits(skill) && !affinities?.none?.has(skill);
    if (r.lead?.length || r.leadOwn?.length) {
      const sk = (r.lead ?? []).map((s) => skillMark.get(s)).find((x) => x && fits(x))
        ?? (r.leadOwn ?? []).map((s) => ownerMark.get(s)).find((x) => x && fits(x));
      if (sk) {
        if (landsOf.has(sk)) summonEnd(r, root, sk);
        // A number its mark names is that row's, and the row's own step at
        // its instant and its hit row go with it, as a step's own hit row
        // goes with the step (below). Left unused they named the next
        // number on that target: on the Priest's two Veteran Phrixes fights
        // of 2026-12-18 (build 27509207), Luminescent Cleave's chain step,
        // its number named by the Supremacy status laid in front of it, took
        // Purging Strikes' number that came after it at the same instant
        // (108 numbers, 105 of them inside Purging Strikes' own range and at
        // 1.36 x Luminescent Cleave's), and its hit row took Sunlight's
        // number 30 ms later (27, at 1.02 x Sunlight's). The DPS Meter's
        // file of the same fights names all of those as the amounts do.
        const pool = [...recent, ...buf];
        const step = pool.find((x) => x.event === 'step' && x.skill === sk && sameInstant(x, r, root));
        if (step) spend(step, root);
        const hit = pool.find((x) => x.event === 'hit' && x.skill === sk && free(x, root) && x.source === r.source && x.target === r.target
          && x.ts >= r.ts - HIT_LEAD_MS && x.ts - r.ts <= STEP_HIT_TRAIL_MS);
        if (hit) spend(hit, root);
        return ['mark', sk];
      }
      if (r.lead?.some((s) => summonMark.has(s))) return summonHit(r);
      // A status laid as a summon's hit spends a mark (`marks.spent`) proves
      // the number after it the summon's: its tick on its clock, else the
      // cast that lands there, else its attack.
      if (owner && r.source === owner && r.lead?.some((s) => spentMark.has(s))) {
        const st = root && tickOf && dotClocks.size ? dotDue(r, root) : null;
        if (st) return ['dot', st];
        const sk = summonEnd(r, root);
        if (sk) return ['summon', sk];
        return ['summon', marks.attack ?? null];
      }
    }
    const pool = [...recent, ...buf];
    const proj = projAfter(r, root, deals);
    if (proj) {
      spend(proj, root);
      const own = pool.find((x) => x.event === 'hit' && leading(x, r, root) && x.skill === proj.skill);
      if (own) spend(own, root);
      return [extra.attack === '1' ? 'attack' : 'proj', proj.skill];
    }
    if (atOnce?.size && extra.attack !== '1') {
      const stepDeals = (q) => !root || !!affinities.steps?.get(stepKey(q))?.has(root);
      const q = pool.find((x) => x.event === 'step' && sameInstant(x, r, root) && atOnce.has(stepKey(x)) && stepDeals(x) && deals(x.skill)
        && !(atOnce.get(stepKey(x)) === 'chain' && chainLink(x, pool)));
      // AN INFLICT HOOK'S STEP AND THE HIT THAT PLAYED IT. A step a hook
      // plays as the hero inflicts a hit (`affinities.afterHit`: Power-driven
      // Current's Blast, from onInflictHitNewTarget) is played by that hit's
      // own number on the server, and the server sends the hit's number
      // first: so the first number of the source on that target at the
      // step's instant is the hit's, and it takes the hit row that led it -
      // the latest still unused, of another skill, up to HIT_LEAD_MS before
      // the step - and the step is left for the number after it. MEASURED
      // 2026-12-06 (Emsay, six boss fights on build 27147161, Eye of the
      // Storm beside Stalagmite Ripper): of 4 255 Blast step rows, the 399
      // after a Snow Dance 3 hit row had one number at their instant, every
      // one 650 or more (its 3.5 x WeaponPower; the Blast's 1.25 x is near
      // 300), and the 518 after a Dazzling Storm hit row one under 160 (its
      // own band); after Lightning Strike's, two at once (1 077). The step
      // took the first, its row naming the Blast's own number 30-40 ms
      // later: over the six fights Snow Dance 3 read 126 a hit where it
      // reads 293 with this, and Power-driven Current 348 where it reads
      // 243 (ordinary hits on the boss). A hit the hook answers
      // that is a swing (`attack=1`) or a projectile is named by its own
      // signal before this, and the step's number is not the first there.
      if (q && firstHere && affinities.afterHit?.has(stepKey(q))) {
        const cause = pool.filter((x) => x.event === 'hit' && x.skill !== q.skill && free(x, root)
          && x.source === q.source && x.target === q.target && x.ts <= q.ts + SAME_INSTANT_MS && q.ts - x.ts <= HIT_LEAD_MS
          && deals(x.skill) && kindFits(x.skill)
          && (!projectileOnly?.has(x.skill) || !landing.has(`${x.source}\t${x.skill}`)) && !stepless(x)).pop();
        if (cause) { spend(cause, root); return ['hit', cause.skill]; }
      }
      if (q) {
        spend(q, root);
        const own = pool.find((x) => x.event === 'hit' && free(x, root) && x.source === q.source && x.target === q.target
          && x.skill === q.skill && x.ts >= q.ts && x.ts - q.ts <= STEP_HIT_TRAIL_MS);
        if (own) spend(own, root);
        return ['step', q.skill];
      }
    }
    // A STATUS CONSUMED ON THE TARGET DEALS AT THAT INSTANT, and has no row
    // but its own coming off (`affinities.consumes`). The hit that consumes
    // it is on the server first, and what that hit's hooks play (above) goes
    // before it too: so a number that is no attack's, and no at-once step's,
    // at the instant such a status came off that target is the status's.
    // MEASURED on the level-35 Priest's second Yet'Ina pull of 2026-12-19 (build
    // 27509207): of the 19 ends of Luon's Mark, 16 fall on a staff
    // finisher's first bolts, each with one such number, the last at the
    // instant; they had gone to Sunlight's hit row (4 x this) and to the
    // Storm scepter's mark, which deals nothing.
    if (consumes && extra.attack !== '1') {
      // (It is the last number of the instant: another of its type behind it
      // there is the one. And a status that came off with no attack's number
      // of that source there was not consumed - its script asks for a final
      // combo's - but went with its target: on the Mage's logs of 2026-11 the
      // ultimate that killed was named the mark's 29 times.)
      const e = eaten.find((x) => !x.used && x.target === r.target && (!x.source || x.source === r.source) && Math.abs(x.ts - r.ts) <= SAME_INSTANT_MS && fits(x.status)
        && (x.relaid || r.ts - (lastAttack.get(`${r.source}\t${r.target}`) ?? -Infinity) <= SAME_INSTANT_MS));
      const behind = e && buf.some((q) => q.event === 'inflict' && q.skill === '' && q.source === r.source && q.target === r.target && q.ts != null && q.ts - e.ts <= SAME_INSTANT_MS
        && ((x) => x.attack !== '1' && affinities.root(x.affinity ?? '') === root)(parseExtra(q.extra)));
      if (e && !behind) { e.used = true; return ['consume', e.status]; }
    }
    // A hit row of a row whose damage only a projectile lands names no number:
    // the projectile's own row does (above).
    // ...and a hit row of a row that deals only where its script plays a
    // step (`affinities.scripted`) is that step's where its step row is there,
    // and no number's where it is not - in a capture that writes them.
    const landsOwn = (x) => (!projectileOnly?.has(x.skill) || !landing.has(`${x.source}\t${x.skill}`)) && !stepless(x);
    if (extra.attack === '1') {
      const own = pool.find((x) => x.event === 'hit' && leading(x, r, root) && deals(x.skill) && landsOwn(x) && kindFits(x.skill));
      if (own) { spend(own, root); return ['attack', own.skill]; }
      const before = pressed.get(r.source);
      const end = buf.find((q) => q.event === 'skill_end' && q.target === r.source
        && q.ts >= r.ts && q.ts - r.ts <= SWING_END_MS && !before?.has(q.skill) && fits(q.skill)
        && !buf.some((p) => p.event === 'press' && p.source === r.source && p.skill === q.skill && p.ts <= q.ts));
      return ['attack', end?.skill ?? null];
    }
    // TWO NUMBERS AT ONE INSTANT, two hit rows before them. The server sends
    // the cast's own number first and what rode or stood beside it after -
    // an area's tick, a passive's proc - whatever order the client wrote the
    // hit rows in. On Emsai's rows of 2026-11-28 there were four such pairs of
    // one type: Glacial Sash's 479 and Slam's area's 63, Raging Smash's 336
    // and the area's 53, Freezing Blast's 630 and the passive's 58, Raging
    // Smash's 349 and a tornado's pass; the oldest hit row took the first
    // number in each, and the cast's row the second. So the first number of
    // a source on a target at an instant, with another of its type behind it
    // within SAME_INSTANT_MS, takes the hit row of the cast it falls in where
    // that is one of the rows it could take.
    for (const [kind, by, near] of [['hit', 'hit', leading], ['proj_hit', 'proj', sameInstant], ['step', 'step', sameInstant]]) {
      const ok = (x) => x.event === kind && near(x, r, root) && deals(x.skill) && (kind !== 'hit' || (landsOwn(x) && kindFits(x.skill)));
      let q = null;
      if (kind === 'hit' && opens) {
        const cast = castAt(r.source, r.ts, deals);
        if (cast) q = pool.find((x) => ok(x) && x.skill === cast) ?? null;
      }
      q ??= pool.find(ok);
      if (q) {
        spend(q, root);
        // A number its step row names is that step's, and the step's own hit
        // row - the client's, written up to STEP_HIT_TRAIL_MS after it - goes
        // with it, as a step a script plays at once takes its own (above).
        // Left unused it named the next number on that target: Energy
        // Accumulation's row 10 ms after its strike took Raging Smash's 349
        // on Emsai's rows of 2026-11-28.
        if (kind === 'step') {
          const own = pool.find((x) => x.event === 'hit' && free(x, root) && x.source === q.source && x.target === q.target
            && x.skill === q.skill && x.ts >= q.ts && x.ts - q.ts <= STEP_HIT_TRAIL_MS);
          if (own) spend(own, root);
        }
        return [by, q.skill];
      }
    }
    if (bounces?.length && held.has(r.source)) {
      const w = held.get(r.source).filter((x) => x.rowed && x.from <= r.ts && r.ts <= x.until && fits(x.skill)).pop();
      const trailing = w && buf.some((x) => x.event === 'hit' && !x.used && x.source === r.source && x.target === r.target
        && x.ts >= r.ts && x.ts - r.ts <= TRAIL_MS);
      if (w && !trailing) return ['bounce', w.skill];
    }
    if (root && tickOf && dotClocks.size) {
      const status = dotDue(r, root);
      if (status) return ['dot', status];
    }
    {
      const sk = summonEnd(r, root);
      if (sk) return ['summon', sk];
    }
    // (...an unused hit row just past HIT_LEAD_MS: LATE_LEAD_MS.)
    const old = [...late, ...recent].findLast((x) => x.event === 'hit' && x.ts < r.ts - HIT_LEAD_MS && x.source === r.source && x.target === r.target && r.ts - x.ts <= LATE_LEAD_MS && free(x, root)
      && deals(x.skill) && landsOwn(x) && kindFits(x.skill));
    if (old) { spend(old, root); return ['hit', old.skill]; }
    // (A skill that deals nothing - a dodge, a block, a shield - owns no
    // number its window holds: `deals`, as the row signals above.)
    let best = null;
    for (const [skill, w] of casts.get(r.source) ?? []) {
      if (!deals(skill)) continue;
      if (w.start <= r.ts && r.ts <= Math.min(w.end, w.start + MAX_CAST_MS) + CAST_TAIL_MS && (!best || w.start > best.start)) best = { skill, start: w.start };
    }
    if (best) return ['cast', best.skill];
    if (root) {
      let tick = null;
      for (const [key, s] of standing) {
        const [target, status] = key.split('\t');
        if (target !== r.target || s.source !== r.source || !affinities.of.get(status)?.has(root) || consumes?.has(status)) continue;
        if (!tick || s.at > tick.at) tick = { status, at: s.at };
      }
      if (tick) return ['status', tick.status];
    }
    return [null, null];
  }
  function handOn(r) {
    if (consumes?.has(r.skill) && r.ts != null) {
      const key = `${r.target}\t${r.skill}`;
      const up = eatable.get(key);
      if (r.event === 'status_on') eatable.set(key, { source: r.source || up?.source || null, at: r.ts });
      else if (r.event === 'status_refresh' && up) up.at = r.ts;
      // (Laid again while it stands it consumes itself and stays, one stack
      // deep: Luon's Mark under Censer Strike, 15 times on that pull. The
      // rows hold its count going to 2 and back to 1, and no off.)
      else if (r.event === 'status_stacks' && up && r.stacks > 0) {
        if (up.stacks > r.stacks) eaten.push({ ts: r.ts, status: r.skill, target: r.target, source: up.source, relaid: true });
        up.stacks = r.stacks;
      }
      else if (r.event === 'status_off') {
        eatable.delete(key);
        // (One that stood its whole life out ran out, and deals nothing.)
        const life = consumes.get(r.skill).duration;
        if (!(up && life && r.ts - up.at >= life - DOT_JITTER_MS)) eaten.push({ ts: r.ts, status: r.skill, target: r.target, source: up?.source ?? null });
      }
    }
    while (eaten.length && r.ts != null && r.ts - eaten[0].ts > HIT_LEAD_MS) eaten.shift();
    if (r.event === 'step' && r.ts != null && affinities?.scripted?.has(r.skill) && affinities.steps.get(stepKey(r))?.size) stepped.set(`${r.source}\t${r.skill}`, r.ts);
    if (affinities && r.ts != null && (r.event === 'status_on' || r.event === 'status_off')) {
      const key = `${r.target}\t${r.skill}`;
      if (r.event === 'status_off') standing.delete(key);
      else if (r.source) standing.set(key, { source: r.source, at: r.ts });
    }
    if (tickOf && r.ts != null && tickOf.has(r.skill)
      && (r.event === 'status_on' || r.event === 'status_refresh' || r.event === 'status_off')) {
      const key = `${r.target}\t${r.skill}`;
      const tick = tickOf.get(r.skill) * 1000;
      if (r.event === 'status_off') dotClocks.delete(key);
      // (A status the owner's summon laid ticks as the owner's: its tick's
      // row names the owner, the status_on row the summon.)
      else if (r.event === 'status_on' && r.source) {
        const bySummon = !!(owner && marks?.unit && archetype(r.source) === marks.unit);
        dotClocks.set(key, { source: bySummon ? owner : r.source, tick, next: r.ts + tick, anchored: false, alt: null });
      }
      else if (r.event === 'status_refresh' && dotClocks.has(key) && restartsOf?.has(r.skill)) dotClocks.get(key).alt = r.ts + tick;
    }
    if (r.event === 'press' && r.ts != null) {
      if (bounces?.length) bounceSeen(r);
      if (!casts.has(r.source)) { casts.set(r.source, new Map()); pressed.set(r.source, new Set()); }
      casts.get(r.source).set(r.skill, { start: r.ts, end: Infinity });
      pressed.get(r.source).add(r.skill);
    } else if (r.event === 'skill_end') {
      const w = casts.get(r.target)?.get(r.skill);
      if (w) w.end = r.ts;
    } else if (dotOf.size && (r.event === 'status_on' || r.event === 'status_off') && dotOf.has(r.skill) && r.ts != null) {
      // The summon's own status on a target: its tick clock starts where the
      // summon laid it and stops where it ends.
      const d = dotOf.get(r.skill);
      const key = `${r.skill}\t${r.target}`;
      if (r.event === 'status_off') clocks.delete(key);
      else if (!d.source || archetype(r.source) === d.source) clocks.set(key, r.ts + d.tick * 1000);
    } else if (r.event === 'inflict' && r.skill === '' && r.ts != null) {
      const [by, skill] = place(r);
      if (by) { r.by = by; if (skill) r.skill = skill; counts[by] = (counts[by] ?? 0) + 1; } else counts.none++;
    }
    if (bounces?.length && r.event === 'hit' && r.ts != null && bounces.some((b) => b.skill === r.skill)) bounceRow(r);
    if ((r.event === 'step' || r.event === 'proj_hit' || r.event === 'hit') && r.ts != null) recent.push(r);
    while (recent.length && r.ts != null && r.ts - recent[0].ts > HIT_LEAD_MS) {
      const x = recent.shift();
      if (affinities && x.event === 'hit' && !x.used) late.push(x);
    }
    while (late.length && r.ts != null && r.ts - late[0].ts > LATE_LEAD_MS) late.shift();
    while (summonEnds.length && r.ts != null && r.ts - summonEnds[0].ts > 1000) summonEnds.shift();
    onRow(r);
  }
  return {
    push(r) {
      // The statuses written just before an unnamed hit, within
      // SAME_INSTANT_MS and on its target, back to the previous hit: its own
      // hooks' (above).
      if ((marks || skillMark.size || ownerMark.size) && r.event === 'inflict' && r.skill === '' && r.ts != null) {
        const lead = [], leadOwn = [];
        for (let j = buf.length - 1; j >= 0; j--) {
          const q = buf[j];
          if (q.ts == null || r.ts - q.ts > SAME_INSTANT_MS || q.event === 'inflict') break;
          if (MARKED.has(q.event) && q.target === r.target) lead.push(q.skill);
          if (MARKED.has(q.event) && q.target === r.source && ownerMark.has(q.skill)) leadOwn.push(q.skill);
        }
        if (lead.length) r.lead = lead;
        if (leadOwn.length) r.leadOwn = leadOwn;
      }
      if (r.event === 'proj_hit') landing.add(`${r.source}\t${r.skill}`);
      if (idleOf?.size && r.event === 'hit' && r.ts != null && idleOf.has(r.skill) && idleTick(r)) { r.used = true; r.idle = true; }
      if (r.event === 'skill_end' && r.ts != null && marks?.unit && archetype(r.target) === marks.unit && landsOf.has(r.skill)) summonEnds.push({ ts: r.ts, skill: r.skill, left: 1, used: new Set(), row: r });
      buf.push(r);
      while (buf.length > 1 && r.ts != null && buf[0].ts != null && r.ts - buf[0].ts > horizon) handOn(buf.shift());
      while (buf.length > 1 && buf[0].ts == null) handOn(buf.shift());
    },
    end() { while (buf.length) handOn(buf.shift()); return counts; },
  };
}

// THE UNKNOWN INSTANCE. The probe writes `<unit>#-1` where it did not know
// which instance a row was about. On 2026-11-28 that was 183 status_on rows,
// 122 of them Death Mark laid on Crabgantua before the fight named its
// instance, and 53 `hit` and 6 `step` rows (Smite on a Feeder Bee). A later
// row names the instance, and the row is placed there:
//   a status row        on the instance where that status next comes off
//                       (`status_off` of the same status on an instance of
//                       the same unit), with the rows of it in between;
//   a hit, step or      on the instance the same source's next row on that
//   damage row          unit names, within UNKNOWN_HIT_MS.
// A row that no later row names stays where the probe put it. The read is
// one pass of its own over the file, kept for the file as it stands.
const UNKNOWN_HIT_MS = 2000;
const placedCache = new Map();   // path -> { key, map: Map(line -> instance) }
async function unknownPlacements(path) {
  let st = null;
  try { st = statSync(path); } catch { return new Map(); }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = placedCache.get(path);
  if (hit?.key === key) return hit.map;
  const map = new Map();
  const statusOpen = new Map();   // `${unit}|${status}` -> [line]
  const hitOpen = [];             // [{ line, ts, source, unit }]
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let lineNo = 0;
  for await (const line of rl) {
    lineNo++;
    if (lineNo === 1 || !line) continue;
    const p = splitRow(line);
    if (!p) continue;
    const ts = num(p[0]), event = p[1], source = p[2], target = p[3], skill = p[4];
    if (!target || !target.includes('#')) continue;
    const unit = archetype(target);
    const unknown = /#-1$/.test(target);
    if (event.startsWith('status_')) {
      const k = `${unit}|${skill}`;
      if (unknown && event === 'status_off') { statusOpen.delete(k); continue; }   // a life all on the unknown instance stays there
      if (unknown) { (statusOpen.get(k) ?? statusOpen.set(k, []).get(k)).push(lineNo); continue; }
      if (event === 'status_off' && statusOpen.get(k)?.length) {
        for (const l of statusOpen.get(k)) map.set(l, target);
        statusOpen.delete(k);
      }
      continue;
    }
    if (unknown && (event === 'hit' || event === 'step' || event === 'inflict')) { hitOpen.push({ line: lineNo, ts, source, unit }); continue; }
    if (!unknown && hitOpen.length) {
      for (let i = hitOpen.length - 1; i >= 0; i--) {
        const h = hitOpen[i];
        if (ts != null && h.ts != null && ts - h.ts > UNKNOWN_HIT_MS) { hitOpen.splice(i, 1); continue; }
        if (h.source === source && h.unit === unit) { map.set(h.line, target); hitOpen.splice(i, 1); }
      }
    }
  }
  placedCache.set(path, { key, map });
  return map;
}

// A probe's session row standing as a file's first line (see streamCapture).
function isBootCut(line) {
  const p = splitRow(line);
  return !!p && /^\d+$/.test(p[0]) && p[1] === 'session' && p[4] === 'bench-probe';
}

export async function streamCapture(path, onRow, { marks = null, affinities = null, bounces = null } = {}) {
  if (!existsSync(path)) throw new Error(`capture: no such file ${path}`);
  // A combat log (gzip, or JSON on its first line): see the block above.
  if (sniffCombatLog(path)) return replayCombatLog(path, onRow);
  // (Read before the rows' own stream opens: see `unknownPlacements`.)
  const placed = await unknownPlacements(path);
  const rl = createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  });

  let lineNo = 0;
  let header = null;
  let rows = 0;
  let malformed = 0;
  const sessionRows = [];
  const swapper = affinities ? nameSwapper(onRow) : null;
  const attributor = hitAttributor(swapper ? (r) => swapper.push(r) : onRow, { marks, affinities, bounces });

  for await (const line of rl) {
    lineNo++;
    if (lineNo === 1) {
      const got = line.split(',');
      const missing = COLUMNS.filter((c) => !got.includes(c));
      // A log CUT AT A BOOT: the probe writes its column names once, when it
      // starts a file, and every boot after that opens with a session row
      // (`<ts>,session,,,bench-probe,<schema>,...`) - so one boot copied out
      // of the appended log starts on that row, with no header above it. The
      // row is the probe's own mark; anything else on line 1 is no log.
      if (missing.length && !isBootCut(line)) {
        throw new Error(
          `capture: ${path} is not a bench-probe log - missing column(s) ` +
          `${missing.join(', ')}. Header was: ${line}`
        );
      }
      if (!missing.length) { header = line; continue; }
    }
    if (!line) continue;

    const p = splitRow(line);
    if (!p) { malformed++; continue; }

    rows++;
    const row = {
      line: lineNo,
      ts: num(p[0]),
      event: p[1],
      source: p[2],
      target: p[3],
      skill: p[4],
      amount: num(p[5]),
      crit: p[6] === '1' || p[6] === 'true',
      stacks: num(p[7]),
      maxStacks: num(p[8]),
      extra: p[9],
    };
    if (placed.size && placed.has(lineNo)) row.target = placed.get(lineNo);
    if (row.event === 'session') sessionRows.push(parseSession(row));
    attributor.push(row);
  }
  const attributed = attributor.end();
  if (swapper) { const n = swapper.end(); if (n) attributed.swapped = n; }

  return { header, lines: lineNo, rows, malformed, sessionRows, attributed };
}

// A player handle carries no instance suffix; a creature's name does
// ("Spirit_Z2W_Claws#9279"), and the placeholder is neither.
export function isPlayerHandle(name) {
  return typeof name === 'string' && name !== '' && name !== UNATTRIBUTED && !name.includes('#');
}

// A row-time test for a list of ranges. `windows` is [{ from, to }, ...],
// each end inclusive and null for open; null or empty means every row.
function windowTest(windows) {
  if (!windows || !windows.length) return () => true;
  const ws = windows.map((w) => [w.from ?? -Infinity, w.to ?? Infinity]);
  if (ws.length === 1) { const [a, b] = ws[0]; return (ts) => ts >= a && ts <= b; }
  return (ts) => ws.some(([a, b]) => ts >= a && ts <= b);
}

// A running tally for one group. An exact histogram keyed on the observed
// amount is usually far smaller than the sample and gives exact quantiles with
// no reservoir and no interpolation. Amounts are mostly - not always - whole,
// so the key space stays small in practice; `whole` tracks how true that is.
class Tally {
  constructor(key) {
    this.key = key;
    this.n = 0;
    this.sum = 0;
    this.crits = 0;
    // Critical and ordinary hits apart: sum, count and range of each. A short
    // window's mean is mostly its crit luck (three presses, two crits), and
    // the two halves are what a formula can be held to - see verify.mjs.
    this.ncSum = 0; this.ncMin = null; this.ncMax = null;
    this.cSum = 0; this.cMin = null; this.cMax = null;
    // The SPREAD of each, as a running mean and sum of squared deviations
    // (Welford): a mean over the hits that happened is held to the model's
    // with a confidence interval, and the interval is the spread over the
    // square root of the count (verify.mjs judgeLines).
    this.w = { n: 0, mean: 0, m2: 0 };
    this.ncW = { n: 0, mean: 0, m2: 0 };
    this.cW = { n: 0, mean: 0, m2: 0 };
    this.whole = 0;
    this.hist = new Map();
    // ...and each half's own: which values were logged, how often (verify.mjs
    // judgeLines names a value logged outside the model's range).
    this.ncHist = new Map();
    this.cHist = new Map();
    this.firstTs = null;
    this.lastTs = null;
    this.affinities = new Set();
    // The same tally per AFFINITY the rows were logged with. One skill id can
    // be two different hits: a status's tick and the step its re-application
    // plays are both logged under the status (Lethal Poison: the tick Magic,
    // the direct hit Physical), and only the affinity tells them apart.
    this.byAffinity = new Map();
    this.targets = new Set();
    this.sources = new Set();
    this.gapSum = 0;
    this.gapN = 0;
    this._prevTs = null;
  }

  add(r, { gapCeilMs }) {
    this.n++;
    const a = r.amount ?? 0;
    this.sum += a;
    if (r.crit) {
      this.crits++; this.cSum += a;
      if (this.cMin === null || a < this.cMin) this.cMin = a;
      if (this.cMax === null || a > this.cMax) this.cMax = a;
    } else {
      this.ncSum += a;
      if (this.ncMin === null || a < this.ncMin) this.ncMin = a;
      if (this.ncMax === null || a > this.ncMax) this.ncMax = a;
    }
    for (const w of [this.w, r.crit ? this.cW : this.ncW]) {
      w.n++;
      const d = a - w.mean;
      w.mean += d / w.n;
      w.m2 += d * (a - w.mean);
    }
    if (Number.isInteger(a)) this.whole++;
    this.hist.set(a, (this.hist.get(a) ?? 0) + 1);
    const half = r.crit ? this.cHist : this.ncHist;
    half.set(a, (half.get(a) ?? 0) + 1);
    if (this.firstTs === null || r.ts < this.firstTs) this.firstTs = r.ts;
    if (this.lastTs === null || r.ts > this.lastTs) this.lastTs = r.ts;

    // Cadence: mean gap between consecutive events, ignoring the jumps between
    // play sessions. A capture spanning 20,000 seconds of wall clock is not one
    // fight, and averaging across the idle time reports a cast every 40s.
    if (this._prevTs !== null) {
      const d = r.ts - this._prevTs;
      if (d >= 0 && d <= gapCeilMs) { this.gapSum += d; this.gapN++; }
    }
    this._prevTs = r.ts;
  }

  quantile(q) {
    if (!this.n) return null;
    const want = Math.min(this.n - 1, Math.floor(q * this.n));
    const keys = [...this.hist.keys()].sort((x, y) => x - y);
    let seen = 0;
    for (const k of keys) {
      seen += this.hist.get(k);
      if (seen > want) return k;
    }
    return keys[keys.length - 1];
  }

  report() {
    const keys = [...this.hist.keys()];
    // The sample standard deviation (n - 1), null under two hits.
    const sd = (w) => (w.n > 1 ? Math.sqrt(Math.max(0, w.m2 / (w.n - 1))) : null);
    // A half's logged values, [value, hits] by value - carried for the judge
    // and left out of whatever writes the report (not enumerable).
    const withValues = (o, hist) => (o ? Object.defineProperty(o, 'values', { value: [...hist].sort((x, y) => x[0] - y[0]), enumerable: false }) : o);
    return {
      key: this.key,
      hits: this.n,
      total: this.sum,
      mean: this.n ? this.sum / this.n : 0,
      sd: sd(this.w),
      min: keys.length ? Math.min(...keys) : null,
      max: keys.length ? Math.max(...keys) : null,
      p05: this.quantile(0.05),
      p50: this.quantile(0.50),
      p95: this.quantile(0.95),
      critRate: this.n ? this.crits / this.n : 0,
      crits: this.crits,
      // The two halves of the mean. Null where the window holds none of that
      // kind - three hits that all crit say nothing about an ordinary one.
      nonCrit: this.n - this.crits
        ? withValues({ hits: this.n - this.crits, mean: this.ncSum / (this.n - this.crits), min: this.ncMin, max: this.ncMax, sd: sd(this.ncW) }, this.ncHist)
        : null,
      crit: this.crits
        ? withValues({ hits: this.crits, mean: this.cSum / this.crits, min: this.cMin, max: this.cMax, sd: sd(this.cW) }, this.cHist)
        : null,
      // What share of this skill's events arrived as whole numbers. 1 means the
      // game rounds this path; anything less means it does not, and the model
      // must not round it either.
      integrality: this.n ? this.whole / this.n : null,
      meanGapMs: this.gapN ? this.gapSum / this.gapN : null,
      spanMs: this.firstTs !== null ? this.lastTs - this.firstTs : null,
      affinity: [...this.affinities].sort().join('|') || null,
      // One report per affinity, when the group holds more than one.
      ...(this.byAffinity.size > 1
        ? { byAffinity: [...this.byAffinity.values()].map((t) => t.report()).sort((a, b) => b.total - a.total) }
        : {}),
      distinctTargets: this.targets.size,
      distinctSources: this.sources.size,
    };
  }
}

// Aggregate an `inflict` stream into per-group statistics.
//
//   source     only this actor's hits (a player handle, exact match)
//   target     only against this target archetype ("#uid" stripped)
//   event      which stream to read (default "inflict")
//   groupBy    'skill' | 'source' | 'target' | 'source+skill'
//   gapCeilMs  gaps longer than this are session breaks, not cadence
//   since      first millisecond read, inclusive (null: from the start)
//   until      last millisecond read, inclusive (null: to the end)
//   windows    several such ranges at once, [{ from, to }, ...] with either
//              end null for open: a row is read when it falls in ANY of them.
//              Given together with since/until, a row has to satisfy both.
//   instance   only the source's rows on this target INSTANCE ("Dummy#2180"),
//              exact; needs `source`
//   follow     { isBaseAttack(skillId) } - hold each of the source's rows to
//              the instance it was FIGHTING at that moment (see below); needs
//              `source` and `target`
//
// WHICH INSTANCE. A unit id is not one target: the 2026-10-13 dummy yard holds
// three units called Dummy, and what a character lands on the two it is not
// fighting - a status that spreads to the enemies around the one hit, an
// area - is still a row "on Dummy". A model that fights ONE target has no
// line for those rows, and a ledger that read them beside it compared two
// different fights: the Rogue's 15-point rotation logged 57,304 on three
// dummies and 52,894 on the one it pressed, and Acidic Splatter's row was two
// thirds neighbour (40 of its 60 hits). So a read for one source on one unit
// can be held to the instance being fought, and that is a fact per MOMENT,
// because in a pull it changes (three units killed in turn are three
// instances):
//
//   * a `press` row names it - the probe writes the hero's target in the
//     target column as `T:<unit>#<n>` (`T:` alone, `Point` and `#-1` name
//     nothing and are skipped);
//   * a held base-attack chain writes no press row, so a base attack of the
//     source's that lands on the unit names it too - unless that same swing
//     also landed on the instance already being fought (a cleave), which
//     changes nothing.
//
// The later of the two stands, a press first when both fall in one
// millisecond. It is followed from the top of the log, not from the window's
// first row (a window cut out of a sitting opens mid-fight), and a `session`
// row forgets it. A row that falls before anything has named an instance is
// kept: nothing says it was not on the one being fought. What is not kept is
// counted, per instance, in `leftOut`.
//
// Returns the tallies plus the read receipt, so a caller can see how much of
// the file was actually consumed and how much was unattributed - and, when
// the read was for ONE source, `foreign`: which other players landed rows,
// in the same window, on the very target instances this source hit. A
// capture is everything the client saw - the 2026-10-13 dummy sessions were
// recorded in a town and hold some 130 other handles - and none of those
// rows is this source's damage. The ones on ITS targets are still worth a
// word: whatever such a player put on the target was there for this
// source's hits too.
// How long after a press named at another unit one of its own hit rows on
// the target still says the press struck the target (`fought`, `away`).
export const AWAY_STRUCK_MS = 1500;

export async function aggregate(path, {
  source = null,
  target = null,
  event = 'inflict',
  groupBy = 'skill',
  gapCeilMs = 30_000,
  since = null,
  until = null,
  windows = null,
  instance = null,
  follow = null,
  // The statuses a summon's hits lay, for naming them (`hitAttributor`).
  marks = null,
  // What each skill can deal, so a number is never named after a skill that
  // cannot deal its type (`hitAttributor`).
  affinities = null,
  // A throw of the build's that bounces in a ground, for naming its passes
  // (`hitAttributor`).
  bounces = null,
  // A status of the build's caught off a throw and spent a volley at a time
  // ({ from, status }: sim.mjs `catchVolleys`), for counting what the
  // window's own rows say of it (`catchVolleys` below).
  catchVolleys = null,
} = {}) {
  if ((instance || follow) && !source) throw new Error('capture: aggregate() holds rows to an instance for one source only');
  if (follow && !target) throw new Error('capture: aggregate() follows the fought instance of one target unit');
  const groups = new Map();
  let matched = 0;
  let unattributed = 0;
  // Other players' rows that pass every filter but the source one, kept per
  // target INSTANCE until the end - which instances count is only known once
  // the source's own rows are in - with each row's time and amount: what
  // counts is a row that landed while the source was fighting that instance.
  const foreign = new Map();   // "handle	instance" -> { source, target, rows: [[ts, amount]] }
  const hitInstances = new Set();
  // WHILE THE SOURCE FOUGHT IT: per instance, the stretches of the source's
  // own matched rows on it, a gap of more than `gapCeilMs` ending one (the
  // break the time in play is taken on). Another player's row within that
  // gap of a stretch is in it: a hit 100 ms after the source's last one in
  // the window landed on the unit the source was fighting. An instance id
  // the game hands out again is another unit: Emsei's Crabgantua#1 of
  // 2026-11-28 was Emsey's hours later in the same log, and a window left
  // open to the end of the log read all 1 567 of Emsey's rows on it as
  // company.
  const foughtSpans = new Map();    // instance -> [[from, to], ...]
  const foughtAt = (inst, ts) => {
    const l = foughtSpans.get(inst) ?? [];
    const last = l[l.length - 1];
    if (last && ts - last[1] <= gapCeilMs) last[1] = Math.max(last[1], ts);
    else l.push([ts, ts]);
    foughtSpans.set(inst, l);
  };
  const inWindows = windowTest(windows);
  // The span of what matched - the window a caller actually read, which is
  // what captureEra needs when `until` was left open.
  let firstTs = null;
  let lastTs = null;
  // The level the matched rows' TARGETS stood at, as the probe logged it
  // (`tlvl`, v7 on): level -> rows. It is the one place where the unit row,
  // the difficulty and a spawner's own level are already resolved, so a
  // caller pricing a window can stand its target where the game stood it
  // instead of where a row or a guess would. Rows older than v7 carry none.
  const targetLevels = new Map();
  // The source's rows on another instance than the one named or followed.
  const leftOut = new Map();   // instance -> { target, hits, total }
  const leave = (r) => {
    const e = leftOut.get(r.target) ?? { target: r.target, hits: 0, total: 0 };
    e.hits++; e.total += r.amount ?? 0;
    leftOut.set(r.target, e);
  };
  // TIME IN PLAY: the sum of the gaps between consecutive matched rows inside
  // one window range, a gap longer than `gapCeilMs` being a break and not
  // play. On a window that is one sitting it is the time from the first hit
  // to the last; over three windows it is the three such spans added, with
  // nothing for the pauses between them. It is the clock a rate is taken on.
  const ranges = (windows ?? []).map((w) => [w.from ?? -Infinity, w.to ?? Infinity]);
  const rangeOf = (ts) => {
    for (let i = 0; i < ranges.length; i++) if (ts >= ranges[i][0] && ts <= ranges[i][1]) return i;
    return -1;
  };
  let activeMs = 0;
  let prevTs = null;
  let prevRange = -1;
  // The instance being fought (`follow`), and the rows of the moment being
  // read: they are filed once the whole millisecond is in, because the row
  // that names the instance can sit after a hit it decides.
  let fought = null;
  let momentTs = null;
  let momentPress = null;
  let momentBase = [];
  let pending = [];
  // ...and the source's PRESSES, each filed to the instance being fought
  // when its moment settles - a press that names one (`T:<unit>#<n>`) names
  // it, an unnamed one is the fought instance's - inside the window read:
  // instance -> [{ ts, id }]. Each instance's own presses, for a window of
  // many replayed one instance at a time. A press that names another unit's
  // instance (an add's) is filed to the fought one all the same: whatever it
  // struck, it spent the hero's cooldown and changed the hero's state.
  // MEASURED on the owner's twelve boss windows of build 26954612: leaving
  // out the ones whose own hit rows (`hit`) all landed elsewhere brought
  // Emsey's per-hit error from 6.01% to 5.66% and took Emsei's from 6.96%
  // to 7.56%, so the one rule that helps both is to keep them. They are
  // kept as made AWAY (`fought`): played for the hero's side alone.
  const pressesOf = new Map();
  let momentPresses = [];
  // ...and, per instance, when a link of the source's chain struck it (the
  // client's `hit` row of a link, `follow.isSwing`, which names the
  // instance), inside the window read: the cadence the hero swung at, and
  // the swings that were that instance's where several were fought at once.
  const swingHits = new Map();
  // ...and the link each of those hits names, beside it (`swingLinks`: [ts, link]).
  const swingLinks = new Map();
  // ...and the source's hit rows on any instance of the target, skill by
  // skill (skill -> [ts]), to tell a press named at another unit that
  // struck the target all the same; and its link hits on other units
  // ([ts, link]): the swings the hero made at the window's other units.
  const targetHits = new Map();
  const awayLinks = [];
  // A PRESS'S OWN HIT ROWS are its skill's, and those of every skill its
  // press plays (`follow.dealtUnder(id)`: the build's follow-ups of it,
  // bench verify). Judgment deals nothing under its own id: what it strikes
  // with is the prayers it releases, logged as Prayer: Smite. On Emsei's
  // Crabgantua window of 2026-11-28 ten of her 61 Judgments named a crab
  // summon, and the Smite of nine of them struck Crabgantua all the same -
  // filed as made away, the replay kept those nine Smites off the boss and
  // read the line -17.2% where it reads -1.7% with them.
  const ownIds = (id) => follow?.dealtUnder?.(id) ?? [id];
  // A PRESS THAT NAMES NO UNIT (`T:<unit>#-1`, `T:` on the v14 probe): the
  // game chose its target, and the press's own first hit row (its skill,
  // within AWAY_STRUCK_MS) says which. Struck on an instance of the target,
  // the press is that instance's and the hero is fighting it from there
  // (filed to it, and the fought instance turns to it as a press named at
  // it would turn it); struck on other units only, it was made away; struck
  // on nothing (a self-buff), it stays the fought instance's. Emsey's
  // Shadowstep is the row: on her public Crabgantua sessions of 2026-11-29
  // 20 and 22 of her presses of it named no unit, and every one teleported
  // her to the Crabgantua she named next - the opener of that instance's
  // fight - while the read filed the press to the one before, played it
  // against that one, and left its hit out. Waiting: the presses, oldest first.
  const unnamed = [];
  const homeOf = new Map();
  // WHERE A PRESS'S CAST ENDED ON ITS OWN ROW (`endTs`): the first skill_end
  // row of the hero's that names the skill after her latest press of it. A
  // cast a press interrupts writes none, so its end is the next press's.
  // The row names her as its target and no source. (sim.mjs, A CAST THE
  // HERO MOVED OUT OF; bin/bench.mjs reads the same rows for a plain replay.)
  const lastPressOf = new Map();
  // ...and the presses made while nothing was being fought (`fought` null:
  // before the window's first instance, or after a session row), filed to
  // no instance unless one of their own hits files them (`unfiled`):
  // verify.mjs instanceFights carries each into the stretch it falls in or
  // the next one that opens within a break.
  const unfiled = [];
  // ...and every row of damage on a fought instance, the source's and other
  // players': instance -> [[ts, amount, 1 for the source's own]].
  const damageOn = new Map();

  const keyOf = (r) => {
    switch (groupBy) {
      case 'source': return r.source;
      case 'target': return archetype(r.target);
      case 'source+skill': return `${r.source}\t${r.skill}`;
      case 'skill': return r.skill;
      default: throw new Error(`capture: unknown groupBy "${groupBy}"`);
    }
  };

  // ...and the same clock per target INSTANCE the source hit: the time in
  // play on each, its first hit to its last, breaks left out.
  const instancePlay = new Map();   // instance -> { ms, hits, prevTs, prevRange }
  const take = (r) => {
    if (source) { hitInstances.add(r.target); if (r.ts != null) foughtAt(r.target, r.ts); }
    if (follow && r.ts != null) (damageOn.get(r.target) ?? damageOn.set(r.target, []).get(r.target)).push([r.ts, r.amount ?? 0, 1]);
    if (source && r.ts != null) {
      const e = instancePlay.get(r.target) ?? { ms: 0, hits: 0, prevTs: null, prevRange: -1 };
      const range = rangeOf(r.ts);
      if (e.prevTs !== null && range === e.prevRange) {
        const d = r.ts - e.prevTs;
        if (d >= 0 && d <= gapCeilMs) e.ms += d;
      }
      e.hits++; e.prevTs = r.ts; e.prevRange = range;
      instancePlay.set(r.target, e);
    }

    matched++;
    if (r.ts != null) {
      if (firstTs === null || r.ts < firstTs) firstTs = r.ts;
      if (lastTs === null || r.ts > lastTs) lastTs = r.ts;
      const range = rangeOf(r.ts);
      if (prevTs !== null && range === prevRange) {
        const d = r.ts - prevTs;
        if (d >= 0 && d <= gapCeilMs) activeMs += d;
      }
      prevTs = r.ts; prevRange = range;
    }
    const k = keyOf(r);
    let t = groups.get(k);
    if (!t) { t = new Tally(k); groups.set(k, t); }
    t.add(r, { gapCeilMs });

    const x = parseExtra(r.extra);
    if (x.affinity) {
      t.affinities.add(x.affinity);
      let sub = t.byAffinity.get(x.affinity);
      if (!sub) { sub = new Tally(x.affinity); t.byAffinity.set(x.affinity, sub); }
      sub.add(r, { gapCeilMs });
      sub.affinities.add(x.affinity);
    }
    t.targets.add(archetype(r.target));
    t.sources.add(r.source);
    const lv = num(x.tlvl ?? '');
    if (lv !== null) targetLevels.set(lv, (targetLevels.get(lv) ?? 0) + 1);
  };
  // Close the moment: settle which instance is being fought, then file the
  // rows that were waiting on it.
  const settle = () => {
    if (momentPress) fought = momentPress;
    else if (momentBase.length && (fought === null || !momentBase.includes(fought))) fought = momentBase[0];
    for (const r of pending) {
      if (fought === null || r.target === fought) take(r); else leave(r);
    }
    if (fought !== null) {
      for (const p of momentPresses) {
        (pressesOf.get(fought) ?? pressesOf.set(fought, []).get(fought)).push(p);
        if (p.named == null) homeOf.set(p, fought);
      }
    } else unfiled.push(...momentPresses);
    momentPress = null; momentBase = []; pending = []; momentPresses = [];
  };
  // What a row says about the instance being fought, whatever the window and
  // the event filter make of the row afterwards.
  const track = (r) => {
    if (r.ts !== momentTs) { settle(); momentTs = r.ts; }
    if (r.event === 'session') { fought = null; return; }
    if (r.event === 'skill_end' && r.target === source && r.ts != null) {
      const p = lastPressOf.get(r.skill);
      if (p && p.endTs == null && r.ts >= p.ts) p.endTs = r.ts;
      return;
    }
    if (r.source !== source) return;
    if (r.event === 'press') {
      const m = /^T:(.+#\d+)$/.exec(r.target ?? '');
      if (m && archetype(m[1]) === target) momentPress = m[1];
      if (r.ts != null && (since === null || r.ts >= since) && (until === null || r.ts <= until) && inWindows(r.ts)) {
        const p = { ts: r.ts, id: r.skill, ...(m ? { named: m[1] } : {}) };
        momentPresses.push(p);
        lastPressOf.set(r.skill, p);
        if (!m) unnamed.push(p);
      }
    } else if (r.event === 'inflict' && archetype(r.target) === target && follow.isBaseAttack(r.skill)) {
      momentBase.push(r.target);
    } else if (r.event === 'hit' && r.ts != null && r.target
      && (since === null || r.ts >= since) && (until === null || r.ts <= until) && inWindows(r.ts)) {
      while (unnamed.length && r.ts - unnamed[0].ts > AWAY_STRUCK_MS) unnamed.shift();
      // (The latest press of the skill before the hit is the one it is of.)
      const w = r.skill && r.target !== source ? unnamed.findLastIndex((p) => ownIds(p.id).includes(r.skill) && r.ts >= p.ts) : -1;
      // (A hit on another unit only marks the press: an area's next hit may
      // still be the target's, as for a press named at another unit.)
      if (w >= 0 && archetype(r.target) !== target) {
        if (/#\d+$/.test(r.target)) unnamed[w].elsewhere ??= r.target;
      } else if (w >= 0) {
        const [p] = unnamed.splice(w, 1);
        p.struckTarget = true;
        const home = homeOf.get(p);
        if (home !== r.target) {
          // (Filed already: moved. Still in this moment: filed where the
          // moment's fought instance turns, below. Filed nowhere - nothing
          // was being fought when it was pressed: filed here.)
          if (home != null) {
            const list = pressesOf.get(home);
            const i = list.indexOf(p);
            if (i >= 0) list.splice(i, 1);
          }
          if (home != null || !momentPresses.includes(p)) {
            (pressesOf.get(r.target) ?? pressesOf.set(r.target, []).get(r.target)).push(p);
            homeOf.set(p, r.target);
            const k = unfiled.indexOf(p);
            if (k >= 0) unfiled.splice(k, 1);
          }
          p.refiled = true;
          momentPress = r.target;
        }
      }
      if (archetype(r.target) === target) {
        if (r.skill) (targetHits.get(r.skill) ?? targetHits.set(r.skill, []).get(r.skill)).push(r.ts);
        if (follow.isSwing?.(r.skill)) {
          (swingHits.get(r.target) ?? swingHits.set(r.target, []).get(r.target)).push(r.ts);
          (swingLinks.get(r.target) ?? swingLinks.set(r.target, []).get(r.target)).push([r.ts, r.skill]);
        }
      } else if (r.target !== source && /#\d+$/.test(r.target) && follow.isSwing?.(r.skill)) awayLinks.push([r.ts, r.skill, r.target]);
    }
  };

  // THE SUMMON'S OWN CASTS, by their skill_end rows in the window (`marks.unit`,
  // skills.mjs `sparkGolemOf`): where a replay plays them (sim.mjs, A
  // REPLAYED GOLEM).
  const summonCasts = [];
  // THE TARGET'S OWN CASTS, by their skill_end rows in the window (the probe
  // writes the caster in the target column): which of its skills the unit
  // used, per skill id. A skill the data gates by difficulty says which one
  // the window was (verify.mjs `difficultyEvidence`).
  const targetCasts = new Map();
  // A STATUS CAUGHT OFF A THROW (`catchVolleys`), by the source's own rows in
  // the window: the throws it cast (the throw's skill_end rows, which the
  // probe writes with the caster in the target column), the catches (the
  // throw's hit row on its own caster: the step the hero walks into) and the
  // volleys its stacks threw (the status's step rows). MEASURED on Emsay's
  // six Storm fights of 2026-12-06 (build 27147161): 623 Spinning Crescent
  // ends and 194 hits of it on Emsay, against 192 rows that set Snowballs to
  // 3 (status_on, status_refresh or status_stacks at 3); 500 Snowballs
  // steps, against 506 rows that took one stack off - the counts verify
  // prices the window's shares from (verify.mjs catchVolleyShares). A log
  // with no `hit` row of the source's at all has none of its catches either
  // (probe v19 on build 27478629, whose onHit it could not hook: 94 catches,
  // no row): there they are the rows that set the status to what a catch
  // lays (`laid`), and the count says so (`by: 'stacks'`).
  const cvCount = (catchVolleys ?? []).filter((v) => v?.from && v?.status).map((v) => ({ from: v.from, status: v.status, casts: 0, catches: 0, volleys: 0 }));
  const cvLaid = (catchVolleys ?? []).filter((v) => v?.from && v?.status).map((v) => ({ laid: v.laid ?? null, sets: 0 }));
  let ownHitRows = 0;
  const receipt = await streamCapture(path, (r) => {
    if (cvCount.length && source && r.ts != null && r.skill && (since === null || r.ts >= since) && (until === null || r.ts <= until) && inWindows(r.ts)) {
      if (r.event === 'hit' && r.source === source) ownHitRows++;
      for (const [i, c] of cvCount.entries()) {
        if (r.skill === c.from && r.event === 'skill_end' && r.target === source) c.casts++;
        else if (r.skill === c.from && r.event === 'hit' && r.source === source && r.target === source) c.catches++;
        else if (r.skill === c.status && r.event === 'step' && r.source === source) c.volleys++;
        else if (r.skill === c.status && r.target === source && cvLaid[i].laid != null && r.stacks === cvLaid[i].laid
          && (r.event === 'status_on' || r.event === 'status_refresh' || r.event === 'status_stacks')) cvLaid[i].sets++;
      }
    }
    if (r.event === 'skill_end' && marks?.unit && r.ts != null && r.skill && archetype(r.target) === marks.unit
      && (since === null || r.ts >= since) && (until === null || r.ts <= until) && inWindows(r.ts)) summonCasts.push({ ts: r.ts, id: r.skill, row: r });
    if (r.event === 'skill_end' && target && r.ts != null && r.skill && archetype(r.target) === target
      && (since === null || r.ts >= since) && (until === null || r.ts <= until) && inWindows(r.ts)) {
      targetCasts.set(r.skill, (targetCasts.get(r.skill) ?? 0) + 1);
    }
    if (follow) track(r);
    if (event && r.event !== event) return;
    if (r.source === UNATTRIBUTED) { unattributed++; return; }
    if (target && archetype(r.target) !== target) return;
    // A capture is many hours of play across many builds. Comparing a model
    // against all of it compares one gear snapshot to every weapon the player
    // swapped through, and reads their whole back catalogue as missing
    // coverage. Windowing is not an optimisation here - it is what makes the
    // comparison mean anything.
    if (since !== null && r.ts < since) return;
    if (until !== null && r.ts > until) return;
    if (!inWindows(r.ts)) return;
    if (source && r.source !== source) {
      // Somebody else's row in the same window. A player handle carries no
      // instance suffix; a creature's name does, and a creature hitting back
      // is not company worth reporting.
      if (isPlayerHandle(r.source)) {
        const k = `${r.source}	${r.target}`;
        const f = foreign.get(k) ?? { source: r.source, target: r.target, rows: [] };
        f.rows.push([r.ts, r.amount ?? 0]);
        foreign.set(k, f);
      }
      return;
    }
    if (instance && r.target !== instance) { leave(r); return; }
    if (follow) { pending.push(r); return; }
    take(r);
  }, { marks: marks && source ? { ...marks, owner: source } : marks, affinities, bounces });
  if (follow) settle();
  // What a press filed to an instance is, as `fought` below hands it on.
  const filedAs = (p) => (p.named == null
    ? (p.elsewhere && !p.struckTarget ? { ...p, away: true, strayed: true, unit: p.elsewhere } : p)
    : archetype(p.named) === target ? p
    : ownIds(p.id).some((id) => (targetHits.get(id) ?? []).some((ts) => ts >= p.ts && ts <= p.ts + AWAY_STRUCK_MS)) ? { ...p, struck: true } : { ...p, away: true, unit: p.named });

  return {
    ...receipt,
    event,
    groupBy,
    matched,
    unattributed,
    firstTs,
    lastTs,
    // Time in play, in milliseconds (see `activeMs` above): the clock a rate
    // over these rows is taken on.
    activeMs,
    // The source's rows that passed every other filter and landed on another
    // instance than the one named (`instance`) or being fought (`follow`):
    // how many, how much, and on which, most damage first. Empty without
    // either option.
    leftOut: (() => {
      const instances = [...leftOut.values()].sort((a, b) => b.total - a.total || (a.target < b.target ? -1 : 1));
      return { hits: instances.reduce((n, x) => n + x.hits, 0), total: instances.reduce((n, x) => n + x.total, 0), instances };
    })(),
    targetLevels: loggedLevels(targetLevels, matched),
    // The target unit's own casts in the window, { skill: rows } (empty
    // without `target`).
    targetCasts: Object.fromEntries(targetCasts),
    // ...and, for each status caught off a throw asked for (`catchVolleys`),
    // the window's throws cast, catches and volleys: [{ from, status, casts,
    // catches, volleys }] (empty without it).
    catchVolleys: cvCount.map((c, i) => (!ownHitRows && cvLaid[i].sets ? { ...c, catches: cvLaid[i].sets, by: 'stacks' } : c)),
    // The target INSTANCES the source's own rows landed on ("Dummy#2180"),
    // when one source was asked for.
    instances: [...hitInstances],
    // ...and the time in play on each of them (`activeMs`'s clock, per
    // instance), most first.
    instancePlay: [...instancePlay].map(([instance, e]) => ({ instance, ms: e.ms, hits: e.hits }))
      .sort((a, b) => b.ms - a.ms || (a.instance < b.instance ? -1 : 1)),
    // ...and, with `follow`, each instance's stretches of play (its rows, a
    // break of more than `gapCeilMs` ending one: [from, to] in ms) and the
    // presses filed to it, in time order. Empty without `follow`.
    // A press named at a unit of another kind than the target (an add's,
    // `T:<unit>#<n>`) is `away` unless one of its own hit rows (its skill's
    // or a follow-up's, `ownIds`; `hit`) landed on an instance of the target within AWAY_STRUCK_MS of
    // it: it was made at the other unit, and what it struck was not the
    // target (verify.mjs `windowFight`, sim.mjs `policy.lastAway`).
    // (A press that named no unit was filed where its own first hit on the
    // target struck, as it was read - `unnamed` above - and is away where
    // its own hits in that time struck other units only.)
    fought: follow ? [...foughtSpans].map(([instance, spans]) => ({ instance, spans: spans.map((x) => [...x]),
      presses: (pressesOf.get(instance) ?? []).map(filedAs).sort((a, b) => a.ts - b.ts) }))
      .sort((a, b) => a.spans[0][0] - b.spans[0][0]) : [],
    // ...and the presses filed to none of them, made while nothing was being
    // fought (`unfiled` above), read the same way, in time order.
    unfiled: follow ? unfiled.map(filedAs).sort((a, b) => a.ts - b.ts) : [],
    // ...and the summon's casts by their ends ({ ts, id }, in time order;
    // empty without `marks.unit`), each `away` where it dealt nothing to the
    // target read: the numbers the reader tied to its end (`summonEnd`) all
    // landed on another unit - it was cast at an add - or none did, where
    // the reader ties ends at all (`marks.lands`, and the source whose
    // numbers they are). MEASURED on Emsay's two Crabgantua fights of
    // 2026-12-06 (build 27147161): of 740 Spark Bolt ends, 433 tied to a
    // number on the boss, 137 to one on an add only, 170 to none - and of
    // those 170, 141 had no Spark Bolt number on any unit in the 2 s after
    // them and the rest only the next cast's (a tied end's number lands 40 ms
    // before to 500 ms after it); see sim.mjs, A REPLAYED GOLEM.
    summonCasts: summonCasts.sort((a, b) => a.ts - b.ts).map(({ ts, id, row }) => {
      const landed = row.landedOn ? [...row.landedOn] : [];
      const tying = !!target && !!source && (marks?.lands?.length ?? 0) > 0;
      return { ts, id, away: tying && !landed.some((t) => archetype(t) === target) };
    }),
    // ...and the source's link hits on each instance, in time order
    // ({ instance: [ts] }; empty without `follow.isSwing`).
    swingHits: follow ? Object.fromEntries([...swingHits].map(([k, l]) => [k, l.sort((a, b) => a - b)])) : {},
    swingLinks: follow ? Object.fromEntries([...swingLinks].map(([k, l]) => [k, l.sort((a, b) => a[0] - b[0])])) : {},
    // ...and its link hits on units of other kinds than the target (not on
    // itself), in time order: [[ts, link]] (empty without `follow.isSwing`).
    awaySwings: follow ? awayLinks.sort((a, b) => a[0] - b[0]) : [],
    // ...and, with `follow`, every row of damage on each fought instance,
    // other players' among them, in time order: { instance: [[ts, amount,
    // 1 for the source's own or 0]] }.
    damageOn: follow ? (() => {
      for (const f of foreign.values()) {
        const l = damageOn.get(f.target);
        if (l) for (const [ts, amount] of f.rows) if (ts != null) l.push([ts, amount, 0]);
      }
      const out = {};
      for (const [inst, l] of damageOn) out[inst] = l.sort((a, b) => a[0] - b[0]);
      return out;
    })() : {},
    // Other players' rows on the target instances the source itself hit in
    // this read, landed while the source was fighting each (`foughtSpans`;
    // a row or a fight with no time counts, as it always did), per player,
    // most rows first. Empty when no source was asked for: with nobody
    // singled out, nobody is "other".
    foreign: (() => {
      const by = new Map();
      for (const f of foreign.values()) {
        if (!hitInstances.has(f.target)) continue;
        const spans = foughtSpans.get(f.target) ?? [];
        let hits = 0, total = 0;
        for (const [ts, amount] of f.rows) {
          if (ts != null && spans.length && !spans.some(([a, b]) => ts >= a - gapCeilMs && ts <= b + gapCeilMs)) continue;
          hits++; total += amount;
        }
        if (!hits) continue;
        const e = by.get(f.source) ?? { source: f.source, hits: 0, total: 0 };
        e.hits += hits; e.total += total;
        by.set(f.source, e);
      }
      return [...by.values()].sort((a, b) => b.hits - a.hits || (a.source < b.source ? -1 : 1));
    })(),
    groups: [...groups.values()]
      .map((t) => t.report())
      .sort((a, b) => b.total - a.total),
  };
}

// What a set of skills and statuses left in one actor's rows - the evidence a
// build fact the probe could not read can still be recovered from.
//
//   source         the actor (exact handle)
//   since, until   the span read, inclusive, either end null for open
//   skills         ids to count `inflict` rows of, with the actor as source
//   statuses       ids to follow on the actor: how often each was applied to
//                  it, and by how many stacks AT A TIME
//
// A status applied by several instances of one mechanic at once arrives as
// that many stack rows in one millisecond (the 2026-10-13 Mage's three Power
// conduits: `status_on` at 2 and `status_stacks` 3 on the first trigger,
// then 4, 5, 6 together on the next), so the gain per moment is kept as a
// histogram: `perEvent` is the commonest gain, and a gain cut short by the
// cap is simply a rarer one. Rows within 5 ms are one moment.
export async function mechanicEvidence(path, { source, since = null, until = null, skills = [], statuses = [] } = {}) {
  const hits = new Map(skills.map((id) => [id, 0]));
  const st = new Map(statuses.map((id) => [id, { cur: 0, base: 0, at: null, gains: new Map() }]));
  const close = (e) => {
    if (e.at === null) return;
    const gain = e.cur - e.base;
    if (gain > 0) e.gains.set(gain, (e.gains.get(gain) ?? 0) + 1);
    e.at = null;
  };
  await streamCapture(path, (r) => {
    if (since !== null && r.ts < since) return;
    if (until !== null && r.ts > until) return;
    if (r.event === 'inflict') {
      if (r.source === source && hits.has(r.skill)) hits.set(r.skill, hits.get(r.skill) + 1);
      return;
    }
    if (r.target !== source) return;
    const e = st.get(r.skill);
    if (!e) return;
    if (r.event === 'status_off') { close(e); e.cur = 0; return; }
    if ((r.event !== 'status_on' && r.event !== 'status_stacks') || r.stacks === null) return;
    if (e.at === null || r.ts - e.at > 5) { close(e); e.at = r.ts; e.base = e.cur; }
    e.cur = r.stacks;
  });
  const out = { hits: Object.fromEntries(hits), statuses: {} };
  for (const [id, e] of st) {
    close(e);
    const events = [...e.gains.values()].reduce((a, b) => a + b, 0);
    const perEvent = events
      ? [...e.gains.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0] : null;
    out.statuses[id] = { events, perEvent, gains: Object.fromEntries(e.gains) };
  }
  return out;
}

// What a pool of one actor stood at when a span opens: the first row in it
// that says. The probe writes a hero's Rage and Spark on every `press` row
// and every `go_state` row (the actor is the source of the first and the
// target of the second), as `<key>=<value>` in `extra`.
//
// Returns { value, ts } or null when no row of the actor in the span carries
// the key.
export async function poolAt(path, { source, since = null, until = null, key } = {}) {
  let found = null;
  await streamCapture(path, (r) => {
    if (found) return;
    if (since !== null && r.ts < since) return;
    if (until !== null && r.ts > until) return;
    if (!((r.event === 'press' && r.source === source) || (r.event === 'go_state' && r.target === source))) return;
    const v = num(parseExtra(r.extra)[key] ?? '');
    if (v !== null) found = { value: v, ts: r.ts };
  });
  return found;
}

// The frame one actor was played at, off its own state rows: every time the
// hero goes Free and its next Skill state follows within `heldMs`, the gap is
// the Free state the client spends before any action - one frame of the
// sitting (damage.mjs `frameCost` has the read). A longer gap is the player
// waiting, not the frame. The probe writes `go_state` with the actor as
// target; a `session` row (a new boot) breaks a pair.
//
//   windows   [{ from, to }] in epoch ms (either end null for open), or null
//             for the whole log
//
// Returns { n, meanMs, medianMs, sitting } - n 0 and nulls when the rows hold
// no pair. `sitting` is the same over every boot sitting (from one `session`
// row to the next) that the window touches, whole: the frame a window too
// short to read its own was played at, since a frame belongs to the machine
// and the sitting rather than to one block of it.
export async function freeFrame(path, { source, windows = null, heldMs = 60 } = {}) {
  const gaps = [];
  const sittings = [];
  let cur = { gaps: [], touched: false };
  sittings.push(cur);
  let freeAt = null;
  const inside = (ts) => !windows || windows.some((w) => ts >= (w.from ?? -Infinity) && ts <= (w.to ?? Infinity));
  await streamCapture(path, (r) => {
    if (r.event === 'session') { freeAt = null; cur = { gaps: [], touched: false }; sittings.push(cur); return; }
    if (!cur.touched && inside(r.ts)) cur.touched = true;
    if (r.event !== 'go_state' || r.target !== source) return;
    const state = parseExtra(r.extra).state;
    if (state === 'Free') { freeAt = r.ts; return; }
    if (state === 'Skill' && freeAt !== null) {
      const gap = r.ts - freeAt;
      if (gap >= 0 && gap < heldMs) {
        cur.gaps.push(gap);
        if (inside(r.ts) && inside(freeAt)) gaps.push(gap);
      }
    }
    freeAt = null;
  });
  const stats = (list) => {
    if (!list.length) return { n: 0, meanMs: null, medianMs: null };
    const sorted = [...list].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return {
      n: list.length,
      meanMs: list.reduce((a, b) => a + b, 0) / list.length,
      medianMs: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    };
  };
  return { ...stats(gaps), sitting: stats(sittings.filter((x) => x.touched).flatMap((x) => x.gaps)) };
}

// What one actor had set going when a span OPENS: its presses before that
// moment, and the statuses it had applied that were still up at it.
//
// A window cut out of a recorded sitting does not begin with nothing. The
// 2026-10-13 Rogue's "basics" blocks open one to seven seconds after a
// rotation, with Lethal Poison still ticking on the dummy for the whole block,
// and the Warrior's second login opens half a second after a Rampage press
// whose hit lands inside it. Rows like those were dealt in the window by
// something that happened before it, and the log says what.
//
//   source    the actor (exact handle)
//   at        the opening, epoch ms; rows at or after it are not read - but
//             for a combat log's initial[] statuses, which stood before
//             its first row (`initial: true` on the entry)
//   wearers   keep only statuses worn by the actor itself or by one of these
//             target instances ("Dummy#2180" - the ones the window's own rows
//             hit, `aggregate().instances`); null keeps every wearer
//
// How a status reaches the log: `status_on` carries the applier as source and
// the wearer as target, with the duration in `extra` (`dur=`, 0 for a status
// with no clock); `status_refresh`, `status_stacks` and `status_off` carry the
// wearer alone (`refresh_dur=` restarts the clock from the refresh). A status
// stands at the opening when the actor applied it and neither a `status_off`,
// a `status_stacks` to 0 nor its own clock has ended it since. A `session`
// row is a new boot of the game: nothing the log held standing before it is
// known to stand after it (the first 2026-10-13 session left dose markers
// with no clock on dummies the second never saw), so both lists start over.
//
// Returns { lastPress: { skill, ts } | null, pressed: { <skill>: last ts },
// standing: [{ status, wearer, self, since, lastAt, stacks, expires, initial? }] } -
// `expires` null for a status with no clock.
// THE SWINGS OF A WINDOW, WITH WHAT STOOD ON EACH: every ordinary hit of
// `source` on `target` (a unit id) that the reader names one of `swings` (the
// base-attack links), with the statuses its target and the source wore when
// it landed - for reading which side of the target a swing landed on
// (verify.mjs `sideShare`). A status the probe writes on an instance it has
// not resolved yet (`#-1`: half of Death Mark's on 2026-11-28) is the next
// instance of that unit the source hits, until that instance's own row ends
// it.
// A swing is a row the probe marks `attack=1` (v12 on, the PTR's damage RPC).
// The public branch's damage row carries no attack flag: the server names the
// skill itself (`step=` on the row), so a row it names after a base-attack
// link is that link's swing - each of Emsey's four dagger links lands from
// one step, step 2 on all 1 020 of their rows on 2026-11-29.
export async function swingStates(path, { source, target, windows = null, swings, affinities = null } = {}) {
  const inWindows = windowTest(windows);
  const worn = new Map();       // wearer -> Map(status -> stacks)
  const pending = new Map();    // unit -> Map(status -> stacks)
  const on = (w) => { let m = worn.get(w); if (!m) worn.set(w, (m = new Map())); return m; };
  const out = [];
  await streamCapture(path, (r) => {
    if (r.event === 'status_on' || r.event === 'status_refresh' || r.event === 'status_stacks') {
      const n = r.stacks === '' || r.stacks == null ? 1 : Number(r.stacks);
      if (r.event === 'status_on' && /#-1$/.test(r.target ?? '')) {
        const u = archetype(r.target);
        if (!pending.has(u)) pending.set(u, new Map());
        pending.get(u).set(r.skill, n);
        return;
      }
      if (r.event === 'status_stacks' && n === 0) on(r.target).delete(r.skill);
      else on(r.target).set(r.skill, n);
      return;
    }
    if (r.event === 'status_off') { on(r.target).delete(r.skill); return; }
    if (r.event !== 'inflict') return;
    const p = pending.get(archetype(r.target));
    if (p?.size && r.source === source) { for (const [k, v] of p) on(r.target).set(k, v); p.clear(); }
    if (r.source !== source || archetype(r.target) !== target || !swings.has(r.skill)) return;
    if (r.ts == null || !inWindows(r.ts) || (r.crit && r.crit !== '0')) return;
    const x = parseExtra(r.extra);
    if (x.attack !== '1' && !(x.attack === undefined && x.step !== undefined)) return;
    out.push({ ts: r.ts, skill: r.skill, amount: Number(r.amount), target: new Map(on(r.target)), self: new Map(on(source)) });
  }, { affinities });
  return out;
}

export async function openingState(path, { source, at, wearers = null } = {}) {
  let lastPress = null;
  const pressed = {};
  const up = new Map();     // "wearer\tstatus" -> entry
  const seconds = (v) => { const n = num(v ?? ''); return n !== null && n > 0 ? n : null; };
  const worn = wearers ? new Set(wearers) : null;
  await streamCapture(path, (r) => {
    // (A status of a combat log's initial[] stood before its recording
    // opened, and so at an opening at or before its row - see initialTagged.)
    const initial = isInitialRow(r);
    if (r.ts === null || (r.ts >= at && !initial)) return;
    if (r.event === 'session') {
      up.clear(); lastPress = null;
      for (const k of Object.keys(pressed)) delete pressed[k];
      return;
    }
    if (r.event === 'press') {
      if (r.source !== source) return;
      lastPress = { skill: r.skill, ts: r.ts };
      pressed[r.skill] = r.ts;
      return;
    }
    if (!r.event || !r.event.startsWith('status_')) return;
    const key = `${r.target}\t${r.skill}`;
    if (r.event === 'status_on') {
      if (r.source !== source) return;
      const x = parseExtra(r.extra);
      // (`ok=1` on every one of the 43,676 `status_on` rows of the 2026-10-13
      // log. A 0 has not been seen; it is read as an application that did
      // not take.)
      if (x.ok === '0') return;
      if (worn && r.target !== source && !worn.has(r.target)) return;
      const dur = seconds(x.dur);
      // Applied again while still up, it has stood since the first time.
      const prev = up.get(key);
      const still = prev && (prev.expires === null || prev.expires > r.ts);
      up.set(key, {
        status: r.skill, wearer: r.target, self: r.target === source,
        since: still ? prev.since : r.ts, lastAt: r.ts, stacks: r.stacks, expires: dur === null ? null : r.ts + dur * 1000,
        // Standing since before the log opens (its initial[]): `since` is
        // then where the log starts, not when it was applied.
        ...(initial || (still && prev.initial) ? { initial: true } : {}),
      });
      return;
    }
    const e = up.get(key);
    if (!e) return;
    if (r.event === 'status_off' || (r.event === 'status_stacks' && r.stacks === 0)) { up.delete(key); return; }
    if (r.event === 'status_stacks') { if (r.stacks !== null) e.stacks = r.stacks; return; }
    if (r.event === 'status_refresh') {
      const again = seconds(parseExtra(r.extra).refresh_dur);
      e.lastAt = r.ts;
      if (r.stacks !== null) e.stacks = r.stacks;
      if (again !== null) e.expires = Math.max(e.expires ?? 0, r.ts + again * 1000);
    }
  });
  const standing = [...up.values()].filter((e) => e.expires === null || e.expires > at)
    .sort((a, b) => b.lastAt - a.lastAt);
  return { lastPress, pressed, standing };
}

// One actor's STRETCHES OF PLAY inside a window, and what each pressed.
//
// A span of a capture is rarely one fight. The 2026-10-13 Warrior's first
// snapshot stands over 6,716 seconds that hold sixty seconds of the chain
// alone, eight skills pressed one at a time, a held skill at three charge
// levels and a rotation - and a ledger over all of it compares each skill's
// mean with ONE model fight that presses everything the span pressed
// anywhere. Before a per-hit delta on such a span is read as a formula, the
// reader has to know the span was not played alike; this is what says so.
//
//   source    the actor (exact handle)
//   target    count only damage rows on this archetype (null: any target)
//   windows   [{ from, to }] as `aggregate` takes them (null: the whole log)
//   gapMs     a stretch ends where neither a damage row nor a press of the
//             actor was logged for longer than this. Thirty seconds is the
//             file's own line between cadence and a break (`aggregate`'s
//             gapCeilMs); it is a way to count, not a fact about the game.
//
// Returns { stretches: [{ startTs, endTs, hits, skills: { id: rows },
// pressed: { id: presses } }] } in time order. Press rows exist from the
// probe that writes them; on an older log every stretch has none.
export async function stretches(path, { source, target = null, windows = null, gapMs = 30_000 } = {}) {
  if (!source) throw new Error('capture: stretches() needs a source');
  const inWindows = windowTest(windows);
  const out = [];
  let cur = null;
  await streamCapture(path, (r) => {
    if (r.source !== source || r.ts === null || !inWindows(r.ts)) return;
    const hit = r.event === 'inflict' && (!target || archetype(r.target) === target);
    const press = r.event === 'press';
    if (!hit && !press) return;
    if (!cur || r.ts - cur.endTs > gapMs) {
      cur = { startTs: r.ts, endTs: r.ts, hits: 0, skills: {}, pressed: {} };
      out.push(cur);
    }
    cur.endTs = r.ts;
    if (hit) { cur.hits++; cur.skills[r.skill] = (cur.skills[r.skill] ?? 0) + 1; }
    else cur.pressed[r.skill] = (cur.pressed[r.skill] ?? 0) + 1;
  });
  return { stretches: out };
}

// THE HITS A STATUS STOOD AT, inside a window: one the ACTOR wears (`on:
// 'self'`, the default), or one on the target each hit landed on (`on:
// 'target'`). A ledger over a window recorded block by block compares the
// model's one fight - which presses a self-buff whenever it is ready - with
// hits most of which no such buff stood at: the 2026-10-13 Warrior's default
// window holds Battle Shout on 6-7% of her base attacks' hits, where a fight
// pressing it on its cooldown holds it about 15% of the time. And a rider
// gated on a control on the target (Domination) is paid on the hits a
// control stood at, which the window holds in its own mix. This counts, for
// each status named, how many of the actor's damage rows landed while it
// stood - in all, and skill by skill.
//
//   source    the actor (exact handle) - the hitter, and on 'self' the wearer
//   target    count only damage rows on this archetype (null: any target)
//   windows   [{ from, to }] as `aggregate` takes them (null: the whole log)
//   statuses  the status ids to follow
//   groups    { <name>: [ids] } - ids followed as ONE status as well: a hit
//             at which any of them stood is one hit of the group, however
//             many stood (a status its script swaps for a twin on a roll is
//             worn as either - Mystic Empowerment with Cosmic Singularity)
//   on        'self': the actor's own statuses (applied by anyone to the
//             actor); 'target': the statuses on the instance each hit lands
//             on, whoever applied them - the game's own question
//             (isCrowdControlled asks the target, not who controlled it)
//
// A status stands from its `status_on` (an application the row says did not
// take, `ok=0`, never) until its `status_off` or a `status_stacks` to 0 ends
// it - the game's own word, which can come after its clock: a script that
// lengthens a standing status (extendStatusDuration) writes no row of its
// own, and the 2026-10-13 Mage's 15 s Mystic Empowerment, which Mystic
// Continuum lengthens each time a weapon skill gets a charge back, stood
// 15.0, 15.5 and 16.0 s by its off rows with no refresh between. A life no
// such row ends before the status is applied again, before a `session` row
// or before the log ends is ended by its own clock - `dur`, renewed by a
// `status_refresh`'s `refresh_dur` - which is all a log that writes no
// removal has. A `session` row starts over, as in `openingState`. Statuses
// are followed through the whole log, so one put up before the window opened
// still counts at its hits.
//
// `applications` are the status_on rows inside the windows - never the rows
// of a combat log's initial[] (`isInitialRow`): what stood when the recording
// opened was put up before it, and is counted at its hits, not as an
// application the window made. `refreshes`, where there are any, are its
// status_refresh rows inside the windows, counted the same way.
//
// Returns { hits, any, statuses: { <id>: { hits, applications } },
// bySkill: { <skill>: { hits, any, statuses: { <id>: hits } } } } - `any` the
// hits at which at least one of them stood - and, when `groups` were given,
// groups: { <name>: { hits, applications } }, its ids' applications summed.
export async function statusHits(path, { source, target = null, windows = null, statuses = [], groups = null, on = 'self' } = {}) {
  if (!source) throw new Error('capture: statusHits() needs a source');
  const inWindows = windowTest(windows);
  const want = new Set([...statuses, ...Object.values(groups ?? {}).flat()]);
  // status -> the names of the groups it is one of
  const groupsOf = new Map();
  for (const [g, ids] of Object.entries(groups ?? {})) for (const s of new Set(ids)) groupsOf.set(s, [...(groupsOf.get(s) ?? []), g]);
  // "wearer\tstatus" -> the life standing: `exp` its clock (ms, null for
  // none), and `late` the hits that landed past that clock while no row had
  // ended it - counted when its off row comes, dropped when the status is
  // applied again, a session row comes or the log ends first.
  const up = new Map();
  const out = { hits: 0, any: 0, statuses: Object.fromEntries([...want].map((s) => [s, { hits: 0, applications: 0 }])), bySkill: {} };
  if (groups) out.groups = Object.fromEntries(Object.keys(groups).map((g) => [g, { hits: 0, applications: 0 }]));
  const seconds = (v) => { const n = num(v ?? ''); return n !== null && n > 0 ? n : null; };
  const worn = (wearer) => (on === 'target' ? wearer !== source : wearer === source);
  // One hit, counted under status `s`: as it lands, or when the row that
  // ends a life it landed late in comes - and once under each group of it.
  const credit = (h, s) => {
    out.statuses[s].hits++;
    h.sk.statuses[s] = (h.sk.statuses[s] ?? 0) + 1;
    if (!h.any) { h.any = true; out.any++; h.sk.any++; }
    for (const g of groupsOf.get(s) ?? []) if (!h.groups.has(g)) { h.groups.add(g); out.groups[g].hits++; }
  };
  await streamCapture(path, (r) => {
    if (r.ts === null) return;
    if (r.event === 'session') { up.clear(); return; }
    if (r.event === 'inflict') {
      if (r.source !== source || !inWindows(r.ts) || (target && archetype(r.target) !== target)) return;
      out.hits++;
      const sk = (out.bySkill[r.skill] ??= { hits: 0, any: 0, statuses: {} });
      sk.hits++;
      const h = { sk, any: false, groups: new Set() };
      const wearer = on === 'target' ? r.target : source;
      for (const s of want) {
        const life = up.get(`${wearer}\t${s}`);
        if (!life) continue;
        if (life.exp === null || life.exp > r.ts) credit(h, s);
        else life.late.push(h);
      }
      return;
    }
    if (!r.event || !r.event.startsWith('status_') || !worn(r.target) || !want.has(r.skill)) return;
    const k = `${r.target}\t${r.skill}`;
    if (r.event === 'status_on') {
      const x = parseExtra(r.extra);
      if (x.ok === '0') return;
      const dur = seconds(x.dur);
      up.set(k, { exp: dur === null ? null : r.ts + dur * 1000, late: [] });
      if (inWindows(r.ts) && !isInitialRow(r)) {
        out.statuses[r.skill].applications++;
        for (const g of groupsOf.get(r.skill) ?? []) out.groups[g].applications++;
      }
      return;
    }
    const life = up.get(k);
    if (!life) return;
    if (r.event === 'status_off' || (r.event === 'status_stacks' && r.stacks === 0)) {
      for (const h of life.late) credit(h, r.skill);
      up.delete(k);
      return;
    }
    if (r.event === 'status_refresh') {
      const again = seconds(parseExtra(r.extra).refresh_dur);
      if (again !== null && life.exp !== null) life.exp = Math.max(life.exp, r.ts + again * 1000);
      // (...and counted, as `applications` are: an application to a life
      // standing.)
      if (inWindows(r.ts) && !isInitialRow(r)) {
        out.statuses[r.skill].refreshes = (out.statuses[r.skill].refreshes ?? 0) + 1;
        for (const g of groupsOf.get(r.skill) ?? []) out.groups[g].refreshes = (out.groups[g].refreshes ?? 0) + 1;
      }
    }
  });
  return out;
}

// Build snapshots, as bench-probe v3 writes them.
//
// The probe emits a `snap` marker whenever the local character's build changes,
// then a burst of `snap_gear` / `snap_talent` / `snap_arsenal` / `snap_attr` /
// `snap_hattr` rows describing it. The name rides in `skill_id`; the value in
// `amount`, `stacks` or `extra`.
//
// These are the only description of a build that is contemporaneous with the
// damage it produced. The modkit's inventory dump is written at login and
// carries gear alone, so a capture spanning days compared against it reads
// every weapon since swapped out as damage the model cannot see - and every
// talent as missing, permanently, because the dump has no field for one.
//
// A snapshot's `ts` is therefore also a boundary: the build it describes stands
// until the next marker for the same actor.
// An affix row's target and source, where the build leaves the enum nameless.
// HLB v7 (build 26954612) ships every enum constructor without its name, so
// bench-probe v13 wrote "?" for each and v14 writes the constructor's INDEX,
// `#<index>` or `#<index>:<param>`; the parameter is a plain String (an
// attribute, item or skill id) and survives. ETargetKind and ESourceKind keep
// the constructor shapes they had on build 26790459, which still named them -
// nine String constructors and String, String, none - so an index is the name
// those builds gave it. A row that names its constructor is kept as written,
// and an index past the list stays as the probe wrote it.
export const TARGET_KINDS = Object.freeze(['ETAttribute', 'ETItem', 'ETItemType', 'ETSkill', 'ETStatusType', 'ETUnit', 'ETAffinity', 'ETGameBeat', 'ETAptitude']);
export const SOURCE_KINDS = Object.freeze(['ESkill', 'EItem', 'ECheat']);
export function affixEnumNamed(s, kinds) {
  const m = /^#(\d+)(?::(.*))?$/.exec(s ?? '');
  const name = m ? kinds[Number(m[1])] : null;
  if (!name) return s;
  return m[2] != null ? `${name}:${m[2]}` : name;
}

// One piece of gear as snap_gear and snap_bag write it. `probe` is the schema
// of the boot the row is from (its session row's `probe=v<n>`), null where no
// session row said.
//
// Up to v14 a key the row does not carry was never written by that probe,
// and is left off: inventory.mjs reads a missing key as "not recorded", which
// is not "not infused". From v15 the probe writes `infusion=`,
// `infusion_stat=` and `prismatic=1` whenever they are set and `flags=`
// whenever the flags were read (BenchProbeMod gearExtra), so on its rows an
// absent infusion is none, recorded, and the flags say Flawless (bit 1) and
// Prismatic (bit 2) both ways; with no `flags=` Prismatic is unread (null).
// A row with `flags=` is v15's whatever the session row said.
function gearOf(kind, x, probe) {
  const num = (v) => (v === '' || v === undefined ? null : Number(v));
  const flags = typeof x.flags === 'string' && /^\d+$/.test(x.flags) ? Number(x.flags) : null;
  const g = {
    kind,
    upgrade: num(x.upgrade),
    level: num(x.level),
    rarity: x.rarity === '' || x.rarity === undefined ? null : x.rarity,
    ilevel: num(x.ilevel),
    flawless: x.flawless === '1' || (flags !== null && (flags & 1) !== 0),
  };
  // The infusion fields, under the names the modkit dump uses (the probe's
  // `infusion_stat` and the game's own `infusionBonusStat` are accepted).
  const stat = x.infusion_stat ?? x.infusionStat ?? x.infusionBonusStat;
  if ((probe != null && probe >= 15) || x.flags !== undefined) {
    g.infusion = x.infusion || null;
    g.infusionStat = stat || null;
    g.prismatic = flags !== null ? (flags & 2) !== 0 : (x.prismatic === '1' ? true : null);
    if (flags !== null) g.flags = flags;
    return g;
  }
  if (x.infusion !== undefined) g.infusion = x.infusion === '' ? null : x.infusion;
  if (stat !== undefined) g.infusionStat = stat || null;
  if (x.prismatic !== undefined) g.prismatic = x.prismatic === '1';
  return g;
}

// The probe schema a session row names (`v16` -> 16), or null.
const probeSchema = (s) => { const m = /^v(\d+)$/.exec(s?.probe ?? ''); return m ? Number(m[1]) : null; };

// What each row kind below reads besides its skill_id: the `extra` keys and
// the columns. Any other key or non-empty column a row of a known kind
// carries is counted as unread (`unreadKeys` / `unreadColumns`: kind -> key
// or column -> rows carrying it), not dropped - a probe that writes a
// weapon skill's rank on snap_wskill, as a key or in `stacks`, is named. The
// marker `snap` is counted the same way. snap_err is exempt: its extra is the
// reason, read whole.
const SNAP_READS = {
  snap: { keys: ['level', 'key'], columns: [] },
  snap_gear: { keys: ['upgrade', 'level', 'rarity', 'ilevel', 'flawless', 'flags', 'infusion', 'infusion_stat', 'infusionStat', 'infusionBonusStat', 'prismatic'], columns: [] },
  // (v15: the `none` marker carries `count=0`.)
  snap_infusion: { keys: ['pieces', 'skill', 'count'], columns: ['amount', 'stacks'] },
  snap_affix: { keys: ['uid', 'src', 'tgt2'], columns: ['target', 'amount'] },
  snap_socket: { keys: ['host', 'host_flawless'], columns: ['stacks'] },
  snap_talent: { keys: [], columns: ['stacks'] },
  snap_arsenal: { keys: ['value'], columns: [] },
  snap_wskill: { keys: ['host'], columns: [] },
  // (v21: `count=0` rides the `none` marker of each.)
  snap_wrank: { keys: ['count'], columns: ['stacks'] },
  snap_wxp: { keys: ['count'], columns: ['amount'] },
  // (`stacks` is the slot index; the rows' order is what is read.)
  snap_conduit: { keys: [], columns: ['stacks'] },
  // (`count=0` rides the `none` marker.)
  snap_rune: { keys: ['host', 'count'], columns: [] },
  snap_buff: { keys: ['dur', 'src'], columns: ['stacks'] },
  snap_sheet: { keys: [], columns: ['amount'] },
  snap_attr: { keys: [], columns: ['amount'] },
  snap_hattr: { keys: [], columns: ['amount'] },
};
// The columns a row can fill besides ts, event, source, skill_id and extra,
// by the header's names, with whether a parsed row fills each.
const SNAP_COLUMNS = [
  ['target', (r) => r.target != null && r.target !== ''], ['amount', (r) => r.amount != null], ['crit', (r) => r.crit === true],
  ['stacks', (r) => r.stacks != null], ['max_stacks', (r) => r.maxStacks != null],
];
function noteUnread(s, kind, r, x) {
  const reads = SNAP_READS[kind];
  if (!reads) return;
  for (const k of Object.keys(x)) {
    if (!reads.keys.includes(k)) { const m = ((s.unreadKeys ??= {})[kind] ??= {}); m[k] = (m[k] ?? 0) + 1; }
  }
  for (const [col, fills] of SNAP_COLUMNS) {
    if (fills(r) && !reads.columns.includes(col)) { const m = ((s.unreadColumns ??= {})[kind] ??= {}); m[col] = (m[col] ?? 0) + 1; }
  }
}

// THE BAG (probe v16). The gear the hero carries and does not wear: a `bag`
// row (amount the piece count, extra `key=` the probe's change key) and one
// `snap_bag` row per piece, snap_gear's fields with the bag position in
// `stacks`. Written on a change key of its own - loot and selling write a new
// bag, never a new snapshot - so the bag is a timeline beside the snapshots:
// `bags` on the result, each { actor, ts, count, key, gear: [piece + place] },
// and on a snapshot the one standing when it was written (`bag`): the last
// before it, or the one the same poll wrote right after its rows. Only worn
// gear gets snap_affix rows; a carried piece has no affix values.
//
// Nothing in the bench takes owned-but-unworn gear yet - the build readers
// (toLoadout, the character sheet) take what is worn, and the search takes
// the whole catalogue - so the bag is read and carried, and priced nowhere.
export async function snapshots(path, { source = null } = {}) {
  const open = new Map();   // actor -> the snapshot currently being filled
  const out = [];
  // How many `press` rows the file holds for the actor asked about (every
  // actor's when none was). A window with no press row means "nothing was
  // pressed" only in a log that writes them, and this pass reads every row
  // anyway.
  let pressRows = 0;
  let probe = null;           // the schema of the boot the rows are from
  const bags = [];
  const bagOf = new Map();    // actor -> the bag standing
  let burst = null;           // the actor whose snapshot rows the previous row was

  const receipt = await streamCapture(path, (r) => {
    if (r.event === 'session') { probe = probeSchema(parseSession(r)); burst = null; return; }
    const ofSnapshot = !!r.event && (r.event.startsWith('snap') || r.event === 'bag');
    if (!ofSnapshot) burst = null;
    if ((r.event === 'bag' || r.event === 'snap_bag') && (!source || r.source === source)) {
      if (r.event === 'bag') {
        const b = { actor: r.source, ts: r.ts, count: r.amount, key: parseExtra(r.extra).key ?? '', gear: [] };
        bags.push(b);
        bagOf.set(r.source, b);
        if (burst === r.source && open.get(r.source)) open.get(r.source).bag = b;
      } else {
        bagOf.get(r.source)?.gear.push({ ...gearOf(r.skill, parseExtra(r.extra), probe), place: r.stacks });
      }
      return;
    }
    // Damage attributed to whichever build was standing when it landed. Counted
    // here because this pass is already reading every row, and because picking a
    // snapshot by recency picks the one written as the player logged out - which
    // has no damage after it at all. A build description is only useful in
    // proportion to the evidence it covers.
    if (r.event === 'inflict') {
      const cur = open.get(r.source);
      if (cur) {
        cur.events++; cur.damage += r.amount ?? 0;
        // Per-archetype counts, so a caller verifying against one target can
        // pick the snapshot that actually saw it: a dummy calibration
        // followed by a rift leaves the NEWEST snapshot rich in everything
        // except dummy hits, and target-blind selection chose it.
        const a = archetype(r.target);
        cur.targets[a] = (cur.targets[a] ?? 0) + 1;
      }
      return;
    }
    if (r.event === 'press') {
      if (!source || r.source === source) pressRows++;
      return;
    }
    if (!r.event || !r.event.startsWith('snap')) return;
    if (source && r.source !== source) return;
    burst = r.source;

    if (r.event === 'snap') {
      const x = parseExtra(r.extra);
      const s = {
        actor: r.source,
        ts: r.ts,
        key: x.key ?? '',
        level: x.level != null ? Number(x.level) : null,
        gear: [],
        talents: [],
        arsenals: [],
        attrs: {},
        hattrs: {},
        sheet: {},
        affixes: [],
        sockets: [],
        errors: [],
        events: 0,
        damage: 0,
        targets: {},
      };
      if (bagOf.has(r.source)) s.bag = bagOf.get(r.source);
      noteUnread(s, 'snap', r, x);
      open.set(r.source, s);
      out.push(s);
      return;
    }

    const s = open.get(r.source);
    if (!s) return;   // a burst whose marker was rotated out of this file
    const x = parseExtra(r.extra);
    // THE CONTRACT: a row kind, a key or a column a newer probe adds is named,
    // never dropped. A kind this switch has no case for is counted on the
    // snapshot (`unread`: kind -> rows); a known kind's row is held to what
    // its case reads (SNAP_READS), and every other extra key or non-empty
    // column it carries is counted (`unreadKeys` / `unreadColumns`: kind ->
    // key or column -> rows carrying it; `unreadGearKeys` is the snap_gear
    // keys' slice) - each set only when there is one, so a snapshot of the
    // shapes read here is the object it always was. inventory.mjs and verify
    // say them, so "the snapshot records no rank" is never said of one that
    // carries rows or fields nobody read.
    if (r.event !== 'snap_err') noteUnread(s, r.event, r, x);
    switch (r.event) {
      case 'snap_gear':
        for (const k of Object.keys(x)) {
          if (!SNAP_READS.snap_gear.keys.includes(k)) (s.unreadGearKeys ??= {})[k] = (s.unreadGearKeys[k] ?? 0) + 1;
        }
        s.gear.push(gearOf(r.skill, x, probe));
        break;
      // v15: the infusion sets as the probe counted them off the worn gear
      // (Hero.refreshInfusions counts the same way): `skill_id` the
      // passive's id, `amount` the pieces, `stacks` its rank - the
      // internalRank of the hero's own instance of the passive, empty when
      // the hero holds none (`skill=0`) - and `pieces=` their item ids. The
      // `none` row says nothing worn is infused: an empty list, recorded.
      case 'snap_infusion':
        s.infusions ??= [];
        if (r.skill !== 'none') {
          s.infusions.push({
            id: r.skill, pieces: r.amount, rank: r.stacks,
            kinds: (x.pieces ?? '').split('|').filter(Boolean), held: x.skill === '1',
          });
        }
        break;
      // The live stat sheet, off UnitAttributes.attributes. Distinct from
      // snap_attr, which reads the named scalars on the same object and was
      // observed returning BASE values - critChance 5 and every attribute 0 on
      // a fully geared level-25 hero. Where the two disagree, this one is the
      // sheet the game was actually fighting with.
      case 'snap_sheet':
        s.sheet[r.skill] = r.amount;
        break;
      // Every affix applied to the hero, with the value the sheet was built
      // from. `skill_id` is the affix row id, `target` is what it modifies
      // (ETAttribute:Dexterity and so on), `amount` is the applied value.
      //
      // Provenance has a documented limit: a base item affix and a socketed
      // augment's affix both report source EItem(<host item>), because the
      // gem's id is a lookup key that is discarded before application. These
      // rows say what is applied and by which piece; snap_socket says which
      // gems are in that piece.
      case 'snap_affix': {
        const x2 = parseExtra(r.extra);
        s.affixes.push({
          id: r.skill,
          target: affixEnumNamed(r.target, TARGET_KINDS),
          value: r.amount,
          uid: x2.uid ?? null,
          source: affixEnumNamed(x2.src ?? null, SOURCE_KINDS),
          target2: affixEnumNamed(x2.tgt2 ?? null, TARGET_KINDS),
        });
        break;
      }
      // What is socketed where - gems and enchants alike, they are the same
      // mechanism. `skill_id` is the augment's item id, `stacks` its index in
      // the host's slot list.
      case 'snap_socket': {
        const x2 = parseExtra(r.extra);
        s.sockets.push({
          augment: r.skill,
          index: r.stacks ?? null,
          host: x2.host ?? null,
          hostFlawless: x2.host_flawless === '1',
        });
        break;
      }
      // The probe could not read something and said so rather than inventing a
      // row. Carried through to the report: a named gap is a result.
      case 'snap_err':
        s.errors.push({ what: r.skill, why: r.extra });
        break;
      case 'snap_talent':
        s.talents.push({ id: r.skill, rank: r.stacks ?? null });
        break;
      case 'snap_arsenal':
        s.arsenals.push({ id: r.skill, value: x.value ?? null });
        break;
      // WHICH weapon skills are slotted, per weapon - the one build fact no
      // other source carries. The dump has only the item; the snapshot's
      // arsenals list is the weapons OWNED, not the choices made; and the
      // arsenal pool makes even the weapon PASSIVE a choice, so a build
      // rebuilt without this row prices Gash's companion hook on a passive
      // it cannot know is slotted. `skill_id` is the slotted skill,
      // `extra.host` the granting weapon's item kind - the probe reads
      // HeroSpecialization.arsenals, which is keyed by weapon, not by hand;
      // the loadout builder matches hosts against the WORN weapons. Probe v4
      // emits it; older captures simply leave the map empty and the default
      // selection stands.
      case 'snap_wskill': {
        (s.weaponSkills ??= {})[x.host ?? '?'] ??= [];
        s.weaponSkills[x.host ?? '?'].push(r.skill);
        break;
      }
      // EVERY WEAPON SKILL'S RANK the hero holds (probe v21): one row per
      // entry of the hero's Progress.weaponSkills, `skill_id` the skill and
      // `stacks` its rank; `none` with count=0 when the map is empty. The game
      // answers 1 for a skill with no entry (Progress.getWeaponSkillRank@48313
      // ops 7-9), and no reputation reward in the data raises a weapon skill
      // (Progress.getSkillRank@48314 takes the larger). `weaponRanks` is set
      // only by a probe that wrote the rows, so an older snapshot reads as
      // "not recorded", never as "rank 1 everywhere".
      case 'snap_wrank':
        s.weaponRanks ??= {};
        if (r.skill !== 'none' && Number.isInteger(r.stacks)) s.weaponRanks[r.skill] = r.stacks;
        break;
      // EVERY WEAPON'S KILLS (probe v21): Progress.weaponProgress, the item id
      // in `skill_id` and its exp in `amount` - what its skill points come
      // from (Progress.getWeaponXp@48318). Written with the snapshot, which a
      // kill does not write: what they stood at then. Carried, priced nowhere
      // (the points buy ranks, which snap_wrank records).
      case 'snap_wxp':
        s.weaponExp ??= {};
        if (r.skill !== 'none' && r.amount != null) s.weaponExp[r.skill] = r.amount;
        break;
      // The runes actually SLOTTED, one row per rune with its host skill -
      // read off each skill instance's replicated masteries list, i.e. what
      // BaseSkill.hasMastery@6196 would answer. The jobs dump lists what is KNOWN;
      // this says what is active, and the difference has been caught live
      // (a Battle Shout press with no M3 buff behind it). Probe v5.
      // The equipped conduits in slot order, duplicates real (probe v7) -
      // stacks carries the slot index.
      case 'snap_conduit':
        (s.conduits ??= []).push(r.skill);
        break;
      case 'snap_rune':
        // The explicit empty marker: `none` with count=0 makes "zero slotted"
        // a recorded fact rather than an absence a reader would paper over
        // with the jobs dump's known-runes list.
        s.runes ??= [];
        if (r.skill !== 'none') s.runes.push({ id: r.skill, host: x.host ?? null });
        break;
      case 'snap_attr':
        s.attrs[r.skill] = r.amount;
        break;
      case 'snap_hattr':
        s.hattrs[r.skill] = r.amount;
        break;
      // Every status standing on the hero when the snapshot was written (probe
      // v7): `skill_id` the status, `stacks` its stacks, `extra` its seconds
      // left (`dur`, 0 or -1 for one with no end) and who put it there
      // (`src`). Consumables, ore buffs and flasks are in it, and so is
      // combat state the snapshot caught mid-fight. Read here so it is said
      // (inventory.mjs); nothing prices it into the build.
      case 'snap_buff': {
        const dur = x.dur === undefined || x.dur === '' ? null : Number(x.dur);
        (s.buffs ??= []).push({ id: r.skill, stacks: r.stacks ?? null, dur: Number.isFinite(dur) ? dur : null, src: x.src ?? null });
        break;
      }
      default:
        (s.unread ??= {})[r.event] = (s.unread[r.event] ?? 0) + 1;
        break;
    }
  });

  // Each snapshot stands until the next one for the same actor. `index` is
  // its place among that actor's snapshots, from 1 - the number a person
  // names one by (`bench verify --snapshot 3`).
  const byActor = new Map();
  const counts = new Map();
  for (const s of out) {
    const prev = byActor.get(s.actor);
    if (prev) prev.until = s.ts;
    byActor.set(s.actor, s);
    s.until = null;
    s.index = (counts.get(s.actor) ?? 0) + 1;
    counts.set(s.actor, s.index);
  }

  return { ...receipt, snapshots: out, pressRows, bags };
}

// What a snapshot's rows of known kinds carry that snapshots() does not read,
// keys and columns together: kind -> key or column -> rows (empty when none).
// `gearKeys: false` leaves out the snap_gear keys, which `unreadGearKeys`
// names on its own.
export function unreadFields(s, { gearKeys = true } = {}) {
  const out = {};
  for (const [src, isKeys] of [[s?.unreadKeys, true], [s?.unreadColumns, false]]) {
    for (const [kind, fields] of Object.entries(src ?? {})) {
      if (isKeys && kind === 'snap_gear' && !gearKeys) continue;
      for (const [f, n] of Object.entries(fields)) { const m = (out[kind] ??= {}); m[f] = (m[f] ?? 0) + n; }
    }
  }
  return out;
}

// The snapshot STANDING at a moment: the last one written at or before it.
// Null before the first - rows can precede it (the probe writes a snapshot a
// little after login, and a character's first swings can beat it).
export function snapshotAt(snaps, ts) {
  let at = null;
  for (const s of snaps) if (s.ts <= ts && (!at || s.ts >= at.ts)) at = s;
  return at;
}

// What separates two snapshots AS BUILDS, in words - empty when they describe
// the same one. The probe writes a snapshot at every login as well as at
// every change, so two snapshots are not two builds until something a build
// is made of differs: a worn piece (its upgrade, level, rarity, infusion), a
// talent's rank, a slotted weapon skill, a rune, a socketed augment, a
// conduit, the level, a weapon skill's rank. The sheet and affix rows are left out on purpose: they
// follow from those facts, and they also catch whatever buff happened to be
// up when the snapshot was written.
//
// `relevant(kind)` narrows the gear rows to the ones that are equipment - a
// snapshot lists the bag too, and a potion drunk between two snapshots is not
// a build change. Left out, every gear row counts.
export function buildDiff(a, b, { relevant = null } = {}) {
  const facts = (s) => {
    const m = new Map();
    const seen = new Map();
    for (const g of s.gear ?? []) {
      if (relevant && !relevant(g.kind)) continue;
      const n = (seen.get(g.kind) ?? 0) + 1;   // two rings of one kind are two rows
      seen.set(g.kind, n);
      const bits = [
        g.upgrade != null ? `+${g.upgrade}` : null, g.level != null ? `L${g.level}` : null, g.rarity ?? null,
        g.flawless ? 'flawless' : null, g.infusion ? `infusion ${g.infusion}` : null,
        g.infusionStat ? `stat ${g.infusionStat}` : null, g.prismatic ? 'prismatic' : null,
      ].filter(Boolean).join(' ');
      m.set(`gear ${g.kind}${n > 1 ? ` (${n})` : ''}`, bits || 'worn');
    }
    for (const t of s.talents ?? []) m.set(`talent ${t.id}`, String(t.rank ?? '?'));
    for (const [host, ids] of Object.entries(s.weaponSkills ?? {})) m.set(`skills of ${host}`, [...ids].sort().join('+'));
    // (v21: a weapon skill's rank; not the kills, which every fight moves.)
    for (const [id, rank] of Object.entries(s.weaponRanks ?? {})) m.set(`rank of ${id}`, String(rank));
    for (const r of s.runes ?? []) m.set(`rune ${r.id}`, 'slotted');
    for (const k of s.sockets ?? []) m.set(`socket ${k.host ?? '?'} [${k.index ?? '?'}]`, k.augment);
    (s.conduits ?? []).forEach((c, i) => m.set(`conduit ${i}`, c));
    if (s.level != null) m.set('level', String(s.level));
    return m;
  };
  const fa = facts(a);
  const fb = facts(b);
  const out = [];
  for (const [k, v] of fa) {
    if (!fb.has(k)) out.push(`${k}: ${v} -> none`);
    else if (fb.get(k) !== v) out.push(`${k}: ${v} -> ${fb.get(k)}`);
  }
  for (const [k, v] of fb) if (!fa.has(k)) out.push(`${k}: none -> ${v}`);
  return out;
}

// Split one actor's events into sessions - contiguous stretches of activity
// separated by more than `gapMs` of silence. A capture is many play sessions;
// a fight is a stretch inside one. Rates computed across the whole file are
// meaningless, so anything that reports dps has to segment first.
export async function sessions(path, {
  source,
  event = 'inflict',
  gapMs = 60_000,
} = {}) {
  if (!source) throw new Error('capture: sessions() needs a source');
  const out = [];
  let cur = null;

  const receipt = await streamCapture(path, (r) => {
    if (r.event !== event || r.source !== source) return;
    if (!cur || r.ts - cur.endTs > gapMs) {
      cur = { startTs: r.ts, endTs: r.ts, hits: 0, total: 0, skills: new Set() };
      out.push(cur);
    }
    cur.endTs = r.ts;
    cur.hits++;
    cur.total += r.amount ?? 0;
    cur.skills.add(r.skill);
  });

  return {
    ...receipt,
    sessions: out.map((s) => ({
      startTs: s.startTs,
      endTs: s.endTs,
      seconds: (s.endTs - s.startTs) / 1000,
      hits: s.hits,
      total: s.total,
      dps: s.endTs > s.startTs ? s.total / ((s.endTs - s.startTs) / 1000) : null,
      skills: s.skills.size,
    })),
  };
}
