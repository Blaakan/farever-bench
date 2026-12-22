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
//                 beside the table with where each was estimated to be -
//                 as are the cited functions it took in never recorded
//                 (--with-unread-citations), each with the body it was taken
//                 in at, until nothing cites it or a re-read recorded for
//                 the body it has settles it.
//                 And what the search reads in the LEVEL FILES, which are not
//                 in data.cdb at all (sources.mjs prefabRecord): every
//                 release gate by name - a Heroic's status, a merchant's -
//                 the enum those are decoded by, every shop list, and a hash
//                 per level of the loot tables, items and units its rows
//                 name; with the recipe that wrote the record, and, for the
//                 report alone, the dungeons each Heroic boss stands in.
//                 Small enough to diff in a PR.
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
//                 unverified until someone re-reads the new code. And one
//                 whose body the table never recorded - written after the
//                 last --accept, and read on another build - is owed a
//                 re-read as a changed body is: nothing on the record says
//                 which body its sentence was read against. A removed
//                 row is cross-referenced against the source and the living
//                 docs: cited somewhere is model work, cited nowhere is a
//                 note.
//
// The fingerprint only updates on --accept, so the drift report is stable and
// repeatable while the work it names is being done. And --accept is gated on
// more than the citations: it takes the build Steam lists as live (a preview
// only with --preview, recorded as one and never released), and a cited
// function whose body changed only on a re-read recorded for the body it has
// now. What it leaves open is not lost with the old fingerprint:
//
//   LEDGER        model/worklog.json, committed. The builds accepted, every
//                 work item an acceptance left open - and every server-only
//                 rule the build cites - keyed by the fingerprint entries it
//                 was raised on, what settled each, and the re-reads of
//                 changed formulas. Every report reads it back.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  readFileSync, readdirSync, existsSync, statSync, writeFileSync, mkdirSync,
  openSync, readSync, closeSync, fstatSync, renameSync, rmSync,
} from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { COMBAT_CATEGORIES } from './catalog.mjs';
import {
  prefabRecord, releaseStatusOpens, buildSources, heroicLinks, PREFAB_RECIPE, GIVES, SHOP_LINE_READS,
  DEV_ROW, acquisitionPrintOf, referenceSheets,
} from './sources.mjs';
// Which build an install is, and from which branch (installIdentity).
import { resolve } from 'node:path';
import { steamState } from './lib/steam.mjs';
// Which install the release gate may speak of (knownInstallDir).
import { isGameDir } from './lib/game.mjs';
// The bench's own target reader, for what a priced target's row change moves
// (workList, targetReadings). Neither module imports this one.
import { Cdb } from './cdb.mjs';
import { buildContext } from './model.mjs';
import { buildCombat } from './damage.mjs';
import { talentTreeReader, talentRules, TALENT_CONSTANTS } from './talents.mjs';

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
  // The projectile bases a Projectile step names (damage.mjs prices a step
  // whose homing projectiles each land on the target - `props.followTime`
  // and the IgnoreNonTarget flag of its base): a base that changes them
  // changes a price.
  'projectile',
  // A unit's width (damage.mjs hitRadiusOf): the model row its first skin
  // names gives hitRadius, or radius, which the skin's scale multiplies. A
  // drifting area lands a hit while its drift is under its reach plus that
  // width (Frozen Orb on build 27147161), so a model whose radius changes
  // changes a price.
  'model',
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

// The talent TREES of every class that has one: per tree, in the data's
// order, its root, its nodes, and the release gate of each node that carries
// one (props.talent.feature), by status name. `talentsOf` keys a node by its
// skill alone and cannot say which tree holds it - and keeps its shape, so a
// stored record still compares - so a tree arriving whole, a node moving from
// one tree to another, and a gate opening (what makes a tree's nodes
// reachable at all) are recorded here.
export function talentTreesOf(cdb) {
  let reader;
  try { reader = talentTreeReader(cdb); } catch { return null; }
  const out = {};
  for (const u of cdb.lines('unit')) {
    if (!(u.talentTrees ?? []).length) continue;
    out[u.id] = reader.treeFor(u.id).trees.map((t) => {
      const gates = {};
      for (const n of t.nodes) {
        const g = reader.gateOf(n.skill);
        if (g.value != null) gates[n.skill] = g.status ?? `#${g.value}`;
      }
      return { root: t.root, nodes: t.nodes.map((n) => n.skill).sort(), gates };
    });
  }
  return out;
}

// The talent trees a build added, as this install has them: those the tree
// record says arrived, and - against a stored fingerprint older than that
// record - every tree whose ROOT is itself a talent the stored talents do not
// hold. The work list and the report both ask it.
export function talentTreesAdded(diff, cdb) {
  let reader = null;
  try { reader = talentTreeReader(cdb); } catch { return []; }
  const units = new Set([...Object.keys(diff.talentTrees ?? {}), ...(diff.talentTreesUnknown ? Object.keys(diff.talents ?? {}) : [])]);
  const out = [];
  for (const unit of units) {
    for (const t of reader.treeFor(unit).trees) {
      if ((diff.talentTrees?.[unit]?.added ?? []).includes(t.root)
        || (diff.talentTreesUnknown && (diff.talents?.[unit]?.added ?? []).includes(t.root))) out.push({ unit, tree: t });
    }
  }
  return out;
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
  // A class cited only for bodies this client leaves EMPTY - one op, `ret` -
  // is cited for what the client does not do: st.Equipment is, for
  // refreshAllItemSkills (where an item's skills reach the hero, on the
  // server). No formula stands on such a class, so a method it gains or loses
  // is a note (workList); each body is still watched by its own citation,
  // which says when one ships. Recorded only where there is one, by class,
  // the functions' names.
  const emptyBody = (r) => {
    const ops = code.byFindex?.get?.(r.findex)?.ops;
    return !!ops && ops.length === 1 && ops[0]?.op === 'Ret';
  };
  const citedFns = new Map();   // class -> { full: a cited body that is not empty, empty: names }
  for (const r of Object.values(resolved)) {
    if (!r?.qualified) continue;
    const cls = classOfFn(r.qualified);
    if (!citedFns.has(cls)) citedFns.set(cls, { full: false, empty: new Set() });
    if (Number.isInteger(r.findex) && emptyBody(r)) citedFns.get(cls).empty.add(String(r.qualified).split('.').pop());
    else citedFns.get(cls).full = true;
  }
  const emptyCited = {};
  for (const [cls, c] of [...citedFns].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (methods[cls] != null && !c.full && c.empty.size) emptyCited[cls] = [...c.empty].sort().join(' ');
  }
  return { packages: [...packages].sort(), classes, methods, ...(Object.keys(emptyCited).length ? { emptyCited } : {}) };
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
    talentTrees: talentTreesOf(cdb),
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
  // How every item is obtained, as the search reads it (diffAcquisition).
  const acquisition = acquisitionPrintOf(cdb);
  if (acquisition) out.acquisition = acquisition;
  if (code && srcDir) {
    const cited = resolveCitations(code, srcDir, { known, deferred: prev?.staleCitations ?? null });
    out.citations = cited.resolved;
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
    out.code = classesOf(code, modelCitations(out.citations, cited.report));
  }
  return out;
}

// THE CITATIONS THE MODEL STANDS ON, for classesOf: every one but the
// patch-day pipeline's own reading of the client's machinery - how game.log's
// branch and realm lines are written (readClientLog, CLIENT_LOG_CITES) - the
// provenance of a reading, not a formula. Counted, they made $Main,
// lib.$Network and steam.$Api classes the model cites and put the lib and
// steam packages in the record, so every change to their method sets would
// have come back as a code-class-changed model item. They are still
// citations: the gate resolves them, and the fingerprint records them. Left
// out by name, and only where src/drift.mjs alone cites them - never by the
// file they sit in: other work cites in this file too (a talent rule, an
// acquisition reader), and a citation it adds is the model's like any other,
// as is one of these that the model cites elsewhere.
const PIPELINE_SOURCE = 'src/drift.mjs';
export function modelCitations(resolved, report) {
  const provenance = new Set(CLIENT_LOG_CITES);
  const own = new Set((report ?? []).filter((c) => provenance.has(c.name) && Array.isArray(c.in) && c.in.length && c.in.every((f) => f === PIPELINE_SOURCE))
    .map((c) => `${c.name}@${c.cached}`));
  return Object.fromEntries(Object.entries(resolved ?? {}).filter(([k]) => !own.has(k)));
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
//
// Each site also carries what its LINE says beside it: the builds it names
// (`builds`: "build" and an eight-digit Steam build, as a sentence names the
// build its read dates from) and, for an anonymous one, the named citations
// written on the same line (`beside`: the function a closure is written as
// belonging to, "X@N's closure fn@M"). resolveCitations reads both.
const NAME_RE = '[A-Za-z_$][A-Za-z0-9_$.]*[A-Za-z0-9_$]';
const BUILD_NAMED = /\bbuilds?\s+(\d{8})\b/gi;
// (A sentence says a body is not the client's when it calls it server-only, a
// stub, not on this client, or says it throws - the stub's whole body.)
const STUB_SAID = /\bserver[- ]only\b|\bstubs?\b|\bnot on this client\b|\bonly throws?\b|\bthrows?\)/i;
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
  // The sentence a line belongs to, where the line itself names no build: a
  // comment's paragraph (its run of comment lines, up to a blank one), or a
  // string's statement (the run of lines one '...' + '...' concatenation
  // spans, from the line that opens it - an audit row's `why:`), or in a
  // Markdown file its paragraph. "READ on build 26954612:" at the head of a
  // row is the build of every citation the row goes on to make.
  const COMMENT = /^\s*(\/\/|\*|\/\*)/;
  const CONT = /^\s*(\+\s*)?['"`]/;
  const sentenceOf = (lines, i, md) => {
    const text = (l) => l.replace(/^\s*(\/\/+|\/?\*+\/?)\s*/, '').trim();
    let a = i, b = i;
    if (md) {
      while (a > 0 && lines[a - 1].trim()) a--;
      while (b + 1 < lines.length && lines[b + 1].trim()) b++;
    } else if (COMMENT.test(lines[i])) {
      while (a > 0 && COMMENT.test(lines[a - 1]) && text(lines[a - 1])) a--;
      while (b + 1 < lines.length && COMMENT.test(lines[b + 1]) && text(lines[b + 1])) b++;
    } else {
      while (a > 0 && CONT.test(lines[a]) && !COMMENT.test(lines[a - 1])) a--;
      while (b + 1 < lines.length && CONT.test(lines[b + 1])) b++;
      return lines.slice(a, b + 1).join(' ');
    }
    // (A comment's lines joined as the words they hold: "build" at the end of
    // one and its number at the head of the next are one mention.)
    return lines.slice(a, b + 1).map(text).join(' ');
  };
  for (const file of citationFiles(roots)) {
    const lines = readFileSync(file.path, 'utf8').split('\n');
    const md = /\.md$/i.test(file.path);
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
      if (!taken.length) continue;
      const mine = sites.slice(sites.length - taken.length).sort((a, b) => a.start - b.start);
      // The builds a citation's own stretch of the line names - from its end
      // to the start of the next citation: the FIRST build named there (and,
      // for the first citation of the line, else the last one named before
      // it) - so one line can cite a function on each of two builds, "X@N
      // (build A) and Y@M (build B)"; where its stretch names none, every
      // build the line names, else every build its sentence names.
      const named = (text) => [...new Set([...text.matchAll(BUILD_NAMED)].map((b) => b[1]))];
      const sentence = sentenceOf(lines, i, md);
      let all = named(line);
      if (!all.length) all = named(sentence);
      const besides = mine.filter((s) => s.form !== 'anon').map((s) => s.name);
      mine.forEach((s, k) => {
        const after = line.slice(s.end, k + 1 < mine.length ? mine[k + 1].start : line.length);
        const before = k ? '' : line.slice(0, s.start);
        const stretch = `${before} ${after}`;
        const own = named(after).slice(0, 1);
        if (!own.length) own.push(...named(before).slice(-1));
        s.builds = own.length ? own : all;
        // ...and whether its sentence says the body is not the client's: one
        // that calls a function server-only, or a stub, reads no body of it.
        s.saysStub = STUB_SAID.test(stretch) || STUB_SAID.test(sentence);
        if (s.form === 'anon') s.beside = besides;
      });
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

// A type as it matters to a body, by the rules of one listing version
// (LISTING_VERSION, which versions both shapes). A class, a struct and an
// abstract are their names. A virtual is reduced to the word, because its
// field list is the column list of a cdb sheet - one new constant in a group
// and every function holding that group in a register would read as
// rewritten.
//
// AN ENUM WITH NO NAME OF ITS OWN IS ITS STRUCTURE, from version 4: its
// constructors in order, each with its parameter types named by these same
// rules - `enum{String,i32}` is one constructor of two, `enum{|f64}` two,
// the first carrying nothing - and never its name or its constructor's name.
// Those are the enums a closure captures its values in. Every enum with no
// global (written 0) is one: one constructor, the first argument of an
// unnamed function, which an InstanceClosure binds it to - 1158 of 1561 on
// build 25632706, 1255 of 1671 on 26790459 and 1262 of 1679 on 26954612,
// each of them so used. Their name and their constructor's are string 0 of
// the table: "String" up to 26790459, and "" on 26954612, whose table moved
// "String" to 11. Up to version 3 they were that name, so every cited function
// holding a closure's values read as rewritten across that patch - and on
// every build before it, all of them read as one type, String, whatever they
// held.
//
// An enum the source declares (it has a global) is still its name. Those
// keep their names and their constructors' on 26954612 (413 of the 416 it
// shares with 26790459 have the same constructor names; the other three
// were changed), and by structure a body would move with every constructor
// any enum it holds gains - the very ripple a virtual is reduced to a word
// against. EReason went from 124 constructors to 126 between 25632706 and
// 26790459, and by structure that moved the listings of eight cited
// functions that hold one and had not moved otherwise; and the 417 declared
// enums of 26954612 fall into 188 structures (68 of them three constructors
// that carry nothing). One a build leaves nameless is written by its
// structure, which no record of its name matches.
//
// A structure that holds itself names the type it is inside by how far out
// that is (`^1` the type being written, `^2` the one around it): a type
// index is a build's own numbering and never stands in a structure. That is
// the guard against a recursive enum, and against any cycle - a walk that
// comes back to a type it is inside stops there - and ENUM_DEPTH is the
// guard against a nesting deeper than any build holds (`deep`). An enum's
// text longer than ENUM_TEXT characters is written as its constructor count
// and a hash of the text (`enum{12~486f7f38b21c}`), so a listing line stays
// a line. What it costs: two closures that capture values of the same types
// capture one type here, and in a body that is all the bytecode says of them.
const ENUM_TEXT = 96;
const ENUM_DEPTH = 48;
// The last listing version that named an enum by its name.
const ENUM_NAMES_UNTIL = 3;
export function typeNorm(code, tIdx, version = LISTING_VERSION, nameless = null) {
  if (version <= ENUM_NAMES_UNTIL) return typeByName(code, tIdx, 0, nameless);
  const top = memo(code, 'typeTexts', () => new Map());
  if (!top.has(tIdx)) top.set(tIdx, typeShape(code, tIdx, [], memo(code, 'typeShapes', () => new Map()))[0]);
  return top.get(tIdx);
}

// Version 3's rule, kept to read the records it made: a type by its name.
// `nameless` collects the enums it names whose name is "" on this build.
function typeByName(code, tIdx, depth, nameless) {
  const t = code.types?.[tIdx];
  if (!t || depth > 6) return `t${tIdx}`;
  switch (t.kind) {
    case 10: case 20: return `(${(t.args ?? []).map((a) => typeByName(code, a, depth + 1, nameless)).join(',')})->${typeByName(code, t.ret, depth + 1, nameless)}`;
    case 11: case 21: case 17: case 18:
      if (t.kind === 18 && !t.name) nameless?.add(tIdx);
      return t.name;
    case 14: return `ref<${typeByName(code, t.type, depth + 1, nameless)}>`;
    case 19: return `null<${typeByName(code, t.type, depth + 1, nameless)}>`;
    case 22: return `packed<${typeByName(code, t.type, depth + 1, nameless)}>`;
    case 15: return 'virtual';
    default: return t.kindName ?? `kind${t.kind}`;
  }
}

// Version 4's rule. `open` is the walk's path, the types it is inside; the
// result is [text, the outermost place on that path the text refers back
// to]. A text that refers back to nothing outside it, nor to its own type,
// reads the same wherever it is reached from, and is kept (`done`). A type
// on a cycle is the walk's own, as is one that ran into ENUM_DEPTH: a cycle
// written from another of its types unrolls another way, so a kept text of
// it would make the text hang on which function happened to be read first,
// and it is made afresh each time.
function typeShape(code, tIdx, open, done) {
  if (done.has(tIdx)) return [done.get(tIdx), Infinity];
  const t = code.types?.[tIdx];
  if (!t) return [`t${tIdx}`, Infinity];
  const back = open.lastIndexOf(tIdx);
  if (back >= 0) return [`^${open.length - back}`, back];
  if (open.length >= ENUM_DEPTH) return ['deep', -1];
  const at = open.length;
  let reach = Infinity;
  const sub = (i) => { const [s, r] = typeShape(code, i, open, done); if (r < reach) reach = r; return s; };
  open.push(tIdx);
  let s;
  switch (t.kind) {
    case 10: case 20: s = `(${(t.args ?? []).map(sub).join(',')})->${sub(t.ret)}`; break;
    case 11: case 21: case 17: s = t.name; break;
    case 14: s = `ref<${sub(t.type)}>`; break;
    case 19: s = `null<${sub(t.type)}>`; break;
    case 22: s = `packed<${sub(t.type)}>`; break;
    case 15: s = 'virtual'; break;
    case 18: {
      if (t.global && t.name) { s = t.name; break; }
      const cons = (t.constructs ?? []).map((c) => (c.params ?? []).map(sub).join(','));
      const text = cons.join('|');
      s = text.length <= ENUM_TEXT ? `enum{${text}}` : `enum{${cons.length}~${h(text)}}`;
      break;
    }
    default: s = t.kindName ?? `kind${t.kind}`;
  }
  open.pop();
  if (reach > at) done.set(tIdx, s);
  return [s, reach];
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

// Virtual-method slot -> name, through the receiver's class chain; on a
// virtual receiver the slot is one of its fields. The slot is the proto's
// pindex and it moves whenever a parent class gains a method: GameObject's
// went 131->136 and 143->149 across the October 2026 patch under functions
// that did not change a line. A slot nothing names is `unnamed` (p<slot>).
// The suite's pinned listings name their calls with this same function.
export function protoNameOf(code, tIdx, slot, unnamed = `p${slot}`) {
  const t = objType(code, tIdx);
  if (!t) return unnamed;
  if (t.kind === 15) return t.fields?.[slot]?.name ?? unnamed;
  for (let cur = t; cur; cur = cur.super >= 0 ? code.types[cur.super] : null) {
    const p = (cur.protos ?? []).find((x) => x.pindex === slot);
    if (p) return p.name;
  }
  return unnamed;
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
//
// `version` is the listing version whose rules name the types (typeNorm):
// this one, or 3 to read a record made before enums were named by their
// structure. A shape by version 3 carries `nameless`, the count of enums it
// named that have no name on this build - there those rules read a name
// another build wrote otherwise. No other version can be made here (null).
export function bodyShape(code, findex, version = LISTING_VERSION) {
  const f = code?.byFindex?.get?.(findex);
  if (!f || !code.types || !SHAPE_VERSIONS.has(version)) return null;
  const cache = memo(code, `shapes@${version}`, () => new Map());
  if (cache.has(findex)) return cache.get(findex);
  const nameless = version <= ENUM_NAMES_UNTIL ? new Set() : null;
  const T = (i) => typeNorm(code, i, version, nameless);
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
  if (nameless?.size) out.nameless = nameless.size;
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
// Version 3 named an enum by its name, and version 4 by its structure
// (typeNorm). From version 4 the number is recorded beside the version-1
// shape too, which typeNorm names its types for as well: a record that names
// no version, or 2 or 3, made its version-1 shape with enums by their names
// (shapeVersionOf), and what is compared with it is brought to its rules
// first (bodyVerdict). Whatever changes either shape from here on moves this
// number.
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
export const LISTING_VERSION = 4;
// The versions whose rules this file can still apply: a shape of any other
// is compared with nothing.
const SHAPE_VERSIONS = new Set([ENUM_NAMES_UNTIL, LISTING_VERSION]);
// The rules a record's version-1 shape was made by, and its listing shape's.
export const shapeVersionOf = (rec) => (Number.isInteger(rec?.listing) && rec.listing > ENUM_NAMES_UNTIL ? rec.listing : ENUM_NAMES_UNTIL);
const listingVersionOf = (rec) => (Number.isInteger(rec?.listing) ? rec.listing : 2);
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

// By this version's rules, or by version 3's (an enum by its name) to read a
// record made by them; version 2's are not kept, and give null.
export function bodyListing(code, findex, version = LISTING_VERSION) {
  const f = code?.byFindex?.get?.(findex);
  if (!f || !code.types || !SHAPE_VERSIONS.has(version)) return null;
  const cache = memo(code, `listings@${version}`, () => new Map());
  if (!cache.has(findex)) cache.set(findex, listingOf(code, f, version));
  return cache.get(findex);
}
function listingOf(code, f, version) {
  const T = (i) => typeNorm(code, i, version);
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

// A BODY AGAINST ITS RECORD, by the rules the record was made by. `now` is
// the body's two shapes by this listing version ({ shape, shape2, trailing
// }); the answer is { body: SAME | RECOMPILED | CHANGED, callees, rederived,
// byNames }. A record of this version is compared as it stands: SAME by the
// version-1 shape, RECOMPILED by the listing shape, CHANGED otherwise.
//
// A record of another version is never compared with a shape this version
// made. The two name an enum otherwise (typeNorm), so a match would be a
// verdict of neither's rules, and a mismatch says nothing. Version 3 read all
// 1262 closures' captured values of build 26954612 as "", where the accepted
// build read "String". The record and the body are brought to one set of
// rules first, the accepted body's side the honest way round:
//
//   re-derived    the older install (--against) holds the function under its
//                 recorded name with the very shape the record holds, by the
//                 record's own rules - the test acceptedBodyOf holds it to.
//                 That body is then the accepted one as far as those rules
//                 can tell, and its shapes by this version stand in for the
//                 record's (`rederived` names the install). Taken first: this
//                 version tells apart what closures capture, which version 3
//                 read as one type.
//   its own rules  otherwise this body is made by the record's version and
//                 compared with the record as it stands (a listing shape only
//                 where the record holds one of that version). Where the body
//                 holds enums this build names "" (`nameless`), those rules
//                 read a name the accepted build may have written otherwise: a
//                 SAME is still a SAME by them, and a CHANGED says it may be
//                 the names alone (`byNames`, the count of such enums) - a
//                 CHANGED all the same, which asks for a re-read, and never a
//                 SAME the record's rules did not give.
//
// A record whose rules this file does not apply (a version-2 listing shape,
// or a version newer than this one) has nothing to be held to: CHANGED, as an
// unreadable record always read.
function bodyVerdict(rec, now, { code = null, findex = null, qualified = null, oldCode = null, oldLabel = null } = {}) {
  const judge = (was, is) => {
    const body = was.shape === is.shape ? 'SAME' : was.shape2 && was.shape2 === is.shape2 ? 'RECOMPILED' : 'CHANGED';
    return { body, ...(body === 'RECOMPILED' ? { callees: trailingMoves(was.trailing, is.trailing) } : {}) };
  };
  const v = shapeVersionOf(rec);
  const listed = (r) => (r.shape2 && listingVersionOf(r) === v ? r.shape2 : null);
  if (v === LISTING_VERSION) return judge({ ...rec, shape2: listed(rec) }, now);
  const oi = acceptedOn(oldCode, qualified, rec);
  if (oi != null) {
    const b = bodyShape(oldCode, oi), l = bodyListing(oldCode, oi);
    if (b && l) {
      const was = { shape: b.shape, shape2: l.shape, trailing: [...new Set(l.trailing)].sort() };
      return { ...judge(was, now), rederived: oldLabel ?? 'the older install' };
    }
  }
  const b = code && findex != null ? bodyShape(code, findex, v) : null;
  if (!b) return { body: 'CHANGED' };
  const shape2 = listed(rec);
  const l = shape2 ? bodyListing(code, findex, v) : null;
  const is = { shape: b.shape, shape2: l?.shape ?? null, trailing: l ? [...new Set(l.trailing)].sort() : null };
  const out = judge({ shape: rec.shape, shape2, trailing: rec.trailing }, is);
  if (out.body === 'CHANGED' && b.nameless) out.byNames = b.nameless;
  return out;
}

// One clause per callee whose optional parameters moved under a listing that
// did not: more nulls last is a parameter gained, fewer one lost.
export function describeCallees(callees) {
  const n = (xs) => (xs.length ? `${xs.join(' or ')} null${xs.length === 1 && xs[0] === 1 ? '' : 's'} last` : 'every argument passed');
  return (callees ?? []).map((c) => `callee ${c.callee} ${Math.max(0, ...c.now) > Math.max(0, ...c.was) ? 'gained' : 'lost'} an optional parameter (called with ${n(c.now)} now, ${n(c.was)} on the accepted build)`).join('; ');
}

// A CITATION IS ITS NAME AND ITS BODY; THE NUMBER IS A HINT. One set of
// citations stands on every build the bench prices - the live one and a
// preview beside it - and a patch renumbers every function, so the findex
// written is where the function sat on the build the sentence was read on,
// never a fact the gate holds this build to. A citation is found by its name,
// and the body under the name is held to what the fingerprint recorded (or a
// re-read recorded for the body it has now, in the ledger): the guard that
// matters - a sentence over a body nobody re-read - stands, and the number
// can be anything. A citation whose number is not where its function sits
// here is MOVED, and MOVED is no fault.
//
// Resolution is by suffix - `getStackFactor` matches `$HSkill.getStackFactor`,
// a dollar in either being namespace punctuation, not identity - and a bare
// method name routinely matches several classes (`reset` matches forty). A
// qualified citation (the class written in front of the method) is never
// ambiguous, and a name the fingerprint recorded with its qualified spelling
// resolves by that spelling first. A bare name several functions answer to
// resolves only where its number lands on one of them: anywhere else the
// number is another build's, and the SHIFT its neighbours measured (a patch
// moves a class block as one; on the September 2026 build ent.GameObject
// moved +55, st.skill.BaseSkill +74, the script.skills block +1192) is a guess
// about a build the hint was not written on - on build 26297974 it placed
// `onSkillProc` four slots from a Warrior talent written on 26954612, on a
// bow's status. So such a pick is SUSPECT, the anchors' guess beside it, and
// the fix is to qualify the name in the source.
//
// The anchors are still measured - every citation with one live candidate, or
// whose cache is still true, and the stored table's records - for what they
// say where a citation cannot be placed: the findex a MISSING name or a
// closure's number is likely near, as a hint for a person.
//
// A citation whose name nothing here answers to, or whose body here is a
// server-only stub, is a fault only where its sentence does not say which
// build its read dates from: a LINE that names a build (`build` and its Steam
// number) other than this install's (`build`, installIdentity's) is a read of
// that build - ELSEWHERE, said and not judged here; on the build it names, it
// is judged like any other. A sentence about a function a preview added, or
// one the client has stopped carrying, is written so once and stands on both.
//
// Then each resolved function is OPENED. Where it sits says nothing about
// whether it is still the function the citing sentence read: the body may be a
// server-only stub (state STUB), or it may differ from the shape the
// fingerprint recorded (body CHANGED), or the fingerprint may predate shapes
// and have nothing to compare (body UNHASHED - not "the same", unknown), or
// the citation may be newer than the table and its body never recorded at all
// (UNHASHED and `unrecorded` - unread on any other build: unreadCitations).
// (No example with a findex here: this file is scanned too.)
// `oldCode` (and `oldLabel`) is an older install's bytecode, `bench update
// --against`: a record made by another listing version's rules is
// re-derived from it where it holds the accepted body (bodyVerdict).
export function resolveCitations(code, roots, { known = null, deferred = null, oldCode = null, oldLabel = null, build = null } = {}) {
  const sites = scanCitationSites(roots);
  // The builds the lines of a citation name, where every one of them names
  // a build and none of them this install's (`build`): a read of another
  // build - null otherwise, and where this install's build is not known.
  const elsewhereOf = (list) => (build != null && list.length && list.every((x) => x.builds?.length && !x.builds.includes(String(build)))
    ? [...new Set(list.flatMap((x) => x.builds))].sort() : null);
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
  // UNHASHED has two causes. A table that holds no shape at all predates
  // body hashes. One that holds shapes and none for this function is older
  // than the CITATION: written after the last --accept, its body was never
  // recorded, and nothing on the record says which body its sentence was read
  // against (`unrecorded`) - which on another build than the table's is a
  // formula owed a re-read, never one that is the same (unreadCitations).
  const tableHasShapes = Object.values(known ?? {}).some((r) => r && typeof r === 'object' && r.shape);
  const classify = (entry, findex, rec, list = []) => {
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
    // Both by this listing version's rules; a record of another version is
    // compared by its own (bodyVerdict).
    const listing = b1 ? bodyListing(code, findex) : null;
    const b = b1 ? { ...b1, shape2: listing?.shape ?? null, trailing: listing ? [...new Set(listing.trailing)].sort() : null } : null;
    const thrown = throwOnly(code, findex);
    if (b) {
      entry.ops = b.ops;
      if (rec?.shape) {
        const v = bodyVerdict(rec, b, { code, findex, qualified: entry.qualified, oldCode, oldLabel });
        entry.body = v.body;
        if (v.callees?.length) entry.callees = v.callees;
        if (v.rederived) entry.rederived = v.rederived;
        if (v.byNames) entry.byNames = v.byNames;
        if (entry.body !== 'SAME') entry.opsWas = rec.ops ?? null;
      } else {
        entry.body = 'UNHASHED';
        if (tableHasShapes) entry.unrecorded = true;
      }
    }
    if (thrown?.thrown === SERVER_ONLY) {
      // A server-only stub. STRIPPED when the stored record held a body.
      if (rec?.shape && !rec.stub) { entry.body = 'STRIPPED'; entry.opsWas = rec.ops ?? null; }
      entry.stale = findex !== entry.cached;
      // The annotation is a fact about the FUNCTION: the client has not
      // carried this body since such a build. Whether the SENTENCE was dealt
      // with is another fact, and it is about the citation as written: an
      // --accept recorded it, under its own key, as a stub at the number it
      // is written with (`recorded`) - or every line it is written on says
      // which build its read dates from, another one (`dated`), or calls it
      // server-only (`said`). A citation of a known stub written since, and
      // saying none of it, was dealt with by nobody - and neither was one an
      // acceptance took in under a number that was not its function's then
      // (`acceptedStale`, the deferral --with-stale-citations made): that
      // dated the stub, nobody reworded the sentence, and no re-anchor gives
      // it a fresh number.
      const own = known?.[`${entry.name}@${entry.cached}`];
      const ownStub = own && typeof own === 'object' && own.stub ? own : null;
      const acceptedStale = !!ownStub && ownStub.findex !== entry.cached;
      const dated = elsewhereOf(list);
      // (Or every line it is written on either calls it server-only, or a
      // stub - the sentence reads no body - or dates its read to another
      // build.)
      const said = list.length > 0 && list.every((x) => x.saysStub || (build != null && x.builds?.length && !x.builds.includes(String(build))));
      entry.stub = {
        thrown: thrown.thrown, since: rec?.stub?.since ?? null,
        recorded: !!ownStub && !acceptedStale,
        ...(acceptedStale ? { acceptedStale: true } : {}),
        ...(dated ? { dated } : {}),
        ...(said ? { said: true } : {}),
      };
      entry.state = 'STUB';
    } else {
      if (thrown) entry.throwsOnly = thrown.thrown;
      const leans = stubCallees(code, findex);
      if (leans.length) entry.leans = leans;
    }
    return b;
  };
  // What --accept writes: both shapes by this version, and the version beside
  // them - beside the version-1 shape too, which a record before version 4
  // left unnumbered (shapeVersionOf).
  const record = (entry, pick, b) => {
    const out = { findex: pick.findex, qualified: pick.name };
    if (b) {
      out.ops = b.ops; out.shape = b.shape;
      if (b.shape2) out.shape2 = b.shape2;
      out.listing = LISTING_VERSION;
      if (b.shape2) out.trailing = b.trailing ?? [];
    }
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
      // Nothing here answers to the name, and every line it is written on
      // says which build its read dates from - another one: ELSEWHERE.
      const readOn = elsewhereOf(at);
      if (readOn) {
        report.push({ name, cached, in: files, at: where, printed, state: 'ELSEWHERE', readOn });
        continue;
      }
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
      const b = classify(entry, cached, rec, at);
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
      // Placed by the neighbours' shift, a pick that sits more than a few
      // slots off it is SUSPECT (a person qualifies it); one near it is a
      // placement, and still no fault the number alone settles: a bare name
      // several functions answer to is AMBIGUOUS until it is qualified
      // (staleCitations) - which --reanchor writes for it - or the table
      // recorded the spelling, or on another build the shift would place it
      // otherwise.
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
    const b = classify(entry, pick.findex, rec, at);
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
  // written on another build. And the line it is written on may name the
  // function it belongs to ("X@N's closure fn@M"): a closure is made under one
  // named function (closureOwner), so where the line names a function that
  // makes exactly one closure, that closure is the one meant, at whatever
  // number this build gives it - and a number that lands on a closure of a
  // function the line does not name, where it names one that makes some, is
  // another build's. With neither, a line that says which build its read
  // dates from - another one - is ELSEWHERE, as a name is.
  const ownerFn = (name) => {
    const q = byQualified.get(name);
    if (q) return q.name;
    const c = candidatesOf(name);
    return c.length === 1 ? c[0].name : null;
  };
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
      // (Looked for by the record's own rules, shapeVersionOf: a record by
      // version 3 names a closure's captured values "String", so on build
      // 26954612, which writes them "", it finds no closure that holds them,
      // and a closure it does find is SAME by those rules. What is recorded
      // for it is this build's, by this version.)
      const found = closureNow(code, rec, { at: n, near: predicted ?? n });
      if (found.hit === n) {
        entry.state = 'OK'; entry.ops = here.ops; entry.body = 'SAME';
        if (found.twins) entry.twins = found.twins;
        resolved[key] = { findex: n, anon: true, ops: here.ops, shape: here.shape, listing: LISTING_VERSION, ...closureIdentity(code, n) };
      } else if (found.hit != null) {
        Object.assign(entry, { state: 'MOVED', now: found.hit, body: 'SAME', ambiguous: false, via: found.via });
        const there = bodyShape(code, found.hit);
        resolved[key] = { findex: found.hit, anon: true, ops: there.ops, shape: there.shape, listing: LISTING_VERSION, ...closureIdentity(code, found.hit) };
      } else if (found.candidates.length) {
        entry.closure = list.some((s) => !s.bare);
        entry.stale = true;
        entry.twins = found.candidates;
        entry.twinsWhy = found.why;
        if (predicted != null && predicted !== n) entry.predicted = predicted;
      } else {
        // Its body is gone from where the record left it. The record alone
        // picks nothing (below). But where a line it is written on names the
        // function that made it ("X@N's closure fn@M" - the owner the record
        // holds) and that function makes exactly one closure now, the line's
        // own words name it: that closure, REWRITTEN - its body CHANGED, a
        // formula owed a re-read like any named one (`qualified` names it by
        // its owner, one closure to one owner, for --reread).
        const now = rec.owner ? ownerClosures(code, rec.owner, rec) : [];
        const byLine = rec.owner && now.length === 1 && list.some((s) => (s.beside ?? []).some((b) => ownerFn(b) === rec.owner));
        if (byLine) {
          const successor = now[0];
          const there = bodyShape(code, successor.findex);
          Object.assign(entry, {
            state: successor.findex === n ? 'OK' : 'MOVED', ...(successor.findex === n ? {} : { now: successor.findex }), ambiguous: false,
            body: 'CHANGED', ops: there?.ops ?? successor.ops, opsWas: rec.ops ?? null, qualified: `${rec.owner} closure`, owner: rec.owner,
            via: `the one closure ${rec.owner}, the function its line names, makes - rewritten since the fingerprint recorded it`,
          });
          if (there) resolved[key] = { findex: successor.findex, anon: true, ops: there.ops, shape: there.shape, listing: LISTING_VERSION, ...closureIdentity(code, successor.findex) };
          report.push(entry);
          continue;
        }
        entry.state = 'MISSING';
        // Where to look: the closures the recorded owner creates now, with
        // their length and their place in the source. One alone is very
        // likely the one rewritten; several are listed, the one nearest the
        // recorded place first, and none is picked - a person reads them.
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
      // Never recorded. The function the line names, where one is named and
      // makes closures here: the one it makes, or the one the number lands on.
      const owners = hasBodies ? [...new Set(list.flatMap((s) => s.beside ?? []).map(ownerFn).filter(Boolean))]
        .map((o) => ({ owner: o, closures: ownerClosures(code, o) })).filter((o) => o.closures.length) : [];
      const landsOwner = hasBodies && f && !named ? closureOwner(code, n) : null;
      const byOwner = owners.find((o) => o.owner === landsOwner);
      const only = owners.length === 1 && owners[0].closures.length === 1 ? owners[0] : null;
      if (byOwner || only) {
        const at = byOwner ? n : only.closures[0].findex;
        const there = bodyShape(code, at);
        const o = byOwner ?? only;
        Object.assign(entry, at === n ? { state: 'OK' } : { state: 'MOVED', now: at, ambiguous: false },
          { ops: there?.ops ?? null, owner: o.owner, via: byOwner ? `a closure ${o.owner} makes, the function its line names` : `the one closure ${o.owner}, the function its line names, makes` });
        if (there) resolved[key] = { findex: at, anon: true, ops: there.ops, shape: there.shape, listing: LISTING_VERSION, ...closureIdentity(code, at) };
        report.push(entry);
        continue;
      }
      const readOn = elsewhereOf(list);
      if (readOn) {
        report.push({ ...entry, state: 'ELSEWHERE', readOn, closure: list.some((s) => !s.bare) });
        continue;
      }
      // Otherwise the number is all there is. `fn@` says closure, so
      // landing on a named function proves the number is from another build;
      // a bare number landing on one may even be current - but then the name
      // is the identity and has to be written, or the next patch loses it
      // again. Either way a person has to look. So does a number that lands
      // on a closure of a function the line does not name, where it names
      // functions that make closures.
      entry.closure = list.some((s) => !s.bare);
      entry.stale = hasBodies ? (!f || !!named || (owners.length > 0 && !byOwner)) : null;
      if (owners.length && !byOwner && f && !named) entry.notOwner = { lands: landsOwner, named: owners.map((o) => `${o.owner} (${o.closures.length} closure${o.closures.length === 1 ? '' : 's'})`) };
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
      if (here && entry.stale === false) resolved[key] = { findex: n, anon: true, ops: here.ops, shape: here.shape, listing: LISTING_VERSION, ...closureIdentity(code, n) };
    }
    // A recorded closure not found here, on lines that say which build their
    // read dates from - another one: ELSEWHERE, as a name is.
    const readOnEnd = rec?.shape && (entry.state === 'MISSING' || entry.stale) ? elsewhereOf(list) : null;
    report.push(readOnEnd ? { name: 'fn', cached: n, in: entry.in, at: entry.at, printed: entry.printed, state: 'ELSEWHERE', readOn: readOnEnd, closure: list.some((s) => !s.bare) } : entry);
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
// findex, nearest first - each made by the rules the record was
// (shapeVersionOf).
function sameShapeNear(code, rec, predicted) {
  const out = [];
  const v = shapeVersionOf(rec);
  for (const f of code.functions ?? []) {
    if (Math.abs(f.findex - predicted) > ANON_WINDOW || f.ops.length !== rec.ops) continue;
    if (code.fnNames?.has?.(f.findex)) continue;
    if (bodyShape(code, f.findex, v)?.shape !== rec.shape) continue;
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
// source. By the rules the shape was made by (`version`, a record's own by
// default): `nth` and `of` count twins by the rules that recorded them.
function closureSiblings(code, owner, rec, version = shapeVersionOf(rec)) {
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
    .filter((i) => code.byFindex.get(i)?.ops.length === rec.ops && bodyShape(code, i, version)?.shape === rec.shape)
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
  const sibs = closureSiblings(code, owner, b, LISTING_VERSION);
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

// The citations that could not be placed: a name nothing here answers to
// (MISSING), a bare name several functions answer to placed far off its
// neighbours' shift (SUSPECT) or near it (AMBIGUOUS: placed, but by a guess
// another build would make otherwise - --reanchor qualifies it), and a
// number with no name nothing ties to a closure (ANON). These are what
// --accept refuses on: the table would otherwise record a function the
// source does not name. A number that is not where its function sits here
// (MOVED) is not one of them - the number is a hint - and neither is a STUB,
// nor a read of another build (ELSEWHERE).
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
    else if (c.ambiguous && c.state === 'MOVED') out.push({ key, state: 'AMBIGUOUS', now: c.now, qualified: c.qualified ?? null, in: c.in });
    else if (c.state === 'ANON' && c.stale) out.push({ key, state: 'ANON', in: c.in, ...where });
  }
  return out;
}

// THE GATE, citation by citation: what is wrong with one entry of
// resolveCitations' report on this build, or null - the suite's check and
// bench update say it alike. A citation that could not be placed
// (staleCitations); a stub no acceptance annotated under this citation and
// whose lines do not say which build their read dates from; a body CHANGED
// from the one the fingerprint recorded, or one never recorded (`unread`:
// the keys unreadCitations gives) - unless a re-read is on the record for the
// body it has now (`rereads`, the ledger's, given with the bytecode). A
// number that only moved, and a read of another build (ELSEWHERE), are no
// fault: the guard is on the name and on the body under it.
export function citationFault(c, { code = null, rereads = [], unread = null } = {}) {
  if (c.state === 'MISSING') return 'MISSING';
  if (c.suspect) return 'SUSPECT';
  if (c.ambiguous && c.state === 'MOVED') return 'AMBIGUOUS';
  if (c.state === 'ANON') return c.stale ? 'ANON' : null;
  if (c.state === 'ELSEWHERE') return null;
  if (c.state === 'STUB') return c.stub?.recorded || c.stub?.dated || c.stub?.said ? null : 'STUB, not dated or annotated';
  const reread = () => {
    if (!code || !c.qualified) return false;
    const b = bodyShape(code, c.now ?? c.cached);
    return !!b && (rereads ?? []).some((r) => r?.qualified === c.qualified && r.shapeNow === b.shape);
  };
  if (c.body === 'CHANGED') return reread() ? null : 'BODY CHANGED';
  if (unread?.has(`${c.name}@${c.cached}`)) return reread() ? null : 'BODY NEVER RECORDED';
  return null;
}

// May this build be accepted? The answer and the reason, with nothing
// written - the command prints it and the suite pins it.
//   --against   the diff on screen is against some other copy of the data,
//               not against the fingerprint being replaced: accepting would
//               record a comparison nobody was shown.
//   bytecode    without a readable boot there is no citation table to record.
//   level files (`levels`: the stored record and this install's) the same:
//               where the accepted build's were read and this install's
//               cannot be, accepting would write a record of nothing over
//               theirs - the stamp would lose their hash, and once the reader
//               is fixed what moved in them would never be listed.
//   citations   stale ones block, naming the tool that fixes the free ones;
//               --with-stale-citations is the conscious deferral and the list
//               goes into the fingerprint so the deferral stays visible:
//               every later `bench update` reads it back (deferredCitations)
//               and says which of them are still owed.
//   the build   (`install`, installIdentity's answer) only Steam's `live` is
//               the live update; any other verdict blocks unless --preview,
//               and is then recorded as what it is (`recorded`) - see
//               branchVerdict. Left out (undefined), the branch is not
//               judged: the command always passes it.
//   moved       what changed in the install while the report was made
//               (installMoved): a report made while Steam rewrites the folder
//               describes no build, and nothing passes that.
//   bodies      the cited functions whose body CHANGED (changedBodies), and
//   rereads     the re-reads the ledger records: a changed body with no
//               re-read recorded for the shape it has now blocks, with no
//               flag to defer it - the acceptance writes the new shape over
//               the old, and that write is the end of the only record that
//               the formula changed. Left out, bodies are not judged.
//   never recorded (`neverRecorded`, neverRecordedBodies: one entry per
//               function) a cited body the table holds none of, on another
//               build than the table's: nothing on the record says which body
//               its sentence was read against, and the acceptance records
//               this build's as the baseline - from then on it would read
//               SAME, a verdict nobody earned. It blocks, and --with-stale-
//               citations does not defer it; --with-unread-citations
//               (`withUnread`) takes it in on the record instead, as the stale
//               ones are: the fingerprint lists it (unreadRecord), and every
//               later `bench update` reads the list back (acceptedUnread) and
//               names each function as owed a re-read until a re-read is
//               recorded for the body it has then. That flag defers a body
//               never recorded and nothing else, and on purpose: the list it
//               writes keeps the only sign that nothing compared the body with
//               its sentence. A body that CHANGED is never deferred by it:
//               there the acceptance writes the new shape over the old, and
//               with it goes the only sign that the formula changed.
//               A re-read on the record (`rereads`, the ledger's) for the
//               body a never-recorded function has now settles it as well:
//               bench update --reread records one, as for a changed body.
// Every reason that holds past the first three is given, joined, so one run
// says all of what is left to do.
export function acceptGate({ report = [], codeError = null, against = false, withStale = false, levels = null, neverRecorded = [], withUnread = false, install = undefined, preview = false, moved = [], bodies = undefined, rereads = [] } = {}) {
  if (against) return { ok: false, stale: [], reason: '--accept cannot be combined with --against: the diff shown is against another copy of the data, not against the fingerprint being replaced' };
  if (codeError) return { ok: false, stale: [], reason: `the bytecode is unreadable (${codeError}), so the citation table cannot be recorded - fix the reader first` };
  if (levels?.was?.read && levels.now && !levels.now.read) {
    return { ok: false, stale: [], reason: `this install's level files cannot be read (${levels.now.why ?? 'no reason given'}) and the accepted build's were: accepting would replace their record with none, and what moved in them would never be listed - fix the reader first` };
  }
  const reasons = [];
  if (moved?.length) reasons.push(`the install moved while this report was made (${moved.join(', ')}) - Steam is at work on it; run again once it is done`);
  const branch = install === undefined ? null : branchVerdict(install, { preview });
  if (branch && !branch.ok) reasons.push(branch.reason);
  const unsettled = (neverRecorded ?? []).filter((b) => !rereadOf(rereads, b));
  const fns = unsettled.map((b) => b.qualified);
  if (fns.length && !withUnread) {
    const n = unsettled.reduce((s, b) => s + (b.keys?.length || 1), 0);
    reasons.push(`${n} citation${n > 1 ? 's were' : ' was'} never recorded by an --accept, on another build than the one the table was recorded on `
      + `(${fns.length} function${fns.length > 1 ? 's' : ''}: ${fns.slice(0, 6).join(', ')}${fns.length > 6 ? ', ...' : ''}): the table holds no body for ${n > 1 ? 'them' : 'it'}, so nothing on the record says which body ${n > 1 ? 'each sentence was' : 'the sentence was'} read against - `
      + `\`bench update\` lists ${n > 1 ? 'them' : 'it'} as UNREAD; --with-unread-citations takes ${n > 1 ? 'them' : 'it'} in as ${n > 1 ? 'they are' : 'it is'}, on the record: the fingerprint lists ${n > 1 ? 'them' : 'it'}, and every later \`bench update\` names ${n > 1 ? 'each' : 'it'} as owed a re-read `
      + '(--with-stale-citations does not defer them); or read each and record it: bench update --reread <function> --note "<what was read, and the verdict>"');
  }
  const unread = (bodies ?? []).filter((b) => !rereadOf(rereads, b));
  if (unread.length) {
    reasons.push(`${unread.length} changed formula${unread.length > 1 ? 's have' : ' has'} no re-read on the record for the body ${unread.length > 1 ? 'they have' : 'it has'} now `
      + `(${unread.slice(0, 6).map((b) => b.qualified).join(', ')}${unread.length > 6 ? ', ...' : ''}) - read each and record it: `
      + 'bench update --reread <function> --note "<what was read, and the verdict>"');
  }
  const stale = staleCitations(report);
  if (stale.length && !withStale) {
    const by = (st) => stale.filter((x) => x.state === st).length;
    const parts = ['MISSING', 'SUSPECT', 'AMBIGUOUS', 'ANON'].filter((st) => by(st))
      .map((st) => `${by(st)} ${st === 'ANON' ? 'anonymous and stale' : st === 'AMBIGUOUS' ? 'AMBIGUOUS (a bare name several functions answer to, placed by the shift its neighbours measured)' : st}`);
    reasons.push(`${stale.length} citation${stale.length > 1 ? 's are' : ' is'} stale (${parts.join(', ')}): ${stale.slice(0, 8).map((x) => x.key).join(', ')}${stale.length > 8 ? ', ...' : ''}. `
      + 'Run `bench update --reanchor` to see what can be rewritten mechanically and what needs a person, '
      + 'or pass --with-stale-citations to accept anyway and have the list recorded in the fingerprint');
  }
  const facts = fns.length ? { neverRecorded: fns } : {};
  const verdict = branch ? { recorded: branch.ok ? branch.recorded : null, note: branch.note ?? null, ...(branch.ok && branch.basis ? { basis: branch.basis } : {}) } : {};
  const bodyFacts = bodies === undefined ? {} : { unread: unread.map((b) => b.qualified) };
  if (reasons.length) return { ok: false, stale, reason: reasons.join('; and '), ...verdict, ...bodyFacts, ...facts };
  return { ok: true, stale, ...verdict, ...bodyFacts, ...facts };
}

// The citations never recorded: written after the last --accept, so the
// table holds no body for them (`unrecorded`), and read on ANOTHER build than
// the one that table was recorded on (`sameBoot` false). Whether a sentence
// was read against the body under it now - written on this build - or
// against the accepted build's - written before the patch, its number since
// re-anchored or not - the record cannot tell: only an acceptance hashes a
// body, and none hashed these. Owed a re-read, as a CHANGED body is; never
// "the same". On the build the table was recorded on there is one body to
// have read, and --accept records it. A stub or a citation that resolves
// nowhere is its own case (STUB, MISSING), and a SUSPECT pick is not resolved
// at all.
export function unreadCitations(report, { sameBoot = false } = {}) {
  if (sameBoot) return [];
  return (report ?? []).filter((c) => c.unrecorded && (c.state === 'OK' || c.state === 'MOVED') && !c.suspect);
}

// ...one entry per function, as a changed body is given one: a function cited
// at several places is one formula to re-read. Its qualified name, the body it
// has on this build (`shapeNow`, `opsNow`; `shapeWas` null - none was ever
// recorded), every citation of it as written and where they sit, and whether
// a user is told one of them.
export function neverRecordedBodies(citations, code) {
  const out = new Map();
  for (const c of citations ?? []) {
    if (!c.qualified) continue;
    let e = out.get(c.qualified);
    if (!e) {
      const findex = c.now ?? c.cached;
      const b = code ? bodyShape(code, findex) : null;
      e = { qualified: c.qualified, findex, shapeWas: null, shapeNow: b?.shape ?? null, opsWas: null, opsNow: c.ops ?? b?.ops ?? null, keys: [], at: [], printed: false, neverRecorded: true };
      out.set(c.qualified, e);
    }
    e.keys.push(`${c.name}@${c.cached}`);
    for (const a of c.at ?? c.in ?? []) if (!e.at.includes(a)) e.at.push(a);
    e.printed ||= !!c.printed;
  }
  return [...out.values()].sort((a, b) => (b.printed - a.printed) || a.qualified.localeCompare(b.qualified));
}

// The list an acceptance writes into the fingerprint (`unreadCitations`), as
// --with-stale-citations writes its own: every function it takes in never
// recorded (--with-unread-citations), with the body it was taken in at and
// the date, and every one an earlier acceptance took in that is still cited,
// by its name or by a citation of it whose name went, and not re-read since (acceptedUnread
// `open`), with its first date and its citations as written now. The
// acceptance hashes their
// bodies like any other; this list is what says nothing on the record
// compared them with what their sentences read. Empty: nothing to write.
export function unreadRecord(taken = [], carried = [], { at = null } = {}) {
  const out = new Map();
  for (const d of carried ?? []) {
    if (d.open) out.set(d.qualified, { qualified: d.qualified, keys: d.keys, shape: d.shape ?? null, since: d.since ?? null });
  }
  for (const b of taken ?? []) {
    if (!out.has(b.qualified)) out.set(b.qualified, { qualified: b.qualified, keys: b.keys, shape: b.shapeNow ?? null, since: at });
  }
  return [...out.values()].sort((a, b) => a.qualified.localeCompare(b.qualified));
}

// What became of the functions an earlier --accept --with-unread-citations
// took in: each against today's report (`state`), by the function -
//   CITED      still cited by its name: every citation of it as written,
//              where they sit, whether one is printed, and its body as the
//              last acceptance recorded it, SAME, or CHANGED since;
//   MISSING    its name resolves nowhere now, and a citation of it still
//              stands: a patch renamed or removed the function, and the
//              sentence went with it unread;
//   ELSEWHERE  ...or that citation resolves to another function now (`now`);
//   GONE       cited nowhere: the next --accept drops it from the list.
// Its name gone, a citation of it is one the list holds (`keys`, as written
// at the acceptance) - or one written since the table was recorded (the
// table holds no record of it as written) under a spelling that names this
// function: what a --reanchor --write after the acceptance made of one the
// list holds, since a re-anchor rewrites the number and at most the
// spelling, to another name of the same function. A citation of another
// function written since under such a spelling is taken for one too: that
// keeps a function owed that may not be, and never drops one that is - a
// sentence rewritten for the function that holds the name now, under the
// spelling it had, is the same text at the same place as what a re-anchor
// writes, and nothing in the source tells the two apart. So an ELSEWHERE
// entry also names, for each citation of it that resolves to another
// function now, the spelling that names that function alone and is no name
// of this one, at its number now (`close`; the full name where no shorter
// spelling does, or no bytecode is given): a sentence about the function
// there now, written so, is no citation of this one - and the entry closes
// once no citation of it is left, so it also names those of its citations
// that resolve nowhere now (`missing`, as written): each is still a citation
// of it until it is rewritten for where the function went.
// Any but GONE stays owed a re-read (`open`) on every build: nothing on the
// record says it was read - until a re-read is recorded for the body it has
// NOW (`rereads`: the ledger's entries, { qualified, shapeNow, ... }; the one
// that matched is `settled`). That takes the bytecode: without it no body is
// known, and nothing settles. A settled one is owed nothing, and the next
// --accept drops it from the list (unreadRecord) as it drops a GONE one; a
// re-read of a body the function has since moved on from settles nothing.
// Given the bytecode, a CITED one also says where its function is and the
// body it has now, in the fields a changed body is described by (`findex`,
// `shapeWas` - the body it was taken in at - `shapeNow`, `opsWas`, `opsNow`,
// `keys`, `at`), so the request that records the re-read of a changed formula
// finds it, and ties the re-read to that body, the same way.
export function acceptedUnread(stored, report, code = null, { rereads = [] } = {}) {
  const list = Array.isArray(stored?.unreadCitations) ? stored.unreadCitations : [];
  if (!list.length) return [];
  const table = stored?.citations ?? {};
  const bare = (s) => String(s ?? '').replace(/\$/g, '');
  return list.map((d) => {
    const cites = (report ?? []).filter((c) => c.qualified === d.qualified && c.state !== 'MISSING');
    // Its name found nowhere: what the citations of it resolve to now - the
    // ones the list holds, and the ones written since under a name of it.
    const nameOf = (s) => bare(d.qualified) === bare(s) || bare(d.qualified).endsWith(`.${bare(s)}`);
    const names = (c) => c.name !== 'fn' && nameOf(c.name);
    const lost = cites.length ? [] : (report ?? []).filter((c) => (d.keys ?? []).includes(`${c.name}@${c.cached}`)
      || (!table[`${c.name}@${c.cached}`] && names(c)));
    // The shortest spelling of another function that is no name of this one
    // and that a citation resolves to that function alone (as
    // resolveCitations finds its candidates: the exact name, else every name
    // it is a dot-suffix of).
    const apart = (q) => {
      const all = code?.fnNames ? [...code.fnNames.values()] : [];
      const segs = String(q).split('.');
      for (let k = 1; k < segs.length; k++) {
        const s = segs.slice(-k).join('.');
        if (nameOf(s)) continue;
        const exact = all.filter((x) => bare(x) === bare(s));
        const cand = exact.length ? exact : all.filter((x) => bare(x).endsWith(`.${bare(s)}`));
        if (cand.length === 1 && cand[0] === q) return s;
      }
      return q;
    };
    const live = cites.length ? cites : lost;
    const at = [];
    for (const c of live) for (const a of c.at ?? c.in ?? []) if (!at.includes(a)) at.push(a);
    const findex = cites.length ? cites[0].now ?? cites[0].cached : null;
    const state = cites.length ? 'CITED' : !lost.length ? 'GONE' : lost.every((c) => c.state === 'MISSING') ? 'MISSING' : 'ELSEWHERE';
    const shapeNow = code && findex != null ? bodyShape(code, findex)?.shape ?? null : null;
    const settled = shapeNow ? (rereads ?? []).find((r) => r?.qualified === d.qualified && r.shapeNow === shapeNow) ?? null : null;
    return {
      qualified: d.qualified, since: d.since ?? stored.at ?? null, shape: d.shape ?? null, state,
      keys: live.map((c) => `${c.name}@${c.cached}`), at, printed: live.some((c) => c.printed),
      body: cites.some((c) => c.body === 'CHANGED') ? 'CHANGED' : cites[0]?.body ?? null, ops: cites[0]?.ops ?? null,
      ...(state === 'ELSEWHERE' ? { now: [...new Set(lost.filter((c) => c.qualified).map((c) => c.qualified))],
        close: [...new Set(lost.filter((c) => c.qualified && c.qualified !== d.qualified).map((c) => `${apart(c.qualified)}@${c.now ?? c.cached}`))],
        missing: lost.filter((c) => c.state === 'MISSING').map((c) => `${c.name}@${c.cached}`) } : {}),
      settled, open: live.length > 0 && !settled,
      ...(code && findex != null ? { findex, shapeWas: d.shape ?? null, shapeNow, opsWas: null, opsNow: cites[0]?.ops ?? null } : {}),
    };
  });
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
// done. So is a list of functions taken in unread that names one cited
// nowhere, or one re-read since for the body it has now (given the bytecode
// and the re-reads on record: acceptedUnread).
export function fingerprintGaps(stored, current, { report = null, code = null, rereads = [] } = {}) {
  const gaps = [];
  for (const k of ['core', 'numeric', 'hooks', 'talents', 'talentTrees', 'others', 'schema', 'code']) {
    if (!stored?.[k] && current?.[k]) gaps.push(k);
  }
  // Rows hashed by an older recipe (HASH_VERSION): the next diff would have to
  // re-hash them from rows this machine may not keep.
  if ((stored?.hashVersion ?? 1) !== (current?.hashVersion ?? 1)) gaps.push('hashVersion');
  // A sheet the bench has read since (SHEETS grew): the stored record holds
  // it whole among the unread sheets, or not at all, so the next patch's diff
  // would find it tracked for the first time and compare none of its rows -
  // nor its whole hash, which `others` no longer carries on the install's
  // side. `model` joined so (the widths Frozen Orb's reach is priced by).
  const untracked = stored?.sheets ? Object.keys(current?.sheets ?? {}).filter((s) => !(s in stored.sheets)) : [];
  if (untracked.length) gaps.push(`sheets (${untracked.join(', ')})`);
  // The level files: never recorded, recorded unreadable and read now, or
  // recorded by another recipe than this code writes (sources.mjs
  // PREFAB_RECIPE) - not the same kind of record, so nothing to diff against.
  if (current?.prefabs?.read && (!stored?.prefabs?.read || recipeOf(stored.prefabs) !== recipeOf(current.prefabs))) gaps.push('prefabs');
  // Which Steam build and branch it is: never recorded, recorded as another
  // build or branch, or recorded as not live and live now - the same hashes
  // on the public branch after the preview that carried them went live are a
  // live build, and only an --accept says so. A live acceptance that reads
  // behind or unknown now is no gap: Steam listing a newer build, or its
  // cache unreadable for a moment, is no new fact about THIS build, and
  // recording it so would need --preview and bar the release.
  const s = stored?.steam, c = current?.steam;
  if (c && (!s || s.build !== c.build || s.branch !== c.branch || (s.verdict !== 'live' && c.verdict === 'live'))) gaps.push('steam');
  // How items are obtained: never recorded, recorded by another version of
  // its reader (diffAcquisition does not diff across versions), or recorded
  // without the level files that are read now.
  if (current?.acquisition && (stored?.acquisition?.v !== current.acquisition.v
    || (current.acquisition.read?.levels && !stored.acquisition.read?.levels))) gaps.push('acquisition');
  const strip = (t) => JSON.stringify(Object.fromEntries(Object.entries(t ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  if (current?.citations && strip(stored?.citations) !== strip(current.citations)) gaps.push('citations');
  if (report && deferredCitations(stored, report).some((d) => !d.open)) gaps.push('staleCitations');
  // ...and the list of what an acceptance took in unread, naming a function
  // nothing cites any more, or one a re-read settled.
  if (report && acceptedUnread(stored, report, code, { rereads }).some((d) => !d.open)) gaps.push('unreadCitations');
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
//   ...on a body CHANGED, or one never recorded (`unrecorded`: cited after the
//   last --accept)            the same, and the edit says so: the sentence
//                             is owed a re-read, and --accept on another
//                             build refuses a body the table holds none of
//                             unless --with-unread-citations takes it in on
//                             the record (acceptGate) - the rewrite only says
//                             where the function went
//   ...on a function an acceptance took in unread and nobody has re-read
//   (`unread`: qualified name -> the date it was taken in, acceptedUnread's
//   open ones)                the same, and the edit says that too
//                             (`takenUnread`): its body may read SAME, and
//                             still nothing on the record compared it with
//                             the sentence
//   ...a citation of a function an acceptance took in unread that no
//   citation resolves to now (`taken`: acceptedUnread's open entries; one
//   MISSING or ELSEWHERE, by the citations of it as written now, its `keys`)
//                             never rewritten; listed under MANUAL with where
//                             it lands now. Its name went, or the bare name
//                             lands on a neighbour, so this one resolves to
//                             another function: a shift onto a same-named
//                             neighbour, under the spelling that names that
//                             one alone, writes the very text that closes the
//                             entry (acceptedUnread `close`) - a sentence
//                             nobody re-read, said to be about a function it
//                             may never have read, and the owed re-read gone
//                             from the list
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
export function planReanchor(code, roots, { known = null, only = null, deferred = null, unread = null, taken = null, build = null } = {}) {
  const res = resolveCitations(code, roots, { known, deferred, build });
  const edits = [], manual = [];
  // The citations of a function taken in unread that no citation resolves to
  // now, by key - and where each function is, if its name is still there.
  const nameGone = new Map();
  for (const d of taken ?? []) {
    if (!d?.open || (d.state !== 'MISSING' && d.state !== 'ELSEWHERE')) continue;
    for (const k of d.keys ?? []) if (!nameGone.has(k)) nameGone.set(k, d);
  }
  const findexOf = new Map();
  for (const [fi, n] of code?.fnNames ?? []) if (!findexOf.has(n)) findexOf.set(n, fi);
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
    if (c.name === 'fn' || c.state === 'MISSING' || c.state === 'ELSEWHERE' || c.state === 'OK' || (c.state === 'STUB' && !c.stale)) continue;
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
    // (A read of another build, every line of it saying so, is judged on
    // that build: nothing to rewrite here.)
    if (c.state === 'OK' || c.state === 'ELSEWHERE') continue;
    if (c.state === 'MISSING') { say(c.hint?.text ?? 'no function of that name on this build - the formula it anchored is unverified until the new code is read'); continue; }
    if (c.state === 'ANON') {
      say(anonWhy(c), { predicted: c.predicted ?? undefined });
      continue;
    }
    if (c.state === 'STUB' && !c.stub?.recorded && !c.stub?.dated && !c.stub?.said) {
      say(`${c.qualified}@${c.now ?? c.cached} is a server-only stub on this build (${c.ops} ops, throws "${c.stub.thrown}") - the body this sentence read is not in the client any more; reword it to say which build the read dates from`
        + (c.stale ? `. The number is stale too (now @${c.now})` : '')
        + (c.stub.acceptedStale ? `. It was accepted stale${c.stub.since ? ` on ${String(c.stub.since).slice(0, 10)}` : ''} (--with-stale-citations): that dated the stub, it did not deal with this sentence`
          : c.stale && c.stub.since ? `. The stub is annotated since ${String(c.stub.since).slice(0, 10)}, but no --accept ever recorded this sentence at a number that was true` : ''),
      { now: c.now ?? c.cached });
      continue;
    }
    if (c.state === 'STUB' && (!c.stale || c.stub?.dated || c.stub?.said)) continue;
    if (c.suspect) {
      say(`could not be placed: ${c.off ?? '?'} slots off ${c.via}; candidates ${(c.candidates ?? []).join(', ')} - qualify it as Class.method@findex`, { now: c.now });
      continue;
    }
    const gone = nameGone.get(key);
    if (gone) {
      say(`taken in unread by the acceptance of ${String(gone.since ?? '?').slice(0, 10)}, and its function ${gone.qualified} `
        + (findexOf.has(gone.qualified) ? `is @${findexOf.get(gone.qualified)} on this build, and no citation resolves to it` : 'has no such name on this build')
        + `: this citation lands on ${c.qualified ?? '?'}@${c.now ?? c.cached} - re-read the sentence and write it for the function it is about`, { now: c.now });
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
        // A body never recorded moves like any other - the name is the
        // identity - and the edit says the table holds none of it: the number
        // is rewritten, the sentence is owed a re-read (unreadCitations), as
        // one on a CHANGED body is.
        body: c.body ?? null, ...(c.unrecorded ? { unrecorded: true } : {}), ...(c.callees ? { callees: c.callees } : {}),
        ...(c.qualified && unread?.has(c.qualified) ? { takenUnread: { since: unread.get(c.qualified) ?? null } } : {}), printed: s.printed,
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
    // Cited only for bodies this client leaves empty (classesOf), by name.
    if (newCode.emptyCited?.[cls]) entry.emptyCited = newCode.emptyCited[cls].split(' ');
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
  if (!oldRec || !newRec) return { ...out, unknown: true, missing: { was: !oldRec, now: !newRec, readNow: !!newRec?.read } };
  if (!oldRec.read || !newRec.read) {
    // Stored unread, read now: nothing to diff against, and --accept records
    // it. Each side keeps its own reason: either may be the one printed.
    return { ...out, unknown: true,
      unread: { was: !!oldRec.read, now: !!newRec.read, wasWhy: oldRec.read ? null : oldRec.why ?? null, nowWhy: newRec.read ? null : newRec.why ?? null },
      changed: !!oldRec.read && !newRec.read };
  }
  // Written by another recipe (sources.mjs PREFAB_RECIPE): what the two hold
  // is not the same kind of record, and a level that hashes otherwise says
  // nothing about the game. Not diffed - a gap, which --accept fills.
  if (recipeOf(oldRec) !== recipeOf(newRec)) return { ...out, unknown: true, recipe: { was: recipeOf(oldRec), now: recipeOf(newRec) } };
  const map = (a = {}, b = {}) => ({
    added: Object.keys(b).filter((k) => !(k in a)).map((k) => ({ key: k, to: b[k] })),
    removed: Object.keys(a).filter((k) => !(k in b)).map((k) => ({ key: k, from: a[k] })),
    changed: Object.keys(b).filter((k) => k in a && a[k] !== b[k]).map((k) => ({ key: k, from: a[k], to: b[k] })),
  });
  out.gates = map(oldRec.gates, newRec.gates);
  // Both sides' gates whole: a Heroic is judged on two gates of its row and
  // on every dungeon its boss stands in, so the work list needs the rest too -
  // and both sides' links of a boss to its dungeons (`heroic`; null from a
  // record written before they were kept).
  out.gatesWas = oldRec.gates ?? {};
  out.gatesNow = newRec.gates ?? {};
  out.heroicWas = oldRec.heroic ?? null;
  out.heroicNow = newRec.heroic ?? null;
  out.shops = map(oldRec.shops, newRec.shops);
  out.levels = map(oldRec.levels, newRec.levels);
  out.statusEnum = diffSchema({ sheets: { e: oldRec.statusEnum ?? {} }, customTypes: {} }, { sheets: { e: newRec.statusEnum ?? {} }, customTypes: {} })
    .sheets.e ?? { added: [], removed: [], changed: [] };
  const moved = (d) => d.added.length + d.removed.length + d.changed.length > 0;
  out.changed = moved(out.gates) || moved(out.shops) || moved(out.levels) || moved(out.statusEnum);
  return out;
}

// HOW ITEMS ARE OBTAINED, old against new (sources.mjs acquisitionPrint):
// what the search CONCLUDES, whatever input moved it - a sheet the fingerprint
// does not track row by row, a level file, a literal in the compiled code. The
// diff and its routing, in one place:
//   a shape of reference nobody reviewed       model: "a new way to obtain
//                                              items" - read the code that uses
//                                              it, then list it in sources.mjs
//   ...and one the stored record holds too,    model, on every update until it
//   one a store unread on one side hides, or   is listed: REVIEWED is the
//   any at all while nothing can be diffed     code's, so the new record alone
//                                              says it
//   a way that handed items out, gone           model
//   a column on a merchant's line, or a shop   model when the shop reader does
//   column on the merchant's row               not read it (a price, a limit, a
//                                              condition a purchase may now be
//                                              held to)
//   a currency offers ask for, new             model - and said premium when
//                                              the cash shop's code names it;
//                                              one no offer asks for now: a note
//   the stored record's premium currency, no   model, and it stays premium
//   longer named premium (the read was lost)
//   a premium read that names no currency      model, and no in-game buy item
//   a merchant whose offers moved while its    model: a table it sells from, a
//   lines did not                              sell price, a row level or a
//                                              gate moved under it
//   combat gear worn in a slot that an open    in-game: buy one, log its
//   merchant sells now, paid in currencies     snap_gear (the level a bought
//   spendable now, and that no open merchant   piece arrives at is read, not
//   sold before at a price a plan could pay    yet seen) - a currency new as
//                                              earned is its own model item,
//                                              named as the step that comes
//                                              first
//   stat-bearing rows whose state, floor or    model when the state, floor or
//   source kinds moved, grouped by the move     ceiling moved; a note when only
//                                              the kinds did
//   this side's level files parsed, with a     model: read the game's status
//   release status no rule judges              check for the case - until then
//                                              only their shapes compare
//   this side's level files there and NOT      model: nothing in them is
//   parsed (a container the reader does not    compared - unless the level
//   parse, a partial install, an archive       files' own item (prefabs-unread)
//   that will not open)                        already says it
//   a side the reader failed on                model: nothing was compared
// `prefabs` is the level files' own diff (diffPrefabs): a merchant added,
// removed or with another list is already its work item, and is a note here
// - model work here only when that record cannot say. Unknown when either
// side has no record or another version of the reader wrote it (a shape
// nobody has reviewed is routed all the same); a store one side could not
// read (the level files, the bytecode) is not compared - and the level files
// PARSED with a gate no rule judges compare by their shapes alone.
// `rowsChanged` is the item rows that changed since the stored fingerprint's
// build; a stored record of another build (`baseline`, which bench update
// --acquisition-from sets) is diffed with none (diffFingerprints).
export function diffAcquisition(oldA, newA, { prefabs = null, rowsChanged = null } = {}) {
  const none = () => ({ added: [], removed: [], changed: [] });
  // `rows`: whether how each stat-bearing row is obtained was compared at
  // all, and why not - a note that points at the acquisition items must not
  // claim a comparison that was never made. `baseline`: what the stored
  // record is when it is not the stored fingerprint's own (a record saved on
  // another build, or a kept copy read here) - null when it is.
  const out = {
    unknown: false, why: null, levels: true, parsed: true, rows: { compared: false, why: null }, baseline: oldA?.baseline ?? null,
    shapes: none(), offerColumns: none(), currencies: none(), merchants: none(), items: [], work: [],
  };
  const asOf = (v) => String(v ?? '').split(':')[0];
  const countOf = (v) => Number(String(v ?? '').split(':')[1] ?? 0);
  const target = (k) => (/-> lootTable$/.test(k) ? 'loot table' : 'item');
  const plural = (n, k) => `${n} ${target(k)}${n === 1 ? '' : 's'}`;
  // "prefab <type> (undeclared) -> item": the type data.cdb does not declare.
  const undeclaredType = (k) => /^prefab (.+) \(undeclared\) -> /.exec(k)?.[1] ?? k;
  // A SHAPE NOBODY HAS REVIEWED is model work whatever the stored side holds:
  // REVIEWED is in the code (sources.mjs), so the new record alone says it -
  // on the first update after the record existed, after the reader's version
  // moved, and on every update after an --accept stored it, until somebody
  // reads the code that uses it and lists it. One item per shape: one new
  // against the stored record is the "a new way to obtain items" item below.
  const unreviewedNow = () => (newA && !newA.error ? Object.keys(newA.shapes ?? {}) : [])
    .filter((k) => /\(unreviewed\)$/.test(asOf(newA.shapes[k])));
  const routeUnreviewed = (k, why) => {
    const as = asOf(newA.shapes[k]).replace(/ \(unreviewed\)$/, ''), n = countOf(newA.shapes[k]);
    const holds = as === 'dynamic' ? `a dynamic column (typed by nothing) holds ${n} ${target(k)} id${n === 1 ? '' : 's'} at this path, each kept as a mention and none followed`
      : as === 'undeclared' ? `level-file rows of a type data.cdb does not declare (${undeclaredType(k)}) name ${plural(n, k)}, each kept as a mention and none followed`
        : `rows name ${plural(n, k)} at this path, read as "${as}" by a rule nobody has checked against the game's code for it`;
    out.shapes.unreviewed.push({ key: k, readAs: as, ids: n, why });
    out.work.push({
      kind: 'acquisition-shape-unreviewed', id: k, needs: 'model',
      why: `a way of naming items nobody has reviewed: ${holds} (${why}) - read the code that ${as === 'undeclared' ? 'reads rows of that type' : 'uses the column'}, `
        + `then ${as === 'dynamic' || as === 'undeclared' ? 'give it a reader if it hands items out, and ' : ''}list the shape in sources.mjs REVIEWED`,
    });
  };
  out.shapes.unreviewed = [];
  // THE LEVEL FILES' THREE READ STATES: not parsed; parsed, with a release
  // status in them no rule judges (sources.mjs buildSources keeps their
  // shapes, and no merchant, offer or row obtained through them); read. A
  // record that does not say (`parsed` came later) parsed them exactly when it
  // read them.
  const parsedOf = (A) => !!(A?.read?.parsed ?? A?.read?.levels);
  // ...and THIS side parsed with a gate no rule judges is one model item,
  // whatever the stored side holds: it is this build's alone.
  const routeGate = () => {
    if (!newA || newA.error || newA.read?.levels || !parsedOf(newA)) return;
    const gate = newA.read?.gate ?? null;
    out.work.push({
      kind: 'acquisition-gate-unjudged', id: gate ?? 'a release status in the level files', needs: 'model',
      why: `this build's level files were read, and a release status in them is a case the reader has no rule for (${gate ?? 'the record does not say which'}): `
        + 'none of their merchants, offers or gear, nor any row obtained through them, is in the record, and of the level files only the ways their rows name items are compared - '
        + 'read the game\'s status check ($HData.checkStatus) for that case, and teach sources.mjs STATUS_OPEN it',
    });
  };
  // THIS side's level files there and not parsed (sources.mjs readPrefabRows:
  // a container it does not parse, a partial install, an archive that will
  // not open - the print's `levelsUnread`): one model item, whatever the
  // stored side holds, since a print that read nothing in them diffs as
  // "nothing moved" there. Not when the level files' own record already
  // routes it (workList's prefabs-unread: they were read on the stored side).
  const routeLevelsUnread = () => {
    if (!newA || newA.error || parsedOf(newA) || !newA.read?.levelsUnread) return;
    if (prefabs?.unread?.was && !prefabs.unread.now) return;
    out.work.push({
      kind: 'acquisition-levels-unread', id: 'the level files', needs: 'model',
      why: `this build's level files could not be read (${newA.read.levelsUnread}): none of their merchants, offers or gear is in the record, and no merchant, offer, gate or chest in them is compared - `
        + 'make sources.mjs readPrefabRows read them',
    });
  };
  // A side the reader FAILED on (sources.mjs acquisitionPrintOf's {v, error}):
  // nothing of how items are obtained was compared - one model item, never a
  // silent "unknown".
  const routeFailed = () => {
    const failed = [[newA, 'this data'], [oldA, 'the stored side']].filter(([A]) => A?.error);
    if (!failed.length) return;
    out.work.push({
      kind: 'acquisition-reader-failed', id: 'the acquisition reader', needs: 'model',
      why: `the acquisition reader failed on ${failed.map(([A, side]) => `${side} (${A.error})`).join(' and on ')} - nothing about how items are obtained was compared: `
        + 'make sources.mjs acquisitionRecord read it',
    });
  };
  const unknown = (why) => {
    for (const k of unreviewedNow()) routeUnreviewed(k, `not diffed: ${why}${!oldA ? ' - it may be new on this build' : ''}`);
    routeGate();
    routeLevelsUnread();
    routeFailed();
    return { ...out, unknown: true, why, rows: { compared: false, why } };
  };
  if (!oldA || !newA) return unknown(!oldA ? 'the stored fingerprint records none' : 'this data gives none');
  if (oldA.v !== newA.v) return unknown(`the stored record was written by another version of the reader (v${oldA.v ?? '?'}, now v${newA.v})`);
  if (oldA.error || newA.error) return unknown(`the reader could not read ${oldA.error ? 'the stored side' : 'this data'} (${oldA.error ?? newA.error})`);
  // Judged for another server, a Beta merchant is open on one side and shut
  // on the other: every offer it makes would read as moved.
  if ((oldA.server ?? 'live') !== (newA.server ?? 'live')) {
    return unknown(`the stored record was judged for the "${oldA.server ?? 'live'}" server, and this one for "${newA.server ?? 'live'}"`);
  }
  // A store compares only when both sides read it: the level files' shapes
  // need them parsed on both sides, their merchants and gear read (every gate
  // judged) on both, the code's shape needs the bytecode on both, and how a
  // row is obtained needs both stores.
  out.levels = !!(oldA.read?.levels && newA.read?.levels);
  out.parsed = parsedOf(oldA) && parsedOf(newA);
  const codeBoth = !!(oldA.read?.code && newA.read?.code);
  const levelsWhy = (A, side) => (!parsedOf(A) ? `${side} read no level files${A.read?.levelsUnread ? ` (${A.read.levelsUnread})` : ''}`
    : !A.read?.levels ? `${side === 'this side' ? 'this side\'s' : 'the stored side\'s'} level files state a release status the reader has no rule for (${A.read?.gate ?? 'the record does not say which'})` : '');
  const unreadBy = [levelsWhy(oldA, 'the stored side'), levelsWhy(newA, 'this side'),
    !oldA.read?.code ? 'the stored side read no bytecode' : '', !newA.read?.code ? 'this side read no bytecode' : ''].filter(Boolean);
  out.rows = { compared: out.levels && codeBoth, why: unreadBy.length ? unreadBy.join(', ') : null };
  routeGate();
  routeLevelsUnread();
  const inScope = (key) => (/^code /.test(key) ? codeBoth : /^prefab /.test(key) ? out.parsed : true);
  const same = (x, y) => (x && typeof x === 'object' ? JSON.stringify(x) === JSON.stringify(y) : x === y);
  const map = (a = {}, b = {}, keep = () => true) => ({
    added: Object.keys(b).filter((k) => keep(k) && !(k in a)),
    removed: Object.keys(a).filter((k) => keep(k) && !(k in b)),
    changed: Object.keys(b).filter((k) => keep(k) && k in a && !same(a[k], b[k])),
  });
  const sh = map(oldA.shapes, newA.shapes, inScope);
  out.shapes = { added: sh.added, removed: sh.removed, changed: sh.changed.filter((k) => asOf(oldA.shapes[k]) !== asOf(newA.shapes[k])), unreviewed: [] };
  // A merchant line's schema is the data's, and its nested sheets are the ones
  // the level files' offer shapes sit in: parsed is enough.
  out.offerColumns = out.parsed ? map(oldA.offerColumns, newA.offerColumns) : none();
  out.currencies = out.levels ? map(oldA.currencies, newA.currencies) : none();
  const name = (k) => (newA.names?.[k] ?? oldA.names?.[k] ? `${newA.names?.[k] ?? oldA.names[k]} (${k})` : k);
  const list = (ids) => `${ids.slice(0, 6).map((x) => x.replace(/#\d+$/, '')).join(', ')}${ids.length > 6 ? ` and ${ids.length - 6} more` : ''}`;
  const GIVING = new Set(['offer', 'loot', 'gives', 'craft']);
  // The stat-bearing rows are kept by how they are obtained (way -> ids).
  const byRow = (m = {}) => {
    const out = {};
    for (const [way, ids] of Object.entries(m)) for (const id of String(ids).split(' ')) if (id) out[id] = way;
    return out;
  };
  const rowsWas = byRow(oldA.items), rowsNow = byRow(newA.items);
  const work = (kind, id, needs, why) => out.work.push({ kind, id, needs, why });

  for (const k of out.shapes.added) {
    const as = asOf(newA.shapes[k]);
    const n = countOf(newA.shapes[k]);
    if (!/\(unreviewed\)$/.test(as)) {
      work('acquisition-shape-added', k, 'none', `a reviewed way of naming ${target(k)}s is in use now (${as}, ${n}) - the search follows it`);
    } else if (/^dynamic\b/.test(as)) {
      // A dynamic column is typed by nothing: the search keeps its ids as
      // mentions and follows none of them.
      work('acquisition-shape-added', k, 'model', `a dynamic column (typed by nothing) now holds ${n} ${target(k)} id${n === 1 ? '' : 's'} at this path - `
        + 'the search keeps each as a mention and follows none: read the code that uses the column, and give it a reader if it hands items out (then list the shape in sources.mjs REVIEWED)');
    } else if (/^undeclared\b/.test(as)) {
      // A level-file row of a type data.cdb does not declare: no schema at
      // all, so nothing in it is walked - the ids found in it are mentions.
      work('acquisition-shape-added', k, 'model', `a new structure in the level files: rows of a type data.cdb does not declare (${undeclaredType(k)}) now name ${plural(n, k)} - `
        + 'no schema says what the rows are, so the search keeps each id as a mention and follows none: read the code that reads rows of that type, '
        + 'give it a reader if it hands items out, then list the shape in sources.mjs REVIEWED');
    } else {
      work('acquisition-shape-added', k, 'model', `a new way to obtain items: rows now name ${plural(n, k)} at this path, `
        + `and the search reads it as "${as.replace(/ \(unreviewed\)$/, '')}" by a rule nobody has checked against the game's code for it - read the code that uses the column, then list the shape in sources.mjs REVIEWED`);
    }
  }
  // ...and every other shape nobody has reviewed: one the stored record holds
  // too (an --accept recorded it and reviewed nothing), or one a store unread
  // on one side kept out of the comparison above.
  const routedAdded = new Set(out.shapes.added);
  for (const k of unreviewedNow()) {
    if (routedAdded.has(k)) continue;
    routeUnreviewed(k, k in (oldA.shapes ?? {}) ? 'the stored record holds it too, and nobody has reviewed it since'
      : `not compared: ${/^prefab /.test(k) ? 'one side read no level files' : 'one side could not read the store it is in'}`);
  }
  for (const k of out.shapes.removed) {
    const as = asOf(oldA.shapes[k]).replace(/ \(unreviewed\)$/, '');
    work('acquisition-shape-removed', k, GIVING.has(as) ? 'model' : 'none', GIVING.has(as)
      ? `a way the install handed items out is gone (it was read as "${as}", ${countOf(oldA.shapes[k])} ${target(k)}s) - check where they come from now, and whether a new shape replaced it`
      : `no row names ${target(k)}s at this path any more (it was read as "${as}") - nothing was handed out through it`);
  }
  for (const k of out.shapes.changed) {
    work('acquisition-shape-read-otherwise', k, 'none', `read as "${asOf(oldA.shapes[k])}" before and as "${asOf(newA.shapes[k])}" now - the reader's rules changed, not the game`);
  }
  for (const k of out.offerColumns.added) {
    work('acquisition-offer-column', k, 'model', `a merchant's line has a new nested sheet: ${newA.offerColumns[k]} - read what the client's shop code does with it`);
  }
  for (const k of out.offerColumns.changed) {
    const a = new Set(String(oldA.offerColumns[k]).split(' ')), b = String(newA.offerColumns[k]).split(' ');
    const gained = b.filter((c) => !a.has(c)), lost = [...a].filter((c) => !b.includes(c));
    const moved = [gained.length ? `gained ${gained.join(', ')}` : '', lost.length ? `lost ${lost.join(', ')}` : ''].filter(Boolean).join('; ');
    // The merchant ROW's own shop columns (element@props), or a line's.
    work('acquisition-offer-column', k, 'model', k === 'element@props'
      ? `a merchant's row changed its shop columns: ${moved} - a price, a currency, a limit or a condition every line of the merchant may now be held to: `
        + 'read what the client\'s shop code (ent.Element.getShopItems, getCost, getSellPriceMultiplier, and the merchant window ui.win.ShopComp) does with it'
      : `a merchant's line changed shape: ${moved}`
        + ' - a price, a limit or a condition a purchase may now be held to: read what the client\'s shop code (ent.Element.getShopItems and what it calls) does with it');
  }
  for (const k of out.offerColumns.removed) {
    work('acquisition-offer-column', k, 'model', 'a nested sheet of a merchant\'s line is gone - check the shop reader (sources.mjs shopLines) still reads what the client reads');
  }
  // THE PREMIUM CURRENCY IS STICKY. One the stored record marked premium
  // stays premium: when the cash shop's code no longer names it, the read
  // was lost, not the money - and every purchase waits on reading it again.
  const premiumLost = Object.keys(oldA.currencies ?? {}).filter((c) => oldA.currencies[c] === 'premium' && newA.currencies?.[c] !== 'premium');
  // What `bench update` prints of the read, whatever else moved.
  out.premium = { read: newA.premiumRead ?? null, now: Object.keys(newA.currencies ?? {}).filter((c) => newA.currencies[c] === 'premium'), lost: premiumLost };
  // A bytecode this reader could not read at all (a new HLB version, say)
  // names nothing either - and then that is the cause to say, not the cash
  // shop moving.
  const codeUnread = newA.read?.code === false;
  for (const c of premiumLost) {
    work('acquisition-premium-lost', c, 'model', `${c} was the premium currency in the stored record and the cash shop's code no longer names it `
      + `(${codeUnread ? 'this build\'s bytecode was not read' : 'st.Shop / st.$ShopBundle renamed or restructured'}): it stays premium; read the cash shop before any session plans a purchase`);
  }
  // ...and a read that names no currency at all leaves none spendable: no
  // in-game buy item is made below while it does not.
  if (newA.premiumRead === false) {
    work('acquisition-premium-unread', 'the premium currency', 'model', codeUnread
      ? 'this build\'s bytecode was not read, so no function of the cash shop can name a currency: none can be told from the premium one and none is '
        + 'spendable - make the bytecode readable (bench update says why it is not), then read the cash shop, before any session plans a purchase'
      : 'the cash shop\'s code names no currency on this build (st.Shop / st.$Shop / '
      + 'st.$ShopBundle, read by name, load no item id), so no currency can be told from the premium one and none is spendable: read the cash shop, '
      + 'and teach sources.mjs readCodeLiterals where it names its currency now, before any session plans a purchase');
  }
  for (const k of out.currencies.added) {
    const premium = newA.currencies[k] === 'premium';
    work('acquisition-currency-added', k, 'model', premium
      ? 'a currency the cash shop\'s code names is asked for by an offer now: a PREMIUM currency, bought with money - never a budget; nothing that plans a purchase may count it'
      : `offers ask for a new currency (${newA.currencies[k]}) - read what earns it before a session plans to spend it`);
  }
  for (const k of out.currencies.changed) {
    if (premiumLost.includes(k)) continue;
    work('acquisition-currency-changed', k, 'model', `${oldA.currencies[k]} -> ${newA.currencies[k]}`
      + (newA.currencies[k] === 'premium' ? ' - it is the cash shop\'s now: bought with money, never a budget' : ''));
  }
  for (const k of out.currencies.removed) {
    if (premiumLost.includes(k)) continue;
    work('acquisition-currency-removed', k, 'none', `no offer asks for ${k} (${oldA.currencies[k]}) any more`);
  }
  // Merchants: what each sells, item by item.
  if (out.levels) {
    const listed = new Set([...(prefabs?.shops?.added ?? []), ...(prefabs?.shops?.removed ?? []), ...(prefabs?.shops?.changed ?? [])].map((x) => x.key));
    const gateMoved = (k) => (oldA.gates?.[k] ?? null) !== (newA.gates?.[k] ?? null);
    const gear = new Set(Object.keys(rowsNow));
    // An offer moved when its terms did (the hash): its marks follow the
    // currencies' and the rows' own status, each an item of its own - a
    // premium read that is lost re-marks every offer, and moves none.
    const terms = (ms = {}) => Object.fromEntries(Object.entries(ms).map(([k, m]) => [k, Object.fromEntries(Object.entries(m ?? {}).map(([id, v]) => [id, String(v).slice(0, 12)]))]));
    const termsWas = terms(oldA.merchants), termsNow = terms(newA.merchants);
    const mm = map(termsWas, termsNow);
    out.merchants = { added: mm.added, removed: mm.removed, changed: [] };
    // A merchant that came or went is the level files' own item - unless
    // their record cannot say (the stored fingerprint holds none). A key
    // names its file only while two rows share the id, so the same id placed
    // again renames the first: neither one gone nor two new.
    if (!prefabs || prefabs.unknown) {
      const baseOf = (k) => k.replace(/ @ .*$/, '');
      const basesWas = new Set(Object.keys(oldA.merchants ?? {}).map(baseOf));
      const basesNow = new Set(Object.keys(newA.merchants ?? {}).map(baseOf));
      for (const k of mm.added) {
        if (basesWas.has(baseOf(k))) continue;
        work('acquisition-merchant-added', k, 'model', `${name(k)}: a merchant the stored record did not have, ${Object.keys(newA.merchants[k]).length} offers - each a source the search counts (the level files' own record cannot say this here). \`bench shops\` prints them`);
      }
      for (const k of mm.removed) {
        if (basesNow.has(baseOf(k))) continue;
        work('acquisition-merchant-removed', k, 'model', `${name(k)} is gone (it made ${Object.keys(oldA.merchants[k]).length} offers) - what only it sold has no source left`);
      }
    }
    for (const k of mm.changed) {
      const d = map(termsWas[k], termsNow[k]);
      out.merchants.changed.push({ key: k, added: d.added, removed: d.removed, changed: d.changed });
    }
    // Offers that moved under a merchant's unchanged lines are model work
    // only where nothing else carries them: a note when the level files'
    // own item names its list, when its gate moved, when it is shut on the
    // live server (nothing the search offers comes from it), or when every
    // item it moved on has its own row change in the item sheet's items.
    const shutLive = (k) => !/^(Release|\(none\))$/.test(newA.gates?.[k] ?? '');
    for (const c of out.merchants.changed) {
      const parts = [c.added.length ? `+${c.added.length} (${list(c.added)})` : '', c.removed.length ? `-${c.removed.length} (${list(c.removed)})` : '',
        c.changed.length ? `~${c.changed.length} in price, amount, condition, level or gate (${list(c.changed)})` : ''].filter(Boolean).join(', ');
      const covered = rowsChanged != null && [...c.added, ...c.removed, ...c.changed].every((id) => rowsChanged.has(id.replace(/#\d+$/, '')));
      const because = listed.has(c.key) ? 'its list of lines moved too (the level files\' own item)'
        : gateMoved(c.key) ? `its gate went ${oldA.gates?.[c.key]} -> ${newA.gates?.[c.key]}`
          : shutLive(c.key) ? `it is shut on the live server (${newA.gates?.[c.key]}), so nothing the search offers comes from it`
            : covered ? 'every item it moved on changed in its own row (the item sheet\'s items carry it)'
              : 'a table it sells from, an item\'s sell price or row level, or a currency moved under its lines';
      work('acquisition-offers-moved', c.key, listed.has(c.key) || gateMoved(c.key) || shutLive(c.key) || covered ? 'none' : 'model',
        `${name(c.key)}: ${parts} - ${because}. \`bench shops\` prints what it sells now`);
    }
    // Combat gear an open merchant offers now that NO open merchant offered
    // before - one item per merchant by name, however many rows place it:
    // the purchase is the one way to see a bought piece's level in a log.
    // Compared across every open merchant, not row by row: a new placement
    // of a merchant, an id placed a second time (its key then names its
    // file) or another merchant selling what was buyable already sells
    // nothing new, and a gate that opens does. Only an offer of a piece worn
    // in a slot counts (sources.mjs acquisitionPrint's "^": snap_gear shows
    // it at the level and rarity it arrived at - an augment is socketed, and
    // snap_socket names it with neither), and only one a planner may pay for
    // NOW: never one marked "!" (premium: bought with money) or "?" (a
    // currency with no wallet in the data, or any while the premium read
    // names nothing) - "^" alone is open, worn, and paid only in currencies
    // spendable on this side. A currency the stored record did not have as
    // earned (a new one, or one that gained a wallet) is its own model item
    // above, and the buy item names it as the step that comes first. None at
    // all while the premium read names no currency.
    const isOpen = (A, k) => /^(Release|\(none\))$/.test(A.gates?.[k] ?? '');
    // An offer in the print: "<hash><marks>|<currencies>".
    const offerOf = (v) => {
      const [h, paid = ''] = String(v).split('|');
      return { marks: h.slice(12), paid: paid ? paid.split('+') : [] };
    };
    // ...and never in a currency the stored record had as premium: it stays
    // premium (premiumLost above), whatever this side marks it.
    const worn = (v) => offerOf(v).marks === '^' && !offerOf(v).paid.some((c) => premiumLost.includes(c) || oldA.currencies?.[c] === 'premium');
    // What was sold before: every offer of a worn piece an open merchant made
    // that a planner could pay for THEN - "^". And "^?" only when the stored
    // premium read named nothing: that marked every offer "?", spendable or
    // not, so what open merchants sold then they sold all the same, and a read
    // regained makes none of it new. Otherwise "^?" was a price nobody could
    // budget (a currency with no wallet), and gear that becomes payable is new.
    const soldBefore = (v) => offerOf(v).marks === '^' || (offerOf(v).marks === '^?' && oldA.premiumRead === false);
    const before = new Set();
    for (const [k, offers] of Object.entries(oldA.merchants ?? {})) {
      if (isOpen(oldA, k)) for (const [id, v] of Object.entries(offers)) if (soldBefore(v)) before.add(id.replace(/#\d+$/, ''));
    }
    const buyable = new Map();
    for (const k of newA.premiumRead === false ? [] : Object.keys(newA.merchants ?? {})) {
      if (!isOpen(newA, k)) continue;
      const fresh = Object.entries(newA.merchants[k]).filter(([id, v]) => worn(v) && gear.has(id.replace(/#\d+$/, '')) && !before.has(id.replace(/#\d+$/, '')));
      if (!fresh.length) continue;
      const who = newA.names?.[k] ?? k;
      const g = buyable.get(who) ?? buyable.set(who, { keys: [], ids: new Set(), first: new Set() }).get(who);
      g.keys.push(k);
      for (const [id, v] of fresh) {
        g.ids.add(id.replace(/#\d+$/, ''));
        // A currency not earned on the stored side: its item comes first.
        for (const c of offerOf(v).paid) if (oldA.currencies?.[c] !== 'earned') g.first.add(c);
      }
    }
    // The currency items a buy waits on, by currency: the one above that says
    // offers ask for it now (new, or changed to earned).
    const currencyItem = (c) => out.work.find((w) => (w.kind === 'acquisition-currency-added' || w.kind === 'acquisition-currency-changed') && w.id === c);
    for (const [who, g] of buyable) {
      const first = [...g.first].sort();
      const requires = first.map((c) => ({ kind: currencyItem(c)?.kind ?? 'acquisition-currency-added', id: c }));
      work('acquisition-gear-buyable', who, 'in-game', `${who} (${g.keys.join(', ')}) now sells ${g.ids.size} piece${g.ids.size === 1 ? '' : 's'} of combat gear (${list([...g.ids].sort())})`
        + (first.length ? ` for ${first.join(', ')}, which offers did not ask for as an earned currency before - its own item comes first (${requires.map((r) => `${r.kind} ${r.id}`).join(', ')}): read what earns it` : '')
        + ': buy one and log its snap_gear - the level and rarity a bought piece arrives at are read off the client\'s copy of the purchase (ent.Element.getBuyTransaction: the row\'s level when it has one, and for a row with none whatever level the server gives it), and no log has shown one yet. `bench shops` prints the price and the level');
      if (requires.length) out.work[out.work.length - 1].requires = requires;
      // ...and the currency's own item says what waits on it.
      for (const c of first) {
        const ci = currencyItem(c);
        if (ci) ci.why += ` - and gear is on sale in it: ${who} sells ${g.ids.size} piece${g.ids.size === 1 ? '' : 's'} of combat gear for it (acquisition-gear-buyable ${who}), which waits on this`;
      }
    }
  }
  // Stat-bearing rows, grouped by WHERE they moved TO: one cause moves many
  // rows from many places (a world-loot top the build leaves unread makes
  // every band's top "unjudged" at once), so a group is the new state and
  // levels, and it lists what they were.
  if (out.rows.compared) {
    const a = rowsWas, b = rowsNow;
    const groups = new Map();
    // A floor of "-" is none; a top of "-" is one the search cannot judge.
    const fl = (v) => (v === '-' ? 'none' : v), top = (v) => (v === '-' ? 'unjudged' : v);
    for (const id of Object.keys(b)) {
      if (!(id in a) || a[id] === b[id]) continue;
      const [s0, f0, c0, k0] = String(a[id]).split('|');
      const [s1, f1, c1, k1] = String(b[id]).split('|');
      const kinds0 = new Set(k0 ? k0.split(',') : []), kinds1 = new Set(k1 ? k1.split(',') : []);
      const gained = [...kinds1].filter((k) => !kinds0.has(k)), lost = [...kinds0].filter((k) => !kinds1.has(k));
      const to = [s0 !== s1 ? `state -> ${s1}` : '', f0 !== f1 ? `lowest level -> ${fl(f1)}` : '', c0 !== c1 ? `highest level -> ${top(c1)}` : '',
        gained.length ? `now via ${gained.join(', ')}` : '', lost.length ? `no longer via ${lost.join(', ')}` : ''].filter(Boolean).join(', ');
      const needs = s0 !== s1 || f0 !== f1 || c0 !== c1 ? 'model' : 'none';
      const g = groups.get(to) ?? groups.set(to, {
        needs, ids: [], was: { state: new Set(), floor: new Set(), top: new Set() }, now: { s1, f1, c1 }, moved: { s: s0 !== s1, f: f0 !== f1, c: c0 !== c1 }, gained, lost,
      }).get(to);
      g.was.state.add(s0);
      g.was.floor.add(fl(f0));
      g.was.top.add(top(c0));
      g.ids.push(id);
      out.items.push({ id, from: a[id], to: b[id] });
    }
    // "4/6/8 -> unjudged": the old values, numbers in order, then the words.
    const olds = (set) => [...set].sort((x, y) => (Number.isNaN(+x) - Number.isNaN(+y)) || (+x - +y) || String(x).localeCompare(String(y))).join('/');
    for (const g of [...groups.values()].sort((x, y) => y.ids.length - x.ids.length)) {
      const move = [g.moved.s ? `${olds(g.was.state)} -> ${g.now.s1}` : '', g.moved.f ? `lowest level ${olds(g.was.floor)} -> ${fl(g.now.f1)}` : '',
        g.moved.c ? `highest level ${olds(g.was.top)} -> ${top(g.now.c1)}` : '', g.gained.length ? `now via ${g.gained.join(', ')}` : '',
        g.lost.length ? `no longer via ${g.lost.join(', ')}` : ''].filter(Boolean).join(', ');
      work('acquisition-rows-moved', move, g.needs, `${g.ids.length} stat-bearing row${g.ids.length === 1 ? '' : 's'} (${list(g.ids)})`
        + (g.needs === 'model' ? ' - what the search offers, and at what level, moved with them: re-run the withheld list and the baselines that wear them' : ' - another way to obtain them, nothing the search prices'));
      out.work[out.work.length - 1].rows = g.ids.length;
    }
  }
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
  // Talent trees, by class: a tree that arrived or left (named by its root),
  // a node that moved from one tree to another, and the release gate of a
  // node both sides hold - a new node's gate is said with its tree.
  const talentTrees = {};
  if (oldFp.talentTrees && newFp.talentTrees) {
    for (const unit of new Set([...Object.keys(oldFp.talentTrees), ...Object.keys(newFp.talentTrees)])) {
      const ta = oldFp.talentTrees[unit] ?? [], tb = newFp.talentTrees[unit] ?? [];
      const ra = new Set(ta.map((t) => t.root)), rb = new Set(tb.map((t) => t.root));
      const where = (trees) => new Map(trees.flatMap((t) => t.nodes.map((n) => [n, t.root])));
      const gatesOf = (trees) => Object.assign({}, ...trees.map((t) => t.gates ?? {}));
      const wa = where(ta), wb = where(tb), ga = gatesOf(ta), gb = gatesOf(tb);
      const d = {
        added: [...rb].filter((r) => !ra.has(r)),
        removed: [...ra].filter((r) => !rb.has(r)),
        moved: [...wb].filter(([n, r]) => wa.has(n) && wa.get(n) !== r).map(([n, r]) => ({ skill: n, from: wa.get(n), to: r })),
        gates: [...wb.keys()].filter((n) => wa.has(n) && (ga[n] ?? null) !== (gb[n] ?? null))
          .map((n) => ({ skill: n, from: ga[n] ?? null, to: gb[n] ?? null })),
      };
      if (d.added.length || d.removed.length || d.moved.length || d.gates.length) talentTrees[unit] = d;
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
  // The item rows that changed in more than their texts: each is a work item
  // of its own, and an offer that moved with it is no second one - when both
  // diffs run from the same build. A stored record of another build (its
  // `baseline`: bench update --acquisition-from) is diffed with none: a row
  // that changed since the stored fingerprint's build may not have changed
  // since that one.
  const itemRows = sheets.item;
  const acquisition = diffAcquisition(oldFp.acquisition ?? null, newFp.acquisition ?? null, {
    prefabs,
    rowsChanged: itemRows && !oldFp.acquisition?.baseline
      ? new Set([...itemRows.added, ...itemRows.removed, ...itemRows.changed.filter((id) => !(itemRows.cosmeticOnly ?? []).includes(id))]) : new Set(),
  });
  return {
    acquisition,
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
    talentTrees,
    talentTreesUnknown: !(oldFp.talentTrees && newFp.talentTrees),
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

// Rows whose id reads like a developer's scratch entry: defined in sources.mjs
// beside the candidate lists' rule that holds them back, and the same pattern
// here.
export { DEV_ROW };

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
    // A constant the talent rule reads (talents.mjs TALENT_CONSTANTS) is no
    // SHEET check of its own: the rule reads it at run time, so the value is
    // absorbed with no code, and what the rule does with it is the client's,
    // watched by its citations. MaxLevel is no part of the rule and keeps its
    // routing - the sheet moves with it - and says the talent points a
    // default run spends move too.
    if (sheet === 'constant' && Object.hasOwn(TALENT_CONSTANTS, id)) {
      let t = null;
      try { t = talentRules(cdb); } catch { /* the rule cannot be read from this data */ }
      const said = `${id === 'MaxLevel' ? 'the talent points follow it' : 'the talent rule reads it at run time'}: ${TALENT_CONSTANTS[id]}`
        + (t ? ` - on this build ${t.pointsAtCap} points at the cap (level ${t.maxLevel}), unlocked at level ${t.unlockLevel}, tier thresholds ${t.thresholds.join('/')}` : '')
        + ' - nothing in code to change; the rule itself is watched by its citations (src/talents.mjs)';
      return id === 'MaxLevel' ? [needs, `${why}; and ${said}`] : ['none', said];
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
  // Talents, read against the trees as this build has them (talents.mjs, the
  // client's rule): a node no point can reach - its own release gate or its
  // tree's root's shut - is a note until the gate opens, since the client
  // refuses every point there and there is nothing to price; the opening is a
  // work item of its own (the tree record, below). Unless an item hands the
  // node over with no point - the sigils of build 26790459 grant three tier-4
  // nodes of each shut tree: whether the server honours such a grant is not
  // on the client (talents.mjs `grantedBy`), so it is settled in game, and
  // the node stays model work meanwhile.
  let trees = null;
  try { trees = talentTreeReader(cdb); } catch { /* no trees to read */ }
  const treeOf = (unit, skill) => trees?.treeFor(unit).trees.find((t) => t.nodes.some((n) => n.skill === skill)) ?? null;
  const shutBy = (t, skill) => (trees?.gateOf(skill).open === false ? trees.gateOf(skill).why
    : t?.gate.open === false ? `its tree's root ${t.root} cannot be taken: ${t.gate.why}` : null);
  for (const [unit, d] of Object.entries(diff.talents ?? {})) {
    const several = (trees?.treeFor(unit).trees.length ?? 0) > 1;
    for (const s of d.added) {
      const t = treeOf(unit, s);
      const shut = shutBy(t, s);
      const by = shut ? (trees?.grantedBy(s) ?? []) : [];
      const named = by.length ? trees.treeNamed(unit, s) : [];
      const item = (shut && by.length
        ? {
          kind: 'talent-added', id: `${unit}:${s}`, needs: 'model',
          why: `a new talent in the ${unit} tree ${t.name} that no point can reach on this build (${shut}) - but ${by.join(', ')} `
            + `hand${by.length === 1 ? 's' : ''} it over with no point. Whether the server honours a grant into a shut tree is settled only in game`
            + (named.length ? `, and its effect may need what only its tree brings (${named.join(', ')})` : '')
            + `; the search keeps ${by.length === 1 ? 'that item' : 'those items'} out until then (--include-all or a pin puts ${by.length === 1 ? 'it' : 'them'} back) - read it, and price it for the day the grant is settled`,
        }
        : shut
          ? { kind: 'talent-added', id: `${unit}:${s}`, needs: 'none', why: `a new talent in the ${unit} tree ${t.name} that no character can take on this build (${shut}) - nothing to price until its gate opens` }
          : { kind: 'talent-added', id: `${unit}:${s}`, needs: 'model', why: `a new talent in the ${unit} tree${several && t ? ` ${t.name}` : ''} - read it, price it, and a dummy session if it is damage-bearing` });
      // Said on the skill's own item where its row is new too: one thing to
      // read (the preview build listed each of its 88 new talents twice).
      const own = newSkillItem.get(s);
      if (own) {
        own.why += ` - and ${item.why}`;
        own.talentOf = [...(own.talentOf ?? []), unit];
        continue;
      }
      items.push(item);
    }
    for (const s of d.removed) items.push({ kind: 'talent-removed', id: `${unit}:${s}`, needs: 'model', why: `a talent the ${unit} tree no longer offers - any build pinning it is illegal now` });
    for (const c of d.changed) items.push({ kind: 'talent-moved', id: `${unit}:${c.skill}`, needs: 'model', why: `tier:branch:max ${c.from} -> ${c.to} - the tier thresholds and the points the node holds, which the talent rule reads from the data: re-price it` });
  }
  // Talent trees: one that arrived or left, a node that moved between two, a
  // release gate that moved. Against a stored fingerprint older than the tree
  // record, a tree whose ROOT is itself a new talent arrived with this build.
  for (const { unit, tree: t } of talentTreesAdded(diff, cdb)) {
    const open = t.gate.open;
    const handed = t.nodes.filter((n) => n.skill !== t.root && (trees?.grantedBy(n.skill) ?? []).length);
    items.push({
      kind: 'talent-tree-added', id: `${unit}:${t.root}`, needs: open === false ? 'none' : 'model',
      why: `a new talent tree for ${unit}: ${t.name} (root ${t.root}, ${t.nodes.length} nodes) - `
        + (open === false ? `shut on this build (${t.gate.why}): no point can open it, so `
          + (handed.length ? `nothing in it needs pricing until its gate opens but the ${handed.length} node${handed.length === 1 ? '' : 's'} an item hands over with no point (${handed.map((n) => n.skill).join(', ')}: their own work items)`
            : 'nothing in it needs pricing until its gate opens')
          + ', and the fingerprint records the gate so the opening is a work item'
          : open === null ? `its gate is not judged (${t.gate.why}): the search takes none of it until the status is read`
            : 'open on this build. Its points come from the one pool every tree shares (level - UnlockLevel_Talents + 1), and the talent rule reads any number of trees with no code (src/talents.mjs): price its nodes, the talent-added items'),
    });
  }
  for (const [unit, d] of Object.entries(diff.talentTrees ?? {})) {
    for (const root of d.removed) {
      items.push({ kind: 'talent-tree-removed', id: `${unit}:${root}`, needs: 'model', why: `the ${unit} tree rooted at ${root} is gone - a build holding its nodes is refused now` });
    }
    for (const m of d.moved) {
      items.push({ kind: 'talent-tree-moved', id: `${unit}:${m.skill}`, needs: 'model', why: `moved from the tree rooted at ${m.from} to the one rooted at ${m.to} - its tier counts the points of its new tree now, and opens with that tree's root: re-price it` });
    }
    for (const g of d.gates) {
      const was = g.from == null ? true : releaseStatusOpens(g.from), now = g.to == null ? true : releaseStatusOpens(g.to);
      const t = treeOf(unit, g.skill);
      const whole = t?.root === g.skill ? ` - and with it the whole ${t.name} tree, ${t.nodes.length} nodes` : '';
      const said = `release gate ${g.from ?? 'none'} -> ${g.to ?? 'none'}`;
      // Beta opens only where the server's branch is not "live"
      // ($HData.checkStatus, sources.mjs STATUS_OPEN): shut for the build
      // Steam ships, open on a beta realm.
      const beta = g.to === 'Beta' ? ' (Beta opens only where the server branch is not "live": shut for the build Steam ships, open on a beta realm)' : '';
      items.push(now === true && was !== true
        ? { kind: 'talent-gate-changed', id: `${unit}:${g.skill}`, needs: 'model', why: `${said}: the client takes it now${whole} - price what it opens, and a dummy session if it is damage-bearing` }
        : now === false && was === false
          ? { kind: 'talent-gate-changed', id: `${unit}:${g.skill}`, needs: 'none', why: `${said}: shut before and after${whole}${beta} - nothing to price until it opens` }
          : now === false
            ? { kind: 'talent-gate-changed', id: `${unit}:${g.skill}`, needs: 'none', why: `${said}: the client refuses it now${whole}${beta}, and the search no longer offers it` }
            : { kind: 'talent-gate-changed', id: `${unit}:${g.skill}`, needs: now === null ? 'model' : 'none', why: now === null ? `${said}: a status the client's checkStatus was not read for - read it; the search takes none of it meanwhile` : `${said}: open before and after` });
    }
  }
  // A sheet outside SHEETS that can name an item or a loot table is walked by
  // sources.mjs for its sources (referenceSheets): what its change moved in
  // how items are obtained is the acquisition items' to say - as far as the
  // acquisition diff compared it (diffAcquisition `rows`), and no further. A
  // sheet's change is counted from the stored fingerprint's build; when the
  // acquisition diff runs from another build's record (`baseline`, bench
  // update --acquisition-from), what moved between the two is in neither.
  let walked = new Set();
  try { walked = referenceSheets(cdb); } catch { /* data with no schema to read */ }
  const acq = diff.acquisition ?? null;
  const fromOther = acq && !acq.unknown && acq.baseline
    ? `the acquisition diff runs from ${acq.baseline}, so what its change moved in how items are obtained between the stored fingerprint's build and that one is NOT compared, `
    : '';
  for (const s of diff.othersChanged ?? []) {
    items.push(walked.has(s)
      ? {
        kind: 'untracked-sheet-changed', id: s, needs: 'none',
        why: 'sources.mjs walks it for item and loot-table references, and nothing else in the bench reads it - '
          + (!acq || acq.unknown ? `what its change moved in how items are obtained is NOT diffed (${acq?.why ?? 'no record of it on either side'})`
            : fromOther ? `${fromOther}and what it moved since that one is ${acq.rows?.compared ? 'in the acquisition items (bench update\'s acquisition line)'
              : `compared only in the ways it names items - how a stat-bearing row is obtained is NOT (${acq.rows?.why ?? 'the record does not say why'})`}`
              : !acq.rows?.compared ? `the ways it names items are compared (bench update's acquisition line), and how a stat-bearing row is obtained is NOT `
                + `(${acq.rows?.why ?? 'the record does not say why'}): a row its change moved is in no item`
                : 'what its change moved in how items are obtained is in the acquisition items (bench update\'s acquisition line)'),
      }
      : { kind: 'untracked-sheet-changed', id: s, needs: 'none', why: 'a sheet nothing in the bench reads changed - if a new system lives there, add it to SHEETS and read it' });
  }
  // How items are obtained (diffAcquisition), routed there.
  items.push(...(diff.acquisition?.work ?? []));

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
  // The side diffed against holds no record of its level files - it predates
  // the record, they could not be read when it was made, or another recipe
  // wrote it - while this install's are read, and the data or the code moved
  // between the two. What moved in the level files then cannot be listed from
  // here at all, and saying nothing would read as "nothing moved": an item,
  // listed by every report until an --accept records this build's level
  // files, so that whoever accepts does so knowing nobody looked across -
  // once accepted, nothing here keeps it.
  const noRecordThen = pf?.missing?.was ? 'holds no record of its level files (it predates the record)'
    : pf?.unread && !pf.unread.was && pf.unread.now ? `could not read its level files (${pf.unread.wasWhy ?? 'no reason given'})`
      : pf?.recipe ? `recorded its level files by another recipe (${pf.recipe.was} -> ${pf.recipe.now}), which this one cannot diff against`
        : null;
  if (noRecordThen && (pf.missing ? pf.missing.readNow : true) && (diff.cdbChanged || diff.bootChanged)) {
    items.push({ kind: 'prefabs-unrecorded', id: 'the level files', needs: 'model',
      why: `the side this is diffed against ${noRecordThen}, and the data or the code moved since: a Heroic's release, a merchant's list or a chest's table that moved in the level files is not in this list, and cannot be listed from it - `
        + '`bench update --against <an install folder of an earlier build>` lists their moves against that copy\'s own (read only; a move that copy and the build diffed against share is listed too), '
        + 'and the next --accept records this build\'s, against which the patch after is diffed' });
  }
  if (pf && !pf.unknown) {
    const since = pf.since ? ` (diffed against the accepted build's level files of ${String(pf.since).slice(0, 10)}: the copy it is diffed against holds none)` : '';
    const label = (rowKey) => (pf.names?.[rowKey] ? `${pf.names[rowKey]} (${rowKey})` : rowKey);
    const followed = '. Nothing in the model is written for it (the readers follow the row): look at what the search offers now - the withheld line of `bench optimize` - before accepting';
    // A dungeon's bosses, and every dungeon a boss stands in, as EACH SIDE's
    // record links them (sources.mjs prefabRecord `heroic`): the units whose
    // drops the reader gates by a Heroic, each with the activity rows that
    // declare one where it stands. Judged on the new side's links alone, a
    // dungeon renamed read as a Heroic declared where none was, and a row
    // that stopped declaring one named no boss at all. A record written before
    // the links were kept is read through the other side's, and the item says
    // so (`assumed`) - unless that side judged nothing in the level files (a
    // status the reader has no rule for, which is also why such a record
    // keeps no links): then every boss was not judged there, whatever its
    // links, and what changes is certain (heroicEffect).
    let installLinks = null;
    const linksNow = () => pf.heroicNow ?? (installLinks ??= (() => {
      try { return heroicLinks(buildSources(cdb)); } catch { return {}; }   // no units or no level files: no bosses to name
    })());
    const noLinksWas = !pf.heroicWas;
    const linksWas = () => pf.heroicWas ?? linksNow();
    const baseOf = (rowKey) => rowKey.split(' @ ')[0];
    const unitName = (u) => { try { return cdb.byId('unit').get(u)?.texts?.name ?? u; } catch { return u; } };
    const bossesAt = (rowBase) => [...new Set([linksWas(), linksNow()]
      .flatMap((links) => Object.keys(links).filter((u) => (links[u] ?? []).includes(rowBase))))].sort();
    const bossesOf = (rowKey) => {
      const list = bossesAt(baseOf(rowKey)).map(unitName);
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
    // ...and that single one is anywhere in the level files: the reader drops
    // them whole (sources.mjs buildSources), so a side whose gates state one
    // judges nothing, whichever gate moved.
    const offIn = (gates) => Object.values(gates ?? {}).some((v) => judge(v) == null);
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
    // What the reader does with what a boss drops on Heroic alone, in each
    // state of its Heroic: open (true) offers it, at the level cap; shut
    // (false) withholds it, and damage.mjs holds the boss out of the heroic
    // targets (heroicAhead: known and not open); and with no dungeon of it
    // declaring a Heroic ('none', heroicOf known: false) or the level files
    // not judged (null) it is NOT JUDGED - kept in the search (catalog.mjs
    // withholds 'unreleased' alone) and the boss among the heroic targets. So
    // 'none' and null are one state to the search, and a move between any two
    // of the three changes what it offers.
    const fate = (v) => (v === true ? 'offered' : v === false ? 'withheld' : 'not judged');
    // What a gate that moved on a dungeon's activity row does to its Heroic,
    // judged as the reader judges it: both gates of the row, every other
    // dungeon its bosses stand in, and the bosses each side's links name.
    const heroicEffect = (rowKey) => {
      if (offIn(pf.gatesNow)) return UNJUDGED;
      const rb = baseOf(rowKey);
      // The side before judged nothing: no boss's Heroic drops were judged
      // there, whoever stood where, so its links decide nothing and none is
      // assumed.
      const offWas = offIn(pf.gatesWas);
      const assumed = noLinksWas && !offWas;
      if (offWas && !bossesAt(rb).length) {
        return 'nothing the search offers changes: no unit whose drops the reader gates by a Heroic stands in it now, and before, a status the reader had no rule for kept the level files from being judged';
      }
      const subjects = bossesAt(rb).map((u) => {
        const rowsWas = linksWas()[u] ?? [], rowsNow = linksNow()[u] ?? [];
        // A unit the reader gates by a Heroic on one side only - it authors a
        // heroic loot table, or owns a Heroic-only line, on that side and not
        // the other: on the other its drops were not Heroic-gated at all, and
        // the record cannot say what the search made of them there. Where the
        // side before judged nothing, it can: not judged.
        const only = assumed || offWas ? null : !(u in linksWas()) ? 'now' : !(u in linksNow()) ? 'was' : null;
        return { name: unitName(u), unit: u, only, rowsWas, rowsNow, was: offWas ? null : heroicState(pf.gatesWas, rowsWas), now: heroicState(pf.gatesNow, rowsNow) };
      });
      // Why the old side did not judge a boss's Heroic drops, and why the new
      // one does not.
      const notJudgedThen = (s) => (s.was === null ? 'a status the reader had no rule for kept the level files from being judged' : 'no dungeon it stood in declared a Heroic');
      const notJudgedNow = () => 'no dungeon it stands in declares a Heroic any more';
      const shutBy = (rows) => (rows.includes(rb) ? refusedBy(rb)
        : `where it stands now, ${rows.map((r) => `the Heroic of ${dungeonName(r)}: ${refusedBy(r)}`).join('; ')}`);
      const asOf = assumed ? ' (the record of the build before keeps no links of a boss to its dungeons: they are taken to be this install\'s)' : '';
      if (!subjects.length) {
        // No unit whose drops the reader gates by a Heroic stands in it: with
        // both sides' links that is known, and nothing is at stake. With the
        // old side's assumed, a row that declares no Heroic now cannot name
        // who stood in it before.
        const was = offWas ? null : heroicState(pf.gatesWas, [rb]), now = heroicState(pf.gatesNow, [rb]);
        if (!assumed) return 'nothing the search offers changes: no unit whose drops the reader gates by a Heroic stands in it, before or after';
        if (was === false && now === 'none') return `what the search offers may change: what a boss standing in it dropped on Heroic alone was withheld, and is not judged now unless that boss stands in another dungeon declaring a Heroic - with the row declaring none, its bosses cannot be named${asOf}`;
        return `nothing the search offers changes: no unit whose drops the reader gates by a Heroic stands in it by this install's links${asOf}`;
      }
      const moved = (s) => !s.only && fate(s.was) !== fate(s.now);
      // One side's state of a one-sided subject: a Heroic it is gated by on
      // that side and not judged on the other is a change the record cannot
      // size; one not judged on its own side either changes nothing.
      const maybe = (s) => (s.only === 'now' ? typeof s.now === 'boolean' : s.only === 'was' ? typeof s.was === 'boolean' : false);
      // With the old side's links assumed, every boss's state before is read
      // through this install's: a dungeon renamed with its boss looks like a
      // Heroic declared where none was. What it is now is known; what it was is
      // said as what this install's links make of it, and the search only MAY
      // change - never "changes", "withheld now" or "offered again".
      if (!assumed && subjects.every((s) => !s.only && s.now === true && s.was === false)) return 'the game\'s status check opens it: what its bosses drop on Heroic is offered at the level cap, and they count among the heroic targets';
      if (!assumed && subjects.every((s) => !s.only && s.was === true && s.now === false)) return 'the game\'s status check refuses it: what its bosses drop on Heroic alone is withheld, and they are no heroic target';
      const said = subjects.map((s) => {
        const who = s.name;
        if (assumed && moved(s)) {
          const then = s.was === true ? 'open' : s.was === false ? 'shut'
            : s.was === null ? 'not judged (a status the reader had no rule for kept the level files from being judged)' : 'not judged (no dungeon it stands in declared a Heroic)';
          const now = s.now === true ? 'open now - what it drops on Heroic is offered at the level cap'
            : s.now === false ? 'shut now - what it drops on Heroic alone is withheld, and it is no heroic target'
              : 'not judged now - no dungeon it stands in declares a Heroic';
          return `${who}: ${now}; by this install's links it was ${then} before`;
        }
        if (s.only === 'now') {
          return typeof s.now !== 'boolean' ? `${who}: gated by a Heroic on this side only, and no dungeon it stands in declares one - not judged, as before`
            : `${who}: gated by a Heroic on this side only (a heroic loot table or a Heroic-only line it did not have before) - ${s.now ? 'open: what it drops on Heroic is offered at the level cap' : 'shut: what it drops on Heroic alone is withheld, and it is no heroic target'}; whether the search offered those items before, the record does not say`;
        }
        if (s.only === 'was') {
          return typeof s.was !== 'boolean' ? `${who}: gated by a Heroic on the build before only, where no dungeon it stood in declared one - not judged then, and not gated now`
            : `${who}: gated by a Heroic on the build before only (its heroic loot table or Heroic-only line is gone) - ${s.was ? 'what it dropped on Heroic was offered at the level cap' : 'what it dropped on Heroic alone was withheld'}; what the search makes of those items now, the record does not say`;
        }
        if (moved(s) && s.now === true) {
          return `${who}: opened - what it drops on Heroic is offered at the level cap${s.was === false ? '' : `, where before ${notJudgedThen(s)} and the search offered it at any level, not judged`}`;
        }
        if (moved(s) && s.now === false) {
          return s.was === true ? `${who}: shut - what it drops on Heroic alone is withheld`
            : `${who}: shut - what it drops on Heroic alone is withheld now, and it is no heroic target; before, ${notJudgedThen(s)}, so that was not judged and the search offered it`;
        }
        if (moved(s)) {
          return s.was === true ? `${who}: ${notJudgedNow(s)}, so what it drops on Heroic is no longer judged`
            : `${who}: ${notJudgedNow(s)} - what it drops on Heroic alone was withheld, and is offered again, not judged, with it among the heroic targets`;
        }
        if (s.now === true) {
          const others = s.rowsNow.filter((r) => r !== rb && heroicState(pf.gatesNow, [r]) === true).map(dungeonName);
          return `${who}: open before and after${others.length ? ` - the Heroic of ${others.join(', ')} keeps it open` : ''}`;
        }
        if (s.now === false) return `${who}: shut before and after - ${shutBy(s.rowsNow)}`;
        return `${who}: not judged before or after - ${notJudgedNow(s)}`;
      });
      const n = subjects.filter(moved).length;
      if (assumed) return `${n ? 'what the search offers may change' : 'nothing the search offers changes by this install\'s links'}: ${said.join('; ')}${asOf}`;
      return `${n === subjects.length ? 'what the search offers changes' : n ? 'what the search offers changes for some of its bosses only'
        : subjects.some(maybe) ? 'what the search offers may change' : 'nothing the search offers changes'}: ${said.join('; ')}`;
    };
    // Which way a gate went, by the table the reader judges it by.
    const verdict = (row, col, v) => {
      if (col === 'heroicReleaseStatus') return heroicEffect(row);
      const open = v === undefined ? true : judge(v);
      if (open == null || offIn(pf.gatesNow)) return UNJUDGED;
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
    // A merchant's lines are sources only while its row's own releaseStatus
    // opens and a level places it (sources.mjs release(): a shut merchant's
    // lines are `dead` - which is how what only it sells is withheld - and an
    // unplaced one's are not judged). So a shop item is judged by that gate,
    // on the side it speaks of, by the table verdict() uses. Whether a level
    // places the merchant is not in the record, and the open wording says so.
    // Unjudged (open: null) says whose status it was: the merchant's own
    // (`own`), or another row's that stopped the whole read.
    const merchant = (gates, key) => {
      const v = gateIn(gates, key, 'releaseStatus');
      const open = v === undefined ? true : judge(v);
      if (open == null) return { v, open: null, own: true };
      if (offIn(gates)) return { v, open: null, own: false };
      return { v, open };
    };
    const shutNow = (g) => `its releaseStatus is ${g.v}, which the game's status check refuses on the build Steam ships: none of its lines is a source the search counts while that holds`;
    for (const c of pf.shops.changed) {
      const g = merchant(pf.gatesNow, c.key);
      items.push({ kind: 'prefab-shop-changed', id: c.key, needs: 'model',
        why: `${label(c.key)} sells ${lines(c.from) === lines(c.to) ? `the same number of lines (${lines(c.to)}) with other items, prices or levels` : `${lines(c.to)} lines where it sold ${lines(c.from)}`} - `
          + `${g?.open === true ? 'a shop line is a source the search counts, where a level places the merchant' : g?.open === false ? shutNow(g) : UNJUDGED}${followed}${since}` });
    }
    for (const c of pf.shops.added) {
      const g = merchant(pf.gatesNow, c.key);
      items.push({ kind: 'prefab-shop-added', id: c.key, needs: 'model',
        why: `${label(c.key)}: a new merchant in the level files, ${lines(c.to)} lines - ${g?.open === true ? 'each a source the search counts, where a level places it' : g?.open === false ? shutNow(g) : UNJUDGED}${followed}${since}` });
    }
    for (const c of pf.shops.removed) {
      const g = merchant(pf.gatesWas, c.key);
      items.push({ kind: 'prefab-shop-removed', id: c.key, needs: 'model',
        why: `${label(c.key)} is gone from the level files (it sold ${lines(c.from)} lines) - `
          + `${g?.open === true ? 'what only it sold has no source left'
            : g?.open === false ? `its releaseStatus was ${g.v}, so none of those lines was a source the search counted: what only it sold was withheld for it, and is not judged once no row names it`
              : g?.own ? `its releaseStatus was ${g.v}, a status the reader had no rule for, so nothing in the level files was judged then: none of its lines was counted or withheld`
                : 'a status the reader had no rule for, somewhere in the level files then, kept them from being judged: none of its lines was counted or withheld'}${followed}${since}` });
    }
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
  // anything yet, so the first is model work and the second a note - and so
  // is the first, where the class is cited only for bodies this client leaves
  // empty (classesOf `emptyCited`): no formula stands on it, and each of those
  // bodies is watched by its own citation.
  const cd = diff.code;
  if (cd && !cd.unknown) {
    for (const c of cd.changed) {
      if (!c.cited) continue;
      items.push({
        kind: 'code-class-changed', id: c.cls, needs: c.emptyCited?.length ? 'none' : 'model',
        why: `a class the model cites: ${c.from} -> ${c.to} methods`
          + (c.methodsAdded?.length ? `, gained ${c.methodsAdded.join(', ')}` : '')
          + (c.methodsRemoved?.length ? `, lost ${c.methodsRemoved.join(', ')}` : '')
          + (c.emptyCited?.length
            ? ` - cited only for ${c.emptyCited.join(', ')}, whose body this client leaves empty (one op, ret): no formula stands on the class, and that body is watched by its own citation`
            : ' - read the new ones before trusting the formulas around them'),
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

// A session row's own facts. `keys`: the names of what it carries (never the
// values), so a row in a shape this reader does not know can be said to carry
// them. A size or a time that is not a number is not one.
function parseSession(line) {
  const fields = line.split(',');
  const out = { ts: Number(fields[0]) || null, probe: null, bootBytes: null, bootMtimeMs: null, bootUnreadable: false, keys: [] };
  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  for (const kv of String(fields[fields.length - 1] ?? '').split(';')) {
    const [k, v] = kv.split('=');
    if (k && !out.keys.includes(k)) out.keys.push(k);
    if (k === 'probe') out.probe = Number(String(v).replace(/^v/, '')) || null;
    else if (k === 'boot_bytes') out.bootBytes = num(v);
    else if (k === 'boot_mtime_ms') out.bootMtimeMs = num(v);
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

// Does a session row name THIS hlboot.dat: the same size, and the same
// modification time to the second (the probe reads it in whole seconds).
const sessionNamesBoot = (x, boot) => !!boot && x.bootBytes === boot.bytes && x.bootMtimeMs != null && Math.abs(x.bootMtimeMs - boot.mtimeMs) < 2000;

// ...or one whose build cannot be told: its probe could not read hlboot.dat
// (`boot=unreadable`), or it carries no size and time to name one by - a probe
// that names its boot some other way, a shape this reader has not seen. It is
// no other build. A size that is not this file's is another file, time or no.
const sessionUntold = (x, boot) => !sessionNamesBoot(x, boot) && (x.bootUnreadable
  || ((x.bootBytes == null || x.bootMtimeMs == null) && !(x.bootBytes != null && boot && x.bootBytes !== boot.bytes)));

// Why the build of such rows cannot be told, as the verb phrase that follows
// "the last row" or a count of them - with what a row in an unseen shape
// carries (its probe version and the names of its keys).
function untoldWords(rows) {
  const unread = rows.filter((x) => x.bootUnreadable);
  const bare = rows.filter((x) => !x.bootUnreadable);
  const carries = `probe ${[...new Set(bare.map((x) => (x.probe ? `v${x.probe}` : 'of no version')))].join(', ')}; ${bare.length > 1 ? 'they carry' : 'it carries'} ${[...new Set(bare.flatMap((x) => x.keys ?? []))].join(', ') || 'nothing this reader can name'}`;
  const many = rows.length > 1;
  if (!bare.length) return `${many ? 'say' : 'says'} the probe could not read hlboot.dat`;
  if (!unread.length) return `${many ? 'name' : 'names'} no hlboot.dat by size and time (${carries})`;
  return `cannot be tied to a build - ${unread.length} ${unread.length > 1 ? 'say' : 'says'} the probe could not read hlboot.dat, ${bare.length} ${bare.length > 1 ? 'name' : 'names'} none by size and time (${carries})`;
}

// The rows of a log that were recorded on the installed boot, for a tool that
// reads a log from where they start: the unbroken run of sessions, counted
// back from the last, whose row names this hlboot.dat (sessionNamesBoot) - the
// byte offset and timestamp of the run's first session row, how many sessions
// it holds, and whether the walk stopped at its cap with every row so far a
// match. A build is recorded over many launches, so the LAST session alone is
// the wrong window; and a session that names another file ends the run,
// whatever lies before it. A session whose build cannot be told
// (sessionUntold: its probe could not read hlboot.dat, `boot=unreadable`, or
// the row carries no size and time - a probe that names its boot another
// way) names no file, as captureEra says of the first, and it neither joins
// the run as this build's nor ends it as another's - it is read with the run
// when a session on this boot lies before it (`unsure` counts those, and
// `unsureRows` are their facts, for the tool to say), and not read when none
// does. Null when there is no such file. `{ sessionRows: false }` for a log
// with none (probe v9 or older: only dates can place it); `run: null` when no
// session back from the last names this hlboot.dat before one names another,
// with the last row as `last`, the rows from the last whose build cannot be
// told as `untold` (how many could not read one: `unreadable`).
export function bootRun(path, boot) {
  const all = sessionRows(path);
  if (!all) return null;
  if (!all.sessions.length) return { sessionRows: false, capped: !!all.capped, size: all.size };
  const run = [];
  let pending = [];
  for (const x of all.sessions) {
    if (sessionNamesBoot(x, boot)) { run.push(...pending, x); pending = []; continue; }
    if (sessionUntold(x, boot)) { pending.push(x); continue; }
    break;
  }
  const walkedAll = run.length + pending.length === all.sessions.length;
  const facts = (x) => ({ probe: x.probe, keys: x.keys ?? [], bootUnreadable: !!x.bootUnreadable });
  if (!run.length) {
    return { sessionRows: true, run: null, last: all.sessions[0], untold: pending.map(facts), unreadable: pending.filter((x) => x.bootUnreadable).length, size: all.size };
  }
  const first = run[run.length - 1];
  const unsure = run.filter((x) => sessionUntold(x, boot));
  return {
    sessionRows: true, last: all.sessions[0], size: all.size,
    run: { sessions: run.length, unsure: unsure.length, unsureRows: unsure.map(facts), offset: first.offset, firstTs: first.ts, capped: walkedAll && !!all.capped },
  };
}

// What a tool says of bootRun's answer: the line it prints as `read:`, or the
// refusal it exits 1 with. `verb` is the tool's own word ('read', 'weighed').
export function bootRunWords(run, boot, capture, { verb = 'read' } = {}) {
  const whole = { read: 'reads', weighed: 'weighs' }[verb] ?? verb;
  if (run?.sessionRows === false) return { read: `the whole log: it has no session row (probe v9 or older), so only dates can place its rows` };
  if (!run?.run) {
    const last = run?.last;
    // The rows from the last whose build cannot be told (a result from
    // before bootRun listed them: the last row alone).
    const untold = run?.untold ?? (last && sessionUntold(last, boot) ? [last] : []);
    const installed = boot ? `${boot.bytes} bytes` : 'unreadable';
    let says;
    if (!last) says = 'it holds no session row this tool can read';
    else if (untold.length) {
      const n = untold.length;
      says = `its last ${n > 1 ? `${n} session rows` : 'session row'} ${untoldWords(untold)}, so which build ${n > 1 ? 'their' : 'its'} rows are of cannot be told - and no session row before ${n > 1 ? 'them' : 'it'} names the installed one (${installed})`;
    } else {
      says = `its last session row names another hlboot.dat (${last.bootBytes} bytes, ${last.bootMtimeMs != null ? new Date(last.bootMtimeMs).toISOString().slice(0, 10) : 'no date given'}) and the installed one is ${installed}`;
    }
    return {
      refused: `no rows recorded on this build in ${capture}: ${says}.\nNothing that cannot be tied to this build is ${verb} on its own: --all ${whole} the whole log, --capture <file> ${verb === 'read' ? 'reads ' : ''}one named.`,
    };
  }
  const r = run.run;
  const capped = r.capped ? ' (in the last 256 MB: there may be more before)' : '';
  if (!r.unsure) return { read: `the ${r.sessions} session${r.sessions === 1 ? '' : 's'} recorded on this hlboot.dat${capped} - --all ${whole} the whole log` };
  const why = untoldWords(r.unsureRows ?? Array.from({ length: r.unsure }, () => ({ bootUnreadable: true })));
  return {
    read: `the ${r.sessions} sessions back to the first that names this hlboot.dat: ${r.sessions - r.unsure} name it, ${r.unsure} ${why}`
      + ` (which build ${r.unsure === 1 ? 'its' : 'their'} rows are of cannot be told)${capped} - --all ${whole} the whole log`,
  };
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
  const matches = (x) => sessionNamesBoot(x, boot);
  // The LAST session, and what follows its row - `rows` and `inflict` are its
  // own, as they always were.
  out.session = {
    ts: s.ts, probe: s.probe, bootBytes: s.bootBytes, bootMtimeMs: s.bootMtimeMs, bootUnreadable: s.bootUnreadable,
    // A row whose build cannot be told (sessionUntold), and what it carries.
    untold: sessionUntold(s, boot), keys: s.keys ?? [],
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

// The names a Windows DLL exports, and when it was linked: its PE export
// directory, and the COFF header's TimeDateStamp. Throws on a file that is not
// a PE image - nothing is guessed past.
export function peExports(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) throw new Error('not a PE image (no MZ header)');
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 > buf.length || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('not a PE image (no PE signature)');
  const sections = buf.readUInt16LE(pe + 6);
  const linked = buf.readUInt32LE(pe + 8);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error(`not a PE image (optional header magic 0x${magic.toString(16)})`);
  const dir = opt + (magic === 0x20b ? 112 : 96);
  const exportRva = buf.readUInt32LE(dir);
  const secs = [];
  for (let i = 0; i < sections; i++) {
    const s = opt + optSize + i * 40;
    if (s + 40 > buf.length) throw new Error('the section table runs past the end of the file');
    secs.push({ va: buf.readUInt32LE(s + 12), size: Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16)), raw: buf.readUInt32LE(s + 20) });
  }
  const at = (rva) => {
    const s = secs.find((x) => rva >= x.va && rva < x.va + x.size);
    const o = s ? rva - s.va + s.raw : -1;
    if (o < 0 || o >= buf.length) throw new Error(`an export points outside the file (rva 0x${rva.toString(16)})`);
    return o;
  };
  const names = [];
  if (exportRva) {
    const e = at(exportRva);
    const count = buf.readUInt32LE(e + 24);
    const table = at(buf.readUInt32LE(e + 32));
    for (let i = 0; i < count; i++) {
      const p = at(buf.readUInt32LE(table + 4 * i));
      const end = buf.indexOf(0, p);
      names.push(buf.toString('latin1', p, end < 0 ? buf.length : end));
    }
  }
  return { linked: linked ? new Date(linked * 1000).toISOString() : null, names };
}

// The natives a boot requires of "std" - the library hlx-boot stands in for.
// A "?std" native is optional and may be missing; a "std" one may not, and the
// VM looks each up as hlp_<name> in whatever answers for "std".
export function requiredStd(code) {
  return [...new Set((code?.natives ?? []).filter((n) => n.lib === 'std').map((n) => n.name))].sort();
}

// hlx-boot as it lies in the install: the DLL the game loads in place of its
// std library (libhl64.dll), or - when that is gone - the newest copy renamed
// aside beside it, judged by what it EXPORTS against what this boot requires.
// A name is a convention and the date of a parked copy is a fact, but only the
// export table says whether the VM can boot with it: on 2026-11-18 a DLL
// built for the October boot stopped the game before the loader ran, lacking
// ten std natives the new boot required (date_new2, sys_stat2 and eight
// more), and the bench said only "not installed".
function bootDllOf(gameDir, std) {
  let names = [];
  try { names = readdirSync(gameDir); } catch { return { dll: null, parked: [] }; }
  const stat = (f) => { try { return statSync(join(gameDir, f)); } catch { return null; } };
  const parked = names.filter((f) => /^libhl64\.dll.+/i.test(f) && stat(f)?.isFile())
    .map((f) => ({ file: f, mtime: stat(f).mtime.toISOString() })).sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : 0));
  const live = names.find((f) => f.toLowerCase() === 'libhl64.dll');
  const file = live ?? parked[0]?.file ?? null;
  if (!file) return { dll: null, parked };
  // `judged`: the boot's natives were given, so what it lacks is said.
  const dll = { file, installed: !!live, mtime: stat(file)?.mtime?.toISOString() ?? null, judged: Array.isArray(std) };
  try {
    const ex = peExports(readFileSync(join(gameDir, file)));
    dll.linked = ex.linked;
    dll.exports = ex.names.length;
    if (Array.isArray(std)) {
      const have = new Set(ex.names);
      dll.missingStd = std.filter((n) => !have.has(`hlp_${n}`));
    }
  } catch (e) {
    dll.unreadable = e.message;
  }
  return { dll, parked };
}

// Whether the in-game half can capture anything on this build, as one
// sentence, or null when nothing in the install says it cannot: hlx-boot
// missing, or present and lacking natives this boot requires.
export function captureBlocked(chain) {
  if (!chain?.present) return null;
  const d = chain.bootDll;
  if (d?.missingStd?.length) return `hlx-boot (${d.file}) lacks ${d.missingStd.length} std native${d.missingStd.length === 1 ? '' : 's'} this boot requires, so the game cannot start with it`;
  if (!chain.loaderDll) return d ? `hlx-boot is not installed - renamed aside as ${d.file}` : 'hlx-boot is not installed (no libhl64.dll)';
  return null;
}

// The in-game half of the pipeline lives in the install's hlx/ folder: a
// loader DLL and its bytecode, a probe mod, and the logs they write. Whether
// that chain WORKS on this build is not something a version byte can say -
// the loader and the probe are loaded by the game's own VM, and on the first
// October 2026 launch HLB v4 files loaded on a v6 boot while seven hooks were
// refused for an unrelated reason. So this reads the evidence instead: what
// the loader logged about its last launch, and what each probe log says about
// the boot its last rows were recorded against. This looks, and says.
//
// `std` is requiredStd(code): with it, hlx-boot is judged by its exports.
export function captureChain(gameDir, bootVersion = null, { functions = null, std = null } = {}) {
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
  const { dll: bootDll, parked } = bootDllOf(gameDir, std);
  return {
    present: true, parts, bootVersion, boot,
    bootMtime: boot?.mtime ?? null,
    // hlx-boot IS this DLL: it stands in for the game's std library and loads
    // the loader from there. Without it nothing in hlx/ runs.
    loaderDll: existsSync(join(gameDir, 'libhl64.dll')),
    // ...judged by its exports where the boot's natives were read (bootDllOf),
    // or, when it is gone, the newest copy renamed aside; and every copy.
    bootDll, parked,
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
  // hlx-boot judged by what it exports, first: a DLL the boot cannot start
  // with stops the game before anything below can happen.
  const dll = chain.bootDll;
  if (dll?.missingStd?.length) {
    const m = dll.missingStd;
    parts.push(`hlx-boot (${dll.file}${dll.installed ? '' : ', renamed aside'}, linked ${day(dll.linked)}) cannot boot this build: it lacks ${m.length} std native${m.length === 1 ? '' : 's'} the boot requires `
      + `(${m.slice(0, 4).join(', ')}${m.length > 4 ? ', ...' : ''}) - its forward table (hlp_forwards.inc) has to be regenerated from this install's libhl.dll before it goes back, and a rebuild that keeps the old table fails the same way`);
    warn = true;
  } else if (dll?.unreadable && dll.judged) {
    parts.push(`hlx-boot (${dll.file}) cannot be read as a DLL (${dll.unreadable}), so whether it can boot this build is not known`);
    warn = true;
  }
  // Where hlx-boot is, when it is not installed: gone, or renamed aside. The
  // date is the file's own - when it was written, not when it was renamed.
  const notInstalled = dll && !dll.installed ? `hlx-boot is not installed now - renamed aside as ${dll.file} (file dated ${day(dll.mtime)})` : 'hlx-boot is not installed now (no libhl64.dll)';
  // What an unfinished launch still says: how far it got, and on which boot.
  const stopped = (l) => (l.complete ? '' : `; its last launch (${day(l.mtime)}${l.bootParse?.ok ? `, a boot of ${l.bootParse.functions} functions` : ''}) stopped before "boot complete" `
    + (l.loaded.some((x) => x.ok) ? `with ${l.loaded.filter((x) => x.ok).length} mod${l.loaded.filter((x) => x.ok).length === 1 ? '' : 's'} loaded` : 'with no mod loaded'));
  if (!log) {
    parts.push(chain.loaderDll ? 'no hlx.log - the loader has not run in this install' : `${notInstalled.replace(' now', '')} and has left no log`);
    warn = true;
  } else if (log.predatesBoot) {
    parts.push(`the loader last ran ${day(log.mtime)}, before this hlboot.dat (${day(chain.boot?.mtime)}) - not launched on this build yet`
      + (chain.loaderDll ? '' : `, and ${notInstalled}`) + stopped(log));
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
      + (chain.loaderDll ? '' : `; ${notInstalled}`));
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
    // A row in a shape this reader has not seen names no file: never "another".
    if (s.untold) return `${what} log: its last session row ${untoldWords([s])}, so nothing ties its ${s.rows} rows to this build`;
    return `${what} log: its last session row was written against ${s.sameBytes ? 'a hlboot.dat of this size but another date' : 'another hlboot.dat'} (${s.bootBytes} bytes, ${day(s.bootMtimeMs)})${s.sameBytes ? ' - the same build only if Steam merely re-verified the file' : ''}`;
  };
  parts.push(era('bake', chain.bake));
  parts.push(era('damage', chain.damage));
  if (!chain.capturedOnThisBoot) { parts.push('nothing captured in combat on this build yet'); warn = true; }
  if (chain.archived.length) parts.push(`${chain.archived.length} earlier log${chain.archived.length > 1 ? 's' : ''} renamed beside them`);
  return { level: warn ? 'warn' : 'ok', text: parts.join('; ') };
}

// --- which build this is, and from which branch -------------------------------
//
// The fingerprint and the stamp knew a build by its hashes, and nothing said
// whether those were the live update or a test-branch preview: an install on
// the public-test-branch read like any other, `bench update --accept` would
// have recorded the preview as the model's build, and the release gate would
// have shipped numbers for a game no live player had. Steam writes all of it
// to disk, and src/lib/steam.mjs `steamState` is the one reader of its files.
// A copy kept outside a Steam library carries its own record (tools/custody.mjs
// writes custody.json beside the game files). A copy made by hand is named
// <build>_<date>_manifest-<manifest> by convention, and a name is said to be
// one: it is never taken for Steam's word.
//
// The verdict is steamState's - live, live-behind, preview or unknown - and
// says only what the files say. A custody copy is `live` when its record's
// two hashes are the copy's own and the build it names is the one Steam lists
// as live now: a copy of the live build, read from a folder Steam does not
// move.

const dayOf = (d) => (d ? String(new Date(d).toISOString()).slice(0, 10) : '?');
const short12 = (sha) => (sha ? String(sha).slice(0, 12) : 'n/a');

// What the game wrote at its last launch. game.log is rewritten every launch:
// it opens with the Steam branch the client runs on - which the client maps
// to the server branch it plays, so what was captured then is evidence about
// that branch's game - and later says which realm it connected to. Only those
// two lines are read: the same file names the account and the character, and
// nothing else of it is kept.
//
// THE BRANCH LINE AS THE CLIENT WRITES IT (read on this install's bytecode,
// PTR build 26790459): $Main.get_steamBetaName@23531 traces "On Steam branch "
// plus what steam.$Api.getCurrentBetaName@24124 returns - null when the native
// gives no name, as Steam's GetCurrentBetaName does off a beta - and
// $String.__add__@22 prints a null operand as the string "null". The client
// takes that null for its default branch: $Main.get_branchName@23532 names it
// "MAIN", which $Main.getServerBranch@18074 plays as the server's "live"
// (public-test-branch is its "beta"). So a logged "null" is the PUBLIC branch:
// it is read as `public`, with `logged: 'null'` kept beside it; any other name
// stands as written, and a log with no such line says nothing (null). The
// realm is the last "Change realmId to:" that names one:
// lib.$Network.setRealmId@17752 builds its line the same way, and a connect
// that fails sets the realm to null (MenuApp.hx:77), which is no realm.
//
// WHICH LAUNCH THAT IS: the last launch that wrote this file, and no other -
// so its branch says nothing of what another launch captured. The client
// opens the file by a name relative to the folder it runs in (read on build
// 25632706's bytecode), so a launch from another folder, or a client that
// names its log otherwise, leaves this one describing an older launch.
// `started` bounds the launch: every line the client writes leads with
// "[GAME] " and the seconds since the client started (the first line is
// stamped about 1.4, and the time of day the client prints on its connection
// lines agrees with the stamps to the second), and the file's time is its
// last write - each line is flushed as it is written. The launch began no
// later than that time less the last stamp - a line written after it was
// stamped only moves the bound later, never earlier - so a capture window that
// opens before `started` is of an earlier launch, whose branch this file no
// longer says (settleItem). `at` is the file's time: the launch's last line,
// not its end - the client writes no line as it exits, and can run on in
// silence after it - so a window that opens after `at` is placed by the boot
// it opened in (placeInLaunch). Read off the file itself, not the bytecode:
// `started` is null when no line carries such a stamp.
//
// ...AND ONLY WHILE THE STAMPS READ AS SECONDS. A client that stamped its
// lines another way (milliseconds, a frame count) would put `started` days
// early, and an earlier launch's capture would read as inside this one. So
// the bound stands only where the stamps read as seconds since the start: the
// first stamped line under a minute (the client writes it at about 1.4 s),
// and, where the log carries two of the wall-clock lines the client's [MPMAN]
// module writes ("[dd/mm/yy hh:mm:ss]", its time of day), the stamps between
// the first and the last agreeing with those clocks to two seconds. Otherwise
// `started` is null and `noStart` says why: nothing is placed in that launch.
//
// THE CITATIONS ABOVE, by the name each is written under: the provenance of
// this reading, which modelCitations keeps out of the code record. A citation
// added to this reading is added here too; one left off is counted as the
// model's - more work, never less.
export const CLIENT_LOG_CITES = Object.freeze(['$Main.get_steamBetaName', 'steam.$Api.getCurrentBetaName', '$String.__add__', '$Main.get_branchName', '$Main.getServerBranch', 'lib.$Network.setRealmId']);
const CLIENT_LOG_HEAD = 4 * 1024 * 1024;
const CLIENT_STAMP = /^\[GAME\][ \t]+(\d+(?:\.\d+)?)[ \t]/gm;
const CLIENT_CLOCK = /^\[GAME\][ \t]+(\d+(?:\.\d+)?)[ \t].*\[MPMAN\] \[(\d\d)\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d)\]/gm;
function stampsNotSeconds(text) {
  const first = Number(/^\[GAME\][ \t]+(\d+(?:\.\d+)?)[ \t]/m.exec(text)?.[1]);
  if (!Number.isFinite(first)) return null;
  if (first >= 60) return `its first line is stamped ${first}, and the client stamps that line at about a second and a half - the stamps do not read as seconds since its launch`;
  const clocks = [...text.matchAll(CLIENT_CLOCK)].map((m) => {
    const [d, mo, y, h, mi, s] = m.slice(2).map(Number);
    return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60 && s < 60 ? { stamp: Number(m[1]), ms: Date.UTC(2000 + y, mo - 1, d, h, mi, s) } : null;
  }).filter(Boolean);
  if (clocks.length < 2) return null;
  const a = clocks[0], b = clocks.at(-1);
  const byStamp = b.stamp - a.stamp, byClock = (b.ms - a.ms) / 1000;
  if (Math.abs(byStamp - byClock) > 2) return `its stamps run ${+byStamp.toFixed(3)} between two of its clock lines ${byClock} s apart - the stamps do not read as seconds since its launch`;
  return null;
}
export function readClientLog(gameDir) {
  const p = join(gameDir, 'game.log');
  let st;
  try { st = statSync(p); } catch { return null; }
  if (!st.isFile()) return null;
  let text, tail;
  try {
    const all = readFileSync(p);
    text = all.subarray(0, CLIENT_LOG_HEAD).toString('utf8');
    // The last stamp is at the end of the file, however long the launch ran.
    tail = all.length > CLIENT_LOG_HEAD ? all.subarray(all.length - 64 * 1024).toString('utf8') : text;
  } catch { return null; }
  const logged = /\[Main\] On Steam branch ([A-Za-z0-9_.-]+)/.exec(text)?.[1] ?? null;
  const branch = logged === 'null' ? 'public' : logged;
  const realm = [...text.matchAll(/\[Network\] Change realmId to: ([A-Za-z0-9_.-]+)/g)].map((m) => m[1]).filter((r) => r !== 'null').pop() ?? null;
  const stamp = [...tail.matchAll(CLIENT_STAMP)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n)).pop();
  const noStart = stamp != null ? stampsNotSeconds(text) : null;
  const started = stamp != null && !noStart ? new Date(st.mtimeMs - stamp * 1000).toISOString() : null;
  return { at: st.mtime.toISOString(), started, ...(noStart ? { noStart } : {}), branch, ...(logged === 'null' ? { logged } : {}), realm };
}

// The record tools/custody.mjs leaves in a copy: which build, branch and
// manifest it holds, what Steam called it when it was copied, and the bench's
// own two hashes of it. `error` when there is a custody.json and it cannot be
// read as one.
export function readCustodyRecord(gameDir) {
  const p = join(gameDir, 'custody.json');
  if (!existsSync(p)) return null;
  try {
    const r = JSON.parse(readFileSync(p, 'utf8'));
    if (!r || typeof r !== 'object' || !/^\d+$/.test(String(r.buildid ?? ''))) return { error: 'it names no build' };
    return {
      buildid: String(r.buildid), branch: typeof r.branch === 'string' && r.branch ? r.branch : null,
      manifest: r.manifest != null ? String(r.manifest) : null, made: typeof r.made === 'string' ? r.made : null,
      cdbSha: typeof r.cdbSha === 'string' ? r.cdbSha : null, bootSha: typeof r.bootSha === 'string' ? r.bootSha : null,
      steam: r.steam && typeof r.steam === 'object' ? { verdict: r.steam.verdict ?? null, live: r.steam.live ?? null } : null,
    };
  } catch (e) {
    return { error: `it cannot be read (${e.message})` };
  }
}

// Which build an install is, from which branch, whether it is the live one,
// and on whose word: { verdict, why, source: 'steam' | 'custody' | 'folder' |
// null, build, branch, manifest, live, installedAt, client, steam }.
// `meta` is the install's own two hashes (cdb.meta), which a custody record is
// held to. Never throws.
export function installIdentity(gameDir, { steamRoot = null, meta = null } = {}) {
  let steam;
  try {
    steam = steamState(gameDir, { steamRoot });
  } catch (e) {
    steam = { verdict: 'unknown', why: `Steam's files could not be read (${e.message})`, installed: null, live: null, branches: null, missing: [String(e.message)] };
  }
  const client = readClientLog(gameDir);
  const out = {
    verdict: steam.verdict, why: steam.why, source: null, build: null, branch: null, manifest: null,
    live: steam.live?.buildid ?? null, installedAt: null, client, steam,
  };
  if (steam.installed) {
    Object.assign(out, {
      source: 'steam', build: steam.installed.buildid, branch: steam.installed.branch,
      manifest: steam.installed.manifest, installedAt: steam.installed.installedAt,
    });
    return out;
  }
  const rec = readCustodyRecord(gameDir);
  if (rec?.buildid) {
    Object.assign(out, { source: 'custody', build: rec.buildid, branch: rec.branch, manifest: rec.manifest, installedAt: rec.made, custody: rec });
    const own = meta?.cdbSha ? rec.cdbSha === meta.cdbSha && (rec.bootSha ?? null) === (meta.bootSha ?? null) : null;
    const what = `a custody copy of build ${rec.buildid} ${rec.branch ? `from the ${rec.branch} branch` : 'whose record names no branch'} (custody.json, made ${dayOf(rec.made)})`;
    if (own === false) {
      out.verdict = 'unknown';
      out.why = `${what}, and this copy's data.cdb or hlboot.dat is not the one the record hashed - it was changed after it was made`;
    } else if (!rec.branch) {
      // A download_depot copy made without --branch: which branch it came
      // from is not said, so only its build can speak - the build Steam lists
      // as live now is the live build, whatever branch served it.
      const isLive = own === true && !!out.live && out.live === rec.buildid;
      out.verdict = isLive ? 'live' : 'unknown';
      out.why = isLive ? `${what}, and the build it names is the one Steam lists as live now${steam.appinfoUpdated ? ` (appinfo.vdf refreshed ${steam.appinfoUpdated})` : ''}`
        : `${what} - which branch it was copied from is unknown, so whether it is the live update cannot be told${out.live ? `; the live build is ${out.live}` : ''}`;
    } else if (rec.branch !== 'public') {
      out.verdict = 'preview';
      out.why = `${what}, a test build and not the live update${out.live ? `; the live build is ${out.live}` : ''}`;
    } else if (!out.live) {
      out.verdict = 'unknown';
      out.why = `${what}, and the live build cannot be told - missing ${steam.missing?.join('; ') || 'appinfo.vdf'}`;
    } else if (own !== true) {
      out.verdict = 'unknown';
      out.why = `${what}, whose hashes were not checked against the copy`;
    } else if (out.live === rec.buildid) {
      out.verdict = 'live';
      out.why = `${what}, the build Steam lists as live now${steam.appinfoUpdated ? ` (appinfo.vdf refreshed ${steam.appinfoUpdated})` : ''}`;
    } else if (Number(out.live) > Number(rec.buildid)) {
      out.verdict = 'live-behind';
      out.why = `${what}, and Steam lists ${out.live} as the live build now`;
    } else {
      out.verdict = 'unknown';
      out.why = `${what}, newer than the live build appinfo.vdf names (${out.live})`;
    }
    return out;
  }
  if (rec?.error) {
    out.why = `custody.json is here and ${rec.error}; ${steam.why}`;
    return out;
  }
  const named = /^(\d{5,})_(\d{4}-\d{2}-\d{2})_manifest-(\d+)$/.exec(basename(resolve(String(gameDir))));
  if (named) {
    Object.assign(out, { source: 'folder', build: named[1], manifest: named[3], verdict: 'unknown' });
    out.why = `named by its folder as build ${named[1]} (manifest ${named[3]}, ${named[2]}) - a name, not a record: nothing on disk says which branch it is from or whether it is the live build`
      + (out.live ? `; the live build is ${out.live}` : '');
  }
  return out;
}

// What an acceptance records of the build: Steam's build and branch, the
// verdict it had when accepted (`live` is the only one a release is cut
// from), the live build Steam listed then, the depot manifest, and on whose
// word (`source`).
export function steamRecordOf(identity) {
  if (!identity) return null;
  return {
    build: identity.build ?? null, branch: identity.branch ?? null, verdict: identity.verdict ?? 'unknown',
    live: identity.live ?? null, manifest: identity.manifest ?? null, source: identity.source ?? null,
  };
}

// ...as an acceptance writes it: the verdict the gate recorded (acceptGate's
// `recorded`), and where that verdict stood on the app manifest alone, on
// what (`basis`: branchVerdict).
export function acceptedSteamRecord(steam, gate) {
  return { ...steam, verdict: gate?.recorded ?? steam?.verdict ?? 'unknown', ...(gate?.basis ? { basis: gate.basis } : {}) };
}

// The record in words: "build 26790459 from the public-test-branch branch, a
// preview when accepted".
export function describeSteamRecord(s) {
  if (!s) return 'its Steam build and branch are not recorded (accepted before the bench read Steam\'s files)';
  const as = { live: 'the live build when accepted', 'live-behind': 'behind the live build when accepted', preview: 'a preview when accepted', unknown: 'not known to be live when accepted' };
  return `${s.build ? `build ${s.build}` : 'a build of unknown number'} from the ${s.branch ?? 'unknown'} branch, ${as[s.verdict] ?? `${s.verdict} when accepted`}`
    + (s.basis ? ` (on ${s.basis})` : '')
    + (s.verdict !== 'live' && s.live ? ` (the live build was ${s.live})` : '');
}

// What says the install did not move under a run: Steam's build, manifest,
// state flags and pending state, and the size and time of every file a hash
// of the fingerprint is read from - hlboot.dat (bootSha) and every archive
// in the folder: res.light.pak holds data.cdb, and the level files are read
// from every *.pak there (sources.mjs readPrefabRows), which a patch to the
// levels alone moves. The archives are found as that reader finds them, never
// from a list typed here (the game's loader opens res<N>.pak for as long as
// one exists, and a patch can ship one more), and the list of their names is
// a mark of its own (`paks`), so an archive appearing or vanishing is a move.
// Taken before the first of them is read and again before anything is
// written: a report made while Steam rewrites the folder describes no build.
export function installMarks(gameDir, identity = null) {
  const stat = (f) => {
    try { const s = statSync(join(gameDir, f)); return `${s.size}:${Math.round(s.mtimeMs)}`; } catch { return null; }
  };
  let paks = null;
  try { paks = readdirSync(gameDir).filter((n) => /\.pak$/i.test(n) && statSync(join(gameDir, n)).isFile()).sort(); } catch { paks = null; }
  const inst = identity?.steam?.installed ?? null;
  return {
    build: inst?.buildid ?? null, manifest: inst?.manifest ?? null, flags: inst?.stateFlags ?? null, pending: !!inst?.updatePending,
    paks: paks ? paks.join('|') : null, 'hlboot.dat': stat('hlboot.dat'),
    ...Object.fromEntries((paks ?? []).map((f) => [f, stat(f)])),
  };
}
// The marks that differ - one only `after` has (an archive that appeared) too.
export function installMoved(before, after) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  return keys.filter((k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]));
}

// THE INSTALL READ UNDER ITS MARKS: `read()` is called only once the install
// is marked, and `moved(meta)` marks it again and names what moved since - the
// caller asks just before a write (acceptGate `moved`), so a report made while
// Steam rewrote the folder is never recorded. `bench update` reads data.cdb
// through it, before any other file of the install; hlboot.dat and the level
// archives are read after it, inside the same window. `identity` reads Steam's
// state of the install (installIdentity, given `{ meta }` once it is known).
export function readUnderMarks(gameDir, read, { identity = (o) => installIdentity(gameDir, o) } = {}) {
  const marks = installMarks(gameDir, identity({}));
  const value = read();
  return { value, marks, moved: (meta = null) => installMoved(marks, installMarks(gameDir, identity(meta ? { meta } : {}))) };
}

// May this build be recorded as the model's, as far as its branch goes?
//
// STEAM'S APP MANIFEST DECIDES. Its record of THIS install - MountedConfig's
// BetaKey absent or "public", the state settled and the build it targets the
// one it holds (steamState's `updatePending` says otherwise) - says the folder
// holds the public branch's build. appinfo.vdf, Steam's undocumented cache of
// what every branch serves, REPORTS which build is live, and speaks against
// the manifest where it can: when it names a
// newer one, this install is behind it (live-behind, refused below); when it
// cannot be read, or names an older one (the cache behind the install),
// nothing contradicts the manifest, and the build is recorded as live on the
// manifest's word, with that basis on the record (`basis`, no path in it).
// A test branch, and an install Steam is still at work on, are refused as
// before. Any other verdict needs --preview, and is then recorded as what it
// is - and tools/release.mjs refuses to release an acceptance that is not
// live.
//
// "An older live build" is a cache behind the install only when appinfo.vdf's
// entry for the app was refreshed BEFORE the install was (the app manifest's
// LastUpdated): one refreshed after it knew of the install and still lists the
// older build - the public branch went back to it, or this build is not the
// branch's - and that is no basis (rolledBack says so, and --preview is
// needed). With either time unknown, it cannot be told, and is no basis either.
const rolledBack = (install) => {
  const s = install?.steam;
  const inst = s?.installed;
  if (install?.source !== 'steam' || !inst || inst.branch !== 'public' || inst.updatePending || install.verdict !== 'unknown' || !s.live?.buildid) return null;
  const refreshed = Date.parse(s.appinfoUpdated ?? ''), installed = Date.parse(inst.lastUpdated ?? '');
  if (refreshed < installed) return null;
  return Number.isFinite(refreshed) && Number.isFinite(installed)
    ? `appinfo.vdf was refreshed ${s.appinfoUpdated}, after this install (${inst.lastUpdated}), and still lists an older live build (${s.live.buildid}) - the public branch may have gone back to it, so this build is not taken for the live one`
    : `appinfo.vdf lists an older live build (${s.live.buildid}), and ${!Number.isFinite(refreshed) ? 'when it was refreshed' : 'when this install was made'} is not known - whether its cache is behind the install or the public branch went back cannot be told`;
};
const manifestBasis = (install) => {
  const s = install?.steam;
  const inst = s?.installed;
  if (install?.source !== 'steam' || !inst || inst.branch !== 'public' || inst.updatePending || install.verdict !== 'unknown') return null;
  if (rolledBack(install)) return null;
  const appinfo = s.live?.buildid ? `lists an older live build (${s.live.buildid}): its cache is behind the install`
    : !s.files?.appinfo ? 'was not found'
      : s.appinfoUpdated ? 'lists no public branch'
        : 'could not be read for this app';
  return `Steam's app manifest alone - the public branch, fully installed; appinfo.vdf ${appinfo}`;
};
export function branchVerdict(install, { preview = false } = {}) {
  if (!install) {
    return preview ? { ok: true, recorded: 'unknown', note: 'recorded as a build not known to be live - never released' }
      : { ok: false, reason: 'which build this is was not read, so it cannot be recorded as the live one - --preview records it as a build not known to be live, and never released' };
  }
  // Steam still at work on the folder - a download queued or paused, a
  // branch switch not yet committed, a validation: what it holds is not one
  // build, and nothing records it, --preview or not.
  const inst = install.steam?.installed;
  if (inst?.updatePending) {
    return { ok: false, reason: `Steam is not done with the install (${(inst.pendingWhy ?? []).join('; ') || 'an update is pending'}) - what the folder holds cannot be told until it is; run again once Steam has finished` };
  }
  const v = install.verdict;
  if (v === 'live') {
    return { ok: true, recorded: 'live', note: preview ? '--preview is not needed: Steam lists this build as the live one, and it is recorded as live' : null };
  }
  const basis = manifestBasis(install);
  if (basis) {
    return { ok: true, recorded: 'live', basis, note: `appinfo.vdf cannot speak for this install, so the app manifest decides${preview ? ', and --preview is not needed' : ''}` };
  }
  if (preview) {
    return { ok: true, recorded: v, note: `recorded as ${v === 'preview' ? 'a preview' : v === 'live-behind' ? 'a build behind the live one' : 'a build not known to be live'} (--preview): tools/release.mjs refuses to release it` };
  }
  const back = rolledBack(install);
  const reason = v === 'preview'
    ? `this install is a preview: ${install.why}. A build that is not the live one is accepted only with --preview, recorded as one, and never released`
    : v === 'live-behind'
      ? `Steam lists a newer live build than this install holds: ${install.why} - let Steam update it, or pass --preview to record this build as one that is not the live one`
      : back ? `which build this is cannot be told as the live one: ${back} - --preview records it as a build not known to be live, and never released`
        : `which build this is cannot be told as the live one: ${install.why} - --preview records it as a build not known to be live, and never released`;
  return { ok: false, reason };
}

// The opening lines of `bench update`: which build this is, on whose word,
// its hashes, and what the client last ran on. [level, text] pairs; the
// command colours them.
export function installLines(identity, { meta = null, levelsSha = null, gameDir = null } = {}) {
  const label = { live: 'LIVE', 'live-behind': 'BEHIND THE LIVE BUILD', preview: 'PREVIEW', unknown: 'UNKNOWN' };
  const id = identity ?? { verdict: 'unknown', why: 'Steam\'s files were not read' };
  const lines = [[id.verdict === 'live' ? 'ok' : 'warn', `INSTALL    ${label[id.verdict] ?? id.verdict.toUpperCase()} - ${id.why}`]];
  // Where the app manifest alone says live (branchVerdict), --accept takes it as such.
  const basis = manifestBasis(id);
  if (basis) lines.push(['dim', `           --accept records it as the live build, on ${basis} (appinfo.vdf cannot speak for this install, so the app manifest decides)`]);
  // ...and where appinfo.vdf, refreshed after the install, says otherwise.
  const back = rolledBack(id);
  if (back) lines.push(['warn', `           ${back}: --accept takes it only with --preview, as a build not known to be live`]);
  const where = [
    id.installedAt ? `${id.source === 'custody' ? 'copied' : 'installed'} ${id.installedAt}` : null,
    id.manifest ? `manifest ${id.manifest}` : null,
    gameDir ? `at ${gameDir}` : null,
  ].filter(Boolean).join(', ');
  if (where) lines.push(['dim', `           ${where}`]);
  if (meta) lines.push(['dim', `           cdb ${short12(meta.cdbSha)}  boot ${short12(meta.bootSha)}  levels ${short12(levelsSha)}`]);
  const c = id.client;
  // No game.log says nothing of whether the client ever ran: a custody copy
  // leaves the logs out (tools/custody.mjs).
  if (!c) lines.push(['dim', `           no game.log here${id.source === 'custody' || id.source === 'folder' ? ' (a copy leaves the logs out)' : ''}, so nothing here says which branch the client last ran on`]);
  else {
    const other = c.branch && id.branch && c.branch !== id.branch;
    // The public branch is logged as "null" (readClientLog): said as both.
    const branch = c.branch == null ? '(not said)' : c.logged === 'null' ? `${c.branch} (no beta: game.log logs 'null')` : c.branch;
    lines.push([other ? 'warn' : 'dim', `           the client last ran ${dayOf(c.at)} on Steam branch ${branch}${c.realm ? `, realm ${c.realm}` : ''}${c.logged ? '' : ' (game.log)'}`
      + (other ? ` - another branch than the one installed now: whatever was captured on that launch is the ${c.branch} branch's game` : '')]);
  }
  return lines;
}

// ...and which build the model was accepted on, and whether this is it.
export function acceptedLines(stamp, acc) {
  if (!stamp) return [['warn', 'ACCEPTED   nothing - no model/accepted-build.json and no fingerprint']];
  const o = stamp.owed;
  const owed = o ? ['in-game', 'sheet', 'model', 'server'].reduce((n, k) => n + (Number(o[k]) || 0), 0) : 0;
  const lines = [['dim', `ACCEPTED   ${dayOf(stamp.at)} on cdb ${short12(stamp.cdbSha)}  boot ${short12(stamp.bootSha)}  levels ${stamp.levelsSha ? short12(stamp.levelsSha) : 'not recorded'} - ${describeSteamRecord(stamp.steam)}`
    + (owed ? `, with ${owed} check${owed === 1 ? '' : 's'} owed (in-game ${o['in-game'] ?? 0}, SHEET ${o.sheet ?? 0}, model ${o.model ?? 0}, server-only ${o.server ?? 0}`
      + `${o.provisional ? `; ${o.provisional} of them provisional, judged within no bar` : ''})` : '')
    + (Number(o?.reread) ? `${owed ? ', and' : ', with'} ${o.reread} cited function${Number(o.reread) === 1 ? '' : 's'} taken in unread, owed a re-read` : '')]];
  if (stamp.steam && stamp.steam.verdict !== 'live') lines[0][0] = 'warn';
  if (acc) {
    // Level files not compared (levelsSame null) are said to be so, never to differ.
    const { differ, uncompared } = acceptedDiffers(acc);
    lines.push([acc.same ? 'dim' : 'warn', `           this install is ${acc.same ? 'that build' : `NOT that build (${differ.join(', ')} differ)`}`
      + (uncompared.length ? ` - ${uncompared.join(' and ')} not compared, so a patch to them alone cannot be told from here`
        : stamp.levelsSha ? '' : ' - the accepted build\'s level files were not recorded, so a patch to them alone cannot be told from here')]);
  }
  return lines;
}

// --- what was accepted, and where that is written ----------------------------

export function fingerprintPath(repoRoot) {
  return join(repoRoot, 'model', 'fingerprint.json');
}

export function loadFingerprint(repoRoot) {
  const p = fingerprintPath(repoRoot);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

// The facts every command header needs - when, and the two hashes (and the
// level files' where recorded; which Steam build and branch it was, and
// whether Steam called it live; the checks the acceptance left owed) - in a
// file of their own. The fingerprint is half a megabyte and ships nowhere:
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
// gigabytes, and most of what they hold is not what the bench reads. Being a
// hash of a record, it is also a hash of the code that wrote it: the record's
// recipe (sources.mjs PREFAB_RECIPE) goes in with it from recipe 2 on, so a
// hash taken before stays what it was. And it is a hash of THIS function: a
// change to what it hashes, or how, moves every levelsSha as a change to the
// record would, so the suite holds its text with the recipe's - such a change
// raises PREFAB_RECIPE.
export function levelsShaOf(record) {
  if (!record?.read) return null;
  const canon = (o) => Object.fromEntries(Object.keys(o ?? {}).sort().map((k) => [k, o[k]]));
  return createHash('sha256').update(JSON.stringify({
    ...(recipeOf(record) >= 2 ? { recipe: recipeOf(record) } : {}),
    statusEnum: canon(record.statusEnum), gates: canon(record.gates), shops: canon(record.shops), levels: canon(record.levels),
  })).digest('hex');
}

// The recipe a level-file record was written by: 1 for one that names none.
export function recipeOf(record) {
  return record?.recipe ?? 1;
}

// ...of an install's own level files, read now (null where they cannot be).
export function installLevelsSha(cdb) {
  return installLevels(cdb).sha;
}

// ...and why not, where they cannot be (`why`: prefabRecord's reason, or
// what the read threw) - null for a copy that has no level files to ask of
// (no install folder, no sheets: prefabRecord null).
export function installLevels(cdb) {
  try {
    return levelsOfRecord(prefabRecord(cdb));
  } catch (e) {
    return { sha: null, why: e?.message ?? String(e) };
  }
}

// ...the same of a record already read (a fingerprint's `prefabs`, which
// buildFingerprint takes from prefabRecord): `bench update` reads the
// install's level files once, for its fingerprint, and says what it found
// there from that record - never from a second read.
export function levelsOfRecord(rec) {
  if (!rec) return { sha: null, why: null };
  return rec.read ? { sha: levelsShaOf(rec), why: null } : { sha: null, why: rec.why ?? 'no reason given' };
}

// What the stamp says of a fingerprint: the date, the two hashes and, where
// the fingerprint recorded the level files, theirs (`levelsSha`) - with the
// recipe that record was written by, from recipe 2 on (`levelsRecipe`) - and,
// where the acceptance recorded it, which Steam build and branch that was and
// whether Steam called it live (`steam`, steamRecordOf): a downloaded copy
// and the release gate both need that, and neither has the fingerprint.
// And what the acceptance left owed (`owed`, owedOf): where the ledger holds
// open items, how many by need, and the cited functions it took in unread
// (`reread`): a copy that ships without the ledger or the fingerprint can
// still say the build was accepted with checks owed.
const stampOf = (fp, log = null) => ({
  at: fp.at, cdbSha: fp.cdbSha ?? null, bootSha: fp.bootSha ?? null,
  ...(levelsShaOf(fp.prefabs) ? { levelsSha: levelsShaOf(fp.prefabs) } : {}),
  ...(levelsShaOf(fp.prefabs) && recipeOf(fp.prefabs) >= 2 ? { levelsRecipe: recipeOf(fp.prefabs) } : {}),
  ...(fp.steam ? { steam: fp.steam } : {}),
  ...(owedOf(fp, log) ? { owed: owedOf(fp, log) } : {}),
  // The earlier builds whose fight this one is (combatVerdict): the release
  // gate takes a suite pass on any of them for this build.
  ...(Array.isArray(fp.combatSameAs) && fp.combatSameAs.length ? { combatSameAs: fp.combatSameAs } : {}),
});
export const acceptedStampOf = stampOf;

// One `owed` for the stamp: the ledger's open items by need (owedCounts), and
// `reread`, the functions the fingerprint lists as taken in unread. Null when
// neither holds anything.
function owedOf(fp, log) {
  const o = { ...(owedCounts(log) ?? {}), ...(Array.isArray(fp?.unreadCitations) && fp.unreadCitations.length ? { reread: fp.unreadCitations.length } : {}) };
  return Object.keys(o).length ? o : null;
}

// Bring the stamp in line with a fingerprint (and the ledger beside it).
// Derived data: it accepts nothing, it restates what the fingerprint and the
// ledger already record. Returns whether anything was written.
export function syncAcceptedStamp(repoRoot, fp, log = null) {
  if (!fp?.cdbSha) return false;
  const p = acceptedStampPath(repoRoot);
  const want = JSON.stringify(stampOf(fp, log), null, 1) + '\n';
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
// and the suite pay it and the header of every command does not); not asked,
// they are not taken for a difference. Read here and not on the accepted
// side - the acceptance holds no record of them, or one written by another
// recipe than this code reads them by - the two say nothing either way:
// `levelsSame` is null - not known - and that is no difference either, while
// the caller that asked can say a patch to them alone cannot be told, and why
// (`levelsUncompared`: 'unrecorded' or 'recipe'). So it is when the caller
// asked and this install's could not be read (`levelsUnread`: why, as
// installLevels or levelsOfRecord gives it): 'unread', and the reason travels
// with it. And what
// the acceptance left owed, as the stamp counts it (`owed`, null for nothing:
// stampOf).
export function acceptedBuild(repoRoot, meta, levelsSha = null, { levelsUnread = null } = {}) {
  const fp = loadAcceptedStamp(repoRoot) ?? loadFingerprint(repoRoot);
  if (!fp) return null;
  const owed = fp.owed ?? (Array.isArray(fp.unreadCitations) && fp.unreadCitations.length ? { reread: fp.unreadCitations.length } : null);
  const cdbSame = fp.cdbSha === meta?.cdbSha;
  const bootSame = fp.bootSha == null || meta?.bootSha == null || fp.bootSha === meta.bootSha;
  const stored = fp.levelsSha ?? levelsShaOf(fp.prefabs);
  const recipe = fp.levelsRecipe ?? (fp.prefabs ? recipeOf(fp.prefabs) : 1);
  const unread = levelsSha == null && levelsUnread ? String(levelsUnread) : null;
  const uncompared = unread ? 'unread' : levelsSha == null ? null : stored == null ? 'unrecorded' : recipe !== PREFAB_RECIPE ? 'recipe' : null;
  const levelsSame = uncompared ? null : levelsSha == null ? true : stored === levelsSha;
  // `steam`: which Steam build and branch the acceptance was, where recorded
  // (null before the bench read Steam's files). `owed`: the checks the
  // acceptance left open, by need, where any are (null: none, or no ledger).
  return { at: fp.at, cdbSame, bootSame, levelsSame, ...(uncompared ? { levelsUncompared: uncompared } : {}), ...(unread ? { levelsUnread: unread } : {}), same: cdbSame && bootSame && levelsSame !== false, steam: fp.steam ?? null, owed };
}

// ...and part by part, for a sentence that names them: the files known to
// differ (`differ`), and those not compared (`uncompared`: the level files
// the acceptance holds no record of, or one of another recipe, or this
// install's could not be read - levelsSame null, levelsUncompared says which)
// - which are never said to differ, nor to be the same.
export function acceptedDiffers(acc) {
  if (!acc) return { differ: [], uncompared: [] };
  return {
    differ: [acc.cdbSame === false ? 'data.cdb' : null, acc.bootSame === false ? 'hlboot.dat' : null, acc.levelsSame === false ? 'the level files' : null].filter(Boolean),
    uncompared: acc.levelsSame === null ? ['the level files'] : [],
  };
}

// The rows the model was accepted on, kept on THIS machine. The fingerprint
// holds hashes, which can say a row changed and never what changed in it; the
// rows themselves are the game's and are never committed (the repository
// ships no game data). So --accept leaves the consumed sheets beside the
// install-path cache, in .cache/ - ignored by git, absent from every
// download - and the next patch's report reads them back to say "iLevelBonus
// 30 -> 50". A fresh clone has no such file and says so; --against <old
// data.cdb> does the same job from any old copy.
//
// Each acceptance used to overwrite the file, and with it the only copy of the
// previous build's rows - there is no custody copy of build 25959898, so once
// its rows went nothing could say what changed inside one of them again. The
// file it replaces is kept now, by its cdbSha, in .cache/accepted-rows/ beside
// it (acceptedRowsArchive), and is read back by that hash. Still this machine
// only: an --accept run in another working tree leaves the rows THERE, so the
// command says where they are (tools/lanes.mjs clone copies them into a copy).
export function acceptedRowsPath(repoRoot) {
  return join(repoRoot, '.cache', 'accepted-rows.json.gz');
}
export function acceptedRowsArchive(repoRoot, cdbSha) {
  return join(repoRoot, '.cache', 'accepted-rows', `${String(cdbSha).slice(0, 16)}.json.gz`);
}

// Returns where the rows went; the rows they replaced are at
// acceptedRowsArchive(repoRoot, <their cdbSha>).
export function saveAcceptedRows(repoRoot, cdb) {
  const keep = (name) => SHEETS.includes(name.split('@')[0]);
  const raw = {
    cdbSha: cdb.meta?.cdbSha ?? null,
    sheets: (cdb.raw?.sheets ?? []).filter((s) => keep(s.name)),
    customTypes: cdb.raw?.customTypes ?? [],
  };
  const p = acceptedRowsPath(repoRoot);
  mkdirSync(dirname(p), { recursive: true });
  if (existsSync(p)) {
    let was = null;
    try { was = JSON.parse(gunzipSync(readFileSync(p)).toString('utf8')).cdbSha ?? null; } catch { was = null; }
    if (was && was !== raw.cdbSha) {
      const kept = acceptedRowsArchive(repoRoot, was);
      mkdirSync(dirname(kept), { recursive: true });
      if (!existsSync(kept)) writeFileSync(kept, readFileSync(p));
    }
  }
  writeFileSync(p, gzipSync(Buffer.from(JSON.stringify(raw))));
  return p;
}

// The raw sheets as saved, or null when there are none for that cdb - the
// current file, or one an acceptance after it kept by its cdbSha. The caller
// wraps them in its own Cdb.
export function loadAcceptedRows(repoRoot, cdbSha) {
  for (const p of [acceptedRowsPath(repoRoot), ...(cdbSha ? [acceptedRowsArchive(repoRoot, cdbSha)] : [])]) {
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(gunzipSync(readFileSync(p)).toString('utf8'));
      if (raw.cdbSha && raw.cdbSha === cdbSha) return raw;
    } catch { /* another file of the two may still hold it */ }
  }
  return null;
}

// --- the work ledger: what was re-read, what an acceptance left owed ---------
//
// model/worklog.json, committed beside the fingerprint. The fingerprint says
// what the accepted build WAS; the ledger says what is still owed on it and
// what was done about it, because neither survived an acceptance before:
//
//   rereads   A citation whose body CHANGED is a formula to re-read - and an
//             --accept recorded the new body's shape over the old one, so the
//             one sign that it changed was erased by the act of accepting
//             (on the November 2026 preview, 144 changed bodies across 115
//             functions, BaseSkill.evalDamage and GameObject.getDamageRatio
//             among them, would have read SAME the morning after). Now
//             --accept refuses while a changed body has no re-read recorded
//             for its current shape: `bench update --reread <function>
//             --note "<what was read, and the verdict>"`, by whoever read it,
//             with the date and the build. Every report lists the re-reads
//             recorded since the last acceptance, for the owner to review.
//
// The ledger holds ids, hashes, dates and the notes people wrote - never a
// row of the game's data: the repository ships none.

export function worklogPath(repoRoot) {
  return join(repoRoot, 'model', 'worklog.json');
}

// The ledger as committed, or an empty one. A file that is there and cannot be
// read is `error`, and nothing may write over it.
export function loadWorklog(repoRoot) {
  const p = worklogPath(repoRoot);
  const empty = { acceptances: [], items: {}, rereads: [] };
  if (!existsSync(p)) return empty;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...empty, error: 'it is not a ledger object' };
    return {
      ...raw,
      acceptances: Array.isArray(raw.acceptances) ? raw.acceptances : [],
      items: raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : {},
      rereads: Array.isArray(raw.rereads) ? raw.rereads : [],
    };
  } catch (e) {
    return { ...empty, error: `it cannot be read (${e.message})` };
  }
}

// Written one entry to a line, the items in key order: a settled item or one
// more re-read is a one-line diff in a pull request, and a thousand items
// cost no indentation.
export function saveWorklog(repoRoot, log) {
  const text = worklogText(log);
  const p = worklogPath(repoRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}
export function worklogText(log) {
  if (log?.error) throw new Error(`model/worklog.json was not read (${log.error}) - nothing is written over it`);
  const { error, about, acceptances = [], items = {}, rereads = [], ...rest } = log;
  const list = (name, entries, last) => {
    if (!entries.length) return [` ${JSON.stringify(name)}: ${Array.isArray(entries) ? '[]' : '{}'}${last ? '' : ','}`];
    return [` ${JSON.stringify(name)}: [`, ...entries.map((e, i) => `  ${JSON.stringify(e)}${i < entries.length - 1 ? ',' : ''}`), ` ]${last ? '' : ','}`];
  };
  const keys = Object.keys(items).sort();
  const lines = ['{',
    ` "about": ${JSON.stringify('bench update\'s ledger (src/drift.mjs): which builds were accepted, the work each acceptance left owed and what settled it, and the re-reads of changed formulas. Ids, hashes, dates and notes - no game data.')},`,
    ...Object.entries(rest).map(([k, v]) => ` ${JSON.stringify(k)}: ${JSON.stringify(v)},`),
    ...list('acceptances', acceptances, false),
    ...(keys.length ? [' "items": {', ...keys.map((k, i) => `  ${JSON.stringify(k)}: ${JSON.stringify(items[k])}${i < keys.length - 1 ? ',' : ''}`), ' },'] : [' "items": {},']),
    ...list('rereads', rereads, true),
    '}', ''];
  return lines.join('\n');
}

// THE THREE FILES AN ACCEPTANCE COMMITS, written as one. The fingerprint was
// written first, and a throw after it (worklog.json held by another program,
// a full disk) left a new fingerprint beside the old ledger and stamp: the
// next run read "No drift" and "OWED nothing", and the acceptance's whole
// work list was gone. Now each file is written whole beside itself first
// (<name>.<pid>.tmp), and only once all three are does each take its place -
// the ledger first, then the fingerprint, then the stamp - so that whatever
// stops it, the work list is never lost: before the ledger moves nothing has
// changed, and after it the next report still diffs against the old
// fingerprint and reads the new ledger back. And what took its place is put
// back: each file's bytes are read before anything moves, and a write that
// stops restores, the last first, every file it had replaced (and deletes one
// it created), so a failure leaves the three as they were - work recorded in
// the ledger since the last commit included, which `git checkout` would have
// thrown away. Throws with `written` (what is still this acceptance's),
// `kept` (what is not) and `restored`, and leaves no temporary file. Only a
// file that cannot be put back stays written - the restoring stops there, so
// what stays is still the ledger first - and for each the error says how to
// put it back: what one that was there held is saved beside it
// (<name>.<pid>.bak) to copy over it, one this acceptance created is to be
// deleted, and where no copy can be saved it says that `git checkout` puts
// back only the last committed version, and what that loses. Every later
// report then says the acceptance did not complete (incompleteAcceptance).
// `io` is node:fs's functions (a test replaces one to make a restore fail).
const ACCEPT_IO = { readFileSync, writeFileSync, renameSync, rmSync };
export function writeAcceptance(repoRoot, { fp, log, io = ACCEPT_IO }) {
  const files = [
    [worklogPath(repoRoot), worklogText(log)],
    [fingerprintPath(repoRoot), JSON.stringify(fp, null, 1)],
    [acceptedStampPath(repoRoot), JSON.stringify(stampOf(fp, log), null, 1) + '\n'],
  ];
  const rel = (p) => `model/${basename(p)}`;
  const tmp = (p) => `${p}.${process.pid}.tmp`;
  const done = [], restored = [];
  let before = new Map();
  const fail = (e, what) => {
    for (const [p] of files) { try { io.rmSync(tmp(p), { force: true }); } catch { /* best effort */ } }
    // Put back what took its place, the last first.
    let stuck = null;
    while (done.length) {
      const p = done.at(-1), was = before.get(p);
      try {
        if (was == null) io.rmSync(p, { force: true });
        else { io.writeFileSync(tmp(p), was); io.renameSync(tmp(p), p); }
      } catch (e2) {
        try { io.rmSync(tmp(p), { force: true }); } catch { /* best effort */ }
        stuck = { p, e: e2 };
        break;
      }
      done.pop();
      restored.unshift(rel(p));
    }
    const written = done.map(rel);
    const kept = files.map(([p]) => rel(p)).filter((p) => !written.includes(p));
    const was = (n) => (n === 1 ? 'was' : 'were');
    let text;
    if (!written.length) {
      text = restored.length
        ? `nothing is changed: ${restored.join(' and ')} had taken ${restored.length === 1 ? 'its place and was' : 'their places and were'} put back as ${restored.length === 1 ? 'it was' : 'they were'}; run --accept again once the cause is gone`
        : 'nothing was written';
    } else {
      const state = written.length === 1
        ? 'the ledger holds this acceptance\'s work, and the next report still diffs against the fingerprint before it'
        : 'the ledger and the fingerprint are this acceptance\'s, and the stamp still names the build before it';
      const back = done.map((p) => {
        const r = rel(p), old = before.get(p);
        if (old == null) return `delete ${r} (this acceptance created it, and git holds no version of it)`;
        const bak = `${p}.${process.pid}.bak`;
        try { io.writeFileSync(bak, old); } catch {
          return `git checkout -- ${r} puts back only its last committed version: what was recorded in it since that commit (git status model/) is lost`;
        }
        return `copy ${rel(bak)} over ${r} (what it held before this acceptance), then delete the copy`;
      });
      text = `${written.join(' and ')} ${was(written.length)} written, ${kept.join(' and ')} ${was(kept.length)} not`
        + `${restored.length ? ` (${restored.join(' and ')} put back)` : ''}, and ${rel(stuck.p)} could not be put back (${stuck.e.message}): ${state}; `
        + `run --accept again once the cause is gone, or put back what was written: ${back.join('; ')}`;
    }
    const err = new Error(`${what} (${e.message}) - ${text}`);
    err.written = written;
    err.kept = kept;
    err.restored = restored;
    throw err;
  };
  try {
    mkdirSync(join(repoRoot, 'model'), { recursive: true });
    // What each file holds now (null: none is there), to put back.
    before = new Map(files.map(([p]) => [p, existsSync(p) && statSync(p).isFile() ? io.readFileSync(p) : null]));
    for (const [p, text] of files) io.writeFileSync(tmp(p), text);
  } catch (e) { fail(e, 'the acceptance could not be written'); }
  for (const [p] of files) {
    try { io.renameSync(tmp(p), p); } catch (e) { fail(e, `${rel(p)} could not take its place`); }
    done.push(p);
  }
  return done.map(rel);
}

// AN ACCEPTANCE THAT DID NOT COMPLETE: writeAcceptance stopped after the
// ledger took its place and could not put it back, or was stopped between its
// renames. The ledger's last acceptance is then later than the
// fingerprint's (the ledger alone was written), or it is the fingerprint's and
// the stamp names an earlier one (the stamp was not). Either way the ledger's
// items are that acceptance's while the model, or every command's header, is
// still the one before it - and the report says so, until --accept runs again.
// That run leaves off `acceptances` one whose fingerprint never took its
// place (recordAcceptance `inForce`); one whose stamp alone did not stays
// there - its fingerprint is the one in force, and its items are what it
// raised. `fp` is the committed fingerprint, `stamp` the committed stamp.
// { at, text } or null.
export function incompleteAcceptance(log, fp, stamp = null) {
  const last = (log?.acceptances ?? []).at(-1);
  if (!last?.at || !fp?.at) return null;
  const what = `the acceptance of ${last.at}${last.steamBuild ? ` (build ${last.steamBuild})` : ''} did not complete`;
  if (last.at > fp.at) {
    return { at: last.at, text: `${what}: model/worklog.json is its, and model/fingerprint.json is still the one accepted ${fp.at}, which this report diffs against - the items are what that acceptance left owed; run --accept again, which writes the three files as one` };
  }
  if (last.at === fp.at && stamp?.at && stamp.at !== fp.at) {
    return { at: last.at, text: `${what}: model/worklog.json and model/fingerprint.json are its, and model/accepted-build.json still names the acceptance of ${stamp.at}, which every command's header reads; run --accept again, which writes the three files as one` };
  }
  return null;
}

// The cited functions whose body is not the one the fingerprint recorded, one
// entry per function (a function cited at several places is one formula to
// re-read): its shape then and now, its op counts, every citation of it as
// written, where they sit, and whether a user is told one of them. A stub is
// not here - its body is gone, and that is the stub's own record.
export function changedBodies(report, code, known = null) {
  const byQualified = new Map();
  for (const rec of Object.values(known ?? {})) {
    if (rec && typeof rec === 'object' && rec.qualified && rec.shape && !byQualified.has(rec.qualified)) byQualified.set(rec.qualified, rec);
  }
  const out = new Map();
  for (const c of report ?? []) {
    if (c.body !== 'CHANGED' || c.state === 'STUB' || !c.qualified) continue;
    const findex = c.now ?? c.cached;
    const now = code ? bodyShape(code, findex) : null;
    const was = byQualified.get(c.qualified) ?? null;
    let e = out.get(c.qualified);
    if (!e) {
      e = { qualified: c.qualified, findex, shapeWas: was?.shape ?? null, shapeNow: now?.shape ?? null, opsWas: c.opsWas ?? was?.ops ?? null, opsNow: c.ops ?? now?.ops ?? null, keys: [], at: [], printed: false };
      out.set(c.qualified, e);
    }
    e.keys.push(`${c.name}@${c.cached}`);
    for (const a of c.at ?? []) if (!e.at.includes(a)) e.at.push(a);
    e.printed ||= !!c.printed;
  }
  return [...out.values()].sort((a, b) => (b.printed - a.printed) || a.qualified.localeCompare(b.qualified));
}

// The re-read on the record for a changed body, if any: same function, and
// recorded for the shape it has NOW - one recorded for a shape it has since
// moved on from is about another body.
export function rereadOf(rereads, body) {
  return (rereads ?? []).find((r) => r.qualified === body.qualified && r.shapeNow === body.shapeNow && body.shapeNow != null) ?? null;
}

// The functions a request names: a qualified name, a citation as written
// (name@findex), or a bare name that only one changed function ends with. A
// bare name several end with is `ambiguous` (and missing): { name,
// candidates }.
export function findChangedBodies(bodies, names) {
  const found = [], missing = [], ambiguous = [];
  for (const n of names) {
    const want = String(n).trim();
    const tail = bodies.filter((b) => b.qualified.replace(/\$/g, '').endsWith(`.${want.replace(/\$/g, '')}`));
    const hit = bodies.find((b) => b.qualified === want || b.keys.includes(want)) ?? (tail.length === 1 ? tail[0] : null);
    if (hit) { if (!found.includes(hit)) found.push(hit); continue; }
    missing.push(want);
    if (tail.length > 1) ambiguous.push({ name: want, candidates: tail.map((b) => b.qualified) });
  }
  return { found, missing, ambiguous };
}

// Why a name given to --reread records nothing, judged by what the citation
// report says of every cited function it can mean: several changed ones (say
// which), a body the fingerprint recorded and that is the same (nothing
// changed), one it never recorded (nothing to compare it with - it is not a
// CHANGED body, which is all --reread records), a stub (no body to read),
// several cited functions (say which, and what each is), or none at all.
export function rereadRefusal(name, { bodies = [], report = [] } = {}) {
  const want = String(name).trim();
  const bare = (s) => String(s ?? '').replace(/\$/g, '');
  const amb = findChangedBodies(bodies, [want]).ambiguous[0];
  if (amb) return `${want}: ${amb.candidates.length} changed functions end with that name (${amb.candidates.join(', ')}) - give the qualified name of the one that was re-read`;
  const hits = (report ?? []).filter((c) => c.qualified === want || `${c.name}@${c.cached}` === want
    || (c.qualified && (bare(c.qualified) === bare(want) || bare(c.qualified).endsWith(`.${bare(want)}`))));
  const byFn = new Map();
  for (const c of hits) if (c.qualified && !byFn.has(c.qualified)) byFn.set(c.qualified, c);
  if (!byFn.size) return `${want}: no changed function is cited under that name`;
  const what = (c) => (c.state === 'STUB' || c.body === 'STRIPPED' ? 'a server-only stub, with no body to re-read'
    : c.body === 'SAME' ? 'its body is the one the fingerprint recorded - nothing changed to re-read'
      : c.body === 'UNHASHED' ? 'its body was never recorded (the fingerprint holds no shape of it), so there is nothing to compare it with - it is not a CHANGED body, which is all --reread records'
        : c.state === 'MISSING' ? 'no function of that name is on this build'
          : `its body reads ${c.body ?? 'nothing'} - not CHANGED`);
  if (byFn.size > 1) return `${want}: ${byFn.size} cited functions end with that name - ${[...byFn.values()].map((c) => `${c.qualified} (${what(c)})`).join('; ')}`;
  return `${want}: ${what([...byFn.values()][0])}`;
}

// Record a re-read in the ledger (in memory; the caller saves). One per
// function and shape: a second for the same shape replaces the first.
export function recordReread(log, body, { note, at = new Date().toISOString(), build = null } = {}) {
  if (!note || !String(note).trim()) throw new Error('a re-read is recorded with a note: what was read, and the verdict');
  if (!body?.shapeNow) throw new Error(`${body?.qualified ?? 'the function'}: its body could not be hashed, so a re-read cannot be tied to it`);
  const entry = {
    qualified: body.qualified, shapeWas: body.shapeWas, shapeNow: body.shapeNow, opsWas: body.opsWas, opsNow: body.opsNow,
    at, note: String(note).trim(), build, cited: body.at.slice(0, 6),
  };
  log.rereads = (log.rereads ?? []).filter((r) => !(r.qualified === entry.qualified && r.shapeNow === entry.shapeNow));
  log.rereads.push(entry);
  return entry;
}

// THE RE-READS FOR REVIEW (owner default 1: every recorded re-read is listed
// for the owner to review). A re-read stays listed - before its acceptance,
// and with the date of the acceptance that stood on it after - until it is
// marked reviewed (reviewRereads); one note recorded for several functions at
// once is said as such, with every function it covered. Lines of text, the
// report's; `bodies` (changedBodies) says which re-read is for a body its
// function no longer has.
export function rereadListing(log, bodies = []) {
  const listed = (log?.rereads ?? []).filter((r) => !r.reviewed);
  const groups = new Map();
  for (const r of listed) {
    const k = JSON.stringify([r.accepted ?? null, r.note, String(r.at).slice(0, 10)]);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const lines = [];
  const again = (r) => { const b = bodies.find((x) => x.qualified === r.qualified); return !!b && b.shapeNow !== r.shapeNow; };
  for (const rs of groups.values()) {
    const r0 = rs[0];
    const when = `${String(r0.at).slice(0, 10)}${r0.accepted ? `, accepted ${String(r0.accepted).slice(0, 10)}` : ''}`;
    if (rs.length === 1) {
      lines.push(`  RE-READ  ${r0.qualified} ${when}${again(r0) ? ' (for a body it no longer has - the function changed again)' : ''}: ${r0.note}`);
      continue;
    }
    lines.push(`  RE-READ  ${when}: one note for ${rs.length} functions - ${r0.note}`);
    const names = rs.map((r) => `${r.qualified}${again(r) ? ' (changed again since)' : ''}`);
    for (let i = 0; i < names.length; i += 6) lines.push(`           ${names.slice(i, i + 6).join(', ')}`);
  }
  const reviewed = (log?.rereads ?? []).length - listed.length;
  if (reviewed) lines.push(`  RE-READ  ${reviewed} more reviewed (all in model/worklog.json)`);
  if (listed.length) lines.push('  RE-READ  listed until reviewed: bench update --reviewed <function|all> --note "<who reviewed them, and the verdict>"');
  return lines;
}

// Mark recorded re-reads reviewed (in memory; the caller saves): the ones
// named - a qualified name, or a bare name only one listed re-read ends with -
// or `all` of those still listed. Returns { marked, missing }.
export function reviewRereads(log, names, { note, at = new Date().toISOString() } = {}) {
  if (!note || !String(note).trim()) throw new Error('a review is recorded with a note: who reviewed them, and the verdict');
  const listed = (log?.rereads ?? []).filter((r) => !r.reviewed);
  const marked = new Set(), missing = [];
  for (const n of names) {
    const want = String(n).trim();
    if (want === 'all') { for (const r of listed) marked.add(r); continue; }
    const hit = listed.filter((r) => r.qualified === want);
    const tail = hit.length ? hit : listed.filter((r) => r.qualified.replace(/\$/g, '').endsWith(`.${want.replace(/\$/g, '')}`));
    if (!tail.length || new Set(tail.map((r) => r.qualified)).size > 1) missing.push(want); else for (const r of tail) marked.add(r);
  }
  if (missing.length) return { marked: [], missing };
  for (const r of marked) r.reviewed = { at, note: String(note).trim() };
  return { marked: [...marked], missing };
}

// The build a ledger entry was made on, as every entry states it.
export function buildOf(meta, identity = null) {
  return {
    cdbSha: meta?.cdbSha ?? null, bootSha: meta?.bootSha ?? null,
    steamBuild: identity?.build ?? null, branch: identity?.branch ?? null,
  };
}

// --- the work ledger, continued: what an acceptance leaves owed ---------------
//
//   items     The work list vanished at the first --accept: the next report
//             diffed against the new fingerprint, and the in-game and SHEET
//             items of the patch never came back (the 160 and 170 left open
//             on 2026-10-17 survived as prose only). Now --accept writes every
//             item that needs something - an in-game log, a SHEET check, a
//             model re-read - into the ledger, and every cited rule the client
//             carries no body for (a server-only stub, or a function that
//             calls one: `server-only`), which nothing offline can check and
//             each build owes an in-game measurement of. Every later `bench
//             update` reads them back and prints them, "No drift" or not.
//
//             An item is keyed `kind:id` and carries its PREMISE: the
//             fingerprint entries it was raised on - a row's core hash, a
//             script's, a schema column, a level-file gate, a cited
//             function's shape, and for a server-only rule the boot it is
//             owed on - each with the hash it had, by an exact table of
//             kinds (PREMISE; a kind it does not hold is recorded with
//             `premise: unknown`, and every report names it). Never the build's cdbSha:
//             every hotfix moves that, and would reopen everything at once. A
//             premise that moved means the row changed again since: the next
//             --accept carries the item onto the rows as they are then,
//             merged into whatever that drift raised there with the stronger
//             need kept (recordAcceptance) - an obligation nobody has met is
//             never dropped for a later, lesser change to the same rows.
//             Every acceptance raises each server-only rule again; one settled
//             on this same build (the same cdb, boot, Steam build and branch)
//             whose premise holds stays settled. A new build opens it again,
//             even on the same boot, as does the same build from another
//             branch (a preview gone live) or a moved shape or boot.
//
//             SETTLED by `bench update --settle <kind:id> --note "..."`: a
//             model item on the note (what was read, the verdict, where - a
//             commit or a test group); an in-game or SHEET item only with
//             --evidence <file>, a `bench verify --json` output whose capture
//             says it was recorded on this build and that JUDGES the item
//             (judgeEvidence): its own line held to the bar, a SHEET inside
//             its tolerance (and an item's own worn piece). A server-only
//             rule settles only on a reference session's record of this
//             build: the same capture era, `exercises` (the qualified names
//             of the rules the session went through) naming it, and its
//             window held to the bar (`accuracy`). No command writes that
//             record yet - the command that runs a reference session is to,
//             never a hand - so a verify --json output alone settles none,
//             and until it exists every acceptance leaves the build's
//             server-only rules owed. Evidence that names the item but
//             judges it within no bar is recorded as PROVISIONAL - on the
//             record, and still owed. The file is not kept: its size,
//             sha256, what it said of the build and the figures it judged
//             the item on are (its name is the settler's to keep - a name can
//             carry a character's).

const ITEM_KEY = (w) => `${w.kind}:${w.id}`;

// What a premise path holds on a fingerprint, as one hash: a string as it
// is, anything else hashed, nothing as null. Two paths are not plain keys:
// ['citation', qualified] is the cited function by its qualified name (its
// shape and whether it is a stub - not its findex, which every patch moves),
// and ['build', 'bootSha'] is the boot itself.
export function premiseAt(path, fp) {
  if (!fp || !Array.isArray(path) || !path.length) return null;
  if (path[0] === 'citation') {
    const rec = Object.values(fp.citations ?? {}).find((r) => r && typeof r === 'object' && r.qualified === path[1]);
    return rec ? h(JSON.stringify({ shape: rec.shape ?? null, stub: rec.stub?.thrown ?? null })) : null;
  }
  if (path[0] === 'build') return fp[path[1]] ?? null;
  let v = fp;
  for (const k of path) {
    if (v == null || typeof v !== 'object' || !Object.hasOwn(v, k)) return null;
    v = v[k];
  }
  return v == null ? null : typeof v === 'string' ? v : h(JSON.stringify(v));
}

// What a fingerprint of this data would hold at a premise path that is the
// data's alone - a row ['sheets' | 'core' | 'numeric', sheet, id], or a
// skill's script ['scripts', id] - read off that one row by buildFingerprint's
// own recipe (sheetHashes, the scripts loop), without hashing the whole data:
// what `bench sessions` holds a protocol's premise to (src/sessions.mjs).
// Null for a row the data does not hold, as premiseAt reads it; undefined for
// a path this cannot read off the data (a citation, the boot, the level
// files, the schema): only a whole fingerprint judges those (premiseAt).
export function premiseHashOf(cdb, path) {
  if (!Array.isArray(path) || !path.length) return undefined;
  const [table, sheet, id] = path;
  if (table === 'scripts') {
    let text = null;
    try { for (const s of cdb.lines('skill')) if (s?.script && s.id === sheet) text = String(s.script); } catch { return null; }
    return text == null ? null : h(text);
  }
  if (!['sheets', 'core', 'numeric'].includes(table) || !SHEETS.includes(sheet) || path.length !== 3) return undefined;
  if (table === 'numeric' && !SHEET_CHECKED.includes(sheet)) return null;
  let row = null;
  try {
    // The last row of that id, as sheetHashes keeps it.
    for (const r of cdb.lines(sheet)) if ((r?.id ?? (sheet === 'craft' ? r?.item : null)) === id) row = r;
  } catch { return null; }
  if (!row || typeof id !== 'string' || id === '') return null;
  if (table === 'sheets') return hashOf(row);
  if (table === 'core') return hashOf(coreOf(cdb, sheet, row));
  return hashOf(stripCosmetic(decodeRow(cdb, sheet, row, { dropEnums: true })));
}

// THE PREMISE TABLE: every kind the work list raises (workList, and
// serverOnlyItems), by its exact name, to the fingerprint entries an item of
// it stands on. Exact names, never a prefix: a kind another router adds that
// shares a prefix with one of these, and not its id format, would read a path
// that means nothing - its hash null forever, never stale.
const rowAt = (sheet, id, fp) => [fp?.core?.[sheet] ? 'core' : 'sheets', sheet, id];
const PREMISE = {
  'script-changed': (id, fp) => [['scripts', id], rowAt('skill', id, fp)],
  'script-added': (id, fp) => [['scripts', id], rowAt('skill', id, fp)],
  'script-removed': (id, fp) => [['scripts', id], rowAt('skill', id, fp)],
  'sheet-newly-tracked': (id) => [['sheets', id]],
  'untracked-sheet-changed': (id) => [['others', id]],
  'schema-sheet-added': (id) => [['schema', 'sheets', id]],
  'schema-sheet-removed': (id) => [['schema', 'sheets', id]],
  'prefab-status-enum-changed': (id) => [['prefabs', 'statusEnum', id]],
  'prefabs-unread': () => [['prefabs', 'read']],
  'server-only': (id) => [['citation', id], ['build', 'bootSha']],
};
// A column of a sheet, `<sheet>.<column>` (the sheet's own path holds no dot).
for (const k of ['schema-column-added', 'schema-column-removed', 'schema-enum-changed', 'schema-type-changed']) {
  PREMISE[k] = (id) => { const i = id.lastIndexOf('.'); return [['schema', 'sheets', id.slice(0, i), id.slice(i + 1)]]; };
}
for (const k of ['added', 'removed', 'changed']) PREMISE[`schema-customtype-${k}`] = (id) => [['schema', 'customTypes', id]];
for (const k of ['added', 'removed', 'moved']) PREMISE[`talent-${k}`] = (id) => { const i = id.indexOf(':'); return [['talents', id.slice(0, i), id.slice(i + 1)]]; };
for (const [kind, section] of [['prefab-gate-moved', 'gates'], ['prefab-gate-added', 'gates'], ['prefab-gate-removed', 'gates'],
  ['prefab-shop-changed', 'shops'], ['prefab-shop-added', 'shops'], ['prefab-shop-removed', 'shops'],
  ['prefab-level-changed', 'levels'], ['prefab-level-added', 'levels'], ['prefab-level-removed', 'levels']]) {
  PREMISE[kind] = (id) => [['prefabs', section, id]];
}
for (const k of ['added', 'removed', 'changed']) PREMISE[`code-class-${k}`] = (id) => [['code', 'classes', id]];
// A row of a sheet the bench reads (SHEETS), and a skill's script with it.
for (const sheet of SHEETS) {
  for (const k of ['added', 'removed', 'changed']) {
    PREMISE[`${sheet}-${k}`] ??= (id, fp) => [rowAt(sheet, id, fp), ...(sheet === 'skill' ? [['scripts', id]] : [])];
  }
}
export const PREMISE_KINDS = Object.freeze(Object.keys(PREMISE).sort());

// Is the path's parent on the fingerprint - the table a row, a column or a
// gate sits in? A path into a table the fingerprint does not hold is no
// premise: its hash would read null on every build.
const parentOn = (path, fp) => {
  if (path[0] === 'citation') return !!fp?.citations && typeof fp.citations === 'object';
  if (path[0] === 'build') return !!fp;
  let v = fp;
  for (const k of path.slice(0, -1)) {
    if (v == null || typeof v !== 'object' || !Object.hasOwn(v, k)) return false;
    v = v[k];
  }
  return v != null && typeof v === 'object';
};

// The fingerprint entries a work item stands on (`premise`, each path with
// its hash), read off the table above - or the item's own (`premise`, a list
// of paths: a router that knows better says so). A kind the table does not
// hold, and a path whose table the fingerprint does not hold, is
// `premise: unknown` (`unknown`: why): nothing can mark such an item stale,
// so it is recorded as such (ledgerEntry `premiseUnknown`), and every report
// and acceptance names its kind (premiseUnknownLine) - it stays owed until
// settled.
export function premiseRead(item, fp) {
  const { kind = '', id = '' } = item ?? {};
  const own = Array.isArray(item?.premise) ? item.premise.filter((p) => Array.isArray(p) && p.length) : [];
  const make = PREMISE[kind];
  if (!own.length && !make) {
    return { premise: [], unknown: `no premise is known for the kind ${kind || '(none)'} - this version's table does not hold it, and the item names none of its own` };
  }
  const paths = [];
  for (const p of own.length ? own : make(String(id), fp)) if (!paths.some((q) => JSON.stringify(q) === JSON.stringify(p))) paths.push(p);
  const orphan = paths.find((p) => !parentOn(p, fp));
  if (orphan) {
    return { premise: [], unknown: `${kind}:${id} stands on ${orphan.join('.')}, and the fingerprint it was raised on holds no ${orphan.slice(0, -1).join('.') || 'such table'}` };
  }
  return { premise: paths.map((path) => ({ at: path, hash: premiseAt(path, fp) })), unknown: null };
}
export function premiseOf(item, fp) {
  return premiseRead(item, fp).premise;
}

// The open items recorded with `premise: unknown`, counted by kind - the
// sentence a report and an acceptance print of them, or null when none is.
export function premiseUnknownLine(items) {
  // A ledger entry, or owedItems' reading of one (its `state`).
  const open = (items ?? []).filter((e) => e?.premiseUnknown && (e.state ? e.state !== 'settled' && e.state !== 'voided' : !e.settled && !e.voided));
  if (!open.length) return null;
  const kinds = new Map();
  for (const e of open) kinds.set(e.kind, (kinds.get(e.kind) ?? 0) + 1);
  return `${open.length} with premise: unknown (${[...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}) - this version has no premise for their kind or their table, so nothing marks them stale when what they were raised on moves: each stays owed until settled`;
}

// The premise paths a fingerprint cannot judge: a cited function's
// (`citation`) and a class's (`code`) when it holds no record of the bytecode
// - buildFingerprint records neither when the reader cannot parse hlboot.dat
// (a new HLB version: the case this pipeline is built to survive). Such a
// path is UNCHECKED, never moved - nothing is known to have moved - and an
// item standing on one is neither settled nor voided until the bytecode is
// read. The boot's own hash (build.bootSha) is the file's sha256, and is
// judged whatever the reader makes of the file.
export function premiseUnchecked(entry, fp) {
  if (!fp) return [];
  return (entry?.premise ?? []).filter((p) => (p.at?.[0] === 'citation' && !fp.citations) || (p.at?.[0] === 'code' && !fp.code)).map((p) => p.at);
}

// The premise paths whose hash is not the one recorded, on a fingerprint -
// of those it can judge (premiseUnchecked).
export function premiseMoved(entry, fp) {
  const unchecked = new Set(premiseUnchecked(entry, fp).map((p) => JSON.stringify(p)));
  return (entry?.premise ?? []).filter((p) => !unchecked.has(JSON.stringify(p.at)) && premiseAt(p.at, fp) !== p.hash).map((p) => p.at);
}
// What OWED says of the items still owed that stand on a bytecode this
// install cannot read (owedItems' `unchecked`), or null when none does. Only
// of one whose every other premise holds is it said that what it was raised
// on is unchecked, not moved; one that stands as well on something that did
// move (a server-only rule's boot, a row) is moved - counted with the moved -
// and only its bytecode premises are unchecked. Neither is settled or voided
// until the reader parses the build.
export function premiseUncheckedLine(items, codeError = null) {
  const on = (items ?? []).filter((x) => x?.unchecked?.length && (x.state === 'open' || x.state === 'moved'));
  if (!on.length) return null;
  const kinds = (xs) => {
    const m = new Map();
    for (const x of xs) m.set(x.kind, (m.get(x.kind) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
  };
  const still = on.filter((x) => x.state !== 'moved'), moved = on.filter((x) => x.state === 'moved');
  const paths = [...new Set(moved.flatMap((x) => (x.moved ?? []).map((p) => p.join('.'))))];
  const parts = [
    still.length ? `${moved.length ? `for ${still.length}, ` : ''}what ${still.length === 1 ? 'it was' : 'they were'} raised on is unchecked, not moved (${kinds(still)})` : null,
    moved.length ? `${moved.length} ${moved.length === 1 ? 'stands' : 'stand'} on what has moved as well (${paths.slice(0, 4).join(', ')}${paths.length > 4 ? ', ...' : ''}) - counted with the moved, ${moved.length === 1 ? 'its' : 'their'} bytecode premises unchecked (${kinds(moved)})` : null,
  ].filter(Boolean);
  return `${on.length} of them stand on the bytecode, which cannot be read on this install${codeError ? ` (${codeError})` : ''}: ${parts.join('; ')} - none of them is settled or voided until the reader parses this build`;
}

// An item standing on what the fingerprint cannot judge is refused a record
// (after what it can judge: an item whose boot moved is refused for that).
const uncheckedRefusal = (key, entry, fp) => {
  const u = premiseUnchecked(entry, fp);
  return u.length ? `${key}: it stands on the bytecode (${u.map((p) => p.join('.')).join(', ')}), and this install's cannot be read - whether what it was raised on moved cannot be told, so nothing is recorded of it until the reader parses this build` : null;
};

// The cited rules nothing offline can check: a function the client ships as
// a server-only stub, and one that has its body and calls such a stub. One
// item per function.
export function serverOnlyItems(report) {
  const out = new Map();
  for (const c of report ?? []) {
    if (!c.qualified || out.has(c.qualified)) continue;
    if (c.state === 'STUB') {
      out.set(c.qualified, { kind: 'server-only', id: c.qualified, needs: 'in-game', via: 'stub',
        why: `the client ships ${c.qualified} as a server-only stub (it throws "${c.stub?.thrown ?? '?'}"), so the rule cited at ${(c.at ?? c.in ?? []).slice(0, 3).join(', ')} cannot be read on it - only a measurement in game on this build checks it` });
    } else if (c.leans?.length) {
      out.set(c.qualified, { kind: 'server-only', id: c.qualified, needs: 'in-game', via: 'calls',
        why: `${c.qualified} has its body and calls server-only stubs (${c.leans.slice(0, 3).join(', ')}${c.leans.length > 3 ? ', ...' : ''}), so what happens in them cannot be read on the client - only a measurement in game on this build checks it` });
    }
  }
  return [...out.values()];
}

// One ledger entry for a work item: what it is, what it needs, why (the
// routing's own sentence, without the values a row changed between - those
// are the game's data), where in the row it moved (the paths, no values), its
// premise on the fingerprint being accepted, and when and on what it was
// raised.
// The routing's sentence without the values the row moved between, which lead
// it as "<path> <from> -> <to> - ".
const ledgerWhy = (item) => {
  let why = String(item?.why ?? '');
  if (Array.isArray(item?.paths) && item.paths.length) {
    const lead = `${describePaths(item.paths)} - `;
    if (why.startsWith(lead)) why = why.slice(lead.length);
  }
  return why;
};

export function ledgerEntry(item, fp, { at, first = null } = {}) {
  const why = ledgerWhy(item);
  const read = premiseRead(item, fp);
  return {
    kind: item.kind, id: item.id, needs: item.needs, why,
    ...(item.host ? { host: item.host } : {}),
    ...(item.via ? { via: item.via } : {}),
    ...(Array.isArray(item.paths) ? { paths: item.paths.filter((p) => p.path != null).map((p) => p.path) } : {}),
    premise: read.premise,
    // Nothing can mark it stale: why (premiseRead).
    ...(read.unknown ? { premiseUnknown: read.unknown } : {}),
    // The acceptance that raised it - `acceptances` says on which build.
    raised: at, ...(first && first !== at ? { first } : {}),
  };
}

// What an acceptance does to the ledger, given the work list it is accepted
// with, the citation report and the fingerprint being written.
//
// The next drift is computed from the LAST accepted build to this one, so it
// routes only that delta: a row the preview changed and the live build
// changed again for a lesser reason is raised now as the lesser item - and
// the obligation the first change left (a measurement nobody has made yet) is
// still owed. So an open item is never lost to a later, weaker one:
//
//   fresh     every item this drift raised that needs something, and every
//             server-only rule the build cites, is recorded on this build.
//             Every acceptance raises a server-only rule again; one settled
//             on this very build (the same cdb, boot, Steam build and branch:
//             sameBuild) whose premise holds stays settled - a re-accept for
//             a citations or prefabs gap after model fixes undoes no
//             measurement. A new build opens it again even on the same boot,
//             and so does the same build from another branch (a preview gone
//             live), a moved shape or a moved boot.
//   merged    an OPEN earlier item under the same key, or whose moved rows a
//             fresh item stands on, is merged into that fresh item: the
//             strongest need of them all (in-game, then SHEET, then model),
//             the earliest `first`, the older items' reasons in `owed` (key,
//             need, why, paths, when raised) and their keys in `was` - on
//             the fresh item's premise, so it can be settled on this build.
//             A same-key item that adds nothing but its date is simply
//             raised again.
//   carried   an earlier item whose premise holds is kept as it is. One whose
//             rows moved and that no fresh item stands on - the drift calls
//             its rows a note, or raised nothing there - is carried onto its
//             rows as they are now (`carried`: since when, and the note):
//             its need, why and `first` stay, and it can be settled on this
//             build. A note never clears an open item.
//   dropped   only: a settled item whose rows moved (the settlement was of
//             another state of them), an item whose rows are gone from the
//             data, a server-only rule this build no longer raises (no longer
//             a stub, or no longer cited) - and an open item whose rows a
//             note marks `moot` (the router's word that they are out of scope
//             by what they are), or that this drift raises as one the
//             acceptance itself settles (`acceptCloses`, never recorded).
//             Each is said.
//
// Returns what happened, for the command to say.
const NEEDS_RANK = { 'in-game': 3, sheet: 2, model: 1 };
const strongerNeed = (a, b) => ((NEEDS_RANK[b] ?? 0) > (NEEDS_RANK[a] ?? 0) ? b : a);
// Two ledger builds (buildOf) that are the very same build: data, boot, Steam
// build and branch.
const sameBuild = (a, b) => !!a && !!b && ['cdbSha', 'bootSha', 'steamBuild', 'branch'].every((k) => (a[k] ?? null) === (b[k] ?? null));

// THE BRANCH EVIDENCE WAS MADE ON. A capture is the game of the branch the
// client ran: the client hands the server another branch for a test branch
// ($Main.getServerBranch: public-test-branch plays the server's `beta`, which
// opens Beta-status content and changes loot), and its server-only rules are
// that server's. So evidence settles an item for a LIVE acceptance only when
// it was made on the public branch: the branch game.log names for its launch
// (on the public branch the client logs "null", which readClientLog reads as
// `public`). game.log speaks for its own launch only (placeInLaunch):
// evidence whose window lies outside that launch - before it began, or in a
// boot that began after its last line - is of another one, and evidence that
// cannot be placed in it (no game.log, no branch line, stamps that do not read
// as seconds, a window after its last line no boot row places) is of a launch
// nothing describes - its
// branch is unknown, recorded with the client's line as `said` where it gave
// one and why as `unplaced`, never taken for the installed branch either. The
// installed branch (`build.branch`) answers only for a settlement recorded
// with no client at all: a model item's, which no branch decides.
export const settledBranch = (s) => (s?.client?.unplaced ? null : s?.client?.branch ?? s?.build?.branch ?? null);
// Settled on evidence (a model item settles on its note, and has none).
const onEvidence = (e) => e?.kind === 'server-only' || (e?.needs ?? 'model') !== 'model';
const offBranchWhy = (s) => {
  const b = settledBranch(s);
  if (s?.client?.unplaced) {
    return `evidence game.log cannot place on a branch: ${s.client.unplaced} - ${s.client.said ? `game.log says ${s.client.said} of the launch it describes, and ` : ''}nothing says which branch the client ran when this was recorded, so it is not evidence for a live acceptance`;
  }
  if (!b) return 'evidence whose branch was not recorded (no game.log said, and the install\'s branch was not read) - not known to be the public branch\'s, so not evidence for a live acceptance';
  return `evidence made on the ${b} branch${s.client?.realm ? ` (realm ${s.client.realm})` : ''}, not on the public one - what the client plays there is that branch's server`
    + ' (public-test-branch is the server\'s beta branch, $Main.getServerBranch), so it is not evidence for a live acceptance';
};

// Does a capture window lie in the launch game.log describes? `client` is
// readClientLog's (its `started`: when that launch began, at the latest; its
// `at`: when it wrote its last line), `era` the evidence's captureEra (its
// `from`: the window's first event, in ms; its `sessions`: the session row
// that opened the window's boot, first, as captureEra puts it).
//
// The start bounds it below: a window that opens before it was recorded on an
// earlier launch. `at` bounds it above only as far as it can - it is the
// launch's last line, not its end, since the client writes no line as it
// exits and can run on in silence - so a window that opens after it is
// placed by the boot it opened in: a boot that began after game.log's last
// write is a later launch, one that did not write this game.log (it ran from
// another folder, or wrote its log under another name); a boot that began at
// or before it is that very launch, its silent tail (a boot row may lead
// `started`: the loader attaches before the client's clock starts). With no
// boot row to say - none at all, or only a combat log's, which another tool
// dates by its first event - it cannot be told.
// { inside: true } when the window lies in that launch; false when it lies
// in another; null when it cannot be told. With `why` for anything but true.
const isoOf = (ms) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
export function placeInLaunch(client, era) {
  const from = era?.from == null || era.from === '' ? NaN : Number(era.from);
  if (!Number.isFinite(from)) return { inside: null, why: 'the evidence does not say when its window opens (its captureEra has no `from`), so it cannot be placed in the launch game.log describes' };
  const start = client?.started ? Date.parse(client.started) : NaN;
  if (!Number.isFinite(start)) {
    return { inside: null, why: client?.noStart ? `game.log cannot tell when the launch it describes began (${client.noStart}), so the evidence cannot be placed in it`
      : 'game.log carries no stamped line to tell when the launch it describes began, so the evidence cannot be placed in it' };
  }
  if (from < start) {
    return { inside: false, why: `its window opens ${isoOf(from)}, before the launch game.log describes began (${isoOf(start)} at the latest) - it was recorded on an earlier launch` };
  }
  const end = client?.at ? Date.parse(client.at) : NaN;
  if (!Number.isFinite(end)) return { inside: null, why: 'game.log does not say when it was last written, so the evidence cannot be placed in the launch it describes' };
  if (from <= end) return { inside: true, why: null };
  const opener = (era.sessions ?? []).filter((s) => s?.ts != null && Number(s.ts) <= from).pop() ?? null;
  const boot = opener && opener.build == null && Number.isFinite(Number(opener.ts)) ? Number(opener.ts) : null;
  if (boot != null && boot > end) {
    return { inside: false, why: `its window opens ${isoOf(from)} in a boot that began ${isoOf(boot)}, after game.log was last written (${isoOf(end)}) - it was recorded on a later launch, one that did not write this game.log` };
  }
  if (boot != null) return { inside: true, why: null };
  return { inside: null, why: `its window opens ${isoOf(from)}, after game.log was last written (${isoOf(end)}), and ${opener ? 'its only session row is a combat log\'s, dated by its first event' : 'no session row says when its boot began'}`
    + ' - whether it is that launch after its last line or a later launch that did not write this game.log cannot be told, so it cannot be placed in the launch game.log describes' };
}

// Merge earlier open items into a fresh entry (in place). Returns, per item,
// whether it brought anything beyond its date - a stronger need, a reason the
// fresh item does not state, another key. `skip`: acceptances off the record
// (recordAcceptance `inForce`), which date no item's first raising.
function mergeInto(target, targetKey, olds, skip = []) {
  const own = { needs: target.needs, why: target.why, paths: JSON.stringify(target.paths ?? []) };
  const same = (a, b) => a.key === b.key && a.needs === b.needs && a.why === b.why && JSON.stringify(a.paths ?? []) === JSON.stringify(b.paths ?? []);
  return olds.map(([k, e]) => {
    let brought = k !== targetKey;
    const was = target.needs;
    target.needs = strongerNeed(target.needs, e.needs);
    if (target.needs !== was) brought = true;
    const firstOld = e.first ?? (skip.includes(e.raised) ? null : e.raised);
    if (firstOld && firstOld < (target.first ?? target.raised)) target.first = firstOld;
    const owed = target.owed ?? [];
    for (const o of [...(e.owed ?? []), { key: k, needs: e.needs, why: e.why, paths: e.paths ?? [], raised: e.raised }]) {
      // The obligation the fresh item states itself is not owed twice.
      if (o.key === targetKey && o.needs === own.needs && o.why === own.why && JSON.stringify(o.paths ?? []) === own.paths) continue;
      if (owed.some((x) => same(x, o))) continue;
      owed.push(o);
      brought = true;
    }
    if (owed.length) target.owed = owed;
    const keys = [...(e.was ?? []), ...(k !== targetKey ? [k] : [])].filter((x) => x !== targetKey);
    if (keys.length) target.was = [...new Set([...(target.was ?? []), ...keys])];
    return brought;
  });
}

// `inForce`: the date of the acceptance the committed fingerprint records.
// One the ledger lists after it never completed (incompleteAcceptance): it is
// left off the record, and dates no item's `first`. One whose stamp alone did
// not take its place is that very acceptance - its fingerprint is in force -
// and stays on the record, with the items it raised.
export function recordAcceptance(log, { work = [], report = [], fp, at, build = null, inForce = null } = {}) {
  const old = log.items ?? {};
  const next = {};
  const incomplete = typeof inForce === 'string' ? (log.acceptances ?? []).filter((a) => a.at > inForce && a.at !== at).map((a) => a.at) : [];
  // Each acceptance once, with its build: the items name it by its date.
  log.acceptances = [...(log.acceptances ?? []).filter((a) => a.at !== at && !incomplete.includes(a.at)), { at, ...(build ?? {}), verdict: fp?.steam?.verdict ?? null }];
  // An item the acceptance itself settles (`acceptCloses`: the record the
  // accept writes is what it asks for - a schema the stored record could not
  // compare is compared from then on) is not owed after it: never recorded,
  // and one an earlier acceptance left open under its key is closed, said.
  const closes = new Set(work.filter((w) => w.acceptCloses && w.needs && w.needs !== 'none').map(ITEM_KEY));
  const fresh = [...work.filter((w) => w.needs && w.needs !== 'none' && !w.acceptCloses), ...serverOnlyItems(report)];
  // The notes: what the drift raised as needing nothing, by key and by the
  // rows each stands on.
  const notes = new Map(), notePaths = new Map();
  for (const w of work.filter((x) => x.needs === 'none')) {
    notes.set(ITEM_KEY(w), w);
    for (const p of premiseOf(w, fp)) if (!notePaths.has(JSON.stringify(p.at))) notePaths.set(JSON.stringify(p.at), w);
  }
  const sum = { raised: 0, replaced: 0, merged: 0, carried: 0, settledKept: 0, voidedKept: 0, repremised: 0, dropped: [], merges: [], notesKept: [], reopened: [], incomplete, closed: [...closes] };
  const isOpen = (e) => !e.settled && !e.voided;
  const freshKeys = new Set(), freshPaths = new Map(), into = new Map();
  for (const w of fresh) {
    const k = ITEM_KEY(w);
    const was = old[k];
    const holds = !!was && w.kind === 'server-only' && !premiseMoved(was, fp).length;
    const keep = holds && !!was.settled && sameBuild(was.settled.build, build);
    next[k] = keep
      ? { ...ledgerEntry(w, fp, { at: was.raised, first: was.first ?? null }), settled: was.settled }
      : ledgerEntry(w, fp, { at, first: was ? (was.first ?? (incomplete.includes(was.raised) ? null : was.raised)) : null });
    // A provisional record on this very build stays on the record with it.
    if (!keep && holds && was.provisional && sameBuild(was.provisional.build, build)) next[k].provisional = was.provisional;
    freshKeys.add(k);
    for (const p of next[k].premise) freshPaths.set(JSON.stringify(p.at), k);
    if (keep) sum.settledKept++;
    else if (!was) sum.raised++;
    else if (isOpen(was)) into.set(k, [[k, was]]);
    else sum.replaced++;
  }
  for (const [k, e] of Object.entries(old)) {
    if (freshKeys.has(k)) continue;
    if (closes.has(k) && isOpen(e)) { sum.dropped.push({ key: k, why: 'closed by this acceptance: the record it writes is what the item asked for (acceptCloses)' }); continue; }
    const moved = premiseMoved(e, fp);
    if (!moved.length) {
      next[k] = e;
      if (e.settled) sum.settledKept++; else if (e.voided) sum.voidedKept++; else sum.carried++;
      continue;
    }
    if (e.settled) { sum.dropped.push({ key: k, why: 'settled on a state of its rows they have since left' }); continue; }
    if (e.voided) { sum.dropped.push({ key: k, why: 'voided as needing nothing on a state of its rows they have since left - the drift raises what the new state needs' }); continue; }
    if (e.kind === 'server-only') { sum.dropped.push({ key: k, why: 'no longer raised: its function is no longer a stub, or no longer cited' }); continue; }
    if (moved.every((p) => premiseAt(p, fp) === null)) { sum.dropped.push({ key: k, why: 'what it was raised on is gone from the data' }); continue; }
    const by = moved.map((p) => freshPaths.get(JSON.stringify(p))).find(Boolean);
    if (by) { into.set(by, [...(into.get(by) ?? []), [k, e]]); continue; }
    const note = notes.get(k) ?? moved.map((p) => notePaths.get(JSON.stringify(p))).find(Boolean) ?? null;
    if (note?.moot) {
      sum.dropped.push({ key: k, why: `the drift now routes its rows as out of scope (${ITEM_KEY(note)}${typeof note.moot === 'string' ? `: ${note.moot}` : ''})` });
      continue;
    }
    // Carried onto its own rows as they are now: kept on the old hashes, it
    // could never be settled. (A provisional record was of the old rows.)
    const { stale, provisional, ...kept } = e;
    next[k] = {
      ...kept, premise: (e.premise ?? []).map((p) => ({ at: p.at, hash: premiseAt(p.at, fp) })),
      carried: { since: at, moved, note: note ? ITEM_KEY(note) : null, ...(note ? { why: ledgerWhy(note) } : {}) },
    };
    sum.carried++; sum.repremised++;
    if (note) sum.notesKept.push({ key: k, needs: e.needs, note: ITEM_KEY(note) });
  }
  for (const [k, olds] of into) {
    const own = next[k].needs;
    for (const b of mergeInto(next[k], k, olds, incomplete)) if (b) sum.merged++; else sum.replaced++;
    if (next[k].needs !== own) sum.merges.push({ key: k, kept: next[k].needs, from: olds.filter(([, e]) => e.needs === next[k].needs).map(([ok]) => ok), first: next[k].first ?? next[k].raised });
  }
  // A LIVE acceptance stands on no evidence made off the public branch
  // (settledBranch): such a settlement - whichever acceptance raised the item
  // - is reopened, and kept in `reopened` with why. Judged by the
  // settlement's own branch, so public-branch evidence for an item a preview
  // raised still stands.
  if (fp?.steam?.verdict === 'live') {
    for (const [k, e] of Object.entries(next)) {
      // (A provisional record off the branch goes the same way, quietly: it
      // settled nothing.)
      if (e.provisional && settledBranch(e.provisional) !== 'public') {
        const { provisional, ...rest } = e;
        next[k] = { ...rest, reopened: [...(e.reopened ?? []), { ...provisional, provisional: true, why: offBranchWhy(provisional), at }] };
        continue;
      }
      if (!e.settled || !onEvidence(e) || settledBranch(e.settled) === 'public') continue;
      const { settled, ...rest } = e;
      next[k] = { ...rest, reopened: [...(e.reopened ?? []), { ...settled, why: offBranchWhy(settled), at }] };
      sum.reopened.push({ key: k, branch: settledBranch(settled), realm: settled.client?.realm ?? null, ...(settled.client?.unplaced ? { unplaced: settled.client.unplaced } : {}) });
      sum.settledKept--; sum.carried++;
    }
  }
  log.items = next;
  return sum;
}

// The ledger's items against a fingerprint: each with its state - open,
// settled, or `moved` (its premise moved since it was recorded) - and the
// counts by need. What `bench update` prints and writes, and what a planner
// reads.
//
// On a fingerprint Steam calls live, a settlement made on evidence from
// another branch than the public one is read as OPEN (`offBranch`: its branch
// and realm) - the next live acceptance reopens it (recordAcceptance), and
// until then nothing may read it as done.
//
// A server-only rule is owed per build: recordAcceptance raises it again on
// any build but the very one it was settled on (sameBuild - the same cdb,
// boot, Steam build and branch). Its premise holds only its function's shape
// and the boot, so a data-only hotfix (a new data.cdb on the same boot) moves
// none of it - and the report would read it settled until the next --accept
// owed it again, counting short of what that acceptance owes. Judged against
// the build the fingerprint describes (its two hashes, and the Steam build
// and branch it recorded), a settlement made on another build is read as OPEN
// here (`settledElsewhere`: the build it was settled on).
const buildOfFingerprint = (fp) => ({ cdbSha: fp?.cdbSha ?? null, bootSha: fp?.bootSha ?? null, steamBuild: fp?.steam?.build ?? null, branch: fp?.steam?.branch ?? null });
export function owedItems(log, fp) {
  const live = fp?.steam?.verdict === 'live';
  const here = fp ? buildOfFingerprint(fp) : null;
  const items = Object.entries(log?.items ?? {}).map(([key, e]) => {
    const moved = fp ? premiseMoved(e, fp) : [];
    // What this fingerprint cannot judge (no bytecode read): unchecked, not moved.
    const unchecked = premiseUnchecked(e, fp);
    const off = live && e.settled && onEvidence(e) && settledBranch(e.settled) !== 'public'
      ? { branch: settledBranch(e.settled), realm: e.settled.client?.realm ?? null, ...(e.settled.client?.unplaced ? { unplaced: e.settled.client.unplaced } : {}) } : null;
    const elsewhere = here && e.kind === 'server-only' && e.settled && !sameBuild(e.settled.build, here) ? (e.settled.build ?? {}) : null;
    const state = moved.length ? 'moved' : e.settled && !off && !elsewhere ? 'settled' : e.voided ? 'voided' : 'open';
    return { key, ...e, state, moved, ...(unchecked.length ? { unchecked } : {}), ...(off ? { offBranch: off } : {}), ...(elsewhere ? { settledElsewhere: elsewhere } : {}) };
  });
  // Settled, or voided as needing nothing (listed for review), is not owed.
  const open = items.filter((x) => x.state !== 'settled' && x.state !== 'voided');
  const by = (needs) => open.filter((x) => x.needs === needs && x.kind !== 'server-only').length;
  return {
    items,
    counts: {
      open: open.length, 'in-game': by('in-game'), sheet: by('sheet'), model: by('model'),
      server: open.filter((x) => x.kind === 'server-only').length,
      settled: items.filter((x) => x.state === 'settled').length, moved: items.filter((x) => x.state === 'moved').length,
      offBranch: items.filter((x) => x.offBranch).length,
      // Open, with evidence on the record that judges nothing within a bar.
      provisional: open.filter((x) => x.provisional).length,
      voided: items.filter((x) => x.state === 'voided').length,
    },
  };
}

// The counts the stamp carries (model/accepted-build.json), so that a copy with
// no ledger can still say the build was accepted with checks owed: open items
// by need, read on the ledger alone (a premise needs the install to judge) -
// and how many of them are provisional, where any are.
export function owedCounts(log) {
  const open = Object.values(log?.items ?? {}).filter((e) => !e.settled && !e.voided);
  if (!open.length) return null;
  const n = (f) => open.filter(f).length;
  const provisional = n((e) => e.provisional);
  return {
    'in-game': n((e) => e.needs === 'in-game' && e.kind !== 'server-only'), sheet: n((e) => e.needs === 'sheet'), model: n((e) => e.needs === 'model'), server: n((e) => e.kind === 'server-only'),
    ...(provisional ? { provisional } : {}),
  };
}

// WHAT EVIDENCE SAYS OF AN ITEM. A `bench verify --json` output settles an
// item only where it JUDGES that item - never because its id is somewhere in
// the file (another player's handle, a slot's rarity and a gap all carry
// ids). { verdict: 'settles' | 'provisional' | 'refused', why, judged }:
//
//   in-game   the item's own line in `rows` (its id, or the skill an
//             affinity's line is of), on both sides (BOTH), not a MISS, and
//             `met` against the bar (P5's rows[].bar). A MISSING or PHANTOM
//             line, a MISS, one off or unsettled against the bar refuses; a
//             mention in pools, state mixes, foreign hits, the target or the
//             gaps is not a line. A line with no `bar` (a verify that does not
//             hold lines to one) is PROVISIONAL.
//   SHEET     P5's `sheet`, non-null, with every attribute it compared inside
//             its tolerance; an item's re-bake also its own worn piece in
//             `pieces`, with bakeAgrees and iLevelAgrees true. No `sheet` key
//             refuses: a SHEET item settles on nothing else.
//   server-   only on evidence that names the rule among those it exercised
//   only      (`exercises`: a reference session's record of the qualified
//             names it covers - P7's) with its window `met` against the bar
//             (`accuracy`); without `accuracy`, PROVISIONAL. A fight's capture
//             names no rule: a Dummy window never reaches loot, luck or
//             Heroic scaling, and nothing says which rules it went through.
//
// `judged`: the figures it stands on - each line's hits, live and model
// means, verdict, delta and interval, the band; the SHEET's within / of; the
// piece's item levels.
export const PROVISIONAL = 'the evidence does not judge this item within a bar';
export function judgeEvidence(e, doc) {
  const id = String(e?.id ?? '');
  if (e?.kind === 'server-only') {
    if (!Array.isArray(doc?.exercises) || !doc.exercises.includes(id)) {
      return { verdict: 'refused', why: `it does not name ${id} among the rules it exercised - a fight's capture is no judgement of a server-only rule (a Dummy window never reaches loot, luck or Heroic scaling): the evidence has to list it (\`exercises\`, a reference session's record) and be judged within the bar` };
    }
    const acc = doc.accuracy;
    if (!acc?.verdict) return { verdict: 'provisional', why: PROVISIONAL, judged: { exercised: true } };
    if (acc.verdict !== 'met') return { verdict: 'refused', why: `the window that exercised it is ${acc.verdict} against the bar${acc.why?.length ? ` (${acc.why.join('; ')})` : ''}` };
    return { verdict: 'settles', judged: { exercised: true, window: { verdict: acc.verdict, delta: acc.perHit?.delta ?? null, ci: acc.perHit?.ci ?? null, hits: acc.perHit?.hits ?? null }, band: acc.bar ?? null } };
  }
  if (e?.needs === 'sheet') {
    if (!doc || !Object.hasOwn(doc, 'sheet')) {
      return { verdict: 'refused', why: 'it carries no SHEET comparison (no `sheet` in it: a verify that does not write one), and a SHEET item settles on nothing else' };
    }
    const sh = doc.sheet;
    if (!sh) return { verdict: 'refused', why: `its SHEET comparison is empty (${doc.sheetReason ?? 'it says no more'})` };
    if (!(sh.of > 0)) return { verdict: 'refused', why: 'its SHEET compared no attribute' };
    if (sh.within !== sh.of) return { verdict: 'refused', why: `its SHEET holds ${sh.of - sh.within} of ${sh.of} attributes outside the tolerance (±${(100 * (sh.tolerance ?? 0)).toFixed(1)}%)` };
    const judged = { sheet: { within: sh.within, of: sh.of, tolerance: sh.tolerance ?? null } };
    if (/^item-/.test(String(e.kind))) {
      if (!Array.isArray(doc.pieces)) return { verdict: 'refused', why: `it checks no worn piece (${doc.piecesError ? `the piece check failed: ${doc.piecesError}` : 'no `pieces`: the build was not read off a snapshot'}), and an item's bake settles only on its own piece` };
      const mine = doc.pieces.filter((p) => p?.item === id);
      if (!mine.length) return { verdict: 'refused', why: `the build it judged does not wear ${id}` };
      const bad = mine.find((p) => p.bakeAgrees !== true || p.iLevelAgrees !== true);
      if (bad) {
        const said = (v) => (v === true ? 'agrees' : v === false ? 'disagrees' : 'is not logged');
        return { verdict: 'refused', why: `${id} as worn in ${bad.slot ?? 'its slot'}: its bake ${said(bad.bakeAgrees)}, its item level ${said(bad.iLevelAgrees)}${bad.iLevelAgrees === false ? ` (logged ${bad.logged?.ilevel ?? '?'}, the bench ${bad.model?.iLevel ?? '?'})` : ''}` };
      }
      judged.pieces = mine.map((p) => ({ slot: p.slot ?? null, iLevel: p.model?.iLevel ?? null, logged: p.logged?.ilevel ?? null, bakeAgrees: true, iLevelAgrees: true }));
    }
    return { verdict: 'settles', judged };
  }
  const rows = Array.isArray(doc?.rows) ? doc.rows.filter((r) => r && (r.id === id || r.skill === id)) : [];
  if (!rows.length) {
    return { verdict: 'refused', why: `it holds no line of ${id} in its rows - a mention elsewhere (a pool, a state mix, another player's hits, the target, a gap) is no judgement of it` };
  }
  const off = rows.find((r) => r.status !== 'BOTH' || r.verdict === 'MISS' || (r.bar && r.bar.verdict !== 'met'));
  if (off) {
    const what = off.status !== 'BOTH' ? `${off.status} (no line on ${off.status === 'MISSING' ? 'the model\'s' : 'the capture\'s'} side)`
      : off.verdict === 'MISS' ? 'a MISS' : off.bar.verdict ? `${off.bar.verdict} against the bar` : `not held to the bar (${off.bar.why ?? off.bar.kind ?? 'no verdict'})`;
    return { verdict: 'refused', why: `its line ${off.id} is ${what}` };
  }
  const judged = {
    lines: rows.map((r) => ({ id: r.id, hits: r.liveHits ?? null, liveMean: r.liveMean ?? null, modelMean: r.modelMean ?? null, verdict: r.bar?.verdict ?? r.verdict ?? null, delta: r.bar?.delta ?? r.perHitDelta ?? null, ci: r.bar?.ci ?? null })),
    band: doc.accuracy?.bar ?? null,
  };
  if (rows.some((r) => !r.bar)) return { verdict: 'provisional', why: PROVISIONAL, judged };
  return { verdict: 'settles', judged };
}

// VOID one item: the routing raised it, and it needs nothing - a unit no
// player meets sent to the in-game list, an id no verify output will ever
// carry. Settling it is impossible by construction (no evidence names it), so
// without this a misrouted item stays owed for as long as its rows hold.
// Recorded as `voided` with the note that says why - never as settled - and
// every report lists it for the owner's review; it leaves the open counts. A
// server-only rule is owed by what the client lacks, not by the routing, and
// is never voided. Throws the refusal, and then nothing is changed.
export function voidItem(log, key, { note, fp, build = null, at = new Date().toISOString() } = {}) {
  const e = log?.items?.[key];
  if (!e) {
    const into = Object.entries(log?.items ?? {}).find(([, x]) => Array.isArray(x.was) && x.was.includes(key));
    if (into) throw new Error(`${key}: merged into ${into[0]} by the acceptance of ${String(into[1].raised).slice(0, 10)} - void ${into[0]}, if it needs nothing`);
    throw new Error(`${key}: no such item in model/worklog.json - an --accept records the work it leaves owed, under the key kind:id the report prints`);
  }
  if (e.settled) throw new Error(`${key}: settled already, ${String(e.settled.at).slice(0, 10)} (${e.settled.note})`);
  if (e.voided) throw new Error(`${key}: voided already, ${String(e.voided.at).slice(0, 10)} (${e.voided.note})`);
  if (e.kind === 'server-only') throw new Error(`${key}: a server-only rule is owed by what the client lacks, not by the routing - it is settled only on evidence that judges it, never voided`);
  const moved = premiseMoved(e, fp);
  if (moved.length) throw new Error(`${key}: what it was raised on has moved since (${moved.map((p) => p.join('.')).join(', ')}) - the next --accept carries it onto the rows as they are then; void it there`);
  const unreadable = uncheckedRefusal(key, e, fp);
  if (unreadable) throw new Error(unreadable);
  if (!note || !String(note).trim()) throw new Error(`${key}: a void is recorded with a note - why the item needs nothing`);
  e.voided = { at, note: String(note).trim(), build };
  return e.voided;
}

// Settle one item. `evidence` is { file, text } (the caller reads the file);
// `boot` the install's bootFacts. Returns the settlement - `provisional: true`
// on one recorded as provisional (judgeEvidence: on the record, still owed)
// - or throws the refusal, in which case nothing is changed.
//
// `accepted`: the steam record of the acceptance in force (the stamp's). Off
// the public branch (settledBranch), evidence settles nothing while that
// acceptance is live - and for a preview it may, to be judged again when the
// build is accepted live. A client that last ran another branch than the one
// installed is refused outright: what it captured is not this install's game.
//
// `client` is readClientLog's, and it speaks for the launch game.log
// describes and no other (placeInLaunch): evidence whose window lies outside
// that launch - or that cannot be placed in it, or that it places in a
// launch whose branch it does not name, or with no game.log at all (null) -
// is of a branch nothing says. It is refused while the acceptance in force is
// live, and under a preview it is recorded with no branch (`unplaced`: why;
// `said`: what game.log says of its own launch, where it said), which the
// live acceptance reopens. The settlement keeps when game.log was written and
// when its launch began (`at`, `started`), so the claim can be judged again
// from the record.
export function settleItem(log, key, { note, evidence = null, fp, build = null, boot = null, at = new Date().toISOString(), client = null, accepted = null } = {}) {
  const e = log?.items?.[key];
  if (!e) {
    // Merged into an item a later drift raised on the same rows (recordAcceptance).
    const into = Object.entries(log?.items ?? {}).find(([, x]) => Array.isArray(x.was) && x.was.includes(key));
    if (into) throw new Error(`${key}: merged into ${into[0]} by the acceptance of ${String(into[1].raised).slice(0, 10)} (a later drift raised its rows again), which owes ${into[1].needs} and carries its reason - settle ${into[0]}`);
    throw new Error(`${key}: no such item in model/worklog.json - an --accept records the work it leaves owed, under the key kind:id the report prints`);
  }
  if (e.settled) throw new Error(`${key}: settled already, ${String(e.settled.at).slice(0, 10)} (${e.settled.note})`);
  if (e.voided) throw new Error(`${key}: voided ${String(e.voided.at).slice(0, 10)} as needing nothing (${e.voided.note}) - it is owed nothing to settle`);
  const moved = premiseMoved(e, fp);
  if (moved.length) throw new Error(`${key}: what it was raised on has moved since (${moved.map((p) => p.join('.')).join(', ')}) - a check made now is of rows it was not raised on; the drift lists the change, and the next --accept carries it onto the rows as they are then, with its need kept`);
  const unreadable = uncheckedRefusal(key, e, fp);
  if (unreadable) throw new Error(unreadable);
  if (!note || !String(note).trim()) throw new Error(`${key}: a settlement is recorded with a note - what was checked, and the verdict`);
  const settled = { at, note: String(note).trim(), build };
  // The client's branch as readClientLog read it - and, where the log wrote
  // "null" for the public branch, what it wrote - with when game.log was
  // written and when the launch it describes began.
  if (client) {
    settled.client = {
      branch: client.branch ?? null, ...(client.logged ? { logged: client.logged } : {}), realm: client.realm ?? null,
      at: client.at ?? null, started: client.started ?? null,
    };
  }
  if (onEvidence(e)) {
    if (!evidence) {
      throw new Error(e.kind === 'server-only'
        ? `${key}: a server-only rule is settled only on --evidence <a reference session's record of this build that lists it among the rules it exercised (\`exercises\`), its window met against the bar> - not on a note, and never on a bench verify --json output alone; no command writes such a record yet`
        : `${key}: an item that needs ${e.needs === 'sheet' ? 'a SHEET check' : 'an in-game log'} is settled on evidence from this build, not on a note: --evidence <a bench verify --json output of a capture made on it>`);
    }
    let doc;
    try { doc = JSON.parse(evidence.text); } catch { throw new Error(`${key}: ${evidence.file} is not JSON - give the file bench verify --json wrote`); }
    const era = doc?.captureEra;
    // game.log's branch is the evidence's only when its window lies in the
    // launch game.log describes and game.log names that launch's branch.
    // Nothing else stands in for it - not the branch installed now.
    const place = client ? placeInLaunch(client, era) : null;
    const unplaced = !client ? 'there is no game.log on this install to say which launch recorded it, or on which branch'
      : place.inside !== true ? place.why
        : !client.branch ? 'game.log names no branch for the launch it describes (it holds no "[Main] On Steam branch" line in the shape the client writes)' : null;
    if (unplaced) {
      settled.client = { ...(settled.client ?? { branch: null, realm: null, at: null, started: null }), branch: null, ...(client?.branch ? { said: client.branch } : {}), unplaced };
    } else if (build?.branch && client.branch !== build.branch) {
      throw new Error(`${key}: the client last ran on the ${client.branch} branch${client.logged ? ` (game.log logs '${client.logged}')` : ''}${client.realm ? ` (realm ${client.realm})` : ''}, not on the ${build.branch} branch installed now (game.log) - what it captured on that launch is that branch's game, not evidence about this install`);
    }
    if (accepted?.verdict === 'live' && settledBranch(settled) !== 'public') {
      throw new Error(`${key}: the acceptance in force is of the live build, and this is ${offBranchWhy(settled)}`);
    }
    if (era?.onThisBuild !== true) {
      throw new Error(`${key}: ${evidence.file} does not say its capture was recorded on this build (${era ? `captureEra: ${era.reason ?? era.onThisBuild}` : 'it has no captureEra'}) - evidence about another build settles nothing on this one`);
    }
    if (era.boot && boot && (era.boot.bytes !== boot.bytes || Math.abs(Number(era.boot.mtimeMs) - Number(boot.mtimeMs)) >= 2000)) {
      throw new Error(`${key}: ${evidence.file} was judged against another hlboot.dat (${era.boot.bytes} bytes) than this install's (${boot.bytes} bytes)`);
    }
    const verdict = judgeEvidence(e, doc);
    if (verdict.verdict === 'refused') throw new Error(`${key}: ${evidence.file} does not settle it: ${verdict.why}`);
    // By size and sha256 only: the file's name is the settler's to keep (a
    // name can carry a character's), and its content is a capture's - but
    // for the figures it judged the item on.
    settled.evidence = {
      bytes: Buffer.byteLength(evidence.text), sha256: createHash('sha256').update(evidence.text).digest('hex'),
      onThisBuild: true, reason: era.reason ?? null, from: era.from ?? null, to: era.to ?? null, judged: verdict.judged ?? null,
    };
    // On the record, and still owed: a later judgement settles it.
    if (verdict.verdict === 'provisional') {
      e.provisional = { ...settled, why: verdict.why };
      return { ...e.provisional, provisional: true };
    }
  } else if (evidence) {
    settled.evidence = { bytes: Buffer.byteLength(evidence.text), sha256: createHash('sha256').update(evidence.text).digest('hex') };
  }
  delete e.provisional;
  e.settled = settled;
  return settled;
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
// The shapes are held to each other by the rules the record was made by
// (acceptedOn); the listing handed back is this version's, made from that
// install's own bytecode.
export function acceptedBodyOf(qualified, { rec = null, oldCode = null, oldLabel = null, accepted = null } = {}) {
  const label = oldLabel ?? 'the older install';
  const byName = oldCode?.fnNames ? byQualifiedOf(oldCode) : null;
  const oi = byName?.get(qualified);
  const there = oi != null ? bodyListing(oldCode, oi)?.lines ?? null : null;
  if (there && acceptedOn(oldCode, qualified, rec) === oi) return { lines: there, from: label };
  const keptVersion = accepted?.listing ?? 2;
  const kept = accepted?.bodies?.[qualified] ?? null;
  // Kept lines are text: no rule can be applied to them again, so lines of
  // another version are compared with nothing.
  if (kept && keptVersion === LISTING_VERSION) return { lines: kept, from: 'the accepted bodies kept in .cache/' };
  const why = [];
  if (byName) {
    why.push(!there ? `${label} holds no ${qualified}`
      : rec?.shape ? `${label} holds no ${qualified} with the shape the fingerprint recorded`
        : `the fingerprint recorded no shape of ${qualified} to tell ${label}'s body for the accepted one`);
  }
  if (kept) why.push(`the listing kept of it in .cache/ was written by listing version ${keptVersion}, which ${KEPT_RULES[keptVersion] ?? 'follows rules this version does not apply'}, and is compared with nothing`);
  else if (byName) why.push('no listing of it was kept here');
  return {
    none: why.length ? why.join(', and ') : 'no accepted body on hand - pass --against <an older install> whose bytecode holds it; from the next --accept on, the listings are kept in .cache/',
    ...(there ? { other: { lines: there, from: label } } : {}),
  };
}

// What the listings of an older version did otherwise, said where one kept
// in .cache/ is compared with nothing.
const KEPT_RULES = { 2: 'names a read by other rules', 3: 'names an enum by its name' };

// An install's functions by qualified name, the first of each name.
function byQualifiedOf(code) {
  return memo(code, 'byQualified', () => {
    const m = new Map();
    for (const [i, n] of code.fnNames ?? []) if (!m.has(String(n))) m.set(String(n), i);
    return m;
  });
}

// Where an older install holds the accepted body of a function: its function
// of that name, when that function's version-1 shape, made by the rules the
// record was made by (shapeVersionOf), is the shape the record holds - or
// null. A body so found is the accepted one as far as those rules can tell.
export function acceptedOn(oldCode, qualified, rec) {
  if (!oldCode?.fnNames || !qualified || !rec?.shape) return null;
  const oi = byQualifiedOf(oldCode).get(qualified);
  return oi != null && bodyShape(oldCode, oi, shapeVersionOf(rec))?.shape === rec.shape ? oi : null;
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
// file under src/, bin/, tools/, test/, the UI server's own modules, its
// library (ui/lib) and the page it serves (ui/web - the suite drives the Send
// dialog's code there through ui/lib/check-exchange.mjs, and it ships in both
// downloads), and the exe's packaging list (ui/package.json, which the suite
// holds to carrying the stamp; its version is left out, since every release
// moves it), by path and by content with line endings normalised (a Windows
// checkout and a Linux one are the same tree). Not the launchers (bench.cmd,
// bench-ui.cmd, bench-ui.sh) nor the exe's own main process (ui/electron):
// they ship, and the suite runs none of them.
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
  for (const d of ['src', 'bin', 'tools', 'test', 'ui/lib', 'ui/web', 'ui/package.json']) walk(d);
  const ui = join(repoRoot, 'ui');
  if (existsSync(ui)) for (const f of readdirSync(ui).sort()) if (f.endsWith('.mjs')) files.push(`ui/${f}`);
  const sum = createHash('sha256');
  for (const rel of files.sort()) {
    let body = readFileSync(join(repoRoot, rel)).toString('latin1').replace(/\r\n/g, '\n');
    // tools/release.mjs bumps both package.json files: a version is no change
    // to what the suite checked.
    if (rel === 'ui/package.json') {
      try { const pkg = JSON.parse(body); delete pkg.version; body = JSON.stringify(pkg); } catch { /* hashed as written */ }
    }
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
// `levelsSha`: the level files the run read, where it could read them - by
// this code's recipe (`levelsRecipe`, said from recipe 2 on).
export function writeSuiteStamp(repoRoot, { cdbSha, bootSha, levelsSha = null, levelsRecipe = PREFAB_RECIPE, passed }) {
  const tree = treeHash(repoRoot);
  const was = loadSuiteStamp(repoRoot);
  const recipe = levelsSha && levelsRecipe >= 2 ? { levelsRecipe } : {};
  if (was && was.tree === tree && was.cdbSha === cdbSha && was.bootSha === bootSha
    && (was.levelsSha ?? null) === levelsSha && (was.levelsRecipe ?? null) === (recipe.levelsRecipe ?? null) && was.passed === passed) return false;
  const p = suiteStampPath(repoRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ at: new Date().toISOString(), cdbSha, bootSha, ...(levelsSha ? { levelsSha } : {}), ...recipe, tree, passed }, null, 1) + '\n');
  return true;
}

// May this tree be released without running the suite here? Four things have
// to line up: a build is accepted and Steam called it the live one when it
// was (an acceptance made with --preview - a test-branch build, or one Steam
// did not list as live - is never released), there is a stamp, it describes
// THIS tree, and the game build it passed on is the build the model is
// accepted on - as far as both stamps hold hashes to compare, which the reason
// says. An acceptance from before the bench read Steam's files
// records no verdict, and is judged by its hashes alone, as it always was.
//
// `installed` (optional): the install's own two hashes where the caller has
// read them, and what it is (`verdict`, installIdentity's; `acceptedAs`, what
// an --accept of it would record - branchVerdict - or null where it would be
// refused without --preview). A stamp for this tree can only be written by a
// run on the accepted build, so when the install is another build the
// refusal says where such a run can happen - and whether accepting this
// install instead would give a build a release can be cut from: a preview's,
// or one not known to be live, never does.
// The one refusal nothing overrides: an acceptance that was not of the live
// build (recorded with --preview) is never released - tools/release.mjs holds
// even --unverified to it, which stands in for a suite stamp and never for the
// live build. An acceptance from before the bench read Steam's files records
// no verdict, and passes here.
export function liveAcceptanceGate(accepted) {
  if (accepted?.steam && accepted.steam.verdict !== 'live') {
    return { ok: false, preview: true, reason: `the model is accepted on a build that is not the live one - ${describeSteamRecord(accepted.steam)}, accepted ${String(accepted.at).slice(0, 10)} with --preview - and nothing computed on such a build is released: accept the live build once Steam has it (\`bench update --accept\` there), run the suite on it, and commit both` };
  }
  return { ok: true };
}

// A PATCH THAT LEAVES THE FIGHT AS IT WAS. The owner, 2026-12-22: "if the
// combat hasnt been changed we don't need to waste time for nothing". A suite
// stamp names the game build it passed on, and the gate below held it to the
// accepted build's hashes alone: build 27572020 moved a boss skill's sound, a
// loot table's name on a unit no priced target is, the credits and seven
// functions nothing cites (the version, the compass, an event's season) - and
// a full run of the suite, an hour and a half, was owed for it all the same.
//
// The acceptance judges it instead, on what its own drift report already
// says, against the build it replaces (`--accept`, bin/bench.mjs). The fight
// is the same when nothing the bench reads moved in a way that needs work:
//
//   rows     every work item the drift raised needs nothing (`needs: none`):
//            texts, visuals or an enum's numbering only, a dev row, a foe's
//            own skill, a unit no priced target is or inherits from, a
//            script changed in its layout alone... The audit's measurements
//            owed on every new build (`measurement-owed`, premised on the
//            build's identity) are no change: they are raised on any build,
//            and stay owed as they were.
//   code     no function the bench cites changed its body (CHANGED, even
//            re-read), lost it (STRIPPED) or went missing; and every one
//            cited since the last acceptance, which the record holds no body
//            of, has the same body in the build it replaces - which takes
//            that build's bytecode in hand (--replaced <its copy>), or the
//            answer is no.
//
// What the record cannot tell is a no, with the reason: the suite runs. A
// yes is written into the acceptance (`combatSameAs`, the fingerprint and
// model/accepted-build.json): the build it replaces, and the builds that one
// was the same fight as, so a run of patches that each change no fight
// carries one pass. Uncited code the patch moved is not the bench's: no
// number reads it, and no check here does either.
export const STANDING_WORK = new Set(['measurement-owed']);
export function combatVerdict({ diff, work = [], report = [], neverRecorded = [], code = null, oldCode = null, codeError = null }) {
  const no = [];
  if (codeError || !code) no.push(`the bytecode could not be read${codeError ? ` (${codeError})` : ''}, so whether a cited function moved cannot be told`);
  const moved = work.filter((w) => !STANDING_WORK.has(w.kind) && w.needs !== 'none' && !w.acceptCloses);
  if (moved.length) {
    const byNeed = new Map();
    for (const w of moved) byNeed.set(w.needs, [...(byNeed.get(w.needs) ?? []), w]);
    no.push(`${moved.length} change${moved.length === 1 ? '' : 's'} the drift sends to work (${[...byNeed].map(([n, ws]) => `${ws.length} ${n}`).join(', ')}): ${moved.slice(0, 4).map((w) => `${w.kind} ${w.id}`).join(', ')}${moved.length > 4 ? ', ...' : ''}`);
  }
  const changed = report.filter((c) => c.body === 'CHANGED' && c.state !== 'STUB');
  const stripped = report.filter((c) => c.body === 'STRIPPED');
  const missing = report.filter((c) => c.state === 'MISSING');
  const names = (xs) => [...new Set(xs.map((c) => c.qualified ?? c.name))];
  if (changed.length) no.push(`${names(changed).length} cited function${names(changed).length === 1 ? '' : 's'} changed ${names(changed).length === 1 ? 'its body' : 'their bodies'} (${names(changed).slice(0, 4).join(', ')}${names(changed).length > 4 ? ', ...' : ''})`);
  if (stripped.length) no.push(`${names(stripped).length} cited function${names(stripped).length === 1 ? ' is' : 's are'} stripped to a stub (${names(stripped).slice(0, 4).join(', ')})`);
  if (missing.length) no.push(`${missing.length} citation${missing.length === 1 ? ' finds' : 's find'} no function (${names(missing).slice(0, 4).join(', ')})`);
  if (neverRecorded.length) {
    const byName = oldCode?.fnNames ? byQualifiedOf(oldCode) : null;
    const other = byName ? neverRecorded.filter((b) => {
      const oi = byName.get(b.qualified);
      if (oi == null || b.findex == null) return true;
      return bodyShape(oldCode, oi)?.shape !== bodyShape(code, b.findex)?.shape;
    }) : neverRecorded;
    if (!byName) no.push(`${neverRecorded.length} function${neverRecorded.length === 1 ? ' is' : 's are'} cited since the last acceptance and the record holds no body to hold ${neverRecorded.length === 1 ? 'it' : 'them'} to - pass --replaced <a kept copy of the build this replaces> to compare ${neverRecorded.length === 1 ? 'it' : 'them'} there`);
    else if (other.length) no.push(`${other.length} function${other.length === 1 ? '' : 's'} cited since the last acceptance ${other.length === 1 ? 'is' : 'are'} not the same in the build this replaces (${other.slice(0, 4).map((b) => b.qualified).join(', ')})`);
  }
  // What did move, said with the yes: the rows, each needing nothing.
  const rows = work.filter((w) => !STANDING_WORK.has(w.kind) && (w.needs === 'none' || w.acceptCloses));
  const said = rows.length
    ? `${rows.length} change${rows.length === 1 ? '' : 's'} needing nothing (${rows.slice(0, 4).map((w) => `${w.kind} ${w.id}`).join(', ')}${rows.length > 4 ? ', ...' : ''})`
    : 'no row the bench reads moved';
  const cited = report.length ? 'no cited function moved' : null;
  return { same: no.length === 0, why: no.length ? no : [[said, cited].filter(Boolean).join('; ')] };
}

// The acceptance's record of it: the build the stored fingerprint was, as an
// entry, then the builds that one was the same fight as. None when the
// verdict is no; the stored list as it is when the two are the same build
// (an acceptance made again). Capped: a release is cut long before twelve
// quiet patches pass.
export const COMBAT_SAME_CAP = 12;
export function combatSameAs(stored, verdict, { at = null } = {}) {
  if (!stored?.cdbSha) return null;
  const sameBuild = (e) => e.cdbSha === stored.cdbSha && (e.bootSha ?? null) === (stored.bootSha ?? null);
  const earlier = Array.isArray(stored.combatSameAs) ? stored.combatSameAs : [];
  if (verdict === 'same-build') return earlier.length ? earlier : null;
  if (!verdict?.same) return null;
  const lv = levelsShaOf(stored.prefabs);
  const entry = {
    at: stored.at ?? null, cdbSha: stored.cdbSha, bootSha: stored.bootSha ?? null,
    ...(lv ? { levelsSha: lv } : {}), ...(lv && recipeOf(stored.prefabs) >= 2 ? { levelsRecipe: recipeOf(stored.prefabs) } : {}),
    ...(stored.steam?.build ? { build: stored.steam.build } : {}),
    judged: at, why: verdict.why.join('; '),
  };
  return [entry, ...earlier.filter((e) => !sameBuild(e))].slice(0, COMBAT_SAME_CAP);
}

export function suiteGate({ stamp, tree, accepted, installed = null }) {
  if (!accepted) return { ok: false, reason: 'no accepted build is recorded (model/accepted-build.json) - run `bench update` and accept a build before releasing numbers computed on it' };
  const live = liveAcceptanceGate(accepted);
  if (!live.ok) return { ok: false, preview: true, reason: live.reason };
  if (!stamp) return { ok: false, reason: 'no model/suite-pass.json - nothing says test/run.mjs ever passed on this tree; run it to the end on a machine that owns the game and commit the stamp it writes' };
  if (stamp.tree !== tree) {
    // An install the acceptance judged the same fight (combatVerdict) writes a
    // stamp the gate takes: no other build to go to.
    const elsewhere = installed?.cdbSha && installed.cdbSha !== accepted.cdbSha
      && !(accepted.combatSameAs ?? []).some((e) => e.cdbSha === installed.cdbSha && (!e.bootSha || !installed.bootSha || e.bootSha === installed.bootSha));
    const what = !elsewhere ? '' : installed.acceptedAs === 'live' ? '; or accept this build (`bench update --accept`), run the suite on it, and commit both'
      : installed.verdict === 'preview' ? '; this install is a preview, and accepting it releases nothing'
        : installed.verdict ? `; this install is ${installed.verdict === 'live-behind' ? 'behind the live build' : 'not known to be the live build'}, and accepting it (--preview) releases nothing`
          : '';
    return { ok: false, reason: `the suite passed on another tree (stamp ${stamp.tree}, this tree ${tree}) - something under src/, bin/, tools/, test/, the UI server, its page (ui/web) or ui/package.json changed since; run test/run.mjs to the end on the accepted build (cdb ${String(accepted.cdbSha).slice(0, 12)}${accepted.steam?.build ? `, Steam build ${accepted.steam.build}` : ''}) and commit the stamp it writes`
      + (elsewhere ? ` - this install is another build (cdb ${String(installed.cdbSha).slice(0, 12)}${installed.build ? `, Steam build ${installed.build}${installed.branch ? ` from the ${installed.branch} branch` : ''}` : ''}), so a run here cannot write it: `
        + `run the suite with FAREVER_DIR=<a copy of the accepted build>, where one was kept${what}. A copy is kept by tools/custody.mjs, run when a build is accepted - it copies the build installed then, never an earlier one` : '') };
  }
  if (stamp.cdbSha !== accepted.cdbSha || (stamp.bootSha && accepted.bootSha && stamp.bootSha !== accepted.bootSha)) {
    // A build the acceptance judged the same fight (combatVerdict): its pass
    // is this build's - its data, its code and, where both sides recorded
    // them by one recipe, its level files.
    const same = (accepted.combatSameAs ?? []).find((e) => e.cdbSha === stamp.cdbSha
      && (!e.bootSha || !stamp.bootSha || e.bootSha === stamp.bootSha)
      && (!e.levelsSha || !stamp.levelsSha || (e.levelsRecipe ?? 1) !== (stamp.levelsRecipe ?? 1) || e.levelsSha === stamp.levelsSha));
    if (same) {
      const named = (x) => `${x.build ? `build ${x.build}, ` : ''}cdb ${String(x.cdbSha).slice(0, 12)}`;
      return { ok: true, carried: same, reason: `test/run.mjs passed (${stamp.passed ?? '?'} checks, ${String(stamp.at).slice(0, 10)}) on this tree and on ${named(same)}, and the model is accepted on ${named({ build: accepted.steam?.build, cdbSha: accepted.cdbSha })} (${String(accepted.at).slice(0, 10)}), which its acceptance judged the same fight: ${same.why}` };
    }
    return { ok: false, reason: `the suite passed on game build cdb ${String(stamp.cdbSha).slice(0, 12)} and the model is accepted on ${String(accepted.cdbSha).slice(0, 12)} (${String(accepted.at).slice(0, 10)}) - the patch work is not finished: \`bench update\`, then --accept, then the suite again` };
  }
  // ...and the level files, where both sides recorded theirs: a patch that
  // ships only the level archives is a patch. Recorded by two recipes, the two
  // hashes differ whatever the game did - the record changed shape, and the
  // stamp that ships must still be the shipped code's, so it is refused with
  // that reason; and whether the game moved them as well, two hashes of two
  // recipes cannot say (as `bench update` cannot on the same data.cdb and
  // hlboot.dat): an --accept on the accepted build records them by this
  // recipe, and the gate then holds the suite's to those.
  if (stamp.levelsSha && accepted.levelsSha && stamp.levelsSha !== accepted.levelsSha) {
    const was = accepted.levelsRecipe ?? 1, now = stamp.levelsRecipe ?? 1;
    if (was !== now) {
      return { ok: false, reason: `the level-file record changed shape since the acceptance (recipe ${was} -> ${now}), so the two hashes cannot be compared, and whether the level files moved cannot be told from the stamps: run \`bench update\` on the accepted build and --accept there to record its level files by this recipe - the gate then holds the suite's level files to those` };
    }
    return { ok: false, reason: `the suite passed on level files ${String(stamp.levelsSha).slice(0, 12)} and the model is accepted on level files ${String(accepted.levelsSha).slice(0, 12)} (${String(accepted.at).slice(0, 10)}) - the patch work is not finished: \`bench update\`, then --accept, then the suite again` };
  }
  // A side that holds no hash of hlboot.dat or of the level files leaves
  // them uncompared. That holds nothing back - a stamp written before the
  // level files were recorded holds none, and no copy of the accepted build is
  // left to record them on - but the reason says what was compared, never
  // "the accepted game build" alone: a patch that ships only those files
  // cannot be told from the stamps.
  const unc = [];
  if (!stamp.bootSha || !accepted.bootSha) {
    unc.push({ what: 'hlboot.dat was', why: !stamp.bootSha && !accepted.bootSha ? 'neither stamp holds a hash of it' : !accepted.bootSha ? 'the accepted stamp holds no hash of it' : 'the suite\'s stamp holds no hash of it', ships: 'a new hlboot.dat' });
  }
  if (!stamp.levelsSha || !accepted.levelsSha) {
    unc.push({ what: 'the level files were', why: !stamp.levelsSha && !accepted.levelsSha ? 'neither stamp holds a record of them' : !accepted.levelsSha ? 'the accepted stamp holds no record of them'
      : 'the suite\'s stamp holds no record of them: it was written where the install\'s level files could not be read, or before stamps recorded them', ships: 'the level archives' });
  }
  const passed = `test/run.mjs passed (${stamp.passed ?? '?'} checks, ${String(stamp.at).slice(0, 10)}) on this tree and on the accepted game build`;
  const steamSaid = accepted.steam ? ` (${describeSteamRecord(accepted.steam)})` : ' (its Steam build and branch are not recorded)';
  if (!unc.length) return { ok: true, reason: passed + steamSaid };
  const compared = ['data.cdb', ...(stamp.bootSha && accepted.bootSha ? ['hlboot.dat'] : []), ...(stamp.levelsSha && accepted.levelsSha ? ['level files'] : [])];
  return { ok: true, reason: `${passed}'s ${compared.join(' and ')}; ${unc.map((u) => `${u.what} not compared (${u.why})`).join(', and ')}, so a patch that ships only ${unc.map((u) => u.ships).join(' or ')} cannot be told here${steamSaid}` };
}

// The install this machine names, found with no side effect, for a gate that
// runs nothing and writes nothing (tools/release.mjs --check): FAREVER_DIR
// where it holds an install (a file in one names its folder) - and when it
// names something else, nothing, never a guess at another - else the path an
// earlier run remembered (.cache/game-path.txt). Never src/lib/game.mjs
// findGame, which writes that file when there is none and exits on a
// FAREVER_DIR that is not an install: a gate check must not die, or leave a
// file, for what has nothing to do with the gate. Null when neither names one.
export function knownInstallDir(repoRoot, { env = process.env } = {}) {
  const named = env?.FAREVER_DIR ? resolve(String(env.FAREVER_DIR)) : null;
  if (named) {
    let dir = named;
    try { if (statSync(dir).isFile()) dir = dirname(dir); } catch { return null; }
    return isGameDir(dir) ? dir : null;
  }
  try {
    const remembered = readFileSync(join(repoRoot, '.cache', 'game-path.txt'), 'utf8').trim();
    return remembered && isGameDir(remembered) ? remembered : null;
  } catch {
    return null;
  }
}
