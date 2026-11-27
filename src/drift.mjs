// ---------------------------------------------------------------------------
// drift.mjs - what changed under the model when the game updated.
//
// The model's whole trust story is that every number is read from the game's
// own data, so a patch is not a maintenance chore - it is an event this tool
// must detect, enumerate, and convert into a work list. Three artifacts:
//
//   FINGERPRINT   model/fingerprint.json, committed. One hash per row of every
//                 sheet the model consumes (and a second one with the row's
//                 texts and visuals stripped and its enums decoded by name, so
//                 a renamed skill or a renumbered enum is not a changed
//                 skill; and on the sheets a SHEET check answers for, a third
//                 with the enums left out, so a flag flip is not mistaken for
//                 a number moving), one per skill script and the hook names each
//                 script declares, the talent trees of the player classes, the
//                 column schema of the consumed sheets (every enum and flags
//                 case, every custom-type case - the things the readers decode
//                 by NAME and therefore cannot see arrive), one hash per sheet
//                 the bench does NOT read (so a system arriving in an unread
//                 sheet is at least named), the classes of the packages the
//                 model cites, and - for every bytecode citation in the source
//                 and the living docs - the function it resolved to, how many
//                 ops its body had, a hash of that body's SHAPE, whether the
//                 body is a server-only stub, and for a closure (which has
//                 no name) the named function that creates it. A pick the
//                 resolver itself calls SUSPECT is not recorded, and the
//                 citations an acceptance let through stale are listed
//                 beside the table with where each was estimated to be.
//                 And what the search reads in the LEVEL FILES, which are not
//                 in data.cdb at all (sources.mjs prefabRecord): every
//                 release gate by name - a Heroic's status, a merchant's -
//                 the enum those are decoded by, every shop list, and a hash
//                 per level of the loot tables, items and units its rows
//                 name. Small enough to diff in a PR.
//
//   DRIFT REPORT  the difference between the stored fingerprint and the
//                 install as it stands: rows added, removed and changed per
//                 sheet, scripts whose text moved and the hooks they grew,
//                 talents that moved, columns and cases that appeared,
//                 citations whose function moved, changed body, lost its body
//                 or vanished.
//
//   WORK LIST     each change mapped to what it invalidates. A changed skill
//                 script needs its readers re-run AND a dummy session on
//                 whatever grants the skill - the reader can re-read text, but
//                 only a capture can confirm the model's reading of it. A
//                 changed constant or attribute row moves the sheet, which
//                 `bench verify`'s SHEET check can confirm from a snapshot
//                 taken on THIS build (an older one carries the old build's
//                 numbers). A new enum case or a new script hook is a model
//                 re-read: the readers name every case and hook they
//                 understand, so one none of src/ names is unread until
//                 someone reads it. A citation has four fates. MOVED with the
//                 same body is free to re-anchor (the name is the identity,
//                 the findex a cache - `bench update --reanchor` does it). A
//                 body that CHANGED is a formula to re-read. A STUB is a
//                 function the client no longer carries: the formula it
//                 anchored cannot be re-read on this build at all, and the
//                 citing sentence has to say so. A VANISHED one means a
//                 formula's source no longer exists and the formula is
//                 unverified until someone re-reads the new code. A removed
//                 row is cross-referenced against the source and the living
//                 docs: cited somewhere is model work, cited nowhere is a
//                 note.
//
// The fingerprint only updates on --accept, so the drift report is stable and
// repeatable while the work it names is being done.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  readFileSync, readdirSync, existsSync, statSync, writeFileSync, mkdirSync,
  openSync, readSync, closeSync, fstatSync,
} from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { COMBAT_CATEGORIES } from './catalog.mjs';
import { prefabRecord, releaseStatusOpens, buildSources, GIVES, SHOP_LINE_READS } from './sources.mjs';
// The bench's own target reader, for what a priced target's row change moves
// (workList, targetReadings). Neither module imports this one.
import { Cdb } from './cdb.mjs';
import { buildContext } from './model.mjs';
import { buildCombat } from './damage.mjs';

// Every top-level sheet the bench reads anywhere - the model in src/, the
// commands in bin/ and tools/, and the UI server in ui/. A sheet not listed
// here can change without the drift report noticing, so the list errs wide -
// unused columns hashing along costs a false positive at worst, never a false
// negative on a sheet that matters. The suite lints this list against every
// literal sheet name read through a cdb in all four directories, so a new
// reader cannot forget to register its sheet.
//
// `slot` is deliberately absent: it is not a sheet, it is the `itemType@slot`
// column, and itemType is here. `moveSet` is the base-attack chain length the
// weapons table calls CHAIN; `craft` decides which items count as crafted.
// `gameTerm`, `color` and `icon` are the UI's: term links, class colours,
// class icons. So are `gameBeat`, one more sheet a description's [link] can
// resolve through, and `text`, whose rows the tooltips fill - an infusion's
// set title, the seconds and metres a duration and a range are printed in.
// Nothing numeric reads any of the five, so their drift is a note.
// `faction` is the UI's as well: the NAME a faction is shown under ("Apix",
// where the row id is `Bee`) - on an infusion, on the piece whose bonus line
// it lights, and wherever a text links one. sources.mjs prints the same names
// in its sentences. Names only, so its drift is a note too.
export const SHEETS = [
  'skill', 'item', 'itemType', 'attribute', 'affix', 'statusType', 'rarity',
  'constant', 'unit', 'aptitude', 'affinity', 'craft', 'moveSet',
  'faction',
  'gameBeat', 'text',
  'gameTerm', 'color', 'icon',
  // What hands an item out (sources.mjs): the loot tables. The release-status
  // enum it also needs is NOT here: it is reached through the column that
  // borrows it (`structRef: types@props@releaseStatus`), not by a sheet name,
  // and a status that enum stops naming is refused at the point of use -
  // nothing is withheld and the output says why. The fingerprint records
  // that enum with the level files' gates it decodes (`prefabs`, below).
  'lootTable',
];

const h = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

// HOW A ROW IS HASHED, and the number of that recipe, written into every
// fingerprint (`hashVersion`). Recipe 1 hashed JSON.stringify of the row as
// stored, which is two facts about the serialiser besides the row: the order
// its keys were written in, and whether an empty list was written at all. The
// preview data of November 2026 was re-written by another serialiser - Sword_Start's
// `faction` key moved in front of `flags` with no column moved - and
// unit.talentTrees turned optional, after which CastleDB omits the empty list
// it used to write: 73 item rows and 487 unit rows "changed" with nothing in
// them changed, and 384 of the unit rows reached the in-game list as targets
// to re-measure. Recipe 2 hashes the row with its keys sorted at every depth,
// lists kept in their order, and a key whose value is an empty list left out:
// to every reader here an absent list and an empty one are the same (they read
// `row.x ?? []`). Nothing else is folded - an empty object, a null, a value
// equal to the column's defaultValue: none of them flipped on that build, a
// null is a value the rows hold, and `{}` is truthy to a presence test.
export const HASH_VERSION = 2;
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const k of Object.keys(v).sort()) {
    if (Array.isArray(v[k]) && v[k].length === 0) continue;
    out[k] = canonical(v[k]);
  }
  return out;
}
const hashOf = (v, version = HASH_VERSION) => h(JSON.stringify(version >= 2 ? canonical(v) : v));

// The parts of a row no number depends on. Stripped before the second hash,
// so a renamed skill, a recoloured item or a new hit effect is a note and not
// a work item. Top-level keys are text; the deep keys are visual wherever
// they sit (a step's `visuals`, a unit's `models`).
const COSMETIC_TOP = new Set(['texts', 'notes', 'desc', 'name', 'flavorDesc', 'author']);
const COSMETIC_DEEP = new Set(['visuals', 'gfx', 'anim', 'sfx', 'fxs', 'fx', 'sound', 'sounds', 'camRumble',
  'icon', 'icons', 'color', 'colour', 'model', 'models', 'prefab', 'defaultIcons', 'portraitGroup', 'hitFx']);
export function stripCosmetic(row, top = true) {
  if (Array.isArray(row)) return row.map((x) => stripCosmetic(x, false));
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (COSMETIC_DEEP.has(k) || (top && COSMETIC_TOP.has(k))) continue;
    out[k] = stripCosmetic(v, false);
  }
  return out;
}

// An enum ("5:A,B") or flags ("10:A,B") column: its kind and its cases. A
// kind change with the same cases turns an index into a bitmask, so the two
// are only comparable case-by-case when the kind agrees.
const enumCases = (typeStr) => {
  const m = /^(5|10):(.*)$/.exec(String(typeStr ?? ''));
  return m ? { kind: m[1], cases: m[2].split(',').filter(Boolean) } : null;
};

// A row with every enum and flags value replaced by its case NAMES, nested
// sheets included ("skill@steps@effects" is how CastleDB names the sheet behind
// a list column). The rows store an index or a bitmask; a patch that removes a
// case from the MIDDLE of the list renumbers every later one - itemType.flags
// lost `Equippable` at bit 1 in the October 2026 build and twenty rows changed
// in nothing but that number. Hashing names instead of numbers is what keeps a
// renumbering from reading as twenty changed rows, and it is the same decode
// the readers perform.
const colTypes = new WeakMap();
export function decodeRow(cdb, sheetName, row, { dropEnums = false } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  let perCdb = colTypes.get(cdb);
  if (!perCdb) colTypes.set(cdb, perCdb = new Map());
  let cols = perCdb.get(sheetName);
  if (cols === undefined) {
    const s = cdb.sheets?.get?.(sheetName);
    cols = s?.columns ? new Map(s.columns.map((c) => [c.name, String(c.typeStr ?? '')])) : null;
    perCdb.set(sheetName, cols);
  }
  if (!cols) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const t = cols.get(k);
    const e = t ? enumCases(t) : null;
    if (e && dropEnums) continue;
    if (e && Number.isInteger(v) && v >= 0) {
      if (e.kind === '5') out[k] = e.cases[v] ?? v;
      else {
        const names = e.cases.filter((_, i) => Math.floor(v / 2 ** i) % 2 === 1);
        // A bit past the last case has no name; keep it visible as a number.
        const rest = Math.floor(v / 2 ** e.cases.length);
        out[k] = rest ? [...names, `bits>>${e.cases.length}=${rest}`] : names;
      }
    } else if (t === '8' && Array.isArray(v)) out[k] = v.map((x) => decodeRow(cdb, `${sheetName}@${k}`, x, { dropEnums }));
    else if (t === '17' && v && typeof v === 'object') out[k] = decodeRow(cdb, `${sheetName}@${k}`, v, { dropEnums });
    else out[k] = v;
  }
  return out;
}

// What a number can depend on in a row: cosmetics out, enums by name. A skill
// row's script is left out as well - not because nothing depends on it, but
// because it has a hash and a work item of its own, and "the script changed"
// must not also read as "the row changed": with the text inside this hash
// every script change was counted twice and nothing could say whether the
// steps, effects or vars had moved besides.
const coreOf = (cdb, sheetName, row) => {
  const core = stripCosmetic(decodeRow(cdb, sheetName, row));
  if (sheetName === 'skill' && core && typeof core === 'object' && 'script' in core) delete core.script;
  return core;
};

// The schema of EVERY sheet, nested sheets included ("skill@steps" is a sheet
// of its own in CastleDB's naming), as the raw typeStr per column - an enum's
// cases live in that string ("5:Damage,Heal,..."), so keeping the text rather
// than a hash is what lets the diff say WHICH case arrived. Version 1 of this
// record held the sheets the bench reads and typeStr alone, and was blind to
// the rest: the preview build's new shop column element@props@shop.lootTable,
// a new top-level sheet, unit.talentTrees turning optional (the cause of 487
// changed rows). So version 2 keeps every sheet, and beside each typeStr
// (`attrs`) what else a column says about its rows:
//
//   opt           rows may leave it out (CastleDB then writes nothing)
//   kind          localizable, hidden, script
//   scope         where an id must be unique
//   shared        (the editor's flag, kept: it is the column's own)
//   structRef     the column whose definition it borrows - fifteen columns
//                 of the sheets the bench reads hold no typeStr of their own
//                 and take one from `types@props` (skillVal, gains,
//                 releaseStatus...); `type` is that borrowed typeStr, so a
//                 change there is a change of every column borrowing it
//   defaultValue  what the editor writes into a new row
//
// documentation, display and editor are the editor's and left out. Per sheet,
// the props that say where its rows live (`dataFiles`) and what it is
// (`isProps`, `hasIndex`, `hasGroup`); and of data.cdb itself, a hash per
// top-level key besides sheets and customTypes (`root`).
//
// Those are the keys the data carries today, not the ones it may: a record
// that kept only them was blind to a key nobody had seen - a currency on a
// merchant's line, the loader's own `enumStr` written into the data, a sheet
// prop such as `formulas`. So every key a column or a sheet's props carry is
// recorded, but the editor's own (COLUMN_SKIP: and a column's name and
// typeStr, kept above; PROPS_SKIP), and a record says so (`everyKey`). Two
// such records compare every key; one written before is compared on the
// keys listed here alone, so a key it never recorded is not called new.
const COLUMN_ATTRS = ['opt', 'kind', 'scope', 'shared', 'structRef', 'defaultValue'];
const SHEET_PROPS = ['dataFiles', 'isProps', 'hasIndex', 'hasGroup'];
const COLUMN_SKIP = ['name', 'typeStr', 'documentation', 'display', 'editor'];
const PROPS_SKIP = ['editor', 'displayIcon', 'displayColumn', 'hide', 'separatorTitles'];
const attrValue = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : v);
function borrowedDef(cdb, structRef) {
  const at = String(structRef).lastIndexOf('@');
  if (at < 0) return null;
  return cdb.sheets?.get?.(structRef.slice(0, at))?.columns?.find((c) => c.name === structRef.slice(at + 1)) ?? null;
}
export function schemaOf(cdb) {
  const sheets = {}, attrs = {}, props = {};
  for (const [name, s] of cdb.sheets ?? []) {
    const cols = {}, at = {};
    for (const c of s.columns ?? []) {
      cols[c.name] = String(c.typeStr ?? '');
      const a = {};
      for (const k of Object.keys(c)) {
        if (COLUMN_SKIP.includes(k) || k === 'type') continue;
        const v = c[k];
        if (v == null || ((k === 'opt' || k === 'shared') && v === false)) continue;
        a[k] = attrValue(v);
      }
      if (c.structRef) {
        const def = borrowedDef(cdb, c.structRef);
        a.type = def ? String(def.typeStr ?? '') : null;
      }
      if (Object.keys(a).length) at[c.name] = a;
    }
    sheets[name] = cols;
    if (Object.keys(at).length) attrs[name] = at;
    const p = {};
    for (const k of Object.keys(s.props ?? {})) if (!PROPS_SKIP.includes(k) && s.props[k] != null && s.props[k] !== false) p[k] = attrValue(s.props[k]);
    if (Object.keys(p).length) props[name] = p;
  }
  const customTypes = {};
  for (const [name, t] of cdb.customTypes ?? []) {
    customTypes[name] = (t.cases ?? [])
      .map((c) => `${c.name}(${(c.args ?? []).map((a) => a.name).join(',')})`).join('|');
  }
  const root = {};
  for (const k of Object.keys(cdb.raw ?? {}).sort()) if (k !== 'sheets' && k !== 'customTypes') root[k] = h(JSON.stringify(cdb.raw[k]));
  return { version: 2, everyKey: true, sheets, attrs, props, customTypes, root };
}

// The hook names a script declares: `function onInflictDamage(hit)` and the
// like. The readers know a fixed vocabulary of them, so a new name is exactly
// the kind of change a text hash cannot describe.
export function hooksOf(script) {
  const names = new Set();
  const RE = /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  for (let m; (m = RE.exec(String(script ?? '')));) names.add(m[1]);
  return [...names].sort();
}

// The talent trees of every unit that has one, as skill -> "tier:branch:max".
// They live inside the unit row, where a moved talent would otherwise surface
// as nothing more than "unit Warrior changed". The branch is an enum and is
// recorded by its case NAME (the row stores an index, and a renumbered enum
// would read as every talent moving); the max is the point cap on the
// talent's own skill row (props.talent.maxPoints) - the tree row has no such
// column, and a cap that moved changes the budget exactly as a tier does.
export function talentsOf(cdb) {
  const out = {};
  let skills = null, branches = null;
  try { skills = cdb.byId('skill'); } catch { /* no skill sheet: no caps */ }
  try { branches = cdb.enumValues('unit@talentTrees@talents', 'branch'); } catch { /* not an enum here */ }
  for (const u of cdb.lines('unit')) {
    if (!(u.talentTrees ?? []).length) continue;
    const m = {};
    for (const tr of u.talentTrees) {
      for (const t of tr.talents ?? []) {
        if (!t?.skill) continue;
        const branch = Number.isInteger(t.branch) ? (branches?.[t.branch] ?? t.branch) : (t.branch ?? '?');
        m[t.skill] = `${t.tier ?? '?'}:${branch}:${skills?.get(t.skill)?.props?.talent?.maxPoints ?? '-'}`;
      }
    }
    out[u.id] = m;
  }
  return out;
}

// The cases of the bytecode's own enum of column types (cdb.ColumnType), in
// order: a typeStr's leading number is an index into it. Null when the
// bytecode holds no such enum.
export function columnTypesOf(code) {
  const t = (code?.types ?? []).find((x) => x?.kind === 18 && /(^|\.)ColumnType$/.test(String(x.name ?? '')) && /^cdb\./.test(String(x.name)));
  return t?.constructs?.length ? t.constructs.map((c) => c.name) : null;
}

// A qualified function name is package.Class.method; a dollar marks the
// class's static side and is punctuation, not identity.
const classOfFn = (qualified) => String(qualified).split('.').slice(0, -1).join('.');
const packageOfClass = (cls) => String(cls).replace(/\$/g, '').split('.').slice(0, -1).join('.');

// The code half of "what arrived": the bytecode report used to list citations
// and nothing else, so a whole new class - the infusion helper of the October
// 2026 build - was never named. Recording every class would add a quarter of
// a megabyte to a file meant to be diffed, so this keeps to the packages the
// model actually cites: one "count:hash" per class there, and the method names
// themselves for the classes that own a cited function. The compiled twins of
// the skill scripts (one class per script) are left out - the scripts are
// diffed from the data, text and hooks both.
export function classesOf(code, resolved) {
  if (!code?.fnNames || !resolved) return null;
  const cited = new Set(Object.values(resolved).map((r) => r?.qualified).filter(Boolean).map(classOfFn));
  const scriptPkg = (pkg) => /^script\.skills(\.|$)/.test(pkg);
  const packages = new Set([...cited].map(packageOfClass).filter((p) => !scriptPkg(p)));
  const byClass = new Map();
  for (const [, name] of code.fnNames) {
    if (String(name).endsWith('[native]')) continue;
    const cls = classOfFn(name);
    if (!cls || !packages.has(packageOfClass(cls))) continue;
    (byClass.get(cls) ?? byClass.set(cls, []).get(cls)).push(String(name).split('.').pop());
  }
  const classes = {}, methods = {};
  for (const cls of [...byClass.keys()].sort()) {
    const names = [...new Set(byClass.get(cls))].sort();
    classes[cls] = `${names.length}:${h(names.join(' ')).slice(0, 6)}`;
    if (cited.has(cls)) methods[cls] = names.join(' ');
  }
  return { packages: [...packages].sort(), classes, methods };
}

// The sheets whose changed rows the work list sends to a SHEET check. That
// check compares numbers, and a flag is not one: the four primary attributes
// "changed" in the October 2026 build by gaining one flag bit and were routed
// to a check that could never see it. So these sheets get a third hash, of
// the row with its enum and flags columns left out: second hash moved, third
// did not -> nothing but a flag or an enum value moved.
const SHEET_CHECKED = ['constant', 'attribute', 'rarity', 'affix', 'item', 'aptitude'];

// The three hashes of every row of one sheet, by one recipe (see HASH_VERSION):
// the row as stored, its core (coreOf) and, on the SHEET-checked sheets, its
// core with the enums left out. Null when the data has no such sheet.
function sheetHashes(cdb, name, version = HASH_VERSION) {
  let lines;
  try { lines = cdb.lines(name); } catch { return null; }
  const rows = {}, cores = {};
  const nums = SHEET_CHECKED.includes(name) ? {} : null;
  for (const r of lines) {
    // `craft` rows have no id: the item they make is the identity.
    const id = r?.id ?? (name === 'craft' ? r?.item : null);
    // A blank id is a row nobody can cite (the July data shipped one).
    if (typeof id !== 'string' || id === '') continue;
    rows[id] = hashOf(r, version);
    cores[id] = hashOf(coreOf(cdb, name, r), version);
    if (nums) nums[id] = hashOf(stripCosmetic(decodeRow(cdb, name, r, { dropEnums: true })), version);
  }
  return { rows, cores, nums };
}

// Every top-level sheet the bench does not read, hashed whole by one recipe.
function othersOf(cdb, version = HASH_VERSION) {
  const others = {};
  for (const [name, s] of cdb.sheets ?? []) {
    if (name.includes('@') || SHEETS.includes(name)) continue;
    others[name] = hashOf(s.lines ?? [], version);
  }
  return others;
}

// `hashVersion` is for reproducing a table an older version wrote (the suite
// does); a fingerprint for --accept is always hashed by HASH_VERSION.
export function buildFingerprint(cdb, { code = null, srcDir = null, known = null, prev = null, hashVersion = HASH_VERSION } = {}) {
  const sheets = {}, core = {}, numeric = {};
  for (const name of SHEETS) {
    const hs = sheetHashes(cdb, name, hashVersion);
    if (!hs) continue;
    sheets[name] = hs.rows;
    core[name] = hs.cores;
    if (hs.nums) numeric[name] = hs.nums;
  }
  // Script text hashed separately from the row: the readers execute the text,
  // so a script change is a different KIND of event than a stat nudge, and the
  // work list treats it as one.
  const scripts = {}, hooks = {};
  for (const s of cdb.lines('skill')) {
    if (s?.script && typeof s.id === 'string' && s.id) {
      scripts[s.id] = h(String(s.script));
      hooks[s.id] = hooksOf(s.script);
    }
  }
  // Every top-level sheet the bench does not read, hashed whole: a system
  // arriving there cannot be modelled, but it can be named.
  const others = othersOf(cdb, hashVersion);
  const out = {
    at: new Date().toISOString(),
    cdbSha: cdb.meta.cdbSha,
    bootSha: cdb.meta.bootSha,
    ...(hashVersion >= 2 ? { hashVersion } : {}),
    sheets,
    core,
    numeric,
    scripts,
    hooks,
    talents: talentsOf(cdb),
    others,
    schema: schemaOf(cdb),
  };
  // The level cap (constant MaxLevel): the update that raises it names the
  // gear it makes wearable, and needs the old cap for that even where the old
  // rows are not kept.
  try { const cap = cdb.constant('MaxLevel'); if (typeof cap === 'number') out.levelCap = cap; } catch { /* no such constant */ }
  // The level files: a Heroic's release status, a merchant's list. Data the
  // search reads and data.cdb does not hold, so neither hash above moves
  // when only they do. Left out when the data names no install to read.
  const prefabs = prefabRecord(cdb);
  if (prefabs) out.prefabs = prefabs;
  // The column types the game's data loader knows, by name: the numbers a
  // typeStr starts with are indexes into it, and a new one is a new kind of
  // value in the data (the preview build's loader gained TFormula).
  const columnTypes = code ? columnTypesOf(code) : null;
  if (columnTypes) out.columnTypes = columnTypes;
  if (code && srcDir) {
    out.citations = resolveCitations(code, srcDir, { known, deferred: prev?.staleCitations ?? null }).resolved;
    // A STUB carries its annotation forward: when this tool first saw the
    // body gone, and the last accepted build that still recorded one. That
    // record is what lets --accept pass with a citation nobody can re-read,
    // and what keeps the next report from announcing it as news.
    for (const rec of Object.values(out.citations)) {
      if (!rec.stub || rec.stub.since) continue;
      const { thrown, bodyOps } = rec.stub;
      rec.stub = {
        thrown,
        since: out.at,
        sinceBoot: String(out.bootSha ?? '').slice(0, 12) || null,
        // The build that last recorded a body for it, when one did. A table
        // written before bodies were hashed (bare findexes) cannot say.
        bodyLast: bodyOps !== undefined ? { at: prev?.at ?? null, ops: bodyOps } : null,
      };
    }
    out.code = classesOf(code, out.citations);
  }
  return out;
}

// The stored side of a diff taken --against an older copy of the data. Such a
// copy is a data.cdb and nothing else: no bytecode sits beside it. So what a
// fingerprint records about the CODE - the classes of the cited packages -
// still comes from the committed fingerprint, as the citation table does;
// the data is diffed against the copy and the code against the accepted
// build. Built from the copy alone, the report said "classes are not in the
// stored fingerprint" of a fingerprint that held them, and NEW CODE and the
// code-class work items went missing with it.
//
// The level files are the same case when the copy is a bare data.cdb: none
// sit beside it. An install folder has its own and they are read; a file
// leaves the committed fingerprint's record to diff against, and says whose
// it is (`prefabsSince`), as the code half does.
//
// The loader's column types are the bytecode's: an install folder's own
// (`code`, its hlboot.dat) when it has one - the committed fingerprint of
// the October 2026 acceptance recorded none, so against it a new column
// type of the loader is seen only this way - else the committed record.
export function fingerprintAgainst(oldCdb, committed, label, { code = null } = {}) {
  const fp = buildFingerprint(oldCdb);
  fp.at = label;
  if (committed?.code) fp.code = committed.code;
  if (!fp.prefabs?.read && committed?.prefabs) {
    fp.prefabs = committed.prefabs;
    fp.prefabsSince = committed.at ?? 'the accepted build';
  }
  const own = code ? columnTypesOf(code) : null;
  if (own) fp.columnTypes = own;
  else if (committed?.columnTypes) fp.columnTypes = committed.columnTypes;
  return fp;
}

// Two fingerprints whose rows were hashed by different recipes (HASH_VERSION)
// compare nothing: under another recipe every row reads as changed. So before
// the diff the two are brought to one recipe, sheet by sheet, the honest way
// round first: where the OLD rows are in hand (the copy --accept leaves in
// .cache/, keyed to the accepted data; or --against), the stored side is
// hashed again from them by this recipe - the rows are the record, the hashes
// only a summary of it. Where they are not (a fresh clone, a sheet the copy
// does not hold, an unread sheet: the copy keeps the sheets the bench reads),
// the install's side is hashed by the stored recipe instead, which says no
// more than the stored table can - a row whose keys were only re-ordered, or
// whose empty list was dropped, reads as changed there, and `downgraded` says
// where. The fingerprints themselves are not touched: what --accept writes is
// the install's, by this recipe.
export function alignHashes(stored, current, { oldCdb = null, cdb = null } = {}) {
  const was = stored?.hashVersion ?? 1, now = current?.hashVersion ?? 1;
  // The schema record the same way (schemaOf): a version-1 record held the
  // sheets the bench reads and their typeStr alone. The kept copy holds
  // those sheets whole, columns included, so the stored record is read again
  // from it - and a column that turned optional is said once, as a column -
  // marked `complete: false`, since it covers no other sheet. (The copy's
  // own top level is not data.cdb's: no `root` is taken from it.)
  const schemaFromRows = !!oldCdb && !!stored?.schema && (stored.schema.version ?? 1) < 2 && (current?.schema?.version ?? 1) >= 2;
  if (!stored || !current || (was === now && !schemaFromRows)) return { stored, current, rehashed: [], downgraded: [], unaligned: [], schemaFromRows: false };
  const s = { ...stored, sheets: { ...stored.sheets }, core: { ...(stored.core ?? {}) }, numeric: { ...(stored.numeric ?? {}) } };
  const c = { ...current, sheets: { ...current.sheets }, core: { ...(current.core ?? {}) }, numeric: { ...(current.numeric ?? {}) } };
  if (schemaFromRows) {
    const { root, ...sc } = schemaOf(oldCdb);
    s.schema = { ...sc, complete: false };
  }
  if (was === now) return { stored: s, current: c, rehashed: [], downgraded: [], unaligned: [], schemaFromRows };
  const rehashed = [], downgraded = [], unaligned = [];
  const has = (db, name) => { try { db?.lines(name); return !!db; } catch { return false; } };
  for (const name of new Set([...Object.keys(stored.sheets ?? {}), ...Object.keys(current.sheets ?? {})])) {
    if (!(name in (stored.sheets ?? {})) || !(name in (current.sheets ?? {}))) continue;
    if (has(oldCdb, name)) {
      const hs = sheetHashes(oldCdb, name, now);
      s.sheets[name] = hs.rows;
      if (stored.core?.[name]) s.core[name] = hs.cores;
      if (stored.numeric?.[name] && hs.nums) s.numeric[name] = hs.nums;
      rehashed.push(name);
    } else if (has(cdb, name)) {
      const hs = sheetHashes(cdb, name, was);
      c.sheets[name] = hs.rows;
      if (current.core?.[name]) c.core[name] = hs.cores;
      if (current.numeric?.[name] && hs.nums) c.numeric[name] = hs.nums;
      downgraded.push(name);
    } else unaligned.push(name);
  }
  // The unread sheets are hashed whole and no copy keeps their rows: the
  // install's side follows the stored recipe.
  if (stored.others && current.others) {
    if (cdb) { c.others = othersOf(cdb, was); downgraded.push('(the unread sheets)'); } else unaligned.push('(the unread sheets)');
  }
  return { stored: s, current: c, rehashed, downgraded, unaligned, schemaFromRows };
}

// Where citations live: the model, the commands, the tools, the UI server,
// the living documents that state formulas as current fact - the two READMEs
// among them: the front page quotes $HData.checkStatus, Gear.getSkills and
// makeLootItem by findex in its sample outputs, and a re-anchor that rewrote
// every other copy left those stale - and the comment lines of the suite.
// Not the engineering log, the roadmap or the changelog, whose findexes are
// history and should stay as written.
export function citationRoots(repoRoot) {
  return ['src', 'bin', 'tools', 'ui', 'docs/MODEL.md', 'docs/GROUND-TRUTH.md', 'docs/TODO.md', 'ui/API.md', 'README.md', 'ui/README.md', 'test/run.mjs']
    .map((p) => join(repoRoot, p)).filter((p) => existsSync(p));
}

// The files behind a list of roots: a directory gives every .mjs file under
// it, at any depth, and a file gives itself. The walk used to stop at a
// root's top level and its lib/ folder, so a reader moved into a new folder
// of src/ left the citation gate and the work list without a word - its
// citations unchecked, the cases it quotes counted as quoted by nobody. What
// is not source is left out as the tree hash leaves it out: installed
// packages, build output (`dist`, `out` - ui/dist holds a packaged copy of
// the whole tree) and dotted names (.cache, .git). Files before folders, each
// sorted, so the order of what is reported does not move with the walk.
// `lib: false` leaves out the root's own lib/ folder and nothing else: the
// work list asks whether a READER of the data quotes a case or a hook, and
// src/lib holds the archive and bytecode readers, whose strings are opcodes
// and file formats. A file under test/ is read on its COMMENT LINES only -
// the suite's fixtures are citation-shaped strings against synthetic
// bytecode and must never be taken for citations, let alone rewritten.
const NOT_SOURCE = /^(node_modules|dist|out)$/;
function citationFiles(roots, { lib = true } = {}) {
  const files = [];
  const push = (label, path) => files.push({
    label, path, prose: !path.endsWith('.mjs'), commentsOnly: basename(dirname(path)) === 'test',
  });
  const walk = (dir, label, top) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) if (e.isFile() && e.name.endsWith('.mjs')) push(`${label}/${e.name}`, join(dir, e.name));
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || NOT_SOURCE.test(e.name)) continue;
      if (top && !lib && e.name === 'lib') continue;
      walk(join(dir, e.name), `${label}/${e.name}`, false);
    }
  };
  // A file given as a root is labelled by its path from the folder all the
  // roots share - `docs/MODEL.md`, `ui/README.md`, and `README.md` for the
  // one at the top - so two files of one name in two folders stay two.
  const list = (Array.isArray(roots) ? roots : [roots]).filter((r) => r && existsSync(r));
  const dirsOf = list.map((r) => (statSync(r).isDirectory() ? r : dirname(r)).replace(/\\/g, '/').split('/'));
  const common = dirsOf.length ? dirsOf.reduce((acc, d) => {
    let i = 0;
    while (i < acc.length && i < d.length && acc[i] === d[i]) i++;
    return acc.slice(0, i);
  }) : [];
  for (const root of list) {
    if (statSync(root).isDirectory()) {
      walk(root, basename(root), true);
    } else {
      push(root.replace(/\\/g, '/').split('/').slice(common.length).join('/') || basename(root), root);
    }
  }
  return files;
}

// The same walk for anything else that has to see every source file a root
// holds - the suite's lint of the sheet list is one - as absolute paths.
export function sourceFiles(roots) {
  return citationFiles(roots).map((f) => f.path);
}

// The modules that READ the skill scripts: every file under `srcDir` (its
// lib/ aside - archive and bytecode readers) whose code asks a row for its
// `script` column, found by the same walk. tools/hook-coverage.mjs judges a
// hook read when one of them names it; it used to judge against a list of
// six files that a reader added since (infusion.mjs, the set passives'
// hooks) was never on, while sim.mjs and rotation.mjs, which
// read no script, were.
export function scriptReaders(srcDir) {
  return citationFiles([srcDir], { lib: false })
    .map((f) => ({ label: f.label, path: f.path, text: readFileSync(f.path, 'utf8') }))
    .filter((f) => /\.script\b/.test(f.text));
}

// Every citation in the given roots, one record per place it is written. Three
// kinds of spelling are understood, N standing for the findex (no digits in
// these examples: this file is scanned too):
//
//   name@N                    the main form; the name may be qualified
//   `name`@N  `name` (@N)  `Class.name`, findex N  Class.name (findex N)
//   `name` (N)                the prose forms - the name backticked or dotted,
//                             so a word in front of a number is never guessed
//                             into a name. The last one - a backticked name
//                             and nothing but a number in brackets - needs
//                             four digits, like every number with no `@` or
//                             "findex" beside it to say what it is.
//   fn@N  @N  findex N  fn N  anonymous: a closure has no name to resolve by,
//                             and a bare number has lost its name. They are
//                             COUNTED and reported with file and line, not
//                             resolved by name - the number is all there is.
//                             Only `fn@` says closure; "fn" and a space is a
//                             number that lost its name like the others.
//
// A number followed by a dash is an op range inside a function (an `@` in
// front of "117-150"), not a findex, and a bare number needs four digits: an
// op position is at most three.
const NAME_RE = '[A-Za-z_$][A-Za-z0-9_$.]*[A-Za-z0-9_$]';
export function scanCitationSites(roots) {
  const sites = [];
  const CITE = new RegExp(`(${NAME_RE})@(\\d{3,6})\\b(?!-\\d)`, 'g');
  const PROSE = new RegExp(
    '(?:`(' + NAME_RE + ')`(?:@|\\s?\\(@|,?\\s\\(?findex\\s|\\s\\((?=\\d{4,6}\\)))'
    + '|(?<![A-Za-z0-9_$.])((?:[A-Za-z_$][A-Za-z0-9_$]*\\.)+[A-Za-z_$][A-Za-z0-9_$]*)(?:\\s?\\(@|,?\\s\\(?findex\\s))'
    + '(\\d{3,6})\\b(?!-\\d)', 'g');
  const BARE = /(?<![A-Za-z0-9_$`])@(\d{4,6})\b(?!-\d)/g;
  const FINDEX = /\bfindex\s(\d{4,6})\b(?!-\d)/g;
  const FN = /(?<![A-Za-z0-9_$.`])fn\s(\d{4,6})\b(?!-\d)/g;
  // In a .mjs file a citation outside a comment sits in a string the tool
  // prints - an audit `why:` - and a stale one there is a false statement to
  // the user, not a stale note to a maintainer.
  const inComment = (line, col) => /(^|[^:'"`])\/\//.test(line.slice(0, col)) || /^\s*(\*|\/\*)/.test(line);
  for (const file of citationFiles(roots)) {
    const lines = readFileSync(file.path, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (file.commentsOnly && !line.trimStart().startsWith('//')) continue;
      if (!line.includes('@') && !line.includes('findex') && !/fn\s\d|`\s\(\d/.test(line)) continue;
      const taken = [];
      const free = (a, b) => !taken.some(([x, y]) => a < y && b > x);
      const add = (o) => {
        taken.push([o.start, o.end]);
        sites.push({
          file: file.label, path: file.path, line: i + 1, text: line.slice(o.start, o.end),
          printed: !file.prose && !file.commentsOnly && !inComment(line, o.start), ...o,
        });
      };
      CITE.lastIndex = 0;
      for (let m; (m = CITE.exec(line));) {
        const numStart = m.index + m[1].length + 1;
        add({
          form: m[1] === 'fn' ? 'anon' : 'at', name: m[1], cached: Number(m[2]),
          start: m.index, end: m.index + m[0].length,
          nameStart: m.index, nameEnd: m.index + m[1].length, numStart, numEnd: numStart + m[2].length,
        });
      }
      PROSE.lastIndex = 0;
      for (let m; (m = PROSE.exec(line));) {
        const end = m.index + m[0].length;
        if (!free(m.index, end)) continue;
        const name = m[1] ?? m[2];
        const nameStart = m.index + (m[1] ? 1 : 0);
        add({
          form: 'prose', name, cached: Number(m[3]), start: m.index, end,
          nameStart, nameEnd: nameStart + name.length, numStart: end - m[3].length, numEnd: end,
        });
      }
      for (const RE of [BARE, FINDEX, FN]) {
        RE.lastIndex = 0;
        for (let m; (m = RE.exec(line));) {
          const end = m.index + m[0].length;
          if (!free(m.index, end)) continue;
          add({ form: 'anon', bare: true, name: 'fn', cached: Number(m[1]), start: m.index, end, numStart: end - m[1].length, numEnd: end });
        }
      }
    }
  }
  return sites;
}

// Every NAMED citation in the given roots. The name is the identity -
// findexes drift every patch, names have survived every one so far - so each
// is resolved by name against the CURRENT bytecode and the stored findex is
// only a cache to compare against. Returns name -> findex -> Set(file).
export function scanCitations(roots) {
  const found = new Map();
  for (const s of scanCitationSites(roots)) {
    // An anonymous citation is skipped here (its findex IS its identity,
    // nothing to resolve by name); resolveCitations reports it on its own.
    if (s.form === 'anon') continue;
    const byFindex = found.get(s.name) ?? new Map();
    byFindex.set(s.cached, (byFindex.get(s.cached) ?? new Set()).add(s.file));
    found.set(s.name, byFindex);
  }
  return found;
}

// --- what a cited function IS, beyond where it sits --------------------------

const perCode = new WeakMap();
function memo(code, key, make) {
  let m = perCode.get(code);
  if (!m) perCode.set(code, m = new Map());
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}

// The string a constant global holds, or null. Constants are (global, fields)
// pairs and a String's first field is its index in the string table.
function constantString(code, global) {
  const byGlobal = memo(code, 'constants', () => new Map((code.constants ?? []).map((k) => [k.global, k])));
  const t = code.types?.[code.globals?.[global]];
  const k = byGlobal.get(global);
  if (!k || t?.name !== 'String') return null;
  return code.strings?.[k.fields?.[0]] ?? null;
}

// The constant the October 2026 client throws where a server-side body used to
// be. The accepted build kept those bodies behind a runtime guard -
// `if (!simulatingServer && !Config.server) throw "!isServer"` and then 150 ops
// of applyDamage; this one ships the throw alone, 202 times.
export const SERVER_ONLY = '!isServer';

// A function that does nothing but throw a constant: its last three ops load a
// constant String, wrap it in an exception and throw, and no path returns (a
// guard in front of a real body has a Ret, a default-argument preamble in
// front of the throw does not). Returns the constant thrown. Only SERVER_ONLY
// means "the client no longer carries this body": the other 121 on that build
// throw "TODO", "Not implemented", "assert" - ordinary abstract methods, which
// were never bodies to lose.
export function throwOnly(code, findex) {
  const f = code?.byFindex?.get?.(findex);
  const n = f?.ops?.length ?? 0;
  if (n < 3) return null;
  const [g, c, t] = [f.ops[n - 3], f.ops[n - 2], f.ops[n - 1]];
  if (t.op !== 'Throw' || g.op !== 'GetGlobal' || !/^Call/.test(c.op)) return null;
  if (!/Exception\.thrown$/.test(String(code.fnNames?.get?.(c.args[1]) ?? ''))) return null;
  if (f.ops.some((o) => o.op === 'Ret')) return null;
  return { ops: n, thrown: constantString(code, g.args[1]) };
}

// A type as it matters to a body: its name. A virtual is reduced to the word,
// because its field list is the column list of a cdb sheet - one new constant
// in a group and every function holding that group in a register would read
// as rewritten.
function typeNorm(code, tIdx, depth = 0) {
  const t = code.types?.[tIdx];
  if (!t || depth > 6) return `t${tIdx}`;
  switch (t.kind) {
    case 10: case 20: return `(${(t.args ?? []).map((a) => typeNorm(code, a, depth + 1)).join(',')})->${typeNorm(code, t.ret, depth + 1)}`;
    case 11: case 21: case 17: case 18: return t.name;
    case 14: return `ref<${typeNorm(code, t.type, depth + 1)}>`;
    case 19: return `null<${typeNorm(code, t.type, depth + 1)}>`;
    case 22: return `packed<${typeNorm(code, t.type, depth + 1)}>`;
    case 15: return 'virtual';
    default: return t.kindName ?? `kind${t.kind}`;
  }
}

// The object type behind a register type, through ref/null/packed wrappers.
function objType(code, tIdx) {
  let t = code.types?.[tIdx];
  while (t && (t.kind === 14 || t.kind === 19 || t.kind === 22)) t = code.types[t.type];
  return t ?? null;
}

// Field index -> name. Indexes run over the flattened field list, the
// parent's fields first, exactly as the reader's own disassembly resolves them.
function fieldNameOf(code, tIdx, fieldIdx) {
  const t = objType(code, tIdx);
  if (!t) return `f${fieldIdx}`;
  if (t.kind === 15) return t.fields?.[fieldIdx]?.name ?? `f${fieldIdx}`;
  if (t.kind !== 11 && t.kind !== 21) return `f${fieldIdx}`;
  const chain = [];
  for (let cur = t; cur; cur = cur.super >= 0 ? code.types[cur.super] : null) chain.unshift(cur);
  let at = fieldIdx;
  for (const c of chain) {
    const n = (c.fields ?? []).length;
    if (at < n) return c.fields[at].name;
    at -= n;
  }
  return `f${fieldIdx}`;
}

// Virtual-method slot -> name, through the receiver's class chain. The slot
// is the proto's pindex and it moves whenever a parent class gains a method:
// GameObject's went 131->136 and 143->149 across the October 2026 patch under
// functions that did not change a line.
function protoNameOf(code, tIdx, slot) {
  const t = objType(code, tIdx);
  if (!t) return `p${slot}`;
  if (t.kind === 15) return t.fields?.[slot]?.name ?? `p${slot}`;
  for (let cur = t; cur; cur = cur.super >= 0 ? code.types[cur.super] : null) {
    const p = (cur.protos ?? []).find((x) => x.pindex === slot);
    if (p) return p.name;
  }
  return `p${slot}`;
}

// The server-only stubs a function calls. A cited body can be intact and its
// claim still rest on one that is not: BaseSkill.setRunning is all there, and
// what it does is call applyAffixes and removeAffixes, which are not. Direct
// calls and closures by findex; method calls through the receiver's declared
// class, which is the implementation the disassembly names - an override in a
// subclass is not followed.
export function stubCallees(code, findex) {
  const f = code?.byFindex?.get?.(findex);
  if (!f || !code.types) return [];
  const protoOf = (tIdx, slot) => {
    for (let cur = objType(code, tIdx); cur && (cur.kind === 11 || cur.kind === 21); cur = cur.super >= 0 ? code.types[cur.super] : null) {
      const p = (cur.protos ?? []).find((x) => x.pindex === slot);
      if (p) return p;
    }
    return null;
  };
  const out = new Set();
  for (const o of f.ops) {
    let callee = null;
    if (/^Call[0-4N]$/.test(o.op) || o.op === 'StaticClosure' || o.op === 'InstanceClosure') callee = o.args[1];
    else if (o.op === 'CallMethod') callee = protoOf(f.regs[o.extra?.[0]], o.args[1])?.findex;
    else if (o.op === 'CallThis') callee = protoOf(f.regs[0], o.args[1])?.findex;
    if (callee != null && throwOnly(code, callee)?.thrown === SERVER_ONLY) out.add(`${code.fnNames?.get?.(callee) ?? 'fn'}@${callee}`);
  }
  return [...out];
}

// The SHAPE of a function body: its ops with everything a patch renumbers
// resolved to a name, hashed. Callees by name instead of findex, fields and
// virtual slots by name instead of index, string globals by the string, other
// globals by their type, constants by value, jumps as the relative offsets
// they already are, and no debug lines. The one Int left out is the line
// number a haxe.PosInfos literal carries (`lineNumber = 174` moves with every
// edit above it in the source file). Two builds give the same shape exactly
// when the function was compiled from the same code - which is the question a
// findex cannot answer: MOVED and identical, or MOVED and rewritten.
export function bodyShape(code, findex) {
  const f = code?.byFindex?.get?.(findex);
  if (!f || !code.types) return null;
  const cache = memo(code, 'shapes', () => new Map());
  if (cache.has(findex)) return cache.get(findex);
  const T = (i) => typeNorm(code, i);
  const fn = (i) => code.fnNames?.get?.(i) ?? 'fn';
  const G = (i) => {
    const s = constantString(code, i);
    return s != null ? JSON.stringify(s) : `g:${T(code.globals?.[i])}`;
  };
  const str = (i) => JSON.stringify(code.strings?.[i] ?? `s${i}`);
  // Ints that only feed a PosInfos line number.
  const lineInts = new Set();
  for (let i = 0; i < f.ops.length; i++) {
    const o = f.ops[i];
    const isLine = (o.op === 'DynSet' && code.strings?.[o.args[1]] === 'lineNumber')
      || (o.op === 'SetField' && fieldNameOf(code, f.regs[o.args[0]], o.args[1]) === 'lineNumber');
    if (!isLine) continue;
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      if (f.ops[j].op === 'Int' && f.ops[j].args[0] === o.args[2]) { lineInts.add(j); break; }
    }
  }
  const lines = [T(f.type), f.regs.map(T).join(' ')];
  for (let i = 0; i < f.ops.length; i++) {
    const o = f.ops[i];
    const A = o.args;
    const X = o.extra ? ` [${o.extra.join(',')}]` : '';
    let s;
    switch (o.op) {
      case 'Int': s = `${A[0]} ${lineInts.has(i) ? 'L' : code.ints?.[A[1]]}`; break;
      case 'Float': s = `${A[0]} ${code.floats?.[A[1]]}`; break;
      case 'String': s = `${A[0]} ${str(A[1])}`; break;
      case 'Bytes': s = `${A[0]}`; break;
      case 'Call0': case 'Call1': case 'Call2': case 'Call3': case 'Call4':
        s = `${A[0]} ${fn(A[1])} ${A.slice(2).join(',')}`; break;
      case 'CallN': s = `${A[0]} ${fn(A[1])}${X}`; break;
      case 'CallMethod': s = `${A[0]} ${protoNameOf(code, f.regs[o.extra[0]], A[1])}${X}`; break;
      case 'CallThis': s = `${A[0]} ${protoNameOf(code, f.regs[0], A[1])}${X}`; break;
      case 'StaticClosure': s = `${A[0]} ${fn(A[1])}`; break;
      case 'InstanceClosure': s = `${A[0]} ${fn(A[1])} ${A[2]}`; break;
      case 'VirtualClosure': s = `${A[0]} ${A[1]} ${protoNameOf(code, f.regs[A[1]], A[2])}`; break;
      case 'GetGlobal': s = `${A[0]} ${G(A[1])}`; break;
      case 'SetGlobal': s = `${G(A[0])} ${A[1]}`; break;
      case 'Catch': s = G(A[0]); break;
      case 'Field': s = `${A[0]} ${A[1]}.${fieldNameOf(code, f.regs[A[1]], A[2])}`; break;
      case 'SetField': s = `${A[0]}.${fieldNameOf(code, f.regs[A[0]], A[1])} ${A[2]}`; break;
      case 'GetThis': s = `${A[0]} this.${fieldNameOf(code, f.regs[0], A[1])}`; break;
      case 'SetThis': s = `this.${fieldNameOf(code, f.regs[0], A[0])} ${A[1]}`; break;
      case 'DynGet': s = `${A[0]} ${A[1]} ${str(A[2])}`; break;
      case 'DynSet': s = `${A[0]} ${str(A[1])} ${A[2]}`; break;
      case 'Type': s = `${A[0]} ${T(A[1])}`; break;
      default: s = `${A.join(',')}${X}`;
    }
    lines.push(`${o.op} ${s}`);
  }
  const out = { ops: f.ops.length, shape: h(lines.join('\n')) };
  cache.set(findex, out);
  return out;
}

// THE CANONICAL LISTING of a function body - the second shape, and what a
// changed body is diffed by. The version-1 shape names registers by number
// and lists their types on a line of their own, so a compiler that allocates
// one more temporary moves every line after it; on the preview build 44 of
// the 106 CHANGED bodies differed in nothing the source said. Here:
//
//   registers   a read names the value it reads: `a0..` the arguments,
//               `v1:Int`, `v2:dyn`... the values ops make, in the order they
//               are made, each with the type it is made with; a constant by
//               its value and a copy by what it copies - not the slot a value
//               happens to sit in
//   joins       which value a read sees is decided by the definitions that
//               REACH it along the jumps (reachingDefs), not by the one last
//               written in op order: `x = c ? 1.5 : 1.0` sets one register on
//               two paths, and naming the read by the later store hid the
//               other constant and the choice itself. A read that more than
//               one definition reaches names the join as a value of its own,
//               written once where it is first read - `p1 = phi(#1.5, #1)`,
//               its arms in the order they are defined - and called p1
//               wherever else that join is read
//   jumps       to labels (`L3`), numbered in the order they stand, so an op
//               folded away does not move every jump after it
//   the rest    as version 1 resolves it: callees, fields and virtual slots
//               by name, strings by text, constants by value, the line
//               number a haxe.PosInfos carries left out
//
// LISTING_VERSION is recorded beside every listing shape and every kept
// listing, and only listings of one version are ever compared. Version 2
// named a read by the last store in op order and is compared with nothing.
//
// And two rewritings the toolchain of the preview build made everywhere,
// folded: a cast tested as `check(T, x)` then JFalse/JTrue on that result,
// written now as `downcast(T, x)` then JNull/JNotNull on THAT result (2347
// calls of the one, then 2780 of the other); and a null passed as the last
// arguments of a call, which is how a callee that gained an optional
// parameter is called by code that does not use it (`trailing` lists them,
// to be said, never hidden). Both are folded only in that exact shape: a
// cast's result used for anything but its test is left as written.
const OPERANDS = {
  Mov: 'dr', Int: 'di', Float: 'df', Bool: 'db', Bytes: 'dB', String: 'ds', Null: 'd',
  Add: 'drr', Sub: 'drr', Mul: 'drr', SDiv: 'drr', UDiv: 'drr', SMod: 'drr', UMod: 'drr',
  Shl: 'drr', SShr: 'drr', UShr: 'drr', And: 'drr', Or: 'drr', Xor: 'drr',
  Neg: 'dr', Not: 'dr', Incr: 'u', Decr: 'u',
  Call0: 'dF', Call1: 'dFr', Call2: 'dFrr', Call3: 'dFrrr', Call4: 'dFrrrr',
  StaticClosure: 'dF', InstanceClosure: 'dFr', VirtualClosure: 'drp',
  GetGlobal: 'dg', SetGlobal: 'gr', Field: 'drk', SetField: 'rkr', GetThis: 'dK', SetThis: 'Kr',
  DynGet: 'drs', DynSet: 'rsr',
  JTrue: 'rj', JFalse: 'rj', JNull: 'rj', JNotNull: 'rj',
  JSLt: 'rrj', JSGte: 'rrj', JSGt: 'rrj', JSLte: 'rrj', JULt: 'rrj', JUGte: 'rrj', JNotLt: 'rrj', JNotGte: 'rrj',
  JEq: 'rrj', JNotEq: 'rrj', JAlways: 'j',
  ToDyn: 'dr', ToSFloat: 'dr', ToUFloat: 'dr', ToInt: 'dr', SafeCast: 'dr', UnsafeCast: 'dr', ToVirtual: 'dr',
  Label: '', Ret: 'r', Throw: 'r', Rethrow: 'r', NullCheck: 'r', Trap: 'dj', EndTrap: 'b',
  GetI8: 'drr', GetI16: 'drr', GetMem: 'drr', GetArray: 'drr', SetI8: 'rrr', SetI16: 'rrr', SetMem: 'rrr', SetArray: 'rrr',
  New: 'd', ArraySize: 'dr', Type: 'dt', GetType: 'dr', GetTID: 'dr', Ref: 'dr', Unref: 'dr', Setref: 'rr',
  EnumAlloc: 'dc', EnumIndex: 'dr', EnumField: 'drci', SetEnumField: 'rir',
  Assert: '', RefData: 'dr', RefOffset: 'drr', Nop: '', Prefetch: 'rii', Asm: 'iii', Catch: 'g',
};
const CAST_TEST = { JFalse: 'JNull', JTrue: 'JNotNull' };
export const LISTING_VERSION = 3;
const COND_JUMP = new Set(['JTrue', 'JFalse', 'JNull', 'JNotNull', 'JSLt', 'JSGte', 'JSGt', 'JSLte', 'JULt', 'JUGte', 'JNotLt', 'JNotGte', 'JEq', 'JNotEq']);

// WHICH DEFINITIONS REACH EACH READ: forward reaching definitions over the op
// graph. The edges are the jumps (both ways out of a conditional one), a
// Switch's cases and its end, and the handler of a Trap - from every op
// between the Trap and its handler, since a throw anywhere in the try body
// lands there with the registers as they are; Ret, Throw and Rethrow end a
// path. A register's value on entry is a definition of its own: an argument,
// or nothing yet. Solved over basic blocks, and only for the registers some
// block reads before writing (a temporary written and read within a block
// needs no flow), so a body of a hundred thousand ops stays affordable.
//
//   readsAt(i)   the registers op i reads
//   defOf(op)    the register an op writes, or -1
//
// Returns, per op, a Map from each register it reads to the definitions that
// reach that read, ascending: `r` (below nregs) is the register's value on
// entry, `nregs + j` the value op j wrote. An empty list is a read no path
// from the entry reaches.
function reachingDefs(ops, nregs, readsAt, defOf) {
  const n = ops.length;
  const uses = new Array(n);
  if (!n) return uses;
  const succ = new Array(n);
  for (let i = 0; i < n; i++) {
    const o = ops[i], A = o.args, t = (off) => i + 1 + off;
    if (o.op === 'JAlways') succ[i] = [t(A[0])];
    else if (COND_JUMP.has(o.op)) succ[i] = [i + 1, t(A[A.length - 1])];
    else if (o.op === 'Switch') succ[i] = [i + 1, ...(o.extra ?? []).map(t), t(A[1])];
    else if (o.op === 'Ret' || o.op === 'Throw' || o.op === 'Rethrow') succ[i] = [];
    else succ[i] = [i + 1];
  }
  for (let i = 0; i < n; i++) {
    if (ops[i].op !== 'Trap') continue;
    const h = i + 1 + ops[i].args[1];
    if (h > i && h < n) for (let j = i; j < h; j++) succ[j].push(h);
  }
  for (let i = 0; i < n; i++) succ[i] = [...new Set(succ[i])].filter((x) => x >= 0 && x < n);
  // Basic blocks: an op with anything but a fall-through ends one, and every
  // place a jump lands starts one.
  const starts = new Uint8Array(n + 1);
  starts[0] = 1;
  for (let i = 0; i < n; i++) {
    const s = succ[i];
    if (s.length === 1 && s[0] === i + 1) continue;
    starts[i + 1] = 1;
    for (const x of s) starts[x] = 1;
  }
  const bStart = [];
  const blockOf = new Int32Array(n);
  for (let i = 0; i < n; i++) { if (starts[i]) bStart.push(i); blockOf[i] = bStart.length - 1; }
  const B = bStart.length;
  const bEnd = (b) => (b + 1 < B ? bStart[b + 1] : n);
  const bSucc = new Array(B);
  for (let b = 0; b < B; b++) bSucc[b] = [...new Set(succ[bEnd(b) - 1].map((x) => blockOf[x]))];
  const readsOf = new Array(n);
  for (let i = 0; i < n; i++) readsOf[i] = readsAt(i).filter((r) => r >= 0 && r < nregs);
  const defs = new Int32Array(n);
  for (let i = 0; i < n; i++) { const d = defOf(ops[i]); defs[i] = d >= 0 && d < nregs ? d : -1; }
  // The registers that flow between blocks: read in a block before written there.
  const global = new Uint8Array(nregs);
  const seenIn = new Int32Array(nregs).fill(-1);
  for (let b = 0; b < B; b++) {
    for (let i = bStart[b]; i < bEnd(b); i++) {
      for (const r of readsOf[i]) if (seenIn[r] !== b) global[r] = 1;
      if (defs[i] >= 0) seenIn[defs[i]] = b;
    }
  }
  // One bit per definition of such a register, its entry value first and its
  // own bits side by side, so a write clears one range.
  const base = new Int32Array(nregs).fill(-1), span = new Int32Array(nregs);
  for (let i = 0; i < n; i++) if (defs[i] >= 0 && global[defs[i]]) span[defs[i]]++;
  let nbits = 0;
  for (let r = 0; r < nregs; r++) if (global[r]) { base[r] = nbits; span[r] += 1; nbits += span[r]; }
  const bitOf = new Int32Array(n).fill(-1);
  const defOfBit = new Int32Array(nbits);
  const next = new Int32Array(nregs);
  for (let r = 0; r < nregs; r++) if (global[r]) { defOfBit[base[r]] = r; next[r] = base[r] + 1; }
  for (let i = 0; i < n; i++) if (defs[i] >= 0 && global[defs[i]]) { bitOf[i] = next[defs[i]]; defOfBit[next[defs[i]]++] = nregs + i; }
  const W = (nbits + 31) >>> 5;
  const clearRange = (s, lo, hi) => {
    while (lo < hi && (lo & 31)) { s[lo >>> 5] &= ~(1 << (lo & 31)); lo++; }
    while (lo + 32 <= hi) { s[lo >>> 5] = 0; lo += 32; }
    while (lo < hi) { s[lo >>> 5] &= ~(1 << (lo & 31)); lo++; }
  };
  // What each block leaves behind: the last write of each such register in it.
  const gen = new Array(B);
  for (let b = 0; b < B; b++) {
    const last = new Map();
    for (let i = bStart[b]; i < bEnd(b); i++) if (bitOf[i] >= 0) last.set(defs[i], bitOf[i]);
    gen[b] = [...last];
  }
  const IN = Array.from({ length: B }, () => new Uint32Array(W));
  for (let r = 0; r < nregs; r++) if (global[r]) IN[0][base[r] >>> 5] |= 1 << (base[r] & 31);
  const out = new Uint32Array(W);
  const queued = new Uint8Array(B).fill(1);
  let queue = Array.from({ length: B }, (_, b) => b), head = 0;
  while (head < queue.length) {
    const b = queue[head++];
    queued[b] = 0;
    out.set(IN[b]);
    for (const [r, bit] of gen[b]) { clearRange(out, base[r], base[r] + span[r]); out[bit >>> 5] |= 1 << (bit & 31); }
    for (const s of bSucc[b]) {
      const t = IN[s];
      let moved = false;
      // (>>> 0: a Uint32Array reads back unsigned and `|` gives a signed int,
      // so without it a set top bit never compares equal and this never ends.)
      for (let w = 0; w < W; w++) { const v = (t[w] | out[w]) >>> 0; if (v !== t[w]) { t[w] = v; moved = true; } }
      if (moved && !queued[s]) { queued[s] = 1; queue.push(s); }
    }
    if (head > 4096 && head * 2 > queue.length) { queue = queue.slice(head); head = 0; }
  }
  // Each read, in one walk: a write earlier in the same block is the one
  // definition that reaches it; otherwise the block's entry set says.
  const lastOp = new Int32Array(nregs).fill(-1), lastBlock = new Int32Array(nregs).fill(-1);
  for (let b = 0; b < B; b++) {
    const s = IN[b];
    for (let i = bStart[b]; i < bEnd(b); i++) {
      if (readsOf[i].length) {
        const m = new Map();
        for (const r of readsOf[i]) {
          if (m.has(r)) continue;
          if (lastBlock[r] === b) { m.set(r, [nregs + lastOp[r]]); continue; }
          const ds = [];
          for (let k = base[r], hi = base[r] + span[r]; k < hi; k++) if (s[k >>> 5] & (1 << (k & 31))) ds.push(defOfBit[k]);
          m.set(r, ds);
        }
        uses[i] = m;
      }
      if (defs[i] >= 0) { lastOp[defs[i]] = i; lastBlock[defs[i]] = b; }
    }
  }
  return uses;
}

export function bodyListing(code, findex) {
  const f = code?.byFindex?.get?.(findex);
  if (!f || !code.types) return null;
  const cache = memo(code, 'listings', () => new Map());
  if (!cache.has(findex)) cache.set(findex, listingOf(code, f));
  return cache.get(findex);
}
function listingOf(code, f) {
  const T = (i) => typeNorm(code, i);
  const fname = (i) => code.fnNames?.get?.(i) ?? 'fn';
  const G = (i) => {
    const s = constantString(code, i);
    return s != null ? JSON.stringify(s) : `g:${T(code.globals?.[i])}`;
  };
  const str = (i) => JSON.stringify(code.strings?.[i] ?? `s${i}`);
  const ops = f.ops;
  // Ints that only feed a PosInfos line number (as bodyShape).
  const lineInts = new Set();
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    const isLine = (o.op === 'DynSet' && code.strings?.[o.args[1]] === 'lineNumber')
      || (o.op === 'SetField' && fieldNameOf(code, f.regs[o.args[0]], o.args[1]) === 'lineNumber');
    if (!isLine) continue;
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      if (ops[j].op === 'Int' && ops[j].args[0] === o.args[2]) { lineInts.add(j); break; }
    }
  }
  // Every register an op reads, for the folds' "used for nothing else".
  const reads = (o) => {
    const kinds = OPERANDS[o.op] ?? '';
    const out = [];
    for (let k = 0; k < kinds.length; k++) if (kinds[k] === 'r' || kinds[k] === 'u') out.push(o.args[k]);
    if (o.extra && /^Call(N|Method|This|Closure)$/.test(o.op)) out.push(...o.extra);
    if (o.op === 'CallClosure') out.push(o.args[1]);
    if (o.op === 'MakeEnum') out.push(...(o.extra ?? []));
    if (o.op === 'Switch') out.push(o.args[0]);
    return out;
  };
  const target = (i, off) => i + 1 + off;
  const defines = (o) => (OPERANDS[o.op] ?? '').startsWith('d') || /^Call/.test(o.op) || o.op === 'MakeEnum' || (OPERANDS[o.op] ?? '') === 'u';
  // The reads of the value an op at `i` defines: every op after it that
  // reads its register, up to the next op that defines that register again.
  const readersOf = (i) => {
    const r = ops[i].args[0], out = [];
    for (let j = i + 1; j < ops.length; j++) {
      if (reads(ops[j]).includes(r)) out.push(j);
      if (defines(ops[j]) && ops[j].args[0] === r) break;
    }
    return out;
  };
  // The cast idiom: Call2 dst = check|downcast(T, x), the next op a test of
  // dst, and the value read by nothing else - for downcast, by nothing but
  // an UnsafeCast of it, which is the old code's UnsafeCast of x.
  const castAt = new Map(), castSource = new Map();
  for (let i = 0; i + 1 < ops.length; i++) {
    const o = ops[i], n = ops[i + 1];
    if (o.op !== 'Call2') continue;
    const callee = fname(o.args[1]);
    const kind = /\.BaseType\.check$/.test(callee) ? 'check' : /\.BaseType\.downcast$/.test(callee) ? 'downcast' : null;
    if (!kind || n.args?.[0] !== o.args[0]) continue;
    const test = kind === 'check' ? CAST_TEST[n.op] : (n.op === 'JNull' || n.op === 'JNotNull' ? n.op : null);
    if (!test) continue;
    const others = readersOf(i).filter((j) => j !== i + 1);
    if (others.some((j) => kind === 'check' || ops[j].op !== 'UnsafeCast')) continue;
    castAt.set(i, { test, type: o.args[2], value: o.args[3], to: target(i + 1, n.args[1]) });
    for (const j of others) castSource.set(j, o.args[3]);
  }
  // Labels, in the order their targets stand.
  const targets = new Set();
  ops.forEach((o, i) => {
    const kinds = OPERANDS[o.op] ?? '';
    for (let k = 0; k < kinds.length; k++) if (kinds[k] === 'j') targets.add(target(i, o.args[k]));
    if (o.op === 'Switch') { for (const x of o.extra) targets.add(target(i, x)); targets.add(target(i, o.args[1])); }
  });
  const label = new Map([...targets].sort((a, b) => a - b).map((t, k) => [t, `L${k + 1}`]));
  // A constant is named by its value where it is read, and a copy by the
  // value it copies: where the compiler loads a constant, and how many
  // copies it makes on the way, is its own business.
  const constantAt = (i) => {
    const o = ops[i], A = o.args;
    return o.op === 'Int' ? (lineInts.has(i) ? '#L' : `#${code.ints?.[A[1]]}`)
      : o.op === 'Float' ? `#${code.floats?.[A[1]]}` : o.op === 'Bool' ? `#${A[1] !== 0}`
        : o.op === 'String' ? str(A[1]) : o.op === 'Bytes' ? `#bytes${A[1]}` : o.op === 'Null' ? 'null'
          : o.op === 'Type' ? `#${T(A[1])}` : o.op === 'GetGlobal' && constantString(code, A[1]) != null ? G(A[1]) : null;
  };
  // What reaches each read. The UnsafeCast a folded downcast feeds names the
  // value the cast tested, as the check it replaced did: a read of it there.
  const nregs = f.regs.length;
  const uses = reachingDefs(ops, nregs, (i) => (castSource.has(i) ? [...reads(ops[i]), castSource.get(i)] : reads(ops[i])),
    (o) => (defines(o) ? o.args[0] : -1));
  // The values ops make, numbered in the order they are made - a first walk,
  // so a join can name a value whose own line comes later.
  const nargs = code.types[f.type]?.args?.length ?? 0;
  const madeAt = new Map();
  {
    let made = 0;
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      if (castAt.has(i)) { i++; continue; }
      if (constantAt(i) != null || o.op === 'Mov') continue;
      if (o.op === 'UnsafeCast' && castSource.has(i)) { madeAt.set(i, `v${++made}:${T(f.regs[o.args[0]])}`); continue; }
      const kinds = OPERANDS[o.op];
      let dst = null;
      if (/^Call/.test(o.op) || o.op === 'MakeEnum') dst = o.args[0];
      else if (o.op !== 'Switch' && kinds != null) for (let k = 0; k < kinds.length; k++) if (kinds[k] === 'd' || kinds[k] === 'u') dst = o.args[k];
      if (dst != null) madeAt.set(i, `v${++made}:${T(f.regs[dst])}`);
    }
  }
  // The name of one definition: an argument by its position, a constant by
  // its value, a copy by what reaches the read it makes, a made value by its
  // number. (A copy of itself round a loop is the one cycle there is.)
  const defNames = new Map(), naming = new Set();
  const defName = (d) => {
    if (d < nregs) return d < nargs ? `a${d}` : 'undef';
    const i = d - nregs;
    if (defNames.has(i)) return defNames.get(i);
    let s = constantAt(i);
    if (s == null && ops[i].op === 'Mov') {
      if (naming.has(i)) return 'loop';
      naming.add(i);
      s = N(i, ops[i].args[1]);
      naming.delete(i);
    }
    s ??= madeAt.get(i) ?? `?${i}`;
    defNames.set(i, s);
    return s;
  };
  // A read: the one definition that reaches it, or the join of several - a
  // value of its own, `pK = phi(...)`, its line written once, in front of the
  // first line that reads it, and numbered in the order joins are first read.
  // Never the phi's text inside another name: joins of joins would nest.
  const joins = new Map();
  let fresh = [];
  const N = (i, r) => {
    const ds = uses[i]?.get(r) ?? [];
    if (ds.length === 1) return defName(ds[0]);
    if (!ds.length) return 'unreached';
    const key = ds.join(',');
    if (joins.has(key)) return joins.get(key);
    const p = `p${joins.size + 1}`;
    joins.set(key, p);
    fresh.push(`${p} = phi(${ds.map(defName).join(', ')})`);
    return p;
  };
  const lines = [`fn ${T(f.type)}`];
  const trailing = [];
  // The joins a line's reads made go in front of it, its label on the first.
  const write = (lab, s) => {
    const all = [...fresh, s];
    fresh = [];
    lines.push(`${lab}${all[0]}`, ...all.slice(1));
  };
  // A label that lands on an op the listing leaves out (a constant, a copy)
  // goes to the next line that is written.
  let pending = '';
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    const A = o.args;
    const lab = `${pending}${label.has(i) ? `${label.get(i)}: ` : ''}`;
    pending = '';
    const cast = castAt.get(i);
    if (cast) {
      write(lab, `cast ${N(i, cast.value)} ${N(i, cast.type)} ${cast.test} -> ${label.get(cast.to) ?? 'L?'}`);
      i++;
      continue;
    }
    if (constantAt(i) != null || o.op === 'Mov') {
      pending = lab;
      continue;
    }
    const kinds = OPERANDS[o.op];
    const me = madeAt.get(i);
    let s;
    // Arguments of a call, with the nulls it ends with set apart.
    const callArgs = (regs, callee) => {
      let n = regs.length;
      while (n > 0 && N(i, regs[n - 1]) === 'null') n--;
      if (n < regs.length) trailing.push(`${callee}: ${regs.length - n} null${regs.length - n === 1 ? '' : 's'} last`);
      return regs.slice(0, n).map((r) => N(i, r)).join(', ');
    };
    if (o.op === 'UnsafeCast' && castSource.has(i)) {
      write(lab, `${me} = UnsafeCast ${N(i, castSource.get(i))}`);
      continue;
    }
    if (/^Call[0-4]$/.test(o.op)) {
      const args = callArgs(A.slice(2), fname(A[1]));
      s = `${me} = call ${fname(A[1])}(${args})`;
    } else if (o.op === 'CallN') {
      const args = callArgs(o.extra, fname(A[1]));
      s = `${me} = call ${fname(A[1])}(${args})`;
    } else if (o.op === 'CallMethod' || o.op === 'CallThis') {
      const recv = o.op === 'CallMethod' ? o.extra[0] : 0;
      const m = protoNameOf(code, f.regs[recv], A[1]);
      const args = callArgs(o.op === 'CallMethod' ? o.extra.slice(1) : o.extra, m);
      s = `${me} = ${o.op === 'CallThis' ? 'this' : N(i, recv)}.${m}(${args})`;
    } else if (o.op === 'CallClosure') {
      s = `${me} = ${N(i, A[1])}(${o.extra.map((r) => N(i, r)).join(', ')})`;
    } else if (o.op === 'MakeEnum') {
      s = `${me} = MakeEnum ${T(f.regs[A[0]])}#${A[1]}(${(o.extra ?? []).map((r) => N(i, r)).join(', ')})`;
    } else if (o.op === 'Switch') {
      s = `switch ${N(i, A[0])} [${o.extra.map((x) => label.get(target(i, x))).join(' ')}] end ${label.get(target(i, A[1]))}`;
    } else if (kinds != null) {
      const parts = [];
      let dst = null;
      for (let k = 0; k < kinds.length; k++) {
        const a = A[k];
        switch (kinds[k]) {
          case 'd': dst = a; break;
          case 'r': parts.push(N(i, a)); break;
          case 'u': parts.push(N(i, a)); dst = a; break;
          // (An Int's operand indexes the table of ints, and an Int is a
          // constant, folded above; here it is a field or a mode, as written.)
          case 'i': parts.push(String(a)); break;
          case 'f': parts.push(String(code.floats?.[a] ?? a)); break;
          case 'b': parts.push(String(a)); break;
          case 'B': parts.push(`bytes${a}`); break;
          case 's': parts.push(str(a)); break;
          case 'g': parts.push(G(a)); break;
          case 'F': parts.push(fname(a)); break;
          case 'j': parts.push(`-> ${label.get(target(i, a))}`); break;
          case 't': parts.push(T(a)); break;
          case 'k': parts.push(fieldNameOf(code, f.regs[A[k - 1]], a)); break;
          case 'K': parts.push(`this.${fieldNameOf(code, f.regs[0], a)}`); break;
          case 'p': parts.push(protoNameOf(code, f.regs[A[k - 1]], a)); break;
          case 'c': parts.push(`#${a}`); break;
          default: parts.push(String(a));
        }
      }
      s = `${dst != null ? `${me} = ` : ''}${o.op}${parts.length ? ` ${parts.join(' ')}` : ''}`;
    } else {
      s = `${o.op} ${A.join(',')}${o.extra ? ` [${o.extra.join(',')}]` : ''}`;
    }
    write(lab, s);
  }
  if (pending) lines.push(pending.trimEnd());
  return { lines, trailing, shape: h(lines.join('\n')) };
}

// The names a listing numbers in the order it makes them (listingOf): a value
// `v12:Type`, a join `p3`, a label `L4` - never one inside a string, after a
// dot (a method, a package) or after a colon (a type).
const LISTED_NAME = /(?<![\w.$:])[vpL]\d+(?![\w$])/g;
const LISTED_STRING = /"(?:[^"\\]|\\.)*"/g;
const renameListed = (line, fn) => {
  let out = '', at = 0;
  for (const m of line.matchAll(LISTED_STRING)) {
    out += line.slice(at, m.index).replace(LISTED_NAME, fn) + m[0];
    at = m.index + m[0].length;
  }
  return out + line.slice(at).replace(LISTED_NAME, fn);
};
// What a line defines, in order: the labels it carries, then the value or the
// join it makes.
const listedDefs = (line) => {
  const out = [];
  let rest = line;
  for (let m; (m = /^(L\d+):(?: |$)/.exec(rest));) { out.push(m[1]); rest = rest.slice(m[0].length); }
  const d = /^([vp]\d+)(?::\S*)? = /.exec(rest);
  if (d) out.push(d[1]);
  return out;
};
// The longest common subsequence of two lists of lines, walked: `=` an
// aligned pair, `-` a line of the first only, `+` one of the second only.
function lcsWalk(x, y) {
  const n = x.length, m = y.length;
  // Lengths of the common subsequence of the suffixes, row by row.
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const steps = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { steps.push(['=', i++, j++]); continue; }
    if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) steps.push(['+', null, j++]);
    else steps.push(['-', i++, null]);
  }
  return steps;
}

// What changed between two listings: the lines in one and not the other, in
// the order they stand - an aligned diff, not a set difference - and in two
// passes, since a listing numbers its values in the order they are made and
// one op inserted at the top renames every value after it: an exact diff read
// the whole tail as changed (BaseSkill.start on the preview build: 32 lines
// out and 33 in, of which two changed). Pass 1 aligns the two by a longest
// common subsequence with the numbers masked, and pairs the definitions of
// each aligned pair of lines - its labels, the value or join it makes - into
// one rename, old name -> new; a name that would pair two ways is left out.
// Pass 2 writes the old listing through that rename - a name with no partner
// keeps its own, unless a paired name took it on the new side, and then gets
// one no line of the new listing can carry - and diffs it EXACTLY against the
// new one: what is left is what differs by more than numbering, which value
// a read takes included (`Add v2 v1` -> `Add v2 v2` stays a change). The
// lines out are given as they were written. `{ same, removed, added, hunks,
// renamed }`: `same` is the exact verdict on the two listings as they stand,
// each hunk the lines out and in at one place, `renamed` the number of values
// and joins renumbered.
export function listingDiff(a, b) {
  const x = a ?? [], y = b ?? [];
  const n = x.length, m = y.length;
  const same = n === m && x.every((l, i) => l === y[i]);
  // A body past a few thousand ops (the generated id tables run to a hundred
  // thousand) is compared as two lists of lines, in one hunk.
  if (n * m > 2e7) {
    const left = new Map();
    for (const l of y) left.set(l, (left.get(l) ?? 0) + 1);
    const out = x.filter((l) => { const k = left.get(l) ?? 0; if (k) left.set(l, k - 1); return !k; });
    const inn = [...left].flatMap(([l, k]) => Array(k).fill(l));
    return { same, removed: out.length, added: inn.length, hunks: out.length || inn.length ? [{ at: 0, out, in: inn }] : [], unaligned: true, renamed: null };
  }
  // Pass 1: the names each side defines, masked, and the lines aligned.
  const defsX = new Set(x.flatMap(listedDefs)), defsY = new Set(y.flatMap(listedDefs));
  const masked = (defs) => (l) => renameListed(l, (t) => (defs.has(t) ? `${t[0]}#` : t));
  const toNew = new Map(), toOld = new Map();
  const pair = (mp, k, v) => (mp.get(k) ?? mp.set(k, new Set()).get(k)).add(v);
  for (const [op, i, j] of lcsWalk(x.map(masked(defsX)), y.map(masked(defsY)))) {
    if (op !== '=') continue;
    const p = listedDefs(x[i]), q = listedDefs(y[j]);
    for (let k = 0; k < Math.min(p.length, q.length); k++) { pair(toNew, p[k], q[k]); pair(toOld, q[k], p[k]); }
  }
  const rename = new Map();
  for (const [p, qs] of toNew) {
    const [q] = qs;
    if (qs.size === 1 && toOld.get(q).size === 1) rename.set(p, q);
  }
  const taken = new Set(rename.values());
  const name = (t) => (rename.has(t) ? rename.get(t) : taken.has(t) ? `${t}'` : t);
  // Pass 2: the old listing renamed, diffed line for line.
  const rx = x.map((l) => renameListed(l, (t) => (defsX.has(t) ? name(t) : t)));
  const hunks = [];
  let cur = null, removed = 0, added = 0;
  const flush = () => { if (cur) { hunks.push(cur); cur = null; } };
  // (`at`: the old line a hunk stands at.)
  let at = 0;
  for (const [op, i, j] of lcsWalk(rx, y)) {
    if (op === '=') { flush(); at++; continue; }
    cur ??= { at, out: [], in: [] };
    if (op === '+') { cur.in.push(y[j]); added++; } else { cur.out.push(x[i]); removed++; at++; }
  }
  flush();
  const renamed = [...rename].filter(([p, q]) => p !== q && p[0] !== 'L').length;
  return { same, removed, added, hunks, renamed };
}

// The calls a listing ends in nulls (bodyListing's `trailing`, "callee: N
// null(s) last") on the record against now, callee by callee: [{ callee, was,
// now }] for each whose counts moved - the distinct counts its calls end in,
// none when every call passed every argument. Null when the record holds no
// such list.
function trailingMoves(was, now) {
  if (!Array.isArray(was)) return null;
  const counts = (xs) => {
    const m = new Map();
    for (const s of xs ?? []) {
      const r = /^(.*): (\d+) nulls? last$/.exec(String(s));
      if (r) (m.get(r[1]) ?? m.set(r[1], []).get(r[1])).push(Number(r[2]));
    }
    for (const v of m.values()) v.sort((p, q) => p - q);
    return m;
  };
  const a = counts(was), b = counts(now);
  const out = [];
  for (const callee of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(callee) ?? [], y = b.get(callee) ?? [];
    if (x.join() !== y.join()) out.push({ callee, was: x, now: y });
  }
  return out;
}

// One clause per callee whose optional parameters moved under a listing that
// did not: more nulls last is a parameter gained, fewer one lost.
export function describeCallees(callees) {
  const n = (xs) => (xs.length ? `${xs.join(' or ')} null${xs.length === 1 && xs[0] === 1 ? '' : 's'} last` : 'every argument passed');
  return (callees ?? []).map((c) => `callee ${c.callee} ${Math.max(0, ...c.now) > Math.max(0, ...c.was) ? 'gained' : 'lost'} an optional parameter (called with ${n(c.now)} now, ${n(c.was)} on the accepted build)`).join('; ');
}

// Resolution is by suffix - `getStackFactor` matches `$HSkill.getStackFactor`,
// a dollar in either being namespace punctuation, not identity - and a bare
// method name routinely matches several classes (`reset` matches forty). What
// disambiguates is the SHIFT. A patch moves every function of a class block by
// the same amount, and the amount differs between blocks by hundreds: on the
// September 2026 build ent.GameObject moved +55, st.skill.BaseSkill +74, the
// script.skills block +1192. Plain nearest-to-the-cache therefore lands on a
// base-class stub that happens to sit between the old and the new findex - it
// did, five times in 28. So every citation with one live candidate, or whose
// cache is still true, is an ANCHOR measuring the shift near its findex; an
// ambiguous citation is re-anchored to the candidate nearest cached + the
// shift of the nearest anchor; and a pick that still sits more than a few
// slots off that prediction is SUSPECT. A qualified citation (the class
// written in front of the method) is never ambiguous, and a name the
// fingerprint recorded with its qualified spelling resolves by that spelling
// first - so the honest fix for a suspect pick is to qualify it in src/.
//
// The stored citation table is a second set of anchors, and after a partial
// re-anchor the better one: it measures accepted-build -> this build, while a
// citation the source already re-stamped measures nothing (its shift is zero
// by construction). A stale citation is therefore placed by the anchors that
// actually moved, and by the unmoved ones only when nothing else exists.
//
// Then each resolved function is OPENED. Where it sits says nothing about
// whether it is still the function the citing sentence read: the body may be a
// server-only stub (state STUB), or it may differ from the shape the
// fingerprint recorded (body CHANGED), or the fingerprint may predate shapes
// and have nothing to compare (body UNHASHED - not "the same", unknown).
// (No example with a findex here: this file is scanned too.)
export function resolveCitations(code, roots, { known = null, deferred = null } = {}) {
  const sites = scanCitationSites(roots);
  const all = [];
  for (const [findex, name] of code.fnNames?.entries?.() ?? []) {
    all.push({ findex, name, norm: String(name).replace(/\$/g, '') });
  }
  const byQualified = new Map(all.map((x) => [x.name, x]));
  const candidatesOf = (name) => {
    const norm = name.replace(/\$/g, '');
    const exact = all.filter((x) => x.norm === norm);
    return exact.length ? exact : all.filter((x) => x.norm.endsWith(`.${norm}`));
  };
  // The table is keyed by the citation as written, name and findex both, so
  // two functions cited under one bare name keep two records. A table from
  // before that (keyed by the bare name) is still read.
  const recOf = (name, cached) => {
    const keyed = known?.[`${name}@${cached}`];
    if (keyed && typeof keyed === 'object') return keyed;
    const bare = known?.[name];
    return bare && typeof bare === 'object' ? bare : null;
  };
  // And by the function it named. Re-anchoring rewrites the number in the
  // source, which changes the key; the record of what that function's body
  // WAS must survive that, or re-stamping a number would erase the one piece
  // of evidence that the body under it changed.
  const storedByQualified = new Map();
  for (const rec of Object.values(known ?? {})) {
    if (rec && typeof rec === 'object' && rec.qualified && !storedByQualified.has(rec.qualified)) storedByQualified.set(rec.qualified, rec);
  }

  const groups = new Map();
  for (const s of sites) {
    if (s.form === 'anon') continue;
    const key = `${s.name}@${s.cached}`;
    (groups.get(key) ?? groups.set(key, []).get(key)).push(s);
  }
  const entries = [];
  for (const list of groups.values()) {
    const { name, cached } = list[0];
    const rec = recOf(name, cached);
    const wanted = rec?.qualified ?? null;
    const recorded = wanted ? byQualified.get(wanted) : null;
    entries.push({
      name, cached, files: [...new Set(list.map((s) => s.file))].sort(), sites: list, rec,
      live: recorded ? [recorded] : candidatesOf(name), recorded: !!recorded,
      recordedGone: wanted && !recorded ? wanted : null,
    });
  }
  // Pass 1: the anchors - what the patch did to findexes near each of them.
  const anchors = [];
  for (const e of entries) {
    if (!e.live.length) continue;
    if (e.live.some((x) => x.findex === e.cached)) anchors.push({ name: e.name, cached: e.cached, now: e.cached, from: 'source' });
    else if (e.live.length === 1) anchors.push({ name: e.name, cached: e.cached, now: e.live[0].findex, from: 'source' });
  }
  for (const [key, rec] of Object.entries(known ?? {})) {
    const at = key.lastIndexOf('@');
    const name = at > 0 ? key.slice(0, at) : key;
    const old = typeof rec === 'number' ? rec : rec?.findex;
    if (name === 'fn' || !Number.isInteger(old)) continue;
    const q = typeof rec === 'object' && rec?.qualified ? byQualified.get(rec.qualified) : null;
    const live = q ? [q] : candidatesOf(name);
    if (live.length === 1) anchors.push({ name, cached: old, now: live[0].findex, from: 'fingerprint' });
  }
  const nearest = (list, cached) => list.reduce((best, a) => (
    !best || Math.abs(a.cached - cached) < Math.abs(best.cached - cached) ? a : best), null);
  const measured = anchors.filter((a) => a.from === 'fingerprint' || a.now !== a.cached);
  const nearestAnchor = (cached) => nearest(measured.length ? measured : anchors, cached);
  // For a number with no name: only the stored table says how far its
  // neighbourhood moved since the build it was written on.
  const storedAnchors = anchors.filter((a) => a.from === 'fingerprint');
  // And what the stored table held AT a number: a bare number that equals a
  // recorded citation's findex was, on the accepted build, that function.
  const storedAt = new Map();
  for (const [key, rec] of Object.entries(known ?? {})) {
    const at = key.lastIndexOf('@');
    const name = at > 0 ? key.slice(0, at) : key;
    const old = typeof rec === 'number' ? rec : rec?.findex;
    if (name === 'fn' || !Number.isInteger(old)) continue;
    const q = typeof rec === 'object' && rec?.qualified ? byQualified.get(rec.qualified) : null;
    const live = q ? [q] : candidatesOf(name);
    if (!storedAt.has(old)) storedAt.set(old, { name, now: live.length === 1 ? live[0].findex : null, qualified: live.length === 1 ? live[0].name : null });
  }
  const viaOf = (a) => `${a.name}@${a.cached}->@${a.now} (shift ${a.now - a.cached >= 0 ? '+' : ''}${a.now - a.cached})`;
  // What the last acceptance deferred (--with-stale-citations). Such a
  // citation was written on a build OLDER than the table: the table's anchors
  // measure accepted build -> this build, and applied to its number they
  // measure nothing (on the accepted build itself every shift is zero, and a
  // hint then "predicted" the stale number it was a hint about). What the
  // deferral recorded is where the citation was estimated to be on the build
  // being accepted; that is where the table's shift applies from.
  const deferredBy = new Map((Array.isArray(deferred) ? deferred : []).map((d) => [d.key, d]));
  const fromDeferral = (key) => {
    const d = deferredBy.get(key);
    if (!d || !Number.isInteger(d.predicted)) return null;
    const a = nearest(storedAnchors, d.predicted);
    const shift = a ? a.now - a.cached : 0;
    return { then: d.predicted, via: d.via ?? null, predicted: d.predicted + shift, since: shift ? viaOf(a) : null };
  };
  // (A second deferral does not quote the first: one basis, not a history.)
  const deferralText = (was) => `it was placed near @${was.then} when it was accepted stale${was.via && !/^it was placed near/.test(was.via) ? ` (${was.via})` : ''}${was.since ? `, and ${was.since} since` : ''}`;

  const hasBodies = !!code.byFindex;
  const classify = (entry, findex, rec) => {
    rec ??= storedByQualified.get(entry.qualified) ?? null;
    entry.rec = rec;
    if (!hasBodies) return null;
    const b1 = bodyShape(code, findex);
    // The listing's shape too (bodyListing): a body whose version-1 shape
    // moved and whose listing did not is the same program, compiled
    // otherwise - RECOMPILED, not CHANGED - where the stored record holds a
    // listing shape OF THIS LISTING VERSION to say so. One of another version
    // was made by other rules and proves nothing either way. And the nulls its
    // calls end in, which the listing leaves out of its lines (`trailing`),
    // recorded beside it: the same listing calling a callee with another
    // count of them is RECOMPILED with `callees` - a callee that gained or
    // lost an optional parameter - and the report says so, in the warning
    // colour, on its RECOMPILED line and in --reanchor: the caller's program
    // is the same, and what the callee does with the parameter left null is
    // the callee's to read. (Not CHANGED: between the September build and the
    // preview, 10 of the 19 such citations differed in a logging call's arity
    // alone.) A record that holds no trailing list says nothing of callees.
    const listing = b1 ? bodyListing(code, findex) : null;
    const b = b1 ? { ...b1, shape2: listing?.shape ?? null, trailing: listing ? [...new Set(listing.trailing)].sort() : null } : null;
    const thrown = throwOnly(code, findex);
    if (b) {
      entry.ops = b.ops;
      if (rec?.shape) {
        const listed = rec.shape2 && rec.listing === LISTING_VERSION;
        entry.body = rec.shape === b.shape ? 'SAME' : listed && rec.shape2 === b.shape2 ? 'RECOMPILED' : 'CHANGED';
        const callees = entry.body === 'RECOMPILED' ? trailingMoves(rec.trailing, b.trailing) : null;
        if (callees?.length) entry.callees = callees;
        if (entry.body !== 'SAME') entry.opsWas = rec.ops ?? null;
      } else entry.body = 'UNHASHED';
    }
    if (thrown?.thrown === SERVER_ONLY) {
      // A server-only stub. STRIPPED when the stored record held a body.
      if (rec?.shape && !rec.stub) { entry.body = 'STRIPPED'; entry.opsWas = rec.ops ?? null; }
      entry.stale = findex !== entry.cached;
      // The annotation is a fact about the FUNCTION: the client has not
      // carried this body since such a build. Whether the SENTENCE was dealt
      // with is another fact, and it is about the citation as written: an
      // --accept recorded it while its number was true. A gated accept only
      // ever writes such records; one whose key and findex differ was let
      // through by --with-stale-citations - nobody reworded that sentence -
      // and a stale citation with no record of its own was never accepted at
      // all. Neither is "recorded", or the deferral would turn into a licence
      // to stamp a fresh number on a sentence nobody re-read.
      const own = known?.[`${entry.name}@${entry.cached}`];
      const ownStub = own && typeof own === 'object' && own.stub ? own : null;
      const acceptedStale = !!ownStub && ownStub.findex !== entry.cached;
      entry.stub = {
        thrown: thrown.thrown, since: rec?.stub?.since ?? null,
        recorded: !!rec?.stub && (!entry.stale || (!!ownStub && !acceptedStale)),
        ...(acceptedStale ? { acceptedStale: true } : {}),
      };
      entry.state = 'STUB';
    } else {
      if (thrown) entry.throwsOnly = thrown.thrown;
      const leans = stubCallees(code, findex);
      if (leans.length) entry.leans = leans;
    }
    return b;
  };
  const record = (entry, pick, b) => {
    const out = { findex: pick.findex, qualified: pick.name };
    if (b) { out.ops = b.ops; out.shape = b.shape; if (b.shape2) { out.shape2 = b.shape2; out.listing = LISTING_VERSION; out.trailing = b.trailing ?? []; } }
    // A stub keeps the annotation it was first accepted with; a new one says
    // what the stored record knew of the body, for buildFingerprint to date.
    const rec = entry.rec;
    delete entry.rec;
    if (entry.stub) {
      out.stub = rec?.stub?.since
        ? { ...rec.stub, thrown: entry.stub.thrown }
        : { thrown: entry.stub.thrown, ...(rec?.shape && !rec.stub ? { bodyOps: rec.ops ?? null } : {}) };
    }
    return out;
  };

  // Pass 2: everything, the ambiguous ones aimed at the predicted findex.
  const resolved = {};
  const report = [];
  const typeNames = code.types ? memo(code, 'typeNames', () => (
    code.types.filter((t) => (t.kind === 11 || t.kind === 21) && t.name).map((t) => t.name))) : [];
  for (const { name, cached, files, sites: at, rec, live, recorded, recordedGone } of entries) {
    const key = `${name}@${cached}`;
    const where = at.map((s) => `${s.file}:${s.line}`);
    const printed = at.some((s) => s.printed);
    if (!live.length) {
      const entry = { name, cached, in: files, at: where, printed, state: 'MISSING', recordedGone: recordedGone ?? undefined };
      // "No longer exists" is a claim about the game; most of the time the
      // truth is about the spelling. Say which.
      const segs = name.split('.');
      const anchor = nearestAnchor(cached);
      const predicted = anchor ? cached + anchor.now - anchor.cached : null;
      let hint = null;
      for (let k = 1; k < segs.length && !hint; k++) {
        const tail = segs.slice(k).join('.');
        const c = candidatesOf(tail);
        if (!c.length) continue;
        const pick = predicted == null ? c[0] : c.reduce((best, x) => (Math.abs(x.findex - predicted) < Math.abs(best.findex - predicted) ? x : best));
        hint = { kind: 'spelling', text: `no function is spelled ${name}; ${tail} resolves - did you mean ${pick.name}@${pick.findex}${c.length > 1 ? ` (one of ${c.length})` : ''}`, suggestion: `${pick.name}@${pick.findex}` };
      }
      const norm = name.replace(/\$/g, '');
      const cls = !hint ? typeNames.find((t) => { const n = t.replace(/\$/g, ''); return n === norm || n.endsWith(`.${norm}`); }) : null;
      if (cls) {
        const same = entries.filter((e) => e.cached === cached && e.name !== name && e.live.length)
          .map((e) => `${e.name}@${cached}`);
        hint = { kind: 'class', text: `${cls} is a class, not a function${same.length ? ` - the same findex is cited as ${same.join(', ')}` : ''}; write the method after it` };
      }
      if (!hint && segs.length === 1 && (code.strings ?? []).includes(name)) {
        // Where to look. A prediction that equals the written number is none:
        // it says the anchors measured no shift, not that the number is good.
        const was = fromDeferral(key);
        const near = was ? was.predicted : predicted != null && predicted !== cached ? predicted : null;
        hint = {
          kind: 'local', predicted: near, ...(near != null ? { via: was ? deferralText(was) : viaOf(anchor) } : {}),
          text: `${name} is a local's or a closure's name in the debug info, not a function name - cite the closure as fn@N`
            + (was ? ` (near fn@${near}, approximately: ${deferralText(was)})`
              : near != null ? ` (near fn@${near} if its neighbours' shift holds, approximately: ${viaOf(anchor)})` : ''),
        };
      }
      if (hint) entry.hint = hint;
      report.push(entry);
      continue;
    }
    const still = live.find((x) => x.findex === cached);
    if (still) {
      const entry = { name, cached, in: files, at: where, printed, state: 'OK', qualified: still.name };
      const b = classify(entry, cached, rec);
      report.push(entry);
      resolved[key] = record(entry, still, b);
      continue;
    }
    const ambiguous = live.length > 1;
    const anchor = ambiguous ? nearestAnchor(cached) : null;
    const shift = anchor ? anchor.now - anchor.cached : 0;
    const predicted = cached + shift;
    const pick = live.reduce((best, x) => (Math.abs(x.findex - predicted) < Math.abs(best.findex - predicted) ? x : best));
    const off = Math.abs(pick.findex - predicted);
    const entry = { name, cached, in: files, at: where, printed, state: 'MOVED', now: pick.findex, qualified: pick.name, ambiguous };
    if (recorded) entry.via = 'the qualified name the fingerprint recorded';
    if (ambiguous) {
      entry.candidates = live.map((x) => `${x.name}@${x.findex}`);
      entry.via = anchor ? viaOf(anchor) : 'no anchor - nearest to the cache';
      entry.predicted = predicted;
      entry.off = off;
      entry.suspect = !anchor || off > SUSPECT_SLOTS;
      // Deferred as SUSPECT, and still written the same way: it stays one.
      // Its number is older than the table, so the shift above was measured
      // for other numbers - a candidate that happens to sit near the stale
      // one would otherwise pass as placed.
      if (!entry.suspect && deferredBy.get(key)?.state === 'SUSPECT') {
        entry.suspect = true;
        entry.via = `${entry.via} - but it was accepted stale as SUSPECT, and that shift is not one its number ever went through`;
      }
    }
    if (recordedGone) {
      // The function the fingerprint named is gone; whatever the bare name
      // found is a guess until someone looks.
      entry.recordedGone = recordedGone;
      entry.suspect = true;
      entry.via = `the recorded ${recordedGone} no longer exists - re-anchored by bare name only`;
    }
    const b = classify(entry, pick.findex, rec);
    report.push(entry);
    // A SUSPECT pick is not recorded. The table is what the next run trusts
    // over every heuristic ("the qualified name the fingerprint recorded"),
    // and a guess written into it by --accept --with-stale-citations would
    // come back as a fact and be re-anchored mechanically.
    if (entry.suspect) delete entry.rec;
    else resolved[key] = record(entry, pick, b);
  }

  // The anonymous ones. A closure has no name, so the only identity a patch
  // cannot renumber is its body: once a fingerprint has recorded the shape,
  // the same shape is looked for where the neighbours went. Before that there
  // is nothing to check a number against - but there is something to check it
  // AGAINST: a number that now lands on a named function, or on nothing, was
  // written on another build.
  const anon = new Map();
  for (const s of sites) if (s.form === 'anon') (anon.get(s.cached) ?? anon.set(s.cached, []).get(s.cached)).push(s);
  for (const [n, list] of anon) {
    const key = `fn@${n}`;
    const rec = known?.[key] && typeof known[key] === 'object' ? known[key] : null;
    const entry = {
      name: 'fn', cached: n, in: [...new Set(list.map((s) => s.file))].sort(),
      at: list.map((s) => `${s.file}:${s.line}`), printed: list.some((s) => s.printed), state: 'ANON',
    };
    const f = code.byFindex?.get?.(n);
    const named = code.fnNames?.get?.(n) ?? null;
    const here = hasBodies ? bodyShape(code, n) : null;
    const anchor = nearest(storedAnchors, n);
    const predicted = anchor ? n + anchor.now - anchor.cached : null;
    if (hasBodies) {
      entry.lands = !f ? 'no function at this findex' : named ? `the named function ${named}` : `an unnamed function, ${f.ops.length} ops${debugPlace(code, f)}`;
    }
    if (rec?.shape) {
      // A shape is not an identity by itself: one unnamed function in six
      // has a twin nearby (see closureNow). So the recorded closure is looked
      // for by everything the record holds, and when that leaves more than
      // one candidate nothing is resolved - the candidates are listed for a
      // person, and the number is never rewritten.
      const found = closureNow(code, rec, { at: n, near: predicted ?? n });
      if (found.hit === n) {
        entry.state = 'OK'; entry.ops = here.ops; entry.body = 'SAME';
        if (found.twins) entry.twins = found.twins;
        resolved[key] = { findex: n, anon: true, ops: here.ops, shape: here.shape, ...closureIdentity(code, n) };
      } else if (found.hit != null) {
        Object.assign(entry, { state: 'MOVED', now: found.hit, body: 'SAME', ambiguous: false, via: found.via });
        resolved[key] = { findex: found.hit, anon: true, ops: rec.ops, shape: rec.shape, ...closureIdentity(code, found.hit) };
      } else if (found.candidates.length) {
        entry.closure = list.some((s) => !s.bare);
        entry.stale = true;
        entry.twins = found.candidates;
        entry.twinsWhy = found.why;
        if (predicted != null && predicted !== n) entry.predicted = predicted;
      } else {
        entry.state = 'MISSING';
        // Where to look: the closures the recorded owner creates now, with
        // their length and their place in the source. One alone is very
        // likely the one rewritten; several are listed, the one nearest the
        // recorded place first, and none is picked - a person reads them.
        const now = rec.owner ? ownerClosures(code, rec.owner, rec) : [];
        const one = now.length === 1 ? now[0] : null;
        entry.hint = {
          kind: 'anon', predicted,
          text: `${found.why} (${rec.ops} ops) - rewritten or gone`
            + (now.length ? `; ${rec.owner} creates ${now.length === 1 ? 'one closure' : `${now.length} closures`} now: ${now.slice(0, 6).map((c) => `fn@${c.findex} (${c.ops} ops, ${c.ops - rec.ops >= 0 ? '+' : ''}${c.ops - rec.ops}${c.at ? `, ${c.at}` : ''})`).join(', ')}${now.length > 6 ? ', ...' : ''}`
              + (one ? ' - very likely the one rewritten: read it, and cite it by that number if it is' : ' - read them; the sentence says which') : ''),
          ...(now.length ? { closures: now } : {}), ...(one ? { successor: one.findex } : {}),
        };
      }
    } else {
      // Never recorded: the number is all there is. `fn@` says closure, so
      // landing on a named function proves the number is from another build;
      // a bare number landing on one may even be current - but then the name
      // is the identity and has to be written, or the next patch loses it
      // again. Either way a person has to look.
      entry.closure = list.some((s) => !s.bare);
      entry.stale = hasBodies ? (!f || !!named) : null;
      if (named) entry.named = named;
      const was = storedAt.get(n);
      const def = deferredBy.get(key);
      const placed = fromDeferral(key);
      if (was && was.now !== n) entry.was = was;
      else if (def?.was?.name) {
        // The table that held a function at this number is the one before
        // the deferral; the deferral kept its name, and the name still
        // resolves or does not.
        const live = (def.was.qualified ? byQualified.get(def.was.qualified) : null) ?? (candidatesOf(def.was.name).length === 1 ? candidatesOf(def.was.name)[0] : null);
        entry.was = { name: def.was.name, qualified: def.was.qualified ?? null, now: live?.findex ?? null, deferred: true };
      }
      if (placed) {
        entry.predicted = placed.predicted;
        entry.via = deferralText(placed);
        entry.deferred = true;
      } else if (predicted != null && predicted !== n) {
        entry.predicted = predicted;
        entry.via = viaOf(anchor);
      }
      if (here && entry.stale === false) resolved[key] = { findex: n, anon: true, ops: here.ops, shape: here.shape, ...closureIdentity(code, n) };
    }
    report.push(entry);
  }
  return { resolved, report, sites, candidatesOf };
}
// A class block shifts as one; a candidate this far from the prediction is
// in some other class, whatever its name.
const SUSPECT_SLOTS = 32;
// How far from the predicted findex a recorded closure body is looked for.
const ANON_WINDOW = 4000;

function debugPlace(code, f) {
  const file = f?.debug && code.debugFiles?.length ? code.debugFiles[f.debug[0]] : null;
  return file ? ` of ${file}:${f.debug[1]}` : '';
}

// Every unnamed function with the recorded body shape within the window of a
// findex, nearest first.
function sameShapeNear(code, rec, predicted) {
  const out = [];
  for (const f of code.functions ?? []) {
    if (Math.abs(f.findex - predicted) > ANON_WINDOW || f.ops.length !== rec.ops) continue;
    if (code.fnNames?.has?.(f.findex)) continue;
    if (bodyShape(code, f.findex)?.shape !== rec.shape) continue;
    out.push(f.findex);
  }
  return out.sort((a, b) => Math.abs(a - predicted) - Math.abs(b - predicted) || a - b);
}

// The NAMED function a closure is made under. An unnamed function has no name
// to resolve by, but it is created somewhere - a StaticClosure or
// InstanceClosure op - and on the October 2026 build 6151 of the 6274 unnamed
// functions are created in exactly one place (113 in several, 10 in none that
// the bytecode shows). Following that one maker up until it has a name gives
// the closure an owner a patch cannot renumber. Null when any step of the way
// has no maker or more than one.
function closureOwner(code, findex) {
  const makers = memo(code, 'makers', () => {
    const m = new Map();
    for (const f of code.functions ?? []) {
      for (const o of f.ops) {
        if (o.op !== 'StaticClosure' && o.op !== 'InstanceClosure') continue;
        (m.get(o.args[1]) ?? m.set(o.args[1], new Set()).get(o.args[1])).add(f.findex);
      }
    }
    return m;
  });
  let cur = findex;
  for (let depth = 0; depth < 8; depth++) {
    const by = makers.get(cur);
    if (!by || by.size !== 1) return null;
    [cur] = by;
    const name = code.fnNames?.get?.(cur);
    if (name) return String(name);
  }
  return null;
}

// The closures of one owner that have one body shape, in findex order - the
// order the compiler emitted them, which is the order they stand in the
// source.
function closureSiblings(code, owner, rec) {
  const byOwner = memo(code, 'closuresByOwner', () => {
    const m = new Map();
    for (const f of code.functions ?? []) {
      if (code.fnNames?.has?.(f.findex)) continue;
      const o = closureOwner(code, f.findex);
      if (o) (m.get(o) ?? m.set(o, []).get(o)).push(f.findex);
    }
    return m;
  });
  return (byOwner.get(owner) ?? [])
    .filter((i) => code.byFindex.get(i)?.ops.length === rec.ops && bodyShape(code, i)?.shape === rec.shape)
    .sort((a, b) => a - b);
}

// What a fingerprint records of a closure besides its body: its owner, and
// which of the owner's closures with that body it is. The body alone is not
// an identity - two lambdas written alike compile alike, and 1100 of those
// 6274 unnamed functions have a twin within the window the resolver searches
// (`$HSkill.updateSkillInf` creates two identical 46-op closures ten source
// lines apart, and the model cites one of them).
function closureIdentity(code, findex) {
  const owner = code?.byFindex ? closureOwner(code, findex) : null;
  const b = owner ? bodyShape(code, findex) : null;
  if (!b) return {};
  const sibs = closureSiblings(code, owner, b);
  const nth = sibs.indexOf(findex) + 1;
  // And where it stands in the game's source, from the debug info: when the
  // body is rewritten, this is what tells its successor among the owner's
  // closures.
  const at = debugPlace(code, code.byFindex.get(findex)).replace(/^ of /, '');
  return nth ? { owner, nth, of: sibs.length, ...(at ? { at } : {}) } : {};
}

// Every closure a named function creates now, with its length and its place
// in the source - the one nearest the place recorded for `rec` (same file,
// nearest line) first, then the nearest in length to the recorded body.
function ownerClosures(code, owner, rec = null) {
  const byOwner = memo(code, 'closuresByOwner', () => {
    const m = new Map();
    for (const f of code.functions ?? []) {
      if (code.fnNames?.has?.(f.findex)) continue;
      const o = closureOwner(code, f.findex);
      if (o) (m.get(o) ?? m.set(o, []).get(o)).push(f.findex);
    }
    return m;
  });
  const list = (byOwner.get(owner) ?? []).map((i) => ({ findex: i, ops: code.byFindex.get(i)?.ops.length ?? 0, at: debugPlace(code, code.byFindex.get(i)).replace(/^ of /, '') || null }));
  const place = (s) => { const m = /^(.*):(\d+)$/.exec(String(s ?? '')); return m ? { file: m[1], line: Number(m[2]) } : null; };
  const was = place(rec?.at);
  const dist = (c) => { const p = place(c.at); return !was || !p || p.file !== was.file ? Infinity : Math.abs(p.line - was.line); };
  const len = (c) => (Number.isInteger(rec?.ops) ? Math.abs(c.ops - rec.ops) : 0);
  return list.sort((a, b) => dist(a) - dist(b) || len(a) - len(b) || a.findex - b.findex);
}

// Where a recorded closure is on this build: `hit`, or the `candidates` that
// nothing recorded can tell apart, with `why`.
//
//   an owner was recorded   its closures with that body are counted. As many
//                           as were recorded: the same one in order (the
//                           first of two is still the first of two). Another
//                           count: a lambda was added or removed in that
//                           function, and which is which is a person's call.
//   no owner                the unnamed functions with that body near the
//                           predicted findex. Exactly one: that one. Several,
//                           and the written number is still one of them: the
//                           number is taken at its word and the twins are
//                           reported (refusing here would refuse the very
//                           build the record was accepted on). Several, and
//                           it is not: candidates.
//
// "Nearest to the prediction" is deliberately not a rule: the prediction is a
// neighbour's shift and was two slots off for the one closure it was checked
// on, and twins sit one slot apart.
function closureNow(code, rec, { at, near }) {
  if (rec.owner) {
    const sibs = closureSiblings(code, rec.owner, rec);
    if (sibs.length && sibs.length === rec.of && rec.nth >= 1 && rec.nth <= sibs.length) {
      return {
        hit: sibs[rec.nth - 1],
        via: sibs.length === 1 ? `the body shape the fingerprint recorded - the one closure with it that ${rec.owner} creates`
          : `the body shape the fingerprint recorded - number ${rec.nth} of the ${rec.of} closures with it that ${rec.owner} creates, in source order`,
      };
    }
    if (sibs.length) {
      return { hit: null, candidates: sibs, why: `${rec.owner} created ${rec.of} closure${rec.of === 1 ? '' : 's'} with the recorded body on the accepted build and creates ${sibs.length} now - which of them this was cannot be read off the bytecode` };
    }
    const loose = sameShapeNear(code, rec, near);
    return {
      hit: null, candidates: loose,
      why: loose.length
        ? `${rec.owner}, which created it on the accepted build, creates no closure with the recorded body now; ${loose.length === 1 ? 'one unnamed function' : `${loose.length} unnamed functions`} within ${ANON_WINDOW} slots of fn@${near} ${loose.length === 1 ? 'has' : 'have'} that body, under another owner`
        : `${rec.owner}, which created it on the accepted build, creates no closure with the recorded body now, and no unnamed function within ${ANON_WINDOW} slots of fn@${near} has it`,
    };
  }
  const c = sameShapeNear(code, rec, near);
  if (c.length === 1) return { hit: c[0], via: `the body shape the fingerprint recorded - the only unnamed function with it within ${ANON_WINDOW} slots` };
  if (c.includes(at)) return { hit: at, twins: c.filter((x) => x !== at), via: 'the written number still lands on the recorded body' };
  return {
    hit: null, candidates: c,
    why: c.length
      ? `${c.length} unnamed functions within ${ANON_WINDOW} slots of fn@${near} have the recorded body, and the record names no owner to tell them apart`
      : `no unnamed function within ${ANON_WINDOW} slots of fn@${near} has the body the fingerprint recorded`,
  };
}

// The citations whose written number is not where the function lives, or
// that could not be placed at all. These are what --accept refuses on: the
// table would otherwise record a findex the source contradicts. A STUB at its
// current findex is not one of them (it is recorded with its annotation); a
// STUB whose number is stale is.
//
// Each entry also carries what the report could say about where an unplaced
// citation went - the predicted findex and what it rests on, the name the
// stored table held at a bare number. When the list is recorded as a deferral
// that is the only copy of it: the table written beside it measures no shift
// at all for a number older than itself.
export function staleCitations(report) {
  const out = [];
  for (const c of report ?? []) {
    const key = `${c.name}@${c.cached}`;
    const where = {};
    const predicted = c.state === 'MISSING' ? c.hint?.predicted : c.state === 'ANON' ? c.predicted : null;
    if (Number.isInteger(predicted)) { where.predicted = predicted; where.via = (c.state === 'MISSING' ? c.hint.via : c.via) ?? null; }
    if (c.state === 'ANON' && c.was?.name) where.was = { name: c.was.name, qualified: c.was.qualified ?? null };
    if (c.state === 'MISSING') out.push({ key, state: 'MISSING', in: c.in, ...where });
    else if (c.suspect) out.push({ key, state: 'SUSPECT', now: c.now, in: c.in });
    else if (c.state === 'MOVED') out.push({ key, state: 'MOVED', now: c.now, in: c.in });
    else if (c.state === 'STUB' && c.stale) out.push({ key, state: 'STUB', now: c.now, in: c.in });
    else if (c.state === 'ANON' && c.stale) out.push({ key, state: 'ANON', in: c.in, ...where });
  }
  return out;
}

// May this build be accepted? The answer and the reason, with nothing
// written - the command prints it and the suite pins it.
//   --against   the diff on screen is against some other copy of the data,
//               not against the fingerprint being replaced: accepting would
//               record a comparison nobody was shown.
//   bytecode    without a readable boot there is no citation table to record.
//   citations   stale ones block, naming the tool that fixes the free ones;
//               --with-stale-citations is the conscious deferral and the list
//               goes into the fingerprint so the deferral stays visible:
//               every later `bench update` reads it back (deferredCitations)
//               and says which of them are still owed.
export function acceptGate({ report = [], codeError = null, against = false, withStale = false } = {}) {
  if (against) return { ok: false, stale: [], reason: '--accept cannot be combined with --against: the diff shown is against another copy of the data, not against the fingerprint being replaced' };
  if (codeError) return { ok: false, stale: [], reason: `the bytecode is unreadable (${codeError}), so the citation table cannot be recorded - fix the reader first` };
  const stale = staleCitations(report);
  if (stale.length && !withStale) {
    const by = (st) => stale.filter((x) => x.state === st).length;
    const parts = ['MOVED', 'MISSING', 'SUSPECT', 'STUB', 'ANON'].filter((st) => by(st))
      .map((st) => `${by(st)} ${st === 'STUB' ? 'STUB with a stale number' : st === 'ANON' ? 'anonymous and stale' : st}`);
    return {
      ok: false, stale,
      reason: `${stale.length} citation${stale.length > 1 ? 's are' : ' is'} stale (${parts.join(', ')}): ${stale.slice(0, 8).map((x) => x.key).join(', ')}${stale.length > 8 ? ', ...' : ''}. `
        + 'Run `bench update --reanchor` to see what can be rewritten mechanically and what needs a person, '
        + 'or pass --with-stale-citations to accept anyway and have the list recorded in the fingerprint',
    };
  }
  return { ok: true, stale };
}

// What became of the citations a previous --accept --with-stale-citations let
// through. The list was put in the fingerprint so the deferral would stay
// visible, and for that something has to read it back: each entry against
// today's report - still written the same way and still stale (`open`),
// written the same way and resolving now (OK), or no longer written that way
// at all (GONE: someone rewrote the sentence, which is how most get fixed).
export function deferredCitations(stored, report) {
  const list = Array.isArray(stored?.staleCitations) ? stored.staleCitations : [];
  if (!list.length) return [];
  const now = new Map((report ?? []).map((c) => [`${c.name}@${c.cached}`, c]));
  const stale = new Map(staleCitations(report).map((x) => [x.key, x.state]));
  return list.map((d) => {
    const c = now.get(d.key);
    return {
      // A bare number is shown the way it is written, without the fn it never had.
      key: d.key, label: c?.state === 'ANON' && c.closure === false ? `@${c.cached}` : d.key,
      was: d.state, state: stale.get(d.key) ?? (c ? 'OK' : 'GONE'), open: stale.has(d.key), at: c?.at ?? [],
    };
  });
}

// Is the stored fingerprint missing something this version records, on the
// very build it was accepted on? Then --accept has work to do even though the
// install did not change: a table written before hooks, talents, schemas, body
// shapes, stub annotations or the level files' record existed cannot diff them
// at the next patch. With
// today's report in hand, a deferral list that still names a citation which is
// no longer stale is one more thing to rewrite: it says work is owed that was
// done.
export function fingerprintGaps(stored, current, { report = null } = {}) {
  const gaps = [];
  for (const k of ['core', 'numeric', 'hooks', 'talents', 'others', 'schema', 'code']) {
    if (!stored?.[k] && current?.[k]) gaps.push(k);
  }
  // Rows hashed by an older recipe (HASH_VERSION): the next diff would have to
  // re-hash them from rows this machine may not keep.
  if ((stored?.hashVersion ?? 1) !== (current?.hashVersion ?? 1)) gaps.push('hashVersion');
  // The level files: never recorded, or recorded unreadable and read now.
  if (current?.prefabs?.read && !stored?.prefabs?.read) gaps.push('prefabs');
  const strip = (t) => JSON.stringify(Object.fromEntries(Object.entries(t ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  if (current?.citations && strip(stored?.citations) !== strip(current.citations)) gaps.push('citations');
  if (report && deferredCitations(stored, report).some((d) => !d.open)) gaps.push('staleCitations');
  return gaps;
}

// --- re-anchoring ------------------------------------------------------------
//
// The mechanical half of a patch day: every citation whose function merely
// moved gets its number rewritten where it is written. What it will NOT do is
// the half that needs a reader:
//
//   MOVED, one candidate      the number, spelling untouched
//   MOVED, several candidates the number AND the shortest qualified spelling
//                             that names exactly the function picked, so the
//                             citation is not ambiguous a second time
//   STUB an --accept recorded at a number that was true
//                             the number - the sentence was dealt with when
//                             the annotation was accepted, and the function
//                             has merely moved since
//   STUB seen for the first time, or accepted STALE (--with-stale-citations
//   dates the stub and leaves the sentence as it was), SUSPECT, MISSING,
//   anonymous                 never rewritten; listed under MANUAL with what
//                             is known (where it resolved, the predicted
//                             findex, whether the sentence is printed to the
//                             user). A fresh number on "read from X ops 83-87"
//                             over a three-op stub would be a forged re-read.
//
// Spellings that share one cached findex must land on one new findex; when
// they do not, none of them is rewritten.
export function planReanchor(code, roots, { known = null, only = null, deferred = null } = {}) {
  const res = resolveCitations(code, roots, { known, deferred });
  const edits = [], manual = [];
  const shortest = (qualified) => {
    const segs = String(qualified).split('.');
    for (let k = 1; k <= segs.length; k++) {
      const suffix = segs.slice(-k).join('.');
      const c = res.candidatesOf(suffix);
      if (c.length === 1 && c[0].name === qualified) return suffix;
    }
    return null;
  };
  const sitesOf = new Map();
  for (const s of res.sites) {
    const key = `${s.name}@${s.cached}`;
    (sitesOf.get(key) ?? sitesOf.set(key, []).get(key)).push(s);
  }
  // One old findex, one new findex - among the spellings that are STALE. A
  // spelling whose number is already true says nothing about them: the new
  // findex of one function is routinely the old findex of another.
  const landings = new Map();
  for (const c of res.report) {
    if (c.name === 'fn' || c.state === 'MISSING' || c.state === 'OK' || (c.state === 'STUB' && !c.stale)) continue;
    const now = c.now ?? c.cached;
    (landings.get(c.cached) ?? landings.set(c.cached, new Map()).get(c.cached)).set(c.name, now);
  }
  const wanted = (s) => !only || s.path.replace(/\\/g, '/').includes(String(only).replace(/\\/g, '/'));
  for (const c of res.report) {
    const key = `${c.name}@${c.cached}`;
    const at = (sitesOf.get(key) ?? []).filter(wanted);
    if (!at.length) continue;
    const say = (why, extra = {}) => manual.push({
      // A bare number is shown the way it is written ("@N", "findex N",
      // "fn N"), without the fn@ it never had.
      key, label: c.state === 'ANON' && c.closure === false ? at[0].text : key, state: c.suspect ? 'SUSPECT' : c.state, why,
      at: at.map((s) => `${s.file}:${s.line}`), printed: at.some((s) => s.printed), ...extra,
    });
    if (c.state === 'OK') continue;
    if (c.state === 'MISSING') { say(c.hint?.text ?? 'no function of that name on this build - the formula it anchored is unverified until the new code is read'); continue; }
    if (c.state === 'ANON') {
      say(anonWhy(c), { predicted: c.predicted ?? undefined });
      continue;
    }
    if (c.state === 'STUB' && !c.stub?.recorded) {
      say(`${c.qualified}@${c.now ?? c.cached} is a server-only stub on this build (${c.ops} ops, throws "${c.stub.thrown}") - the body this sentence read is not in the client any more; reword it to say which build the read dates from`
        + (c.stale ? `. The number is stale too (now @${c.now})` : '')
        + (c.stub.acceptedStale ? `. It was accepted stale${c.stub.since ? ` on ${String(c.stub.since).slice(0, 10)}` : ''} (--with-stale-citations): that dated the stub, it did not deal with this sentence`
          : c.stale && c.stub.since ? `. The stub is annotated since ${String(c.stub.since).slice(0, 10)}, but no --accept ever recorded this sentence at a number that was true` : ''),
      { now: c.now ?? c.cached });
      continue;
    }
    if (c.state === 'STUB' && !c.stale) continue;
    if (c.suspect) {
      say(`could not be placed: ${c.off ?? '?'} slots off ${c.via}; candidates ${(c.candidates ?? []).join(', ')} - qualify it as Class.method@findex`, { now: c.now });
      continue;
    }
    const lands = landings.get(c.cached);
    if (lands && new Set(lands.values()).size > 1) {
      say(`spellings of @${c.cached} disagree on where it went: ${[...lands].map(([n, f]) => `${n} -> @${f}`).join(', ')}`, { now: c.now });
      continue;
    }
    // MOVED (or an annotated STUB whose number went stale).
    let newName = null;
    if (c.ambiguous) {
      newName = shortest(c.qualified);
      if (!newName) { say(`moved to ${c.qualified}@${c.now}, but no spelling names that function alone`, { now: c.now }); continue; }
    }
    for (const s of at) {
      const name = newName ?? s.name;
      const to = s.text.slice(0, s.nameStart != null ? s.nameStart - s.start : 0)
        + (s.nameStart != null ? name : '')
        + s.text.slice(s.nameStart != null ? s.nameEnd - s.start : 0, s.numStart - s.start)
        + String(c.now) + s.text.slice(s.numEnd - s.start);
      edits.push({
        path: s.path, file: s.file, line: s.line, start: s.start, end: s.end, from: s.text, to,
        why: c.ambiguous ? `${c.qualified}, placed via ${c.via}` : c.qualified ?? c.via ?? 'the recorded body shape',
        body: c.body ?? null, ...(c.callees ? { callees: c.callees } : {}), printed: s.printed,
      });
    }
  }
  return { edits, manual, report: res.report };
}

// What can be said of a number nobody recorded: where it lands on this build,
// and what the accepted build's table knew about it. Nothing here is a
// resolution - every clause says what it rests on.
export function anonWhy(c) {
  // A recorded closure that more than one function could be.
  if (c.twins && c.state === 'ANON') {
    return `${c.twinsWhy}: ${c.twins.map((x) => `fn@${x}`).join(', ')}. Read them and write the number of the one the sentence means`
      + (c.predicted != null ? ` (its neighbours' shift points near @${c.predicted} - approximately, and twins sit closer together than that is accurate)` : '');
  }
  const head = c.stale == null ? `an anonymous citation, never recorded (the bytecode was not opened)`
    : !c.lands || /^no function/.test(c.lands) ? `no function has findex ${c.cached} on this build - the number is from another one`
    : c.named && c.closure ? `fn@ cites a closure, and @${c.cached} is the named function ${c.named} on this build - the number predates it`
    : c.named ? `a bare number: on this build @${c.cached} is ${c.named}. If that is the function meant, write the name in front so the name tracks it; if it is not, the number predates this build`
    : `it lands on ${c.lands}; nothing but the number identifies it until --accept records that body`;
  const now = c.was?.now != null ? ` - that function is now @${c.was.now}` : '';
  const was = c.was
    // After a deferral the table that held it is the one BEFORE the accepted one.
    ? (c.was.deferred ? `. When it was accepted stale, the table of the build before had ${c.was.name} at @${c.cached}${now}`
      : `. The accepted build's table has ${c.was.name} at @${c.cached}${now}`)
    : c.predicted == null ? ''
    : c.deferred ? `. Its function is now near @${c.predicted} - approximately: ${c.via}`
    : `. If it was written on the accepted build its function is now near @${c.predicted} - approximately, via ${c.via}`;
  return head + was;
}

// Write a plan's edits. Each one is checked against the text it expects at
// the position it recorded; a file that changed underneath is left alone and
// reported, never half-rewritten.
export function applyReanchor(plan) {
  const byPath = new Map();
  for (const e of plan.edits) (byPath.get(e.path) ?? byPath.set(e.path, []).get(e.path)).push(e);
  const written = [], skipped = [];
  for (const [path, list] of byPath) {
    const lines = readFileSync(path, 'utf8').split('\n');
    const ok = list.every((e) => lines[e.line - 1]?.slice(e.start, e.end) === e.from);
    if (!ok) { skipped.push(path); continue; }
    // Right to left within a line, so earlier columns stay true.
    for (const e of [...list].sort((a, b) => b.line - a.line || b.start - a.start)) {
      const l = lines[e.line - 1];
      lines[e.line - 1] = l.slice(0, e.start) + e.to + l.slice(e.end);
    }
    writeFileSync(path, lines.join('\n'));
    written.push({ path, edits: list.length });
  }
  return { written, skipped };
}

// Two typeStrs of one column, as a change: an enum or flags column case by
// case, anything else as a type change. Null when they are the same.
function typeChange(col, from, to) {
  if (from === to) return null;
  const eo = enumCases(from), en = enumCases(to);
  if (eo && en && eo.kind === en.kind) {
    const o = eo.cases, n = en.cases;
    const keptOld = o.filter((x) => n.includes(x));
    const keptNew = n.filter((x) => o.includes(x));
    return {
      col, from, to,
      casesAdded: n.filter((x) => !o.includes(x)),
      casesRemoved: o.filter((x) => !n.includes(x)),
      reordered: keptOld.some((x, i) => keptNew[i] !== x),
      // A case removed from the MIDDLE reorders nothing and still moves
      // every later case one index down: the kept cases whose number
      // changed. Rows store the number.
      shifted: keptOld.filter((x) => o.indexOf(x) !== n.indexOf(x)),
    };
  }
  return { col, from, to };
}

export function diffSchema(oldSchema, newSchema) {
  // A fingerprint recorded before schemas were tracked has nothing to diff
  // against; say so rather than reporting every column as new.
  if (!oldSchema) return { unknown: true, sheets: {}, customTypes: {} };
  // What the stored record covers: every sheet from version 2 on (unless it
  // was read again from a copy that holds only some, `complete: false`);
  // before that, the sheets the bench reads. A sheet outside it is not new,
  // it was never recorded - counted, and recorded by the next --accept.
  const whole = (oldSchema.version ?? 1) >= 2 && oldSchema.complete !== false;
  const covered = (name) => whole || SHEETS.includes(name.split('@')[0]) || name in (oldSchema.sheets ?? {});
  const sheets = {};
  const a = oldSchema.sheets ?? {}, b = newSchema.sheets ?? {};
  // Attributes are compared where both sides recorded them (version 2): every
  // key, where both recorded every key (`everyKey`), else the listed ones.
  const attrsBoth = !!oldSchema.attrs && !!newSchema.attrs;
  const aa = oldSchema.attrs ?? {}, ba = newSchema.attrs ?? {};
  const every = !!oldSchema.everyKey && !!newSchema.everyKey;
  const keysOf = (listed, x, y) => (every ? [...new Set([...listed, ...Object.keys(x), ...Object.keys(y)])] : listed);
  let unrecorded = 0;
  // WHAT THE STORED RECORD COULD NOT COMPARE (`uncompared`): the sheets it
  // never held - those sources.mjs reads first (sourcesOfSchema, on this
  // side's record), the merchant's line among them; the columns of the sheets
  // it holds whose borrowed definition it could not read (a version-1 record
  // read again from the kept rows: they hold no `types` sheet), or every
  // borrowing column when it held no attributes at all; and data.cdb's
  // top-level keys, when it held none. On the live update's default path -
  // the October 2026 acceptance recorded version 1 - a new column on a
  // merchant's line, a borrowed definition retyped, a new top-level key are
  // each invisible but for this; the work list says so in one item.
  const uncomparedSheets = [];
  const borrowed = [];
  // A removed column's type is on the old side only: kept with the removal
  // (the one it borrowed, where the record holds that), so a reader of the
  // diff can tell what kind of column left.
  const typesOf = (name, cols) => Object.fromEntries(cols.map((c) => [c, aa[name]?.[c]?.type ?? a[name]?.[c] ?? null]));
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!covered(name)) { unrecorded++; uncomparedSheets.push(name); continue; }
    const ac = a[name], bc = b[name];
    if (!ac) { sheets[name] = { newSheet: true, added: Object.keys(bc), removed: [], changed: [] }; continue; }
    if (!bc) { sheets[name] = { goneSheet: true, added: [], removed: Object.keys(ac), changed: [], removedTypes: typesOf(name, Object.keys(ac)) }; continue; }
    const added = Object.keys(bc).filter((c) => !(c in ac));
    const removed = Object.keys(ac).filter((c) => !(c in bc));
    const changed = [];
    for (const col of Object.keys(bc)) {
      if (!(col in ac)) continue;
      const t = typeChange(col, ac[col], bc[col]);
      if (t) changed.push(t);
      // A borrowed definition this side reads and the stored record could not.
      const now = ba[name]?.[col];
      if (now?.structRef && now.type != null && (!attrsBoth || (aa[name]?.[col]?.structRef && aa[name][col].type == null))) borrowed.push({ col: `${name}.${col}`, via: now.structRef });
      if (!attrsBoth) continue;
      const x = aa[name]?.[col] ?? {}, y = ba[name]?.[col] ?? {};
      for (const k of keysOf([...COLUMN_ATTRS, 'type'], x, y)) {
        if ((x[k] ?? null) === (y[k] ?? null)) continue;
        // A borrowed type, compared like the column's own - where both sides
        // could read it: a copy that keeps only the sheets the bench reads
        // does not hold the sheet it is borrowed from (types@props).
        if (k === 'type') {
          if (x.type == null || y.type == null) continue;
          changed.push({ ...typeChange(col, x.type, y.type), attr: 'type', via: y.structRef ?? x.structRef ?? null });
          continue;
        }
        changed.push({ col, attr: k, from: x[k] ?? null, to: y[k] ?? null });
      }
    }
    // Where the sheet's rows live, and what kind of sheet it is.
    const props = [];
    if (attrsBoth) {
      const px = oldSchema.props?.[name] ?? {}, py = newSchema.props?.[name] ?? {};
      for (const k of keysOf(SHEET_PROPS, px, py)) if ((px[k] ?? null) !== (py[k] ?? null)) props.push({ key: k, from: px[k] ?? null, to: py[k] ?? null });
    }
    if (added.length || removed.length || changed.length || props.length) {
      sheets[name] = { added, removed, changed, ...(props.length ? { props } : {}), ...(removed.length ? { removedTypes: typesOf(name, removed) } : {}) };
    }
  }
  const customTypes = {};
  const ta = oldSchema.customTypes ?? {}, tb = newSchema.customTypes ?? {};
  for (const name of new Set([...Object.keys(ta), ...Object.keys(tb)])) {
    if (ta[name] === tb[name]) continue;
    const o = ta[name] ? ta[name].split('|') : [], n = tb[name] ? tb[name].split('|') : [];
    customTypes[name] = {
      added: n.filter((x) => !o.includes(x)), removed: o.filter((x) => !n.includes(x)),
      newType: !(name in ta), goneType: !(name in tb),
    };
  }
  // data.cdb's own top level besides its sheets and custom types.
  let root = null;
  if (oldSchema.root && newSchema.root) {
    const ra = oldSchema.root, rb = newSchema.root;
    root = {
      added: Object.keys(rb).filter((k) => !(k in ra)),
      removed: Object.keys(ra).filter((k) => !(k in rb)),
      changed: Object.keys(rb).filter((k) => k in ra && ra[k] !== rb[k]),
    };
  }
  const first = sourcesOfSchema(newSchema);
  const rank = (n) => (first.has(n.split('@')[0]) ? 0 : 1);
  uncomparedSheets.sort((p, q) => rank(p) - rank(q) || (p < q ? -1 : p > q ? 1 : 0));
  return {
    unknown: false, sheets, customTypes, root,
    // What the stored record could not speak for: sheets it never held, and
    // column attributes when it held none.
    unrecorded, attrsUnknown: !attrsBoth,
    uncompared: { sheets: uncomparedSheets, borrowed, root: !oldSchema.root && !!newSchema.root },
  };
}

// Classes that arrived, left, or changed their method set, in the packages
// the model cites.
function diffCode(oldCode, newCode) {
  if (!oldCode?.classes || !newCode?.classes) return { unknown: true, added: [], removed: [], changed: [] };
  const a = oldCode.classes, b = newCode.classes;
  // A package only one side tracked is newly cited, not newly written.
  const both = new Set((oldCode.packages ?? []).filter((p) => (newCode.packages ?? []).includes(p)));
  const tracked = (cls) => both.has(packageOfClass(cls));
  const changed = [];
  for (const cls of Object.keys(b)) {
    if (!(cls in a) || a[cls] === b[cls]) continue;
    const entry = { cls, from: Number(a[cls].split(':')[0]), to: Number(b[cls].split(':')[0]), cited: cls in (newCode.methods ?? {}) };
    const om = oldCode.methods?.[cls], nm = newCode.methods?.[cls];
    if (om != null && nm != null) {
      const o = new Set(om.split(' ')), n = new Set(nm.split(' '));
      entry.methodsAdded = [...n].filter((x) => !o.has(x));
      entry.methodsRemoved = [...o].filter((x) => !n.has(x));
    }
    changed.push(entry);
  }
  return {
    unknown: false,
    added: Object.keys(b).filter((c) => !(c in a) && tracked(c)),
    removed: Object.keys(a).filter((c) => !(c in b) && tracked(c)),
    changed,
  };
}

// The level files' record (sources.mjs prefabRecord), old against new: the
// gates by name, the shop lists and the per-level hashes as added / removed /
// changed {key, from, to}, and the release-status enum the way the schema is
// diffed (cases added, removed, reordered, shifted). `unknown` when either
// side holds no record to diff - a fingerprint written before the level
// files were recorded, or data that names no install - and `unread` when one
// side could not read them, which on THIS install is a change of its own:
// with the level files unread nothing in them is judged.
export function diffPrefabs(oldRec, newRec) {
  const none = () => ({ added: [], removed: [], changed: [] });
  const out = { unknown: false, unread: null, changed: false, gates: none(), shops: none(), levels: none(),
    statusEnum: { added: [], removed: [], changed: [] }, names: { ...(oldRec?.names ?? {}), ...(newRec?.names ?? {}) } };
  if (!oldRec || !newRec) return { ...out, unknown: true };
  if (!oldRec.read || !newRec.read) {
    // Stored unread, read now: nothing to diff against, and --accept records
    // it. Each side keeps its own reason: either may be the one printed.
    return { ...out, unknown: true,
      unread: { was: !!oldRec.read, now: !!newRec.read, wasWhy: oldRec.read ? null : oldRec.why ?? null, nowWhy: newRec.read ? null : newRec.why ?? null },
      changed: !!oldRec.read && !newRec.read };
  }
  const map = (a = {}, b = {}) => ({
    added: Object.keys(b).filter((k) => !(k in a)).map((k) => ({ key: k, to: b[k] })),
    removed: Object.keys(a).filter((k) => !(k in b)).map((k) => ({ key: k, from: a[k] })),
    changed: Object.keys(b).filter((k) => k in a && a[k] !== b[k]).map((k) => ({ key: k, from: a[k], to: b[k] })),
  });
  out.gates = map(oldRec.gates, newRec.gates);
  // Both sides' gates whole: a Heroic is judged on two gates of its row and
  // on every dungeon its boss stands in, so the work list needs the rest too.
  out.gatesWas = oldRec.gates ?? {};
  out.gatesNow = newRec.gates ?? {};
  out.shops = map(oldRec.shops, newRec.shops);
  out.levels = map(oldRec.levels, newRec.levels);
  out.statusEnum = diffSchema({ sheets: { e: oldRec.statusEnum ?? {} }, customTypes: {} }, { sheets: { e: newRec.statusEnum ?? {} }, customTypes: {} })
    .sheets.e ?? { added: [], removed: [], changed: [] };
  const moved = (d) => d.added.length + d.removed.length + d.changed.length > 0;
  out.changed = moved(out.gates) || moved(out.shops) || moved(out.levels) || moved(out.statusEnum);
  return out;
}

export function diffFingerprints(oldFp, newFp) {
  const sheets = {};
  for (const name of new Set([...Object.keys(oldFp.sheets ?? {}), ...Object.keys(newFp.sheets ?? {})])) {
    const a = oldFp.sheets?.[name];
    const b = newFp.sheets?.[name] ?? {};
    // A sheet the fingerprint never held is newly tracked, not N added rows:
    // there is nothing to validate, --accept simply starts recording it.
    if (!a) { sheets[name] = { newlyTracked: true, added: Object.keys(b), removed: [], changed: [], cosmeticOnly: [] }; continue; }
    // A fingerprint recorded before blank ids were dropped may hold one; it is
    // not a removed row, it was never a row.
    const added = Object.keys(b).filter((id) => !(id in a));
    const removed = Object.keys(a).filter((id) => id !== '' && !(id in b));
    const changed = Object.keys(b).filter((id) => id in a && a[id] !== b[id]);
    // Changed in nothing a number depends on - its texts or visuals, or the
    // index an enum it stores was renumbered to - when both sides carry the
    // second hash to say so.
    const ca = oldFp.core?.[name], cb = newFp.core?.[name];
    const cosmeticOnly = ca && cb ? changed.filter((id) => id in ca && id in cb && ca[id] === cb[id]) : [];
    // Without the second hash on both sides "changed" cannot be split at
    // all, and the work list must not pretend it was.
    const na = oldFp.numeric?.[name], nb = newFp.numeric?.[name];
    const flagOnly = na && nb ? changed.filter((id) => !cosmeticOnly.includes(id) && id in na && id in nb && na[id] === nb[id]) : [];
    if (added.length || removed.length || changed.length) sheets[name] = { added, removed, changed, cosmeticOnly, flagOnly, coreKnown: !!(ca && cb) };
  }
  const a = oldFp.scripts ?? {};
  const b = newFp.scripts ?? {};
  const scripts = {
    added: Object.keys(b).filter((id) => !(id in a)),
    removed: Object.keys(a).filter((id) => !(id in b)),
    changed: Object.keys(b).filter((id) => id in a && a[id] !== b[id]),
  };
  // Hooks: per script, the names it did not declare before; and globally, the
  // names no script declared before - a new event the game raises. And per
  // REMOVED script, the hooks that went with it: those no longer run.
  if (oldFp.hooks && newFp.hooks) {
    const everOld = new Set(Object.values(oldFp.hooks).flat());
    scripts.hooksAdded = {};
    for (const id of [...scripts.changed, ...scripts.added]) {
      const before = new Set(oldFp.hooks[id] ?? []);
      const fresh = (newFp.hooks[id] ?? []).filter((n) => !before.has(n));
      if (fresh.length) scripts.hooksAdded[id] = fresh;
    }
    scripts.newHookNames = [...new Set(Object.values(scripts.hooksAdded).flat())].filter((n) => !everOld.has(n)).sort();
  } else {
    scripts.hooksUnknown = true;
  }
  if (oldFp.hooks) {
    scripts.hooksRemoved = {};
    for (const id of scripts.removed) if (oldFp.hooks[id]?.length) scripts.hooksRemoved[id] = oldFp.hooks[id];
  }
  // Talents, by class.
  const talents = {};
  if (oldFp.talents && newFp.talents) {
    for (const unit of new Set([...Object.keys(oldFp.talents), ...Object.keys(newFp.talents)])) {
      const ta = oldFp.talents[unit] ?? {}, tb = newFp.talents[unit] ?? {};
      const d = {
        added: Object.keys(tb).filter((s) => !(s in ta)),
        removed: Object.keys(ta).filter((s) => !(s in tb)),
        changed: Object.keys(tb).filter((s) => s in ta && ta[s] !== tb[s]).map((s) => ({ skill: s, from: ta[s], to: tb[s] })),
      };
      if (d.added.length || d.removed.length || d.changed.length) talents[unit] = d;
    }
  }
  // Sheets nobody reads, changed anyway - and, from the same two lists, the
  // top-level sheets that arrived or left (a sheet the bench reads is in
  // `sheets` above; every other one is in `others` on both sides, so a sheet
  // on one side only is new or gone, whatever the schema record holds).
  const others = oldFp.others && newFp.others
    ? Object.keys(newFp.others).filter((s) => s in oldFp.others && oldFp.others[s] !== newFp.others[s])
    : null;
  const known = (fp) => new Set([...Object.keys(fp.others ?? {}), ...Object.keys(fp.sheets ?? {})]);
  const othersAdded = oldFp.others && newFp.others ? Object.keys(newFp.others).filter((s) => !known(oldFp).has(s)) : [];
  const othersRemoved = oldFp.others && newFp.others ? Object.keys(oldFp.others).filter((s) => !known(newFp).has(s)) : [];
  // The data loader's column types (columnTypesOf), when both sides read them.
  const ct = oldFp.columnTypes && newFp.columnTypes
    ? { unknown: false, now: newFp.columnTypes, added: newFp.columnTypes.filter((x) => !oldFp.columnTypes.includes(x)), removed: oldFp.columnTypes.filter((x) => !newFp.columnTypes.includes(x)) }
    : { unknown: true, now: newFp.columnTypes ?? null, added: [], removed: [] };
  // The level files can move with data.cdb and hlboot.dat both untouched, so
  // "the same build" needs them too when both sides recorded them.
  const prefabs = diffPrefabs(oldFp.prefabs ?? null, newFp.prefabs ?? null);
  if (oldFp.prefabsSince) prefabs.since = oldFp.prefabsSince;
  return {
    same: oldFp.cdbSha === newFp.cdbSha && oldFp.bootSha === newFp.bootSha && !prefabs.changed,
    cdbChanged: oldFp.cdbSha !== newFp.cdbSha,
    bootChanged: oldFp.bootSha !== newFp.bootSha,
    prefabsChanged: prefabs.changed,
    prefabs,
    sheets,
    scripts,
    talents,
    // An empty `talents` from a fingerprint that never held them is not "no
    // talent moved". The report has to be able to tell.
    talentsUnknown: !(oldFp.talents && newFp.talents),
    othersChanged: others ?? [],
    othersUnknown: others === null,
    othersAdded,
    othersRemoved,
    columnTypes: ct,
    schema: diffSchema(oldFp.schema ?? null, newFp.schema ?? { sheets: {}, customTypes: {} }),
    code: diffCode(oldFp.code ?? null, newFp.code ?? null),
    // The level cap on each side, where the fingerprint recorded one.
    levelCap: { was: oldFp.levelCap ?? null, now: newFp.levelCap ?? null },
  };
}

// Source files as one list, for the questions the work list asks of them: is
// this removed id named anywhere, is this new enum case or hook quoted.
function sourceText(roots, opts) {
  const files = citationFiles(roots, opts);
  if (!files.length) return null;
  return files.map((f) => ({ file: f.label, text: readFileSync(f.path, 'utf8'), prose: f.prose }));
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `file:line` for the first places an id is named, or null. Comments count: a
// comment citing a row is a claim about it. An id is matched as a whole word -
// a short id must not hit a longer one that merely ends with it - and an id
// that is nothing but one plain word (no underscore, digit or inner capital)
// counts in CODE only where it is quoted, backticked or read as a property:
// as a bare word it is English, and "second wind" in a comment is not a
// citation of an affinity row. In the living documents every whole word still
// counts - prose is where a row is named bare. (No row id as an example here:
// this file is scanned too.)
function citedAt(files, literal, cap = 3) {
  if (!files || !literal || !String(literal).trim()) return null;
  const lit = escapeRe(literal);
  const word = new RegExp(`(^|[^A-Za-z0-9_])${lit}(?![A-Za-z0-9_])`);
  const strict = new RegExp(`['"\`]${lit}['"\`]|\\.${lit}(?![A-Za-z0-9_])`);
  const plain = /^[A-Za-z][a-z]*$/.test(String(literal));
  const hits = [];
  for (const { file, text, prose } of files) {
    const re = plain && !prose ? strict : word;
    if (!re.test(text)) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && hits.length < cap; i++) {
      if (re.test(lines[i])) hits.push(`${file}:${i + 1}`);
    }
    if (hits.length >= cap) break;
  }
  return hits.length ? hits : null;
}

// The source with its comments removed: what the readers EXECUTE, which is
// the only text that can name an enum case or a hook they decode.
function codeOnly(src) {
  return (src ?? []).map(({ text }) => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\`])\/\/.*$/gm, '$1')).join('\n');
}

// The string, template and regular-expression literals of JavaScript source:
// where the readers name what they look for in a script's TEXT. A regex is
// told from a division by what stands before the slash. Read from the source
// as written, its comments skipped here - in step with the literals, so a
// `//` inside a regex or a string is neither a comment nor the end of one
// (codeOnly's line rule cut damage.mjs's comment-stripping regex at its
// `\//`, the regex then ran on into the next line, and the evalCost reader's
// own pattern there was read as code). A quoted string or a regex ends at the
// end of its line: neither can hold a raw newline.
export function literalsOf(text) {
  const out = [];
  const s = String(text ?? '');
  let last = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    // A comment is prose, and `//` or `/*` never opens a regex.
    if (c === '/' && s[i + 1] === '/') { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      // (A backslash before the newline continues the line.)
      while (j < s.length && s[j] !== c && s[j] !== '\n') j += s[j] === '\\' ? 2 : 1;
      out.push(s.slice(i + 1, j)); i = j + 1; last = c; continue;
    }
    // A template's text, without what its ${...} computes: that part is code.
    if (c === '`') {
      let j = i + 1, text = '';
      while (j < s.length && s[j] !== '`') {
        if (s[j] === '\\') { text += s.slice(j, j + 2); j += 2; continue; }
        if (s[j] === '$' && s[j + 1] === '{') {
          let depth = 1;
          j += 2;
          while (j < s.length && depth) { if (s[j] === '{') depth++; else if (s[j] === '}') depth--; j++; }
          text += ' ';
          continue;
        }
        text += s[j++];
      }
      out.push(text); i = j + 1; last = c; continue;
    }
    if (c === '/' && (last === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || /\b(return|typeof|case)$/.test(s.slice(Math.max(0, i - 8), i).trimEnd()))) {
      let j = i + 1, inClass = false;
      while (j < s.length && s[j] !== '\n' && (s[j] !== '/' || inClass)) {
        if (s[j] === '\\' && s[j + 1] !== '\n') j++;
        else if (s[j] === '[') inClass = true;
        else if (s[j] === ']') inClass = false;
        j++;
      }
      out.push(s.slice(i + 1, j)); i = j + 1; last = '/'; continue;
    }
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return out;
}

// Rows whose id reads like a developer's scratch entry. They ship in data.cdb
// like everything else and, unflagged, become candidates the optimiser offers.
export const DEV_ROW = /^test$|(^|_)test(r|_delete)?$|_Test$|^TODO_|^infusion_test/i;

// The names a list's entries go by, when every entry on both sides has one:
// the first of these columns an entry holds, as `column=value`. Where a name
// repeats on either side, the entries that share it go by one more column -
// the first that tells them apart on both sides, a yes/no column first (a
// mode, as `heroic` is: the game keeps a unit's stat line for a mode when its
// `heroic` is unset or that mode's, then keys it by attribute - damage.mjs
// mergedStats), then a word, each in name order - written
// `column=value,column=value` (`none` where it is unset). Never a number: a
// number is what a patch moves (a loot line's level band, an affix's value),
// and pairing on it reads a moved value as a line out and a line in. Null
// when an entry has no name, or nothing tells repeated ones apart - the list
// is then walked by position.
const IDENTITY_COLS = ['id', 'ref', 'skill', 'item', 'lootTable', 'attribute'];
function identities(xs, ys) {
  if (!xs.length && !ys.length) return null;
  const idOf = (e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
    const k = IDENTITY_COLS.find((c) => typeof e[c] === 'string' || typeof e[c] === 'number');
    return k ? `${k}=${e[k]}` : null;
  };
  const ix = xs.map(idOf), iy = ys.map(idOf);
  if ([...ix, ...iy].some((k) => k == null)) return null;
  const repeated = (ks) => ks.filter((k, i) => ks.indexOf(k) !== i);
  const dup = new Set([...repeated(ix), ...repeated(iy)]);
  if (!dup.size) return { ix, iy };
  const shared = [...xs.filter((_, i) => dup.has(ix[i])), ...ys.filter((_, i) => dup.has(iy[i]))];
  const kinds = (c) => new Set(shared.map((e) => e[c]).filter((v) => v != null).map((v) => typeof v));
  const rank = (c) => (kinds(c).has('boolean') ? 0 : 1);
  const cols = [...new Set(shared.flatMap((e) => Object.keys(e)))]
    .filter((c) => !IDENTITY_COLS.includes(c) && kinds(c).size === 1 && (kinds(c).has('boolean') || kinds(c).has('string')))
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  for (const c of cols) {
    const by = (ks, es) => ks.map((k, i) => (dup.has(k) ? `${k},${c}=${es[i][c] ?? 'none'}` : k));
    const jx = by(ix, xs), jy = by(iy, ys);
    if (!repeated(jx).length && !repeated(jy).length) return { ix: jx, iy: jy };
  }
  return null;
}

// What changed INSIDE a row, as JSON paths with the old and the new value -
// the difference between "rarity Epic changed" and "props.iLevelBonus 30 ->
// 50". Both rows go through the same decode the second hash uses, so a flags
// column reads as the names gained and lost and a renumbered enum reads as
// nothing. Only possible with the old ROW in hand: the fingerprint keeps
// hashes, so this needs --against or the copy --accept leaves on this machine.
export function rowPaths(oldRow, newRow, { cap = 6 } = {}) {
  const out = [];
  let more = 0;
  const brief = (v) => {
    if (v === undefined) return undefined;
    // One line: a unit's script is a value too, and its newlines broke the
    // report's one-item-per-line listing.
    const s = (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ');
    return s.length > 60 ? `${s.slice(0, 57)}...` : s;
  };
  const isObj = (v) => v !== null && typeof v === 'object';
  const names = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  // An absent list and an empty one are the same row (see HASH_VERSION).
  const none = (v) => v === undefined || (Array.isArray(v) && v.length === 0);
  const walk = (x, y, path) => {
    if (JSON.stringify(x) === JSON.stringify(y) || (none(x) && none(y))) return;
    if (names(x) && names(y)) {
      const gained = y.filter((n) => !x.includes(n)), lost = x.filter((n) => !y.includes(n));
      if (gained.length || lost.length) { push({ path, gained, lost }); return; }
    }
    // A list whose entries each name what they are - a loot line its item or
    // table, a stat line its attribute - is paired by that name, not by
    // position: a table that dropped its first line read as every line after
    // it changing into the next one.
    const keyed = Array.isArray(x) && Array.isArray(y) ? identities(x, y) : null;
    if (keyed) {
      const { ix, iy } = keyed;
      for (let i = 0; i < x.length; i++) {
        const j = iy.indexOf(ix[i]);
        walk(x[i], j < 0 ? undefined : y[j], `${path}[${ix[i]}]`);
      }
      for (let j = 0; j < y.length; j++) if (!ix.includes(iy[j])) walk(undefined, y[j], `${path}[${iy[j]}]`);
      // The same entries in another order are a change too: a list's order
      // can be what the game reads.
      const kept = ix.filter((k) => iy.includes(k)), keptNew = iy.filter((k) => ix.includes(k));
      if (kept.some((k, i) => keptNew[i] !== k)) push({ path: `${path} (order)`, from: brief(kept.join(' ')), to: brief(keptNew.join(' ')) });
      return;
    }
    if (isObj(x) && isObj(y) && Array.isArray(x) === Array.isArray(y)) {
      const keys = Array.isArray(x)
        ? [...Array(Math.max(x.length, y.length)).keys()]
        : [...new Set([...Object.keys(x), ...Object.keys(y)])];
      for (const k of keys) walk(x[k], y[k], Array.isArray(x) ? `${path}[${k}]` : (path ? `${path}.${k}` : String(k)));
      return;
    }
    push({ path, from: brief(x), to: brief(y) });
  };
  const push = (p) => { if (out.length < cap) out.push(p); else more++; };
  walk(oldRow, newRow, '');
  if (more) out.push({ more });
  return out;
}

// What changed in a skill's script: whether it arrived, left or was edited,
// the hooks it gained and lost, and the lines that are in one text and not in
// the other (trimmed, counted, in the order they stand - not an alignment,
// just what a reader needs to find the edit). Null when the text is the same.
export function scriptDiff(oldScript, newScript) {
  const a = typeof oldScript === 'string' ? oldScript : '', b = typeof newScript === 'string' ? newScript : '';
  if (a === b) return null;
  const linesOf = (s) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const la = linesOf(a), lb = linesOf(b);
  const only = (xs, ys) => {
    const left = new Map();
    for (const y of ys) left.set(y, (left.get(y) ?? 0) + 1);
    return xs.filter((x) => { const n = left.get(x) ?? 0; if (n) left.set(x, n - 1); return !n; });
  };
  const ha = hooksOf(a), hb = hooksOf(b);
  const removed = only(la, lb), added = only(lb, la);
  return {
    state: !a.trim() ? 'ADDED' : !b.trim() ? 'REMOVED' : 'CHANGED',
    hooks: hb, hooksGained: hb.filter((x) => !ha.includes(x)), hooksLost: ha.filter((x) => !hb.includes(x)),
    removed, added,
    // The hash is of the text as it stands, so it moves on an indent too.
    layoutOnly: !removed.length && !added.length,
  };
}

// A script as the game's script engine reads it: its tokens, with comments
// and the space between tokens left out (a string keeps its spaces). Two
// texts with the same tokens are one program - their hashes differ, and the
// preview build had nine such scripts: an indent, a comment, a blank line.
export function scriptTokens(text) {
  const s = String(text ?? ''), out = [];
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += s[j] === '\\' ? 2 : 1;
      out.push(s.slice(i, j + 1)); i = j + 1; continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z0-9_$]/.test(c)) { let j = i; while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++; out.push(s.slice(i, j)); i = j; continue; }
    out.push(c); i++;
  }
  return out;
}

// One row, old against new, every path - what `bench update --row` prints.
// Null when either side has no such row. The paths come from the decode the
// second hash uses, and that hash leaves a skill's script out (it has a hash
// and a work item of its own) - so for a skill the script is compared here as
// well, as one more entry: a row printed in full that left it out said
// "nothing changed" of the 47 skill rows the October 2026 patch changed in
// their script alone (counted against a July copy of the data). Any other
// row's script (a unit's) is in the decode as a value, and is compared the
// same way instead: line by line, not as one line cut short.
export function rowDiff(oldCdb, cdb, sheet, id) {
  let o, n;
  try { o = oldCdb.byId(sheet).get(id); n = cdb.byId(sheet).get(id); } catch { return null; }
  if (!o || !n) return null;
  const scripted = sheet === 'skill' || typeof o.script === 'string' || typeof n.script === 'string';
  const paths = rowPaths(coreOf(oldCdb, sheet, o), coreOf(cdb, sheet, n), { cap: Infinity }).filter((p) => sheet === 'skill' || !scripted || p.path !== 'script');
  const script = scripted ? scriptDiff(o.script, n.script) : null;
  if (script) paths.push({ path: 'script', script });
  return paths;
}

// One row as it stands on one side, for a row the other side does not have
// (`bench update --row` of an added or a removed row): every path with its
// value, by the decode the second hash uses - texts and visuals out, enums by
// name, a list of named entries by those names - and the row's script in full
// after it, a unit's as a skill's: as a value it broke the one-path-per-line
// listing at its first newline and was cut mid-statement. A value is one
// line. Null when the side has no such row.
export function rowListing(cdb, sheet, id) {
  let r;
  try { r = cdb.byId(sheet).get(id); } catch { return null; }
  if (!r) return null;
  const lines = [];
  const value = (v) => { const s = (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' '); return s.length > 160 ? `${s.slice(0, 157)}...` : s; };
  const flat = (v, path) => {
    // The script is listed whole, below.
    if (path === 'script' && typeof v === 'string') return;
    if (Array.isArray(v)) {
      if (!v.length) return;
      if (v.every((x) => typeof x === 'string')) { lines.push(`${path} ${v.join(' ')}`); return; }
      const keyed = identities(v, v);
      v.forEach((x, i) => flat(x, `${path}[${keyed ? keyed.ix[i] : i}]`));
      return;
    }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) flat(v[k], path ? `${path}.${k}` : k);
      return;
    }
    lines.push(`${path} ${value(v)}`);
  };
  flat(coreOf(cdb, sheet, r), '');
  if (typeof r.script === 'string' && r.script.trim()) {
    const text = r.script.split(/\r?\n/).filter((l) => l.trim());
    lines.push(`script, ${text.length} line${text.length === 1 ? '' : 's'}${hooksOf(r.script).length ? `, hooks ${hooksOf(r.script).join(' ')}` : ''}:`);
    for (const l of text) lines.push(`  ${l}`);
  }
  return lines;
}

const describeScript = (s) => `script ${s.state}`
  + (s.hooksGained.length ? `, hooks +${s.hooksGained.join(' +')}` : '') + (s.hooksLost.length ? `${s.hooksGained.length ? '' : ', hooks'} -${s.hooksLost.join(' -')}` : '')
  + (s.state !== 'CHANGED' ? '' : s.layoutOnly ? ' in its layout only (the same lines, another indent or order)'
    : `: ${s.removed.length} line${s.removed.length === 1 ? '' : 's'} out, ${s.added.length} in`);

// What `bench update --row` prints for one row: a line per path, the script's
// own lines under its entry, and "nothing changed" only when nothing did -
// said of the row, and of the script by name when the row is a skill.
export function rowLines(sheet, paths) {
  const lines = [];
  for (const p of paths ?? []) {
    lines.push(describePaths([p]));
    if (!p.script) continue;
    for (const l of p.script.removed) lines.push(`  - ${l}`);
    for (const l of p.script.added) lines.push(`  + ${l}`);
  }
  if (!lines.length) lines.push(sheet === 'skill' ? 'nothing a number depends on changed, and the script is the same text' : 'nothing a number depends on changed');
  return lines;
}

export function describePaths(paths) {
  return (paths ?? []).map((p) => {
    if (p.more) return `+${p.more} more`;
    if (p.script) return describeScript(p.script);
    if (p.gained || p.lost) return `${p.path}${p.gained.length ? ` +${p.gained.join(' +')}` : ''}${p.lost.length ? ` -${p.lost.join(' -')}` : ''}`;
    if (p.from === undefined) return `${p.path} ADDED ${p.to}`;
    if (p.to === undefined) return `${p.path} REMOVED (was ${p.from})`;
    return `${p.path} ${p.from} -> ${p.to}`;
  }).join('; ');
}

// Who can reach a skill row, read off the data instead of guessed from an id.
//
// The schema says exactly where a skill can be named: the columns typed as a
// reference to the skill sheet. Three kinds of row carry them, and they are
// three different answers to "where do I stand to validate this":
//
//   KIT    a class (a unit with talent trees, and what it inherits), an item,
//          an item type - including the `<itemType>_Upgrade` perk, which no
//          column names: Weapon.getWeaponUpgradeSkill composes the id from the
//          item type and looks it up (the same rule src/catalog.mjs reads).
//          Something a player can own, so a dummy session exists.
//   OTHER  any other sheet with such a column - a faction's reputation
//          rewards, a profession's upgrades, a world element. Named, real,
//          and not a kit: the host is said, nothing is promised about it.
//   FOE    a unit without talent trees. The model prices what a player does
//          TO a target, never what the target casts.
//
// From each root the closure follows what a skill row names: other skills
// (any string that is a skill id, and any identifier in its script), and the
// units it summons - whose own skills then belong to whoever summoned them, so
// a player's pet attack is the player's and not "a foe skill". Last, and only
// for rows nothing else reaches, the references a skill's TOOLTIP holds
// (`texts.refs`, three columns typed as skill references): a tooltip that
// prints a row's numbers does not apply that row, but it does say whose it
// is - Warrior_BurstOfAnger has no script and no step naming its status, and
// its tooltip refers to Warrior_BurstOfAnger_Status. The chain says so
// ("> its tooltip"). KIT wins over OTHER wins over FOE. A row none of them
// reaches is none of them and is reported as that - with the skill rows that
// do name it, when some do: "named by no data row" was said of rows another
// (unreached) skill row names in a step.
function skillReach(cdb) {
  let skills, units;
  try { skills = cdb.byId('skill'); units = cdb.byId('unit'); } catch { return null; }
  const TOKEN = /[A-Za-z_][A-Za-z0-9_]*/g;
  const tipCols = (cdb.sheets?.get?.('skill@texts@refs')?.columns ?? [])
    .filter((c) => String(c.typeStr) === '6:skill').map((c) => c.name);
  // Every skill id a row mentions outside its texts; the units it summons, by
  // the target reader's own rule (summonsOf: a step's summon.unit, a unit a
  // summon call of its script is handed - the preview build's Spark Golem
  // is summoned from a script alone) - a script that names `Unit.X` to test
  // a target's kind summons nothing, and a skill's `specialHit.unit` is a
  // bonus against that unit, not one it brings; any other row that names a
  // unit (an item that hands out a pet) is taken at its word; and (`tips`)
  // the skills its tooltip refers to.
  //
  // A STATUS TYPE IS NOT A SKILL OF THE SAME NAME. Six ids are both on the
  // preview build (Stun, Powerless, Slow, Root, Silence, Bleed), and a row
  // names the status type by them: a column the schema types as a reference
  // to the statusType sheet (a status's `types`, an affix's target), and in a
  // script `StatusType.X` or the argument of a status-type test -
  // `dmg.isStatusType(Bleed)`, which damage.mjs reads as the status type. Read
  // as the skill, Bloodletting's guard and every Bleed-typed status placed the
  // Bleed row - damage scaled first on the hit target's MaxHealth - on a
  // player's kit.
  const statusTypeCols = new Set();
  for (const [name, s] of cdb.sheets ?? []) for (const c of s.columns ?? []) if (String(c.typeStr) === '6:statusType') statusTypeCols.add(`${name}.${c.name}`);
  const statusTypeToken = (text, at) => /StatusType\.\s*$/.test(text.slice(Math.max(0, at - 12), at)) || /StatusType\w*\s*\(\s*$/.test(text.slice(Math.max(0, at - 40), at));
  const refsCache = new Map();
  const refsOf = (row, sheet = null) => {
    if (refsCache.has(row)) return refsCache.get(row);
    const sk = new Set(), un = new Set(), tips = new Set();
    const isSkill = !!row?.id && skills.get(row.id) === row;
    // `at`: the schema's sheet for the object that holds key `k` (null where
    // the schema has none).
    const walk = (v, k, at) => {
      if (typeof v === 'string') {
        if (k === 'script') {
          for (const m of v.matchAll(TOKEN)) if (skills.has(m[0]) && !statusTypeToken(v, m.index)) sk.add(m[0]);
          return;
        }
        if (skills.has(v) && !(at && statusTypeCols.has(`${at}.${k}`))) sk.add(v);
        if (k === 'unit' && !isSkill && units.has(v)) un.add(v);
        return;
      }
      if (Array.isArray(v)) { for (const x of v) walk(x, k, at); return; }
      if (v && typeof v === 'object') {
        const sub = !k ? at : at && cdb.sheets?.has?.(`${at}@${k}`) ? `${at}@${k}` : null;
        for (const kk of Object.keys(v)) { if (kk !== 'texts') walk(v[kk], kk, sub); }
      }
    };
    walk(row, '', sheet ?? (isSkill ? 'skill' : row?.id && units.get(row.id) === row ? 'unit' : null));
    for (const u of summonsOf(row)) if (units.has(u)) un.add(u);
    for (const c of tipCols) { const t = row?.texts?.refs?.[c]; if (typeof t === 'string' && skills.has(t)) tips.add(t); }
    const out = { sk, un, tips };
    refsCache.set(row, out);
    return out;
  };
  const parentsOf = (u) => (Array.isArray(u?.inherit) ? u.inherit : u?.inherit ? [u.inherit] : [])
    .map((p) => (typeof p === 'string' ? p : p?.ref)).filter((p) => typeof p === 'string');
  const isClass = (u) => (u?.talentTrees ?? []).length > 0;
  // `unitsOut`, when given, collects every unit the closure reaches through a
  // skill: unit id -> the skill that names it.
  const closure = (roots, unitsOut = null) => {
    // skill id -> { root: 'item X', via: parent skill | null }
    const seen = new Map();
    const queue = [];
    const visit = (id, root, via) => { if (!seen.has(id) && skills.has(id)) { seen.set(id, { root, via }); queue.push(id); } };
    const unitsSeen = new Set();
    for (const { ids, root } of roots) for (const id of ids) visit(id, root, null);
    const drain = (tooltips) => {
      while (queue.length) {
        const id = queue.shift();
        const { sk, un, tips } = refsOf(skills.get(id));
        for (const s of sk) if (s !== id) visit(s, seen.get(id).root, id);
        for (const u of un) {
          if (unitsSeen.has(u)) continue;
          unitsSeen.add(u);
          unitsOut?.set(u, id);
          // What a summoned unit casts belongs to the summoner.
          for (const s of refsOf(units.get(u)).sk) visit(s, seen.get(id).root, `${id} > unit ${u}`);
        }
        if (tooltips) for (const s of tips) if (s !== id) visit(s, seen.get(id).root, `${id} > its tooltip`);
      }
    };
    // Everything a step, a prop or a script reaches first; a tooltip only
    // places what is left, so no row is "reached through a tooltip" that a
    // real reference reaches too.
    drain(false);
    for (const id of [...seen.keys()]) {
      for (const s of refsOf(skills.get(id)).tips) if (s !== id) visit(s, seen.get(id).root, `${id} > its tooltip`);
    }
    drain(true);
    return seen;
  };

  const kitRoots = [], otherRoots = [], foeRoots = [];
  const classChain = new Set();
  for (const u of units.values()) {
    if (!isClass(u)) continue;
    const stack = [u.id];
    while (stack.length) {
      const id = stack.pop();
      if (classChain.has(id) || !units.has(id)) continue;
      classChain.add(id);
      const row = units.get(id);
      const inTree = new Set((row.talentTrees ?? []).flatMap((t) => [t.root, ...(t.talents ?? []).map((x) => x.skill)]).filter(Boolean));
      const ids = [...refsOf(row).sk];
      kitRoots.push({ ids: ids.filter((s) => inTree.has(s)), root: `${id} talent tree` });
      kitRoots.push({ ids: ids.filter((s) => !inTree.has(s)), root: id === u.id ? `class ${id}` : `unit ${id}, inherited by class ${u.id}` });
      stack.push(...parentsOf(row));
    }
  }
  const skillRef = (sheet) => [...(cdb.sheets ?? [])].some(([name, s]) => (
    name.split('@')[0] === sheet && (s.columns ?? []).some((c) => String(c.typeStr) === '6:skill')));
  // A unit a kit row names itself - an item that hands out a pet - is the
  // kit's summon as much as one a kit skill summons.
  const kitUnitsDirect = new Map();
  for (const [name, s] of cdb.sheets ?? []) {
    if (name.includes('@') || name === 'skill' || name === 'unit' || !skillRef(name)) continue;
    const into = name === 'item' || name === 'itemType' ? kitRoots : otherRoots;
    for (const row of s.lines ?? []) {
      const { sk, un } = refsOf(row, name);
      const root = `${name} ${row.id ?? '?'}`;
      if (sk.size) into.push({ ids: [...sk], root });
      for (const u of un) {
        if (!units.has(u)) continue;
        into.push({ ids: [...refsOf(units.get(u)).sk], root: `${root} > unit ${u}` });
        if (into === kitRoots && !kitUnitsDirect.has(u)) kitUnitsDirect.set(u, root);
      }
    }
  }
  try {
    for (const t of cdb.lines('itemType')) {
      if (skills.has(`${t.id}_Upgrade`)) kitRoots.push({ ids: [`${t.id}_Upgrade`], root: `the upgrade perk of ${t.id} weapons` });
    }
  } catch { /* no itemType sheet: nothing composes an upgrade id */ }
  for (const u of units.values()) {
    if (classChain.has(u.id)) continue;
    const name = u.texts?.name ? ` ("${u.texts.name}")` : '';
    foeRoots.push({ ids: [...refsOf(u).sk], root: `unit ${u.id}${name}` });
  }
  const kitUnits = new Map();
  const kit = closure(kitRoots, kitUnits), other = closure(otherRoots), foe = closure(foeRoots);
  const chain = (seen, id) => {
    const { root, via } = seen.get(id);
    const hops = [];
    for (let v = via, n = 0; v && n < 4; n++) {
      hops.unshift(v);
      const head = v.split(' > ')[0];
      v = seen.get(head)?.via ?? null;
    }
    return [root, ...hops].join(' > ');
  };
  // Who names a row that no root reaches. Every unit and every sheet with a
  // column typed as a skill reference is a root, so what is left can only be
  // named - in a step, a prop, a script or a tooltip - by another skill row,
  // one that is unreached itself or it would have carried this one along.
  // Built on first use.
  let namers = null;
  const namedBy = (id) => {
    if (!namers) {
      namers = new Map();
      for (const row of skills.values()) {
        const { sk, tips } = refsOf(row);
        for (const s of new Set([...sk, ...tips])) if (s !== row.id) (namers.get(s) ?? namers.set(s, []).get(s)).push(row.id);
      }
    }
    return namers.get(id) ?? [];
  };
  return {
    isClass: (id) => isClass(units.get(id)),
    // A class, or a unit a class inherits from (BaseHero): the player's own
    // rows - base stats every character is built on (model.mjs baseStats
    // walks this chain).
    onClassChain: (id) => classChain.has(id),
    // A unit something a player owns summons: the chain to it, or null.
    kitSummon(id) {
      if (classChain.has(id)) return null;
      const by = kitUnits.get(id);
      if (by && kit.has(by)) return `${chain(kit, by)} > ${by} > unit ${id}`;
      return kitUnitsDirect.has(id) ? `${kitUnitsDirect.get(id)} > unit ${id}` : null;
    },
    // Every unit a unit inherits from, nearest first.
    ancestors(id) {
      const out = [], stack = parentsOf(units.get(id)).reverse();
      while (stack.length) {
        const cur = stack.pop();
        if (out.includes(cur) || cur === id || !units.has(cur)) continue;
        out.push(cur);
        stack.push(...parentsOf(units.get(cur)).reverse());
      }
      return out;
    },
    // { side: 'kit' | 'other' | 'foe' | 'none', host } - and for 'none', the
    // skill rows that name it (`namedBy`), which may be none either.
    place(id) {
      if (kit.has(id)) return { side: 'kit', host: chain(kit, id) };
      if (other.has(id)) return { side: 'other', host: chain(other, id) };
      if (foe.has(id)) return { side: 'foe', host: chain(foe, id) };
      return { side: 'none', host: null, namedBy: namedBy(id) };
    },
    // No skill anywhere on its inherit chain, no stats of its own, no talent
    // tree: a merchant, a trainer, a critter - an NPC, not a combatant.
    isNpc(id) {
      const seen = new Set(), stack = [id];
      while (stack.length) {
        const cur = stack.pop();
        if (seen.has(cur) || !units.has(cur)) continue;
        seen.add(cur);
        const row = units.get(cur);
        if ((row.skills ?? []).length || isClass(row)) return false;
        stack.push(...parentsOf(row));
      }
      return units.has(id) && !(units.get(id).stats ?? []).length;
    },
  };
}

// What an item row IS, for the question "how would anyone validate this":
// worn for stats (its type chain reaches a slot the catalog scores, or it is
// an augment), a pointer to a skill, a consumable carrying stats, or none of
// those.
function itemKinds(cdb) {
  let types, displayCategories;
  try {
    types = cdb.byId('itemType');
    displayCategories = cdb.enumValues('itemType@slot', 'displayCategory');
  } catch { return null; }
  const chainOf = (typeId) => {
    const c = [];
    for (let cur = types.get(typeId), n = 0; cur && n < 32; cur = cur.inherit ? types.get(cur.inherit) : null, n++) c.push(cur.id);
    return c;
  };
  const combatSlots = new Set();
  for (const t of types.values()) {
    if (t.slot?.isSlot && COMBAT_CATEGORIES.has(displayCategories[t.slot.displayCategory ?? -1] ?? null)) combatSlots.add(t.id);
  }
  const wearable = new Set(), augment = new Set();
  for (const t of types.values()) {
    if ((t.slot?.equippableOn ?? []).some((e) => combatSlots.has(e.ref))) wearable.add(t.id);
    if ((t.props?.augmentTargets ?? []).length) augment.add(t.id);
  }
  return (item) => {
    const chain = chainOf(item?.type);
    if (chain.some((t) => wearable.has(t)) || chain.some((t) => augment.has(t))) return { kind: 'gear' };
    if (item?.props?.ref?.skill) return { kind: 'pointer', skill: item.props.ref.skill };
    const stats = (item?.affixes ?? []).map((a) => a?.target?.attribute).filter(Boolean);
    const statuses = (item?.props?.effects ?? []).flatMap((e) => (e.status ?? []).map((s) => s.ref)).filter(Boolean);
    if (stats.length || statuses.length) return { kind: 'consumable', stats, statuses };
    return { kind: 'other', type: item?.type ?? null };
  };
}

// WHAT THE MODEL READS OFF A PRICED TARGET, by the bench's own target reader
// (damage.mjs buildCombat: armourIntent, foe, normalLevelSpan) - not by a
// list of the columns it is thought to read, which left out a target's
// Resilience, its type and the census an archetype's immunity is read from.
// Per mode, the Normal rows and the Heroic rows: each school's reduction
// intent (S), its levelMultiplier and flat value, the Resilience term,
// isCCImmune and whether a stun is refused; and the level Normal stands it
// at. Left out on purpose: the sentences that say why, the census counts
// (every new heir moves them) and the pools, priced at a striker's level (a
// new level cap moves them, and has an item of its own). `census` says the
// immunity was read off the heirs, for the wording only.
const READING_MODES = [['normal', false], ['heroic', true]];
function readingOf(combat, id) {
  const out = { census: false };
  for (const [mode, heroic] of READING_MODES) {
    const i = combat.armourIntent(id, heroic);
    const r = {
      physS: i.physS, magS: i.magS, physLevelMultiplier: i.physLevelMultiplier ?? null, magLevelMultiplier: i.magLevelMultiplier ?? null,
      physFlat: i.physFlat ?? 0, magFlat: i.magFlat ?? 0,
    };
    try {
      const f = combat.foe(heroic ? `${id}@heroic` : id, 1);
      r.resilience = f.resilience;
      r.ccImmune = f.ccImmune;
      r.stunImmune = f.stunImmune;
      // Whether the immunity is a census of the heirs: the reader's field
      // when it gives one (`censusOf`), else its sentence - and moves()
      // reads the rows' own census besides, so a sentence reworded names no
      // fewer heirs.
      if (f.censusOf != null ? !!f.censusOf : /^assumed from its heirs/.test(f.ccImmuneWhy ?? '')) out.census = true;
    } catch (e) {
      // Refused by the reader: why, in a word - its field when it gives one
      // (`refused`), else read off its sentence (which lists every shortcut
      // and moves with them).
      const m = String(e?.message ?? e);
      r.refused = typeof e?.refused === 'string' ? e.refused
        : /^unknown target/.test(m) ? 'no armour intent' : /flat armour value/.test(m) ? 'a flat armour value' : /has no \w+ case/.test(m) ? 'no such difficulty' : 'refused';
    }
    out[mode] = r;
  }
  out.levelSpan = combat.normalLevelSpan(id);
  return out;
}
// The delta field a unit joining the reader's heroic bosses moves on
// (moves(), below): no field of a reading.
const HEROIC_JOINED = 'heroicBoss';
const READING_LABEL = {
  physS: 'Armor reduction', magS: 'MagicArmor reduction', physLevelMultiplier: 'Armor levelMultiplier',
  magLevelMultiplier: 'MagicArmor levelMultiplier', physFlat: 'flat Armor', magFlat: 'flat MagicArmor',
  resilience: 'Resilience', ccImmune: 'crowd-control immune', stunImmune: 'refuses a stun', refused: 'refused by the reader',
};
// What moved between two readings, each field once (a field that moved alike
// in both modes is said once): [{ field, mode, from, to, text }].
function readingDelta(a, b) {
  const out = [];
  const fmt = (k, v) => (v == null ? 'none' : /S$/.test(k) ? `${Math.round((v / (1 + v)) * 1000) / 10}%` : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const per = new Map();
  for (const [mode] of READING_MODES) {
    for (const k of new Set([...Object.keys(a?.[mode] ?? {}), ...Object.keys(b?.[mode] ?? {})])) {
      const x = a?.[mode]?.[k] ?? null, y = b?.[mode]?.[k] ?? null;
      if (JSON.stringify(x) === JSON.stringify(y)) continue;
      (per.get(k) ?? per.set(k, {}).get(k))[mode] = [x, y];
    }
  }
  for (const [k, m] of per) {
    const alike = m.normal && m.heroic && JSON.stringify(m.normal) === JSON.stringify(m.heroic);
    for (const [mode, [x, y]] of Object.entries(m)) {
      if (alike && mode === 'heroic') continue;
      out.push({ field: k, mode: alike ? null : mode, from: x, to: y,
        text: `${READING_LABEL[k] ?? k}${alike ? '' : mode === 'heroic' ? ' (Heroic rows)' : ' (Normal rows)'} ${fmt(k, x)} -> ${fmt(k, y)}` });
    }
  }
  if (JSON.stringify(a?.levelSpan ?? null) !== JSON.stringify(b?.levelSpan ?? null)) {
    const span = (s) => (s == null ? 'the striker\'s level' : s.lo === s.hi ? `level ${s.lo}` : `level ${s.lo}-${s.hi}`);
    out.push({ field: 'levelSpan', mode: null, from: a?.levelSpan ?? null, to: b?.levelSpan ?? null, text: `the level Normal stands it at, ${span(a?.levelSpan)} -> ${span(b?.levelSpan)}` });
  }
  return out;
}

// WHAT THE READER ABOVE TAKES OFF A UNIT'S ROW: the stat lines readingOf
// compares (each school's armour intent - Armor, MagicArmor - and
// Resilience), the flags its immunity is read from (damage.mjs
// CC_IMMUNE_FLAGS, noStunMask, invulnerableMask; rowCensus reads the same
// five), and its type, level and heroic table. A path of these that moved
// while no priced target's reading did, and no unit joined the reader's
// heroic bosses, is one the reader read on both sides - the heroic table's
// effect is that membership, which moves() compares on its own.
const READING_STATS = ['Armor', 'MagicArmor', 'Resilience'];
const READER_FLAGS = ['Elite', 'Boss', 'Miniboss', 'NoStun', 'Invulnerable'];
const READER_PATHS = /^(type|lvl|maxLvl|props\.heroicLootTable)$/;
// Copies of what damage.mjs reads, so the suite holds them to it: each flag
// flipped and each stat line moved on a priced target of the install must
// move what the reader reads off it - a flag it stopped reading would leave a
// flip of it a note that no reading moved.
export const TARGET_READER_STATS = READING_STATS, TARGET_READER_FLAGS = READER_FLAGS;

// WHAT THE GAME READS OFF A UNIT A HIT LANDS ON IS MORE THAN THAT: the
// DamageTakenModifier attribute (ent.Unit.computeDamage, through
// getDamageTakenRatio), the flat reductions an affinity names
// (ent.GameObject.getAffinityDamageReduction reads `affinity.reductions` off
// the target - MagicReduction; the reader takes them as 0), a dodge
// (getDodgeChance) and a block (getBlockDamageReduction), a flag such as
// NoHit, a shield, and whatever a skill or a script of the target does to a
// hit. So a priced target's moved path the reader does not read is a
// re-measure unless it is KNOWN not to touch a hit on it: texts and visuals
// (rowPaths never lists them), or a stat line of an attribute the model
// states is no input of one - the target's health pool (Vitality, the stat
// its health is built from, MaxHealth and HealthRegen: the bench prices a
// hit and a stated health, never a time to kill), what it aggroes and how
// much threat it takes, and how it moves (and every attribute the data
// flags MoveSpeed). On the September 2026 build ent.Unit.computeDamage and
// ent.GameObject.getAffinityDamageReduction read none of them, and the rest
// of the client read them elsewhere: Vitality by its index nowhere, the aggro
// ones in ent.Foe's targeting, the speeds in getBaseMoveSpeed. But a hit can
// take the target's HEALTH all the same: a Damage row whose first scaling
// entry is MaxHealth takes every entry off the hit target's sheet
// ($HSkill.getStepEffectVal; damage.mjs amountOf), and MaxHealth is built
// from Vitality (attribute.scaling) - so the health pool is held inert only
// while no such row is one a player deals (targetInert, `dealtBy`).
const TARGET_INERT = [
  [['Vitality', 'MaxHealth', 'HealthRegen'], 'its health pool, which the bench does not price (a hit and a stated health, never a time to kill)'],
  [['AggroRange', 'AggroReleaseRange', 'AggroFacingRange', 'AggroFacingRangeAmplitude', 'AggroFacingSpacingCooldown', 'AggroHeight', 'Threat', 'AggroFactor'], 'whom it aggroes and the threat it takes'],
  [['MoveSpeedFactor', 'GlideGravityFactor'], 'how it moves'],
];
export const TARGET_INERT_ATTRIBUTES = TARGET_INERT.flatMap(([ids]) => ids);
// The two functions of the client that resolve a hit on the unit it lands
// on, by name (their numbers move every build), and the accessors a unit's
// attribute is read through, by its index into the attribute sheet
// (ent.GameObject.atbVal indexes `attribute.all`).
const HIT_FUNCTIONS = ['ent.Unit.computeDamage', 'ent.GameObject.getAffinityDamageReduction'];
const ATTRIBUTE_ACCESSOR = /^ent\.(GameObject|Unit)\.(atb\w*|get\w*Atb\w*)$/;
// Which attributes the bytecode's HIT_FUNCTIONS - and every function either
// calls - read off a unit by a constant index: Map attribute -> the
// functions that read it. Null when neither function is in the build (a
// rename: nothing can be held to them).
export function hitReads(code, attributeIds = []) {
  if (!code?.fnNames || !code.byFindex) return null;
  const roots = [...code.fnNames].filter(([, n]) => HIT_FUNCTIONS.includes(n));
  if (!roots.length) return null;
  const reads = new Map(), seen = new Set();
  const scan = (findex, depth) => {
    if (seen.has(findex)) return;
    seen.add(findex);
    const f = code.byFindex.get(findex);
    const name = code.fnNames.get(findex) ?? `fn@${findex}`;
    const ints = new Map();
    for (const o of f?.ops ?? []) {
      if (o.op === 'Int') { ints.set(o.args[0], code.ints?.[o.args[1]]); continue; }
      const callee = /^Call[0-4]$/.test(o.op) || o.op === 'CallN' ? o.args[1] : o.op === 'StaticClosure' ? o.args[1] : null;
      if (callee != null && ATTRIBUTE_ACCESSOR.test(code.fnNames.get(callee) ?? '')) {
        const at = (o.op === 'CallN' ? o.extra : o.args.slice(2))?.[1];
        const v = ints.get(at);
        if (typeof v === 'number') {
          const id = attributeIds[v] ?? `attribute #${v}`;
          (reads.get(id) ?? reads.set(id, new Set()).get(id)).add(name);
        }
      } else if (callee != null && depth === 0) scan(callee, 1);
      if (o.args?.[0] != null && !/^(J|Set|Ret|NullCheck)/.test(o.op)) ints.delete(o.args[0]);
    }
  };
  for (const [findex] of roots) scan(findex, 0);
  return { found: roots.map(([, n]) => n), reads };
}
// The attributes known inert on this build, each with why: the stated ones
// and the data's MoveSpeed, less any the build reads - an attribute an
// affinity names as a resistance or a reduction (the reduction reads it off
// the target); one a Damage row a player deals takes off the hit target -
// scaled first on MaxHealth, every scaling entry and what each is built from
// (attribute.scaling) - where `dealtBy(skillId)` says who deals a row (the
// chain to a player's kit, or null; left out, every such row counts); and,
// with the bytecode in hand, one a HIT_FUNCTION reads. `held` says what the
// claims were held to: the bytecode only when an attribute read was
// recognised in the hit functions at all (an accessor renamed would read as
// "none of them"). `gate` says the health pool was held to the rows.
// `vetoedBy`: the stated attribute -> what reads it.
export function targetInert(cdb, code = undefined, { dealtBy = undefined } = {}) {
  const inert = new Map();
  for (const [ids, why] of TARGET_INERT) for (const a of ids) inert.set(a, why);
  let ids = [];
  try { ids = cdb.lines('attribute').map((a) => a.id); } catch { /* no attribute sheet: no index to read */ }
  try {
    const bit = cdb.enumValues('attribute', 'flags').indexOf('MoveSpeed');
    if (bit >= 0) for (const a of cdb.lines('attribute')) if ((a.flags ?? 0) & (1 << bit)) inert.set(a.id, 'how it moves (the data flags it MoveSpeed)');
  } catch { /* no flags column */ }
  const read = new Map();
  try {
    for (const af of cdb.lines('affinity')) for (const col of ['resistances', 'reductions']) for (const e of af[col] ?? []) if (e?.atb) read.set(e.atb, `affinity ${af.id}.${col}`);
  } catch { /* no affinity sheet */ }
  const builtFrom = new Map();
  try { for (const a of cdb.lines('attribute')) builtFrom.set(a.id, (a.scaling ?? []).map((s) => s?.attribute).filter(Boolean)); } catch { /* no attribute sheet */ }
  const withSources = (atbs) => {
    const out = new Set(), stack = [...atbs];
    while (stack.length) { const a = stack.pop(); if (out.has(a)) continue; out.add(a); stack.push(...(builtFrom.get(a) ?? [])); }
    return out;
  };
  let targetSourced = 0;
  try {
    const kinds = cdb.enumValues('skill@steps@effects', 'effect');
    for (const s of cdb.lines('skill')) {
      const effs = (s.steps ?? []).flatMap((st) => st?.effects ?? []).filter((e) => kinds[e?.effect] === 'Damage' && e.scaling?.[0]?.atb === 'MaxHealth');
      if (!effs.length) continue;
      targetSourced++;
      const by = dealtBy ? dealtBy(s.id) : 'who deals it is not told here';
      if (!by) continue;
      for (const a of withSources(effs.flatMap((e) => e.scaling.map((x) => x?.atb).filter(Boolean)))) {
        if (!read.has(a)) read.set(a, `${s.id}, a Damage row scaled first on MaxHealth, whose hit takes ${a} off the target's sheet ($HSkill.getStepEffectVal${a === 'MaxHealth' ? '' : `; MaxHealth is built from it, attribute.scaling`}) - dealt by a player: ${by}`);
      }
    }
  } catch { /* no skill sheet, or no effect kinds to tell a Damage row by */ }
  const hit = code ? hitReads(code, ids) : null;
  for (const [a, fns] of hit?.reads ?? []) read.set(a, [...fns].join(', '));
  const vetoed = [], vetoedBy = new Map();
  for (const [a, by] of read) if (inert.delete(a)) { vetoed.push(`${a} (read by ${by})`); vetoedBy.set(a, by); }
  const held = code === undefined ? null
    : !code ? 'not held to this build\'s hit functions: its bytecode could not be read'
      : !hit ? `not held to this build's hit functions: neither ${HIT_FUNCTIONS.join(' nor ')} is in its bytecode`
        : !hit.reads.size ? `not held to this build's hit functions: ${hit.found.join(' and ')} ${hit.found.length === 1 ? 'is' : 'are'} in its bytecode, but no read of an attribute was recognised in ${hit.found.length === 1 ? 'it' : 'them'} (an accessor named otherwise reads as none)`
          : `held to this build's bytecode: ${hit.found.join(' and ')} read none of them`;
  const gate = [...withSources(['MaxHealth'])].some((a) => inert.has(a))
    ? `no Damage row a player deals is scaled first on MaxHealth${targetSourced ? ` (${targetSourced} such row${targetSourced === 1 ? ' is' : 's are'} dealt by no player)` : ''}, the one shape whose hit takes the target's health ($HSkill.getStepEffectVal)`
    : null;
  return { inert, held, vetoed, vetoedBy, gate, healthPool: withSources(['MaxHealth']) };
}

// The same census read off the rows, for when a side's reader cannot be
// built: an archetype - a unit with no lvl that others inherit and nothing
// summons (damage.mjs isArchetypeBase) - is crowd-control immune when more
// than half its heirs carry Elite, Boss or Miniboss through their merged
// flags, and refuses a stun when more than half carry NoStun or Invulnerable,
// are of type Critter (the type that refuses every status) or are immune.
// Null for a unit that is no archetype on these rows.
//
// WHAT A ROW SUMMONS - one rule, the target reader's (damage.mjs, who summons
// whom): a step's `summon.unit`, and a unit a summon call of the script API
// is handed in the row's script - requestSummonFoe and spawnFoe on a skill,
// summonFoe on a unit (script.SkillScript, script.UnitScript). A script that
// names `Unit.X` for anything else - `hit.target.kind == Unit.X` - summons
// nothing. skillReach places a player's summons by it, and the census below
// leaves out what something summons by it.
const SUMMON_CALL = /\b(?:requestSummonFoe|summonFoe|spawnFoe)\s*\(\s*Unit\.([A-Za-z_]\w*)/g;
function summonsOf(row) {
  const out = new Set();
  for (const st of row?.steps ?? []) if (typeof st?.props?.summon?.unit === 'string') out.add(st.props.summon.unit);
  for (const m of String(row?.script ?? '').matchAll(SUMMON_CALL)) out.add(m[1]);
  return out;
}
// Who is built directly on whom (an inherit that is text only left out), and
// every unit built on a unit - inheriting it, or what inherits it - and the
// rows that summon one (summonsOf): on one cdb's rows.
const unitParents = (x) => (x?.inherit ?? []).filter((i) => i && !i.textOnly && i.ref).map((i) => i.ref);
function unitKids(c) {
  return memo(c, 'unitKids', () => {
    const m = new Map();
    let units = null;
    try { units = c.byId('unit'); } catch { return m; }
    for (const x of units.values()) for (const p of unitParents(x)) (m.get(p) ?? m.set(p, []).get(p)).push(x.id);
    return m;
  });
}
function heirsOf(c, id) {
  const kids = unitKids(c), out = new Set();
  const walk = (x) => { for (const k of kids.get(x) ?? []) if (!out.has(k)) { out.add(k); walk(k); } };
  walk(id);
  return [...out];
}
function summonersOf(c, id) {
  return memo(c, 'summoners', () => {
    const m = new Map();
    const note = (u, by) => (m.get(u) ?? m.set(u, []).get(u)).push(by);
    try { for (const k of c.lines('skill')) for (const u of summonsOf(k)) note(u, `skill ${k.id}`); } catch { /* no skill sheet: nothing summons by a skill */ }
    try { for (const x of c.lines('unit')) for (const u of summonsOf(x)) note(u, `unit ${x.id}`); } catch { /* no unit sheet */ }
    return m;
  }).get(id) ?? [];
}
function rowCensus(c, id) {
  let units;
  try { units = c.byId('unit'); } catch { return null; }
  const row = units.get(id);
  if (!row || row.lvl != null) return null;
  const parents = unitParents;
  if (!unitKids(c).has(id)) return null;
  if (summonersOf(c, id).length) return null;
  let names = [];
  try { names = c.enumValues('unit', 'flags'); } catch { /* no flags column: no heir is flagged */ }
  const bit = (n) => (names.includes(n) ? 1 << names.indexOf(n) : 0);
  const flagsOf = (x, seen = new Set()) => {
    const r = units.get(x);
    if (!r || seen.has(x)) return 0;
    seen.add(x);
    let b = r.flags ?? 0;
    for (const p of parents(r)) b |= flagsOf(p, seen);
    return b;
  };
  const typeOf = (x, seen = new Set()) => {
    const r = units.get(x);
    if (!r || seen.has(x)) return null;
    if (r.type != null) return r.type;
    seen.add(x);
    for (const p of parents(r)) { const t = typeOf(p, seen); if (t != null) return t; }
    return null;
  };
  const immune = bit('Elite') | bit('Boss') | bit('Miniboss');
  const refuse = immune | bit('NoStun') | bit('Invulnerable');
  const list = heirsOf(c, id);
  const flagged = list.filter((x) => flagsOf(x) & immune).length;
  const refusing = list.filter((x) => (flagsOf(x) & refuse) || typeOf(x) === 'Critter').length;
  return { heirs: list, ccImmune: flagged * 2 > list.length, stunImmune: refusing * 2 > list.length };
}

// THE SHEETS sources.mjs READS, from the schema - never a list: a top-level
// sheet whose rows live in the level files (`props.dataFiles`: the search
// reads every such row as a typed row of its sheet - merchants, chests,
// spawners, dungeons), or one any of whose columns - its own, a nested
// sheet's (`sheet@col`), or a definition one borrows (structRef), followed
// the way sources.mjs walkRefs follows them - is a reference to an item or
// a loot table. Map: sheet -> where items come from in it. Read off the
// schema record (schemaOf), so the same rule names them on either side of a
// diff: `sourcesOfSchema(fp.schema)` for a fingerprint's.
export function sourcesSheets(cdb) {
  return sourcesOfSchema(schemaOf(cdb));
}
export function sourcesOfSchema(schema) {
  const out = new Map();
  const refs = (name, seen) => {
    if (seen.has(name)) return false;
    seen.add(name);
    for (const [col, typeStr] of Object.entries(schema?.sheets?.[name] ?? {})) {
      const a = schema?.attrs?.[name]?.[col];
      // A borrowed definition's type, as the record holds it (null: unread).
      if (a?.structRef && a.type == null) continue;
      const t = String(a?.structRef ? a.type : typeStr);
      if (/^6:(item|lootTable)$/.test(t)) return true;
      if ((t === '8' || t === '17') && refs(a?.structRef ?? `${name}@${col}`, seen)) return true;
    }
    return false;
  };
  for (const name of Object.keys(schema?.sheets ?? {})) {
    if (name.includes('@')) continue;
    const why = [schema?.props?.[name]?.dataFiles ? 'its rows in the level files' : '', refs(name, new Set()) ? 'its item and loot-table references' : ''].filter(Boolean);
    if (why.length) out.set(name, why.join(', and '));
  }
  return out;
}

// WHAT THE STORED SCHEMA RECORD COULD NOT COMPARE (diffSchema's
// `uncompared`), said once: the sheets it never held, sources.mjs's first
// and the merchant's line named; the definitions the read columns borrow
// that it could not read, with the columns; data.cdb's top-level keys - and
// the remedy. `{ text, accessors }`, or null when it compared everything:
// `accessors` are the live path's own evidence, the generated accessor
// classes of the bytecode (`_Data.$<Sheet>_Impl_`, the sheet's name with its
// first letter capitalised and each @ an underscore) whose method set moved
// since the accepted build, for sheets the record could not compare - a
// column was likely added or removed there.
export function uncomparedSchema(diff, cdb) {
  const u = diff?.schema?.uncompared;
  if (!u || !(u.sheets?.length || u.borrowed?.length || u.root)) return null;
  const listed = (xs, n = 6) => `${xs.slice(0, n).join(', ')}${xs.length > n ? `, and ${xs.length - n} more` : ''}`;
  const fromSources = sourcesSheets(cdb);
  const top = (s) => s.split('@')[0];
  const srcTops = [...new Set(u.sheets.map(top))].filter((t) => fromSources.has(t));
  const read = srcTops.map((t) => {
    const lines = u.sheets.filter((s) => top(s) === t && /@shop$/.test(s));
    return lines.length ? `${t}, with the merchant's line ${lines.join(', ')}` : t;
  });
  // The borrowed definitions, by the sheet that defines them.
  const defs = new Map();
  for (const { col, via } of u.borrowed ?? []) {
    const at = String(via).lastIndexOf('@');
    const sheet = String(via).slice(0, at), def = String(via).slice(at + 1);
    const m = defs.get(sheet) ?? defs.set(sheet, new Map()).get(sheet);
    (m.get(def) ?? m.set(def, []).get(def)).push(col);
  }
  const defsText = [...defs].map(([sheet, m]) => `${sheet} (${[...m].map(([d, cols]) => `${d} for ${listed(cols, 2)}`).join('; ')})`).join(' and ');
  const parts = [
    u.sheets.length ? `the columns and attributes of ${u.sheets.length} sheet${u.sheets.length === 1 ? '' : 's'}${read.length ? ` - among them those sources.mjs reads (${read.join(', ')})` : ''}` : '',
    u.borrowed?.length ? `the definitions ${u.borrowed.length} read column${u.borrowed.length === 1 ? '' : 's'} borrow from ${defsText}` : '',
    diff.schema.attrsUnknown ? 'the attributes of every column of the sheets it holds (opt, kind, a borrowed type...)' : '',
    u.root ? 'data.cdb\'s top-level keys' : '',
  ].filter(Boolean);
  const joined = parts.length > 1 ? `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}` : parts[0];
  const accessorOf = new Map(u.sheets.map((s) => [`_Data.$${s[0].toUpperCase()}${s.slice(1).replace(/@/g, '_')}_Impl_`, s]));
  const accessors = (diff.code?.changed ?? []).filter((c) => !c.cited && accessorOf.has(c.cls))
    .map((c) => ({ sheet: accessorOf.get(c.cls), cls: c.cls, from: c.from, to: c.to }))
    .sort((p, q) => u.sheets.indexOf(p.sheet) - u.sheets.indexOf(q.sheet));
  return {
    text: `could not compare ${joined}: a new or changed column there is invisible in this report - run \`bench update --against <a kept install of the build before this one>\`; an --accept records the whole schema from then on`,
    accessors,
  };
}

// The work list: every change, mapped to what it invalidates and how it gets
// re-validated. This is the honest half of the pipeline - the part that says
// which numbers cannot be trusted until a human logs in.
//
//   srcDir   the model's source: what the readers EXECUTE (is this case
//            quoted, is this column read, is this hook known)
//   roots    everywhere a row may be stated as fact (the citation roots): a
//            removed row named in a living document is a stale sentence too
//   oldCdb   the old rows, when there are any - then a changed row says WHAT
//            changed in it, and a flag flip is no longer sent to a SHEET
//            check that cannot see a flag
export function workList(diff, cdb, { srcDir = null, roots = null, oldCdb = null, bytecode = undefined } = {}) {
  const items = [];
  const src = srcDir ? sourceText(srcDir, { lib: false }) : null;
  const stated = roots ? sourceText(roots) : src;
  const code = codeOnly(src);
  // "Named" means QUOTED in executed code - 'Area' in a comment, or inside
  // summonOwner, is not a reader knowing the case. "Read" means the column's
  // name occurs in executed code as a property or a quoted key; it errs
  // towards read, which errs towards model work. A hook is known when a
  // reader names it where readers look for things in a script's text: in a
  // string or a regular expression of executed code (`/function\s+(onHit|
  // ...)/`, 'onInflictDamage'). A property of the bench's own objects that
  // happens to share the name is not that (`b.trigger` is a buff's), and a
  // name that is a plain word counts only as a pattern names a function - the
  // whole string, or between `\s+`, `(`, `|`, `)` and the like - never as a
  // word of a sentence the bench prints or of a tag: the preview build's new
  // script function `trigger` passed as known on "no trigger rate can be
  // derived" and on 'per-conduit-trigger'. The literals are read off each
  // file as written (literalsOf skips the comments itself), not off `code`.
  const named = (word) => !!src && new RegExp(`['"\`]${escapeRe(word)}['"\`]`).test(code);
  const columnRead = (col) => !!src && new RegExp(`[.'"\`]${escapeRe(col)}(?![A-Za-z0-9_])`).test(code);
  let literals = null;
  const hookKnown = (name) => {
    if (!src) return false;
    literals ??= src.filter((f) => !f.prose).flatMap(({ text }) => literalsOf(text));
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(name)}(?![A-Za-z0-9_])`, 'g');
    const plain = /^[a-z]+$/.test(name);
    for (const lit of literals) {
      if (lit === name) return true;
      re.lastIndex = 0;
      for (let m; (m = re.exec(lit));) {
        if (!plain) return true;
        const after = lit[m.index + m[0].length] ?? '';
        if (/^[(|+*?\\]$/.test(m[1]) && /^[(|)\\*?+[]$/.test(after)) return true;
      }
    }
    return false;
  };
  const reach = skillReach(cdb);
  const kindOfItem = itemKinds(cdb);
  // The level a piece is worn from, by the catalog's rule (catalog.mjs
  // minLevel): the row's own level, else - for anything under Gear - its
  // type's props.defaultMinLevel, which the game writes in at load.
  const wearLevel = (row) => {
    if (row?.level != null) return row.level;
    let types = null;
    try { types = cdb.byId('itemType'); } catch { return null; }
    const chain = [];
    for (let cur = types.get(row?.type), n = 0; cur && n < 32; cur = cur.inherit ? types.get(cur.inherit) : null, n++) chain.push(cur.id);
    return chain.includes('Gear') ? (types.get(row.type)?.props?.defaultMinLevel ?? null) : null;
  };
  const place = (id) => reach?.place(id) ?? { side: 'kit', host: null };
  // A row no class, item, unit or other sheet reaches. "Named by no data row"
  // is said only when that is what was found; a row some other skill row
  // names is said to be named by it, and that the namer is unreached too.
  const unreached = (at) => {
    const by = at.namedBy ?? [];
    if (!by.length) return 'named by no data row - applied from code, or dead';
    return `named only by skill${by.length === 1 ? '' : 's'} ${by.slice(0, 3).join(', ')}${by.length > 3 ? ` and ${by.length - 3} more` : ''}, and no class, item, unit or other sheet reaches ${by.length === 1 ? 'that row' : 'those rows'} - it is live only if code applies ${by.length === 1 ? by[0] : 'one of them'}`;
  };
  // A dev/test row is excluded, not validated. A TODO_ row is a live row
  // waiting for its final id - three merchants shed the prefix in the October
  // 2026 build - so it keeps whatever routing its content earns.
  const isDev = (id) => !/^TODO_/.test(id) && DEV_ROW.test(id);
  const devNote = (id) => (/^TODO_/.test(id)
    ? ' (named TODO_ - whether it is live is unverified)'
    : DEV_ROW.test(id) ? ' (reads like a dev/test row - exclude it rather than model it)' : '');
  const hookNote = (id) => {
    const fresh = diff.scripts.hooksAdded?.[id] ?? [];
    if (!fresh.length) return '';
    const unknown = fresh.filter((n) => !hookKnown(n));
    return ` - declares new hook${fresh.length > 1 ? 's' : ''} ${fresh.join(', ')}`
      + (unknown.length ? ` (never named in src/: ${unknown.join(', ')} - the readers cannot see what it does)` : '');
  };
  // The old row beside the new one, decoded the way the second hash is. Null
  // when either row is not in hand; an EMPTY list when both are and nothing a
  // number depends on differs - the two answers used to be one, so a row
  // whose hash moved for nothing was told "--against names which" with the
  // old rows loaded.
  const oldRows = (sheet) => { try { return oldCdb?.byId?.(sheet) ?? null; } catch { return null; } };
  const newRows = (sheet) => { try { return cdb.byId(sheet); } catch { return null; } };
  const pathsOf = (sheet, id, cap = 6) => {
    const o = oldRows(sheet)?.get(id), n = newRows(sheet)?.get(id);
    if (!o || !n) return null;
    return rowPaths(coreOf(oldCdb, sheet, o), coreOf(cdb, sheet, n), { cap });
  };
  const withPaths = (item, sheet, id) => {
    const p = pathsOf(sheet, id);
    if (p?.length) { item.paths = p; item.why = `${describePaths(p)} - ${item.why}`; }
    return item;
  };

  // One item per skill id. A skill whose script AND row both moved is one
  // thing to re-read, not two - the report used to count 168 ids twice. The
  // second hash leaves the script out, so "the row changed too" means steps,
  // effects or vars really moved besides the text; a fingerprint without that
  // hash cannot say, and then nothing is claimed.
  const skillDiff = diff.sheets?.skill ?? {};
  const skillRowChanged = new Set(skillDiff.coreKnown
    ? (skillDiff.changed ?? []).filter((id) => !(skillDiff.cosmeticOnly ?? []).includes(id) && pathsOf('skill', id)?.length !== 0) : []);
  const folded = new Set();
  const skillItem = (kind, id, needs, why, { script = false } = {}) => {
    const at = place(id);
    const also = script && skillRowChanged.has(id) ? '; the row changed too (steps, effects or vars)' : '';
    // The script item speaks for the row: its own "changed" or "added" entry
    // would be the same id a second time.
    if (script) folded.add(id);
    let item;
    if (isDev(id)) item = { kind, id, needs: 'none', why: `${why(at.host ?? 'no host')}${also}${devNote(id)}` };
    else if (at.side === 'foe') item = { kind, id, needs: 'none', why: `a foe skill - named by ${at.host} and by nothing a player can own; the model prices what a player does to a target, not what the target casts${hookNote(id)}` };
    else if (at.side === 'other') item = { kind, id, needs: 'model', why: `named by ${at.host} only - not a class, an item or a unit's kit, so there is no build to stand on; read what applies it before pricing or dismissing it${also}${hookNote(id)}` };
    else if (at.side === 'none') item = { kind, id, needs: 'model', why: `${unreached(at)}; read it before trusting any number near it${also}${hookNote(id)}` };
    else item = { kind, id, needs, why: `${why(at.host)}${also}${devNote(id)}${hookNote(id)}` };
    if (at.host) item.host = at.host;
    if (script && skillRowChanged.has(id)) withPaths(item, 'skill', id);
    items.push(item);
  };

  for (const id of diff.scripts.changed) {
    // With the old text in hand: one that differs in its layout or its
    // comments alone is the same program, and a note.
    const was = oldRows('skill')?.get(id)?.script, now = newRows('skill')?.get(id)?.script;
    if (typeof was === 'string' && typeof now === 'string' && scriptTokens(was).join(' ') === scriptTokens(now).join(' ')) {
      // The row's own item, when it moved besides, is still the row's.
      if (!skillRowChanged.has(id)) folded.add(id);
      items.push({ kind: 'script-changed', id, needs: 'none', why: 'the text changed in its layout or its comments only - the same program, token for token' });
      continue;
    }
    skillItem('script-changed', id, 'in-game',
      (host) => `the script the readers execute changed - re-run the readers, then a dummy session on ${host ?? 'whatever grants it'} to confirm the new reading`,
      { script: true });
  }
  for (const id of diff.scripts.added) {
    skillItem('script-added', id, 'in-game',
      (host) => `a new script on ${host ?? 'an unknown host'} - nothing has ever validated it`, { script: true });
  }
  // A script REMOVED from a skill that still exists. The row survives, so no
  // "removed" item fires, and the generic "row changed" hides what happened:
  // every hook the readers took from that text no longer runs.
  for (const id of diff.scripts.removed ?? []) {
    let alive = false;
    try { alive = cdb.has('skill', id); } catch { /* no skill sheet */ }
    if (!alive) continue;
    const hooks = diff.scripts.hooksRemoved?.[id];
    const at = citedAt(stated, id);
    folded.add(id);
    const host = place(id).host;
    items.push(withPaths({
      kind: 'script-removed', id, needs: 'model',
      why: `the script the readers executed is gone - every hook they read from it (${hooks?.join(', ') ?? 'not recorded in the stored fingerprint'}) no longer runs; re-read the row${host ? ` on ${host}` : ''}`
        + (at ? `. Named at ${at.join(', ')}` : ''),
    }, 'skill', id));
  }

  // Sent to a SHEET check, each with what the check needs to mean anything: a
  // snapshot taken on THIS build. One written before the patch adds the old
  // build's bake to the new build's base stats, and the gap it shows is the
  // patch, not the model.
  const ON_THIS_BUILD = 'from a snapshot taken on THIS build (an older one carries the old build\'s numbers)';
  const sheetNeeds = {
    constant: ['sheet', `every formula consuming the constant moves - bench verify's SHEET check confirms ${ON_THIS_BUILD}; damage-side constants need a dummy session`],
    attribute: ['sheet', `the attribute table drives the whole sheet - SHEET check ${ON_THIS_BUILD}`],
    rarity: ['sheet', `iLevel bonuses and star caps price every item - SHEET check ${ON_THIS_BUILD}, plus one tooltip`],
    affix: ['sheet', `affix kinds/composition rules moved - SHEET check ${ON_THIS_BUILD}`],
    statusType: ['model', 'the DoT/HoT flags decide which ticks crit - re-run the tick-crit table against a capture'],
    unit: ['in-game', 'target mitigation or base stats moved - re-measure it and re-run SHEET'],
    item: ['sheet', `item stats re-bake - SHEET check on an affected wearer ${ON_THIS_BUILD}, or the bake log after one login`],
    itemType: ['model', 'slots/sockets/block grants moved - re-run verify on an affected build'],
    skill: ['model', 'steps/effects/vars moved - re-price, and a dummy session if the skill is damage-bearing'],
    aptitude: ['sheet', `class scaling moved - SHEET check ${ON_THIS_BUILD}`],
    affinity: ['model', 'mitigation routing moved - dummy vs boss comparison'],
    craft: ['model', 'what counts as crafted moved - the crafted/dropped split in the catalog'],
    moveSet: ['in-game', 'the base-attack chain length moved - the CHAIN column and every swing cadence on that weapon type'],
    gameTerm: ['none', 'a UI term the description links resolve through - cosmetic'],
    color: ['none', 'a UI colour - cosmetic'],
    icon: ['none', 'a UI icon - cosmetic'],
    gameBeat: ['none', 'a UI term the description links resolve through - cosmetic'],
    text: ['none', 'a UI string the tooltips fill (set titles, the units of a duration and a range) - cosmetic'],
    faction: ['none', 'the name a faction is printed under - cosmetic'],
  };
  // A constant that arrived with a system nothing reads is not a SHEET check:
  // no formula of the model consumes it. It is the system that needs reading.
  const addedClusters = clusters(diff);
  const clusterOf = (id) => addedClusters.find((g) => Object.values(g.sheets).some((ids) => ids.includes(id)))?.token ?? null;
  const unitName = (id) => { const n = newRows('unit')?.get(id)?.texts?.name; return n ? ` ("${n}")` : ''; };
  // THE UNITS THE MODEL PRICES AGAINST. A target's mitigation is read off its
  // row through its inherit chain (damage.mjs armourIntent, mergedStats,
  // mergedFlags), so a target is: a unit src/ quotes by id in executed code
  // (the named shortcuts - Dummy, W_Base and the rest), or a heroic boss -
  // a unit with a heroic loot table (unit.props.heroicLootTable) whose Heroic
  // the level files do not hold shut (sources.mjs heroicOf, the gate the
  // `heroic` target is chosen behind) - and every unit one of those inherits
  // from. Every other unit - foes, and the training and ally dummies too - is
  // one the bench prices only when someone names it with --target, and then
  // off the row as it stands (role `unpriced`).
  let targetsMemo = null;
  const targets = () => {
    if (targetsMemo) return targetsMemo;
    const direct = new Map(), base = new Map();
    const quoted = new Set(src ? [...code.matchAll(/['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]/g)].map((m) => m[1]) : []);
    let heroicOf = null;
    try { heroicOf = buildSources(cdb).heroicOf; } catch { /* no level files: every authored Heroic counts */ }
    for (const u of newRows('unit')?.values() ?? []) {
      if (reach?.onClassChain(u.id)) continue;
      if (quoted.has(u.id)) direct.set(u.id, 'a target the model prices (src/ names it)');
      else if (u.props?.heroicLootTable) {
        let st = null;
        try { st = heroicOf?.(u.id) ?? null; } catch { st = null; }
        if (st?.known && st.open === false) continue;
        direct.set(u.id, 'a heroic boss (a heroic loot table, and a Heroic the level files do not hold shut) - a target the model prices in Heroic');
      }
    }
    for (const t of direct.keys()) for (const a of reach?.ancestors(t) ?? []) (base.get(a) ?? base.set(a, []).get(a)).push(t);
    return (targetsMemo = { direct, base });
  };
  const targetOf = (id) => {
    const t = targets();
    if (t.direct.has(id)) return t.direct.get(id);
    const heirs = t.base.get(id);
    return heirs ? `inherited by ${heirs.length === 1 ? 'the target' : `${heirs.length} targets the model prices, among them`} ${heirs.slice(0, 3).join(', ')}` : null;
  };
  // WHAT A UNIT ROW'S CHANGE MOVES, read by the bench's own target reader on
  // both sides of the diff (readingOf): the priced targets - those above, the
  // units the reader's own shortcuts point at, its heroic bosses on either
  // side - whose reading moved, and which changed row CARRIES each of them:
  // the target's own row, else the nearest changed row it inherits from (one
  // item for every target built on that row, not one per target), else an
  // item of the target's own - an archetype whose census of heirs flipped
  // (one item on the archetype, never one per heir), or a reading that moved
  // with no row under it changed. The old side is the old rows laid over this
  // install's other sheets (the kept rows are the sheets the bench reads).
  // `byReader` false: a side's reader could not be built (`why`, which the
  // target-reader-failed item and each target's item say), and only the
  // census is read, off the rows (rowCensus); the paths that moved decide the
  // rest. Null without old rows: nothing can be compared.
  const unitDiff = diff.sheets?.unit ?? null;
  const cosmeticUnits = new Set(unitDiff?.cosmeticOnly ?? []);
  const unitMoved = new Set([...(unitDiff?.changed ?? []), ...(unitDiff?.added ?? [])].filter((x) => !cosmeticUnits.has(x)));
  const unitGone = new Set(unitDiff?.removed ?? []);
  let movesMemo;
  const moves = () => {
    if (movesMemo !== undefined) return movesMemo;
    movesMemo = null;
    if (!reach || !oldCdb?.raw?.sheets || !cdb?.raw?.sheets) return null;
    const nowUnits = newRows('unit'), wasUnits = oldRows('unit');
    if (!nowUnits || !wasUnits) return null;
    // `why` says on which side the reader could not be built, and what it
    // threw: the work list says it (target-reader-failed) and every target
    // routed without it says so.
    // `failedOn` says which, for what to do about it: 'new' (this build's
    // rows - the reader must learn them), 'old-laid' (the old rows, laid over
    // sheets of this install they may not fit - an --against install brings
    // its own), 'old' (the old build's own rows).
    let was = null, now = null, why = null, failedOn = null;
    const first = (e) => String(e?.message ?? e).split('\n')[0];
    const over = new Set(oldCdb.raw.sheets.map((s) => s.name));
    const laid = cdb.raw.sheets.some((s) => !over.has(s.name));
    try {
      const wasCdb = new Cdb({
        ...cdb.raw, sheets: [...cdb.raw.sheets.filter((s) => !over.has(s.name)), ...oldCdb.raw.sheets],
        customTypes: oldCdb.raw.customTypes ?? cdb.raw.customTypes ?? [],
      }, { ...(cdb.meta ?? {}), cdbSha: oldCdb.meta?.cdbSha ? `${oldCdb.meta.cdbSha}+${cdb.meta?.cdbSha ?? ''}` : null });
      was = buildCombat(wasCdb, buildContext(wasCdb), {});
    } catch (e) { why = `on the old rows${laid ? ' (laid over this install\'s other sheets)' : ''}: ${first(e)}`; failedOn = laid ? 'old-laid' : 'old'; }
    if (!why) {
      try { now = buildCombat(cdb, buildContext(cdb), {}); } catch (e) { why = `on this build's rows: ${first(e)}`; failedOn = 'new'; }
    }
    if (why) was = now = null;
    const ids = new Set(targets().direct.keys());
    for (const c of [was, now]) {
      if (!c) continue;
      for (const t of Object.values(c.namedTargets ?? {})) if (t?.unit) ids.add(t.unit);
      for (const b of c.heroicBosses ?? []) ids.add(b);
    }
    // WHETHER IT IS A HEROIC BOSS is the reader's too, and no reading says
    // it: readingOf reads both modes of every unit, heroic boss or not, so a
    // unit that gains a heroic loot table - or whose Heroic opens in the data
    // heroicOf reads - reads the same on both sides and was a note, while the
    // model prices it in Heroic for the first time. Compared on its own: a
    // unit that joined is a moved target (HEROIC_JOINED); one that left is
    // said on its note (`left`).
    const moved = new Map(), census = new Set(), left = new Set();
    const bossesWas = new Set(was?.heroicBosses ?? []), bossesNow = new Set(now?.heroicBosses ?? []);
    for (const id of ids) {
      if (!nowUnits.has(id)) continue;
      if (!wasUnits.has(id)) { moved.set(id, [{ field: 'new', mode: null, from: null, to: null, text: 'a target the model prices from this build on' }]); continue; }
      if (was && now) {
        const a = readingOf(was, id), b = readingOf(now, id);
        const d = readingDelta(a, b);
        if (bossesNow.has(id) && !bossesWas.has(id)) d.push({ field: HEROIC_JOINED, mode: 'heroic', from: false, to: true, text: 'a heroic boss from this build on - the model prices it in Heroic for the first time' });
        else if (bossesWas.has(id) && !bossesNow.has(id)) left.add(id);
        if (d.length) moved.set(id, d);
        if (a.census || b.census || rowCensus(oldCdb, id) || rowCensus(cdb, id)) census.add(id);
      } else {
        const a = rowCensus(oldCdb, id), b = rowCensus(cdb, id);
        if (!a || !b) continue;
        census.add(id);
        const d = ['ccImmune', 'stunImmune'].filter((k) => a[k] !== b[k]).map((k) => ({ field: k, mode: null, from: a[k], to: b[k], text: `${READING_LABEL[k]} ${a[k]} -> ${b[k]}` }));
        if (d.length) moved.set(id, d);
      }
    }
    // WHO CARRIES EACH MOVED TARGET: its own changed row; else the nearest
    // changed row it inherits from whose change is what moved it - read again
    // with that row's old self put back, the target reads as it did (where
    // no reader can be built for that, the fields that moved are stat lines
    // that row's own changed paths hold) - one item for every target built
    // on it; else an item of the target's own, naming what else moved under
    // it: heirs that arrived or left (an archetype is read off its heirs, and
    // a unit with none is not one), what summons it (its level is its
    // summoner's). Those heirs are notes that say so.
    const restoredMemo = new Map();
    const restored = (a) => {
      if (restoredMemo.has(a)) return restoredMemo.get(a);
      let r = null;
      try {
        const old = wasUnits.get(a);
        const sheets = cdb.raw.sheets.map((s) => (s.name !== 'unit' ? s
          : { ...s, lines: old ? (s.lines ?? []).map((x) => (x?.id === a ? old : x)) : (s.lines ?? []).filter((x) => x?.id !== a) }));
        const c = new Cdb({ ...cdb.raw, sheets }, { ...(cdb.meta ?? {}), cdbSha: `${cdb.meta?.cdbSha ?? ''}~${a}` });
        r = was && now ? { combat: buildCombat(c, buildContext(c), {}) } : { rows: c };
      } catch { r = null; }
      restoredMemo.set(a, r);
      return r;
    };
    const STAT_OF = { physS: 'Armor', physLevelMultiplier: 'Armor', physFlat: 'Armor', magS: 'MagicArmor', magLevelMultiplier: 'MagicArmor', magFlat: 'MagicArmor', resilience: 'Resilience' };
    const authors = (a, d) => {
      const p = pathsOf('unit', a, Infinity) ?? [];
      return !!p.length && d.every((x) => STAT_OF[x.field] && p.some((q) => new RegExp(`^stats\\[attribute=${STAT_OF[x.field]}[\\],]`).test(q.path) || /^stats(\[\d+\]| \(order\)|$)/.test(q.path)));
    };
    const explains = (a, t, d) => {
      const r = restored(a);
      if (!r) return authors(a, d);
      if (r.combat) return readingDelta(readingOf(was, t), readingOf(r.combat, t)).length === 0;
      const x = rowCensus(r.rows, t), y = rowCensus(oldCdb, t);
      return !x === !y && (!x || (x.ccImmune === y.ccImmune && x.stunImmune === y.stunImmune));
    };
    const carriers = new Map(), extra = [], censusHeirs = new Map(), under = new Map(), heirMoves = new Map();
    const push = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v);
    const gained = (a, b) => b.filter((x) => !a.includes(x));
    for (const [t, dAll] of moved) {
      const anc = (reach.ancestors(t) ?? []).filter((a) => unitMoved.has(a));
      // Joining the heroic bosses is the unit's own: the reader takes a
      // heroic boss off the unit's own props.heroicLootTable and its Heroic,
      // never off what it inherits - so no ancestor's change explains it
      // (put back, the readings would agree and "explain" it every time).
      // On its own row when that row changed, else an item of its own.
      const joined = dAll.filter((x) => x.field === HEROIC_JOINED);
      const d = unitMoved.has(t) ? dAll : dAll.filter((x) => x.field !== HEROIC_JOINED);
      if (!d.length) {
        extra.push({ target: t, delta: joined, heirs: [], causes: {}, unexplained: [], joined: true });
        continue;
      }
      const flipped = census.has(t) && d.some((x) => x.field === 'ccImmune' || x.field === 'stunImmune');
      const heirsWas = heirsOf(oldCdb, t), heirsNow = heirsOf(cdb, t);
      const heirs = flipped ? [...new Set([...heirsWas, ...heirsNow])].filter((h) => unitMoved.has(h) || unitGone.has(h)) : [];
      for (const h of heirs) push(censusHeirs, h, t);
      const entry = { target: t, delta: d, heirs };
      const by = unitMoved.has(t) ? t : anc.find((a) => explains(a, t, d)) ?? null;
      if (by) push(carriers, by, { ...entry, how: by === t ? 'own' : 'ancestor' });
      if (by && by !== t && joined.length) extra.push({ target: t, delta: joined, heirs: [], causes: {}, unexplained: [], joined: true });
      if (!by) {
        if (joined.length) entry.delta = [...d, ...joined];
        // What else moved under it.
        const sumWas = summonersOf(oldCdb, t), sumNow = summonersOf(cdb, t);
        const causes = { heirsIn: gained(heirsWas, heirsNow), heirsOut: gained(heirsNow, heirsWas), summonedBy: gained(sumWas, sumNow), notSummonedBy: gained(sumNow, sumWas) };
        for (const h of [...causes.heirsIn, ...causes.heirsOut]) if (!heirs.includes(h)) push(heirMoves, h, t);
        extra.push({ ...entry, causes, unexplained: anc });
      }
      // Every other changed row it inherits: under a target whose reading
      // moved - carried by another row, or by none (`by` null). (A target
      // that only joined the heroic bosses read as it did.)
      if (d.some((x) => x.field !== HEROIC_JOINED)) for (const a of anc) if (a !== by) push(under, a, { target: t, by });
    }
    return (movesMemo = { byReader: !!(was && now), why, failedOn, moved, carriers, extra, censusHeirs, under, heirMoves, left });
  };
  const listed = (xs, n = 4) => `${xs.slice(0, n).join(', ')}${xs.length > n ? `, and ${xs.length - n} more` : ''}`;
  const deltaText = (d) => d.map((x) => x.text).join(', ');
  // What moved for a target, each said as what it is: its reading, and its
  // joining the heroic bosses (no reading of it).
  const movedText = (d) => {
    const reading = d.filter((x) => x.field !== HEROIC_JOINED), joined = d.filter((x) => x.field === HEROIC_JOINED);
    return [reading.length ? `the reading the model prices moved: ${deltaText(reading)}` : '', ...joined.map((x) => x.text)].filter(Boolean).join('; and ');
  };
  // When the reader cannot be built: what a target's mitigation is read from,
  // by path - its Armor, MagicArmor and Resilience stat lines (a line paired
  // by position may be any of them), its flags (crowd-control immunity,
  // NoHit), its parents, its level and its heroic table - and its type, when
  // it moves to or from Critter, the type that refuses every status. Any
  // other path is re-measured too unless it is known inert (pathClass).
  const MITIGATION = /^(stats\[attribute=(Armor|MagicArmor|Resilience)[\],]|stats\[\d+\]|stats( \(order\))?$|inherit|flags|lvl|maxLvl|props\.heroicLootTable)/;
  const typeOn = (rows, id, seen = new Set()) => {
    const r = rows?.get(id);
    if (!r || seen.has(id)) return null;
    if (r.type != null) return r.type;
    seen.add(id);
    for (const p of (r.inherit ?? []).filter((i) => i && !i.textOnly && i.ref)) { const t = typeOn(rows, p.ref, seen); if (t != null) return t; }
    return null;
  };
  const critterMoved = (id) => !!oldRows('unit') && (typeOn(oldRows('unit'), id) === 'Critter') !== (typeOn(newRows('unit'), id) === 'Critter');
  const classesInheriting = (id) => [...(newRows('unit')?.values() ?? [])].filter((u) => reach.isClass(u.id) && reach.ancestors(u.id).includes(id)).map((u) => u.id);
  // WHAT A MOVED PATH OF A PRICED TARGET'S ROW IS TO A HIT ON IT: `read` - a
  // path the bench's target reader takes (READING_STATS lines, READER_FLAGS,
  // READER_PATHS); `inert` - a stat line of an attribute known not to touch a
  // hit (targetInert, held to this build's data and bytecode); `unread` -
  // anything else: another stat, a flag the reader does not name, its skills,
  // its script, its props, what it inherits (which the reader reads only in
  // part - the stats, flags and type a parent hands down, said so in the
  // item - and a text-only parent not at all: `texts`, below). A stat line
  // paired by position is any attribute either side holds there. And
  // `order` - the stat lines
  // in another order, and nothing else of them, on rows that hold one line
  // per attribute in each mode: the game keeps a unit's lines for a mode
  // (`heroic` unset or that mode's), one per attribute - DataCache.initUnits'
  // closure throws on a second - and takes each by its attribute (damage.mjs
  // mergedStats), so their order is read by nothing. (The order of `inherit`
  // is read - an earlier parent beats a later one - and stays `unread`.)
  const onePerMode = (row) => [false, true].every((heroic) => {
    const at = (row?.stats ?? []).filter((s) => s?.heroic == null || s.heroic === heroic).map((s) => s?.attribute);
    return new Set(at).size === at.length;
  });
  // `texts` - a text-only parent that came or went, or parents that changed
  // places only around text-only ones: a text-only parent hands down names
  // and descriptions, never a number (DataCache.initUnits' closure jumps past
  // its numeric merge - damage.mjs mergedStats, mergedFlags and mergedType
  // skip it), so nothing of a hit moved with it.
  const textParent = (id, path) => {
    const rows = [oldRows('unit')?.get(id), newRows('unit')?.get(id)];
    if (path === 'inherit (order)') {
      const numeric = (r) => JSON.stringify((r?.inherit ?? []).filter((i) => !i?.textOnly).map((i) => i?.ref));
      return !!(rows[0] && rows[1]) && numeric(rows[0]) === numeric(rows[1]);
    }
    const key = /^inherit\[((?:ref=)[^\]]*)\]$/.exec(path)?.[1];
    if (!key) return false;
    if (/(^|,)textOnly=true(,|$)/.test(key)) return true;
    const ref = /^ref=([^,]+)$/.exec(key)?.[1];
    const held = rows.flatMap((r) => (r?.inherit ?? []).filter((i) => i?.ref === ref));
    return !!ref && held.length > 0 && held.every((i) => i.textOnly === true);
  };
  let inertMemo = null;
  // Who deals a skill row, for the health pool's gate: the chain to a
  // player's kit, by the same reach that routes the row's own changes.
  const dealtBy = reach ? (sid) => { const p = reach.place(sid); return p.side === 'kit' ? p.host : null; } : undefined;
  const knownInert = () => (inertMemo ??= targetInert(cdb, bytecode, { dealtBy }));
  const statAttrs = (id, path) => {
    const named = /^stats\[attribute=([^\]\s,]+)/.exec(path);
    if (named) return [named[1]];
    const rows = [oldRows('unit')?.get(id), newRows('unit')?.get(id)].filter(Boolean);
    const at = /^stats\[(\d+)\]/.exec(path);
    if (at) return rows.map((r) => r.stats?.[+at[1]]?.attribute).filter(Boolean);
    if (/^stats( \(order\))?$/.test(path)) return rows.flatMap((r) => (r.stats ?? []).map((s) => s?.attribute)).filter(Boolean);
    return null;
  };
  const pathClass = (id, p) => {
    if (p.path === 'stats (order)') {
      const rows = [oldRows('unit')?.get(id), newRows('unit')?.get(id)];
      if (rows.every((r) => r && onePerMode(r))) return 'order';
    }
    if (/^inherit(\[| \()/.test(p.path) && textParent(id, p.path)) return 'texts';
    const attrs = statAttrs(id, p.path);
    if (attrs) {
      if (!attrs.length || !attrs.every((a) => READING_STATS.includes(a) || knownInert().inert.has(a))) return 'unread';
      return attrs.some((a) => READING_STATS.includes(a)) ? 'read' : 'inert';
    }
    if (p.path === 'flags' && (p.gained || p.lost)) return [...p.gained, ...p.lost].every((n) => READER_FLAGS.includes(n)) ? 'read' : 'unread';
    return READER_PATHS.test(p.path) ? 'read' : 'unread';
  };
  // A new row's paths: each of its columns as if it arrived alone.
  const addedPaths = (id) => {
    const n = newRows('unit')?.get(id);
    return n ? rowPaths({}, coreOf(cdb, 'unit', n), { cap: Infinity }).filter((x) => x.path !== 'id') : null;
  };
  // The routing one row earns, beyond what its sheet says. A unit's third
  // element is its role, which the report orders the in-game list by.
  const route = (sheet, id, added) => {
    const [needs, why] = sheetNeeds[sheet] ?? ['model', 'a sheet the model reads changed'];
    if (sheet === 'skill') {
      const at = place(id);
      if (at.side === 'foe') return ['none', `a foe skill - named by ${at.host} and by nothing a player can own; the model prices what a player does to a target, not what the target casts`];
      if (at.side === 'other') return ['model', `named by ${at.host} only - not a class, an item or a unit's kit; read what applies it before pricing or dismissing it`];
      if (at.side === 'none') return ['model', `${unreached(at)}; read it before trusting any number near it`];
      return [needs, at.host ? `${why} (on ${at.host})` : why];
    }
    if (sheet === 'unit' && reach) {
      // An NPC's row is a note - unless the model prices it (a target, or
      // what one is built on: the reader stands a heroic boss on any unit
      // with a heroic loot table): then it is routed as the target it is,
      // and says it has an NPC's row.
      const npc = reach.isNpc(id) ? 'no skill anywhere on its inherit chain and no stats of its own' : null;
      if (npc && !targetOf(id)) return ['none', `unit ${id}${unitName(id)} has ${npc} - an NPC, not something a build fights`, 'npc'];
      // (A changed class row never gets here: it has its own item.)
      if (reach.isClass(id)) return ['model', 'a new player class - its skills, base stats and talent trees are all unread', 'class'];
      const p = added ? null : pathsOf('unit', id, Infinity);
      const all = p?.some((x) => x.more) ? null : p;
      if (reach.onClassChain(id)) {
        const heirs = classesInheriting(id);
        const what = `the base ${heirs.length > 1 ? `classes ${heirs.join(', ')} inherit` : `${heirs.length ? `class ${heirs[0]}` : 'a player class'} inherits`}`;
        if (all?.length && all.every((x) => /^stats(\[|$| \()/.test(x.path))) {
          return ['sheet', `unit ${id}: ${what} - player base stats moved: SHEET check ${ON_THIS_BUILD}`, 'class-base'];
        }
        return ['model', `unit ${id}: ${what} - ${added ? 'a new row on the class chain' : all ? 'skills, talent trees or a script moved, not base stats alone' : 'what moved cannot be told without the old rows'}: read it`, 'class-base'];
      }
      // A player's summon, and a priced target: a unit may be both, and is
      // then routed by both - in-game when either says so, each role said.
      const summon = reach.kitSummon(id);
      const head = `unit ${id}${unitName(id)}: `;
      const asSummon = ['in-game', `${head}a player summon (${summon}) - what it deals or takes moved: a dummy session with its summoner on this build`, 'summon'];
      const routed = targetRoute(id, added, all);
      const res = npc && routed[2] === 'target' ? [routed[0], `${routed[1]}; its row is an NPC's (${npc}), and the model prices it all the same`, routed[2]] : routed;
      if (!summon) return res;
      if (res[2] === 'unpriced') return asSummon;
      if (res[0] === 'in-game') return [res[0], `${res[1]}; and a player summon (${summon})`, res[2]];
      return [asSummon[0], `${asSummon[1]}; and as a target the model prices: ${res[1].startsWith(head) ? res[1].slice(head.length) : res[1]}`, 'summon'];
    }
    return otherRoute(sheet, id, added, needs, why);
  };
  // A unit as the model prices it: a target, or what a target is built on,
  // whose reading moved or did not - or not a target at all (`unpriced`).
  const targetRoute = (id, added, all) => {
    {
      const t = targetOf(id);
      // (A list's order is said as that: `stats (order)`, not `stats`.)
      const topsOf = (ps) => [...new Set(ps.map((x) => x.path.replace(/^([A-Za-z0-9_]+(\[[^\]]*\])?)(.*)$/, (m, top, _k, rest) => (rest === ' (order)' ? m : top))))];
      const pathList = (ps) => topsOf(ps).join(', ');
      // What the reader makes of paths it does not read whole: none of them,
      // or - what a unit inherits - the stats, flags and type a parent hands
      // down (damage.mjs mergedStats, mergedFlags, mergedType), not its
      // skills or its script.
      const notReadSaid = (ps) => {
        const part = ps.filter((x) => /^inherit(\[|$| \()/.test(x.path)), none = ps.filter((x) => !/^inherit(\[|$| \()/.test(x.path));
        const pron = (xs) => (topsOf(xs).length === 1 ? 'it' : 'them');
        const handed = 'the stats, flags and type a parent hands down, not its skills or its script';
        if (!part.length) return `the bench's target reader (damage.mjs) does not read ${pron(none)} and the game may`;
        if (!none.length) return `the bench's target reader (damage.mjs) reads ${pron(part)} only in part - ${handed} - and the game may read the rest`;
        return `the bench's target reader (damage.mjs) reads ${pathList(part)} only in part - ${handed} - and the rest not at all, and the game may read them`;
      };
      const mv = moves();
      // Each moved path of the row, as a hit on the target takes it
      // (pathClass): what the reader reads, what is known to touch no hit,
      // and what neither.
      const paths = all ?? (added ? addedPaths(id) : null);
      const cls = paths?.map((x) => ({ x, c: pathClass(id, x) })) ?? null;
      const unread = cls?.filter((e) => e.c === 'unread').map((e) => e.x) ?? null;
      // Without the reader every target's item says so - one routed by its
      // paths, and one carried as a new row or by the rows' own census.
      const failed = mv && !mv.byReader && mv.why ? `; routed by its paths - the bench's target reader could not be built ${mv.why}` : '';
      const failedCarried = mv && !mv.byReader && mv.why ? `; routed without the reader's reading - the bench's target reader could not be built ${mv.why}` : '';
      // A row that carries a moved reading: in-game, saying what the reader
      // reads otherwise now and of which target - and, on the target's own
      // row, what else moved that the reader does not read.
      const carried = mv?.carriers.get(id) ?? [];
      if (carried.length) {
        const own = carried.find((e) => e.how === 'own');
        const others = carried.filter((e) => e.how !== 'own');
        const parts = [];
        // What else moved on the row that the reader does not read - whether
        // or not the row is a target itself - is said, and re-measured on
        // every priced target the row reaches: a parent's stat line reaches
        // every heir without a line of that attribute (damage.mjs
        // mergedStats, DataCache.initUnits), not only the heirs whose
        // reading moved. (Not on a new row: its paths are the row itself.)
        const unreadHere = unread?.length && !(own && own.delta[0].field === 'new') ? unread : null;
        const unreadSaid = unreadHere ? `${listed(topsOf(unreadHere), 6)} moved: ${notReadSaid(unreadHere)}` : '';
        if (own) parts.push(`${own.delta[0].field === 'new' ? own.delta[0].text : movedText(own.delta)}${own.heirs.length ? ` - its immunity is a census of its heirs, and ${own.heirs.length} of them changed (${listed(own.heirs)})` : ''}${unreadSaid ? ` - and ${unreadSaid}` : ''}`);
        if (others.length) parts.push(`${others.length === 1 ? 'a target built on it reads otherwise' : `${others.length} targets built on it read otherwise`} - ${others.slice(0, 4).map((e) => `${e.target}${unitName(e.target)}: ${deltaText(e.delta)}`).join('; ')}${others.length > 4 ? `; and ${others.length - 4} more` : ''}`);
        if (!own && unreadSaid) parts.push(unreadSaid);
        const reach = unreadHere ? [...(targets().direct.has(id) ? [id] : []), ...(targets().base.get(id) ?? [])] : [];
        const whom = [...new Set([...(own ? [id] : []), ...others.map((e) => e.target), ...reach])];
        return ['in-game', `unit ${id}${unitName(id)}: ${t ?? 'a target the model prices'} - ${parts.join('; and ')}: re-measure ${whom.length === 1 ? whom[0] : listed(whom)} on this build${failedCarried}`, 'target'];
      }
      const under = mv?.under.get(id) ?? [];
      // ...a moved reading this row's change did not make: read again with
      // its old row put back, the target reads as it does now.
      const notBy = under.filter((e) => e.by == null).map((e) => e.target), carriedElse = under.filter((e) => e.by != null).map((e) => e.target);
      const counted = mv?.censusHeirs.get(id) ?? [];
      const heirOf = mv?.heirMoves?.get(id) ?? [];
      const said = [
        carriedElse.length ? `the reading of ${listed(carriedElse)}, built on it, moved - said on ${carriedElse.length === 1 ? 'its' : 'their'} own item` : '',
        notBy.length ? `the reading of ${listed(notBy)}, built on it, moved, and not by this row - read again with its old row put back, ${notBy.length === 1 ? 'it reads' : 'they read'} as now; said on ${notBy.length === 1 ? 'its' : 'their'} own item` : '',
        counted.length ? `one of the heirs ${listed(counted)} ${counted.length === 1 ? 'takes its' : 'take their'} immunity from as a census, which flipped - said once, on ${counted.length === 1 ? 'that item' : 'those items'}` : '',
        heirOf.length ? `${added ? 'a new heir' : 'an heir'} of ${listed(heirOf)}, a priced target whose reading moved with it - said once, on ${heirOf.length === 1 ? 'its' : 'their'} own item` : '',
      ].filter(Boolean).join('; ');
      // An unread path is re-measured on every priced target it reaches -
      // the target itself, or the targets built on this row - whatever the
      // reader says: the reader not reading it is no evidence the game does
      // not. A note only when every path is read (and no reading moved) or
      // known inert, which the note says, with what the claim was held to.
      const head = `unit ${id}${unitName(id)}: `;
      const inertAttrs = [...new Set((cls ?? []).filter((e) => e.c === 'read' || e.c === 'inert').flatMap((e) => statAttrs(id, e.x.path) ?? []))].filter((a) => knownInert().inert.has(a));
      const gateSaid = knownInert().gate && inertAttrs.some((a) => knownInert().healthPool?.has(a)) ? ` - ${knownInert().gate}` : '';
      const inertSaid = (inertAttrs.length
        ? `; ${inertAttrs.join(', ')} ${inertAttrs.length === 1 ? 'is' : 'are'} no input of a hit on it: ${[...new Set(inertAttrs.map((a) => knownInert().inert.get(a)))].join('; ')}${gateSaid}${knownInert().held ? ` - ${knownInert().held}` : ''}`
        : '')
        + (cls?.some((e) => e.c === 'order') ? '; the order of its stat lines moved, which the game does not read: it keeps one line per attribute in each mode and takes each by its attribute (damage.mjs mergedStats, as DataCache.initUnits\' closure does, which refuses a second)' : '')
        + (cls?.some((e) => e.c === 'texts') ? `; ${pathList(cls.filter((e) => e.c === 'texts').map((e) => e.x))} moved, which is a text-only parent's alone: it hands down names and descriptions, never a number (DataCache.initUnits' closure jumps past its numeric merge, as damage.mjs mergedStats does)` : '');
      // The row itself when src/ names it, AND every priced target built on
      // it: an unread line on a named target that others inherit reaches
      // them too (W_Base's heirs W_Base_Small, _Big and _Elite).
      const whom = t ? [...new Set([...(targets().direct.has(id) ? [id] : []), ...(targets().base.get(id) ?? [])])] : [];
      // An attribute the model states is no input of a hit, which this
      // build's data or bytecode reads where one lands, says what reads it.
      const vetoSaid = (ps) => [...new Set(ps.flatMap((x) => statAttrs(id, x.path) ?? []))].filter((a) => knownInert().vetoedBy?.has(a))
        .map((a) => `; ${a} is read where a hit lands on this build: ${knownInert().vetoedBy.get(a)}`).join('');
      const remeasure = (ps) => ['in-game', `${head}${t} - ${ps.length ? `${pathList(ps)} moved on a target the model prices; ${notReadSaid(ps)}` : 'what moved cannot be told'} - re-measure ${whom.length === 1 ? whom[0] : listed(whom)} on this build${said ? `; ${said}` : ''}${failed}${vetoSaid(ps)}`, 'target'];
      if (mv?.byReader) {
        // The reader read every priced target on both sides, and none built
        // on this row reads otherwise for it: true by construction - of what
        // the reader reads.
        if (t) {
          if (!unread || unread.length) return remeasure(unread ?? []);
          // (A path the reader reads is named whole: it reads the heroic
          // table of a unit's props, not its props.)
          const read = [...new Set(cls.filter((e) => e.c === 'read').map((e) => (READER_PATHS.test(e.x.path) ? e.x.path : topsOf([e.x])[0])))];
          const byReader = read.length ? `the bench's target reader (damage.mjs) reads ${read.join(', ')}, and no priced target's reading by it moved` : 'nothing the bench\'s target reader (damage.mjs) reads moved';
          return ['none', `${head}${t} - ${added ? 'a new row' : `moved ${pathList(paths)}`}; ${under.length ? said : `${byReader}${said ? ` (${said})` : ''}`}${inertSaid}`, 'target'];
        }
      } else if (t) {
        if (all && !all.some((x) => MITIGATION.test(x.path) && !['order', 'texts'].includes(pathClass(id, x))) && !critterMoved(id)) {
          if (unread.length) return remeasure(unread);
          return ['none', `${head}${t} - and nothing its mitigation is read from moved (${pathList(all)} only)${said ? `; ${said}` : ''}${inertSaid}${failed}`, 'target'];
        }
        return ['in-game', `${head}${t} - its mitigation is read from this row${added ? '' : ' and it moved'}: re-measure it on this build${failed}`, 'target'];
      }
      // Not "a foe": the training dummies and the ally dummy land here too.
      const wasBoss = mv?.left?.has(id) ? '; it was one of the reader\'s heroic bosses on the old rows and is none on these - the model prices it in Heroic no more' : '';
      return ['none', `unit ${id}${unitName(id)}: not a target the model prices - none is it or inherits from it, and nothing a player owns summons it (\`--target ${id}\` reads its row as it stands)${said ? `; ${said}` : ''}${wasBoss}`, 'unpriced'];
    }
  };
  // Every other sheet's row.
  const otherRoute = (sheet, id, added, needs, why) => {
    // A move set is a player's when a weapon type names it (itemType.moveSet,
    // which the catalog reads) or a class does (unit.moveSetBase on the class
    // chain); the preview build's Heavy and Ursid are named by foes alone.
    if (sheet === 'moveSet' && reach) {
      const player = [], foes = [];
      for (const t of newRows('itemType')?.values() ?? []) if (t.moveSet === id) player.push(`itemType ${t.id}`);
      for (const u of newRows('unit')?.values() ?? []) if (u.moveSetBase === id) (reach.onClassChain(u.id) ? player : foes).push(`unit ${u.id}`);
      if (!player.length) {
        return ['none', `no weapon type a player wields and no class names this move set${foes.length ? ` - only foes do (${foes.slice(0, 3).join(', ')}${foes.length > 3 ? `, and ${foes.length - 3} more` : ''})` : ''}; the model prices a player's swings`];
      }
      return [needs, `${why} (${player.slice(0, 3).join(', ')}${player.length > 3 ? ', ...' : ''})`];
    }
    if (sheet === 'item' && kindOfItem) {
      const k = kindOfItem(newRows('item')?.get(id));
      if (k.kind === 'pointer') return ['none', `not worn - it names skill ${k.skill} (props.ref.skill), and that row is what a number depends on; it has its own item when it changed`];
      if (k.kind === 'consumable') {
        return ['model', `not worn, so there is no wearer to SHEET-check: a consumable carrying ${[k.stats.length ? `affixes on ${[...new Set(k.stats)].join(', ')}` : '', k.statuses.length ? `status ${[...new Set(k.statuses)].join(', ')}` : ''].filter(Boolean).join(' and ')} - it reaches a sheet only as a prebuff a snapshot may show`];
      }
      if (k.kind === 'other') return ['none', `not wearable combat gear (${k.type ?? 'no type'}): no slot the model fills, no affixes, no status - nothing a number depends on`];
      // Worn from a level no character reaches on this build: the catalog
      // offers a piece only from the level it is worn from (wearLevel), and
      // the cap is the data's own MaxLevel. 84 of the preview build's SHEET
      // items sat at 30 to 50 under a cap of 28. The update that raises the
      // cap over it lists it (below, "the level cap rose").
      if (k.kind === 'gear') {
        const lvl = wearLevel(newRows('item')?.get(id));
        let cap = null;
        try { cap = cdb.constant('MaxLevel'); } catch { /* no such constant: no cap to hold it to */ }
        if (typeof lvl === 'number' && typeof cap === 'number' && lvl > cap) {
          return ['none', `worn from level ${lvl}, above the level cap (MaxLevel ${cap}) - no character can wear it on this build; the update that raises MaxLevel to ${lvl} or above lists it as a SHEET check`];
        }
      }
    }
    if (sheet === 'constant' && src && !named(id)) {
      const token = added ? clusterOf(id) : null;
      if (token) return ['model', `a constant of a system nothing reads ("${token}" arrived across several sheets) - no formula of the model consumes it yet; read the system`];
      return ['none', 'a constant nothing in src/ quotes - no formula of the model consumes it'];
    }
    return [needs, why];
  };

  for (const [sheet, d] of Object.entries(diff.sheets)) {
    if (d.newlyTracked) {
      items.push({ kind: 'sheet-newly-tracked', id: sheet, needs: 'none', why: `${d.added.length} rows recorded for the first time - nothing to validate, --accept starts tracking them` });
      continue;
    }
    const cosmetic = new Set(d.cosmeticOnly ?? []);
    // A stored fingerprint from before the second hash has one hash per row,
    // and a renamed skill moves that as surely as a new coefficient does. The
    // routing stays what the row would earn if a number moved - it cannot be
    // lowered on a guess - but the sentence must not state as fact what this
    // report cannot tell: against a July copy of the data, 9 of the 85 skill
    // rows it said "steps/effects/vars moved" of had changed in texts and
    // visuals alone. With the old rows in hand the paths say what moved, and
    // nothing is hedged.
    const blind = (item) => {
      if (d.coreKnown === false && !item.paths) {
        item.why = `changed - whether in a number or only in its texts and visuals, the stored fingerprint cannot say (it predates the second hash; --against <an older data.cdb> tells). Routed as if a number did: ${item.why}`;
      }
      return item;
    };
    for (const id of d.changed) {
      if (sheet === 'skill' && folded.has(id)) continue;
      if (cosmetic.has(id)) {
        items.push({ kind: `${sheet}-changed`, id, needs: 'none', why: 'only its texts, names or visuals changed, or the index of an enum it stores - nothing a number depends on' + devNote(id) });
      } else if (pathsOf(sheet, id)?.length === 0) {
        // Both rows in hand, and decoded the way the second hash decodes
        // them they differ in no path: the hash moved on how the row was
        // written (its keys in another order, an empty list written or left
        // out - a stored table hashed by an older recipe sees both).
        items.push({ kind: `${sheet}-changed`, id, needs: 'none', why: 'the old and the new row differ in no path once texts and visuals are left out - the row was written another way (its keys in another order, or an empty list written or left out), nothing a number depends on' + devNote(id) });
      } else if (sheet === 'unit' && reach?.isClass(id)) {
        items.push(blind(withPaths({ kind: 'unit-changed', id, needs: 'model', why: 'a player class row - class skills, base stats or talent trees moved; the talents are listed separately when the fingerprint holds them' }, sheet, id)));
      } else {
        const [needs, why, role] = route(sheet, id, false);
        const item = { kind: `${sheet}-changed`, id, needs: isDev(id) ? 'none' : needs, why: why + devNote(id), ...(role ? { role } : {}) };
        const p = pathsOf(sheet, id);
        // A row that moved in NOTHING but a flags or enum column is not a
        // SHEET check: the check compares numbers and a flag is not one. What
        // it needs is someone reading what the flag gates.
        const flagOnly = !!p?.length && p.every((x) => x.gained || x.lost);
        if (flagOnly && item.needs === 'sheet') {
          const flipped = p.flatMap((x) => [...x.gained, ...x.lost]);
          const unread = flipped.filter((x) => !named(x));
          item.needs = 'model';
          item.why = !src ? 'only a flag moved, which a SHEET check cannot see - read what it gates'
            : unread.length
              ? `only a flag moved, which a SHEET check cannot see - and src/ never quotes ${unread.join(', ')}: read what it gates`
              : 'only a flag moved, which a SHEET check cannot see - the readers decode it by name, so re-run verify on a build that uses it';
        } else if (!p && item.needs === 'sheet' && (d.flagOnly ?? []).includes(id)) {
          // No old rows to read the flag off, but the hashes say that much.
          item.needs = 'model';
          item.why = 'only a flag or an enum value moved (no number did), which a SHEET check cannot see - --against <an older data.cdb> names which; read what it gates';
        }
        if (p?.length) { item.paths = p; item.why = `${describePaths(p)} - ${item.why}`; }
        // A row the routing itself calls a note stays as worded: "nothing a
        // number depends on" holds whatever moved in it.
        items.push(needs === 'none' ? item : blind(item));
      }
    }
    for (const id of d.added) {
      if (sheet === 'skill' && folded.has(id)) continue;
      const [needs, why, role] = route(sheet, id, true);
      items.push({ kind: `${sheet}-added`, id, needs: isDev(id) ? 'none' : needs, why: `new row - ${why}${devNote(id)}`, ...(role ? { role } : {}) });
    }
    for (const id of d.removed) {
      const at = citedAt(stated, id);
      items.push(at
        ? { kind: `${sheet}-removed`, id, needs: 'model', why: `a row the model cites no longer exists - ${at.join(', ')}` }
        : { kind: `${sheet}-removed`, id, needs: 'none', why: stated ? 'gone, and nothing in the source or the living docs names it' : 'a row the model may cite no longer exists' });
    }
  }
  // THE LEVEL CAP ROSE. Gear worn from above the old cap was a note on the
  // build it arrived on, and nothing else ever raises it: an update that
  // lifts MaxLevel and leaves those rows alone names the constant and no
  // piece. So every gear row worn from a level the new cap reaches and the
  // old one did not is listed here - once: a row with an item of its own in
  // this list already is routed by it. The old cap from the old rows, else
  // from the stored fingerprint (`levelCap`).
  const capItem = items.find((x) => x.kind === 'constant-changed' && x.id === 'MaxLevel');
  if (capItem) {
    let capNow = null, capWas = null;
    try { capNow = cdb.constant('MaxLevel'); } catch { /* no such constant */ }
    try { capWas = oldCdb?.constant?.('MaxLevel') ?? null; } catch { /* no such constant in the old rows */ }
    if (typeof capWas !== 'number') capWas = typeof diff.levelCap?.was === 'number' ? diff.levelCap.was : null;
    if (typeof capNow === 'number' && typeof capWas === 'number') {
      if (capNow > capWas && kindOfItem) {
        const own = new Set(items.filter((x) => /^item-/.test(x.kind)).map((x) => x.id));
        const reached = [];
        for (const row of newRows('item')?.values() ?? []) {
          if (kindOfItem(row).kind !== 'gear') continue;
          const at = wearLevel(row);
          if (typeof at !== 'number' || at <= capWas || at > capNow) continue;
          reached.push(row.id);
          if (own.has(row.id)) continue;
          items.push({ kind: 'item-within-cap', id: row.id, needs: isDev(row.id) ? 'none' : 'sheet',
            why: `worn from level ${at}, which MaxLevel ${capWas} -> ${capNow} now reaches: no character could wear it on the build it arrived on, so no SHEET check has covered it - SHEET check on a wearer ${ON_THIS_BUILD}, or the bake log after one login${devNote(row.id)}` });
        }
        capItem.why += `; it makes ${reached.length} gear row${reached.length === 1 ? '' : 's'} wearable (worn from level ${capWas + 1} to ${capNow})${reached.length ? ', each listed on its own' : ''}`;
      }
    } else if (typeof capNow === 'number') {
      capItem.why += '; which gear it makes wearable cannot be told - the old cap is on record nowhere here (--against <an older data.cdb> names it)';
    }
  }

  // A priced target whose reading moved with no changed row of its own, and
  // no changed row it inherits from whose change explains it, to say so: an
  // archetype whose census of heirs flipped - one item, here, never one per
  // heir - or a reading what else moved under it moved: heirs that arrived or
  // left, what summons it; or something the reader reads that this cannot
  // name. The changed rows it inherits from that do not explain it are said.
  if (unitMoved.size || unitGone.size || Object.values(diff.sheets?.statusType ?? {}).some((x) => Array.isArray(x) && x.length)) {
    for (const e of moves()?.extra ?? []) {
      const c = e.causes ?? {};
      const plural = (xs, one, many) => `${xs.length === 1 ? one : many} ${listed(xs)}`;
      const causes = [
        c.heirsIn?.length ? plural(c.heirsIn, 'a new heir,', 'new heirs,') : '',
        c.heirsOut?.length ? plural(c.heirsOut, 'an heir gone,', 'heirs gone,') : '',
        c.summonedBy?.length ? `summoned now by ${listed(c.summonedBy)}` : '',
        c.notSummonedBy?.length ? `no longer summoned by ${listed(c.notSummonedBy)}` : '',
      ].filter(Boolean);
      const ancs = e.unexplained ?? [];
      const notAnc = ancs.length ? `; the changed row${ancs.length === 1 ? '' : 's'} it inherits from (${listed(ancs)}) ${ancs.length === 1 ? 'does' : 'do'} not explain it - read again with ${ancs.length === 1 ? 'its' : 'each one\'s'} old row put back, it still reads so` : '';
      // Joined the heroic bosses with no row of its own changed: what the
      // reader takes a heroic boss from moved elsewhere (the Heroic heroicOf
      // reads, the decode of its table).
      if (e.joined) {
        items.push({ kind: 'target-reading-changed', id: e.target, needs: 'in-game', role: 'target',
          why: `unit ${e.target}${unitName(e.target)}: ${targetOf(e.target) ?? 'a target the model prices'} - ${movedText(e.delta)}, and no row of its own changed: its Heroic opened in what the reader takes a heroic boss from (sources.mjs heroicOf, the decode of its heroic loot table): re-measure it on this build` });
        continue;
      }
      items.push({ kind: 'target-reading-changed', id: e.target, needs: 'in-game', role: 'target',
        why: `unit ${e.target}${unitName(e.target)}: ${targetOf(e.target) ?? 'a target the model prices'} - ${movedText(e.delta)} - `
          + (e.heirs.length
            ? `an archetype, whose immunity the reader takes from a census of its heirs, and ${e.heirs.length} of them changed (${listed(e.heirs)}); said once, here, not on each heir${notAnc}`
            : causes.length
              ? `not by a row of its own: what moved under it is ${causes.join('; ')} (an archetype is read off its heirs, a summon at its summoner's level)${notAnc}`
              : `and no row of its own${ancs.length ? '' : ' or of what it inherits'} changed${notAnc}: something else the reader reads moved (a summoner's level, a status type, the name of a flag)`)
          + ': re-measure it on this build' });
    }
  }
  // A unit that left as an heir of a priced target whose reading moved with
  // it says so (its removal item, above).
  if (unitGone.size) {
    for (const [h, ts] of moves()?.heirMoves ?? []) {
      const gone = items.find((x) => x.kind === 'unit-removed' && x.id === h);
      if (gone) gone.why += `; an heir of ${listed(ts)}, a priced target whose reading moved with it - said once, on ${ts.length === 1 ? 'its' : 'their'} own item`;
    }
  }
  // THE TARGET READER FAILED: when it could not be built on a side, no
  // priced target's reading was compared, and every target was routed by its
  // paths and the rows' census - said once, as model work (the reader is the
  // model's), naming the targets so routed; each of their items says so too.
  // After every pass that builds it: a removed heir alone builds it there.
  // What to do depends on the side that failed.
  if (movesMemo && !movesMemo.byReader && movesMemo.why) {
    const routed = items.filter((x) => /^unit-/.test(x.kind) && x.role === 'target').map((x) => x.id);
    const advice = movesMemo.failedOn === 'old-laid'
      ? 'the old rows may not fit this install\'s other sheets: compare with --against a kept install of the old build, which brings its own'
      : movesMemo.failedOn === 'old' ? 'the reader cannot read the old build\'s rows: compare with --against a kept install it can read'
        : 'make the reader read this build, then run bench update again';
    items.push({ kind: 'target-reader-failed', id: 'buildCombat', needs: 'model', targets: routed,
      why: `the bench's target reader (damage.mjs buildCombat) could not be built ${movesMemo.why} - no priced target's reading was compared, and ${routed.length
        ? `the ${routed.length} priced target${routed.length === 1 ? '' : 's'} with a changed row (${listed(routed)}) ${routed.length === 1 ? 'was' : 'were'} routed by ${routed.length === 1 ? 'its' : 'their'} paths and the rows' own census instead`
        : 'no priced target has a changed row: what moved under them was read off the rows\' own census instead'}; ${advice}` });
  }

  // A talent whose skill row is new too is one thing to read: it is said on
  // the skill's own item (the preview build listed each of its 88 new
  // talents twice). One placed in a tree from a row that already existed
  // keeps an item of its own.
  const newSkillItem = new Map(items.filter((w) => (w.kind === 'script-added' || w.kind === 'skill-added') && w.needs !== 'none').map((w) => [w.id, w]));
  for (const [unit, d] of Object.entries(diff.talents ?? {})) {
    for (const s of d.added) {
      const own = newSkillItem.get(s);
      if (own) {
        own.why += ` - and a new talent in the ${unit} tree: read it, price it, and a dummy session if it is damage-bearing`;
        own.talentOf = [...(own.talentOf ?? []), unit];
        continue;
      }
      items.push({ kind: 'talent-added', id: `${unit}:${s}`, needs: 'model', why: `a new talent in the ${unit} tree - read it, price it, and a dummy session if it is damage-bearing` });
    }
    for (const s of d.removed) items.push({ kind: 'talent-removed', id: `${unit}:${s}`, needs: 'model', why: `a talent the ${unit} tree no longer offers - any build pinning it is illegal now` });
    for (const c of d.changed) items.push({ kind: 'talent-moved', id: `${unit}:${c.skill}`, needs: 'model', why: `tier:branch:max ${c.from} -> ${c.to} - the tier thresholds and the point budget the optimiser searches moved with it` });
  }
  for (const s of diff.othersChanged ?? []) {
    items.push({ kind: 'untracked-sheet-changed', id: s, needs: 'none', why: 'a sheet nothing in the bench reads changed - if a new system lives there, add it to SHEETS and read it' });
  }

  // THE SHAPE OF THE DATA. Names for the numbers a typeStr starts with, from
  // the game's own loader (columnTypesOf); a number alone where the bytecode
  // was not read.
  const typeNames = diff.columnTypes?.now ?? null;
  const typeLabel = (t) => {
    const m = /^(\d+)(?::(.*))?$/.exec(String(t ?? ''));
    if (!m) return t ? String(t) : 'none';
    const nm = typeNames?.[Number(m[1])];
    const rest = m[2] ? `:${m[2].length > 40 ? `${m[2].slice(0, 37)}...` : m[2]}` : '';
    return nm ? `${nm} (${m[1]}${rest})` : `${m[1]}${rest}`;
  };
  // A column's type as the rows use it: its own typeStr, or the one it
  // borrows (structRef).
  const effectiveType = (sheet, col) => {
    const c = cdb.sheets?.get?.(sheet)?.columns?.find((x) => x.name === col);
    if (!c) return null;
    return c.structRef ? String(borrowedDef(cdb, c.structRef)?.typeStr ?? '') : String(c.typeStr ?? '');
  };
  const isFormula = (t) => !!typeNames && /^TFormula$/.test(typeNames[Number(/^(\d+)/.exec(String(t ?? ''))?.[1] ?? -1)] ?? '');
  // WHO READS A SHEET'S COLUMNS: the bench, when the sheet is one it reads
  // (SHEETS) - or when a column of such a sheet borrows the definition
  // (structRef): a change under types@props@skillVal is a change to
  // skill@steps.duration and range, a loop's tick, a projectile's radius.
  const readSheet = (name) => SHEETS.includes(String(name).split('@')[0]);
  const structRefs = [];
  for (const [name, s] of cdb.sheets ?? []) for (const c of s.columns ?? []) if (c.structRef) structRefs.push({ at: `${name}.${c.name}`, sheet: name, ref: c.structRef });
  const borrowersOf = (sheet, col) => structRefs
    .filter((b) => b.ref === `${sheet}@${col}` || b.ref === sheet || sheet.startsWith(`${b.ref}@`))
    .filter((b) => readSheet(b.sheet)).map((b) => b.at);
  const readerOf = (sheet, col = '') => (readSheet(sheet) ? { read: true, via: [] } : (() => { const via = borrowersOf(sheet, col); return { read: via.length > 0, via }; })());
  const viaText = (r) => (r.via.length ? ` (borrowed by ${r.via.slice(0, 3).join(', ')}${r.via.length > 3 ? `, and ${r.via.length - 3} more` : ''})` : '');
  // A column on a sheet the readers do not read names an item or a loot
  // table: the search (sources.mjs) follows every such reference column on
  // its own.
  const namesItems = (sheet, col) => /^6:(item|lootTable)$/.test(effectiveType(sheet, col) ?? '');
  // ...anywhere in a sheet, its nested sheets included.
  const namesItemsAny = (sheet) => [...(cdb.sheets ?? [])].some(([name, s]) => (name === sheet || name.startsWith(`${sheet}@`))
    && (s.columns ?? []).some((c) => namesItems(name, c.name)));
  // WHERE ITEMS COME FROM: the sheets sources.mjs reads (sourcesSheets) are
  // not "read by nothing" - the search takes its sources from them. What it
  // reads of such a sheet, and why (sourcesReads): a column BY NAME - one of
  // a merchant's line it takes by name (sources.mjs SHOP_LINE_READS: item,
  // cost, level and conds), the NPC who sells (`npc.unit`), a release gate
  // (releaseStatus and heroicReleaseStatus, judged on every sheet's rows);
  // a loot-table reference, followed as a source wherever it stands; an item
  // reference on a line that hands the item over (sources.mjs GIVES, by the
  // path walkRefs writes - an NPC's costume or a price is a mention, not a
  // source); and the line itself - any other column of a merchant's line is
  // the line's, a price, a limit or a condition the search does not read.
  // Any other column of it nobody reads.
  const fromSources = sourcesSheets(cdb);
  const topOf = (sheet) => String(sheet).split('@')[0];
  const onSheet = (sheet) => { const w = fromSources.get(topOf(sheet)); return w ? `on a sheet sources.mjs reads (where items come from: ${w})` : 'on a sheet nothing in the bench reads'; };
  const unreadCol = (sheet) => `${onSheet(sheet)}${fromSources.has(topOf(sheet)) ? ' - not a column it reads by name' : ''}`;
  // (A line's price list, `shop[i].cost[]`, is the line's too.)
  const shopLine = (sheet) => fromSources.has(topOf(sheet)) && /@shop(@|$)/.test(sheet);
  const andList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs.join(''));
  const lineReads = `sources.mjs reads ${andList(SHOP_LINE_READS)} by name`;
  // A column's path in a row of its top-level sheet, as walkRefs writes one
  // (`props.shop[0].item`), for GIVES: a list column takes an index.
  const pathShape = (sheet, col) => {
    const segs = String(sheet).split('@');
    const path = [];
    for (let k = 1; k < segs.length; k++) {
      const c = cdb.sheets?.get?.(segs.slice(0, k).join('@'))?.columns?.find((x) => x.name === segs[k]);
      const t = String((c?.structRef ? borrowedDef(cdb, c.structRef)?.typeStr : c?.typeStr) ?? '');
      path.push(`${segs[k]}${t === '8' ? '[0]' : ''}`);
    }
    return [...path, col].join('.');
  };
  // 'name', 'loot', 'gives', 'line' (a merchant's line, not by name), or null.
  // (`type` is the column's type on the side that has it: a sheet whose last
  // item or loot-table reference left is one the search read until now.)
  const sourcesReads = (sheet, col, type = null) => {
    const t = String(type ?? effectiveType(sheet, col) ?? '');
    if (!fromSources.has(topOf(sheet)) && !/^6:(item|lootTable)$/.test(t)) return null;
    if ((/@shop$/.test(sheet) && SHOP_LINE_READS.includes(col)) || col === 'releaseStatus' || col === 'heroicReleaseStatus' || (/@npc$/.test(sheet) && col === 'unit')) return 'name';
    if (t === '6:lootTable') return 'loot';
    if (t === '6:item' && GIVES.test(pathShape(sheet, col))) return 'gives';
    return shopLine(sheet) ? 'line' : null;
  };
  const onLine = (sheet) => (shopLine(sheet) ? ' on a merchant\'s line' : '');
  const readsWhat = (how, sheet) => ({
    name: `a column sources.mjs reads by name${onLine(sheet)}`,
    loot: `a loot-table reference${onLine(sheet)}, which sources.mjs follows as a source`,
    gives: 'an item reference on a line that hands the item over (sources.mjs GIVES)',
    line: `a column of a merchant's line (${lineReads}, not this)`,
  })[how];
  // Where a column stands, for a note: a sheet nothing reads, or one the
  // search reads, and then what the search makes of the column - never "not a
  // column it reads by name" of one it does.
  const colSaid = (sheet, col, type = null) => {
    const how = sourcesReads(sheet, col, type);
    return how ? `${onSheet(sheet)} - ${readsWhat(how, sheet)}` : unreadCol(sheet);
  };
  const topNew = new Set(diff.othersAdded ?? []);

  // Top-level sheets that arrived or left. Read from the lists of sheets both
  // fingerprints keep, so this holds against any stored fingerprint.
  for (const s of diff.othersAdded ?? []) {
    const refs = (cdb.sheets?.get?.(s)?.columns ?? []).filter((c) => namesItems(s, c.name)).map((c) => c.name);
    items.push({ kind: 'sheet-added', id: s, needs: 'model',
      why: `a new top-level sheet in data.cdb (${(cdb.sheets?.get?.(s)?.lines ?? []).length} rows) - a new system: read what it holds and what reads it`
        + (refs.length ? `; it names items or loot tables (${refs.join(', ')}), and the search follows those on its own - look at what it offers now` : '') });
  }
  for (const s of diff.othersRemoved ?? []) {
    const at = citedAt(stated, s);
    items.push({ kind: 'sheet-removed', id: s, needs: at ? 'model' : 'none', why: at ? `a top-level sheet is gone from data.cdb, and the source names it - ${at.join(', ')}` : 'a top-level sheet is gone from data.cdb, and nothing in the source names it' });
  }
  // The column types the loader knows.
  for (const t of diff.columnTypes?.added ?? []) {
    const users = [];
    for (const [name, s] of cdb.sheets ?? []) for (const c of s.columns ?? []) if (typeNames?.[Number(/^(\d+)/.exec(effectiveType(name, c.name) ?? '')?.[1] ?? -1)] === t) users.push(`${name}.${c.name}`);
    items.push({ kind: 'loader-type-added', id: t, needs: 'model',
      why: `the game's data loader knows a new column type (${t}) - a column of it holds values no reader here was written for; ${users.length ? `${users.length} column${users.length === 1 ? '' : 's'} use${users.length === 1 ? 's' : ''} it: ${users.slice(0, 4).join(', ')}` : 'no column uses it yet'}` });
  }
  for (const t of diff.columnTypes?.removed ?? []) items.push({ kind: 'loader-type-removed', id: t, needs: 'model', why: 'the game\'s data loader no longer knows this column type - every typeStr after it is renumbered' });

  // Schema: the readers decode enum and flags columns by NAME, so a case none
  // of src/ names is invisible to them until someone reads what it does. A
  // column on a cosmetic path - visuals, sounds, models, icons - is a note:
  // nothing in it can move a number. A column on a sheet the readers do not
  // read is a note too, unless it names items or loot tables, is a new
  // column on a merchant's line, or is a column of a merchant's line or one
  // sources.mjs reads (sourcesReads) that left, changed its type or turned
  // optional - each said as what it is to the search.
  const COSMETIC = /(^|[@.])(visuals?|gfx|fxs?|sounds?|anims?|models?|prefabs?|icons?|colou?rs?|texts?|camRumble|bellFx|linkFx)([@.]|$)/i;
  const cosmetic = (path) => COSMETIC.test(path) || /^(gameTerm|color|icon|gameBeat|text|faction)([@.]|$)/.test(path);
  const schemaItem = (kind, id, needs, why) => items.push(cosmetic(id)
    ? { kind, id, needs: 'none', why: `cosmetic path - ${why}` }
    : { kind, id, needs, why });
  const sch = diff.schema ?? { sheets: {}, customTypes: {} };
  for (const [sheet, d] of Object.entries(sch.sheets ?? {})) {
    const top = sheet.split('@')[0];
    // The new top-level sheet has its item above; its nested sheets are part of it.
    if (topNew.has(top)) continue;
    const r = readerOf(sheet);
    if (d.newSheet) {
      if (r.read) schemaItem('schema-sheet-added', sheet, 'model', `a new nested sheet with columns ${d.added.join(', ')}${viaText(r)} - read what drives it before trusting rows that set it`);
      else {
        const refs = d.added.filter((c) => namesItems(sheet, c));
        schemaItem('schema-sheet-added', sheet, refs.length ? 'model' : 'none', refs.length
          ? `a new nested sheet naming items or loot tables (${refs.join(', ')}) - the search (sources.mjs) follows those on its own: look at what it offers now`
          : `a new nested sheet ${onSheet(sheet)}, with columns ${d.added.join(', ')}`);
      }
      continue;
    }
    if (d.goneSheet) {
      // A merchant's lines, or what handed items out, gone: the search had
      // its sources there.
      const gave = shopLine(sheet) || d.removed.some((c) => sourcesReads(sheet, c, d.removedTypes?.[c]));
      schemaItem('schema-sheet-removed', sheet, r.read || gave ? 'model' : 'none', r.read ? `a nested sheet the readers may walk no longer exists${viaText(r)}`
        : gave ? `a nested sheet sources.mjs took sources from no longer exists (${shopLine(sheet) ? 'a merchant\'s lines' : 'it named what hands an item out'}) - what only it handed out has no source left: look at what the search offers now`
          : `a nested sheet ${onSheet(sheet)} no longer exists`);
      continue;
    }
    for (const col of d.added) {
      const t = effectiveType(sheet, col);
      const rc = readerOf(sheet, col);
      if (rc.read) {
        schemaItem('schema-column-added', `${sheet}.${col}`, 'model', `${isFormula(t) ? `a formula column (${typeLabel(t)}): its values are expressions, not numbers; ` : ''}a column the readers never consume (${typeLabel(t)})${viaText(rc)} - read what it drives before trusting rows that set it`);
      } else if (shopLine(sheet)) {
        // Where a new way to buy is most likely to land: the merchants' lines.
        schemaItem('schema-column-added', `${sheet}.${col}`, 'model', `a new column on a merchant's line (${typeLabel(t)}) - a price, a limit or a condition a purchase may be held to; ${sourcesReads(sheet, col, t) === 'name' ? 'sources.mjs reads it by name' : `${lineReads}, not this`}${namesItems(sheet, col) ? ' (it does follow the reference on its own, as a source)' : ''}: read what it holds before trusting what the search says a merchant sells`);
      } else if (namesItems(sheet, col)) {
        schemaItem('schema-column-added', `${sheet}.${col}`, 'model', `a new place an item or a loot table is named (${typeLabel(t)}) - the search (sources.mjs) follows every such column on its own: look at what it offers now, and read what the column means (a price, a condition, a gift)`);
      } else if (sourcesReads(sheet, col, t) === 'name') {
        // A release gate, or the NPC who sells, arriving where the search
        // reads such a column on every row that holds one.
        schemaItem('schema-column-added', `${sheet}.${col}`, 'model', `a new column (${typeLabel(t)}) ${colSaid(sheet, col, t)} - it judges it on every row that holds it: look at what the search offers now`);
      } else {
        schemaItem('schema-column-added', `${sheet}.${col}`, 'none', `a new column (${typeLabel(t)}) ${colSaid(sheet, col, t)}`);
      }
    }
    for (const col of d.removed) {
      const rc = readerOf(sheet, col);
      const used = rc.read && columnRead(col);
      const bySources = rc.read ? null : sourcesReads(sheet, col, d.removedTypes?.[col]);
      const offered = 'what it offered through it has no source there now: look at what the search offers, and read what took its place';
      schemaItem('schema-column-removed', `${sheet}.${col}`, used || bySources ? 'model' : 'none', used ? 'a column the readers may consume no longer exists'
        : bySources === 'name' ? `a column sources.mjs reads by name${onLine(sheet)} no longer exists - what it read there reads nothing now: look at what the search offers, and read what took its place`
          : bySources === 'loot' ? `a loot-table reference sources.mjs followed as a source${onLine(sheet)} no longer exists - ${offered}`
            : bySources === 'gives' ? `an item reference on a line that handed the item over (sources.mjs GIVES) no longer exists - ${offered}`
              : bySources === 'line' ? `a column of a merchant's line no longer exists (${lineReads}, and it is none of them) - a price, a limit or a condition a purchase was held to may have left with it: read what took its place`
                : rc.read ? 'a column no longer exists, and nothing in src/ reads it' : `a column no longer exists ${unreadCol(sheet)}`);
    }
    for (const p of d.props ?? []) {
      const where = p.key === 'dataFiles';
      // A prop of a kind no record held before: model work on a sheet the
      // readers or the search read, a note elsewhere.
      const unseen = !SHEET_PROPS.includes(p.key);
      schemaItem('schema-sheet-changed', `${sheet} ${p.key}`, (where && (r.read || namesItemsAny(sheet) || fromSources.has(top))) || (unseen && (r.read || fromSources.has(top))) ? 'model' : 'none',
        `${p.key} ${p.from ?? 'none'} -> ${p.to ?? 'none'}${where ? ' - where the sheet\'s rows live moved (the level files hold rows of sheets that say so)' : ''}${unseen ? ' - a kind of sheet prop nothing here knows: read what it says of the sheet\'s rows' : ''}${r.read ? '' : ` (${onSheet(sheet)})`}`);
    }
    for (const c of d.changed) {
      // A borrowed type that moved is reported once, where it is defined,
      // with every column that borrows it named - not again on each of them.
      if (c.attr === 'type' && c.via) {
        const at = c.via.lastIndexOf('@');
        if ((sch.sheets?.[c.via.slice(0, at)]?.changed ?? []).some((x) => x.col === c.via.slice(at + 1) && !x.attr)) continue;
      }
      const rc = readerOf(sheet, c.col);
      if (!rc.read) {
        const kind = c.attr ? 'schema-column-changed' : c.casesAdded ? 'schema-enum-changed' : 'schema-type-changed';
        // A column sources.mjs reads that turned optional, or whose type
        // moved - the readers' own rule for a column they read - and any
        // column of a merchant's line, worded as what it is to the search.
        const optional = c.attr === 'opt' && c.to === true;
        const retyped = c.attr === 'type' || c.attr === 'structRef' || (!c.attr && !c.casesAdded);
        const how = optional || retyped ? sourcesReads(sheet, c.col) ?? (retyped && c.attr !== 'structRef' ? sourcesReads(sheet, c.col, c.from) : null) : null;
        if (how) {
          schemaItem(kind, `${sheet}.${c.col}`, 'model', optional
            ? `rows may leave it out now (opt ${c.from ?? 'none'} -> true): ${how === 'name' ? `sources.mjs reads it by name${onLine(sheet)}, and a reader that takes it for present reads nothing there - the rows that dropped it are what to look at`
              : how === 'line' ? `${readsWhat(how, sheet)} - a price, a limit or a condition the rows that dropped it no longer state`
                : `${readsWhat(how, sheet)} - the rows that dropped it hand nothing out through it`}`
            : `${c.attr === 'structRef' ? `it borrows another definition now (${c.from ?? 'its own'} -> ${c.to ?? 'its own'})` : `column type ${typeLabel(c.from)} -> ${typeLabel(c.to)}`} - ${readsWhat(how, sheet)}: read what its values are now`);
          continue;
        }
        // A kind of column key nothing here knows, on a sheet the search
        // reads: model work - it may be a price's currency, a limit, a gate.
        const unseen = c.attr && c.attr !== 'type' && !COLUMN_ATTRS.includes(c.attr);
        schemaItem(kind, `${sheet}.${c.col}`, unseen && fromSources.has(top) ? 'model' : 'none',
          `${c.attr && c.attr !== 'type' ? `${c.attr} ${c.from ?? 'none'} -> ${c.to ?? 'none'}` : c.casesAdded ? [c.casesAdded.length ? `gained ${c.casesAdded.join(', ')}` : '', c.casesRemoved.length ? `lost ${c.casesRemoved.join(', ')}` : ''].filter(Boolean).join('; ') || 'cases moved' : `column type ${typeLabel(c.from)} -> ${typeLabel(c.to)}`}${unseen ? ' - a kind of column key nothing here knows' : ''} ${colSaid(sheet, c.col)}${unseen && fromSources.has(top) ? ': read what it says of the rows before trusting what the search makes of them' : ''}`);
        continue;
      }
      const borrowed = c.attr === 'type' ? ` (borrowed from ${c.via ?? 'another column'})` : '';
      if (c.attr && c.attr !== 'type') {
        // What else a column says about its rows.
        const read = columnRead(c.col);
        let needs = 'none', why;
        if (c.attr === 'opt') {
          const optional = c.to === true;
          needs = optional && read ? 'model' : 'none';
          why = optional ? `rows may leave it out now (opt ${c.from ?? 'none'} -> true)${read ? ': a reader that takes it for present reads nothing there - the rows that dropped it are notes, not changes' : ', and nothing in src/ reads it'}`
            : `rows must hold it now (opt ${c.from} -> ${c.to ?? 'none'})`;
        } else if (c.attr === 'structRef') {
          needs = read ? 'model' : 'none';
          why = `it borrows another definition now (${c.from ?? 'its own'} -> ${c.to ?? 'its own'})${read ? '' : ', and nothing in src/ reads it'}`;
        } else if (c.attr === 'kind') {
          needs = read && (c.from === 'script' || c.to === 'script') ? 'model' : 'none';
          why = `kind ${c.from ?? 'none'} -> ${c.to ?? 'none'}`;
        } else if (c.attr === 'defaultValue') {
          why = `defaultValue ${c.from ?? 'none'} -> ${c.to ?? 'none'} - what the editor writes into a new row; the readers read what each row holds`;
        } else if (!COLUMN_ATTRS.includes(c.attr)) {
          // A kind of column key nothing here knows, on a column the readers
          // read: what it says of the rows is unread.
          needs = 'model';
          why = `${c.attr} ${c.from ?? 'none'} -> ${c.to ?? 'none'} - a kind of column key nothing here knows, on a column the readers read: read what it says of the rows before trusting what they make of them`;
        } else {
          why = `${c.attr} ${c.from ?? 'none'} -> ${c.to ?? 'none'}`;
        }
        schemaItem('schema-column-changed', `${sheet}.${c.col}`, needs, why + viaText(rc));
      } else if (c.casesAdded) {
        const read = columnRead(c.col);
        const unread = c.casesAdded.filter((x) => !named(x));
        const shifted = c.shifted ?? [];
        const parts = [];
        if (c.casesAdded.length) {
          parts.push(`gained ${c.casesAdded.join(', ')}`
            + (!src ? ' (src/ not scanned)'
              : !read ? ' (a column nothing in src/ reads - nothing in the model depends on it)'
              : unread.length ? ` (never quoted in src/: ${unread.join(', ')})` : ' (every new case is quoted in src/)'));
        }
        if (c.casesRemoved.length) parts.push(`lost ${c.casesRemoved.join(', ')}`);
        if (c.reordered) parts.push('cases REORDERED - only a by-name decode survives that');
        else if (shifted.length) parts.push(`INDEX SHIFT: ${shifted.join(', ')} kept their names and changed their numbers - every row storing one changed with it, and only a by-name decode survives that`);
        const needs = (read && unread.length) || c.casesRemoved.length || c.reordered || shifted.length ? 'model' : 'none';
        schemaItem('schema-enum-changed', `${sheet}.${c.col}`, needs, parts.join('; ') + borrowed + viaText(rc));
      } else {
        // A formula column's values are source text the game evaluates.
        const formula = isFormula(c.to) ? 'now a formula column: its values are expressions, not numbers - a reader that takes them for numbers reads them wrong; ' : '';
        schemaItem('schema-type-changed', `${sheet}.${c.col}`, 'model', `${formula}column type ${typeLabel(c.from)} -> ${typeLabel(c.to)}${borrowed}${viaText(rc)}`);
      }
    }
  }
  // What the stored record could not compare: one item, model work - the
  // --against run it names compares it, and the next --accept records the
  // whole schema, after which it never arises again. (`acceptCloses`: the
  // accept is what settles it, so a ledger of open work does not carry it.)
  const unc = uncomparedSchema(diff, cdb);
  if (unc) {
    const ev = unc.accessors.length
      ? `; generated accessors changed: a column was likely added or removed there - ${unc.accessors.slice(0, 8).map((a) => `${a.sheet} (${a.from === a.to ? `${a.to} methods, another set` : `${a.from} -> ${a.to} methods`})`).join(', ')}${unc.accessors.length > 8 ? `, and ${unc.accessors.length - 8} more` : ''}`
      : '';
    items.push({ kind: 'schema-uncompared', id: 'schema', needs: 'model', acceptCloses: true, uncompared: sch.uncompared, ...(unc.accessors.length ? { accessors: unc.accessors } : {}),
      why: `the stored schema record ${unc.text}${ev}` });
  }
  // data.cdb's own top level: a key beside sheets and customTypes.
  for (const k of sch.root?.added ?? []) items.push({ kind: 'schema-root-added', id: k, needs: 'model', why: 'data.cdb gained a top-level key beside its sheets and custom types - nothing here reads it: read what the game does with it' });
  for (const k of sch.root?.removed ?? []) items.push({ kind: 'schema-root-removed', id: k, needs: 'none', why: 'a top-level key of data.cdb is gone - nothing here read it' });
  for (const k of sch.root?.changed ?? []) items.push({ kind: 'schema-root-changed', id: k, needs: 'none', why: 'a top-level key of data.cdb beside its sheets changed - nothing here reads it' });

  // VALUES THE READERS CANNOT READ. A step's duration, range, tick, radius or
  // count is a TDynamic column (its own type, or one borrowed from
  // types@props@skillVal): a number, or the name of one of the skill's vars,
  // which the readers look up (damage.mjs skillVal). Anything else - a
  // formula's text, a name the skill has no var for - is read as the
  // column's fallback without a word, so it is said here. A step column that
  // turned into a formula column is said the same way. Only what this data
  // brought: nothing when data.cdb is the stored side's, and with the old rows
  // in hand not a value the old row held at the same place.
  const valueAt = (row, path) => path.split(/\.|(?=\[)/).reduce((v, k) => {
    if (v == null) return undefined;
    const m = /^\[(\d+)\]$/.exec(k);
    return m ? v[Number(m[1])] : v[k];
  }, row);
  const standing = (x) => {
    const o = oldRows('skill')?.get(x.id);
    return !!o && JSON.stringify(valueAt(o, x.path)) === JSON.stringify(x.value);
  };
  const shapes = diff.cdbChanged === false ? [] : unreadableValues(cdb, typeNames)
    .map((v) => ({ ...v, rows: v.rows.filter((x) => !standing(x)) })).filter((v) => v.rows.length);
  for (const v of shapes) {
    const shown = v.rows.slice(0, 4).map((x) => `${x.id} ${x.path} ${JSON.stringify(x.value)}`).join('; ');
    const n = `${v.rows.length} value${v.rows.length === 1 ? '' : 's'}`;
    items.push({ kind: 'data-shape', id: v.column, needs: 'model',
      why: v.formula ? `a formula column the readers take for numbers (${typeLabel(v.type)}): ${v.rows.length} values - ${shown}`
        : v.rule === 'number'
          ? `${n} the reader takes for a number only (${v.reader ?? 'no reader here resolves a var name in this column'}) - a var name or anything else there is read as nothing, not as the var's value: ${shown}${v.rows.length > 4 ? ', ...' : ''}`
          : `${n} the readers cannot read (a number, or the name of a var holding one on the skill or on a skill that names it - ${v.rule === 'skillVal' ? 'damage.mjs skillVal' : v.reader} - and anything else is read as the column's fallback): ${shown}${v.rows.length > 4 ? ', ...' : ''}` });
  }
  for (const [type, d] of Object.entries(sch.customTypes ?? {})) {
    const unread = (d.added ?? []).map((x) => x.replace(/\(.*$/, '')).filter((x) => !named(x));
    items.push({
      kind: d.newType ? 'schema-customtype-added' : d.goneType ? 'schema-customtype-removed' : 'schema-customtype-changed',
      id: type,
      needs: unread.length || d.goneType || (d.removed ?? []).length ? 'model' : 'none',
      why: [
        d.added?.length ? `gained ${d.added.join(', ')}` : '',
        d.removed?.length ? `lost ${d.removed.join(', ')}` : '',
        unread.length ? `never quoted in src/: ${unread.join(', ')}` : '',
      ].filter(Boolean).join('; ') || 'changed',
    });
  }

  // The level files (sources.mjs prefabRecord): what decides whether the
  // search offers an item - a release gate, a merchant's list, a chest's
  // table - and what data.cdb does not hold. Nothing in the model is written
  // for any one of them: the readers follow the rows, so the work is to look
  // at what the search offers now, knowing which way each gate went. Each is
  // a model item, so it is SHOWN - a note is not printed, and saying nothing
  // of these is what the record exists to stop. (The one note: the status
  // enum renumbered with no new case, which the by-name decode absorbs.)
  const pf = diff.prefabs;
  if (pf?.unread && pf.unread.was && !pf.unread.now) {
    items.push({ kind: 'prefabs-unread', id: 'the level files', needs: 'model',
      why: `the accepted build's were read and this install's cannot be (${pf.unread.nowWhy ?? 'no reason given'}) - so no gate, merchant or chest in them is judged: nothing is withheld and every Heroic-only source is "not judged"; fix the read before trusting what the search offers` });
  }
  if (pf && !pf.unknown) {
    const since = pf.since ? ` (diffed against the accepted build's level files of ${String(pf.since).slice(0, 10)}: the copy it is diffed against holds none)` : '';
    const label = (rowKey) => (pf.names?.[rowKey] ? `${pf.names[rowKey]} (${rowKey})` : rowKey);
    const followed = '. Nothing in the model is written for it (the readers follow the row): look at what the search offers now - the withheld line of `bench optimize` - before accepting';
    // A dungeon's bosses, as the loot side places them: the units with a
    // heroic loot table whose spawner sits in the level of that activity row
    // - and, the other way, every dungeon a boss stands in.
    let dungeons = null;
    const dungeonMap = () => {
      if (!dungeons) {
        dungeons = { byRow: new Map(), byUnit: new Map() };
        try {
          const src = buildSources(cdb);
          for (const u of cdb.lines('unit')) {
            if (!u.props?.heroicLootTable) continue;
            for (const l of src.heroicOf(u.id).levels ?? []) {
              const k = `activity:${l.activity}`;
              const row = dungeons.byRow.get(k) ?? dungeons.byRow.set(k, []).get(k);
              if (!row.some((b) => b.unit === u.id)) row.push({ unit: u.id, name: u.texts?.name ?? u.id });
              (dungeons.byUnit.get(u.id) ?? dungeons.byUnit.set(u.id, new Set()).get(u.id)).add(k);
            }
          }
        } catch { /* data with no units or no level files: no bosses to name */ }
      }
      return dungeons;
    };
    const baseOf = (rowKey) => rowKey.split(' @ ')[0];
    const bossesOf = (rowKey) => {
      const list = (dungeonMap().byRow.get(baseOf(rowKey)) ?? []).map((b) => b.name);
      return list.length ? `its boss${list.length === 1 ? '' : 'es'} ${list.join(', ')}` : '';
    };
    // A row's gate in one side's record: the case name, or undefined when the
    // row states no such column (a key that carries its file is matched too).
    const gateIn = (gates, rowBase, col) => {
      if (!gates) return undefined;
      const exact = gates[`${rowBase} ${col}`];
      if (exact !== undefined) return exact;
      const k = Object.keys(gates).find((x) => x.startsWith(`${rowBase} @ `) && x.endsWith(` ${col}`));
      return k ? gates[k] : undefined;
    };
    // checkStatus's table, by name: an empty status is open; an index the enum
    // does not name ("#3") or a name the table has no rule for is not judged.
    const judge = (v) => (v === '(none)' ? true : releaseStatusOpens(v));
    const UNJUDGED = 'a status the reader has no rule for: a single one stops the whole level-file read from being judged, and nothing is withheld until the game\'s status check is read for it';
    // Is Heroic open for a boss on one side of the diff, as sources.mjs
    // heroicOf decides it: open when ANY dungeon it stands in declares a
    // Heroic the status check opens AND is open by its own releaseStatus (a
    // row that states none is). 'none' when no dungeon of it declares a
    // Heroic: the reader then does not judge its Heroic drops at all.
    const heroicState = (gates, rowBases) => {
      let declared = false, unjudged = false;
      for (const rb of rowBases) {
        const he = gateIn(gates, rb, 'heroicReleaseStatus');
        if (he === undefined) continue;
        declared = true;
        const st = gateIn(gates, rb, 'releaseStatus');
        const h = judge(he), s = st === undefined ? true : judge(st);
        if (h === true && s === true) return true;
        if (h == null || s == null) unjudged = true;
      }
      return !declared ? 'none' : unjudged ? null : false;
    };
    // Why a dungeon's Heroic is shut on the new side: the gate that refuses it.
    const refusedBy = (rowBase) => {
      const he = gateIn(pf.gatesNow, rowBase, 'heroicReleaseStatus'), st = gateIn(pf.gatesNow, rowBase, 'releaseStatus');
      if (he !== undefined && judge(he) === false) return `its heroicReleaseStatus is ${he}`;
      if (st !== undefined && judge(st) === false) return `its own releaseStatus is ${st}, which the status check refuses as well`;
      return 'it declares no Heroic';
    };
    const dungeonName = (rowBase) => pf.names?.[rowBase] ?? rowBase;
    // What a gate that moved on a dungeon's activity row does to its Heroic,
    // judged as the reader judges it: both gates of the row, and every other
    // dungeon its bosses stand in.
    const heroicEffect = (rowKey) => {
      const rb = baseOf(rowKey);
      const bosses = dungeonMap().byRow.get(rb) ?? [];
      const subjects = bosses.length
        ? bosses.map((b) => {
          const rows = [...(dungeonMap().byUnit.get(b.unit) ?? [rb])];
          return { name: b.name, rows, was: heroicState(pf.gatesWas, rows), now: heroicState(pf.gatesNow, rows) };
        })
        : [{ name: null, rows: [rb], was: heroicState(pf.gatesWas, [rb]), now: heroicState(pf.gatesNow, [rb]) }];
      if (subjects.some((s) => s.now === null)) return UNJUDGED;
      const opened = (s) => s.now === true && s.was !== true;
      const shut = (s) => s.now !== true && s.was === true;
      if (subjects.every(opened)) return 'the game\'s status check opens it: what its bosses drop on Heroic is offered at the level cap, and they count among the heroic targets';
      if (subjects.every((s) => shut(s) && s.now === false)) return 'the game\'s status check refuses it: what its bosses drop on Heroic alone is withheld, and they are no heroic target';
      const said = subjects.map((s) => {
        const who = s.name ?? 'its Heroic';
        if (opened(s)) return `${who}: opened - what it drops on Heroic is offered at the level cap`;
        if (shut(s)) {
          return s.now === 'none' ? `${who}: no dungeon of it declares a Heroic any more, so what it drops on Heroic is no longer judged`
            : `${who}: shut - what it drops on Heroic alone is withheld`;
        }
        if (s.now === true) {
          const others = s.rows.filter((r) => r !== rb && heroicState(pf.gatesNow, [r]) === true).map(dungeonName);
          return `${who}: open before and after${others.length ? ` - the Heroic of ${others.join(', ')} keeps it open` : ''}`;
        }
        return `${who}: shut before and after - ${refusedBy(rb)}`;
      });
      const moved = subjects.filter((s) => opened(s) || shut(s)).length;
      return `${!moved ? 'nothing the search offers changes' : moved === subjects.length ? 'what the search offers changes' : 'what the search offers changes for some of its bosses only'}: ${said.join('; ')}`;
    };
    // Which way a gate went, by the table the reader judges it by.
    const verdict = (row, col, v) => {
      if (col === 'heroicReleaseStatus') return heroicEffect(row);
      const open = v === undefined ? true : judge(v);
      if (open == null) return UNJUDGED;
      const own = open ? 'open: what this row sells, holds or hands out counts as a source'
        : 'shut on the build Steam ships: what only this row hands out is withheld';
      // On a dungeon's activity row this column is the Heroic's gate too.
      const heroicRow = gateIn(pf.gatesNow, baseOf(row), 'heroicReleaseStatus') !== undefined
        || gateIn(pf.gatesWas, baseOf(row), 'heroicReleaseStatus') !== undefined;
      return heroicRow ? `${own}; and it gates the Heroic of ${dungeonName(baseOf(row))} as well - ${heroicEffect(row)}` : own;
    };
    const gate = (key) => {
      const at = key.lastIndexOf(' ');
      const row = key.slice(0, at), col = key.slice(at + 1);
      if (col !== 'heroicReleaseStatus') return { row, col, what: `${label(row)}, ${col}` };
      const b = bossesOf(row);
      const inside = [pf.names?.[row] ? row : '', b].filter(Boolean).join(', ');
      return { row, col, what: `the Heroic of ${pf.names?.[row] ?? row}${inside ? ` (${inside})` : ''}` };
    };
    for (const c of pf.gates.changed) {
      const g = gate(c.key);
      items.push({ kind: 'prefab-gate-moved', id: c.key, needs: 'model', why: `${g.what}: ${c.from} -> ${c.to}, ${verdict(g.row, g.col, c.to)}${followed}${since}` });
    }
    for (const c of pf.gates.added) {
      const g = gate(c.key);
      items.push({ kind: 'prefab-gate-added', id: c.key, needs: 'model', why: `${g.what}: a new gate in the level files, ${c.to} - ${verdict(g.row, g.col, c.to)}${followed}${since}` });
    }
    for (const c of pf.gates.removed) {
      const g = gate(c.key);
      items.push({ kind: 'prefab-gate-removed', id: c.key, needs: 'model', why: `${g.what}: the level files state no such gate any more (it read ${c.from}) - the row or its status is gone, and it is judged as a row that states none: ${verdict(g.row, g.col, undefined)}${followed}${since}` });
    }
    const lines = (v) => Number(String(v).split(':')[0]);
    for (const c of pf.shops.changed) {
      items.push({ kind: 'prefab-shop-changed', id: c.key, needs: 'model',
        why: `${label(c.key)} sells ${lines(c.from) === lines(c.to) ? `the same number of lines (${lines(c.to)}) with other items, prices or levels` : `${lines(c.to)} lines where it sold ${lines(c.from)}`} - a shop line is a source the search counts${followed}${since}` });
    }
    for (const c of pf.shops.added) items.push({ kind: 'prefab-shop-added', id: c.key, needs: 'model', why: `${label(c.key)}: a new merchant in the level files, ${lines(c.to)} lines - each a source the search counts${followed}${since}` });
    for (const c of pf.shops.removed) items.push({ kind: 'prefab-shop-removed', id: c.key, needs: 'model', why: `${label(c.key)} is gone from the level files (it sold ${lines(c.from)} lines) - what only it sold has no source left${followed}${since}` });
    for (const k of ['changed', 'added', 'removed']) {
      for (const c of pf.levels[k]) {
        items.push({ kind: `prefab-level-${k}`, id: c.key, needs: 'model',
          why: (k === 'removed' ? 'a level the search read is gone from the level files'
            : k === 'added' ? 'a level the search had not read: new rows that name loot tables, items or units'
              : `the loot tables, items or units its rows name, the templates it places or its activities changed (${lines(c.from)} -> ${lines(c.to)} entries)`)
            + ` - a chest, a reward or a boss's dungeon may have moved${followed}${since}` });
      }
    }
    const en = pf.statusEnum;
    // A key is a sheet and a column (`activity@props.releaseStatus`), recorded
    // for every sheet that has rows in the level files: it comes and goes with
    // the column AND with the sheet's rows there. The reader judges either
    // column on every sheet's rows (sources.mjs, the scan and each referrer's
    // gate), so a new one is judged at once - by case name.
    const sheetOf = (key) => key.split('@')[0];
    for (const col of en.added) {
      items.push({ kind: 'prefab-status-enum-changed', id: col, needs: 'model',
        why: `a release-status column appeared on ${sheetOf(col)}'s rows in the level files (the sheet gained the column, or its first rows there) - the reader judges it as it judges the others, by case name: check that its cases are the ones the game's status check is read for${since}` });
    }
    for (const col of en.removed) {
      items.push({ kind: 'prefab-status-enum-changed', id: col, needs: 'model',
        why: `no row of ${sheetOf(col)} in the level files carries this release-status column any more (the column left the sheet, or its rows left the level files) - a row that states no status is open, and the gates it carried are listed as removed${since}` });
    }
    for (const c of en.changed) {
      const unjudged = (c.casesAdded ?? []).filter((x) => releaseStatusOpens(x) == null);
      const parts = [];
      if (c.casesAdded?.length) parts.push(`gained ${c.casesAdded.join(', ')}${unjudged.length ? ` - the reader has no rule for ${unjudged.join(', ')}: a gate stating it stops the whole level-file read from being judged until the game's status check is read for it` : ''}`);
      if (c.casesRemoved?.length) parts.push(`lost ${c.casesRemoved.join(', ')}`);
      if (c.reordered) parts.push('cases REORDERED - the gates are decoded by name, so only the names count');
      else if (c.shifted?.length) parts.push(`INDEX SHIFT: ${c.shifted.join(', ')} kept their names and changed their numbers - decoded by name, the gates read as before`);
      if (!c.casesAdded) parts.push(`column type ${c.from} -> ${c.to}`);
      const needs = unjudged.length || c.casesRemoved?.length || !c.casesAdded ? 'model' : 'none';
      items.push({ kind: 'prefab-status-enum-changed', id: c.col, needs, why: parts.join('; ') + since });
    }
  }

  // New code. A class the model cites that grew or lost a method is a place
  // where a formula may have gained a branch; a class that arrived in a
  // package the model cites is a system to look at. Neither is priced by
  // anything yet, so the first is model work and the second a note.
  const cd = diff.code;
  if (cd && !cd.unknown) {
    for (const c of cd.changed) {
      if (!c.cited) continue;
      items.push({
        kind: 'code-class-changed', id: c.cls, needs: 'model',
        why: `a class the model cites: ${c.from} -> ${c.to} methods`
          + (c.methodsAdded?.length ? `, gained ${c.methodsAdded.join(', ')}` : '')
          + (c.methodsRemoved?.length ? `, lost ${c.methodsRemoved.join(', ')}` : '')
          + ' - read the new ones before trusting the formulas around them',
      });
    }
    for (const cls of cd.added) items.push({ kind: 'code-class-added', id: cls, needs: 'none', why: 'a class that did not exist on the accepted build, in a package the model cites - nothing reads it' });
    for (const cls of cd.removed) {
      const at = citedAt(stated, cls.split('.').pop().replace(/^\$/, ''));
      items.push({ kind: 'code-class-removed', id: cls, needs: at ? 'model' : 'none', why: at ? `a class the source names is gone - ${at.join(', ')}` : 'a class is gone, and nothing in the source names it' });
    }
  }
  return items;
}

// How the readers take the step columns that are TDynamic of their own, not
// typed skillVal: an effect's `duration` is the lifetime of the status it
// applies, a number or a vars key (skills.mjs, the effect route, resolved
// through varsOf); a projectile generation's `count` is a number and nothing
// else (damage.mjs, projectiles per hit, `g.count > 0`), so a var name there
// counts as no projectile at all. A TDynamic step column in neither list is
// held to the stricter rule, a number. The count's entry is held to
// damage.mjs itself by the suite (a skill of the install priced with its
// count moved into a var): when the reader comes to resolve a var name
// there, the suite fails until this says `vars: true`.
const STEP_DYNAMIC_READERS = {
  'skill@steps@effects.duration': { vars: true, reader: 'skills.mjs, the effect route (varsOf)' },
  'skill@steps@props@projectile@generation.count': { vars: false, reader: 'damage.mjs, projectiles per hit (`g.count > 0`)' },
};

// The step values the readers would read as their fallback without a word.
// Every column of a sheet under skill@steps whose type - its own, or the one
// it borrows - is the loader's TDynamic is held to the reader that reads it:
// a column typed skillVal (borrowed from types@props@skillVal) holds a number
// or the name of one of the skill's vars (damage.mjs skillVal looks it up
// there), and so does one whose reader resolves vars the same way
// (STEP_DYNAMIC_READERS); any other holds a number. A blank string is
// nothing. Anything else is listed, with `rule` saying which it was held to:
// a name the skill has no number for, a var name where a number is read, an
// object, a formula's text. A column of the loader's TFormula type is listed
// whole. `typeNames` is the loader's list (columnTypesOf); without it the
// columns are found by CastleDB's own number for Dynamic, 16.
export function unreadableValues(cdb, typeNames = null) {
  let skills;
  try { skills = cdb.lines('skill'); } catch { return []; }
  // A status reads the vars of what applies it (skills.mjs varsOf, by host):
  // a name counts when the row, or a skill row that names it, holds it.
  const ids = new Set(skills.map((s) => s.id));
  const varsFrom = new Map();
  const mentions = (v, out) => {
    if (typeof v === 'string') { if (ids.has(v)) out.add(v); return; }
    if (Array.isArray(v)) { for (const x of v) mentions(x, out); return; }
    if (v && typeof v === 'object') for (const k of Object.keys(v)) if (k !== 'texts') mentions(v[k], out);
  };
  for (const s of skills) {
    const names = Object.keys(s.vars ?? {}).filter((k) => typeof s.vars[k] === 'number');
    if (!names.length) continue;
    const named = new Set();
    mentions(s, named);
    for (const m of String(s.script ?? '').matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) if (ids.has(m[0])) named.add(m[0]);
    for (const id of named) if (id !== s.id) { const set = varsFrom.get(id) ?? varsFrom.set(id, new Set()).get(id); for (const n of names) set.add(n); }
  }
  const typeOf = (c) => (c.structRef ? String(borrowedDef(cdb, c.structRef)?.typeStr ?? '') : String(c.typeStr ?? ''));
  const nameOf = (t) => {
    const n = Number(/^(\d+)/.exec(t)?.[1] ?? -1);
    return typeNames ? typeNames[n] ?? null : n === 16 ? 'TDynamic' : null;
  };
  const found = new Map();
  // skillVal | vars | number - what the column is held to (above).
  const ruleOf = (sheet, c) => (/@skillVal$/.test(c.structRef ?? '') ? 'skillVal' : STEP_DYNAMIC_READERS[`${sheet}.${c.name}`]?.vars ? 'vars' : 'number');
  const bad = (sheet, c, row, path, value, formula) => {
    const k = `${sheet}.${c.name}`;
    const e = found.get(k) ?? found.set(k, { column: k, type: typeOf(c), formula, rule: formula ? null : ruleOf(sheet, c), reader: STEP_DYNAMIC_READERS[k]?.reader ?? null, rows: [] }).get(k);
    e.rows.push({ id: row.id, path, value });
  };
  const walk = (row, v, sheet, path) => {
    const s = cdb.sheets?.get?.(sheet);
    if (!s || !v || typeof v !== 'object') return;
    for (const c of s.columns ?? []) {
      const x = v[c.name];
      if (x == null) continue;
      const t = typeOf(c), name = nameOf(t);
      const sub = c.structRef ?? `${sheet}@${c.name}`;
      const p = path ? `${path}.${c.name}` : c.name;
      if (/^8(:|$)/.test(t) && Array.isArray(x)) { x.forEach((e, i) => walk(row, e, sub, `${p}[${i}]`)); continue; }
      if (/^17(:|$)/.test(t)) { walk(row, x, sub, p); continue; }
      if (!sheet.startsWith('skill@steps')) continue;
      if (name === 'TFormula') { bad(sheet, c, row, p, x, true); continue; }
      if (name !== 'TDynamic') continue;
      if (typeof x === 'number') continue;
      if (typeof x === 'string' && !x.trim()) continue;
      if (typeof x === 'string' && ruleOf(sheet, c) !== 'number' && (typeof row.vars?.[x] === 'number' || varsFrom.get(row.id)?.has(x))) continue;
      bad(sheet, c, row, p, x, false);
    }
  };
  for (const r of skills) walk(r, r, 'skill', '');
  return [...found.values()];
}

// A heuristic, and labelled as one: ids ADDED in the same patch that share a
// word across sheets are usually one feature arriving in pieces - an item
// type, an aptitude, a handful of constants and the skills that read them.
// Listing the clusters turns 300 rows into "a new system called X".
//
// Chosen GREEDILY: the largest cluster first, then its ids are taken out of
// every other one. Without that the list repeated the first system under its
// own suffixes ("tank", "support" and "nightling" were all infusion ids) and
// ranked one-word coincidences - three unrelated rows that share "shop" -
// above a seven-row rework.
//
// And a shared word is not yet a name. The ids are namespaced with
// underscores (Infusion_..., Dungeon_Heroic_..., Emote_..., Poison_Dose) and
// described in camelCase inside a segment (RotationSpeed, SparkCube): a word
// that only ever occurs INSIDE a segment is a description several unrelated
// rows happen to share. In the October 2026 build "speed" joined a status
// named "Pilgrim's Stride" (Pilgrims_FlaskSpeed_Status), a nameless
// SpeedBoost skill and two constants that are a bare float each
// (RotationSpeed, ModelScaleSpeed), and the work list then called the two
// constants "a system nothing reads". So a word names a cluster only when at
// least one of its ids carries it as a whole segment.
export function clusters(diff, { min = 3 } = {}) {
  const GENERIC = new Set(['status', 'skill', 'base', 'attack', 'area', 'passive', 'combo', 'craft', 'item',
    'summon', 'spawn', 'bonus', 'boss', 'multi', 'shot', 'wall', 'dance', 'high', 'low',
    'first', 'time', 'last', 'delete', 'test', 'trinket']);
  const tokensOf = (id) => String(id).split(/[_\s]+/)
    .flatMap((p) => p.split(/(?<=[a-z0-9])(?=[A-Z])/))
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 4 && !GENERIC.has(t) && !/^\d+$/.test(t));
  const namespaces = (id, token) => String(id).split(/[_\s]+/).some((p) => p.toLowerCase() === token);
  const byToken = new Map();
  for (const [sheet, d] of Object.entries(diff.sheets ?? {})) {
    if (d.newlyTracked) continue;
    for (const id of d.added ?? []) {
      for (const t of new Set(tokensOf(id))) {
        const m = byToken.get(t) ?? new Map();
        m.set(sheet, (m.get(sheet) ?? []).concat(id));
        byToken.set(t, m);
      }
    }
  }
  const sizeOf = (m) => [...m.values()].reduce((n, ids) => n + ids.length, 0);
  const out = [];
  for (;;) {
    let best = null;
    for (const [token, m] of byToken) {
      const rows = sizeOf(m);
      if (m.size < 2 || rows < min) continue;
      if (![...m.values()].some((ids) => ids.some((id) => namespaces(id, token)))) continue;
      if (!best || rows > best.rows || (rows === best.rows && m.size > best.m.size)) best = { token, m, rows };
    }
    if (!best) break;
    out.push({ token: best.token, sheets: Object.fromEntries([...best.m].map(([s, ids]) => [s, ids])), rows: best.rows });
    const taken = new Set([...best.m.entries()].flatMap(([s, ids]) => ids.map((id) => `${s}\u0000${id}`)));
    byToken.delete(best.token);
    for (const [token, m] of byToken) {
      for (const [s, ids] of m) {
        const left = ids.filter((id) => !taken.has(`${s}\u0000${id}`));
        if (left.length) m.set(s, left); else m.delete(s);
      }
      if (!m.size) byToken.delete(token);
    }
  }
  return out;
}

// Added items grouped by rarity and type: "116 Epic armour" reads better than
// 116 ids, and a whole tier arriving at once is the kind of change the rarity
// ceilings in the catalog are derived from.
export function addedItemsByKind(diff, cdb) {
  const groups = new Map();
  if (diff.sheets?.item?.newlyTracked) return [];
  const items = cdb.byId('item');
  for (const id of diff.sheets?.item?.added ?? []) {
    const it = items.get(id);
    const key = `${it?.rarity ?? '?'} ${it?.type ?? '?'}`;
    groups.set(key, (groups.get(key) ?? []).concat(id));
  }
  return [...groups].map(([kind, ids]) => ({ kind, ids })).sort((a, b) => b.ids.length - a.ids.length);
}

// --- the in-game half --------------------------------------------------------

// The last `session` row of a probe log, found from the END: the log is
// append-only across boots and patches (1.8 GB after a month), and the probe
// (schema v10 on) opens every boot's output with one row that says which
// hlboot.dat the rows below it were recorded against:
//
//   <ts_ms>,session,...,probe=v10;boot_bytes=<size>;boot_mtime_ms=<mtime>
//
// Returns where that row is and what it says, or - for a log written before
// the row existed - that there is none. `cap` bounds how far back a log
// without one is searched.
const SESSION_MARK = Buffer.from(',session,');
// The session row whose marker starts before byte `end` of an open log,
// searched backwards over at most `budget` bytes. `scanned` is what the
// search read, so a caller walking back row by row can keep one budget.
function sessionBefore(fd, size, end, budget, chunk) {
  const read = (from, to) => {
    const buf = Buffer.alloc(Math.max(0, to - from));
    readSync(fd, buf, 0, buf.length, from);
    return buf;
  };
  let pos = end, scanned = 0, carry = Buffer.alloc(0);
  while (pos > 0 && scanned < budget) {
    const n = Math.min(chunk, pos);
    pos -= n;
    // The first bytes of the chunk read before ride along, so a marker cut
    // by the chunk boundary is still one marker.
    const buf = Buffer.concat([read(pos, pos + n), carry]);
    scanned += n;
    const at = buf.lastIndexOf(SESSION_MARK);
    if (at >= 0) {
      const mark = pos + at;
      const head = read(Math.max(0, mark - 64), mark);
      const start = mark - (head.length - 1 - head.lastIndexOf(0x0a));
      const tail = read(mark, Math.min(size, mark + 4096));
      const nl = tail.indexOf(0x0a);
      const stop = nl < 0 ? size : mark + nl;
      const line = read(start, stop).toString('utf8').replace(/\r$/, '');
      return { size, found: true, scanned, offset: start, next: Math.min(size, stop + 1), line, ...parseSession(line) };
    }
    carry = buf.subarray(0, Math.min(SESSION_MARK.length - 1, n));
  }
  return { size, found: false, scanned, capped: pos > 0 };
}
export function lastSession(path, { cap = 256 * 1024 * 1024, chunk = 1 << 20 } = {}) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const { scanned, ...found } = sessionBefore(fd, size, size, cap, chunk);
    return found;
  } finally { closeSync(fd); }
}

// EVERY session row of a log the same cap reaches, the last one first. A log
// holds one per launch, and a build is recorded over many: on 2026-10-13 the
// live log held three rows naming the installed hlboot.dat - two driven
// sessions holding 91,298 hits and a login after them holding 540, fifteen
// of them the character's own - and reading the LAST one alone reported
// "3695 rows (540 hits)" for the build. `capped` says the walk stopped at the
// cap with the log not yet read to its start.
export function sessionRows(path, { cap = 256 * 1024 * 1024, chunk = 1 << 20 } = {}) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const sessions = [];
    let end = size, left = cap, capped = false;
    while (end > 0 && left > 0) {
      const { scanned, ...s } = sessionBefore(fd, size, end, left, chunk);
      left -= scanned;
      if (!s.found) { capped = !!s.capped; break; }
      sessions.push(s);
      end = s.offset;
    }
    if (end > 0 && left <= 0) capped = true;
    return { size, sessions, capped };
  } finally { closeSync(fd); }
}

function parseSession(line) {
  const fields = line.split(',');
  const out = { ts: Number(fields[0]) || null, probe: null, bootBytes: null, bootMtimeMs: null, bootUnreadable: false };
  for (const kv of String(fields[fields.length - 1] ?? '').split(';')) {
    const [k, v] = kv.split('=');
    if (k === 'probe') out.probe = Number(String(v).replace(/^v/, '')) || null;
    else if (k === 'boot_bytes') out.bootBytes = Number(v);
    else if (k === 'boot_mtime_ms') out.bootMtimeMs = Number(v);
    else if (k === 'boot' && v === 'unreadable') out.bootUnreadable = true;
  }
  return out;
}

// Rows from an offset to the end of a log (or to `to`): how many, and how
// many of them are hits. Counted, never loaded.
function countRows(path, from, to = Infinity) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return { rows: 0, inflict: 0 }; }
  try {
    const size = Math.min(fstatSync(fd).size, to);
    const HIT = Buffer.from(',inflict,');
    const buf = Buffer.alloc(1 << 20);
    let rows = 0, inflict = 0, tail = Buffer.alloc(0), last = 0x0a;
    for (let pos = from; pos < size;) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      const view = Buffer.concat([tail, buf.subarray(0, n)]);
      for (let i = tail.length; i < view.length; i++) if (view[i] === 0x0a) rows++;
      for (let i = view.indexOf(HIT); i >= 0; i = view.indexOf(HIT, i + 1)) if (i + HIT.length > tail.length) inflict++;
      tail = Buffer.from(view.subarray(Math.max(0, view.length - (HIT.length - 1))));
      last = buf[n - 1];
      pos += n;
    }
    // A final row with no newline yet is still a row.
    if (size > from && last !== 0x0a) rows++;
    return { rows, inflict };
  } finally { closeSync(fd); }
}

// One probe log against the boot it sits beside: is there a session row, was
// it written against THIS hlboot.dat, and is there anything after it.
function logEra(path, boot) {
  if (!existsSync(path)) return { exists: false };
  const st = statSync(path);
  const out = { exists: true, bytes: st.size, mtime: st.mtime, predatesBoot: !!(boot && st.mtime < boot.mtime) };
  const all = sessionRows(path);
  const s = all?.sessions[0];
  if (!s) { out.session = null; out.scanCapped = !!all?.capped; return out; }
  const isSameBytes = (x) => !!boot && x.bootBytes === boot.bytes;
  // The probe reads the file's mtime in whole seconds.
  const matches = (x) => isSameBytes(x) && x.bootMtimeMs != null && Math.abs(x.bootMtimeMs - boot.mtimeMs) < 2000;
  // The LAST session, and what follows its row - `rows` and `inflict` are its
  // own, as they always were.
  out.session = {
    ts: s.ts, probe: s.probe, bootBytes: s.bootBytes, bootMtimeMs: s.bootMtimeMs, bootUnreadable: s.bootUnreadable,
    sameBytes: isSameBytes(s), matchesBoot: matches(s), offset: s.offset, ...countRows(path, s.next),
  };
  // EVERY SESSION RECORDED ON THIS BOOT: walked back from the last row for as
  // long as each row names the installed hlboot.dat. The first that names
  // another file - or could not read one - ends the walk: what lies before it
  // was recorded on another build, or cannot be tied to this one, and a later
  // match does not vouch for it. Each session's rows run to the next session
  // row, so the total is theirs and no other build's.
  if (out.session.matchesBoot) {
    const run = [];
    for (const x of all.sessions) { if (!matches(x)) break; run.push(x); }
    const counted = run.map((x, i) => countRows(path, x.next, i === 0 ? Infinity : run[i - 1].offset));
    out.onBoot = {
      sessions: run.length,
      rows: counted.reduce((n, c) => n + c.rows, 0),
      inflict: counted.reduce((n, c) => n + c.inflict, 0),
      firstTs: run[run.length - 1].ts,
      // The walk reached the cap with every row so far a match: there may be
      // more of this boot's sessions further back than was read.
      capped: run.length === all.sessions.length && !!all.capped,
    };
  }
  return out;
}

// What the loader wrote about its last launch. hlx.log is rewritten per
// launch and is a few kilobytes: which mods loaded, how many hook targets
// were installed and which were refused, and whether its own bytecode reader
// could parse the boot it was started on.
function parseLoaderLog(text) {
  const out = { loaded: [], probe: null, hooks: null, refused: [], patched: 0, bootParse: null, complete: /\bboot complete\b/.test(text) };
  out.hlxBoot = /^\[hlx-boot\] ==== hlx-boot/m.test(text);
  for (const m of text.matchAll(/loadMod\(([^)]+)\) -> (true|false)/g)) out.loaded.push({ mod: m[1], ok: m[2] === 'true' });
  const probe = /^\[([\w.-]+)\] [^\n]*?: \1(?: v(\d+))? loaded/m.exec(text);
  if (probe) out.probe = { name: probe[1], version: probe[2] ? Number(probe[2]) : null };
  const hooks = /install: (\d+) of (\d+) hook target\(s\) installed/.exec(text);
  if (hooks) out.hooks = { installed: Number(hooks[1]), of: Number(hooks[2]) };
  for (const m of text.matchAll(/install_patch failed for (\S+)/g)) out.refused.push(m[1]);
  out.patched = [...text.matchAll(/PatchFunctionPrologue\(patch#\d+\): OK/g)].length;
  const parsed = /reflection_init_constructor_table: parsed '[^']*' and scanned[^\n]*? (\d+)\/(\d+) function\(s\) scanned/.exec(text);
  const failed = /hl_code_read\('[^']*'\) failed: (.+?) - /.exec(text);
  if (parsed) out.bootParse = { ok: true, functions: Number(parsed[2]) };
  else if (failed) out.bootParse = { ok: false, error: failed[1] };
  return out;
}

// The in-game half of the pipeline lives in the install's hlx/ folder: a
// loader DLL and its bytecode, a probe mod, and the logs they write. Whether
// that chain WORKS on this build is not something a version byte can say -
// the loader and the probe are loaded by the game's own VM, and on the first
// October 2026 launch HLB v4 files loaded on a v6 boot while seven hooks were
// refused for an unrelated reason. So this reads the evidence instead: what
// the loader logged about its last launch, and what each probe log says about
// the boot its last rows were recorded against. This looks, and says.
export function captureChain(gameDir, bootVersion = null, { functions = null } = {}) {
  const hlx = join(gameDir, 'hlx');
  if (!existsSync(hlx)) return { present: false };
  const versionOf = (p) => {
    try {
      const b = readFileSync(p).subarray(0, 4);
      return b[0] === 0x48 && b[1] === 0x4c && b[2] === 0x42 ? b[3] : null;
    } catch { return null; }
  };
  // The bytecode version of each part is kept as a fact and no longer as a
  // verdict.
  const parts = [];
  const loader = join(hlx, 'loader');
  if (existsSync(loader)) for (const f of readdirSync(loader)) if (f.endsWith('.hl')) parts.push({ what: 'loader', file: f, version: versionOf(join(loader, f)) });
  const mods = join(hlx, 'mods');
  if (existsSync(mods)) {
    for (const d of readdirSync(mods)) {
      const dir = join(mods, d);
      try {
        if (!statSync(dir).isDirectory()) continue;
        for (const f of readdirSync(dir)) if (f.endsWith('.hl')) parts.push({ what: `mod ${d}`, file: f, version: versionOf(join(dir, f)) });
      } catch { /* a file in mods/ is not a mod */ }
    }
  }
  const bootPath = join(gameDir, 'hlboot.dat');
  const bootStat = existsSync(bootPath) ? statSync(bootPath) : null;
  const boot = bootStat ? { bytes: bootStat.size, mtime: bootStat.mtime, mtimeMs: bootStat.mtimeMs } : null;
  const logs = join(hlx, 'logs');
  const logPath = join(logs, 'hlx.log');
  let log = null;
  if (existsSync(logPath)) {
    const st = statSync(logPath);
    // The tail is enough: the launch facts are its last lines.
    const text = readFileSync(logPath).subarray(Math.max(0, st.size - 4 * 1024 * 1024)).toString('utf8');
    log = { mtime: st.mtime, predatesBoot: !!(boot && st.mtime < boot.mtime), ...parseLoaderLog(text) };
    // The loader's own count of the boot's functions, against the reader's.
    log.sameFunctions = functions != null && log.bootParse?.ok ? log.bootParse.functions === functions : null;
  }
  const damage = logEra(join(logs, 'bench-probe.csv'), boot);
  const bake = logEra(join(logs, 'bench-probe-bakes.csv'), boot);
  // Logs renamed aside when a patch landed: evidence about another build,
  // kept beside the live ones.
  const archived = existsSync(logs)
    ? readdirSync(logs).filter((f) => /^bench-probe.*\.csv$/.test(f) && f !== 'bench-probe.csv' && f !== 'bench-probe-bakes.csv').sort()
    : [];
  // Rows in ANY session recorded on this boot: a launch that wrote its session
  // row and nothing else is not "nothing captured on this build" over a log
  // whose earlier sessions on the same boot hold ninety thousand hits.
  const onThisBoot = (era) => !!(era.exists && era.session?.matchesBoot && (era.onBoot?.rows ?? era.session.rows) > 0);
  return {
    present: true, parts, bootVersion, boot,
    bootMtime: boot?.mtime ?? null,
    // hlx-boot IS this DLL: it stands in for the game's std library and loads
    // the loader from there. Without it nothing in hlx/ runs.
    loaderDll: existsSync(join(gameDir, 'libhl64.dll')),
    log, lastLog: log?.mtime ?? null, logPredatesBoot: !!log?.predatesBoot,
    damage, bake, archived,
    // The two answers everything else is for.
    capturedOnThisBoot: onThisBoot(damage),
    bakedOnThisBoot: onThisBoot(bake),
  };
}

// The CAPTURE line of `bench update`, composed from that evidence: did the
// loader run on this boot and what did it refuse, does each log's last
// session row match THIS hlboot.dat, are there rows after it.
export function captureLine(chain) {
  if (!chain?.present) return { level: 'dim', text: 'no hlx/ in this install - the in-game half is not deployed here' };
  const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : 'never');
  const parts = [];
  let warn = false;
  const log = chain.log;
  if (!log) {
    parts.push(chain.loaderDll ? 'no hlx.log - the loader has not run in this install' : 'hlx-boot is not installed (no libhl64.dll) and has left no log');
    warn = true;
  } else if (log.predatesBoot) {
    parts.push(`the loader last ran ${day(log.mtime)}, before this hlboot.dat (${day(chain.boot?.mtime)}) - not launched on this build yet`
      + (chain.loaderDll ? '' : ', and hlx-boot is not installed now (no libhl64.dll)'));
    warn = true;
  } else {
    const said = [];
    if (log.bootParse && !log.bootParse.ok) { said.push(`its bytecode reader refused the boot (${log.bootParse.error})`); warn = true; }
    if (log.sameFunctions === false) { said.push(`it parsed ${log.bootParse.functions} functions where this boot has another count - a log about another boot`); warn = true; }
    for (const m of log.loaded.filter((x) => !x.ok)) { said.push(`${m.mod} failed to load`); warn = true; }
    if (log.probe) said.push(`${log.probe.name}${log.probe.version ? ` v${log.probe.version}` : ''} loaded`);
    else if (!log.loaded.some((x) => x.ok)) { said.push('no mod loaded'); warn = true; }
    if (log.hooks) {
      said.push(`${log.hooks.installed} of ${log.hooks.of} hooks installed`);
      if (log.hooks.installed < log.hooks.of) warn = true;
    }
    if (log.refused.length) {
      said.push(`${log.refused.length} hook${log.refused.length > 1 ? 's' : ''} refused (${log.refused.slice(0, 4).join(', ')}${log.refused.length > 4 ? ', ...' : ''})`);
      warn = true;
    }
    if (!log.complete) { said.push('the log stops before "boot complete"'); warn = true; }
    parts.push(`the loader ran on this boot (${day(log.mtime)}): ${said.join(', ') || 'it logged nothing about mods or hooks'}`
      + (chain.loaderDll ? '' : '; hlx-boot is not installed now (no libhl64.dll)'));
    if (!chain.loaderDll) warn = true;
  }
  const era = (what, e) => {
    if (!e.exists) return `no ${what} log`;
    if (!e.session) return `${what} log has no session row${e.scanCapped ? ' in its last 256 MB' : ''} (written by a probe older than v10), last written ${day(e.mtime)}${e.predatesBoot ? ', before this boot' : ''}`;
    const s = e.session;
    const counted = (c) => `${c.rows} row${c.rows === 1 ? '' : 's'}${what === 'damage' ? ` (${c.inflict} hits)` : ''}`;
    // Several sessions on this boot: the total is the evidence the build
    // has, and the last session's own count is what the line used to print
    // alone ("3695 rows (540 hits)" over a log holding 91,838 hits).
    if (s.matchesBoot && e.onBoot?.sessions > 1) {
      return `${what} log: ${counted(e.onBoot)} over ${e.onBoot.sessions} sessions recorded on this hlboot.dat`
        + `${e.onBoot.capped ? ' in its last 256 MB' : ''}, ${counted(s)} of them since the last session row`;
    }
    if (s.matchesBoot) return `${what} log: ${counted(s)} since a session row that matches this hlboot.dat`;
    if (s.bootUnreadable) return `${what} log: its last session row could not read hlboot.dat, so nothing ties its ${s.rows} rows to this build`;
    return `${what} log: its last session row was written against ${s.sameBytes ? 'a hlboot.dat of this size but another date' : 'another hlboot.dat'} (${s.bootBytes} bytes, ${day(s.bootMtimeMs)})${s.sameBytes ? ' - the same build only if Steam merely re-verified the file' : ''}`;
  };
  parts.push(era('bake', chain.bake));
  parts.push(era('damage', chain.damage));
  if (!chain.capturedOnThisBoot) { parts.push('nothing captured in combat on this build yet'); warn = true; }
  if (chain.archived.length) parts.push(`${chain.archived.length} earlier log${chain.archived.length > 1 ? 's' : ''} renamed beside them`);
  return { level: warn ? 'warn' : 'ok', text: parts.join('; ') };
}

// --- what was accepted, and where that is written ----------------------------

export function fingerprintPath(repoRoot) {
  return join(repoRoot, 'model', 'fingerprint.json');
}

export function loadFingerprint(repoRoot) {
  const p = fingerprintPath(repoRoot);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

// The three facts every command header needs - when, and the two hashes - in
// a file of their own. The fingerprint is half a megabyte and ships nowhere:
// neither the zip nor the exe carried model/, so `acceptedBuild` answered null
// in every released copy and the one banner written for the user who cannot
// know the game was patched never printed for them. This file is two hundred
// bytes and is on both packaging lists (tools/release.mjs SHIPPED, the exe's
// extraResources); the suite checks that it is, and that it says what the
// fingerprint says.
export function acceptedStampPath(repoRoot) {
  return join(repoRoot, 'model', 'accepted-build.json');
}

// THE LEVEL FILES AS ONE HASH, the way cdbSha and bootSha stand for data.cdb
// and hlboot.dat: what the search reads there (sources.mjs prefabRecord) -
// each release gate by case name, each merchant's list, each level's hash,
// and the enum the gates are stated in - and not the names, which are for
// the report. A patch that ships only the level archives moves this and
// nothing else (build 25959898 opened two Heroics that way). Null when the
// record was not read: a bare data.cdb, an install the archives of which
// cannot be read. Hashing the archives themselves is no answer - they are
// gigabytes, and most of what they hold is not what the bench reads.
export function levelsShaOf(record) {
  if (!record?.read) return null;
  const canon = (o) => Object.fromEntries(Object.keys(o ?? {}).sort().map((k) => [k, o[k]]));
  return createHash('sha256').update(JSON.stringify({
    statusEnum: canon(record.statusEnum), gates: canon(record.gates), shops: canon(record.shops), levels: canon(record.levels),
  })).digest('hex');
}

// ...of an install's own level files, read now (null where they cannot be).
export function installLevelsSha(cdb) {
  try { return levelsShaOf(prefabRecord(cdb)); } catch { return null; }
}

// What the stamp says of a fingerprint: the date, the two hashes and, where
// the fingerprint recorded the level files, theirs (`levelsSha`).
const stampOf = (fp) => ({
  at: fp.at, cdbSha: fp.cdbSha ?? null, bootSha: fp.bootSha ?? null,
  ...(levelsShaOf(fp.prefabs) ? { levelsSha: levelsShaOf(fp.prefabs) } : {}),
});
export const acceptedStampOf = stampOf;

// Bring the stamp in line with a fingerprint. Derived data: it accepts
// nothing, it restates what the fingerprint already records. Returns whether
// anything was written.
export function syncAcceptedStamp(repoRoot, fp) {
  if (!fp?.cdbSha) return false;
  const p = acceptedStampPath(repoRoot);
  const want = JSON.stringify(stampOf(fp), null, 1) + '\n';
  if (existsSync(p) && readFileSync(p, 'utf8') === want) return false;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, want);
  return true;
}

export function loadAcceptedStamp(repoRoot) {
  const p = acceptedStampPath(repoRoot);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

// Is this install the build the model was accepted on? Every command prints
// the answer with its header, because a number computed on a newer build than
// the one that calibrated it is exactly the number this tool exists to not
// print silently. Read from the stamp, which every layout ships, and from the
// fingerprint where only that exists.
//
// The level files are asked where the caller has read them (`levelsSha`, the
// install's `levelsShaOf(prefabRecord(cdb))`: about 0.6 s, so `bench update`
// and the suite pay it and the header of every command does not); unread on
// either side, they are not taken for a difference.
export function acceptedBuild(repoRoot, meta, levelsSha = null) {
  const fp = loadAcceptedStamp(repoRoot) ?? loadFingerprint(repoRoot);
  if (!fp) return null;
  const cdbSame = fp.cdbSha === meta?.cdbSha;
  const bootSame = fp.bootSha == null || meta?.bootSha == null || fp.bootSha === meta.bootSha;
  const stored = fp.levelsSha ?? levelsShaOf(fp.prefabs);
  const levelsSame = stored == null || levelsSha == null || stored === levelsSha;
  return { at: fp.at, cdbSame, bootSame, levelsSame, same: cdbSame && bootSame && levelsSame };
}

// The rows the model was accepted on, kept on THIS machine. The fingerprint
// holds hashes, which can say a row changed and never what changed in it; the
// rows themselves are the game's and are never committed (the repository
// ships no game data). So --accept leaves the consumed sheets beside the
// install-path cache, in .cache/ - ignored by git, absent from every
// download - and the next patch's report reads them back to say "iLevelBonus
// 30 -> 50". A fresh clone has no such file and says so; --against <old
// data.cdb> does the same job from any old copy.
export function acceptedRowsPath(repoRoot) {
  return join(repoRoot, '.cache', 'accepted-rows.json.gz');
}

export function saveAcceptedRows(repoRoot, cdb) {
  const keep = (name) => SHEETS.includes(name.split('@')[0]);
  const raw = {
    cdbSha: cdb.meta?.cdbSha ?? null,
    sheets: (cdb.raw?.sheets ?? []).filter((s) => keep(s.name)),
    customTypes: cdb.raw?.customTypes ?? [],
  };
  const p = acceptedRowsPath(repoRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, gzipSync(Buffer.from(JSON.stringify(raw))));
  return p;
}

// The raw sheets as saved, or null when there are none for that cdb. The
// caller wraps them in its own Cdb.
export function loadAcceptedRows(repoRoot, cdbSha) {
  const p = acceptedRowsPath(repoRoot);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(gunzipSync(readFileSync(p)).toString('utf8'));
    return raw.cdbSha && raw.cdbSha === cdbSha ? raw : null;
  } catch { return null; }
}

// The BODIES the model was accepted on, as their canonical listings
// (bodyListing), kept beside the rows and for the same reason: the
// fingerprint holds a body's shape, which can say it changed and never what
// changed in it. Keyed by the qualified name the citation table records;
// this machine only, like the rows - the repository ships no game code.
export function acceptedBodiesPath(repoRoot) {
  return join(repoRoot, '.cache', 'accepted-bodies.json.gz');
}

export function saveAcceptedBodies(repoRoot, code, citations, bootSha) {
  const bodies = {};
  for (const rec of Object.values(citations ?? {})) {
    if (!rec?.qualified || rec.anon || rec.stub || bodies[rec.qualified]) continue;
    const l = bodyListing(code, rec.findex);
    if (l) bodies[rec.qualified] = l.lines;
  }
  const p = acceptedBodiesPath(repoRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, gzipSync(Buffer.from(JSON.stringify({ bootSha: bootSha ?? null, listing: LISTING_VERSION, bodies }))));
  return p;
}

// The kept listings, or null when there are none for that boot. They are
// returned whatever listing version wrote them (`listing`, absent = 2):
// whoever compares them holds them to LISTING_VERSION and says why not.
export function loadAcceptedBodies(repoRoot, bootSha) {
  const p = acceptedBodiesPath(repoRoot);
  if (!existsSync(p) || !bootSha) return null;
  try {
    const raw = JSON.parse(gunzipSync(readFileSync(p)).toString('utf8'));
    return raw.bootSha === bootSha ? raw : null;
  } catch { return null; }
}

// WHAT A CHANGED BODY CHANGED: the accepted body beside the one on this build,
// both as canonical listings, diffed. The accepted body comes from an older
// install's bytecode (`bench update --against <install>`) when the function
// of that name there has the very shape the fingerprint recorded - then it IS
// the accepted body - or from the listings the last --accept kept on this
// machine. Each CHANGED entry of the report gets `bodyDiff`: where the
// accepted body came from, whether the two are one program (`same`: they
// differ in register allocation, constant loads, copies, the cast idiom or
// trailing nulls alone - see bodyListing), the lines out and in once the
// values a change renumbered are paired again (listingDiff: an op inserted
// at the top is one line in, not the whole tail), how many values were
// renumbered, the first hunks - each of them a change, not a renumbering -
// and the calls that end in nulls (a callee that gained an optional
// parameter) - or `{ none }` saying why there is nothing to diff against.
export function explainChanged(report, code, { oldCode = null, oldLabel = null, accepted = null, known = null } = {}) {
  for (const c of report ?? []) {
    if (c.body !== 'CHANGED' || !c.qualified) continue;
    const now = bodyListing(code, c.now ?? c.cached);
    if (!now) continue;
    const got = acceptedBodyOf(c.qualified, { rec: recordedBody(known, c.qualified, `${c.name}@${c.cached}`), oldCode, oldLabel, accepted });
    if (!got.lines) {
      c.bodyDiff = { none: got.none };
      continue;
    }
    const d = listingDiff(got.lines, now.lines);
    c.bodyDiff = { from: got.from, same: d.same, removed: d.removed, added: d.added, renamed: d.renamed, hunks: d.hunks.slice(0, 8), trailing: [...new Set(now.trailing)] };
  }
  return report;
}

// The record a fingerprint holds of a function's body: the citation's own
// (`key`, name@findex as written), else any record of that function with a
// shape.
export function recordedBody(known, qualified, key = null) {
  const own = key ? known?.[key] : null;
  if (own && typeof own === 'object' && own.qualified === qualified) return own;
  return Object.values(known ?? {}).find((r) => r && typeof r === 'object' && r.qualified === qualified && r.shape) ?? null;
}

// THE ACCEPTED BODY of a function, as a listing, and where it came from: the
// --against install's function of that name when its version-1 shape is the
// one the fingerprint recorded (`rec`) - then it IS the accepted body - or
// the listing the last --accept kept (bootSha-keyed, so the accepted build's
// own), when this listing version wrote it. With neither, `none` says why;
// and when the --against install holds a function of that name with another
// shape, `other` is its listing - a body of ANOTHER build, which diffs in
// whatever changed between that build and the accepted one, already absorbed.
export function acceptedBodyOf(qualified, { rec = null, oldCode = null, oldLabel = null, accepted = null } = {}) {
  const label = oldLabel ?? 'the older install';
  const byName = oldCode?.fnNames ? memo(oldCode, 'byQualified', () => {
    const m = new Map();
    for (const [i, n] of oldCode.fnNames) if (!m.has(String(n))) m.set(String(n), i);
    return m;
  }) : null;
  const oi = byName?.get(qualified);
  const there = oi != null ? bodyListing(oldCode, oi)?.lines ?? null : null;
  if (there && rec?.shape && bodyShape(oldCode, oi)?.shape === rec.shape) return { lines: there, from: label };
  const keptVersion = accepted?.listing ?? 2;
  const kept = accepted?.bodies?.[qualified] ?? null;
  if (kept && keptVersion === LISTING_VERSION) return { lines: kept, from: 'the accepted bodies kept in .cache/' };
  const why = [];
  if (byName) {
    why.push(!there ? `${label} holds no ${qualified}`
      : rec?.shape ? `${label} holds no ${qualified} with the shape the fingerprint recorded`
        : `the fingerprint recorded no shape of ${qualified} to tell ${label}'s body for the accepted one`);
  }
  if (kept) why.push(`the listing kept of it in .cache/ was written by listing version ${keptVersion}, which names a read by other rules, and is compared with nothing`);
  else if (byName) why.push('no listing of it was kept here');
  return {
    none: why.length ? why.join(', and ') : 'no accepted body on hand - pass --against <an older install> whose bytecode holds it; from the next --accept on, the listings are kept in .cache/',
    ...(there ? { other: { lines: there, from: label } } : {}),
  };
}

// WHICH FUNCTION `bench update --fn <want>` MEANS. <want> is a citation as it
// is written (name@findex, fn@N for a closure), a citation's name, or a
// qualified function name - or the tail of one, when one function alone ends
// in it. Returns { findex, qualified, cited } for a body on this build; {
// missing, rec } for a citation nothing on this build answers to (MISSING,
// or a closure's number left unresolved), with the record the fingerprint
// holds of it - its number now lands on some other function, which is never
// listed under its name; { refuse } when several cited functions, or several
// functions of this build, answer to <want> (the candidates named, none
// picked: a bare `fn` is every closure cited), or none does.
export function fnTarget(want, { report = [], code = null, known = null } = {}) {
  const list = (xs, n = 12) => `${xs.slice(0, n).join(', ')}${xs.length > n ? `, and ${xs.length - n} more` : ''}`;
  const written = /^(.+)@(\d+)$/.exec(String(want));
  const hits = (report ?? []).filter((c) => (written ? c.name === written[1] && c.cached === Number(written[2]) : c.qualified === want || c.name === want));
  const distinct = [...new Map(hits.map((c) => [c.qualified ?? `${c.name}@${c.cached}`, c])).values()];
  if (distinct.length > 1) {
    return { refuse: `${want} names ${distinct.length} cited functions - give one as it is written: ${list(distinct.map((c) => `${c.name}@${c.cached}${c.qualified && c.qualified !== c.name ? ` (${c.qualified})` : ''}`))}` };
  }
  const cited = distinct[0] ?? null;
  if (cited && (cited.state === 'MISSING' || cited.state === 'ANON')) {
    const rec = known?.[`${cited.name}@${cited.cached}`];
    return { missing: cited, rec: rec && typeof rec === 'object' ? rec : null };
  }
  if (cited) return { findex: cited.now ?? cited.cached, qualified: cited.qualified ?? want, cited };
  if (written) {
    // Not cited that way: a function of this build by its number - the one
    // name a closure has.
    const n = Number(written[2]);
    const at = code?.fnNames?.get?.(n) ?? (code?.byFindex?.has?.(n) ? 'fn' : null);
    if (at == null || (written[1] !== 'fn' && written[1] !== at && !String(at).endsWith(`.${written[1]}`))) return { refuse: `no function ${want} on this build` };
    return { findex: n, qualified: at, cited: null };
  }
  const names = [...(code?.fnNames ?? [])];
  const exact = names.filter(([, n]) => n === want);
  const found = exact.length ? exact : names.filter(([, n]) => String(n).endsWith(`.${want}`));
  if (found.length > 1) return { refuse: `${want} names ${found.length} functions on this build - qualify it: ${list(found.map(([i, n]) => `${n}@${i}`))}` };
  if (!found.length) return { refuse: `no function named ${want} on this build (a citation as it is written, a citation's name, or a qualified name)` };
  return { findex: found[0][0], qualified: found[0][1], cited: null };
}

// One line saying what a CHANGED body changed, from `bodyDiff`.
export function describeBodyDiff(d) {
  if (!d) return '';
  if (d.none) return d.none;
  if (d.same) return `the same program as the accepted body (${d.from}), compiled otherwise - register allocation, where constants are loaded, copies, the cast idiom${d.trailing.length ? `, and calls that now end in nulls: ${d.trailing.slice(0, 3).join('; ')}` : ''}`;
  const renamed = d.renamed ? `; ${d.renamed} value${d.renamed === 1 ? '' : 's'} renumbered` : '';
  const trailing = d.trailing.length ? `; calls that now end in nulls: ${d.trailing.slice(0, 3).join('; ')}` : '';
  // (Not the same and nothing out or in: the lines are the accepted body's,
  // numbered otherwise - listingDiff pairs values in order, so it does not
  // happen; said as what it would be.)
  if (!d.removed && !d.added) return `the accepted body's lines (${d.from}), numbered otherwise${renamed}${trailing}`;
  return `${d.removed} line${d.removed === 1 ? '' : 's'} out and ${d.added} in against the accepted body (${d.from})${renamed}${trailing}`;
}

// --- the release gate that needs no game -------------------------------------
//
// The suite reads the player's own data.cdb and hlboot.dat, so it can only
// run on a machine that owns the game - and releases are cut from a hosted
// runner that does not. tools/release.mjs used to say so and continue, which
// meant a release could go out with the suite crashing and the model
// unaccepted on the live build. What CAN travel to the runner is a statement:
// "test/run.mjs passed on exactly this tree, against exactly this game
// build". A full green run writes it (model/suite-pass.json), it is committed
// with the tree it describes, and the release script checks it against the
// tree in front of it and against the accepted build.

// One hash over the code a release ships and the suite that checked it: every
// file under src/, bin/, tools/, test/ and the UI server's own modules, by
// path and by content with line endings normalised (a Windows checkout and a
// Linux one are the same tree).
export function treeHash(repoRoot) {
  const files = [];
  const SKIP = /^(node_modules|dist|out)$/;
  const walk = (rel) => {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isFile()) { files.push(rel); return; }
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith('.') || SKIP.test(name)) continue;
      walk(`${rel}/${name}`);
    }
  };
  for (const d of ['src', 'bin', 'tools', 'test', 'ui/lib']) walk(d);
  const ui = join(repoRoot, 'ui');
  if (existsSync(ui)) for (const f of readdirSync(ui).sort()) if (f.endsWith('.mjs')) files.push(`ui/${f}`);
  const sum = createHash('sha256');
  for (const rel of files.sort()) {
    const body = readFileSync(join(repoRoot, rel)).toString('latin1').replace(/\r\n/g, '\n');
    sum.update(`${rel}\u0000${createHash('sha256').update(body, 'latin1').digest('hex')}\n`);
  }
  return sum.digest('hex').slice(0, 16);
}

export function suiteStampPath(repoRoot) {
  return join(repoRoot, 'model', 'suite-pass.json');
}

export function loadSuiteStamp(repoRoot) {
  const p = suiteStampPath(repoRoot);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

// Written by the suite itself at the end of a full green run. Unchanged facts
// leave the file untouched, so a second green run does not dirty the tree.
// `levelsSha`: the level files the run read, where it could read them.
export function writeSuiteStamp(repoRoot, { cdbSha, bootSha, levelsSha = null, passed }) {
  const tree = treeHash(repoRoot);
  const was = loadSuiteStamp(repoRoot);
  if (was && was.tree === tree && was.cdbSha === cdbSha && was.bootSha === bootSha
    && (was.levelsSha ?? null) === levelsSha && was.passed === passed) return false;
  const p = suiteStampPath(repoRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ at: new Date().toISOString(), cdbSha, bootSha, ...(levelsSha ? { levelsSha } : {}), tree, passed }, null, 1) + '\n');
  return true;
}

// May this tree be released without running the suite here? Three things
// have to line up: there is a stamp, it describes THIS tree, and the game
// build it passed on is the build the model is accepted on.
export function suiteGate({ stamp, tree, accepted }) {
  if (!stamp) return { ok: false, reason: 'no model/suite-pass.json - nothing says test/run.mjs ever passed on this tree; run it to the end on a machine that owns the game and commit the stamp it writes' };
  if (stamp.tree !== tree) return { ok: false, reason: `the suite passed on another tree (stamp ${stamp.tree}, this tree ${tree}) - something under src/, bin/, tools/, test/ or the UI server changed since; run test/run.mjs again and commit the stamp` };
  if (!accepted) return { ok: false, reason: 'no accepted build is recorded (model/accepted-build.json) - run `bench update` and accept a build before releasing numbers computed on it' };
  if (stamp.cdbSha !== accepted.cdbSha || (stamp.bootSha && accepted.bootSha && stamp.bootSha !== accepted.bootSha)) {
    return { ok: false, reason: `the suite passed on game build cdb ${String(stamp.cdbSha).slice(0, 12)} and the model is accepted on ${String(accepted.cdbSha).slice(0, 12)} (${String(accepted.at).slice(0, 10)}) - the patch work is not finished: \`bench update\`, then --accept, then the suite again` };
  }
  // ...and the level files, where both sides recorded theirs: a patch that
  // ships only the level archives is a patch.
  if (stamp.levelsSha && accepted.levelsSha && stamp.levelsSha !== accepted.levelsSha) {
    return { ok: false, reason: `the suite passed on level files ${String(stamp.levelsSha).slice(0, 12)} and the model is accepted on level files ${String(accepted.levelsSha).slice(0, 12)} (${String(accepted.at).slice(0, 10)}) - the patch work is not finished: \`bench update\`, then --accept, then the suite again` };
  }
  return { ok: true, reason: `test/run.mjs passed (${stamp.passed ?? '?'} checks, ${String(stamp.at).slice(0, 10)}) on this tree and on the accepted game build` };
}
