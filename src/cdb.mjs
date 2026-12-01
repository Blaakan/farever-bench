// ---------------------------------------------------------------------------
// cdb.mjs - load Farever's CastleDB out of the player's own copy of the game.
//
// Everything this tool knows comes from `data.cdb` inside `res.light.pak`.
// Nothing is hardcoded: every coefficient is a lookup by CastleDB id, and an
// id that does not resolve is a loud failure rather than a silent zero. That
// is the one discipline that lets a tool survive a patch every few weeks.
//
// Two decodings matter and are easy to miss:
//
//   * Enum columns. A column's `typeStr` of "5:A,B,C" means the stored value
//     is an index into that list. `enumName(sheet, col, value)` resolves it.
//
//   * Custom-type columns. A `typeStr` of "9:<Name>" is an index into
//     `cdb.customTypes`, and the stored value is `[caseIndex, ...args]`.
//     Without this table `attribute.scaling[].scalingOperator` is an opaque
//     array of numbers; with it, `[2,150,1000,20]` reads as
//     `Rating(min=150, max=1000, target=20)`. Eight columns across the
//     database are kind-9, so decode them by default.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openPak } from './lib/pak.mjs';
import { requireGame } from './lib/game.mjs';

export class Cdb {
  constructor(raw, meta) {
    this.raw = raw;
    this.meta = meta;
    this.sheets = new Map(raw.sheets.map((s) => [s.name, s]));
    this.customTypes = new Map((raw.customTypes ?? []).map((t) => [t.name, t]));
    this._byId = new Map();
  }

  // A sheet, or a hard failure naming it. A missing sheet means the game
  // changed shape under us, which must never be papered over.
  sheet(name) {
    const s = this.sheets.get(name);
    if (!s) throw new Error(`cdb: no sheet "${name}" (game data changed?)`);
    return s;
  }

  lines(name) {
    return this.sheet(name).lines ?? [];
  }

  // Row lookup by id, memoised per sheet.
  byId(name) {
    let m = this._byId.get(name);
    if (!m) {
      m = new Map(this.lines(name).map((l) => [l.id, l]));
      this._byId.set(name, m);
    }
    return m;
  }

  row(name, id) {
    const r = this.byId(name).get(id);
    if (r === undefined) throw new Error(`cdb: no ${name} row "${id}"`);
    return r;
  }

  has(name, id) {
    return this.byId(name).has(id);
  }

  // The `typeStr` of a column, including for nested columns addressed the way
  // CastleDB itself names them: "skill@steps@effects" is a sheet of its own.
  column(sheetName, colName) {
    const c = this.sheet(sheetName).columns.find((x) => x.name === colName);
    if (!c) throw new Error(`cdb: no column ${sheetName}.${colName}`);
    return c;
  }

  // The label list behind an enum column ("5:Damage,Heal,..." -> [...]).
  enumValues(sheetName, colName) {
    const t = this.column(sheetName, colName).typeStr ?? '';
    const m = /^(?:5|10):(.*)$/.exec(t);
    if (!m) throw new Error(`cdb: ${sheetName}.${colName} is not an enum/flags column (typeStr ${t})`);
    return m[1].split(',');
  }

  enumName(sheetName, colName, value) {
    const vs = this.enumValues(sheetName, colName);
    return value >= 0 && value < vs.length ? vs[value] : null;
  }

  // Decode the bits of a flags column into names.
  flagNames(sheetName, colName, bits) {
    const vs = this.enumValues(sheetName, colName);
    return vs.filter((_, i) => ((bits ?? 0) >> i) & 1);
  }

  // Decode a kind-9 custom-type value: [caseIndex, ...args] -> {case, args}.
  custom(typeName, value) {
    const t = this.customTypes.get(typeName);
    if (!t) throw new Error(`cdb: no customType "${typeName}"`);
    if (!Array.isArray(value) || value.length === 0) return null;
    const c = t.cases[value[0]];
    if (!c) throw new Error(`cdb: ${typeName} case index ${value[0]} out of range`);
    const args = {};
    (c.args ?? []).forEach((a, i) => { args[a.name] = value[i + 1]; });
    return { case: c.name, args };
  }

  // A `constant` row's payload. The sheet stores one tagged value per row:
  // {int:n} | {float:n} | {bool:b} | {floats:[{v,desc}]} | {group:[...]} | ...
  // `constant(id)` returns the scalar where there is one, else the raw value.
  constant(id) {
    const v = this.row('constant', id).v;
    if (v == null) return null;
    if ('int' in v) return v.int;
    if ('float' in v) return v.float;
    if ('bool' in v) return v.bool;
    return v;
  }

  // A `{floats:[{v},...]}` constant as a plain number array.
  constantFloats(id) {
    const v = this.row('constant', id).v;
    if (!v || !Array.isArray(v.floats)) throw new Error(`cdb: constant ${id} is not a float list`);
    return v.floats.map((f) => f.v);
  }
}

// The four archives, and what a missing one costs. res.light.pak is the only
// hard requirement here: it holds the CastleDB, which is the whole model.
export function loadCdb({ game, quiet = false } = {}) {
  const dir = game ?? requireGame();
  const pakPath = join(dir, 'res.light.pak');
  if (!existsSync(pakPath)) {
    throw new Error(
      `res.light.pak is not in ${dir}.\n` +
      'It holds the CastleDB, which is the entire model. If Steam is still\n' +
      'downloading or verifying, let it finish and re-run.'
    );
  }

  const pak = openPak(pakPath);
  let buf;
  try {
    buf = pak.read('data.cdb');
  } finally {
    pak.close();
  }

  const cdbSha = createHash('sha256').update(buf).digest('hex');
  const bootPath = join(dir, 'hlboot.dat');
  const bootSha = existsSync(bootPath)
    ? createHash('sha256').update(readFileSync(bootPath)).digest('hex')
    : null;

  const raw = JSON.parse(buf.toString('utf8'));
  if (!quiet && !raw.sheets) throw new Error('cdb: no sheets in data.cdb');

  // Both hashes travel with every result. A build shared across a patch has
  // to be rejectable rather than silently re-evaluated against new numbers.
  return new Cdb(raw, { game: dir, cdbSha, bootSha });
}

// --- names, as the game prints them --------------------------------------------
// One rule for every name the bench prints, the CLI's and the UI's alike. A
// skill's name is not always its `texts.name`: since build 26790459 (the
// "Major Update" preview) 151 skill rows author a TEMPLATE there -
// "::ref_name::", "::ref_name:: Cooldown" - and four "::sourceItemName::", and
// a reader that printed `texts.name ?? id` printed the template. The rule is
// the client's, read on build 26790459 with `node bin/hl.mjs disasm`:
//
//   $HText.skill@23247, kind Name (ops 19-72):
//     texts.name set      -> $HText.makeSkillText@23252 over it (ops 19-36),
//                            the name filled against ITS OWN row's refs
//     else                -> the raw texts.name of the row texts.refs.ref names
//                            (ops 37-53), else of the row's automatic reference
//                            ($HSkill.getSkillRef@21258, ops 54-62)
//     else                -> "#" + id, a placeholder (ops 63-71)
//
//   makeSkillText maps the regex below (its global, verbatim, flag "g") through
//   the closure fn@23369 (HText.hx:1069). A `refN_` token reads texts.refs'
//   ref/ref2/ref3/ref4 by N (parseIdx fn@23370: no digit and "1" are ref, "2"
//   is ref2); a row with no texts.refs at all reads its automatic reference,
//   for N = 1 only (ops 64-103); a ref that is not there leaves the token in
//   the text (ops 104-105). The value is displayVar, the closure fn@23375
//   (HText.hx:1146): `name` is "[" + the row's id + "]" (ops 141-151) - a link,
//   which the link pass below turns into that row's own name; `sourceItemName`
//   is the name of the item the LIVE skill came from and "" without one (ops
//   171-188). A name is shown through that link pass like any text, so a link
//   the row AUTHORS in its name is named too: ten names on build 26790459 are
//   or hold one - "[Mage_SparkGolem]" is Spark Golem, "Gift of [CritChance]"
//   Gift of Critical Chance.
//
//   The automatic references are $DataCache.initSkills@21115 (ops 120-243,
//   with its closure fn@21319; ops 116-239 on build 26297974, 228-352 of
//   $DataCache.initSkills@3346 on 27062809, after a first pass that files
//   the status types): walking the
//   sheet in order, a row's first reference - texts.refs ref, ref2, ref3 when
//   `ref` resolves, then each step's props.status.ref - is ITS automatic
//   reference; and a row that names none takes the first row that names IT.
//
// Where the game would print something no reader can use, the bench prints the
// row's own id and says why (`skillNameOf`): a template it cannot fill (a ref
// that is not there, an item that only a live status has, a value in a name, a
// name that leads back to itself), and a row that names nothing (the game's
// "#" + id). Two deliberate differences from the game, both so that a raw
// "::ref_name::" or a raw "[id]" is never a name:
//
//   - Where the game prints a referenced row's name AS IT STANDS (ops 50 and
//     61 read texts.name, not $HText.skill) and that name is itself a
//     template, the bench fills it against the row that owns it, as that
//     row's own name would be.
//   - The game's link pass is ONE pass: ui.$BaseUI.formatTextToFmt@17038 maps
//     the link closure fn@27021 over the shown text once (op 42), and that
//     closure's skill branch returns $HText.skill's string with only a colour
//     put round it (ops 451-484) - it links nothing again. So in game, a name
//     whose link leads to a row whose own name is a template shows that
//     row's "[id]" raw. The bench fills a name through every row it leads to,
//     the circle guard stopping a loop: on build 26790459 six rows fill
//     through two such hops (Infusion_Swarowl_Tank_Shield_CooldownStatus,
//     "::ref_name:: cooldown", prints "Lightning Rod cooldown").
//
// And one so that a label that names nothing is never printed: a name written
// as '' (or blank) is no name here, and the rule goes on to the row its
// texts.refs.ref names, then its automatic reference. The client tests the
// name for null alone ($HText.skill op 24), so in game such a row shows
// nothing; three rows wrote one on build 26790459 (Scepter_Storm_Skill2_Debuff,
// Cleodora_SparkAfllux_Start and _End).
//
// This is the bench's one reader of a skill's name: the CLI, the UI and every
// sentence the model writes name a row through `skillName` (the name, or the
// id) or `skillNameOrNull` (the name, or null where the rule finds none).
//
// `skillNameGaps` lists every row the rule leaves at its id.

// The skill-text token, verbatim from the string the closure is built with.
const SKILL_TOKEN = /::(-?)(ref([\d]*)_)?([a-zA-Z]+)([\d]*)(%?)(#?)::/g;
const HAS_TOKEN = /::(-?)(ref([\d]*)_)?([a-zA-Z]+)([\d]*)(%?)(#?)::/;
// fn@23370 (build 26790459): Std.parseInt, then minus one; no digits is 0. So "1" is 0, "2" is
// 1 - and "0" is -1, which names no column and no value: the client leaves
// such a token as it stands. The one index reader for names and descriptions
// alike (src/text.mjs reads a token's ref and its value index with it).
export const refIndex = (digits) => (/^\d+$/.test(digits ?? '') ? Number(digits) - 1 : 0);

/**
 * The row a `refN_` token in `row`'s text reads, by the client's rule
 * (fn@23369 ops 64-105, build 26790459): with texts.refs, the column index `idx` names -
 * ref, ref2, ref3, ref4, read BY NAME, so no other column of the struct is
 * ever a ref and none moves another; with no texts.refs, the row's automatic
 * reference for index 0 alone. `idx` is `refIndex` of the token's digits.
 * Null when it names no row - where the client leaves the token in the text.
 * Names (fillName below) and descriptions (src/text.mjs) both read refs here.
 */
export function refRowOf(cdb, row, idx) {
  if (!row) return null;
  const { skills, auto } = namesOf(cdb);
  const refs = row.texts?.refs;
  if (refs != null) return skills.get([refs.ref, refs.ref2, refs.ref3, refs.ref4][idx]) ?? null;
  return idx === 0 ? auto.get(row.id) ?? null : null;
}

const nameCache = new WeakMap();
function namesOf(cdb) {
  let c = nameCache.get(cdb);
  if (c) return c;
  const skills = cdb.byId('skill');
  // $DataCache.initSkills@21115 and its setRef closure fn@21319.
  const auto = new Map();
  const back = new Map();
  for (const s of cdb.lines('skill')) {
    const setRef = (refId) => {
      const ref = refId == null ? null : skills.get(refId);
      if (!ref) return;
      if (!auto.has(s.id)) auto.set(s.id, ref);
      if (!back.has(ref.id)) back.set(ref.id, s);
    };
    const refs = s.texts?.refs;
    if (refs && skills.get(refs.ref)) {
      setRef(refs.ref);
      setRef(refs.ref2);
      setRef(refs.ref3);
    }
    for (const st of s.steps ?? []) setRef(st?.props?.status?.ref);
  }
  for (const [id, s] of back) if (!auto.has(id)) auto.set(id, s);
  c = { skills, auto, names: new Map() };
  nameCache.set(cdb, c);
  return c;
}

// The rule above, for one row: { text, why, cause } - text null when it
// cannot be told, and then `cause` says what stopped it, as a word a caller
// can act on (the deepest one, where a name leads through others):
//   cycle        the names lead back to a row already on the way - the
//                client's own data, which its own rule leaves unfilled too
//   source-item  "::sourceItemName::", which only a live item fills
//   missing-ref  a token names a ref the row does not have
//   value        a token that is a value, not a name
//   no-name      a row that names nothing, nor does any row it references
//   no-row       an id no skill row (or, for a link, no walked sheet) holds
//   empty        a template that fills to nothing
//   shape        a texts.name that is no text: neither a string nor a
//                declension with a `v` form (nameText)
// A name written '' or all blank: no name (the header's third difference).
const blankName = (n) => typeof n === 'string' && !n.trim();
function skillNameRule(cdb, id, path, item) {
  const { skills, auto } = namesOf(cdb);
  const row = skills.get(id);
  if (!row) return { text: null, why: `there is no skill row ${id}`, cause: 'no-row' };
  if (path.includes(id)) return { text: null, why: `the names lead round in a circle (${[...path, id].join(' -> ')})`, cause: 'cycle' };
  const at = [...path, id];
  const own = row.texts?.name;
  if (own != null && !blankName(own)) {
    const t = nameText(own);
    return t.text != null ? fillName(cdb, row, t.text, at, item)
      : { text: null, why: `its texts.name is ${t.shape}, which no reader here takes for a name`, cause: 'shape' };
  }
  for (const [ref, via] of [[skills.get(row.texts?.refs?.ref), 'texts.refs.ref'], [auto.get(id), 'its automatic reference']]) {
    const raw = ref?.texts?.name;
    if (raw == null || blankName(raw)) continue;
    const t = nameText(raw);
    if (t.text == null) return { text: null, why: `${id} names nothing and takes the name of ${ref.id} (${via}), whose texts.name is ${t.shape}`, cause: 'shape' };
    if (!HAS_TOKEN.test(t.text) && !HAS_LINK.test(t.text)) return { text: t.text, why: null, cause: null, via };
    const r = skillNameRule(cdb, ref.id, at, item);
    return r.text != null ? { ...r, via } : { text: null, why: `${id} names nothing and takes the name of ${ref.id} (${via}): ${r.why}`, cause: r.cause };
  }
  return { text: null, why: `${id} names nothing, and no row it references does (the game shows "#" and the id)`, cause: 'no-name' };
}

// A name as the game shows it: makeSkillText's tokens filled, and the link
// pass over what that leaves - the "[id]" a name token becomes and every link
// the row authors ("[Mage_SparkGolem]", "Gift of [CritChance]") - both in ONE
// pass over the authored text (NAME_TEXT, below LINK_RE), as the game's one
// link pass does. A link no walked sheet holds is its id, as in game (build 26790459's fn@27021
// ops 711-719); one that lands on a skill whose name cannot be told stops the
// name as a name token does, the path carried so a circle still stops.
function fillName(cdb, row, template, path, item) {
  const { skills, auto } = namesOf(cdb);
  let why = null;
  let cause = null;
  const text = template.replace(NAME_TEXT, (whole, neg, refPrefix, refDigits, key, idxDigits, pct, hash, after, linkId, linkOption, linkOptionName, linkPostfix) => {
    if (why) return whole;
    if (linkId != null) {
      const id = linkId.replace(/[!;]/g, '');
      const t = linkName(cdb, id, linkPostfix ?? '', path, item);
      if (t.text != null) return t.text;
      if (t.cause === 'no-row') return id + (linkOption ?? '');
      why = `[${id}] is a link to ${id}, and ${t.why}`;
      cause = t.cause ?? 'no-row';
      return whole;
    }
    let target = row.id;
    if (refPrefix) {
      const refs = row.texts?.refs;
      const idx = refIndex(refDigits);
      const ref = refRowOf(cdb, row, idx);
      if (!ref) {
        why = `${whole} names no row (${refs != null ? `texts.refs has no ${['ref', 'ref2', 'ref3', 'ref4'][idx] ?? `ref${idx + 1}`}` : 'no texts.refs and no automatic reference'})`;
        cause = 'missing-ref';
        return whole;
      }
      target = ref.id;
    }
    const full = key + idxDigits;
    if (full === 'name') {
      // "[" + id + "]", and the letters after it are that link's: the form a
      // declining sheet prints, dropped by every other.
      const t = linkName(cdb, target, after ?? '', path, item);
      if (t.text == null) { why = `${whole} is the name of ${target}, and ${t.why}`; cause = t.cause ?? 'no-row'; return whole; }
      return t.text;
    }
    if (full === 'sourceItemName' && item) {
      const it = cdb.sheets?.has('item') ? cdb.byId('item').get(item) : null;
      return (nameText(it?.texts?.name ?? item).text ?? item) + (after ?? '');
    }
    why = full === 'sourceItemName'
      ? `${whole} is the name of the item a live status came from, which the row alone does not say`
      : `${whole} is a value, and a name the bench prints is not priced`;
    cause = full === 'sourceItemName' ? 'source-item' : 'value';
    return whole;
  });
  if (why) return { text: null, why, cause };
  return text.trim() ? { text: text.trim(), why: null, cause: null } : { text: null, why: `${JSON.stringify(template)} fills to nothing`, cause: 'empty' };
}

/**
 * The name the game prints for a skill row, or the row's own id when the rule
 * cannot tell one (see the header above). `item` is the id of the item a live
 * status came from, for "::sourceItemName::", when the caller knows it.
 */
export function skillName(cdb, id, { item = null } = {}) {
  return skillNameOf(cdb, id, { item }).name;
}

/** The same, with how it was found: { id, name, resolved, why, cause } (see skillNameRule). */
export function skillNameOf(cdb, id, { item = null } = {}) {
  const c = namesOf(cdb);
  const key = item ? `${id}\u0000${item}` : id;
  let out = c.names.get(key);
  if (!out) {
    const r = skillNameRule(cdb, id, [], item);
    out = { id, name: r.text ?? id, resolved: r.text != null, why: r.why ?? null, cause: r.text != null ? null : (r.cause ?? null) };
    c.names.set(key, out);
  }
  return out;
}

/** The name the rule finds, or null where it finds none (a caller that says its own of an unnamed row). */
export function skillNameOrNull(cdb, id, { item = null } = {}) {
  const n = skillNameOf(cdb, id, { item });
  return n.resolved ? n.name : null;
}

/**
 * A skill row's automatic reference - `$HSkill.getSkillRef@21258`, the map
 * `$DataCache.initSkills@21115` builds (see the header) - or null. A `refN_`
 * token of a row with no texts.refs reads it, for N = 1 only (build 26790459's fn@23369 ops
 * 64-103); src/text.mjs fills descriptions by the same rule.
 */
export function skillRef(cdb, id) {
  return namesOf(cdb).auto.get(id) ?? null;
}

/**
 * The skill rows whose AUTHORED name is a template, holds a link, or is not a
 * string, that the rule leaves at the id - new work on the build in hand, not
 * the long-standing rows that name nothing: [{ id, raw, why, cause }], `cause`
 * as skillNameRule gives it.
 */
export function skillNameGaps(cdb) {
  return cdb.lines('skill')
    .filter((s) => s.texts?.name != null && (typeof s.texts.name !== 'string' || HAS_TOKEN.test(s.texts.name) || HAS_LINK.test(s.texts.name)))
    .map((s) => ({ s, r: skillNameOf(cdb, s.id) }))
    .filter(({ r }) => !r.resolved)
    .map(({ s, r }) => ({ id: s.id, raw: s.texts.name, why: r.why, cause: r.cause }));
}

// A gap that is no model work: the client's own rule leaves a name that
// leads round in a circle unfilled too, and "::sourceItemName::" is filled
// by a live item the bench prints the id without. bench update files these as
// notes; any other cause - a ref the row does not have, a token the rule does
// not read - is a reader to fix or a row to read.
export const NAME_GAP_NOTES = new Set(['cycle', 'source-item']);

// --- [Term] links -------------------------------------------------------------
// Every text the game shows goes through `ui.$BaseUI.formatTextToFmt@16101`,
// which maps LINK_RE below (verbatim, its ops 34-42) through the closure
// fn@25953 (build 25959898, src/ui/BaseUI.hx:935). That closure tries one sheet after another
// with `cdb.IndexId.resolve@16854` and the FIRST HIT WINS, in this order (the
// op of each `r16 = r17.<sheet>` read):
//
//   39 gameTerm · 70 attribute · 134 affinity · 175 unit · 200 faction ·
//   212 icon · 265 item · 330 rarity · 359 itemType · 413 skill ·
//   486 statusType · 523 input · 568 gameBeat · 619 aptitude · 668 zone ·
//   682 job · 694 ach · 708 activityById
//
// and a term no sheet knows is printed as its raw id (ops 711-719). This
// walks the same order over thirteen of them, and the NAME each prints is its
// helper's `Name` case, read on build 25959898:
//
//   gameTerm, statusType   `texts.name` through the declension picker
//                          ($HText.gameTerm@21927 / $HText.statusType@21934,
//                          ops 13-17 of each)
//   itemType               the same, off the first type up the `inherit` chain
//                          that names itself ($HText.itemType@21760 ops 4-55)
//   attribute, affinity,   `name` ($HText.attribute@21948 ops 13-15; ops 143,
//   rarity, aptitude, icon 339 and 628 of the closure; $HText.icon@21511)
//   unit, item, gameBeat   `texts.name ?? id` ($HText.unit@21919 ops 13-19,
//                          $HText.item@21748 ops 18-26, ops 576-583 here)
//   faction                `texts.name` ($HText.faction@21938 ops 13-17; the
//                          closure's ops 199-210 return it as it is)
//   skill                  the name rule above ($HText.skill@23247; the link
//                          pass reads it at fn@27021 op 451 on build 26790459,
//                          the same order, sheet for sheet, at ops 38-708)
//
// The order is not cosmetic. With statusType tried before skill - which is
// what this did - `[Bleed]` read "Bleed" where the game prints the skill row's
// "Bleeding"; and with no unit, item or gameBeat step at all, an infusion's
// `[Nightling_Infusion_Tank]` ("Obedient Servant"), `[Staff_SummonDemon_Imp]`
// ("Vile Imp"), `[RefillableFlask]` ("Hess'tuss Flask") and `[AttackBlock]`
// ("Block") printed as raw ids. And a NAME goes through it too: thirteen skill
// ids are also an item, an item type or a faction (Trinket_Bee, Craft, ...),
// and a name that links one prints what the earlier sheet calls it.
//
// `faction` is walked for one text, and it is not a skill's: the item
// tooltip titles an infused piece's bonus block with
// `Texts.infusion.infusion_bonus({faction})` - "Infusion bonus ([Bee])" - and
// the link is what turns the row id into "Apix" (see ui/api.mjs
// `tooltipItem`). Three faction rows author no name (Starter, World, Craft);
// the game's helper returns that nothing, this prints the id.
//
// NOT walked: input, zone, job, ach, activity. Their helpers were not read
// and each would be a sheet nothing else here reads. No SKILL description,
// rank line or rune text on build 25959898 links an id that only one of them
// owns: the two input ids a skill text does link (`Attack`, `SignatureSkill`)
// are gameTerms first, and no input id is in a sheet walked after it - which
// matters because `input` sits in the MIDDLE of the order. (Six ITEM
// descriptions do link `job` - the craft tools, "[Blacksmith]s" on Hammer -
// and the game's job branch declines the name where this would print the
// bare id.) What each helper adds AROUND the name - a colour, the inline image
// an attribute, an affinity or an icon is drawn with - is not ported; the name
// is.
//
// Each sheet is read by LITERAL name, so the suite's sheet lint sees every one
// of them: a sheet this resolves names from is a sheet whose drift shows here.

// The letters after a bracket pick a grammatical form, and the table is the
// game's own - the static map `postfixToDeclension` that build 25959898's fn@48706
// (shiro/loc/Declensions.hx:20) fills. English rows author `v` and at most
// `plural`, so "s" is the only one that does anything today.
const DECLENSION = {
  s: 'plural', p: 'plural',
  lc: 'nominativeLc', l: 'nominativeLc',
  lcs: 'nominativeLcPlural', lcp: 'nominativeLcPlural', ls: 'nominativeLcPlural', lp: 'nominativeLcPlural',
  g: 'genitive', gp: 'genitivePlural', gs: 'genitivePlural',
  d: 'dative', dp: 'dativePlural', ds: 'dativePlural',
  a: 'accusative', ap: 'accusativePlural', as: 'accusativePlural',
  i: 'instrumental', ip: 'instrumentalPlural', is: 'instrumentalPlural',
  pr: 'prepositional', prp: 'prepositionalPlural', prs: 'prepositionalPlural',
};
// `shiro.loc.$Declensions.getDeclension@21860`: no postfix is `v`; a postfix
// the table knows is that field WHEN THE NAME AUTHORS IT and `v` otherwise;
// one it does not know throws, and the wrapper `$HText.getDeclension@21859`
// catches that and answers `v` too (its ops 4-42).
function declined(name, postfix) {
  if (!name || typeof name !== 'object') return typeof name === 'string' ? name : null;
  const form = postfix ? DECLENSION[postfix] : null;
  return (form && typeof name[form] === 'string' ? name[form] : name.v) ?? null;
}

// A skill's texts.name as text. Every skill name on builds 24452851 to
// 26790459 is a string (the column is a localizable string there), but the
// shape gameTerm, statusType, itemType and job author - a declension, `{ v,
// plural, ... }` - is a column's change away: such a name is read by its `v`,
// through the picker above, as those sheets' names are. Any other shape is
// no name, and says what it is - never "[object Object]".
function nameText(name) {
  if (typeof name === 'string') return { text: name };
  const v = name && typeof name === 'object' && !Array.isArray(name) ? declined(name, '') : null;
  if (typeof v === 'string') return { text: v };
  return {
    text: null,
    shape: Array.isArray(name) ? 'a list'
      : name && typeof name === 'object' ? `an object with no text \`v\` form (${Object.keys(name).slice(0, 4).join(', ') || 'no keys'})`
        : `a ${typeof name}`,
  };
}

// [sheet, row lookup, name]. The skill entry's name is the rule above, with
// the path it was reached on, so a name that links back to itself stops. The
// lookup keeps the sheet's literal name for the suite's sheet lint; the first
// element is what the walk asks of the build before it looks.
const LINK_SHEETS = [
  ['gameTerm', (cdb, id) => cdb.byId('gameTerm').get(id), (r, postfix) => declined(r.texts?.name, postfix)],
  ['attribute', (cdb, id) => cdb.byId('attribute').get(id), (r) => r.name],
  ['affinity', (cdb, id) => cdb.byId('affinity').get(id), (r) => r.name],
  ['unit', (cdb, id) => cdb.byId('unit').get(id), (r) => r.texts?.name],
  ['faction', (cdb, id) => cdb.byId('faction').get(id), (r) => r.texts?.name],
  ['icon', (cdb, id) => cdb.byId('icon').get(id), (r) => r.name],
  ['item', (cdb, id) => cdb.byId('item').get(id), (r) => r.texts?.name],
  ['rarity', (cdb, id) => cdb.byId('rarity').get(id), (r) => r.name],
  ['itemType', (cdb, id) => cdb.byId('itemType').get(id), (r, postfix, cdb) => {
    let t = r;
    for (let hops = 0; t && t.texts?.name == null && hops < 16; hops++) {
      t = t.inherit ? cdb.byId('itemType').get(t.inherit) : null;
    }
    return declined(t?.texts?.name, postfix);
  }],
  ['skill', (cdb, id) => cdb.byId('skill').get(id), (r, postfix, cdb, path, item) => skillNameRule(cdb, r.id, path, item)],
  ['statusType', (cdb, id) => cdb.byId('statusType').get(id), (r, postfix) => declined(r.texts?.name, postfix)],
  ['gameBeat', (cdb, id) => cdb.byId('gameBeat').get(id), (r) => r.texts?.name],
  ['aptitude', (cdb, id) => cdb.byId('aptitude').get(id), (r) => r.name],
];

// The walk, as { text, why }: text null when no walked sheet has the id, or
// when the skill it lands on has no name the rule can tell. A sheet this build
// does not ship holds no row, so the walk goes on past it as past an empty
// one - Cdb.sheet throws on a missing sheet, and a name is no place to stop a
// report over it: the schema diff names the sheet that went.
function linkName(cdb, term, postfix, path, item = null) {
  for (const [sheet, rowOf, nameOf] of LINK_SHEETS) {
    if (!cdb.sheets?.has(sheet)) continue;
    const row = rowOf(cdb, term);
    if (!row) continue;
    const name = nameOf(row, postfix, cdb, path, item);
    // The skill entry answers with the rule's { text, why }.
    if (name && typeof name === 'object' && 'text' in name) return name;
    // First hit wins even when the row names nothing: twenty-five attributes
    // ship an empty display name, and those read as their id rather than as a
    // hole in the sentence or as whatever a LATER sheet calls the same id.
    return { text: typeof name === 'string' && name ? name : term, why: null };
  }
  return { text: null, why: `no sheet the link pass walks holds ${term}`, cause: 'no-row' };
}

/**
 * The name a `[term]` link prints, or null when no walked sheet has the id.
 * `postfix` is the letters that followed the bracket. A skill the name rule
 * leaves unnamed prints as its id, as every other row that names nothing does.
 */
export function termName(cdb, term, postfix = '') {
  const t = linkName(cdb, term, postfix, []);
  if (t.text != null) return t.text;
  return LINK_SHEETS.some(([sheet, rowOf]) => cdb.sheets?.has(sheet) && rowOf(cdb, term)) ? term : null;
}

// The game's link pattern, verbatim: an id of at least two characters from
// [A-Za-z0-9_] that may carry `!` (print unformatted) or `;` (no reference) -
// both are stripped before the lookup (fn@25953 ops 10-37, build 25959898) - an optional
// `-option`, and then ANY LETTERS THAT FOLLOW THE BRACKET. Those letters are
// part of the match, so they are consumed: a sheet that declines reads them as
// the form to print ("[Attack]s" is the gameTerm's `plural`, "Attacks"), and
// every other branch simply returns its name, which drops them - "[Shield]s"
// (an attribute) prints "Shield" and "[AttackBlock]s" (a gameBeat) "Block",
// as does a term nothing resolves ("[Summon]s" is "Summon": ops 711-719 return
// `id + (matched(2) ?? "")`, the option, and nothing else). A bracket that is
// not a link - `[1.5]`, `[.55FP]` - keeps its brackets, as it does in game.
const LINK_RE = /\[([!;A-Za-z0-9][A-Za-z0-9_]+)(-([A-Za-z0-9_]+))?\]([A-Za-z]*)/g;
const HAS_LINK = new RegExp(LINK_RE.source);
// A name's tokens and links in one pass (fillName): a token, with the letters
// after it (a link's, once the token is one), or a link.
const NAME_TEXT = new RegExp(`${SKILL_TOKEN.source}([A-Za-z]*)|${LINK_RE.source}`, 'g');
export function fillLinks(cdb, text) {
  return String(text).replace(LINK_RE, (_, rawId, option, _optionName, postfix) => {
    const id = rawId.replace(/[!;]/g, '');
    return termName(cdb, id, postfix) ?? (id + (option ?? ''));
  });
}
