// ---------------------------------------------------------------------------
// evidence.mjs - what a fight proves about the build it was fought in.
//
// A combat log names the skills its character used, and the game data says
// what holds each one: a weapon, a talent node, a skill of the class's pools,
// an infusion. So a log can be held to the sheet sent beside it (src/submit.mjs
// asks this for a submission): a fight that shows Shield_OrbitWater's orb was
// not fought with a sheet whose every weapon slot holds something else.
//
// THE API:
//
//   fightEvidence(engine, L, { cls }) -> [{ kind, anyOf, via, strong }]
//     kind    'weapon' | 'talent' | 'pool' | 'infusion'
//     anyOf   the holders that could have shown it, all of that kind and
//             usable by `cls` (the sheet's class, its unit id or aptitude):
//               weapon   [{ item }]       pool      [{ pool: 'class/PriestPrayer', skill }]
//               talent   [{ node }]       infusion  [{ infusion }]  (the InfusionPassive id)
//     via     the log ids that showed it - those that show it strongly first,
//             each part in id order
//     strong  true only where the sheet may be refused over it
//
// THE IDS. For a per-event log, the `skill` and `origin` of every event (and
// initial entry) whose source is the character. For Wink's summary alone, the
// ids of the character's damage rows AND of its healing rows, read from the
// summary the reader keeps (L.summary): the healing ids never reach L.stats,
// and they carry an arsenal totem's heals, a prayer, a talent's.
//
// WHAT STOOD BEFORE THE FIGHT shows that the build HAD a part at some time,
// not that it fought with it: a buff cast a minute before the pull, from a
// bar the player has changed since, is still up when the dummy is hit. So an
// id of a log's initial entries, of an event that says a status was already
// up (status_present, shield_present), of a status change (refreshed,
// duration, stacks, removed) of a status not applied during the fight, or of
// a hit of a status that stood before the fight and was not applied during
// it, is never strong: it may word a part the sheet left out, never refuse
// one it holds. Only a skill used, and a status applied, during the fight can.
//
// THE WALK. Backwards over what "produces" an id, to a holder:
//
//   a Status step's ref, an effect's status, addStatus / setStatus /
//   enforceStatus in a script (through its `var x = Skill.Y` aliases),
//   startSkill, props.subskills, a step's summon (the unit's skills), an
//   item's effects;
//   held by: an item's skills, a talent node, a class unit's skills, an
//   InfusionPassive (cat.infusions), an itemType's skills (food).
//
// An id the walk finds no holder for - a generic Root, a row only the game's
// code applies, an id the game has no row for - says nothing: unknown is
// never evidence. So does one only a foe holds, and one a consumable, food or
// the class itself (its signature skill, its passives) can explain: those are
// not build. A holder of another class is not a candidate (catalog usableBy
// on the class's aptitude, the class's own tree and pools), and an id whose
// candidates are of several kinds, or of none of the four (a trinket, an
// augment), is not evidence of any one.
//
// STRONG, which only a refusal reads, is true when: the id was shown during
// the fight (above), and the id is a holder's own
// skill or node, or every link of every route from it to a candidate acts on
// the holder's owner (an addStatus on `owner`, a Self step that no playStep
// sends elsewhere, a sub-skill, a startSkill); AND every route is known (none
// ends on a row nothing produces, none runs past MAX_DEPTH); AND, in a fight
// not known to be solo, no route puts it on a unit other than its holder's
// owner - another player could have put it on the character. A summon is not
// such a link: the pet acts on others. When unsure: not strong. A false
// refusal is worse than a missed one.
//
// Pure: it reads the engine's game data and the log it is given. The walk is
// built once per catalog.
// ---------------------------------------------------------------------------

import { liveScript, ADD_STATUS, SKILL_ALIAS, SELF_TARGETS } from './skills.mjs';
import { resolveClass } from './charsheet.mjs';

const KINDS = ['weapon', 'talent', 'pool', 'infusion'];
// Past this many links a route is not followed, and the id is not strong.
const MAX_DEPTH = 8;
// The moments a Status step with no target lands on whoever plays it: the
// column's own words are "when a target is available (after a hit), defaults
// to it. Otherwise, applies to self" (skills.mjs prices it by the same words).
// Any other moment may have a target, and the target may be an ally.
const NO_TARGET_ON = new Set(['Start', 'CastEnd', 'Finish', 'StepEnd', 'Prepare', 'Refresh', 'Consume', 'ShieldEnd', 'DeathDoor']);
const START_SKILL = /\bstartSkill(?:AtPosition)?\s*\(\s*(?:Skill\.)?([A-Za-z0-9_]+)/g;
const PLAY_STEP = /\bplayStep\s*\(\s*([^,()]+?)\s*(?:,\s*([^,()]+?)\s*)?[,)]/g;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v !== '';
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// --- the walk, once per catalog -----------------------------------------------
// made: id (a skill id, or `unit:<id>`) -> [{ from, self }], `from` being
// `skill:<id>`, `unit:<id>`, `item:<id>` or `itemType:<id>`, and `self` whether
// the link acts on the producer's owner.
const indexByCat = new WeakMap();
function indexOf(engine) {
  const { cdb, cat } = engine;
  let ix = indexByCat.get(cat);
  if (ix) return ix;
  const skills = cdb.byId('skill');
  const T = cdb.enumValues('skill', 'type');
  const stepOn = cdb.enumValues('skill@steps', 'on');
  const statusTo = cdb.enumValues('skill@steps@props@status', 'target');
  const made = new Map();
  const edge = (id, from, self) => {
    if (!id) return;
    if (!made.has(id)) made.set(id, []);
    made.get(id).push({ from, self });
  };
  const addStatus = new RegExp(ADD_STATUS.source, 'g');
  const alias = new RegExp(SKILL_ALIAS.source, 'g');
  for (const s of cdb.lines('skill')) {
    const body = liveScript(s.script ?? '');
    const names = new Map();
    for (const m of body.matchAll(alias)) names.set(m[1], m[2]);
    const skillOf = (word) => (skills.has(word) ? word : names.get(word) ?? null);
    // The steps the script plays on a unit of its choosing: a step it plays
    // with no target, or on anyone but its owner, may land on an ally.
    const sent = new Set();
    let sentAny = false;
    for (const m of body.matchAll(PLAY_STEP)) {
      const step = /^Steps\.([A-Za-z0-9_]+)$/.exec(m[1]);
      if (!step) sentAny = true;
      else if (!(m[2] && SELF_TARGETS.has(m[2]))) sent.add(step[1]);
    }
    for (const st of s.steps ?? []) {
      const status = st.props?.status;
      if (status?.ref) {
        const to = status.target == null ? null : (statusTo[status.target] ?? '?');
        const onSelf = to === 'Self' || (to === null && NO_TARGET_ON.has(stepOn[st.on ?? -1]));
        edge(status.ref, `skill:${s.id}`, onSelf && !sentAny && !(st.id && sent.has(st.id)));
      }
      for (const e of st.effects ?? []) if (e.status) edge(e.status, `skill:${s.id}`, false);
      if (st.props?.summon?.unit) edge(`unit:${st.props.summon.unit}`, `skill:${s.id}`, false);
    }
    for (const x of s.props?.subskills ?? []) if (x.skill) edge(x.skill, `skill:${s.id}`, true);
    for (const m of body.matchAll(addStatus)) {
      const id = skillOf(m[2]);
      if (id) edge(id, `skill:${s.id}`, SELF_TARGETS.has(m[1]));
    }
    for (const m of body.matchAll(START_SKILL)) {
      const id = skillOf(m[1]);
      if (id) edge(id, `skill:${s.id}`, true);
    }
  }
  for (const u of cdb.lines('unit')) for (const x of u.skills ?? []) edge(x.skill ?? x.ref, `unit:${u.id}`, false);
  for (const it of cdb.lines('item')) {
    for (const x of it.skills ?? []) edge(x.skill ?? x.ref, `item:${it.id}`, true);
    for (const ef of it.props?.effects ?? []) for (const st of ef.status ?? []) if (st.ref) edge(st.ref, `item:${it.id}`, true);
  }
  for (const t of cdb.lines('itemType')) for (const x of t.skills ?? []) edge(x.skill ?? x.ref, `itemType:${t.id}`, true);
  const nodes = new Set();
  for (const u of cdb.lines('unit')) for (const tr of u.talentTrees ?? []) for (const x of tr.talents ?? []) if (x.skill) nodes.add(x.skill);
  ix = {
    skills, made, nodes,
    classUnits: new Set(cat.classes.map((c) => c.unit)),
    combatSlots: new Set(cat.combatSlots().map((s) => s.id)),
    typeOf: (id) => { const s = skills.get(id); return s ? (T[s.type] ?? null) : null; },
    routes: new Map(),
  };
  indexByCat.set(cat, ix);
  return ix;
}

// Every holder an id can be walked back to, class-blind, and how:
//   holders  [{ type: 'item'|'itemType'|'talent'|'infusion'|'unit', id, skill?, ok }]
//            ok: the id is that holder's own, or every link of every route
//            to it acts on the holder's owner
//   open     a route ends on a row nothing produces, or runs past MAX_DEPTH
//   foreign  a route that reaches a holder (or an unknown) has a link that
//            acts on someone else
function routesOf(engine, ix, id) {
  let r = ix.routes.get(id);
  if (r) return r;
  const { cat } = engine;
  const holders = new Map();
  let open = false;
  let foreign = false;
  const hold = (h, ok) => {
    const k = `${h.type}:${h.id}`;
    const had = holders.get(k);
    holders.set(k, had ? { ...had, ok: had.ok && ok } : { ...h, ok });
  };
  const memo = new Map();
  // Whether anything from this key reaches a holder or an unknown (a foe's own
  // skill, which nothing summons, reaches neither).
  const visit = (key, self, depth) => {
    const state = `${self ? 1 : 0}${key}`;
    if (memo.has(state)) return memo.get(state);
    memo.set(state, false);
    let reaches = false;
    if (depth > MAX_DEPTH) {
      open = true;
      reaches = true;
    } else if (key.startsWith('unit:')) {
      // A pet: whoever summons it. Nothing does: a foe.
      for (const p of ix.made.get(key) ?? []) {
        if (visit(p.from, false, depth + 1)) { foreign = true; reaches = true; }
      }
    } else {
      const sid = key.slice('skill:'.length);
      const ok = self || depth === 0;
      if (ix.nodes.has(sid)) {
        hold({ type: 'talent', id: sid }, ok);
        reaches = true;
      } else if (cat.infusions.has(sid)) {
        hold({ type: 'infusion', id: sid }, ok);
        reaches = true;
      } else {
        const by = ix.made.get(sid) ?? [];
        if (!by.length) { open = true; reaches = true; }
        for (const p of by) {
          const [type, name] = p.from.split(/:(.*)/s);
          if (type === 'item' || type === 'itemType') {
            hold({ type, id: name }, ok);
            reaches = true;
          } else if (type === 'unit' && ix.classUnits.has(name)) {
            hold({ type: 'unit', id: `${name}/${sid}`, unit: name, skill: sid }, ok);
            reaches = true;
          } else if (visit(p.from, self && p.self, depth + 1)) {
            if (!p.self) foreign = true;
            reaches = true;
          }
        }
      }
    }
    memo.set(state, reaches);
    return reaches;
  };
  visit(`skill:${id}`, true, 0);
  r = { holders: [...holders.values()], open, foreign };
  ix.routes.set(id, r);
  return r;
}

// One id for one class: { kind, cand: [...], strong } or null when it says
// nothing about the build.
function resolveId(engine, ix, id, who) {
  if (!ix.skills.has(id)) return null;
  const { cat } = engine;
  const r = routesOf(engine, ix, id);
  const kinds = new Set();
  const cand = [];
  let ok = true;
  for (const h of r.holders) {
    let kind;
    let c;
    if (h.type === 'itemType') return null;
    if (h.type === 'item') {
      const item = cat.itemById.get(h.id);
      // A consumable, a glider, a tool: no combat slot, no build.
      if (!item || (!item.isAugment && !item.slots.some((s) => ix.combatSlots.has(s)))) return null;
      if (!cat.usableBy(item, who.aptitude)) continue;
      kind = item.isAugment ? 'augment' : cat.isWeaponType(item.type) ? 'weapon' : 'gear';
      c = { item: h.id };
    } else if (h.type === 'talent') {
      if (!who.tree.has(h.id)) continue;
      kind = 'talent';
      c = { node: h.id };
    } else if (h.type === 'infusion') {
      kind = 'infusion';
      c = { infusion: h.id };
    } else {
      if (h.unit !== who.unit) continue;
      const type = ix.typeOf(h.skill);
      // The signature skill, the passives: always held, so they explain it.
      if (!who.pools.includes(type)) return null;
      kind = 'pool';
      c = { pool: `class/${type}`, skill: h.skill };
    }
    kinds.add(kind);
    cand.push(c);
    ok &&= h.ok;
  }
  if (kinds.size !== 1) return null;
  const [kind] = kinds;
  if (!KINDS.includes(kind)) return null;
  return { kind, cand, strong: ok && !r.open && (who.solo || !r.foreign) };
}

const candKey = (c) => c.item ?? c.node ?? c.infusion ?? `${c.pool}/${c.skill}`;

/**
 * What the fight in `L` (readCombatLog's result) shows of the build of a
 * character of class `cls`, as the build elements that could have shown it.
 * See the head of this file. [] when the class is none the game has, or the
 * log names no character.
 */
export function fightEvidence(engine, L, { cls = null } = {}) {
  const { cat } = engine;
  const c = resolveClass(cat, cls);
  if (!c || !isObj(L) || L.me === null || L.me === undefined) return [];
  const ix = indexOf(engine);
  const who = {
    unit: c.unit,
    aptitude: c.aptitude,
    tree: engine.talents.treeFor(c.unit).byId,
    pools: ['ClassSkill', ...Object.keys(engine.plan.mechanicTypes ?? {})],
    solo: L.stats?.solo === true,
  };

  // Every id, and those of them shown during the fight (see the head of the
  // file): only those may be strong.
  const ids = new Set();
  const during = new Set();
  if (L.perEvent) {
    const mine = (e) => isObj(e) && e.source === L.me;
    const initial = (L.initial ?? []).filter(mine);
    const events = (L.events ?? []).filter(mine);
    const present = (e) => typeof e.kind === 'string' && e.kind.endsWith('_present');
    // The statuses applied during the fight, and those standing before it.
    const applied = new Set(events.filter((e) => e.kind === 'status_applied' && nonEmpty(e.skill)).map((e) => e.skill));
    const stood = new Set([...initial, ...events.filter(present)].filter((e) => nonEmpty(e.skill)).map((e) => e.skill));
    const before = (e) => present(e) || (nonEmpty(e.skill) && !applied.has(e.skill)
      && (stood.has(e.skill) || (typeof e.kind === 'string' && e.kind.startsWith('status_'))));
    const take = (e, shown) => {
      for (const id of [e.skill, e.origin]) {
        if (!nonEmpty(id)) continue;
        ids.add(id);
        if (shown) during.add(id);
      }
    };
    for (const e of initial) take(e, false);
    for (const e of events) take(e, !before(e));
  } else {
    const players = Array.isArray(L.summary?.players) ? L.summary.players : [];
    const mine = players.find((p) => isObj(p) && (p.isMe === true || String(p.uid) === String(L.me)));
    const rows = (v) => (Array.isArray(v) ? v : []);
    // (A summary is the fight's totals, and says nothing of what stood before it.)
    for (const s of [...rows(mine?.skills), ...rows(mine?.healing?.skills)]) if (isObj(s) && nonEmpty(s.id)) { ids.add(s.id); during.add(s.id); }
  }

  // One entry per kind and set of candidates; strong when any of its ids is.
  const groups = new Map();
  for (const id of ids) {
    const e = resolveId(engine, ix, id, who);
    if (!e) continue;
    const anyOf = e.cand.sort((a, b) => byKey(candKey(a), candKey(b)));
    const key = `${e.kind}|${anyOf.map(candKey).join('|')}`;
    if (!groups.has(key)) groups.set(key, { kind: e.kind, anyOf, keys: new Set(anyOf.map(candKey)), strongIds: [], weakIds: [] });
    groups.get(key)[e.strong && during.has(id) ? 'strongIds' : 'weakIds'].push(id);
  }
  const all = [...groups.values()];
  // A wider set of the same kind says nothing a narrower one does not, unless
  // it alone is strong: Sword_Base_Attack (any of three swords) beside
  // Sword_Swarm_Skill1 (that one) is the sword Sword_Swarm.
  const within = (a, b) => a.keys.size < b.keys.size && [...a.keys].every((k) => b.keys.has(k));
  const kept = all.filter((g) => !all.some((f) => f !== g && f.kind === g.kind && within(f, g) && (f.strongIds.length || !g.strongIds.length)));
  return kept
    .map((g) => ({
      kind: g.kind,
      anyOf: g.anyOf,
      via: [...g.strongIds.sort(byKey), ...g.weakIds.sort(byKey)],
      strong: g.strongIds.length > 0,
    }))
    .sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)
      || byKey(a.anyOf.map(candKey).join('|'), b.anyOf.map(candKey).join('|')));
}
