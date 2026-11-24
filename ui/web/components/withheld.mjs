// ---------------------------------------------------------------------------
// components/withheld.mjs - what the optimize result says of the gear rows the
// search was not offered: how many, and how many of each kind, in the words
// `bench optimize` prints them in.
//
// The kinds are the catalog's (src/catalog.mjs withheld: nothing in the install
// hands the row out, its id reads like a dev/test row, it has no name - or a
// placeholder for one - that anything names) and ui/view.mjs withheldReason's
// own `level` (every copy of the row exists above the character). A kind this
// table does not know is still counted, under its own name, never folded into
// another. No DOM and no App here, so the suite imports it as the page does.
// ---------------------------------------------------------------------------

export const WITHHELD_WORDS = {
  unreleased: 'nothing in this install hands out',
  dev: 'whose id reads like a dev/test row',
  nameless: 'with no name (or a placeholder for one) that nothing names',
  level: 'that only exist above this level',
};

/** "2 gear rows (1 whose id reads like a dev/test row, 1 with no name ...)" for `search.gear.withheld`. */
export function withheldSummary(list) {
  const rows = Array.isArray(list) ? list : [];
  const counts = new Map();
  for (const w of rows) counts.set(w?.kind, (counts.get(w?.kind) ?? 0) + 1);
  const kinds = [...Object.keys(WITHHELD_WORDS).filter((k) => counts.has(k)), ...[...counts.keys()].filter((k) => !(k in WITHHELD_WORDS))];
  const bits = kinds.map((k) => `${counts.get(k)} ${WITHHELD_WORDS[k] ?? `held back as "${k ?? 'no kind given'}"`}`);
  return `${rows.length} gear ${rows.length === 1 ? 'row' : 'rows'}${bits.length ? ` (${bits.join(', ')})` : ''}`;
}
