#!/usr/bin/env node
// ---------------------------------------------------------------------------
// rate-ledger.mjs - count the figures of the audit's RATE entry, and record
// the count with what it was counted on.
//
//   node tools/rate-ledger.mjs                 the count, printed
//   node tools/rate-ledger.mjs --check         ...and whether the entry quotes it
//   node tools/rate-ledger.mjs --write         ...and, when it does, the record
//   node tools/rate-ledger.mjs --row <sheet>:<id>.<column>=<value>
//                                              the count with a row as given
//   node tools/rate-ledger.mjs -- <verify flags>
//                                              the count with more verify flags
//   options: --game <dir>  --capture <file>  --jobs <n> (2)  --json
//
// The entry "RATE against the capture, like for like" (src/damage.mjs) quotes
// the Rogue's damage a second on the dummy she pressed against the model's
// own rotation of the same presses: the capture recorded on 2026-10-13
// (Emsey, sixteen talent steps of three 30 s rotations each, the session's
// journal marking every rotation's start and end in the log's own `ts_ms`).
// Each step is one `bench verify` ledger over its three windows, held to the
// instance fought, priced from behind over a 92 s fight:
//
//   bench verify --character Emsey --target Dummy --window <a>..<b> x3
//                --behind-fraction 1 --fight 92 --json
//
// and the figures pool the sixteen: damage a second over the time in play
// (the model's 92 s a step, the capture's seconds in play), the per-hit part
// (the capture's own hits repriced at the model's mean, lines both sides
// have), the count part (what is left of the rate), each step's own rate, and
// the hits left out (on the dummies beside the one pressed). That is sixteen
// processes and some 40 s, which is why the audit does not count them as it
// prints and src/rate-record.mjs says, instead, whose count it quotes:
// --write records this count in model/rate-ledger.json with the source tree,
// the data.cdb and hlboot.dat it was priced on and which build the rows are
// of - and refuses to when the entry does not quote it, saying what it must.
//
// --row prices the count with one cell of a row as given - the capture's
// build's value of a row a patch moved, say, so that what the patch did to a
// figure can be told from what the model does. The cell is set as the sheet
// is read in each verify process, and a sheet, row or column that does not
// exist is a failure. Such a count is printed, never recorded; nor is one
// with flags after `--`, which go to every verify as they are (another way of
// pricing the same windows, for a second figure the entry may quote).
//
// The windows are the journal's: its blocks of the Rogue's talent steps,
// those of 25 s and more (two of step 11 were cut short at 21 s and 14 s and
// re-recorded, seg1b and seg3b). Without the log that holds them, nothing
// here can be counted: a log a person moved aside is named with --capture.
// Nothing else moves it - the probe appends to one log across builds.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rateRecordPath, modelTreeHash, unquoted, quotedOf, RATE_ENTRY, PROVENANCE } from '../src/rate-record.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// A date as captureEra writes one (ms -> YYYY-MM-DD).
const dayOf = (ms) => (ms == null ? null : new Date(ms).toISOString().slice(0, 10));

// Every window, as the journal names its block: [label, from, to] in the
// log's ts_ms. Three to a step, in the order the steps were played.
export const STEPS = [
  ['ref2-LethalPoison-only', [[1791852641030, 1791852671587], [1791852675930, 1791852706199], [1791852709131, 1791852739553]]],
  ['talent-1-Envenom-1', [[1791852819832, 1791852850386], [1791852854758, 1791852885288], [1791852890115, 1791852920647]]],
  ['talent-2-PowerfulToxins-1', [[1791853011267, 1791853041854], [1791853047436, 1791853077973], [1791853080812, 1791853111304]]],
  ['talent-3-PowerfulToxins-2', [[1791853168664, 1791853199173], [1791853201269, 1791853231778], [1791853236745, 1791853267281]]],
  ['talent-4-DeadlyPoison-1', [[1791853313359, 1791853343692], [1791853347971, 1791853378264], [1791853381181, 1791853411493]]],
  ['talent-5-DeadlyPoison-2', [[1791853458947, 1791853489262], [1791853495343, 1791853525666], [1791853528549, 1791853559076]]],
  ['talent-6-AcidicSplatter-1', [[1791853608122, 1791853638636], [1791853644302, 1791853674766], [1791853677517, 1791853708072]]],
  ['talent-7-NoxiousStratagem-1', [[1791853759405, 1791853789998], [1791853793662, 1791853824271], [1791853827549, 1791853858133]]],
  ['talent-8-NoxiousStratagem-2', [[1791853909451, 1791853940082], [1791853943682, 1791853974267], [1791853979233, 1791854009813]]],
  ['talent-9-VenomInfusion-1', [[1791854059953, 1791854090467], [1791854096829, 1791854127406], [1791854129473, 1791854160019]]],
  ['talent-10-ImprovedMixture-1r', [[1791854251670, 1791854282231], [1791854283525, 1791854314094], [1791854315291, 1791854345713]]],
  ['talent-11-ImprovedMixture-2', [[1791854414841, 1791854445381], [1791854448327, 1791854478792], [1791854495225, 1791854525752]]],
  ['talent-12-IntentToKill-1', [[1791854582300, 1791854612799], [1791854616198, 1791854646710], [1791854647885, 1791854678381]]],
  ['talent-13-IntentToKill-2', [[1791854728317, 1791854758862], [1791854765052, 1791854795628], [1791854796801, 1791854827321]]],
  ['talent-14-OpportunityStrike-1', [[1791854906891, 1791854937415], [1791854944573, 1791854975046], [1791854977172, 1791855007693]]],
  ['talent-15-FinishTheJob-1', [[1791855067519, 1791855098064], [1791855099321, 1791855129892], [1791855135124, 1791855165656]]],
];
export const CHARACTER = 'Emsey';
export const VERIFY_FLAGS = ['--target', 'Dummy', '--behind-fraction', '1', '--fight', '92'];

// `<sheet>:<id>.<column>[.<field>...]=<value>`, the value read as JSON when
// it parses (3, "x", null) and as a string when it does not.
export function parseRow(spec) {
  const m = /^([A-Za-z0-9_@]+):([^.=]+)\.([A-Za-z0-9_.]+)=(.*)$/.exec(spec ?? '');
  if (!m) throw new Error(`--row ${spec}: expected <sheet>:<id>.<column>=<value>`);
  let value;
  try { value = JSON.parse(m[4]); } catch { value = m[4]; }
  return { sheet: m[1], id: m[2], path: m[3].split('.'), value };
}

// The preload a verify process starts with when rows are given: the cells are
// set on the raw sheets the moment a Cdb is built from them, before anything
// indexes them.
export function rowPreload(rows) {
  const cdbUrl = pathToFileURL(join(ROOT, 'src', 'cdb.mjs')).href;
  const src = `import { Cdb } from ${JSON.stringify(cdbUrl)};
const rows = ${JSON.stringify(rows)};
Object.defineProperty(Cdb.prototype, 'raw', { configurable: true, set(raw) {
  for (const r of rows) {
    const sheet = (raw.sheets ?? []).find((s) => s.name === r.sheet);
    if (!sheet) throw new Error('--row: no sheet ' + r.sheet);
    const line = (sheet.lines ?? []).find((l) => l.id === r.id);
    if (!line) throw new Error('--row: no ' + r.sheet + ' row ' + r.id);
    let at = line;
    for (const k of r.path.slice(0, -1)) { if (at[k] == null || typeof at[k] !== 'object') throw new Error('--row: ' + r.id + ' has no ' + r.path.join('.')); at = at[k]; }
    if (!(r.path[r.path.length - 1] in at)) throw new Error('--row: ' + r.id + ' has no ' + r.path.join('.'));
    at[r.path[r.path.length - 1]] = r.value;
  }
  Object.defineProperty(this, 'raw', { value: raw, writable: true, enumerable: true, configurable: true });
} });`;
  return `data:text/javascript,${encodeURIComponent(src)}`;
}

function verifyStep(windows, { game = null, capture = null, rows = [], extra = [] } = {}) {
  const args = [
    ...(rows.length ? ['--import', rowPreload(rows)] : []),
    join(ROOT, 'bin', 'bench.mjs'), 'verify', '--character', CHARACTER,
    ...windows.flatMap(([a, b]) => ['--window', `${a}..${b}`]), ...VERIFY_FLAGS, '--json',
    ...(capture ? ['--capture', capture] : []), ...extra,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...(game ? { FAREVER_DIR: game } : {}), NO_COLOR: '1' } });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`verify exited ${code}: ${err.trim().split('\n').slice(-3).join(' / ')}`));
      try { resolve(JSON.parse(out.slice(out.indexOf('{')))); } catch (e) { reject(new Error(`verify printed no ledger: ${e.message}`)); }
    });
  });
}

/** Count the sixteen steps. Returns {figures, steps, lines, rows}. */
export async function count({ game = null, capture = null, rows = [], extra = [], jobs = 2 } = {}) {
  const results = new Array(STEPS.length);
  let next = 0;
  const worker = async () => {
    while (next < STEPS.length) {
      const i = next++;
      results[i] = await verifyStep(STEPS[i][1], { game, capture, rows, extra });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, STEPS.length)) }, worker));
  const tot = { md: 0, ms: 0, ld: 0, ls: 0, leftHits: 0, leftDmg: 0, repriced: 0, both: 0 };
  const lines = new Map();
  const steps = [];
  STEPS.forEach(([label], i) => {
    const j = results[i];
    const r = j.totals.rate;
    if (!(j.totals.liveDamage > 0)) throw new Error(`${label}: the capture holds no ${CHARACTER} rows on the dummy in its windows - the log they are in was recorded 2026-10-13; name it with --capture if it was moved aside`);
    tot.md += j.totals.modelDamage; tot.ms += r.modelSeconds; tot.ld += j.totals.liveDamage; tot.ls += r.liveSeconds;
    tot.leftHits += j.target?.leftOut?.hits ?? 0; tot.leftDmg += j.target?.leftOut?.total ?? 0;
    for (const row of j.rows) {
      if (row.status !== 'BOTH') continue;
      tot.repriced += row.liveHits * row.modelMean; tot.both += row.liveDamage;
      const e = lines.get(row.id) ?? { name: row.name ?? row.id, mh: 0, lh: 0, md: 0, ld: 0 };
      e.mh += row.modelHits; e.lh += row.liveHits; e.md += row.modelDamage; e.ld += row.liveDamage;
      lines.set(row.id, e);
    }
    steps.push({ label, delta: r.delta });
  });
  const model = tot.md / tot.ms, capRate = tot.ld / tot.ls;
  const delta = model / capRate - 1;
  const perHit = tot.repriced / tot.both - 1;
  const deltas = steps.map((s) => s.delta);
  const figures = {
    model, capture: capRate, delta, perHit, count: (1 + delta) / (1 + perHit) - 1,
    steps: { max: Math.max(...deltas), min: Math.min(...deltas) },
    modelSeconds: tot.ms, liveSeconds: tot.ls, leftOut: { hits: tot.leftHits, damage: tot.leftDmg, perSecond: tot.leftDmg / tot.ls },
  };
  const perLine = [...lines].map(([id, e]) => ({
    id, name: e.name, model: (100 * e.mh) / tot.ms, capture: (100 * e.lh) / tot.ls,
    count: (e.mh / tot.ms) / (e.lh / tot.ls) - 1, perHit: (e.md / e.mh) / (e.ld / e.lh) - 1,
    countDps: (e.mh / tot.ms - e.lh / tot.ls) * (e.ld / e.lh),
  })).sort((a, b) => Math.abs(b.countDps) - Math.abs(a.countDps));
  return { figures, steps, lines: perLine, rows: results[0].captureEra ?? null };
}

const pct = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;

async function main(all) {
  // Everything after `--` is verify's, as given.
  const cut = all.indexOf('--');
  const argv = cut < 0 ? all : all.slice(0, cut);
  const extra = cut < 0 ? [] : all.slice(cut + 1);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : null; };
  const rows = argv.flatMap((a, i) => (a === '--row' ? [parseRow(argv[i + 1])] : []));
  const check = argv.includes('--check') || argv.includes('--write');
  const write = argv.includes('--write');
  if (write && (rows.length || extra.length)) throw new Error('--write records the count the headline quotes - the rows as installed, verify as above: drop --row and what follows --');
  const game = flag('game');
  const t0 = Date.now();
  const c = await count({ game, capture: flag('capture'), rows, extra, jobs: Number(flag('jobs') ?? 2) });
  const f = c.figures;
  if (argv.includes('--json') && !check) { console.log(JSON.stringify(c, null, 1)); return 0; }
  const asGiven = [...rows.map((r) => `${r.sheet}:${r.id}.${r.path.join('.')}=${JSON.stringify(r.value)}`), ...(extra.length ? [`verify ${extra.join(' ')}`] : [])];
  console.log(`RATE, ${CHARACTER}, sixteen steps${asGiven.length ? ` - with ${asGiven.join(', ')} (not recorded)` : ''}  (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  if (c.rows?.reason) console.log(`  rows       ${c.rows.reason}`);
  console.log(`  rate       model ${f.model.toFixed(1)}/s over ${f.modelSeconds} s, capture ${f.capture.toFixed(1)}/s over ${f.liveSeconds.toFixed(0)} s in play: ${pct(f.delta)}`);
  console.log(`  parts      per hit ${pct(f.perHit)}, in number ${pct(f.count)}`);
  console.log(`  steps      ${c.steps.map((s) => pct(s.delta)).join(' ')}  (from ${pct(f.steps.max)} to ${pct(f.steps.min)})`);
  console.log(`  left out   ${f.leftOut.hits} hits on the dummies beside, ${f.leftOut.perSecond.toFixed(1)} a second`);
  console.log('  line                                         per 100 s model  capture   count  per hit  a second of the count');
  for (const x of c.lines) {
    // A line by its name, and by its row when the name is not unique to it.
    const twin = c.lines.some((y) => y !== x && y.name === x.name);
    const said = x.name === x.id ? x.id : twin ? `${x.name} [${x.id}]` : x.name;
    console.log(`  ${said.slice(0, 44).padEnd(44)} ${x.model.toFixed(1).padStart(10)} ${x.capture.toFixed(1).padStart(8)} ${pct(x.count).padStart(7)} ${pct(x.perHit).padStart(8)} ${x.countDps.toFixed(1).padStart(8)}`);
  }
  if (!check) return 0;

  // Does the entry, as this tree writes it, quote this count?
  const { createEngine } = await import('../src/engine.mjs');
  const eng = createEngine({ quiet: true, ...(game ? { game } : {}) });
  const entry = eng.audit.find((a) => RATE_ENTRY.test(a.what));
  if (!entry) { console.log('NOT RECORDED: the audit has no RATE entry'); return 1; }
  const missing = unquoted(entry, f);
  if (missing.length) {
    console.log(`NOT RECORDED: the entry does not quote this count - it must contain ${quotedOf(f).map(([w, s]) => `"${s}" (${w})`).join(', ')}; missing ${missing.join(', ')}. Write them in src/damage.mjs and run this again.`);
    return 1;
  }
  console.log(`the entry quotes this count${write ? '' : ' (--write records it)'}.`);
  if (!write) {
    console.log(`  as it prints: ${entry.why.slice(entry.why.indexOf(PROVENANCE))}`);
    return 0;
  }
  const record = {
    at: new Date().toISOString(),
    tree: modelTreeHash(ROOT),
    cdbSha: eng.cdb.meta?.cdbSha ?? null,
    bootSha: eng.cdb.meta?.bootSha ?? null,
    character: CHARACTER,
    windows: STEPS.reduce((n, [, w]) => n + w.length, 0),
    // Verify's sentence, and the facts it was made of: it speaks of "the
    // installed" hlboot.dat, which is this machine's today, so the audit tells
    // it from these in the past tense (rate-record.mjs rowsSentence).
    rows: c.rows ? {
      onThisBuild: c.rows.onThisBuild ?? null, reason: c.rows.reason ?? null,
      boot: c.rows.boot ? { bytes: c.rows.boot.bytes ?? null, day: dayOf(c.rows.boot.mtimeMs) } : null,
      sessions: (c.rows.sessions ?? []).map((s) => ({ probe: s.probe ?? null, day: dayOf(s.ts), bootBytes: s.bootBytes ?? null, bootDay: dayOf(s.bootMtimeMs) })),
    } : null,
    figures: {
      model: +f.model.toFixed(3), capture: +f.capture.toFixed(3), delta: +f.delta.toFixed(5), perHit: +f.perHit.toFixed(5),
      count: +f.count.toFixed(5), steps: { max: +f.steps.max.toFixed(5), min: +f.steps.min.toFixed(5) },
      modelSeconds: f.modelSeconds, liveSeconds: +f.liveSeconds.toFixed(3), leftOut: { hits: f.leftOut.hits, perSecond: +f.leftOut.perSecond.toFixed(3) },
    },
  };
  // The rounded figures must still be the ones quoted.
  const again = unquoted(entry, record.figures);
  if (again.length) { console.log(`NOT RECORDED: rounding the count moved ${again.join(', ')}`); return 1; }
  writeFileSync(rateRecordPath(ROOT), JSON.stringify(record, null, 1) + '\n');
  console.log(`recorded: ${rateRecordPath(ROOT)} (source tree ${record.tree}, data.cdb ${String(record.cdbSha).slice(0, 12)})`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e.message); process.exitCode = 2; });
}
