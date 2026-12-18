// ---------------------------------------------------------------------------
// inventory.mjs - turn the modkit's character dumps into a loadout.
//
// The HLX modkit writes two files per character into the game directory:
//
//   farever-inventory-<Name>.json   { character, bankSlots, equipped[], bank[], bags[] }
//   farever-jobs-<Name>.json        { character, jobs[], runes[] }
//
// An entry is `{kind, level, upgrade, rarity, count, class}` where `kind` is the
// CastleDB item id, `upgrade` is the star count, and `rarity` is an INDEX into
// the modkit's own list (Common, Uncommon, Rare, Epic, Legendary) - set for a
// weapon, which is the only thing that rolls one, and -1 for everything else.
//
// A modkit built for the Infusion update writes four more keys on every gear
// entry, and these are the spelling the whole bench uses - loadout, --json,
// the pin grammar, the capture snapshot:
//
//   infusion      the InfusionPassive skill id infused into the piece, or null
//   infusionStat  the attribute id its infusion bonus rolled, or null (the
//                 game's field is `infusionBonusStat`; that name is accepted
//                 on the way in)
//   prismatic     the Prismatic item flag: true, false, or null when the flags
//                 object could not be read
//   flawless      the Flawless item flag, same three values
//
// This is the only path in the bench that produces a build nobody chose: the
// character as actually equipped, which is what a capture recorded and
// therefore the only build a capture can verify against. Everything else -
// `optimize`, `rank`, a questlog URL - describes a build somebody wants.
//
// What the dump does NOT carry is as important as what it does. There is no
// socket or enchant content, no talent selection, and no active consumable, so
// a loadout built from it is the character's GEAR and nothing else. Those gaps
// are named on the returned object rather than silently defaulted, because a
// verify run that quietly assumes empty sockets will read the difference as a
// model error.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { emptyLoadout, infusionSets } from './loadout.mjs';
import { unreadFields } from './capture.mjs';

// A WEAPON SKILL'S RANK decides whole hooks - a script that opens `if (rank
// >= 3)` is invisible below it. The dump records none, and a snapshot only
// from probe v21 on (snap_wrank, every rank the hero holds: capture.mjs
// `weaponRanks`, which verify prices). The game answers 1 for a skill the character has
// no entry for (Progress.getWeaponSkillRank@9384 reads the weapon-skill map
// alone and returns 1 when it has none; its caller, Progress.getSkillRank,
// raises that to a reputation's rank where one grants more, and floors it at
// 1). Ranks are kept per SKILL, not per
// weapon: a weapon whose skills this character holds no rank for is rank 1
// on them, and a bought copy of a weapon keeps the ranks its skills already
// hold. The rank the bench prices instead is a choice - said in
// charsheet.mjs's words for the same gap, with the rank that applies and
// where it came from.
//
//   rank     { value, from }: from 'flag' (a typed --rank), 'build' (a
//            --build file's), 'sheet' (an imported sheet's) or 'default'
//   lead     what the source says of ranks: a dump records none; a snapshot
//            holds no rank in a field this bench reads - which is not the
//            same as recording none
//   unread   what a snapshot carries that nothing here reads, name -> rows:
//            its row kinds (capture.mjs `unread`) and the fields of the rows
//            it does read ('snap_wskill rank', capture.mjs unreadFields) - a
//            newer probe's rows or fields may hold the rank, so they are
//            named beside it
export function rankGap(rank, { lead = 'weapon-skill ranks are not recorded', unread = null } = {}) {
  const v = rank?.value != null ? ` (${rank.value})` : '';
  const applies = rank?.from === 'flag' ? `--rank ${rank.value} applies`
    : rank?.from === 'build' ? `the --build file's rank${v} applies`
      : rank?.from === 'sheet' ? `the imported sheet's rank${v} applies`
        : `the bench's default rank${v} applies`;
  const kinds = Object.entries(unread ?? {});
  return `${lead} - ${applies}`
    + (kinds.length ? ` - the snapshot carries what it does not read (${kinds.map(([k, n]) => `${k} ${n}`).join(', ')}), which may hold one` : '');
}

// What a snapshot carries that nothing here reads, as rankGap's `unread`: its
// row kinds, then each field of a row it reads ('snap_wskill rank') - the
// snap_gear keys left out, which the gear-keys gap names on its own.
export function unreadNamed(snap) {
  const out = { ...(snap?.unread ?? {}) };
  for (const [kind, fields] of Object.entries(unreadFields(snap, { gearKeys: false }))) {
    for (const [f, n] of Object.entries(fields)) out[`${kind} ${f}`] = n;
  }
  return out;
}

// A loadout from a capture's own build snapshot, which is strictly better
// evidence than the login-time dump: it was written while the damage rows were
// being written, and it carries the talents the dump has no field for.
//
// The gear list arrives as item ids in equipment order, exactly as the dump's
// does, so slot assignment is shared. What is new is `talents`, which the
// caller can hand to the model, and `attrs` - the hero's live sheet, which is
// what a stat-level disagreement should be checked against rather than
// re-derived.
export function fromSnapshot(cat, snap, { level = null, unit = null, rank = null } = {}) {
  const dumpish = {
    character: snap.actor,
    inventory: {
      equipped: (snap.gear ?? []).map((g) => ({
        kind: g.kind,
        // `level` is the item's own level, the same number the modkit dump
        // reports - 25 on Emsey's daggers. `ilevel` is a different scale
        // entirely (280 on the same daggers) and feeding it here priced a
        // level-25 build at 9e17 dps. The snapshot carries both; only one of
        // them is what the catalog means by a level.
        level: g.level ?? 0,
        upgrade: g.upgrade ?? 0,
        // The ROLLED rarity, which is emphatically not the authored one - this
        // line used to discard it on the assumption that they agreed.
        // Daggers_Demondash is authored Rare and Emsey's instance is Epic, and
        // that costs twice: Rare's iLevelBonus is 10 against Epic's 30, so the
        // weapon comes out two effective levels light and every stat line on it
        // with it; and Rare permits three upgrades against Epic's four, so a
        // four-star instance silently loses its fourth.
        rarity: g.rarity ?? null,
        // The Flawless flag was parsed by capture.mjs and dropped here, so a
        // flawless piece verified one Item_FlawlessILevelBonus short.
        flawless: !!g.flawless,
        // The infusion fields, when the probe wrote them. Key PRESENCE is the
        // signal - a snapshot from a probe that predates them must read as
        // "not recorded", never as "not infused".
        ...('infusion' in g ? { infusion: g.infusion } : {}),
        ...('infusionStat' in g ? { infusionStat: g.infusionStat } : {}),
        ...('prismatic' in g ? { prismatic: g.prismatic } : {}),
      })),
    },
    // Runes are not in the snapshot - the class has to come from somewhere, so
    // an explicit --class wins and otherwise the caller supplies the dump's.
    jobs: null,
  };

  const built = toLoadout(cat, dumpish, { level: level ?? snap.level ?? null, unit });

  // A talent id is a `skill` row like any other, so one that does not resolve is
  // not a talent. This is not fussiness: the first probe build could not reach
  // into hxbit's map proxy and reported the proxy's own struct fields, so a
  // capture on disk contains talents named `map`, `obj` and `bit`. Feeding those
  // to the model would be worse than having no talents at all, because the model
  // would look them up, miss, and carry on.
  const talents = [];
  const rejected = [];
  for (const t of snap.talents ?? []) {
    if (t?.id && cat.cdb.has('skill', t.id)) talents.push(t);
    else if (t?.id) rejected.push(t.id);
  }

  built.talents = talents;
  // And into the loadout the engine actually scores. A talent tree node is
  // keyed by its skill id - `Rogue_Talent_VirulentMagic` - which is exactly
  // what the snapshot reports, so this is the whole wiring. Capturing talents
  // and not handing them over would leave them in the MISSING column looking
  // like a coverage hole, which is the opposite of what they now are.
  built.loadout.talents = Object.fromEntries(
    talents.filter((t) => t.rank > 0).map((t) => [t.id, t.rank])
  );
  built.arsenals = snap.arsenals ?? [];
  // The slotted WEAPON skills, when the capture is new enough to carry them
  // (probe v4's snap_wskill). This is the one build fact nothing else records
  // - the dump has only the item, and the arsenal pool makes even the weapon
  // passive a choice - so without it the plan's default selection stands and
  // a companion hook on an unslotted-by-default passive (Gash's) never
  // prices. Only ids the catalog recognises are handed over; the rest are
  // named in gaps like every other unresolvable row.
  if (snap.weaponSkills && Object.keys(snap.weaponSkills).length) {
    built.loadout.skills ??= {};
    // The probe keys by the WEAPON'S ITEM KIND (HeroSpecialization.arsenals
    // is per weapon, not per hand); only selections for weapons actually WORN
    // reach the loadout - the rest are owned arsenals sitting in the bag.
    // And NOT the mainhand: a weapon in the main slot grants everything it
    // has, and its arsenals entry is dormant state from when it sat in the
    // arsenal - Emsey's mainhand entry lists one skill while the capture
    // shows Skill2 pressed live, so honouring it made a pressed skill
    // MISSING. The selection constrains the slots the game constrains.
    for (const [host, ids] of Object.entries(snap.weaponSkills)) {
      const slot = ['Slot_Weapon2', 'Slot_OffhandWeapon']
        .find((sl) => built.loadout.gear[sl]?.item === host);
      if (!slot) continue;
      const good = ids.filter((id) => cat.cdb.has('skill', id));
      for (const bad of ids.filter((id) => !cat.cdb.has('skill', id))) rejected.push(bad);
      if (good.length) built.loadout.skills[slot] = good;
    }
  }
  // The SLOTTED runes, when the capture carries them (probe v5's snap_rune).
  // These outrank the jobs dump wholesale: the dump lists every rune the
  // character KNOWS, and pricing a known-but-unslotted rune as active is how
  // a Battle Shout buff nobody had got credited. Only ids that appear in
  // some skill row's own mastery list are accepted - the same
  // garbage-vs-gap discipline the talent rows get.
  // Field PRESENCE is the signal, not length: a v5 snapshot with the `none`
  // marker means zero slotted - a recorded fact that must not fall back to
  // the jobs dump's known-runes list.
  if (snap.runes) {
    const known = new Set();
    for (const row of cat.cdb.lines('skill')) {
      for (const m of row.mastery ?? []) if (m?.id) known.add(m.id);
    }
    built.loadout.runes = {};
    // The flag a consumer needs to NOT fall back to the jobs dump when the
    // slotted set is known to be empty.
    built.runesKnown = true;
    for (const r of snap.runes) {
      if (known.has(r.id)) built.loadout.runes[r.id] = r.id;
      else rejected.push(r.id);
    }
  }
  // The equipped conduits (probe v7): slot order, duplicates real. The pool
  // key is `class/<type>` - resolved from the first conduit's own cdb type so
  // no class name is hardcoded here.
  if ((snap.conduits ?? []).length) {
    const T = cat.cdb.enumValues('skill', 'type');
    const first = cat.cdb.byId('skill').get(snap.conduits[0]);
    const tname = T[first?.type ?? -1];
    const good = snap.conduits.filter((id) => cat.cdb.has('skill', id));
    for (const bad of snap.conduits.filter((id) => !cat.cdb.has('skill', id))) rejected.push(bad);
    if (tname && good.length) {
      built.loadout.skills ??= {};
      built.loadout.skills[`class/${tname}`] = good;
    }
  }
  built.attrs = snap.attrs ?? {};
  built.hattrs = snap.hattrs ?? {};
  // UnitAttributes.attributes is keyed by the attribute's POSITION in the cdb
  // sheet, not by name, so it arrives as {63: 1105}. Resolve it.
  //
  // Two things this is not. It is not the full sheet - only 12 of 78 attributes
  // appear, and neither Strength nor CritChance is among them, so it reads as a
  // sparse override map rather than the character's stats. And the named
  // scalars on the same object (snap_attr) are base values: critChance 5 on a
  // geared level-25 hero. Where the live sheet actually lives is still open, so
  // this is carried as a cross-check and never as an input.
  const attrRows = cat.cdb.lines('attribute');
  const sheet = {};
  for (const [k, v] of Object.entries(snap.sheet ?? {})) {
    const i = Number(k);
    const row = Number.isInteger(i) ? attrRows[i] : null;
    sheet[row?.id ?? k] = v;
  }
  built.sheet = sheet;
  built.snapshotTs = snap.ts;
  built.until = snap.until ?? null;

  // Sockets, at last. The snapshot reports the augment in each host's slot
  // list; the loadout keys them `<slot>/<augmentType>`, so the augment's own
  // row says which socket type it occupies and the host says which slot.
  // Anything that does not resolve is named rather than dropped.
  built.affixes = snap.affixes ?? [];
  built.sockets = snap.sockets ?? [];
  // Two of the same item wear two different sockets. Resolving the host slot
  // with a `find` returns the first match every time, so Emsey's second
  // Finger_Z3RCraft_Ap and Emsai's silently handed their jewel to the left
  // ring and the right one went bare - eleven augments placed out of twelve.
  //
  // The snapshot gives each socket a host id and an index within that host, so
  // group by host and hand the nth occurrence of a given index to the nth slot
  // that item occupies.
  const unplacedSockets = [];
  const byHost = new Map();
  for (const sk of built.sockets) {
    if (!byHost.has(sk.host)) byHost.set(sk.host, []);
    byHost.get(sk.host).push(sk);
  }
  for (const [host, list] of byHost) {
    const slots = built.placed.filter((p) => p.item === host).map((p) => p.slot);
    const usedPerIndex = new Map();
    for (const sk of list) {
      const aug = cat.itemById.get(sk.augment);
      const idx = sk.index ?? 0;
      const nth = usedPerIndex.get(idx) ?? 0;
      usedPerIndex.set(idx, nth + 1);
      const hostSlot = slots[nth];
      if (!aug || !hostSlot || !aug.augmentType) {
        unplacedSockets.push(sk.augment);
        continue;
      }
      built.loadout.augments[`${hostSlot}/${aug.augmentType}`] = aug.id;
    }
  }

  // THE INFUSION SETS THE GAME COUNTED (probe v15's snap_infusion), held to
  // the ones the loadout counts off the same worn pieces (loadout.mjs
  // infusionSets). The loadout's count is what is priced; the game's is the
  // check on it. A piece the catalog would not infuse, an id it does not
  // know, or a piece left unplaced counts in the game's and not in the
  // loadout's, and the difference is named. The game's rank is the
  // internalRank of the hero's own instance of the passive, empty where the
  // hero holds none.
  const infusionGaps = [];
  if (snap.infusions) {
    built.infusionsCounted = snap.infusions;
    const mine = new Map(infusionSets(cat, built.loadout).map((e) => [e.id, e]));
    for (const g of snap.infusions) {
      const m = mine.get(g.id);
      const said = `the game counts ${g.pieces} worn piece${g.pieces === 1 ? '' : 's'} of ${g.id}`
        + (g.rank != null ? ` at rank ${g.rank}` : ', and the hero holds no instance of its passive');
      if (!m) infusionGaps.push(`${said}; the loadout counts none, so its set is not priced`);
      else if (m.pieces !== g.pieces) infusionGaps.push(`${said}; the loadout counts ${m.pieces} (rank ${m.rank}), which is what is priced`);
      else if (g.rank != null && m.rank !== g.rank) infusionGaps.push(`${said}; the loadout counts the same pieces at rank ${m.rank}, which is what is priced`);
    }
    for (const [id, m] of mine) {
      if (!snap.infusions.some((g) => g.id === id)) {
        infusionGaps.push(`the loadout counts ${m.pieces} piece${m.pieces === 1 ? '' : 's'} of ${id} (rank ${m.rank}) and the game counted none`);
      }
    }
  }
  // The gear carried in the bag (probe v16), as the snapshot found it: not
  // worn, so nothing here prices it (capture.mjs snapshots, THE BAG).
  if (snap.bag) built.bag = snap.bag;

  const unreadKinds = Object.entries(snap.unread ?? {});
  const unreadKeys = Object.entries(snap.unreadGearKeys ?? {});
  // ...and every other field of a row this reads (a rank on snap_wskill, as
  // a key or in `stacks`), named as kind and field.
  const unreadOther = Object.entries(unreadFields(snap, { gearKeys: false }))
    .flatMap(([kind, fields]) => Object.entries(fields).map(([f, n]) => [`${kind} ${f}`, n]));
  built.gaps = [
    ...infusionGaps,
    unplacedSockets.length
      ? `${unplacedSockets.length} socketed augment(s) could not be placed (${unplacedSockets.slice(0, 3).join(', ')})`
      : null,
    built.sockets.length ? null : 'the snapshot recorded no sockets - either none are slotted or the probe could not reach them',
    talents.length
      ? null
      : 'the snapshot recorded no readable talents - either none are taken or the probe could not reach them',
    rejected.length
      ? `${rejected.length} snapshot row(s) named something that is not a skill (${rejected.slice(0, 4).join(', ')}) - an old probe build reporting proxy internals; re-capture`
      : null,
    built.unusable?.length
      ? `${built.unusable.length} item(s) in the snapshot this class cannot wear (${built.unusable.slice(0, 3).join(', ')}) - the probe read a backpack rather than the equipment; skipped`
      : null,
    ...built.gearGaps.map((g) => g.replace(/\bthis dump\b/g, 'this snapshot').replace(/\bthe dump\b/g, 'the snapshot')),
    ...(snap.errors ?? []).map((e) => `the probe reported it could not read ${e.what}: ${e.why}`),
    // What the snapshot carries that nothing here reads (capture.mjs: a row
    // kind or key a newer probe adds is named, never dropped).
    unreadKinds.length
      ? `the snapshot carries rows this bench does not read: ${unreadKinds.map(([k, n]) => `${k} (${n})`).join(', ')} - a newer probe's; nothing in them reached the build`
      : null,
    unreadKeys.length
      ? `the snapshot's gear rows carry keys this bench does not read: ${unreadKeys.map(([k, n]) => `${k} (${n})`).join(', ')}`
      : null,
    unreadOther.length
      ? `the snapshot's rows carry fields this bench does not read: ${unreadOther.map(([k, n]) => `${k} (${n})`).join(', ')}`
      : null,
    // A v21 snapshot records every rank the hero holds (snap_wrank): what is
    // priced is then the snapshot's, unless a typed --rank, a --build file's
    // or a typed --weapon-rank asks for another, which is said.
    snap.weaponRanks
      ? (rank?.from === 'snapshot' ? null
        : `the snapshot records the weapon-skill ranks, and ${rank?.from === 'flag' ? `--rank ${rank.value}` : rank?.from === 'build' ? 'the --build file\'s rank' : rank?.from === 'pins' ? '--weapon-rank' : `the bench's default rank${rank?.value != null ? ` (${rank.value})` : ''}`} applies instead`)
      : rankGap(rank, { lead: 'no weapon-skill rank is in a field this bench reads', unread: unreadNamed(snap) }),
    // Said by what was read: a probe that wrote the statuses standing on the
    // hero (snap_buff) recorded them, and the build does not read them.
    snap.buffs?.length
      ? `consumables and persistent buffs are not read - the snapshot names ${snap.buffs.length} status${snap.buffs.length === 1 ? '' : 'es'} `
        + `standing when it was written (${snap.buffs.slice(0, 4).map((b) => b.id).join(', ')}${snap.buffs.length > 4 ? ', ...' : ''}), and none of them reached the build`
      : 'consumables and persistent buffs are still not captured',
  ].filter(Boolean);
  return built;
}

export function inventoryPath(game, character) {
  return join(game, `farever-inventory-${character}.json`);
}
export function jobsPath(game, character) {
  return join(game, `farever-jobs-${character}.json`);
}

// Every character the modkit has dumped in this install.
export function listCharacters(game) {
  const out = [];
  for (const f of readdirSync(game)) {
    const m = /^farever-inventory-(.+)\.json$/.exec(f);
    if (m) out.push(m[1]);
  }
  return out.sort();
}

export function readDump(game, character) {
  const invPath = inventoryPath(game, character);
  if (!existsSync(invPath)) {
    throw new Error(
      `no inventory dump for "${character}" in ${game}.\n` +
      'The HLX modkit writes farever-inventory-<Name>.json on login.'
    );
  }
  const inv = JSON.parse(readFileSync(invPath, 'utf8'));
  const jp = jobsPath(game, character);
  const jobs = existsSync(jp) ? JSON.parse(readFileSync(jp, 'utf8')) : null;
  return { inventory: inv, jobs, character: inv.character ?? character };
}

// Which class a rune list belongs to. Runes are named `<Class>_<Skill>_M<n>`,
// and the generic ones (Momentum, ComboStep, MasterOfShadows) carry no prefix -
// so the class is whatever prefix the class-specific ones agree on. A dump with
// no class-specific rune returns null rather than a guess.
export function classFromRunes(cat, runes = []) {
  const known = new Set(cat.classes.map((c) => c.unit));
  const votes = new Map();
  for (const r of runes) {
    const pre = String(r).split('_')[0];
    if (known.has(pre)) votes.set(pre, (votes.get(pre) ?? 0) + 1);
  }
  if (!votes.size) return null;
  return [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

// Which class a capture snapshot is of, from what the snapshot itself
// carries: each talent it holds is a node of one class's trees
// (`talents.treeFor`), and each rune it has slotted is a mastery of a skill
// one class's unit row lists. By the data, not by a prefix. A level-35
// snapshot of 2026-11-28 holds both and the character had no modkit rune
// list, and `verify` refused it for want of one. Returns { unit, named }:
// `unit` the one class they name, or null where they name none or more
// than one; `named` every class they name.
export function classFromSnapshot(cat, talents, snap) {
  const skills = cat.cdb.byId('skill');
  const units = cat.cdb.byId('unit');
  const named = [];
  for (const c of cat.classes) {
    let tree = null;
    try { tree = talents?.treeFor(c.unit) ?? null; } catch { tree = null; }
    const hosted = new Set();
    for (const s of units.get(c.unit)?.skills ?? []) {
      for (const m of skills.get(s.skill)?.mastery ?? []) if (m?.id) hosted.add(m.id);
    }
    if ((snap?.talents ?? []).some((t) => tree?.byId?.has(t.id)) || (snap?.runes ?? []).some((r) => hosted.has(r.id))) named.push(c.unit);
  }
  return { unit: named.length === 1 ? named[0] : null, named };
}

// The modkit's own index for a weapon's rolled rarity - kNames[] in
// farever-mods host/src/hl_reader.cpp `rarity_index`. It is the WRITER's list
// and not the rarity sheet's row order, so it is spelled here and each name is
// checked against the sheet where it is used.
const DUMP_RARITY = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary'];

// Build a loadout from an equipped list. Items are placed into the first slot
// they are legal for that is still free, in dump order - which is how a second
// dagger reaches the arsenal and a second ring reaches the other finger.
//
// Anything that is not combat gear (a pickaxe, a teleport stone, a bag) has no
// combat slot and is skipped; it is reported in `ignored` rather than dropped
// silently, so a piece the catalog fails to recognise cannot hide there.
export function toLoadout(cat, dump, { level = null, unit = null, rank = null } = {}) {
  const equipped = dump.inventory?.equipped ?? [];
  const runes = dump.jobs?.runes ?? [];

  const cls = unit ?? classFromRunes(cat, runes);
  if (!cls) {
    throw new Error(
      `cannot tell which class ${dump.character} is from the dump - ` +
      'no class-specific rune in farever-jobs. Pass --class.'
    );
  }

  // The character level is not in either dump. Gear level is the best proxy we
  // have: a character wears their own level's gear, and the highest equipped
  // level is a lower bound that has never been wrong on a played character.
  const lvl = level ?? Math.max(1, ...equipped.map((e) => e.level ?? 0));

  const loadout = emptyLoadout(cat, cls, lvl);
  const slots = cat.combatSlots().map((s) => s.id);
  const taken = new Set();
  const placed = [];
  const ignored = [];
  const unknown = [];
  // Infusion fields that named something this catalog cannot place: an id no
  // InfusionPattern names, a stat that is not an attribute, an infusion on a
  // piece the game's own rule says cannot carry one. Kept apart from
  // `unknown`, which is a list of item kinds.
  const unknownInfusions = [];
  // Values that were there and could not be read: a rarity index outside the
  // modkit's list, a flag the modkit reported as unreadable.
  const unreadable = [];
  // Did ANY equipped entry carry an infusion key. A dump from before the
  // modkit learnt them has none, and that is "not recorded", not "not infused".
  let sawInfusionKeys = false;
  let infusableWorn = 0;
  // Keys this reader does not know, with how many entries carried one.
  const strangeKeys = new Map();
  const KNOWN_KEYS = new Set(['kind', 'level', 'upgrade', 'rarity', 'count', 'class',
    'infusion', 'infusionStat', 'infusionBonusStat', 'prismatic', 'flawless']);

  const clsRow = cat.classes.find((c) => c.unit === cls);
  const unusable = [];

  for (const e of equipped) {
    const item = cat.itemById.get(e.kind);
    if (!item) { unknown.push(e.kind); continue; }
    const legal = (item.slots ?? []).filter((s) => slots.includes(s));
    if (!legal.length) { ignored.push(e.kind); continue; }
    // A build description is not a promise that every item in it is wearable.
    // A capture snapshot can hand over a backpack, and a Rogue's backpack may
    // hold a Wizard staff - which is a thing to skip and name, not a reason to
    // refuse to score the character at all.
    if (clsRow && !cat.usableBy(item, clsRow.aptitude)) { unusable.push(item.id); continue; }
    const free = legal.find((s) => !taken.has(s));
    if (!free) { ignored.push(e.kind); continue; }

    taken.add(free);
    for (const k of Object.keys(e)) {
      if (!KNOWN_KEYS.has(k) && e[k] != null) strangeKeys.set(k, (strangeKeys.get(k) ?? 0) + 1);
    }
    // Rarity arrives two ways. A capture snapshot writes the rolled rarity's
    // id ("Epic"). The modkit dump writes an INDEX, -1 for "never rolled one"
    // - and the index is into the modkit's own list, not into the rarity
    // sheet's row order (farever-mods host/src/hl_reader.cpp `rarity_index`,
    // kNames[] = Common, Uncommon, Rare, Epic, Legendary). This used to keep
    // only the string and drop every number as the sentinel, so a dumped
    // Legendary five-star sword was priced as its authored Rare and clipped
    // to three stars: the four characters on disk read 12-15 points of their
    // primary attribute low.
    let rolled = null;
    if (typeof e.rarity === 'string' && e.rarity) rolled = e.rarity;
    else if (Number.isInteger(e.rarity) && e.rarity >= 0) rolled = DUMP_RARITY[e.rarity] ?? null;
    if ((typeof e.rarity === 'string' && e.rarity) || (Number.isInteger(e.rarity) && e.rarity >= 0)) {
      if (!rolled || !cat.rarityOrder.has(rolled)) {
        unreadable.push(`${item.id}: rarity ${JSON.stringify(e.rarity)} is not a rarity this build knows`);
        rolled = null;
      }
    }
    // ...and only a weapon has one of its own (see catalog.instanceRarity).
    if (rolled && !cat.isWeaponType(item.type)) rolled = null;

    // The infusion fields. Only what resolves reaches the loadout; the rest is
    // named. A stat OUTSIDE the pool this bench computes is kept - the piece
    // carries whatever the server rolled, and the engine prices it as stored
    // and says so.
    const inf = {};
    if ('infusion' in e || 'infusionStat' in e || 'infusionBonusStat' in e || 'prismatic' in e) sawInfusionKeys = true;
    if (cat.canInfuse(item)) infusableWorn++;
    if (e.infusion) {
      if (!cat.infusions.has(e.infusion)) unknownInfusions.push(`${e.infusion} (on ${item.id}): no infusion pattern names it`);
      else if (!cat.canInfuse(item)) unknownInfusions.push(`${e.infusion} (on ${item.id}): ${cat.whyNotInfusable(item)}`);
      else inf.infusion = e.infusion;
    }
    const stat = e.infusionStat ?? e.infusionBonusStat ?? null;
    if (stat) {
      if (cat.cdb.has('attribute', stat)) inf.infusionStat = stat;
      else unknownInfusions.push(`${stat} (the bonus stat on ${item.id}): not an attribute`);
    }
    if (e.prismatic === true) inf.prismatic = true;
    if (e.flawless === true) inf.flawless = true;
    if (('prismatic' in e && e.prismatic === null) || ('flawless' in e && e.flawless === null)) {
      unreadable.push(`${item.id}: its item flags (Flawless, Prismatic) could not be read`);
    }

    loadout.gear[free] = {
      item: item.id,
      stars: e.upgrade ?? 0,
      ...(rolled ? { rarity: rolled } : {}),
      ...(e.level ? { level: e.level } : {}),
      ...inf,
    };
    placed.push({ slot: free, item: item.id, stars: e.upgrade ?? 0 });
  }

  // What the gear list could not say, as sentences. Shared with fromSnapshot,
  // which builds its own gap list around these.
  const gearGaps = [
    infusableWorn && !sawInfusionKeys
      ? `infusions are not in this dump - ${infusableWorn} piece${infusableWorn === 1 ? '' : 's'} worn can carry one and every one reads un-infused`
      : null,
    unknownInfusions.length
      ? `${unknownInfusions.length} infusion field(s) could not be placed and were dropped: ${unknownInfusions.slice(0, 3).join('; ')}`
      : null,
    unreadable.length
      ? `${unreadable.length} value(s) in the dump could not be read: ${unreadable.slice(0, 3).join('; ')}`
      : null,
    ...[...strangeKeys].map(([k, n]) => `the dump records "${k}" on ${n} item${n === 1 ? '' : 's'} and this reader does not read it`),
  ].filter(Boolean);

  // The VALUE is the rune id, not a boolean: every consumer reads
  // Object.values(loadout.runes).flat() - the plan, the engine's cache key -
  // so `runes[r] = true` handed the whole build a rune set of `{true}` and
  // every rune-gated step priced as not taken. RadiantVerdict's entire
  // 8-second zone sits behind its M1 rune and read +158% per hit that way.
  for (const r of runes) loadout.runes[r] = r;

  return {
    loadout,
    character: dump.character,
    unit: cls,
    level: lvl,
    placed,
    ignored,
    unknown,
    unknownInfusions,
    unreadable,
    gearGaps,
    unusable,
    // What a capture-verify run must not treat as zero. Each of these is a real
    // input the dump cannot see, and each has been measured to move a headline
    // number, so they are carried to the report rather than assumed away.
    gaps: [
      'sockets and enchants are not in the dump - every socket reads empty',
      'talents are not in the dump - only runes are',
      'consumables and persistent buffs are not in the dump',
      level === null ? `character level assumed ${lvl} from the highest equipped item` : null,
      rankGap(rank),
      ...gearGaps,
    ].filter(Boolean),
  };
}
