// ---------------------------------------------------------------------------
// played.mjs - what a priced fight was played with, and what it pressed when.
//
// A price is the end of a fight, and the fight is two things a reader asks
// about next: the priority list it walked, and the presses it made. The fight
// writes both down when it is asked to (sim.mjs `trace`, engine.mjs
// `evaluate(..., { trace: true })`): the order it ranked its presses in, and
// the first timeline press by press. This turns that record into what a
// sheet, a saved build and the UI carry - `priorityList` and `timeline` -
// in the game's names. Nothing here plays or prices anything.
//
// THE LIST is the one the fight walked: a hand-written one where the fight was
// handed one (--rotation-file, a saved build's), else the order the fight
// derived for the build - top to bottom, the first press that is ready. With
// a look-ahead the fight is played both ways, that order and a sequence that
// chooses each press by what the next seconds are worth, and the better is
// kept (sim.mjs `simulate`). Where the sequence wins, no list describes the
// fight: that is said, and the list it started from is still given.
//
// THE TIMELINE is ONE fight, not a mean: the first of the timelines the price
// is the mean of (sim.mjs, "THE COOLDOWNS HANDED BACK ON A ROLL"), or the one
// fight where it was played once. Where the sequence won it is the sequence's
// fight. Each press and each swing: when it started, what it dealt itself
// (what it set off - a proc, a status's ticks - is not in it) and how long it
// held the hero.
// ---------------------------------------------------------------------------

import { skillName } from './cdb.mjs';
import { aplText, derivedApl, condLabel } from './rotation.mjs';

// How many seconds of the timeline `bench sheet` prints; its --json holds all.
export const TIMELINE_PRINTED = 10;

/** What a skill is to a reader, from what the fight knows of it. */
export function kindOf(s) {
  if (!s) return 'skill';
  if (s.swing) return s.combo ? 'finisher' : 'swing';
  if (s.type === 'ClassSkill') return 'class skill';
  if (s.type === 'SignatureSkill') return 'signature skill';
  if (/^Slot_Weapon2(\/|$)/.test(String(s.source ?? ''))) return 'arsenal skill';
  if (/^Weapon/.test(String(s.type ?? ''))) return 'weapon skill';
  return 'skill';
}

/** A condition in words (`condLabel` prints it as a list writes it). '' for none. */
export function condWords(c, { nameOf = (x) => x, poolName = (x) => x } = {}) {
  if (!c) return '';
  const on = (side) => (side === 'debuff' ? 'on the target' : 'on you');
  switch (c.kind) {
    case 'always': return '';
    case 'buff': case 'debuff': return `while ${nameOf(c.id)} is ${c.want ? '' : 'not '}${on(c.kind)}`;
    case 'remains': return `while ${nameOf(c.id)} has ${c.min}s or more left ${on(c.on)}`;
    case 'stacks': {
      const n = c.max != null ? c.max : c.min;
      return `while ${nameOf(c.id)} stands at ${n} stack${n === 1 ? '' : 's'} or ${c.max != null ? 'fewer' : 'more'} ${on(c.on)}`;
    }
    case 'cd': return `when ${nameOf(c.id)} is ready within ${c.max}s`;
    case 'resource': return c.max != null ? `at ${c.max} ${poolName(c.atb)} or less` : `at ${c.min} ${poolName(c.atb)} or more`;
    case 'ready': return `when ${nameOf(c.id)} is ready`;
    case 'holding': return `while ${nameOf(c.id)} is not ready`;
    case 'charges': return `with ${c.min} charge${c.min === 1 ? '' : 's'} or more`;
    case 'swung': return 'after a swing';
    case 'and': return c.all.map((x) => condWords(x, { nameOf, poolName })).filter(Boolean).join(' and ');
    default: return '';
  }
}

const ms = (s) => Math.round(s * 1000);
const tenth = (x) => Math.round((x ?? 0) * 10) / 10;
const say1 = (x) => (x ?? 0).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/**
 * The list a fight was played with and its first timeline, from an
 * evaluation that was asked to write them down (`trace`); null where it was
 * not.
 *
 * @param apl   the hand-written list the fight was handed, where it was one
 *              ({ entries: [{ skill, cond }] }, rotation.mjs); `file` names
 *              where it came from.
 */
export function playedOf(engine, ev, { apl = null, file = null } = {}) {
  const tp = ev?.throughput;
  const tr = tp?.trace;
  if (!tr) return null;
  const cdb = engine.cdb;
  // A press the fight files under a tag of its skill (`<id>#recast`, the
  // second cast skills.mjs plays apart) reads as that skill's name and the tag.
  const nameOf = (id) => {
    const at = String(id).indexOf('#');
    if (at < 0) return skillName(cdb, id);
    const base = String(id).slice(0, at), named = skillName(cdb, base);
    return named === base ? String(id) : `${named} (${String(id).slice(at + 1)})`;
  };
  const poolName = (atb) => cdb.byId?.('attribute')?.get(atb)?.name || atb;
  const skills = new Map();
  for (const s of tr.skills ?? []) if (!skills.has(s.id)) skills.set(s.id, s);
  const kind = (id) => kindOf(skills.get(id));

  // How the fight was played: as handed, in priority order, or as the
  // look-ahead's sequence.
  const searched = tp.rotationSearched ?? null;
  const authored = !!tr.authored;
  const play = authored ? 'authored' : searched?.won === 'sequenced' ? 'sequenced' : 'priority';
  const lookahead = authored ? 0 : (searched?.lookahead ?? 0);
  const list = authored ? (apl ?? { entries: [] }) : derivedApl(tr.order ?? []);
  const entries = list.entries.map((e) => ({
    skill: e.skill, name: nameOf(e.skill), kind: kind(e.skill),
    cond: condLabel(e.cond ?? { kind: 'always' }), when: condWords(e.cond, { nameOf, poolName }),
  }));
  // A press the fight left out after playing it both ways (sim.mjs, a lander
  // placed `out`): slotted, and never pressed.
  const notPressed = (searched?.landers?.of ?? []).filter((l) => l.placed === 'out')
    .map((l) => ({ skill: l.id, name: nameOf(l.id), why: 'the fight was played with it and without it, and kept the fight without it' }));
  // A spender the fight held for its points inside a window (sim.mjs
  // `spendSearched`): the list does not say that.
  const held = tp.spendSearched?.kept > 0 ? tp.spendSearched : null;
  const order = 'pressed top to bottom, the first that is ready; a skill on no line is never pressed';
  let says;
  if (authored) says = `the list ${file ? `in ${file} ` : ''}the fight was handed: ${order}`;
  else if (play === 'sequenced') {
    says = `the look-ahead sequence won (${say1(searched.sequenced)} against ${say1(searched.greedy)} in priority order): `
      + `it chose each press by what the next ${lookahead}s were worth, so no single list describes this fight. `
      + 'This is the order it started from; the timeline is the sequence\'s fight';
  } else {
    says = `the order the fight derived for this build: ${order}`
      + (lookahead > 0 && searched?.sequenced != null
        ? ` (played both ways, and this order beat the ${lookahead}s look-ahead: ${say1(searched.greedy)} against ${say1(searched.sequenced)})` : '');
  }
  if (held) {
    const who = (held.ids ?? []).map(nameOf).join(' and ') || 'a spender';
    says += `. ${who} was held for ${held.kept} point${held.kept === 1 ? '' : 's'} inside its window, which the list does not say`;
  }
  const priorityList = {
    source: authored ? 'authored' : 'derived',
    ...(authored && file ? { file } : {}),
    play, lookahead,
    totals: searched && !authored ? { priority: searched.greedy ?? null, sequenced: searched.sequenced ?? null } : null,
    says,
    entries,
    notPressed,
    // The list as --rotation-file reads it back (rotation.mjs aplText).
    text: aplText(list),
  };

  // The timeline: one row a skill - the list's order (a listed skill this
  // fight never pressed keeps its row, empty), then what else was pressed,
  // then the swings that were swung - and every press and swing in order.
  const fight = tp.fight ?? null;
  const events = (tr.events ?? []).map((e) => ({
    t: ms(e.t), skill: e.id, name: nameOf(e.id), kind: kind(e.id), damage: tenth(e.damage), dur: ms(e.dur),
  }));
  const rowIds = [...new Set([
    ...entries.map((e) => e.skill).filter((id) => skills.has(id)),
    ...events.filter((e) => !skills.get(e.skill)?.swing).map((e) => e.skill),
    ...[...skills.values()].filter((s) => s.swing && events.some((e) => e.skill === s.id)).map((s) => s.id),
  ])];
  const tally = new Map(rowIds.map((id) => [id, { uses: 0, damage: 0 }]));
  for (const e of events) {
    const x = tally.get(e.skill);
    if (x) { x.uses++; x.damage += e.damage; }
  }
  const rows = rowIds.map((id) => ({ skill: id, name: nameOf(id), kind: kind(id), uses: tally.get(id).uses, damage: tenth(tally.get(id).damage) }));
  // Which fight it is, in a phrase.
  const of = (tr.timelines > 1
    ? `the first of the ${tr.timelines} ${tr.rolled ? 'fights rolled' : 'timelines played'} (the price is their mean)`
    : 'the one fight played') + (play === 'sequenced' ? ', as the look-ahead\'s sequence played it' : '');
  const timeline = {
    fight, play, timeline: 1, timelines: tr.timelines ?? 1, of,
    says: `${of[0].toUpperCase()}${of.slice(1)}. Each press and swing: when it started, what it dealt itself (not what it set off) and how long it held you`,
    rows,
    events,
  };
  return { priorityList, timeline };
}

/**
 * The two as `bench sheet` prints them: the list, and the first `seconds` of
 * the timeline. `f` is format.mjs.
 */
export function playedLines(played, f, { seconds = TIMELINE_PRINTED } = {}) {
  if (!played) return [];
  const { priorityList: pl, timeline: tl } = played;
  const out = [];
  out.push(f.bold('PRIORITY LIST') + f.dim(`   ${pl.says}`));
  if (pl.entries.length) {
    out.push(f.table(['  #', 'SKILL', 'KIND', 'WHEN', ''],
      pl.entries.map((e, i) => [`  ${i + 1}`, e.name, e.kind, e.when || 'whenever it is ready', f.dim(e.skill + (e.cond ? ` if ${e.cond}` : ''))]),
      { align: ['r'] }));
  } else out.push(f.dim('  no line'));
  for (const n of pl.notPressed) out.push(f.dim(`  never pressed: ${n.name} - ${n.why}`));
  out.push('');
  const shown = tl.events.filter((e) => e.t < seconds * 1000);
  out.push(f.bold('TIMELINE') + f.dim(`   the first ${seconds}s of ${tl.of}; --json holds the whole fight`));
  if (shown.length) {
    out.push(f.table(['  AT', 'SKILL', 'KIND', 'DAMAGE', 'HOLDS YOU'],
      shown.map((e) => [`  ${(e.t / 1000).toFixed(2)}s`, e.name, e.kind, f.num(e.damage, 1), `${(e.dur / 1000).toFixed(2)}s`]),
      { align: ['r', null, null, 'r', 'r'] }));
  } else out.push(f.dim('  nothing pressed'));
  return out;
}
