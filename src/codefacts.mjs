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
// A stacking status's per-stack value is the fifth. $HSkill.getStackFactor
// multiplies the value of an effect of a running Status that is a DoT, or
// that carries the ScaleWithStacks flag, by the status's stacks: as is on
// builds 26297974 and 26954612 (getStackFactor@21965 ops 17-20 on the
// former, HSkill.hx L131), and on build 27062809 first through its
// instigator's flattenAtbScaling - a ceiling on a hero
// (ent.Hero.flattenAtbScaling@13373, Hero.hx L1607), a floor on any other
// unit (ent.GameObject.flattenAtbScaling@12557, GameObject.hx L659) - and
// as is only where the status has no instigator (getStackFactor@3818 ops
// 17-50, HSkill.hx L136). The same build calls it before the spread
// division where the earlier ones called it last ($HSkill.getStepEffectVal@3820
// op 147, ahead of ops 149-166), so a spread status's whole is what is
// rounded there.
//
// A charge's spend is the sixth. st.skill.Skill.doConsumeCharge takes one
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

/**
 * The facts this process has read, by install, for another thread to start
 * from (`seedCodeFacts`): plain data, a few kilobytes, where the parse they
 * were read off is three hundred megabytes of objects.
 */
export function codeFactsRead() {
  return [...cache];
}
/** Facts another thread read off the same files (`codeFactsRead`), taken as read here. */
export function seedCodeFacts(entries) {
  for (const [key, facts] of entries ?? []) if (!cache.has(key)) cache.set(key, facts);
}

// Every fact this module reads, off one parse of the install's hlboot.dat:
// {gear, scaling, unitMerge, tooltip, stackFactor, charge}, each {read: true, ...} or {read: false, why}.
function factsOf(game) {
  const none = (why) => ({
    gear: { read: false, why }, scaling: { read: false, why }, unitMerge: { read: false, why }, tooltip: { read: false, why },
    stackFactor: { read: false, why }, charge: { read: false, why },
  });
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
      stackFactor: readStackFactor(code),
      charge: { ...readChargeSpend(code), ...readResetFloor(code) },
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

// The class a register holds, through a ref, a null or a packed wrapper.
function objTypeOf(code, tIdx) {
  let t = code.types?.[tIdx];
  while (t && (t.kind === 14 || t.kind === 19 || t.kind === 22)) t = code.types[t.type];
  return t ?? null;
}
// A method a class answers to, by name: its own proto or the nearest
// ancestor's, the override a call on an instance of that class runs.
function methodOf(code, className, method) {
  let t = code.types.find((x) => (x.kind === 11 || x.kind === 21) && x.name === className);
  for (let hops = 0; t && hops < 16; hops++, t = t.super >= 0 ? code.types[t.super] : null) {
    const p = (t.protos ?? []).find((x) => x.name === method);
    if (p) return p;
  }
  return null;
}
// What a flattenAtbScaling body rounds with: 'ceil', 'floor' or 'round' by
// the one native it calls, or null when it is not that shape.
function roundingOf(code, findex) {
  const f = code.byFindex.get(findex);
  if (!f) return null;
  const natives = new Map(code.natives.map((n) => [n.findex, `${n.lib}.${n.name}`]));
  const called = f.ops.filter((o) => /^Call[0-4N]$/.test(o.op)).map((o) => natives.get(o.args[1]) ?? null);
  if (called.length !== 1) return null;
  return { 'std.math_ceil': 'ceil', 'std.math_floor': 'floor', 'std.math_round': 'round' }[called[0]] ?? null;
}

/**
 * What this install's $HSkill.getStackFactor does to a stacking status's
 * value before it multiplies it by the stacks, read off its ops (the
 * function found by its NAME, the method by the name its receiver's class
 * gives the slot):
 *
 *   flatten       false where the value is multiplied as is; true where it
 *                 goes first through the instigator's flattenAtbScaling
 *   hero, other   then what that method rounds with on a hero and on any
 *                 other unit ('ceil', 'floor' or 'round'), each read off the
 *                 override the class answers to
 *   beforeSpread  whether $HSkill.getStepEffectVal calls getStackFactor
 *                 before its spread division (the last getExpectedTicks
 *                 call), so that a spread status's whole is what is rounded
 *   at            the functions, name@findex on this build
 */
function readStackFactor(code) {
  const none = (why) => ({ read: false, why });
  const name = '$HSkill.getStackFactor';
  const f = code.functions.find((x) => code.nameOf(x.findex) === name);
  if (!f) return none(`the compiled code holds no function named ${name}`);
  if (!fieldsRead(code, f.findex).has('stacks')) return none(`${name}@${f.findex} reads no stacks`);
  const slotName = (o) => {
    for (let t = objTypeOf(code, f.regs[o.extra[0]]), hops = 0; t && hops < 16; hops++, t = t.super >= 0 ? code.types[t.super] : null) {
      const p = (t.protos ?? []).find((x) => x.pindex === o.args[1]);
      if (p) return p.name;
    }
    return null;
  };
  const flatten = f.ops.some((o) => o.op === 'CallMethod' && slotName(o) === 'flattenAtbScaling');
  const valName = '$HSkill.getStepEffectVal';
  const v = code.functions.find((x) => code.nameOf(x.findex) === valName);
  if (!v) return none(`the compiled code holds no function named ${valName}`);
  const callAt = v.ops.findIndex((o) => /^Call[0-4N]$/.test(o.op) && o.args[1] === f.findex);
  if (callAt < 0) return none(`${valName}@${v.findex} does not call ${name}@${f.findex}`);
  let ticksAt = -1;
  v.ops.forEach((o, i) => {
    if (o.op !== 'CallMethod') return;
    for (let t = objTypeOf(code, v.regs[o.extra[0]]), hops = 0; t && hops < 16; hops++, t = t.super >= 0 ? code.types[t.super] : null) {
      const p = (t.protos ?? []).find((x) => x.pindex === o.args[1]);
      if (p) { if (p.name === 'getExpectedTicks') ticksAt = i; break; }
    }
  });
  const at = `${name}@${f.findex}, called at op ${callAt} of ${valName}@${v.findex}`;
  if (!flatten) return { read: true, flatten: false, hero: null, other: null, beforeSpread: callAt < ticksAt, at };
  const heroM = methodOf(code, 'ent.Hero', 'flattenAtbScaling');
  const otherM = methodOf(code, 'ent.GameObject', 'flattenAtbScaling');
  if (!heroM || !otherM) return none(`${name}@${f.findex} calls flattenAtbScaling, and ent.Hero or ent.GameObject answers to no method of that name`);
  const hero = roundingOf(code, heroM.findex), other = roundingOf(code, otherM.findex);
  if (!hero || !other) return none(`${name}@${f.findex} calls flattenAtbScaling, and ${code.nameOf(hero ? otherM.findex : heroM.findex)} is not one call to a rounding native`);
  return {
    read: true, flatten: true, hero, other, beforeSpread: callAt < ticksAt,
    at: `${at}; ${code.nameOf(heroM.findex)}@${heroM.findex} (${hero}), ${code.nameOf(otherM.findex)}@${otherM.findex} (${other})`,
  };
}

/**
 * What this install's getStackFactor does to a stacking status's value
 * before the stack multiply (see `readStackFactor`).
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, flatten, hero, other, beforeSpread, at} | {read: false, why}
 */
export function stackFactorCodeFacts(game) {
  return factsOf(game).stackFactor;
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
 * Whether this install's st.skill.Skill.resetCooldown drops what had
 * recharged of the next charge, read off its listing (the function found by
 * its NAME): it writes charges + 1, held to maxCharges, through set_charges -
 * floored first (std.math_floor) up to build 27147161
 * (Skill.resetCooldown@16793 ops 2-4), as it stands on build 27478629
 * (Skill.resetCooldown@16902). So a skill that still lacks a charge after the
 * reset - Fire Blast (Book_Start_Skill2) at two charges, both spent - goes
 * on recharging from where it was on the later build, and from nothing on the
 * earlier ones; a skill the reset fills is full either way.
 *
 *   resetFloors   true, false, or null where the code is not read
 */
function readResetFloor(code) {
  const name = 'st.skill.Skill.resetCooldown';
  const f = code.functions.find((x) => code.nameOf(x.findex) === name);
  if (!f) return { resetFloors: null };
  const text = disasm(code, f.findex);
  const write = text.search(/st\.skill\.Skill\.set_charges@/);
  if (write < 0 || !/this\.maxCharges/.test(text.slice(0, write))) return { resetFloors: null };
  return { resetFloors: /math_floor/.test(text.slice(0, write)), resetAt: `${name}@${f.findex}` };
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
 * When this install's charge spend keeps the charge a reset handed back, and
 * whether a reset drops what had recharged of the next (`readResetFloor`)
 * during the press (see `readChargeSpend`).
 *
 * @param game  the install directory (cdb.meta.game), or null
 * @returns {read: true, flag: string | null, serverSpends: boolean, at} | {read: false, why}
 */
export function chargeCodeFacts(game) {
  return factsOf(game).charge;
}
