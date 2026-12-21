// ---------------------------------------------------------------------------
// verify.mjs - hold the model against the record and print the difference.
//
// Everything else in src/ computes what Farever OUGHT to do. capture.mjs reads
// what it DID. This file is the join, and it is the only place in the bench
// where the model can be told it is wrong by something other than a person.
//
// Four comparisons, ordered by how much they can be trusted:
//
//   1. PER-HIT. The model's damage-per-event against the capture's mean. What
//      one hit deals does not depend on how often it lands - it is the same
//      skill landing on the same target - so a disagreement here is a formula
//      error, or a STATE: something the hit found standing (a charge level, a
//      buff's stack count, a register another press had spent) that the
//      window holds in one mix and the model's fight in another. The split
//      below and one block replayed tell the two apart; the ledger names the
//      states it knows the build holds. This is the comparison to fix first.
//
//   2. SHARE. Each skill's fraction of total damage. Immune to fight length and
//      to any uniform scaling error, so it isolates rotation and cadence
//      mistakes from magnitude ones: a model can have every per-hit right and
//      still get share wrong by pressing the wrong things.
//
//   3. CRIT. Observed crit rate per skill. The capture shows DoT streams at 0%
//      and direct casts near the sheet value, so a skill on the wrong side of
//      that line is a mechanism error rather than a tuning one.
//
//      PER-HIT has one weakness, and a short window finds it: the capture's
//      mean is over the hits that happened, and whether a hit crit is a die.
//      Three presses with two crits read +30% against a model that is exact.
//      So the same comparison is also made on each half of the die - ordinary
//      hits against the model's ordinary hit, critical ones against its
//      critical one (`--split`) - and where a window is short, those two are
//      the per-hit verdict and the blended one is the luck.
//
//   4. RATE. How often each line lands: the model's rows over its fight
//      against the capture's rows over the time it was in play (capture.mjs
//      aggregate, `activeMs`) - and the two totals the same way, damage per
//      second against damage per second. It is the one comparison that needs
//      the clock, and the one PER-HIT cannot stand in for: the 2026-10-13
//      Rogue's sixteen rotations agree per hit to +0.6% and the model lands
//      7.6% more of them. It is like for like only on a window that is one
//      fight on one target (the rows held to the instance being fought), and
//      open-world play is neither: the player stops, walks, and fights things
//      the sim was never asked about. There, read it as a smell.
//
//      (This used to be CADENCE - the model line's `interval` against the
//      mean gap between capture rows - and it could not be read: a status
//      line's interval was the fight's own length, and a cast's was per CAST
//      beside a gap per ROW.)
//
// And two coverage buckets, which matter more than any delta:
//
//   MISSING - the game did it and the model has no line for it. Damage the
//             bench cannot see at all. Every one of these is a coverage hole.
//   PHANTOM - the model claims it and the capture never recorded it. Either the
//             build is wrong or the model invented a source.
//
// And one that is neither, for a window cut out of a longer sitting:
//
//   CARRIED-IN - the game did it INSIDE the window with something pressed or
//             applied BEFORE it: a tick of a status still up, the hit of a
//             cast already under way, a rider gated on such a status. The
//             model has a line for the skill in a fight that presses it and
//             none in this window's fight, which pressed nothing. That is the
//             window's edge, not a hole in the model, so the row is kept out
//             of MISSING and out of what coverage is measured against.
//
// And one for what the combat log no longer names:
//
//   UNNAMED - hits the game dealt that the meter could not tie to one skill
//             (`UNNAMED_SKILL`): since a recent game update the combat data
//             no longer names the skill of some hits (the owner, 2026-12-21).
//             They belong to lines the model has, so they
//             are no hole in it, and they are kept out of MISSING and out of
//             what coverage is measured against; SHARE and the rate keep
//             them, since the model's lines price those hits too.
//
// A signed delta is always model MINUS capture, so a positive number means the
// model is claiming too much. The signs are what make the rows add up into a
// ledger instead of a list of complaints.
// ---------------------------------------------------------------------------

import { damageReduction } from './model.mjs';
// Two model lines folded into one row keep one crit decomposition, by the
// fight's own rule (sums added, each half's per-hit extremes widened).
import { foldSplit } from './sim.mjs';
// What rolls is read off the installed bytecode (rollingTypes).
import { disasm } from './lib/hl.mjs';
// A boss skill's name, for saying which cast told the difficulty.
import { skillNameOrNull } from './cdb.mjs';

// THE SKILL A METER FILES A HIT UNDER WHEN IT CANNOT NAME ONE. Wink's DPS
// Meter (1.12) writes such a hit as `skill: "Unknown damage"` with its reason
// (`unmatchedReason`: "overlapping skills (A, B)", "no compatible hit
// effect", ...). On a player's Mage fight of 2026-12-21 it held 1,293 hits,
// 34.7% of the damage, and every one was read MISSING. See `compare`.
export const UNNAMED_SKILL = 'Unknown damage';

// --- what a capture is evidence OF -------------------------------------------
// A capture is a record of what ONE BUILD of the game did. Held against the
// data of another build it still produces a ledger, and every row the patch
// changed then reads as a model error: the 2026-10 build moved the Epic and
// Legendary item-level bonus (rarity.props.iLevelBonus), and a pre-patch
// snapshot's own affix values - baked by the old build - came back as SHEET
// rows several percent "wrong" against a model that was right about the new
// one, with two reworked Rogue rows as MISSING. So a ledger says which build its
// window was recorded on (capture.mjs captureEra) before it says anything
// else, and these two helpers turn that into the sentences and the target.

// The warning for a window that is not, or may not be, the installed build's.
// Null when it is.
export function eraWarning(era) {
  if (!era || era.onThisBuild === true) return null;
  const tail = 'MISSING, PHANTOM, PER-HIT and SHEET rows below include whatever the patch\n'
    + 'changed: they are evidence about that build, and only some of it is about the model.';
  return era.onThisBuild === false
    ? `this capture window is not this build's - ${era.reason}.\n${tail}`
    : `this capture window cannot be placed on a build - ${era.reason}.\n${tail}`;
}

// Unit rows that changed what a TARGET is, for captures recorded before the
// change. The install holds today's row only; what the row said on the build
// a capture was recorded on is history, and it is written down here with its
// evidence rather than guessed at.
//
//   Dummy   authored Armor / MagicArmor reduction 0 / 0 until the 2026-10
//           build (the 2026-07-27 data.cdb reads `armorReduction: 0`,
//           `magicReduction: 0`; every "0-armour dummy" calibration stands on
//           it) and 0.4 / 0.4 from it. A window with no session row that ended
//           before the installed boot was written is probe v9 or older on an
//           older build: its Dummy mitigated nothing.
export const TARGET_HISTORY = {
  Dummy: {
    priceAs: 'none',
    why: 'the Dummy row authored no armour (0 / 0) until the 2026-10 build',
  },
};

// `--target X` used to be two questions in one flag: WHICH ROWS of the capture
// to read (hits on archetype X) and WHAT the model is hit against. They are
// the same answer only while the unit row says today what it said when the
// capture was recorded. `--price-as` separates them; left unset, the model
// stands on the filter - except for a target with a recorded history, on a
// window from before it, where it stands on what the row said then.
//
//   filter      the --target archetype, or null
//   priceAs     the --price-as target, or null
//   unit        the unit id behind `filter` (combat.foe(filter).unit), or null
//   era         captureEra() of the window
//   logged      aggregate().targetLevels of the window: the levels the probe
//               logged its targets at (`tlvl`), or null
//   heroLevel   the character's level
//   difficulty  what the model knows about the filtered unit and the game's
//               difficulties, or null: { maxLevel, normalTop, heroicDiffers,
//               veteranLabel, heroicLabel, overread, evidence } - see below;
//               `evidence` is difficultyEvidence() of the window
//
// Returns the target NAME to hand combat.foe (null: the engine's default), the
// LEVEL to stand it at (null: wherever the name puts it), the notes to print
// when either is not simply what the filter says, and `difficulty` when the
// window's difficulty decides the target and the capture cannot say it.
//
// The level. A unit id is priced where its row puts it in Normal difficulty,
// and a capture is not always Normal: the Crab_Z1D row says lvl 4 and the
// pre-patch capture logged it at 25 on every one of its 1,746 hits (the level
// Veteran makes everything at). The probe logs where the target stood, so a
// window that is priced on its own filter stands the target there - the level
// most of its rows carry, with the count said.
// A mode the caller wrote on the name (`Ratsar@heroic`), a --price-as and a
// --target-level are each the caller's answer and are left alone. One thing
// the logged level cannot say: in an activity flagged DynamicScaling (a rift)
// the pool is rebuilt at the STRIKER's level whatever the target's own is
// (damage.mjs, the modes), and nothing in a capture row names the activity -
// so when the two levels differ the note says how to ask for that reading.
//
// The difficulty. A logged level is not a difficulty either. Veteran and
// Heroic both make every foe at MaxLevel (damage.mjs, the modes), so a unit
// logged there, above anything its row allows, stood in one of the two - and
// for most units that is one target, because only the heroic stat rows tell
// them apart. For the bosses that carry heroic ARMOUR rows it is two: on the
// 2026-10 build five of them resolve an inherited 0.30 in Veteran and their
// own 0.40 in Heroic, and a Heroic window priced on the Veteran rows reads
// every hit about 17% model-high (0.70 / 0.60 of what gets through) with
// nothing wrong in any formula. No capture row names the difficulty, but the
// boss's own casts can: a unit skill whose row sets props.heroic is created
// only where that matches the difficulty - Heroic (layer.config.difficulty 2)
// for true, anything else for false - and skipped otherwise
// (ent.Unit.addUnitSkills@12818 ops 67-104, over the unit's own skill list,
// ent.Unit.initSkills@12817 op 2). So the target casting such a skill in
// the window says the difficulty outright (difficultyEvidence): Heroic, and
// the model is priced on the Heroic rows, or not Heroic, and it stays on
// Veteran's with no warning. MEASURED on Emsay's boss fights of 2026-12-04 to
// 12-06 (build 27147161): 12 of 49 carried a Heroic-only cast (Sponge Blob's
// Heroic bubble wall, Nepsilon's water volley, Gatsbee's swarm, Crabgantua's
// Heroic Tidal Slash and bubble), none a Normal-only one; the five of those
// priced Veteran read Ice Lance's crits 5-13% model-high, and +0.1% priced
// Heroic. Of the 12 bosses with a released Heroic, 7 author such a skill
// (`bench targets`); a window with no gated cast - another boss, or a fight
// too short for one - stays open: the model stays where the level alone
// puts it (the Normal rows at MaxLevel, which is Veteran exactly), the
// ledger opens by saying that this was a choice and what the other one
// costs, and `--price-as <unit>@heroic` or `@veteran` is how the reader
// makes it instead. Casts of both kinds in one window are said, and decide
// nothing.
// `difficulty` carries what that takes: MaxLevel, the highest level Normal
// puts the unit at (null when that is the striker's own), whether its heroic
// armour differs, both labels, and the per-hit overread of pricing a Heroic
// window as Veteran. A unit whose own row already stands at MaxLevel is the
// same question with Normal in it too, and is asked the same way.

// A STATUS CAUGHT OFF A THROW, AS THE WINDOW PLAYED IT. Spinning Crescent's
// Snowballs (skills.mjs catchVolleyOf) is priced on two shares no row
// holds - the throws the hero walks into, and the projectiles of a volley
// thrown all around her that reach the one target - and the engine's are a
// default (--catches, --volley-lands). A window's own rows hold both:
// its throws cast, the catches and the volleys (capture.mjs aggregate,
// `catchVolleys`), and the volley's numbers on the target (its group's
// hits). So the window is priced at its own: catches over throws, and hits
// over the volleys' projectiles (the step's count at the rank priced).
// MEASURED on Emsay's six Storm fights of 2026-12-06 (build 27147161,
// Spinning Crescent at rank 1, 12 a volley): caught 12 to 43% of the
// throws a fight, the volleys' snowballs on the boss 19 to 41%, where the
// default was 79% and 69% (a training dummy) - Snowballs read +995% over
// its live rate on Crabgantua's second fight, and 56 hits where the window
// logged 69 priced at the window's own; the six fights' snowballs within
// -19% to +14% of their rows, the fights +3.0% to +7.3%.
//
// `catchVolleys` the rotation's ({ from, status, count, name }), `counts`
// the aggregate's ({ from, status, casts, catches, volleys }), `hitsOf`
// the window's hits of a status on the target. Each status's own shares,
// and the pooled pair the fight is priced at (one pair prices every such
// status), or null where the window threw none.
export function catchVolleyShares(catchVolleys = [], counts = [], hitsOf = () => 0) {
  const each = [];
  for (const v of catchVolleys ?? []) {
    const c = (counts ?? []).find((x) => x.from === v.from && x.status === v.status);
    if (!c || !(c.casts > 0)) continue;
    const hits = Math.max(0, Number(hitsOf(v.status)) || 0);
    const thrown = c.volleys * (v.count ?? 0);
    each.push({
      from: v.from, status: v.status, name: v.name ?? v.status, count: v.count ?? null,
      casts: c.casts, catches: c.catches, volleys: c.volleys, hits, ...(c.by ? { by: c.by } : {}),
      catchShare: Math.min(1, c.catches / c.casts),
      volleyLands: thrown > 0 ? Math.min(1, hits / thrown) : null,
    });
  }
  if (!each.length) return null;
  const sum = (k) => each.reduce((n, x) => n + x[k], 0);
  const thrown = each.reduce((n, x) => n + (x.volleyLands != null ? x.volleys * x.count : 0), 0);
  const landed = each.reduce((n, x) => n + (x.volleyLands != null ? x.hits : 0), 0);
  return {
    each,
    catchShare: Math.min(1, sum('catches') / sum('casts')),
    volleyLands: thrown > 0 ? Math.min(1, landed / thrown) : null,
  };
}

// What the target's own casts in a window say of its difficulty: of the
// skills on the unit's own list whose row sets props.heroic, the ones it
// cast (aggregate().targetCasts), Heroic-only and Heroic-barred apart, most
// casts first - [{ id, name, rows }] each. Null for an id no unit row has.
export function difficultyEvidence(cdb, unitId, casts = {}) {
  const unit = cdb.byId('unit').get(unitId);
  if (!unit) return null;
  const skills = cdb.byId('skill');
  const heroic = [];
  const notHeroic = [];
  for (const id of new Set((unit.skills ?? []).map((e) => e.skill))) {
    const gate = skills.get(id)?.props?.heroic;
    if (typeof gate !== 'boolean' || !(casts[id] > 0)) continue;
    (gate ? heroic : notHeroic).push({ id, name: skillNameOrNull(cdb, id), rows: casts[id] });
  }
  const order = (a, b) => b.rows - a.rows || (a.id < b.id ? -1 : 1);
  return { heroic: heroic.sort(order), notHeroic: notHeroic.sort(order) };
}
const castList = (xs) => xs.map((x) => `${x.name ? `${x.name} (${x.id})` : x.id} ${x.rows} time${x.rows === 1 ? '' : 's'}`).join(', ');

export function modelTarget({ filter = null, priceAs = null, unit = null, era = null, logged = null, heroLevel = null, difficulty = null } = {}) {
  if (priceAs) {
    return {
      name: priceAs, level: null, levelNote: null,
      note: filter && priceAs !== filter
        ? `the capture rows are hits on ${filter}; the model is priced against \`${priceAs}\` (--price-as)` : null,
    };
  }
  if (!filter) return { name: null, level: null, note: null, levelNote: null };
  const past = unit ? TARGET_HISTORY[unit] : null;
  if (past && era && era.onThisBuild === false && !(era.sessions ?? []).length) {
    return {
      name: past.priceAs, level: null, levelNote: null,
      note: `the model is priced against \`${past.priceAs}\`, not against today's ${unit} row: ${past.why}, and this window `
        + `predates it. --price-as ${filter} prices the row as it is now.`,
    };
  }
  const share = logged?.mode == null ? null : `${logged.modeRows} of the ${logged.logged} hits that logged a level`
    + (logged.logged < logged.matched ? ` (${logged.matched - logged.logged} logged none)` : '');
  const mode = /@([a-z]+)$/.exec(filter)?.[1] ?? null;
  if (mode) {
    // The caller's answer stands. The one thing worth saying is when the
    // capture contradicts it: Veteran and Heroic put the target at MaxLevel,
    // and a window logged anywhere else was neither.
    const contradicted = (mode === 'veteran' || mode === 'heroic') && difficulty?.maxLevel != null
      && logged?.mode != null && logged.mode !== difficulty.maxLevel;
    return {
      name: filter, level: null, note: null,
      levelNote: contradicted
        ? `the capture logged it at level ${logged.mode} on ${share}, not at ${difficulty.maxLevel}: this window was not @${mode}`
        : null,
    };
  }
  if (logged?.mode == null) return { name: filter, level: null, note: null, levelNote: null };
  const who = unit ?? filter;
  // At MaxLevel the window may be Heroic. `aboveRow` says the level alone
  // already rules Normal out; the heroic armour rows say whether it matters.
  const atMax = difficulty != null && logged.mode === difficulty.maxLevel;
  const aboveRow = atMax && difficulty.normalTop != null && difficulty.normalTop < difficulty.maxLevel;
  // What the target's own casts say (difficultyEvidence): one kind alone
  // decides, both kinds decide nothing.
  const ev = atMax ? difficulty.evidence : null;
  const said = !ev ? null
    : ev.heroic.length && !ev.notHeroic.length ? 'heroic'
    : ev.notHeroic.length && !ev.heroic.length ? 'not'
    : ev.heroic.length ? 'both' : null;
  const byCasts = said === 'heroic'
    ? `Heroic: ${who} cast ${castList(ev.heroic)} in the window, which the game gives it only in Heroic`
    : said === 'not'
      ? `not Heroic: ${who} cast ${castList(ev.notHeroic)} in the window, which the game gives it only outside Heroic`
      : null;
  const fromCasts = said === 'heroic' || said === 'not' ? { said, casts: said === 'heroic' ? ev.heroic : ev.notHeroic } : null;
  const levelLine = `the target stands at level ${logged.mode}, where the capture logged it on ${share}`;
  const rift = heroLevel != null && logged.mode !== heroLevel
    ? `. If that was a rift, the pool is built at YOUR level (${heroLevel}) instead: --price-as ${who}@scaled`
    : '';
  const undecided = atMax && difficulty.heroicDiffers === true;
  const pct = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
  if (undecided && said === 'heroic') {
    return {
      name: `${filter}@heroic`, level: null, difficulty: null, note: null, fromCasts,
      levelNote: `${levelLine} - ${byCasts} - so priced on its Heroic rows (${difficulty.heroicLabel}); `
        + `--price-as ${who}@veteran says otherwise${rift}`,
    };
  }
  if (undecided && said === 'not') {
    return {
      name: filter, level: logged.mode, difficulty: null, note: null, fromCasts,
      levelNote: `${levelLine} - ${byCasts} - so priced on the rows Normal reads (${difficulty.veteranLabel})${rift}`,
    };
  }
  return {
    name: filter, level: logged.mode,
    difficulty: !undecided ? null : aboveRow ? 'veteran-or-heroic' : 'heroic-or-not',
    fromCasts: undecided ? null : fromCasts,
    note: undecided
      ? [
        `the capture logged ${who} at level ${logged.mode}, `
          + (aboveRow
            ? `above where its row puts it in Normal (level ${difficulty.normalTop}): this window is Veteran or Heroic - both make `
              + `every foe at level ${difficulty.maxLevel} - and no capture row says which.`
            : 'which is where Heroic makes every foe and where this one can stand outside it too: no capture row says whether '
              + 'this window was Heroic.'),
        `They are two targets here: Heroic reads ${who}'s heroic armour rows (${difficulty.heroicLabel}), `
          + `${aboveRow ? 'Veteran' : 'every other difficulty'} the rows Normal reads (${difficulty.veteranLabel}).`,
        `The model is priced ${aboveRow ? 'as Veteran' : 'on the Normal rows'}. If the window was Heroic, every hit reads about `
          + `${pct(difficulty.overread)} model-high for that reason alone: --price-as ${who}@heroic prices the Heroic rows, `
          + (aboveRow ? `--price-as ${who}@veteran says Veteran outright.` : `--price-as ${who} says it was not.`),
        ...(said === 'both'
          ? [`Its own casts do not settle it: ${who} cast ${castList(ev.heroic)}, which the game gives it only in Heroic, `
            + `and ${castList(ev.notHeroic)}, which it gives it only outside Heroic, in the same window.`]
          : []),
      ].join('\n')
      : null,
    levelNote: levelLine
      + (aboveRow && !undecided
        ? ` - above its row's level (${difficulty.normalTop}), so Veteran or Heroic`
          + (byCasts ? ` (${byCasts})` : '') + ', which read the same armour rows for this unit'
        : '')
      + rift,
  };
}

// --- the target, when none was named -----------------------------------------------
// Left without --target (and without --price-as), the ledger used to read
// every row the character landed and price the model on the engine's own
// default, `reference` (Armor_ExpectedReduction 0.25). A measured session is
// fought on the training dummy, and every character's default window of the
// 2026-10-13 capture was all on the Dummy: priced on reference, each read a
// uniform 8.5% per hit off for that reason alone (Emsei 0 match / 7 miss
// against 11 match / 0 miss on the Dummy), and a self-running update leaves
// the flag out. So the window's own rows name the target:
//
//   units      [{ unit, rows }] - the units the character's rows in the window
//              land on (a row with no target is not counted)
//   bossKind   the unit a combat log's header names as its encounter, or null
//   accepts    (unit) -> whether the model can stand on that unit
//
// Every row on ONE unit: that unit is the filter, exactly as if --target had
// named it - so the one-target instance rule, a unit's recorded history
// (TARGET_HISTORY) and the logged level all follow. Rows on several units, in
// a combat log whose header names one of them as its boss: the boss, the
// other units' rows left out and counted. Otherwise there is no one answer,
// and the caller refuses with the list - --target names the one to read, and
// --price-as prices every row on one target (`reference`, the open-world read
// this replaced). No row at all: nothing to infer, and nothing to price.
//
// A ROW THAT NAMES NO UNIT is not one: the combat log's reader reads a damage
// row with no targetKind against `?#<uid>` (or `?#-1`), and the probe writes
// `???` before the client has resolved a name - a unit `?` that no --target
// can name. Such rows (any unit starting with `?`) are counted apart
// (`noUnit`) and said beside the answer; they are in no figure once a unit is
// read. Rows that all name no unit leave nothing --target could read: refused,
// naming --price-as.
//
// Returns { unit, why, leftOut: [{ unit, rows }], noUnit } - unit null when the
// window holds no row - or { refuse } with the sentence.
export function inferTarget({ units = [], bossKind = null, accepts = () => true } = {}) {
  const counted = units.filter((u) => u?.unit && u.rows > 0);
  const noUnit = counted.filter((u) => u.unit.startsWith('?')).reduce((s, u) => s + u.rows, 0);
  const seen = counted.filter((u) => !u.unit.startsWith('?'))
    .sort((a, b) => b.rows - a.rows || (a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0));
  const rowsOf = (n) => `${n.toLocaleString('en-US')} row${n === 1 ? '' : 's'}`;
  // (What names no unit, said where it was left out.)
  const how = 'no target kind in the log, or a name not yet resolved';
  const none = noUnit ? `${rowsOf(noUnit)} ${noUnit === 1 ? 'names' : 'name'} no unit (${how})` : '';
  const noneBeside = noUnit ? `(${rowsOf(noUnit)} ${noUnit === 1 ? 'names' : 'name'} none: ${how})` : '';
  if (!seen.length) {
    if (!noUnit) return { unit: null, why: null, leftOut: [], noUnit: 0 };
    return {
      refuse: `the ${noUnit === 1 ? 'one row' : rowsOf(noUnit)} of this window ${noUnit === 1 ? 'names' : 'name'} no unit (${how}), `
        + 'which --target cannot name - price every row on one target with --price-as <target> (--price-as reference is the open-world read)',
    };
  }
  const list = seen.map((u) => `${u.unit} (${u.rows.toLocaleString('en-US')})`).join(', ');
  if (seen.length === 1) {
    if (!accepts(seen[0].unit)) {
      return { refuse: `every row of the window${noUnit ? ' that names a unit' : ''} is on ${seen[0].unit}, which the model cannot stand on${noUnit ? ` ${noneBeside}` : ''} - price the model on a target with --price-as <target>` };
    }
    return { unit: seen[0].unit, why: noUnit ? `every row of the window that names a unit is on ${seen[0].unit} ${noneBeside}` : `every row of the window is on ${seen[0].unit}`, leftOut: [], noUnit };
  }
  if (bossKind && seen.some((u) => u.unit === bossKind) && accepts(bossKind)) {
    return { unit: bossKind, why: `the log's header names ${bossKind} as its encounter`, leftOut: seen.filter((u) => u.unit !== bossKind), noUnit };
  }
  return {
    refuse: `the rows of this window land on ${seen.length} units - ${list}${noUnit ? `, and ${none}` : ''}: name the one to read with --target <unit>, `
      + 'or price every row on one target with --price-as <target> (--price-as reference is the open-world read)',
  };
}

// --- a mechanic's slots, when the snapshot does not carry them -----------------
// The Mage's conduit slots may hold one conduit several times, and what they
// hold is a build fact like a talent: probe v7 wrote it (`snap_conduit`), and
// on build 25782799 probe v10 could not (`snap_err conduit mage=n`). Left to
// the model's default fill - the pool's options in turn - the 2026-10-13 Mage
// was priced with two Shard conduits she did not slot: 160 hits and a fifth
// of her damage that the capture holds no row of, beside a Power conduit at
// a third of its real stack income.
//
// What the slots hold shows in the rows. A conduit that hits writes `inflict`
// rows under its own id; one that buffs applies its status to the caster, one
// stack per slotted instance, all in the same millisecond. So:
//
//   slots      how many the pool has at this level
//   options    [{ id, statuses }] - the pool's options in order, each with the
//              statuses its own script applies to its owner
//   evidence   capture.mjs mechanicEvidence over the snapshot's span
//
// An option is SEEN when it left hits or status applications. A seen option
// whose status rose n at a time holds n slots; the slots left over go to the
// seen options that say no count, in turn, and to all the seen ones when none
// is left. Nothing seen, or counts that do not fit the slots, and the answer
// is null: the caller keeps its default and says the rows did not settle it.
//
// Returns { fill: [ids] | null, seen: [{ id, hits, applied, perEvent }], exact }
// - `exact` when every slot was placed by a count and none by taking turns.
export function fillFromEvidence({ slots = 0, options = [], evidence = null } = {}) {
  const seen = [];
  for (const o of options) {
    const hits = evidence?.hits?.[o.id] ?? 0;
    const sts = (o.statuses ?? []).map((sid) => evidence?.statuses?.[sid]).filter((x) => x?.events > 0);
    const applied = sts.reduce((n, x) => n + x.events, 0);
    if (!hits && !applied) continue;
    seen.push({ id: o.id, hits, applied, perEvent: sts.length ? Math.max(...sts.map((x) => x.perEvent ?? 0)) || null : null });
  }
  if (!seen.length || !(slots > 0)) return { fill: null, seen, exact: false };
  const fill = [];
  for (const s of seen) if (s.perEvent) for (let i = 0; i < s.perEvent; i++) fill.push(s.id);
  if (fill.length > slots) return { fill: null, seen, exact: false };
  const exact = fill.length === slots;
  const uncounted = seen.filter((s) => !s.perEvent);
  const turns = uncounted.length ? uncounted : seen;
  for (let i = 0; fill.length < slots; i++) fill.push(turns[i % turns.length].id);
  // Slot order is the pool's own.
  const order = new Map(options.map((o, i) => [o.id, i]));
  fill.sort((a, b) => order.get(a) - order.get(b));
  return { fill, seen, exact };
}

// THE CLASS BAR FROM THE PRESSES. A class skill the window pressed was on the
// bar (bench.mjs verify, "THE CLASS BAR"). Where
// the build's source does not say what the bar holds - a snapshot and the
// modkit dump carry no bar at all, and a sheet may leave it unrecorded, list
// it as unreadable, record it empty or record part of it - the window's
// class presses take the slots it leaves open, before the model's default.
//
//   slots, options   the pool's
//   pressed          the window's pressed ids (any pool's; the others are skipped)
//   recorded         what the source recorded of this bar: kept first, as it is
//   defaults         the model's own fill of the bar, for what is left
//
// Returns null when there is nothing to change (the source recorded every
// slot, or no pressed class skill is off what it recorded), else
// { fill, kept, slotted, dropped }: `dropped` were pressed and did not fit.
export function fillFromPresses({ slots = 0, options = [], pressed = [], recorded = [], defaults = [] } = {}) {
  const kept = [...new Set(recorded)].filter((id) => options.includes(id)).slice(0, slots);
  const room = slots - kept.length;
  const fresh = [...new Set(pressed)].filter((id) => options.includes(id) && !kept.includes(id));
  if (room < 1 || !fresh.length) return null;
  const slotted = fresh.slice(0, room);
  const rest = defaults.filter((id) => options.includes(id) && !kept.includes(id) && !slotted.includes(id));
  return { fill: [...kept, ...slotted, ...rest].slice(0, slots), kept, slotted, dropped: fresh.slice(room) };
}

// --- which piece of the capture -----------------------------------------------
// A capture recorded for a purpose is a sequence of labelled blocks - sixty
// seconds of basic attacks, one skill pressed alone, a rotation, then the same
// again one talent point later - and a ledger over all of it averages the
// blocks into something no block ever was. The 2026-10-13 dummy sessions made
// that concrete: the Warrior's Judgement read +41.8% per hit over a window
// that mixed three charge levels with armed and unarmed presses, and each of
// those, alone, is a number a formula can be held to. So a window can be
// GIVEN (`--since`, `--until`, `--window a..b`), and the build it is priced
// with is then a second question with its own answer (`--snapshot`).
//
// Times are epoch milliseconds, the capture's own clock - what a `ts_ms`
// column holds and what a journal of blocks records. Both ends are inclusive.

// Read the window flags into a list of ranges, or say what is wrong with them.
//
//   since, until   one range's ends, either one alone leaves the other open
//   windows        `--window` values, each "<from>..<to>" with either side
//                  empty for open; several are read as their union
//
// Returns { windows: [{ from, to }] | null, error }: null windows when nothing
// was asked for (the caller keeps its own default), never both.
export function parseWindows({ since = null, until = null, windows = [] } = {}) {
  const asked = (v) => v !== null && v !== undefined;
  const ms = (v, what) => {
    if (v === true || v === '') return { error: `${what} needs a time in epoch milliseconds` };
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return { error: `${what} needs a time in epoch milliseconds, not "${v}"` };
    return { value: n };
  };
  const out = [];
  if (asked(since) || asked(until)) {
    const a = asked(since) ? ms(since, '--since') : { value: null };
    if (a.error) return { windows: null, error: a.error };
    const b = asked(until) ? ms(until, '--until') : { value: null };
    if (b.error) return { windows: null, error: b.error };
    out.push({ from: a.value, to: b.value });
  }
  for (const w of windows ?? []) {
    const m = /^\s*(\d*)\s*\.\.\s*(\d*)\s*$/.exec(String(w));
    if (!m || (m[1] === '' && m[2] === '')) {
      return { windows: null, error: `--window needs <from>..<to> in epoch milliseconds (either side may be empty), not "${w}"` };
    }
    out.push({ from: m[1] === '' ? null : Number(m[1]), to: m[2] === '' ? null : Number(m[2]) });
  }
  for (const w of out) {
    if (w.from !== null && w.to !== null && w.to < w.from) {
      return { windows: null, error: `a window ends (${w.to}) before it starts (${w.from})` };
    }
  }
  return { windows: out.length ? out.sort((x, y) => (x.from ?? -Infinity) - (y.from ?? -Infinity)) : null, error: null };
}

// Which snapshot a window is priced with, and whether the window is ONE build.
//
//   snaps      the character's snapshots in file order (capture.mjs
//              `snapshots`: ts, until, index), each with `usable` - whether it
//              describes enough of a build to price (the caller's test)
//   windows    the given ranges, or null when the caller is on its default
//   want       `--snapshot`: null, a 1-based index, or "@<ms>" for whichever
//              stood at that moment
//   differ     (a, b) -> the list of differences between two snapshots as
//              builds, empty when they are the same one (capture.mjs
//              `buildDiff`)
//
// The rule for a given window: the build is the snapshot STANDING when the
// window opens - the last one written at or before it. A snapshot stands
// until the next, so that is the build the first row was dealt with. When no
// snapshot precedes the window (the probe writes its first a little after
// login, and a smoke test can beat it) the first one written inside it is
// used, and said. When none is written inside it either - or the one
// standing is too thin to price - the nearest one in time that describes a
// build is used, and said to be a guess. `--snapshot` overrides all three.
//
// Then the honesty half. Every OTHER snapshot that stands somewhere inside
// the window is compared with the chosen one; each that differs is returned
// in `mixed` with what differs and from when. A window priced with one build
// while part of it was dealt with another is still a ledger - but every row
// after the change is evidence about the other build, and the caller has to
// say so before anything else.
//
// Returns { snap, how, note, mixed, error }. `how` is 'asked', 'standing',
// 'next', 'nearest' or null (no window was given, or the character has no
// snapshot that describes a build: the caller's default applies); `note` is
// a sentence for anything a reader would not expect.
export function chooseSnapshot({ snaps = [], windows = null, want = null, differ = () => [] } = {}) {
  const none = { snap: null, how: null, note: null, mixed: [], error: null };
  const inWindows = (s) => (windows ?? []).some((w) => s.ts <= (w.to ?? Infinity) && (s.until ?? Infinity) > (w.from ?? -Infinity));
  const mixedWith = (chosen) => (windows ? snaps.filter((s) => s !== chosen && inWindows(s)) : [])
    .map((s) => ({ index: s.index, ts: s.ts, until: s.until ?? null, differs: differ(chosen, s) }))
    .filter((m) => m.differs.length);

  if (want !== null && want !== undefined) {
    let snap = null;
    const at = /^@(\d+)$/.exec(String(want));
    if (at) {
      const ts = Number(at[1]);
      for (const s of snaps) if (s.ts <= ts) snap = s;
      if (!snap) return { ...none, error: `--snapshot ${want}: no snapshot of this character was written at or before that time` };
    } else {
      const n = Number(want);
      if (!Number.isInteger(n) || n < 1) {
        return { ...none, error: `--snapshot needs a snapshot number (1..${snaps.length}, see --snapshots) or @<epoch ms>, not "${want}"` };
      }
      snap = snaps.find((s) => s.index === n) ?? null;
      if (!snap) return { ...none, error: `--snapshot ${n}: this character has ${snaps.length} snapshot(s) in the capture (see --snapshots)` };
    }
    if (!snap.usable) {
      return { ...none, error: `--snapshot ${snap.index}: that snapshot does not describe a build (too little worn gear in it to price)` };
    }
    return { snap, how: 'asked', note: null, mixed: mixedWith(snap), error: null };
  }
  if (!windows) return none;

  const opens = windows[0].from;
  let standing = null;
  if (opens !== null) for (const s of snaps) if (s.ts <= opens) standing = s;
  if (standing?.usable) return { snap: standing, how: 'standing', note: null, mixed: mixedWith(standing), error: null };
  // Nothing usable stood at the opening: the first usable one written after
  // it, if the window reaches that far.
  const next = snaps.find((s) => s.usable && (opens === null || s.ts > opens) && inWindows(s)) ?? null;
  if (next) {
    return {
      snap: next, how: 'next', mixed: mixedWith(next), error: null,
      note: standing
        ? `the snapshot standing when the window opens (#${standing.index}) does not describe a build; priced with #${next.index}, the first one after it that does`
        : `the window opens before this character's first snapshot; priced with #${next.index}, the first one written inside it`,
    };
  }
  // No build stands at the opening and none is written inside the window: a
  // smoke test recorded before the probe's first snapshot (the 2026-10-13
  // Warrior's first eight rows end 29.5 seconds before it), or a stretch under
  // a snapshot too thin to price. The build is then a guess, and the best
  // one is the NEAREST snapshot in time that does describe a build - the
  // first written after the window closes, or the last that stood before
  // the thin one. It used to be left to the caller, which took the snapshot
  // with the most damage under it and called it that; nearest is the better
  // guess, and either way the ledger has to say it is one.
  const closes = windows.reduce((m, w) => (w.to === null || m === null ? null : Math.max(m, w.to)), -Infinity);
  let nearest = null;
  for (const s of snaps) {
    if (!s.usable) continue;
    const gap = closes !== null && s.ts > closes ? s.ts - closes
      : opens !== null && s.ts <= opens ? opens - (s.until ?? opens) : null;
    if (gap === null) continue;
    if (!nearest || gap < nearest.gap) nearest = { snap: s, gap, after: closes !== null && s.ts > closes };
  }
  if (!nearest) return none;
  const secs = (ms) => `${(ms / 1000).toFixed(ms < 100_000 ? 1 : 0)}s`;
  return {
    snap: nearest.snap, how: 'nearest', mixed: mixedWith(nearest.snap), error: null,
    note: (standing
      ? `the snapshot standing when the window opens (#${standing.index}) does not describe a build, and none is written inside the window; `
      : 'no snapshot of this character stands in or before this window; ')
      + `priced with #${nearest.snap.index}, `
      + (nearest.after ? `written ${secs(nearest.gap)} after it closes` : 'the last one before it that describes a build')
      + '. Nothing says the build was the same: --snapshot <n> names another.',
  };
}

// --- a recorded press sequence, played as the fight ------------------------------
// `--replay` holds the model to the capture's own PRESS SEQUENCE, not just its
// press SET: the sim's chooser is replaced by the recorded timeline - each
// press fires at its recorded offset if the model agrees it is ready - so
// WHICH press finds a register armed, a conduit spent or a charge banked is
// the capture's own order. That is what a replay settles. It is not every
// difference in rate: the swings between the presses are still the model's,
// on the model's clock (their authored durations, back to back), and the
// 2026-10-13 Rogue's 48 replayed rotations still land 484 final combos where
// the capture landed 411 (bench audit, the entries on a press between swings
// and on the chain's round). Where the model DISAGREES that a recorded press
// was possible, that is counted and reported, not silently absorbed: a
// divergence is a finding about the model's cooldown or resource state.
//
//   presses   [{ t, id }] - seconds from the fight's start and the pressed
//             skill, in any order
//   silence   a sequence is ONE fight: it is cut at the first gap between two
//             presses longer than this many seconds (an open-ended window can
//             span several sittings)
//   fight     how long the fight is, when the caller knows: a given window's
//             own length, or what was asked for. Null leaves it to `tail`
//   opens     when the recorded sitting's first skill state opened, in seconds
//             from the fight's start (the log's first `go_state ... Skill` row
//             of the character inside the window), or null when the log does
//             not say. The fight stands still until then: a window is opened
//             by whoever cut it, a third of a second before the player's
//             first swing in the 2026-10-13 Rogue's segments (0.28-0.36 s),
//             and a chain started at the window's first millisecond is that
//             far ahead of the recorded one at every press that follows -
//             which decides what a press that interrupts finds in progress.
//   tail      with no `fight`, it runs this long past its last press, so that
//             press's hits and ticks land inside it. (That was once the only
//             rule, and a 30.5 s window was replayed over 40 s - ten seconds
//             of chain the capture holds no row of - whatever the caller's
//             fight length said.) It is also the rule for a sequence that was
//             cut at a silence: what was given then spans more than one fight.
//
// Returns { seq, fight, policy, tally }: the presses kept, in order; the fight
// length in seconds (null when nothing is left to press); the policy to hand
// `evaluate`; and the tally the policy keeps - of `total` presses, how many
// were `replayed`, how many the model refused as `notReady`, how many are
// `unknown` to its rotation, how many of the replayed ones went off more than
// a second late (`pressedLate`), how many more were pressed at or after the
// fight's end and are not in it (`beyond`), how many swings of the chain a
// replayed press cut short (`cut`: `voided` before the swing's hit, `kept`
// after it - see below; `cast`, a cast ended after its last hit by a press
// that interrupts it; `cancel`, a cast whose cast step a press cancelled,
// sim.mjs `cutProf`; `moved`, a cast that ended where its own skill_end
// row says, the hero having moved), and how many `fights` the schedule was
// played through.
//
// A PRESS INSIDE A SWING. The fight decides what to press between swings, and
// for most skills that is the game's own rule: a use that interrupts nothing
// waits for the running skill to end. A skill whose row authors
// `props.interruptStyle` does not wait (damage.mjs, `interruptStyleNames`:
// Skill.canInterruptOnUse@9638) - it starts at once and the swing stops where
// it is. The 2026-10-13 Rogue's key cycle did that to 480 of the 3,145 chain
// links its 48 rotation segments started: 338 were stopped before their hit
// and dealt nothing, 142 after it. So a schedule tells the fight what its
// next press is (`policy.peek`), and the fight cuts the swing that press
// falls inside when the pressed skill interrupts. Played without that, the
// same 48 replays landed 560 final combos where the capture landed 411.
//
// ONE EVALUATION IS SEVERAL FIGHTS. sim.mjs rolls a fight `fights` times and
// engine.mjs runs the whole thing again when a conduit buff or the
// crowd-control gate has to be closed on the first pass's schedule, and the
// evaluation that comes back is the LAST one. So the schedule starts over at
// every fight (`policy.reset`, which sim.mjs calls where a fight's state is
// initialised) and the tally with it: what is reported is what the returned
// fight pressed. Before this the cursor was a closure variable that outlived
// the first pass, and on every build that takes a second one the returned
// fight found the sequence spent - the 2026-10-13 Warrior's rotation came back
// with every pressed line MISSING under "45/48 presses replayed".
// How long a recorded press on a key two skills share waits for the slot to
// come back before it is refused (`replaySchedule`, ONE KEY, TWO SKILLS): a
// tolerance of the replay's for a fight that runs a few frames apart from
// the game's, not a number of the game's.
export const HAND_GRACE = 0.5;
// ...and how long a recorded press whose own cooldown is still running waits
// for it to come back before it is refused (`replaySchedule`, A PRESS A
// FRAME EARLY): the same tolerance, for a cooldown the fight started a frame
// or two after the game did. MEASURED on Emsey's public Crabgantua window of
// 2026-11-29 (v16 boot 1): of the presses the replay still refused, a
// Finisher came back 5, 11, 17 and 51 ms after its recorded press, and a
// Gaping Wound 49 ms after.
export const READY_GRACE = 0.1;
// The parent and the sub-skill a status hands its slot, of a fight's active
// `i` (either of the two), as indices into `actives` - or null.
function handPair(actives, i) {
  const a = actives[i];
  if (a?.recast?.after === 'parent') {
    const p = actives.findIndex((x) => !x.recast && x.prof.id === a.recast.of);
    return p >= 0 ? { parent: p, child: i } : null;
  }
  const c = actives.findIndex((x) => x.recast?.after === 'parent' && x.recast.of === a?.prof.id);
  return c >= 0 ? { parent: i, child: c } : null;
}

export function replaySchedule(presses = [], { silence = 120, tail = 15, fight: asked = null, opens = null } = {}) {
  const seq = presses.map((p) => ({ t: p.t, id: p.id, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}),
    ...(p.endAt != null ? { endAt: p.endAt } : {}) })).sort((a, b) => a.t - b.t);
  let cutAtSilence = false;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i].t - seq[i - 1].t > silence) { seq.length = i; cutAtSilence = true; break; }
  }
  const fight = !seq.length ? null
    : asked > 0 && !cutAtSilence ? asked : seq[seq.length - 1].t + tail;
  // A press at or after the bell is not in the fight.
  let beyond = 0;
  while (seq.length && fight !== null && seq[seq.length - 1].t >= fight) { seq.length--; beyond++; }
  const tally = { total: seq.length, replayed: 0, notReady: 0, unknown: 0, pressedLate: 0, beyond, cut: { voided: 0, kept: 0, cast: 0, cancel: 0, moved: 0 }, fights: 0,
    // ...and the same two counts by the skill pressed, so a refusal can be
    // traced to the row it fell on: { id: count }.
    notReadyBy: {}, unknownBy: {},
    // ...and of the replayed ones, those the fight took on cooldown its
    // rolls could still have handed back by then (sim.mjs `slackOn`: the
    // press says they came), by the skill pressed.
    rollsRead: 0, rollsReadBy: {},
    // ...and the presses made at another unit than the fight's foe (`away`),
    // played for the hero's side alone: the schedule's, not a fight's.
    away: seq.filter((p) => p.away).length };
  const bump = (by, id) => { by[id] = (by[id] ?? 0) + 1; };
  let cursor = 0;
  // The presses refused as not ready since the fight last asked: each was a
  // use in game all the same, and what counts uses hears it (sim.mjs, a
  // window's use counter and a finisher's bank).
  let refused = [];
  const policy = ({ ready, actives, t, charges = null, remains = null }) => {
    while (cursor < seq.length && seq[cursor].t <= t + 0.05) {
      const want = seq[cursor].id;
      // A via-granted active (the orb status rides its S1 cast) is pressed
      // under its PRESSER's id in the live log.
      let i = actives.findIndex((a) => a.prof.id === want || a.via === want);
      if (i < 0) { cursor++; tally.unknown++; bump(tally.unknownBy, want); continue; }
      // ONE KEY, TWO SKILLS. A sub-skill a status hands its parent's slot
      // (skills.mjs `slotHandOf`: Steel Storm in Steel Thrust's) is pressed
      // on the parent's key, and the row the game logged is what the slot
      // held then. The model's slot can hold the other where its fight runs
      // a hair apart, so the key is pressed for whichever the slot holds, and
      // a press whose slot comes back within HAND_GRACE waits for it instead
      // of being refused: refused, one Storm 30 ms early kept the slot from
      // every Thrust and Storm after it in 147 of 512 timelines.
      const pair = handPair(actives, i);
      if (pair && charges && remains && !ready.includes(i)) {
        const holds = charges(pair.child) > 0 ? pair.child : pair.parent;
        if (ready.includes(holds)) i = holds;
        else if (remains(pair.parent) <= HAND_GRACE) return -1;
      }
      // A PRESS A FRAME EARLY: one whose cooldown is back within
      // READY_GRACE waits for it (the fight wakes when it is back).
      if (!ready.includes(i) && remains) {
        const left = remains(i);
        if (left > 0 && left <= READY_GRACE) return -1;
      }
      if (!ready.includes(i)) { refused.push({ i, t: seq[cursor].t }); cursor++; tally.notReady++; bump(tally.notReadyBy, want); continue; }
      cursor++;
      tally.replayed++;
      if (t - seq[cursor - 1].t > 1) tally.pressedLate++;
      return i;
    }
    return -1;
  };
  // Every skill the schedule presses (sim.mjs `pressReads`: a reset on a
  // roll of one of them is read off its presses).
  policy.presses = () => new Set(seq.map((p) => p.id));
  // When the next recorded press is due, for a fight with nothing to do until
  // then (sim.mjs, where it stands still).
  policy.nextAt = () => (cursor < seq.length ? seq[cursor].t : Infinity);
  // ...and whether the press it handed the fight last was made at another
  // unit than the fight's foe (`away`, windowFight): the fight plays it for
  // the hero's side alone.
  policy.lastAway = () => cursor > 0 && seq[cursor - 1].away === true;
  // ...and when it was pressed in the rows (sim.mjs `lastReadyAt`).
  policy.lastAt = () => (cursor > 0 ? seq[cursor - 1].t : null);
  // ...and when the cast it started wrote its own skill_end row, where the
  // recording has one before the skill's next press (sim.mjs, A CAST THE
  // HERO MOVED OUT OF).
  policy.lastEndAt = () => (cursor > 0 ? seq[cursor - 1].endAt ?? null : null);
  // ...and the unit it was made at, where the recording names one.
  policy.lastAwayUnit = () => (cursor > 0 && seq[cursor - 1].away === true ? seq[cursor - 1].unit ?? null : null);
  // Until when the fight stands still at its opening (see `opens`).
  policy.opensAt = () => (opens > 0 ? opens : 0);
  // ...and what it is, for a fight about to start a swing that press falls
  // inside (sim.mjs, "a recorded press inside this swing"): { t, id } or null.
  policy.peek = () => (cursor < seq.length ? seq[cursor] : null);
  // ...and every press due up to `until`, in order, from the next one on
  // (sim.mjs, a cast a recorded press cancels: the first of them that goes
  // off inside the cast's window).
  policy.ahead = (until) => {
    const out = [];
    for (let k = cursor; k < seq.length && seq[k].t <= until; k++) out.push(seq[k]);
    return out;
  };
  // The swings such a press cut short, counted by the fight as it plays:
  // `voided` before the swing's hit (it dealt nothing), `kept` after it (the
  // hit stood and the swing ended at the press). (The fight also says which
  // link and how far into it; the tally keeps the two counts.)
  policy.cut = (kind) => { tally.cut[kind]++; };
  // ...and the presses it refused since the last call, by index into the
  // fight's actives, each with its recorded time.
  policy.refusedSince = () => { const r = refused; refused = []; return r; };
  // ...and a press the fight took on the rolls it says came (sim.mjs `slackOn`).
  policy.rollsCame = (id) => { tally.rollsRead++; bump(tally.rollsReadBy, id); };
  policy.reset = () => {
    cursor = 0;
    refused = [];
    tally.replayed = 0; tally.notReady = 0; tally.unknown = 0; tally.pressedLate = 0;
    tally.cut = { voided: 0, kept: 0, cast: 0, cancel: 0, moved: 0 };
    tally.notReadyBy = {}; tally.unknownBy = {};
    tally.rollsRead = 0; tally.rollsReadBy = {};
    tally.fights++;
  };
  return { seq, fight, policy, tally };
}

// --- what a logged amount is ----------------------------------------------------
// A hero's direct hit reaches the log as a WHOLE number, and that number is
// the CEILING of the float the formula produces: the damage is quantized
// hero-side before the inflict event exists (the accepted build's
// applyDamage, read in MODEL.md: "heroes display ceil"). The model prices the
// float. Left alone, the join then reads every whole-number line low by the
// part the ceiling adds, which is nothing on a 1,500 hit and 3% on a 15 one:
// the 2026-10-13 capture's sword swings logged a mean of 15.25 against a
// model of 15.03, and the two are the same swing.
//
// Checked on that capture, on lines that do not vary: the Warrior's finisher
// priced 229.3 and logged 230 on every plain hit, its second strike 144.3 ->
// 145, its critical strike 352.4 -> 353, and under the +30% of Worldsplitter's
// passive 298.1 -> 299 and 187.6 -> 188 - five ceilings, where rounding
// misses four and flooring all five. And on the one that does: Judgement's
// swings in one fixed buff state, priced 112.3 with the ±10% band, logged
// 102..124 over 64 hits - ceil(101.07) and ceil(123.53) exactly.
//
// So a line whose every logged amount is whole is compared with the model
// lifted by the ceiling's expected half point. For a hit that varies (a
// swing's band, changing buffs) that is the mean of the ceiling; for one that
// never varies the true lift is its own fixed fraction, anywhere in (0, 1],
// so the comparison can still sit half a point off - which the footer says
// in percent for the lines small enough to care. A line that logs fractions
// (the status-tick streams) is not quantized, and takes no lift.
export const INTEGER_STREAM = { lift: 0.5 };

// --- the sheet, against the game's own arithmetic --------------------------------
// A capture's affix rows ARE the game's derivation: one row per applied affix,
// carrying the value the sheet was built from and the item or skill that
// applied it. Base stats plus that sum reproduces the in-game sheet to within
// rounding on every attribute of every class tested - so where the model
// disagrees, the model is wrong, and by exactly this much. It belongs in a
// ledger because a damage delta means nothing until the sheet behind it is
// known: a skill reading 20% low on a sheet that is itself 12% low is not a
// 20% damage error.
//
//   affixes    the snapshot's affix rows - { target: 'ETAttribute:<id>',
//              value, source } (capture.mjs, snap_affix)
//   base       the class's base stats at the build's level (Map id -> value)
//   model      the model's sheet (Map id -> value)
//   attrs      the attribute table's rows - { id, scaling, negativeAllowed,
//              roundUp }
//   isStatus   (affix row) -> whether a STATUS skill applied it. Such a row is
//              combat state the probe caught live - Emsey logged one Devote
//              stack mid-fight (+6 FervorRating), Emsai was mid-dash (+0.3
//              MoveSpeedFactor) - and the model predicts the STANDING sheet, so
//              both sides leave statuses out: the model does not fold them in,
//              and the live sum drops the ones the snapshot caught.
//
// Only attributes the affixes fully determine are compared. A DERIVED one -
// CritChance is computed from CritChanceRating, ArmorPenetration from its
// rating - is not base plus affixes, and comparing it that way invents a
// discrepancy out of the conversion the model is supposed to be doing. And the
// sheet's own floor is applied: an attribute whose row says it cannot go
// negative does not, in the game either - Emsey's Corrupted Gifts sum
// SpellPenetrationRating to -83 and the character screen shows Magic
// Penetration 0% - so an unclamped sum against a clamped sheet would read a
// -100% error against a model that was right.
//
// And base plus a SUM is the sheet only where every row on the attribute is
// FLAT. A ratio row is not added to the value - the model's own bake keeps
// flat, addRatio and mulRatio apart (model.mjs buildAffixRules, engine.mjs
// applyAffix) - and summed as flat, TAttribute_ARatio 0.5 on Strength read
// +0.5 Strength where it is half again. What is flat is what the bake takes
// as flat (`kindOf`: ctx.affix.kindOf, as pieceCheck reads it), not the id's
// spelling. So a row of any other kind is in no sum, and the attribute it
// stands on is not compared - named in `notFlat`, as a derived one is. (Two
// rows of the 2026-10-13 captures do: Emsei's Armor and Emsey's
// MoveSpeedFactor, each a passive's TAttribute_ARatio 0.1.)
//
//   kindOf     (affix id) -> the kind the bake takes it as ('flat',
//              'addRatio', 'mulRatio'; null for an id it does not know, which
//              is not flat either). Not given, every row is taken as flat.
//
// Returns null when there is no affix row to check (an imported sheet, a
// combat log, a modkit dump, a probe older than v3). Otherwise every compared
// attribute - { attr, live, model, rel, within } with `rel` model minus game
// over game, most negative first - and what was left out and why: `derived`
// (computed from another attribute), `noModel` (no line in the model's sheet),
// `zeroLive` (the game's value is 0, so no relative difference exists: the
// model's figure beside it), `statusRows` (how many affix rows a status
// applied), `notFlat` ({ rows, ids: { <affix id>: rows }, attrs: { <attr>:
// rows } } - the rows of a kind that is not flat, in no sum, and the
// attributes they stand on, not compared) and `otherTargets` (affixTargets,
// below: the rows on a target that is not an attribute, which no sum takes -
// `open` where the data does not explain them, `authored` where
// `authored(row)` says the data gives them no target). `within` / `of` count
// the rows inside `tolerance`.
export const SHEET_TOLERANCE = 0.01;
export function sheetCheck({ affixes = [], base = new Map(), model = new Map(), attrs = [], isStatus = () => false, authored = () => false, kindOf = () => 'flat' } = {}) {
  if (!affixes?.length) return null;
  const sums = new Map();
  let statusRows = 0;
  const notFlatIds = new Map();
  const notFlatAttrs = new Map();
  let notFlatRows = 0;
  for (const a of affixes) {
    const m = /^ETAttribute:(.+)$/.exec(String(a.target ?? ''));
    if (!m || a.value == null) continue;
    if (isStatus(a)) { statusRows++; continue; }
    if (kindOf(a.id) !== 'flat') {
      notFlatRows++;
      notFlatIds.set(String(a.id), (notFlatIds.get(String(a.id)) ?? 0) + 1);
      notFlatAttrs.set(m[1], (notFlatAttrs.get(m[1]) ?? 0) + 1);
      continue;
    }
    sums.set(m[1], (sums.get(m[1]) ?? 0) + a.value);
  }
  const derivedIds = new Set(attrs.filter((a) => (a.scaling ?? []).length).map((a) => a.id));
  const attrById = new Map(attrs.map((a) => [a.id, a]));
  const rows = [];
  const derived = [];
  const noModel = [];
  const zeroLive = [];
  for (const [attr, sum] of sums) {
    if (derivedIds.has(attr)) { derived.push(attr); continue; }
    // (Not base plus a sum: a row of another kind stands on it - notFlat.)
    if (notFlatAttrs.has(attr)) continue;
    let live = (base.get(attr) ?? 0) + sum;
    const row = attrById.get(attr);
    if (row && !row.negativeAllowed && live < 0) live = 0;
    if (row?.roundUp) live = Math.round(live);
    const mod = model.get(attr);
    if (mod == null) { noModel.push(attr); continue; }
    if (Math.abs(live) < 1e-9) { zeroLive.push({ attr, model: mod }); continue; }
    const rel = (mod - live) / live;
    rows.push({ attr, live, model: mod, rel, within: Math.abs(rel) <= SHEET_TOLERANCE });
  }
  rows.sort((a, b) => a.rel - b.rel);
  return {
    tolerance: SHEET_TOLERANCE,
    within: rows.filter((r) => r.within).length,
    of: rows.length,
    rows, derived, noModel, zeroLive, statusRows,
    // (Built from entries, so a key spelled __proto__ is a key like any other.)
    notFlat: { rows: notFlatRows, ids: Object.fromEntries(notFlatIds), attrs: Object.fromEntries(notFlatAttrs) },
    otherTargets: affixTargets(affixes, { authored }),
  };
}

// AN AFFIX ROW ON A TARGET THAT IS NOT AN ATTRIBUTE. The rows the probe has
// written target `ETAttribute:<id>` - but for a bag's InventorySize_Flat, which
// names no target (`src=EItem:LinenBag` on the 2026-10-13 captures) - and both
// checks here read only those: a patch that adds a target kind (a currency, a
// skill) would leave its rows in no sum and no bake without a word. So they
// are counted, by the target's kind - what stands before its ':', the whole
// target where there is none, `(no target)` where it is empty - with the affix
// ids that wrote them, and split in two: the rows the game's data authors with
// no target (`authored`, where the caller's `authored(row)` says so -
// authoredNoTarget, below) and the rest (`open`), which the data does not
// explain and which no check reads - the gap. Returns
// { <kind>: { rows, ids, open: { rows, ids }, authored: { rows, ids } } } with
// `ids` { <affix id>: rows }, empty when every row is on an attribute.
export function affixTargets(affixes = [], { authored = () => false } = {}) {
  const kinds = new Map();
  const add = (part, id) => { part.rows++; part.ids.set(id, (part.ids.get(id) ?? 0) + 1); };
  for (const a of affixes ?? []) {
    const target = String(a?.target ?? '');
    if (/^ETAttribute:/.test(target)) continue;
    const kind = target === '' ? '(no target)' : target.includes(':') ? target.slice(0, target.indexOf(':')) : target;
    if (!kinds.has(kind)) kinds.set(kind, { all: { rows: 0, ids: new Map() }, open: { rows: 0, ids: new Map() }, authored: { rows: 0, ids: new Map() } });
    const k = kinds.get(kind);
    const id = String(a?.id ?? '(no id)');
    add(k.all, id);
    add(target === '' && authored(a) ? k.authored : k.open, id);
  }
  // (Built from entries, so a key spelled __proto__ is a key like any other.)
  const plain = (p) => ({ rows: p.rows, ids: Object.fromEntries(p.ids) });
  return Object.fromEntries([...kinds].map(([kind, k]) => [kind, { ...plain(k.all), open: plain(k.open), authored: plain(k.authored) }]));
}

// A ROW THE GAME'S DATA AUTHORS WITH NO TARGET. A bag's InventorySize_Flat is
// logged with an empty target because the data gives it none: its `affix` row
// has no target ('::s_value:: inventory size'), and every item that applies it
// (LinenBag, SmallPouch, MediumPouch, Bag_Z2, Bag_Z4 on build 26954612) lists
// it with an empty one. That row is the data's, not a target kind a patch
// added. Returns a test of one snapshot affix row: true only where the row's
// target is empty, its affix row names no target, and the row of the sheet its
// `src` names (`EItem:<id>` the item sheet, `ESkill:<id>` the skill sheet)
// lists that affix with no target. An affix or a source the data does not
// hold, or one that authors a target, is not explained.
export function authoredNoTarget(cdb) {
  let affixRows;
  try { affixRows = cdb.byId('affix'); } catch { affixRows = new Map(); }
  return (a) => {
    if (String(a?.target ?? '') !== '') return false;
    const row = affixRows.get(String(a?.id ?? ''));
    if (!row || row.target != null) return false;
    const m = /^E([A-Z])(\w*):(.+)$/.exec(String(a?.source ?? ''));
    if (!m) return false;
    let src;
    try { src = cdb.byId(m[1].toLowerCase() + m[2]).get(m[3]); } catch { return false; }
    return (src?.affixes ?? []).some((e) => e?.ref === row.id && !Object.values(e.target ?? {}).some((v) => v != null));
  };
}

// --- each worn piece, against the game's own rows -----------------------------------
// The SHEET check sums every affix row per attribute, so it cannot name the
// piece that is off, and errors on two pieces can cancel. A snapshot says more
// than the sums: each worn piece's level and item level (snap_gear), and which
// piece applied each affix row (`src=EItem:<item>` - a socketed augment's rows
// report its host, so a piece's rows are its own bake and its sockets'). The
// level a piece ARRIVES at is the question a bought one asks, and the logged
// level used to be fed in as an input and never tested: Necklace_Z2_Ap logged
// level 17, item level 170, in all 18 of the 2026-10-13 Rogue's snapshots,
// where the model priced 150 - found by hand.
//
//   cat        the catalog (instanceLevel, effectiveLevel, contribute,
//              applyAffixes, socketsFor, instanceRarity, maxStars, slotById)
//   loadout    the build the snapshot was read into (gear and augments)
//   placed     [{ slot, item }] in the snapshot's own order (toLoadout)
//   gear       the snapshot's gear rows ({ kind, level, ilevel, rarity,
//              flawless, upgrade }), bag included
//   affixes    the snapshot's affix rows
//   aptitude   the class's, and `charLevel` the build's level
//
// For each worn piece: what the snapshot logged, the level the bench gives the
// piece when it is not told one (catalog.instanceLevel - what it prices a
// bought or unpinned piece at), the item level the game RECORDS on the piece,
// and the bake - the piece's flat affix rows summed per attribute against the
// model's own for that piece and its sockets (catalog.contribute and the
// augments' affixes at the slot's factor). Two copies of one item log under
// one source, so their bake is compared as one sum, and said. An agreement is
// null where the snapshot does not say (a crafted piece logs no level).
//
// THE RECORD IS NOT THE BAKE'S ITEM LEVEL. The probe writes snap_gear `ilevel`
// off the piece's record (`inf.iLevel`: the item's data row, copied onto the
// instance by Item.getDef@9035), and Gear.updateInf@10119 ops 2-12 write that
// record from the instance: while its level is above 0, the level into
// `def.level`, then `def.iLevel` = $HItem.getBaseILevel@21155 =
// $HItem.getRequiredLevel@21154 (that level) x 10 + the rarity's
// `props.iLevelBonus` - where the rarity is the instance's, which
// Weapon.updateInf@10191 writes into the record before it recomputes. No
// upgrade star, Flawless or socket is in it (taken on build 26790459). Those
// reach the BAKE: Item.getItemAffixes@9069 bakes at the virtual getILevel,
// which on a piece of gear is Gear.getILevel@10122 = Item.getILevel@9048 (the
// record, + Item_FlawlessILevelBonus when Flawless) + round(upgradeLevel x
// Item_GearUpgradeILevelBonus) + each socketed item's iLevel -
// catalog.effectiveLevel's sum, the model's `bakeILevel` beside the record. So
// the logged item level is held to the record (catalog.effectiveLevel with no
// star, Flawless or socket, at the logged level and rarity), and only a
// rarity's bonus can move it between builds. A logged level of 0 skips the
// write (the row's authored iLevel stands), and the check says nothing there.
//
// Returns { pieces, notFlat: { rows, ids: { <affix id>: rows } } } - `notFlat`
// a piece's rows on an attribute of a kind that is not flat, in no bake.
export function pieceCheck({ cat, loadout, placed = [], gear = [], affixes = [], aptitude, charLevel } = {}) {
  const seen = new Map();
  const rowFor = (kind) => {
    const n = seen.get(kind) ?? 0;
    seen.set(kind, n + 1);
    return gear.filter((g) => g.kind === kind)[n] ?? null;
  };
  const armorReduction = cat.armorReductionFor(aptitude);
  const bakes = new Map();
  const pieces = [];
  for (const p of placed) {
    const g = loadout.gear?.[p.slot];
    const item = cat.itemById.get(p.item);
    if (!g || !item) continue;
    const logged = rowFor(item.id);
    const socketed = cat.socketsFor(item).map((t) => loadout.augments?.[`${p.slot}/${t}`]).filter(Boolean);
    const rarity = cat.instanceRarity(item, g);
    const stars = Math.min(g.stars ?? 0, cat.maxStars(item, rarity));
    const mods = { flat: new Map(), addRatio: new Map(), mulRatio: new Map() };
    cat.contribute(item, p.slot, {
      aptitude, charLevel, armorReduction, stars, rarity, flawless: !!g.flawless, level: g.level ?? null, socketed,
      generic: g.generic ?? null, infusion: g.infusion ?? null, infusionStat: g.infusionStat ?? null, prismatic: !!g.prismatic,
    }, mods);
    const af = cat.slotById.get(p.slot)?.affixFactor ?? 1;
    for (const augId of socketed) {
      const aug = cat.itemById.get(augId);
      if (aug) cat.applyAffixes(aug.affixes, mods, af, af !== 1);
    }
    const bake = bakes.get(item.id) ?? { flat: new Map(), slots: [] };
    for (const [k, v] of mods.flat) bake.flat.set(k, (bake.flat.get(k) ?? 0) + v);
    bake.slots.push(p.slot);
    bakes.set(item.id, bake);
    const level = cat.instanceLevel(item, { charLevel });
    // The record (above): the logged level x 10 + the instance rarity's bonus.
    const recorded = logged?.level > 0
      ? Math.round(10 * cat.effectiveLevel(item, { charLevel, rarity, level: logged.level, stars: 0, flawless: false, socketed: [] })) : null;
    // ...and the item level the bake is made at: stars, Flawless and sockets in.
    const bakeILevel = Math.round(10 * cat.effectiveLevel(item, { charLevel, stars, flawless: !!g.flawless, rarity, level: g.level ?? null, socketed }));
    pieces.push({
      slot: p.slot, item: item.id,
      logged: logged ? {
        level: logged.level || null, ilevel: logged.ilevel ?? null, rarity: logged.rarity ?? null,
        flawless: !!logged.flawless, upgrade: logged.upgrade ?? null,
      } : null,
      model: { level, iLevel: recorded, bakeILevel },
      levelAgrees: logged?.level ? logged.level === level : null,
      iLevelAgrees: logged?.ilevel != null && recorded != null ? logged.ilevel === recorded : null,
    });
  }
  // The affix rows per piece: an item's own flat rows on an attribute. What
  // is flat is the affix sheet's word, read as the bake reads it
  // (ctx.affix.kindOf, which catalog.applyAffixes feeds each row by), not
  // the id's spelling: three rows end in _Flat and feed no attribute
  // (InventorySize_Flat, Craft_FlawlessChance_Flat, OnCraft_FlawlessChance_Flat),
  // and a flat kind renamed or added is counted as the model counts it.
  // A piece's row of any other kind is in no bake here: counted with its
  // affix ids (`notFlat`), never dropped without a word. (A row on a target
  // that is not an attribute is the sheet check's to count: affixTargets.)
  const kindOf = (id) => cat.ctx?.affix?.kindOf?.(id) ?? null;
  const live = new Map();
  const notFlat = { rows: 0, ids: {} };
  const notFlatIds = new Map();
  for (const a of affixes) {
    const src = /^EItem:(.+)$/.exec(String(a.source ?? ''));
    const m = /^ETAttribute:(.+)$/.exec(String(a.target ?? ''));
    if (!src || !m || a.value == null) continue;
    if (kindOf(a.id) !== 'flat') {
      notFlat.rows++;
      notFlatIds.set(String(a.id), (notFlatIds.get(String(a.id)) ?? 0) + 1);
      continue;
    }
    const per = live.get(src[1]) ?? new Map();
    per.set(m[1], (per.get(m[1]) ?? 0) + a.value);
    live.set(src[1], per);
  }
  for (const pc of pieces) {
    const model = bakes.get(pc.item)?.flat ?? new Map();
    const got = live.get(pc.item);
    const attrs = [...new Set([...model.keys(), ...(got?.keys() ?? [])])]
      .filter((k) => (model.get(k) ?? 0) !== 0 || (got?.get(k) ?? 0) !== 0).sort();
    pc.copies = bakes.get(pc.item)?.slots.length ?? 1;
    pc.bake = got ? attrs.map((attr) => ({ attr, live: got.get(attr) ?? 0, model: model.get(attr) ?? 0 })) : null;
    pc.bakeAgrees = got ? pc.bake.every((b) => Math.abs(b.live - b.model) < 0.5) : null;
  }
  notFlat.ids = Object.fromEntries(notFlatIds);
  return { pieces, notFlat };
}

// How close is close enough, per comparison. These are reporting thresholds and
// nothing branches on them - they exist so a 200-row table can be read.
export const BANDS = {
  perHit: { match: 0.03, close: 0.10 },
  share: { match: 0.02, close: 0.05 },
  crit: { match: 0.03, close: 0.08 },
};

function verdict(rel, band) {
  if (rel === null || !Number.isFinite(rel)) return 'UNKNOWN';
  const a = Math.abs(rel);
  if (a <= band.match) return 'MATCH';
  if (a <= band.close) return 'CLOSE';
  return 'MISS';
}

const rel = (model, live) => (live ? (model - live) / live : null);

// Join the model's throughput lines to a capture aggregate.
//
//   modelLines      sim result `.lines` - {id, hits, total:{damage}, interval}
//   captureGroups   aggregate(..., {groupBy:'skill'}).groups
//   only            optional Set of skill ids to consider (a build's own kit)
//   pressed         optional Set of the skill ids pressed in the window: a
//                   model line the capture holds no row of is NOT-PRESSED when
//                   its skill is not in it, PHANTOM when it is
//   carried         optional Set of skill ids the build's own UNRESTRICTED
//                   fight has a line for (the caller's, for a window in which
//                   nothing was pressed): a capture row with no model line is
//                   CARRIED-IN when its skill is in it, MISSING when it is not
//   modelSeconds    how long the model's fight was
//   liveSeconds     how long the capture was in play over these rows
//                   (aggregate().activeMs / 1000). With both, every row that
//                   has both sides carries its RATE - rows per second either
//                   side and the signed difference - and the totals carry
//                   damage per second the same way; without, they are null.
//
// Returns the per-skill rows plus the totals that let a reader see whether the
// gap is spread across everything or concentrated in a few lines.
export function compare({ modelLines = [], captureGroups = [], only = null, pressed = null, carried = null, modelSeconds = null, liveSeconds = null } = {}) {
  const clocked = modelSeconds > 0 && liveSeconds > 0;
  // ONE SKILL ID, TWO HITS. Folding a script-played step into its host (below)
  // is right when the game logs them as one stream and wrong when the rows
  // themselves tell them apart - which they do by AFFINITY. Lethal Poison is
  // the case: the status's tick is Magic, the direct hit its re-application
  // plays is Physical, both are logged under the status's id, and one is a
  // quarter the size of the other; folded, the row's per-hit is the mix of
  // how many of each happened to land. So where the capture holds a skill
  // under two affinities or more, and every model line folding into that
  // skill deals ONE affinity, and they do not all deal the same one, the
  // skill is compared affinity by affinity: a row `<skill> (<Affinity>)` per
  // affinity either side holds. A line that deals two affinities at once
  // (a finisher's Physical and Magic halves, logged as two rows a hit) is
  // one stream and stays folded.
  const liveById = new Map();
  for (const g of captureGroups) if (!only || only.has(g.key)) liveById.set(g.key, g);
  // A PET'S SWINGS ARE COMPARED WHERE THE CAPTURE HOLDS THEM. The fight
  // prices a summon's damage on a line of its summoner (`<cast>#pets`); the
  // game logs each swing under the pet's own skill (`petSkill`), and WHOSE
  // row that is depends on the probe: v10 writes the owner as source
  // (2026-10-13: 56 rows of Summon_Imp_Auto with the Mage as source), older
  // probes wrote the summon, and an aggregate filtered to the player then
  // holds none. So a pet line is folded onto its pet's skill when the
  // capture has rows under that id, and is left out of the join when it has
  // none - where it is neither MISSING nor a claim the rows could refute.
  const petHost = (l) => (l.petSkill && liveById.has(l.petSkill) ? l.petSkill : null);
  // ...and a line whose damage another row deals (`dealtBy`: a throw of
  // Void Fangs is a press of its Shoot, and the fang it throws is Void
  // Fangs' own projectile, which the log names) goes to that row.
  const hostOf = (l) => (l.petSource ? petHost(l) : l.dealtBy ? l.dealtBy
    : l.id.includes('#') ? l.id.slice(0, l.id.indexOf('#')) : l.id);
  const affinitiesBySkill = new Map();
  for (const l of modelLines) {
    if (!l?.id || !((l.total?.damage ?? 0) > 0)) continue;
    const id = hostOf(l);
    if (id == null) continue;
    if (!affinitiesBySkill.has(id)) affinitiesBySkill.set(id, []);
    affinitiesBySkill.get(id).push(l.affinity ?? null);
  }
  const apart = new Set();
  for (const [id, affs] of affinitiesBySkill) {
    if (!(liveById.get(id)?.byAffinity?.length > 1)) continue;
    if (affs.some((a) => !a || a.includes('|')) || new Set(affs).size < 2) continue;
    apart.add(id);
  }
  // The skill a row is about, when the row is one affinity of it.
  const skillOf = new Map();
  const rowKey = (id, affinity) => {
    if (!apart.has(id)) return id;
    const k = `${id} (${affinity})`;
    skillOf.set(k, { skill: id, affinity });
    return k;
  };

  const model = new Map();
  for (const l of modelLines) {
    if (!l?.id) continue;
    const hits = l.hits ?? 0;
    const damage = l.total?.damage ?? 0;
    // A line the fight never played is not a claim about anything - and
    // neither is a line that deals no damage. A heal or a shield cast has
    // hits, but the capture's damage stream never sees it, so keeping it made
    // every Priest prayer a PHANTOM: damage the model "claimed" and the game
    // "never recorded", when nothing damage-shaped was ever claimed at all.
    if (damage <= 0) continue;
    // A script rider carries the id `<host>#<step>`, because the model prices
    // the step separately from the cast that played it. The game does not: the
    // probe logs `dmg.baseSkill`, so every step a skill plays lands under that
    // skill's name. Folding is therefore not a convenience - reporting the
    // rider on its own line would show it as damage the game never recorded
    // AND leave the host looking short by the same amount, which is two wrong
    // answers from one naming difference.
    // A pet line goes to its pet's own skill, or nowhere (`petHost`).
    const host = hostOf(l);
    if (host == null) continue;
    const id = rowKey(host, l.affinity);
    const prev = model.get(id);
    // The crit decomposition of the line, when the fight kept one (sim.mjs
    // `splitAdd`): what its ordinary hits dealt and how many there were, and
    // the same for its critical ones, with each half's per-hit extremes over
    // the fight. A row folded from several lines has one only when every
    // line it was folded from does - half a decomposition is not a smaller
    // truth, it is a wrong mean - and its extremes are the widest of theirs
    // (sim.mjs foldSplit: dropped where a side that booked hits kept none).
    const split = l.split ? { ...l.split } : null;
    // The same id can also appear as both an active and a triggered line; the
    // capture cannot tell those apart either, so neither may we.
    if (prev) {
      prev.hits += hits;
      prev.damage += damage;
      if (prev.split && split) foldSplit(prev.split, split);
      else prev.split = null;
      if (l.id !== host) prev.parts.push(l.petSource ? l.id : l.id.slice(l.id.indexOf('#') + 1));
    } else {
      model.set(id, {
        id,
        name: l.name ?? id,
        hits,
        damage,
        split,
        interval: l.interval ?? null,
        // A GLOBAL pool dot's per-tick is share x rotation-dps x interval - a
        // rate, not a per-event constant - so its per-hit verdict would just
        // re-measure the rotation-rate difference per-hit exists to ignore.
        globalPool: l.pool ? l.pool.own === false : false,
        parts: l.id !== host ? [l.petSource ? l.id : l.id.slice(l.id.indexOf('#') + 1)] : [],
      });
    }
  }

  const live = new Map();
  for (const g of captureGroups) {
    if (only && !only.has(g.key)) continue;
    if (apart.has(g.key)) {
      for (const sub of g.byAffinity) live.set(rowKey(g.key, sub.key), { ...sub, key: rowKey(g.key, sub.key) });
    } else live.set(g.key, g);
  }

  // What was carried into the window (see the top): a capture row the model's
  // fight has no line for, of a skill the build's unrestricted fight does
  // have. Its damage is not this fight's to explain, so the live total every
  // share and the coverage are measured against leaves it out.
  const isCarried = (id) => carried instanceof Set && !model.has(id) && carried.has(skillOf.get(id)?.skill ?? id);
  // HITS THE METER COULD NOT NAME (`UNNAMED_SKILL`): the game dealt them and
  // the model's lines hold them, spread over the skills the meter could not
  // tell apart - so they are no hole in the model, and coverage is measured
  // without them. The shares and the rate keep them: the model's lines
  // price those hits too.
  const isUnnamed = (id) => id === UNNAMED_SKILL && !model.has(id);
  const modelTotal = [...model.values()].reduce((s, m) => s + m.damage, 0);
  const recorded = [...live.values()].reduce((s, g) => s + g.total, 0);
  const carriedDamage = [...live].reduce((s, [id, g]) => s + (isCarried(id) ? g.total : 0), 0);
  const unnamedDamage = [...live].reduce((s, [id, g]) => s + (isUnnamed(id) ? g.total : 0), 0);
  const liveTotal = recorded - carriedDamage;

  const rows = [];
  for (const id of new Set([...model.keys(), ...live.keys()])) {
    const m = model.get(id);
    const c = live.get(id);

    if (!c) {
      // Two different absences. If the player never PRESSED the skill in this
      // window, the model simply played a rotation the human did not - that is
      // a divergence to know about, not an invented damage source. PHANTOM is
      // reserved for the damning case: pressed, and no damage ever recorded.
      const neverPressed = pressed instanceof Set && !pressed.has(skillOf.get(id)?.skill ?? id);
      const status = neverPressed ? 'NOT-PRESSED' : 'PHANTOM';
      rows.push({
        id, name: m.name, status, ...(skillOf.get(id) ?? {}),
        modelHits: m.hits, modelDamage: m.damage,
        modelShare: modelTotal ? m.damage / modelTotal : 0,
        liveHits: 0, liveDamage: 0, liveShare: 0,
        perHitDelta: null, shareDelta: null, critDelta: null, verdict: status,
      });
      continue;
    }
    if (!m) {
      const status = isUnnamed(id) ? 'UNNAMED' : isCarried(id) ? 'CARRIED-IN' : 'MISSING';
      rows.push({
        id, name: id, status, ...(skillOf.get(id) ?? {}),
        modelHits: 0, modelDamage: 0, modelShare: 0,
        liveHits: c.hits, liveDamage: c.total,
        // (A carried-in row is outside the total the shares are of.)
        liveShare: status !== 'CARRIED-IN' && liveTotal ? c.total / liveTotal : 0,
        liveMean: c.mean, liveCrit: c.critRate,
        liveNonCrit: c.nonCrit?.mean ?? null, liveNonCritHits: c.nonCrit?.hits ?? 0,
        liveNonCritMin: c.nonCrit?.min ?? null, liveNonCritMax: c.nonCrit?.max ?? null,
        liveCritMean: c.crit?.mean ?? null, liveCritHits: c.crit?.hits ?? 0,
        liveCritMin: c.crit?.min ?? null, liveCritMax: c.crit?.max ?? null,
        perHitDelta: null, shareDelta: null, critDelta: null, verdict: status,
      });
      continue;
    }

    const modelMean = m.hits ? m.damage / m.hits : null;
    const modelShare = modelTotal ? m.damage / modelTotal : 0;
    const liveShare = liveTotal ? c.total / liveTotal : 0;
    // A whole-number stream is the ceiling of the model's float - see
    // INTEGER_STREAM. `perHitRaw` keeps the unlifted comparison.
    const lift = c.integrality === 1 ? INTEGER_STREAM.lift : 0;
    const lifted = (x) => (x === null ? null : x + lift);
    const perHitDelta = rel(lifted(modelMean), c.mean);
    const perHitRaw = rel(modelMean, c.mean);
    // The two halves of the die, each against its own. A half is compared
    // only where both sides have it: the model kept a decomposition for the
    // row, and the window holds at least one hit of that kind.
    const sp = m.split;
    const modelNonCrit = sp && sp.ncHits > 1e-9 ? sp.ncDamage / sp.ncHits : null;
    const modelCrit = sp && sp.cHits > 1e-9 ? sp.cDamage / sp.cHits : null;
    const modelCritRate = sp && sp.ncHits + sp.cHits > 1e-9 ? sp.cHits / (sp.ncHits + sp.cHits) : null;
    // ...and what each half's hit ranged over in the model's fight (sim.mjs
    // splitTally), with the crit chance's: one value where every booking of
    // it stood in one state, a range where the fight mixed states. Null where
    // the fight kept none.
    const range = (half, hits) => (sp && hits > 1e-9 && sp[`${half}Lo`] != null ? [sp[`${half}Lo`], sp[`${half}Hi`]] : [null, null]);
    const [modelNonCritMin, modelNonCritMax] = range('nc', sp?.ncHits);
    const [modelCritMin, modelCritMax] = range('c', sp?.cHits);
    const [modelCritChanceMin, modelCritChanceMax] = range('p', (sp?.ncHits ?? 0) + (sp?.cHits ?? 0));
    const liveNonCrit = c.nonCrit?.mean ?? null;
    const liveCritMean = c.crit?.mean ?? null;
    // Share is already a fraction, so its delta is a difference in percentage
    // points rather than a ratio - a skill at 2% claimed as 4% is 2pp out, and
    // calling that "+100%" would rank it above things that matter more.
    const shareDelta = modelShare - liveShare;

    const bothRow = {
      id, name: m.name, status: 'BOTH',
      // One affinity of a skill the capture logs under several (see the top).
      ...(skillOf.get(id) ?? {}),
      modelHits: m.hits, modelDamage: m.damage, modelMean, modelShare,
      // Which script-played steps were folded into this row, so a reader can
      // see that the model's hit count is a cast plus its riders.
      parts: m.parts,
      liveHits: c.hits, liveDamage: c.total, liveMean: c.mean, liveShare,
      liveCrit: c.critRate, liveP05: c.p05, liveP95: c.p95,
      // The spread of the window's hits (sample standard deviation, null
      // under two hits), whole and per half: what a confidence interval on
      // the mean is made of (judgeLines).
      liveSd: c.sd ?? null, liveNonCritSd: c.nonCrit?.sd ?? null, liveCritSd: c.crit?.sd ?? null,
      // The split: ordinary hits and critical ones apart, on both sides.
      modelNonCrit, modelCrit, modelCritRate,
      modelNonCritMin, modelNonCritMax, modelCritMin, modelCritMax, modelCritChanceMin, modelCritChanceMax,
      liveNonCrit, liveNonCritHits: c.nonCrit?.hits ?? 0, liveNonCritMin: c.nonCrit?.min ?? null, liveNonCritMax: c.nonCrit?.max ?? null,
      liveCritMean, liveCritHits: c.crit?.hits ?? 0, liveCritMin: c.crit?.min ?? null, liveCritMax: c.crit?.max ?? null,
      nonCritDelta: modelNonCrit !== null && liveNonCrit !== null ? rel(lifted(modelNonCrit), liveNonCrit) : null,
      critHitDelta: modelCrit !== null && liveCritMean !== null ? rel(lifted(modelCrit), liveCritMean) : null,
      // What the log's whole numbers were allowed for (0 on a fractional
      // stream), and the comparison without it.
      logLift: lift, perHitRaw,
      liveIntegrality: c.integrality,
      // RATE: rows per second, each side on its own clock, and model minus
      // capture - positive is the model landing the line more often. Both
      // are counted in ROWS (a finisher of two damage instances is two).
      modelRate: clocked ? m.hits / modelSeconds : null,
      liveRate: clocked ? c.hits / liveSeconds : null,
      rateDelta: clocked ? rel(m.hits / modelSeconds, c.hits / liveSeconds) : null,
      // The same comparison as seconds per row, under the names it has
      // always had. (`cadenceDelta` is therefore NEGATIVE where the model
      // lands more.)
      modelInterval: clocked && m.hits ? modelSeconds / m.hits : null,
      liveGapS: clocked && c.hits ? liveSeconds / c.hits : null,
      perHitDelta,
      shareDelta,
      cadenceDelta: clocked && m.hits && c.hits ? rel(modelSeconds / m.hits, liveSeconds / c.hits) : null,
      // A globally-fed pool is judged on SHARE: its tick magnitude is a rate
      // (Hemorrhage read "+34.7% per hit" while its own pricing reproduced
      // the live lattice to the integer - the delta was the model rotation's
      // dps and a second concurrent target, both invisible to a per-tick
      // comparison). The per-hit delta stays on the row, informationally;
      // the ledger prints `pool` in its PER-HIT column and counts the row
      // apart (`totals.pools`), because a figure under that header was read
      // as the formula's: on the 2026-10-13 Rogue's whole span the pool Chaos
      // Scorch feeds (Daggers_Demondash_Passive_Status) stood at +52.7%
      // beside a share 1.6 points out.
      globalPool: m.globalPool || undefined,
      verdict: m.globalPool
        ? (Math.abs(shareDelta) <= BANDS.share.match ? 'MATCH'
          : Math.abs(shareDelta) <= BANDS.share.close ? 'CLOSE' : 'MISS')
        : verdict(perHitDelta, BANDS.perHit),
      shareVerdict: Math.abs(shareDelta) <= BANDS.share.match ? 'MATCH'
        : Math.abs(shareDelta) <= BANDS.share.close ? 'CLOSE' : 'MISS',
    };
    // Each half's logged values, [value, hits] (the capture's aggregate), for
    // the judge to name one logged outside the model's range - carried on the
    // row, not written with it (not enumerable).
    Object.defineProperty(bothRow, 'liveNonCritValues', { value: c.nonCrit?.values ?? null, enumerable: false });
    Object.defineProperty(bothRow, 'liveCritValues', { value: c.crit?.values ?? null, enumerable: false });
    rows.push(bothRow);
  }

  // Worst first, but coverage holes above tuning errors: an unmodelled skill is
  // a bigger problem than a mispriced one, however small its share. A skill the
  // player simply did not press sorts below everything - it is a note about the
  // rotation, not about the model - and so does one carried into the window,
  // which is a note about where the window was cut.
  const rank = (r) => (r.status === 'MISSING' ? 3 : r.status === 'PHANTOM' ? 2
    : r.status === 'NOT-PRESSED' ? 0 : r.status === 'CARRIED-IN' || r.status === 'UNNAMED' ? 0.5 : 1);
  rows.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(b) - rank(a);
    return (b.liveDamage || b.modelDamage) - (a.liveDamage || a.modelDamage);
  });

  const missing = rows.filter((r) => r.status === 'MISSING');
  const phantom = rows.filter((r) => r.status === 'PHANTOM');
  const notPressed = rows.filter((r) => r.status === 'NOT-PRESSED');
  const carriedIn = rows.filter((r) => r.status === 'CARRIED-IN');
  const both = rows.filter((r) => r.status === 'BOTH');

  return {
    rows,
    totals: {
      modelDamage: modelTotal,
      // Everything the window recorded, carried-in rows included; the shares
      // and the coverage below are of this less `carriedInDamage`.
      liveDamage: recorded,
      // THE RATE, like for like: what the joined lines deal per second of the
      // model's fight, what the capture's rows dealt per second in play, and
      // the first over the second. PER-HIT cannot say this - it is the count
      // of hits as much as their size. Null without both clocks.
      rate: clocked ? {
        modelSeconds, liveSeconds,
        modelDps: modelTotal / modelSeconds,
        liveDps: recorded / liveSeconds,
        delta: rel(modelTotal / modelSeconds, recorded / liveSeconds),
        // ...and how much of that difference the hits' SIZE accounts for:
        // the capture's own hit counts priced at the model's mean hit, over
        // the lines both sides hold. What is left is how often they land.
        // (At the model's own figure: the half point a whole-number log is
        // allowed in PER-HIT is in neither total above.)
        perHitPart: (() => {
          const live = both.reduce((n, r) => n + r.liveDamage, 0);
          const repriced = both.reduce((n, r) => n + r.liveHits * (r.modelMean ?? 0), 0);
          return live > 0 ? repriced / live - 1 : null;
        })(),
      } : null,
      modelSkills: model.size,
      liveSkills: live.size,
      matched: both.length,
      missing: missing.length,
      phantom: phantom.length,
      notPressed: notPressed.length,
      carriedIn: carriedIn.length,
      carriedInDamage: carriedDamage,
      // ...and what the meter could not name (`isUnnamed`).
      unnamedDamage,
      // The share of what the game actually did that the model has any line
      // for. This is the number that belongs next to a dps figure: a model
      // explaining 78% of observed damage should never print three digits of
      // precision on the other 22%.
      coverage: liveTotal - unnamedDamage > 0
        ? both.reduce((s, r) => s + r.liveDamage, 0) / (liveTotal - unnamedDamage)
        : null,
      missingDamage: missing.reduce((s, r) => s + r.liveDamage, 0),
      // The PER-HIT count: the lines that have a per-hit claim. A globally
      // fed pool has none (its verdict above is its SHARE's) and is counted
      // under `pools`, so the two are never added into one figure with one
      // name.
      verdicts: {
        match: both.filter((r) => !r.globalPool && r.verdict === 'MATCH').length,
        close: both.filter((r) => !r.globalPool && r.verdict === 'CLOSE').length,
        miss: both.filter((r) => !r.globalPool && r.verdict === 'MISS').length,
      },
      pools: {
        match: both.filter((r) => r.globalPool && r.verdict === 'MATCH').length,
        close: both.filter((r) => r.globalPool && r.verdict === 'CLOSE').length,
        miss: both.filter((r) => r.globalPool && r.verdict === 'MISS').length,
      },
    },
  };
}

// --- which side of the target a window's swings landed on ---------------------
// A swing's number is its front price times the roll (WeaponAttack_RandomRange:
// x in [1 - roll, 1 + roll], uniform) times (1 + `behind`) from behind - the
// weapons' upgrade perks summed - and the log writes the CEILING of that
// (INTEGER_STREAM). The two bands overlap only between 1.08 and 1.10 of the
// front price at the daggers' 0.2 and 0.1, so a window's own ordinary swings,
// each divided by what stood on it (`factorOf`: the target's armour and
// taken-riders, the hero's penetration, as the model reads those statuses),
// say how many landed from behind. Read here as a mixture of the two bands
// over one unknown front price `F0`: the price and the share that make the
// rows most likely (a grid over F0, the share by EM at each). A number no
// band can hold - a hit the reader misnamed - weighs as a floor, not as a
// side. Returns { share, n, f0 } or null below `min` swings.
// MEASURED 2026-11-28 (Emsey): on Crabgantua 3 735 ordinary swings, 63% from
// behind; on the dummy 25, 88%.
export function sideShare(hits = [], { factorOf = () => 1, roll = 0.1, behind = 0.2, min = 20, near = null, slack = 0.06 } = {}) {
  const xs = [];
  for (const h of hits) {
    const g = factorOf(h);
    if (!(g > 0) || !(h.amount > 0)) continue;
    xs.push({ x: (h.amount - 0.5) / g, blur: 0.5 / g });
  }
  if (xs.length < min) return null;
  const lo = 1 - roll, hi = 1 + roll, k = 1 + behind;
  // A uniform band widened by the ceiling's half point either side.
  const dens = (x, a, b, w) => (x >= a - w && x <= b + w ? 1 / (b - a + 2 * w) : 0);
  const sorted = xs.map((e) => e.x).sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
  // A window whose swings sit in ONE band reads as all front at one price or
  // all behind at that price over (1 + behind), and the rows alone cannot say
  // which: `near`, the model's own front price of a bare swing, holds the fit
  // to within `slack` of it - less than half the gap between the two.
  const fMin = near > 0 ? near * (1 - slack) : q(0.02) / (hi * k);
  const fMax = near > 0 ? near * (1 + slack) : q(0.98) / lo;
  let best = null;
  for (let s = 0; s <= 400 && fMax > fMin; s++) {
    const f0 = fMin * Math.pow(fMax / fMin, s / 400);
    const floor = 1e-3 / f0;
    let share = 0.5;
    let ll = -Infinity;
    for (let it = 0; it < 30; it++) {
      let post = 0, held = 0;
      ll = 0;
      for (const e of xs) {
        const df = (1 - share) * dens(e.x, lo * f0, hi * f0, e.blur);
        const db = share * dens(e.x, k * lo * f0, k * hi * f0, e.blur);
        const tot = df + db;
        ll += Math.log(tot + floor);
        if (tot > 0) { post += db / tot; held++; }
      }
      const next = held ? post / held : share;
      if (Math.abs(next - share) < 1e-6) { share = next; break; }
      share = next;
    }
    if (!best || ll > best.ll) best = { ll, f0, share };
  }
  return best ? { share: best.share, n: xs.length, f0: best.f0 } : null;
}

// What stood on a swing, as a factor on its front price, from the statuses
// the model reads (`rot`, a resolved rotation): on the target, an Armor
// addRatio and a taken-rider (`scriptTaken`: Death Mark); on the hero, flat
// ArmorPenetration (Gash's bonus at its cap). The armour law is the model's
// (model.mjs damageReduction, at the striker's level). A status the model does not read moves nothing here.
export function swingFactors(rot, { armor = 0, pen = 0, attackerLevel, formula, kindOf } = {}) {
  const reduction = (resist, penetrationPct) => damageReduction({ resist, penetrationPct, attackerLevel, formula });
  const onTarget = new Map(), onSelf = new Map();
  const note = (m, x) => {
    if (!x?.status || m.has(x.status)) return;
    let armorAdd = 0, penAdd = 0;
    for (const a of x.affixes ?? []) {
      const kind = kindOf(a.ref);
      if (a.target?.attribute === 'Armor' && kind === 'addRatio') armorAdd += a.val ?? 0;
      if (a.target?.attribute === 'ArmorPenetration' && kind === 'flat') penAdd += a.val ?? 0;
    }
    if (armorAdd || penAdd || x.scriptTaken) m.set(x.status, { armorAdd, penAdd, taken: x.scriptTaken ?? 0 });
  };
  for (const a of [...(rot.active ?? []), ...(rot.filler ?? []), ...(rot.triggered ?? [])]) {
    for (const x of a.applies?.target ?? []) note(onTarget, x);
    for (const x of a.applies?.self ?? []) note(onSelf, x);
  }
  for (const d of rot.dots ?? []) { note(onTarget, d.debuff); note(onSelf, d.atCap); }
  const factorOf = (h) => {
    let armorAdd = 0, penAdd = 0, taken = 0;
    for (const [id, n] of h.target ?? []) {
      const e = onTarget.get(id);
      if (e) { armorAdd += e.armorAdd * (n || 1); taken += e.taken * (n || 1); }
    }
    for (const [id, n] of h.self ?? []) { const e = onSelf.get(id); if (e) penAdd += e.penAdd * (n || 1); }
    return (1 + taken) * (1 - reduction(Math.max(0, armor * (1 + armorAdd)), pen + penAdd));
  };
  return { factorOf, onTarget, onSelf };
}

// A MISSING ROW THE MODEL LEAVES OUT ON PURPOSE. The plan names every step it
// refuses and why (`unmodelled`, `<row>#<step>` or the row: Toxic Miasmas'
// Area is played from onKill, a death the one-target fight never produces).
// A MISSING row of such a row keeps its status - damage with no line - and
// carries the reason (`said`), which the ledger prints beside its share.
// Returns the rows it said.
// (A row the fight DOES price where its own fight plays it - a dot of the
// rotation's, `priced` - is not one it leaves out, whatever else is said of
// it: Chaotic Flames is priced on the third Infernal Plunge inside five
// seconds, and a fight that never pressed three is a rotation, not a gap.)
export function sayMissing(rows = [], unmodelled = [], priced = new Set()) {
  const said = new Map();
  for (const u of unmodelled ?? []) {
    const id = String(u.id ?? '').split('#')[0];
    if (id && u.why && !said.has(id) && !priced.has(id)) said.set(id, u.why);
  }
  const out = [];
  for (const r of rows) {
    if (r.status !== 'MISSING' || !said.has(r.skill ?? r.id)) continue;
    r.said = said.get(r.skill ?? r.id);
    out.push(r);
  }
  return out;
}

// WHAT A SPENDER FOUND IN ITS POOL, where the log writes no count: a status
// it lays at `chance` a point spent comes up on min(1, chance x points) of
// its presses, so the mean points are at least `plays / presses / chance` -
// and that is all a rate of 1 can say. { plays, presses, rate, atLeast } or
// null with no press.
export function pointsSpent({ plays = 0, presses = 0, chance } = {}) {
  if (!(presses > 0) || !(chance > 0)) return null;
  const rate = Math.min(1, plays / presses);
  return { plays, presses, rate, atLeast: rate / chance };
}

// HOW LONG ONE FIGHT OF A WINDOW OF MANY INSTANCES IS, from the time in play
// on each (capture.mjs aggregate, `instancePlay`): `mean`, `median`, or
// `weighted` - the mean span of the instance a moment of the window's play is
// spent on (sum of the squares over the sum), which leans to the long fights
// the window's hits mostly come from.
// THE DEFAULT IS THE MEDIAN, by measured error. Over the owner's twelve
// many-instance windows of build 26954612 (Emsey's Crabgantua, its Crab
// Summons and the Crabs of the Lost City on snapshots #6 and #7; Emsei's
// Crabgantua, Crabs of the Lost City, Feeder Bees and three Champions),
// on the 131 lines whose model price moves with the span and whose per-hit
// the ledger judges (a pool's is judged by share), the per-hit error weighed
// by the window's hits is 5.9% at the median, 7.1% at the mean and 8.4% at
// the play-weighted mean (root mean square 8.2%, 9.8%, 12.0%); the median is
// the least on each character (Emsey 5.8, 7.1, 8.4; Emsei 7.1, 7.3, 7.3).
// Measured with the free fight's Finisher held for the window's points
// (bench verify, `heldPolicy`); without the hold it was 6.6, 7.5 and 8.6.
export const INSTANCE_SPAN = {
  stats: ['mean', 'median', 'weighted'],
  label: { mean: 'mean', median: 'median', weighted: 'play-weighted mean' },
  stat: 'median',
  why: "the least per-hit error of mean, median and play-weighted mean over the owner's 12 such windows of build 26954612 (5.9% against 7.1% and 8.4% a hit)",
};
export function instanceSpan(spans = [], stat = INSTANCE_SPAN.stat) {
  const xs = spans.filter((x) => x > 0).sort((a, b) => a - b);
  if (!xs.length) return { seconds: 0, stat };
  const sum = xs.reduce((a, b) => a + b, 0);
  const seconds = stat === 'median'
    ? (xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2)
    : stat === 'weighted' ? xs.reduce((a, b) => a + b * b, 0) / sum
      : sum / xs.length;
  return { seconds, stat };
}

// A FREE FIGHT'S SPENDER HELD for `n` points of its pool: the press is not
// offered to the policy until the pool holds n. bench verify plays it where
// the window's own spend was read off a per-point status (`pointsSpent`) and
// pressing whenever ready spends fewer: the model's best play is not the
// window's. A press set stays one (sim.mjs `spendChoice`).
export function heldPolicy(inner, { spender, atb, n }) {
  return Object.assign((ctx) => inner({
    ...ctx,
    ready: ctx.ready.filter((i) => ctx.actives[i].prof.id !== spender || (ctx.pools?.get(atb)?.value ?? 0) >= n - 1e-9),
  }), inner.pressSet ? { pressSet: true, allowed: inner.allowed } : {});
}

// ...and which hold: of the counts tried (`tried`, [{ n, spent }]), the one
// whose spend comes nearest the window's (`want`), where it comes nearer
// than none (`unheld`, the spend pressing whenever ready); n 0 is none.
export function nearestHold(tried = [], { unheld, want }) {
  let best = { n: 0, spent: unheld, off: Math.abs(unheld - want) };
  for (const t of tried) {
    if (t.spent != null && Math.abs(t.spent - want) < best.off - 1e-9) best = { n: t.n, spent: t.spent, off: Math.abs(t.spent - want) };
  }
  return best;
}

// A WINDOW OF MANY INSTANCES, ITS STRETCHES OF PLAY. capture.mjs aggregate's
// `fought` holds every followed instance's stretches of play ([from, to] in
// ms, a break of more than `breakMs` ending one) and the presses filed to it.
// A stretch opens at its first row or the first press filed to it,
// whichever is earlier, and lasts to its last row (`windowFight` plays them
// all as one fight). A press goes
// to the stretch of its own instance it falls in, from a break before that
// stretch's first row to its last; one that falls in none of them - filed
// to an instance after its last row, as an unnamed press on the way to the
// next one is - opens the next stretch of any instance that starts within a
// break; else it is `dropped`. Returns the stretches in time order, each
// with its presses in seconds from its opening, and the count dropped.
// A PRESS MADE BEFORE ANY INSTANCE WAS FOUGHT (capture.mjs `unfiled`: one
// that names no unit and whose own hit filed it nowhere, made before the
// window's first row on an instance) goes to the stretch it falls in, or
// opens the next one that starts within a break, as a press filed after its
// instance's last row does; else it is left out (`before`). The bound is
// the break that ends a stretch of play: a press within one of a stretch's
// first row is of that play, the rule a press filed to an instance is held
// to. Left out, Emsey's public Crabgantua window of 2026-11-29 (v16 boot 1)
// lost the opener she made 1.7, 1.3 and 0.8 s before the first crab's first
// row - a Void Fangs, Death Mark and Urge to Kill, all three pressed at a
// unit not yet named (`T:Crabgantua#-1`) - and the replay refused the
// throws and Infernal Plunges the Void Fangs made ready, and the Finishers
// Urge to Kill's window made ready: 10 presses refused in its first 11 s,
// where carried in it refuses none.
export function instanceFights(fought = [], { breakMs = 30_000, unfiled = [] } = {}) {
  const parts = [];
  for (const f of fought) for (const [from, to] of f.spans ?? []) parts.push({ instance: f.instance, from, to, raw: [] });
  parts.sort((a, b) => a.from - b.from || (a.instance < b.instance ? -1 : 1));
  let dropped = 0;
  for (const f of fought) {
    const own = parts.filter((x) => x.instance === f.instance);
    for (const p of f.presses ?? []) {
      const home = own.find((x) => p.ts >= x.from - breakMs && p.ts <= x.to)
        ?? parts.find((x) => x.from >= p.ts && x.from - p.ts <= breakMs);
      if (home) home.raw.push(p); else dropped++;
    }
  }
  // (`before`: the ones more than a break before any stretch - play of
  // another kind before the window's fight, filed to none of its instances,
  // so not among the ones `dropped`.)
  let carried = 0, before = 0;
  for (const p of unfiled) {
    const home = parts.find((x) => p.ts >= x.from && p.ts <= x.to) ?? parts.find((x) => x.from >= p.ts && x.from - p.ts <= breakMs);
    if (home) { home.raw.push(p); carried++; } else before++;
  }
  return {
    dropped, carried, before,
    fights: parts.map((x) => {
      const start = Math.min(x.from, ...x.raw.map((p) => p.ts));
      return {
        instance: x.instance, from: start, to: x.to,
        seconds: Math.max(0.5, (x.to - start) / 1000),
        presses: x.raw.map((p) => ({ t: (p.ts - start) / 1000, id: p.id, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}),
          ...(p.endTs != null ? { endAt: (p.endTs - start) / 1000 } : {}) })).sort((a, b) => a.t - b.t),
      };
    }),
  };
}

// ...AND THE WHOLE WINDOW AS ONE FIGHT WHOSE FOE CHANGES (sim.mjs
// FIGHT_STORES, `foeSwaps`): the hero walks from one instance to the next
// with her resources, the chain's place, the Combo Points and her own
// statuses, and the target's side starts over on an instance she has not
// fought and is handed back on one she returns to. Every stretch's presses
// at their own instant, from the window's first stretch to its last; the
// chain swung where an instance's own link hits were (`swingHits`, inside
// one of its stretches, `slackMs` either side). The foe is the instance of
// the latest press filed to it or link that struck it; when that one's
// fight is over (its last row) the foe turns to another whose fight runs
// on, or else to the next one struck; and an instance left while its fight
// runs on is visited again at its last row, so the statuses on it tick to
// the end of its fight.
// AN INSTANCE THE FIGHT HAS NOT FOUGHT FINDS THE HERO'S COOLDOWNS READY
// (`ready`), as a fight of its own did. MEASURED on the owner's twelve boss
// windows of build 26954612: carried, they refused the presses the game
// made - on Emsey's Crabgantua #7 the model refused 709 of 3 987 presses
// as not ready against 426 fought instance by instance (Death Mark 4 to 34,
// Urge to Kill 2 to 32, Finisher 71 to 138) - while the window's rows have
// Death Mark pressed 85 times and Marked put up 85 times, 23 of its gaps
// under 30 s against its 90 s cooldown (a kill while Marked hands it back:
// Rogue_AssassinMark_Status onReceiveKill, with mastery M1, a death this
// fight does not play), and Urge to Kill 83 times for 80 of its statuses,
// 20 gaps under 30 s against 120 s (what hands that one back is not read).
// Marked stood at 37.1% of the priced hits where the rows have it at 59.5%
// (59.8% instance by instance), every line of the window some 3 points
// lower a hit, and the per-hit error over the twelve was 5.05%; with the
// cooldowns ready it is 3.58% (see BOSS_FIGHT).
// WHAT THE HERO MADE AT THE WINDOW'S OTHER UNITS is hers and none of the
// target's (sim.mjs `awayBag`): a press capture.mjs files as made `away`
// (named at another kind of unit, none of its own hit rows on the target)
// turns no foe and is played for her side alone, and so is each link she
// swung at another unit inside a stretch (`awaySwings`, [ts, link]) but for
// one within `sameMs` of a link that struck an instance (one swing that
// struck both). MEASURED on the owner's twelve boss windows of build
// 26954612, with Toxic Miasmas' Area laid from the rows (bench `rowSteps`):
// the per-hit error weighed by hits from 3.32% to 3.05% (Emsey 3.06% to
// 2.88%, Emsei 6.81% to 5.35%) and the line rate error weighed by damage
// from 32.4% to 13.7%; Emsey's Crab Summons (#6) from 85.5% to 24.7% on
// rate. Without the Area it was 3.71%: the presses at the adds had stood in
// for the Lethal Poison it lays on the boss.
// Returns { from, seconds, presses: [{ t, id, away? }], swings: [t], away: [t], swaps: [{ at,
// key, ready? }] } in seconds from the window's first stretch (`from`, in
// the log's ms), or null.
export function windowFight(fights = [], { swingHits = {}, awaySwings = [], slackMs = 1000, sameMs = 50 } = {}) {
  if (!fights.length) return null;
  const t0 = Math.min(...fights.map((x) => x.from));
  const t1 = Math.max(...fights.map((x) => x.to));
  const sec = (ms) => (ms - t0) / 1000;
  const presses = [];
  for (const x of fights) for (const p of x.presses) presses.push({ t: sec(x.from) + p.t, id: p.id, inst: x.instance, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}),
    ...(p.endAt != null ? { endAt: sec(x.from) + p.endAt } : {}) });
  presses.sort((a, b) => a.t - b.t);
  const swingSet = new Map();
  for (const x of fights) {
    for (const ts of swingHits[x.instance] ?? []) {
      if (ts >= x.from - slackMs && ts <= x.to + slackMs) swingSet.set(`${x.instance}|${ts}`, { t: sec(ts), inst: x.instance });
    }
  }
  const swings = [...swingSet.values()].sort((a, b) => a.t - b.t);
  // ...and the links the hero swung at the window's other units inside one
  // of its stretches (`awaySwings`, [ts, link]), but for one that also
  // struck an instance of it within `sameMs` (one swing, a cleave).
  const ownMs = Object.values(swingHits).flat().sort((a, b) => a - b);
  const near = (ts) => {
    let lo = 0, hi = ownMs.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ownMs[m] < ts - sameMs) lo = m + 1; else hi = m; }
    return lo < ownMs.length && ownMs[lo] <= ts + sameMs;
  };
  const awayAt = new Map();
  for (const [ts, , unit] of awaySwings) if (fights.some((x) => ts >= x.from && ts <= x.to) && !near(ts) && !awayAt.has(ts)) awayAt.set(ts, unit ?? null);
  const away = [...awayAt.keys()].sort((a, b) => a - b).map(sec);
  // (...and the unit each was swung at, where the read names one.)
  const awayUnits = [...awayAt].sort((a, b) => a[0] - b[0]).map(([, u]) => u);
  const marks = [
    ...[...presses.filter((p) => !p.away), ...swings].map((e) => ({ t: e.t, inst: e.inst, ev: 1 })),
    ...fights.map((x) => ({ t: sec(x.to), inst: x.instance, ev: 0 })),
  ].sort((a, b) => a.t - b.t || b.ev - a.ev);
  // (An instance's fight runs at `t` while one of its stretches does.)
  const runsPast = (inst, t) => fights.some((x) => x.instance === inst && sec(x.from) <= t + 1e-9 && sec(x.to) > t + 1e-9);
  const endAfter = (inst, t) => fights.reduce((m, x) => (x.instance === inst && sec(x.from) <= t + 1e-9 && sec(x.to) > t + 1e-9 ? Math.max(m, sec(x.to)) : m), t);
  const last = new Map();
  const swaps = [];
  let cur = null;
  const turn = (at, key) => { if (key !== cur) { swaps.push({ at, key, left: cur }); cur = key; } };
  marks.forEach((m, i) => {
    if (m.ev) { last.set(m.inst, m.t); turn(m.t, m.inst); return; }
    if (m.inst !== cur || runsPast(cur, m.t)) return;
    // The foe's fight is over: to another whose fight runs on, the one
    // struck last first, or else to the next one struck.
    let next = null, at = -Infinity;
    for (const x of fights) {
      if (x.instance === cur || !runsPast(x.instance, m.t)) continue;
      const e = last.get(x.instance) ?? sec(x.from);
      if (e > at) { next = x.instance; at = e; }
    }
    if (next === null) next = marks.slice(i + 1).find((x) => x.ev && x.inst !== cur)?.inst ?? null;
    if (next !== null) turn(m.t, next);
  });
  if (swaps.length) swaps[0].at = 0;
  const keyAt = (at) => { let k = null; for (const x of swaps) if (x.at <= at + 1e-9) k = x.key; return k; };
  const visits = [];
  swaps.forEach((x, i) => {
    if (x.left === null) return;
    const end = endAfter(x.left, x.at);
    if (!(end > x.at + 1e-9)) return;
    if (swaps.slice(i + 1).some((y) => y.key === x.left && y.at <= end + 1e-9)) return;
    const now = keyAt(end);
    if (now !== x.left) visits.push({ at: end, key: x.left, visit: 1 }, { at: end, key: now, visit: 1 });
  });
  const seen = new Set();
  const all = [...swaps.map((x) => ({ at: x.at, key: x.key, visit: 0 })), ...visits].sort((a, b) => a.at - b.at || a.visit - b.visit);
  return {
    // (The fight's first instant, in the log's ms, for rows read beside it.)
    from: t0,
    seconds: Math.max(0.5, sec(t1)),
    presses: presses.map((p) => ({ t: p.t, id: p.id, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}), ...(p.endAt != null ? { endAt: p.endAt } : {}) })),
    swings: swings.map((x) => x.t),
    away,
    ...(awayUnits.some((u) => u != null) ? { awayUnits } : {}),
    swaps: all.map((x) => {
      const fresh = !seen.has(x.key);
      seen.add(x.key);
      return { at: x.at, key: x.key, ...(fresh ? { ready: true } : {}) };
    }),
  };
}

// THE STATUSES THE FOE LAID ON ITSELF, where its rows stand them (sim.mjs
// `foeWears`): from a capture's status rows on the target unit, each status
// one of its instances laid on itself (`status_on` whose source is a unit
// of the target's own kind: Yetiri's Stunned, laid by Yetiri#31 on
// Yetiri#31), from that row to its `status_off`, a `status_stacks` between
// them starting a stretch at its new count. Not one another unit laid -
// the hero's own debuffs are the fight's to lay, and a stretch the rows
// open on someone else's word is not the foe's own. Seconds from `start`,
// cut to [0, `end`] (a status still up at the window's end stands to it);
// where `swaps` say which instance the fight has as its foe (verify.mjs
// windowFight), only the stretches it stood on THAT instance. One status
// up on two instances at once is stood once, over the union of the two.
// rows: { ts, ev: 'on' | 'off' | 'stacks', source, target, status, stacks }.
export function foeWearsOf(rows = [], { start = 0, end = Infinity, swaps = null } = {}) {
  const kind = (u) => String(u ?? '').replace(/#-?\d+$/, '');
  const open = new Map();   // "instance\tstatus" -> { from, stacks }
  const spans = [];         // { inst, status, stacks, from, to }
  const close = (k, at) => {
    const o = open.get(k);
    if (!o) return;
    open.delete(k);
    const [inst, status] = k.split('\t');
    if (at > o.from) spans.push({ inst, status, stacks: o.stacks, from: o.from, to: at });
  };
  for (const r of [...rows].sort((a, b) => a.ts - b.ts)) {
    const at = (r.ts - start) / 1000;
    const k = `${r.target}\t${r.status}`;
    if (r.ev === 'on') {
      if (!r.source || kind(r.source) !== kind(r.target)) continue;
      close(k, at);
      open.set(k, { from: at, stacks: Math.max(1, r.stacks ?? 1) });
    } else if (r.ev === 'off') close(k, at);
    else if (r.ev === 'stacks' && open.has(k) && r.stacks != null) {
      if (r.stacks <= 0) { close(k, at); continue; }
      if (r.stacks === open.get(k).stacks) continue;
      close(k, at);
      open.set(k, { from: at, stacks: r.stacks });
    }
  }
  for (const k of [...open.keys()]) close(k, end);
  // (Where the fight has which instance as its foe: [from, to, key].)
  const segs = Array.isArray(swaps) && swaps.length
    ? swaps.map((s, i) => [s.at, i + 1 < swaps.length ? swaps[i + 1].at : Infinity, s.key]) : null;
  const cut = [];
  for (const s of spans) {
    const parts = segs ? segs.filter(([, , key]) => key === s.inst).map(([a, b]) => [Math.max(a, s.from), Math.min(b, s.to)]) : [[s.from, s.to]];
    for (const [a, b] of parts) {
      const from = Math.max(0, a), to = Math.min(end, b);
      if (to > from) cut.push({ status: s.status, stacks: s.stacks, from, to });
    }
  }
  // (The union, per status and count.)
  const out = [];
  const byKey = new Map();
  for (const c of cut) (byKey.get(`${c.status}\t${c.stacks}`) ?? byKey.set(`${c.status}\t${c.stacks}`, []).get(`${c.status}\t${c.stacks}`)).push(c);
  for (const list of byKey.values()) {
    list.sort((a, b) => a.from - b.from);
    let cur = null;
    for (const c of list) {
      if (cur && c.from <= cur.to + 1e-9) cur.to = Math.max(cur.to, c.to);
      else { if (cur) out.push(cur); cur = { ...c }; }
    }
    if (cur) out.push(cur);
  }
  return out.sort((a, b) => a.from - b.from);
}

// ...and the replay tallies of many fights (replaySchedule's `tally`), added.
export function addTallies(tallies = []) {
  const out = { total: 0, replayed: 0, notReady: 0, unknown: 0, pressedLate: 0, beyond: 0, cut: { voided: 0, kept: 0, cast: 0, cancel: 0, moved: 0 }, fights: 0, notReadyBy: {}, unknownBy: {}, rollsRead: 0, rollsReadBy: {} };
  for (const t of tallies) {
    for (const k of ['total', 'replayed', 'notReady', 'unknown', 'pressedLate', 'beyond', 'fights', 'rollsRead']) out[k] += t?.[k] ?? 0;
    out.cut.voided += t?.cut?.voided ?? 0; out.cut.kept += t?.cut?.kept ?? 0; out.cut.cast += t?.cut?.cast ?? 0; out.cut.cancel += t?.cut?.cancel ?? 0; out.cut.moved += t?.cut?.moved ?? 0;
    for (const k of ['notReadyBy', 'unknownBy', 'rollsReadBy']) for (const [id, n] of Object.entries(t?.[k] ?? {})) out[k][id] = (out[k][id] ?? 0) + n;
    // (A summon's casts read off its own rows: sim.mjs, A REPLAYED GOLEM.)
    if (t?.golem) out.golem = (out.golem ?? 0) + t.golem;
  }
  return out;
}

// THE FIGHT A WINDOW OF MANY INSTANCES IS PRICED WITH (bench verify, a
// followed window of two or more instances that pressed something, neither
// replayed whole nor given a rotation, a --fight or --search-rotation):
// `instances`, the window's stretches of play one fight whose target turns
// from one instance to the next, every press replayed where it was pressed
// (`instanceFights`, `windowFight`); `free`, one fight of the median time in
// play on one (`instanceSpan`), pressing what the window pressed whenever
// it is ready; or `search`, that fight in the order the rotation search
// finds.
// THE DEFAULT IS `instances`, by measured error. Over the owner's twelve
// such windows of build 26954612 (Emsey's Crabgantua, Crab Summons and
// Crabs of the Lost City on snapshots #6 and #7; Emsei's Crabgantua, Feeder
// Bees, Crabs of the Lost City and three Champions), on the lines all three
// price per hit (54 690 of the windows' hits), the per-hit error weighed by
// hits is 3.56% replayed - its chain swung where the rows swung it at each
// instance, its target's health read off the damage dealt it - 6.61% in
// the free fight and 7.02% in the searched order; the least on each
// character (Emsey 3.37, 6.56, 6.88; Emsei 6.20, 7.24, 8.89) and on 10 of
// the 12 windows. It loses Emsei's Feeder Bees (5.0% against 4.4%, on the
// five lines the free fight prices at all: it prices 97.5% of their damage
// against 29.4%) and her Champion (8.6% against 8.4%). It prices as much of
// the windows' damage as the free fight or more on all 12.
// Each stretch played as a fight of its own, cold, was 3.60% on the same
// lines (Emsey 3.39, Emsei 6.43; on the 60 010 hits the two share, 3.60%
// against 3.58%, Emsey 3.36 against 3.37 and Emsei 6.85 against 6.34), and
// priced the Feeder Bees at 88.0% against 97.5%: their stretches are
// seconds long, and opened cold the chain never reached the finisher that
// sets Luminescent Cleave off.
// Replayed at first - swinging whenever nothing was pressed, at full
// health, Gash rolled on swings alone - it was 6.05%; the whole window
// replayed as one sequence (--replay) is 11.5%.
export const BOSS_FIGHT = {
  modes: ['instances', 'free', 'search'],
  mode: 'instances',
  why: "the least per-hit error of the three over the owner's 12 such windows of build 26954612, on the lines all three price (3.56% against 6.61% free and 7.02% searched)",
};

// WHEN THE HERO SWUNG, for a replayed fight (sim.mjs `policy.swingsAt`):
// `ends`, the seconds into the fight a chain swing of the window's ended. A
// link may start at `t` where a recorded swing ended within `window`
// seconds after it (and not before `lead`): the game's own cadence, with
// room for the model's link to run a hair apart. Elsewhere the hero stood,
// walked or dodged. `nextSwingAt` is the next moment a link may start.
export function swingGate(ends = [], { window = 1.0, lead = 0.05, away = [], awayUnits = [] } = {}) {
  const all = [...ends.map((t) => [t, false, null]), ...away.map((t, k) => [t, true, awayUnits[k] ?? null])].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const e = all.map((x) => x[0]);
  const atOrAfter = (x) => {
    let lo = 0, hi = e.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (e[m] < x) lo = m + 1; else hi = m; }
    return lo;
  };
  return {
    // ...and not where the recorded swing that lets it start lands after
    // `before`, the next recorded press: the game's hero pressed first and
    // swung after (a press is logged where its skill starts, so a swing
    // started before it lands its hit before it, or is cut short by it and
    // lands none). Swung in that gap, a link held a press that does not
    // interrupt to its own end: on Emsey's public Crabgantua window of
    // 2026-11-29 (v16 boot 1) a link swung in the 0.1 s she stood between
    // an Infernal Plunge and a Void Fangs throw held the throw 0.14 s, and
    // the Demonic Bite three links on was cut before its hit.
    swingsAt: (t, before = Infinity) => { const i = atOrAfter(t + lead); return i < e.length && e[i] <= t + window + 1e-9 && e[i] <= before + 1e-9; },
    nextSwingAt: (t) => { const i = atOrAfter(t + window + 1e-6); return i < e.length ? e[i] - window : Infinity; },
    // ...and whether the recorded swing a link started at `t` is was made at
    // another unit (`away`): the fight plays it for the hero's side alone.
    ...(away.length ? { swingAway: (t) => { const i = atOrAfter(t + lead); return i < e.length && all[i][1]; } } : {}),
    // ...and the unit it was made at, where the read names one.
    ...(away.length ? { swingAwayUnit: (t) => { const i = atOrAfter(t + lead); return i < e.length && all[i][1] ? all[i][2] : null; } } : {}),
  };
}

// WHERE THE HERO STOOD, for a replayed fight's areas that follow her
// (skills.mjs a dot's `follows`: Hive Swarm, Swirling Embers, Bitter Cold).
// Such an area strikes the foe only while it stands within the area's range
// of her, and no row of v14 or v16 says where either stood. What says it is
// a hit row of hers on the foe by a skill that strikes no farther from her
// than that range (`proxyHits`: her swings, an area that follows her - each
// skills.mjs `nearReachOf` at or under the range - never the area's own rows
// nor a status its hits lay): the foe stood in reach then. A tick is taken
// to be in reach where such a hit lies within `w` either side of it (the
// caller's: the area's own tick, once a second), out of reach elsewhere.
// Returns the spans in reach, merged, and how the read agrees with the
// area's own rows - checked, never fitted: of its ticks that struck the foe
// (`ownHits`), how many the read puts in reach; and of the ticks it missed
// while it stood on her (`upSpans`, one a `w` from its rise, none of its
// own rows within half a `w`), how many it puts out of reach.
export function readReach({ proxyHits = [], ownHits = [], upSpans = [], w = 1 } = {}) {
  const ph = [...proxyHits].sort((a, b) => a - b);
  const spans = [];
  for (const t of ph) {
    const last = spans[spans.length - 1];
    if (last && t - w <= last[1]) last[1] = Math.max(last[1], t + w);
    else spans.push([t - w, t + w]);
  }
  const inReach = (t) => reachAt(spans, t);
  const own = [...ownHits].sort((a, b) => a - b);
  const ownNear = (t) => {
    let lo = 0, hi = own.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (own[m] < t - w / 2) lo = m + 1; else hi = m; }
    return lo < own.length && own[lo] <= t + w / 2;
  };
  let missed = 0, missedOut = 0;
  for (const [a, b] of upSpans) {
    for (let t = a + w; t <= b + 1e-9; t += w) {
      if (ownNear(t)) continue;
      missed++;
      if (!inReach(t)) missedOut++;
    }
  }
  return { spans, agree: { struck: own.length, struckIn: own.filter(inReach).length, missed, missedOut } };
}
// ...and whether `t` lies in one of those spans (sorted, merged).
export function reachAt(spans, t) {
  let lo = 0, hi = spans.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (spans[m][1] < t) lo = m + 1; else hi = m; }
  return lo < spans.length && spans[lo][0] <= t;
}

// WHICH LINK THE HERO SWUNG, AND WHEN, for a replayed fight (sim.mjs
// `policy.nextSwing`): the client's hit rows of the window's links, each
// naming its link ([t, link] in seconds), one swing per run of rows of one
// link (`merge` seconds: a link's two bolts a millisecond apart, a
// finisher's over a second). The fight swings that link where its hit
// lands at the recorded one, once: a link it could not swing by `late`
// seconds after the record (a cast held it) is not swung later.
export function linkSwings(rows = [], { merge = 1.0 } = {}) {
  const e = [...rows].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [t, id] of e) {
    const prev = out.length ? out[out.length - 1] : null;
    if (prev && prev.id === id && t - prev.last <= merge) { prev.last = t; continue; }
    out.push({ t, id, last: t });
  }
  return out.map(({ t, id }) => ({ t, id }));
}
export function linkGate(swings = [], { late = 0.6 } = {}) {
  const e = [...swings].sort((a, b) => a.t - b.t);
  let k = 0;
  return {
    nextSwing: (t) => { while (k < e.length && e[k].t < t - late) k++; return k < e.length ? { at: e[k].t, id: e[k].id } : null; },
    swingTaken: () => { if (k < e.length) k++; },
    resetSwings: () => { k = 0; },
  };
}

// THE HEALTH BANDS a build's target-health clauses cut the bar into
// (`thresholds`, each clause's own number): the representative health of
// each, top first - full health above the highest, and just under each
// threshold below it, which answers a `<` and a `<=` alike.
export function healthBands(thresholds = []) {
  const T = [...new Set(thresholds.filter((x) => x > 0 && x < 1))].sort((a, b) => b - a);
  const bands = [{ rep: 1, hi: 1, lo: T[0] ?? 0 }];
  for (let k = 0; k < T.length; k++) bands.push({ rep: T[k] - 1e-4, hi: T[k], lo: T[k + 1] ?? 0 });
  return bands;
}

// ...and the share of the source's rows of one stretch that landed in each
// band (`rows`: [[ts, amount, mine]] on the instance, every source's, in time
// order; `from`, `to` in ms). The health a row lands at is what the damage
// before it, every source's, left of the stretch's whole: the instance is
// taken to die at the stretch's last row, which the rows cannot say.
export function bandShares(rows = [], bands = [], { from = -Infinity, to = Infinity } = {}) {
  const inside = rows.filter(([ts]) => ts >= from && ts <= to);
  const total = inside.reduce((n, r) => n + (r[1] ?? 0), 0);
  const counts = bands.map(() => 0);
  let cum = 0, mine = 0;
  for (const [, amount, own] of inside) {
    const h = total > 0 ? 1 - cum / total : 1;
    if (own) {
      mine++;
      let k = bands.findIndex((b) => h > b.lo - 1e-12 && h <= b.hi + 1e-12);
      if (k < 0) k = bands.length - 1;
      counts[k]++;
    }
    cum += amount ?? 0;
  }
  return counts.map((c) => (mine ? c / mine : (bands.length ? 1 / bands.length : 0)));
}

// A fight's line scaled by `w`: its hits, its damage and its crit split.
export function scaleLine(l, w) {
  if (w === 1) return l;
  return {
    ...l,
    hits: (l.hits ?? 0) * w,
    total: { ...(l.total ?? {}), damage: (l.total?.damage ?? 0) * w, ...(l.total?.heal != null ? { heal: l.total.heal * w } : {}) },
    split: l.split ? { ncDamage: l.split.ncDamage * w, ncHits: l.split.ncHits * w, cDamage: l.split.cDamage * w, cHits: l.split.cHits * w } : l.split,
  };
}

// --- the bar: what "right" is held to, as numbers the code checks --------------------
// MATCH / CLOSE / MISS above are reporting thresholds (±3% per hit is a
// MATCH), and nothing in them knows how many hits a mean is over: a swing
// rolls ±10% of its value (WeaponAttack_RandomRange), so its per-hit mean needs
// about 128 ordinary swings for ±1% at 95%, and a crit rate over 100 hits has a
// spread wider than the band it was held to. The owner's goal is a model about
// 99% right, on its own, after a patch; WHAT that is measured on - per hit, a
// fight's damage a second, the difference between two gear sets - and at what
// confidence is theirs to say. Until they do, this is the provisional reading,
// named here and changed here, or per run with --bar <percent>:
//
//   perHit       a line is right when the model's hit is within this much of
//                the capture's mean - its whole confidence interval inside
//                the band, not just the point - and a window when the same
//                holds of all its priced hits together
//   confidence   the level of those intervals
//
// A line the model says rolls nothing (everything but the base-attack chain:
// rollingTypes, below, read off the installed bytecode - where it cannot be
// read, no line is) is held EXACTLY only where BOTH sides hold it at one
// value a half: the window logged one value of each half it holds, and the
// model's own fight booked that half at one value to the log's resolution
// (sim.mjs splitTally keeps each half's per-hit extremes). The log's whole
// number is the ceiling of the hit (INTEGER_STREAM); a fractional amount is
// what the probe writes, `_amount` through `Fmt.f2`,
// `Std.string(Math.fround(x*100)/100)` - the hit rounded half up to the
// hundredth (bench-probe.hl v10, BenchProbeMod.hx:1399; v9 at :1339). There
// either the model's value lands on the logged one or it is off, and no count
// of hits changes that. The model's fight MEAN is not that value: it averages
// every state the fight booked the line in (a buff up or down, a stack count,
// an armed press), so a window caught in one of them is held against the
// model's range, never against its mean - one value against several is
// unsettled, and no count of hits settles it (--replay, or a window of one
// state, does). A window that shows several values is a mix of states, held
// by its mean like a rolled line.
//
// A line that ROLLS (the base-attack chain) is held by each half's mean - its
// ordinary hits against the model's ordinary hit, its crits against its crit
// - each half's spread never under the roll's own: which hits happened to
// crit is the crit roll's luck, not the hit's size, and is judged once, below.
//
// And the CRIT RATE is held to the model's, with its binomial interval
// (Wilson's, at the same confidence), by what the difference moves the hit -
// judged against the same band: two exact halves say nothing about how often
// the line crits, and a patch that moves the rating-to-chance conversion
// leaves every one of them right. It is judged ONCE PER GROUP: the lines the
// model's fight booked at one and the same chance, pooled (k crits of n hits,
// the effect weighed by each line's hits x (crit - ordinary) over the group's
// damage). An exact or a rolled line is met only when its halves are and its
// group's rate is. Each line's own rate check is made too, so a line with a
// chance of its own is caught; a line booked at several chances (a crit buff
// up and down) is held by its own, never off for being in that mix. Proc
// rates have no interval yet: the ledger does not carry how many events could
// have triggered each proc.
//
// Every one of those - a line's mean or a half's, a line's rate, a group's
// rate, the per-hit figure below - is a test at the bar's confidence, and a
// window makes some two a line: were each allowed to make the window OFF, a
// model exactly right would read OFF in one window of five (the 2026-10-13
// Warrior's shape). So a window is OFF on the numbers only where a test
// clears the band at the level its rank in the window's family holds it to
// (Holm's step-down: 1 - (1 - confidence) / tests for the strongest, then one
// test fewer for each next) - and, deterministically, where an exact half is
// not the logged value, a rate the model holds at 0 or 1 is broken, a line is
// PHANTOM, or MISSING is over the band. Each line keeps its verdict at the
// bar's confidence, for information, beside whether it makes the window OFF.
//
// The per-hit figure leaves out a line the window caught at one value a half
// where the model's fight booked it at several (a mix of states: its mean is
// never off, and no count of hits settles it): priced at the fight's mean,
// enough of its hits would make the window OFF on a gap the line itself is
// never off for. It is named beside the figure and held open, as below - but
// only where each value lies inside the model's range as the log reads it.
// A value outside it no state of the fight logs: that line is priced in the
// figure at the range's end nearest its value, so a formula error on it still
// makes the window OFF with enough hits.
//
// A WINDOW meets the bar when nothing makes it OFF, its per-hit figure is
// met, every crit group's rate is met, the damage the model has no line for
// (MISSING) is within the band's share of what the game recorded, and the
// lines it has not settled hold together no more than `openOfBand` of the
// band's share of its priced damage (half: at that share even lines wholly
// wrong, 100% off, move the window by half the band) - a line left unsettled
// is a formula nobody has checked, and under that share it is named, not
// hidden. That takes hits: `metAt` is the window size at which a model
// exactly right reads met in at least `confidence` of windows on the line
// shape of the 2026-10-13 Rogue (Emsey: 14 priced lines, four of them base
// attacks that roll, at crit chances of 17% and 7.5%) - about thirty times
// that window, which a ±1% band at 95% on each rolled line's crits asks for.
// `metAt` is a PLANNING FIGURE FITTED BY SIMULATION TO THAT ONE CAPTURE'S
// SHAPE, and no more: no verdict reads it, and a window of another class, or
// the next build's lines, can need far fewer hits or far more (the same
// simulation put two dummy protocols' shapes at about 6,000 and 15,000). A
// session is sized from its own window's shape, never from this number: that
// is metAtOf (below), the same simulation drawn on a window's own lines, which
// verify writes beside `more` as `accuracy.metAt`. A window short of met says
// how many more hits in its own mix would settle it, or make it OFF
// (`more`) - read off its own point estimates, which near the band's edge
// ask for a count no session reaches. RATE is not in it: it is like for like
// only on a window that is one fight on one target.
//
// And a window is JUDGED only where it can be: recorded on the installed
// build (capture.mjs captureEra - a delta on another build's window can be
// the patch's), one fight (its stretches of play played alike - otherwise a
// delta is the mix of states before it is a formula), one build (no other
// snapshot standing inside it), and played by the model as it was played -
// its recorded presses replayed (--replay), or nothing pressed and the chain
// alone. The model's own rotation of what the window pressed books each line
// in that rotation's mix of buffs, stacks and armed presses, not the
// window's, and a line right in every value reads OFF for the mix. Otherwise
// its verdict is 'unjudged', with the reasons, and what its lines would read
// (`wouldBe`) - never met, never off.
export const ACCURACY_BAR = {
  perHit: 0.01, confidence: 0.95, openOfBand: 0.5, provisional: true,
  metAt: {
    hits: 50000, shape: 'the 2026-10-13 Rogue (Emsey): 14 priced lines, four of them rolled base attacks, crit chances 17% and 7.5%',
    fitted: 'a planning figure fitted by simulation to one capture of one class; no verdict reads it, and another class or build needs its own: a window\'s is metAtOf\'s, written as accuracy.metAt',
  },
};

// WHAT ROLLS, as getEffectRange@21204 decides it: a step effect of index 0
// (op 6) on a row whose skill.type INDEX the switch at op 13 sends to `true` -
// on build 26790459, cases 0, 1, 2 and 3, where they are Damage and
// Attack..Attack4. The function never reads a type's name, and neither does
// this: a patch that reorders or inserts values in the skill.type list moves
// which rows roll without a change to the body the citation gate watches, and
// an index moves with it where a name would not. Nor are the cases written
// down here: they are read off the INSTALLED bytecode at run time, so a patch
// that changes the case list moves what the judge holds exactly with it.
//
//   code   readHlb's reading of the install's hlboot.dat (null: none)
//
// Returns { indices, from, op } - the skill.type indices that roll, the
// function and the switch's op they were read from - or { indices: null, why }
// where they cannot be read: the function is gone, or no longer switches on
// the row's type the way it did. Then no line is held exactly (judgeLines),
// and the ledger says why.
export function rollingTypes(code) {
  const none = (why) => ({ indices: null, why });
  if (!code?.fnNames || !code.byFindex) return none('the installed bytecode was not read');
  const fn = [...code.fnNames].find(([, n]) => n === '$HSkill.getEffectRange')?.[0];
  if (fn == null) return none('the installed bytecode has no $HSkill.getEffectRange');
  let text;
  try { text = disasm(code, fn); } catch (e) { return none(`$HSkill.getEffectRange@${fn} could not be read (${e.message})`); }
  // The switch, on a register cast from the row's type, and the op that sets
  // a register true which its cases jump to.
  const sw = /^\s*(\d+): switch r(\d+) \[([^\]]*)\]/m.exec(text);
  const typeReg = /^\s*\d+: r(\d+) = r0\.type\b/m.exec(text)?.[1];
  if (!sw || typeReg == null || !new RegExp(`^\\s*\\d+: SafeCast ${sw[2]}, ${typeReg}\\b`, 'm').test(text)) {
    return none(`$HSkill.getEffectRange@${fn} no longer switches on the row's skill.type as build 26790459's did`);
  }
  const cases = [...sw[3].matchAll(/(\d+):(\d+)/g)];
  const yes = [...text.matchAll(/^\s*(\d+): r\d+ = true\b/gm)].map((m) => m[1]).find((op) => cases.some((m) => m[2] === op));
  if (yes == null) return none(`$HSkill.getEffectRange@${fn}'s switch sends no case to a register set true`);
  return { indices: cases.filter((m) => m[2] === yes).map((m) => Number(m[1])), from: `$HSkill.getEffectRange@${fn}`, op: Number(sw[1]) };
}
// (skill id) -> whether that row's damage rolls: true, false, or null where
// what rolls was not read (`indices` null).
export function rollsByType(cdb, indices) {
  if (!indices) return () => null;
  const rows = cdb.byId('skill');
  const rolling = new Set(indices);
  return (id) => rolling.has(rows.get(id)?.type);
}

// The standard normal quantile (Acklam's rational approximation, relative
// error under 1.2e-9).
export function normalQuantile(p) {
  if (!(p > 0)) return -Infinity;
  if (!(p < 1)) return Infinity;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const tail = (q) => (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  if (p < 0.02425) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - 0.02425) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// Student's t quantile with `df` degrees of freedom: exact for 1 and 2, the
// Cornish-Fisher expansion of the normal one beyond (within 0.01 of the table
// from 3 on). A mean over a handful of hits is wider than the normal says.
export function tQuantile(p, df) {
  if (!(df >= 1)) return Infinity;
  if (df === 1) return Math.tan(Math.PI * (p - 0.5));
  if (df === 2) return (2 * p - 1) / Math.sqrt(2 * p * (1 - p));
  const z = normalQuantile(p);
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  const z9 = z ** 9;
  return z + (z3 + z) / (4 * df) + (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2)
    + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3)
    + (79 * z9 + 776 * z7 + 1482 * z5 - 1920 * z3 - 945 * z) / (92160 * df ** 4);
}

// Hold a compare() ledger to the bar.
//
//   cmp         what compare() returned (its rows carry the window's spread)
//   bar         the per-hit band, a fraction (0.01 is ±1%)
//   confidence  the level of the intervals
//   rolls       (skill id) -> whether the model's hits of that skill roll
//               (the base-attack chain's links): true, false, or null where
//               what rolls was not read - such a line may roll, so it is
//               never held exactly and its spread is never under the roll's
//   rolling     what rollingTypes read (said in `rolls` beside the verdict)
//   rollRange   the roll's half-width as a fraction (WeaponAttack_RandomRange):
//               a rolled line's spread is never taken under the roll's own,
//               range / sqrt(3) of its mean, so three swings that happened to
//               log one value do not make an interval of zero
//   window      what the ledger knows of the window itself, when it knows it -
//               { onThisBuild (captureEra: true, false or null), mixed (the
//               span's stretches not played alike), stretches, builds (the
//               other snapshots standing inside it), played (who played the
//               model's fight: 'replayed' - the window's own presses; 'none'
//               - nothing was pressed, the chain alone; 'model' - a rotation
//               of the model's own), pressesLogged (false: the log records
//               none) }: a window that is not on this build, not one fight,
//               not one build or not played as it was is 'unjudged'; with no
//               `played`, who played it is not asked
//
// Returns { bar, lines, groups, perHit, coverage, phantom, counts, tests,
// offLevel, open, openShare, openTotal, more, verdict, why }:
//   lines     one per line with both sides - { id, kind, verdict, hits, ... }:
//             kind 'exact' (held to the log's rounding: `halves`, each with the
//             model's mean, its `range` over the fight, the one `value` that
//             range is at the log's resolution, the logged one and whether
//             they agree), 'halves' (a rolled line held by each half's mean:
//             `halves`, each with its `delta`, `ci`, spread and verdict),
//             'mean' (`delta` model minus capture over capture, the model's
//             hit as the log would read it, `ci` its interval, `more` how many
//             more hits in the same spread would settle it when it is
//             `unsettled`; `states` true when a line the model says rolls
//             nothing shows several values in the window, 'model' when the
//             window shows one a half and the model's fight several - then
//             `range` says them, the verdict is `unsettled`, `more` null, and
//             the line is left out of `perHit`, or, logged outside the range,
//             priced there at its nearest end: `pricedAt` [{ half, hits,
//             logged, priced, inside }]),
//             'pool' (held to SHARE, no per-hit claim) or 'none' (nothing to
//             hold); `verdict` its own at the bar's confidence, for
//             information - 'met', 'off' or 'unsettled' (null for pool and
//             none) - and `offAtWindow` whether it makes the window OFF.
//             Every line with a crit split carries `crit`: { live, model,
//             modelRange (the fight's crit chances, where they mix), ci (the
//             live rate's Wilson interval), effect, effectCi (what the rate's
//             difference moves the hit by), verdict, more, structural (a model
//             rate of 0 or 1), offAtWindow, level }, and `group` (the chance)
//             where its rate is judged with the other lines at that chance;
//             an exact or a rolled line's verdict includes its group's
//   groups    each crit chance the model's fight booked lines at, one value -
//             { chance, lines, hits, crits, live, ci, effect, effectCi,
//             verdict, more, offAtWindow }: the rate judged once for them
//   perHit    every priced hit together: the capture's own hits priced at the
//             model's hit as the log would read it, against what they dealt -
//             { delta, ci, hits, lines, verdict, more (the count that settles
//             this figure alone), offAtWindow, leftOut, atRangeEnd }, null
//             when nothing is priced. `leftOut` names each line priced but not
//             in it, with its hits and why - [{ id, hits, why }]: a line in a
//             mix of states (`states: 'model'`) whose one value a half lies
//             inside the model's range, which no count settles and whose mean
//             is never off, held open instead. `atRangeEnd` [{ id, hits }]
//             names each such line whose value lies outside the range: in it,
//             priced at the range's nearest end (the line's `pricedAt`).
//             Where every line is left out it holds no hit: `lines` 0,
//             `delta` and `ci` null, unsettled
//   coverage  { value, missingShare, met }: MISSING damage against the band
//   tests     how many statistical tests the window makes, and `offLevel` the
//             level the strongest of them is held to before it makes the
//             window OFF (Holm: 1 - (1 - confidence) / tests)
//   open      each line left unsettled (or off at the bar's confidence but not
//             at the window's), largest share first - { id, share (of the
//             priced damage), delta, ci, more, states, by, offAt95 };
//             `openTotal` their shares together, `openShare` the most a met
//             window leaves to them
//   more      { hits, scale }: the least scale-up of the window's own mix
//             (`scale` times its hits, `hits` more) after which every test
//             that keeps it from met settles - or, where a test's point is
//             outside the band, the least after which one clears it at the
//             strongest Holm level and the window reads OFF (`off` true,
//             `offBy` naming the test); null where it is met or off, or where
//             no count does (`moreWhy` then says what)
//   verdict   'met', 'off' or 'unsettled' for the window, or 'unjudged' (with
//             `unjudged` the reasons, `unjudgedBy` a code for each - 'era',
//             'span', 'builds', 'rotation' - and `wouldBe` what it would
//             otherwise read), with `why` the reasons it is not met; null when
//             there is nothing to judge
// A line held by its mean carries `liftDoubt` where its interval is wider for
// the ceiling's unknown lift, and any line not held exactly `outside` (with
// `outsideWhy`) where the window logged values outside the model's range:
// [{ half, hits, values: [[value, hits], ...] }].
export function judgeLines(cmp, { bar = ACCURACY_BAR.perHit, confidence = ACCURACY_BAR.confidence, rolls = () => false, rolling = null, rollRange = 0, window = null } = {}) {
  const alpha = 1 - confidence;
  const p = 1 - alpha / 2;
  const z = normalQuantile(p);
  const pct = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
  const rate = (x) => `${(100 * x).toFixed(1)}%`;
  const verdictOf = (lo, hi) => (lo >= -bar && hi <= bar ? 'met' : lo > bar || hi < -bar ? 'off' : 'unsettled');
  const clears = (iv) => !!iv && (iv[0] > bar || iv[1] < -bar);
  // WHAT SETTLES A MIX OF STATES, said wherever one is named. Where the model
  // played a rotation of its own (or who played it is not said), --replay
  // plays the window's presses. Where the window is played as it was - its
  // presses replayed, or none pressed - --replay settles nothing: the model's
  // fight opens cold, so what is left is a window that opens as that fight
  // does (at its fight's start), or one that logs the line in the fight's
  // several states and is held by its mean.
  const asPlayed = window?.played === 'replayed' || window?.played === 'none';
  const mixAsPlayed = window?.played === 'replayed' ? 'the window\'s presses are replayed already' : 'the window pressed nothing to replay';
  const mixSettledBy = 'a window that opens as the model\'s fight does (cold, at its fight\'s start), or one that logs the line in the fight\'s several states';
  const mixWhy = asPlayed
    ? `no count of hits settles a mix of states, and ${mixAsPlayed}: ${mixSettledBy}, settles it`
    : 'no count of hits settles a mix of states; --replay or a one-state window does';
  // EVERY STATISTICAL TEST THE WINDOW MAKES - a line's mean or a half's, a
  // line's crit rate, a crit group's, the per-hit figure - registered with
  // its interval at any level (`at(a)`: two-sided, at 1 - a) and at the same
  // point if the window held `k` times its hits in the same mix
  // (`atScale(k, a)`): the window is OFF on one only at the level its rank in
  // the family holds it to (Holm, below), and `more` is read off the second.
  const tests = [];
  const testOf = new Map();
  const register = (obj, at, atScale) => { const t = { at, atScale }; tests.push(t); testOf.set(obj, t); return t; };
  // A mean's interval: rel ± t(count less what it is over) x seRel, and ± w
  // more where the model's hit as the log reads it is itself known only to
  // within w (the lift's own doubt, below) - which no count of hits narrows.
  const meanAt = (rel, seRel, n, over = 1, w = 0) => ({
    at: (a) => { const q = tQuantile(1 - a / 2, n - over) * seRel + w; return [rel - q, rel + q]; },
    atScale: (k, a) => { const q = tQuantile(1 - a / 2, Math.max(1, n * k - over)) * (seRel / Math.sqrt(k)) + w; return [rel - q, rel + q]; },
  });
  // The least scale of the window (the same mix, the same spread) at which a
  // test's interval at 1 - a stops straddling the band's edge - inside it or,
  // with `outside`, outside it. Infinity where none does.
  const scaleToSettle = (t, a, outside = false) => {
    const ok = (k) => { const iv = t.atScale(k, a); return clears(iv) || (!outside && iv[0] >= -bar && iv[1] <= bar); };
    if (ok(1)) return 1;
    let lo = 1;
    let hi = 2;
    while (hi < 1e7 && !ok(hi)) { lo = hi; hi *= 2; }
    if (!ok(hi)) return Infinity;
    for (let i = 0; i < 60 && hi / lo > 1.0005; i++) { const mid = Math.sqrt(lo * hi); if (ok(mid)) hi = mid; else lo = mid; }
    return hi;
  };
  // How many MORE hits, in the same spread, bring the interval inside or
  // outside the band: the smallest count whose t interval is narrower than
  // the point's distance to the band's edge, less the lift's doubt `w`
  // (`lines` estimated from it, for a figure over several). Null when the
  // point sits on the edge, or within `w` of it, which no count settles.
  const moreFor = (n, seRel, rel, lines = 1, w = 0) => {
    const gap = Math.abs(Math.abs(rel) - bar) - w;
    if (!(seRel > 0) || gap < 1e-9) return null;
    const spread = seRel * Math.sqrt(n);
    const settles = (m) => tQuantile(p, Math.max(1, m - lines)) * (spread / Math.sqrt(m)) < gap;
    if (settles(n + 1)) return 1;
    let lo = n + 1;
    let hi = Math.max(n + 2, Math.ceil(((z * spread) / gap) ** 2));
    for (let i = 0; i < 200 && !settles(hi); i++) { lo = hi; hi *= 2; }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (settles(mid)) hi = mid; else lo = mid;
    }
    return hi - n;
  };
  // THE CRIT ROLL. A line's two halves can each be exact while its crit RATE
  // is wrong - a patch that moves the rating-to-chance conversion leaves every
  // deterministic half right - so each line's rate is held to the model's
  // with its binomial interval (Wilson's, at the bar's confidence), by what
  // the difference moves the line's hit: (model rate - rate) x (crit -
  // ordinary) / the window's mean, at both ends of the interval, judged
  // against the same band. Where the model's own fight booked the line at
  // several crit chances (a crit buff up and down: sim.mjs splitTally's
  // pLo/pHi), the interval runs from its lowest to its highest, so a window
  // caught in one of them is never off for being in it - and no count of hits
  // settles that mix. A model rate of exactly 0 or 1 is structural: one crit
  // (or one ordinary hit) is off.
  const wilsonAt = (k, n, zz) => {
    const r = k / n;
    const z2 = zz * zz;
    const den = 1 + z2 / n;
    const mid = (r + z2 / (2 * n)) / den;
    const half = (zz * Math.sqrt((r * (1 - r)) / n + z2 / (4 * n * n))) / den;
    return [Math.max(0, mid - half), Math.min(1, mid + half)];
  };
  const wilson = (k, n) => wilsonAt(k, n, z);
  // A rate's effect on the hit at any level, and at `s` times the hits at
  // the same rate.
  const rateAt = (k, n, effectAt) => ({
    at: (a) => effectAt(wilsonAt(k, n, normalQuantile(1 - a / 2))),
    atScale: (s, a) => effectAt(wilsonAt(k * s, n * s, normalQuantile(1 - a / 2))),
  });
  // The least count of further hits at the same rate whose interval settles
  // it; null where the point sits on the band's edge.
  const critMore = (k, n, effectAt, effect) => {
    if (!(Math.abs(Math.abs(effect) - bar) > 1e-9)) return null;
    const live = k / n;
    const settles = (m) => { const e = effectAt(wilson(live * (n + m), n + m)); return verdictOf(e[0], e[1]) !== 'unsettled'; };
    let a = 0;
    let b = 1;
    while (b < 1e9 && !settles(b)) { a = b; b *= 2; }
    if (!settles(b)) return null;
    while (b - a > 1) { const mid = Math.floor((a + b) / 2); if (settles(mid)) b = mid; else a = mid; }
    return b;
  };
  const critCheck = (r) => {
    const model = r.modelCritRate;
    const n = r.liveHits ?? 0;
    const k = r.liveCritHits ?? 0;
    if (typeof model !== 'number' || !Number.isFinite(model) || !(n > 0)) return null;
    const live = k / n;
    const ci = wilson(k, n);
    if (model === 0 || model === 1) {
      const broken = model === 0 ? k > 0 : k < n;
      return { live, model, ci, effect: null, effectCi: null, structural: true, verdict: broken ? 'off' : 'met', more: null };
    }
    if (r.modelNonCrit == null || r.modelCrit == null || !(r.liveMean > 0)) return null;
    const step = (r.modelCrit - r.modelNonCrit) / r.liveMean;
    const lo = Math.min(r.modelCritChanceMin ?? model, model);
    const hi = Math.max(r.modelCritChanceMax ?? model, model);
    const mixed = hi - lo > 1e-9;
    const effectAt = (w) => { const e = [(lo - w[1]) * step, (hi - w[0]) * step]; return [Math.min(...e), Math.max(...e)]; };
    const effectCi = effectAt(ci);
    const verdict = verdictOf(effectCi[0], effectCi[1]);
    const out = {
      live, model, ...(mixed ? { modelRange: [lo, hi] } : {}), ci, effect: (model - live) * step, effectCi, verdict,
      more: verdict === 'unsettled' && !mixed ? critMore(k, n, effectAt, (model - live) * step) : null,
      ...(mixed ? { states: 'model' } : {}),
    };
    const t = rateAt(k, n, effectAt);
    register(out, t.at, t.atScale);
    return out;
  };
  const lines = [];
  const used = [];
  // The lines priced but left out of every priced hit together (a mix of
  // states, below), each with its hits, its damage and why.
  const leftOut = [];
  // Each line whose verdict waits on its crit group, with what it is made of.
  const pending = [];
  for (const r of cmp?.rows ?? []) {
    if (r.status !== 'BOTH') continue;
    const n = r.liveHits ?? 0;
    if (r.globalPool) {
      lines.push({ id: r.id, kind: 'pool', verdict: null, hits: n, why: 'a pool other hits pay into has no per-hit claim; it is held to SHARE' });
      continue;
    }
    if (!(n > 0) || r.modelMean == null || !(r.liveMean > 0)) {
      lines.push({ id: r.id, kind: 'none', verdict: null, hits: n, why: 'no hit, or no per-hit figure, to hold' });
      continue;
    }
    // (Null where what rolls was not read: the line may roll.)
    const rollsAs = rolls(r.skill ?? r.id);
    const roll = rollsAs !== false;
    const whole = r.liveIntegrality === 1;
    const lift = r.logLift ?? 0;
    // Each half the window holds, with its mean and spread (the line's own
    // where the window holds no other half: an older ledger's row carries no
    // half figure) and what the model's fight booked it at: its mean and its
    // per-hit extremes (compare(), from sim.mjs splitTally).
    const onlyHalf = (other) => (other ?? 0) === 0;
    const halves = [
      {
        half: 'ordinary', hits: r.liveNonCritHits ?? 0, lo: r.liveNonCritMin, hi: r.liveNonCritMax,
        live: r.liveNonCrit ?? (onlyHalf(r.liveCritHits) ? r.liveMean : null), liveSd: r.liveNonCritSd ?? (onlyHalf(r.liveCritHits) ? r.liveSd ?? null : null),
        model: r.modelNonCrit, range: [r.modelNonCritMin ?? null, r.modelNonCritMax ?? null],
      },
      {
        half: 'critical', hits: r.liveCritHits ?? 0, lo: r.liveCritMin, hi: r.liveCritMax,
        live: r.liveCritMean ?? (onlyHalf(r.liveNonCritHits) ? r.liveMean : null), liveSd: r.liveCritSd ?? (onlyHalf(r.liveNonCritHits) ? r.liveSd ?? null : null),
        model: r.modelCrit, range: [r.modelCritMin ?? null, r.modelCritMax ?? null],
      },
    ].filter((h) => h.hits > 0);
    // A figure as the log writes it, in the log's own units: a whole-number
    // stream the ceiling of the hit (INTEGER_STREAM), a fractional one the
    // hit rounded half up to the hundredth (Fmt.f2: see ACCURACY_BAR).
    const atLog = (v) => (whole ? Math.ceil(v - 1e-6) : Math.floor(v * 100 + 0.5));
    const asLogged = (v) => (whole ? v : Math.round(v * 100));
    const ranged = (h) => h.range[0] != null && h.range[1] != null;
    const oneState = (h) => ranged(h) && atLog(h.range[0]) === atLog(h.range[1]);
    const windowOne = halves.length > 0 && halves.every((h) => h.lo != null && h.lo === h.hi && h.model != null);
    const heldWhole = !roll && !(r.parts?.length);
    // THE MODEL'S HIT AS THE LOG WOULD READ IT. A half the model's fight
    // booked at one value, on a whole-number line that rolls nothing, reads
    // as that value's ceiling - exactly, where the half-point lift
    // (INTEGER_STREAM) is only its mean: 20.1 logs 21, never 20.6. Any other
    // half is its mean, lifted. The halves are weighed at the model's crit
    // rate; a row with no split is its mean, lifted.
    const pm = r.modelCritRate;
    const asRead = (mean, lo, hi) => (mean == null ? null
      : whole && !roll && lo != null && hi != null && atLog(lo) === atLog(hi) ? atLog(lo) : mean + lift);
    const ncRead = asRead(r.modelNonCrit, r.modelNonCritMin, r.modelNonCritMax);
    const cRead = asRead(r.modelCrit, r.modelCritMin, r.modelCritMax);
    const split = typeof pm === 'number' && pm >= 0 && pm <= 1 && (pm === 1 || ncRead != null) && (pm === 0 || cRead != null);
    const target = split ? (pm < 1 ? (1 - pm) * ncRead : 0) + (pm > 0 ? pm * cRead : 0) : r.modelMean + lift;
    // THE LIFT'S OWN DOUBT. The half-point lift is the ceiling's MEAN, and
    // that is near the truth only where the fraction under the ceiling is
    // spread: a roll spreads it (the lift is then within about 0.2% of a
    // swing). On a whole-number line that rolls nothing, a half the model
    // booked at several values - a mix of states, riders folded in - or at
    // none (no range kept) is a few fixed fractions, and its ceiling lifts it
    // by anywhere in (0, 1]: half a point either side of the half point. So
    // such a line is held by its mean with its interval ±`slack` wider, and
    // the per-hit figure with the same; no count of hits narrows it.
    const doubt = (lo, hi) => (lo != null && hi != null && atLog(lo) === atLog(hi) ? 0 : 0.5);
    const slack = !whole || rollsAs === true ? 0
      : split ? (pm < 1 ? (1 - pm) * doubt(r.modelNonCritMin, r.modelNonCritMax) : 0) + (pm > 0 ? pm * doubt(r.modelCritMin, r.modelCritMax) : 0)
        : 0.5;
    const crit = critCheck(r);
    // LOGGED OUTSIDE THE MODEL'S RANGE: a value no hit the model's fight
    // booked reads as - widened by the roll on a line that rolls. Not an OFF:
    // the fight prices a chance state at its expectation (a crit's proc as the
    // chance it stood, a rolled stack as its mean count: sim.mjs), so its hits
    // can stand where the window's do not, and the window can hold a state
    // the model does not play at all. Said, with the values and their hits.
    const outside = [];
    for (const h of halves) {
      const vals = h.half === 'ordinary' ? r.liveNonCritValues : r.liveCritValues;
      if (!Array.isArray(vals) || !ranged(h)) continue;
      const lo = atLog(rollsAs === true ? h.range[0] * (1 - rollRange) : h.range[0]);
      const hi = atLog(rollsAs === true ? h.range[1] * (1 + rollRange) : h.range[1]);
      const out = vals.filter(([v]) => asLogged(v) < lo || asLogged(v) > hi);
      if (out.length) outside.push({ half: h.half, hits: out.reduce((s, [, k]) => s + k, 0), values: out.slice(0, 8), ...(out.length > 8 ? { moreValues: out.length - 8 } : {}) });
    }
    const outsideSaid = outside.length ? { outside, outsideWhy: 'a state the model does not play, or plays at its expectation' } : {};
    // The spread the line is held by: the window's own, never under the
    // spread the model itself says the line has - the roll's (a rolled
    // line), and the crit's: a hit that crits with chance p spreads its line
    // by sqrt(p(1-p)) x (crit - ordinary), so five hits that happened to roll
    // no crit do not make an interval of zero - and, where the window shows no
    // spread at all, never under the spread of the model's own range,
    // (hi - lo)/sqrt(12) of the widest half it holds: one value a window
    // happened to log is not a line that cannot vary.
    const rollSd = roll && rollRange > 0 ? (r.liveMean * rollRange) / Math.sqrt(3) : 0;
    const mixSd = typeof pm === 'number' && pm > 0 && pm < 1 && r.modelNonCrit != null && r.modelCrit != null
      ? Math.sqrt(rollSd ** 2 + pm * (1 - pm) * (r.modelCrit - r.modelNonCrit) ** 2) : rollSd;
    const rangeSd = !(r.liveSd > 0) ? Math.max(0, ...halves.filter(ranged).map((h) => (h.range[1] - h.range[0]) / Math.sqrt(12))) : 0;
    const sd = Math.max(r.liveSd ?? 0, mixSd, rangeSd);
    const sdFrom = !(sd > (r.liveSd ?? 0)) ? null : rangeSd > mixSd ? 'range' : mixSd > rollSd ? 'crit' : 'roll';
    // One value a half in the window against a model that booked the line in
    // several states (below): its mean is never off, and no count of hits
    // settles it. Priced at the fight's mean it would still move every priced
    // hit together by its gap - with enough of its hits, past the band at the
    // window's level, making the window OFF on a gap the line is never off
    // for. So where each half's one value lies INSIDE the model's range, as
    // the log reads it (the fight booked a hit that logs it), it is left out
    // of that figure, named there (`perHit.leftOut`), and held open instead.
    // Where a half's value lies OUTSIDE it, no state the fight played logs
    // it, and leaving it out would hide a formula error at any count: it is
    // priced, each half at the end of the model's range nearest its logged
    // value - no gap inside the range, the distance outside it counted - over
    // the window's own hits of that half (`perHit.atRangeEnd`, the line's
    // `pricedAt`). That end is a value the log writes exactly, so it carries
    // no lift's doubt; the crit rate is the line's own check, not this.
    const mixOfStates = heldWhole && windowOne && halves.every(ranged) && !halves.every(oneState);
    const inRange = (h) => atLog(h.range[0]) <= asLogged(h.lo) && asLogged(h.lo) <= atLog(h.range[1]);
    const pricedAt = mixOfStates && !halves.every(inRange)
      ? halves.map((h) => {
        const end = Math.min(Math.max(asLogged(h.lo), atLog(h.range[0])), atLog(h.range[1]));
        return { half: h.half, hits: h.hits, logged: h.lo, priced: whole ? end : end / 100, inside: inRange(h) };
      }) : null;
    if (mixOfStates && !pricedAt) {
      leftOut.push({
        id: r.id, hits: n, live: r.liveDamage,
        why: 'one value a half in the window, each inside the model\'s range, against several in the model\'s fight: a mix of states - its mean never off, and no count of hits settles it (its crit rate is held all the same)',
      });
    } else if (pricedAt) {
      used.push({ n, live: r.liveDamage, model: pricedAt.reduce((s, h) => s + h.hits * h.priced, 0), sd, slack: 0, atRangeEnd: { id: r.id, hits: n } });
    } else used.push({ n, live: r.liveDamage, model: n * target, sd, slack: n * slack });
    const rel = (target - r.liveMean) / r.liveMean;
    // Rolls nothing, one stream, one value a half on BOTH sides: held
    // exactly, each half against the one value the model's fight booked it
    // at - not against the fight's mean - and its crit rate held with it (its
    // group's, below): met only when every half is exact and the rate is met,
    // off when a half is not or the rate is off, unsettled otherwise.
    if (heldWhole && windowOne && halves.every(oneState)) {
      const held = halves.map((h) => ({
        half: h.half, hits: h.hits, model: h.model, range: h.range,
        value: whole ? atLog(h.range[0]) : atLog(h.range[0]) / 100, logged: h.lo,
        exact: atLog(h.range[0]) === asLogged(h.lo),
      }));
      const line = {
        id: r.id, kind: 'exact', hits: n, delta: rel, ci: null, sd,
        rule: whole ? 'the log is the ceiling of the hit' : 'the log is the hit rounded to the hundredth', halves: held,
        ...(crit ? { crit } : {}), verdict: null, more: null,
      };
      lines.push(line);
      pending.push({ line, r, crit, kind: 'exact' });
      continue;
    }
    // A ROLLED line, held by each half's mean against the model's half: the
    // crit roll moves how many hits are in each half, not what one of them
    // deals, so its luck is judged once, in the line's crit group (below),
    // and not again inside every line's mean. Each half's spread is never
    // under the roll's own, range / sqrt(3) of its mean.
    if (rollsAs === true && halves.length && halves.every((h) => h.live > 0 && h.model != null)) {
      const parts = halves.map((h) => {
        const hTarget = h.model + lift;
        const floor = rollRange > 0 ? (h.live * rollRange) / Math.sqrt(3) : 0;
        const hSd = Math.max(h.liveSd ?? 0, floor);
        const hRel = (hTarget - h.live) / h.live;
        const hSe = hSd > 0 ? (hTarget / (h.live * h.live)) * (hSd / Math.sqrt(h.hits)) : 0;
        const m = meanAt(hRel, hSe, h.hits);
        const ci = h.hits >= 2 ? m.at(alpha) : null;
        const verdict = ci ? verdictOf(ci[0], ci[1]) : 'unsettled';
        const part = {
          half: h.half, hits: h.hits, model: h.model, live: h.live, delta: hRel, ci, sd: hSd,
          ...(hSd > (h.liveSd ?? 0) ? { sdFrom: 'roll' } : {}),
          verdict, more: verdict === 'unsettled' ? moreFor(h.hits, hSe, hRel) : null,
        };
        if (ci) register(part, m.at, m.atScale);
        else testOf.set(part, { atScale: m.atScale, unregistered: true });
        return part;
      });
      const line = {
        id: r.id, kind: 'halves', hits: n, delta: rel, ci: null, sd, ...(sdFrom ? { sdFrom } : {}), halves: parts,
        ...(crit ? { crit } : {}), ...outsideSaid, verdict: null, more: null,
      };
      lines.push(line);
      pending.push({ line, r, crit, kind: 'halves', parts });
      continue;
    }
    const seRel = sd > 0 ? (target / (r.liveMean * r.liveMean)) * (sd / Math.sqrt(n)) : 0;
    // (The lift's doubt, as a fraction of the window's mean.)
    const w = slack / r.liveMean;
    const m = meanAt(rel, seRel, n, 1, w);
    const ci = n >= 2 ? m.at(alpha) : null;
    // One value a half in the window against a model that booked the line
    // in several states: the window was caught in one state and the model's
    // figure is its fight's mix of them. Neither met nor off - no count of
    // hits settles a mix of states; what does is `mixWhy`'s (above): --replay,
    // unless the window is played as it was already. (Logged outside the
    // range, it is in every priced hit together at the range's nearest end:
    // `pricedAt`, each half's logged value and the value it is priced at.)
    if (mixOfStates) {
      const line = {
        id: r.id, kind: 'mean', hits: n, delta: rel, ci, sd, ...(sdFrom ? { sdFrom } : {}), ...(w ? { liftDoubt: w } : {}), states: 'model',
        range: halves.map((h) => ({ half: h.half, hits: h.hits, logged: h.lo, model: h.model, range: h.range })),
        ...(pricedAt ? { pricedAt } : {}),
        ...(crit ? { crit } : {}), ...outsideSaid,
        verdict: 'unsettled', more: null,
        why: mixWhy,
      };
      lines.push(line);
      pending.push({ line, r, crit, kind: 'states' });
      continue;
    }
    const verdict = ci ? verdictOf(ci[0], ci[1]) : 'unsettled';
    // A line that rolls nothing and shows several values is a mix of states:
    // more hits of the same mix do not settle what mix the model should have
    // played, so it names no count.
    const states = !roll && halves.some((h) => h.lo !== h.hi);
    const line = {
      id: r.id, kind: 'mean', hits: n, delta: rel, ci, sd,
      // The spread taken was not the window's but one the model says the
      // line has at least ('roll': the roll's own, fewer values than a roll
      // that wide leaves; 'crit': the crit's mix; 'range': the model's range).
      ...(sdFrom ? { sdFrom } : {}),
      ...(sdFrom === 'roll' ? { sdFromRoll: true } : {}),
      // ...and how much wider its interval is for the lift's doubt.
      ...(w ? { liftDoubt: w } : {}),
      ...(states ? { states: true } : {}),
      // The crit roll, held as above: here it is the trace of an off line's
      // cause (the line's own verdict is its mean's, which the rate is in).
      ...(crit ? { crit } : {}), ...outsideSaid,
      verdict, more: verdict === 'unsettled' && !states ? moreFor(n, seRel, rel, 1, w) : null,
    };
    if (ci) register(line, m.at, m.atScale);
    else testOf.set(line, { atScale: m.atScale, unregistered: true });
    lines.push(line);
    pending.push({ line, r, crit, kind: 'mean', states });
  }
  // CRIT, ONCE PER GROUP. The lines the model's fight booked at one and the
  // same crit chance (pLo = pHi, the same value) crit at that chance
  // together, so their rate is judged once, pooled: k crits of n hits,
  // Wilson's interval, its effect on the hit weighed by each line's hits x
  // (crit - ordinary) over the group's priced damage - a small line's three
  // hits are not a test of their own beside a big one's three hundred. An
  // exact or a rolled line is met only when its group's check is; each
  // line's own rate check stays in the family (below), so a line with a
  // chance of its own is still caught. A line the model booked in a mix of
  // chances, or with no chance range, is held by its own check, as before.
  const byChance = new Map();
  for (const e of pending) {
    const { r, crit } = e;
    if (!crit || crit.structural || crit.modelRange || r.modelCritChanceMin == null || r.modelCritChanceMax == null) continue;
    if (Math.abs(r.modelCritChanceMax - r.modelCritChanceMin) > 1e-9) continue;
    const key = r.modelCritChanceMin.toFixed(9);
    if (!byChance.has(key)) byChance.set(key, []);
    byChance.get(key).push(e);
  }
  const groups = [];
  for (const members of byChance.values()) {
    const chance = members[0].r.modelCritChanceMin;
    let n = 0;
    let k = 0;
    let D = 0;
    let W = 0;
    for (const { r } of members) {
      n += r.liveHits;
      k += r.liveCritHits ?? 0;
      D += r.liveDamage;
      W += r.liveHits * (r.modelCrit - r.modelNonCrit);
    }
    let check;
    if (members.length === 1) {
      // One line at its chance: its own check is the group's.
      const c = members[0].crit;
      check = { live: c.live, ci: c.ci, effect: c.effect, effectCi: c.effectCi, verdict: c.verdict, more: c.more };
      testOf.set(check, testOf.get(c));
    } else {
      const step = D > 0 ? W / D : 0;
      const effectAt = (w) => { const e = [(chance - w[1]) * step, (chance - w[0]) * step]; return [Math.min(...e), Math.max(...e)]; };
      const ci = wilson(k, n);
      const effectCi = effectAt(ci);
      const verdict = verdictOf(effectCi[0], effectCi[1]);
      check = { live: k / n, ci, effect: (chance - k / n) * step, effectCi, verdict, more: verdict === 'unsettled' ? critMore(k, n, effectAt, (chance - k / n) * step) : null };
      const t = rateAt(k, n, effectAt);
      register(check, t.at, t.atScale);
    }
    const g = { chance, lines: members.map((e) => e.line.id), hits: n, crits: k, ...check };
    testOf.set(g, testOf.get(check));
    groups.push(g);
    for (const e of members) { e.group = g; e.line.group = chance; }
  }
  // Each line's own verdict, at the bar's confidence: the halves and the
  // rate that answers for it (its group's, else its own).
  for (const e of pending) {
    const { line } = e;
    const rateCheck = e.group ?? e.crit ?? null;
    const shared = !!e.group && e.group.lines.length > 1;
    const rateMet = !rateCheck || rateCheck.verdict === 'met';
    if (e.kind === 'exact') {
      line.verdict = line.halves.some((h) => !h.exact) || rateCheck?.verdict === 'off' ? 'off' : rateMet ? 'met' : 'unsettled';
      line.more = line.verdict === 'unsettled' && !shared ? rateCheck?.more ?? null : null;
      if (line.verdict === 'unsettled' && shared) line.by = 'crit group';
    } else if (e.kind === 'halves') {
      line.verdict = e.parts.some((x) => x.verdict === 'off') || rateCheck?.verdict === 'off' ? 'off'
        : e.parts.every((x) => x.verdict === 'met') && rateMet ? 'met' : 'unsettled';
      if (line.verdict === 'unsettled') {
        // In hits of the line, the same mix: what settles each half not
        // settled, and the rate where it is the line's own.
        const need = e.parts.filter((x) => x.verdict !== 'met').map((x) => (x.more == null ? null : Math.ceil((x.more * line.hits) / x.hits)));
        if (!shared && rateCheck && !rateMet) need.push(rateCheck.more ?? null);
        line.more = need.length && !need.includes(null) ? Math.max(...need) : null;
        if (shared && !rateMet && !need.length) line.by = 'crit group';
      }
    }
  }
  // Every priced hit together: the capture's own hits at the model's hit as
  // the log would read it - but for the lines left out (above), named. Where
  // every line priced is left out, it holds no hit: no figure, no interval,
  // and not met.
  let perHit = null;
  if (used.length || leftOut.length) {
    const hits = used.reduce((s, u) => s + u.n, 0);
    const D = used.reduce((s, u) => s + u.live, 0);
    const P = used.reduce((s, u) => s + u.model, 0);
    const varD = used.reduce((s, u) => s + u.n * u.sd * u.sd, 0);
    const rel = D > 0 ? P / D - 1 : null;
    const seRel = D > 0 ? (P / (D * D)) * Math.sqrt(varD) : 0;
    const df = hits - used.length;
    // (The lift's doubt of every line held by its mean, together: each such
    // hit's ceiling is fixed, so they can all lean one way.)
    const w = D > 0 ? used.reduce((s, u) => s + u.slack, 0) / D : 0;
    const m = rel != null ? meanAt(rel, seRel, hits, used.length, w) : null;
    const ci = m && df >= 1 ? m.at(alpha) : null;
    const verdict = ci ? verdictOf(ci[0], ci[1]) : 'unsettled';
    perHit = {
      delta: rel, ci, hits, lines: used.length, ...(w ? { liftDoubt: w } : {}), verdict,
      more: verdict === 'unsettled' && rel != null ? moreFor(hits, seRel, rel, used.length, w) : null,
      leftOut: leftOut.map(({ id, hits: k, why: because }) => ({ id, hits: k, why: because })),
      atRangeEnd: used.filter((u) => u.atRangeEnd).map((u) => u.atRangeEnd),
    };
    if (ci) register(perHit, m.at, m.atScale);
    else if (m) testOf.set(perHit, { atScale: m.atScale, unregistered: true });
  }
  // OFF AT THE BAR'S CONFIDENCE, FOR THE WINDOW. Every test above is its own
  // interval at the bar's confidence, and a window makes some two a line:
  // were each allowed to make the window OFF at 95%, a model exactly right
  // would read OFF in one window of five on the 2026-10-13 Warrior's shape.
  // So the family is held to the confidence together (Holm's step-down): the
  // tests ordered by how far they clear the band (the least `a` at which
  // their interval at 1 - a still clears it), the strongest of `family` is
  // OFF only if it clears at 1 - (1 - confidence) / family, the next at
  // 1 - (1 - confidence) / (family - 1), and so on, stopping at the first
  // that does not. Each line keeps its own verdict at the bar's confidence,
  // for information, and says whether it makes the window OFF.
  const family = tests.length;
  // (The least `a` at which a test's interval clears the band; 1 where it
  // does not clear at the bar's own confidence, so no step can take it.)
  const pOf = (tt) => {
    if (!clears(tt.at(alpha))) return 1;
    let lo = -35;
    let hi = Math.log(alpha);
    if (clears(tt.at(Math.exp(lo)))) return Math.exp(lo);
    for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (clears(tt.at(Math.exp(mid)))) hi = mid; else lo = mid; }
    return Math.exp(hi);
  };
  for (const tt of tests) tt.p = pOf(tt);
  let stepping = true;
  [...tests].sort((x, y) => x.p - y.p).forEach((tt, i) => {
    tt.level = 1 - alpha / (family - i);
    tt.offAtWindow = stepping && tt.p <= alpha / (family - i);
    if (!tt.offAtWindow) stepping = false;
  });
  for (const [obj, tt] of testOf) {
    if (tt.unregistered) continue;
    obj.offAtWindow = tt.offAtWindow;
    obj.level = tt.level;
  }
  const t = cmp?.totals ?? {};
  const coverage = t.coverage == null ? null : { value: t.coverage, missingShare: 1 - t.coverage, met: 1 - t.coverage <= bar + 1e-12 };
  const counts = { met: 0, off: 0, unsettled: 0 };
  for (const l of lines) if (l.verdict) counts[l.verdict]++;
  // Off for its hit (an exact half that is not the logged value, a mean or a
  // half's mean OFF at the window), and off for its rate (a rate the model
  // holds at 0 or 1 broken, or its own check OFF at the window).
  const hitOff = (l) => (l.kind === 'exact' ? l.halves.some((h) => !h.exact)
    : l.kind === 'halves' ? l.halves.some((h) => h.offAtWindow === true)
      : l.kind === 'mean' ? l.offAtWindow === true : false);
  const rateOff = (l) => !!l.crit && (l.crit.structural ? l.crit.verdict === 'off' : l.crit.offAtWindow === true);
  const offLines = lines.filter(hitOff);
  const critOff = lines.filter(rateOff);
  for (const l of lines) if (l.verdict != null) l.offAtWindow = hitOff(l) || rateOff(l);
  // (A group of one is its line's own check, said with the line.)
  const groupOff = groups.filter((g) => g.lines.length > 1 && g.offAtWindow === true);
  const at = (lv) => `${(100 * lv).toFixed(lv >= 0.9995 ? 2 : 1)}%`;
  const why = [];
  // (A per-hit figure that holds no hit is said by its open lines, below.)
  if (perHit && perHit.lines && perHit.verdict !== 'met') {
    why.push(`per hit ${pct(perHit.delta)}${perHit.ci ? ` (${Math.round(confidence * 100)}% interval ${pct(perHit.ci[0])} .. ${pct(perHit.ci[1])})` : ''} `
      + (perHit.offAtWindow ? `is outside ±${(100 * bar).toFixed(1)}%`
        : perHit.verdict === 'off' ? `is outside ±${(100 * bar).toFixed(1)}% at ${Math.round(confidence * 100)}% but not at the window's ${at(perHit.level)}: not settled`
          : `is not settled inside ±${(100 * bar).toFixed(1)}%`));
  }
  if (coverage && !coverage.met) why.push(`${pct(coverage.missingShare).slice(1)} of the damage recorded is MISSING`);
  if ((t.phantom ?? 0) > 0) why.push(`${t.phantom} line${t.phantom === 1 ? ' is' : 's are'} PHANTOM`);
  if (offLines.length) why.push(`${offLines.length} line${offLines.length === 1 ? ' is' : 's are'} off: ${offLines.map((l) => l.id).join(', ')}`);
  // Each line whose crit roll is off, by name and with its numbers: the cause
  // is the crit chance (the rating's conversion, or a crit buff's state mix),
  // not the hit's formula.
  for (const l of critOff) {
    const c = l.crit;
    why.push(`crit rate off: ${l.id} ${rate(c.live)} (${rate(c.ci[0])} .. ${rate(c.ci[1])}) of ${l.hits} hit${l.hits === 1 ? '' : 's'} vs model `
      + (c.modelRange ? `${rate(c.modelRange[0])} .. ${rate(c.modelRange[1])} (its fight's mix)` : rate(c.model))
      + (c.structural ? ` - ${c.model === 0 ? 'a line the model never crits, logged critting' : 'a line the model always crits, logged ordinary'}` : ''));
  }
  // ...each crit group off, or not settled.
  const groupSaid = (g) => `${g.lines.length === 1 ? g.lines[0] : `the ${g.lines.length} lines at ${rate(g.chance)} together`} ${rate(g.live)} `
    + `(${rate(g.ci[0])} .. ${rate(g.ci[1])}) of ${g.hits.toLocaleString()} hit${g.hits === 1 ? '' : 's'} vs model ${rate(g.chance)}`;
  for (const g of groupOff) why.push(`crit rate off: ${groupSaid(g)}`);
  for (const g of groups.filter((x) => x.verdict !== 'met' && !(x.offAtWindow === true))) {
    why.push(`crit rate not settled: ${groupSaid(g)}, ${pct(g.effectCi[0])} .. ${pct(g.effectCi[1])} on the hit`
      + (g.verdict === 'off' ? ` - outside ±${(100 * bar).toFixed(1)}% at ${Math.round(confidence * 100)}%, not at the window's ${at(g.level)}`
        : g.more != null ? ` - about ${g.more.toLocaleString()} more hits settle it` : ''));
  }
  // THE LINES LEFT OPEN: a line not settled at the bar's confidence (or off
  // there but not at the window's) beyond what its crit group answers for -
  // a half's mean, a line's mean, a mix of states, its own crit rate where it
  // has no group. A met window leaves them no more than `openOfBand` of the
  // band's share of its priced damage TOGETHER (half: at that share even
  // lines wholly wrong, 100% off, move the window by half the band) - a line
  // left unsettled is a formula nobody has checked, and under that share it
  // is named, not hidden. (Shares are of every line priced, the ones left
  // out of the per-hit figure included.)
  const priced = [...used, ...leftOut].reduce((s, u) => s + u.live, 0);
  const liveOf = new Map((cmp?.rows ?? []).map((r) => [r.id, r.liveDamage ?? 0]));
  const openShare = ACCURACY_BAR.openOfBand * bar;
  const openOf = (e) => {
    const l = e.line;
    const own = !e.group && l.crit && !l.crit.structural && l.crit.verdict !== 'met' ? [l.crit] : [];
    const parts = e.kind === 'halves' ? e.parts.filter((x) => x.verdict !== 'met')
      : e.kind === 'mean' || e.kind === 'states' ? (l.verdict !== 'met' ? [l] : []) : [];
    return [...parts, ...own];
  };
  const opened = pending.map((e) => ({ e, parts: openOf(e) })).filter((x) => x.parts.length && !x.e.line.offAtWindow);
  const open = opened.map(({ e, parts }) => {
    const l = e.line;
    return {
      id: l.id, kind: l.kind, share: priced > 0 ? (liveOf.get(l.id) ?? 0) / priced : 0, delta: l.delta ?? null, ci: l.ci ?? null, more: l.more ?? null,
      ...(l.states ? { states: l.states } : {}), ...(parts.every((x) => x === l.crit) ? { by: 'crit rate' } : {}),
      ...(parts.some((x) => x.verdict === 'off') ? { offAt95: true } : {}),
    };
  }).sort((a, b) => b.share - a.share);
  const openTotal = open.reduce((s, o) => s + o.share, 0);
  if (openTotal > openShare + 1e-12) {
    why.push(`${open.length} unsettled line${open.length === 1 ? ' holds' : 's hold'} ${(100 * openTotal).toFixed(1)}% of the priced damage`
      + `${open.length === 1 ? '' : ' together'}, more than the ${(100 * openShare).toFixed(1)}% a met window leaves to lines it has not settled: `
      + open.map((o) => `${o.id} (${(100 * o.share).toFixed(1)}%`
        + (o.by ? ', its crit rate' : o.delta != null ? `, ${pct(o.delta)}` : '')
        + (o.offAt95 ? `, off at ${Math.round(confidence * 100)}% but not at the window's level` : o.more != null ? `, about ${o.more.toLocaleString()} more hits`
          : o.states ? ', a mix of states' : '') + ')').join(', '));
  }
  const offNow = offLines.length || critOff.length || groupOff.length || perHit?.offAtWindow === true || (coverage && !coverage.met) || (t.phantom ?? 0) > 0;
  const judged = !perHit ? null
    : offNow ? 'off'
      : perHit.verdict === 'met' && groups.every((g) => g.verdict === 'met') && openTotal <= openShare + 1e-12 ? 'met' : 'unsettled';
  // HOW MANY MORE HITS SETTLE IT: the least scale-up of the window's own mix
  // (its lines' hits in the same proportions, the same means and spreads)
  // after which every test that keeps it from met settles - the per-hit
  // figure, each crit group, and enough of the open lines that what stays
  // open holds no more than the open share. A test whose point is inside the
  // band settles when its interval at the bar's confidence is; one whose
  // point is outside settles when it clears the band at the strongest Holm
  // level, where it makes the window OFF - and with it the window (below).
  // Null where no count does: a mix of states, or a point on the band's edge.
  const scaleOf = (obj) => {
    const tt = testOf.get(obj);
    if (!tt) return Infinity;
    if (tt.offAtWindow) return 1;
    const point = obj.delta ?? obj.effect ?? null;
    if (point == null || !(Math.abs(Math.abs(point) - bar) > 1e-12)) return Infinity;
    return Math.abs(point) > bar ? scaleToSettle(tt, alpha / Math.max(1, family), true) : scaleToSettle(tt, alpha);
  };
  let more = null;
  let moreWhy = null;
  if (judged === 'unsettled') {
    // [what, the scale that settles it]
    const need = [];
    if (perHit.lines && perHit.verdict !== 'met') need.push(['every priced hit together', scaleOf(perHit)]);
    for (const g of groups) if (g.verdict !== 'met') need.push([`the crit rate at ${rate(g.chance)}`, scaleOf(g)]);
    const byLine = opened.map(({ e, parts }) => ({
      id: e.line.id, share: priced > 0 ? (liveOf.get(e.line.id) ?? 0) / priced : 0,
      k: e.kind === 'states' || (e.kind === 'mean' && e.states) || parts.some((x) => x.states === 'model') ? Infinity : Math.max(...parts.map(scaleOf)),
    })).sort((a, b) => b.k - a.k);
    // The open lines the scale must settle, most stubborn first, until what
    // stays open is under the open share.
    let left = 0;
    for (const x of byLine) {
      if (left + x.share <= openShare + 1e-12) { left += x.share; continue; }
      need.push([x.id, x.k]);
    }
    // A TEST WHOSE POINT IS OUTSIDE THE BAND settles the window by itself:
    // at the scale where it clears the band at the strongest Holm level the
    // window reads OFF, whatever stays open - a mix of states included. So
    // where one does at a finite scale, the least such is the window's count
    // (`off`, with `offBy` the test), not the most stubborn test's.
    const tested = [];
    if (perHit.lines) tested.push(['every priced hit together', perHit]);
    for (const g of groups) tested.push([`the crit rate at ${rate(g.chance)}`, g]);
    for (const e of pending) {
      const id = e.line.id;
      if (e.kind === 'halves') for (const x of e.parts) tested.push([`${id}'s ${x.half} hits`, x]);
      else if (e.kind === 'mean' || e.kind === 'states') tested.push([id, e.line]);
      if (e.crit && !e.crit.structural) tested.push([`${id}'s crit rate`, e.crit]);
    }
    const offBy = tested.map(([what, obj]) => {
      const point = obj.delta ?? obj.effect ?? null;
      return [what, point != null && Math.abs(point) > bar + 1e-12 ? scaleOf(obj) : Infinity];
    }).filter(([, k]) => Number.isFinite(k)).sort((a, b) => a[1] - b[1])[0] ?? null;
    const K = offBy ? Math.max(1, offBy[1]) : Math.max(1, ...need.map(([, k]) => k));
    if (Number.isFinite(K)) {
      // (The window's every priced hit, the lines left out included: it is
      // its own mix that is scaled.)
      const hits = [...used.map((u) => u.n), ...leftOut.map((u) => u.hits)].reduce((s, k) => s + k, 0);
      more = { hits: Math.max(1, Math.ceil(hits * (K - 1))), scale: K, ...(offBy ? { off: true, offBy: offBy[0] } : {}) };
    } else {
      moreWhy = `no count of hits in the same mix settles ${need.filter(([, k]) => !Number.isFinite(k)).map(([what]) => what).join(', ')}: `
        + 'a mix of states, the ceiling\'s unknown lift, or a figure on the band\'s edge - '
        + (asPlayed ? `${mixAsPlayed}, so ${mixSettledBy}, settles a mix` : '--replay or a one-state window settles a mix');
    }
  }
  // Whether the window can be judged at all (ACCURACY_BAR, "a window is
  // JUDGED only where it can be"), each reason with a code a judge routes by:
  // 'era' and 'span' and 'builds' to a fresh session, 'rotation' to the same
  // window again with --replay.
  const unjudged = [];
  const unjudgedBy = [];
  if (window) {
    if (window.onThisBuild !== true) {
      unjudged.push(window.onThisBuild === false ? 'it was recorded on another build, and a delta there can be the patch\'s'
        : 'which build it was recorded on cannot be told, and a delta there can be a patch\'s');
      unjudgedBy.push('era');
    }
    if (window.mixed) {
      unjudged.push(`it is not one fight - ${window.stretches ?? 'several'} stretches of play, not played alike - and a delta there is the mix of states before it is a formula`);
      unjudgedBy.push('span');
    }
    if (window.builds?.length) {
      unjudged.push(`it mixes builds (${window.builds.map((b) => `#${b}`).join(', ')} stand inside it), and a row dealt under another is not evidence about this one`);
      unjudgedBy.push('builds');
    }
    // WHO PLAYED THE FIGHT. Only a window the model played as it was played -
    // its recorded presses replayed, or nothing pressed and the chain alone -
    // holds each line's mean to the window's own mix of states. Otherwise the
    // model played a rotation of its own and every mean is that rotation's mix.
    if (window.played === 'model') {
      unjudged.push(window.pressesLogged === false
        ? 'the log records no press, so the model played its own rotation: each line\'s mean is that rotation\'s mix of states (buffs, stacks, armed presses, a ramp over --fight), not the window\'s, and only a window whose presses are recorded can be replayed'
        : 'the model played its own rotation of what the window pressed, not the window\'s presses: each line\'s mean is that rotation\'s mix of states (buffs, stacks, armed presses, a ramp over --fight); --replay plays the window\'s own');
      unjudgedBy.push('rotation');
    }
  }
  const verdict = judged && unjudged.length ? 'unjudged' : judged;
  // What rolls, as it was read (rollingTypes), and said where it was not.
  const rollsRead = rolling ? (rolling.indices ? { read: true, indices: rolling.indices, from: rolling.from ?? null } : { read: false, why: rolling.why ?? null }) : null;
  const notes = rollsRead && !rollsRead.read
    ? [`what rolls could not be read - ${rollsRead.why}: no line is held exactly, and each is held by its mean at no less than the roll's spread`] : [];
  return {
    bar: { perHit: bar, confidence, provisional: bar === ACCURACY_BAR.perHit && confidence === ACCURACY_BAR.confidence ? ACCURACY_BAR.provisional : false },
    lines, groups, perHit, coverage, phantom: t.phantom ?? 0, counts,
    // The family OFF is held to: how many tests, and the level of its first step.
    tests: family, offLevel: family ? 1 - alpha / family : null,
    open, openShare, openTotal, more, ...(moreWhy ? { moreWhy } : {}), verdict,
    ...(verdict === 'unjudged' ? { wouldBe: judged } : {}), unjudged, unjudgedBy,
    why: [...unjudged.map((u) => `not judged: ${u}`), ...why],
    rolls: rollsRead, notes,
  };
}

// --- the size a window of this shape needs, on a model exactly right ---------------------
// `more` is read off the window's own point estimates: a line whose point sits
// near the band's edge needs a count no session reaches, so on a small window
// it is a poor planning figure (Emsey's 2026-10-13 shape at 1,665 hits: a
// median scale of about 600). ACCURACY_BAR.metAt is the figure a session wants
// - the size at which a model exactly right reads met in `confidence` of
// windows - but fitted by simulation to that one shape. This is the same
// simulation on the window's OWN shape: each line the judge prices, with its
// hits, its halves, its crit chance and whether it rolls, drawn as the game
// would deal it were the model right, at a handful of sizes, each judged by
// judgeLines as verify judges the window (one fight, on this build, played as
// it was: what makes a window unjudged is the window's, not its shape's).
//
// A hit, drawn: it crits at the model's rate (`modelCritRate`); its half is
// the model's mean for it, or - where the model's fight booked the half over
// several values (its range) - its range's low or high end, weighted to the
// half's mean (two states at the extremes: the widest spread that range and
// mean allow, so the figure errs high); a line that rolls (`rolls` true) rolls
// by ±`rollRange`, uniform; the log writes the ceiling, or the hundredth on a
// fractional stream. Where what rolls was not read (`rolls` null) a line is
// drawn unrolled and judged, as the window is, as one that may roll. Each
// size is drawn from the same seed, so the figure is the same on every run.
//
//   cmp        what compare() returned (only each priced row's hits, its
//              model fields and its stream are read - not what it logged)
//   bar, confidence, rolls, rollRange   as judgeLines takes them
//   trials     windows drawn at each size (200)
//   maxScale   the largest size tried, in times this window's hits (4,096)
//
// Returns { hits, scale, met, trials, seed, sizes: [[scale, met share], ...],
// assumed } - `scale` the least size tried (to within about a tenth) at which
// at least `confidence` of the windows read met, `hits` that many of this
// window's priced hits, `met` the share there - or { hits: null, scale: null,
// why, ... } where no size up to `maxScale` does (a line in a mix of states
// over the open share, or one whose lift's doubt is wider than the band), or
// null where the window prices no line.
export function metAtOf(cmp, { bar = ACCURACY_BAR.perHit, confidence = ACCURACY_BAR.confidence, rolls = () => false, rollRange = 0, trials = 200, maxScale = 4096 } = {}) {
  const seed0 = 20261013;
  let seed = seed0;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed + 0.5) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
  const binomial = (n, p) => {
    if (!(p > 0)) return 0;
    if (!(p < 1)) return n;
    if (n * p * (1 - p) > 25) return Math.min(n, Math.max(0, Math.round(n * p + Math.sqrt(n * p * (1 - p)) * gauss())));
    if (n <= 2000) { let k = 0; for (let i = 0; i < n; i++) if (rnd() < p) k++; return k; }
    // (Few of many: the count by inverting its distribution.)
    const q = p < 0.5 ? p : 1 - p;
    const u = rnd();
    let k = 0;
    let pk = (1 - q) ** n;
    let cum = pk;
    while (cum < u && k < n) { pk *= ((n - k) / (k + 1)) * (q / (1 - q)); k++; cum += pk; }
    return p < 0.5 ? k : n - k;
  };
  // Each priced row as judgeLines takes it (BOTH, no pool, a hit and a model
  // figure), with each half's logged value as a distribution.
  const priced = (cmp?.rows ?? []).filter((r) => r.status === 'BOTH' && !r.globalPool && r.liveHits > 0 && r.modelMean != null && r.liveMean > 0);
  if (!priced.length) return null;
  const shapes = priced.map((r) => {
    const whole = r.liveIntegrality === 1;
    const atLog = (v) => (whole ? Math.ceil(v - 1e-6) : Math.floor(v * 100 + 0.5));
    const unit = whole ? 1 : 0.01;
    const roll = rolls(r.skill ?? r.id) === true ? rollRange : 0;
    const pm = typeof r.modelCritRate === 'number' && r.modelCritRate >= 0 && r.modelCritRate <= 1 && r.modelCrit != null ? r.modelCritRate : 0;
    // [value in the log's units, probability] of one logged hit of a half.
    const logged = (mean, lo, hi) => {
      const states = lo != null && hi != null && atLog(lo) !== atLog(hi) && hi > lo
        ? [[lo, 1 - Math.min(1, Math.max(0, (mean - lo) / (hi - lo)))], [hi, Math.min(1, Math.max(0, (mean - lo) / (hi - lo)))]] : [[mean, 1]];
      const out = new Map();
      for (const [v, w] of states) {
        if (!(w > 0)) continue;
        if (!(roll > 0) || !(v > 0)) { out.set(atLog(v), (out.get(atLog(v)) ?? 0) + w); continue; }
        // The roll, u uniform on [1 - roll, 1 + roll]: the share of it each
        // logged value takes (the ceiling's step, or the hundredth's).
        const a = 1 - roll;
        const b = 1 + roll;
        for (let j = atLog(v * a); j <= atLog(v * b); j++) {
          const [from, to] = whole ? [(j - 1) / v, j / v] : [(j - 0.5) / (100 * v), (j + 0.5) / (100 * v)];
          const len = Math.min(b, to) - Math.max(a, from);
          if (len > 0) out.set(j, (out.get(j) ?? 0) + (w * len) / (b - a));
        }
      }
      const vals = [...out.keys()].sort((x, y) => x - y);
      const total = vals.reduce((s, v) => s + out.get(v), 0);
      let c = 0;
      const cdf = vals.map((v) => { c += out.get(v) / total; return c; });
      const mu = vals.reduce((s, v) => s + v * out.get(v), 0) / total;
      const sd = Math.sqrt(Math.max(0, vals.reduce((s, v) => s + (v - mu) ** 2 * out.get(v), 0) / total));
      return { vals: vals.map((v) => v * unit), cdf, mu: mu * unit, sd: sd * unit };
    };
    return {
      r, pm,
      nc: pm < 1 ? logged(r.modelNonCrit ?? r.modelMean, r.modelNonCritMin, r.modelNonCritMax) : null,
      c: pm > 0 ? logged(r.modelCrit, r.modelCritMin, r.modelCritMax) : null,
    };
  });
  // A half's `m` hits, drawn: one by one up to 256, past that by their mean's
  // own distribution (its spread is the distribution's, its ends the ends).
  const halfOf = (d, m) => {
    if (!d || m <= 0) return null;
    if (d.vals.length === 1) return { hits: m, mean: d.vals[0], sd: m > 1 ? 0 : null, min: d.vals[0], max: d.vals[0] };
    if (m > 256) return { hits: m, mean: d.mu + (d.sd / Math.sqrt(m)) * gauss(), sd: d.sd, min: d.vals[0], max: d.vals[d.vals.length - 1] };
    let s = 0;
    let s2 = 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < m; i++) {
      // (The first value whose cumulative share reaches the draw.)
      const u = rnd();
      let a = 0;
      let b = d.cdf.length - 1;
      while (a < b) { const mid = (a + b) >> 1; if (d.cdf[mid] < u) a = mid + 1; else b = mid; }
      const x = d.vals[a];
      s += x;
      s2 += x * x;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    const mean = s / m;
    return { hits: m, mean, sd: m > 1 ? Math.sqrt(Math.max(0, (s2 - m * mean * mean) / (m - 1))) : null, min: lo, max: hi };
  };
  const windowAt = (scale) => ({
    totals: { coverage: 1, phantom: 0 },
    rows: shapes.map(({ r, pm, nc, c }) => {
      const n = Math.max(1, Math.round(r.liveHits * scale));
      const k = binomial(n, pm);
      const o = halfOf(nc, n - k);
      const x = halfOf(c, k);
      const total = (o ? o.hits * o.mean : 0) + (x ? x.hits * x.mean : 0);
      const mean = total / n;
      const ss = [o, x].filter(Boolean).reduce((s, h) => s + (h.hits - 1) * (h.sd ?? 0) ** 2 + h.hits * (h.mean - mean) ** 2, 0);
      return {
        ...r, liveHits: n, liveDamage: total, liveMean: mean, liveSd: n > 1 ? Math.sqrt(ss / (n - 1)) : null,
        liveNonCrit: o?.mean ?? null, liveNonCritSd: o?.sd ?? null, liveNonCritHits: o?.hits ?? 0, liveNonCritMin: o?.min ?? null, liveNonCritMax: o?.max ?? null,
        liveCritMean: x?.mean ?? null, liveCritSd: x?.sd ?? null, liveCritHits: x?.hits ?? 0, liveCritMin: x?.min ?? null, liveCritMax: x?.max ?? null,
      };
    }),
  });
  // (What the first window drawn at the last size said, for a figure that is
  // never reached.)
  let lastWhy = [];
  const shareAt = (scale) => {
    seed = seed0;
    let met = 0;
    for (let i = 0; i < trials; i++) {
      const j = judgeLines(windowAt(scale), { bar, confidence, rolls, rollRange });
      if (j.verdict === 'met') met++;
      if (i === 0) lastWhy = j.why;
    }
    return met / trials;
  };
  const sizes = [];
  const at = (scale) => { const s = shareAt(scale); sizes.push([scale, s]); return s; };
  const hitsOf = (scale) => Math.round(priced.reduce((s, r) => s + r.liveHits, 0) * scale);
  const assumed = 'a model exactly right: each line drawn at its model halves, crit chance and roll, logged as the log writes it, '
    + `${trials} windows at each size, from one seed`;
  let lo = null;
  let hi = null;
  for (let s = 1; s <= maxScale; s *= 2) {
    if (at(s) >= confidence) { hi = s; break; }
    lo = s;
  }
  if (hi == null) {
    return { hits: null, scale: null, met: null, trials, seed: seed0, sizes, assumed,
      why: `no size up to ${maxScale.toLocaleString()} times this window's reads met in ${Math.round(100 * confidence)}% of windows of its shape on a model exactly right`
        + (lastWhy.length ? ` - at ${maxScale.toLocaleString()} times, a window drawn reads: ${lastWhy.join('; ')}` : '') };
  }
  // (Between the last size short of it and the first that reads it: three
  // halvings of the ratio, to within about a tenth.)
  if (lo != null) {
    for (let i = 0; i < 3; i++) {
      const mid = Math.sqrt(lo * hi);
      if (at(mid) >= confidence) hi = mid; else lo = mid;
    }
  }
  const met = sizes.find(([s]) => s === hi)[1];
  return { hits: hitsOf(hi), scale: hi, met, trials, seed: seed0, sizes, assumed };
}

// --- two gear sets, one target: the difference, held to the model's ----------------------
// A session that tries gear on the dummy measures one set, then another, on the
// same character and the same target - and what the bench is for is saying
// which is better, and by how much. A model with one uniform bias still ranks
// them right, so the comparison that matters is the DIFFERENCE: what the hits
// moved by from window A to window B, measured, against what the model says
// the change of build moves them by.
//
//   a, b        two ledgers `bench verify --json` wrote (rows with both sides,
//               each with its spread and its `bar`)
//   bar         the band the gap is held to, a fraction: the same per-hit band
//               (provisional, ACCURACY_BAR), in points of the difference
//
// Per hit, so how often each line lands - the rotation, the clock - is not in
// it: the lines both windows priced, each weighed by its hits in the two
// together (a fixed basket, so a window that pressed one skill more does not
// read as a bigger hit), the capture's means against the model's (lifted as
// PER-HIT is), B over A. The measured ratio's interval is from both windows'
// spreads (the log of the ratio, with t at the smaller window's count less
// its lines). The gap is predicted minus measured, so positive is the model
// claiming more of a change than happened; it is met when its interval is
// inside the band. Each shared line is said the same way, for the one whose
// response to the gear is off; a line in one window only is named and left
// out. Damage a second is said beside it with no interval - each window's
// clock is its own.
//
// And a difference is JUDGED only where both windows are: each ledger says
// whether its own window could be judged (judgeLines `accuracy.unjudged` -
// recorded on another build, not one fight, another build standing inside
// it, and whatever reason the single judge gives), and the pair takes those
// reasons as its own, each marked as A's or B's. Then its verdict is
// 'unjudged', with what the difference would read (`wouldBe`) - never met,
// never off: a gear swap inside window A is exactly another build standing
// inside it. The reasons are read, not the window's verdict, which is null
// where nothing was priced.
//
// Returns { refuse } when the two cannot be compared - another character,
// another target, other game data, a ledger with no spread in it (written
// before verify recorded one), or one with no judgement of its window
// (written before verify judged one) - else { a, b, index, lines, onlyA,
// onlyB, dps, bar, notes }, the index with `verdict`, `unjudged` (the two
// windows' reasons) and, when unjudged, `wouldBe`.
export function pairLedgers(a, b, { bar = ACCURACY_BAR.perHit, confidence = ACCURACY_BAR.confidence } = {}) {
  const shape = (x) => x && typeof x === 'object' && Array.isArray(x.rows) && x.target && x.totals;
  if (!shape(a) || !shape(b)) return { refuse: 'a ledger is what `bench verify --json` writes, with its rows, its target and its totals - one of these is not' };
  if (a.character !== b.character) return { refuse: `the two windows are of two characters (${a.character}, ${b.character}): a paired difference is one character in two builds` };
  if ((a.target.filter ?? null) !== (b.target.filter ?? null) || (a.target.pricedAs ?? null) !== (b.target.pricedAs ?? null)) {
    return {
      refuse: `the two windows are on two targets (${a.target.filter ?? 'every target'} priced as ${a.target.pricedAs ?? 'the default'}, `
        + `${b.target.filter ?? 'every target'} priced as ${b.target.pricedAs ?? 'the default'}): a paired difference is two builds on one target`,
    };
  }
  if (!a.game?.cdbSha || a.game.cdbSha !== b.game?.cdbSha) {
    return { refuse: 'the two ledgers were not priced on the same game data (game.cdbSha): the model\'s difference has to come from one model - run verify on both windows again here' };
  }
  const priced = (x) => new Map(x.rows.filter((r) => r.status === 'BOTH' && !r.globalPool && r.liveHits > 0 && r.modelMean != null && r.liveMean > 0).map((r) => [r.id, r]));
  const A = priced(a);
  const B = priced(b);
  // The spread a row was judged by (with a rolled line's floor), else the
  // window's own; a ledger written before verify recorded one has neither.
  if ([...A.values(), ...B.values()].some((r) => !('liveSd' in r))) {
    return { refuse: 'a ledger carries no spread for its rows - it was written before verify recorded one: run verify --json on that window again' };
  }
  // Each window's own judgement of whether it can be judged (above).
  if (!Array.isArray(a.accuracy?.unjudged) || !Array.isArray(b.accuracy?.unjudged)) {
    return { refuse: 'a ledger carries no judgement of its window (accuracy.unjudged) - it was written before verify judged whether a window can be judged: run verify --json on that window again' };
  }
  const unjudged = [...a.accuracy.unjudged.map((u) => `A: ${u}`), ...b.accuracy.unjudged.map((u) => `B: ${u}`)];
  // ...with their codes, by ledger: a ledger whose model played its own
  // rotation ('rotation') is the window to run again with --replay.
  const by = { A: a.accuracy.unjudgedBy ?? [], B: b.accuracy.unjudgedBy ?? [] };
  const spreadOf = (r) => (Number.isFinite(r.bar?.sd) ? r.bar.sd : Number.isFinite(r.liveSd) ? r.liveSd : 0);
  const shared = [...A.keys()].filter((id) => B.has(id));
  const p = 1 - (1 - confidence) / 2;
  const target = (r) => r.modelMean + (r.logLift ?? 0);
  const lines = [];
  let LA = 0, LB = 0, MA = 0, MB = 0, VA = 0, VB = 0;
  for (const id of shared) {
    const ra = A.get(id);
    const rb = B.get(id);
    const w = ra.liveHits + rb.liveHits;
    const sa = spreadOf(ra);
    const sb = spreadOf(rb);
    LA += w * ra.liveMean; LB += w * rb.liveMean;
    MA += w * target(ra); MB += w * target(rb);
    VA += (w * w * sa * sa) / ra.liveHits; VB += (w * w * sb * sb) / rb.liveHits;
    const measured = rb.liveMean / ra.liveMean - 1;
    const se = Math.sqrt((sa * sa) / (ra.liveHits * ra.liveMean ** 2) + (sb * sb) / (rb.liveHits * rb.liveMean ** 2));
    const df = Math.min(ra.liveHits, rb.liveHits) - 1;
    const q = df >= 1 ? tQuantile(p, df) : null;
    const ci = q != null ? [Math.exp(Math.log(1 + measured) - q * se) - 1, Math.exp(Math.log(1 + measured) + q * se) - 1] : null;
    const predicted = target(rb) / target(ra) - 1;
    lines.push({ id, hitsA: ra.liveHits, hitsB: rb.liveHits, measured, ci, predicted, gap: predicted - measured });
  }
  const hitsA = shared.reduce((n, id) => n + A.get(id).liveHits, 0);
  const hitsB = shared.reduce((n, id) => n + B.get(id).liveHits, 0);
  let index = null;
  if (shared.length && LA > 0 && LB > 0) {
    const measured = LB / LA - 1;
    const predicted = MB / MA - 1;
    const se = Math.sqrt(VA / (LA * LA) + VB / (LB * LB));
    const df = Math.min(hitsA, hitsB) - shared.length;
    const q = df >= 1 ? tQuantile(p, df) : null;
    const ci = q != null ? [Math.exp(Math.log(1 + measured) - q * se) - 1, Math.exp(Math.log(1 + measured) + q * se) - 1] : null;
    const gap = predicted - measured;
    const gapCi = ci ? [predicted - ci[1], predicted - ci[0]] : null;
    const judged = !gapCi ? 'unsettled' : gapCi[0] >= -bar && gapCi[1] <= bar ? 'met' : gapCi[0] > bar || gapCi[1] < -bar ? 'off' : 'unsettled';
    // How many times the hits of each window settle it, by the same
    // arithmetic (the half-width falls with the root of the count) - kept
    // where the difference is not judged, as the single window keeps its own.
    let more = null;
    const edge = Math.abs(Math.abs(gap) - bar);
    if (judged === 'unsettled' && se > 0 && edge > 1e-9) {
      const halfAt = (k) => tQuantile(p, Math.max(1, Math.floor(Math.min(hitsA, hitsB) * k) - shared.length)) * (se / Math.sqrt(k)) * (1 + measured);
      let k = 1;
      while (k < 1e9 && !(halfAt(k) < edge)) k *= 1.05;
      more = { a: Math.ceil(hitsA * (k - 1)), b: Math.ceil(hitsB * (k - 1)) };
    }
    // Not judged where either window is not (above).
    const verdict = unjudged.length ? 'unjudged' : judged;
    index = {
      measured, ci, predicted, gap, gapCi, verdict, ...(verdict === 'unjudged' ? { wouldBe: judged } : {}), unjudged,
      ...(by.A.length || by.B.length ? { unjudgedBy: by } : {}),
      more, lines: shared.length, hitsA, hitsB,
    };
  }
  const rateOf = (x) => x.totals?.rate ?? null;
  const ra = rateOf(a);
  const rb = rateOf(b);
  // (A window recorded on another build says so in its own reasons, above.)
  const notes = [];
  if ((a.level ?? null) !== (b.level ?? null)) notes.push(`the two builds are of two levels (${a.level}, ${b.level}): the difference is the level's too`);
  return {
    a: { character: a.character, level: a.level, snapshot: a.snapshot?.index ?? null, windows: a.windows ?? null },
    b: { character: b.character, level: b.level, snapshot: b.snapshot?.index ?? null, windows: b.windows ?? null },
    target: { filter: a.target.filter ?? null, pricedAs: a.target.pricedAs ?? null },
    bar: { perHit: bar, confidence, provisional: bar === ACCURACY_BAR.perHit && confidence === ACCURACY_BAR.confidence ? ACCURACY_BAR.provisional : false },
    index, lines,
    onlyA: [...A.keys()].filter((id) => !B.has(id)),
    onlyB: [...B.keys()].filter((id) => !A.has(id)),
    dps: ra && rb && ra.liveDps > 0 && a.modelDps > 0
      ? { measured: rb.liveDps / ra.liveDps - 1, predicted: b.modelDps / a.modelDps - 1 } : null,
    notes,
  };
}
