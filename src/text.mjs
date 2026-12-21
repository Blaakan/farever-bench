// ---------------------------------------------------------------------------
// text.mjs - the game's own text, filled as the client fills it: a skill's
// description and rank lines, a rune's, an affix line. Moved out of ui/api.mjs
// so the command line prints the same sentences the UI serves; the UI imports
// it back. Names and [links] are src/cdb.mjs's (skillName, fillLinks).
// ---------------------------------------------------------------------------

import { skillName as ruleName, fillLinks, refIndex, refRowOf } from './cdb.mjs';

// --- description templates --------------------------------------------------
// The game fills its own tooltips in `$HText.makeSkillText@21941`
// (src/const/HText.hx:1058), and what follows is a PORT of that function
// rather than a convention invented here. Every rule below was read out of the
// shipped bytecode (`node bin/hl.mjs disasm <findex>`) and each function is
// named by findex so the reading can be repeated. makeSkillText maps ONE regex
// over the text through the closure fn@22058 on build 25959898 (HText.hx:1069), and that
// closure's own locals are the formatters and the resolver cited below -
// formatTime fn@22060, formatRange fn@22061, formatNumber fn@22062 (build 25959898), formatVal
// fn@22063 and displayVar fn@22064 (build 25959898). (Closures have no name the drift scanner
// can re-anchor; the HText.hx line is how to find each one again.)
//
//   ::(-?)(ref([\d]*)_)?([a-zA-Z]+)([\d]*)(%?)(#?)::     the regex, verbatim
//     -      print the value signed rather than absolute
//     refN_  read the N-th status the row references, not the row itself
//     name   the value's name; trailing DIGITS ARE AN INDEX, so `val1` is the
//            name `val` at index 0 and `dmg2` the name `dmg` at index 1
//     %      render as a percentage
//     #      multiply by the status's LIVE stack count -
//            `$HText.getStatusStackMult@21940` reads `Status.stacks` off a
//            running instance, and a builder has none, so it is 1 here and
//            the token prints one stack
//
// Resolution order, verbatim from displayVar (fn@22064 on build 25959898, HText.hx:1145):
//   1. the WHOLE name (ops 17-178): charges, cooldown, dmgs, dur, duration,
//      name, sourceItemDesc, stacks;
//   2. `inf.vars[name+digits]` (ops 179-262), which OVERRIDES step 1 when the
//      row carries it - `Daggers_Start_Combo` authors `vars.duration` and
//      means that one;
//   3. the COMPUTED families (ops 263-472) - atbgain, dmg, heal, shield, val -
//      which are not stored anywhere. `val` is an affix off the row and needs
//      no character; the rest are damage/healing and have to be priced
//      against one.
//
// `sourceItemDesc` is the one special this cannot fill: it is the description
// of the item the LIVE skill instance came from (ops 144-159: a virtual call
// on the st.skill.BaseSkill, its `.inf`, then `$HText.item@21748` kind Desc -
// which is how a whetstone writes its own status's sentence), and a status
// row alone does not say which item applied it.
//
// The game degrades an unresolved token to the EMPTY STRING (fn@22064 op 17 on build 25959898,
// a `res` that starts empty) and leaves the whole token in place when a
// `refN_` names a status the row does not reference (fn@22058 ops 101-102, build 25959898).
// Neither is useful in a builder, so a miss comes back as `MISS` and the
// caller is told which token it was - and the fill NEVER throws, because a
// template hole is not a server error.

// The last resort. Every family that can degrade to a real authored number
// does so instead of printing this - see `fillDesc`'s `price` contract.
export const MISS = '?';

const TOKEN_RE = /::(-?)(ref(\d*)_)?([a-zA-Z]+)(\d*)(%?)(#?)::/g;
// `HText.parseIdx` (fn@23370 on build 26790459, src/cdb.mjs `refIndex`): no digits is index 0,
// `ref2`/`val2` is index 1 - and a "0" is -1, which names nothing.
const parseIdx = refIndex;

// `Std.string` on a float. The rounding is this file's own: a ratio that
// arrives as 0.30000000000000004 is not a number the game would ever print.
export const numText = (v) => String(Math.round(v * 1e6) / 1e6);

// `$HText.floatPrecision@21891` as every formatter here calls it: two decimals,
// then trailing zeros and a bare point trimmed (its third argument is false -
// ops 115-145 walk back over "0" and stop at the point).
const prec2 = (v) => String(Math.round(v * 100) / 100);
// `$HText.percentValue@21883`: x100 AT THAT PRECISION, then "%". A fraction is
// not rounded to a whole percent - the Rogue's Venom Infusion authors 0.025 a
// stack and the game prints "2.5%", where a `Math.round` printed "3%".
const percentValue = (v) => `${prec2(v * 100)}%`;

// formatTime (fn@22060) and formatRange (fn@22061), read on build 25959898, do not append a unit, they
// FILL A TEXT ROW: `text.rich_duration_seconds` ("::duration::s") and
// `text.rich_range_meters` ("::range::m") on this build. Null when the row is
// gone, and the caller reports that rather than guess the unit.
function richText(cdb, id, tag, value) {
  const t = cdb.byId('text').get(id)?.value?.text;
  return typeof t === 'string' ? t.replace(`::${tag}::`, value) : null;
}
// A `text` row can also be a GROUP of named strings - `Texts.infusion.item_effect`
// in the game's code is row `infusion`, entry `item_effect`. Null when the row
// or the entry is gone.
export function groupText(cdb, id, entry) {
  const g = cdb.byId('text').get(id)?.value?.group;
  const t = Array.isArray(g) ? g.find((x) => x?.id === entry)?.value?.text : null;
  return typeof t === 'string' ? t : null;
}

/**
 * formatVal (fn@22063 on build 25959898, HText.hx:1108).
 *
 * `isRatio` decides what a `%` means. A stored FRACTION scales by 100
 * (`vars.damage: 0.25` -> "25%", through percentValue); a value already in the
 * attribute's own units does not - a flat +5 CritChance affix reads "5%", not
 * "500%". The game makes that call by testing the affix's ref id for the
 * substring "Ratio" (fn@22064 ops 460-470, build 25959898), which is the same flat/ratio split
 * `upgradeRider` spells out further down this file.
 */
function formatVal(v, { allowNeg = false, isPercent = false, isRatio = true, valMult = 1 } = {}) {
  let x = v;
  if (!allowNeg && x < 0) x = -x;
  x *= valMult;
  if (!isPercent) return numText(x);
  return isRatio ? percentValue(x) : `${numText(x)}%`;
}

// `HSkill.matchesEffectConds` - the one gate the whole file uses for a rank
// band, applied to affixes here and to scaling entries in the pricer.
export function condsHold(conds, rank, runes) {
  if (!conds) return true;
  if (conds.minRank != null && rank < conds.minRank) return false;
  if (conds.maxRank != null && rank > conds.maxRank) return false;
  if (conds.equalRank != null && rank !== conds.equalRank) return false;
  if (conds.mastery && !(runes?.has?.(conds.mastery))) return false;
  return true;
}

/**
 * `::valN::` - the N-th AFFIX the row declares that survives the rank filter
 * (fn@22064 ops 368-472, build 25959898). Pure data: it needs no character and so it resolves
 * in `/api/bootstrap` exactly as well as it does under a loadout.
 *
 * A MULTIPLIER IS PRINTED AS WHAT IT TAKES OFF. Ops 427-456 read the affix
 * row's `stack` and, for `Multiplicative` or `Min(base: 1)`, replace the value
 * with `1 - val` before formatting - a `TAttribute_MRatio` of 0.6 on
 * DamageTakenModifier is "you take 60% of what you would", and Ignore Pain's
 * sentence is "Reduces all damage taken by 40%". Printed raw it read 60%, and
 * every slow read as its remaining speed (a 0.7 `TAttribute_MRatioMin` is a
 * 30% slow, not a 70% one); a 1.3 multiplier is -0.3, which formatVal prints
 * unsigned like any other token - "Movement speed increased by 30%", not by
 * 130%. model.mjs's `buildAffixRules` already composes the two kinds this
 * way; the sentence now agrees with it.
 */
function affixText(cdb, row, idx, rank, runes, opts) {
  const rows = (row?.affixes ?? []).filter((a) => condsHold(a.conds, rank, runes));
  const a = rows[idx];
  if (!a || typeof a.val !== 'number') return null;
  const stack = cdb.byId('affix').get(a.ref)?.stack;
  const style = stack ? cdb.custom('AffixStacking', stack) : null;
  const takesOff = style?.case === 'Multiplicative'
    || (style?.case === 'Min' && style.args?.base === 1);
  return formatVal(takesOff ? 1 - a.val : a.val,
    { ...opts, isRatio: /Ratio/.test(String(a.ref ?? '')) });
}

// The row a `refN_` token reads is src/cdb.mjs `refRowOf`, the rule the names
// follow too (fn@23369 ops 64-105, read on build 26790459). With texts.refs,
// `ref`, `ref2`, `ref3`, `ref4` are four COLUMNS read by name, and a token's
// digits pick the column - so Fists_WaterUppercut_P, which authors only
// `ref2`, reads it for `::ref2_dur::` (packed densely, it looked for a second
// entry in a list of one and printed "Slows enemies by ? for ?"), and a column
// of the struct with any other name is no ref and moves none. With no
// texts.refs, the row's automatic reference is read for `ref_` / `ref1_` and
// nothing for any other N: the row's first status step, or, for a row that
// names nothing, the first row that names IT - a status's own text reads the
// skill that lays it (DS_Bladeleaf_Combo_Status's `::ref_dmg::` is
// DS_Bladeleaf_Combo's). Where the game would leave the token in the text,
// this prints MISS and says so.
// --- an affix as the game prints one -------------------------------------------
// `$HText.affix@21956` (reached through `$HText.affixByDesc@21954`) does not
// compose a line, it FILLS ONE: the template is the entry's own `desc` when it
// authors one and the `affix` row's `desc` otherwise (ops 4-7), and on this
// build
//
//   affix.TAttribute_Flat.desc    "::s_atb_value:: [::target::]"
//   affix.TAttribute_ARatio.desc  "::s_percent_value:: [::target::]"
//   affix.TAttribute_MRatio.desc  "::percent:: [::target::]"
//
// The value tags are `$HText.formatValue@21888`'s keys, each a number at
// floatPrecision's two decimals (`prec2` above):
//
//   value            the number                 s_value          signed
//   percent_value    x100, then "%"             s_percent_value  signed
//   percent          (v - 1) x100, then "%"     s_percent        signed, by v >= 1
//
// (`$HText.percentValue@21883`, `$HText.signedPercentValue@21885`,
// `$HText.signedValue@21887`, `$HText.percent@21881`,
// `$HText.signedPercent@21882`; the last two print a whole number once the
// change reaches 1%.) `atb_value` / `s_atb_value` choose between the first two
// families by the TARGET attribute: one flagged Percent prints as
// `percent_value` of val x0.01, any other as `value` (the closure fn@22070 on build 25959898,
// HText.hx:1693, ops 30-63 and 64-93). So a flat +2.5 on Critical Chance reads
// "+2.5% Critical Chance" and a -0.04 ratio on Vitality "-4% Vitality" - not
// the "+2.5 CritChance" a hand-rolled line gives.
//
// `::target::` is the target's id - the first parameter of its ETargetKind
// (the closure fn@22071 on build 25959898, HText.hx:1709, ops 83-89) - which the template's own
// brackets then make a link. The stack multiplier the function applies (ops
// 28-32) is the live stack count and is 1 here, as everywhere in this file.
// An affix row not flagged `implemented` gets the game's own suffix (ops
// 70-77; no row a skill carries on this build is one). A tag outside the six
// above is refused, not guessed: the line comes back null and the caller
// reports it.
const sign = (v, zero = 0) => (v >= zero ? '+' : '');
const pctOff = (v) => {
  const x = (v - 1) * 100;
  return `${x > -1 && x < 1 ? prec2(x) : Math.round(x)}%`;
};
const AFFIX_FORMATS = {
  value: (v) => prec2(v),
  s_value: (v) => sign(v) + prec2(v),
  percent_value: (v) => percentValue(v),
  s_percent_value: (v) => sign(v) + percentValue(v),
  percent: (v) => pctOff(v),
  s_percent: (v) => sign(v, 1) + pctOff(v),
};

export function affixLine(cdb, a) {
  const affixRow = cdb.byId('affix').get(a?.ref);
  const template = a?.desc || affixRow?.desc;
  if (!template || typeof a.val !== 'number') return null;
  const percentAttr = (id) => cdb.flagNames('attribute', 'flags',
    cdb.byId('attribute').get(id)?.flags).includes('Percent');
  let refused = false;
  const text = String(template).replace(/::([A-Za-z0-9_]+)::/g, (whole, tag) => {
    if (tag === 'target' || tag === 'target2') {
      const id = Object.values(a[tag] ?? {}).find((x) => typeof x === 'string');
      if (id) return id;
    } else if (tag === 'atb_value' || tag === 's_atb_value') {
      const pct = !!a.target?.attribute && percentAttr(a.target.attribute);
      const key = (tag === 's_atb_value' ? 's_' : '') + (pct ? 'percent_value' : 'value');
      return AFFIX_FORMATS[key](pct ? a.val * 0.01 : a.val);
    } else if (AFFIX_FORMATS[tag]) {
      return AFFIX_FORMATS[tag](a.val);
    }
    refused = true;
    return whole;
  });
  if (refused) return null;
  return fillLinks(cdb, affixRow && affixRow.implemented !== true ? `${text}(Not Implemented)` : text);
}

// CastleDB marks a float column `display: 1` (DisplayMode.Percent) when the
// stored 0..1 value is READ as a percentage. All 33 such columns in this cdb
// are ratios - drop rates, armorReduction, affixFactor - and exactly two of
// them are `skill.vars`: `chance` and `threshold`. So a bare `::chance::` is
// "6%" and not "0.06", which is what the game prints ("Your Base Attacks have
// a 4% chance to attack twice" off a vars.chance of 0.04); the `%` suffix on a
// token is an explicit spelling of the same rule, not the only way to ask for
// it. Sixty-nine descriptions in this build write the token bare.
const percentVarCache = new WeakMap();
function percentVars(cdb) {
  let set = percentVarCache.get(cdb);
  if (set) return set;
  set = new Set();
  try {
    for (const sh of cdb.raw?.sheets ?? []) {
      if (sh.name !== 'skill@vars') continue;
      for (const c of sh.columns ?? []) if (c.display === 1 && c.name) set.add(c.name);
    }
  } catch { /* a cdb shaped differently just loses the nicety */ }
  percentVarCache.set(cdb, set);
  return set;
}

/**
 * Fill one description template.
 *
 * @param own      the row's vars at the rank being described - the caller
 *                 resolves `props.rankOverride`, because a rank is exactly
 *                 what selects between them.
 * @param rank     the rank the sentence describes; gates affix conditions.
 * @param runes    slotted mastery ids, for a rune-gated affix condition.
 * @param varsFor  vars of a REFERENCED row, resolved at `rank` the same way.
 * @param infFor   `(row) => {cooldown, charges, duration}` at that rank, which
 *                 are COLUMNS and not vars - the game keeps both, and three
 *                 rows in this build author a `vars.cooldown` that wins over
 *                 the column exactly as it does in game.
 * @param price    `(row, spec) => string|null` for the computed families -
 *                 dmg/dmgs/heal/shield/atbgain. Null when there is no
 *                 character to price against, which is the honest answer in
 *                 `/api/bootstrap`; the caller then falls back to the authored
 *                 coefficient rather than to `MISS`.
 * @param notes    optional array; every unresolved token is pushed onto it as
 *                 `{ token, why }` so the endpoint can report what it refused.
 */
export function fillDesc(cdb, desc, {
  own = {}, skillRow = null, skillName = null,
  rank = 1, runes = null, varsFor = null, infFor = null, price = null, notes = null,
} = {}) {
  if (!desc) return '';
  const pcts = percentVars(cdb);
  const name = skillName ?? (skillRow?.id ? ruleName(cdb, skillRow.id) : '');
  const miss = (token, why) => { notes?.push({ token, why }); return MISS; };
  // Seconds and metres, in the game's own words for them (see `richText`).
  const unit = (id, tag, v) => richText(cdb, id, tag, numText(v))
    ?? miss(`text.${id}`, 'the game data has no such text row');
  const seconds = (v) => unit('rich_duration_seconds', 'duration', v);
  const metres = (v) => unit('rich_range_meters', 'range', v);

  const filled = String(desc).replace(TOKEN_RE,
    (whole, neg, refPrefix, refDigits, key, idxDigits, pctSign, hashSign) => {
      try {
        const ref = refPrefix ? refRowOf(cdb, skillRow, parseIdx(refDigits)) : null;
        if (refPrefix && !ref) {
          return miss(whole, parseIdx(refDigits) < 0
            ? `ref${refDigits}_ is index -1 by the client's parseIdx, which names no ref (the game leaves the token as it stands)`
            : 'the row references no status at that index');
        }
        const row = ref ?? skillRow;
        const full = key + idxDigits;
        const vars = ref
          ? (varsFor ? (varsFor(ref) ?? ref.vars ?? {}) : (ref.vars ?? {}))
          : own;
        const opts = {
          allowNeg: neg === '-',
          // A bare `::chance::` is a percentage: CastleDB marks the column
          // `display: 1` and the game hardcodes the same name (fn@22064, build 25959898, ops
          // 185-194). All 33 such columns are ratios and exactly two of them are
          // `skill.vars` - `chance` and `threshold` - so "6%" and not "0.06",
          // which is what the game prints off a `vars.chance` of 0.06.
          isPercent: pctSign === '%' || pcts.has(full),
          // `#` is the live stack count, and there is no live status here.
          valMult: 1,
        };
        void hashSign;

        // (1) the whole-name specials. `name` is the game's `[id]` link, which
        // the link pass turns into that row's name: the name rule of
        // src/cdb.mjs, so a referenced row whose own name is a template
        // ("::ref_name::") prints the name it fills to, never the template.
        let special = null;
        const inf = (infFor ? infFor(row) : null) ?? row ?? {};
        if (full === 'name') return ref ? ruleName(cdb, ref.id) : name;
        // A resolved 0 means "this row has no such column" far more often
        // than it means zero seconds, so it degrades to a miss rather than to
        // a confident "0s".
        else if (full === 'cooldown') {
          const v = inf.cooldown || row?.cooldown;
          if (v > 0) special = seconds(v);
        } else if (full === 'charges') {
          const v = inf.charges ?? row?.props?.charges;
          if (typeof v === 'number') special = numText(v);
        } else if (full === 'dur' || full === 'duration') {
          const v = inf.duration || row?.duration;
          if (v > 0) special = seconds(v);
        } else if (full === 'stacks') {
          // `props.status.maxStacks ?? 1`. A -1 means "no cap", which is not a
          // count a sentence can carry, so it falls through to a miss.
          // ...as the rank restates it: a `props.rankOverride` entry the rank
          // clears sets maxStacks over the row's, the last one authored
          // winning (Ice Stake, Blizzard's `::ref_stacks::`: 5, and 10 from
          // rank 2).
          let v = row?.props?.status?.maxStacks;
          for (const ov of row?.props?.rankOverride ?? []) {
            if ((ov.minRank ?? 0) <= rank && ov.props?.maxStacks != null) v = ov.props.maxStacks;
          }
          if (typeof v === 'number' && v > 0) special = String(v);
          else if (v == null) special = '1';
        } else if (full === 'dmgs' && price) {
          special = price(row, { kind: 'damage-all', index: 0, ...opts });
        }

        // (2) an authored var WINS over the special above - that is the order
        // the game runs, and `Daggers_Start_Combo`'s `vars.duration` is why.
        const v = vars?.[full];
        if (v != null && typeof v !== 'object') {
          // The four named formats displayVar dispatches on the NAME rather
          // than the whole token (fn@22064 ops 185-261, build 25959898), so `dur1` and
          // `time2` are seconds too: `chance` is percentValue, `dur` and
          // `time` go through formatTime, `range` through formatRange - "to
          // allies within ::range::" is "within 100m", not a bare 100. One row
          // in the build - DS_Bladeleaf_Skill1 - writes "::time:: seconds" and
          // so reads "4s seconds", which is what the game shows.
          if (key === 'chance') return percentValue(v);
          if ((key === 'dur' || key === 'time') && !opts.isPercent) {
            return seconds(v * opts.valMult);
          }
          if (key === 'range' && !opts.isPercent) return metres(v);
          return formatVal(v, opts);
        }
        if (special != null) return special;
        // The one special with nothing to read here (see the header): the
        // game fills it from the LIVE skill instance's source item, and says
        // nothing when there is none. Refused under its own reason - falling
        // through to the last miss below called it a value the row does not
        // name, which reads as a typo in the data and is not one.
        if (full === 'sourceItemDesc') {
          return miss(whole, 'the description of the item the live status came from'
            + ` - ${row?.id ?? 'the row'} alone does not name it`);
        }

        // (3) the computed families.
        const idx = parseIdx(idxDigits);
        if (idx < 0 && ['val', 'dmg', 'dmgs', 'heal', 'shield', 'atbgain'].includes(key)) {
          return miss(whole, `${key}${idxDigits} is index -1 by the client's parseIdx, which names no ${key === 'val' ? 'affix' : 'value'}`);
        }
        if (key === 'val') {
          const t = affixText(cdb, row, idx, rank, runes, opts);
          if (t != null) return t;
          return miss(whole, `the row has no affix ${idx + 1} at rank ${rank}`);
        }
        if (key === 'dmg' || key === 'dmgs' || key === 'heal'
          || key === 'shield' || key === 'atbgain') {
          const t = price ? price(row, { kind: key === 'dmgs' ? 'damage-all' : key, index: idx, ...opts }) : null;
          if (t != null) return t;
          return miss(whole, price
            ? `${row?.id ?? 'the row'} declares no ${key} this reader can price`
            : 'no character to price it against');
        }
        return miss(whole, `no value named "${full}" on ${row?.id ?? 'the row'}`);
      } catch { return MISS; }
    });
  return fillLinks(cdb, filled);
}
