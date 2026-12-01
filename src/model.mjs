// ---------------------------------------------------------------------------
// model.mjs - the stat engine.
//
// Everything here was read out of the game's own compiled code (hlboot.dat
// ships HashLink bytecode - v6 since build 25782799, v4 before - with full
// debug info), not inferred from the shape of the data. Each formula carries
// the function it came from as `name@findex`, the form `bench update` scans
// and re-anchors, and its source line, so a future patch can be re-checked
// against the same place.
//
// The four load-bearing facts:
//
//   1. One function drives every stat curve in the game
//      ($HAttributes.getAtbLevelScaling@21639, src/const/HAttributes.hx:15-24):
//
//         budget(L, min, max) = min * (max/min) ^ ((L-1) / (EarlyMaxLevel-1))
//
//      with EarlyMaxLevel = 50, taken from the `constant` sheet - never
//      hardcoded, because the level cap is 25 today and will move.
//
//   2. Rating -> percent (ent.Unit.getAtbScaling@4880,
//      src/ent/Unit.hx:1398):
//
//         contribution = (rating / budget(L, min, max)) * target
//
//      and the `scale` field sitting next to it is NEVER READ on this path.
//      CritChanceRating's scale of 0.1 and FervorRating's 0.05 are dead data;
//      a naive `scale * rating` is off by about 7.5x. Because min and max are
//      the level-1 and level-50 rating budgets, a full budget yields exactly
//      `target` percentage points at any level - rating is exactly linear at
//      a fixed level, and loses (1000/150)^(1/49) ~= 3.8% of its value per
//      level gained.
//
//   3. Armor and MagicArmor bypass their authored start/end entirely. The
//      same function hardcodes those two attribute indices (ops 8-15) and
//      returns the algebraic inverse of the mitigation formula instead
//      ($HAttributes.getResistanceLevelScaling@21638):
//
//         resistFor(L, red) = red * (a + b*L) / (1 - red)
//
//      with [a,b] = ResistanceScalableReductionFormula = [385, 100], and
//      `red` the mean of the character's aptitudes' props.armorReduction.
//      So armor is authored as design intent ("this class takes 40% less"),
//      not as a number. Interpolating the authored Armor columns instead is
//      wrong at every level except 1 and 50.
//
//   4. Composition (ent.Unit.atb@4875, src/ent/Unit.hx:1344; the same program
//      as ent.Unit.atb@12901 on build 27062809, Unit.hx:1548):
//
//         atb = (stored + scaling + flat) * (modAdd * modMul)
//
//      Nothing ever writes a computed value back into storage, which is why
//      the promoted per-attribute fields in memory read zero for gear-derived
//      stats: they are the stored layer, not the sheet.
// ---------------------------------------------------------------------------

import { gearCodeFacts, scalingCodeFacts, unitMergeCodeFacts, tooltipCodeFacts, stackFactorCodeFacts } from './codefacts.mjs';

export const STAT_GROUPS = ['primary', 'vitality', 'armor', 'ratings'];

// --- the universal curve ---------------------------------------------------

// $HAttributes.getAtbLevelScaling@21639. Returns 0 for the degenerate row the
// game also guards against (min ~ 0 with max 0, ops 16-21), so an unauthored
// budget contributes nothing rather than producing NaN.
export function budget(level, min, max, maxLevel) {
  if (min == null || max == null) return 0;
  if (Math.abs(min) < 1e-10 && max === 0) return 0;
  if (Math.abs(min) < 1e-10) return 0;
  const step = Math.pow(max / min, 1 / (maxLevel - 1));
  return min * Math.pow(step, level - 1);
}

// $HAttributes.getResistanceLevelScaling@21638 - the inverse of the mitigation
// curve, used as the Armor/MagicArmor budget.
export function resistForReduction(level, red, [a, b]) {
  if (!(red > 0) || red >= 1) return 0;
  return (red * (a + b * level)) / (1 - red);
}

// ent.GameObject.getAffinityDamageReduction@4582
// (src/ent/GameObject.hx:862-916). Note the level is the ATTACKER's, the flat
// affinity reductions are added to the resulting fraction rather than to the
// resist pool, and the result is floored at 0 but never capped at 1.
//
// The pool is reduced TWICE, by two levers that never meet:
//
//   ops 133-147  resist *= (1 - clamp(hit.armorIgnore, 0, 1))       [physical]
//   ops  80- 95  resist *= (1 - clamp(hit.magicArmorIgnore, 0, 1))  [magic]
//   ops 259-263  resist *= (1 - clamp(pen, 0, 100) / 100)
//
// The first two are mutually exclusive - `isMagic` at op 75 and `isPhysical`
// at op 127 select one branch per hit - so any single hit takes exactly one
// ignore multiply and then the penetration multiply.
//
// Folding `ignore` into `pen` cannot express this. Additively the model
// computes (1 - a - b) where the game computes (1 - a)(1 - b), which
// OVERSTATES damage whenever both are non-zero, and the two clamps are
// independent: clamping the SUM lets a large pen mask an out-of-range ignore.
// The forms agree exactly when either term is zero, which is why every
// calibration to date could have passed - no captured build had an
// armorIgnore source live.
export function damageReduction({
  resist, penetrationPct, attackerLevel, flatReduction = 0, ignoreRatio = 0, formula,
}) {
  const [a, b] = formula;
  const pen = Math.min(100, Math.max(0, penetrationPct ?? 0));
  const ignore = Math.min(1, Math.max(0, ignoreRatio ?? 0));
  const r = (resist ?? 0) * (1 - ignore) * (1 - pen / 100);
  let red = r / (r + a + b * attackerLevel);
  red += flatReduction;
  return Math.max(0, red);
}

// --- the attribute table ---------------------------------------------------

// One row per `attribute`, with its flags decoded and its scaling operators
// resolved through cdb.customTypes. Also a dependency order: an attribute is
// evaluated only after every attribute it scales from. The sheet order
// happens to already be valid, but relying on that is how a patch breaks you
// silently, so the order is computed.
function buildAttributeTable(cdb) {
  const rows = cdb.lines('attribute');
  const flagNames = cdb.enumValues('attribute', 'flags');
  const byId = new Map();
  const attrs = rows.map((r, index) => {
    const flags = new Set(flagNames.filter((_, i) => ((r.flags ?? 0) >> i) & 1));
    const scaling = (r.scaling ?? []).map((s) => ({
      from: s.attribute,
      scale: s.scale ?? 0,
      op: cdb.custom('AttributeOperator', s.scalingOperator) ?? { case: 'Flat', args: {} },
    }));
    const a = {
      id: r.id,
      index,
      flags,
      isRating: flags.has('Rating'),
      isPercent: flags.has('Percent'),
      isResource: flags.has('Resource'),
      roundUp: flags.has('RoundUp'),
      negativeAllowed: flags.has('NegativeAllowed'),
      defVal: r.defVal ?? null,
      maxAtb: r.maxAtb ?? null,
      scaling,
    };
    byId.set(r.id, a);
    return a;
  });

  // Topological order over the scaling graph. A cycle would be a data bug;
  // report it by name rather than hanging or producing garbage.
  const order = [];
  const state = new Map(); // id -> 0 visiting, 1 done
  const visit = (a, stack) => {
    const st = state.get(a.id);
    if (st === 1) return;
    if (st === 0) throw new Error(`attribute scaling cycle: ${[...stack, a.id].join(' -> ')}`);
    state.set(a.id, 0);
    for (const s of a.scaling) {
      const dep = byId.get(s.from);
      if (dep) visit(dep, [...stack, a.id]);
    }
    state.set(a.id, 1);
    order.push(a);
  };
  for (const a of attrs) visit(a, []);

  return { attrs, byId, order };
}

// --- how a modifier composes with another of its kind ----------------------

/**
 * The `affix` sheet says how each modifier stacks, in a column nothing read.
 * `affix.stack` is an `AffixStacking` custom type:
 *
 *   TAttribute_Flat       (none)            additive
 *   TAttribute_ARatio     (none)            additive, into the modAdd sum
 *   TAttribute_MRatio     Multiplicative    the multiplier COMPOUNDS, and it
 *                                           REPLACES rather than adds: a
 *                                           DamageTakenModifier of 0.6 means
 *                                           "you take 60% of what you would",
 *                                           i.e. a 40% reduction
 *   TAttribute_MRatioMin  Min(base: 1)      the STRONGEST applies and they do
 *                                           NOT compound - two 30% slows are a
 *                                           30% slow, not 51%
 *
 * Two readings were wrong before this was read. `catalog.applyAffixes` composed
 * a multiplicative affix as `cur * (1 + v)` while `engine.applyAffix` composed
 * the same ref as `cur * v`, so the same row meant different things depending on
 * whether it arrived on an item or in a status; and `MRatioMin` was treated as
 * `MRatio` everywhere, which compounds eight slow rows that the sheet says take
 * the minimum. Neither is live today - no equippable or augment carries a
 * multiplicative affix and every MRatioMin row targets MoveSpeedFactor, which
 * nothing here scores - so this changes no number. It stops the day one is
 * authored from being a silent factor-of-two.
 *
 * WHERE THE GAME FOLDS THEM. One function folds every application of a kind
 * into one number, and it is one program on every build the bench prices
 * (one body shape): ent.AffixManager.aggregateAfxVals@7225 on build 26297974,
 * ent.AffixManager.aggregateAfxVals@19463 on build 27062809. Ops 0-16 start
 * the fold by the row's AffixStacking - Additive at 0, Multiplicative at 1,
 * Min and Max at their own `base` - and ops 34-50 fold each application's
 * value in: the sum, the product, the smaller, the larger. An empty list is
 * that start, the kind's default.
 *
 * What build 27062809 moved is what gathers the list, not the fold. On build
 * 26297974 the read gathers it every time: ent.GameObject.getAfxVal@4577
 * (build 26297974) ops 72-85 hand it the applications that
 * ent.AffixManager.getAffectingApps@7234 (build 26297974) ops 31-193 keep -
 * those whose context matches the query's on every field the query sets -
 * and an attribute's query sets only its target, the Attribute kind and the
 * attribute's index, leaving source and second target all ones
 * (_HAffixes.$AfxContext_Impl_.reload@21792 ops 0-89, build 26297974).
 * On build 27062809 ent.GameObject.getAfxVal@12544 (build 27062809) ops 10-14
 * pass the kind and the target's index plus one to
 * ent.AffixManager.getAfxVal@19468 (build 27062809), which returns the value
 * cached for that kind and target (ops 0-21), else the kind's default
 * (ops 22-25). ent.AffixManager.refreshValTargetCache@19466 (build 27062809)
 * fills the slot (ops 0-7) with the fold of the applications
 * ent.AffixManager.getAffectingApps@19476 (build 27062809) keeps, those whose
 * target index is the one asked (ops 27-34), and
 * ent.AffixManager.addRawApplication@19472 (build 27062809) op 96 and
 * ent.AffixManager.removeByUID@19473 (build 27062809) op 50 refresh the slot
 * of the application they add or remove. An application's target index is
 * its target row's index plus one. Every TAttribute row targets an
 * attribute, so on both builds an attribute's value is the fold of exactly
 * the applications that target it, whatever their source: the same rule.
 */
function buildAffixRules(cdb) {
  const stacking = new Map();
  for (const a of cdb.lines('affix')) {
    stacking.set(a.id, a.stack ? cdb.custom('AffixStacking', a.stack) : null);
  }

  // Which of the three modifier accumulators a row feeds. Only these four of
  // the `affix` rows (twelve on build 26297974, thirteen since build 26954612
  // added CCImune) target an attribute at all; the rest are invulnerability,
  // crowd-control immunity, inventory size, craft chances and internal markers.
  const KIND = {
    TAttribute_Flat: 'flat',
    TAttribute_ARatio: 'addRatio',
    TAttribute_MRatio: 'mulRatio',
    TAttribute_MRatioMin: 'mulRatio',
  };

  /** Fold one multiplicative value into whatever is already there. */
  // MRatio and MRatioMin are TWO channels, not one fold: atbValModMul@4874
  // ops 36-46 (build 26297974) aggregate kind 2 (product, from 1) and kind 3
  // (min, from its base) separately and MULTIPLY the two results; on build
  // 27062809 ent.Unit.atbValModMul@12900 does the same at ops 13-21 (kind 2
  // read at op 16, kind 3 at op 20, their product at op 21), each kind's
  // value read from the per-target cache above rather than gathered there.
  // One order-dependent accumulator gets a mixed chain wrong - MRatio 1.2
  // then MRatioMin 0.5 is 0.6 in the game and was 0.5 here. Every MRatioMin
  // row today targets MoveSpeedFactor, which nothing scores, so the pair
  // costs nothing and is ready the day the channels meet on a scored stat. A
  // pure-Mul chain stays a plain number. The Min channel starts at the row's
  // own `base` (aggregateAfxVals ops 12-16), 1 on every row today.
  function composeMul(ref, current, value) {
    const st = stacking.get(ref);
    if (st?.case === 'Min') {
      const p = typeof current === 'number' ? { mul: current, min: st.args?.base ?? 1 } : { ...current };
      p.min = Math.min(p.min, value);
      return p;
    }
    if (typeof current !== 'number') {
      const p = { ...current };
      if (st?.case === 'Max') p.mul = Math.max(p.mul, value);
      else p.mul *= value;
      return p;
    }
    if (st?.case === 'Max') return Math.max(current, value);
    return current * value;             // Multiplicative, and the default
  }
  // What a composed multiplier is WORTH: the two channels' product.
  const resolveMul = (x) => (x == null ? 1 : typeof x === 'number' ? x : x.mul * x.min);

  /**
   * Scale a modifier by a slot factor (the arsenal's 0.4) or an uptime.
   * An additive value scales directly; a MULTIPLIER cannot - scaling 0.6 by 0.4
   * gives 0.24, which is a far bigger reduction than the affix grants. What a
   * fractional share of a multiplier means is a blend toward 1.
   */
  function scaleValue(ref, value, factor) {
    if (factor === 1) return value;
    return KIND[ref] === 'mulRatio' ? 1 + (value - 1) * factor : value * factor;
  }

  return { stacking, kindOf: (ref) => KIND[ref] ?? null, composeMul, resolveMul, scaleValue };
}

// --- constants -------------------------------------------------------------

// The four numbers the Infusion system runs on, each named by its reader on
// build 25782799:
//
//   Item_InfusionMinRarity  $HInfusion.canBeInfused@21689 ops 12-21
//                           `inf.rarity.index >= Item_InfusionMinRarity.index`
//   Item_InfusionCaps       $HInfusion.getRankFromStacks@21691 ops 4-23
//                           rank = how many caps the piece count reaches
//   Item_InfusionBonusRatio st.item.Gear.getInfusionBonusAffix@9767 ops 35-40
//                           round(ratio x computeAtbScaling(...))
//   Item_PrismaticChance    ent.Hero.makeLootItem@7953 ops 454-463: once a
//                           looted piece that can be infused has its bonus
//                           stat, rollLuck@8178 rolls this for the Prismatic
//                           flag. A LOOT roll, so nothing here prices it; it
//                           has one reader - the audit entry on the bonus
//                           line (engine.mjs), which says what a Prismatic
//                           piece is and how often one drops.
//
// Read TOLERANTLY, unlike every other constant: a data.cdb from before the
// update has none of them, and that is "this build has no Infusion", not "the
// game changed shape". `present` is what every consumer asks first.
function loadInfusionConstants(cdb) {
  const ids = ['Item_InfusionMinRarity', 'Item_InfusionCaps', 'Item_InfusionBonusRatio', 'Item_PrismaticChance'];
  if (!ids.slice(0, 3).every((id) => cdb.has('constant', id))) {
    return { present: false, minRarity: null, caps: [], bonusRatio: 0, prismaticChance: 0 };
  }
  const minRarity = cdb.constant('Item_InfusionMinRarity')?.other?.rarity ?? null;
  if (!minRarity || !cdb.has('rarity', minRarity)) {
    throw new Error('constant Item_InfusionMinRarity names no rarity row - the game changed shape');
  }
  return {
    present: true,
    minRarity,
    // Ascending, because the rank is a COUNT of caps reached and the rule the
    // output prints ("2 more for the next rank") reads them in order.
    caps: cdb.constantFloats('Item_InfusionCaps').slice().sort((a, b) => a - b),
    bonusRatio: cdb.constant('Item_InfusionBonusRatio'),
    prismaticChance: cdb.has('constant', 'Item_PrismaticChance') ? cdb.constant('Item_PrismaticChance') : 0,
  };
}

// The two-aptitude primary rule of this install: `biAptitudesScale` the
// factor (null: halved), and `biAptitudesRead` where that was read -
// {from: 'code', at} off the compiled computeAtbScaling, or {from: 'data',
// why} when the code could not be read and the constant's presence stood in.
function biAptitudesOf(cdb) {
  const authored = cdb.has('constant', 'GearStats_BiAptitudesScale') ? cdb.constant('GearStats_BiAptitudesScale') : null;
  const code = gearCodeFacts(cdb.meta?.game ?? null);
  if (code.read) {
    return { biAptitudesScale: code.biAptitudes ? authored : null, biAptitudesRead: { from: 'code', at: code.at, authored } };
  }
  return { biAptitudesScale: authored, biAptitudesRead: { from: 'data', why: code.why, authored } };
}

// Which item a skill's scaling shares with, read off this install's
// $HSkill.getStepEffectScaling (codefacts.mjs): the item types whose share is
// the weapon ratio, those whose share is 1, and what a WeaponPower entry reads
// where the share is 0. Where the code cannot be read, the live branch's rule
// of November 2026 (build 26297974) stands, said to be one: MainhandWeapon,
// GearTrinket, the sheet's stat.
function itemShareOf(cdb) {
  const code = scalingCodeFacts(cdb.meta?.game ?? null);
  if (code.read) {
    return { weaponTypes: code.weaponTypes, wholeTypes: code.wholeTypes, unheld: code.unheld, read: { from: 'code', at: code.at } };
  }
  return { weaponTypes: ['MainhandWeapon'], wholeTypes: ['GearTrinket'], unheld: 'sheet', read: { from: 'data', why: code.why } };
}

// What the unit merge does with a modifier-only stub's levelMultiplier on
// this install (codefacts.mjs `readUnitMerge`): 'fill' takes the stub's
// only where the parent's row has none, 'replace' lets the stub's win. Where
// the code cannot be read, the live branch's rule of November 2026 (build
// 26297974), 'fill', stands, said to be one.
function unitMergeOf(cdb) {
  const code = unitMergeCodeFacts(cdb.meta?.game ?? null);
  if (code.read) return { stubLevelMultiplier: code.stubLevelMultiplier, read: { from: 'code', at: code.at } };
  return { stubLevelMultiplier: 'fill', read: { from: 'data', why: code.why } };
}

// Which effect kind this install's tooltip puts the damage ratio on
// (codefacts.mjs `readTooltip`), by NAME: null for every effect that
// carries an affinity (build 26297974), 'Damage' where the function tests
// for that kind first (26954612). Where the code cannot be read, the live
// branch's rule stands, said to be one.
function tooltipRatioOf(cdb) {
  const code = tooltipCodeFacts(cdb.meta?.game ?? null);
  if (!code.read) return { kind: null, read: { from: 'data', why: code.why } };
  let names = [];
  try { names = cdb.enumValues('skill@steps@effects', 'effect'); } catch { /* no such column: the index stands unnamed */ }
  const kind = code.damageRatioKind == null ? null : (names[code.damageRatioKind] ?? `#${code.damageRatioKind}`);
  return { kind, read: { from: 'code', at: code.at } };
}

// What this install's getStackFactor does to a stacking status's value before
// the stack multiply (codefacts.mjs `readStackFactor`): `flatten` null where
// it multiplies the value as is (builds 26297974 and 26954612), else how the
// instigator's flattenAtbScaling rounds it - `hero` on a hero, `other` on any
// other unit (27062809: a ceiling and a floor) - and `beforeSpread`, whether
// that runs before the spread division. Where the code cannot be read, the
// live branch's rule of November 2026 (build 26297974), the plain product,
// stands, said to be one.
function stackFlattenOf(cdb) {
  const code = stackFactorCodeFacts(cdb.meta?.game ?? null);
  if (!code.read) return { flatten: null, beforeSpread: false, read: { from: 'data', why: code.why } };
  return {
    flatten: code.flatten ? { hero: code.hero, other: code.other } : null,
    beforeSpread: code.beforeSpread,
    read: { from: 'code', at: code.at },
  };
}

// Constants that are null on a build where the rule they carry does not run.
const MAY_BE_NULL = new Set(['biAptitudesScale']);

export function loadConstants(cdb) {
  return {
    maxLevel: cdb.constant('MaxLevel'),
    earlyMaxLevel: cdb.constant('LevelScalingFormula_EarlyMaxLevel'),
    // The SECOND curve the gear bake runs, on its own bounds, scaling every row
    // an item pays that is not flagged `gearOnly`. See catalog's `contribute`.
    gearStatsBounds: cdb.constantFloats('GearStatsRatio_Scaling_Bounds'),
    // What a PRIMARY line on an item naming exactly two aptitudes is scaled
    // by, in place of halving it (computeAtbScaling, L497-503 on build
    // 26954612), or null where it is halved like every other line. The CODE
    // decides it, not the data: build 26297974 authors the constant at 0.75
    // too and its computeAtbScaling never loads it (codefacts.mjs). The data's
    // word stands only where the code cannot be read.
    ...biAptitudesOf(cdb),
    // Which item types a skill's scaling shares with, and how (itemShareOf).
    itemShare: itemShareOf(cdb),
    // How a unit's modifier-only stat stub merges its levelMultiplier
    // (unitMergeOf), and which effect kind the tooltip's damage ratio is put
    // on (tooltipRatioOf): both read off the install's code.
    unitMerge: unitMergeOf(cdb),
    tooltipDamageRatio: tooltipRatioOf(cdb),
    // ...and what getStackFactor does to a stacking status's value before
    // the stack multiply (stackFlattenOf), read off the install's code too.
    stackFlatten: stackFlattenOf(cdb),
    resistFormula: cdb.constantFloats('ResistanceScalableReductionFormula'),
    gearUpgradeILevelBonus: cdb.constant('Item_GearUpgradeILevelBonus'),
    flawlessILevelBonus: cdb.constant('Item_FlawlessILevelBonus'),
    infusion: loadInfusionConstants(cdb),
    skillRecoveryTime: cdb.constant('Skill_RecoveryTime'),
    attacksRecoveryRatio: cdb.constant('Attacks_RecoveryRatio'),
    comboWindow: cdb.constant('ComboWindow'),
    weaponSkillMaxRank: cdb.constant('WeaponSkill_MaxRank'),
    groupMaxPlayers: cdb.constant('Group_MaxPlayers'),
    weaponAttackRandomRange: cdb.constant('WeaponAttack_RandomRange'),
  };
}

// --- the sheet -------------------------------------------------------------

/**
 * Evaluate every attribute for one character.
 *
 * @param ctx      {attrTable, consts}
 * @param base     Map|object of attribute id -> stored value (unit stats)
 * @param mods     {flat, addRatio, mulRatio} - each attribute id -> number,
 *                 as produced by the gear layer - and `derived`, flat lines
 *                 the game computes from a FINISHED attribute (see below)
 * @param level    character level, used by every Rating denominator
 */
export function computeSheet(ctx, { base, mods, level, force = null }) {
  // A DERIVED FLAT is an affix whose script fills its value from an attribute
  // the owner holds (engine.mjs `regDynVal`: Discipline's PhysicalMastery is
  // half its owner's MagicMastery). The game reads that attribute finished, so
  // the sheet is walked once without them, each is added from the walk, and
  // the sheet is walked again. `{ atb, from, k, op, val }`: the slot's value is
  // k x the finished `from`, and the affix's `val` takes it by `op`
  // (Multiply, Override or Additive, the dynVal's own enum).
  const derived = mods?.derived ?? [];
  if (derived.length) {
    const first = computeSheet(ctx, { base, mods: { ...mods, derived: null }, level, force });
    const flat = new Map(mods.flat ?? []);
    for (const d of derived) {
      const dyn = d.k * (first.get(d.from) ?? 0);
      const v = d.op === 'Override' ? dyn : d.op === 'Additive' ? d.val + dyn : d.val * dyn;
      flat.set(d.atb, (flat.get(d.atb) ?? 0) + v);
    }
    return computeSheet(ctx, { base, mods: { ...mods, flat, derived: null }, level, force });
  }
  const { attrTable, consts } = ctx;
  const out = new Map();
  const flat = mods?.flat ?? new Map();
  const addRatio = mods?.addRatio ?? new Map();
  const mulRatio = mods?.mulRatio ?? new Map();

  for (const a of attrTable.order) {
    // stored: whatever the unit itself carries, else the sheet's default.
    let stored = base.get(a.id);
    if (stored == null) stored = a.defVal ?? 0;

    // scaling: from attributes already resolved this pass.
    let scaled = 0;
    for (const s of a.scaling) {
      const src = out.get(s.from) ?? 0;
      if (s.op.case === 'Rating') {
        const { min, max, target } = s.op.args;
        const denom = budget(level, min, max, consts.earlyMaxLevel);
        if (denom > 0) scaled += (src / denom) * target;
      } else {
        // Flat, and LinearRatio - which no row in this build uses. Treated
        // the same and surfaced by auditModel() rather than guessed silently.
        scaled += src * s.scale;
      }
    }

    const f = flat.get(a.id) ?? 0;
    const mAdd = 1 + (addRatio.get(a.id) ?? 0);
    const mm = mulRatio.get(a.id);
    const mMul = mm == null ? 1 : typeof mm === 'number' ? mm : mm.mul * mm.min;

    let v = (stored + scaled + f) * mAdd * mMul;
    // `RoundUp` is the flag's NAME, not its behaviour on this path. Checked
    // against a real level-25 Warrior with no equipment and no talents, where
    // the level curve is the only thing feeding these:
    //
    //   raw 33.974 -> game 34    ceil 34   round 34   floor 33
    //   raw 28.091 -> game 28    ceil 29   round 28   floor 28
    //   raw 38.211 -> game 38    ceil 39   round 38   floor 38
    //
    // Ceiling matches one of the three, flooring matches two, ROUNDING matches
    // all three - and it is the only rule that can. Ceiling put every primary
    // one point high on a naked character, which then fed CritChance through
    // its 0.014-per-Dexterity-and-Faith scaling and moved the derived stats too.
    if (a.roundUp) v = Math.round(v);
    if (!a.negativeAllowed && v < 0) v = 0;
    // A forced value REPLACES everything - the level curve, the gear, the
    // weapon. It is how a stat profile pins a stat to a stated number so two
    // weapons can be compared on their kits rather than on their stat sticks.
    //
    // It happens INSIDE the topological walk, not afterwards, so everything
    // downstream is computed from the forced number: pin Dexterity and the
    // CritChance that scales off it moves with it. Overriding the finished
    // sheet instead would leave every derived stat quietly disagreeing with
    // the stat it derives from.
    if (force?.has(a.id)) v = force.get(a.id);
    out.set(a.id, v);
  }
  return out;
}

// The naked character: BaseHero's flat values plus the class's own level
// curve, both out of the `unit` sheet. `levelScaling: [{val:20},{val:59}]` is
// the same geometric ramp as everything else, anchored on level 1 and
// EarlyMaxLevel.
export function baseStats(cdb, ctx, unitId, level) {
  const units = cdb.byId('unit');
  const chain = [];
  for (let cur = units.get(unitId); cur; ) {
    chain.push(cur);
    const parent = (cur.inherit ?? [])[0]?.ref;
    cur = parent ? units.get(parent) : null;
  }
  if (!chain.length) throw new Error(`no unit row "${unitId}"`);

  // Parents first, so a subclass row overrides the base.
  const base = new Map();
  for (const u of chain.reverse()) {
    for (const s of u.stats ?? []) {
      if (s.value != null) base.set(s.attribute, s.value);
      const ls = s.levelScaling ?? [];
      if (ls.length >= 2) {
        base.set(s.attribute, budget(level, ls[0].val, ls[1].val, ctx.consts.earlyMaxLevel));
      } else if (ls.length === 1) {
        base.set(s.attribute, ls[0].val);
      }
    }
  }
  return base;
}

// Things the model knows it is assuming. Printed with every result, because a
// coverage note the user can read beats a confident number they cannot check.
export function auditModel(cdb, ctx) {
  const notes = [];
  const ops = new Set();
  for (const a of ctx.attrTable.attrs) for (const s of a.scaling) ops.add(s.op.case);
  if (ops.has('LinearRatio')) {
    notes.push({
      severity: 'warn',
      what: 'AttributeOperator.LinearRatio appears in this build and is modelled as `src * scale`',
      why: 'No row used it when the model was written, so the reading is untested.',
    });
  }

  // The authored Armor budgets agree with props.armorReduction for three of
  // the four classes; the Fighter's authored numbers correspond to 0.35 while
  // its props say 0.40. The runtime uses props, so the model does too.
  for (const apt of cdb.lines('aptitude')) {
    const red = apt.props?.armorReduction;
    if (red == null) continue;
    const armor = (apt.atbScaling ?? []).find((e) => e.endAtb === 'Armor');
    if (!armor) continue;
    const implied = resistForReduction(1, red, ctx.consts.resistFormula);
    if (Math.abs(implied - armor.start) > 1.5) {
      notes.push({
        severity: 'info',
        what: `aptitude ${apt.id}: authored Armor start ${armor.start} implies armorReduction ` +
              `${(armor.start / (armor.start + ctx.consts.resistFormula[0] + ctx.consts.resistFormula[1])).toFixed(3)}, ` +
              `props.armorReduction says ${red}`,
        why: 'The runtime reads props.armorReduction, so that is what the model uses; ' +
             'the authored columns are dead for Armor/MagicArmor.',
      });
    }
  }
  return notes;
}

// One place to build the evaluation context.
export function buildContext(cdb) {
  const consts = loadConstants(cdb);
  for (const [k, v] of Object.entries(consts)) {
    if (v == null && !MAY_BE_NULL.has(k)) throw new Error(`constant ${k} missing from data.cdb - the game changed shape`);
  }
  const attrTable = buildAttributeTable(cdb);
  const affix = buildAffixRules(cdb);
  return { cdb, consts, attrTable, affix };
}
