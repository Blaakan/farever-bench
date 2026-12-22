// ---------------------------------------------------------------------------
// checkpoint.mjs - when a result kept on disk may stand in for computing it.
//
// A sweep that writes each result the moment it is done (`bench layouts`: one
// file per weapon pair) resumes by reading back what is already on disk. A
// file is that result only when it was computed under THE SAME RUN: the same
// game (data.cdb, hlboot.dat and the level files), the same model code, the
// same settings, and a search at least as deep. Anything else is another run's
// number, and resuming it prints that number under this run's header. A pair
// file written in August on another build, at level 25, read back on a later
// build was printed as "Mage 28 ... 545.1" for a pair that build scores 703.1,
// beside pairs computed fresh - which turned the ranking upside down.
//
// So every file such a sweep writes carries the run it was computed under
// (`runRecord`, under the key `run`), and a file is resumed only when
// `staleReasons` finds nothing that differs. A file that records no run - any
// written before this - is another run's by definition.
//
//   runRecord({ cdbSha, bootSha, levelsSha, code, tree, settings, depth })
//       -> { v, cdbSha, bootSha, levelsSha, code, tree, settings, depth }
//     cdbSha, bootSha  the engine's own hashes of data.cdb and hlboot.dat
//     levelsSha        the level files as one hash (drift.mjs levelsShaOf), or
//                      null when they could not be read
//     code             the model's code: src/ and bin/ as one hash
//                      (rate-record.mjs modelTreeHash) - what prices the fight
//                      and the command that sweeps it. The version number does
//                      not move while the model is re-read on a patch day;
//                      this does, with any change to the model's code
//     tree             the whole tree (drift.mjs treeHash), kept to say which
//                      checkout wrote the file and NEVER compared: it moves
//                      with the suite, the tools and the UI too, none of which
//                      can move a pair's number, and a sweep that resumed
//                      nothing after a commit to test/ alone lost hours for it
//     settings         everything else the number depends on - compared
//                      exactly, path by path
//     depth            how hard the search looked ({restarts}): a kept file
//                      that looked at least as hard is as good an answer
//
//   staleReasons(envelope, want) -> [{ key, said }]  ([] when it may resume)
//     key   'record' | 'cdbSha' | 'bootSha' | 'levelsSha' | 'code'
//           | 'settings.<path>' | 'settings' (a file whose settings are not
//           an object) | 'depth.<name>'
//     said  the difference in words, the kept file's side first
//
//   digest(value) -> 16 hex digits: a setting too long to keep whole (an
//     authored rotation), as the sha256 of its canonical text
//
//   runKey(record) -> 8 hex digits: the record less its code (code, tree) and
//     its depth - what a sweep's default folder is named by, so a sweep on
//     other game files or with other settings never lands in another's folder
//
//   flagsBeyond({ flags, repeated }, placed) -> { name: value as typed }:
//     every flag a run was given that `placed` does not name, for the
//     record's settings - so a flag nobody has placed yet is in the record
//
//   LAYOUTS_FLAGS: where `bench layouts` places each flag it reads - held at
//     a path of the record ({ held }), or outside it, with why ({ outside })
//     - and the flags it reads nowhere that another command reads only for
//     what it prints, how it exits or where it serves ({ inert }, with why),
//     which stay out of the record and so out of the default folder's name
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';

// The form of the record (`v`): a file written in another form is read as
// recording no run.
const RUN_RECORD_VERSION = 1;

// One spelling for a value, whatever built it: keys sorted, a Set as its
// sorted members, a Map as an object of its keys, a RegExp as its source, a
// Date as its ISO time, nothing for undefined, and a number JSON cannot hold
// (NaN, Infinity) as its name - so the record a run builds in memory and the
// one read back from its file are the same text.
//
// A value of any other shape is REFUSED, by path: a function, a symbol, a
// BigInt, an instance of a class (its getters and private fields are not its
// own keys), a Map keyed by anything but text or a number (two object keys
// spell the same "[object Object]"), a value that holds itself. Spelled
// anyhow, two different values of such a setting came out the same - a Date
// as {} - and a file computed under one resumed under the other; a setting of
// a shape nobody has read stops the run instead, saying which.
export function canonical(v, path = '') {
  return spell(v, path, new Set());
}

const byText = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

function spell(v, path, open) {
  const here = path || 'the value';
  if (v === undefined) return undefined;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v !== 'object') throw new TypeError(`${here} is a ${typeof v}, which a run record has no spelling for - give the setting as plain data`);
  if (open.has(v)) throw new TypeError(`${here} holds itself, which a run record has no spelling for`);
  open.add(v);
  try {
    const into = (k) => (path ? `${path}.${k}` : String(k));
    if (v instanceof RegExp) return `/${v.source}/${v.flags}`;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    if (Array.isArray(v)) return v.map((x, i) => spell(x, `${here}[${i}]`, open) ?? null);
    if (v instanceof Set) return [...v].map((x) => spell(x, `${here} (a member)`, open) ?? null).sort(byText);
    const entries = [];
    if (v instanceof Map) {
      const seen = new Set();
      for (const [k, x] of v) {
        if (!(typeof k === 'string' || (typeof k === 'number' && Number.isFinite(k)))) {
          const what = k === null ? 'null' : typeof k === 'object' ? 'an object' : typeof k === 'number' ? 'not a finite number' : `a ${typeof k}`;
          throw new TypeError(`${here} is a Map with a key that is ${what}, which a run record has no spelling for - key it by text`);
        }
        if (seen.has(String(k))) throw new TypeError(`${here} is a Map with two keys spelled "${String(k)}"`);
        seen.add(String(k));
        entries.push([String(k), x]);
      }
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError(`${here} is ${/^[A-Za-z_$][\w$]*$/.test(v.constructor?.name ?? '') ? `a ${v.constructor.name}` : 'an object of a class'}, `
          + 'which a run record has no spelling for - give the setting as plain data');
      }
      if (Object.getOwnPropertySymbols(v).length) throw new TypeError(`${here} has a key that is a symbol, which a run record has no spelling for`);
      for (const k of Object.keys(v)) entries.push([k, v[k]]);
    }
    const out = {};
    for (const [k, x] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const c = spell(x, into(k), open);
      if (c !== undefined) out[k] = c;
    }
    return out;
  } finally {
    open.delete(v);
  }
}

export function digest(v) {
  return createHash('sha256').update(JSON.stringify(canonical(v) ?? null)).digest('hex').slice(0, 16);
}

export function runRecord({ cdbSha, bootSha = null, levelsSha = null, code = null, tree = null, settings = {}, depth = {} }) {
  return JSON.parse(JSON.stringify({
    v: RUN_RECORD_VERSION,
    cdbSha: cdbSha ?? null, bootSha: bootSha ?? null, levelsSha: levelsSha ?? null, code: code ?? null, tree: tree ?? null,
    settings: canonical(settings, 'settings') ?? {}, depth: canonical(depth, 'depth') ?? {},
  }));
}

// What a sweep's default folder is named by: the record less the code (the
// model's and the tree's) and the depth. Another build - a new data.cdb, a
// new hlboot.dat, or new level files alone - or another setting is another
// folder, so a sweep never writes over a sweep of other game files or other
// settings; a deeper search, or the same run on newer code, is the same
// folder, where each file is judged by staleReasons.
export function runKey(record) {
  const r = record ?? {};
  return digest({ v: r.v ?? null, cdbSha: r.cdbSha ?? null, bootSha: r.bootSha ?? null, levelsSha: r.levelsSha ?? null, settings: r.settings ?? {} })
    .slice(0, 8);
}

const short = (h) => (h ? String(h).slice(0, 8) : 'none');
const shown = (v) => (v === null || v === undefined ? 'none' : typeof v === 'string' ? v : JSON.stringify(v));

// Every path at which two canonical values differ: into objects, never into
// arrays (a list is one setting).
function differences(was, now, path = '') {
  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (isObj(was) && isObj(now)) {
    const out = [];
    for (const k of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
      out.push(...differences(was[k], now[k], path ? `${path}.${k}` : k));
    }
    return out;
  }
  return JSON.stringify(was ?? null) === JSON.stringify(now ?? null) ? [] : [{ path, was, now }];
}

export function staleReasons(envelope, want) {
  const was = envelope?.run;
  if (!was || typeof was !== 'object' || was.v !== RUN_RECORD_VERSION) {
    const by = [envelope?.version ? `bench ${envelope.version}` : null, envelope?.cdbSha ? `cdb ${short(envelope.cdbSha)}` : null].filter(Boolean);
    return [{
      key: 'record',
      said: (was && typeof was === 'object' ? `it records its run in a form this version does not read (${shown(was.v)})`
        : 'it records no run it was computed under') + (by.length ? ` - written by ${by.join(' on ')}` : ''),
    }];
  }
  const out = [];
  const hash = (key, what) => {
    if ((was[key] ?? null) !== (want[key] ?? null)) out.push({ key, said: `${what} ${short(was[key])}, this run's ${short(want[key])}` });
  };
  hash('cdbSha', 'data.cdb');
  hash('bootSha', 'hlboot.dat');
  hash('levelsSha', 'the level files');
  // The model's code, not the whole tree: `tree` is provenance only.
  hash('code', 'the model\'s code (src/, bin/)');
  for (const d of differences(was.settings ?? {}, want.settings ?? {})) {
    // A file whose settings are not an object at all differs at the top.
    const at = d.path || 'settings';
    out.push({ key: d.path ? `settings.${d.path}` : 'settings', said: `${at} ${shown(d.was)}, this run ${shown(d.now)}` });
  }
  for (const [k, n] of Object.entries(want.depth ?? {})) {
    const had = was.depth?.[k];
    if (!(typeof had === 'number' && typeof n === 'number' && had >= n)) {
      out.push({ key: `depth.${k}`, said: `${k} ${shown(had)}, this run asks ${shown(n)}` });
    }
  }
  return out;
}

// THE FLAGS OF A RUN. A record holds each setting through what it resolves to
// - the level, the fight, the rarities a search may hand out - at a path the
// command lists by hand, and a flag added to the bench later is in no such
// list until someone puts it there: a sweep would then resume across two
// values of it without a word. So the record also keeps, as typed, every
// flag given that the command's table does not place. Until it is placed, two
// values of it are two runs (and two default folders), never one resumed as
// the other; placing it only spares a recompute when it is typed two ways
// for one value (`--class mage`, `--class Mage`). A flag the table names as
// inert is placed too, so `--verbose` added when a sweep is resumed does not
// send it to a new folder to compute every pair again.
export function flagsBeyond({ flags = {}, repeated = {} } = {}, placed = {}) {
  const out = {};
  for (const [k, v] of Object.entries(flags ?? {})) if (!Object.hasOwn(placed, k)) out[k] = v;
  for (const [k, v] of Object.entries(repeated ?? {})) if (!Object.hasOwn(placed, k)) out[k] = Array.isArray(v) ? [...v] : v;
  return out;
}

// WHERE `bench layouts` PLACES EACH FLAG IT READS. `held` is the path of the
// run record that holds what the flag resolves to; `outside` is why the flag
// cannot move a pair's number. `inert` is a flag nothing on the way to a
// layouts run reads, which another command reads for what it prints, how it
// exits or where it serves - never for a number - and why. A flag given that
// is not here goes into the record as typed (flagsBeyond). The suite holds the
// table to the code: every flag read on the way to a layouts run - the setup,
// the build it starts from, the command itself, and every function of
// bin/bench.mjs they hand `args` to, in any place among its arguments, as
// `args` - is held or outside, no inert one is read there, and every held
// path is in the record the command writes - but a `whenGiven` one, which
// the record holds only where the flag was given, so that a run that never
// gives it keeps the key it had before the flag existed.
const held = (path, { whenGiven = false } = {}) => Object.freeze(whenGiven ? { held: path, whenGiven } : { held: path });
const outside = (why) => Object.freeze({ outside: why });
const inert = (why) => Object.freeze({ inert: why });
const SWEPT = 'which pairs are swept - a pair is its file\'s name, not part of its record';
export const LAYOUTS_FLAGS = Object.freeze({
  // the build the sweep starts from, less what each pair searches
  class: held('settings.base.class'), level: held('settings.level'),
  build: held('settings.base'), import: held('settings.base'), questlog: held('settings.base'), 'questlog-build': held('settings.base'),
  // what a search may hand out, and how a piece is taken to roll
  stars: held('settings.stars'), rarity: held('settings.rarities'), 'rarity-cap': held('settings.rarityCap'),
  'no-rarity-roll': held('settings.rarityRoll'), drops: held('settings.assume.dropsScale'),
  exclude: held('settings.exclude'), 'include-all': held('settings.includeAll'),
  infusions: held('settings.infusions'), 'infusion-stat': held('settings.infusionStat'),
  'class-skills': held('settings.classSkills'), rank: held('settings.rank'), 'talent-points': held('settings.talentPoints'),
  'weapon-rank': held('settings.weaponRanks', { whenGiven: true }),
  // the question
  goal: held('settings.goal'), weight: held('settings.weights'), mix: held('settings.mix'),
  // the fight
  target: held('settings.target'), 'target-level': held('settings.targetLevel'),
  'target-health': held('settings.fight.targetHealth'), targets: held('settings.fight.targets'),
  fight: held('settings.fight.seconds'), fights: held('settings.fight.count'), lookahead: held('settings.fight.lookahead'),
  'give-back-fights': held('settings.fight.giveBackFights'),
  'rotation-file': held('settings.rotation'),
  // the model's assumptions
  'fervor-scope': held('settings.assume.fervorScope'), 'no-fervor-damage': held('settings.assume.fervorScope'),
  'no-mastery': held('settings.assume.mastery'), 'tick-source': held('settings.assume.tickSource'),
  'chain-persists': held('settings.assume.chainResets'), 'behind-fraction': held('settings.assume.behindFraction'),
  'swing-floor': held('settings.assume.swingFloor'), pickups: held('settings.assume.pickupShare'), fps: held('settings.assume.fps'),
  catches: held('settings.assume.catchShare'), 'volley-lands': held('settings.assume.volleyLands'),
  'spark-surge': held('settings.assume.sparkSurge'), 'spark-cube': held('settings.assume.sparkCube'),
  // a stat profile is read into the setup; held, not assumed unused
  profile: held('settings.profile'), 'profile-base': held('settings.profileValues'), 'profile-peak': held('settings.profileValues'),
  // how hard each pair is searched: compared as "at least", not "the same"
  restarts: held('depth.restarts'),
  game: outside('which install is read - the record holds its data.cdb, hlboot.dat and level files by hash'),
  main: outside(SWEPT), arsenal: outside(SWEPT),
  out: outside('where the pair files are written'),
  json: outside('where one file of every pair is written, or whether a report goes to stdout'),
  show: outside('how many layouts are printed in full'),
  fresh: outside('whether a file on disk is read at all'),
  workers: outside('how many threads each pair\'s search prices on - the answer is the same at any count'),
  capture: outside('read beside a modkit dump by bench verify, and by no other command'),
  // read by another command, for what it prints, how it exits or where it serves
  verbose: inert('how much bench optimize prints beside its answer'),
  all: inert('how many rows bench rank prints'),
  check: inert('whether bench import exits 1 on the problems it prints'),
  open: inert('whether bench ui opens a browser on its page'),
  port: inert('the port bench ui serves its page on'), host: inert('the address bench ui serves its page on'),
});
