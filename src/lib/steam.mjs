// ---------------------------------------------------------------------------
// steam.mjs - which build of Farever this machine holds, from which branch,
// and whether it is the live one. Read from Steam's own files, offline.
//
// The bench knows an install by its hashes (src/cdb.mjs) and its Steam build
// (game.mjs steamBuildId). Neither says whether that build is the live update
// or a test-branch preview, and a preview accepted as live is a model of a
// game nobody plays yet. Steam writes all of it to disk:
//
//   <library>/steamapps/appmanifest_3672400.acf
//       the installed build, Steam's target build (an update is pending when
//       they differ), the branch it was installed from (MountedConfig's
//       BetaKey; UserConfig's is the one selected, absent is public) and the
//       depot's manifest
//   <steam>/appcache/appinfo.vdf
//       every branch's current build as Steam last heard it - `public` is the
//       live update. Binary: v28 (0x07564428, keys inline) and v29
//       (0x07564429, keys in a string table) are read; any other magic is
//       refused rather than guessed at
//   <steam>/logs/content_log.txt (and content_log.previous.txt)
//       what was installed when, from which branch: "finished update, 1
//       mounted depots (BuildID N) : 3672401 (manifest)", "beta changed:
//       <branch>", "config changed : updated depots 3672401"
//
// The API:
//
//   readAppManifest(acfPath)           the installed build and branch
//   readAppInfo(vdfPath, appid)        every branch's build
//   readContentLog(path, appid)        [{at, kind, buildid, manifest, branch}]
//   locateSteam(gameDir, {steamRoot})  where those files are for an install
//   steamState(gameDir, {steamRoot})   all of it, and a verdict:
//       live         the public branch, at the build Steam lists as live,
//                    and Steam done with the install
//       live-behind  the public branch, and Steam lists a newer live build
//       preview      a branch other than public (a test build)
//       unknown      something needed is missing or unreadable - `missing`
//                    and `why` say what - or Steam is still at work on a
//                    public install (a branch switch, a commit, a
//                    validation, a paused download)
//
// Read-only. Nothing here throws on a missing file: it says what is missing.
// The one refusal is a file in a format this reader does not know -
// readAppInfo throws SteamFormatError, and steamState turns that into
// `unknown` with the reason. The app manifest also names the Steam account
// that installed the game (LastOwner); it is never read into anything this
// module returns.
//
// `node tools/steam-state.mjs` prints steamState for an install.
// ---------------------------------------------------------------------------

import { readFileSync, statSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { steamRoots } from './game.mjs';

export const APP_ID = '3672400';
export const DEPOT_ID = '3672401';

export const APPINFO_V28 = 0x07564428;
export const APPINFO_V29 = 0x07564429;

export const VERDICTS = Object.freeze(['live', 'live-behind', 'preview', 'unknown']);

/** A Steam file in a shape this reader does not know. Thrown, never guessed past. */
export class SteamFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SteamFormatError';
  }
}

// --- small helpers -----------------------------------------------------------

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function digits(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return String(v);
  return typeof v === 'string' && /^\d{1,20}$/.test(v.trim()) ? v.trim() : null;
}

function isoOf(seconds) {
  const s = Number(seconds);
  return Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null;
}

function readError(e) {
  return e?.code === 'ENOENT' ? 'no such file' : `unreadable (${e?.code ?? e?.message ?? e})`;
}

// A key of Valve's KeyValues, which are case-insensitive.
function pick(obj, name) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.hasOwn(obj, name)) return obj[name];
  const want = name.toLowerCase();
  for (const k of Object.keys(obj)) if (k.toLowerCase() === want) return obj[k];
  return undefined;
}

function sameDir(a, b) {
  const n = (p) => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return n(a) === n(b);
}

// --- Valve's text KeyValues (.acf, libraryfolders.vdf) -------------------------
// Quoted or bare tokens, nested braces, // comments, \\ \" \n \t escapes. A
// platform conditional ([$WIN32]) is skipped. Objects have no prototype, so a
// key spelled __proto__ is a key.
export function parseTextVdf(text) {
  const root = Object.create(null);
  const stack = [root];
  let key = null;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c.charCodeAt(0) === 0xfeff) { i++; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '{') {
      if (key === null) throw new Error(`a block with no name at character ${i}`);
      const o = Object.create(null);
      stack[stack.length - 1][key] = o;
      stack.push(o);
      key = null;
      i++;
      continue;
    }
    if (c === '}') {
      if (stack.length === 1) throw new Error(`a } with no block open at character ${i}`);
      stack.pop();
      key = null;
      i++;
      continue;
    }
    let s;
    if (c === '"') {
      s = '';
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) {
          const e = text[i + 1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          i += 2;
        } else {
          s += text[i++];
        }
      }
      if (i >= n) throw new Error('a string that never closes');
      i++;
    } else {
      const start = i;
      while (i < n && !/[\s{}"]/.test(text[i])) i++;
      s = text.slice(start, i);
      if (/^\[.*\]$/.test(s)) continue;
    }
    if (key === null) key = s;
    else {
      stack[stack.length - 1][key] = s;
      key = null;
    }
  }
  if (stack.length !== 1) throw new Error('a block that never closes');
  return root;
}

// --- the app manifest ----------------------------------------------------------

// EAppState, as Steam writes StateFlags.
const STATE_BITS = [
  [1, 'Uninstalled'], [2, 'Update Required'], [4, 'Fully Installed'], [8, 'Encrypted'], [16, 'Locked'],
  [32, 'Files Missing'], [64, 'App Running'], [128, 'Files Corrupt'], [256, 'Update Running'],
  [512, 'Update Paused'], [1024, 'Update Started'], [2048, 'Uninstalling'], [4096, 'Backup Running'],
  [65536, 'Reconfiguring'], [131072, 'Validating'], [262144, 'Adding Files'], [524288, 'Preallocating'],
  [1048576, 'Downloading'], [2097152, 'Staging'], [4194304, 'Committing'], [8388608, 'Update Stopping'],
];
// The states in which Steam is not done with the install: an update to come
// or under way, a repair, an uninstall.
const UNSETTLED = [2, 32, 128, 256, 512, 1024, 2048, 65536, 131072, 262144, 524288, 1048576, 2097152, 4194304, 8388608]
  .reduce((a, b) => a | b, 0);

/**
 * The app manifest Steam keeps for an install. Never throws: a file that is
 * missing or not a manifest comes back with `error` set and nothing else.
 *
 *   buildid, targetBuildId   the installed build, and the one Steam is
 *                            taking it to (the same when nothing is pending)
 *   betaKey                  the branch installed: MountedConfig's BetaKey
 *                            where the manifest has a MountedConfig, else
 *                            UserConfig's; absent or empty is 'public'
 *   selectedBetaKey          the branch selected (UserConfig)
 *   manifests                {depot: manifest} of InstalledDepots
 *   updatePending, pendingWhy  whether Steam is not done with the install,
 *                            and why: a target build, an unsettled state, an
 *                            unfinished download, a branch switch
 */
export function readAppManifest(acfPath) {
  const out = {
    path: acfPath, error: null, appid: null, installdir: null, buildid: null, targetBuildId: null,
    stateFlags: null, state: [], betaKey: 'public', selectedBetaKey: 'public',
    manifests: Object.create(null), sizes: Object.create(null), lastUpdated: null,
    updatePending: false, pendingWhy: [],
  };
  let text;
  try {
    text = readFileSync(acfPath, 'utf8');
  } catch (e) {
    out.error = readError(e);
    return out;
  }
  let kv;
  try {
    kv = parseTextVdf(text);
  } catch (e) {
    out.error = `not an app manifest Steam wrote: ${e.message}`;
    return out;
  }
  const st = pick(kv, 'AppState');
  if (!st || typeof st !== 'object') {
    out.error = 'not an app manifest Steam wrote: no AppState block';
    return out;
  }
  const str = (v) => (typeof v === 'string' ? v : null);
  out.appid = digits(pick(st, 'appid'));
  out.installdir = str(pick(st, 'installdir'));
  out.buildid = digits(pick(st, 'buildid'));
  out.targetBuildId = digits(pick(st, 'TargetBuildID'));
  const flags = digits(pick(st, 'StateFlags'));
  out.stateFlags = flags == null ? null : Number(flags);
  out.state = out.stateFlags == null ? [] : STATE_BITS.filter(([bit]) => out.stateFlags & bit).map(([, name]) => name);
  out.lastUpdated = isoOf(digits(pick(st, 'LastUpdated')));
  const depots = pick(st, 'InstalledDepots');
  if (depots && typeof depots === 'object') {
    for (const [id, d] of Object.entries(depots)) {
      if (!digits(id) || !d || typeof d !== 'object') continue;
      const m = digits(pick(d, 'manifest'));
      if (m) out.manifests[id] = m;
      const size = digits(pick(d, 'size'));
      if (size) out.sizes[id] = Number(size);
    }
  }
  const beta = (cfg) => {
    const b = cfg && typeof cfg === 'object' ? str(pick(cfg, 'BetaKey')) : null;
    return b && b.trim() ? b.trim() : 'public';
  };
  const mounted = pick(st, 'MountedConfig');
  out.selectedBetaKey = beta(pick(st, 'UserConfig'));
  out.betaKey = mounted && typeof mounted === 'object' ? beta(mounted) : out.selectedBetaKey;

  const why = [];
  if (out.targetBuildId && out.targetBuildId !== '0' && out.buildid && out.targetBuildId !== out.buildid) {
    why.push(`Steam's target build is ${out.targetBuildId}, the installed one ${out.buildid}`);
  }
  if (out.stateFlags != null) {
    if (!(out.stateFlags & 4)) why.push('Steam does not mark it Fully Installed');
    const busy = STATE_BITS.filter(([bit]) => out.stateFlags & bit & UNSETTLED).map(([, name]) => name);
    if (busy.length) why.push(`Steam marks it ${busy.join(', ')}`);
  }
  for (const [what, total, done] of [['download', 'BytesToDownload', 'BytesDownloaded'], ['staging', 'BytesToStage', 'BytesStaged']]) {
    const t = Number(digits(pick(st, total)) ?? 0);
    const d = Number(digits(pick(st, done)) ?? 0);
    if (t > 0 && d < t) why.push(`the ${what} stopped at ${d} of ${t} bytes`);
  }
  if (mounted && typeof mounted === 'object' && out.selectedBetaKey !== out.betaKey) {
    why.push(`the branch selected is ${out.selectedBetaKey}, the one installed ${out.betaKey}`);
  }
  out.updatePending = why.length > 0;
  out.pendingWhy = why;
  return out;
}

// --- appinfo.vdf ---------------------------------------------------------------

// Binary KeyValues: a type byte, a key (a u32 index into the string table in
// v29, a NUL-terminated string in v28), a value; 0x08 (or 0x0b) closes a
// block. Every read is held inside the app's own entry.
function readBinaryKv(b, start, end, strings, bad) {
  let p = start;
  const need = (k, what) => { if (p + k > end) throw bad(`${what} runs past the app's entry at byte ${p}`); };
  const cstr = (what) => {
    const z = b.indexOf(0, p);
    if (z < 0 || z >= end) throw bad(`${what} with no end inside the app's entry at byte ${p}`);
    const s = b.toString('utf8', p, z);
    p = z + 1;
    return s;
  };
  const block = (depth) => {
    if (depth > 64) throw bad('key-values nested past 64 levels');
    const obj = Object.create(null);
    for (;;) {
      need(1, 'a key-value block');
      const type = b[p++];
      if (type === 0x08 || type === 0x0b) return obj;
      let key;
      if (strings) {
        need(4, 'a key index');
        const k = b.readUInt32LE(p);
        p += 4;
        if (k >= strings.length) throw bad(`key index ${k} past the string table's ${strings.length} strings`);
        key = strings[k];
      } else {
        key = cstr('a key');
      }
      switch (type) {
        case 0x00: obj[key] = block(depth + 1); break;
        case 0x01: obj[key] = cstr('a string'); break;
        case 0x02: need(4, 'an int32'); obj[key] = b.readInt32LE(p); p += 4; break;
        case 0x03: need(4, 'a float'); obj[key] = b.readFloatLE(p); p += 4; break;
        case 0x04: case 0x06: need(4, 'a pointer or colour'); obj[key] = b.readUInt32LE(p); p += 4; break;
        case 0x05: {
          let z = p;
          while (z + 1 < end && (b[z] !== 0 || b[z + 1] !== 0)) z += 2;
          if (z + 1 >= end) throw bad(`a wide string with no end at byte ${p}`);
          obj[key] = b.toString('utf16le', p, z);
          p = z + 2;
          break;
        }
        case 0x07: need(8, 'a uint64'); obj[key] = b.readBigUInt64LE(p).toString(); p += 8; break;
        case 0x0a: need(8, 'an int64'); obj[key] = b.readBigInt64LE(p).toString(); p += 8; break;
        default: throw bad(`a value of type 0x${type.toString(16)} at byte ${p - 1}, which this reader does not know`);
      }
    }
  };
  return block(0);
}

/**
 * One app's branches out of Steam's appcache/appinfo.vdf.
 *
 * Returns {path, error, format, appid, lastUpdated, changeNumber, branches}:
 * branches is {name: {buildid, description, timeupdated, timebuildupdated}}
 * (times ISO, null where absent), lastUpdated when Steam last refreshed the
 * app's entry. A missing file, or an app the file does not hold, comes back
 * with `error` set. A file of another format - any magic but v28's and v29's,
 * or an entry that runs past its bounds - throws SteamFormatError.
 */
export function readAppInfo(vdfPath, appid = APP_ID) {
  const id = String(appid);
  if (!/^\d+$/.test(id)) throw new TypeError(`readAppInfo: an app id is digits, got ${JSON.stringify(appid)}`);
  const want = Number(id);
  const out = {
    path: vdfPath, error: null, format: null, appid: id, lastUpdated: null, changeNumber: null,
    branches: Object.create(null),
  };
  let b;
  try {
    b = readFileSync(vdfPath);
  } catch (e) {
    out.error = readError(e);
    return out;
  }
  const bad = (what) => new SteamFormatError(`${vdfPath}: ${what}`);
  if (b.length < 8) throw bad(`${b.length} bytes - too short to be Steam's appinfo.vdf`);
  const magic = b.readUInt32LE(0);
  if (magic !== APPINFO_V28 && magic !== APPINFO_V29) {
    throw bad(`magic 0x${magic.toString(16).padStart(8, '0')} is a format of appinfo.vdf this reader does not know `
      + '(it reads v28, 0x07564428, and v29, 0x07564429) - refusing to guess at it');
  }
  out.format = magic === APPINFO_V29 ? 'v29' : 'v28';
  let off = 8;
  let end = b.length;
  let strings = null;
  if (magic === APPINFO_V29) {
    if (b.length < 16) throw bad('the v29 header is cut short');
    const table = Number(b.readBigInt64LE(8));
    if (!(table >= 16 && table + 4 <= b.length)) throw bad(`the string table is said to start at ${table}, outside the file's ${b.length} bytes`);
    off = 16;
    end = table;
    const count = b.readUInt32LE(table);
    strings = [];
    let p = table + 4;
    for (let k = 0; k < count; k++) {
      const z = b.indexOf(0, p);
      if (z < 0) throw bad(`the string table ends after ${k} of its ${count} strings`);
      strings.push(b.toString('utf8', p, z));
      p = z + 1;
    }
  }
  // The app list ends with an app id of 0 (in v29, just before the string
  // table): a list that stops without it was cut, and an app missing from it
  // cannot be told from an app the file never held.
  let closed = false;
  while (off + 4 <= end) {
    const app = b.readUInt32LE(off);
    if (app === 0) {
      closed = true;
      break;
    }
    if (off + 8 > end) throw bad(`app ${app}'s entry is cut short`);
    const size = b.readUInt32LE(off + 4);
    const next = off + 8 + size;
    if (next > end) throw bad(`app ${app}'s entry runs past the end of the app list (${next} > ${end})`);
    if (app === want) {
      // infoState u32, lastUpdated u32, picsToken u64, sha1[20],
      // changeNumber u32, binary sha1[20] - then the key-values.
      if (size < 60) throw bad(`app ${app}'s entry is ${size} bytes, shorter than its own header`);
      out.lastUpdated = isoOf(b.readUInt32LE(off + 12));
      out.changeNumber = b.readUInt32LE(off + 44);
      const kv = readBinaryKv(b, off + 68, next, strings, bad);
      const info = pick(kv, 'appinfo') ?? kv;
      const branches = pick(pick(info, 'depots'), 'branches');
      if (branches && typeof branches === 'object') {
        for (const [name, br] of Object.entries(branches)) {
          if (!br || typeof br !== 'object') continue;
          const description = pick(br, 'description');
          out.branches[name] = {
            buildid: digits(pick(br, 'buildid')),
            description: typeof description === 'string' && description.trim() ? description : null,
            timeupdated: isoOf(pick(br, 'timeupdated')),
            timebuildupdated: isoOf(pick(br, 'timebuildupdated')),
          };
        }
      }
      return out;
    }
    off = next;
  }
  if (!closed) throw bad('the app list stops without its end marker - the file is cut short');
  out.error = `app ${id} is not in it`;
  return out;
}

// --- content_log.txt -------------------------------------------------------------

/**
 * Steam's content log, the lines about one app, in file order:
 *
 *   {at, ms, kind: 'installed', buildid, manifest, branch, depots}
 *       "finished update, 1 mounted depots (BuildID N) : 3672401 (manifest)";
 *       manifest is the app's own depot's, depots every {depot: manifest}
 *   {at, ms, kind: 'beta-changed', buildid: null, manifest: null, branch}
 *       "beta changed: <branch>"
 *   {at, ms, kind: 'depots-updated', buildid: null, manifest: null, branch, depotIds, user}
 *       "config changed : updated depots ..." - Steam heard of a new build
 *       on the branch (user: true for "user config changed", a branch picked)
 *
 * `at` is the time as Steam wrote it - this machine's local time - and `ms`
 * the same instant read in this machine's zone. `branch` on an install is
 * the last branch the log changed to before it, or `branchAtStart` (null:
 * not known) when no line above it says. Never throws: an unreadable file is
 * an empty list whose `error` says why - and a log whose lines about the app
 * stop being in the [YYYY-MM-DD HH:MM:SS] shape this reader knows (none of
 * them is, or the last of them is not: Steam changed how it writes them)
 * says so in `error` too, rather than seem to say nothing more.
 */
export function readContentLog(path, appid = APP_ID, { branchAtStart = null, depot = DEPOT_ID } = {}) {
  const events = [];
  const id = String(appid);
  if (!/^\d+$/.test(id)) throw new TypeError(`readContentLog: an app id is digits, got ${JSON.stringify(appid)}`);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    events.error = readError(e);
    return events;
  }
  const LINE = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\] (.*)$/;
  const INSTALLED = new RegExp(`^AppID ${id} finished update, \\d+ mounted depots? \\(BuildID (\\d+)\\) : (.*)$`);
  const BETA = new RegExp(`^AppID ${id} beta changed: ?(.*)$`);
  const DEPOTS = new RegExp(`^AppID ${id} (user )?config changed : updated depots (.*)$`);
  const tag = `AppID ${id} `;
  let branch = branchAtStart;
  let named = 0;
  let shaped = 0;
  let lastShaped = true;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(tag)) continue;
    named++;
    const m = LINE.exec(line);
    lastShaped = !!m;
    if (!m) continue;
    shaped++;
    const at = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
    const ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    const msg = m[7].trim();
    let x;
    if ((x = INSTALLED.exec(msg))) {
      const depots = Object.create(null);
      for (const d of x[2].matchAll(/(\d+) \((\d+)\)/g)) depots[d[1]] = d[2];
      const manifest = depots[depot] ?? Object.values(depots)[0] ?? null;
      events.push({ at, ms, kind: 'installed', buildid: x[1], manifest, branch, depots });
    } else if ((x = BETA.exec(msg))) {
      branch = x[1].trim() || 'public';
      events.push({ at, ms, kind: 'beta-changed', buildid: null, manifest: null, branch });
    } else if ((x = DEPOTS.exec(msg))) {
      events.push({
        at, ms, kind: 'depots-updated', buildid: null, manifest: null, branch,
        depotIds: x[2].split(/[\s,]+/).filter((d) => /^\d+$/.test(d)), user: !!x[1],
      });
    }
  }
  // A Steam client that writes its lines another way leaves the old ones
  // above the new: the last line about the app tells, not the count.
  if (named > 0 && shaped === 0) {
    events.error = `${named} line${named === 1 ? ' names' : 's name'} AppID ${id} and none has the [YYYY-MM-DD HH:MM:SS] shape this reader knows`;
  } else if (!lastShaped) {
    events.error = `the last of the ${named} lines that name AppID ${id} is not in the [YYYY-MM-DD HH:MM:SS] shape this reader knows, `
      + `and ${named - shaped} like it were passed over - what Steam wrote since it changed shape is not read`;
  }
  return events;
}

// --- where the files are -------------------------------------------------------

// The library folders a Steam root lists (libraryfolders.vdf), as paths.
function librariesOf(root) {
  const out = [];
  for (const rel of ['steamapps/libraryfolders.vdf', 'config/libraryfolders.vdf']) {
    let text;
    try {
      text = readFileSync(join(root, rel), 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/gi)) out.push(m[1].replace(/\\\\/g, '\\'));
  }
  return out;
}

function hasSteamData(root) {
  return isFile(join(root, 'appcache', 'appinfo.vdf')) || isFile(join(root, 'logs', 'content_log.txt'));
}

/**
 * Where Steam's files about an install are. The app manifest is the
 * install's own library's (gameDir/../../appmanifest_<appid>.acf). Steam's
 * own folder - appinfo.vdf and the content log - is `steamRoot` when given;
 * else the library itself when it is Steam's folder (the default library),
 * else the Steam folder the registry and the default paths name (game.mjs
 * steamRoots), preferring the one whose library list holds this library.
 *
 * Returns {game, library, acf, steamRoot, appinfo, contentLog,
 * contentLogPrevious, missing}: a path for each file found, null for one
 * that is not, and `missing` saying which and where it was looked for.
 */
export function locateSteam(gameDir, { steamRoot = null, appid = APP_ID } = {}) {
  const out = {
    game: null, library: null, acf: null, steamRoot: null, appinfo: null, contentLog: null, contentLogPrevious: null,
    missing: [],
  };
  if (!gameDir) {
    out.missing.push('the install folder (none was given)');
    return out;
  }
  const game = resolve(gameDir);
  out.game = game;
  const common = dirname(game);
  const steamapps = dirname(common);
  if (basename(common).toLowerCase() === 'common' && basename(steamapps).toLowerCase() === 'steamapps') {
    out.library = dirname(steamapps);
    const acf = join(steamapps, `appmanifest_${appid}.acf`);
    if (isFile(acf)) out.acf = acf;
    else out.missing.push(`the app manifest (${acf})`);
  } else {
    out.missing.push(`the app manifest (${game} is not in a Steam library's steamapps/common folder, so no appmanifest_${appid}.acf stands above it)`);
  }

  let root = null;
  let looked = [];
  if (steamRoot) {
    root = resolve(steamRoot);
    looked = [root];
  } else {
    const candidates = [];
    if (out.library) candidates.push(out.library);
    let roots = [];
    if (!(out.library && hasSteamData(out.library))) {
      try {
        roots = steamRoots();
      } catch {
        roots = [];
      }
    }
    for (const r of roots) if (!candidates.some((c) => sameDir(c, r))) candidates.push(r);
    looked = candidates;
    const withData = candidates.filter(hasSteamData);
    root = withData.find((r) => out.library && (sameDir(r, out.library) || librariesOf(r).some((l) => sameDir(l, out.library))))
      ?? withData[0] ?? null;
  }
  out.steamRoot = root;
  if (root) {
    const info = join(root, 'appcache', 'appinfo.vdf');
    if (isFile(info)) out.appinfo = info;
    else out.missing.push(`Steam's appinfo.vdf (${info})`);
    const log = join(root, 'logs', 'content_log.txt');
    if (isFile(log)) out.contentLog = log;
    else out.missing.push(`Steam's content log (${log})`);
    const prev = join(root, 'logs', 'content_log.previous.txt');
    if (isFile(prev)) out.contentLogPrevious = prev;
  } else {
    out.missing.push(`Steam's appinfo.vdf and content log (no Steam folder holds them; looked in ${looked.join(', ') || 'nothing'})`);
  }
  return out;
}

// --- all of it --------------------------------------------------------------------

/**
 * Everything Steam says about an install, and the verdict.
 *
 *   installed   {buildid, branch, selectedBranch, manifest, updatePending,
 *               pendingWhy, targetBuildId, stateFlags, state, lastUpdated,
 *               installedAt} - from the app manifest (installedAt: the first
 *               time the content log says this build was installed), or
 *               null when no manifest of this folder can be read
 *   live        the public branch from appinfo.vdf {buildid, description,
 *               timeupdated, timebuildupdated}, or null
 *   branches    every branch appinfo.vdf lists, or null
 *   appinfoUpdated  when Steam last refreshed the app's entry in appinfo.vdf
 *   installs    every install the content logs record [{at, buildid,
 *               manifest, branch}]
 *   verdict     'live' | 'live-behind' | 'preview' | 'unknown', and `why`
 *   missing     what could not be read, and where it was looked for
 *
 * Never throws.
 */
export function steamState(gameDir, { steamRoot = null, appid = APP_ID, depot = DEPOT_ID } = {}) {
  const where = locateSteam(gameDir, { steamRoot, appid });
  const missing = [...where.missing];

  let installed = null;
  if (where.acf) {
    const a = readAppManifest(where.acf);
    if (a.error) {
      missing.push(`a readable app manifest (${where.acf}: ${a.error})`);
    } else if (a.installdir && where.game && basename(where.game).toLowerCase() !== a.installdir.toLowerCase()) {
      missing.push(`this folder's app manifest (${where.acf} installs "${a.installdir}", not "${basename(where.game)}")`);
    } else if (!a.buildid) {
      missing.push(`the installed build (${where.acf} names no buildid)`);
    } else {
      installed = {
        buildid: a.buildid, branch: a.betaKey, selectedBranch: a.selectedBetaKey,
        manifest: a.manifests[depot] ?? Object.values(a.manifests)[0] ?? null,
        updatePending: a.updatePending, pendingWhy: a.pendingWhy, targetBuildId: a.targetBuildId,
        stateFlags: a.stateFlags, state: a.state, lastUpdated: a.lastUpdated, installedAt: null,
      };
    }
  }

  let info = null;
  if (where.appinfo) {
    try {
      const r = readAppInfo(where.appinfo, appid);
      if (r.error) missing.push(`app ${appid} in Steam's appinfo.vdf (${where.appinfo}: ${r.error})`);
      else info = r;
    } catch (e) {
      missing.push(`a readable appinfo.vdf (${e.message})`);
    }
  }

  const before = where.contentLogPrevious ? readContentLog(where.contentLogPrevious, appid, { depot }) : [];
  const lastBranch = [...before].reverse().find((e) => e.kind === 'beta-changed')?.branch ?? null;
  const after = where.contentLog ? readContentLog(where.contentLog, appid, { branchAtStart: lastBranch, depot }) : [];
  if (before.error) missing.push(`a readable content log (${where.contentLogPrevious}: ${before.error})`);
  if (after.error) missing.push(`a readable content log (${where.contentLog}: ${after.error})`);
  const installs = [...before, ...after].filter((e) => e.kind === 'installed')
    .map(({ at, buildid, manifest, branch }) => ({ at, buildid, manifest, branch }));
  if (installed) installed.installedAt = installs.find((e) => e.buildid === installed.buildid)?.at ?? null;

  const branches = info ? info.branches : null;
  const live = branches?.public ? { ...branches.public } : null;
  if (info && !live) {
    missing.push(`the public branch in appinfo.vdf (app ${appid} lists ${Object.keys(branches).join(', ') || 'no branch'})`);
  }

  let verdict;
  let why;
  const refreshed = info?.lastUpdated ? ` (appinfo.vdf refreshed ${info.lastUpdated})` : '';
  if (!installed) {
    verdict = 'unknown';
    why = `which build is installed cannot be told - missing ${missing.join('; ') || 'the app manifest'}`;
  } else if (installed.branch !== 'public') {
    verdict = 'preview';
    const desc = branches?.[installed.branch]?.description;
    why = `build ${installed.buildid} from the ${installed.branch} branch${desc ? ` ("${desc}")` : ''}, a test build and not the live update; `
      + (live?.buildid ? `the live build is ${live.buildid}${refreshed}` : `the live build cannot be told - missing ${missing.join('; ')}`);
  } else if (!live?.buildid) {
    verdict = 'unknown';
    why = `build ${installed.buildid} from the public branch, but the live build cannot be told - missing ${missing.join('; ') || 'the public branch\'s build'}`;
  } else if (live.buildid === installed.buildid) {
    // The live build by its manifest - and, while Steam is still switching
    // the branch, committing, validating or paused half way, not yet what
    // the folder holds.
    verdict = installed.updatePending ? 'unknown' : 'live';
    why = `build ${installed.buildid} from the public branch, the build Steam lists as live${refreshed}`
      + (installed.updatePending ? ' - but what the folder holds cannot be told until Steam is done with it' : '');
  } else if (Number(live.buildid) > Number(installed.buildid)) {
    verdict = 'live-behind';
    why = `build ${installed.buildid} from the public branch, but Steam lists ${live.buildid} as the live build${refreshed}: an update is waiting`;
  } else {
    verdict = 'unknown';
    why = `build ${installed.buildid} from the public branch is newer than the live build appinfo.vdf names (${live.buildid})${refreshed}: Steam's cache is behind the install`;
  }
  if (installed?.updatePending) why += `; Steam is not done with the install: ${installed.pendingWhy.join('; ')}`;

  return {
    appid: String(appid), depot: String(depot), game: where.game,
    files: {
      acf: where.acf, appinfo: where.appinfo, contentLog: where.contentLog, contentLogPrevious: where.contentLogPrevious,
      steamRoot: where.steamRoot, library: where.library,
    },
    missing, installed, live, branches, appinfoUpdated: info?.lastUpdated ?? null, appinfoFormat: info?.format ?? null,
    installs, verdict, why,
  };
}
