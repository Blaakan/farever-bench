// ---------------------------------------------------------------------------
// optimize.mjs - fill the slots you did not pin with the best thing that fits.
//
// The search is coordinate ascent with exhaustive per-slot enumeration:
// repeatedly walk the free decisions, and for each one try every legal option
// while everything else is held fixed, keeping whichever scores best. Stop
// when a full pass changes nothing.
//
// Why that and not stat weights: the objective is not linear in the stats.
// CritChance scales off Dexterity AND Faith while CritDamage scales off
// Strength AND Intellect, so the two cross over at a computable crit level
// (about 35% for a weapon that scales equally off both). Mitigation is a
// hyperbola in Armor. A rating point loses 3.8% of its value per character
// level. Any fixed weight vector gets some of those backwards. Evaluating the
// real objective for every candidate costs more and cannot.
//
// Why it is fast enough anyway: a slot has 2-27 candidates, a build has ~15
// slots and up to ~10 augment sockets, and convergence takes 3-5 passes. That
// is a few thousand full evaluations - well under a second - so exhaustive
// beats clever.
//
// Two structural notes:
//
//   * Augment sockets are not fixed. A socket only exists while an item that
//     hosts it is equipped, so the decision set is recomputed every pass. That
//     is also why gear is optimised before augments in each pass.
//
//   * Coordinate ascent finds a local optimum. The interactions here are real
//     (an armour piece's faction decides which rating it can carry, and the
//     Demon augments convert one rating into another), so the search restarts
//     from several seeds and keeps the best. `--restarts` controls how many.
//
//   * An infusion is not a per-slot coordinate. A set pays at 2, 4 and 6
//     pieces of the SAME infusion and nothing in between, so walking one slot
//     at a time never sees a threshold: the first piece of a set is worth
//     nothing and so is the third. Infusions are therefore assigned as a PLAN
//     over the armour the build is wearing - see `infusionPass` - and a piece
//     swapped by the gear pass keeps its slot's infusion, so a set is not
//     broken just by trying a different chest.
// ---------------------------------------------------------------------------

import { socketsOf, pruneIllegal, illegalReason } from './loadout.mjs';
// A pure data function that happens to live next to the printer: which secondary
// rating a piece pays THIS class, out of the cross of its faction with the
// wearer's own aptitude. The search needs it for the same reason the output
// prints it - see `themeSeeds`.
import { ratingGiven } from './format.mjs';
import { createEvalPool, priceRecord, samePrice } from './evalpool.mjs';

// THE SEARCH'S OWN COUNT OF TIMELINES. A build that holds a roll the fight
// plays over timelines (sim.mjs, "THE COOLDOWNS HANDED BACK ON A ROLL", "THE
// APPLICATIONS LANDED ON A ROLL" and "THE POOLS A CRIT FEEDS") is priced by
// the engine over its full count (--give-back-fights), and that is what the
// search's answer is held to. Each candidate is priced over
// SEARCH_GIVE_BACK_FIGHTS of them first; a comparison those cannot settle -
// two scores within SETTLE_SE of the error of their difference (paired
// timeline by timeline where both were priced at one count, `giveBack.series`;
// else their standard errors, `giveBack.se`) - prices them over SETTLE_STEP
// times as many and asks again, up to the full count, and keeps that price.
// Two scores further apart than that stand in the same order at the full
// count but for a chance of the order of P(|Z| > SETTLE_SE) a comparison
// (more where the few timelines misjudge their own spread), so this buys time
// and, measured, not a different answer (the audit's entry on the timelines
// has what). THE FINAL RANKING - the restarts' builds against each other and
// each polish of the winner - is made at the full count whatever the
// comparisons on the way settled at (`atFull`): finding 37's finalists were
// misordered by one timeline and by 8, and ordered as 20,000 rolled fights
// order them from 64 on. A build that plays no timelines is priced once at
// any count.
//
// THE SEEDS ARE SEARCHED ON THE SEARCH'S OWN COUNT. A seed is where an ascent
// starts, and the answer is what the polish makes of the best one: each seed's
// ascent compares its builds over SEARCH_GIVE_BACK_FIGHTS timelines - dealt
// the same rolls, timeline by timeline - and prices no close pair over more;
// the seeds' builds are then ranked at the full count as before, and the
// winner's polish settles every comparison as above. Settling every seed's
// comparisons too was most of a search's time - 77% of a level-35 Mage's
// first seed went on pricing close pairs over 512 timelines, 4.2 s each to
// 0.07 s over 8 - spent on builds the final ranking then threw away.
// Measured on build 27121859: a level-10 Warrior over 512 timelines found the
// same build at the same score in 192 s against 954, on two workers.
// `settleSeeds` settles them as before.
export const SEARCH_GIVE_BACK_FIGHTS = 8;
export const SETTLE_SE = 4;
export const SETTLE_STEP = 8;
// The least spread of paired differences that can part two builds, as a share
// of their score (see "NO SPREAD IS NO EVIDENCE" in the search): below it the
// pairs differ by one amount on every timeline, to the rounding of a float.
export const PAIR_SE_FLOOR = 1e-9;
// THE LOOK-AHEAD, WHERE IT ONLY LOSES (`screenLookahead`). Every fight is
// played twice, in plain priority order and with the rotation looking ahead,
// and the better kept (sim.mjs, "Play it both ways"); the look-ahead is ~75%
// of a level-35 Mage's price at 8 timelines (112 ms of a price against 27
// without), and on that Mage and the Priest beside it priority order won by
// 29% and 3.7%. A build's rotation is decided by its weapons, skills,
// skill-bearing items, augments, runes and talents (engine.mjs `rotationKey`),
// so an armour swap plays the rotation its build played. With the switch on,
// the first price of a rotation taken at full (both ways) says by how much
// priority order won it; where by SCREEN_LEAD or more, the search's own count
// of timelines prices every later build of that rotation in priority order
// alone. Every climb past that count (the settles), and a build played once
// (no roll for its timelines to roll, so its first price is its last), is
// still played both ways.
export const SCREEN_LEAD = 0.01;
const SCREENED = '~g';

/**
 * Do two builds' timelines, priced at one count and dealt the same rolls,
 * part them - the mean of their pairs' differences further from nothing than
 * SETTLE_SE of its own error, the same way round as their scores (`scoreX`,
 * `scoreY`, which may be priced at another count)? Never on pairs that
 * differ by one amount on every timeline: no spread is no evidence (see the
 * search's PAIR_FROM).
 */
export function pairsPart(x, y, scoreX, scoreY) {
  if (!x || !y || x.length !== y.length || x.length < 2) return false;
  let m = 0;
  for (let i = 0; i < x.length; i++) m += x[i] - y[i];
  m /= x.length;
  let ss = 0;
  for (let i = 0; i < x.length; i++) ss += (x[i] - y[i] - m) ** 2;
  const se = Math.sqrt(ss / (x.length - 1) / x.length);
  if (!(se > PAIR_SE_FLOOR * Math.max(1, Math.abs(scoreX), Math.abs(scoreY)))) return false;
  return Math.abs(m) > SETTLE_SE * se && Math.sign(m) === Math.sign(scoreX - scoreY);
}

// A tiny deterministic PRNG. Restarts must be reproducible: a build a user
// shares has to be re-derivable, so nothing here touches Math.random.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

function shuffled(arr, rand) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Hand each planned infusion set its pieces: {infusion -> count} over the
 * slots given, as {slot -> infusion}.
 *
 * WHICH pieces a set takes changes nothing about the set - any `count` pieces
 * reach the cap - and everything about the bonus lines: a piece is paid its
 * line only under an infusion of its own faction
 * (st.item.Gear.isInfusionBonusActive@9766), so a set that fills up with a
 * piece ANOTHER planned set matches leaves that set to fill up with one it
 * does not, and a line stays dark for nothing. Handing the sets their pieces
 * one set at a time did exactly that: with Hive Venom and Chain Heal at four
 * pieces each on a Mage, the Bee set took the Manfish head as its filler, the
 * Manfish set was left the Kobold legs, and the build read 479.9 where the
 * same two sets, swapped by hand, read 482.7.
 *
 * So the assignment is solved whole: of every way to give each set exactly
 * its count, the one that lights the most RATING - a chest's line is worth
 * twice a cloak's, so the piece that has to go dark is the one that pays
 * least. There are at most eight armour slots and as many sets as the
 * smallest cap divides them into, so the table is a few hundred states.
 * Ties go to the earlier slot and the larger set, which keeps the answer the
 * same from run to run.
 *
 * NOT weighed: what the rating a piece can roll is worth to the class. Two
 * assignments that light the same rating can differ there, and only the
 * fight could tell them apart.
 *
 * @param slots  slot ids, in slot order
 * @param plan   Map(infusion id -> pieces) or [[id, pieces]]
 * @param fits   (slot, infusion) -> is the piece's bonus line lit under it
 * @param worth  (slot) -> the rating a lit line pays on that piece
 * @param fill   (slot) -> the infusion a piece NO set takes is handed, or
 *               null; omitted, such a piece is left bare
 */
export function assignInfusionSlots(slots, plan, { fits, worth, fill = null }) {
  const sets = [...plan].filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // A plan asking for more pieces than there are is cut short from its
  // smallest set - the callers never build one, and this must not loop.
  let room = slots.length;
  const need = sets.map(([, n]) => { const c = Math.min(n, room); room -= c; return c; });
  const pays = slots.map((s) => Math.max(0, worth(s) ?? 0));
  const spare = slots.map((s) => (fill ? fill(s) ?? null : null));
  const spareLit = spare.map((id, i) => id != null && fits(slots[i], id));

  const memo = new Map();
  // The most rating slots[i..] can light with `left[j]` pieces still owed to
  // set j, and the choice at i that gets it (-1: no set takes the piece).
  const best = (i, left) => {
    if (i === slots.length) return { value: 0, pick: -1 };
    const key = `${i}:${left.join(',')}`;
    let hit = memo.get(key);
    if (hit) return hit;
    for (let j = 0; j < sets.length; j++) {
      if (!left[j]) continue;
      left[j]--;
      const value = best(i + 1, left).value + (fits(slots[i], sets[j][0]) ? pays[i] : 0);
      left[j]++;
      if (!hit || value > hit.value + 1e-9) hit = { value, pick: j };
    }
    // The piece can be left to no set only while the rest still cover what
    // the sets are owed.
    if (slots.length - i > left.reduce((a, b) => a + b, 0)) {
      const value = best(i + 1, left).value + (spareLit[i] ? pays[i] : 0);
      if (!hit || value > hit.value + 1e-9) hit = { value, pick: -1 };
    }
    memo.set(key, hit);
    return hit;
  };

  const out = new Map();
  const left = need.slice();
  for (let i = 0; i < slots.length; i++) {
    const { pick } = best(i, left);
    if (pick >= 0) { out.set(slots[i], sets[pick][0]); left[pick]--; }
    else if (spare[i]) out.set(slots[i], spare[i]);
  }
  return out;
}

/**
 * @param engine
 * @param spec {
 *   loadout,                 // seed: class, level, and any pinned gear
 *   pinnedGear:  Set<slotId>,      // slots the user fixed (including to empty)
 *   pinnedAug:   Set<socketKey>,   // sockets the user fixed (including to none)
 *   goal, weights, target, rank, mix,
 *   rarities:    Set<rarityId>|null,
 *   stars:       'max' | number,
 *   allowEmpty:  boolean,          // may a slot be left empty
 *   restarts, maxPasses,
 *   settleSeeds: boolean,          // settle every seed's comparisons too (see SEARCH_GIVE_BACK_FIGHTS)
 *   settleUnpaired: boolean,       // part no pair on its paired lower count (see PAIR_FROM)
 *   auditParted: boolean,          // price each pair so parted over the engine's count too, and say
 *                                  // whether that would have ordered it the same (timelines.audit)
 *   onProgress,              // (n, status) - see "progress" below
 *   workers                  // threads to price builds on (evalpool.mjs); 0 or unset: none
 * }
 */
export function optimize(engine, spec) {
  // The pricing pool, when the search has one, is let go however it ends.
  const holder = { pool: null };
  try {
    return search(engine, spec, holder);
  } finally {
    holder.pool?.close();
  }
}

function search(engine, spec, poolHolder) {
  const { cat } = engine;
  const {
    goal = 'dps', weights = null, target, rank = 1, mix = 0.5,
    rarities = null, stars = 'max', allowEmpty = true,
    restarts = 3, maxPasses = 12, onProgress = null, settleSeeds = false, settleUnpaired = false, auditParted = false,
    // Rank each seed's build as the seed ends, before the next one climbs -
    // the order the search ran in before the ranking was put off (see the
    // seeds below), and the same answer: kept for the test that says so.
    rankAtOnce = false,
    // Ask the climb after a climb ahead, on workers that would stand idle
    // (`playStep` below): the same answer, priced sooner or in vain.
    spareClimbs = false,
    // Price the search's own count of timelines in priority order alone where
    // the rotation's first full price says the look-ahead loses (SCREEN_LEAD).
    screenLookahead = false,
    // An authored rotation to score every candidate against, instead of the
    // derived one. `bench rotation` alternates: search the kit with the best
    // rotation held fixed, then search the rotation with the best kit held
    // fixed. Without this the kit is always chosen against a rotation nobody
    // ends up playing.
    policy = null,
  } = spec;

  const pinnedGear = spec.pinnedGear ?? new Set();
  const pinnedAug = spec.pinnedAug ?? new Set();
  // Skill pools the user chose by hand.
  const pinnedSkills = spec.pinnedSkills ?? new Set();
  const pinnedRunes = spec.pinnedRunes ?? new Set();
  // Slots whose INFUSION is fixed as the seed states it - none stated means
  // not infused. Left unsaid, that is every pinned slot: a caller that holds a
  // piece fixed holds all of it. The CLI narrows it to the pins that carry a
  // `~` part, so pinning a chest there leaves its infusion searchable the
  // same way it leaves its sockets searchable.
  const pinnedInfusion = spec.pinnedInfusion ?? pinnedGear;
  // Which infusions the search may hand out. The default is every one this
  // install does not show to be unobtainable - a pattern whose only source is
  // a Heroic the client refuses to open is withheld, one whose source could
  // not be judged is not. `[]` turns the pass off.
  //
  // Both this and the stat policy below fall back to the ENGINE's options
  // before their own defaults: they describe the run, and bench has a dozen
  // optimize() call sites that would each have to remember to pass them.
  const infusionIds = (spec.infusions ?? engine.opts?.infusions
    ?? [...cat.infusions.keys()].filter((id) => cat.infusionSource(id)?.state !== 'unreleased'))
    .filter((id) => cat.infusions.has(id));
  // What an infused piece nobody owns is taken to have rolled. `none` prices
  // no bonus line at all - a floor, and the default, because the roll is the
  // game's and not a choice. `best` and a named rating are for asking what a
  // set COULD be worth; they only ever light a faction-matched piece, never a
  // Prismatic one.
  const statPolicy = spec.infusionStat ?? engine.opts?.infusionStat ?? 'none';

  // The objective the FIGHT maximises. A single goal is handed through so the
  // derived rotation plays for it; a blend keeps the fight's everything-counts
  // criterion, because the fight cannot see the blend's normalisation.
  const simGoal = (weights && Object.keys(weights).length) || goal === 'mixed' ? 'mixed' : goal;
  // The reference used to normalise a weighted blend: the seed as given, so
  // the numbers a user reads are relative to where they started.
  const refEval = engine.evaluate(spec.loadout, { target, rank, mix, goal: simGoal });
  const scorer = engine.makeScorer({ goal, weights, target, rank, mix, ref: refEval });
  // The engine's count of timelines, and the search's own below it (see
  // SEARCH_GIVE_BACK_FIGHTS).
  const fullFights = Math.max(1, Math.floor(engine.opts?.giveBackFights ?? 1));
  const searchFights = Math.min(fullFights, Math.max(1, Math.floor(spec.searchGiveBackFights ?? SEARCH_GIVE_BACK_FIGHTS)));

  const freeSlots = cat.combatSlots()
    .map((s) => s.id)
    .filter((id) => !pinnedGear.has(id));

  // Candidate lists are stable for the whole run, so build them once.
  const cls = cat.classes.find((c) => c.unit === spec.loadout.class);
  // Handedness couples two slots, so resolve it once at candidate-build time
  // rather than discovering it inside the search:
  //   * an offhand pinned to a real item forbids two-handed mainhands
  //   * a mainhand pinned to a two-hander forbids any offhand
  const offhandPinnedFull = pinnedGear.has('Slot_OffhandWeapon') && !!spec.loadout.gear.Slot_OffhandWeapon?.item;
  const pinnedMain = pinnedGear.has('Slot_Weapon1') ? spec.loadout.gear.Slot_Weapon1 : null;
  const pinnedMainBlocksOffhand = !!pinnedMain?.item && !cat.allowsOffhand(cat.itemById.get(pinnedMain.item));
  if (offhandPinnedFull && pinnedMainBlocksOffhand) {
    throw new Error(`pinned ${pinnedMain.item} uses both hands, so the pinned offhand cannot be equipped`);
  }

  const candidates = new Map();
  const beatenOutright = [];
  for (const slotId of freeSlots) {
    if (slotId === 'Slot_OffhandWeapon' && pinnedMainBlocksOffhand) {
      candidates.set(slotId, [null]);
      continue;
    }
    const list = cat.candidates(slotId, {
      aptitude: cls.aptitude, charLevel: spec.loadout.level,
      rarities, exclude: spec.exclude, rarityRoll: spec.rarityRoll, rarityCap: spec.rarityCap,
      includeUnreleased: spec.includeUnreleased ?? null,
    }).map((c) => ({
      item: c.item.id,
      rarity: c.rarity,
      chance: c.chance,
      generic: c.generic ?? null,
      stars: stars === 'max' ? cat.maxStars(c.item, c.rarity) : Math.min(stars, cat.maxStars(c.item, c.rarity)),
    })).filter((c) => !(slotId === 'Slot_Weapon1' && offhandPinnedFull && !cat.allowsOffhand(cat.itemById.get(c.item))));
    // A piece another candidate of this slot beats on every line is never
    // tried: whatever build wears it, the same build wearing its beater
    // scores at least as well (catalog.mjs beatenOutright says what "beats"
    // takes). The search said nothing of them; `beatenOutright` lists them.
    const { kept, beaten } = cat.beatenOutright(slotId, list, { aptitude: cls.aptitude, charLevel: spec.loadout.level });
    for (const b of beaten) beatenOutright.push({ slot: slotId, item: b.cand.item, by: b.by.item });
    if (allowEmpty || slotId === 'Slot_OffhandWeapon') kept.push(null);
    candidates.set(slotId, kept);
  }
  // "You pinned a shield and now nothing one-handed is left to put in the other
  // hand" - which is only a question when the mainhand is still being CHOSEN.
  // Pinning both hands took this branch too, because a pinned slot has no
  // candidate list at all and `undefined?.some()` is falsy: pinning a legal
  // one-hander and a shield together was refused by name, on the grounds that
  // no legal one-hander existed. The genuinely illegal pairing - a two-hander
  // and a shield - is caught above, where both are known.
  if (offhandPinnedFull && candidates.has('Slot_Weapon1')
    && !candidates.get('Slot_Weapon1').some(Boolean)) {
    throw new Error('the pinned offhand leaves no legal one-handed mainhand for this class and level');
  }

  const augCandidates = new Map();
  // The sigils `augOptions` left out of a socket it searched, each with the
  // sentence that says why (`sigilWithheld`, below) - for the report.
  const withheldSigils = [];
  function augOptions(type) {
    let l = augCandidates.get(type);
    if (!l) {
      l = cat.augmentCandidates(type, { exclude: spec.exclude, includeUnreleased: spec.includeUnreleased ?? null })
        // A sigil grants a talent, and a talent belongs to exactly one class.
        // Every sigil fits the socket - one for each tier-4 node of every
        // tree: on build 26790459, 24 sigils, 6 a class, 3 a tree - and only
        // this class's grant it a node; offering the rest let the search pin
        // a Warrior talent into a Priest tree.
        .filter((a) => type !== 'AugmentDemonSigil'
          || (a.skills ?? []).some((s) => treeNodes.has(s)))
        // ...and of this class's, one whose node no character could hold by
        // a point is left out, with why (`sigilWithheld`).
        .filter((a) => {
          if (type !== 'AugmentDemonSigil') return true;
          const why = sigilWithheld(a.id);
          if (why) withheldSigils.push({ id: a.id, name: a.name ?? a.id, why });
          return !why;
        })
        .map((a) => a.id);
      l.push(null); // leaving a socket empty is a legitimate choice
      augCandidates.set(type, l);
    }
    return l;
  }

  // --- the talent tree, inside the search ----------------------------------
  // Talents used to be allocated once, AFTER the gear search had converged, so
  // every weapon was compared against a build with an empty tree. That is
  // backwards in both directions: Sharp Mind's CooldownReduction is worth more
  // on a weapon whose skills have long cooldowns, and a DemonSigil is worth a
  // whole tier-4 node that the gear search could not see. So the tree is
  // allocated as part of the build and re-allocated whenever what feeds it -
  // the sigils - changes.
  const talentTree = engine.talents.treeFor(spec.loadout.class);
  const treeNodes = new Set(talentTree.nodes.map((n) => n.skill));

  // A SIGIL INTO A TREE THE CLIENT SHUTS. A sigil hands its tier-4 node over
  // with no point, and the node's tree may be one no point can open on this
  // build: its root's release gate (props.talent.feature) fails
  // $HData.checkStatus@23008 (talents.mjs, THE RULE). Whether the server
  // honours a grant into such a tree is not on the client - an item's skills
  // reach the hero in st.Equipment.refreshAllItemSkills@10520, empty there -
  // and the node may need what only its tree brings: Divine Aura plays its
  // aura on a status only the Ascendancy tree applies, and the default Priest
  // plan of build 26790459 wore it, priced at +5 to both masteries. So a
  // sigil is offered by default only when every node it grants of this
  // class's trees passes both gates, its own and its tree root's, and a gate
  // this reader cannot judge counts as shut, as the walk counts it.
  // --include-all (the run's setting on the catalog, or the spec's
  // includeUnreleased) offers the others in every socket; a pin of a socket
  // holds one there, and so does a held tree that holds the node it grants.
  const includeAll = spec.includeUnreleased ?? cat.includesUnreleased?.() ?? false;
  const withheldWhy = new Map();
  function sigilWithheld(augId) {
    if (includeAll) return null;
    if (withheldWhy.has(augId)) return withheldWhy.get(augId);
    const item = cat.itemById.get(augId);
    const label = item?.name && item.name !== augId ? `${item.name} (${augId})` : augId;
    let why = null;
    for (const sk of (item?.skills ?? []).filter((s) => treeNodes.has(s))) {
      const n = talentTree.byId.get(sk);
      const t = talentTree.trees[n.tree];
      const own = engine.talents.gateOf(sk);
      const shut = own.open === false ? `whose own release gate this build shuts (props.talent.feature ${own.status})`
        : own.open !== true ? `whose own release gate is not judged (${own.why})`
          : t.gate.open === false ? `whose root this build shuts (props.talent.feature ${t.gate.status})`
            : t.gate.open !== true ? `whose root's release gate is not judged (${t.gate.why})` : null;
      if (!shut) continue;
      const named = engine.talents.treeNamed(spec.loadout.class, sk);
      why = `${label} withheld: it grants ${n.name}, a node of the ${t.name} tree, ${shut}. Whether the server `
        + 'honours that grant is not in the client (st.Equipment.refreshAllItemSkills, where an item\'s skills reach the hero, is empty there)'
        + (named.length ? `, and ${n.name} names what only that tree brings: ${named.join(', ')}` : '')
        + '. --include-all, or a pin of the socket, offers it';
      break;
    }
    withheldWhy.set(augId, why);
    return why;
  }
  const heldSigilSockets = new Set(spec.pinnedTalents
    ? Object.entries(spec.loadout.augments ?? {}).filter(([key, augId]) => augId && key.endsWith('/AugmentDemonSigil')
      && (cat.itemById.get(augId)?.skills ?? []).some((sk) => treeNodes.has(sk) && (spec.loadout.talents ?? {})[sk] != null))
      .map(([key]) => key)
    : []);
  const sigilAdmitted = (augId, key) => !sigilWithheld(augId) || pinnedAug.has(key) || heldSigilSockets.has(key);

  /** The tier-4 talents this build's sigils hand over for free. */
  function grantedTalents(loadout) {
    const granted = new Set();
    for (const [key, augId] of Object.entries(loadout.augments ?? {})) {
      if (!key.endsWith('/AugmentDemonSigil') || !augId) continue;
      // Only a sigil the search may offer, or one a pin holds, counts: a
      // withheld one in a seed is taken off by `pruneAugments`.
      if (!sigilAdmitted(augId, key)) continue;
      for (const sk of cat.itemById.get(augId)?.skills ?? []) {
        // A sigil grants a talent, and a talent belongs to exactly one class.
        // Without this check a Warrior sigil lands on a Priest and inserts a
        // node into a tree it is not part of.
        if (treeNodes.has(sk)) granted.add(sk);
      }
    }
    return granted;
  }

  function allocateTalents(loadout, { byObjective = false } = {}) {
    if (spec.pinnedTalents) return null;
    const granted = grantedTalents(loadout);
    // Ranking a point by the REAL objective costs one evaluation per candidate
    // per point. That is worth paying once the gear has settled, and not worth
    // paying inside every pass, so the search allocates by the cheap heuristic
    // while it moves and re-allocates by the objective when it stops.
    // The value of a point is the DELTA it buys, not the score of the build
    // that holds it - `suggest` stops when the best remaining point is worth
    // nothing, and an absolute score is never zero.
    const at = (ranks, extra) => {
      const trial = clone(loadout);
      trial.talents = { ...Object.fromEntries(ranks), ...extra };
      try { return scoreOf(trial).score; } catch { return -Infinity; }
    };
    const value = byObjective
      ? (id, atRank, ranks) => at(ranks, { [id]: atRank }) - at(ranks, {})
      : null;
    // (Every point a step of the walk weighs, asked ahead of the walk's
    // asking - talents.mjs `suggest`, `prefetch`.)
    const prefetch = byObjective && pricer ? (list) => {
      if (pricer.disabled || !list.length) return;
      const base = clone(loadout);
      base.talents = { ...Object.fromEntries(list[0][2]) };
      foresee(base);
      for (const [id, atRank, ranks] of list) {
        const trial = clone(loadout);
        trial.talents = { ...Object.fromEntries(ranks), [id]: atRank };
        foresee(trial);
      }
    } : null;
    const alloc = engine.talents.suggest(loadout.class, {
      level: loadout.level, points: spec.talentPoints ?? null, granted, value, prefetch,
    });
    loadout.talents = alloc.ranks;
    return { ...alloc, granted: [...granted] };
  }

  /**
   * Coordinate ascent on the ALLOCATION itself: move one point from where it is
   * to somewhere it is worth more, keep the move if the objective agrees, and
   * repeat until nothing moves.
   *
   * A greedy that walks tiers in order cannot revisit a decision, and on a tree
   * with thresholds it does not get a second chance: taking a tier-1 node opens
   * a branch, so the first few points decide which seven nodes are even
   * reachable. On the Warrior that showed up as one point in the wrong place
   * being worth 3% - the branch spends four points to open tier 3 and the
   * greedy had already committed them elsewhere.
   *
   * Every candidate is checked against the real rules before it is scored, so
   * nothing here can produce an allocation a character could not have - the
   * client's rule, tree by tree (talents.mjs illegalAllocation) - and, as the
   * walk does, no point lands in a node whose release gate this reader cannot
   * judge.
   */
  function refineTalents(loadout, granted) {
    if (spec.pinnedTalents) return false;
    const tree = engine.talents.treeFor(loadout.class);
    const points = engine.talents.pointsAt(loadout.level, spec.talentPoints ?? null);
    if (!points) return false;
    const offered = tree.nodes.filter((n) => engine.talents.gateOf(n.skill).open === true);
    let best = scoreOf(loadout);
    let moved = false;
    for (let round = 0; round < 6; round++) {
      let bestMove = null;
      const ranks = { ...(loadout.talents ?? {}) };
      const held = Object.keys(ranks).filter((id) => !granted.has(id));
      // Every legal move of one point, in order - laid out first so that
      // they can be asked ahead (`foresee`); nothing in a round depends on
      // another move's score.
      const moves = [];
      for (const from of held) {
        for (const node of offered) {
          if (granted.has(node.skill)) continue;
          if (node.skill === from) continue;
          const trial = { ...ranks };
          if ((trial[from] ?? 0) <= 1) delete trial[from]; else trial[from] -= 1;
          trial[node.skill] = (trial[node.skill] ?? 0) + 1;
          if (engine.talents.illegalAllocation(loadout.class, trial, {
            level: loadout.level, points, granted,
          })) continue;
          const probe = clone(loadout);
          probe.talents = trial;
          moves.push({ trial, probe });
        }
      }
      for (const m of moves) foresee(m.probe, best);
      for (const { trial, probe } of moves) {
        let got;
        try { got = scoreOf(probe); } catch { continue; }
        if (better(got, best) && (!bestMove || better(got, bestMove.score))) {
          bestMove = { ranks: trial, score: got };
        }
      }
      if (!bestMove) break;
      loadout.talents = bestMove.ranks;
      best = bestMove.score;
      moved = true;
    }
    return moved;
  }

  // --- progress ------------------------------------------------------------
  // What the search is doing, for a caller that shows it: `onProgress(n,
  // status)`, n the builds priced so far (as it always was) and `status` the
  // rest - the phase, the seed and its pass, the fights priced at each count
  // of timelines, the best score a finished seed reached (at the engine's
  // count, as the final ranking holds it), and the time left where it can be
  // said. Called at most four times a second, and at every change of phase.
  //
  // THE TIME LEFT is said only from time measured on this run: the seeds are
  // searched one after another from comparable starts, so once one has
  // finished the ones left are estimated at the mean of those finished. The
  // polish that follows starts from a converged build and is not estimated
  // until it starts; it is a known number of steps (three rounds at most), so
  // within it the rounds left are estimated at the mean of those done. Before
  // any of that is measured the time left is `null` - unknown, not guessed.
  const t0 = performance.now();
  const prog = {
    phase: 'seeds', seed: 0, seeds: 0, seedName: null, pass: 0, round: 0, rounds: 0,
    best: null, current: null, seedMs: [], seedStart: t0, roundMs: [], roundStart: t0, polishStart: null,
  };
  let lastTick = -Infinity;
  function status(now) {
    const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
    let remaining = null, remainingNote = null;
    if (prog.phase === 'seeds') {
      if (prog.seedMs.length) {
        const m = mean(prog.seedMs);
        const left = prog.seeds - prog.seedMs.length;
        // The seed in hand, if it is not the one just timed, is taken to be
        // as long as the mean, less what it has run.
        const inHand = prog.seedMs.length < prog.seed;
        remaining = (inHand ? Math.max(0, m - (now - prog.seedStart)) + m * Math.max(0, left - 1) : m * left) / 1000;
        remainingNote = 'seeds';
      } else remainingNote = 'unknown until the first seed is searched';
    } else if (prog.phase === 'polish') {
      if (prog.roundMs.length) {
        const m = mean(prog.roundMs);
        const left = prog.rounds - prog.roundMs.length;
        remaining = (Math.max(0, m - (now - prog.roundStart)) + m * Math.max(0, left - 1)) / 1000;
        remainingNote = 'at most';
      } else remainingNote = 'unknown until the first polish round is done';
    } else if (prog.phase === 'final') {
      remainingNote = 'the last checks';
    }
    return {
      phase: prog.phase, seed: prog.seed, seeds: prog.seeds, seedName: prog.seedName, pass: prog.pass,
      round: prog.round, rounds: prog.rounds,
      evaluations: counter,
      priced: Object.fromEntries([...priced].map(([k, e]) => [k, e.n])),
      best: prog.best, current: prog.current,
      elapsed: (now - t0) / 1000, remaining, remainingNote,
      // With pricing workers: how many, and how the prices came so far.
      workers: pricer ? { size: pricer.size, ...took, waitMs: Math.round(took.waitMs), ...pricer.stats } : null,
    };
  }
  function tick(force = false) {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastTick < 250) return;
    lastTick = now;
    onProgress(counter, status(now));
  }

  let counter = 0;
  // WHAT THE SEARCH HAS SPENT, for its progress line and the profile in the
  // result: every fight it priced, by the count of timelines it was priced
  // over (`once` for a build that plays none), and the time each count took.
  const priced = new Map();
  const account = (r, count) => {
    const e = priced.get(r.gb ? count : 'once') ?? { n: 0, ms: 0 };
    e.n++; e.ms += r.ms;
    priced.set(r.gb ? count : 'once', e);
  };

  // --- prices --------------------------------------------------------------
  // A PRICE is one evaluation of a build at one count of timelines, kept as
  // the record the search compares by (evalpool.mjs `priceRecord`). It is a
  // function of the build and the count alone, so it may be computed anywhere
  // and at any time before it is used: on this thread when it is needed, or
  // ahead of need on a pricing worker (`spec.workers`, evalpool.mjs) - which
  // is the whole of what the workers change. Every decision below is taken
  // here, in the order it always was, from the same numbers.
  const priceOpts = (count) => ({
    target, rank, mix, policy, goal: simGoal, ...(count < fullFights ? { giveBackFights: count } : {}),
  });
  const priceHere = (loadout, count, lookahead = null) => {
    const t = performance.now();
    const ev = engine.evaluate(loadout, { ...priceOpts(count), ...(lookahead != null ? { lookahead } : {}) });
    return priceRecord(scorer, ev, performance.now() - t);
  };
  // THE LOOK-AHEAD SCREEN (SCREEN_LEAD). By rotation: whether the first price
  // of it this thread took both ways said priority order wins it by enough.
  // Set from the prices in the order this thread takes them, which is the
  // order it always takes them in, so which key a price is taken under below
  // is decided the same way every run. A price asked ahead before its
  // rotation was known is asked both ways; taken once the rotation is known
  // to screen, it is asked again in priority order alone - priced in vain,
  // never a different number.
  const screening = screenLookahead && searchFights < fullFights && (engine.opts.lookahead ?? 0) > 0;
  const screenOf = new Map();
  const screenTook = { screened: 0, redone: 0, missed: 0 };
  /** The key a price of `loadout` over `count` is asked and kept under: its own, or marked to skip the look-ahead. */
  const pk = (key, loadout, count) => (screening && count === searchFights && loadout
    && screenOf.get(engine.rotationKey(loadout, rank)) === true ? key + SCREENED : key);
  const plainKey = (k) => (k.endsWith(SCREENED) ? k.slice(0, -SCREENED.length) : k);
  // Prices handed back ahead of need, by `${key}@${count}`; each is taken
  // once, by the first comparison that asks for it.
  const ahead = new Map();
  let pricer = null;
  // How each price the search took came: already back from a worker, waited
  // for on one, or taken on this thread - and the time spent waiting.
  const took = { ahead: 0, waited: 0, here: 0, waitMs: 0, hereBy: {}, frontierMs: 0, playMs: 0 };
  // WHERE THE TIME WENT, by seed and by phase of it (the profile's
  // `phases`): the wall time each spent, the prices it took at each count of
  // timelines and what they took to compute, how each came (back already,
  // waited for, or priced on this thread) and the time spent waiting, and how
  // many it found in the cache. A phase entered inside another (the infusion
  // plan a gear step asks for, say) is booked to itself and given back.
  const meter = { at: performance.now(), seed: 'setup', where: 'setup', book: {} };
  const bucket = () => {
    const s = (meter.book[meter.seed] ??= {});
    return (s[meter.where] ??= { ms: 0, n: {}, priceMs: {}, hits: 0, ahead: 0, waited: 0, waitMs: 0, here: 0, hereMs: 0 });
  };
  function enter(where, seed = meter.seed) {
    const now = performance.now();
    bucket().ms += now - meter.at;
    const back = meter.where;
    meter.where = where; meter.seed = seed; meter.at = now;
    return back;
  }
  const metered = (where, fn) => (...a) => {
    const back = enter(typeof where === 'function' ? where(...a) : where);
    try { return fn(...a); } finally { enter(back); }
  };
  function price(key, loadout, count) {
    const pkey = pk(key, loadout, count);
    const screened = pkey !== key;
    const k = `${pkey}@${count}`;
    let r = ahead.get(k);
    const b = bucket();
    if (r) { took.ahead++; b.ahead++; }
    // Waited for when a worker has it in hand or one stands idle to take it
    // now. When every worker is busy with prices asked ahead, it is taken
    // here instead of queued behind them, and not asked of the pool again.
    if (!r && pricer && !pricer.disabled) {
      const free = pricer.idle;
      if (pricer.out(pkey, count) || free > 0) {
        pricer.request(pkey, count, loadout, { tier: 'now' });
        const t = performance.now();
        if (pricer.wait(pkey, count)) r = ahead.get(k);
        const waited = performance.now() - t;
        took.waitMs += waited;
        b.waitMs += waited;
        if (r) { took.waited++; b.waited++; }
      } else pricer.drop(pkey, count);
    }
    if (r) ahead.delete(k);
    else {
      r = priceHere(loadout, count, screened ? 0 : null);
      took.here++;
      b.here++;
      b.hereMs += r.ms;
      took.hereBy[count] = (took.hereBy[count] ?? 0) + 1;
    }
    if (screened && !r.gb) {
      // Played once: this price is the build's last, so it is played both ways.
      const first = r.ms;
      r = priceHere(loadout, count);
      r.ms += first;
      screenTook.redone++;
    } else if (screened) screenTook.screened++;
    if (screening && !screened && r.lead != null) {
      const rk = engine.rotationKey(loadout, rank);
      const known = screenOf.get(rk);
      if (known === undefined) screenOf.set(rk, r.gb && r.lead >= SCREEN_LEAD);
      // ...and a build of a screened rotation the look-ahead turned out to win
      // when a settle played it both ways: what the screen got wrong.
      else if (known === true && r.lead < 0) screenTook.missed++;
    }
    account(r, count);
    b.n[count] = (b.n[count] ?? 0) + 1;
    b.priceMs[count] = (b.priceMs[count] ?? 0) + r.ms;
    return r;
  }

  const evalCache = new Map();
  // Only the decisions matter, so key on them rather than the whole object.
  function keyOf(loadout) {
    return cat.combatSlots().map((s) => {
      const g = loadout.gear[s.id];
      // ...and what the piece is infused with. Without it the first plan the
      // infusion pass scored would be served back for every other one.
      return g ? `${s.id}=${g.item}/${g.rarity ?? ''}:${g.stars ?? 0}${g.flawless ? 'f' : ''}~${g.generic ?? ''}`
        + `^${g.infusion ?? ''}/${g.infusionStat ?? ''}${g.prismatic ? '!' : ''}` : '';
    }).join('|')
      + '#' + Object.entries(loadout.augments).filter(([, v]) => v).sort().map(([k, v]) => k + '=' + v).join('|')
      + '$' + Object.entries(loadout.skills ?? {}).sort().map(([k, v]) => k + '=' + v.join('+')).join('|')
      + '&' + Object.entries(loadout.runes ?? {}).filter(([, x]) => x).sort().join('|')
      + '%' + Object.entries(loadout.talents ?? {}).sort().map(([k, v]) => k + ':' + v).join('|');
  }
  function scoreOf(loadout) {
    const key = keyOf(loadout);
    let v = evalCache.get(key);
    if (v !== undefined) {
      bucket().hits++;
      // A seed's build whose ranking climb is still owed (see the seeds
      // below) is met as the ranking would have left it: at the engine's
      // count.
      if (v.rankOwed) { delete v.rankOwed; atFull(v); }
    }
    if (v === undefined) {
      // Over the search's own count of timelines (SEARCH_GIVE_BACK_FIGHTS);
      // `settle` prices it over the engine's when a comparison asks.
      const r = price(key, loadout, searchFights);
      // Ties are common and they are not noise: a shield's atbRatio is
      // `{armor: 0.337}` and nothing else, so for a dps goal every offhand -
      // and no offhand at all - scores identically, and whichever one a restart
      // happened to seed would stick. That reads as a considered choice when it
      // is a coin flip. So the comparison is lexicographic: the objective
      // first, then the total magnitude of everything the build grants. A
      // Legendary shield beats a Rare one and both beat an empty slot, even
      // when the goal cannot tell them apart - which is what a player expects
      // and is never worse. `indifferent` below then NAMES the slots where this
      // happened, so the output says "makes no difference" rather than quietly
      // asserting a preference.
      // (`tie`, summed over ev.mods.flat - evalpool.mjs `priceRecord`.)
      // Third rung of the ladder: a DemonSigil hands over a whole tier-4 talent
      // for nothing, and most of those talents declare no affix, no effect and
      // no status - so the objective and the stat tiebreak are both blind to
      // them and the socket stayed empty. An empty socket is never better than
      // a free talent, so "how many talents did this build get for free" breaks
      // the tie, and the output says the pick is not scoreable rather than
      // presenting it as a considered choice.
      // Only the talents of a sigil the search may offer, or a pin holds: a
      // node a withheld one grants is no free talent here (`sigilWithheld`).
      const grants = Object.entries(loadout.augments ?? {})
        .filter(([k, v2]) => v2 && k.endsWith('/AugmentDemonSigil') && sigilAdmitted(v2, k))
        .reduce((n, [, v2]) => n + (cat.itemById.get(v2)?.skills ?? []).filter((s) => treeNodes.has(s)).length, 0);
      // Fourth rung, same argument: a set rank whose scripted effect this model
      // does not score is still never worse than not having it. Where six
      // pieces of one infusion and four of it come to the same number, the six
      // also light the branch behind `rank >= 3`.
      // (`sets`, the ranks of ev.infusions.sets - `priceRecord`.)
      // `full`: priced over the engine's count already - asked at it, or
      // played once because it holds no roll the timelines roll. Otherwise
      // `level` is the count it was priced over and `at` keeps what to price
      // over more (the loadout as it stood: a caller may change its own
      // afterwards).
      const full = !(searchFights < fullFights) || !r.gb;
      v = {
        score: r.score, tie: r.tie, grants, sets: r.sets, se: r.se, full, at: full ? null : clone(loadout),
        level: full ? fullFights : searchFights,
        // ...and the score timeline by timeline, to pair with another's
        // (see `errorOf`).
        series: full ? null : r.series ?? null,
        key,
      };
      evalCache.set(key, v);
      loadoutOf.delete(key);
      counter++;
      tick();
    }
    return v;
  }
  // A score priced over more timelines, in place - every later comparison,
  // and the cache, see that price. The counts it climbs through: the
  // search's, then SETTLE_STEP times as many at each step, to the engine's.
  const settledAt = new Map();
  const nextCount = (k) => Math.min(fullFights, k * SETTLE_STEP);
  function raise(v, count) {
    if (v.full !== false || !v.at || count <= v.level) return;
    const r = price(v.key, v.at, count);
    // (Its timelines at the count it leaves are kept: see PAIR_FROM.)
    if (v.series) (v.byCount ??= {})[v.level] = v.series;
    v.score = r.score;
    v.se = r.se;
    v.level = count;
    v.full = count >= fullFights;
    v.series = v.full ? null : r.series ?? null;
    if (v.full) v.at = null;
    settledAt.set(count, (settledAt.get(count) ?? 0) + 1);
    counter++;
    tick();
  }
  // ...and to the engine's count, which the final ranking asks of every
  // score it compares (see SEARCH_GIVE_BACK_FIGHTS) - through the counts a
  // comparison climbs, so a build held against others afterwards has a price
  // at each of them to be paired at (PAIR_FROM).
  const atFull = (v) => {
    if (v && v.full === false) {
      // (The prices at every count it climbs through are asked for at once:
      // each is a fight of its own, and only the raises wait on each other.)
      askFull(v);
      for (let k = nextCount(v.level); k < fullFights; k = nextCount(k)) raise(v, k);
      raise(v, fullFights);
    }
    return v;
  };
  const askFull = (v) => {
    for (let k = nextCount(v.level); k < fullFights; k = nextCount(k)) foreRaise(v, k);
    foreRaise(v, fullFights);
  };

  // Lexicographic: objective, then stat magnitude, then free talents, then
  // infusion set ranks. Two objectives a count of timelines cannot tell
  // apart - inside SETTLE_SE of the error of their difference, and not the
  // same number (two builds that play the same fight are one fight at any
  // count) - are priced over more first, up to the engine's count.
  const EPS = 1e-9;
  // The error of a - b. Two scores priced at one count were dealt the same
  // rolls timeline by timeline (sim.mjs `giveBackDie`: the i-th roll of a
  // give-back is one number in every build), so their difference is held to
  // the spread of its own pairs, which the shared luck takes out; otherwise
  // to the two errors as if they shared none.
  const errorOf = (a, b) => {
    const x = a.series, y = b.series;
    if (x && y && x.length === y.length && x.length > 1) {
      const d = x.map((v, i) => v - y[i]);
      const m = d.reduce((s, v) => s + v, 0) / d.length;
      return Math.sqrt(d.reduce((s, v) => s + (v - m) ** 2, 0) / (d.length - 1) / d.length);
    }
    return Math.hypot(a.se ?? 0, b.se ?? 0);
  };
  // The one priced over fewer timelines climbs to the other's count; two at
  // one count climb a step together; one at the engine's count (or played
  // once) leaves the other to climb alone - until they are told apart or
  // both stand at the engine's count. `climbs` is that rule: the next climb
  // of `a` against `b` as [[entry, count], ...], or null when they are told
  // apart. (The lookahead below plays the same rule, so it is said once.)
  // (False while a seed is searched: see SEARCH_GIVE_BACK_FIGHTS.)
  let settling = true;
  let pairedParted = 0;
  const partedAudit = auditParted ? { agree: 0, disagree: [] } : null;
  // PAIRED AT THE LOWER COUNT. Of two priced over different counts, the one
  // over more was priced over the other's count on its way up, and kept it
  // (`byCount`); held to their pairs there - dealt the same rolls - they are
  // told apart where their two errors taken as if they shared no luck could
  // not, and the one over fewer climbs no further. The pairs' order must be
  // the scores' order, or it climbs as before: what `ladder` then compares is
  // the two prices as they stand. From PAIR_FROM timelines up, where the
  // pairs' own spread is read off enough of them to hold SETTLE_SE to its
  // word. Measured on build 27121859, level-35 Mage, the first seed of a
  // search that settled every seed: of 140 candidates priced again over 512
  // timelines against a build priced there, 107 were told apart so at 64, and
  // the 512 priced each of the 107 the same way round.
  // NO SPREAD IS NO EVIDENCE. Pairs that differ by the same amount on every
  // timeline - a roll one build holds that none of them happened to roll, say
  // - have a spread of nothing, and nothing would part them at any gap; more
  // timelines may roll it. They climb as before. (`settleUnpaired` turns the
  // rule off: every such pair climbs.)
  const PAIR_FROM = 64;
  const pairedApart = (lo, hi, level) => {
    if (settleUnpaired || level < PAIR_FROM) return false;
    return pairsPart(lo.series, hi.byCount?.[level], lo.score, hi.score);
  };
  // (`why`, when given, is told when a pair was parted on its paired timelines.)
  const climbs = (a, b, why = null) => {
    if (!settling) return null;
    if (!(a.full === false || b.full === false)) return null;
    const d = Math.abs(a.score - b.score);
    if (!(d > EPS && d <= SETTLE_SE * errorOf(a, b))) return null;
    const la = a.full === false ? a.level : fullFights, lb = b.full === false ? b.level : fullFights;
    if ((la < lb && pairedApart(a, b, la)) || (lb < la && pairedApart(b, a, lb))) { if (why) Object.assign(why, la < lb ? { parted: true, lo: a, hi: b } : { parted: true, lo: b, hi: a }); return null; }
    if (la < lb) return [[a, lb === fullFights ? nextCount(la) : lb]];
    if (lb < la) return [[b, la === fullFights ? nextCount(lb) : la]];
    return [[a, nextCount(la)], [b, nextCount(lb)]];
  };
  const settleClose = (a, b) => {
    const why = { parted: false };
    for (let c; (c = climbs(a, b, why));) {
      // Both climb: the second is asked for before the first is waited on.
      if (c.length > 1) foreRaise(c[1][0], c[1][1]);
      for (const [v, count] of c) raise(v, count);
    }
    if (!why.parted) return;
    pairedParted++;
    // THE AUDIT: what the pair's order would have been had the one over fewer
    // climbed to the engine's count, as it did before the rule - priced here,
    // aside, so nothing the search holds moves.
    if (partedAudit) {
      const { lo, hi } = why;
      const r = priceHere(lo.at, fullFights);
      const climbed = { ...lo, score: r.score, se: r.se, full: true, level: fullFights, series: null };
      if (ladder(lo, hi) === ladder(climbed, hi) && ladder(hi, lo) === ladder(hi, climbed)) partedAudit.agree++;
      else partedAudit.disagree.push({ lo: lo.key, at: lo.level, score: lo.score, full: r.score, against: hi.score });
    }
  };
  const better = (a, b) => {
    settleClose(a, b);
    return ladder(a, b);
  };
  // The ladder alone, on two scores already told apart or settled.
  const ladder = (a, b) => {
    if (a.score > b.score + EPS) return true;
    if (a.score < b.score - EPS) return false;
    if (a.tie > b.tie + EPS) return true;
    if (a.tie < b.tie - EPS) return false;
    if ((a.grants ?? 0) !== (b.grants ?? 0)) return (a.grants ?? 0) > (b.grants ?? 0);
    return (a.sets ?? 0) > (b.sets ?? 0);
  };

  // --- pricing ahead of need -----------------------------------------------
  // With `spec.workers` the builds the search is about to compare are handed
  // to a pool of workers before they are needed (evalpool.mjs), first needed
  // first: what the search is waiting on; then the step in hand - its options
  // and every climb its comparisons will ask for, as the prices they follow
  // from come back (`lookahead`); then each plan the infusion pass will try
  // and each point the talent passes will move, and the climbs those land
  // close enough to ask; then, behind everything, every move of every slot,
  // pool, rune and socket from the build as it stands (`frontier`). None of
  // this decides anything. A price asked for and never used is time spent on
  // a worker; one not asked for is priced when it is needed, here or on a
  // worker; the decisions are the ones above, taken in the same order.
  //
  // Where it pays, measured on build 27121859: a search spends most of its
  // time pricing close pairs again over 64 and 512 timelines, one after
  // another - 71% of a level-10 Warrior's. Asked ahead only against the build
  // a step started from, they were mostly the wrong ones, and four workers
  // did no better than one thread; played ahead through the step, the same
  // search on four workers took 262 seconds against one thread's 805, to the
  // same answer.
  const poolSize = Math.max(0, Math.floor(spec.workers ?? 0));
  // Asked ahead from which build the search stood on (`gen` counts the
  // builds it has stood on): a price asked from a build the search has since
  // moved off and not yet handed out is dropped, and what is kept of one it
  // left more than PURGE_GENS builds ago is let go (`frontier`).
  let gen = 0;
  const PURGE_GENS = 16;
  const genOf = new Map();          // `${key}@${count}` -> gen
  // The build asked ahead under a key, until it is in the cache, and the
  // entry it is to be held against: key -> { loadout | vs, gen }.
  const loadoutOf = new Map();
  const rival = new Map();
  const held = (key) => loadoutOf.get(key)?.loadout;
  const hold = (key, loadout) => loadoutOf.set(key, { loadout, gen });
  const ask = (c, count, tier) => {
    const k = `${c.key}@${count}`;
    if (ahead.has(k)) return;
    const loadout = c.at ?? held(c.key);
    if (!loadout) return;
    if (!pricer.pending(c.key, count)) genOf.set(k, gen);
    pricer.request(c.key, count, loadout, { tier });
  };
  // A climb about to be waited on, asked for first.
  const foreRaise = (v, count, tier = 'now') => {
    if (!pricer || pricer.disabled || v.full !== false || count <= v.level) return;
    ask(v, count, tier);
  };
  // One step of `settleClose` between `c` (a cache entry, or a price come
  // back) and `ref`, asked ahead instead of taken.
  function foreSettle(c, ref) {
    for (const [v, count] of climbs(c, ref) ?? []) foreRaise(v, count, 'soon');
  }
  function onPrice(pkey, count, r) {
    const k = `${pkey}@${count}`;
    r.gen = genOf.get(k) ?? gen;
    genOf.delete(k);
    ahead.set(k, r);
    const key = plainKey(pkey);
    const ref = rival.get(key)?.vs;
    if (ref && r.gb && count < fullFights) {
      foreSettle({ key, at: evalCache.get(key)?.at ?? null, score: r.score, se: r.se, series: r.series, level: count, full: false }, ref);
    }
    if (step) playStep();
  }

  // THE STEP IN HAND, PLAYED AHEAD. A step of a pass - one slot, one skill
  // pool, one rune, one socket - holds each option against the best so far,
  // in order (`better`), and a comparison too close to call prices both
  // builds over more timelines first (`settleClose`): most of a search's
  // time, and one price after another. So the step is played here on the
  // prices back so far, each time one comes back, deciding nothing: every
  // climb its comparisons will ask for is asked of the pool as soon as the
  // prices it follows from are in. Where a price is not back yet the play
  // goes on as the scores in hand say, and a wrong guess costs a worker's
  // time, never a decision.
  let step = null;
  /** The options of the step about to be taken, in the order it takes them, against `inc`. */
  function lookahead(trials, inc) {
    if (!pricer || pricer.disabled) return;
    const keys = trials.map(keyOf);
    step = { inc, keys };
    for (let i = 0; i < trials.length; i++) if (!evalCache.has(keys[i])) hold(keys[i], trials[i]);
    playStep();
  }
  function playStep() {
    if (!step || !pricer || pricer.disabled) return;
    const t0 = performance.now();
    try { playStepNow(); } finally { took.playMs += performance.now() - t0; }
  }
  function playStepNow() {
    // What the step will ask for, in the order it will ask: the pool's plan
    // (evalpool.mjs `plan`), replaced each time the step is played.
    const need = [];
    const want = (key, count, loadout) => {
      const p = pk(key, loadout, count);
      if (loadout && !ahead.has(`${p}@${count}`)) need.push({ key: p, count, loadout });
    };
    // Each build of the step as it would stand, by key - one build met twice
    // is one entry, as the cache makes it.
    const seen = new Map();
    const entry = (key) => {
      if (seen.has(key)) return seen.get(key);
      let e = null;
      const v = evalCache.get(key);
      if (v) {
        e = { key, score: v.score, se: v.se, series: v.series, level: v.level, full: v.full, at: v.at, tie: v.tie, grants: v.grants, sets: v.sets, byCount: v.byCount };
      } else {
        const r = ahead.get(`${pk(key, held(key), searchFights)}@${searchFights}`);
        if (r) {
          const full = !(searchFights < fullFights) || !r.gb;
          e = {
            key, score: r.score, se: r.se, series: full ? null : r.series ?? null, level: full ? fullFights : searchFights,
            full, at: full ? null : held(key) ?? null, tie: r.tie, grants: 0, sets: r.sets,
          };
        } else want(key, searchFights, held(key));
      }
      seen.set(key, e);
      return e;
    };
    // `raise` on a price already back; false, and asked for, when it is not.
    // ...and with `spareClimbs`, the climb after it asked too, as spare work
    // (evalpool.mjs 'spare'): whether the pair is still too close to call over
    // `count` is known only once that price is back, and the next count is
    // eight times the work, one price after the other. Asked now, it is
    // priced on a worker that would stand idle, and is often wasted; it
    // decides nothing either way.
    const climb = (e, count) => {
      if (e.full !== false || count <= e.level) return true;
      const r = ahead.get(`${e.key}@${count}`);
      if (!r) {
        const at = e.at ?? held(e.key);
        want(e.key, count, at);
        if (spareClimbs && at && count < fullFights) {
          const n = nextCount(count), k = `${e.key}@${n}`;
          if (!ahead.has(k) && !pricer.pending(e.key, n)) {
            genOf.set(k, gen);
            pricer.request(e.key, n, at, { tier: 'spare' });
          }
        }
        return false;
      }
      if (e.series) e.byCount = { ...e.byCount, [e.level]: e.series };
      e.score = r.score; e.se = r.se; e.level = count; e.full = count >= fullFights;
      e.series = e.full ? null : r.series ?? null;
      return true;
    };
    const wins = (a, b) => {
      for (let c; (c = climbs(a, b));) {
        let all = true;
        for (const [v, count] of c) if (!climb(v, count)) all = false;
        if (!all) break;
      }
      return ladder(a, b);
    };
    const inc = entry(step.inc.key);
    if (inc) {
      let run = inc;
      for (const key of step.keys) {
        const e = entry(key);
        if (e && wins(e, run)) run = e;
      }
      wins(run, inc);
    }
    for (const n of need) {
      const k = `${n.key}@${n.count}`;
      if (!pricer.pending(n.key, n.count)) genOf.set(k, gen);
    }
    pricer.plan(need);
  }
  /**
   * Ask ahead for `loadout`, to be held against `vs` (a cache entry, or
   * null): 'soon' for a build about to be priced, 'later' for one that may be.
   */
  function foresee(loadout, vs = null, tier = 'soon') {
    if (!pricer || pricer.disabled) return;
    const key = keyOf(loadout);
    const v = evalCache.get(key);
    if (v) { if (vs && v.full === false) foreSettle(v, vs); return; }
    if (vs) rival.set(key, { vs, gen });
    const p = pk(key, loadout, searchFights);
    const k = `${p}@${searchFights}`;
    if (ahead.has(k) || pricer.pending(p, searchFights)) return;
    hold(key, loadout);
    genOf.set(k, gen);
    pricer.request(p, searchFights, loadout, { tier });
  }
  /**
   * Every single move from `cur` the coordinate passes will try (ascend), at
   * the search's count and behind everything else: the remaining gear slots
   * in the order given first, then the skill pools, the runes and the
   * sockets, then the slots before (which the next pass tries, if nothing
   * moves). The climbs a close one will need are the step's to ask, when it
   * is taken (`lookahead`). Prices asked from a build the search has left,
   * and not yet handed out, are dropped.
   */
  let foreseenFrom = null;
  function frontier(cur, gearOrder = null) {
    if (!pricer || pricer.disabled) return;
    const t0 = performance.now();
    try { frontierNow(cur, gearOrder); } finally { took.frontierMs += performance.now() - t0; }
  }
  function frontierNow(cur, gearOrder) {
    pricer.poll();
    const here = keyOf(cur);
    if (here === foreseenFrom) return;
    foreseenFrom = here;
    gen++;
    pricer.dropQueued((job) => {
      const k = `${job.key}@${job.count}`;
      if ((genOf.get(k) ?? gen) >= gen) return false;
      genOf.delete(k);
      return true;
    });
    // ...and what was kept of a build left long ago, priced or not: a search
    // seldom stands on one again, and kept it is memory that grows with
    // every move of a search that runs for hours.
    if (gen % PURGE_GENS === 0) {
      const old = gen - PURGE_GENS;
      for (const [k, r] of ahead) if (r.gen < old) ahead.delete(k);
      for (const [k, x] of loadoutOf) if (x.gen < old) loadoutOf.delete(k);
      for (const [k, x] of rival) if (x.gen < old) rival.delete(k);
      for (const [k, g] of genOf) {
        const at = k.lastIndexOf('@');
        if (g < old && !pricer.pending(k.slice(0, at), Number(k.slice(at + 1)))) genOf.delete(k);
      }
    }
    // MADE ONE AT A TIME, AS A WORKER COMES FREE FOR ONE. These are the
    // widest asks and the last taken: most are let go unpriced when the
    // search moves, and made all at once they cost this thread a copy of the
    // build and its key apiece - two hundred thousand of them in a
    // level-10 search, on the thread every decision waits on. So the pool is
    // handed where to find them (`feed`), in the order they were asked in,
    // and takes the next when it has nothing else to hand out. What it takes
    // is what this asked for, from the build as it stood here.
    pricer.feed(foreseeLater(moves(clone(cur), gearOrder), gen));
  }
  /** `foresee(trial, null, 'later')`, for each trial as the pool takes it: the asks still worth making. */
  function* foreseeLater(trials, from) {
    for (const trial of trials) {
      const key = keyOf(trial);
      if (evalCache.has(key)) continue;
      const p = pk(key, trial, searchFights);
      const k = `${p}@${searchFights}`;
      if (ahead.has(k) || pricer.pending(p, searchFights)) continue;
      loadoutOf.set(key, { loadout: trial, gen: from });
      genOf.set(k, from);
      yield { key: p, count: searchFights, loadout: trial };
    }
  }
  /** Every single move from `cur`, in the order `frontier` asks them. */
  function* moves(cur, gearOrder) {
    const slots = gearOrder ? [...gearOrder, ...freeSlots.filter((id) => !gearOrder.includes(id))] : freeSlots;
    const gear = function* (slotId) {
      const carried = pinnedInfusion.has(slotId) ? null : (cur.gear[slotId]?.infusion ?? null);
      for (const pick of candidates.get(slotId)) {
        const trial = clone(cur);
        if (pick) trial.gear[slotId] = dress({ item: pick.item, rarity: pick.rarity, stars: pick.stars, generic: pick.generic }, carried);
        else delete trial.gear[slotId];
        pruneAugments(trial);
        yield trial;
      }
    };
    const head = gearOrder ? slots.slice(0, gearOrder.length) : [];
    for (const slotId of head) yield* gear(slotId);
    for (const p of engine.plan.pools(cur)) {
      if (pinnedSkills.has(p.key)) continue;
      const opts = combinations(p.options, p.slots, { repeats: p.repeats });
      if (opts.length < 2) continue;
      for (const pick of opts) {
        const trial = clone(cur);
        trial.skills[p.key] = pick;
        yield trial;
      }
    }
    for (const p of engine.talents.runePools(cur).filter((x) => !pinnedRunes.has(x.skill))) {
      for (const pick of [...p.options.map((r) => r.id), null]) {
        const trial = clone(cur);
        if (pick) trial.runes[p.skill] = pick; else delete trial.runes[p.skill];
        yield trial;
      }
    }
    // (The socket types listed by now: listing one is not free of
    // consequence - `augOptions` records the sigils it withholds - so one
    // listed after this asked is not asked for.)
    const listed = new Map(augCandidates);
    for (const sock of socketsOf(cat, cur)) {
      if (pinnedAug.has(sock.key)) continue;
      const opts = listed.get(sock.type);
      if (!opts) continue;
      for (const pick of opts) {
        const trial = clone(cur);
        if (pick) trial.augments[sock.key] = pick; else delete trial.augments[sock.key];
        if (sock.type === 'AugmentDemonSigil') {
          for (const g of grantedTalents(cur)) delete trial.talents[g];
          for (const g of grantedTalents(trial)) trial.talents[g] = 1;
        }
        yield trial;
      }
    }
    for (const slotId of slots.slice(head.length)) yield* gear(slotId);
  }
  // (A search under a policy prices on this thread alone - a policy is a
  // function, and no worker can be handed one - unless the caller also gives
  // what it was made of: `policyApl`, {apl, opts} with policy =
  // makePolicy(apl, opts) of rotation.mjs. The workers make the same policy
  // of it, and each one's first price is held to this thread's, as ever.)
  if (poolSize > 0 && (!policy || spec.policyApl)) {
    pricer = createEvalPool({
      size: poolSize, engine, depth: Math.max(1, Math.floor(spec.poolDepth ?? 1)),
      // (The commit left, watched on Windows: evalpool.mjs COMMIT_FLOOR.)
      ...(spec.poolCommit !== undefined ? { commit: spec.poolCommit } : {}),
      ...(spec.poolHeapMb ? { heapMb: spec.poolHeapMb } : {}),
      search: { target, rank, mix, goal, weights, simGoal, refLoadout: spec.loadout, full: fullFights, ...(policy ? { policyApl: spec.policyApl } : {}) },
      onPrice,
      // A worker's first price, priced again here: it must be this engine's.
      check: (key, count, r, loadout, lookahead) => samePrice(r, priceHere(loadout, count, lookahead)),
      // A price asked under a screened key is played in priority order alone.
      ...(screening ? { lookaheadOf: (key) => (key.endsWith(SCREENED) ? 0 : null) } : {}),
    });
    if (poolHolder) poolHolder.pool = pricer;
  }

  // --- infusion ---------------------------------------------------------------
  /**
   * A gear entry with its infusion fields set to `infusionId` (or cleared).
   * The bonus stat follows `statPolicy`, and only where the piece would be
   * paid it: a rating the piece can roll, on a piece of the infusion's own
   * faction.
   */
  function dress(entry, infusionId, stat = null) {
    if (!entry) return entry;
    const { infusion, infusionStat, prismatic, ...bare } = entry;
    const item = cat.itemById.get(entry.item);
    if (!infusionId || !item || !cat.canInfuse(item)) return bare;
    const out = { ...bare, infusion: infusionId };
    if (statPolicy === 'none') return out;
    const pool = cat.infusionBonusPool(item);
    const want = stat ?? (statPolicy === 'best' ? (pool.includes(infusionStat) ? infusionStat : pool[0]) : statPolicy);
    if (want && pool.includes(want) && cat.infusionBonusActive(item, { infusion: infusionId, infusionStat: want })) {
      out.infusionStat = want;
    }
    return out;
  }

  /** The armour this build wears that can carry an infusion the search may choose. */
  const freeInfusable = (l) => cat.combatSlots().map((s) => s.id).filter((id) => {
    const g = l.gear[id];
    return g?.item && !pinnedInfusion.has(id) && cat.canInfuse(cat.itemById.get(g.item));
  });

  /**
   * Assign infusions to the armour as a PLAN, and keep it if it wins.
   *
   * A plan is a multiset of (infusion, pieces) where each piece count lands
   * exactly on a cap - pieces between two caps add nothing to the set, so no
   * plan spends them there. Every (infusion, cap) is scored alone first, which
   * is three evaluations per infusion; every plan that fits the armour worn is
   * then ranked by the SUM of those single values, and only the best few are
   * evaluated for real. The sum is an estimate (penetration has increasing
   * returns, a stat row can saturate a cap) and is used only to choose what to
   * evaluate - the plan kept is the one whose real score is best.
   *
   * Pieces a set does not need are handed an infusion of their own faction when
   * a bonus stat is being priced, because one matched piece lights its bonus
   * line whatever the set's rank.
   */
  const INFUSION_SHORTLIST = 8;
  // The largest share of a build's score any plan has added so far in this
  // run. The gear pass uses it to decide whether a piece that ADDS an
  // infusable slot is worth re-planning for - see there.
  let planGainSeen = 0;
  function infusionPass(cur, best) {
    if (!infusionIds.length) return null;
    const slots = freeInfusable(cur);
    if (!slots.length) return null;
    const caps = cat.infusionCaps;
    const itemOf = (slotId) => cat.itemById.get(cur.gear[slotId].item);
    // Pieces the user infused by pin still count towards their own set.
    const fixed = new Map();
    for (const id of pinnedInfusion) {
      const inf = cur.gear[id]?.infusion;
      if (inf) fixed.set(inf, (fixed.get(inf) ?? 0) + 1);
    }
    const matched = (slotId, infId) => cat.infusions.get(infId)?.faction === cat.factionOrigin(itemOf(slotId));

    // What a lit line pays on the piece in this slot - the rating the policy
    // asks about, or the best the piece can roll when it asks about none in
    // particular. With `--infusion-stat none` nothing of it is priced, and it
    // still decides which pieces a set takes: the build printed is the one a
    // player would infuse, and its "reads LOW by up to" line counts them.
    const lineWorth = new Map();
    const worth = (slotId) => {
      let w = lineWorth.get(slotId);
      if (w === undefined) {
        const g = cur.gear[slotId];
        const item = itemOf(slotId);
        const rarity = cat.instanceRarity(item, g);
        const levelOpts = {
          charLevel: cur.level, stars: Math.min(g.stars ?? 0, cat.maxStars(item, rarity)), rarity,
          flawless: !!g.flawless, level: g.level ?? null,
          socketed: cat.socketsFor(item).map((t) => cur.augments?.[`${slotId}/${t}`]).filter(Boolean),
        };
        const pool = cat.infusionBonusPool(item);
        const asked = statPolicy === 'none' || statPolicy === 'best' ? pool : pool.filter((st) => st === statPolicy);
        w = Math.max(0, ...asked.map((st) => cat.infusionBonus(item, st, levelOpts)));
        lineWorth.set(slotId, w);
      }
      return w;
    };

    // Turn {infusion -> pieces} into {slot -> infusion}, lighting as much
    // rating as that plan can - see assignInfusionSlots. With `fill`, the
    // pieces no set needs are handed an infusion of their own faction - only
    // ever asked for when a bonus stat is being priced.
    const assign = (plan, { fill = false } = {}) => assignInfusionSlots(slots, plan, {
      fits: matched, worth,
      fill: fill ? (slotId) => infusionIds.find((id) => matched(slotId, id)) ?? null : null,
    });
    const filling = statPolicy !== 'none';
    const build = (byslot) => {
      const trial = clone(cur);
      for (const slotId of slots) trial.gear[slotId] = dress(cur.gear[slotId], byslot.get(slotId) ?? null);
      return trial;
    };
    const tryScore = (trial) => { try { return scoreOf(trial); } catch { return null; } };

    // 1. each (infusion, cap) alone - and alone means WITHOUT the fill. The
    //    fill is worth roughly the same whatever the sets are, so scoring it
    //    inside every single made each one claim it, and the sum then ranked
    //    four two-piece sets (four claims) above the plan that actually wins.
    // (Asked ahead, in the order they are priced below.)
    if (pricer && !pricer.disabled) {
      foresee(build(new Map()));
      if (filling) foresee(build(assign(new Map(), { fill: true })));
      for (const infId of infusionIds) {
        for (const cap of caps) {
          const n = cap - (fixed.get(infId) ?? 0);
          if (n > 0 && n <= slots.length) foresee(build(assign(new Map([[infId, n]]))));
        }
      }
    }
    const none = tryScore(build(new Map()));
    if (!none) return null;
    // What one filled piece is worth, for the estimate only.
    const filled = filling ? tryScore(build(assign(new Map(), { fill: true }))) : null;
    const perFill = filled ? Math.max(0, filled.score - none.score) / slots.length : 0;
    const options = [];           // {id, n, value}
    for (const infId of infusionIds) {
      for (const cap of caps) {
        const n = cap - (fixed.get(infId) ?? 0);
        if (n <= 0 || n > slots.length) continue;
        const got = tryScore(build(assign(new Map([[infId, n]]))));
        if (got) options.push({ id: infId, n, value: got.score - none.score, rank: caps.filter((c) => c <= cap).length });
      }
    }
    // 2. every plan that fits, by the sum of its parts.
    const byId = new Map();
    for (const o of options) { if (!byId.has(o.id)) byId.set(o.id, []); byId.get(o.id).push(o); }
    const idList = [...byId.keys()];
    const plans = [];
    const walk = (i, used, acc, value, ranks) => {
      if (i === idList.length) {
        plans.push({ plan: new Map(acc), value: value + perFill * (slots.length - used), ranks });
        return;
      }
      walk(i + 1, used, acc, value, ranks);
      for (const o of byId.get(idList[i])) {
        if (used + o.n > slots.length) continue;
        acc.push([o.id, o.n]);
        walk(i + 1, used + o.n, acc, value + o.value, ranks + o.rank);
        acc.pop();
      }
    };
    walk(0, 0, [], 0, 0);
    plans.sort((a, b) => b.value - a.value || b.ranks - a.ranks);

    // 3. the shortlist, for real.
    if (pricer && !pricer.disabled) {
      for (const p of plans.slice(0, INFUSION_SHORTLIST)) foresee(build(assign(p.plan, { fill: filling })), best);
    }
    let win = null;
    for (const p of plans.slice(0, INFUSION_SHORTLIST)) {
      const trial = build(assign(p.plan, { fill: filling }));
      const got = tryScore(trial);
      if (got && (!win || better(got, win.score))) win = { loadout: trial, score: got };
    }
    if (!win) return null;

    // 4. which rating each lit piece rolled, when the caller asked for the
    //    best one: the pool is three or four ratings per piece.
    if (statPolicy === 'best') {
      for (const slotId of slots) {
        const g = win.loadout.gear[slotId];
        if (!g?.infusionStat) continue;
        for (const stat of cat.infusionBonusPool(itemOf(slotId))) {
          if (stat === g.infusionStat) continue;
          const trial = clone(win.loadout);
          trial.gear[slotId] = dress(g, g.infusion, stat);
          const got = tryScore(trial);
          if (got && better(got, win.score)) win = { loadout: trial, score: got };
        }
      }
    }
    if (none.score > 0) planGainSeen = Math.max(planGainSeen, win.score.score / none.score - 1);
    return better(win.score, best) ? win : null;
  }

  /**
   * Slots whose contents make no difference to the goal - emptying them scores
   * the same. A shield on a dps build is the honest example: it grants armour
   * and nothing else, so the tool has an opinion about it only through the
   * tiebreak. Saying so is worth more than presenting the pick as a result.
   */
  function indifferentSlots(loadout, at) {
    const out = [];
    for (const slotId of cat.combatSlots().map((x) => x.id)) {
      if (!loadout.gear[slotId] || pinnedGear.has(slotId)) continue;
      const trial = clone(loadout);
      delete trial.gear[slotId];
      pruneAugments(trial);
      foresee(trial, at);
    }
    for (const slotId of cat.combatSlots().map((x) => x.id)) {
      if (!loadout.gear[slotId] || pinnedGear.has(slotId)) continue;
      const trial = clone(loadout);
      delete trial.gear[slotId];
      pruneAugments(trial);
      let got;
      try { got = scoreOf(trial); } catch { continue; }
      // (at one count of timelines: the winner's may be the engine's)
      settleClose(got, at);
      if (Math.abs(got.score - at.score) <= EPS) out.push(slotId);
    }
    return out;
  }

  function clone(l) {
    return {
      ...l,
      gear: { ...l.gear },
      augments: { ...l.augments },
      skills: Object.fromEntries(Object.entries(l.skills ?? {}).map(([k, v]) => [k, v.slice()])),
      runes: { ...(l.runes ?? {}) },
      talents: { ...(l.talents ?? {}) },
    };
  }

  // Drop anything the current gear no longer supports: augments whose host is
  // gone, an offhand a two-handed mainhand has just made illegal, and skill
  // choices belonging to a weapon that is no longer equipped.
  function pruneAugments(l) {
    if (!pinnedGear.has('Slot_OffhandWeapon')) pruneIllegal(cat, l);
    const live = new Set(socketsOf(cat, l).map((s) => s.key));
    for (const k of Object.keys(l.augments)) {
      if (!live.has(k) && !pinnedAug.has(k)) delete l.augments[k];
      // ...and a sigil the search withholds, out of a seed: the search never
      // offers it, so it does not stand in a socket it searches either.
      else if (l.augments[k] && k.endsWith('/AugmentDemonSigil') && !sigilAdmitted(l.augments[k], k)) delete l.augments[k];
    }
    engine.plan.pruneSelection(l);
  }

  // --- skill choices -------------------------------------------------------
  // Every way to fill one pool. Weapons offer three and give two, so that is
  // three combinations - cheap enough to enumerate exactly.
  //
  // A pool that REPEATS is a multiset, not a set: a Mage may put the same
  // conduit in two slots, so three slots over two conduits is four fills
  // (SSS, SSP, SPP, PPP) rather than the one that "take every option" gives.
  // Skipping that was not a missing option but a missing answer - the search
  // could never reach the doubled conduit the live game shows, and with
  // slots >= options it did not search the pool at all.
  //
  // Order never matters: `resolve` collapses a mechanic pool's picks to counts
  // and a weapon's two skills are just slotted, so [A,B] and [B,A] are one
  // fill and enumerating both would only cost evaluations.
  const MAX_FILLS = 256;          // a runaway pool costs fights, so bound it

  function combinations(options, k, { repeats = false } = {}) {
    if (!options.length) return [[]];
    if (!Number.isFinite(k)) return [options.slice()];   // RoguePoison: unbounded
    const out = [];
    const walk = (start, acc) => {
      if (out.length >= MAX_FILLS) return;
      if (acc.length === k) { out.push(acc.slice()); return; }
      for (let i = start; i < options.length; i++) {
        acc.push(options[i]);
        walk(repeats ? i : i + 1, acc);   // `i` lets an option be taken again
        acc.pop();
      }
    };
    if (!repeats && k >= options.length) return [options.slice()];
    walk(0, []);
    return out.length ? out : [options.slice(0, k)];
  }

  function ascend(start, rand) {
    enter('start');
    let cur = clone(start);
    pruneAugments(cur);
    // The tree is part of the build from the first evaluation onward, so every
    // weapon is compared against a character who has one.
    allocateTalents(cur);
    let best = scoreOf(cur);

    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;
      prog.pass = pass + 1;
      prog.current = best.score;
      tick(true);

      // Gear first: it decides which augment sockets even exist.
      enter('gear');
      const gearOrder = shuffled(freeSlots, rand);
      for (const [gi, slotId] of gearOrder.entries()) {
        frontier(cur, gearOrder.slice(gi));
        let bestPick = cur.gear[slotId] ?? null;
        let bestScore = best;
        // THE SLOT KEEPS ITS INFUSION through a swap. A set is a count of
        // pieces, and a trial that put a bare chest where an infused one stood
        // would be charged the whole set rank for it - every alternative would
        // lose to the piece that happened to be there first. The rolled bonus
        // stat does NOT carry: it belongs to the old piece.
        const carried = pinnedInfusion.has(slotId) ? null : (cur.gear[slotId]?.infusion ?? null);
        const wear = (pick) => dress({ item: pick.item, rarity: pick.rarity, stars: pick.stars, generic: pick.generic }, carried);
        // ...AND A PIECE THAT ADDS AN INFUSABLE SLOT IS JUDGED WITH THE PLAN IT
        // MAKES POSSIBLE. Seven infusable pieces carry one rank-2 set; the
        // eighth makes room for a second, and that second set is the whole
        // value of the swap - which a trial priced as "a bare Epic piece
        // against the Rare one it replaces" never sees. The Rogue is the live
        // case: its best Rare legs beat every Epic pair by 7 dps bare, and
        // lose to them by 10 once the armour is re-planned as four and four.
        // Re-planning costs about forty fights, so it is only asked of a trial
        // that could plausibly win: one within the largest gain a plan has
        // been seen to add in this run.
        const here = cur.gear[slotId]?.item ? cat.itemById.get(cur.gear[slotId].item) : null;
        const addsSlot = (pick) => !!pick && infusionIds.length > 0 && !pinnedInfusion.has(slotId)
          && !(here && cat.canInfuse(here)) && cat.canInfuse(cat.itemById.get(pick.item));
        let bestLoadout = null;
        const trialFor = (pick) => {
          const trial = clone(cur);
          if (pick) trial.gear[slotId] = wear(pick);
          else delete trial.gear[slotId];
          pruneAugments(trial);
          return trial;
        };
        if (pricer && !pricer.disabled) lookahead(candidates.get(slotId).map(trialFor), best);
        for (const pick of candidates.get(slotId)) {
          let trial = trialFor(pick);
          let s = scoreOf(trial);
          let planned = false;
          if (addsSlot(pick) && planGainSeen > 0 && s.score * (1 + planGainSeen) > bestScore.score) {
            const got = infusionPass(trial, s);
            if (got) { trial = got.loadout; s = got.score; planned = true; }
          }
          if (better(s, bestScore)) { bestScore = s; bestPick = pick; bestLoadout = planned ? trial : null; }
        }
        if (better(bestScore, best)) {
          if (bestLoadout) cur = bestLoadout;
          else if (bestPick) cur.gear[slotId] = wear(bestPick);
          else delete cur.gear[slotId];
          pruneAugments(cur);
          best = bestScore;
          improved = true;
        }
      }

      // Then which skills to slot. This has to come after gear, because the
      // pool is whatever the equipped weapon offers, and before augments, since
      // an enchant's value depends on what it is procking off.
      enter('skills');
      for (const pool of shuffled(engine.plan.pools(cur), rand)) {
        frontier(cur);
        if (pinnedSkills.has(pool.key)) continue;
        const opts = combinations(pool.options, pool.slots, { repeats: pool.repeats });
        if (opts.length < 2) continue;
        let bestPick = cur.skills[pool.key];
        let bestScore = best;
        let bestRunes = null;
        // A SKILL NEWLY SLOTTED IS JUDGED WITH ITS BEST RUNE. The rune step
        // below only ever sees the skills already on the bar, and this step
        // used to score a newcomer with whatever its socket happened to hold
        // - nothing, for a skill the search had never slotted. A skill whose
        // worth IS its rune therefore never got onto the bar for the rune
        // step to find: with Flame of Argol pinned, Faithful Winds deals
        // nothing rune-less, ties with leaving the slot to something else,
        // and the strict `better` keeps whichever stood - so the search
        // answered 3 dps under the same build with Faithful Winds and the
        // rune that gives it a hit. Only the newcomers are re-runed here, and
        // a pinned rune stays pinned.
        const held = new Set(cur.skills[pool.key] ?? []);
        const trialFor = (pick) => {
          const trial = clone(cur);
          trial.skills[pool.key] = pick;
          return trial;
        };
        if (pricer && !pricer.disabled) lookahead(opts.map(trialFor), best);
        for (const pick of opts) {
          let trial = trialFor(pick);
          let s = scoreOf(trial);
          const fresh = [...new Set(pick)].filter((id) => !held.has(id) && !pinnedRunes.has(id));
          if (fresh.length) {
            const runed = new Map(engine.talents.runePools(trial).map((p) => [p.skill, p]));
            for (const id of fresh) {
              for (const rune of [...(runed.get(id)?.options ?? []).map((r) => r.id), null]) {
                if ((trial.runes[id] ?? null) === rune) continue;
                const withRune = clone(trial);
                if (rune) withRune.runes[id] = rune; else delete withRune.runes[id];
                const got = scoreOf(withRune);
                if (better(got, s)) { trial = withRune; s = got; }
              }
            }
          }
          if (better(s, bestScore)) { bestScore = s; bestPick = pick; bestRunes = trial.runes; }
        }
        if (better(bestScore, best)) {
          cur.skills[pool.key] = bestPick.slice();
          if (bestRunes) cur.runes = { ...bestRunes };
          best = bestScore;
          improved = true;
        }
      }

      // Then runes: one of three per skill you have. Only some of the 84 gate a
      // step, suppress one, gate an affix or override a prop, so many
      // comparisons tie and the tiebreak settles them - which is the honest
      // outcome rather than a hidden preference. `bench talents` counts them
      // live. The pool comes from the LOADOUT, never from the resolved
      // rotation: a rune-gated step is exactly what can give a skill its first
      // damage effect, and a skill with no damage effect never reaches the
      // rotation - so asking the rotation meant such a rune could never be
      // found.
      {
        // PER POOL, not all-or-nothing. Pinning one rune used to freeze every
        // other rune slot in the build, which is not what a pin means anywhere
        // else in this tool: pinning a chest does not stop the boots being
        // searched.
        enter('runes');
        const pools = engine.talents.runePools(cur).filter((p) => !pinnedRunes.has(p.skill));
        for (const pool of shuffled(pools, rand)) {
          frontier(cur);
          let bestPick = cur.runes[pool.skill] ?? null;
          let bestScore = best;
          const picks = [...pool.options.map((r) => r.id), null];
          const trialFor = (pick) => {
            const trial = clone(cur);
            if (pick) trial.runes[pool.skill] = pick; else delete trial.runes[pool.skill];
            return trial;
          };
          if (pricer && !pricer.disabled) lookahead(picks.map(trialFor), best);
          for (const pick of picks) {
            const trial = trialFor(pick);
            const got = scoreOf(trial);
            if (better(got, bestScore)) { bestScore = got; bestPick = pick; }
          }
          if (better(bestScore, best)) {
            if (bestPick) cur.runes[pool.skill] = bestPick; else delete cur.runes[pool.skill];
            best = bestScore;
            improved = true;
          }
        }
      }

      // Then augments, against whatever gear now exists.
      enter('augments');
      for (const sock of shuffled(socketsOf(cat, cur), rand)) {
        frontier(cur);
        if (pinnedAug.has(sock.key)) continue;
        let bestPick = cur.augments[sock.key] ?? null;
        let bestScore = best;
        const picks = augOptions(sock.type);
        const trialFor = (pick) => {
          const trial = clone(cur);
          if (pick) trial.augments[sock.key] = pick;
          else delete trial.augments[sock.key];
          // A SIGIL is not scored by what it carries - it carries nothing. It
          // grants a tier-4 talent, and the node arrives in `loadout.talents`
          // only on the next allocation, so comparing two sigils by the score
          // of the trial compared two identical builds and every sigil tied.
          // The grant costs no point, so putting it straight into the trial is
          // the exact comparison: `Infused Wound` is a second bleed and the
          // ones next to it declare nothing, which is a difference the search
          // could not see and now can.
          if (sock.type === 'AugmentDemonSigil') {
            for (const g of grantedTalents(cur)) delete trial.talents[g];
            for (const g of grantedTalents(trial)) trial.talents[g] = 1;
          }
          return trial;
        };
        if (pricer && !pricer.disabled) lookahead(picks.map(trialFor), best);
        for (const pick of picks) {
          const trial = trialFor(pick);
          const s = scoreOf(trial);
          if (better(s, bestScore)) { bestScore = s; bestPick = pick; }
        }
        if (better(bestScore, best)) {
          // The trial that won carried the swapped grant; `cur` must carry it
          // too, or the accepted build keeps the OLD sigil's free node next
          // to the new sigil - a seventeen-point allocation no character can
          // hold, exported with a straight face.
          const oldGrants = sock.type === 'AugmentDemonSigil' ? grantedTalents(cur) : null;
          if (bestPick) cur.augments[sock.key] = bestPick;
          else delete cur.augments[sock.key];
          if (oldGrants) {
            for (const g of oldGrants) delete cur.talents[g];
            for (const g of grantedTalents(cur)) cur.talents[g] = 1;
          }
          best = bestScore;
          improved = true;
        }
      }

      // Then the infusions, against the armour and the stats that now exist.
      // EVERY pass, not once at convergence: planning only after the gear had
      // settled was tried and was both slower and worse - the armour had
      // already been chosen for a build with no set, and each late plan
      // re-opened the whole loop (Mage 471.3 against 485.3, in half again the
      // time). A plan costs about forty fights and most are served from cache
      // once the armour stops moving.
      {
        const got = infusionPass(cur, best);
        if (got) {
          cur = got.loadout;
          best = got.score;
          improved = true;
        }
      }

      // Sigils are augments, and a sigil changes which tier-4 node is already
      // yours - which changes what the remaining points should buy. So the
      // tree is re-allocated after the augment pass, not before it.
      //
      // KEPT ONLY IF IT WINS. The in-pass allocation is the cheap heuristic
      // one, and it used to be written over whatever was there and the new
      // score taken whether or not it was better - so a pass could lower the
      // build and the loop would carry on from the lower one. It also meant the
      // objective-ranked allocation the search finishes with could not be
      // polished: re-entering the loop threw it away on the first pass.
      enter('talents');
      const before = best;
      const heldRanks = { ...(cur.talents ?? {}) };
      const hadRanks = Object.keys(heldRanks).length > 0;
      allocateTalents(cur);
      const after = scoreOf(cur);
      if (better(after, before) || !hadRanks) {
        best = after;
        if (better(after, before)) improved = true;
      } else {
        cur.talents = heldRanks;
      }

      if (!improved) {
        // Nothing else moves - so now re-cut the tree against the REAL
        // objective, and if that moves the build, let the loop carry on so the
        // gear can answer.
        //
        // This is the difference between a search and a two-stage guess. The
        // cheap heuristic ranks a point by the size of the numbers on it, which
        // on the Warrior tree lands 28 dps below what the objective picks - and
        // every gear comparison the ascent made was made against that tree. It
        // used to be re-cut once, after all the restarts, at which point
        // nothing could respond to it. One objective allocation per convergence
        // is a few hundred cached evaluations, and it is what makes the search
        // find the penetration build it had been walking past.
        const held = { ...(cur.talents ?? {}) };
        const alloc = allocateTalents(cur, { byObjective: true });
        if (alloc) {
          const after2 = scoreOf(cur);
          if (better(after2, best)) { best = after2; continue; }
          cur.talents = held;
        }
        return { loadout: cur, score: best, passes: pass + 1 };
      }
    }
    return { loadout: cur, score: best, passes: maxPasses };
  }

  /**
   * One seed per secondary rating the class can wear, with every free slot
   * filled by the best piece that pays it.
   *
   * A random restart cannot find these, and coordinate ascent cannot walk to
   * them: penetration has INCREASING returns. Damage through armour is
   * `K / (R(1 - p) + K)`, so each point of ArmorPenetration is worth more than
   * the last, and a build wearing crit gear loses by swapping one slot to
   * penetration even when swapping all nine wins. The Warrior is the live case
   * - a crit set and a penetration set differ by 3% and every single-slot step
   * between them is downhill.
   *
   * Faction is what decides this, which is why the answer is not a stat weight:
   * the same Manfish chest pays a Warrior ArmorPenetration and a Priest Fervor,
   * so "which rating do I build for" is a decision about which factions to
   * wear. Seeding one coherent set per rating asks that question directly, and
   * it costs a handful of deterministic restarts rather than a search.
   */
  function themeSeeds() {
    const best = new Map();  // rating -> Map(slotId -> candidate)
    // ARMOUR AND JEWELLERY ONLY. A weapon is chosen for the kit it grants, not
    // for its faction, and theming the weapon slots picked the highest-level
    // piece that happened to pay the right rating - a sword over the great axe
    // the class actually wants, and a shield in the offhand, which then forbids
    // every two-hander for the whole restart. The theme is about which
    // secondary rating the SET pays; the weapon is a separate question and the
    // ascent asks it first anyway.
    const themable = freeSlots.filter((id) => !/^Slot_(Weapon1|Weapon2|OffhandWeapon)$/.test(id));
    for (const slotId of themable) {
      const level = (c) => {
        const item = cat.itemById.get(c.item);
        try {
          return cat.effectiveLevel(item, {
            charLevel: spec.loadout.level, stars: c.stars ?? 0, rarity: c.rarity ?? null,
          });
        } catch { return 0; }
      };
      for (const c of candidates.get(slotId) ?? []) {
        if (!c) continue;
        const item = cat.itemById.get(c.item);
        if (!item) continue;
        let rating;
        try { rating = ratingGiven(cat, item, cls.aptitude, c.rarity, c.generic); } catch { continue; }
        if (!rating) continue;
        if (!best.has(rating)) best.set(rating, new Map());
        const m = best.get(rating);
        const cur = m.get(slotId);
        if (!cur || level(c) > level(cur)) m.set(slotId, c);
      }
    }
    return [...best.entries()].map(([rating, picks]) => ({ rating, picks }));
  }

  // Restart 0 starts from the seed as the user gave it; later restarts start
  // from a random legal fill, which is what escapes a local optimum, and the
  // last few start from a coherent rating theme, which is what escapes the one
  // random fills cannot.
  allocateTalents = metered((l, o) => (o?.byObjective ? 'talents-objective' : 'talents'), allocateTalents);
  refineTalents = metered('talents-refine', refineTalents);
  infusionPass = metered('infusions', infusionPass);
  let winner = null;
  const trace = [];
  // The last seed's build, still to be ranked (see the seeds below).
  let owed = null;
  const rankSeed = ({ got, name }) => {
    delete got.score.rankOwed;
    atFull(got.score);
    trace.push({ restart: name, score: got.score.score, passes: got.passes });
    if (!winner || better(got.score, winner.score)) winner = got;
    prog.best = winner.score.score;
  };
  const themes = themeSeeds();
  const total = Math.max(1, restarts) + themes.length;
  prog.seeds = total;
  for (let r = 0; r < total; r++) {
    const theme = r >= Math.max(1, restarts) ? themes[r - Math.max(1, restarts)] : null;
    prog.seed = r + 1;
    prog.seedName = theme ? `the ${theme.rating} set` : r === 0 ? 'the build given' : `random fill ${r}`;
    prog.seedStart = performance.now();
    prog.pass = 0;
    prog.current = null;
    tick(true);
    enter('start', `seed ${r + 1}`);
    const rand = rng(0x9e3779b9 + r * 2654435761);
    let seed = clone(spec.loadout);
    engine.plan.pruneSelection(seed);
    if (theme) {
      for (const [slotId, pick] of theme.picks) {
        seed.gear[slotId] = { item: pick.item, rarity: pick.rarity, stars: pick.stars, generic: pick.generic };
      }
      pruneAugments(seed);
    } else if (r > 0) {
      for (const slotId of freeSlots) {
        const list = candidates.get(slotId).filter(Boolean);
        if (!list.length) continue;
        const pick = list[Math.floor(rand() * list.length)];
        seed.gear[slotId] = { item: pick.item, rarity: pick.rarity, stars: pick.stars, generic: pick.generic };
      }
      pruneAugments(seed);
    }
    settling = settleSeeds;
    const got = ascend(seed, rand);
    settling = true;
    // (each restart's build at the engine's count: the final ranking)
    //
    // RANKED ONCE THE NEXT SEED HAS CLIMBED. The climb to the engine's count
    // is two fights over 64 and 512 timelines - the second as long as a
    // hundred of the seed's own - and nothing the next seed decides waits on
    // it: the ranking is read only after the last seed, and the build's own
    // price only if a later seed meets the build, where `scoreOf` climbs it
    // first (`rankOwed`). So both prices are asked of the pool now, the next
    // seed climbs while they are priced, and the seeds are ranked in their
    // own order as each next one ends - the same comparisons, on the same
    // prices, in the same order, as ranking each at once.
    enter('rank');
    if (owed) rankSeed(owed);
    owed = { got, name: theme ? theme.rating : r, r };
    if (rankAtOnce) { rankSeed(owed); owed = null; }
    else if (got.score.full === false) { got.score.rankOwed = true; if (pricer && !pricer.disabled) askFull(got.score); }
    prog.seedMs.push(performance.now() - prog.seedStart);
    tick(true);
  }
  if (owed) { enter('rank', `seed ${owed.r + 1}`); rankSeed(owed); owed = null; }
  prog.phase = 'polish';
  prog.pass = 0;
  prog.current = null;
  prog.rounds = 3;
  prog.polishStart = performance.now();
  tick(true);
  enter('rank', 'polish');

  // One last allocation, this time ranking each point by the REAL objective
  // rather than by the size of the numbers on it. The gear has stopped moving,
  // so it is worth the evaluations here and not inside every pass. Nodes the
  // model cannot read still score flat, so the heuristic and the branch
  // `promise` continue to order those - the search does not invent a
  // preference it does not have.
  const scoreBeforeObjectiveTalents = winner.score.score;
  const heuristicRanks = { ...(winner.loadout.talents ?? {}) };
  winner.talentAlloc = allocateTalents(winner.loadout, { byObjective: true });
  if (winner.talentAlloc) {
    const after = atFull(scoreOf(winner.loadout));
    // A greedy is a greedy either way round. Ranking by the objective is a
    // better ordering on average and not a guaranteed one, so the allocation it
    // produces has to WIN to be kept - otherwise the last thing the search does
    // is throw away a build it had already found.
    if (better(after, winner.score)) winner.score = after;
    else {
      // Put the heuristic allocation back - and re-derive its DESCRIPTOR too,
      // not just its ranks. Leaving `talentAlloc` null here handed the printer
      // a build with every point spent and nothing to say about them.
      winner.loadout.talents = heuristicRanks;
      winner.talentAlloc = allocateTalents(winner.loadout);
      winner.loadout.talents = heuristicRanks;
    }
  }

  // Then move the points around. A greedy over a tree with tier thresholds
  // commits its first four points to a branch before it can see what the branch
  // holds, and it never revisits them; one point in the wrong place was worth 3%
  // on the Warrior. This is the same coordinate ascent the gear gets, applied to
  // the allocation, and every candidate is checked against the real rules.
  if (refineTalents(winner.loadout, new Set(grantedTalents(winner.loadout)))) {
    winner.score = atFull(scoreOf(winner.loadout));
  }

  // ...and the gear has to be allowed to answer. Coordinate ascent may not stop
  // on the pass that moved something big: the tree has just been re-cut against
  // the real objective, and the points it holds decide what the ratings
  // on your gear are worth. So the loop is re-entered from the build that came
  // out - one more ascent from a good starting point, not another restart - and
  // kept only if it improves.
  prog.best = winner.score.score;
  for (let round = 0; round < 3; round++) {
    if (round) prog.roundMs.push(performance.now() - prog.roundStart);
    prog.round = round + 1;
    prog.roundStart = performance.now();
    tick(true);
    const polished = ascend(clone(winner.loadout), rng(0x9e3779b9));
    enter('rank');
    let cur = better(atFull(polished.score), winner.score)
      ? { ...winner, loadout: polished.loadout, score: polished.score } : null;
    const base = cur ?? winner;
    const ranks = { ...(base.loadout.talents ?? {}) };
    const alloc = allocateTalents(base.loadout, { byObjective: true });
    if (alloc) {
      const after = atFull(scoreOf(base.loadout));
      if (better(after, base.score)) { base.score = after; base.talentAlloc = alloc; cur = base; }
      else base.loadout.talents = ranks;
    }
    if (refineTalents(base.loadout, new Set(grantedTalents(base.loadout)))) {
      const after = atFull(scoreOf(base.loadout));
      if (better(after, base.score)) { base.score = after; cur = base; }
    }
    if (!cur) break;
    winner = cur;
    prog.best = winner.score.score;
  }
  const polishMs = performance.now() - prog.polishStart;
  enter('final', 'final');
  prog.phase = 'final';
  prog.pass = 0;
  prog.current = null;
  tick(true);

  // POINTS THAT BOUGHT NOTHING ARE HANDED BACK. The walk buys a point in a
  // node nothing reads on a PROMISE - the readable value left above it in
  // its branch (talents.mjs `suggest`) - before it knows whether the budget
  // reaches that value, and the ascents after it only ever MOVE a point to
  // where the objective is better. Where the promise is not kept the point
  // stayed: the default Mage of build 25782799 held Life Current 2/2,
  // "nothing readable", under a tier-4 conduit sixteen points do not reach,
  // and printed "16 of 16 points spent" - where `bench talents` says the
  // optimiser does not spend on nodes it cannot tell apart. So, from the
  // ranks actually kept: a point in a node that reads as nothing at the rank
  // it holds is taken back when the allocation is still one a character
  // could have without it (nothing kept stands on it) and the build scores
  // the same on every rung of `better`. One point at a time, to a fixpoint:
  // a gate can stand on another, and one point of a two-point node can be
  // the one a threshold needs. The bookkeeping below reports them unspent.
  if (winner.talentAlloc && !spec.pinnedTalents) {
    const granted = grantedTalents(winner.loadout);
    const points = engine.talents.pointsAt(winner.loadout.level, spec.talentPoints ?? null);
    const same = (a, b) => !better(a, b) && !better(b, a);
    for (let again = true; again;) {
      again = false;
      for (const [id, held] of Object.entries(winner.loadout.talents ?? {})) {
        if (granted.has(id) || engine.talents.readableValue(id, held).readable) continue;
        const trial = { ...winner.loadout.talents };
        if (held <= 1) delete trial[id]; else trial[id] = held - 1;
        if (engine.talents.illegalAllocation(winner.loadout.class, trial, {
          level: winner.loadout.level, points, granted,
        })) continue;
        const probe = clone(winner.loadout);
        probe.talents = trial;
        let got;
        try { got = scoreOf(probe); } catch { continue; }
        if (!same(got, winner.score)) continue;
        winner.loadout.talents = trial;
        again = true;
      }
    }
  }

  // THE ALLOCATION'S BOOKKEEPING, FROM THE RANKS ACTUALLY KEPT. `talentAlloc`
  // is the descriptor of whichever `allocateTalents` call last WON, and the
  // ranks do not always come from that call: the point-moving ascent rewrites
  // them, and a polish round that re-enters the gear loop brings back a
  // loadout whose tree was cut by an allocation nobody kept the descriptor
  // of. The header then printed "13 of 16 points spent, 3 unspent" above a
  // table of sixteen. Counted here, off the loadout, so the header is the
  // table's own arithmetic; `picked` and `blind` are re-derived with it.
  if (winner.talentAlloc && !spec.pinnedTalents) {
    const granted = grantedTalents(winner.loadout);
    const ranks = winner.loadout.talents ?? {};
    const budget = engine.talents.pointsAt(winner.loadout.level, spec.talentPoints ?? null);
    const spent = Object.entries(ranks).filter(([id]) => !granted.has(id)).reduce((n, [, r]) => n + r, 0);
    winner.talentAlloc = {
      ...winner.talentAlloc,
      picked: Object.keys(ranks), ranks: { ...ranks }, spent, budget, unspent: Math.max(0, budget - spent),
      // GATE POINTS: the nodes that read as nothing at the rank they hold
      // and that the allocation cannot lose a point of - a tier taken above
      // stands on them. (What else is left of such nodes after the hand-back
      // above is one the fight scores through a reader of its own; that is
      // no gate, and the table prints what the fight makes of it.)
      blind: Object.keys(ranks).filter((id) => {
        if (granted.has(id) || engine.talents.readableValue(id, ranks[id]).readable) return false;
        const trial = { ...ranks };
        if (ranks[id] <= 1) delete trial[id]; else trial[id] = ranks[id] - 1;
        return !!engine.talents.illegalAllocation(winner.loadout.class, trial, {
          level: winner.loadout.level, points: budget, granted,
        });
      }),
      granted: [...granted],
    };
  }

  // (The answer's own fight writes down the list it walked and its first
  // timeline - `trace`, src/played.mjs - as no fight of the search does.)
  const finalEval = engine.evaluate(winner.loadout, { target, rank, mix, policy, goal: simGoal, trace: true });
  const indifferent = indifferentSlots(winner.loadout, winner.score);
  prog.phase = 'done';
  tick(true);

  return {
    loadout: winner.loadout,
    score: scorer.scoreFrom(finalEval),
    scoreBeforeTalents: scoreBeforeObjectiveTalents,
    indifferent,
    evaluation: finalEval,
    reference: refEval,
    // A PINNED allocation still has to be printed. `allocateTalents` returns
    // null when the tree is pinned - it did not choose anything - and the
    // caller took that to mean there was nothing to show, so `--talent` fixed
    // an allocation and then hid it.
    talentAlloc: winner.talentAlloc ?? (spec.pinnedTalents
      ? {
        ranks: winner.loadout.talents ?? {},
        spent: Object.entries(winner.loadout.talents ?? {})
          .filter(([id]) => !grantedTalents(winner.loadout).has(id))
          .reduce((n, [, r]) => n + r, 0),
        budget: engine.talents.pointsAt(winner.loadout.level, spec.talentPoints ?? null),
        unspent: 0, blind: [], pinned: true,
        granted: [...grantedTalents(winner.loadout)],
      }
      : null),
    talentCoverage: engine.talents.coverage(winner.loadout.class, winner.loadout.talents ?? {},
      { granted: grantedTalents(winner.loadout) }),
    // What a DemonSigil socket the search filled could hold: the sigils it
    // offered, and the ones it withheld, each with its sentence. Null when it
    // searched no such socket (none existed, or every one was pinned).
    sigils: augCandidates.has('AugmentDemonSigil')
      ? { offered: augCandidates.get('AugmentDemonSigil').filter(Boolean), withheld: withheldSigils.slice(), includeAll }
      : null,
    // The pieces the candidate lists left out because another piece of the
    // same slot beats them on every line: [{slot, item, by}].
    beatenOutright,
    evaluations: counter,
    // ...of which the scores fewer timelines could not tell apart, priced
    // again over more (SEARCH_GIVE_BACK_FIGHTS): how many at each count
    // (`raised`), and of them over the engine's (`settled`).
    timelines: {
      search: searchFights, full: fullFights, settled: settledAt.get(fullFights) ?? 0,
      raised: Object.fromEntries([...settledAt].sort((x, y) => x[0] - y[0])),
      // ...and how many close pairs were parted on their paired timelines at a
      // lower count, not priced again over more (PAIR_FROM).
      parted: pairedParted,
      ...(partedAudit ? { audit: partedAudit } : {}),
      // ...and with `screenLookahead`, how many prices were taken in priority
      // order alone, how many of those were played again both ways (a build
      // played once), the rotations met and how many of them screen, and how
      // many settles of a screened rotation the look-ahead won (SCREEN_LEAD).
      ...(screening ? { screen: { ...screenTook, rotations: screenOf.size, screens: [...screenOf.values()].filter(Boolean).length } } : {}),
    },
    trace,
    // Where the time went: the fights priced at each count of timelines
    // (`once` for a build that plays none) with the milliseconds they took,
    // each seed's search, the polish, and the whole run.
    profile: {
      priced: Object.fromEntries([...priced].map(([k, e]) => [k, { n: e.n, ms: Math.round(e.ms) }])),
      seedsMs: prog.seedMs.map(Math.round), polishMs: Math.round(polishMs), ms: Math.round(performance.now() - t0),
      phases: (enter('done'), Object.fromEntries(Object.entries(meter.book).map(([seed, ph]) => [seed,
        Object.fromEntries(Object.entries(ph).map(([w, b]) => [w, {
          ...b, ms: Math.round(b.ms), waitMs: Math.round(b.waitMs), hereMs: Math.round(b.hereMs),
          priceMs: Object.fromEntries(Object.entries(b.priceMs).map(([c, x]) => [c, Math.round(x)])),
        }]))]))),
      // ...and, with pricing workers, how many there were, how the prices
      // came (`took`), and what the pool did (asked, priced, checked,
      // dropped unasked) - or why it stopped.
      workers: pricer ? {
        size: pricer.size, took: { ...took, waitMs: Math.round(took.waitMs) }, pool: { ...pricer.stats },
        stopped: pricer.disabled && pricer.disabled !== 'closed' ? pricer.disabled : null,
      } : null,
    },
    goal, weights,
    // What the infusion search was allowed to do, for the report: which
    // infusions it could hand out, which it withheld and why, and what it took
    // an unowned piece's bonus roll to be.
    infusion: {
      offered: infusionIds,
      withheld: (spec.infusions ?? engine.opts?.infusions) ? [] : [...cat.infusions.keys()]
        .map((id) => ({ id, ...cat.infusionSource(id) })).filter((s) => s.state === 'unreleased'),
      statPolicy,
      pinned: [...pinnedInfusion],
    },
  };
}

/**
 * Rank every candidate for one slot against the loadout as it stands. This is
 * the "what should go here" question, and unlike a stat-weight table it is
 * exact, because each row is a full re-evaluation.
 */
export function rankSlot(engine, loadout, slotId, spec = {}) {
  const { cat } = engine;
  const { goal = 'dps', weights = null, target, rank = 1, mix = 0.5, rarities = null, stars = 'max' } = spec;
  const cls = cat.classes.find((c) => c.unit === loadout.class);
  const simGoal = (weights && Object.keys(weights).length) || goal === 'mixed' ? 'mixed' : goal;
  const refEval = engine.evaluate(loadout, { target, rank, mix, goal: simGoal });
  const scorer = engine.makeScorer({ goal, weights, target, rank, mix, ref: refEval });
  const baseScore = scorer.scoreFrom(refEval);

  const rows = [];
  const cands = cat.candidates(slotId, {
    aptitude: cls.aptitude, charLevel: loadout.level, rarities,
    exclude: spec.exclude, rarityRoll: spec.rarityRoll, rarityCap: spec.rarityCap,
    includeUnreleased: spec.includeUnreleased ?? null,
  });
  // The slot's infusion goes with whatever is tried in it, as in the search:
  // a player who swaps an infused chest infuses the new one. The piece worn
  // keeps its whole entry (its rolled bonus stat is its own); any other
  // candidate that can be infused takes the infusion and no stat, and one that
  // cannot loses it - which is then a real cost of that candidate.
  const worn = loadout.gear[slotId] ?? null;
  for (const cand of cands) {
    const it = cand.item;
    const st = stars === 'max' ? cat.maxStars(it, cand.rarity) : Math.min(stars, cat.maxStars(it, cand.rarity));
    const entry = { item: it.id, rarity: cand.rarity, stars: st, generic: cand.generic ?? null };
    if (worn?.infusion && cat.canInfuse(it)) {
      entry.infusion = worn.infusion;
      if (worn.item === it.id) {
        if (worn.infusionStat) entry.infusionStat = worn.infusionStat;
        if (worn.prismatic) entry.prismatic = true;
      }
    }
    const trial = {
      ...loadout,
      gear: { ...loadout.gear, [slotId]: entry },
      augments: { ...loadout.augments },
    };
    // A different host item may not host the same augments, and a different
    // weapon offers a different skill pool.
    const live = new Set(engine.socketsOf(trial).map((s) => s.key));
    for (const k of Object.keys(trial.augments)) if (!live.has(k)) delete trial.augments[k];
    trial.skills = Object.fromEntries(Object.entries(trial.skills ?? {}).map(([k, v]) => [k, v.slice()]));
    engine.plan.pruneSelection(trial);
    const ev = engine.evaluate(trial, { target, rank, mix, goal: simGoal });
    const score = scorer.scoreFrom(ev);
    rows.push({
      item: it,
      rarity: cand.rarity,
      chance: cand.chance,
      generic: cand.generic ?? null,
      stars: st,
      score,
      // A delta needs something to be relative to. With the slot empty the
      // baseline is near zero and a percentage is meaningless, so it is null
      // and the caller shows the absolute score instead.
      delta: baseScore > 1e-9 ? score / baseScore - 1 : null,
      equipped: loadout.gear[slotId]?.item === it.id
        && (loadout.gear[slotId]?.rarity ?? it.rarity) === cand.rarity
        && (loadout.gear[slotId]?.generic ?? null) === (cand.generic ?? null),
      evaluation: ev,
    });
  }
  rows.sort((a, b) => b.score - a.score);
  return { rows, baseScore, reference: refEval };
}
