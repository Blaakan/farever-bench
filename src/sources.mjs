// ---------------------------------------------------------------------------
// sources.mjs - what in this install HANDS AN ITEM OUT, read rather than
// assumed.
//
// The bench used to offer every stat-bearing row in the `item` sheet. On build
// 25782799 that stopped being true to the game: 26 of the 125 new Epic rows
// sit only in four loot tables nothing points at, and four of the fifteen
// infusion patterns drop only in a difficulty the client refuses to open.
// Offering those is recommending gear nobody can wear.
//
// "Nothing hands it out" is a claim about the WHOLE install, so it needs the
// whole search, and half of the facts are not in data.cdb at all:
//
//   * data.cdb declares three sheets it leaves EMPTY - `element`, `activity`,
//     `spawner` - because their rows live in the level files. A prefab node
//     whose `props` carries `$cdbtype: "element"` IS a row of that sheet, with
//     the columns the cdb declares for it. So every merchant's shop list, every
//     chest's loot table, every spawner's unit and every dungeon's
//     `heroicReleaseStatus` is an ordinary typed row; it is just stored in
//     the install's other archives (res.pak, res.map.pak and res.levels.pak
//     on build 25782799) instead of in the database.
//   * A loot table is alive when something NAMES it. The cdb says exactly which
//     columns can: the ones whose type is a reference to `lootTable`
//     (unit.props.lootTable / bossLootTable / heroicLootTable,
//     item.props.gainItem.lootTable, element.props.lootTable, ...). Walking the
//     schema rather than grepping strings matters here - `Bee`, `Kobold`,
//     `Cleodora` and `Phrixes` are loot table ids AND faction or unit ids.
//
// So this module reads the prefabs of EVERY archive in the install through the
// cdb's own schema, and answers three questions with their evidence attached:
//
//   release(item)          live | unreleased | unknown, and why
//   minInstanceLevel(item) the lowest level an instance can exist at
//   heroicOf(unit)         is Heroic open for the dungeon that holds this boss
//
// What it does NOT know, and says so rather than guessing: anything the server
// decides (the release status read here is the CLIENT's copy), and anything
// handed out by code with no data row behind it - an item with no source row
// at all is `unknown`, never `unreleased`.
//
// WHAT CAN BE BOUGHT, AND FOR WHAT. A merchant's line is an OFFER, not a drop,
// and the client's own copy of the shop says what it sells, at what price, on
// what condition and at what level (ent.Element.getShopItems@7660 and what it
// calls - see `shopLines` in buildSources). `acquisitionRecord` lays every way
// the install hands an item out side by side for whoever plans to obtain one:
// each SHAPE of reference (the path a data or level-file row names an item or
// a loot table at, indices stripped) with what this reader makes of it, every
// merchant and offer, every currency an offer asks for - the premium one
// marked, never to be budgeted. A shape the reader was not written for is
// listed as such, so a new way of obtaining items (a sheet, a column, a level
// file structure the next patch adds) is named the day it arrives.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { existsSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openPak } from './lib/pak.mjs';
import { readHBSON } from './lib/hbson.mjs';
import { readHlb, fieldsRead } from './lib/hl.mjs';

// WHICH ARCHIVES. Not a list kept here: "no level file in this install names
// it" is a sentence about every archive, and one typed out would go on being
// printed, unproven, the day a patch ships a fifth. Two reads instead:
//
//   * every `*.pak` in the game directory is opened and searched - the four
//     of build 25782799 (res.light.pak holds the cdb and turns out to hold no
//     prefab), and whatever a later patch adds;
//   * the names the GAME'S OWN LOADER opens are taken from the bytecode
//     (readCodeLiterals().paks - fn@22704 on build 25959898, Main.hx:208-217, hands res.pak,
//     res.light.pak, res.map.pak and res.levels.pak to
//     hxd.fmt.pak.FileSystem.loadPak, after res<N>.pak for as long as one
//     exists). One of those missing from the directory is a partial install -
//     Steam still downloading - and a partial read is no read.

// One read per install per process: 4,500 to 5,500 prefabs, 6 MB of HBSON or
// 15 MB of JSON text, well under 100 ms of parsing, but an engine is built
// ninety times by the test suite.
const prefabCache = new Map();

// THE CONTAINER a level file ships in, by the client's own rule
// (hrt.prefab.Resource.loadData, hrt/prefab/Resource.hx:41-42, read in the
// bytecode of builds 24452851 and 25632706): a file whose first byte is "H"
// is HBSON (src/lib/hbson.mjs), any other is JSON text - one tree either way,
// HBSON being that JSON in binary. Build 26954612 ships every level file as
// JSON text. A file that is neither returns undefined: not parsed.
function prefabRoot(buf) {
  if (buf[0] === 0x48) return readHBSON(buf).root;
  try {
    const root = JSON.parse(buf.toString('utf8'));
    return root && typeof root === 'object' ? root : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every `$cdbtype` row the install's prefabs hold.
 *
 * @param named the archive names the game's loader opens, or null when the
 *              bytecode did not say - then what is in the directory is all
 *              there is to go on
 * @returns {read, why, paks, files, rows[], placedBy}
 *   paks     every archive searched, whether or not it held a prefab
 *   rows[]   {sheet, row, pak, file, level}  - `level` is the `.dat` directory
 *            the file belongs to (a world or a dungeon), or null for a template
 *   placedBy Map(template path -> Set(file that instantiates it via `source`))
 */
export function readPrefabRows(game, { named = null } = {}) {
  const none = (why) => ({ read: false, why, paks: [], files: 0, rows: [], placedBy: new Map() });
  if (!game) return none('no install directory is known for this data');
  let present;
  try {
    present = readdirSync(game).filter((n) => /\.pak$/i.test(n) && statSync(join(game, n)).isFile()).sort();
  } catch (e) {
    return none(`${game} could not be listed (${e.message})`);
  }
  const stamp = present.map((n) => {
    const st = statSync(join(game, n));
    return `${n}:${st.size}:${st.mtimeMs}`;
  }).join('|');
  const key = game + '|' + stamp + '|' + (named ?? []).join(',');
  const hit = prefabCache.get(key);
  if (hit) return hit;

  const out = { read: false, why: null, paks: present, files: 0, rows: [], placedBy: new Map() };
  const lower = new Set(present.map((n) => n.toLowerCase()));
  const missing = (named ?? []).filter((n) => !lower.has(n.toLowerCase()));
  if (missing.length || !present.length) {
    // A partial read cannot support "no prefab names it", so it is no read.
    out.why = missing.length
      ? `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in ${game}, and the game's loader opens ${missing.length === 1 ? 'it' : 'them'}`
      : `there is no .pak archive in ${game}`;
    prefabCache.set(key, out);
    return out;
  }
  // Which archive, and which file of it, a failure is about - an archive that
  // cannot be opened is named, because the sentence that depends on it is
  // "no level file in this install".
  let at = null;
  // A level file in a container this reader does not parse (prefabRoot) is a
  // level file NOT READ, and a store with one is no read (the rule above):
  // skipped in silence, it read as "read, nothing in it" - no merchant, chest
  // or gate. Counted, and the first one kept to name.
  let prefabFiles = 0, foreign = 0, foreignAt = null;
  try {
    for (const name of present) {
      at = `${name} could not be opened`;
      const pak = openPak(join(game, name));
      try {
        for (const f of pak.files) {
          if (!f.path.endsWith('.prefab')) continue;
          prefabFiles++;
          at = `${f.path} in ${name} could not be parsed`;
          const buf = pak.read(f);
          const root = prefabRoot(buf);
          if (root === undefined) {
            foreign++;
            foreignAt ??= `${f.path} in ${name} begins "${buf.toString('latin1', 0, 8).replace(/[^\x20-\x7e]/g, '.')}"`;
            continue;
          }
          out.files++;
          const dat = /^(.*?\.dat)\//.exec(f.path);
          const level = dat ? dat[1] : null;
          const walk = (node) => {
            if (Array.isArray(node)) { for (const x of node) walk(x); return; }
            if (!node || typeof node !== 'object') return;
            if (typeof node.source === 'string' && node.source.endsWith('.prefab')) {
              let s = out.placedBy.get(node.source);
              if (!s) out.placedBy.set(node.source, s = new Set());
              s.add(f.path);
            }
            const p = node.props;
            if (p && typeof p === 'object' && typeof p.$cdbtype === 'string') {
              out.rows.push({ sheet: p.$cdbtype, row: p, pak: name, file: f.path, level, instanceOf: typeof node.source === 'string' ? node.source : null });
            }
            for (const k of Object.keys(node)) {
              const v = node[k];
              if (v && typeof v === 'object') walk(v);
            }
          };
          walk(root);
        }
      } finally {
        pak.close();
      }
    }
    if (foreign) {
      // Every archive stays listed: the archives were searched, the files in
      // them could not all be read.
      out.why = `${foreign} of ${prefabFiles} level files ${foreign === 1 ? 'is' : 'are'} in a container this reader does not parse - neither HBSON nor JSON text (${foreignAt})`;
      out.files = 0;
      out.rows = [];
      out.placedBy = new Map();
    } else out.read = true;
  } catch (e) {
    out.why = `${at ?? 'the archives could not be read'} (${e.message})`;
    out.files = 0;
    out.rows = [];
    out.placedBy = new Map();
  }
  prefabCache.set(key, out);
  return out;
}

// --- what the compiled code names ------------------------------------------
// The third store. A loot table can be handed out by a function that names it
// as a string literal and by nothing else - st.activity.RiftContext.
// RiftContext.dropBossActivityLoot@31535 loads "Rift_Tier4" and "Rift_Tier6",
// ent.$Unit.getLootFromUnit@15919 loads "FoeEliteDrops" - and no row anywhere
// points at those. So "nothing names it" has to look here too.
//
// A literal reaches a function two ways: a `String` op, or a `GetGlobal` of a
// constant global whose initialiser holds the string index. One function names
// EVERY row of a sheet - the generated id table (fn@48683 on build 25959898
// loads all 156 loot table ids) - and that says nothing about any of them, so
// a function that loads more than half of a sheet's ids is not a referrer.
//
// What a function DOES with the id is not read. A mention is therefore never
// proof that the thing drops; it is only enough to stop this reader calling
// it dead.
const codeCache = new Map();
/** The literals read so far, for another thread to start from (codefacts.mjs `codeFactsRead`). */
export function codeLiteralsRead() {
  return [...codeCache];
}
/** Literals another thread read off the same files (`codeLiteralsRead`), taken as read here. */
export function seedCodeLiterals(entries) {
  for (const [key, read] of entries ?? []) if (!codeCache.has(key)) codeCache.set(key, read);
}

/**
 * @param groups {name: Set(ids)} - e.g. {lootTable: ..., item: ...}
 * @returns {read, why, by: Map(id -> [function names]), paks}
 *   paks  the archive names a function hands to the pak loader, or null when
 *         no such function was found - see WHICH ARCHIVES above
 */
export function readCodeLiterals(game, groups) {
  const none = (why) => ({ read: false, why, by: new Map(), paks: null });
  if (!game) return none('no install directory is known for this data');
  const boot = join(game, 'hlboot.dat');
  if (!existsSync(boot)) return none(`hlboot.dat is not in ${game}`);
  const st = statSync(boot);
  const key = `${boot}:${st.size}:${st.mtimeMs}:${Object.entries(groups).map(([k, v]) => k + v.size).join(',')}`;
  const hit = codeCache.get(key);
  if (hit) return hit;
  let out;
  try {
    const code = readHlb(boot);
    const kindOf = new Map();          // string index -> [group, id]
    code.strings.forEach((s, i) => {
      for (const [g, ids] of Object.entries(groups)) if (ids.has(s)) { kindOf.set(i, [g, s]); break; }
    });
    const viaGlobal = new Map();       // constant global -> [group, id]
    for (const c of code.constants ?? []) {
      for (const f of c.fields ?? []) if (kindOf.has(f)) viaGlobal.set(c.global, kindOf.get(f));
    }
    const perFn = new Map();           // findex -> {group -> Set(id)}
    for (const f of code.functions) {
      for (const o of f.ops) {
        const k = o.op === 'String' ? kindOf.get(o.args[1]) : o.op === 'GetGlobal' ? viaGlobal.get(o.args[1]) : null;
        if (!k) continue;
        let m = perFn.get(f.findex);
        if (!m) perFn.set(f.findex, m = {});
        (m[k[0]] ??= new Set()).add(k[1]);
      }
    }
    const by = new Map();
    for (const [findex, m] of perFn) {
      for (const [g, ids] of Object.entries(m)) {
        if (ids.size > groups[g].size / 2) continue;   // the id table, not a referrer
        const name = `${code.nameOf(findex) ?? 'fn'}@${findex}`;
        for (const id of ids) { let a = by.get(id); if (!a) by.set(id, a = []); a.push(name); }
      }
    }
    // The archives the game opens by name: every "<stem>.pak" literal in a
    // function that calls hxd.fmt.pak.FileSystem.loadPak directly. Found by
    // the loader's NAME, so a build that renames it yields no list (null)
    // rather than a wrong one.
    const loadPak = new Set(code.functions.map((f) => f.findex)
      .filter((findex) => code.nameOf(findex) === 'hxd.fmt.pak.FileSystem.loadPak'));
    const pakString = new Map();       // string index -> name
    code.strings.forEach((s, i) => { if (/^[^\\/]+\.pak$/i.test(s)) pakString.set(i, s); });
    const pakGlobal = new Map();       // constant global -> name
    for (const c of code.constants ?? []) {
      for (const f of c.fields ?? []) if (pakString.has(f)) pakGlobal.set(c.global, pakString.get(f));
    }
    const paks = new Set();
    for (const f of code.functions) {
      if (!f.ops.some((o) => /^Call[0-4N]$/.test(o.op) && loadPak.has(o.args[1]))) continue;
      for (const o of f.ops) {
        const name = o.op === 'String' ? pakString.get(o.args[1]) : o.op === 'GetGlobal' ? pakGlobal.get(o.args[1]) : null;
        if (name) paks.add(name);
      }
    }
    // THE LEVEL WORLD LOOT STOPS AT, which no sheet holds. A world-loot roll
    // (ent.Hero.generateWorldLootItem) picks a WorldLoot row whose own level
    // lies within Const.Items.WorldLootLevel of the roll's level, and that
    // level is capped first - ops 46-50: `wlLevel = round(clamp(lootLevel, 0,
    // MaxLevel)); if (wlLevel > 20) wlLevel = 20`, the 20 an Int literal of the
    // compiled function. Found by the function's NAME and by that shape right
    // after the round (Int a,k; JSGte a,r; Int b,k; Mov r,b), so a build that
    // moves either yields null - and the reader of it says the cap is unread -
    // rather than a wrong number.
    let worldLootCap = null;
    const wl = code.functions.find((fn) => code.nameOf(fn.findex) === 'ent.Hero.generateWorldLootItem');
    if (wl) {
      const ops = wl.ops;
      for (let i = 0; i + 4 < ops.length; i++) {
        const [r, a, j, b, m] = ops.slice(i, i + 5);
        if (r.op !== 'Call1' || !/^std\.math_round\b/.test(code.nameOf(r.args[1]) ?? '')) continue;
        if (a.op === 'Int' && j.op === 'JSGte' && j.args[0] === a.args[0] && j.args[1] === r.args[0]
          && b.op === 'Int' && b.args[1] === a.args[1] && m.op === 'Mov' && m.args[0] === r.args[0] && m.args[1] === b.args[0]) {
          worldLootCap = { level: code.ints[a.args[1]], at: `ent.Hero.generateWorldLootItem@${wl.findex}` };
        }
        break;
      }
    }
    // ...and, where it is unread, why - from what the client still holds: no
    // function of that name; one whose body is a server-only stub (a throw
    // and no return - from build 26790459 the client keeps no body to read
    // the cap from); or one that holds a body without that shape.
    const worldLootCapWhy = worldLootCap ? null
      : !wl ? 'gone'
        : wl.ops.at(-1)?.op === 'Throw' && !wl.ops.some((o) => o.op === 'Ret') ? 'stub' : 'shape';
    // THE PICK ITSELF, where the client carries it - build 27062809 moved it
    // into $HItem.getWorldLoot@3791 (HItem.hx:559-573), and dropped the band
    // constant. Its table, built once for every level 0 to round(MaxLevel)
    // (ops 50-59): the WorldLoot rows (flags & 2, ops 26-32) that are no
    // Recipe ($HItem.isSameType, ops 33-39) and author a level at or below L
    // (ops 80-84), less each row a row of the same table SUPERSEDES - a
    // higher level, the same type and rarity, as many aptitudes and every one
    // of its own among them (ops 108-202). It answers a level clamped into
    // that table (ops 210-233). Recognised by its NAME and by what it reads -
    // the row's flags, level, type, rarity and aptitudes, MaxLevel, and a call
    // of isSameType - so a build that moves it yields null, said, and not a
    // wrong band. The level it is handed is generateWorldLootItem's, a
    // server-only stub here: whether that caps it is not read (see
    // `worldLootCeiling`).
    let worldLootPick = null;
    const gwl = code.functions.find((fn) => code.nameOf(fn.findex) === '$HItem.getWorldLoot');
    if (gwl) {
      const reads = fieldsRead(code, gwl.findex);
      const calls = new Set(gwl.ops.filter((o) => /^Call[0-4N]$/.test(o.op)).map((o) => code.nameOf(o.args[1])));
      if (['flags', 'level', 'type', 'rarity', 'aptitudes', 'ref', 'MaxLevel'].every((f) => reads.has(f)) && calls.has('$HItem.isSameType')) {
        worldLootPick = { rule: 'supersede', at: `$HItem.getWorldLoot@${gwl.findex}` };
      }
    }
    // WHAT A SHOP IS PAID IN, as the code names it - two reads, each the item
    // ids a function loads by literal, found by the function's NAME (a build
    // that renames it yields nothing, and the reader of it says so):
    //   * a shop line that states no price is priced by ent.Element.getCost
    //     (Element.hx:1446-1449) in the one currency it names (a constant
    //     string, "Gold" on build 26790459);
    //   * the cash shop - the classes of st/Shop.hx, whose bundles come from
    //     the microtransaction offers (st.$ShopBundle.createFromOffer@10681
    //     ops 1-13 price an offer quoted "cur_premium" in item ShopCurrency,
    //     st.Shop.getCurrencyName@10604 names its currency after it, and the
    //     window buys more of it with money, ui.win.ShopUI.buyHardCurrency@30119,
    //     through st.Shop.buyHardCurrency@46040 - which hands the offer to the
    //     server's askBuyHardCurrency with the client's language, the same
    //     five ops on the live build that has no getCurrencyName)
    //     - names the PREMIUM currency: one bought with money, which nothing
    //     here may ever count as a budget.
    // What the cash shop SELLS has no data row at all: the server sends its
    // offers. Read on build 26790459: an offer's object is named "<kind>:<id>"
    // and st.$ShopElement.getShopItem@10657 (Shop.hx:464-477) resolves an
    // "item" id in the item sheet and a "unit" id in the unit sheet (anything
    // else is nothing); a purchase hands it to the player's collection
    // (st.ShopElement.processPurchase@10645, Shop.hx:438-440, through
    // st.player.Collection.addShopItem); and the window prices a bundle against
    // its pieces' own offers (ui.win.ShopPreview.getFullPrice@30132,
    // ShopUI.hx:539-549). Nothing of it can be fingerprinted - these classes
    // are cited so that a change to their methods is model work in `bench
    // update`, the one way a purchase system the server runs shows arriving.
    const itemString = new Map();      // string index -> item id
    if (groups.item) code.strings.forEach((s, i) => { if (groups.item.has(s)) itemString.set(i, s); });
    const itemGlobal = new Map();      // constant global -> item id
    for (const c of code.constants ?? []) {
      for (const f of c.fields ?? []) if (itemString.has(f)) itemGlobal.set(c.global, itemString.get(f));
    }
    const itemsNamedBy = (fn) => [...new Set(fn.ops.map((o) => (o.op === 'String' ? itemString.get(o.args[1])
      : o.op === 'GetGlobal' ? itemGlobal.get(o.args[1]) : null)).filter(Boolean))];
    const costFn = code.functions.find((fn) => code.nameOf(fn.findex) === 'ent.Element.getCost');
    const shopCurrency = costFn ? { items: itemsNamedBy(costFn), at: `ent.Element.getCost@${costFn.findex}` } : null;
    const premium = new Map();         // item id -> [function names]
    for (const fn of code.functions) {
      if (!/^st\.\$?Shop(Bundle)?\./.test(code.nameOf(fn.findex) ?? '')) continue;
      for (const id of itemsNamedBy(fn)) (premium.get(id) ?? premium.set(id, []).get(id)).push(`${code.nameOf(fn.findex)}@${fn.findex}`);
    }
    out = {
      read: true, why: null, by, paks: paks.size ? [...paks].sort() : null, worldLootCap, worldLootPick,
      worldLootCapWhy: worldLootCapWhy ? { why: worldLootCapWhy, at: wl ? `ent.Hero.generateWorldLootItem@${wl.findex}` : null } : null,
      serverBranch: readServerBranch(code), shopCurrency, premium,
    };
  } catch (e) {
    out = none(`hlboot.dat could not be parsed (${e.message})`);
  }
  codeCache.set(key, out);
  return out;
}

// THE SERVER A STEAM BRANCH PLAYS ON. $Main.getServerBranch@18074
// (Main.hx:774-788; 701-715 on build 26297974) turns the Steam beta name
// ($Main.get_branchName) into the name of a server branch, and
// $HData.checkStatus@23008 ops 10-16 open a
// Beta-gated row wherever that name is not "live". Not a table kept here: the
// function is RUN, on every name it compares the beta name against and on one
// it does not, with the client's debugging switch off (the shipped game's) -
// on build 26790459 "public-test-branch" plays on "beta", "shiro" on "test",
// "localisation" and "quality-assurance" on "quality-assurance", and every
// other branch on "live". An op this small interpreter does not follow (a
// call, arithmetic, anything but the compare-and-return the function is made
// of) leaves the rule unread - null - and then only "live" is judged.
function readServerBranch(code) {
  const fn = code.functions.find((f) => code.nameOf(f.findex) === '$Main.getServerBranch');
  if (!fn) return null;
  const strOf = new Map();
  for (const c of code.constants ?? []) {
    const s = code.strings[c.fields?.[0]];
    if (typeof s === 'string') strOf.set(c.global, s);
  }
  const run = (branchName) => {
    const reg = new Map();
    let i = 0;
    for (let steps = 0; steps < 1000 && i < fn.ops.length; steps++) {
      const o = fn.ops[i];
      const A = o.args;
      switch (o.op) {
        case 'GetGlobal': reg.set(A[0], strOf.has(A[1]) ? { s: strOf.get(A[1]) } : { obj: true }); break;
        case 'Field': reg.set(A[0], { flag: true }); break;
        case 'Call0':
          if (code.nameOf(A[1]) !== '$Main.get_branchName') return undefined;
          reg.set(A[0], { s: branchName });
          break;
        case 'Mov': reg.set(A[0], reg.get(A[1])); break;
        case 'JFalse': case 'JTrue':
          // A switch of the client's own (Config.debugging), taken as off.
          if (!reg.get(A[0])?.flag) return undefined;
          if (o.op === 'JFalse') { i += 1 + A[1]; continue; }
          break;
        case 'JEq': case 'JNotEq': {
          const a = reg.get(A[0])?.s, b = reg.get(A[1])?.s;
          if (a == null || b == null) return undefined;
          if ((a === b) === (o.op === 'JEq')) { i += 1 + A[2]; continue; }
          break;
        }
        case 'JAlways': i += 1 + A[0]; continue;
        case 'Ret': return reg.get(A[0])?.s;
        case 'NullCheck': case 'Label': break;
        default: return undefined;
      }
      i++;
    }
    return undefined;
  };
  const names = [...new Set(fn.ops.filter((o) => o.op === 'GetGlobal' && strOf.has(o.args[1])).map((o) => strOf.get(o.args[1])))];
  const otherwise = run('\u0000(another branch)');
  if (typeof otherwise !== 'string') return null;
  const map = {};
  for (const n of names) {
    const v = run(n);
    if (typeof v !== 'string') return null;
    if (v !== otherwise) map[n] = v;
  }
  return { map, otherwise, at: `$Main.getServerBranch@${fn.findex}` };
}

/**
 * The server branch an install on Steam branch `branch` plays on, by the rule
 * read off the bytecode (readServerBranch). A server branch's own name is
 * taken as it is. Null when the rule is unread and the name is not "live".
 */
export function serverBranchOf(rule, branch) {
  if (branch == null || branch === 'live') return 'live';
  if (!rule) return null;
  const servers = new Set([rule.otherwise, ...Object.values(rule.map)]);
  if (servers.has(branch)) return branch;
  return rule.map[branch] ?? rule.otherwise;
}

// --- the schema walk ---------------------------------------------------------
// A column either carries its own type or borrows another column's whole
// definition through `structRef: "types@props@gains"` - that is how
// `releaseStatus` and `gains` are shared between element, activity and the
// rest. Nested rows are sheets of their own, named `parent@column`.
function columnDef(cdb, sheetName, col) {
  if (col.structRef) {
    const at = col.structRef.lastIndexOf('@');
    const host = cdb.sheets.get(col.structRef.slice(0, at));
    const def = host?.columns.find((c) => c.name === col.structRef.slice(at + 1));
    return def ? { def, sub: col.structRef } : null;
  }
  return { def: col, sub: `${sheetName}@${col.name}` };
}

/**
 * visit(targetSheet, value, path, holder, holderSheet) for every reference
 * column in a row - `holderSheet` is the (nested) sheet the column belongs to,
 * `element@props@shop` for a shop line's item. Every column kind that can
 * hold an id is walked: a reference (6:), a list (8) and an object (17) of
 * columns, a custom type (9:, walkCustom) and a dynamic value (16, offered as
 * the target "(dynamic)" - see walkDynamic).
 */
function walkRefs(cdb, sheetName, row, visit, path = '') {
  const sheet = cdb.sheets.get(sheetName);
  if (!sheet || !row || typeof row !== 'object') return;
  for (const col of sheet.columns) {
    const v = row[col.name];
    if (v == null) continue;
    const r = columnDef(cdb, sheetName, col);
    if (!r) continue;
    const t = r.def.typeStr ?? '';
    const p = path ? `${path}.${col.name}` : col.name;
    if (t.startsWith('6:')) {
      if (typeof v === 'string') visit(t.slice(2), v, p, row, sheetName);
    } else if (t === '8') {
      if (Array.isArray(v)) v.forEach((x, i) => walkRefs(cdb, r.sub, x, visit, `${p}[${i}]`));
    } else if (t === '17') {
      walkRefs(cdb, r.sub, v, visit, p);
    } else if (t.startsWith('9:')) {
      walkCustom(cdb, t.slice(2), v, (target, value, at) => visit(target, value, at, row, sheetName), p);
    } else if (t === '16') {
      walkDynamic(v, (s) => visit('(dynamic)', s, `${p} (dynamic)`, row, sheetName));
    }
  }
}

// A CUSTOM-TYPE value (`9:<Type>`) is stored `[caseIndex, ...args]`, each
// argument typed by its case in cdb.customTypes - the data's ObjectiveTarget
// names an item as `Item(i:6:item)`, the target of an achievement's or a
// dialog goal's objective. Its item and loot-table arguments are references
// like any column's, at `<column>.<Case>.<argument>`; an argument of another
// custom type is followed (ObjectiveTarget.Dynamic holds an ObjectiveTarget),
// a few levels deep at most. A unit argument is NOT visited: an objective
// that names a unit does not place it, and the unit's levels (heroicOf) are
// read off the spawners alone. A case the type does not have is skipped and
// never thrown on - a throw here takes the whole acquisition record with it.
function walkCustom(cdb, typeName, value, visit, path, depth = 0) {
  if (depth > 8 || !Array.isArray(value) || !value.length) return;
  const c = cdb.customTypes?.get(typeName)?.cases?.[value[0]];
  if (!c) return;
  (c.args ?? []).forEach((a, i) => {
    const v = value[i + 1];
    if (v == null) return;
    const t = String(a?.typeStr ?? '');
    const p = `${path}.${c.name}.${a?.name ?? i}`;
    if (t === '6:item' || t === '6:lootTable') {
      if (typeof v === 'string' && v) visit(t.slice(2), v, p);
    } else if (t.startsWith('9:')) walkCustom(cdb, t.slice(2), v, visit, p, depth + 1);
  });
}

// A DYNAMIC value (`16`) is whatever JSON its row writes, typed by nothing.
// Every non-empty string in it is offered to the visitor, which alone knows
// whether it equals an id - not an empty one: a loot-table row of build
// 26790459 has the id "", and 41 dynamic values there are "".
function walkDynamic(v, visit, depth = 0) {
  if (typeof v === 'string') { if (v) visit(v); return; }
  if (depth > 8 || !v || typeof v !== 'object') return;
  for (const x of Array.isArray(v) ? v : Object.values(v)) walkDynamic(x, visit, depth + 1);
}

const graphCache = new Map();

// The item references that HAND an item over (see "A reference to an item is
// not automatically a way to GET it" in buildSources). Exported for
// drift.mjs, which says which of a sheet's columns this reader takes by name.
export const GIVES = /(?:^|\.)(?:shop|lootItems|items|receiveItems|reward|itemList)\[\d+\]\.(?:item|kind)$|^parts\./;

// What $HData.checkStatus decides for each release status, by NAME - see "the
// two enums a gate is stated in" in buildSources for the read. A name not in
// here is one the function was not read for, and is not judged. The table is
// the LIVE server's answer: Beta is the one status that depends on where the
// game plays ($HData.checkStatus@23008 ops 10-16 open it wherever
// $Main.getServerBranch answers anything but "live"), and the bench models
// the live server whatever branch the install was downloaded from - a caller
// that asks for another server (`{server}`, see serverBranchOf) gets its.
const STATUS_OPEN = new Map([['Disabled', false], ['Development', false], ['Beta', false], ['Release', true]]);

/** true (open), false (shut), or null for a status name nothing here judges. */
export function releaseStatusOpens(name, { server = 'live' } = {}) {
  if (name === 'Beta' && server != null && server !== 'live') return true;
  return STATUS_OPEN.has(name) ? STATUS_OPEN.get(name) : null;
}

/**
 * The highest level a world-loot roll makes a row authored `level` at, given
 * the band (Const.Items.WorldLootLevel) and the roll's level cap (read off
 * ent.Hero.generateWorldLootItem - see readCodeLiterals): level - band[0],
 * or Infinity once that reaches the cap (every roll above it picks the row),
 * Infinity for a row that authors no level. NULL - unjudged - when the band
 * or the cap is not read on this build: then the reader holds a jewel to its
 * row and lets armour ride your level, where the bench priced both before the
 * band was read, rather than price a top it cannot see (a row authored 20
 * would read 22 with the cap unread).
 */
export function worldLootTop(level, band, cap) {
  if (level == null) return Infinity;
  if (!band || band.length < 2 || cap == null) return null;
  const top = level - band[0];
  return top >= cap ? Infinity : top;
}

/**
 * Which levels a file of the level archives is IN THE WORLD of: its own (a
 * file inside a level's `.dat`), and every level that instantiates it through
 * `source` - followed through templates that place templates, whether or not
 * those hold a row. One rule for the reader (buildSources, a row's `placed`)
 * and for the fingerprint's record of it (prefabRecord), so the two cannot
 * part. Returns reach(file) -> Set(level dir), memoised in `into`.
 */
export function levelsReached(placedBy, into = new Map()) {
  const reach = (file, seen = new Set()) => {
    if (into.has(file)) return into.get(file);
    const out = new Set();
    if (seen.has(file)) return out;
    seen.add(file);
    const dat = /^(.*?\.dat)\//.exec(file);
    if (dat) out.add(dat[1]);
    for (const by of placedBy.get(file) ?? []) for (const l of reach(by, seen)) out.add(l);
    into.set(file, out);
    return out;
  };
  return reach;
}

// The columns of a merchant's line buildSources reads by name: `shop[i].item`
// is the source, and its cost, level and conds are read off the same line
// (GIVES, above, is the rest of the rule). Exported for drift.mjs.
export const SHOP_LINE_READS = ['item', 'cost', 'level', 'conds'];

/**
 * @param server     the server branch a Beta gate is judged for ("live"
 *                   unless asked - see STATUS_OPEN and serverBranchOf)
 * @param levelFiles the level files as readPrefabRows returns them, to judge
 *                   in place of the install's own - a set of rows that is not
 *                   on disk (what a patch might ship); never cached
 * @param code       what readCodeLiterals read off the bytecode, to judge in
 *                   place of the install's own (a read a patch might lose -
 *                   the cash shop renamed, say); never cached
 */
export function buildSources(cdb, { server = 'live', levelFiles = null, code: codeAsGiven = null } = {}) {
  const key = (cdb.meta?.cdbSha ?? '') + '|' + (cdb.meta?.game ?? '') + '|' + server;
  const cached = !levelFiles && !codeAsGiven && cdb.meta?.cdbSha;
  if (cached && graphCache.has(key)) return graphCache.get(key);

  const tables = cdb.sheets.has('lootTable') ? cdb.byId('lootTable') : new Map();
  const items = cdb.byId('item');
  const units = cdb.byId('unit');
  // The bytecode first: besides the ids it names, it says which archives the
  // game opens, and the prefab read is checked against that list.
  //
  // Loot table ids are faction and unit ids too (`Bee`, `Cleodora`), so a
  // literal can be a mention of something else entirely - which only ever
  // errs towards "unknown", the safe side.
  const code = codeAsGiven ?? readCodeLiterals(cdb.meta?.game ?? null,
    { lootTable: new Set(tables.keys()), item: new Set(items.keys()) });
  const prefabsAsRead = levelFiles ?? readPrefabRows(cdb.meta?.game ?? null, { named: code.paks });

  // --- the two enums a gate is stated in ------------------------------------
  // A release status is stored as an INDEX into its column's list, and the
  // column is a borrowed one (`activity@props.heroicReleaseStatus` is
  // `structRef: types@props@releaseStatus`), so the names are resolved through
  // the column that CARRIES the value - not from a sheet named here.
  //
  // $HData.checkStatus@21563, by NAME: null -> open; Disabled, Development ->
  // closed; Beta -> `getServerBranch() != "live"`, so closed on the live
  // server and open on every other (an install on Steam's public test branch
  // plays on "beta" - judged here only when `server` asks for it); Release ->
  // open. The function's switch ends in a default
  // `false`, but that is this build's answer to an index it has no case for.
  // An index this cdb gives no name, or a name the function was not read for,
  // is therefore NOT JUDGED here: reading it as shut withheld gear with the
  // sentence "heroicReleaseStatus #3, which checkStatus refuses" the moment
  // the enum moved - and 3 is Release. (STATUS_OPEN sits at the top of the
  // module: the drift report judges a gate that moved by the same table.)
  const statusNamesOf = new Map();
  const statusNames = (sheetName, colName) => {
    const key = `${sheetName}.${colName}`;
    if (!statusNamesOf.has(key)) statusNamesOf.set(key, releaseStatusNames(cdb, sheetName, colName));
    return statusNamesOf.get(key);
  };
  /**
   * @param sheetName, colName where the value sits, e.g. `activity@props`,
   *                           `heroicReleaseStatus`
   * @returns {judged, open, name, why}  `open` is null when not judged
   */
  function checkStatus(v, sheetName, colName) {
    if (v == null) return { judged: true, open: true, name: null };
    const { names, why } = statusNames(sheetName, colName);
    const name = names?.[v] ?? null;
    const opens = releaseStatusOpens(name, { server });
    if (opens != null) return { judged: true, open: opens, name };
    return {
      judged: false, open: null, name,
      why: !names ? `and ${why}, so nothing names it`
        : name == null ? `and its column names only ${names.join(', ')}`
          : `which reads "${name}" - a status $HData.checkStatus@21563 was not read for`,
    };
  }
  // ONE status that cannot be judged takes the whole prefab store with it. The
  // enum is shared, so if one row's gate is unreadable every row's is, and a
  // reader that cannot tell an open merchant from a shut one can show nothing
  // to be unobtainable: nothing is withheld, and the output says why. The
  // files are still PARSED (`parsed` below), and the shapes their rows name
  // are tallied all the same - see "parsed, and a gate cannot be judged".
  // `unjudged` is the status that stopped it: {sheet, column, value, name}.
  let prefabs = prefabsAsRead;
  if (prefabsAsRead.read) {
    scan: for (const r of prefabsAsRead.rows) {
      if (!cdb.sheets.has(r.sheet)) continue;
      for (const col of ['releaseStatus', 'heroicReleaseStatus']) {
        const v = r.row.props?.[col];
        const g = checkStatus(v, `${r.sheet}@props`, col);
        if (g.judged) continue;
        prefabs = {
          ...prefabsAsRead, read: false,
          why: `a release status in the level files cannot be judged (${r.sheet} ${r.row.id ?? '(unnamed)'} in ${r.file} `
            + `states ${col} ${v}, ${g.why})`,
          unjudged: { sheet: `${r.sheet}@props`, column: col, value: v, name: g.name ?? null },
        };
        break scan;
      }
    }
  }
  // Why the level files answer nothing, as a clause: they were not read at
  // all, or they were and their gates cannot be judged.
  const noPrefabs = prefabs.read ? null
    : prefabsAsRead.read ? prefabs.why : `the level files were not read (${prefabs.why})`;

  // A loot line's `conditions.difficulty` is {min, max}, each a case of the
  // custom type its column names (`9:ActivityDifficulty`), stored as
  // [caseIndex]. The line filter fn@21756 (build 25959898, HItem.hx:665-669) passes it when
  // the run's difficulty d satisfies index(min) <= d <= index(max), with the
  // index taken by lib._Network.$InstanceDifficulty_Impl_.
  // fromActivityDifficulty@21757 and d = 0 when there is no instance config to
  // read it from (ops 113-128). So:
  //   no min, or a min at case 0   the line drops on the default difficulty -
  //                                no gate of its own
  //   min is the case NAMED Heroic  a Heroic-only line: it needs the Heroic of
  //                                whoever owns the table (below)
  //   anything else                not judged. What opens Veteran is not read,
  //                                and a case this cdb does not name cannot be
  //                                matched to anything - it is never dropped
  //                                to "no gate", which called a Heroic-only
  //                                pattern live when the case was not found.
  const difficultyCol = cdb.sheets.get('lootTable@loot@conditions@difficulty')?.columns.find((c) => c.name === 'min');
  const difficultyType = /^9:(.+)$/.exec(difficultyCol?.typeStr ?? '')?.[1] ?? null;
  const difficultyCases = (difficultyType ? cdb.customTypes.get(difficultyType)?.cases : null) ?? null;
  const difficultyCase = (v) => (Array.isArray(v) && v.length
    ? { index: v[0], name: difficultyCases?.[v[0]]?.name ?? null } : null);
  /** @returns {heroic, unread}  `unread` is the reason the line is not judged, or null */
  function difficultyGate(d) {
    const lo = difficultyCase(d?.min);
    const hi = difficultyCase(d?.max);
    if (!lo || lo.index === 0) return { heroic: false, unread: null };
    if (lo.name === 'Heroic' && (!hi || hi.name === 'Heroic')) return { heroic: true, unread: null };
    if (lo.name == null) {
      return {
        heroic: false,
        unread: `it asks for a minimum difficulty (case ${lo.index}) that `
          + (difficultyCases ? `${difficultyType} does not name - it has ${difficultyCases.map((c) => c.name).join(', ')}`
            : 'no custom type in this data.cdb names'),
      };
    }
    return {
      heroic: false,
      unread: `it drops from ${lo.name} difficulty${hi ? ` to ${hi.name ?? `case ${hi.index}`}` : ' up'}, and what opens that is not read`,
    };
  }
  const itemFlags = cdb.sheets.has('item') ? cdb.enumValues('item', 'flags') : [];
  const worldLootBit = itemFlags.indexOf('WorldLoot');
  const maxLevel = cdb.has('constant', 'MaxLevel') ? cdb.constant('MaxLevel') : null;
  // WHERE A WORLD-LOOT ROLL CAN MAKE A ROW. ent.Hero.generateWorldLootItem@7947
  // keeps a WorldLoot row (Recipes aside) only when its own level R lies in
  // [L + band[0], L + band[1]] - ops 78-136, the band Const.Items.WorldLootLevel,
  // [-2, +1] on build 25959898 - where L is the roll's level capped at
  // `worldLootCap` (above). A row that authors no level passes at every L. And
  // an item made from a loot record stands at the record's level:
  // st.$Item.create@8806 hands its `lootLevel` to the Gear, Armor or Weapon constructor
  // (st.item.$Gear.__constructor__@9828 ops 2-4 set_level), and
  // st.item.Gear.updateInf@9757 ops 2-12 write it over the row's level and
  // item level. So a row R stands at R - band[1] .. R - band[0] while that is
  // under the cap; one whose band reaches the cap is picked by every roll
  // above it too. INFERRED, not read: that the item is made at the loot level
  // the pick was rolled at. No client function calls generateWorldLootItem,
  // and it returns only the row's id, so its capped level stays inside it;
  // ent.Hero.resolveLootItem@7952 - a three-op server-only stub - is taken
  // for its caller from the signatures alone: it takes the loot record
  // st.$Item.create@8806 builds an item from (lootLevel among its fields) and
  // returns an id, as generateWorldLootItem does. That bridge is what puts a
  // row R at R - band[1] .. R - band[0] at all (the capture's two necklaces at
  // the band's top are what hold it), and what lets a row whose band reaches
  // the cap stand at any level from the cap up.
  const wlBand = cdb.has('constant', 'WorldLootLevel') ? cdb.constantFloats('WorldLootLevel') : null;
  const wlCap = code.worldLootCap?.level ?? null;
  // ...and on a build with no band, where the client carries the pick
  // ($HItem.getWorldLoot, `worldLootPick` above - build 27062809): a row R is
  // in the table at every level from its own up to the level below the
  // lowest row that SUPERSEDES it (a higher level, the same type and rarity,
  // as many aptitudes, every one of R's among them), and at every level from
  // R up where none does - the table's own top being round(MaxLevel), the
  // highest level a character holds. So Necklace_Z1_Ap (6) stands at 6 to 14
  // beside Necklace_Z2_Ap (15), which stands at 15 and every level above. (A
  // row of no level is in no level's table; on 27062809 the only such
  // WorldLoot rows are Recipes, and the flag still names the source, as
  // before.) INFERRED, not read, beside the
  // bridge above: that the server hands getWorldLoot the roll's level
  // uncapped below MaxLevel - its caller is a stub here, and a cap of the
  // old kind (20 on build 25959898) would leave every row authored above it
  // dropping nowhere, where the table runs to round(MaxLevel) and the rows
  // to 33.
  const wlPick = !wlBand && code.worldLootPick ? code.worldLootPick : null;
  const supersedeTop = (() => {
    if (!wlPick || worldLootBit < 0) return null;
    const types = cdb.sheets.has('itemType') ? cdb.byId('itemType') : new Map();
    const isRecipe = (typeId) => {
      for (let t = types.get(typeId), n = 0; t && n < 64; t = types.get(t.inherit), n++) if (t.id === 'Recipe') return true;
      return typeId === 'Recipe';
    };
    const table = cdb.lines('item').filter((r) => ((r.flags ?? 0) >> worldLootBit) & 1 && r.level != null && !isRecipe(r.type));
    const apts = (r) => (r.aptitudes ?? []).map((a) => a.ref);
    return (it) => {
      if (it?.level == null) return Infinity;
      const mine = apts(it);
      const over = table.filter((r) => r.level > it.level && r.type === it.type && r.rarity === it.rarity
        && apts(r).length === mine.length && mine.every((a) => apts(r).includes(a))).map((r) => r.level);
      return over.length ? Math.min(...over) - 1 : Infinity;
    };
  })();
  const worldLootCeiling = (it) => (supersedeTop ? supersedeTop(it) : worldLootTop(it?.level, wlBand, wlCap));

  const nameOf = (sheet, id) => {
    const r = cdb.sheets.has(sheet) ? cdb.byId(sheet).get(id) : null;
    return r?.texts?.name ?? r?.name ?? id;
  };

  // --- every reference, from both stores -----------------------------------
  const tableRefs = new Map();   // lootTable id -> [{...}]
  const itemRefs = new Map();    // item id -> [{...}] (anything but loot/craft)
  const shops = [];              // one offer per item a merchant sells - see shopLines
  const soldFrom = new Map();    // lootTable id -> [merchant keys] whose lines sell from it
  const unitLevels = new Map();  // unit id -> Set(level dir)
  const activities = new Map();  // level dir -> [{id, status, heroicStatus, file}]
  const push = (m, k, v) => { let a = m.get(k); if (!a) m.set(k, a = []); a.push(v); };
  // Every SHAPE a row names an item or a loot table at - the store, the sheet
  // and the path with its indices stripped - with how often and how many ids:
  // what `acquisitionRecord` lays out, and how a new way of handing items out
  // is seen at all (see REVIEWED).
  const shapes = new Map();
  const tally = (store, sheet, target, value, path, holderSheet = null) => {
    if (!((target === 'item' && items.has(value)) || (target === 'lootTable' && tables.has(value)))) return;
    const k = shapeKey(store, sheet, path, target);
    let s = shapes.get(k);
    if (!s) shapes.set(k, s = { key: k, store, sheet, path: path.replace(/\[\d+\]/g, '[]'), target, holderSheet, refs: 0, ids: new Set() });
    s.refs++;
    s.ids.add(value);
  };
  // A reference to an item is not automatically a way to GET it. Of the
  // columns typed as an item reference, these hand one over - a shop line, a
  // chest's lootItems, a dialog's gains / receiveItems, a completable's reward,
  // a unit's own equipment (a class unit's starter kit) - and the rest are a
  // PRICE (`cost[].kind`, `require[].kind`, `price.kind`), a condition
  // (`carryItems`), an NPC's costume (`npcGear`), a text template (`inherit`)
  // or a recipe input. A reference of the second kind is kept as a `mention`:
  // it never makes an item "live", and it does stop this reader from calling
  // the item unreleased, because it shows the row is wired to something
  // (GIVES, at the top of the module: the acquisition record says by the same
  // rule what each shape of reference is read as).
  // ...and what a merchant's line names in the columns `shopLines` reads
  // instead: the line's item, its table, its price, a shop list's table.
  // Anything ELSE a line names - a column the client's shop code was not read
  // for (`shop[].bundle[].item`, say) - is kept as a MENTION: shopLines makes
  // no offer of it, and it is no "nothing names it" either.
  const SHOP_READ = /^props\.(?:shop\[\d+\]\.(?:item|lootTable|cost\[\d+\]\.kind)|shopList\[\d+\]\.lootTable)$/;
  const SHOP_PATH = /^props\.(?:shop|shopList)\[\d+\]\./;

  // SCRIPTS name things too, and no schema types what a script says: a dialog
  // that calls a loot helper with a table id is a referrer the typed walk
  // cannot see. So every code-shaped string (it has a call in it) in either
  // store is tokenised, and a loot table whose id appears as a whole token is
  // "mentioned" - never proof it drops, always enough to stop this reader
  // calling it dead.
  // (`mention` false: the shape is tallied and nothing is kept as a mention.)
  const scriptMentions = new Set();
  const noteScript = (v, store, sheet, mention = true) => {
    if (typeof v === 'string') {
      if (v.length < 12 || !v.includes('(')) return;
      for (const m of v.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
        if (!tables.has(m[0])) continue;
        if (mention) scriptMentions.add(m[0]);
        tally(store, sheet, 'lootTable', m[0], '(script)');
      }
    } else if (Array.isArray(v)) { for (const x of v) noteScript(x, store, sheet, mention); }
    else if (v && typeof v === 'object') { for (const k of Object.keys(v)) noteScript(v[k], store, sheet, mention); }
  };
  // A loot table something names without a rule this reader was written
  // for - a dynamic column, a column of a merchant's line the shop code was
  // not read for: enough to stop it being called dead, never a drop.
  const tableMentions = new Map();   // lootTable id -> why, the first such place
  // A DYNAMIC column's string that equals an id (walkDynamic): nothing types
  // the column, so it is its own shape - "<path> (dynamic)", never reviewed -
  // and a MENTION: enough to stop this reader calling the row or the table
  // dead, never a way to obtain either.
  const noteDynamic = (store, sheet, value, path, holderSheet, ref) => {
    if (items.has(value) && !(sheet === 'item' && value === ref.id)) {
      tally(store, sheet, 'item', value, path, holderSheet);
      push(itemRefs, value, { ...ref, path, gives: false });
    }
    if (tables.has(value)) {
      tally(store, sheet, 'lootTable', value, path, holderSheet);
      if (!tableMentions.has(value)) tableMentions.set(value, `a dynamic column names it (${sheet} ${ref.id ?? '(unnamed)'} ${path}), and what reads that column is not read`);
    }
  };
  // A level-file row of a TYPE data.cdb DOES NOT DECLARE: no schema says what
  // any of its columns hold, so none of it can be walked - and a new structure
  // a patch puts in the level files may be exactly that. Every string in it
  // equal to an item's or a loot table's id (walkDynamic) is tallied as ONE
  // shape for the type, "prefab <type> (undeclared)", reviewed only once it is
  // listed, and kept as a MENTION: never a source, enough to stop this reader
  // calling the row or the table dead. None on build 26790459.
  const UNDECLARED = '(undeclared)';
  const noteUndeclared = (sheet, value, ref) => {
    if (items.has(value)) {
      tally('prefab', sheet, 'item', value, UNDECLARED);
      push(itemRefs, value, { ...ref, path: 'a level-file row of a type data.cdb does not declare', gives: false });
    }
    if (tables.has(value)) {
      tally('prefab', sheet, 'lootTable', value, UNDECLARED);
      if (!tableMentions.has(value)) tableMentions.set(value, `a level-file row of a type data.cdb does not declare names it (${sheet} ${ref.id ?? '(unnamed)'} in ${ref.file}), and what reads that type is not read`);
    }
  };

  for (const sheet of cdb.raw.sheets) {
    if (sheet.name.includes('@')) continue;
    if (sheet.name !== 'lootTable') for (const row of sheet.lines ?? []) noteScript(row, 'cdb', sheet.name);
    for (const row of sheet.lines ?? []) {
      walkRefs(cdb, sheet.name, row, (target, value, path, holder, holderSheet) => {
        if (target === '(dynamic)') {
          noteDynamic('cdb', sheet.name, value, path, holderSheet, { where: 'cdb', sheet: sheet.name, id: row.id ?? null });
          return;
        }
        tally('cdb', sheet.name, target, value, path, holderSheet);
        // lootTable -> lootTable nesting and lootTable -> item lines are the
        // graph itself, read below; craft outputs are their own source kind.
        if (sheet.name === 'lootTable') return;
        if (target === 'lootTable' && tables.has(value)) {
          push(tableRefs, value, { where: 'cdb', sheet: sheet.name, id: row.id ?? null, path });
        } else if (target === 'item' && items.has(value) && value !== row.id && sheet.name !== 'craft') {
          push(itemRefs, value, { where: 'cdb', sheet: sheet.name, id: row.id ?? null, path, gives: GIVES.test(path) });
        }
      });
    }
  }
  // The compiled code is a store too: a function that loads a loot table's id
  // by literal (readCodeLiterals) is one more way it may be handed out. One
  // shape for all of it - over a thousand functions load an id that is also a
  // faction's or a unit's, so which function it is says nothing on its own.
  for (const [id] of code.by) if (tables.has(id)) tally('code', 'functions', 'lootTable', id, '(literal)');

  // --- what a merchant sells -------------------------------------------------
  // The client's own copy of the shop, ported. ent.Element.getShopItems@7660
  // (Element.hx:1403-1442) builds a merchant's list from its element row - the
  // list the merchant window shows (ui.win.MerchantUI.init@27001 and
  // ui.win.ShopComp.init@33232 call it), and the one a purchase is looked up in:
  //   * every `props.shop` line, through the closure fn@19731 (build 26954612;
  //     Element.hx:1411 - build 26297974 writes the same inline in
  //     getShopItems, ops 33-45): the line's amount (1 when it states none),
  //     a copy of its `cost`, its `conds` - and the LINE's own `level` (ops
  //     13-16; on build 26297974 ops 44-45), as the build of 2026-09-30 did;
  //     the build of 2026-10-17 read the item row's level there instead. A
  //     line that names a loot table sells EVERY item that table names, its
  //     nested tables' included, with no chance, condition or difficulty
  //     filter (the closure fn@19732 on build 26954612); one that names none
  //     sells its `item`. Build 26297974's getShopItems has no table branch:
  //     a line sells its `item` alone (ops 31-47), and one that names none is
  //     dropped below - no line of that build names a table, so the walk
  //     changes nothing there;
  //   * every `props.shopList` entry (ops 97-158; 94-155 on build 26297974):
  //     the direct item lines of its table only, at amount 1, with no price,
  //     condition or level;
  //   * then lines that resolve to no item are dropped (ops 159-179; 156-176
  //     on build 26297974), and each
  //     is priced by ent.Element.getCost@7661 (Element.hx:1446-1449): the
  //     stated `cost` when there is one, else round(item.sellPrice x amount x
  //     multiplier) in the currency getCost names, the multiplier being the
  //     row's `shopPriceMultiplier` or, when it states none,
  //     Const.Items.BaseMerchantSellPriceMultiplier
  //     (ent.Element.getSellPriceMultiplier@7662).
  // The purchase itself, ent.Element.getBuyTransaction@7643 (Element.hx:
  // 1066-1092), takes the offer's price as the export and, when the offer's
  // level is above 0, makes the item through ent.Hero.makeLootItem at that
  // level (ops 88-126: a loot record naming the rarity "Rare") - and
  // imports it with no level of its own otherwise. So a bought piece stands at
  // its row's level. INFERRED, not read: the server makes the item, and its
  // copy of this code is not in the client.
  // The conditions ent.Element.implInlineBuyItem@7681 holds a purchase to
  // (Element.hx:1098-1120): an item flagged Unique is refused while the hero
  // holds one (ops 20-36), and a line's `conds.reputation` is refused below
  // that faction's reputation level (ops 68-91).
  const shopCurrency = code.shopCurrency?.items?.length === 1 ? code.shopCurrency.items[0] : null;
  const baseMultiplier = cdb.has('constant', 'BaseMerchantSellPriceMultiplier') ? cdb.constant('BaseMerchantSellPriceMultiplier') : null;
  const uniqueBit = itemFlags.indexOf('Unique');
  // The walk of a nested table (fn@19732 on build 26954612) recurses with no
  // guard: a table nested twice is sold twice. Only
  // a table nesting itself - which would never return in the client - is cut.
  const expand = (tableId, path = new Set()) => {
    const out = [];
    if (path.has(tableId)) return out;
    path.add(tableId);
    for (const l of tables.get(tableId)?.loot ?? []) {
      if (l.item && items.has(l.item)) out.push({ item: l.item, table: tableId });
      if (l.lootTable && tables.has(l.lootTable)) out.push(...expand(l.lootTable, path));
    }
    path.delete(tableId);
    return out;
  };
  /** The offers one merchant row makes, in the client's order. */
  function shopLines(row) {
    const p = row.props ?? {};
    const lines = [];
    for (const line of Array.isArray(p.shop) ? p.shop : []) {
      if (!line || typeof line !== 'object') continue;
      // Ops 35-36 test the RESOLVED table: an id no table answers to sells
      // the line's item instead.
      const table = line.lootTable != null && tables.has(line.lootTable) ? line.lootTable : null;
      const each = table ? expand(table) : (items.has(line.item) ? [{ item: line.item, table: null }] : []);
      for (const e of each) {
        lines.push({
          item: e.item, amount: line.amount ?? 1, authored: Array.isArray(line.cost) ? line.cost : null,
          conds: line.conds ?? null, via: table, from: e.table,
          line: table ? 'table' : 'item', rowLevel: true,
          // (The level the line states, which the offer carries - above
          // 0, the bought piece is made at it; see `arrives`.)
          lineLevel: Number.isFinite(line.level) ? line.level : null,
        });
      }
    }
    for (const entry of Array.isArray(p.shopList) ? p.shopList : []) {
      for (const l of tables.get(entry?.lootTable)?.loot ?? []) {
        if (!l.item || !items.has(l.item)) continue;
        lines.push({ item: l.item, amount: 1, authored: null, conds: null, via: entry.lootTable, from: entry.lootTable, line: 'list', rowLevel: false });
      }
    }
    // A purchase looks its line up by the item alone and takes the FIRST that
    // matches (ent.Element.getBuyTransaction@7643 ops 16-39,
    // ent.Element.implInlineBuyItem@7681 ops 45-67): a later line for an item
    // this merchant already sells is shown, and never bought on its own terms.
    const first = new Set();
    for (const l of lines) {
      if (first.has(l.item)) l.shadowed = true;
      else first.add(l.item);
    }
    const mult = p.shopPriceMultiplier ?? baseMultiplier;
    return lines.map((l) => {
      const it = items.get(l.item);
      const stated = l.authored?.length ? l.authored : null;
      // getCost: the stated cost, else the default price - which needs the
      // currency getCost names and a multiplier, or it is not said.
      const price = stated ? stated.map((c) => ({ kind: c?.kind ?? null, amount: c?.amount ?? 0 }))
        : shopCurrency != null && mult != null ? [{ kind: shopCurrency, amount: Math.round((it?.sellPrice ?? 0) * l.amount * mult) }]
          : null;
      // A line's own level above 0 is the level the piece is made at
      // (getBuyTransaction ops 88-126); else it is imported at its row's.
      const level = l.lineLevel > 0 ? l.lineLevel : l.rowLevel ? (it?.level ?? null) : null;
      return {
        ...l, price, defaultPrice: !stated,
        priceWhy: price ? null : `priced by the game's default rule, and ${shopCurrency == null
          ? `the currency it pays in is not read on this build (${code.shopCurrency ? `ent.Element.getCost names ${code.shopCurrency.items.length} items` : code.read ? 'no function ent.Element.getCost' : code.why})`
          : 'no price multiplier is read (the merchant states none and the constant BaseMerchantSellPriceMultiplier is not in this data.cdb)'}`,
        // The level a bought piece arrives at: its row's, when above 0.
        arrives: level != null && level > 0 ? level : null,
        unique: uniqueBit >= 0 && !!(((it?.flags ?? 0) >> uniqueBit) & 1),
      };
    });
  }

  // Which files are IN THE WORLD: a level's own tiles, and any template one of
  // them instantiates through `source` (followed through templates that place
  // templates). A row in a template nothing places is not a source of anything.
  const placedFiles = new Map();   // file -> Set(level dir)
  if (prefabs.read) {
    const reach = levelsReached(prefabs.placedBy, placedFiles);
    for (const r of prefabs.rows) reach(r.file);

    // A merchant is keyed as prefabRecord keys a row: sheet and id, and the
    // file as well where two shop rows share an id.
    const shopRows = prefabs.rows.filter((r) => cdb.sheets.has(r.sheet)
      && (Array.isArray(r.row.props?.shop) || Array.isArray(r.row.props?.shopList)));
    const shopRowSet = new Set(shopRows);
    const idCount = new Map();
    for (const r of shopRows) idCount.set(`${r.sheet}:${r.row.id ?? '(unnamed)'}`, (idCount.get(`${r.sheet}:${r.row.id ?? '(unnamed)'}`) ?? 0) + 1);
    const merchantKey = (r) => {
      const base = `${r.sheet}:${r.row.id ?? '(unnamed)'}`;
      return idCount.get(base) > 1 ? `${base} @ ${r.file}` : base;
    };
    // Who a merchant is, for the sentences: its own name or its NPC's - and,
    // for a row placed from a template (`source`) that states neither, the
    // template's (six Guild Merchant and stable rows on build 26790459 set
    // their own shop and leave the name and the NPC to WanderingMerchant.prefab
    // and MountTamer.prefab).
    const firstOfSheet = new Map();
    for (const r of prefabs.rows) if (!firstOfSheet.has(`${r.file}|${r.sheet}`)) firstOfSheet.set(`${r.file}|${r.sheet}`, r);
    const npcOf = (r) => r.row.props?.npc?.unit ?? (r.instanceOf ? firstOfSheet.get(`${r.instanceOf}|${r.sheet}`)?.row.props?.npc?.unit : null) ?? null;
    const merchantName = (r) => {
      const t = r.instanceOf ? firstOfSheet.get(`${r.instanceOf}|${r.sheet}`) : null;
      const npc = npcOf(r);
      return r.row.texts?.name ?? (r.row.props?.npc?.unit ? nameOf('unit', r.row.props.npc.unit) : null)
        ?? t?.row.texts?.name ?? (npc ? nameOf('unit', npc) : null);
    };

    for (const r of prefabs.rows) {
      noteScript(r.row, 'prefab', r.sheet);
      if (!cdb.sheets.has(r.sheet)) {
        walkDynamic(r.row, (v) => noteUndeclared(r.sheet, v, { where: 'prefab', sheet: r.sheet, id: r.row?.id ?? null, pak: r.pak, file: r.file }));
        continue;
      }
      const levels = placedFiles.get(r.file) ?? new Set();
      // Every status below is one the scan above could judge - `prefabs.read`
      // is false otherwise and this loop does not run.
      const gate = checkStatus(r.row.props?.releaseStatus, `${r.sheet}@props`, 'releaseStatus');
      const at = { where: 'prefab', sheet: r.sheet, id: r.row.id ?? null, pak: r.pak, file: r.file, placed: levels.size > 0, gate };
      if (r.sheet === 'activity' && r.level) {
        push(activities, r.level, {
          id: r.row.id ?? null, file: r.file, name: r.row.texts?.name ?? r.row.id ?? null,
          status: gate,
          heroic: checkStatus(r.row.props?.heroicReleaseStatus, `${r.sheet}@props`, 'heroicReleaseStatus'),
          heroicDeclared: r.row.props != null && 'heroicReleaseStatus' in r.row.props,
        });
      }
      // A merchant's lines are read the way the client reads them (shopLines),
      // so none of what they name is walked as a reference below: a table a
      // line sells from is a sale, not a drop, and a price is not a source.
      const merchant = r.sheet === 'element' && shopRowSet.has(r) ? merchantKey(r) : null;
      if (merchant) {
        const npc = npcOf(r);
        const name = merchantName(r);
        const lines = shopLines(r.row);
        for (const l of lines) shops.push({ ...l, merchant, npc, name, ...at });
        // Every table a line sells from: the one it names and, for a table
        // line, all it nests (a shop list sells its table's own lines only).
        const mark = (t, nested, path = new Set()) => {
          if (!tables.has(t) || path.has(t)) return;
          const by = soldFrom.get(t) ?? soldFrom.set(t, []).get(t);
          if (!by.includes(merchant)) by.push(merchant);
          if (!nested) return;
          path.add(t);
          for (const l of tables.get(t).loot ?? []) if (l.lootTable) mark(l.lootTable, true, path);
          path.delete(t);
        };
        for (const k of new Set(lines.filter((l) => l.via).map((l) => `${l.line}|${l.via}`))) {
          const [line, via] = k.split('|');
          mark(via, line === 'table');
        }
      }
      walkRefs(cdb, r.sheet, r.row, (target, value, path, holder, holderSheet) => {
        if (target === '(dynamic)') { noteDynamic('prefab', r.sheet, value, path, holderSheet, at); return; }
        tally('prefab', r.sheet, target, value, path, holderSheet);
        // What shopLines reads - but not the `item` of a line whose table
        // resolves: the client reads that line's table instead (ops 35-36).
        const tableLine = target === 'item' && /^props\.shop\[\d+\]\.item$/.test(path)
          && holder?.lootTable != null && tables.has(holder.lootTable);
        if (merchant && SHOP_READ.test(path) && !tableLine) return;
        // A column of a merchant's line the shop reader does not read: a
        // mention (SHOP_READ above), whatever the generic rule would make of it.
        if (merchant && SHOP_PATH.test(path)) {
          if (target === 'item' && items.has(value)) push(itemRefs, value, { ...at, path, gives: false });
          else if (target === 'lootTable' && tables.has(value) && !tableMentions.has(value)) {
            tableMentions.set(value, `a merchant's line names it (${r.sheet} ${r.row.id ?? '(unnamed)'} in ${r.file}, ${path}) in a column the shop reader does not read`);
          }
          return;
        }
        if (target === 'lootTable' && tables.has(value)) push(tableRefs, value, { ...at, path });
        else if (target === 'unit' && units.has(value)) {
          for (const l of levels) { let s = unitLevels.get(value); if (!s) unitLevels.set(value, s = new Set()); s.add(l); }
        } else if (target === 'item' && items.has(value)) {
          push(itemRefs, value, { ...at, path, gives: GIVES.test(path) });
        }
      });
    }
  } else if (prefabsAsRead.read) {
    // PARSED, AND A GATE CANNOT BE JUDGED (the scan above): nothing in the
    // level files is a source, an offer or a mention - what the search
    // concludes is what it concludes with them unread - and every shape their
    // rows name is tallied all the same. A shape needs no gate, and a new way
    // of handing items out may arrive behind the very case nobody has read.
    for (const r of prefabsAsRead.rows) {
      noteScript(r.row, 'prefab', r.sheet, false);
      if (!cdb.sheets.has(r.sheet)) {
        walkDynamic(r.row, (v) => { for (const t of ['item', 'lootTable']) tally('prefab', r.sheet, t, v, UNDECLARED); });
        continue;
      }
      walkRefs(cdb, r.sheet, r.row, (target, value, path, holder, holderSheet) => {
        if (target === '(dynamic)') { for (const t of ['item', 'lootTable']) tally('prefab', r.sheet, t, value, path, holderSheet); return; }
        tally('prefab', r.sheet, target, value, path, holderSheet);
      });
    }
  }
  const shopsByItem = new Map();
  for (const s of shops) push(shopsByItem, s.item, s);
  const shopsOf = (itemId) => shopsByItem.get(itemId) ?? [];
  // The currencies an offer can ask for, and which of them the cash shop's
  // code names: a premium one is bought with money, and is marked wherever it
  // is printed so that nothing downstream counts it as something to spend.
  const premiumOf = (id) => code.premium?.has(id) ?? false;
  const priceWords = (price) => price.map((c) => `${c.amount} ${nameOf('item', c.kind)}${premiumOf(c.kind) ? ' (premium: bought with money)' : ''}`).join(' + ');
  // What shuts a gate, by the rule that shuts it - Beta is shut on the live
  // server only, and the branch Steam installs that plays elsewhere is named
  // from the bytecode's own rule.
  const betaBranch = Object.entries(code.serverBranch?.map ?? {}).find(([, s]) => s === 'beta')?.[0] ?? null;
  const gateWords = (g) => (g.name === 'Beta'
    ? `Beta-gated: shut on the live server and open on every other${betaBranch ? ` (Steam's ${betaBranch} plays on "beta")` : ''}`
    : `${g.name}-gated`);
  /** One offer, as a sentence: who, for what, from which line, on what condition. */
  const offerWords = (s) => {
    const who = s.name ?? s.id ?? 'a merchant';
    const rep = s.conds?.reputation;
    return `${who} sells it${s.price?.length ? ` for ${priceWords(s.price)}` : ' (at a price this build does not let the bench read)'}`
      + (s.line === 'table' ? ` (a line selling all of loot table ${s.via})` : s.line === 'list' ? ` (its shop list, from loot table ${s.via})` : '')
      + (rep ? ` at ${nameOf('faction', rep.faction)} reputation ${rep.level}` : '');
  };

  // --- is Heroic open where this boss stands -------------------------------
  // The dungeon's activity row carries `heroicReleaseStatus`, and both gates on
  // a heroic run read it through checkStatus: Progress.canDoHeroicDungeon@9023
  // ops 3-10 and the lobby's own difficulty reason. The link from a boss to its
  // dungeon is the level file itself - the spawner that names the unit sits in
  // the same `.dat` as the activity row.
  function heroicOf(unitId) {
    if (!prefabs.read) return { known: false, open: null, why: noPrefabs, levels: [] };
    const levels = [...(unitLevels.get(unitId) ?? [])]
      .map((l) => ({ level: l, acts: (activities.get(l) ?? []).filter((a) => a.heroicDeclared) }))
      .filter((x) => x.acts.length);
    if (!levels.length) {
      return { known: false, open: null, why: `no level file places ${nameOf('unit', unitId)} beside a dungeon definition`, levels: [] };
    }
    const flat = levels.flatMap((x) => x.acts.map((a) => ({ level: x.level, ...a })));
    const open = flat.some((a) => a.heroic.open && a.status.open);
    return {
      known: true, open,
      levels: flat.map((a) => ({ level: a.level, activity: a.id, name: a.name, status: a.heroic.name })),
      why: open ? null
        : `Heroic is not released for ${flat.map((a) => a.name ?? a.id ?? a.level).join(' / ')} `
          + `(heroicReleaseStatus ${[...new Set(flat.map((a) => a.heroic.name))].join('/')}, which `
          + '$HData.checkStatus@21563 refuses)',
    };
  }

  // --- a table is alive when a live thing names it -------------------------
  // Each referrer is judged on its own terms:
  //   unit.props.heroicLootTable   dropBossLoot@28748 drops it only in heroic
  //                                mode (ops 56-87, and op 163 for a bonus
  //                                drop), so it needs heroicOf(unit)
  //                                (on build 26954612 dropBossLoot@46354
  //                                reads it at op 62 and hands it on only
  //                                in heroic mode, per player at op 87 and
  //                                in the bonus drops at op 163)
  //   unit.props.(boss)lootTable   the kill itself
  //   item.props.gainItem          a container: alive when the container is
  //   a prefab row                 alive when placed and its own releaseStatus
  //                                passes checkStatus
  //   lootTable.loot[].lootTable   alive when the parent is
  const nestedIn = new Map();
  for (const t of tables.values()) {
    for (const l of t.loot ?? []) if (l.lootTable && tables.has(l.lootTable)) push(nestedIn, l.lootTable, t.id);
  }
  const tableState = new Map();   // id -> {live, heroicOnly, floors[], why[]}
  function judgeTable(id, stack = new Set()) {
    if (tableState.has(id)) return tableState.get(id);
    if (stack.has(id)) return { live: false, known: true, heroicOnly: false, floors: [], why: [] };
    stack.add(id);
    const res = { live: false, known: true, heroicOnly: true, floors: [], why: [], via: [] };
    const alive = (floor, heroicOnly, via) => {
      res.live = true;
      res.floors.push(floor);
      if (!heroicOnly) res.heroicOnly = false;
      res.via.push(via);
    };
    const refs = tableRefs.get(id) ?? [];
    for (const ref of refs) {
      if (ref.where === 'prefab') {
        const who = `${ref.sheet} ${ref.id ?? '(unnamed)'} in ${ref.file}`;
        // A prefab no level instantiates is not shown to be unused: the game
        // can load one by path (an activity's base definition is the case on
        // this build - Gameplay/Activities/Base.prefab names two crate tables
        // and no tile places it). So that is "not judged", never "dead".
        if (!ref.placed) {
          res.known = false;
          res.why.push(`${who} names it, and no level places that prefab - whether the game loads it another way is not read`);
        }
        else if (!ref.gate.open) res.why.push(`${who} names it and is ${ref.gate.name}-gated`);
        else alive(null, false, who);
        continue;
      }
      if (ref.sheet === 'unit' && /heroicLootTable$/.test(ref.path)) {
        const h = heroicOf(ref.id);
        if (!h.known) { res.known = false; res.why.push(`${nameOf('unit', ref.id)} drops it on Heroic, and ${h.why}`); }
        else if (!h.open) res.why.push(`${nameOf('unit', ref.id)} drops it on Heroic only, and ${h.why}`);
        // A heroic (or veteran) run is always at the cap:
        // st.Activity.getLevel@10293 returns round(Const.Hero.MaxLevel) for
        // difficulty 1 and 2, and that is the loot level the drop is made at.
        else alive(maxLevel, true, `${nameOf('unit', ref.id)} on Heroic`);
        continue;
      }
      if (ref.sheet === 'item' && /gainItem\.lootTable$/.test(ref.path)) {
        const box = release(ref.id, stack);
        const range = items.get(ref.id)?.props?.gainItem?.levelRange;
        // GainItem.getSourceItemLevel@32110 ops 25-39 clamps the opener's level
        // into the container's own levelRange.
        if (box.state === 'unreleased') res.why.push(`${nameOf('item', ref.id)} holds it, and ${box.why}`);
        else alive(range?.min ?? null, false, nameOf('item', ref.id));
        continue;
      }
      alive(null, false, ref.sheet === 'unit' ? nameOf('unit', ref.id) : `${ref.sheet} ${ref.id ?? ''}`.trim());
    }
    for (const parent of nestedIn.get(id) ?? []) {
      const p = judgeTable(parent, stack);
      if (p.live) alive(p.floors.every((f) => f != null) ? Math.min(...p.floors) : null, p.heroicOnly, `table ${parent}`);
      else if (!p.known) {
        res.known = false;
        res.why.push(`table ${parent} holds it and could not be judged${p.why.length ? ` (${p.why[0]})` : ''}`);
      } else res.why.push(`table ${parent} holds it, and ${p.why[0] ?? 'nothing hands that table out'}`);
    }
    // A table a merchant's line sells from is named - by a sale, which is no
    // drop (shopLines): what the merchant sells is its own source, and the
    // table hands nothing out through it.
    if (!res.live && soldFrom.has(id)) {
      res.why.push(`only a merchant sells from it (${soldFrom.get(id).map((m) => shops.find((s) => s.merchant === m)?.name ?? m).join(', ')}) - a sale, which is no drop`);
    }
    // No prefab read means a chest or a crate that names this table is
    // invisible - so "nothing names it" cannot be said. The same goes for the
    // compiled code: a table a function hands out by literal has no row.
    if (!res.live && (!prefabs.read || !code.read)) {
      res.known = false;
      res.why.push(!prefabs.read ? noPrefabs : `the compiled code was not read (${code.why})`);
    }
    if (!res.live && res.known && code.by.has(id)) {
      res.known = false;
      res.why.push(`compiled code names it (${code.by.get(id).slice(0, 2).join(', ')}), and what that code does with it is not read`);
    }
    if (!res.live && res.known && !refs.length && !(nestedIn.get(id) ?? []).length && !soldFrom.has(id)) {
      if (scriptMentions.has(id)) {
        res.known = false;
        res.why.push('a script mentions it, and what a script does with a loot table is not read');
      } else if (tableMentions.has(id)) {
        res.known = false;
        res.why.push(tableMentions.get(id));
      } else res.why.push('no unit, item, loot table, level file, script or compiled function in this install names it');
    }
    stack.delete(id);
    tableState.set(id, res);
    return res;
  }

  // --- loot lines per item --------------------------------------------------
  const lootLines = new Map();   // item id -> [{table, heroicLine, unread}]
  for (const t of tables.values()) {
    for (const l of t.loot ?? []) {
      if (!l.item) continue;
      const gate = difficultyGate(l.conditions?.difficulty);
      push(lootLines, l.item, { table: t.id, heroicLine: gate.heroic, unread: gate.unread });
    }
  }
  // Which units own a table through a non-heroic column - a Heroic-only LINE in
  // a normal boss table needs that boss's Heroic to be open.
  const ownersOf = (tableId) => (tableRefs.get(tableId) ?? [])
    .filter((r) => r.where === 'cdb' && r.sheet === 'unit').map((r) => r.id);

  const craftOut = cdb.sheets.has('craft')
    ? new Map(cdb.lines('craft').filter((c) => c.item).map((c) => [c.item, c.id ?? c.item])) : new Map();
  const unitFactions = new Set(cdb.lines('unit').map((u) => u.faction).filter(Boolean));

  const releaseCache = new Map();
  /**
   * @returns {state: 'live'|'unreleased'|'unknown', why, sources[], dead[], unjudged[], floor}
   *   live        at least one source in this install is open
   *   unreleased  it has source rows and every one of them is shut - `why`
   *               names each and what shuts it
   *   unknown     no source row at all, or one this reader could not judge -
   *               `why` names each of those and what stopped it
   */
  function release(itemId, stack = new Set()) {
    if (releaseCache.has(itemId)) return releaseCache.get(itemId);
    const it = items.get(itemId);
    const sources = [];
    const dead = [];
    const mentions = [];
    // Every source this reader met and could not judge, each with its reason.
    // One is enough to keep the item from being called unreleased.
    const unjudged = [];
    const live = (kind, how, floor = null) => sources.push({ kind, how, floor, live: true });

    // Without the level files no merchant, chest or dialog reward is visible,
    // so whatever else is found the list of sources is not the whole list.
    if (!prefabs.read) unjudged.push(`${noPrefabs}, and a merchant, a chest or a reward in them may hand it out`);

    if (craftOut.has(itemId)) live('craft', 'a recipe makes it');
    if (it && worldLootBit >= 0 && (((it.flags ?? 0) >> worldLootBit) & 1)) {
      live('world-loot', 'it carries the WorldLoot flag');
      sources[sources.length - 1].ceiling = worldLootCeiling(it);
    }
    // $HItem.getFactionLootTable@21743 ops 30-42 builds a faction's drop table
    // at runtime from every item with `rarity == "Rare"` and that faction.
    if (it?.rarity === 'Rare' && it.faction && unitFactions.has(it.faction)) {
      live('faction-drop', `${nameOf('faction', it.faction)} foes drop their Rare gear`);
    }
    for (const ref of itemRefs.get(itemId) ?? []) {
      if (!ref.gives) { mentions.push(ref); continue; }
      if (ref.where === 'prefab' && !ref.placed) {                               // see judgeTable
        unjudged.push(`${ref.sheet} ${ref.id ?? '(unnamed)'} in ${ref.file} gives it, and no level places that prefab`);
        continue;
      }
      if (ref.where === 'prefab' && !ref.gate.open) {
        dead.push(`${ref.sheet} ${ref.id ?? ''} gives it and is ${ref.gate.name}-gated`);
        continue;
      }
      live('row', ref.sheet === 'unit' ? `${nameOf('unit', ref.id)} carries it`
        : `${ref.sheet} ${ref.id ?? ''} gives it`.replace(/\s+/g, ' '));
    }
    for (const s of shopsOf(itemId)) {
      const who = s.name ?? s.id ?? 'a merchant';
      // A later line the purchase never uses: the merchant's first line for
      // the item is the source (shopLines).
      if (s.shadowed) continue;
      if (!s.placed) unjudged.push(`${who} sells it in ${s.file}, and no level places that prefab`);   // see judgeTable
      else if (!s.gate.open) dead.push(`${who} sells it, and that merchant is ${gateWords(s.gate)}`);
      else {
        // The level the bought piece arrives at is its row's (shopLines), so
        // that is the floor this source states - and its ceiling, since the
        // purchase makes it there and nowhere else. A row with no level is
        // imported with none of its own, and states neither.
        sources.push({
          kind: 'shop', how: offerWords(s), npc: s.npc, merchant: s.merchant, cost: s.price ?? [], conds: s.conds,
          floor: s.arrives, ...(s.arrives != null ? { ceiling: s.arrives } : {}), live: true,
        });
      }
    }
    for (const line of lootLines.get(itemId) ?? []) {
      const t = judgeTable(line.table, stack);
      if (!t.known && !t.live) { unjudged.push(`loot table ${line.table}: ${[...new Set(t.why)].join('; ')}`); continue; }
      if (!t.live) { dead.push(`loot table ${line.table}: ${t.why.join('; ')}`); continue; }
      // The table is handed out; whether THIS line of it is depends on a
      // difficulty the reader has no rule for.
      if (line.unread) { unjudged.push(`its line in loot table ${line.table}: ${line.unread}`); continue; }
      if (line.heroicLine && !t.heroicOnly) {
        // The line itself is Heroic-gated inside a table the boss also drops on
        // Normal, so it needs the Heroic of whoever owns the table.
        const owners = ownersOf(line.table);
        const hs = owners.map((u) => ({ u, h: heroicOf(u) }));
        if (hs.some((x) => x.h.known && x.h.open)) {
          const u = hs.find((x) => x.h.known && x.h.open).u;
          sources.push({ kind: 'loot', how: `${nameOf('unit', u)} drops it on Heroic`, table: line.table, unit: u, heroic: true, floor: maxLevel, live: true });
        } else if (hs.length && hs.every((x) => x.h.known)) {
          dead.push(`${owners.map((u) => nameOf('unit', u)).join(' / ')} drops it on Heroic only (loot table ${line.table}), and ${hs[0].h.why}`);
        } else if (!hs.length) {
          unjudged.push(`its line in loot table ${line.table} is Heroic-only, and no unit row names that table as its own`);
        } else {
          const x = hs.find((y) => !y.h.known);
          unjudged.push(`${nameOf('unit', x.u)} drops it on Heroic only (loot table ${line.table}), and ${x.h.why}`);
        }
        continue;
      }
      const floor = t.floors.every((f) => f != null) ? Math.min(...t.floors) : null;
      sources.push({
        kind: 'loot', table: line.table, heroic: t.heroicOnly, floor, live: true,
        how: `loot table ${line.table} (${t.via.slice(0, 2).join(', ')})`,
      });
    }

    // An item a function names by literal may be handed out by that function
    // (a starter kit, a scripted reward) - not read, so not "unreleased".
    const inCode = code.by.get(itemId) ?? null;
    let res;
    if (sources.length) {
      res = { state: 'live', why: [...new Set(sources.map((s) => s.how))].join('; '), sources, dead };
    } else if (dead.length && !unjudged.length && !mentions.length && code.read && !inCode) {
      res = { state: 'unreleased', why: [...new Set(dead)].join('; '), sources, dead };
    } else {
      const m = mentions[0];
      res = {
        state: 'unknown', sources, dead,
        // With the level files unread every other reason is a consequence
        // of that one, and repeats it.
        why: unjudged.length ? `not judged - ${[...new Set(unjudged)].filter((u, i) => i === 0 || prefabs.read || !u.includes(noPrefabs)).join('; ')}`
          : inCode ? `compiled code names it (${inCode.slice(0, 2).join(', ')}), and what that code does with it is not read`
          : !code.read && dead.length ? `the compiled code was not read (${code.why}), so "nothing hands it out" cannot be said`
          : m ? `${m.sheet} ${m.id ?? ''} names it (${m.path}), which is not a source this reader understands`.replace(/\s+/g, ' ')
            : 'no source row names it - handed out by code, or not at all',
      };
      // NOTHING names it, on a whole search: no source, no shut source, no
      // mention, no function. What a candidate list may withhold a row with
      // no name of its own for (catalog.mjs withheld).
      res.noSource = !sources.length && !dead.length && !unjudged.length && !mentions.length && !inCode
        && code.read && prefabs.read;
    }
    res.unjudged = [...new Set(unjudged)];
    // The lowest level an instance can exist at: defined only when EVERY
    // source states one - and a source this reader could not judge states
    // nothing. An item in a Heroic boss's table and in one only compiled code
    // hands out would otherwise be floored at the cap by the half that was
    // read, and hidden from every character below it. The same goes for an
    // item a function names by literal, and for all of them when the bytecode
    // was not read: a floor is a way of withholding, and nothing is withheld
    // on half a search.
    res.floor = res.state === 'live' && !unjudged.length && code.read && !inCode && sources.every((s) => s.floor != null)
      ? Math.min(...sources.map((s) => s.floor)) : null;
    // The HIGHEST, by the same discipline from the other side: a number only
    // when every source is judged and every one of them bounds it - today
    // that is a row whose one source is a world-loot roll (worldLootCeiling
    // above); Infinity when they are all judged and one makes it at any
    // level; null when the search cannot say, or when a world-loot source's
    // top is unread (worldLootTop) and no other source makes it at any level.
    {
      const tops = sources.map((s) => ('ceiling' in s ? s.ceiling : Infinity));
      res.ceiling = res.state === 'live' && !unjudged.length && code.read && !inCode
        ? (tops.includes(Infinity) ? Infinity : tops.includes(null) ? null : Math.max(...tops)) : null;
    }
    if (!stack.size) releaseCache.set(itemId, res);
    return res;
  }

  const api = {
    // `read` is "can a gate in them be judged"; `parsed` is whether the files
    // themselves were read - they differ when a release status has no name,
    // and `unjudged` is then that status ({sheet, column, value, name}).
    prefabs: { read: prefabs.read, parsed: prefabsAsRead.read, why: prefabs.why, files: prefabs.files, rows: prefabs.rows.length, paks: prefabs.paks, unjudged: prefabs.unjudged ?? null },
    code: { read: code.read, why: code.why, namedBy: (id) => code.by.get(id) ?? [], paks: code.paks },
    release,
    minInstanceLevel: (itemId) => release(itemId).floor,
    maxInstanceLevel: (itemId) => release(itemId).ceiling,
    // The world-loot rule as this install states it, for whoever prints it.
    // (`capUnread`: why the cap is not read, where it is not - the bytecode
    // unread, or what the client holds of the function: gone, a server-only
    // stub, a body without the shape.)
    // (`pick`: on a build with no band, the pick the client carries -
    // `worldLootPick` - by which `worldLootCeiling` reads a row's top.)
    worldLoot: { band: wlBand, cap: wlCap, capAt: code.worldLootCap?.at ?? null,
      capUnread: wlCap != null ? null : !code.read ? { why: 'bytecode', at: null } : code.worldLootCapWhy ?? null,
      pick: wlPick, top: supersedeTop ? (itemId) => supersedeTop(items.get(itemId)) : null },
    heroicOf,
    // The units whose drops this reader gates by a Heroic: a heroicLootTable
    // (judgeTable), or a Heroic-only line in a table a unit names through
    // another column (release(), ownersOf) - for the fingerprint to link each
    // to the dungeons heroicOf places it in (prefabRecord).
    heroicUnits: () => {
      const out = new Set();
      for (const u of units.values()) if (u?.props?.heroicLootTable && typeof u.id === 'string') out.add(u.id);
      for (const t of tables.values()) {
        if (!(t.loot ?? []).some((l) => l.item && difficultyGate(l.conditions?.difficulty).heroic)) continue;
        for (const u of ownersOf(t.id)) if (typeof u === 'string') out.add(u);
      }
      return [...out].sort();
    },
    tableState: (id) => judgeTable(id),
    tableRefs: (id) => tableRefs.get(id) ?? [],
    // What the merchants sell, one offer per item a line hands over (shopLines):
    // {item, merchant, name, npc, file, placed, gate, price [{kind, amount}] |
    // null, defaultPrice, priceWhy, amount, conds, unique, via, line, arrives,
    // shadowed - a later line for an item the merchant already sells}.
    offers: (itemId = null) => (itemId == null ? shops : shopsOf(itemId)),
    shopsFor: (itemId) => shopsOf(itemId),
    offerWords, gateWords,
    premium: (id) => premiumOf(id),
    server,
    // Every shape a row names an item or a loot table at (see REVIEWED).
    shapes: () => [...shapes.values()],
    checkStatus,
  };
  if (cached) graphCache.set(key, api);
  return api;
}

// --- a release status, read where it is stated -------------------------------
// A gate stores an INDEX into its column's case list, and the column borrows
// that list (`structRef: types@props@releaseStatus`), so the names are read
// off the column that carries the value, through what it borrows. One reader
// for every gate the bench judges: buildSources' (a merchant's, an
// activity's) and talents.mjs's (a talent's props.talent.feature).
/** `{names}`, or `{names: null, why}` where the column names none. */
export function releaseStatusNames(cdb, sheetName, colName) {
  const col = cdb.sheets.get(sheetName)?.columns.find((c) => c.name === colName);
  const def = col ? columnDef(cdb, sheetName, col)?.def : null;
  const m = /^5:(.*)$/.exec(def?.typeStr ?? '');
  return m ? { names: m[1].split(',') } : {
    names: null,
    why: !col ? `\`${sheetName}\` declares no column \`${colName}\` in this data.cdb`
      : !def ? `its column borrows \`${col.structRef}\`, which this data.cdb does not define`
        : `its column is not an enum in this data.cdb (typeStr ${def.typeStr ?? 'none'})`,
  };
}

/**
 * A value of that column, judged by its name (STATUS_OPEN): `{open, name,
 * names, why}`. No value is open. `open` is null - not judged - for a name
 * checkStatus was not read for, and for an index the column does not name
 * (`name` null; `why` says why when the column names nothing at all).
 */
export function judgeReleaseStatus(cdb, sheetName, colName, v) {
  if (v == null) return { open: true, name: null, names: null, why: null };
  const { names, why = null } = releaseStatusNames(cdb, sheetName, colName);
  const name = names?.[v] ?? null;
  return { open: name == null ? null : releaseStatusOpens(name), name, names, why };
}

// --- what the fingerprint keeps of the level files ---------------------------
// The level files are data as much as data.cdb is, and a patch can move them
// alone: build 25959898 put the Heroic of Cheese Station and of Crimson
// Barracks to Release in them, the search offered what those bosses drop on
// Heroic, and neither `bench update` nor `--against` said a word - the
// fingerprint recorded nothing of the level files, nor of the enum their gates
// are stated in. So this is the part of them the reader above depends on, as
// it reads it, for drift.mjs to record and diff:
//
//   statusEnum  the cases of every release-status column a gate is judged
//               on, resolved through the column it borrows (each is
//               `types@props@releaseStatus` on build 25959898): the rows store
//               an index, and the reader decodes it by name
//   gates       every releaseStatus / heroicReleaseStatus a row in the level
//               files states, by case NAME - "(none)" for an empty one (open),
//               "#<n>" for an index the enum does not name - keyed
//               "<sheet>:<id> <column>"
//   shops       every merchant's shop list, "<lines>:<hash of the lines>"
//   levels      one hash per level (and one for the templates no level is):
//               the loot tables, items and units its rows name, every
//               template holding a row that it places, through any chain of
//               templates, the loot tables a script in it mentions, and its
//               activity rows - what else the search follows there
//   names       a row's own name for the report ("Cheese Station"); never
//               compared
//   heroic      every unit whose drops the reader gates by a Heroic, with the
//               activity rows declaring one where it stands (heroicOf) -
//               what the report judges a moved Heroic gate by, on each side;
//               never compared on its own
//
// A row is keyed by sheet and id; an id two such rows share takes the file
// it sits in as well. Null when the data names no install to read (a
// synthetic data set); {read: false, why} when the level files cannot be read.
//
// HOW THE RECORD IS WRITTEN, and the number of that recipe (`recipe`, in a
// record from 2 on). The level files' hash (drift.mjs levelsShaOf) is taken
// over this record, not over the archives, so a change to what this function
// writes reads, on an install that did not move, as a patch to the level
// files - unless the record says which recipe wrote it: a record of another
// recipe is not diffed, and a same-build --accept writes it again. So any
// change to what goes into statusEnum, gates, shops or levels bumps this, and
// the suite holds the number to the text of the code that writes them: this
// function, levelsReached, the readers it goes through (readPrefabRows,
// readCodeLiterals, columnDef, walkRefs) and the two constants below it - and
// of the code that hashes the record (drift.mjs levelsShaOf, recipeOf): a
// change to what levelsSha is taken over moves it on an install that did not
// move as surely, and bumps this too.
//   1  October 2026: no field
//   2  a template that holds a row is recorded in every level it reaches
//      through any chain of templates; 1 recorded the one hop up, and a hop
//      through a template holding no row in the templates' bucket
//   3  a level file in JSON text is read into the same tree as HBSON, and an
//      item a custom-type or a dynamic column names is walked: recipe 2's
//      code wrote another record of the same build - its levels on builds
//      25632706 and 26297974, and on 26954612, which ships its level files
//      as text, a record of none of them that called itself read
export const PREFAB_RECIPE = 3;
const STATUS_COLS = ['releaseStatus', 'heroicReleaseStatus'];
const short = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

export function prefabRecord(cdb) {
  const game = cdb?.meta?.game ?? null;
  if (!game || typeof cdb.sheets?.get !== 'function') return null;
  // A copy read from a bare data.cdb (`bench update --against <file>`) names
  // that file: the level files are archives of an install folder, and none
  // sit beside it. Said so, not as the error of listing a file.
  if (existsSync(game) && statSync(game).isFile()) {
    return { read: false, why: `a bare ${game.split(/[\\/]/).pop()} carries no level files - they are archives of an install folder` };
  }
  let tables, items, units;
  try {
    tables = cdb.sheets.has('lootTable') ? cdb.byId('lootTable') : new Map();
    items = cdb.byId('item');
    units = cdb.sheets.has('unit') ? cdb.byId('unit') : new Map();
  } catch { return null; }
  // The same two reads buildSources makes, cached the same way.
  const code = readCodeLiterals(game, { lootTable: new Set(tables.keys()), item: new Set(items.keys()) });
  const p = readPrefabRows(game, { named: code.paks });
  if (!p.read) return { read: false, why: p.why };
  const rows = p.rows.filter((r) => cdb.sheets.has(r.sheet));

  const statusEnum = {};
  for (const sheet of [...new Set(rows.map((r) => r.sheet))].sort()) {
    for (const colName of STATUS_COLS) {
      const col = cdb.sheets.get(`${sheet}@props`)?.columns.find((c) => c.name === colName);
      if (!col) continue;
      const def = columnDef(cdb, `${sheet}@props`, col)?.def;
      statusEnum[`${sheet}@props.${colName}`] = def ? String(def.typeStr ?? '') : `borrows ${col.structRef}, which this data.cdb does not define`;
    }
  }
  const casesOf = (sheet, colName) => /^5:(.*)$/.exec(statusEnum[`${sheet}@props.${colName}`] ?? '')?.[1].split(',') ?? null;

  // Keys: sheet and id, and the file where two rows of the record share both.
  const kept = rows.filter((r) => Array.isArray(r.row.props?.shop) || STATUS_COLS.some((c) => r.row.props && c in r.row.props));
  const base = (r) => `${r.sheet}:${r.row.id ?? '(unnamed)'}`;
  const seen = new Map();
  for (const r of kept) seen.set(base(r), (seen.get(base(r)) ?? 0) + 1);
  const keyOf = new Map(kept.map((r) => [r, seen.get(base(r)) > 1 ? `${base(r)} @ ${r.file}` : base(r)]));

  const gates = {}, shops = {}, names = {};
  for (const r of kept) {
    const k = keyOf.get(r);
    for (const colName of STATUS_COLS) {
      if (!(colName in r.row.props)) continue;
      const v = r.row.props[colName];
      gates[`${k} ${colName}`] = v == null ? '(none)' : (casesOf(r.sheet, colName)?.[v] ?? `#${v}`);
    }
    const shop = r.row.props.shop;
    if (Array.isArray(shop)) shops[k] = `${shop.length}:${short(JSON.stringify(shop))}`;
    const npc = r.row.props.npc?.unit;
    const name = r.row.texts?.name ?? (npc ? units.get(npc)?.texts?.name : null);
    if (typeof name === 'string' && name) names[k] = name;
  }

  // Per level: everything else the search follows, as one sorted set.
  const bucket = new Map();
  const into = (level, s) => { const key = level ?? '(templates)'; let b = bucket.get(key); if (!b) bucket.set(key, b = new Set()); b.add(s); };
  const holders = new Set(rows.map((r) => r.file));
  for (const r of rows) {
    const who = base(r);
    walkRefs(cdb, r.sheet, r.row, (target, value, path) => {
      if (/(^|\.)shop\[/.test(path)) return;   // a shop line is in `shops`
      if (target === 'lootTable' || target === 'item' || target === 'unit') into(r.level, `${who} ${path}=${value}`);
    });
    if (r.sheet === 'activity') into(r.level, `activity ${who}`);
    const mention = (v) => {
      if (typeof v === 'string') {
        if (v.length < 12 || !v.includes('(')) return;
        for (const m of v.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) if (tables.has(m[0])) into(r.level, `${who} mentions ${m[0]}`);
      } else if (Array.isArray(v)) { for (const x of v) mention(x); }
      else if (v && typeof v === 'object') { for (const x of Object.values(v)) mention(x); }
    };
    mention(r.row);
  }
  // Every template that holds a row, in every level it reaches - through any
  // chain of templates, as the reader follows it (levelsReached): a template
  // nested in one that holds no row, and that wrapper dropped from a level,
  // takes the rows out of the world with the level's hash unmoved otherwise.
  // One that reaches none is said once, with the templates.
  const reach = levelsReached(p.placedBy);
  for (const t of holders) {
    if (/^(.*?\.dat)\//.test(t)) continue;   // a level's own file: its rows are that level's
    const ls = reach(t);
    if (!ls.size) into(null, `unplaced ${t}`);
    for (const l of ls) into(l, `places ${t}`);
  }
  const levels = {};
  for (const key of [...bucket.keys()].sort()) {
    const list = [...bucket.get(key)].sort();
    levels[key] = `${list.length}:${short(list.join('\n'))}`;
  }
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  // Who stands where a Heroic is declared, as the reader links them
  // (heroicOf): every unit whose drops it gates by a Heroic, with the activity
  // rows declaring one in the levels it stands in - [] where it stands in
  // none, and the reader leaves those drops not judged. For the work list,
  // which judges a gate that moved by each side's own links (drift.mjs
  // workList): a dungeon renamed is not a Heroic declared, and a row that
  // stopped declaring one still names the bosses it held. Not in levelsSha:
  // what it is read from - the units each level names, the templates it
  // places, the activity rows and their gates - is. Null where the reader
  // judges nothing in the level files.
  let heroic = null;
  try {
    const src = buildSources(cdb);
    if (src.prefabs.read) heroic = heroicLinks(src);
  } catch { heroic = null; }
  return { read: true, ...(PREFAB_RECIPE >= 2 ? { recipe: PREFAB_RECIPE } : {}), statusEnum, gates: sorted(gates), shops: sorted(shops), levels, names: sorted(names), heroic };
}

// ...the links themselves, off a reader (buildSources): unit id -> the
// activity rows, keyed as the record keys a gate's row ("activity:<id>").
export function heroicLinks(src) {
  const out = {};
  for (const u of src.heroicUnits()) {
    out[u] = [...new Set((src.heroicOf(u).levels ?? []).map((l) => `activity:${l.activity ?? '(unnamed)'}`))].sort();
  }
  return out;
}

// --- every way to obtain an item, side by side --------------------------------
// A SHAPE is where a row names an item or a loot table: the store (data.cdb,
// the level files, a script, the compiled code), the sheet and the path, with
// its indices stripped - `prefab element.props.shop[].lootTable -> lootTable`.
// What the reader does with a shape follows from rules (`readAs`), and a rule
// that fits a shape is not proof the game uses it that way: the build of
// 2026-11-20 added that very shape - a merchant's line selling every item of a
// loot table - and the generic rule filed the 24 items behind it as a drop,
// merchant and price gone. So the shapes somebody has read the game's code for
// are listed here, and any other is reported as a way of obtaining items
// nobody has checked, the day it appears - a new sheet, a new column, a new
// structure in the level files - and on every `bench update` after, until it
// is listed (drift.mjs diffAcquisition). A shape is added here once the code
// that uses it is read, with what was read.
const REVIEWED = new Set([
  // A merchant's lines: shopLines, read off ent.Element.getShopItems@7660 -
  // the shop list too, which no row of build 26790459 uses.
  'prefab element.props.shop[].item -> item',
  'prefab element.props.shop[].lootTable -> lootTable',
  'prefab element.props.shopList[].lootTable -> lootTable',
  // Prices: what an offer, a dialog's choice, an interaction or a completable
  // asks for - never a source.
  'prefab element.props.shop[].cost[].kind -> item',
  'prefab element.dialog[].choices[].props.cost[].kind -> item',
  'prefab element.props.interactible.cost[].item -> item',
  'cdb item.props.completable.require[].kind -> item',
  // The loot graph, and what names a table as something that drops (each
  // judged by its referrer: a unit's kill, a container, a chest, a reward).
  'cdb lootTable.loot[].item -> item',
  'cdb lootTable.loot[].lootTable -> lootTable',
  'cdb unit.props.lootTable -> lootTable',
  'cdb unit.props.bossLootTable -> lootTable',
  'cdb unit.props.heroicLootTable -> lootTable',
  'cdb unitType.lootTable -> lootTable',
  'cdb item.props.gainItem.lootTable -> lootTable',
  'cdb craft.loot -> lootTable',
  'cdb gatherable.hitLoot -> lootTable',
  'cdb gatherable.props.affixes[].gains.lootTable -> lootTable',
  'cdb types.props.gains.lootTable -> lootTable',
  'cdb types.props.gains.lootTables[].ref -> lootTable',
  'prefab element.props.lootTable -> lootTable',
  'prefab element.dialog[].choices[].props.gains.lootTable -> lootTable',
  'prefab activity.props.lootTable -> lootTable',
  'prefab activity.props.dungeon.heroicLootTable -> lootTable',
  'prefab activity.props.gains.lootTables[].ref -> lootTable',
  // What hands an item over outright, and what a recipe makes.
  'prefab element.props.lootItems[].item -> item',
  'prefab element.dialog[].choices[].props.gains.items[].item -> item',
  'prefab element.dialog[].choices[].props.receiveItems[].kind -> item',
  'cdb ach.reward.items[].item -> item',
  'cdb item.props.completable.reward[].kind -> item',
  'cdb types.props.gains.items[].item -> item',
  'cdb types.props.itemList[].item -> item',
  'cdb unit.parts.gear[].ref -> item',
  'cdb unit.parts.offhand -> item',
  'cdb unit.parts.weapons[].ref -> item',
  'cdb craft.item -> item',
  // Wired to an item without handing it over: a recipe's input and the item
  // that unlocks it, a text template, a costume, a dialog's condition.
  'cdb craft.input[].item -> item',
  'cdb craft.unlockSource -> item',
  'cdb item.texts.inherit -> item',
  'cdb skill.props.status.skinOverride.gear[].item -> item',
  // A weapon a status lends for as long as it stands, read on build 27478629:
  // st.skill.Status.applyWeaponOverride@12320 equips a made copy on
  // Slot_WeaponTemporary and refreshes the hero's skills, and Status.doStop
  // takes it off again. The Snowball event's Activity_Snowball_Status alone
  // names one, the event's own Snowball.
  'cdb skill.props.status.weaponOverride -> item',
  'prefab element.dialog[].choices[].visibleConds.carryItems[].kind -> item',
  ...['back', 'bodyArmor', 'boots', 'gloves', 'helmet', 'offhandWeapon', 'pants', 'shoulders', 'weapon', 'weapon2']
    .map((slot) => `prefab element.props.npc.npcGear.${slot} -> item`),
  // An objective's target, ObjectiveTarget.Item (a custom-type column): what
  // an achievement counts, or what a dialog's goal takes from the player -
  // never handed out. Read on build 26790459: st.player.Progress.
  // getObjectiveProgress@9407 counts it (the collection's copy, ops 410-420;
  // what the loadout holds, ops 621-635; a currency earned or spent, ops
  // 491-511); ent.Element.implAuthDialogChoice@7640 takes a goal's "ItemGive"
  // objectives as the choice's price (its closure fn@35685 on build 26790459,
  // ops 36-59, and ops 143-163 - 144-164 on build 26297974 - the transaction's
  // exports);
  // $HText.objectiveTargetId@23256 names one in a text as "[<id>]" (ops
  // 37-46); $DataCache.getDynamicObjectiveTargets@21279 logs a Dynamic one as
  // a target it does not handle (ops 37-56). The runtime target of src/st/Objective.hx has no Item
  // case at all (st.Objective.getTargetName@23299).
  'cdb ach.objectives[].targets[].ref.Item.i -> item',
  'prefab element.dialog[].choices[].props.goal.objectives[].target.Item.i -> item',
]);

// A shape whose path ends so is a dynamic column's (walkDynamic).
const DYNAMIC_PATH = / \(dynamic\)$/;

/**
 * Whether somebody has read the game's code for a shape: it is listed
 * (`listed`, REVIEWED unless given), or its store's own rule covers it - the
 * compiled code's one shape, a script's mention - which never covers a
 * dynamic column's (nothing types what it holds) nor a level-file row's of a
 * type data.cdb does not declare. Listing a shape is what closes its work
 * item (drift.mjs diffAcquisition routes one nobody has reviewed on every
 * update until then), so it clears those too.
 */
export function shapeReviewed({ key, store, path }, listed = REVIEWED) {
  return listed.has(key) || (!DYNAMIC_PATH.test(path) && (store === 'code' || path === '(script)'));
}

/** The key of a shape: store, sheet and the path with its indices stripped. */
export function shapeKey(store, sheet, path, target) {
  const p = String(path).replace(/\[\d+\]/g, '[]');
  return `${store} ${p.startsWith('(') ? `${sheet} ${p}` : `${sheet}.${p}`} -> ${target}`;
}

/**
 * What buildSources makes of a shape, by its own rules: an `offer` (a
 * merchant's line), a `price`, a `loot` referrer (the table drops when the
 * referrer is alive), the `loot-graph` itself, `gives` (hands the item over),
 * `craft` (a recipe's output), a `mention` (wired to it, handing nothing
 * over), or a table a `script` or the compiled `code` names (never proof, and
 * enough to stop a table being called dead), or a `dynamic` column's value
 * that equals an id (typed by nothing: a mention, and never reviewed), or a
 * string equal to an id in a level-file row of a type data.cdb does not
 * declare - `undeclared` (no schema at all: a mention, reviewed once listed).
 */
export function readAs({ store, sheet, path, target }) {
  if (store === 'code') return 'code';
  if (path === '(script)') return 'script';
  if (path === '(undeclared)') return 'undeclared';
  if (DYNAMIC_PATH.test(path)) return 'dynamic';
  // A merchant's line: an offer or a price where shopLines reads the column,
  // a mention anywhere else on the line (buildSources' SHOP_READ).
  if (store === 'prefab' && sheet === 'element' && /^props\.(?:shop|shopList)\[\]\./.test(path)) {
    return path === 'props.shop[].cost[].kind' ? 'price'
      : /^props\.(?:shop\[\]\.(?:item|lootTable)|shopList\[\]\.lootTable)$/.test(path) ? 'offer' : 'mention';
  }
  if (store === 'cdb' && sheet === 'lootTable') return 'loot-graph';
  if (target === 'lootTable') return 'loot';
  if (store === 'cdb' && sheet === 'craft') return path === 'item' ? 'craft' : 'mention';
  return GIVES.test(path.replace(/\[\]/g, '[0]')) ? 'gives' : 'mention';
}

// The columns of a merchant's line the shop reader reads (shopLines), by the
// nested sheet they sit in. Any other column there is one the client's shop
// code does not read on the build it was ported from - `level`, on build
// 26790459, whose getShopItems takes the item row's level instead - and a NEW
// one is a price, a limit or a condition a purchase may now be held to.
const OFFER_COLUMNS_READ = {
  // The merchant ROW's own shop columns, read on build 26790459: its lines and
  // its shop list (ent.Element.getShopItems@7660), its price multiplier
  // (ent.Element.getSellPriceMultiplier@7662), and whether the merchant window
  // hides what the hero has no aptitude for (ui.win.ShopComp.init@33232 ops
  // 36-72, through $HItem.hasUnitAptitude@21152 - the list shown, not what a
  // purchase is held to). A new one beside them - a currency, a stock limit,
  // a discount - may hold every line of the merchant to something. Only the
  // row's columns named for its shop are kept (ROW_SHOP_COLUMN): the row holds
  // an NPC, dialogs, loot and much else besides, which are not offers.
  'element@props': ['shop', 'shopList', 'shopPriceMultiplier', 'shopHideUnusable'],
  'element@props@shop': ['item', 'lootTable', 'amount', 'cost', 'conds'],
  'element@props@shop@cost': ['kind', 'amount'],
  'element@props@shop@conds': ['reputation'],
  'element@props@shop@conds@reputation': ['faction', 'level'],
  'element@props@shopList': ['lootTable'],
};
const ROW_SHEET = 'element@props';
const ROW_SHOP_COLUMN = /^shop/;

// Rows whose id reads like a developer's scratch entry. They ship in data.cdb
// like everything else and, unflagged, become candidates the optimiser offers.
// A numbered one counts too: build 27478629 added S_Test2 beside S_Test, a
// second nameless sword with no aptitudes (no other id of the install reads so).
export const DEV_ROW = /^test$|(^|_)test(r|_delete)?$|_Test\d*$|^TODO_|^infusion_test/i;

/** A row the candidate lists hold back for its id (DEV_ROW) - a TODO_ row is a live one waiting for its final id. */
export const isDevRow = (id) => !/^TODO_/.test(String(id)) && DEV_ROW.test(String(id));

/**
 * Every way this install hands an item out, laid side by side - for whoever
 * plans to obtain one (a session that buys gear), for `bench shops`, and, in
 * the compact form of acquisitionPrint, for the drift fingerprint.
 *
 * @param branch     the branch the offers are judged for: a server branch
 *                   ("live", "beta") or a Steam branch ("public-test-branch"),
 *                   placed on a server by the bytecode's own rule. Unstated,
 *                   the live server - whatever branch the install came from.
 * @param levelFiles level files to read in place of the install's
 *                   (buildSources)
 * @param code       a bytecode read in place of the install's (buildSources)
 * @returns {read, branch, shapes[], offerColumns, merchants[], offers[],
 *           currencies[], items}
 *   read        {levels, levelsWhy, parsed, gate, levelsUnread, code, codeWhy,
 *               premium {named[], by[], why}} - the level files have three states:
 *               not parsed (`parsed` false), parsed with a release status in
 *               them no rule judges (`levels` false, `gate` that status
 *               {sheet, column, value, name}: their shapes are in `shapes`,
 *               and no merchant, offer or row obtained through them is), and
 *               read (`levels` true); `levelsUnread` is the reason when the
 *               install's archives are there and its level files could not
 *               be parsed (null otherwise); `premium` is the read that marks a
 *               currency premium, and why it named nothing when it did not
 *   shapes      {key, store, sheet, path, target, readAs, reviewed, refs, ids}
 *   merchants   {key, id, name, npc, file, placed, gate, offers, open}
 *   offers      {item, itemName, merchant, merchantName, price[{currency,
 *               name, amount, premium}] | null, defaultPrice, amount, line,
 *               via, conditions {reputation, other, unique, release},
 *               arrives, placed, shadowed, open, spendable, why}
 *   currencies  {id, name, premium, premiumBy[], offers, earned, spendable}
 *   items       per stat-bearing row: {state, floor, ceiling, kinds[], augment?}
 *
 * WHAT A PLANNER MAY SPEND. `open` is the merchant's: placed, its gate open
 * on the server judged, and the line the one a purchase uses. `earned` is
 * the data's: the currency's item row states a wallet (`props.currency`, the
 * cap a hero holds - Gold, DemonicSoul, Nightblood, BadgeOfGlory on build
 * 26790459, and not ShopCurrency, CraftPoint or Experience). A currency is
 * `spendable` when it is earned, not premium, AND the premium read named
 * something - a read that named nothing cannot tell a premium currency from
 * the rest, so then none is spendable. An offer is `spendable` when it is
 * open and every currency of its price is. A session planner budgets from
 * `spendable` and from nothing else: never the premium currency, never one
 * a premium read could not rule out, never a price this build does not let
 * the bench read.
 */
export function acquisitionRecord(cdb, { branch = null, levelFiles = null, code: codeAsGiven = null } = {}) {
  const items = cdb.byId('item');
  const tables = cdb.sheets.has('lootTable') ? cdb.byId('lootTable') : new Map();
  const code = codeAsGiven ?? readCodeLiterals(cdb.meta?.game ?? null, { lootTable: new Set(tables.keys()), item: new Set(items.keys()) });
  const placed = serverBranchOf(code.serverBranch ?? null, branch);
  const server = placed ?? 'live';
  const src = buildSources(cdb, { server, levelFiles, code: codeAsGiven });
  // THE PREMIUM READ (readCodeLiterals): a currency is premium when a function
  // of the cash shop (st/Shop.hx - st.Shop, st.$Shop, st.$ShopBundle) loads its
  // id by literal, ShopCurrency ("Spark Coin") on build 26790459, through
  // st.Shop.getCurrencyName@10604 and st.$ShopBundle.createFromOffer@10681.
  // A patch can lose that read - the cash shop renamed or restructured (st.Shop
  // went from 45 methods on build 25632706 to 58 on 26790459) - and then it
  // names nothing: said, and no currency is spendable until it names one.
  const premiumNamed = [...(code.premium?.keys() ?? [])].sort();
  const premiumRead = {
    named: premiumNamed,
    by: [...new Set([...(code.premium?.values() ?? [])].flat())].sort(),
    why: premiumNamed.length ? null
      : !code.read ? `the bytecode was not read (${code.why}), so no currency can be marked premium - read st.Shop before any purchase is planned`
        : 'no function of the cash shop (st.Shop, st.$Shop, st.$ShopBundle, by name) loads an item id on this build: its classes may have been renamed or restructured, so no currency can be marked premium - read st.Shop before any purchase is planned',
  };
  const spendableCurrency = (id) => id != null && !!items.get(id)?.props?.currency && !src.premium(id) && premiumNamed.length > 0;
  const nameOf = (sheet, id) => {
    const r = cdb.sheets.has(sheet) ? cdb.byId(sheet).get(id) : null;
    return r?.texts?.name ?? r?.name ?? id;
  };
  const shapes = src.shapes().map((s) => ({
    key: s.key, store: s.store, sheet: s.sheet, path: s.path, target: s.target,
    readAs: readAs(s), reviewed: shapeReviewed(s),
    refs: s.refs, ids: s.ids.size, holderSheet: s.holderSheet,
  })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // The schema of every sheet an offer's columns sit in, nested ones too, and
  // which of their columns the shop reader leaves unread - and the merchant
  // row's own shop columns (only those: see OFFER_COLUMNS_READ).
  const offerSheets = new Set(Object.keys(OFFER_COLUMNS_READ));
  for (const s of shapes) if (s.readAs === 'offer' || (s.readAs === 'price' && s.store === 'prefab' && s.sheet === 'element')) if (s.holderSheet) offerSheets.add(s.holderSheet);
  offerSheets.delete(ROW_SHEET);
  const offerColumns = {};
  for (const [name, sheet] of cdb.sheets) {
    const row = name === ROW_SHEET;
    if (!row && ![...offerSheets].some((o) => name === o || name.startsWith(`${o}@`))) continue;
    const read = new Set(OFFER_COLUMNS_READ[name] ?? []);
    const columns = (sheet.columns ?? []).filter((c) => !row || ROW_SHOP_COLUMN.test(c.name));
    offerColumns[name] = {
      cols: columns.map((c) => `${c.name}:${c.typeStr ?? ''}${c.structRef ? `<${c.structRef}` : ''}`).join(' '),
      unread: columns.map((c) => c.name).filter((c) => !read.has(c)),
    };
  }
  const offers = src.offers().map((s) => ({
    item: s.item, itemName: nameOf('item', s.item),
    merchant: s.merchant, merchantName: s.name ?? s.id ?? null, npc: s.npc, file: s.file,
    price: s.price ? s.price.map((c) => ({ currency: c.kind, name: c.kind == null ? null : nameOf('item', c.kind), amount: c.amount, premium: src.premium(c.kind) })) : null,
    priceWhy: s.priceWhy, defaultPrice: s.defaultPrice, amount: s.amount, line: s.line, via: s.via,
    conditions: {
      reputation: s.conds?.reputation ? { faction: s.conds.reputation.faction, name: nameOf('faction', s.conds.reputation.faction), level: s.conds.reputation.level ?? null } : null,
      // Any other condition a line states is kept as written - the reader has
      // no rule for it (implInlineBuyItem reads `reputation` alone).
      other: s.conds ? Object.keys(s.conds).filter((k) => k !== 'reputation' && s.conds[k] != null) : [],
      unique: s.unique,
      release: { status: s.gate?.name ?? null, open: s.gate?.open ?? null },
    },
    arrives: { level: s.arrives, inferred: true },
    // A later line for an item the merchant already sells is never bought on
    // its own terms (shopLines): shown, and not open.
    placed: s.placed, shadowed: !!s.shadowed, open: !!(s.placed && s.gate?.open && !s.shadowed),
    // Open, and paid only in currencies a planner may spend (see above).
    spendable: !!(s.placed && s.gate?.open && !s.shadowed) && !!s.price?.length && s.price.every((c) => spendableCurrency(c.kind)),
    why: s.shadowed ? `${s.name ?? s.id} sells it on an earlier line, and the purchase uses its first line (ent.Element.getBuyTransaction@7643 ops 16-39)`
      : s.placed && s.gate?.open ? src.offerWords(s) : !s.placed ? `${s.name ?? s.id} sells it in ${s.file}, and no level places that prefab` : `${s.name ?? s.id} sells it, and that merchant is ${src.gateWords(s.gate)}`,
  }));
  const merchants = new Map();
  for (const s of src.offers()) {
    const m = merchants.get(s.merchant) ?? merchants.set(s.merchant, {
      key: s.merchant, id: s.id, name: s.name ?? null, npc: s.npc, file: s.file, placed: s.placed,
      gate: { status: s.gate?.name ?? null, open: s.gate?.open ?? null }, offers: 0, open: 0,
    }).get(s.merchant);
    m.offers++;
    if (s.placed && s.gate?.open && !s.shadowed) m.open++;
  }
  // The currencies offers ask for, and every one the cash shop's code names -
  // listed even when no offer asks for it, so that the record always says
  // which one is premium.
  const currencies = new Map();
  const currency = (id) => currencies.get(id) ?? currencies.set(id, {
    id, name: nameOf('item', id), premium: src.premium(id), premiumBy: code.premium?.get(id) ?? [],
    offers: 0, earned: !!items.get(id)?.props?.currency, spendable: spendableCurrency(id),
  }).get(id);
  for (const o of offers) for (const c of o.price ?? []) if (c.currency != null) currency(c.currency).offers++;
  for (const id of code.premium?.keys() ?? []) currency(id);
  // The stat-bearing rows (they carry aptitudes, or are augments: a type
  // under an Augment* type with targets, as the catalog reads it), and how
  // each is obtained - what the drift record diffs, whatever input moved it.
  const types = cdb.sheets.has('itemType') ? cdb.byId('itemType') : new Map();
  const augmentType = (typeId) => {
    for (let t = types.get(typeId), n = 0; t && n < 64; t = types.get(t.inherit), n++) {
      if (String(t.id).startsWith('Augment') && (t.props?.augmentTargets ?? []).length) return true;
    }
    return false;
  };
  const itemStates = {};
  for (const it of cdb.lines('item')) {
    if (typeof it.id !== 'string' || !it.id) continue;
    if (!(it.aptitudes ?? []).length && !augmentType(it.type)) continue;
    const r = src.release(it.id);
    itemStates[it.id] = {
      state: r.state, floor: r.floor ?? null, ceiling: r.ceiling === Infinity ? 'any' : (r.ceiling ?? null),
      kinds: [...new Set(r.sources.map((x) => x.kind))].sort(),
      // Socketed, not worn: a log names it in snap_socket, with no level or
      // rarity, and never in snap_gear.
      ...(augmentType(it.type) ? { augment: true } : {}),
    };
  }
  return {
    // The reader's version (acquisitionPrint): a record saved as JSON says
    // which reader wrote it.
    v: ACQUISITION_VERSION,
    read: {
      levels: src.prefabs.read, levelsWhy: src.prefabs.read ? null : src.prefabs.why, code: src.code.read, codeWhy: src.code.read ? null : src.code.why,
      parsed: !!src.prefabs.parsed, gate: src.prefabs.read ? null : src.prefabs.unjudged ?? null,
      // The install's archives are there and its level files could not be
      // parsed (a container this reader does not parse, a partial install, an
      // archive that will not open): the reader's failure on this install,
      // not data with no install to read. The print keeps it, and a print is
      // committed by --accept: the install's folder is not named in it.
      levelsUnread: !src.prefabs.parsed && (src.prefabs.paks ?? []).length
        ? (cdb.meta?.game ? String(src.prefabs.why).split(cdb.meta.game).join('the install folder') : src.prefabs.why) : null,
      premium: premiumRead,
    },
    branch: {
      asked: branch, server, rule: code.serverBranch ?? null,
      why: placed == null ? `"${branch}" could not be placed on a server - the bytecode's branch rule is unread (${code.read ? `no $Main.getServerBranch this reader can follow` : code.why}) - so the live server is judged`
        // A name the rule does not name - a server's, or a Steam branch it
        // compares against - is a Steam branch it does not know: it plays on
        // the rule's default. Said, so that a mistyped "Beta" is not judged
        // for "live" without a word.
        : branch != null && branch !== 'live' && code.serverBranch && !(branch in code.serverBranch.map)
          && ![code.serverBranch.otherwise, ...Object.values(code.serverBranch.map)].includes(branch)
          ? `"${branch}" is neither a server nor a Steam branch the game's own rule names (${[...new Set([code.serverBranch.otherwise, ...Object.values(code.serverBranch.map)])].join(', ')}; `
            + `${Object.keys(code.serverBranch.map).join(', ')}) - read as a Steam branch: it plays on "${server}"`
          : null,
    },
    shapes, offerColumns,
    merchants: [...merchants.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    offers,
    currencies: [...currencies.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    items: itemStates,
  };
}

// The record as the drift fingerprint keeps it: small, and with no price in
// it - each shape by what it is read as, each offer by a hash, each
// stat-bearing row by its state, levels and source kinds. `v` is the
// version of this reader: a record another version wrote is not diffed
// (what moved would be the reader, not the game). 2: custom-type and
// dynamic columns are walked too (a v1 record would read their shapes as
// new), an offer's hash holds ids and numbers only, each offer is marked
// (below) with the currencies it asks for, and the premium read is kept. 3:
// the merchant row's own shop columns are in `offerColumns` (a v2 record
// would read them as a new sheet), and a level-file row of a type data.cdb
// does not declare is tallied as a shape of its own. A
// record (acquisitionRecord, `bench shops --json`) carries the version of the
// reader that wrote it; one with none was written by the first. The level
// files' third read state (`parsed`, `gate`: parsed, with a release status no
// rule judges) moved no version: a print carries it only in that state, so
// every other print is what it was, and one without it parsed them exactly
// when it read them (drift.mjs diffAcquisition); so did the level files there
// and not parsed (`levelsUnread`, carried in that state only), and level
// files in JSON text, which print as the same files in HBSON do. bench update
// reads this version to tell a stored record it cannot diff.
export const ACQUISITION_VERSION = 3;
export function acquisitionPrint(rec) {
  if (!rec) return null;
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const shapes = {};
  for (const s of rec.shapes) shapes[s.key] = `${s.readAs}${s.reviewed ? '' : ' (unreviewed)'}:${s.ids}`;
  const offerColumns = {};
  for (const [name, c] of Object.entries(rec.offerColumns)) offerColumns[name] = c.cols;
  // The currencies a planner may spend (acquisitionRecord's `spendable`).
  const spendable = new Set(rec.currencies.filter((c) => c.spendable).map((c) => c.id));
  const merchants = {}, names = {};
  for (const o of rec.offers) {
    const m = merchants[o.merchant] ??= {};
    let k = o.item;
    for (let n = 2; k in m; n++) k = `${o.item}#${n}`;
    // The hash is of ids and numbers only: a currency's or a faction's NAME
    // is the localisation's, and a translation fix moves no price, amount,
    // condition, level or gate. Then the marks:
    //   "^"  a stat-bearing piece WORN in a slot - one a snap_gear row shows
    //        at the level and rarity it arrived at: the row's level through
    //        makeLootItem when it has one (getBuyTransaction@7643 ops 88-126),
    //        and whatever the server gives a row it imports with none (ops
    //        96-103). An augment is socketed: snap_socket names it with no
    //        level or rarity, so no log shows what a purchase made of it.
    //   "!"  priced in a premium currency;
    //   "?"  priced in a currency nobody may budget - one with no wallet in
    //        the data, or any while the premium read names nothing - or at
    //        a price this build does not let the bench read.
    // And after a "|", the ids of the currencies it asks for: the drift diff
    // holds an offer to what each was on the stored side too.
    const rep = o.conditions.reputation;
    const price = o.price ?? [];
    m[k] = short(JSON.stringify([o.price ? o.price.map((c) => [c.currency, c.amount]) : null, o.amount, o.line, o.via,
      [rep ? [rep.faction, rep.level] : null, o.conditions.other, o.conditions.unique, o.conditions.release],
      o.arrives.level, o.placed, ...(o.shadowed ? ['shadowed'] : [])]))
      + (rec.items[o.item] && !rec.items[o.item].augment ? '^' : '')
      + (price.some((c) => c.premium) ? '!' : !price.length || !price.every((c) => c.currency != null && spendable.has(c.currency)) ? '?' : '')
      + `|${price.map((c) => c.currency).filter((c) => c != null).join('+')}`;
  }
  for (const m of rec.merchants) if (m.name) names[m.key] = m.name;
  const currencies = {};
  for (const c of rec.currencies) currencies[c.id] = c.premium ? 'premium' : c.earned ? 'earned' : 'other';
  // The rows by how they are obtained - "state|floor|ceiling|kinds" -> ids -
  // since a few dozen such ways cover all of them.
  const items = {};
  for (const [id, s] of Object.entries(rec.items)) {
    const way = `${s.state}|${s.floor ?? '-'}|${s.ceiling ?? '-'}|${s.kinds.join(',')}`;
    items[way] = items[way] ? `${items[way]} ${id}` : id;
  }
  for (const way of Object.keys(items)) items[way] = items[way].split(' ').sort().join(' ');
  // The level files PARSED with a gate no rule judges - the third read state,
  // and the only one that carries `parsed` and `gate` (the status by where it
  // sits, its index and its name: `element@props.releaseStatus 4 "Event"`), so
  // a print of the other two is what it always was.
  const g = rec.read.gate;
  return {
    v: rec.v ?? 1,
    read: {
      levels: rec.read.levels, code: rec.read.code,
      ...(!rec.read.levels && rec.read.parsed ? { parsed: true, gate: g ? `${g.sheet}.${g.column} ${g.value}${g.name != null ? ` "${g.name}"` : ''}` : null } : {}),
      // ...and the install's level files there and NOT parsed, with why: the
      // diff routes it (drift.mjs diffAcquisition). Carried in that state only.
      ...(rec.read.levelsUnread ? { levelsUnread: rec.read.levelsUnread } : {}),
    },
    // Whether the premium read named a currency (null: a record that does
    // not say) - with none named, no currency is spendable.
    premiumRead: rec.read.premium ? rec.read.premium.named.length > 0 : null,
    server: rec.branch.server,
    shapes: sorted(shapes), offerColumns: sorted(offerColumns),
    merchants: sorted(Object.fromEntries(Object.entries(merchants).map(([k, v]) => [k, sorted(v)]))),
    gates: sorted(Object.fromEntries(rec.merchants.map((m) => [m.key, `${m.gate.status ?? '(none)'}${m.placed ? '' : ' (not placed)'}`]))),
    names: sorted(names), currencies: sorted(currencies), items: sorted(items),
  };
}

/**
 * acquisitionPrint(acquisitionRecord(cdb)); null when the data has no item
 * sheet to read, and {v, error} when the reader cannot read this data at all
 * (a data set missing a column it decodes) - said, never a silent "none".
 */
export function acquisitionPrintOf(cdb) {
  if (!cdb?.sheets?.has?.('item')) return null;
  try {
    return acquisitionPrint(acquisitionRecord(cdb));
  } catch (e) {
    return { v: ACQUISITION_VERSION, error: e.message };
  }
}

/**
 * The top-level sheets whose columns - nested and borrowed ones included - can
 * name an item or a loot table: every sheet buildSources walks for a source,
 * read off the schema the way walkRefs reads it (a custom type counts when one
 * of its cases, nested types included, has an item or a loot-table argument -
 * walkCustom). Outside the sheets the drift fingerprint tracks row by row,
 * these are not "sheets nothing reads".
 */
export function referenceSheets(cdb) {
  const typeReaches = (typeName, seen) => {
    if (seen.has(`9:${typeName}`)) return false;
    seen.add(`9:${typeName}`);
    for (const c of cdb.customTypes?.get(typeName)?.cases ?? []) {
      for (const a of c.args ?? []) {
        const t = String(a?.typeStr ?? '');
        if (t === '6:item' || t === '6:lootTable') return true;
        if (t.startsWith('9:') && typeReaches(t.slice(2), seen)) return true;
      }
    }
    return false;
  };
  const reaches = (sheetName, seen) => {
    if (seen.has(sheetName)) return false;
    seen.add(sheetName);
    for (const col of cdb.sheets.get(sheetName)?.columns ?? []) {
      const r = columnDef(cdb, sheetName, col);
      if (!r) continue;
      const t = r.def.typeStr ?? '';
      if (t === '6:item' || t === '6:lootTable') return true;
      if ((t === '8' || t === '17') && reaches(r.sub, seen)) return true;
      if (t.startsWith('9:') && typeReaches(t.slice(2), new Set())) return true;
    }
    return false;
  };
  return new Set([...(cdb.sheets?.keys() ?? [])].filter((name) => !name.includes('@') && reaches(name, new Set())));
}
