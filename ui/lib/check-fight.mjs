#!/usr/bin/env node
// ---------------------------------------------------------------------------
// check-fight.mjs - self-test for the fight panels of the result pane.
//
// ui/web/components/fight.js draws a sheet view's `priorityList` and
// `timeline` (ui/API.md). This drives it under a small stand-in DOM -
// elements, text, events, nothing laid out - with a made-up fight: no server,
// no game data. Each block is one rule the page keeps:
//
//   - nothing to draw draws nothing (an older server's view has neither);
//   - the list: one line a skill, top to bottom, with its name, its kind and
//     its condition in words; where the look-ahead's sequence won, the panel
//     says no list describes the fight; the skills never pressed, and the
//     list as a file, below it;
//   - the timeline: one row a skill with its icon, name and uses; one mark a
//     use, where it started and as long as it held the hero; an axis in m:ss
//     over the whole fight; a mark's tooltip gives the time, the skill and
//     what it dealt;
//   - the zoom: + and - step through the scales and stop at either end,
//     marks carry their icon from 24 px a second, "Whole fight" fits the
//     fight in the pane, and the owner is told of each change.
//
// Runs standalone: node ui/lib/check-fight.mjs [<fight.js>]. The suite runs
// it too.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const target = process.argv[2] ?? join(ROOT, 'ui', 'web', 'components', 'fight.js');
const source = readFileSync(target, 'utf8');
let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : `  (${detail})`}`);
  if (!cond) failures++;
};

// --- the stand-in DOM ------------------------------------------------------
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = []; this.parent = null; this.listeners = {}; this.attrs = {};
    this.disabled = false; this._text = ''; this.className = ''; this.title = ''; this.type = '';
    this.style = {}; this.dataset = {}; this.scrollLeft = 0; this.clientWidth = 0;
  }
  get textContent() { return this.tagName === '#TEXT' ? this._text : this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(t) { this._text = String(t); this.children = []; }
  appendChild(n) { this.append(n); return n; }
  append(...ns) {
    for (const n of ns) {
      if (n == null) continue;
      const x = typeof n === 'string' ? doc.createTextNode(n) : n;
      x.remove();
      x.parent = this;
      this.children.push(x);
    }
  }
  replaceChildren(...ns) { for (const c of this.children) c.parent = null; this.children = []; this.append(...ns); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; } }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
  removeEventListener() {}
  dispatch(t, extra = {}) {
    const e = { type: t, target: this, preventDefault() {}, ...extra };
    for (let n = e.target; n; n = n.parent) for (const fn of n.listeners[t] ?? []) fn(e);
    return e;
  }
  click() { return this.disabled ? null : this.dispatch('click'); }
  has(cls) { return ` ${this.className} `.includes(` ${cls} `); }
  // `.a` only: what fight.js asks.
  closest(sel) { const cls = sel.replace(/^\./, ''); for (let n = this; n; n = n.parent) if (n.has?.(cls)) return n; return null; }
}
const doc = {
  createElement: (t) => new FakeNode(t),
  createTextNode: (s) => { const n = new FakeNode('#text'); n._text = String(s); return n; },
};
globalThis.document = doc;
globalThis.window = globalThis;
const walk = (n, out = []) => { if (!n) return out; out.push(n); for (const c of n.children) walk(c, out); return out; };
const all = (root, cls) => walk(root).filter((n) => n.has?.(cls));
const one = (root, cls) => all(root, cls)[0] ?? null;
const buttonOf = (root, label) => walk(root).find((n) => n.tagName === 'BUTTON' && n.textContent === label) ?? null;
const px = (v) => Number(String(v ?? '').replace(/px$/, ''));

// The App surface fight.js reads: an icon is a div carrying its ref, a
// tooltip is bound and shown.
const tips = [];
globalThis.App = {
  icon(ref, size) { const d = new FakeNode('div'); d.className = 'ico'; d.ref = ref ?? null; d.size = size; return d; },
  bindTip(el, html) { el.tip = html; },
  tip: {
    show(html, x, y) { tips.push({ html, x, y }); },
    move() {},
    hide() { tips.push(null); },
  },
};

const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const { renderPriorityList, renderTimeline, ZOOMS, DEFAULT_PPS, clock } = mod;

// --- a made-up fight ---------------------------------------------------------
const icon = (n) => ({ file: `icons/${n}.png` });
const list = {
  source: 'derived', play: 'sequenced', lookahead: 8, totals: { priority: 1000, sequenced: 1100 },
  says: 'the look-ahead sequence won (1,100.0 against 1,000.0 in priority order): no single list describes this fight',
  entries: [
    { skill: 'Skill_A', name: 'Alpha Strike', kind: 'weapon skill', cond: '', when: '', icon: icon('a') },
    { skill: 'Skill_B', name: 'Bravo Burst', kind: 'arsenal skill', cond: 'buff.Bravo_Mark.up', when: 'while Bravo Mark is on you', icon: icon('b') },
    { skill: 'Skill_C', name: 'Charlie Call', kind: 'class skill', cond: '', when: '', icon: null },
  ],
  notPressed: [{ skill: 'Skill_D', name: 'Delta Drop', why: 'the fight was played with it and without it, and kept the fight without it', icon: icon('d') }],
  text: 'Skill_A\nSkill_B if buff.Bravo_Mark.up\nSkill_C\n',
};
const events = [
  { t: 0, skill: 'Skill_C', name: 'Charlie Call', kind: 'class skill', damage: 0, dur: 500 },
  { t: 500, skill: 'Skill_A', name: 'Alpha Strike', kind: 'weapon skill', damage: 1234.5, dur: 400 },
  { t: 900, skill: 'Swing_1', name: 'Swing_1', kind: 'swing', damage: 80, dur: 450 },
  { t: 1350, skill: 'Skill_B', name: 'Bravo Burst', kind: 'arsenal skill', damage: 600, dur: 300 },
  { t: 61000, skill: 'Skill_A', name: 'Alpha Strike', kind: 'weapon skill', damage: 1300, dur: 400 },
  { t: 199500, skill: 'Swing_1', name: 'Swing_1', kind: 'swing', damage: 90, dur: 450 },
];
const rows = [
  { skill: 'Skill_A', name: 'Alpha Strike', kind: 'weapon skill', uses: 2, damage: 2534.5, icon: icon('a') },
  { skill: 'Skill_B', name: 'Bravo Burst', kind: 'arsenal skill', uses: 1, damage: 600, icon: icon('b') },
  { skill: 'Skill_C', name: 'Charlie Call', kind: 'class skill', uses: 1, damage: 0, icon: null },
  { skill: 'Swing_1', name: 'Swing_1', kind: 'swing', uses: 2, damage: 170, icon: icon('s') },
];
const timeline = { fight: 200, play: 'sequenced', timeline: 1, timelines: 1, of: 'the one fight played', says: 'The one fight played. Each press and swing.', rows, events };

// --- nothing to draw ---------------------------------------------------------
check('no list: nothing drawn', renderPriorityList(null) === null && renderPriorityList({}) === null);
check('no timeline: nothing drawn', renderTimeline(null) === null && renderTimeline({ rows }) === null);

// --- the list ----------------------------------------------------------------
{
  const box = renderPriorityList(list);
  const lines = all(box, 'fl-row');
  check('the list: one line a skill, top to bottom, by its in-game name', lines.length === 3
    && lines.map((l) => one(l, 'fl-name')?.textContent).join('|') === 'Alpha Strike|Bravo Burst|Charlie Call',
  lines.map((l) => l.textContent).join(' / '));
  check('...numbered, with its kind and its icon', lines.map((l) => one(l, 'fl-n')?.textContent).join('') === '123'
    && one(lines[1], 'fl-kind')?.textContent === 'arsenal skill' && one(lines[0], 'ico')?.ref?.file === 'icons/a.png');
  check('...a condition in words, a bare line "whenever it is ready"', one(lines[1], 'fl-when')?.textContent === 'while Bravo Mark is on you'
    && one(lines[0], 'fl-when')?.textContent === 'whenever it is ready');
  check('...each line\'s kind is a colour class', lines[0].has('k-weapon') && lines[1].has('k-arsenal') && lines[2].has('k-class'));
  const tip = typeof lines[1].tip === 'function' ? lines[1].tip() : '';
  check('...its tooltip names it, its place, and the condition as the file writes it', /Bravo Burst/.test(tip) && /line 2 of 3/.test(tip) && /buff\.Bravo_Mark\.up/.test(tip), tip);
  const says = one(box, 'fl-says');
  check('look-ahead won: the panel says no single list describes the fight, set apart', !!says && says.has('fl-warn')
    && /^The look-ahead sequence won/.test(says.textContent) && /no single list describes this fight\.$/.test(says.textContent), says?.textContent);
  check('...and the title says how it was played', /played by look-ahead/.test(one(box, 'dmg-head')?.textContent ?? ''));
  const not = all(box, 'fl-not');
  check('a skill never pressed is named under the list, with why', not.length === 1 && /Never pressed: Delta Drop/.test(not[0].textContent) && /without it/.test(not[0].textContent));
  const pre = walk(box).find((n) => n.tagName === 'PRE');
  check('the list as a file, folded under it', !!pre && pre.textContent === list.text && walk(box).some((n) => n.tagName === 'DETAILS'));
  const plain = renderPriorityList({ ...list, play: 'priority', says: 'the order the fight derived for this build', notPressed: [], text: '' });
  check('played in priority order: no warning, no never-pressed line, no file fold', !one(plain, 'fl-warn') && all(plain, 'fl-not').length === 0
    && !walk(plain).some((n) => n.tagName === 'DETAILS') && /played in this order/.test(one(plain, 'dmg-head')?.textContent ?? ''));
}

// --- the timeline ------------------------------------------------------------
{
  const zooms = [];
  const box = renderTimeline(timeline, { onZoom: (p) => zooms.push(p) });
  const names = all(box, 'ftl-name');
  check('the timeline: one row a skill, its icon, its name and its uses', names.length === rows.length
    && names.map((n) => one(n, 'ftl-label')?.textContent).join('|') === 'Alpha Strike|Bravo Burst|Charlie Call|Swing_1'
    && names.map((n) => one(n, 'ftl-uses')?.textContent).join('') === '2112' && one(names[1], 'ico')?.ref?.file === 'icons/b.png');
  const lanes = all(box, 'ftl-lane');
  const marks = all(box, 'ftl-mark');
  check('...one lane a row, one mark a use, in its own lane', lanes.length === rows.length && marks.length === events.length
    && lanes.map((l) => l.children.length).join('') === '2112');
  const pps = DEFAULT_PPS;
  const a2 = marks.find((m) => Number(m.dataset.i) === 4);
  check(`...a mark starts where the press did and is as long as it held the hero (${pps} px a second)`,
    px(a2?.style.left) === Math.round(61 * pps) && px(a2?.style.width) === Math.round(0.4 * pps), JSON.stringify(a2?.style));
  const canvas = one(box, 'ftl-canvas');
  check('...the canvas holds the whole fight', px(canvas?.style.width) === Math.ceil(200 * pps) + 1, canvas?.style.width);
  const labels = all(box, 'ftl-tlabel').map((n) => n.textContent);
  check('...the axis reads m:ss from 0:00 to 3:20', labels[0] === '0:00' && labels.at(-1) === '3:20' && labels.includes('1:00'), labels.join(' '));
  check('clock() reads seconds as m:ss', clock(0) === '0:00' && clock(65) === '1:05' && clock(200) === '3:20');
  const b1 = marks.find((m) => Number(m.dataset.i) === 1);
  tips.length = 0;
  b1.dispatch('mousemove', { clientX: 10, clientY: 20 });
  const shown = tips.at(-1)?.html ?? '';
  check('hovering a mark: its tooltip gives the time, the skill, its kind and what it dealt', /Alpha Strike/.test(shown) && /at 0\.50 s/.test(shown)
    && /1\s234\.5 damage/.test(shown) && /weapon skill/.test(shown) && /holds you 0\.40 s/.test(shown), shown);
  marks.find((m) => Number(m.dataset.i) === 0).dispatch('mousemove', { clientX: 10, clientY: 20 });
  check('...and a press that deals nothing says so', /no damage of its own/.test(tips.at(-1)?.html ?? ''), tips.at(-1)?.html);
  canvas.dispatch('mouseleave');
  check('...leaving hides it', tips.at(-1) === null);
  check('no mark carries an icon at the starting scale', marks.every((m) => !one(m, 'ico')));

  // --- the zoom ---
  const plus = buttonOf(box, '+');
  const minus = buttonOf(box, '−');
  plus.click();
  const big = all(box, 'ftl-mark');
  const next = ZOOMS.find((z) => z > pps);
  check(`+ steps to ${next} px a second and the owner is told`, zooms.at(-1) === next && px(one(box, 'ftl-canvas').style.width) === Math.ceil(200 * next) + 1);
  check('...from 24 px a second a mark carries its skill\'s icon', next < 24 || big.filter((m) => one(m, 'ico')).length === big.filter((m) => rows.find((r) => r.skill === events[m.dataset.i].skill)?.icon).length);
  for (let i = 0; i < ZOOMS.length + 2; i++) plus.click();
  check('...and stops at the largest, its button off', zooms.at(-1) === ZOOMS.at(-1) && plus.disabled === true);
  for (let i = 0; i < ZOOMS.length + 2; i++) minus.click();
  check('- stops at the smallest, its button off', zooms.at(-1) === ZOOMS[0] && minus.disabled === true && plus.disabled === false);
  const scroll = one(box, 'ftl-scroll');
  scroll.clientWidth = 402;
  buttonOf(box, 'Whole fight').click();
  const fit = zooms.at(-1);
  check('Whole fight: the fight fits the pane', Math.abs(fit - 2) < 1e-9 && px(one(box, 'ftl-canvas').style.width) <= 402
    && all(box, 'ftl-mark').every((m) => px(m.style.left) + px(m.style.width) <= 402), `${fit} px/s`);
  plus.click();
  check('...and + from there goes to the next scale', zooms.at(-1) === ZOOMS.find((z) => z > fit));
  const kept = renderTimeline(timeline, { pps: 48 });
  check('a scale handed in is the one it starts at', px(one(kept, 'ftl-canvas').style.width) === Math.ceil(200 * 48) + 1);
}

console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
