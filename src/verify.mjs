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
// A signed delta is always model MINUS capture, so a positive number means the
// model is claiming too much. The signs are what make the rows add up into a
// ledger instead of a list of complaints.
// ---------------------------------------------------------------------------

import { damageReduction } from './model.mjs';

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
//               veteranLabel, heroicLabel, overread } - see below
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
// nothing wrong in any formula. No capture row names the difficulty, so the
// model stays where the level alone puts it (the Normal rows at MaxLevel,
// which is Veteran exactly), the ledger opens by saying that this was a
// choice and what the other one costs, and `--price-as <unit>@heroic` or
// `@veteran` is how the reader makes it instead.
// `difficulty` carries what that takes: MaxLevel, the highest level Normal
// puts the unit at (null when that is the striker's own), whether its heroic
// armour differs, both labels, and the per-hit overread of pricing a Heroic
// window as Veteran. A unit whose own row already stands at MaxLevel is the
// same question with Normal in it too, and is asked the same way.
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
  const undecided = atMax && difficulty.heroicDiffers === true;
  const pct = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
  return {
    name: filter, level: logged.mode,
    difficulty: !undecided ? null : aboveRow ? 'veteran-or-heroic' : 'heroic-or-not',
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
      ].join('\n')
      : null,
    levelNote: `the target stands at level ${logged.mode}, where the capture logged it on ${share}`
      + (aboveRow && !undecided
        ? ` - above its row's level (${difficulty.normalTop}), so Veteran or Heroic, which read the same armour rows for this unit`
        : '')
      + (heroLevel != null && logged.mode !== heroLevel
        ? `. If that was a rift, the pool is built at YOUR level (${heroLevel}) instead: --price-as ${who}@scaled`
        : ''),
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
// after it - see below), and how many `fights` the schedule was played through.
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
  const seq = presses.map((p) => ({ t: p.t, id: p.id, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}) })).sort((a, b) => a.t - b.t);
  let cutAtSilence = false;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i].t - seq[i - 1].t > silence) { seq.length = i; cutAtSilence = true; break; }
  }
  const fight = !seq.length ? null
    : asked > 0 && !cutAtSilence ? asked : seq[seq.length - 1].t + tail;
  // A press at or after the bell is not in the fight.
  let beyond = 0;
  while (seq.length && fight !== null && seq[seq.length - 1].t >= fight) { seq.length--; beyond++; }
  const tally = { total: seq.length, replayed: 0, notReady: 0, unknown: 0, pressedLate: 0, beyond, cut: { voided: 0, kept: 0, cast: 0 }, fights: 0,
    // ...and the same two counts by the skill pressed, so a refusal can be
    // traced to the row it fell on: { id: count }.
    notReadyBy: {}, unknownBy: {},
    // ...and of the replayed ones, those the fight took on cooldown its
    // rolls could still have handed back by then (sim.mjs `slackOn`: the
    // press says they came), by the skill pressed.
    rollsRead: 0, rollsReadBy: {} };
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
  // ...and the unit it was made at, where the recording names one.
  policy.lastAwayUnit = () => (cursor > 0 && seq[cursor - 1].away === true ? seq[cursor - 1].unit ?? null : null);
  // Until when the fight stands still at its opening (see `opens`).
  policy.opensAt = () => (opens > 0 ? opens : 0);
  // ...and what it is, for a fight about to start a swing that press falls
  // inside (sim.mjs, "a recorded press inside this swing"): { t, id } or null.
  policy.peek = () => (cursor < seq.length ? seq[cursor] : null);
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
    tally.cut = { voided: 0, kept: 0, cast: 0 };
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
    // the same for its critical ones. A row folded from several lines has
    // one only when every line it was folded from does - half a
    // decomposition is not a smaller truth, it is a wrong mean.
    const split = l.split ? { ...l.split } : null;
    // The same id can also appear as both an active and a triggered line; the
    // capture cannot tell those apart either, so neither may we.
    if (prev) {
      prev.hits += hits;
      prev.damage += damage;
      if (prev.split && split) {
        for (const k of ['ncDamage', 'ncHits', 'cDamage', 'cHits']) prev.split[k] += split[k];
      } else prev.split = null;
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
  const modelTotal = [...model.values()].reduce((s, m) => s + m.damage, 0);
  const recorded = [...live.values()].reduce((s, g) => s + g.total, 0);
  const carriedDamage = [...live].reduce((s, [id, g]) => s + (isCarried(id) ? g.total : 0), 0);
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
      const status = isCarried(id) ? 'CARRIED-IN' : 'MISSING';
      rows.push({
        id, name: id, status, ...(skillOf.get(id) ?? {}),
        modelHits: 0, modelDamage: 0, modelShare: 0,
        liveHits: c.hits, liveDamage: c.total,
        // (A carried-in row is outside the total the shares are of.)
        liveShare: status === 'MISSING' && liveTotal ? c.total / liveTotal : 0,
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
    const liveNonCrit = c.nonCrit?.mean ?? null;
    const liveCritMean = c.crit?.mean ?? null;
    // Share is already a fraction, so its delta is a difference in percentage
    // points rather than a ratio - a skill at 2% claimed as 4% is 2pp out, and
    // calling that "+100%" would rank it above things that matter more.
    const shareDelta = modelShare - liveShare;

    rows.push({
      id, name: m.name, status: 'BOTH',
      // One affinity of a skill the capture logs under several (see the top).
      ...(skillOf.get(id) ?? {}),
      modelHits: m.hits, modelDamage: m.damage, modelMean, modelShare,
      // Which script-played steps were folded into this row, so a reader can
      // see that the model's hit count is a cast plus its riders.
      parts: m.parts,
      liveHits: c.hits, liveDamage: c.total, liveMean: c.mean, liveShare,
      liveCrit: c.critRate, liveP05: c.p05, liveP95: c.p95,
      // The split: ordinary hits and critical ones apart, on both sides.
      modelNonCrit, modelCrit, modelCritRate,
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
    });
  }

  // Worst first, but coverage holes above tuning errors: an unmodelled skill is
  // a bigger problem than a mispriced one, however small its share. A skill the
  // player simply did not press sorts below everything - it is a note about the
  // rotation, not about the model - and so does one carried into the window,
  // which is a note about where the window was cut.
  const rank = (r) => (r.status === 'MISSING' ? 3 : r.status === 'PHANTOM' ? 2
    : r.status === 'NOT-PRESSED' ? 0 : r.status === 'CARRIED-IN' ? 0.5 : 1);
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
      // The share of what the game actually did that the model has any line
      // for. This is the number that belongs next to a dps figure: a model
      // explaining 78% of observed damage should never print three digits of
      // precision on the other 22%.
      coverage: liveTotal
        ? both.reduce((s, r) => s + r.liveDamage, 0) / liveTotal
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
        presses: x.raw.map((p) => ({ t: (p.ts - start) / 1000, id: p.id, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}) })).sort((a, b) => a.t - b.t),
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
  for (const x of fights) for (const p of x.presses) presses.push({ t: sec(x.from) + p.t, id: p.id, inst: x.instance, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}) });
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
    presses: presses.map((p) => ({ t: p.t, id: p.id, ...(p.away ? { away: true, ...(p.unit != null ? { unit: p.unit } : {}) } : {}) })),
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

// ...and the replay tallies of many fights (replaySchedule's `tally`), added.
export function addTallies(tallies = []) {
  const out = { total: 0, replayed: 0, notReady: 0, unknown: 0, pressedLate: 0, beyond: 0, cut: { voided: 0, kept: 0, cast: 0 }, fights: 0, notReadyBy: {}, unknownBy: {}, rollsRead: 0, rollsReadBy: {} };
  for (const t of tallies) {
    for (const k of ['total', 'replayed', 'notReady', 'unknown', 'pressedLate', 'beyond', 'fights', 'rollsRead']) out[k] += t?.[k] ?? 0;
    out.cut.voided += t?.cut?.voided ?? 0; out.cut.kept += t?.cut?.kept ?? 0; out.cut.cast += t?.cut?.cast ?? 0;
    for (const k of ['notReadyBy', 'unknownBy', 'rollsReadBy']) for (const [id, n] of Object.entries(t?.[k] ?? {})) out[k][id] = (out[k][id] ?? 0) + n;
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
