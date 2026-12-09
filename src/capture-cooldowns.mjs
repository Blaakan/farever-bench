// ---------------------------------------------------------------------------
// capture-cooldowns.mjs - what the game's cooldowns did, from bench-probe v17's rows.
//
// Until v17 a capture said when a skill was PRESSED and never when it was READY, so a
// cooldown the game handed back and a player who waited read the same: the model pressed
// weapon skills faster than a log did and nothing could say whether the model's give-backs
// were wrong or the player was slow. v17 (farever-hlx bench-probe, the v17 header note)
// records:
//
//   cd          every change to a skill's charges that is not the frame's own progress:
//               amount the charges after, max_stacks maxCharges,
//               extra prev=<before>;req=<asked>;cdd=<the cooldown running>;sim=<1 the
//               client's own prediction, 0 the server's word>
//   cd_start    Skill.onTriggerCD, a cooldown starting (cdd its length, after the reduction
//               and the script's onCooldownEval)
//   cd_reduce   Skill.reduceCooldown (amount the seconds asked), cd_reset, cd_add (charges),
//   cd_sync     the server's charges (amount), written whether or not the client took them,
//   cd_refill, cd_consume
//               - the mutator that ran, just after its `cd` row; stacks the charges after,
//               max_stacks maxCharges, extra cdd=;sim=
//   cd_script   SkillScript.reduceCooldown / reduceWeaponsCooldown / resetCooldown: skill_id
//               the script's own skill (the talent, rune or skill that handed time back),
//               amount the seconds, extra how=reduce|weapons|reset;of=<the skill named>
//   cd_poll     every second, the hero's skills with a cooldown: extra
//               <id>=<charges>/<max>@<cdd>|...
//   press       adds ch=<the pressed skill's charges>;cdd=<its cooldown>
//
// cooldownReader() folds those rows, in file order, into per-skill facts:
//
//   - the cooldown each cast started on (cd_start's cdd);
//   - the time handed back, by mechanism (the mutator after the `cd` row) and by giver (the
//     cd_script that followed it): seconds = (charges after - before) x the cooldown running;
//   - the server's corrections (cd rows a cd_sync claims), signed;
//   - for each press, how long the skill had been ready: the charges are known at each row
//     and fill at 1/cdd a second in between (Skill.update, Skill.hx:791-799), so the moment
//     they reached 1 is computed. cd_poll rows re-anchor the projection every second, which
//     is what catches a cooldown a condition holds still (canCooldownProgress).
//
// It reads nothing else and prices nothing: holding the model's clock against these facts is
// the caller's.
// ---------------------------------------------------------------------------
import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseExtra, splitRow, COLUMNS } from './capture.mjs';

export const CD_EVENTS = new Set(['cd', 'cd_start', 'cd_reduce', 'cd_reset', 'cd_add', 'cd_sync', 'cd_refill', 'cd_consume', 'cd_script', 'cd_poll']);
const MUTATORS = new Set(['cd_start', 'cd_reduce', 'cd_reset', 'cd_add', 'cd_sync', 'cd_refill', 'cd_consume']);
// A charge counts as ready at 1 - a hair, as the game's own compare does on the float.
const READY = 1 - 1e-6;
// Rows the game writes in one call carry one millisecond stamp; a script's row trails its
// skill's by none.
const SAME_MS = 1;

const numOr = (v, d = null) => {
  if (v == null || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

// cd_poll's extra: "Ice_Lance=0.4512/1@9.6|Blink=2/2@20" (a skill id has no '=', '/', '@' or '|').
export function parsePoll(extra) {
  const out = [];
  if (!extra) return out;
  for (const part of String(extra).split('|')) {
    const m = /^(.*)=([-\d.eE+]+)\/(\d+)@([-\d.eE+]*)$/.exec(part);
    if (!m) continue;
    out.push({ skill: m[1], charges: Number(m[2]), max: Number(m[3]), cdd: m[4] === '' ? null : Number(m[4]) });
  }
  return out;
}

export function cooldownReader({ source = null, windows = null } = {}) {
  const inWindow = (ts) => !windows || !windows.length || windows.some((w) => (w.from == null || ts >= w.from) && (w.to == null || ts <= w.to));
  const skills = new Map();
  const of = (skill) => {
    let s = skills.get(skill);
    if (!s) {
      s = {
        skill, presses: 0, starts: [], waits: [], early: [], chAtPress: [],
        back: new Map(),      // mechanism -> { n, seconds }
        givers: new Map(),    // giver skill -> { n, seconds, how }
        sync: { n: 0, taken: 0, seconds: 0 },
        consumed: 0,
        // the projection: charges c at ts t, filling at 1/d a second
        t: null, c: null, d: null, max: null, readyAt: null,
        history: [],          // [{ ts, c, d, readyAt }] for the press lookup
        open: [],             // cd rows not yet claimed by a mutator
        claimed: [],          // reduce/reset changes not yet claimed by a cd_script
      };
      skills.set(skill, s);
    }
    return s;
  };
  let rows = 0;
  let polls = 0;

  // The charges were c at ts (and d the cooldown running): when did they reach 1?
  function update(s, ts, c, d, max) {
    if (c == null || ts == null) return;
    if (d != null && d > 0) s.d = d;
    if (max != null) s.max = max;
    const wasReady = s.c != null && (s.c >= READY || (s.readyAt != null && s.readyAt <= ts));
    let readyAt = null;
    if (c >= READY) {
      if (wasReady) readyAt = s.c >= READY ? s.readyAt ?? s.t : s.readyAt;
      else readyAt = ts;
      if (readyAt == null || readyAt > ts) readyAt = ts;
    } else if (s.d != null && s.d > 0) {
      readyAt = ts + (1 - c) * s.d * 1000;
    }
    s.t = ts; s.c = c; s.readyAt = readyAt;
    s.history.push({ ts, c, d: s.d, readyAt });
    if (s.history.length > 64) s.history.splice(0, s.history.length - 64);
  }

  function settleOpen(s, mechanism) {
    for (const r of s.open) {
      const prev = r.prev, now = r.now;
      if (prev == null || now == null) continue;
      const cdd = r.cdd ?? s.d;
      const seconds = cdd != null ? (now - prev) * cdd : null;
      if (mechanism === 'cd_sync') {
        s.sync.taken++;
        if (seconds != null) s.sync.seconds += seconds;
        continue;
      }
      if (mechanism === 'cd_consume' || mechanism === 'cd_start') { s.consumed++; continue; }
      if (now <= prev) continue;
      const b = s.back.get(mechanism) ?? { n: 0, seconds: 0 };
      b.n++; if (seconds != null) b.seconds += seconds;
      s.back.set(mechanism, b);
      if (mechanism === 'cd_reduce' || mechanism === 'cd_reset') s.claimed.push({ ts: r.ts, seconds: seconds ?? 0 });
    }
    s.open = [];
  }

  function push(r) {
    if (!r || !CD_EVENTS.has(r.event) && r.event !== 'press') return;
    if (source && r.source !== source) return;
    if (r.ts == null) return;
    rows++;
    const x = parseExtra(r.extra);
    if (r.event === 'cd_poll') {
      polls++;
      for (const p of parsePoll(r.extra)) {
        const s = of(p.skill);
        // a poll re-anchors only where no event row of the same instant said more
        if (s.t === r.ts) continue;
        update(s, r.ts, p.charges, p.cdd, p.max);
      }
      return;
    }
    if (r.event === 'cd_script') {
      // The script's own skill handed back what the cd_reduce/cd_reset rows of this instant took.
      const giver = r.skill || '?';
      const how = x.how ?? '';
      const target = x.of || null;
      for (const s of skills.values()) {
        if (target && how !== 'weapons' && s.skill !== target) continue;
        const take = s.claimed.filter((c) => r.ts - c.ts <= SAME_MS);
        if (!take.length) continue;
        s.claimed = s.claimed.filter((c) => r.ts - c.ts > SAME_MS);
        const g = s.givers.get(giver) ?? { n: 0, seconds: 0, how };
        g.n += take.length;
        g.seconds += take.reduce((a, c) => a + c.seconds, 0);
        s.givers.set(giver, g);
      }
      return;
    }
    if (!inWindow(r.ts)) {
      // keep the projection current outside the window, count nothing
      const s = r.skill ? of(r.skill) : null;
      if (!s) return;
      if (r.event === 'cd') update(s, r.ts, r.amount, numOr(x.cdd), r.maxStacks);
      else if (MUTATORS.has(r.event)) update(s, r.ts, r.stacks, numOr(x.cdd), r.maxStacks);
      else if (r.event === 'press') update(s, r.ts, numOr(x.ch), numOr(x.cdd), null);
      s.open = []; s.claimed = [];
      return;
    }
    const s = of(r.skill);
    if (r.event === 'press') {
      s.presses++;
      const ch = numOr(x.ch);
      if (ch != null) s.chAtPress.push(ch);
      // The state before this instant: a consume the press itself set off carries its stamp.
      let before = null;
      for (let i = s.history.length - 1; i >= 0; i--) if (s.history[i].ts < r.ts) { before = s.history[i]; break; }
      const raisedNow = s.history.some((h) => h.ts === r.ts && h.c >= READY && h.readyAt === h.ts);
      if (before) {
        const ready = before.c >= READY ? (before.readyAt ?? before.ts) : before.readyAt;
        if (ready == null) { /* no cooldown known: nothing to say */ }
        else if (ready <= r.ts) s.waits.push((r.ts - ready) / 1000);
        else if (raisedNow) s.waits.push(0);
        else s.early.push((ready - r.ts) / 1000);
      }
      if (ch != null) update(s, r.ts, ch, numOr(x.cdd), null);
      return;
    }
    if (r.event === 'cd') {
      // claimed by the next mutator row of this skill; one that never comes is 'other'
      if (s.open.length && s.open[s.open.length - 1].ts !== r.ts) settleOpen(s, 'other');
      s.open.push({ ts: r.ts, prev: numOr(x.prev), now: r.amount, cdd: numOr(x.cdd), sim: x.sim });
      update(s, r.ts, r.amount, numOr(x.cdd), r.maxStacks);
      return;
    }
    // a mutator
    if (r.event === 'cd_start') {
      const cdd = numOr(x.cdd);
      if (cdd != null) s.starts.push(cdd);
    }
    if (r.event === 'cd_sync') s.sync.n++;
    settleOpen(s, r.event);
    update(s, r.ts, r.stacks, numOr(x.cdd), r.maxStacks);
  }

  function end() {
    const out = [];
    for (const s of skills.values()) {
      settleOpen(s, 'other');
      const waits = [...s.waits].sort((a, b) => a - b);
      const starts = [...s.starts].sort((a, b) => a - b);
      const back = Object.fromEntries([...s.back.entries()].map(([k, v]) => [k.replace(/^cd_/, ''), { n: v.n, seconds: +v.seconds.toFixed(3) }]));
      const givers = Object.fromEntries([...s.givers.entries()].map(([k, v]) => [k, { n: v.n, seconds: +v.seconds.toFixed(3), how: v.how }]));
      const handedBack = [...s.back.values()].reduce((a, v) => a + v.seconds, 0);
      if (!s.presses && !s.starts.length && !s.back.size && !s.sync.n) continue;
      out.push({
        skill: s.skill,
        presses: s.presses,
        cooldown: starts.length ? { n: starts.length, min: starts[0], median: quantile(starts, 0.5), max: starts[starts.length - 1] } : null,
        handedBack: +handedBack.toFixed(3),
        back, givers,
        sync: { n: s.sync.n, taken: s.sync.taken, seconds: +s.sync.seconds.toFixed(3) },
        waited: waits.length ? {
          n: waits.length, mean: waits.reduce((a, b) => a + b, 0) / waits.length,
          median: quantile(waits, 0.5), p90: quantile(waits, 0.9),
          onReady: waits.filter((w) => w <= 0.1).length,
        } : null,
        early: s.early.length ? { n: s.early.length, max: Math.max(...s.early) } : null,
      });
    }
    out.sort((a, b) => b.presses - a.presses || a.skill.localeCompare(b.skill));
    return { rows, polls, skills: out };
  }

  return { push, end };
}

const f = (v, d = 2) => (v == null ? '-' : v.toFixed(d));

export function renderCooldowns(rep, { source = null } = {}) {
  const lines = [];
  lines.push(`${rep.rows.toLocaleString('en-US')} cooldown and press rows${source ? ` of ${source}` : ''}, ${rep.polls.toLocaleString('en-US')} polls`);
  if (!rep.skills.length) {
    lines.push('no cooldown rows: this capture was written by a probe older than v17, or nothing was pressed');
    return lines.join('\n');
  }
  lines.push('');
  lines.push(`${'SKILL'.padEnd(28)}${'PRESSES'.padStart(8)}${'CD s'.padStart(8)}${'BACK s'.padStart(9)}${'SYNC s'.padStart(8)}${'WAIT med'.padStart(10)}${'mean'.padStart(7)}${'p90'.padStart(7)}${'ON READY'.padStart(10)}${'EARLY'.padStart(7)}`);
  for (const s of rep.skills) {
    lines.push(
      s.skill.slice(0, 27).padEnd(28)
      + String(s.presses).padStart(8)
      + f(s.cooldown?.median).padStart(8)
      + f(s.handedBack, 1).padStart(9)
      + (s.sync.taken ? f(s.sync.seconds, 2) : '-').padStart(8)
      + f(s.waited?.median).padStart(10)
      + f(s.waited?.mean).padStart(7)
      + f(s.waited?.p90).padStart(7)
      + (s.waited ? `${s.waited.onReady}/${s.waited.n}` : '-').padStart(10)
      + (s.early ? String(s.early.n) : '-').padStart(7),
    );
  }
  const backs = rep.skills.filter((s) => Object.keys(s.back).length);
  if (backs.length) {
    lines.push('');
    lines.push('Time handed back, by mechanism and by the skill whose script gave it:');
    for (const s of backs) {
      const mech = Object.entries(s.back).map(([k, v]) => `${k} ${f(v.seconds, 2)} s over ${v.n}`).join(', ');
      const giv = Object.entries(s.givers).map(([k, v]) => `${k} (${v.how}) ${f(v.seconds, 2)} s over ${v.n}`).join(', ');
      lines.push(`  ${s.skill}: ${mech}${giv ? `; from ${giv}` : ''}`);
    }
  }
  lines.push('');
  lines.push('WAIT: seconds from the charge reaching 1 to the press (the charges are known at each row and fill at');
  lines.push('1/cooldown a second between rows). ON READY: pressed within 0.1 s. EARLY: pressed before the projection');
  lines.push('said ready - a give-back or a paused cooldown the rows did not show.');
  return lines.join('\n');
}

// Streams a probe CSV (only its press and cd* rows reach the reader) into cooldownReader.
export async function readCooldowns(path, { source = null, windows = null } = {}) {
  if (!existsSync(path)) throw new Error(`capture: no such file ${path}`);
  const reader = cooldownReader({ source, windows });
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let lineNo = 0, schema = null;
  const toNum = (v) => (v === '' || v == null ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
  for await (const line of rl) {
    lineNo++;
    if (lineNo === 1 && COLUMNS.every((c) => line.includes(c))) continue;
    // cheap pre-filter on the event column
    const c1 = line.indexOf(',');
    const c2 = c1 < 0 ? -1 : line.indexOf(',', c1 + 1);
    if (c2 < 0) continue;
    const ev = line.slice(c1 + 1, c2);
    if (ev === 'session') {
      const p = splitRow(line);
      if (p && p[4] === 'bench-probe') schema = toNum(p[5]);
      continue;
    }
    if (ev !== 'press' && !ev.startsWith('cd')) continue;
    const p = splitRow(line);
    if (!p) continue;
    reader.push({
      line: lineNo, ts: toNum(p[0]), event: p[1], source: p[2], target: p[3], skill: p[4],
      amount: toNum(p[5]), stacks: toNum(p[7]), maxStacks: toNum(p[8]), extra: p[9],
    });
  }
  return { schema, ...reader.end() };
}
