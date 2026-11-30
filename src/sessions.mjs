// ---------------------------------------------------------------------------
// sessions.mjs - from what the bench owes in game to sessions a player plays.
//
// `bench update` says what only the game can settle: the in-game items an
// acceptance leaves owed (model/worklog.json), the server-only rules a build
// cites, and the checks written down as protocols (docs/protocols.json). Each
// of them is a sentence until somebody turns it into a session - which
// character, wearing what, pressing what on whom and for how long, which log
// rows answer it, and the `bench verify` call that judges it. This module does
// that turning, and nothing else: it reads, plans and prints. It sends no
// input to anything, and the plan it writes holds none - a player plays it.
//
// WHAT IT READS
//
//   protocols   docs/protocols.json: each check as data - who (a class, or
//               every class), on which branch, what to wear, take, press and
//               on whom, for how long, what answers it and how it is judged -
//               and its PREMISE: the rows it was written against, each with
//               the hash a fingerprint holds for it (drift.mjs premiseHashOf,
//               buildFingerprint's recipe). A premise that moved makes the
//               protocol STALE: listed, never planned, until it is written
//               again against the rows as they are. `bench update` holds the
//               same premises to its fingerprint (protocolStates).
//   the ledger  model/worklog.json (drift.mjs): every open in-game item, placed
//               by what grants it - a class, a talent, an item a class can
//               wear - with the level it needs and, for an item, where it can
//               be obtained. A SHEET item is the login bake's (bake-diff), a
//               model item a re-read: neither is a session. A server-only rule
//               is owed per build, and the standing session of each class on
//               that build is the measurement it waits for.
//   characters  the capture's snapshots (capture.mjs): every character the
//               probe wrote, its class read off its own talents and runes
//               (inventory.mjs classFromSnapshot), its level, what it wears
//               and carries, and how many of its hits landed on a boss while
//               a snapshot of this build stood; the modkit's inventory dumps
//               where the capture names nobody. Which character plays which
//               class is the data's, never this file's.
//   offers      the acquisition record (sources.mjs acquisitionRecord) for the
//               server the install plays on: a piece nobody wears or carries
//               is planned from an offer the record calls `spendable` and
//               from nothing else - never the premium currency, never a
//               currency bought with money, never a price this build does not
//               let the bench read.
//   talents     the client's own talent rule (talents.mjs talentRules): the
//               points a level gives and the points a node's tier needs.
//
// WHAT IT PLANS
//
//   Bosses first; the training dummy is optional; nothing is planned on a
//   world mob. A check that needs a level no character has, a piece no
//   character can wear yet, or one obtained only for the premium currency is
//   routed to "by reading only" with the reason, until the owner levels the
//   character or holds the piece. A boss fight a snapshot of this build
//   already covers is not played again: it is judged from the capture.
//
// The plan is JSON (planSessions) and a short summary (summaryLines) that ends
// with the one question the plan needs of the owner: the go for the sessions
// on this build, with what they cost by currency.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HASH_VERSION } from './drift.mjs';
import { skillNameOrNull } from './cdb.mjs';

export const PROTOCOLS_VERSION = 1;

export function protocolsPath(repoRoot) {
  return join(repoRoot, 'docs', 'protocols.json');
}

// The protocols as committed. A file that is there and cannot be read is
// `error` (the planner says so and plans from the ledger alone); one entry
// that does not hold the shape below is set aside in `invalid` with why.
export function loadProtocols(repoRoot) {
  const p = protocolsPath(repoRoot);
  if (!existsSync(p)) return { v: PROTOCOLS_VERSION, hashVersion: HASH_VERSION, protocols: [], invalid: [], missing: true };
  try {
    return readProtocols(JSON.parse(readFileSync(p, 'utf8')));
  } catch (e) {
    return { v: PROTOCOLS_VERSION, hashVersion: HASH_VERSION, protocols: [], invalid: [], error: `it cannot be read (${e.message})` };
  }
}

// THE SHAPE of one protocol (docs/protocols.json `protocols[]`):
//
//   id        unique, kebab-case
//   title     what it settles, in a few words
//   kind      'boss' (a boss fight) or 'dummy' (the training dummy)
//   optional  true: offered, never required (every dummy session is)
//   class     the class unit that plays it, or `per: "class"`: one per class
//   branch    the Steam branch it is for ("public", "public-test-branch"), or
//             null for the build installed, whichever it is
//   written   { build, branch, at }: the build the premise was read on
//   why       what it settles, and why only the game can
//   wear      [{ item, slot?, skills?[] }]: pieces it needs, the weapon or
//             shield skills slotted on them; [] keeps what the character wears
//   take      [{ talent }]: talents it needs taken; [] keeps the character's
//   press     [{ skill, times?, until? }]: [] plays the character's own rotation
//   on        { unit } a unit by id, { boss: true } any boss, and `count`
//             ("several") when it needs more than one standing
//   for       { seconds } | { presses: true } (until the presses are done) |
//             { kill: true } (one fight, to the kill)
//   read      [{ event, skill?, target? }]: the probe's rows that answer it
//   judge     { target?, priceAs?, split?, lines[] }: the bench verify call,
//             and the lines it must hold to the bar
//   premise   [{ at, hash }]: fingerprint paths (drift.mjs premiseAt) and the
//             hashes they held on `written.build`
//   closed    { at, note }: answered; kept for the record, not planned
const KINDS = new Set(['boss', 'dummy']);
export function protocolProblem(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'it is not an object';
  if (typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(p.id)) return 'its id is not a kebab-case name';
  if (!KINDS.has(p.kind)) return `its kind is ${JSON.stringify(p.kind)}, not one of ${[...KINDS].join(', ')}`;
  if (p.per !== 'class' && (typeof p.class !== 'string' || !p.class)) return 'it names no class and is not per class';
  if (p.branch != null && typeof p.branch !== 'string') return 'its branch is not a name or null';
  if (typeof p.why !== 'string' || !p.why.trim()) return 'it says no why';
  for (const k of ['wear', 'take', 'press', 'read', 'premise']) if (!Array.isArray(p[k] ?? [])) return `its ${k} is not a list`;
  if (!p.on || typeof p.on !== 'object') return 'it says on whom';
  if (!p.judge || typeof p.judge !== 'object' || !Array.isArray(p.judge.lines ?? [])) return 'it says no judgement';
  for (const x of p.premise ?? []) {
    if (!Array.isArray(x?.at) || !x.at.length || (x.hash !== null && typeof x.hash !== 'string')) return 'a premise is not { at: [path], hash }';
  }
  if ((p.premise ?? []).length && !p.written?.build) return 'it has a premise and does not say which build it was read on (written.build)';
  return null;
}
export function readProtocols(doc) {
  const out = { v: doc?.v ?? null, hashVersion: doc?.hashVersion ?? null, protocols: [], invalid: [] };
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.protocols)) return { ...out, error: 'it holds no protocols list' };
  if (doc.v !== PROTOCOLS_VERSION) return { ...out, error: `it is version ${JSON.stringify(doc.v)} and this reader reads version ${PROTOCOLS_VERSION}` };
  const seen = new Set();
  for (const p of doc.protocols) {
    const why = protocolProblem(p) ?? (seen.has(p.id) ? 'its id is used twice' : null);
    if (why) out.invalid.push({ id: p?.id ?? null, why });
    else { seen.add(p.id); out.protocols.push(p); }
  }
  return out;
}

// A protocol's premise against data: `moved` (a path whose hash is not the
// one recorded - a row gone reads null, and moved), `unchecked` (a path only a
// whole fingerprint can judge - a citation, the boot - or every path, when the
// file was hashed by another recipe than this one: HASH_VERSION). `hashOf` is
// how a path is read: premiseHashOf on the install's data here, premiseAt on a
// fingerprint in `bench update`.
export function premiseState(p, hashOf, { hashVersion = HASH_VERSION } = {}) {
  const premise = p?.premise ?? [];
  if (hashVersion !== HASH_VERSION) {
    return { state: premise.length ? 'unchecked' : 'none', moved: [], unchecked: premise.map((x) => x.at),
      why: `docs/protocols.json was hashed by recipe ${hashVersion} and this bench hashes by ${HASH_VERSION}` };
  }
  const moved = [], unchecked = [];
  for (const x of premise) {
    const now = hashOf(x.at);
    if (now === undefined) unchecked.push(x.at);
    else if (now !== x.hash) moved.push({ at: x.at, was: x.hash, now });
  }
  return { state: !premise.length ? 'none' : moved.length ? 'moved' : unchecked.length === premise.length ? 'unchecked' : 'holds', moved, unchecked, why: null };
}

// What `bench update` says of the protocols: each one's premise held to the
// fingerprint it builds of this install (premiseAt), for the protocols of the
// branch installed. Returns { states[], line } - the line null when there is
// nothing to say.
export function protocolStates(loaded, { premiseAt, fp, branch = null } = {}) {
  const states = [];
  for (const p of loaded?.protocols ?? []) {
    if (p.closed) { states.push({ id: p.id, state: 'closed' }); continue; }
    if (p.branch != null && branch != null && p.branch !== branch) { states.push({ id: p.id, state: 'elsewhere', branch: p.branch }); continue; }
    const s = premiseState(p, (at) => premiseAt(at, fp), { hashVersion: loaded.hashVersion ?? HASH_VERSION });
    states.push({ id: p.id, state: s.state, moved: s.moved.map((m) => m.at), ...(s.why ? { why: s.why } : {}) });
  }
  const stale = states.filter((s) => s.state === 'moved');
  const unchecked = states.filter((s) => s.state === 'unchecked');
  const here = states.filter((s) => !['closed', 'elsewhere'].includes(s.state));
  const line = loaded?.error ? `docs/protocols.json ${loaded.error} - no protocol is held to this build`
    : !here.length ? null
      : `${here.length} protocol${here.length === 1 ? '' : 's'} in docs/protocols.json for this branch${stale.length
        ? `, ${stale.length} STALE - what ${stale.length === 1 ? 'it was' : 'they were'} written against moved: ${stale.map((s) => `${s.id} (${s.moved.map((m) => m.join('.')).join(', ')})`).join('; ')} - re-write ${stale.length === 1 ? 'it' : 'them'} against the rows as they are before \`bench sessions\` plans ${stale.length === 1 ? 'it' : 'them'}`
        : unchecked.length ? `, ${unchecked.length} unchecked (${unchecked.map((s) => s.why ?? s.id).join('; ')}), the rest holding` : ', every premise holding'}`;
  return { states, line };
}

// THE BOSSES: the units whose row authors a heroic loot table
// (unit.props.heroicLootTable) - the dungeon bosses, as damage.mjs reads them
// for its heroic targets. A boss fight is any of them, in any difficulty.
export function bossUnits(cdb) {
  const out = new Map();
  let units = [];
  try { units = cdb.lines('unit'); } catch { return out; }
  for (const u of units) if (u?.props?.heroicLootTable && typeof u.id === 'string') out.set(u.id, u.texts?.name ?? u.id);
  return out;
}

// THE CHARACTERS, out of a capture's snapshots (capture.mjs snapshots) and the
// modkit's dumps. Per character: its class (the one class every snapshot that
// names one agrees on - classOf(snap) is inventory.mjs classFromSnapshot), its
// level and what it wears and carries off its latest snapshot of THIS build
// (eraOf(snap) true: captureEra), else its latest of any, said; the hits it
// landed on each boss while a snapshot of this build stood (`targets`, the
// snapshot's own per-archetype count of its inflict rows). A dump adds what
// it holds (equipped, bags, bank) and names a character the capture does not.
export function rosterOf(snaps = [], { classOf = () => null, eraOf = () => null, bosses = new Map(), dumps = [] } = {}) {
  const by = new Map();
  for (const s of snaps) {
    if (!s?.actor) continue;
    (by.get(s.actor) ?? by.set(s.actor, []).get(s.actor)).push(s);
  }
  const out = [];
  for (const [name, list] of by) {
    list.sort((a, b) => a.ts - b.ts);
    const named = new Set();
    for (const s of list) for (const u of classOf(s)?.named ?? []) named.add(u);
    const onBuild = list.filter((s) => eraOf(s) === true);
    const use = onBuild.length ? onBuild[onBuild.length - 1] : list[list.length - 1];
    const hits = new Map();
    for (const s of onBuild) {
      for (const [a, n] of Object.entries(s.targets ?? {})) if (bosses.has(a)) hits.set(a, (hits.get(a) ?? 0) + n);
    }
    const owns = new Set();
    for (const g of use.gear ?? []) if (g?.kind) owns.add(g.kind);
    for (const g of use.bag?.gear ?? []) if (g?.kind) owns.add(g.kind);
    out.push({
      name, unit: named.size === 1 ? [...named][0] : null, named: [...named].sort(),
      level: use.level ?? null, from: 'capture',
      snapshot: { index: use.index ?? null, ts: use.ts, onThisBuild: onBuild.length > 0 },
      snapshotsOnBuild: onBuild.length,
      bossHits: [...hits].sort((a, b) => b[1] - a[1]).map(([unit, n]) => ({ unit, name: bosses.get(unit) ?? unit, hits: n })),
      owns: [...owns].sort(), carriedRead: !!use.bag,
    });
  }
  for (const d of dumps) {
    const have = out.find((c) => c.name === d.name);
    if (have) {
      have.owns = [...new Set([...have.owns, ...(d.owns ?? [])])].sort();
      have.dump = { date: d.date ?? null };
      if (!have.unit && d.unit) { have.unit = d.unit; have.named = [d.unit]; }
      continue;
    }
    out.push({
      name: d.name, unit: d.unit ?? null, named: d.unit ? [d.unit] : [], level: null, from: 'dump',
      snapshot: null, snapshotsOnBuild: 0, bossHits: [], owns: [...new Set(d.owns ?? [])].sort(), carriedRead: true, dump: { date: d.date ?? null },
    });
  }
  return out.sort((a, b) => String(a.unit ?? '~').localeCompare(String(b.unit ?? '~')) || a.name.localeCompare(b.name));
}

// The character that plays a class: one of this build first, then the highest
// level, then by name. `others` are the rest of that class.
export function characterFor(roster, cls) {
  const of = roster.filter((c) => c.unit === cls)
    .sort((a, b) => (b.snapshotsOnBuild > 0) - (a.snapshotsOnBuild > 0) || (b.level ?? -1) - (a.level ?? -1) || a.name.localeCompare(b.name));
  return { character: of[0] ?? null, others: of.slice(1) };
}

// WHERE A PIECE COMES FROM, for a character: worn or carried (`owned`: no
// row says what the bank holds, so a piece seen nowhere is `owned: null`,
// never false); else the cheapest offer the acquisition record calls
// spendable (a currency earned in play, a premium read that names the premium
// one); else why it cannot be planned - sold only for a currency no budget may
// hold, or on no offer.
export function obtainOf(itemId, { acquisition = null, owns = null } = {}) {
  if (owns && owns.includes(itemId)) return { owned: true };
  const offers = (acquisition?.offers ?? []).filter((o) => o.item === itemId);
  const total = (o) => (o.price ?? []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
  const spendable = offers.filter((o) => o.spendable).sort((a, b) => (a.price?.length ?? 0) - (b.price?.length ?? 0) || total(a) - total(b));
  if (spendable.length) {
    const o = spendable[0];
    return {
      owned: null,
      offer: { merchant: o.merchant, merchantName: o.merchantName ?? null, arrives: o.arrives?.level ?? null, conditions: o.conditions ?? null },
      cost: (o.price ?? []).map((c) => ({ currency: c.currency, name: c.name ?? c.currency, amount: c.amount })),
      others: spendable.length - 1,
    };
  }
  const open = offers.filter((o) => o.open);
  const premium = open.filter((o) => (o.price ?? []).some((c) => c.premium));
  if (premium.length) {
    const names = [...new Set(premium.flatMap((o) => o.price.filter((c) => c.premium).map((c) => c.name ?? c.currency)))];
    return { owned: null, blocked: `sold only for ${names.join(', ')}, the premium currency (bought with money) - never a budget` };
  }
  if (open.length) {
    return { owned: null, blocked: `on offer, and in nothing a session may spend (${open[0].why ?? 'no price this build lets the bench read'})` };
  }
  const st = acquisition?.items?.[itemId];
  const kinds = st?.kinds?.length ? st.kinds.join(', ') : null;
  return { owned: null, blocked: kinds ? `on no offer on this build - it comes from ${kinds}: the session waits until a character holds one`
    : 'on no offer on this build, and no source the reader names: the session waits until a character holds one' };
}

// The `bench verify` call that judges a session. What only the session can
// give - the capture it was recorded in, the window it was played in, where to
// write - stands in angle brackets.
export function verifyCall({ character = null, cls, target = null, priceAs = null, split = false, window = false }) {
  return ['bench verify', `--character ${character ?? '<the character>'}`, `--class ${cls}`, '--capture <the log the session is in>',
    ...(target ? [`--target ${target}`] : []), ...(priceAs ? [`--price-as ${priceAs}`] : []), ...(split ? ['--split'] : []),
    ...(window ? ['--window <its first ms>..<its last ms>'] : []), '--json <file>'].join(' ');
}

// WHERE AN OWED ITEM IS PLAYED. The ledger names an item's host as the drift
// reached it (drift.mjs skillReach, flattened into `host`: "class Rogue",
// "Warrior talent tree > Warrior_Talent_X", "item SparkCube > ...", "unit X
// ("name")"), and its needs. Read here by the roots that reader writes, and
// what this reader does not know is said, never guessed: { to, ... } with to
//   'session'   a class plays it: cls (or classes), and the item, talent or
//               class it hangs on
//   'boss'      a boss's row moved: re-measured in the class's boss fight
//   'dummy'     the training dummy's row moved
//   'reference' a server-only rule: the build's standing boss fights
//   'bake'      a SHEET item: the login bake checks it (tools/bake-diff.mjs)
//   'model'     a re-read, no session
//   'world'     a world mob: nothing is planned there (the owner's rule)
//   'unplaced'  the planner cannot tell where: why
export function placeItem(e, { cdb, cat, bosses = new Map() } = {}) {
  if (e?.kind === 'server-only') return { to: 'reference' };
  if (e?.needs === 'sheet') return { to: 'bake' };
  if (e?.needs === 'model') return { to: 'model' };
  if (e?.needs !== 'in-game') return { to: 'none' };
  const classes = cat?.classes ?? [];
  const isClass = (u) => classes.some((c) => c.unit === u);
  let unitRow = null;
  try { unitRow = cdb?.byId('unit').get(e.id) ?? null; } catch { unitRow = null; }
  if (unitRow && /^unit-|^target-/.test(String(e.kind))) {
    if (e.id === 'Dummy') return { to: 'dummy', unit: e.id };
    if (bosses.has(e.id)) return { to: 'boss', unit: e.id };
    if (isClass(e.id)) return { to: 'session', classes: [e.id], hangs: { class: e.id } };
    const host = String(e.host ?? '');
    if (/^item |^class |talent tree/.test(host)) {
      // A player's summon: played where its summoner is.
      return placeHost(e, host, { cat, isClass });
    }
    return { to: 'world', unit: e.id };
  }
  const host = String(e.host ?? '');
  if (!host) return { to: 'unplaced', why: 'it names no host - what grants it is not known to the planner' };
  return placeHost(e, host, { cat, isClass });
}
function placeHost(e, host, { cat, isClass }) {
  const [root, ...hops] = host.split(' > ');
  let m;
  if ((m = /^class (\S+)$/.exec(root)) && isClass(m[1])) return { to: 'session', classes: [m[1]], hangs: { class: m[1] } };
  if ((m = /^unit (\S+), inherited by class (\S+)$/.exec(root))) {
    return { to: 'session', classes: (cat?.classes ?? []).map((c) => c.unit), hangs: { base: m[1] }, every: true };
  }
  if ((m = /^(\S+) talent tree$/.exec(root)) && isClass(m[1])) {
    const talent = hops.find((h) => /^[A-Za-z0-9_]+$/.test(h)) ?? e.id;
    return { to: 'session', classes: [m[1]], hangs: { talent } };
  }
  if ((m = /^item (\S+)$/.exec(root))) {
    const it = cat?.itemById?.get(m[1]);
    if (!it) return { to: 'unplaced', why: `it hangs on item ${m[1]}, which is no combat gear (no slot a hero wears it in): no session of the dummy measures it` };
    const can = (cat.classes ?? []).filter((c) => cat.usableBy(it, c.aptitude)).map((c) => c.unit);
    if (!can.length) return { to: 'unplaced', why: `it hangs on item ${m[1]}, which no class may wear` };
    return { to: 'session', classes: can, hangs: { item: m[1] } };
  }
  return { to: 'unplaced', why: `it hangs on ${root}, a host this planner does not place yet` };
}

// What a talent costs to take: the points its tier needs at lower tiers of
// its branch, and its own (talents.mjs talentRules: tierThreshold, pointsAt),
// and the level that gives them. Null when the class's trees do not hold it.
export function talentNeed(rules, cls, talent) {
  let node = null;
  try { node = rules?.treeFor(cls)?.byId?.get(talent) ?? null; } catch { node = null; }
  if (!node) return null;
  const points = (node.tier > 0 ? rules.tierThreshold(node.tier) : 0) + 1;
  const gate = rules.gateOf?.(talent) ?? { open: null };
  return { talent, tier: node.tier, points, level: rules.unlockLevel + points - 1, gate };
}

// A dummy check whose every hook answers a blow taken or a block (skills.mjs
// foeGating) needs a foe that attacks: the dummy never does.
export function needsAttacker(script, foeGating) {
  const g = foeGating(script);
  return !!g && !g.mixed;
}

/**
 * The plan. Pure: every reading is handed in.
 *
 *   install     { build, branch, verdict, why }: installIdentity's
 *   protocols   loadProtocols' result
 *   hashOf      path -> the hash this install's data holds (premiseHashOf)
 *   roster      rosterOf's characters; `captureName` the file they were read
 *               off (null: none read), `capturePath` the path a verify call
 *               names it by (its name, when not given), `captureWhy` why
 *               none was read
 *   owed        the ledger's items (drift.mjs owedItems().items), or null when
 *               there is no ledger; `ledgerWhy` what to say then
 *   serverRules the server-only rules the build cites (qualified names), for
 *               a build with no ledger: what the standing sessions stand for
 *   acquisition acquisitionRecord for the server the install plays on
 *   rules       talentRules(cdb)
 *   cat, cdb    the catalog and the data
 *   bosses      bossUnits(cdb)
 *   bar         verify.mjs ACCURACY_BAR where this tree has one, else null
 *   foeGating   skills.mjs foeGating
 */
export function planSessions({
  install = {}, protocols = { protocols: [] }, hashOf = () => undefined, roster = [], captureName = null, capturePath = null, captureWhy = null,
  owed = null, ledgerWhy = null, serverRules = [], acquisition = null, rules = null, cat = null, cdb = null, bosses = new Map(),
  bar = null, foeGating = () => null,
} = {}) {
  const sessions = [], readingOnly = [], stale = [], elsewhere = [], closed = [], unplaced = [], inHand = [], noCharacter = [];
  // What the standing boss fights stand for: the server-only rules owed.
  const owesServer = owed ? owed.filter((x) => x.kind === 'server-only' && x.state === 'open').map((x) => x.id) : serverRules;
  const classes = (cat?.classes ?? []).map((c) => c.unit);
  const levelOf = (c) => c?.level ?? null;
  const bossNames = (prefer = []) => {
    const names = [...new Set([...prefer.filter((u) => bosses.has(u)), ...bosses.keys()])];
    return names.map((u) => ({ unit: u, name: bosses.get(u) }));
  };
  const seenBosses = [...new Set(roster.flatMap((c) => c.bossHits.map((b) => b.unit)))];
  const itemRow = (id) => cat?.itemById?.get(id) ?? null;
  // (A skill's name by the client's own text rule - src/cdb.mjs skillNameOrNull -
  // so a name written with a token or a link reads as the game shows it.)
  const skillName = (id) => { try { return cdb ? skillNameOrNull(cdb, id) : null; } catch { return null; } };
  const unitName = (id) => { try { return cdb?.byId('unit').get(id)?.texts?.name ?? null; } catch { return null; } };

  // The checks a session makes before it is planned: what the character must
  // reach (level, talent points), wear and hold, and what holding it costs.
  const gateAndObtain = (who, { wear = [], take = [], cls }) => {
    const blocked = [], obtain = [];
    for (const w of wear) {
      const it = itemRow(w.item);
      if (!it) { blocked.push(`${w.item} is no piece a hero wears on this build`); continue; }
      if (!cat.usableBy(it, (cat.classes.find((c) => c.unit === cls) ?? {}).aptitude)) blocked.push(`a ${cls} cannot wear ${it.name} (${w.item})`);
      if (it.minLevel != null && who && who.level != null && it.minLevel > who.level) {
        blocked.push(`${it.name} (${w.item}) is worn from level ${it.minLevel}, and ${who.name} is ${who.level} - by reading only until the owner levels ${who.name} to ${it.minLevel}`);
      }
      const o = obtainOf(w.item, { acquisition, owns: who?.owns ?? null });
      if (o.blocked && !o.owned) blocked.push(`${it.name} (${w.item}): ${o.blocked}`);
      if (!o.owned) obtain.push({ item: w.item, name: it.name, ...o });
    }
    for (const t of take) {
      const need = talentNeed(rules, cls, t.talent);
      if (!need) { blocked.push(`${t.talent} is no talent of the ${cls} on this build`); continue; }
      if (need.gate?.open === false) blocked.push(`${t.talent} cannot be taken on this build (${need.gate.why})`);
      else if (who?.level != null && need.level > who.level) {
        blocked.push(`${t.talent} is tier ${need.tier}: ${need.points} points, which level ${need.level} gives - ${who.name} is ${who.level}; by reading only until the owner levels ${who.name} to ${need.level}`);
      }
    }
    const cost = {};
    for (const o of obtain) for (const c of o.cost ?? []) {
      const k = c.currency;
      cost[k] = { currency: k, name: c.name, amount: (cost[k]?.amount ?? 0) + (Number(c.amount) || 0) };
    }
    return { blocked, obtain, cost: Object.values(cost) };
  };

  // --- the protocols -------------------------------------------------------
  for (const p of protocols.protocols ?? []) {
    if (p.closed) { closed.push({ protocol: p.id, closed: p.closed }); continue; }
    if (p.branch != null && p.branch !== (install.branch ?? null)) {
      elsewhere.push({ protocol: p.id, title: p.title ?? p.id, branch: p.branch, why: `for the ${p.branch} branch, and this install is ${install.branch ? `the ${install.branch} branch's` : 'of a branch nothing names'}` });
      continue;
    }
    const pre = premiseState(p, hashOf, { hashVersion: protocols.hashVersion ?? HASH_VERSION });
    if (pre.state === 'moved') {
      stale.push({ protocol: p.id, title: p.title ?? p.id, written: p.written ?? null, moved: pre.moved,
        why: `what it was written against moved since build ${p.written?.build ?? '?'}: ${pre.moved.map((m) => `${m.at.join('.')} ${m.now == null ? 'gone' : 'changed'}`).join(', ')} - re-write it against the rows as they are` });
      continue;
    }
    const playedBy = p.per === 'class' ? classes : [p.class];
    for (const cls of playedBy) {
      if (!classes.includes(cls)) {
        unplaced.push({ protocol: p.id, class: cls, why: `${cls} is no playable class on this build` });
        continue;
      }
      const { character: who, others } = characterFor(roster, cls);
      if (!who) {
        noCharacter.push({ protocol: p.id, title: p.title ?? p.id, kind: p.kind, class: cls,
          why: `no character of the ${cls} class is known (${captureName ? `the capture ${captureName} names none, nor does a modkit dump` : captureWhy ?? 'no capture was read'})` });
        continue;
      }
      const base = {
        id: p.per === 'class' ? `${p.id}:${cls}` : p.id, protocol: p.id, title: p.title ?? p.id, kind: p.kind,
        optional: !!p.optional || p.kind === 'dummy', class: cls,
        character: { name: who.name, level: levelOf(who), snapshot: who.snapshot },
        ...(others.length ? { alsoOfClass: others.map((c) => c.name) } : {}),
        why: p.why, premise: pre.state === 'none' ? null : { state: pre.state, unchecked: pre.unchecked, written: p.written ?? null },
      };
      // Bosses first: a boss fight a snapshot of this build already covers is
      // in hand - judged, not played again.
      if (p.kind === 'boss' && who?.bossHits?.length) {
        const b = who.bossHits[0];
        inHand.push({ ...base, on: { boss: b.unit, name: b.name, hits: b.hits, all: who.bossHits },
          judge: { command: verifyCall({ character: who.name, cls, target: b.unit, split: !!p.judge?.split }).replace('<the log the session is in>', capturePath ?? captureName ?? '<the log>'), lines: p.judge?.lines ?? [], bar } });
        continue;
      }
      const g = gateAndObtain(who, { wear: p.wear ?? [], take: p.take ?? [], cls });
      const on = p.kind === 'boss'
        ? { boss: true, choices: bossNames(seenBosses).slice(0, 4), of: bosses.size }
        : { unit: p.on.unit, name: unitName(p.on.unit) ?? p.on.unit, ...(p.on.count ? { count: p.on.count } : {}) };
      const s = {
        ...base,
        wear: (p.wear ?? []).map((w) => ({ ...w, name: itemRow(w.item)?.name ?? w.item, skillNames: (w.skills ?? []).map((k) => skillName(k) ?? k) })),
        take: (p.take ?? []).map((t) => ({ ...t, name: skillName(t.talent) ?? t.talent })),
        press: (p.press ?? []).map((x) => ({ ...x, name: skillName(x.skill) ?? x.skill })),
        on, for: p.for ?? null, read: p.read ?? [],
        obtain: g.obtain, cost: g.cost,
        judge: {
          command: verifyCall({ character: who?.name ?? null, cls, target: p.judge?.target ?? (p.kind === 'dummy' ? p.on.unit : '<the boss>'),
            priceAs: p.judge?.priceAs ?? null, split: !!p.judge?.split, window: p.kind === 'dummy' }),
          lines: p.judge?.lines ?? [], bar,
        },
        ...(p.kind === 'boss' && owesServer.length ? { standsFor: owesServer } : {}),
      };
      if (g.blocked.length) { readingOnly.push({ ...s, why: g.blocked.join('; ') }); continue; }
      sessions.push(s);
    }
  }

  // --- the ledger ----------------------------------------------------------
  const counts = { inGame: 0, sheet: 0, model: 0, server: 0, world: 0, placed: 0 };
  const groups = new Map();
  const bossItems = [], dummyItems = [];
  for (const e of (owed ?? []).filter((x) => x.state === 'open')) {
    const at = placeItem(e, { cdb, cat, bosses });
    if (at.to === 'reference') { counts.server++; continue; }
    if (at.to === 'bake') { counts.sheet++; continue; }
    if (at.to === 'model') { counts.model++; continue; }
    if (at.to === 'none') continue;
    counts.inGame++;
    if (at.to === 'world') { counts.world++; unplaced.push({ item: e.key ?? `${e.kind}:${e.id}`, why: `unit ${e.id}${unitName(e.id) ? ` ("${unitName(e.id)}")` : ''} is a world mob - nothing is planned on one (the owner's rule: bosses first, the dummy optional, no world mobs)` }); continue; }
    if (at.to === 'unplaced') { unplaced.push({ item: e.key ?? `${e.kind}:${e.id}`, why: at.why }); continue; }
    if (at.to === 'boss') { bossItems.push({ key: e.key ?? `${e.kind}:${e.id}`, unit: at.unit }); continue; }
    if (at.to === 'dummy') { dummyItems.push(e.key ?? `${e.kind}:${e.id}`); continue; }
    // A class plays it: the one with a character, of those that may.
    const cands = at.classes.filter((c) => characterFor(roster, c).character);
    const cls = cands[0] ?? at.classes[0];
    let script = null;
    try { script = cdb?.byId('skill').get(e.id)?.script ?? null; } catch { script = null; }
    const attacker = script ? needsAttacker(script, foeGating) : false;
    const hang = at.hangs.item ? `item ${at.hangs.item}` : at.hangs.talent ? `talent ${at.hangs.talent}` : at.hangs.class ? `class ${at.hangs.class}` : `every class (${at.hangs.base})`;
    const key = `${cls}|${hang}|${attacker ? 'attacker' : 'dummy'}`;
    const grp = groups.get(key) ?? groups.set(key, { cls, hangs: at.hangs, hang, attacker, items: [] }).get(key);
    grp.items.push({ key: e.key ?? `${e.kind}:${e.id}`, id: e.id, name: skillName(e.id) });
    counts.placed++;
  }
  for (const grp of groups.values()) {
    const { character: who } = characterFor(roster, grp.cls);
    if (!who) {
      noCharacter.push({ items: grp.items.map((x) => x.key), title: `owed in-game items on ${grp.hang}`, kind: grp.attacker ? 'boss' : 'dummy', class: grp.cls,
        why: `no character of the ${grp.cls} class is known` });
      continue;
    }
    const wear = grp.hangs.item ? [{ item: grp.hangs.item }] : [];
    const take = grp.hangs.talent ? [{ talent: grp.hangs.talent }] : [];
    const g = gateAndObtain(who, { wear, take, cls: grp.cls });
    const s = {
      id: `owed:${grp.cls}:${grp.hang.replace(/\s+/g, '-')}${grp.attacker ? ':boss' : ''}`, protocol: null, title: `owed in-game items on ${grp.hang}`,
      kind: grp.attacker ? 'boss' : 'dummy', optional: !grp.attacker, class: grp.cls,
      character: { name: who.name, level: levelOf(who), snapshot: who.snapshot },
      why: grp.attacker ? 'each hook of theirs answers a blow taken or a block, which the dummy never deals: a boss fight measures them' : 'what an acceptance left owed on this host, to be measured on this build',
      items: grp.items.map((x) => x.key),
      wear: wear.map((w) => ({ ...w, name: itemRow(w.item)?.name ?? w.item })),
      take: take.map((t) => ({ ...t, name: skillName(t.talent) ?? t.talent })),
      press: [], use: grp.items.map((x) => ({ skill: x.id, name: x.name ?? x.id })),
      on: grp.attacker ? { boss: true, choices: bossNames(seenBosses).slice(0, 4), of: bosses.size } : { unit: 'Dummy', name: unitName('Dummy') ?? 'Dummy' },
      for: grp.attacker ? { kill: true } : { seconds: 120 },
      read: grp.items.map((x) => ({ event: 'inflict', skill: x.id })),
      obtain: g.obtain, cost: g.cost,
      judge: { command: verifyCall({ character: who?.name ?? null, cls: grp.cls, target: grp.attacker ? '<the boss>' : 'Dummy', priceAs: grp.attacker ? null : 'Dummy', split: grp.attacker, window: !grp.attacker }),
        lines: grp.items.map((x) => x.id), bar },
    };
    if (g.blocked.length) readingOnly.push({ ...s, why: g.blocked.join('; ') });
    else sessions.push(s);
  }
  // A boss's or the dummy's row moved: re-measured in the sessions already on
  // it - every boss fight of this build, every dummy session.
  for (const s of [...sessions, ...inHand]) {
    if (s.kind === 'boss' && bossItems.length) s.remeasures = bossItems.filter((b) => s.on?.boss === true || s.on?.boss === b.unit).map((b) => b.key);
    if (s.kind === 'dummy' && dummyItems.length) s.remeasures = dummyItems;
  }

  // Bosses first, the dummy after; required before optional.
  const rank = (s) => (s.kind === 'boss' ? 0 : 1) * 2 + (s.optional ? 1 : 0);
  sessions.sort((a, b) => rank(a) - rank(b) || String(a.class).localeCompare(String(b.class)) || a.id.localeCompare(b.id));
  const sum = (list) => {
    const m = new Map();
    for (const s of list) for (const c of s.cost ?? []) m.set(c.currency, { currency: c.currency, name: c.name, amount: (m.get(c.currency)?.amount ?? 0) + c.amount });
    return [...m.values()];
  };
  const required = sessions.filter((s) => !s.optional);
  const optional = sessions.filter((s) => s.optional);
  const plan = {
    v: 1,
    install: { build: install.build ?? null, branch: install.branch ?? null, verdict: install.verdict ?? null },
    capture: captureName, ...(captureWhy ? { captureWhy } : {}),
    characters: roster.map((c) => ({ name: c.name, class: c.unit, named: c.named, level: c.level, from: c.from, snapshot: c.snapshot, snapshotsOnBuild: c.snapshotsOnBuild, bossHits: c.bossHits, ...(c.dump ? { dump: c.dump } : {}) })),
    ledger: owed ? { open: (owed ?? []).filter((x) => x.state === 'open').length, ...counts } : { none: ledgerWhy ?? 'no ledger' },
    standsFor: owesServer, standsForFrom: owed ? 'ledger' : 'fingerprint',
    bar,
    sessions, inHand, readingOnly, noCharacter, stale, elsewhere, unplaced, closed,
    ...(protocols.error ? { protocolsError: protocols.error } : {}), ...(protocols.invalid?.length ? { invalidProtocols: protocols.invalid } : {}),
    cost: { required: sum(required), optional: sum(optional), premium: 'never: no session spends the premium currency or anything bought with money' },
  };
  plan.ask = askOf(plan);
  return plan;
}

const costWords = (cost) => (cost.length ? cost.map((c) => `${c.amount} ${c.name ?? c.currency}`).join(' + ') : 'nothing');
const who = (s) => (s.character ? s.character.name : `a ${s.class}`);

// THE ONE QUESTION the plan needs of the owner: the go for this build's
// sessions, with what they spend. None when nothing waits on the owner.
export function askOf(plan) {
  const build = `build ${plan.install.build ?? '?'}${plan.install.branch ? ` (${plan.install.branch})` : ''}`;
  const req = plan.sessions.filter((s) => !s.optional);
  const opt = plan.sessions.filter((s) => s.optional);
  if (!req.length && !opt.length) {
    return { question: null, text: plan.inHand.length ? 'Nothing to ask: every session the plan holds on this build is already in the capture, to be judged.' : 'Nothing to ask: no session is planned on this build.' };
  }
  const list = (xs) => xs.map((s) => `${who(s)} ${s.kind === 'boss' ? 'one boss fight' : s.title}`).join('; ');
  // A piece seen nowhere may be in the bank: the cost is what it comes to at most.
  const spend = (c) => (c.length ? `spending up to ${costWords(c)}, all earned in play` : 'spending nothing');
  const parts = [];
  if (req.length) parts.push(`${list(req)} (${spend(plan.cost.required)})`);
  // Up to two optional checks are named; more are counted (SESSIONS lists them).
  const optWords = opt.length > 2 ? `the ${opt.length} checks SESSIONS marks optional` : list(opt);
  if (opt.length) parts.push(`${req.length ? 'and, if you like, on the training dummy: ' : 'on the training dummy, if you like: '}${optWords} (${spend(plan.cost.optional)})`);
  const question = `Will you play these on ${build}: ${parts.join('; ')}?`;
  return { question, text: question };
}

// The short summary `bench sessions` prints. `f` is format.mjs (bold, dim, warn).
export function summaryLines(plan, f) {
  const out = [];
  const id = (s) => `${s.character ? `${s.character.name} (${s.class}${s.character.level != null ? `, level ${s.character.level}` : ''})` : `${s.class}: no character known`}`;
  out.push(`install    build ${plan.install.build ?? '?'}${plan.install.branch ? ` from the ${plan.install.branch} branch` : ''} - ${plan.install.verdict ?? 'unknown'}`);
  const chars = plan.characters.map((c) => `${c.name} ${c.class ?? (c.named.length > 1 ? `(${c.named.join('/')}?)` : '(class unknown)')}${c.level != null ? ` ${c.level}` : ''}${c.snapshot && !c.snapshot.onThisBuild ? ' (no snapshot of this build)' : ''}`);
  out.push(`characters ${chars.length ? chars.join(', ') : 'none known'}${plan.capture ? f.dim(` - off ${plan.capture}`) : plan.captureWhy ? f.warn(` - ${plan.captureWhy}`) : ''}`);
  out.push(`owed       ${plan.ledger.none ? f.dim(plan.ledger.none) : `${plan.ledger.inGame} in-game item${plan.ledger.inGame === 1 ? '' : 's'} open in model/worklog.json (${plan.ledger.placed} placed in sessions), ${plan.ledger.sheet} SHEET (the login bake's), ${plan.ledger.model} model, ${plan.ledger.server} server-only`}`);
  out.push(`bar        ${plan.bar ? `each line within ${(100 * plan.bar.perHit).toFixed(1)}% a hit at ${Math.round(100 * plan.bar.confidence)}%${plan.bar.provisional ? ' (provisional)' : ''}` : f.warn('this tree\'s verify holds no line to a bar: what it says of a session settles nothing but provisionally')}`);
  const block = (title, list, line) => {
    if (!list.length) return;
    out.push('');
    out.push(f.bold(`${title}  ${list.length}`));
    for (const s of list) out.push(...line(s));
  };
  block('JUDGE FROM THE CAPTURE', plan.inHand, (s) => [
    `  ${id(s)}: ${s.title} - ${s.on.hits} hits on ${s.on.name}${s.on.name !== s.on.boss ? ` (${s.on.boss})` : ''} recorded on this build`,
    f.dim(`    ${s.judge.command}`),
  ]);
  block('SESSIONS', plan.sessions, (s) => {
    const lines = [`  ${s.optional ? f.dim('(optional) ') : ''}${id(s)}: ${s.title}`];
    const on = s.on.boss ? `a boss (${s.on.choices.map((b) => b.name).join(', ')}${s.on.of > s.on.choices.length ? `, or any of the ${s.on.of} the data names` : ''})`
      : `${s.on.name}${s.on.count ? ` (${s.on.count} of them standing)` : ''}`;
    const wear = (s.wear ?? []).map((w) => `${w.name}${w.skillNames?.length ? ` with ${w.skillNames.join(', ')}` : ''}`);
    const take = (s.take ?? []).map((t) => t.name);
    const press = (s.press ?? []).map((x) => `${x.name}${x.times ? ` x${x.times}` : ''}${x.until ? ` until ${x.until}` : ''}`);
    lines.push(`    on ${on}${s.for?.seconds ? ` for ${s.for.seconds} s` : s.for?.kill ? ', one fight to the kill' : ''}; wear ${wear.length ? wear.join(', ') : 'what the character wears'}`
      + `${take.length ? `; take ${take.join(', ')}` : ''}; press ${press.length ? press.join(', ') : s.use?.length ? `what uses ${s.use.map((u) => u.name).join(', ')}` : 'the character\'s own rotation'}`);
    for (const o of s.obtain ?? []) if (o.offer) lines.push(`    obtain ${o.name}, unless it is held where no snapshot looks (the bank): ${o.offer.merchantName ?? o.offer.merchant} (${o.offer.merchant}) sells it for ${costWords(o.cost)}`);
    lines.push(f.dim(`    judge: ${s.judge.command}${s.judge.lines.length ? ` - lines ${s.judge.lines.join(', ')}` : ''}`));
    return lines;
  });
  block('BY READING ONLY', plan.readingOnly, (s) => [`  ${id(s)}: ${s.title} - ${s.why}`]);
  block('NO CHARACTER', plan.noCharacter, (s) => [f.dim(`  ${s.class}: ${s.title} - ${s.why}`)]);
  block('NOT ON THIS BRANCH', plan.elsewhere, (s) => [f.dim(`  ${s.title} (${s.protocol}) - ${s.why}`)]);
  block('STALE', plan.stale, (s) => [f.warn(`  ${s.title} (${s.protocol}) - ${s.why}`)]);
  block('NOT PLACED', plan.unplaced, (s) => [f.dim(`  ${s.item ?? s.protocol}: ${s.why}`)]);
  if (plan.protocolsError) out.push(f.warn(`docs/protocols.json ${plan.protocolsError}`));
  for (const x of plan.invalidProtocols ?? []) out.push(f.warn(`docs/protocols.json: ${x.id ?? '(no id)'} is set aside - ${x.why}`));
  if (plan.standsFor?.length) {
    const whose = plan.standsForFrom === 'ledger' ? 'server-only rules model/worklog.json holds owed'
      : 'server-only stubs the accepted model cites (model/fingerprint.json)';
    out.push(f.dim(`\nThe boss fights of this build stand for the ${plan.standsFor.length} ${whose} - ${plan.standsFor.slice(0, 3).join(', ')}${plan.standsFor.length > 3 ? ', ...' : ''}: nothing offline checks them.`));
  }
  out.push('');
  out.push(f.bold(plan.ask.text));
  return out;
}
