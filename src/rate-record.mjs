// ---------------------------------------------------------------------------
// rate-record.mjs - whose figures the audit's RATE entry quotes.
//
// The entry "RATE against the capture, like for like" (damage.mjs) quotes the
// Rogue's damage a second against the rows of 2026-10-13: sixteen `bench
// verify` ledgers, one per talent step, each over that step's three rotation
// windows - 48 windows the session's journal marked, which
// tools/rate-ledger.mjs holds. That is some 40 s of work, so the figures are
// counted by that tool and not when the audit prints. They used to be quoted
// as fact on a tree they no longer described (after the two hotfixes the entry
// still read 528.5 where the tree in hand counted 530.1) with nothing to say
// so. So a count is RECORDED with what it was counted on, and the audit says,
// as it prints, whether that is the tree and the install in hand - hashing
// the code is cheap where counting is not:
//
//   model/rate-ledger.json   written by `node tools/rate-ledger.mjs --write`,
//                            which refuses to record a count the entry does
//                            not quote: the figures, the source tree, the
//                            data.cdb and hlboot.dat they were priced on, and
//                            which build the capture's rows are of (verify's
//                            own sentence for it, and the facts it was made
//                            of - told as the count's, never as this
//                            install's)
//   the source tree          one hash over src/ and bin/ - the code that
//                            prices the fight and the command that counts it -
//                            by path and by content with line endings
//                            normalised, as drift.mjs treeHash does for the
//                            suite's stamp. The record is in model/ and is
//                            not hashed; both ship with the download.
//
// What the entry must quote of a count is held loosely, so that a re-measure
// can reword the entry and keep the check: the headline "reads <+x.x%> a
// second" in `what`, and in `why` the model's and the capture's rates, the
// per-hit part ("<+x.x%> in size"), the count part ("<+x.x%> in number") and
// the steps' highest and lowest. The sentence this module writes is appended
// to the entry's `why` after the entry is built, so a recount replaces the
// figures and leaves this alone.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATE_ENTRY = /^RATE against the capture, like for like/;
// How the sentence below opens, so it can be told from the entry's own text.
export const PROVENANCE = 'WHOSE FIGURES:';
const REPO = fileURLToPath(new URL('..', import.meta.url));

export function rateRecordPath(repoRoot = REPO) {
  return join(repoRoot, 'model', 'rate-ledger.json');
}

export function loadRateRecord(repoRoot = REPO) {
  const p = rateRecordPath(repoRoot);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

// What the download leaves out of a folder it takes whole is left out here
// too (release.mjs NEVER, and dotted names), so a download hashes as its tree.
const NOT_SHIPPED = /^(node_modules|dist|out|bench-layouts-.*)$/;
const treeCache = new Map();
export function modelTreeHash(repoRoot = REPO) {
  if (treeCache.has(repoRoot)) return treeCache.get(repoRoot);
  const files = [];
  const walk = (rel) => {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isFile()) { files.push(rel); return; }
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith('.') || NOT_SHIPPED.test(name)) continue;
      walk(`${rel}/${name}`);
    }
  };
  for (const d of ['src', 'bin']) walk(d);
  const sum = createHash('sha256');
  for (const rel of files.sort()) {
    const body = readFileSync(join(repoRoot, rel)).toString('latin1').replace(/\r\n/g, '\n');
    sum.update(`${rel}\u0000${createHash('sha256').update(body, 'latin1').digest('hex')}\n`);
  }
  const out = sum.digest('hex').slice(0, 16);
  treeCache.set(repoRoot, out);
  return out;
}

const pct = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;

// The text a count puts in the entry: [where, text] pairs, every one of which
// the entry has to contain. A rate is matched as a whole number ("530.1" is
// not found in "1530.1" or "530.15").
export function quotedOf(figures) {
  const f = figures;
  return [
    ['what', `reads ${pct(f.delta)} a second`],
    ['why', f.model.toFixed(1)],
    ['why', f.capture.toFixed(1)],
    ['why', `${pct(f.perHit)} in size`],
    ['why', `${pct(f.count)} in number`],
    ['why', pct(f.steps.max)],
    ['why', pct(f.steps.min)],
  ];
}

/** The pieces of a count the entry does not quote: [] when it quotes them all. */
export function unquoted(entry, figures) {
  const has = (text, s) => {
    if (!/^[0-9.]+$/.test(s)) return text.includes(s);
    const esc = s.replace(/\./g, '\\.');
    return new RegExp(`(^|[^0-9.])${esc}([^0-9]|\\.(?![0-9])|$)`).test(text);
  };
  // The entry's own text, without the sentence below: that one may quote the
  // RECORD's figures, and must not vouch for the entry.
  const own = (where) => String(entry?.[where] ?? '').split(` ${PROVENANCE}`)[0];
  return quotedOf(figures).filter(([where, s]) => !has(own(where), s)).map(([where, s]) => `${where}: ${s}`);
}

const short = (sha) => (sha ? String(sha).slice(0, 12) : 'unknown');

// Which build the capture's rows are of, as the COUNT judged it: verify's
// sentence (capture.mjs captureEra) about the install the count was made on,
// whose "the installed one" is that machine's hlboot.dat on that day - never
// this install's, which after a patch is every install's. A record written
// since keeps the facts the sentence was made of (`rows.boot`, the counting
// install's hlboot.dat, and `rows.sessions`, what the capture's session rows
// name), and is told from them in the past tense; an older one quotes the
// count's own sentence as the count's, its "is" about the install put in the
// count's past.
const ROWS_SO = 'so its model side was priced on the data of the install it was counted on, not on the build the rows were dealt on';
export function rowsSentence(record) {
  const r = record?.rows;
  if (!r?.reason) return '';
  const at = String(record.at ?? '').slice(0, 10) || 'an unknown date';
  const other = r.boot && Array.isArray(r.sessions)
    ? r.sessions.find((s) => s.bootBytes != null && (s.bootBytes !== r.boot.bytes || s.bootDay !== r.boot.day)) : null;
  if (r.onThisBuild === false && other) {
    return ` The rows were dealt on another build than the count was made on: their session row (${other.probe ?? 'probe ?'}, ${other.day}) names an hlboot.dat of ${other.bootBytes} bytes written ${other.bootDay}, `
      + `and the count was made on one of ${r.boot.bytes} bytes written ${r.boot.day} - ${ROWS_SO}.`;
  }
  if (r.onThisBuild === true && r.boot) {
    return ` The rows were recorded on the build the count was made on (${at}): their session row names the hlboot.dat it was made on, of ${r.boot.bytes} bytes written ${r.boot.day}.`;
  }
  const then = String(r.reason)
    .replace(/, and the installed one is (\d+) bytes written (\S+)/g, ', and the one installed for the count was $1 bytes written $2')
    .replace(/the installed hlboot\.dat/g, 'the hlboot.dat installed for the count')
    .replace(/this boot was installed/g, 'the boot of the count was installed')
    .replace(/\bthis build\b/g, 'the build of the count');
  return ` The rows, as the count judged them on the install it was made on (${at}): ${then}${r.onThisBuild === false ? ` - ${ROWS_SO}` : ''}.`;
}

// The sentence, from what is known as the audit prints. Pure: the caller
// hands in the record, the tree hash and the install's hashes.
export function rateProvenance({ record, tree, cdbSha = null, bootSha = null, entry }) {
  const how = '`node tools/rate-ledger.mjs --write` counts them (sixteen ledgers over the 48 windows it holds, some 40 s, which is why the audit does not as it prints) and records the count';
  if (!record?.figures) {
    return `${PROVENANCE} no count of them is recorded (${record ? 'model/rate-ledger.json cannot be read' : 'there is no model/rate-ledger.json'}), so nothing says which model or build they are of - ${how}.`;
  }
  const rows = rowsSentence(record);
  const at = String(record.at ?? '').slice(0, 10) || 'an unknown date';
  const missing = unquoted(entry, record.figures);
  if (missing.length) {
    return `${PROVENANCE} the figures above are NOT the count recorded in model/rate-ledger.json (${at}, source tree ${record.tree}: ${pct(record.figures.delta)}, `
      + `${record.figures.model.toFixed(1)} against ${record.figures.capture.toFixed(1)}), so nothing records which model or build they are of - ${how}.${rows}`;
  }
  const sameTree = record.tree === tree;
  const sameBuild = record.cdbSha === cdbSha && (record.bootSha == null || bootSha == null || record.bootSha === bootSha);
  if (sameTree && sameBuild) {
    return `${PROVENANCE} counted ${at} by tools/rate-ledger.mjs on this source tree (${tree}) and this install's data.cdb and hlboot.dat (model/rate-ledger.json) - they are this model's.${rows}`;
  }
  const what = [!sameTree ? `source tree ${record.tree} (this one is ${tree})` : '', !sameBuild ? `data.cdb ${short(record.cdbSha)} (this install's is ${short(cdbSha)})` : ''].filter(Boolean).join(' and ');
  return `${PROVENANCE} counted ${at} by tools/rate-ledger.mjs on ${what} - a change to the ${!sameTree && !sameBuild ? 'model and the data' : !sameTree ? 'model' : 'data'} since is NOT in them; ${how}.${rows}`;
}

// Append the sentence to the RATE entry of an audit list, in place. Reads the
// record and hashes the tree once per process.
export function addRateProvenance(audit, cdb, { repoRoot = REPO } = {}) {
  const entry = audit.find((a) => RATE_ENTRY.test(a?.what ?? ''));
  if (!entry) return audit;
  const sentence = rateProvenance({ record: loadRateRecord(repoRoot), tree: modelTreeHash(repoRoot),
    cdbSha: cdb?.meta?.cdbSha ?? null, bootSha: cdb?.meta?.bootSha ?? null, entry });
  entry.why = `${entry.why} ${sentence}`;
  return audit;
}
