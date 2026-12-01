// ---------------------------------------------------------------------------
// codefacts.mjs - rules an install's COMPILED code decides and its data does
// not.
//
// Some rules sit in the data on every build and are read by the code on only
// some of them. GearStats_BiAptitudesScale is authored at 0.75 on build
// 26297974 (the live branch of November 2026) and on 26954612 (its test
// branch) alike, and only 26954612's $HItem.computeAtbScaling loads it
// (HItem.hx L497-503: an item naming exactly two aptitudes scales a primary
// line by it); 26297974's divides every line by the aptitude count, the
// primary included (HItem.hx L486-487). Emsey's snapshot on 26297974 says the
// same: every two-aptitude piece she wore paid half a primary, never three
// quarters. So whether the bake scales by it is read here, off the install's
// hlboot.dat - the function found by its NAME, the fact by the field it loads
// - and never off a list of builds.
//
// The item share a skill's scaling takes is the second such rule. Build
// 26954612's $HSkill.getStepEffectScaling (HSkill.hx L213-216) gives the
// weapon ratio to an item whose type is a MainhandWeapon OR an OffhandWeapon -
// a shield is one (Shield > OffhandWeapon > Weapon) - and 1 to a GearTrinket;
// build 26297974's (L212-215) tests MainhandWeapon alone, so a shield's
// skills keep their whole attributes there. And where the share is 0,
// 26954612's code turns a WeaponPower entry into the hero's ACTIVE WEAPON's
// attributes at the whole ratio (L226, L246-248), where 26297974's reads the
// sheet's own WeaponPower stat (L244-250).
//
// The unit merge is the third. $DataCache.initUnits merges a unit's stat
// rows with its parents' through a closure, and where the child's row is a
// modifier-only stub it takes the parent's row and multiplies the
// multipliers. Build 26297974's closure then fills the copy's levelMultiplier
// from the stub only where the parent's is null (DataCache.hx L347-348);
// build 26954612's lets the stub's own replace it (L361-362).
//
// The tooltip's damage ratio is the fourth. $HText.skillEffectValText puts
// the hero's damage ratio of the effect's root affinity on its amount: on
// build 26297974 for any effect that carries an affinity (HText.hx L1462-
// 1463), on build 26954612 only for an effect of the kind it tests first, a
// Damage one (L1468-1469).
//
// A charge's spend is the fifth. st.skill.Skill.doConsumeCharge takes one
// charge off after onTriggerCD, unless a flag says the cooldown was handed
// back since the press started. On builds 26297974 and 26954612 the flag is
// resetCD (Skill.hx L687), set by resetCooldown alone, and its test stands
// on every path: a reset that lands between a press and its spend keeps the
// charge. Build 27062809 renames it cooldownChanged, sets it from
// reduceCooldown too, and tests it only off the simulatingServer branch
// (L691): the server's half - which is how the bench reads every guard on
// that field, the source's isServer (State.hx L19: BaseState.get_isServer@4514
// returns the field alone on 27062809; build 24452851 still compiled it as
// `simulatingServer || Config.server`, in all 492 functions that read the
// field) - spends the charge whatever landed. That reading is the bench's,
// not a measurement: the server's own compile is not shipped.
//
// One parse per hlboot.dat in a process (keyed by its path, size and
// modification time), and only the facts are kept: an engine built a hundred
// times in one run reads the file once.
// ---------------------------------------------------------------------------

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readHlb, fieldsRead, disasm } from './lib/hl.mjs';

const cache = new Map();

// Every fact this module reads, off one parse of the install's hlboot.dat:
// {gear, scaling, unitMerge, tooltip, charge}, each {read: true, ...} or {read: false, why}.
function factsOf(game) {
  const none = (why) => ({ gear: { read: false, why }, scaling: { read: false, why }, unitMerge: { read: false, why }, tooltip: { read: false, why }, charge: { read: false, why } });
  if (!game) return none('no install directory is known for this data');
  const boot = join(game, 'hlboot.dat');
  if (!existsSync(boot)) return none(`hlboot.dat is not in ${game}`);
  const st = statSync(boot);
  const key = `${boot}:${st.size}:${st.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let out;
  try {
    const code = readHlb(boot);
    const fn = code.functions.find((f) => code.nameOf(f.findex) === '$HItem.computeAtbScaling');
    out = {
      gear: fn
        ? { read: true, biAptitudes: fieldsRead(code, fn.findex).has('GearStats_BiAptitudesScale'), at: `$HItem.computeAtbScaling@${fn.findex}` }
        : { read: false, why: 'the compiled code holds no function named $HItem.computeAtbScaling' },
      scaling: readScaling(code),
      unitMerge: readUnitMerge(code),
      tooltip: readTooltip(code),
      charge: readChargeSpend(code),
    };
  } catch (e) {
    out = none(`hlboot.dat could not be parsed (${e.message})`);
  }
  cache.set(key, out);
  return out;
}

/**
 * How this install's $HSkill.getStepEffectScaling prices the item a skill is
 * handed, read off its listing, the function found by its NAME:
 *
 *   weaponTypes   the item types whose share is the weapon ratio: every type
 *                 it hands $HItem.isSameType ahead of its load of
 *                 Const.Skills.WeaponPowerRatio.MainhandWeaponSkill
 *   wholeTypes    the types whose share is 1: those it tests after that load
 *                 and before it asks getStepEffectItemScaling for the flat
 *   unheld        what a WeaponPower entry reads where the share is 0:
 *                 'activeWeapon' where the function asks ent.Hero for its
 *                 active weapon (convertWeaponPowerScaling over THAT weapon's
 *                 aptitudes at the whole ratio, no flat), 'sheet' where it
 *                 does not (the entry falls through to the ordinary read of
 *                 the stat off the sheet)
 *   at            the function, name@findex on this build
 *
 * isSameType walks the type's inherit chain (HItem.hx L69-78), so a type
 * named here covers every type under it.
 */
function readScaling(code) {
  const none = (why) => ({ read: false, why });
  const name = '$HSkill.getStepEffectScaling';
  const f = code.functions.find((x) => code.nameOf(x.findex) === name);
  if (!f) return none(`the compiled code holds no function named ${name}`);
  const text = new Map(code.constants.map((k) => [k.global, code.strings[k.fields[0]]]));
  const regText = new Map();
  const tested = [];
  let ratioAt = -1, flatAt = -1, asksActive = false;
  for (const line of disasm(code, f.findex).split('\n')) {
    const m = /^\s*(\d+): (.*?)(?: ;|$)/.exec(line);
    if (!m) continue;
    const at = Number(m[1]), op = m[2];
    let g;
    if ((g = /^r(\d+) = global@(\d+) :String$/.exec(op))) regText.set(g[1], text.get(Number(g[2])) ?? null);
    else if ((g = /= \$HItem\.isSameType@\d+\(r\d+, r(\d+)\)$/.exec(op))) tested.push({ at, type: regText.get(g[1]) ?? null });
    else if (ratioAt < 0 && /= r\d+\.MainhandWeaponSkill$/.test(op)) ratioAt = at;
    else if (flatAt < 0 && /= \$HSkill\.getStepEffectItemScaling@/.test(op)) flatAt = at;
    if (/ent\.Hero\.get_activeWeapon@/.test(op)) asksActive = true;
  }
  if (ratioAt < 0) return none(`${name}@${f.findex} loads no MainhandWeaponSkill ratio`);
  if (tested.some((t) => !t.type)) return none(`${name}@${f.findex} tests an item type that is not a string constant`);
  const weaponTypes = tested.filter((t) => t.at < ratioAt).map((t) => t.type);
  const wholeTypes = tested.filter((t) => t.at > ratioAt && (flatAt < 0 || t.at < flatAt)).map((t) => t.type);
  if (!weaponTypes.length) return none(`${name}@${f.findex} tests no item type ahead of its weapon ratio`);
  return { read: true, weaponTypes, wholeTypes, unheld: asksActive ? 'activeWeapon' : 'sheet', at: `${name}@${f.findex}` };
}

/**
 * How this install's $DataCache.initUnits merges a modifier-only stub's
 * levelMultiplier, read off the merge closure it builds (the function found
 * by its NAME, the closure by the one closure op in it):
 *
 *   stubLevelMultiplier  'fill' where the closure tests the COPY's
 *                        levelMultiplier first and takes the stub's only
 *                        where it is null; 'replace' where it reads the
 *                        stub's first and writes it whenever it is set
 *   at                   the function and its closure, on this build
 *
 * The branch is the one that writes the copy's multiplier (the product of
 * the two); the first levelMultiplier read after that write is the test.
 */
function readUnitMerge(code) {
  const none = (why) => ({ read: false, why });
  const name = '$DataCache.initUnits';
  const f = code.functions.find((x) => code.nameOf(x.findex) === name);
  if (!f) return none(`the compiled code holds no function named ${name}`);
  const closures = f.ops.filter((o) => o.op === 'InstanceClosure' || o.op === 'StaticClosure');
  if (closures.length !== 1) return none(`${name}@${f.findex} builds ${closures.length} closures, not the one merge closure`);
  const fi = closures[0].args[1];
  let copy = null, rule = null;
  for (const line of disasm(code, fi).split('\n')) {
    const m = /^\s*\d+: (.*?)(?: ;|$)/.exec(line);
    if (!m) continue;
    let g;
    if (copy == null && (g = /^r(\d+)\.multiplier = r\d+$/.exec(m[1]))) copy = g[1];
    else if (copy != null && (g = /^r\d+ = r(\d+)\.levelMultiplier$/.exec(m[1]))) { rule = g[1] === copy ? 'fill' : 'replace'; break; }
  }
  if (!rule) return none(`the merge closure fn@${fi} of ${name}@${f.findex} writes no multiplier followed by a levelMultiplier read`);
  return { read: true, stubLevelMultiplier: rule, at: `${name}@${f.findex}, closure fn@${fi}` };
}

/**
 * Which effects this install's $HText.skillEffectValText puts the damage
 * ratio on, read off its listing (the function found by its NAME):
 *
 *   damageRatioKind  null where the ratio is applied to any effect that
 *                    carries an affinity; else the index, in
 *                    skill@steps@effects.effect, of the one effect kind the
 *                    function tests between reading the affinity and
 *                    walking it to its root
 *   at               the function, name@findex on this build
 */
function readTooltip(code) {
  const none = (why) => ({ read: false, why });
  const name = '$HText.skillEffectValText';
  const f = code.functions.find((x) => code.nameOf(x.findex) === name);
  if (!f) return none(`the compiled code holds no function named ${name}`);
  const ints = new Map();
  let affinityAt = -1, kind = null, effectReg = null;
  for (const line of disasm(code, f.findex).split('\n')) {
    const m = /^\s*(\d+): (.*?)(?: ;|$)/.exec(line);
    if (!m) continue;
    const op = m[2];
    let g;
    if (affinityAt < 0) { if (/= _Data\.\$Skill_steps_effects_Impl_\.get_affinity@/.test(op)) affinityAt = Number(m[1]); continue; }
    if (/= _Data\.\$Affinity_Impl_\.get_parent@/.test(op)) break;
    if ((g = /^r(\d+) = r\d+\.effect$/.exec(op))) effectReg = g[1];
    else if ((g = /^r(\d+) = (-?\d+)$/.exec(op))) ints.set(g[1], Number(g[2]));
    else if (effectReg != null && (g = /^if r(\d+) != r(\d+) -> \d+$/.exec(op)) && (g[1] === effectReg || g[2] === effectReg)) {
      kind = ints.get(g[1] === effectReg ? g[2] : g[1]) ?? null;
      if (kind == null) return none(`${name}@${f.findex} tests the effect kind against a value that is not a constant`);
      break;
    }
  }
  if (affinityAt < 0) return none(`${name}@${f.findex} reads no effect affinity`);
  if (effectReg != null && kind == null) return none(`${name}@${f.findex} reads the effect kind before the affinity's root and tests it in a shape this reader does not take`);
  return { read: true, damageRatioKind: kind, at: `${name}@${f.findex}` };
}

/**
 * When this install's st.skill.Skill.doConsumeCharge keeps the charge a
 * press would spend, read off its listing (the function found by its NAME):
 *
 *   flag          the field whose test skips the spend - a branch on it,
 *                 false, to the charges read that starts the spend - or null
 *                 where nothing skips it
 *   serverSpends  a branch on simulatingServer, true, to that same read: the
 *                 server's half spends the charge whatever the flag says
 *   at            the function, name@findex on this build
 *
 * So a reset that lands between a press and its spend keeps the charge on
 * the server where `flag && !serverSpends` (builds 26297974 and 26954612,
 * resetCD), and never where serverSpends (build 27062809, cooldownChanged).
 */
function readChargeSpend(code) {
  const none = (why) => ({ read: false, why });
  const name = 'st.skill.Skill.doConsumeCharge';
  const f = code.functions.find((x) => code.nameOf(x.findex) === name);
  if (!f) return none(`the compiled code holds no function named ${name}`);
  const ops = [];
  for (const line of disasm(code, f.findex).split('\n')) {
    const m = /^\s*(\d+): (.*?)(?: ;|$)/.exec(line);
    if (m) ops.push({ at: Number(m[1]), op: m[2] });
  }
  // The spend: the charges read that set_charges writes back, one less.
  const write = ops.find((o) => /= st\.skill\.Skill\.set_charges@\d+\(r0, r\d+\)$/.test(o.op));
  const spend = write ? ops.filter((o) => o.at < write.at && /^r\d+ = this\.charges$/.test(o.op)).pop() : null;
  if (!spend) return none(`${name}@${f.findex} writes no charges it read`);
  const held = new Map();
  let flag = null, serverSpends = false;
  for (const { at, op } of ops) {
    if (at >= spend.at) break;
    let g;
    if ((g = /^r(\d+) = this\.(\w+)$/.exec(op))) held.set(g[1], g[2]);
    else if ((g = /^if (!?)r(\d+) -> (\d+)$/.exec(op)) && Number(g[3]) === spend.at) {
      const field = held.get(g[2]);
      if (field === 'simulatingServer' && !g[1]) serverSpends = true;
      else if (field && field !== 'simulatingServer' && g[1]) flag = field;
    }
  }
  return { read: true, flag, serverSpends, at: `${name}@${f.findex}` };
}

/**
 * What the unit merge's compiled closure does with a stub's levelMultiplier
 * on this install (see `readUnitMerge`).
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, stubLevelMultiplier: 'fill' | 'replace', at} | {read: false, why}
 */
export function unitMergeCodeFacts(game) {
  return factsOf(game).unitMerge;
}

/**
 * Which effects this install's tooltip puts the damage ratio on (see
 * `readTooltip`).
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, damageRatioKind: number | null, at} | {read: false, why}
 */
export function tooltipCodeFacts(game) {
  return factsOf(game).tooltip;
}

/**
 * What the gear bake's compiled code does on this install.
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, biAptitudes: boolean, at: string}
 *        | {read: false, why: string}
 *   biAptitudes  computeAtbScaling loads GearStats_BiAptitudesScale
 *   at           the function it was read in, name@findex on this build
 */
export function gearCodeFacts(game) {
  return factsOf(game).gear;
}

/**
 * What this install's step-effect scaling does with the item a skill is
 * handed (see `readScaling`).
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, weaponTypes, wholeTypes, unheld, at} | {read: false, why}
 */
export function scalingCodeFacts(game) {
  return factsOf(game).scaling;
}

/**
 * When this install's charge spend keeps the charge a reset handed back
 * during the press (see `readChargeSpend`).
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, flag: string | null, serverSpends: boolean, at} | {read: false, why}
 */
export function chargeCodeFacts(game) {
  return factsOf(game).charge;
}
