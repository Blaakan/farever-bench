// ---------------------------------------------------------------------------
// claims.mjs - what an audit row's "verified" stands on, and whether that
// still holds on the install in hand.
//
// A row of `bench audit` is verified on two kinds of evidence, and the KIND
// string the row was written with says neither which build it was established
// on nor whether that build is the one installed. So the standing is worked out
// as the row is printed, from the row's own record and the install:
//
//   MEASURED  the row's `measured` records (damage.mjs, engine.mjs), one per
//             capture or session it rests on:
//               { on, build, capture, quote?, settle?, history?, why? }
//             Which build a capture was recorded on is the capture's own fact -
//             its session rows or its file name (CAPTURES below) - never the
//             build accepted since: an --accept re-reads code and rows, it
//             does not play the game again. A measurement holds on the build
//             it was taken on and on no other until it is taken again. Taken
//             again, it reaches the audit as data - the work ledger's
//             settlement of the row's owed measurement (`settled`, below),
//             which stands on the build it was settled on and makes the
//             records before it history - never as an edit to this source; the
//             records here stay as the history from before the ledger.
//             Nothing here is guessed from the row's prose: the suite holds
//             every verified row whose text speaks of a measurement to
//             carrying a record, and each `quote` to being the row's own words.
//   READ      the row cites the client's functions (`name@findex`). The read
//             holds while every one of them still resolves onto a body the
//             fingerprint recorded as the same (drift.mjs resolveCitations, the
//             citation gate's own reader). A body that CHANGED, a stub, a
//             function the gate cannot find (in its words: `readOff`) - the
//             code under the row here is not
//             the body the accepted build carries (on an older build's copy
//             as on a newer one), so it is re-read. And a body nothing can
//             compare - one the fingerprint never hashed, a closure never
//             recorded or left among its twins, a placement the gate only
//             guessed, or every body at once when this copy carries no
//             fingerprint (a release does not ship model/fingerprint.json) or
//             the bytecode cannot be read - is not "the same": that read is
//             unchecked, and the row does not stand on it.
//
// On the accepted build itself the reads are not re-checked here: they rest
// only on what the acceptance checked, and elsewhere the bytecode is read once
// per process (some 0.8 s) to check them. What an acceptance checks is its
// gate's (drift.mjs acceptGate): that every cited number resolves. A body
// that CHANGED passes that - `--reanchor --write` moves its number with a
// warning, and the accept records the new body - so the shortcut is sound for
// a changed body only where the acceptance requires a re-read recorded for
// the body it records. No acceptance checks a body the replaced fingerprint
// never hashed, nor a citation it lets through stale. The second is on the
// record (the fingerprint's staleCitations, --with-stale-citations), so it is
// read back here: a row that cites one is not re-checked on this build, and
// says it was accepted stale.
//
// The KIND stays as written - "verified" - and the standing is said beside it,
// so a reader sees both what the row claimed and what still holds of it.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readHlb } from './lib/hl.mjs';
import { steamBuildId } from './lib/game.mjs';
import { acceptedBuild, citationRoots, loadFingerprint, resolveCitations, staleCitations, installIdentity } from './drift.mjs';
import { RATE_ENTRY, loadRateRecord } from './rate-record.mjs';

// The captures and sessions the audit's measurements were taken in before the
// work ledger, each with the build it was recorded on as the capture itself
// names it. A row's `measured` spreads one of these and adds its own `capture`
// words and `quote`. A session's measurements reach the audit as the ledger's
// settlements (auditStanding's `settled`), with no new constant per session.
export const CAPTURE_2026_10 = Object.freeze({ on: '2026-10-13', build: '25782799', capture: 'the 2026-10-13 capture (bench-probe.csv, probe v10)' });
export const CAPTURE_2026_08 = Object.freeze({ on: '2026-08-02', build: '24452851', capture: 'the pre-patch capture (bench-probe, 2026-08-02 to 2026-08-28)' });
// The PTR sessions of 2026-11-28 (probe v14), on build 26954612: each record says
// its build itself, since public build 26297974 was captured on the next day.
export const CAPTURE_2026_11_PTR = Object.freeze({ on: '2026-11-28', build: '26954612', capture: 'the 2026-11-28 sessions on build 26954612 (probe v14)' });
export const BY_HAND_2026_07 = Object.freeze({ on: '2026-07-30', build: '24452851', capture: 'read by hand in game between 2026-07-30 and 2026-08-02' });

// The days measurements were taken on, and the build each window's captures
// name. A record that gives a date and no build takes its build from here; a
// record's own build always wins, and the suite holds the two to agreeing. A
// date no window covers is "a capture whose build is not on record".
export const CAPTURES = [
  {
    first: '2026-10-13', last: '2026-10-14', build: '25782799', capture: CAPTURE_2026_10.capture,
    named: 'its session rows name an hlboot.dat of 14,789,204 bytes written 2026-10-08 - build 25782799 (25959898, accepted 2026-10-17, is 14,797,138 bytes)',
  },
  {
    first: '2026-07-30', last: '2026-08-29', build: '24452851', capture: CAPTURE_2026_08.capture,
    named: 'its file name, bench-probe.2026-08-02_2026-08-29.build-2026-07-29.csv, names the build installed 2026-07-29 - 24452851, whose data.cdb is the one the 2026-08-11 acceptance recorded; what was read by hand from 2026-07-30 on was read on the same install',
  },
];

/**
 * A row's measurements, as its record gives them: [{ on, build, capture, ... }].
 * A record with a date and no `build` takes the build CAPTURES has for that
 * date; `build: null` is a measurement whose build nobody can tell, and `why`
 * says why. A row with no record rests on reads alone.
 */
export function measuredOf(entry) {
  return (Array.isArray(entry?.measured) ? entry.measured : []).map((m) => {
    if (m.build !== undefined) return { ...m };
    const cap = m.on ? CAPTURES.find((c) => m.on >= c.first && m.on <= c.last) ?? null : null;
    return cap ? { ...m, build: cap.build, capture: m.capture ?? cap.capture }
      : { ...m, build: null, why: m.why ?? `no capture on record covers ${m.on ?? 'a measurement with no date'}` };
  });
}

// The installed build: as Steam names it, or, in a folder Steam did not
// install, as the copy's own custody.json records it (tools/custody.mjs
// writes one into every copy it makes) - taken only when that record's
// data.cdb and hlboot.dat hashes are this copy's, since a folder is matched by
// its hashes, never by its name. Null when neither says: the measured half
// cannot be told there, and `buildFrom` says why.
function installedBuild(game, meta) {
  const steam = steamBuildId(game);
  if (steam) return { build: steam, from: 'the Steam app manifest' };
  if (!game) return { build: null, from: null };
  let rec = null;
  try { rec = JSON.parse(readFileSync(join(game, 'custody.json'), 'utf8')); } catch { /* none, or unreadable */ }
  if (!rec) return { build: null, from: null, why: 'no Steam app manifest names it, and it holds no custody.json' };
  const ok = /^\d+$/.test(String(rec.buildid ?? '')) && !!rec.cdbSha && rec.cdbSha === meta?.cdbSha && (rec.bootSha ?? null) === (meta?.bootSha ?? null);
  return ok ? { build: String(rec.buildid), from: 'its custody.json' }
    : { build: null, from: null, why: 'no Steam app manifest names it, and its custody.json names another data.cdb or hlboot.dat' };
}

/**
 * What undoes a read, for one entry of the citation gate's report (drift.mjs
 * resolveCitations), in the gate's own words - or null when nothing does: a
 * function the gate cannot find, its body a server-only stub here, or a body
 * other than the one the fingerprint recorded. A number that only MOVED onto
 * the same body is the re-anchor's business and leaves the read standing; so
 * does a stub that was one when it was accepted (the row already says so).
 * Said with no direction in time: pointed at an older build's copy, the body
 * here is not "changed since", it is another one.
 *
 * A function the gate cannot find is "not in this build" only where no
 * reading of its spelling finds anything - the gate's own rule: "no longer
 * exists" is a claim about the game, and most of the time the truth is about
 * the spelling. Where the gate has a hint, the read says what the gate says:
 * a name that resolves under another spelling (`spelling`), a class or a
 * local's name (`class`, `local`) is "not found under that name here", with
 * the hint; a closure whose recorded body no function carries now (`anon`)
 * is "rewritten or gone".
 */
export function readOff(c, missing = false) {
  if (missing || c?.state === 'MISSING') {
    const h = c?.hint;
    if (h?.kind === 'anon') return 'rewritten or gone: no closure with its recorded body is here';
    if (h?.kind === 'spelling' && h.suggestion) {
      const oneOf = /\(one of \d+\)$/.exec(h.text ?? '')?.[0];
      return `not found under that name here; did you mean ${h.suggestion}${oneOf ? ` ${oneOf}` : ''}`;
    }
    if (h?.text) return `not found under that name here: ${h.text}`;
    return 'not in this build';
  }
  return c?.body === 'STRIPPED' ? 'a server-only stub here'
    : c?.body === 'CHANGED' ? 'another body here' : null;
}

// The citation gate's reader, once per process and install.
const citeCache = new Map();
export const NO_RECORD = 'this copy carries no record of the bodies the rows cite: model/fingerprint.json is not in it';
function citationReport(repoRoot, game) {
  const key = `${repoRoot}|${game}`;
  if (citeCache.has(key)) return citeCache.get(key);
  let out = null;
  try {
    const code = readHlb(`${game}/hlboot.dat`);
    const fp = loadFingerprint(repoRoot);
    // (This install's build: a citation whose lines name another build is
    // a read of that one - ELSEWHERE - and unchecked here.)
    let build = null;
    try { build = installIdentity(game).build ?? null; } catch { /* no build known: no line is read as another build's */ }
    const { report } = resolveCitations(code, citationRoots(repoRoot), { known: fp?.citations ?? null, deferred: fp?.staleCitations ?? null, build });
    const missing = new Set(staleCitations(report).filter((x) => x.state === 'MISSING').map((x) => x.key));
    out = report.filter((c) => c.printed && c.name && c.cached != null).map((c) => {
      const off = readOff(c, missing.has(`${c.name}@${c.cached}`));
      // And what leaves it unchecked: nothing positive says the body is the
      // one read - only body SAME on a placement the gate did not guess is.
      // A closure never recorded, or left among its twins, has no body to
      // compare (the gate says where its number lands now, when it lands on
      // a name); a body the fingerprint never hashed (UNHASHED, which the
      // gate defines as "not the same, unknown"), a stub with none on record,
      // and a SUSPECT pick, which the gate refuses to record, neither.
      const unchecked = off || (c.body === 'SAME' && !c.suspect) ? null
        : c.state === 'ELSEWHERE' ? `read on build ${c.readOn.join(', ')}, which this install is not`
        : c.state === 'ANON' ? (Array.isArray(c.twins) && c.twins.length ? 'a closure left among its twins'
          : c.named ? `no body on record, and its number lands on ${c.named}` : 'no body on record')
          : c.suspect ? 'placed by a guess the gate does not record'
            : 'no body on record';
      return {
        key: `${c.name}@${c.cached}`,
        // The function it resolves to: two spellings of one citation
        // ("Hero.attack@N", "ent.Hero.attack@N") are one read, said once.
        fn: c.qualified ? `${c.qualified}@${c.now ?? c.cached}` : c.state === 'ANON' ? `fn@${c.now ?? c.cached}` : `${c.name}@${c.cached}`,
        // How a row's text names it: `name@N`, or (the prose forms) the name and
        // the number both, the number standing alone.
        in: ((num) => (text) => text.includes(`${c.name}@${c.cached}`) || (text.includes(c.name) && num.test(text)))(
          new RegExp(`(?<![0-9])${c.cached}(?![0-9])`)),
        off, unchecked,
      };
    });
    // A copy with no fingerprint - every release zip and exe - has no body to
    // compare any read with; it says so once.
    out.noRecord = fp?.citations ? null : NO_RECORD;
  } catch (e) {
    out = { error: e.message };
  }
  citeCache.set(key, out);
  return out;
}

// A row's citations by the gate's own spelling (drift.mjs scanCitationSites,
// the main `name@N` form and `fn@N`), for when the bytecode cannot be read and
// the report that would match them is not there, and for matching what the
// acceptance deferred.
const CITED = /[A-Za-z_$][A-Za-z0-9_$.]*[A-Za-z0-9_$]@\d{3,6}\b(?!-\d)/g;

// What the acceptance in force recorded as NOT checked: the citations it let
// through stale, by the key the gate writes them under (`name@N`, `fn@N`).
// Read off the fingerprint, no bytecode needed; a copy that ships none (a
// release) has no such record to read.
const deferredCache = new Map();
function acceptedStale(repoRoot) {
  if (deferredCache.has(repoRoot)) return deferredCache.get(repoRoot);
  let keys = new Set();
  try {
    const fp = loadFingerprint(repoRoot);
    keys = new Set((Array.isArray(fp?.staleCitations) ? fp.staleCitations : []).map((d) => d?.key).filter(Boolean));
  } catch { /* an unreadable fingerprint defers nothing it can name */ }
  deferredCache.set(repoRoot, keys);
  return keys;
}

// --- a measurement taken again ---------------------------------------------------
// A session's measurement reaches the audit as data: `settled`, a Map from an
// entry's key to the settlements of its owed measurement -
//   [{ build, at, evidence: { bytes | size, sha256 }, met }]
// - the work ledger's `measurement-owed:<key>` items as a settlement records
// them, read by the caller. `build` is what the evidence was settled on, as
// the ledger records a build: { steamBuild, cdbSha, bootSha, branch }. `met`
// is the judgement's: whether the evidence met the accuracy bar. A met
// settlement is a measurement of THAT build: it makes the records before it
// history, and on this install it holds only when its build is the one
// installed, its hlboot.dat and data.cdb the install's own - worked out here,
// whatever the ledger says of its premise, so a settlement never carries to
// another build. One on the installed Steam build whose files are not shown
// to be the install's (another hlboot.dat, none on record, another data.cdb)
// is not credited, and says which file stops it (`differs`) - never "not on
// this build" about the build it names. A bare Steam build id in place of the
// object is read as that build with no hashes on record: it is never credited
// on an install whose hlboot.dat is known, and says so. One that did not meet
// the bar, or records no bar, holds nothing up and leaves the measurement
// owed: the audit never verifies by assuming.
function settlementsOf(list, build, meta) {
  return (Array.isArray(list) ? list : []).map((s) => {
    const b = s?.build && typeof s.build === 'object' ? s.build : { steamBuild: s?.build ?? null };
    const steam = b.steamBuild != null ? String(b.steamBuild) : null;
    const differs = !build || steam !== build ? null
      : meta?.bootSha && b.bootSha !== meta.bootSha
        ? (b.bootSha ? 'against another hlboot.dat than this install\'s' : 'with no hlboot.dat on record, so it cannot be told to be this install\'s')
        : meta?.cdbSha && b.cdbSha && b.cdbSha !== meta.cdbSha ? 'against another data.cdb than this install\'s' : null;
    const here = !!build && steam === build && !differs;
    const sha = String(s?.evidence?.sha256 ?? '').slice(0, 8);
    return { steam, here, differs, met: s?.met === true ? true : s?.met === false ? false : null, on: String(s?.at ?? '').slice(0, 10) || null, sha: sha || null };
  });
}

// Where an owed measurement was taken, as the audit and the work list name
// it: a build, a build whose settlement was made on other files than this
// install's (`differs`), a capture whose build is not on record, or - for a
// row whose every record is history - nothing current.
function placeOf(m, { why = true } = {}) {
  if (m.allHistory) return 'nothing current (every measured record it carries is marked history)';
  if (m.build == null) return `${m.capture ?? `a capture of ${m.on ?? 'no stated date'}`}, whose build is not on record${why && m.why ? ` (${m.why})` : ''}`;
  return m.differs ? `${m.build} (settled ${m.differs})` : m.build;
}

// The RATE entry's measurement is a count, and the count is recorded in
// model/rate-ledger.json with the data.cdb and hlboot.dat it was made on and
// verify's judgement of the rows it counted. A count of this install's rows,
// on this install, is that measurement taken on this build.
function rateCountedHere(repoRoot, meta) {
  const rec = loadRateRecord(repoRoot);
  return rec && rec.cdbSha && rec.cdbSha === meta?.cdbSha && (rec.bootSha ?? null) === (meta?.bootSha ?? null)
    && rec.rows?.onThisBuild === true ? rec : null;
}

/**
 * The standing of every audit row on this install: one entry per row, in
 * order - { measured: [...], elsewhere: [...], changed: [cite...],
 * unchecked: [cite...], again, holds, says } - and a summary. `settled` is
 * the Map of settlements above; `again` names the measurement taken again on
 * this build that the row stands on, and is its `says` when nothing is owed.
 * `elsewhere` is the row's measurements that are not history and were not
 * taken on this build; `changed` the reads whose code the gate cannot find
 * here, a stub here or another body than the one accepted (`readOff`);
 * `unchecked` the reads
 * nothing on this install could compare - on the accepted build, where reads
 * are not re-checked, the citations that acceptance let through stale. A row
 * holds only with none of the three. `says` is the sentence printed beside
 * the KIND, null where nothing is owed and nothing was taken again; `noRecord`
 * says, once, that this copy has no fingerprint to compare any read with;
 * `buildFrom` where the installed build was read, `buildWhy` why it cannot be
 * told.
 */
export function auditStanding(engine, { repoRoot, checkReads = null, settled = null } = {}) {
  const meta = engine.meta ?? engine.cdb?.meta ?? {};
  const game = meta.game ?? null;
  const installed = installedBuild(game, meta);
  const build = installed.build;
  const acc = acceptedBuild(repoRoot, meta);
  const onAccepted = !!acc?.same;
  const accName = acc ? `the build accepted ${String(acc.at).slice(0, 10)}` : 'the accepted build';
  const reads = (checkReads ?? !onAccepted) && game ? citationReport(repoRoot, game) : null;
  const readError = reads && !Array.isArray(reads) ? reads.error : null;
  // On the accepted build, the reads rest on the acceptance - all but those it
  // let through stale, which it says it did not check.
  const deferred = !reads && onAccepted ? acceptedStale(repoRoot) : null;
  const accDate = acc ? String(acc.at).slice(0, 10) : null;
  const list = (cites) => `${cites.slice(0, 3).join(', ')}${cites.length > 3 ? ` and ${cites.length - 3} more` : ''}`;
  // The citations a row's text matches, once per function they resolve to -
  // in the spelling the row itself writes where it writes one.
  const matched = (text, keep) => {
    const byFn = new Map();
    for (const c of reads.filter((x) => keep(x) && x.in(text))) {
      const was = byFn.get(c.fn);
      const mine = (x) => text.includes(x.key);
      if (!was || (mine(c) && (!mine(was) || c.key.length > was.key.length))) byFn.set(c.fn, c);
    }
    return [...byFn.values()];
  };
  const rows = engine.audit.map((a) => {
    const text = `${a.what ?? ''} ${a.why ?? ''}`;
    const measured = measuredOf(a);
    // The measured half stands when every measurement the row rests on - its
    // records that are not history - was taken on the build installed. A
    // measurement taken again since (a settlement that met the bar, or the
    // RATE entry's count of this install's rows) is what it rests on now,
    // and the records before it are history.
    const sets = settlementsOf(a.key != null ? settled?.get?.(a.key) : null, build, meta);
    const met = sets.filter((s) => s.met);
    const metHere = met.filter((s) => s.here);
    const rateHere = RATE_ENTRY.test(a.what ?? '') ? rateCountedHere(repoRoot, meta) : null;
    const latest = met.reduce((x, y) => (!x || (y.on ?? '') >= (x.on ?? '') ? y : x), null);
    // A row whose every record is history rests on no measurement now: it is
    // owed one on every build, never left standing on none.
    const current = measured.filter((m) => !m.history);
    const elsewhere = metHere.length || rateHere ? []
      : latest ? [{ on: latest.on, build: latest.steam, capture: `the session settled on ${latest.on ?? 'a date not on record'}`, ...(latest.differs ? { differs: latest.differs } : {}) }]
        : measured.length && !current.length ? [{ on: null, build: null, allHistory: true, capture: 'the measurement its history records describe' }]
          : current.filter((m) => !(build && m.build === build));
    const again = metHere.length ? (({ steam, on, sha }) => `measured again on ${steam}, ${on ?? 'no date on record'}, evidence ${sha ?? 'not on record'}`)(metHere.reduce((x, y) => ((y.on ?? '') >= (x.on ?? '') ? y : x)))
      : rateHere ? `counted again on this build, ${String(rateHere.at ?? '').slice(0, 10) || 'no date on record'} (model/rate-ledger.json)` : null;
    const off = Array.isArray(reads) ? matched(text, (c) => c.off) : [];
    const changed = off.map((c) => `${c.key} (${c.off})`);
    // The bytecode could not be read: no citation of the row is checked, and
    // none of them is taken as standing.
    const offFns = new Set(off.map((c) => c.fn));
    const unchecked = Array.isArray(reads)
      ? matched(text, (c) => !c.off && c.unchecked).filter((c) => !offFns.has(c.fn)).map((c) => `${c.key} (${c.unchecked})`)
      : readError ? [...new Set(text.match(CITED) ?? [])].map((k) => `${k} (the bytecode could not be read)`)
        : deferred?.size ? [...new Set(text.match(CITED) ?? [])].filter((k) => deferred.has(k))
          .map((k) => `${k} (accepted stale on ${accDate}, --with-stale-citations)`) : [];
    const bits = [];
    if (elsewhere.some((m) => m.allHistory)) {
      bits.push('every measured record it carries is marked history: it rests on no measurement now, on this build or any other');
    } else if (elsewhere.length) {
      const named = [...new Set(elsewhere.map((m) => placeOf(m)))];
      // A settlement on the installed build's number, on other files, is not
      // "another build": it says which file, and that it is not credited.
      bits.push(`measured on ${named.join(' and ')}, ${!build ? 'and this install\'s build cannot be told'
        : elsewhere.every((m) => m.build === build) ? 'so it is not credited on this install' : `not on this build (${build})`}`);
    }
    if (elsewhere.length) {
      // Settled on this build, and not credited: said, and still owed.
      for (const s of sets.filter((x) => x.here && !x.met)) {
        bits.push(`settled on ${s.steam}${s.on ? `, ${s.on}` : ''}, ${s.met === false ? 'and its evidence did not meet the bar' : 'no bar recorded'}`);
      }
    }
    if (changed.length) bits.push(`the code it cites here differs from the body ${accName} carries: ${list(changed)} - re-read`);
    if (unchecked.length) bits.push(`read on another build and not re-checked on this one: ${list(unchecked)}`);
    return { measured, elsewhere, changed, unchecked, again, holds: !bits.length, says: bits.length ? bits.join('; ') : again };
  });
  const verified = engine.audit.map((a, i) => [a, rows[i]]).filter(([a]) => a.severity === 'verified');
  // Why a row's measured half does not stand: no measurement now (every
  // record history), a settlement on this build's number on other files, or
  // a measurement of another build - or of one this install cannot be
  // matched to, where its build cannot be told.
  const owedAs = (r) => (r.elsewhere.some((m) => m.allHistory) ? 'none'
    : r.elsewhere.length && build && r.elsewhere.every((m) => m.build === build) ? 'files'
      : r.elsewhere.length ? 'elsewhere' : null);
  return {
    build, buildFrom: installed.from ?? null, buildWhy: installed.why ?? null,
    onAccepted, readError, noRecord: Array.isArray(reads) ? reads.noRecord ?? null : null, rows,
    summary: {
      verified: verified.length,
      standing: verified.filter(([, r]) => r.holds).length,
      measuredElsewhere: verified.filter(([, r]) => owedAs(r) === 'elsewhere').length,
      settledOnOtherFiles: verified.filter(([, r]) => owedAs(r) === 'files').length,
      noCurrentMeasurement: verified.filter(([, r]) => owedAs(r) === 'none').length,
      readChanged: verified.filter(([, r]) => r.changed.length).length,
      readUnchecked: verified.filter(([, r]) => r.unchecked.length).length,
    },
  };
}

// From `at` in `text`, the clause that starts there: up to a full stop at
// bracket depth 0 that `stops` accepts for the words after it, or up to the
// bracket the clause sits inside closing, or the end of the text. Never cut
// inside a bracket: "[597, 854)" opens and closes one, and a quote that starts
// inside "(...)" ends where that bracket does. Longer than `cap`, it is cut at
// the last clause break at depth 0 before the cap, and says so.
function clauseFrom(text, at, stops, cap = 600) {
  let depth = 0;
  let end = text.length;
  const breaks = [];
  for (let i = at; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') {
      if (depth === 0) { end = i; break; }
      depth--;
    } else if (depth === 0 && /[.;,]/.test(ch) && /\s/.test(text[i + 1] ?? '')) {
      if (ch === '.' && stops(text.slice(i + 1).trimStart())) { end = i + 1; break; }
      breaks.push(i + 1);
    } else if (depth === 0 && ch === ' ' && text[i + 1] === '-' && text[i + 2] === ' ') breaks.push(i);
  }
  const said = text.slice(at, end).trim();
  if (said.length <= cap) return said;
  const cut = breaks.filter((b) => b - at <= cap).pop();
  return `${text.slice(at, cut ?? at + cap).replace(/[\s,;]+$/, '')} ...`;
}

// The row's own words for settling it in game: its "To settle ...", "WHAT
// SETTLES IT ...", "Still to settle ..." or "MEASURE: ..." clause, running on
// over the sentences that explain it until one opens on a word in capitals.
export function settleSentence(why) {
  const s = String(why ?? '');
  const m = /To settle(?: in game)?:|WHAT (?:WOULD )?SETTLES? (?:IT|THE REST)[^:]*:|Still (?:to settle|owed)[^:]*:|MEASURE:/.exec(s);
  if (!m) return null;
  return clauseFrom(s, m.index, (next) => /^(?:[A-Z]{4,}\b|MEASURED\b)/.test(next), 1200);
}

// What an owed item says to do: the record's own `settle`; else the row's own
// clause for settling it; else the row's own words for the measurement, from
// the record's `quote`, to be taken again - never a history record's, which
// is what was measured on a build before. A record with none of these says
// which capture to repeat.
function settleFor(a, owed) {
  const own = owed.find((m) => m.settle)?.settle;
  if (own) return own;
  const clause = settleSentence(a.why);
  if (clause) return clause;
  const why = String(a.why ?? '');
  for (const m of owed) {
    const at = m.quote ? why.indexOf(m.quote) : -1;
    if (at >= 0) return `take again what it quotes - ${clauseFrom(why, at, (next) => /^[A-Z(]/.test(next))}`;
  }
  return `take again the measurement it rests on - ${[...new Set(owed.map((m) => m.capture ?? m.on ?? 'a capture'))].join('; ')} - as its WHY describes it`;
}

/**
 * The rows whose measurement is owed on this build, for a work list - every
 * verified row that rests on a capture of another build, and the RATE entry,
 * the one figure that says how far the whole model is from a capture:
 * [{ key, kind, what, measuredOn, settle }]. `key` is the entry's own, the
 * same on every build whatever its WHAT counts off the install; `kind` its
 * KIND (the RATE entry is an assumption, not a verified row); `settle` is the
 * row's own words for how to settle it. `allHistory` marks a row whose every
 * record is history, `otherFiles` one owed only for a settlement on the
 * installed build's number with other files.
 */
export function owedMeasurements(engine, opts = {}) {
  const st = auditStanding(engine, { ...opts, checkReads: false });
  return engine.audit
    .map((a, i) => ({ a, r: st.rows[i] }))
    .filter(({ a, r }) => (a.severity === 'verified' || RATE_ENTRY.test(a.what ?? '')) && r.elsewhere.length)
    .map(({ a, r }) => ({
      key: a.key ?? null,
      kind: a.severity ?? null,
      what: a.what,
      measuredOn: [...new Set(r.elsewhere.map((m) => placeOf(m, { why: false })))],
      ...(r.elsewhere.some((m) => m.allHistory) ? { allHistory: true } : {}),
      ...(r.elsewhere.every((m) => m.differs) ? { otherFiles: true } : {}),
      settle: settleFor(a, r.elsewhere),
    }));
}

// What a work list says of an owed measurement, by its entry's KIND: a
// verified row was verified on that measurement; any other row - the RATE
// entry is an assumption - was only measured there, and is not called
// verified. A row whose every record is history was measured on no build it
// still rests on, and says that instead. One settled on the installed build's
// number with other files (`otherFiles`) was taken on that number: it is not
// credited on this install, which is not "not taken on this build".
export function owedWhy(o) {
  const on = (o.measuredOn ?? []).join(' and ');
  const a = `${/^[aeiou]/i.test(o.kind ?? '') ? 'an' : 'a'} ${o.kind ?? 'row'}`;
  const notHere = o.otherFiles ? 'and not credited on this install' : null;
  return `"${o.what}" - ${o.allHistory
    ? `${o.kind === 'verified' ? 'a verified row' : a} whose every measured record is marked history: it rests on no measurement now, on this build or any other`
    : o.kind === 'verified'
      ? `verified on a measurement of ${on}, ${notHere ?? 'and not taken on this build'}`
      : `${a} measured on ${on}, ${notHere ?? 'and not measured on this build'}`}`
    + (o.settle ? ` - ${o.settle}` : ' - the row says no way to settle it; read it (bench audit)');
}
