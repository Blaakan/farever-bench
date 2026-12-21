// ---------------------------------------------------------------------------
// components/fight.js - the fight behind a price: the priority list it walked
// and its timeline, press by press.
//
// Two renderers over a sheet view's `priorityList` and `timeline` (ui/API.md,
// src/played.mjs), each returning an element or null where the view carries
// none:
//
//   renderPriorityList(list)        the list, top to bottom, with the game's
//                                   names and icons and each line's condition
//                                   in words; where the look-ahead's sequence
//                                   won, that no list describes the fight
//   renderTimeline(timeline, opts)  one row a skill (icon and name), a time
//                                   axis in seconds, a mark a use as long as it
//                                   held the hero; it scrolls sideways and
//                                   zooms (opts.pps: pixels a second to start
//                                   at, opts.onZoom(pps) told of a change), and
//                                   a mark's tooltip gives the time, the skill
//                                   and what it dealt
//
// The optimize result pane (optimize.js) puts the timeline beside its damage
// meter behind a two-way switch, and the list under both. Nothing here edits
// anything: the controls only change what is shown.
//
// Talks to the core only through App.icon and App.tip (app.js).
// ---------------------------------------------------------------------------

const App = window.App;

const THIN = ' ';                       // the game's thousands separator
const fmtInt = (n) => Number.isFinite(Number(n))
  ? String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, THIN) : '?';
const fmt1 = (n) => Number.isFinite(Number(n))
  ? Number(n).toFixed(1).replace(/\B(?=(\d{3})+(?!\d))/g, THIN) : '?';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const button = (cls, label, onClick, title) => {
  const b = el('button', cls, label);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
};

// A kind as a class name: `k-weapon`, `k-arsenal`, `k-class`, ...
const kindClass = (kind) => `k-${String(kind ?? 'skill').split(' ')[0]}`;

// How the fight was played, beside the panel's title.
const PLAYED = {
  priority: 'played in this order',
  sequenced: 'played by look-ahead',
  authored: 'played as written',
};
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

// ----------------------------------------------------------- priority list

export function renderPriorityList(list) {
  if (!list || !Array.isArray(list.entries)) return null;
  const box = el('div', 'fight-list');
  const head = el('div', 'dmg-head');
  head.appendChild(el('span', null, 'Priority list'));
  head.appendChild(el('span', `fl-play play-${list.play}`, PLAYED[list.play] ?? list.play));
  box.appendChild(head);
  box.appendChild(el('div', `fl-says${list.play === 'sequenced' ? ' fl-warn' : ''}`, cap(list.says) + '.'));

  const rows = el('ol', 'fl-rows');
  list.entries.forEach((e, i) => {
    const row = el('li', `fl-row ${kindClass(e.kind)}`);
    row.appendChild(el('span', 'fl-n', String(i + 1)));
    row.appendChild(App.icon(e.icon, 26));
    const mid = el('div', 'fl-mid');
    mid.appendChild(el('div', 'fl-name', e.name ?? e.skill));
    mid.appendChild(el('div', 'fl-when', e.when || 'whenever it is ready'));
    row.appendChild(mid);
    row.appendChild(el('span', 'fl-kind', e.kind ?? ''));
    App.bindTip(row, () => `<div class="tname">${esc(e.name ?? e.skill)}</div>`
      + `<div class="ttype">${esc(e.kind ?? '')} · line ${i + 1} of ${list.entries.length}</div>`
      + `<div>${esc(e.when || 'pressed whenever it is ready')}</div>`
      + `<div class="tmeta">${esc(e.skill)}${e.cond ? ` if ${esc(e.cond)}` : ''}</div>`);
    rows.appendChild(row);
  });
  if (!list.entries.length) rows.appendChild(el('li', 'fl-none', 'no line'));
  box.appendChild(rows);

  for (const n of list.notPressed ?? []) {
    const row = el('div', 'fl-not');
    row.appendChild(App.icon(n.icon, 20));
    row.appendChild(el('span', null, `Never pressed: ${n.name ?? n.skill} — ${n.why ?? ''}`));
    box.appendChild(row);
  }

  // The list as a file `bench sheet --rotation-file` plays (and the driver).
  if (list.text) {
    const det = el('details', 'fl-text');
    det.appendChild(el('summary', null, 'As a list file (bench --rotation-file)'));
    det.appendChild(el('pre', null, list.text));
    box.appendChild(det);
  }
  return box;
}

// ----------------------------------------------------------------- timeline

// Pixels a second the zoom buttons step through; "Whole fight" sets whatever
// fits the pane, and a step from there goes to the next of these.
export const ZOOMS = [3, 6, 12, 24, 48, 96];
export const DEFAULT_PPS = 12;
// At this many pixels a second and more, a mark carries its skill's icon.
const ICON_PPS = 24;
const ROW_H = 28;

// m:ss, as a combat log's timeline reads.
export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// The step between two labels on the axis: the first that leaves room for one.
const labelStep = (pps) => [1, 2, 5, 10, 15, 30, 60].find((x) => x * pps >= 44) ?? 60;

const markTip = (e, row) => `<div class="tname">${esc(e.name ?? row?.name ?? e.skill)}</div>`
  + `<div class="ttype">${esc(e.kind ?? row?.kind ?? '')} · at ${(e.t / 1000).toFixed(2)} s</div>`
  + `<div>${Number(e.damage) > 0 ? `${fmt1(e.damage)} damage` : 'no damage of its own'}`
  + ` · holds you ${(e.dur / 1000).toFixed(2)} s</div>`;

export function renderTimeline(timeline, opts = {}) {
  if (!timeline || !Array.isArray(timeline.events)) return null;
  const state = { pps: Number(opts.pps) > 0 ? Number(opts.pps) : DEFAULT_PPS };
  const fight = Number(timeline.fight) > 0 ? Number(timeline.fight)
    : Math.ceil(Math.max(0, ...timeline.events.map((e) => (e.t + e.dur) / 1000)));
  const rows = Array.isArray(timeline.rows) ? timeline.rows : [];
  const rowOf = new Map(rows.map((r, i) => [r.skill, i]));

  const box = el('div', 'ftl');
  const bar = el('div', 'ftl-bar');
  bar.appendChild(el('span', 'ftl-of', timeline.of ? `Timeline: ${timeline.of}` : 'Timeline'));
  const zoom = el('span', 'ftl-zoom');
  const scale = el('span', 'ftl-scale');
  const zoomOut = button('ftl-btn', '−', () => setZoom(-1), 'show more of the fight');
  const zoomIn = button('ftl-btn', '+', () => setZoom(1), 'show less of the fight, larger');
  const whole = button('ftl-btn ftl-whole', 'Whole fight', () => fitWhole(), 'fit the whole fight in the pane');
  zoom.append(zoomOut, scale, zoomIn, whole);
  bar.appendChild(zoom);
  box.appendChild(bar);

  const body = el('div', 'ftl-body');
  const names = el('div', 'ftl-names');
  names.appendChild(el('div', 'ftl-corner', 'Ability'));
  for (const r of rows) {
    const n = el('div', `ftl-name ${kindClass(r.kind)}`);
    n.style.height = ROW_H + 'px';
    n.appendChild(App.icon(r.icon, 20));
    n.appendChild(el('span', 'ftl-label', r.name ?? r.skill));
    n.appendChild(el('span', 'ftl-uses', String(r.uses ?? 0)));
    App.bindTip(n, () => `<div class="tname">${esc(r.name ?? r.skill)}</div>`
      + `<div class="ttype">${esc(r.kind ?? '')}</div>`
      + `<div>${r.uses ?? 0} use${r.uses === 1 ? '' : 's'} · ${fmtInt(r.damage)} damage of its own</div>`);
    names.appendChild(n);
  }
  const scroll = el('div', 'ftl-scroll');
  const canvas = el('div', 'ftl-canvas');
  scroll.appendChild(canvas);
  body.append(names, scroll);
  box.appendChild(body);
  if (timeline.says) box.appendChild(el('div', 'ftl-says', timeline.says));

  // One tooltip for every mark, found from where the pointer is.
  let over = null;
  canvas.addEventListener('mousemove', (ev) => {
    const m = ev.target?.closest?.('.ftl-mark');
    if (!m) { if (over) { over = null; App.tip.hide(); } return; }
    if (m !== over) {
      over = m;
      const e = timeline.events[Number(m.dataset.i)];
      App.tip.show(markTip(e, rows[rowOf.get(e?.skill)]), ev.clientX, ev.clientY);
    } else App.tip.move(ev.clientX, ev.clientY);
  });
  canvas.addEventListener('mouseleave', () => { over = null; App.tip.hide(); });

  function draw() {
    const pps = state.pps;
    const width = Math.ceil(fight * pps) + 1;
    canvas.replaceChildren();
    canvas.style.width = width + 'px';
    scale.textContent = Number.isInteger(pps) ? `${pps} px/s` : 'whole';
    zoomOut.disabled = pps <= ZOOMS[0];
    zoomIn.disabled = pps >= ZOOMS[ZOOMS.length - 1];

    const axis = el('div', 'ftl-axis');
    const step = labelStep(pps);
    const minor = step >= 10 ? step / 5 : 1;
    for (let s = 0; s <= fight + 1e-9; s += minor) {
      const major = Math.abs(s / step - Math.round(s / step)) < 1e-9;
      const tick = el('div', major ? 'ftl-tick major' : 'ftl-tick');
      tick.style.left = Math.round(s * pps) + 'px';
      if (major) tick.appendChild(el('span', 'ftl-tlabel', clock(s)));
      axis.appendChild(tick);
    }
    canvas.appendChild(axis);

    const lanes = rows.map((r) => {
      const lane = el('div', `ftl-lane ${kindClass(r.kind)}`);
      lane.style.height = ROW_H + 'px';
      canvas.appendChild(lane);
      return lane;
    });
    timeline.events.forEach((e, i) => {
      const lane = lanes[rowOf.get(e.skill)];
      if (!lane) return;
      const m = el('div', `ftl-mark ${kindClass(e.kind)}`);
      m.dataset.i = String(i);
      m.style.left = Math.round((e.t / 1000) * pps) + 'px';
      m.style.width = Math.max(3, Math.round((e.dur / 1000) * pps)) + 'px';
      if (pps >= ICON_PPS) {
        const r = rows[rowOf.get(e.skill)];
        if (r?.icon) m.appendChild(App.icon(r.icon, 20));
      }
      lane.appendChild(m);
    });
  }

  function setZoom(dir) {
    const next = dir > 0 ? ZOOMS.find((z) => z > state.pps + 1e-9)
      : [...ZOOMS].reverse().find((z) => z < state.pps - 1e-9);
    if (next === undefined) return;
    // Keep the second at the left edge where it was.
    const left = (scroll.scrollLeft ?? 0) / state.pps;
    state.pps = next;
    draw();
    scroll.scrollLeft = left * next;
    opts.onZoom?.(state.pps);
  }
  // The whole fight in what the pane shows.
  function fitWhole() {
    const room = (scroll.clientWidth || 600) - 2;
    state.pps = Math.max(0.5, room / fight);
    draw();
    scroll.scrollLeft = 0;
    opts.onZoom?.(state.pps);
  }

  draw();
  return box;
}
