#!/usr/bin/env node
// ---------------------------------------------------------------------------
// bench - a gear bench for Farever.
//
//   bench optimize --class Priest --pin weapon1=Sword_Swarm --no-augment weapon1
//   bench optimize https://questlog.gg/farever/en/character-builder/<slug>
//
// Reads the CastleDB out of your own copy of the game, computes what every
// item is worth for your class and level, and fills whatever you did not pin
// with the best legal combination it can find.
//
// Nothing here touches the game process or any file inside the install
// directory. The network is reached in two cases, each one you asked for in
// so many words: you handed it a questlog.gg link, which is fetched,
// translated into pins, and then treated as if you had typed them; or you
// sent a fight to the project yourself (`bench submit --send`, or the UI's
// Send button), which uploads that one bundle to the project's pCloud
// folder, only on that explicit action - or asked for the deletion of one
// you sent (`bench submit --delete <receipt>`, or the UI's Delete), which
// uploads that request to the same folder.
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
// A build or a fight written by another program (--import, `bench import`).
import { basename } from 'node:path';
import {
  readSheet, recordedSheet, reportItems as sheetReportItems, SheetError, detectSheetDialect, logClass, benchVersion,
  dumpClassFromLog, classVouch, heldRankable,
} from '../src/charsheet.mjs';
import { logReportItems, detectLogDialect, CombatLogError, DIFFICULTIES, MAX_LOG_BYTES } from '../src/combatlog.mjs';
import { combatLogOf, readCombatLogAt, winkCompanion } from '../src/capture.mjs';
// One fight sent to the project (`bench submit`): packed, shown, saved, sent,
// and its deletion asked for, by src/submit.mjs, the module the UI's Send
// dialog calls too.
import {
  buildSubmission, reportItems as submitReportItems, sendRefusal, incompleteRefusal, pendingReceipt, sendSubmission, deleteSubmission,
  receiptText, parseReceipt, uploadLink,
} from '../src/submit.mjs';
import { SubmissionError } from '../src/submission-public.mjs';
import { unlinkSync, chmodSync } from 'node:fs';
// What --zip may write over (a bundle the bench saved).
import { readZipDirectory, zipEntryProblem, MAX_ZIP_BYTES } from '../src/submission-public.mjs';
import { resolve as resolvePath, dirname } from 'node:path';
import { createEngine, GOALS, FERVOR_SCOPES, TICK_SOURCES, BEHIND_SHARE, DEFAULT_ASSUME } from '../src/engine.mjs';
import { GIVE_BACK_FIGHTS } from '../src/sim.mjs';
import { emptyLoadout, classOf } from '../src/loadout.mjs';
import { optimize, rankSlot } from '../src/optimize.mjs';
import { progressReporter } from '../src/progress.mjs';
import { defaultPoolSize } from '../src/evalpool.mjs';
import { createListScorer } from '../src/aplpool.mjs';
import {
  makePolicy, derivedApl, repairApl, searchApl, vocabularyFor, condLabel, parseAplText, aplText,
} from '../src/rotation.mjs';
import { playedOf, playedLines } from '../src/played.mjs';
import { slugOf, endpoints, normalize, translate } from '../src/questlog.mjs';
import {
  aggregate, sessions, snapshots, streamCapture, resolveCapture, captureEra, bootFacts,
  describeMissingCapture, describeOtherCaptures, buildDiff, snapshotAt, mechanicEvidence, poolAt, openingState, stretches, parseExtra,
  freeFrame,
  statusHits, swingStates, AWAY_STRUCK_MS, unreadFields,
} from '../src/capture.mjs';
import {
  compare, eraWarning, modelTarget, difficultyEvidence, catchVolleyShares, parseWindows, chooseSnapshot, INTEGER_STREAM, fillFromEvidence, fillFromPresses, replaySchedule,
  sideShare, swingFactors, sayMissing, pointsSpent, instanceSpan, INSTANCE_SPAN, heldPolicy, nearestHold, instanceFights, addTallies, BOSS_FIGHT,
  swingGate, linkSwings, linkGate, healthBands, bandShares, scaleLine, windowFight, readReach, foeWearsOf,
  sheetCheck, inferTarget, judgeLines, metAtOf, ACCURACY_BAR, pairLedgers, pieceCheck, rollsByType, rollingTypes, authoredNoTarget,
} from '../src/verify.mjs';
import { readDump, toLoadout, listCharacters, fromSnapshot, classFromSnapshot, rankGap, unreadNamed } from '../src/inventory.mjs';
import { requireGame, requireBoot } from '../src/lib/game.mjs';
import { readHlb } from '../src/lib/hl.mjs';
import { acquisitionRecord, acquisitionPrint, acquisitionPrintOf, referenceSheets, ACQUISITION_VERSION } from '../src/sources.mjs';
import { loadCdb, Cdb, skillName as ruleName, skillNameOrNull, skillNameGaps, NAME_GAP_NOTES } from '../src/cdb.mjs';
import { owedMeasurements, owedWhy } from '../src/claims.mjs';
import { unreadCitations, neverRecordedBodies, unreadRecord, acceptedUnread, acceptedDiffers } from '../src/drift.mjs';
import {
  buildFingerprint, diffFingerprints, resolveCitations, workList, loadFingerprint, fingerprintPath,
  clusters, addedItemsByKind, citationRoots, captureChain,
  captureLine, acceptGate, fingerprintGaps, planReanchor, applyReanchor, anonWhy, rowDiff,
  acceptedBuild, acceptedStampPath, loadAcceptedStamp, syncAcceptedStamp,
  acceptedRowsPath, saveAcceptedRows, loadAcceptedRows,
  deferredCitations, rowLines, fingerprintAgainst,
  levelsOfRecord, treeHash,
  installLevelsSha, alignHashes, rowListing, talentTreesAdded,
  explainChanged, describeBodyDiff, saveAcceptedBodies, combatVerdict, combatSameAs, loadAcceptedBodies, bodyListing, listingDiff,
  LISTING_VERSION, acceptedBodyOf, recordedBody, describeCallees, fnTarget, uncomparedSchema,
} from '../src/drift.mjs';
// The front and the back of `bench update`: which build this is and on whose
// word, and what an acceptance records of it.
import {
  installIdentity, readUnderMarks, installLines, acceptedLines, steamRecordOf, levelsShaOf,
  describeSteamRecord, acceptedSteamRecord,
  loadWorklog, saveWorklog, worklogPath, changedBodies, rereadOf, findChangedBodies, rereadRefusal, recordReread, buildOf,
  recordAcceptance, owedItems, owedCounts, settleItem, voidItem, requiredStd, captureBlocked, acceptedRowsArchive, premiseUnknownLine, premiseUncheckedLine, writeAcceptance,
  rereadListing, reviewRereads, incompleteAcceptance,
} from '../src/drift.mjs';
// What a `bench layouts` pair file was computed under, and whether it may
// stand in for computing the pair again.
import { runRecord, staleReasons, digest, runKey, flagsBeyond, LAYOUTS_FLAGS } from '../src/checkpoint.mjs';
// The model's code - src/ and bin/ - as one hash: the code a pair file is
// judged by (the whole tree is only recorded).
import { modelTreeHash } from '../src/rate-record.mjs';
// From what the bench owes in game to sessions a player plays (`bench
// sessions`), and the protocols' premises `bench update` holds to this build.
import {
  loadProtocols, protocolStates, planSessions, summaryLines, rosterOf, bossUnits,
} from '../src/sessions.mjs';
import { premiseHashOf, premiseAt } from '../src/drift.mjs';
import { talentRules } from '../src/talents.mjs';
import { classFromRunes } from '../src/inventory.mjs';
import { foeGating } from '../src/skills.mjs';
import { fileURLToPath } from 'node:url';
import * as f from '../src/format.mjs';
import { FLAGS, REPEATABLE, nearestFlags } from '../src/flags.mjs';

// Out of package.json, not a constant here. tools/release.mjs moves that one
// number and ui/api.mjs reads the same file, so a bump cannot leave the CLI
// printing a version nobody can file a bug against. package.json ships in
// every layout the bench runs from: the repo, the zip, and the exe's
// resources/bench (ui/package.json extraResources). Read by charsheet.mjs
// benchVersion, the one reader a sheet's exporterVersion and a submission's
// manifest are written from too, so the version a bundle names is this one.
const VERSION = benchVersion();

// --- argument parsing ------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [], flags: {}, repeated: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    let key = (eq >= 0 ? a.slice(0, eq) : a).replace(/^--?/, '');
    let val = eq >= 0 ? a.slice(eq + 1) : null;
    // A NAME NOBODY READS IS REFUSED (src/flags.mjs has the table and why): it
    // used to be stored and never looked at, so `--target-lvl 3` was the
    // default run with exit 0. Said with the nearest names there are, or with
    // none when nothing is close.
    if (!Object.hasOwn(FLAGS, key)) {
      const near = nearestFlags(key);
      die(`unknown flag ${a.startsWith('--') ? '--' : '-'}${key}`
        + (near.length ? ` - did you mean ${near.map((n) => `--${n}`).join(' or ')}?` : '')
        + '\nbench --help lists every flag.');
    }
    if (val === null) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { val = next; i++; } else { val = true; }
    }
    if (REPEATABLE.has(key)) (out.repeated[key] ??= []).push(val);
    else out.flags[key] = val;
  }
  return out;
}

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

// Forgiving name resolution, because "chest" is what a person types and
// "Slot_Chest" is what the data calls it. Ambiguity is an error with the
// choices listed, never a silent pick.
function resolve(input, ids, what) {
  const lower = String(input).toLowerCase();
  const exact = ids.find((id) => id.toLowerCase() === lower);
  if (exact) return exact;
  const stripped = ids.filter((id) => id.toLowerCase().replace(/^slot_|^augment/, '') === lower);
  if (stripped.length === 1) return stripped[0];
  const partial = ids.filter((id) => id.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    die(`ambiguous ${what} "${input}" - could be: ${partial.slice(0, 12).join(', ')}${partial.length > 12 ? ', ...' : ''}`);
  }
  die(`unknown ${what} "${input}".\nKnown: ${ids.slice(0, 40).join(', ')}${ids.length > 40 ? `, ... (${ids.length} total)` : ''}`);
}

// --- pin syntax ------------------------------------------------------------
//
//   --pin chest=Chest_RManfish_Cle        an item
//   --pin weapon1=Sword_Swarm*3           an item with 3 upgrade stars
//   --pin weapon1=Spear_Eruption@Epic     a weapon at the rarity it rolled
//   --pin chest=Chest_EBee_Fig~Infusion_Bee_DPS/CritChance
//                                         a piece infused with Hive Venom whose
//                                         bonus stat rolled CritChanceRating;
//                                         a trailing ! marks it Prismatic, and
//                                         ~none pins it NOT infused
//   --pin trinket=none                    force the slot empty
//   --pin weapon1/enchantweapon=none      force that socket empty
//   --pin feet/enchantfeet=FormulaFeetCritical_Z2
//   --no-augment weapon1                  every socket on that slot: empty
//
// The best rarity a pinned item can actually reach: capped by the slot ceiling
// and by what the level band can roll, floored at what the row is authored as.
function bestRarityFor(cat, item, slotId, charLevel) {
  // ...and only a WEAPON rolls one at all. Gear keeps the rarity on its row,
  // so a pinned necklace must not be quietly promoted either.
  if (!cat.isWeaponType(item.type)) return item.rarity;
  const options = cat.attainableRarities(item, charLevel, slotId);
  let best = item.rarity;
  for (const o of options) {
    if ((cat.rarityOrder.get(o.rarity) ?? 0) > (cat.rarityOrder.get(best) ?? 0)) best = o.rarity;
  }
  return best;
}

// An infusion as a person types it: the skill id, the id without its
// `Infusion_` prefix, or the name the game shows ("Hive Venom", spaces
// optional). The name comes off the skill row, never off the id.
function resolveInfusion(cat, input) {
  const ids = [...cat.infusions.keys()];
  if (!ids.length) die('this build of the game has no infusions');
  const squash = (x) => String(x).toLowerCase().replace(/[\s_'-]+/g, '');
  const byName = ids.filter((id) => squash(cat.infusions.get(id).name) === squash(input));
  if (byName.length === 1) return byName[0];
  const bySuffix = ids.filter((id) => squash(id.replace(/^Infusion_/, '')) === squash(input));
  if (bySuffix.length === 1) return bySuffix[0];
  // The same forgiving match `resolve` makes on the ids - the whole id in any
  // case, or a part of exactly one - with a refusal of its own: handed to
  // `resolve` as a label, the catalogue was printed twice (every id with its
  // name inside the label, every id again after "Known:") and what had been
  // typed came after the first fifteen. What was typed comes first, and each
  // infusion is listed once, by its id and the name the game shows.
  const lower = String(input).toLowerCase();
  const exact = ids.find((id) => id.toLowerCase() === lower);
  if (exact) return exact;
  const partial = ids.filter((id) => id.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  const listed = (list) => list.map((id) => `${id} "${cat.infusions.get(id).name}"`).join(', ');
  if (partial.length > 1) die(`ambiguous infusion "${input}" - could be: ${listed(partial)}`);
  die(`unknown infusion "${input}".\nKnown: ${listed(ids)}`);
}

// The talent nodes this build's socketed DemonSigils hand over: free, and
// outside the tree's point thresholds (talents.mjs illegalAllocation). Read
// off the augments, which are the durable record - the same read as
// ui/view.mjs grantedNodes, which this file does not import (a copy of the
// bench shipped without ui/ still runs every command but `ui`).
function sigilGranted(engine, loadout) {
  const tree = engine.talents.treeFor(loadout.class);
  const granted = new Set();
  for (const [key, augId] of Object.entries(loadout.augments ?? {})) {
    if (!augId || !key.endsWith('/AugmentDemonSigil')) continue;
    for (const sk of engine.cat.itemById.get(augId)?.skills ?? []) if (tree.byId.has(sk)) granted.add(sk);
  }
  return granted;
}

// --talent-points <n>: the points a run spends in place of the ones the level
// gives (talents.mjs pointsAt - the client's level - UnlockLevel_Talents + 1),
// or null when it is not given. Every check of a tree this command makes is
// held to the same budget: the search's, a --talent pin's, a held tree's.
function talentPointsFlag(args) {
  const v = args.flags['talent-points'];
  if (v == null || v === true) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) die('--talent-points needs a number');
  return n;
}

// The commands whose search chooses a talent tree when none is held (both
// run optimize() with the pins applyPins returns). sheet and rank price the
// loadout's tree as it stands.
const TALENT_SEARCH = new Set(['optimize', 'rotation']);

// --- what a saved or imported build holds: the pins applyPins starts from --
//
// A saved envelope (--build) records what was held fixed. Re-reading it
// re-pins the same things, so `optimize --json x` then `optimize --build x`
// reproduces the run rather than quietly re-opening every slot the user had
// fixed. Any --pin (--skills, --rune) on the command line replaces the saved
// set outright, because merging two pin sets silently is how a user ends up
// unable to unpin.
//
// An IMPORTED build (--import) is the other case, and merges. Its pins are
// not a run's choices to start over from but what a character WEARS - the
// slots, sockets, pools, rune slots and talent tree the file recorded - and a
// typed --pin is "this character, with that changed": it wins for the slot it
// names and leaves every other recorded slot held, the way a typed pin wins
// over a questlog link. A typed pin replaces the PIECE, so what was held of
// the piece it replaced goes with it (`replaced`), and a pool the file
// recorded is held only while it still holds what the file recorded
// (`notePicks` before the pools are pruned, `keeps` after).
//
// Fills the gear, augment and infusion sets it is handed; returns the rest
// of what applyPins asks of the file, in its order.
function mergeImportedPins(engine, saved, args, { pinnedGear, pinnedAug, pinnedInfusion }) {
  const slotIds = engine.cat.combatSlots().map((s) => s.id);
  const savedPins = saved?.envelope?.pinned ?? null;
  const imported = saved?.imported ? savedPins : null;
  const merges = (flag) => !!savedPins && (!!imported || !(args.repeated[flag] ?? []).length);
  if (merges('pin')) {
    for (const slot of savedPins.gear ?? []) if (slotIds.includes(slot)) pinnedGear.add(slot);
    for (const key of savedPins.augments ?? []) pinnedAug.add(key);
    for (const slot of savedPins.infusions ?? []) if (slotIds.includes(slot)) pinnedInfusion.add(slot);
  }
  let picks = null;
  return {
    skills: merges('skills') ? (savedPins.skills ?? []) : [],
    talents: savedPins?.talents === true,
    // An imported piece a typed pin replaced: its infusion and its sockets
    // were that piece's, and are no longer held.
    replaced(loadout, slot, nextItem, infusionTyped) {
      if (!imported || !(imported.gear ?? []).includes(slot)) return;
      if (!infusionTyped && (imported.infusions ?? []).includes(slot)) pinnedInfusion.delete(slot);
      if (nextItem != null && nextItem === saved.loadout.gear?.[slot]?.item) return;
      for (const key of imported.augments ?? []) {
        if (!key.startsWith(`${slot}/`)) continue;
        pinnedAug.delete(key);
        delete loadout.augments[key];
      }
    },
    // The tree the file recorded, held as it was - asked again here, because
    // a typed --level or a --pin that took a sigil away can make a tree that
    // was legal in the file one this build cannot hold. Then it is not held,
    // and the sentence says what becomes of it: a command that searches the
    // tree chooses another; one that searches nothing (sheet, rank) prices
    // the tree as the file recorded it, and must not say it was set aside
    // while the page still prices it.
    holdsTree(loadout) {
      const bad = engine.talents.illegalAllocation(loadout.class, loadout.talents ?? {}, {
        level: loadout.level,
        points: engine.talents.pointsAt(loadout.level, talentPointsFlag(args)),
        granted: sigilGranted(engine, loadout),
      });
      if (!bad) return true;
      console.error(f.warn(TALENT_SEARCH.has(args._[0])
        ? `note: the talents ${saved.path} recorded are not held - this build cannot hold them as they are (${bad}); the search chooses the tree`
        : `note: the talents ${saved.path} recorded are priced as recorded, although this build cannot hold them as they are: ${bad}`));
      return false;
    },
    // What an imported pool held before the pools are pruned to this build:
    // a typed --pin that changed the weapon changes its pool, and a pick the
    // prune refilled is not the one the file recorded.
    notePicks(loadout) {
      if (imported) picks = new Map((savedPins.skills ?? []).map((key) => [key, JSON.stringify(loadout.skills[key] ?? null)]));
    },
    keeps(loadout, key, typed) {
      return !picks || typed.has(key) || JSON.stringify(loadout.skills[key]) === picks.get(key);
    },
    // The rune slots the file recorded - a rune, or held empty - on the
    // skills this build still holds. A typed --rune replaces the saved set
    // (--build) or wins for its own skill (--import).
    runeHosts(loadout) {
      if (!savedPins?.runes?.length || !merges('rune')) return [];
      const hosts = new Set(engine.talents.runePools(loadout).map((p) => p.skill));
      return savedPins.runes.filter((host) => hosts.has(host));
    },
  };
}
// --- end of what a saved or imported build holds ------------------------------

function applyPins(engine, loadout, args, { stars, rarityRoll, saved = null }) {
  const { cat } = engine;
  const slotIds = cat.combatSlots().map((s) => s.id);
  const augTypeIds = cat.augmentTypes.map((a) => a.id);
  const pinnedGear = new Set();
  const pinnedAug = new Set();
  // Slots whose infusion the user stated - `~something` or `~none`. A pin
  // without a `~` part fixes the item and leaves its infusion to the search.
  const pinnedInfusion = new Set();
  const augPins = [];

  // What a saved envelope (--build) or an imported sheet (--import) holds:
  // replaced by what is typed, or merged with it (mergeImportedPins).
  const held = mergeImportedPins(engine, saved, args, { pinnedGear, pinnedAug, pinnedInfusion });
  const savedSkillPins = held.skills;

  for (const spec of args.repeated.pin ?? []) {
    if (spec === true) die('--pin needs a value, e.g. --pin chest=Chest_RManfish_Cle');
    const eq = String(spec).indexOf('=');
    if (eq < 0) die(`--pin "${spec}" needs the form slot=item (or slot/socket=augment)`);
    const lhs = spec.slice(0, eq);
    const rhs = spec.slice(eq + 1);

    if (lhs.includes('/')) {
      const [slotRaw, sockRaw] = lhs.split('/');
      const slot = resolve(slotRaw, slotIds, 'slot');
      const type = resolve(sockRaw, augTypeIds, 'augment socket');
      augPins.push({ key: `${slot}/${type}`, value: /^(none|empty|-)$/i.test(rhs) ? null : rhs });
      continue;
    }

    const slot = resolve(lhs, slotIds, 'slot');
    pinnedGear.add(slot);
    if (/^(none|empty|-)$/i.test(rhs)) { delete loadout.gear[slot]; held.replaced(loadout, slot, null, false); continue; }

    // item [ ^instanceLevel ] [ @rarity ] [ *stars ] [ +generic ] [ ~infusion[/stat][!] ]
    // The infusion part is split off first: the item group below takes
    // everything up to the next separator, and `~` is not one of its.
    const tilde = rhs.indexOf('~');
    const itemPart = tilde < 0 ? rhs : rhs.slice(0, tilde);
    const infPart = tilde < 0 ? null : rhs.slice(tilde + 1);
    const m = /^([^@*^+]+)(?:\^(\d+))?(?:@([^*^+]+))?(?:\*(\d+))?(?:\+([A-Za-z]+))?$/.exec(itemPart);
    if (!m) die(`--pin "${spec}": cannot read the item part "${itemPart}"`);
    const itemId = resolve(m[1], cat.items.filter((i) => i.slots.includes(slot)).map((i) => i.id), `item for ${f.short(slot)}`);
    const item = cat.itemById.get(itemId);
    const cls = classOf(cat, loadout);
    if (!cat.usableBy(item, cls.aptitude)) {
      die(`${cls.unit} cannot use ${itemId} - it needs aptitude ${item.aptitudes.join(' or ')}`);
    }
    // `minLevel` is the row's level or, for a head or shoulder piece that
    // authors none, its type's defaultMinLevel - see catalog.mjs.
    if (item.minLevel != null && item.minLevel > loadout.level) {
      die(`${itemId} needs level ${item.minLevel}, the build is level ${loadout.level}`);
    }
    // A pin always may; it is told what it is pinning.
    const rel = cat.release(item);
    if (rel.state === 'unreleased') {
      console.error(f.warn(`note: nothing in this install hands out ${item.name} (${itemId}): ${rel.why}`));
    } else if (cat.withheld(item)) {
      console.error(f.warn(`note: the search holds ${item.name} (${itemId}) back by default - ${cat.withheld(item).why}; the pin takes it anyway`));
    }
    const floor = cat.minInstanceLevel(item);
    if (floor != null && floor > loadout.level && m[2] == null) {
      console.error(f.warn(`note: ${item.name} (${itemId}) only exists at level ${floor} - every source of it makes it `
        + `there - so it is priced at ${floor}, above the build's ${loadout.level}`));
    }

    // The instance level - what your copy actually dropped at. The authored
    // level is only a reference, so this is what you need to reproduce a real
    // character sheet.
    const instanceLevel = m[2] != null ? Number(m[2]) : null;
    if (instanceLevel != null && instanceLevel > loadout.level) {
      console.error(f.warn(`note: ${itemId} pinned at instance level ${instanceLevel}, above the build's ${loadout.level}`));
    }

    // With no @rarity given, take the best the slot can reach - the same
    // "assume the good version" default that `--stars max` already applies.
    // Pinning an item should not quietly hand you the weakest roll of it.
    const rarity = m[3]
      ? resolve(m[3], cat.cdb.lines('rarity').map((r) => r.id), 'rarity')
      : (rarityRoll ? bestRarityFor(cat, item, slot, loadout.level) : item.rarity);
    // ONLY A WEAPON HAS A RARITY OF ITS OWN (ent.Hero.makeLootItem@7953 ops
    // 126-129; `rarity` is a field of st.item.Weapon and of nothing else). An
    // Epic chest is a different ROW, so `chest=<a Rare row>@Epic` names an item
    // that cannot exist - say which row the Epic one is.
    if (m[3] && !cat.isWeaponType(item.type) && rarity !== item.rarity) {
      const twin = cat.items.find((x) => x.type === item.type && x.rarity === rarity && !x.isAugment
        && cat.factionOrigin(x) === cat.factionOrigin(item)
        && x.aptitudes.length === item.aptitudes.length && x.aptitudes.every((a) => item.aptitudes.includes(a)));
      die(`--pin "${spec}": ${item.name} (${itemId}) is ${item.rarity}, and only a weapon rolls its rarity - `
        + `armour and jewellery keep their row's. `
        + (twin ? `The ${rarity} row of this piece is ${twin.id} (${twin.name}).`
          : `No ${rarity} row of this piece exists.`));
    }

    const cap = cat.maxStars(item, rarity);
    const want = m[4] != null ? Number(m[4]) : (stars === 'max' ? cap : Math.min(stars, cap));
    const capped = Math.min(want, cap);
    if (m[4] != null && capped < want) {
      console.error(f.warn(`note: ${itemId} is ${rarity} and caps at ${capped} upgrade stars, not ${want}`));
    }
    // Craft jewellery names several generic aptitudes and pays exactly one, so
    // a pinned one has to say which. Left unnamed it takes the first, and the
    // gear table prints it in the FACTION column rather than leaving the choice
    // invisible.
    const generics = cat.genericChoices(item);
    let generic = null;
    if (generics.length) {
      generic = m[5]
        ? resolve(m[5], generics, `aptitude for ${itemId} (one of ${generics.join(', ')})`)
        : generics[0];
    } else if (m[5]) {
      die(`--pin "${spec}": ${itemId} names no generic aptitudes to choose between`);
    }
    // The infusion: which set passive the piece carries, what its bonus line
    // rolled, and whether the piece is Prismatic. Refused here only for what
    // the GAME refuses (a piece that cannot be infused) and for a stat the
    // piece cannot have rolled - a typed pin is a claim, unlike a dump.
    const inf = {};
    if (infPart != null) {
      pinnedInfusion.add(slot);
      if (!/^(none|empty|-)$/i.test(infPart)) {
        const im = /^([^/!]+)(?:\/([A-Za-z]+))?(!)?$/.exec(infPart);
        if (!im) die(`--pin "${spec}": cannot read the infusion part "~${infPart}" - the form is ~<infusion>[/<rating>][!]`);
        const why = cat.whyNotInfusable(item);
        if (why) die(`--pin "${spec}": ${why}`);
        inf.infusion = resolveInfusion(cat, im[1]);
        if (im[3]) inf.prismatic = true;
        const pool = cat.infusionBonusPool(item);
        if (im[2]) {
          const all = [...new Set((cat.cdb.byId('aptitude').get('InfusionBonus')?.atbScaling ?? []).map((e) => e.endAtb))];
          // "Crit" is what a person types and "CritChanceRating" what the row
          // says, so the name is matched without its suffix.
          const stat = resolve(im[2].replace(/Rating$/i, ''), all.map((a) => a.replace(/Rating$/, '')),
            'infusion bonus rating') + 'Rating';
          if (!pool.includes(stat)) {
            die(`--pin "${spec}": ${item.name} (${itemId}) cannot have rolled ${stat} as its infusion bonus - it already `
              + `pays that rating, and the roll is taken from the ones it does not (${pool.join(', ')})`);
          }
          inf.infusionStat = stat;
          if (!cat.infusionBonusActive(item, inf)) {
            const of = cat.infusions.get(inf.infusion);
            console.error(f.warn(`note: ${of.name} is a ${of.faction ?? '?'} infusion and ${item.name} is a `
              + `${cat.factionOrigin(item)} piece, so its bonus line stays dark - only a piece of the infusion's own `
              + 'faction, or a Prismatic one (a trailing !), is paid it'));
          }
        }
      }
    }
    loadout.gear[slot] = { item: itemId, rarity, stars: capped, level: instanceLevel, generic, ...inf };
    // (The Prismatic flag is not a part of its own here: it is stated with the
    // infusion, `~` with or without its `!`.)
    held.replaced(loadout, slot, itemId, infPart != null);
  }

  // --no-augment <slot> pins every socket that slot can have to empty. Applied
  // after gear pins so the host item is already known.
  for (const spec of args.repeated['no-augment'] ?? []) {
    const slot = resolve(spec, slotIds, 'slot');
    const g = loadout.gear[slot];
    const host = g?.item ? cat.itemById.get(g.item) : null;
    const types = host ? cat.socketsFor(host) : augTypeIds;
    for (const t of types) { pinnedAug.add(`${slot}/${t}`); delete loadout.augments[`${slot}/${t}`]; }
  }

  // Augment pins last: the socket must exist, which needs the host equipped.
  for (const p of augPins) {
    pinnedAug.add(p.key);
    if (p.value == null) { delete loadout.augments[p.key]; continue; }
    const [, type] = p.key.split('/');
    const choices = cat.augmentCandidates(type, { includeUnreleased: true }).map((a) => a.id);
    if (!choices.length) die(`no augments exist for socket ${type}`);
    const chosen = resolve(p.value, choices, `augment for ${type}`);
    // A DemonSigil grants a talent, and a talent belongs to exactly one class.
    // Without this a Warrior sigil pins onto a Priest and its talent is inserted
    // into a tree it is not part of.
    for (const grantedSkill of cat.itemById.get(chosen)?.skills ?? []) {
      const owner = cat.classes.find((c) => engine.talents.treeFor(c.unit).byId.has(grantedSkill));
      if (owner && owner.unit !== loadout.class) {
        die(`${chosen} grants ${grantedSkill}, a ${owner.unit} talent - ${loadout.class} cannot use it`);
      }
    }
    loadout.augments[p.key] = chosen;
  }

  // --- talents --------------------------------------------------------------
  // `--talent <node>=<rank>`. Naming ANY node fixes the WHOLE allocation: the
  // tree has tier thresholds, so a half-pinned allocation is not a constraint
  // the greedy can satisfy without re-deciding which branches are even
  // reachable. Say so rather than silently searching around the pin.
  //
  // BEFORE --skills AND --rune, which are resolved against what the build
  // OFFERS - and a talent is part of what it offers: Conduit: Spark Explosion
  // is a conduit the Mage's talent of that name puts in the pool, and a skill
  // a talent grants can carry a rune slot. Read after them, `--talent
  // Mage_Talent_ConduitSparkExplosion=1 --skills conduits=...` printed the
  // conduit under "not taken" and refused its name as unknown in the same
  // command. The tree needs nothing those two set, so it goes first; the
  // prune below then also drops what a saved selection holds of a tree this
  // command replaced.
  let pinnedTalents = false;
  const talentSpecs = args.repeated.talent ?? [];
  if (talentSpecs.length) {
    const tree = engine.talents.treeFor(loadout.class);
    const ids = tree.nodes.map((n) => n.skill);
    loadout.talents = {};
    for (const spec of talentSpecs) {
      if (spec === true) die('--talent needs a value, e.g. --talent Warrior_Hemorrhage=1');
      const eq = String(spec).indexOf('=');
      const node = resolve(eq < 0 ? spec : spec.slice(0, eq), ids, `talent in the ${loadout.class} tree`);
      const rank = eq < 0 ? 1 : Number(spec.slice(eq + 1));
      if (!Number.isFinite(rank) || rank < 1) die(`--talent "${spec}": rank must be a positive number`);
      loadout.talents[node] = rank;
    }
    // A node a socketed DemonSigil hands over costs no point and stands
    // outside the branch thresholds. Checked against no grant at all, a
    // questlog build or a saved envelope holding a sigil (optimize writes
    // the sigil's node into the talents it returns) was refused as a tier-4
    // node with no points under it.
    const bad = engine.talents.illegalAllocation(loadout.class, loadout.talents, {
      level: loadout.level,
      points: engine.talents.pointsAt(loadout.level, talentPointsFlag(args)),
      granted: sigilGranted(engine, loadout),
    });
    if (bad) die(`--talent: ${bad}`);
    pinnedTalents = true;
  } else if (held.talents) {
    pinnedTalents = held.holdsTree(loadout);   // the tree a saved or imported build recorded
  }

  // --skills weapon1=Sword_Swarm_Skill1,Sword_Swarm_Passive
  // --skills prayer=Smite,Life
  // A weapon offers three and you slot two, so this is a real build decision.
  // Left alone, the search picks; named here, it is fixed.
  const pinnedSkills = new Set();
  loadout.skills ??= {};
  held.notePicks(loadout);
  engine.plan.pruneSelection(loadout);
  for (const spec of args.repeated.skills ?? []) {
    if (spec === true) die('--skills needs a value, e.g. --skills weapon1=Skill1,Passive');
    const eq = String(spec).indexOf('=');
    if (eq < 0) die(`--skills "${spec}" needs the form pool=skill,skill`);
    const poolRaw = spec.slice(0, eq);
    const pools = engine.plan.pools(loadout);
    if (!pools.length) die('--skills: nothing is equipped that offers a skill choice yet (pin the weapon first)');
    const keys = pools.map((p) => p.key);
    // "weapon1", "arsenal", "prayers" and the raw key all resolve.
    const alias = new Map(pools.flatMap((p) => [
      [p.key.toLowerCase(), p.key],
      [f.short(p.key).toLowerCase(), p.key],
      [p.label.replace(/\s+/g, '').toLowerCase(), p.key],
      [(p.mechanic ?? '').toLowerCase(), p.key],
    ].filter(([k]) => k)));
    const wanted = alias.get(String(poolRaw).toLowerCase())
      ?? resolve(poolRaw, keys, `skill pool (one of ${pools.map((p) => f.short(p.key) + ' "' + p.label + '"').join(', ')})`);
    const pool = pools.find((p) => p.key === wanted);

    const picks = spec.slice(eq + 1).split(',').map((x) => x.trim()).filter(Boolean)
      .map((x) => resolve(x, pool.options, `skill for ${pool.label}`));
    if (picks.length > pool.slots) {
      die(`${pool.label}: only ${pool.slots} slot${pool.slots === 1 ? '' : 's'} at level ${loadout.level}, ` +
        `but ${picks.length} skills were named`);
    }
    loadout.skills[pool.key] = picks;
    pinnedSkills.add(pool.key);
  }
  // Saved skill pins hold whatever the file already put in `loadout.skills`
  // - an imported one only while it still holds what the file recorded.
  for (const key of savedSkillPins) if (loadout.skills[key]?.length && held.keeps(loadout, key, pinnedSkills)) pinnedSkills.add(key);

  // --- runes, one pool at a time -------------------------------------------
  // `--rune <skill>=<rune>`. The pool is named by the skill that owns it, which
  // is how `runePools` keys them, and every other slot stays searchable.
  const pinnedRunes = new Set();
  loadout.runes ??= {};
  for (const host of held.runeHosts(loadout)) pinnedRunes.add(host);
  for (const spec of args.repeated.rune ?? []) {
    if (spec === true) die('--rune needs a value, e.g. --rune Warrior_Charge=Warrior_Charge_M1');
    const eq = String(spec).indexOf('=');
    if (eq < 0) die(`--rune "${spec}" needs the form skill=rune`);
    const pools = engine.talents.runePools(loadout);
    if (!pools.length) die('--rune: nothing equipped or allocated offers a rune choice yet');
    const skill = resolve(spec.slice(0, eq), pools.map((p) => p.skill), 'skill with a rune slot');
    const pool = pools.find((p) => p.skill === skill);
    const rhs = spec.slice(eq + 1);
    if (/^(none|empty|-)$/i.test(rhs)) { delete loadout.runes[skill]; pinnedRunes.add(skill); continue; }
    loadout.runes[skill] = resolve(rhs, pool.options.map((r) => r.id), `rune for ${f.short(skill)}`);
    pinnedRunes.add(skill);
  }

  return { pinnedGear, pinnedAug, pinnedSkills, pinnedRunes, pinnedTalents, pinnedInfusion };
}

function parseWeights(args) {
  const w = {};
  for (const spec of args.repeated.weight ?? []) {
    const [k, v] = String(spec).split('=');
    if (!GOALS.includes(k) || k === 'mixed') die(`--weight key must be one of ${GOALS.filter((g) => g !== 'mixed').join(', ')}`);
    w[k] = Number(v);
    if (!Number.isFinite(w[k])) die(`--weight ${k} needs a number`);
  }
  return Object.keys(w).length ? w : null;
}

// The objective the FIGHT plays for. A single goal is handed to the simulator
// so the derived rotation maximises it - a dps query no longer spends casts on
// heals - while a blend keeps the fight's everything-counts criterion, because
// the fight cannot see the blend's normalisation. Mirrors makeScorer.
/** --workers: how many threads a search prices on - one a core but this one by default, as memory allows; 0 is this thread alone. */
function workersFlag(args) {
  if (args.flags.workers == null) return defaultPoolSize();
  if (args.flags.workers === true) die('--workers needs a value: how many threads to price on, 0 for this one alone');
  const workers = Number(args.flags.workers);
  if (!Number.isInteger(workers) || workers < 0) die(`--workers needs a whole number, 0 or more, not ${args.flags.workers}`);
  return workers;
}

function simGoalOf(s) {
  return (s.weights && Object.keys(s.weights).length) || s.goal === 'mixed' ? 'mixed' : s.goal;
}

// No id is excluded by default. This used to be `^GM_`, on the belief that
// the prefix marked dev-only items - and the only row it has ever matched is
// GM_MassGrab, "Pocket Hive", the game's one Great Mace (type GreatMace,
// dropped by Queen Honeyzabeth's table), which the default then hid from
// every class that can wield it. What a run withholds is decided by the
// catalog's own rule instead (catalog.mjs withheld): what the install does
// not hand out, a row whose id reads like a dev/test row (DEV_ROW - the
// build of 2026-11-20 ships Snowball_Test), and a nameless row nothing
// names; --include-all takes them back, and --exclude remains for whatever a
// user wants gone.
const DEFAULT_EXCLUDE = null;

// A table's SOURCE cell (catalog.mjs sourceLabel): why the search holds the
// row back, in the warning colour, else where it comes from - a merchant
// first only when its copy is the one the table prices (`opts.charLevel`,
// the level it prices at, and `opts.rarity`).
function sourceCell(cat, item, opts = {}) {
  const s = cat.sourceLabel(item, opts);
  return s.held ? f.warn(s.text) : s.kind === 'unknown' ? f.dim(s.text) : s.text;
}

// `bench update`'s acquisition line (drift.mjs diffAcquisition): what moved
// in how items are obtained, or - with nothing stored to diff - what this
// install's record holds, so the first update after the record existed still
// says what can be obtained and how.
function acquisitionLines(ad, cdb) {
  const label = 'acquisition'.padEnd(12);
  // Said on every run, diffed or not: a side the reader failed on, this
  // build's level files parsed with a release status no rule judges, and
  // this build's level files there and not parsed at all.
  const flagged = (ad?.work ?? []).filter((x) => ['acquisition-reader-failed', 'acquisition-gate-unjudged', 'acquisition-levels-unread'].includes(x.kind));
  if (!ad || ad.unknown) {
    let rec = null, failed = null;
    try { rec = acquisitionRecord(cdb); } catch (e) { failed = e.message; }
    if (!rec) {
      // The reader cannot read this data (sources.mjs acquisitionPrintOf's
      // {v, error}, routed as work): said, never a silent nothing. Data with
      // no item sheet has nothing to say.
      const w = flagged.find((x) => x.kind === 'acquisition-reader-failed');
      if (w || (failed && cdb.sheets?.has?.('item'))) {
        console.log(f.warn(`  ${label} ! ${[ad?.why && !/could not read this data/.test(ad.why) ? `not diffed (${ad.why})` : '',
          w?.why ?? `the acquisition reader failed on this data (${failed}) - nothing about how items are obtained was compared`].filter(Boolean).join('; ')}`));
      }
      return;
    }
    const unreviewed = rec.shapes.filter((s) => !s.reviewed);
    const paid = rec.currencies.filter((c) => c.offers);
    const premium = rec.currencies.filter((c) => c.premium).map((c) => c.name ?? c.id);
    // What would diff it now, on the run that most needs it: the first
    // update after the record existed has nothing stored to diff against.
    // --acquisition-from first: it stands in for the record alone, and the
    // rest of the report stays the stored fingerprint's; --against replaces
    // the stored data side, so its report is another one.
    // A kept copy is read by this reader, whatever version saved what, and
    // --acquisition-from replaces a stored record another version wrote -
    // the committed one included - so the remedy holds wherever it came from.
    const remedy = /records none/.test(ad?.why ?? '')
      ? ' (`--acquisition-from <a kept copy of the previous build, or the bench shops --json saved on it>` diffs it, the rest of this report unchanged; '
        + '`--against <a kept copy of the previous build>` diffs it too, but replaces the stored data side as well - an extra run, never instead)'
      : /another version/.test(ad?.why ?? '') ? ' (`--acquisition-from <a kept copy of that build>` reads it with this version; a record this version saved on it - `bench shops --json` - diffs it too)' : '';
    console.log(f.dim(`  ${label} ${ad?.why ?? 'not diffed'}${remedy} - recorded on --accept, diffed from then on. This install: `
      + `${rec.shapes.length} ways rows name an item or a loot table${unreviewed.length ? '' : ' (every one reviewed)'}, `
      + `${rec.merchants.length} merchants, ${rec.offers.length} offers (${rec.offers.filter((o) => o.open).length} open on "${rec.branch.server}"), `
      + `paid in ${paid.map((c) => c.name ?? c.id).join(', ') || 'nothing'}`
      + (premium.length ? `; ${premium.join(', ')} is the premium currency (read off ${rec.read.premium.by.slice(0, 2).join(', ')}), never a budget` : '')
      + (rec.read.levels ? '' : rec.read.parsed ? ` - the level files' merchants and gear are not in it, only the ways their rows name items (${rec.read.levelsWhy})`
        : ` - the level files are not in it (${rec.read.levelsWhy})`)
      + '. `bench shops` prints it'));
    for (const w of flagged) console.log(f.warn(`    ! ${w.why}`));
    if (!premium.length) console.log(f.warn(`    ! no currency is marked premium, so none is spendable: ${rec.read.premium.why}`));
    for (const s of unreviewed) console.log(f.warn(`    ! ${s.key}  read as "${s.readAs}" (${s.ids} ${s.target === 'lootTable' ? 'tables' : 'items'}) - a way nobody has reviewed`));
    return;
  }
  // The stored record, when --acquisition-from stood it in: another build's,
  // so what moved between the stored fingerprint's build and that one is in
  // no comparison here.
  if (ad.baseline) {
    console.log(f.dim(`  ${label} diffed from ${ad.baseline} (--acquisition-from), not from the stored fingerprint: what moved in how items are obtained between the stored fingerprint's build and that one is not compared`));
  }
  for (const w of flagged) console.log(f.warn(`  ${label} ! ${w.why}`));
  // The premium read, every run: lost, it holds every purchase back.
  for (const w of ad.work.filter((x) => /^acquisition-premium-/.test(x.kind))) console.log(f.warn(`  ${label} ! ${w.why}`));
  // A shape nobody has reviewed, every run until it is listed in sources.mjs
  // REVIEWED - one new on this build is a "+" line below.
  for (const u of ad.shapes.unreviewed ?? []) {
    console.log(f.warn(`  ${label} ! ${u.key}  read as "${u.readAs}" (${u.ids} ${/-> lootTable$/.test(u.key) ? 'tables' : 'items'}) - a way nobody has reviewed (${u.why})`));
  }
  const moved = ad.merchants.added.length + ad.merchants.removed.length + ad.merchants.changed.length;
  const n = ad.shapes.added.length + ad.shapes.removed.length + ad.offerColumns.added.length + ad.offerColumns.removed.length
    + ad.offerColumns.changed.length + ad.currencies.added.length + ad.currencies.changed.length + ad.currencies.removed.length + moved + ad.items.length;
  // What was NOT compared, said on every run: a store one side did not read
  // (diffAcquisition `rows`) - "nothing moved" is only about what was.
  const notCompared = ad.rows?.compared === false
    ? f.dim(`  (not compared - ${ad.rows.why ?? 'the record does not say why'}: ${ad.levels ? 'how a stat-bearing row is obtained'
      : ad.parsed ? 'the level files\' merchants and gear, and how a stat-bearing row is obtained'
        : 'the level files\' shapes, merchants and gear, and how a stat-bearing row is obtained'})`) : '';
  if (!n) {
    if (ad.premium?.now?.length || notCompared) {
      console.log(f.dim(`  ${label} nothing moved${notCompared ? ' in what was compared' : ''}${ad.premium?.now?.length ? `; ${ad.premium.now.join(', ')} is the premium currency, never a budget` : ''}`) + notCompared);
    }
    return;
  }
  console.log(`  ${label} ${ad.shapes.added.length} way${ad.shapes.added.length === 1 ? '' : 's'} of naming items new, ${ad.shapes.removed.length} gone, `
    + `${moved} merchant${moved === 1 ? '' : 's'} with other offers, ${ad.items.length} stat-bearing row${ad.items.length === 1 ? '' : 's'} obtained otherwise`
    + (ad.currencies.added.length ? `, new currenc${ad.currencies.added.length === 1 ? 'y' : 'ies'} ${ad.currencies.added.join(', ')}` : '')
    + (ad.currencies.removed.length ? `, no offer asks for ${ad.currencies.removed.join(', ')} any more` : '')
    + (ad.premium?.now?.length ? f.dim(`; ${ad.premium.now.join(', ')} is the premium currency, never a budget`) : '')
    + notCompared);
  for (const k of ad.shapes.added) console.log(`    + ${k}`);
  for (const k of ad.shapes.removed) console.log(`    - ${k}`);
  for (const k of [...ad.offerColumns.added, ...ad.offerColumns.changed, ...ad.offerColumns.removed]) {
    console.log(`    ~ ${k}  (${k === 'element@props' ? 'a merchant\'s row changed its shop columns' : 'a merchant\'s line changed shape'})`);
  }
  // The rest by name, a line each - the work list's text is cut, and these
  // are what the search offers.
  const m = ad.merchants;
  const few = (ks) => `${ks.slice(0, 4).join(', ')}${ks.length > 4 ? `, ...and ${ks.length - 4} more` : ''}`;
  if (moved) {
    console.log(`    merchants ${[m.added.length ? `+${m.added.length} ${few(m.added)}` : '', m.removed.length ? `-${m.removed.length} ${few(m.removed)}` : '',
      m.changed.length ? `~${m.changed.length} ${few(m.changed.map((c) => c.key))}` : ''].filter(Boolean).join('; ')}`);
  }
  for (const w of ad.work.filter((x) => x.kind === 'acquisition-gear-buyable')) console.log(`    buy       ${w.id}: ${w.why.replace(/^.*? now sells /, 'now sells ').replace(/: buy one.*$/, '')} [in-game]`);
  const rows = ad.work.filter((x) => x.kind === 'acquisition-rows-moved');
  for (const w of rows.slice(0, 6)) console.log(`    rows      ${String(w.rows).padStart(4)}  ${w.id}${w.needs === 'none' ? f.dim('  (a note)') : ''}`);
  if (rows.length > 6) console.log(f.dim(`    ...and ${rows.length - 6} more ways rows moved (all in --json)`));
}

// How far the rotation looks ahead before choosing a cast, in seconds. Set
// from measurement rather than taste: below ~6s a setup cast that only pays off
// through the skill after it cannot be seen, and above ~12s the answer stops
// moving while the search gets slower. 0 turns it off and gives a plain
// first-available priority list.
const DEFAULT_LOOKAHEAD = 8;
// How long after a step row of the hero's its hit row on the instance fought
// still says the step struck it (a boss window's `rowSteps`): Toxic Miasmas'
// Area on Emsey's 2026-11-28 rows hit 0 to 20 ms after its step row on 385
// of the 386 plays that hit anything.
const ROW_STEP_MS = 100;

// --- saved builds ----------------------------------------------------------
//
// `--json` writes an ENVELOPE - the build plus the settings it was computed
// under plus the resulting metrics - because a loadout with no target, no goal
// and no cdb hash beside it is a number nobody can check. `--build` therefore
// has to accept both that envelope and a bare loadout, or the tool cannot read
// its own output.
//
// Everything the envelope recorded becomes a DEFAULT, so re-reading a file
// reproduces the run it came from, and any flag you pass still wins: each
// setting is read back where commonSetup reads its flag.

function readBuildFile(args) {
  if (args.flags.import != null) return readImport(args);
  if (typeof args.flags.build !== 'string') return null;
  let raw;
  try { raw = JSON.parse(readFileSync(args.flags.build, 'utf8')); } catch (e) {
    die(`${args.flags.build}: ${e.message}`);
  }
  // An envelope carries the loadout under `build`; a bare loadout carries
  // `class` itself. Anything else is neither.
  const isEnvelope = raw && typeof raw === 'object' && raw.build && typeof raw.build === 'object';
  const loadout = isEnvelope ? raw.build : raw;
  if (!loadout?.class) {
    die(`${args.flags.build}: no "class" in the build file` +
      (isEnvelope ? ' (its "build" object has no class either)' : '') +
      '\nA build file is either the envelope --json writes on sheet, rank, optimize, rotation or layouts, or a bare loadout '
      + '{class, level, gear, augments} - what audit, talents, verify, import, update and sessions write is a report, not a build.');
  }
  return { envelope: isEnvelope ? raw : null, loadout, path: args.flags.build };
}

// --- an imported build -------------------------------------------------------
//
// `--import <file>` is a BUILD SOURCE beside --build, and reads what --build
// cannot: a character sheet another program wrote (docs/CHARACTER-SHEET.md),
// a modkit inventory dump, and the bench's own two shapes - all through ONE
// reader (src/charsheet.mjs), the one behind the UI's Import button and
// `bench import`, so the page and the command line cannot come to disagree
// about what a file said.
//
// It hands commonSetup what readBuildFile hands it for a --build file, with
// the reader's whole result beside it (`imported`): the loadout, and an
// envelope whose `pinned` is what the file RECORDED - every slot, socket,
// pool, rune slot and talent tree it said something about, held empty
// included - so a recorded choice is held and an unrecorded one is left to
// the search (applyPins merges it with what is typed). A weapon-skill rank
// the file records is the default rank; a saved build's own settings (goal,
// target, fight, stars...) are the defaults, as they are for --build.
//
// It is NOT turned into --pin strings, which is how a questlog link travels:
// the pin grammar has no word for a Flawless piece, a talent tree recorded
// empty or the rank, and a sigil's free node re-typed as --talent was
// refused as an illegal tree. And the ids are checked against the install
// the command runs on (--game), not whichever one a bare engine would find.
//
// Settings an import does not take from a saved build: its pins, rank and
// level (the reader's own reading of them stands in), the hashes and version
// it was written under (the reader reports another game build itself), and a
// rotation or a stat profile - charsheet.mjs reads the BUILD, and --build is
// the flag that replays a run.
const NOT_IMPORTED = new Set(['pinned', 'rank', 'level', 'cdbSha', 'bootSha', 'version', 'rotation', 'profile', 'profileValues']);

// The level a file records of its own, by its shape - null for a shape that
// carries none (a modkit dump), which is when a typed --level is the file's
// level rather than a re-levelling of it.
function ownLevel(parsed) {
  const dialect = detectSheetDialect(parsed);
  return dialect === 'farever-character-sheet' ? (parsed.character?.level ?? null)
    : dialect === 'bench-envelope' ? (parsed.build?.level ?? parsed.level ?? null)
      : dialect === 'bench-loadout' ? (parsed.level ?? null) : null;
}

// The most the bench reads of one file another program wrote is
// combatlog.mjs's own guard on one fight's log (64 MB). No character sheet,
// saved build or inventory dump comes near it - an optimize envelope is a
// quarter of a megabyte - and a file far past it cannot even be made a
// string: a 1.8 GB bench-probe capture handed to `bench import` died on V8's
// "Cannot create a string longer than ..." instead of a sentence. Asked of
// the file's size before a byte is read; null when it is within reach (a
// file that cannot be stat'ed is left to the read, which says why).
function oversizedImport(path) {
  let st;
  try { st = statSync(path); } catch { return null; }
  if (!st.isFile() || st.size <= MAX_LOG_BYTES) return null;
  const mb = (n) => `${Math.round(n / 1024 / 1024).toLocaleString('en-US')} MB`;
  return `${path} is ${mb(st.size)}, and no character sheet, saved build or one fight's combat log is near that `
    + `(the bench reads ${mb(MAX_LOG_BYTES)} of one at most)`
    + (/\.csv$/i.test(path) ? `. A bench-probe capture is read by bench verify --capture ${path}` : '');
}

// The engine a file another program wrote is read against: the install the
// command runs on (--game) and the class-skill bar's size (--class-skills),
// which decides how many picks a sheet's bar keeps. One place for --import,
// `bench import` and `bench submit`.
function engineOptions(args) {
  return {
    quiet: true,
    game: typeof args.flags.game === 'string' ? args.flags.game : undefined,
    classSkillSlots: args.flags['class-skills'] != null && args.flags['class-skills'] !== true
      ? Number(args.flags['class-skills']) : undefined,
  };
}

// The sheet inside what `bench import <sheet> --json` wrote - {kind: 'sheet',
// sourceFormat, sheet, report} - or null for any other file. That file is the
// sheet as the bench read it with the report beside it, and given back to
// --import or `bench import` it is read as that sheet.
function reportedSheet(parsed) {
  if (parsed == null || typeof parsed !== 'object' || parsed.kind !== 'sheet' || parsed.character !== undefined) return null;
  return detectSheetDialect(parsed.sheet) ? parsed.sheet : null;
}

// A report line the reader is warned of: the readers say so themselves, as
// `warn: true` on the item (charsheet.mjs reportItems, combatlog.mjs
// logReportItems, and submit.mjs reportItems, which carries it onto the
// readers' lines it nests) - never told here by a list of kinds, nor by the
// line's first word. The UI's Import and Send dialogs mark by the same flag.
const warnedLine = (item) => item?.warn === true;

// --- a modkit dump beside a combat log: the class the log names --------------
// A modkit inventory dump records no class, and charsheet.mjs refuses it
// without one. A combat log of the same character names it - its header's
// character.class, or Wink's summary meClass - and `bench verify --capture
// <log>` priced that character's dump on it, then refused the very same dump
// given by --import. So a dump read beside a log of its own character takes
// the log's class when its weapons fit it, and the report says so; a typed
// --class still wins. When the log gives it is charsheet.mjs
// dumpClassFromLog's to say - the rule `bench submit` and the UI's Send read
// a dump beside a log by (src/submit.mjs buildSubmission) - and this only
// reads the log and says it in the command line's words.
// The unit ids a player can be: the game's classes. Handed to the combat-log
// reader (capture.mjs combatLogOf) wherever an engine is at hand, so a party
// member of a class the log itself never names is still read as a player.
const heroKindsOf = (engine) => engine.cat.classes.map((c) => c.unit);
function dumpClassBeside(engine, refusal, logPath) {
  if (typeof logPath !== 'string') return null;
  let log = null;
  try { log = combatLogOf(logPath, { heroKinds: heroKindsOf(engine) })?.log ?? null; } catch (e) {
    if (e instanceof CombatLogError) return null;
    throw e;
  }
  const unit = dumpClassFromLog(engine.cat, refusal, log);
  return unit
    ? { unit, said: `a modkit dump names no class: it is read as a ${unit}, the class ${logPath} gives its character ${log.handle} (--class says otherwise)` }
    : null;
}
// --- end of a modkit dump beside a combat log -----------------------------------

function readImport(args) {
  if (args.importedBuild !== undefined) return args.importedBuild;
  const path = args.flags.import;
  if (path === true || path === '') {
    die('--import needs a file: a character sheet, a build the bench saved, or a modkit inventory dump');
  }
  if (args.flags.build != null) {
    die('--import and --build are both the build a command starts from - give one of them.\n'
      + '  --import reads a character sheet (or any file bench import reads as one); --build replays a run the bench saved.');
  }
  const tooBig = oversizedImport(path);
  if (tooBig) die(`--import ${tooBig}`);
  let bytes;
  try { bytes = readFileSync(path); } catch (e) { die(`--import ${path}: ${e.message}`); }
  const engine = createEngine(engineOptions(args));
  // A typed --class names the class of a file that names none (a modkit
  // dump); a file that names its own keeps it, and the report says so. A
  // typed --level is handed to the reader the same way - for a file with no
  // level of its own - and otherwise RE-LEVELS the build afterwards, exactly
  // as it re-levels a --build file (loadBuild): the file is read at the level
  // it was recorded at, and then asked about at the one typed.
  const typedLevel = args.flags.level != null && args.flags.level !== true ? String(args.flags.level) : null;
  const typedClass = typeof args.flags.class === 'string' ? args.flags.class : null;
  let parsed = null;
  try { parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch { parsed = null; }
  const report = reportedSheet(parsed);
  if (report) parsed = report;
  const own = ownLevel(parsed);
  const readAs = (cls) => readSheet(engine, parsed ?? bytes, { cls, level: own == null ? typedLevel : null });
  let r;
  let fromLog = null;
  try {
    r = readAs(typedClass);
  } catch (e) {
    if (!(e instanceof SheetError)) throw e;
    // A modkit dump beside the fight `bench verify` holds it against: the
    // class that log gives it, when it gives one (dumpClassBeside).
    fromLog = args._[0] === 'verify' && typeof args.flags.capture === 'string' && e.needs === 'class'
      ? dumpClassBeside(engine, e, resolveCapture(requireGame(args._), args.flags.capture).path) : null;
    if (!fromLog) die(`--import ${path}: ${e.message}`);
    try {
      r = readAs(fromLog.unit);
    } catch (again) {
      if (again instanceof SheetError) die(`--import ${path}: ${again.message}`);
      throw again;
    }
  }
  // A typed --rank is the rank priced (commonSetup: a flag always wins), so
  // the sheet's own gap for a rank it did not record - "the bench's default
  // rank applies" - says the one that does (inventory.mjs rankGap), here and
  // in verify's gaps, which are these.
  const typedRank = args.flags.rank != null && args.flags.rank !== true ? Number(args.flags.rank) : null;
  if (Number.isFinite(typedRank)) {
    r.gaps = r.gaps.map((g) => (/^weapon-skill ranks are not recorded - /.test(g) ? rankGap({ value: typedRank, from: 'flag' }) : g));
  }
  const envelope = Object.fromEntries(Object.entries(r.envelope ?? {}).filter(([k]) => !NOT_IMPORTED.has(k)));
  envelope.pinned = {
    gear: r.pins.gear, augments: r.pins.augments, skills: r.pins.skills,
    infusions: r.pins.infusions, runes: r.pins.runes, talents: r.pins.talents,
  };
  envelope.level = r.level;
  if (r.rank != null) envelope.rank = r.rank;
  if (r.weaponRanks) envelope.weaponRanks = r.weaponRanks;

  // What was read, kept, dropped and left open - before the command's own
  // output, like a questlog link's warnings. On stderr when stdout is the
  // command's JSON: a bare --json (with a file, every command prints its
  // text and writes the JSON there - verify too).
  // `bench verify` prints it once it has read its window (`printReport`, with
  // a rewrite of the lines it has changed the truth of): where the file does
  // not say what the class bar holds, the window's class presses are slotted
  // (verify.mjs fillFromPresses) or --skills names it, and a line saying the
  // bench's default picks stand would be false above the ledger that says so.
  const jsonOnStdout = args.flags.json === true;
  const say = jsonOnStdout ? (s) => console.error(s) : (s) => console.log(s);
  const printReport = (rewrite = (text) => text) => {
    say(f.bold(`--import ${path}`));
    if (report) say(f.dim('  The report `bench import --json` wrote: the sheet under its "sheet" key is read.'));
    for (const item of sheetReportItems(r)) say((warnedLine(item) ? f.warn : f.dim)(`  ${rewrite(item.text)}`));
    if (fromLog) say(f.dim(`  The class: ${fromLog.said}.`));
    if (typedLevel != null && own != null && Number(typedLevel) !== r.level) {
      say(f.warn(`  --level ${typedLevel} re-levels the imported build, which the file records at level ${r.level} - `
        + 'as it re-levels a --build file. What that level cannot hold is not checked here.'));
    }
    if (r.envelope?.rotation != null || r.envelope?.profile != null) {
      say(f.dim(`  The ${r.envelope.rotation != null ? 'rotation' : 'stat profile'} saved in ${path} is not used: --import reads the build, `
        + `and --build ${path} replays the run it was saved with.`));
    }
    say('');
  };
  if (args._[0] !== 'verify') printReport();
  args.importedBuild = { envelope, loadout: r.loadout, path, imported: r, printReport };
  return args.importedBuild;
}

// The object `bench verify` reads its build off - the shape inventory.mjs
// toLoadout and fromSnapshot return - for an imported sheet. A sheet carries
// no affix rows, so the SHEET check (the game's own arithmetic, which only a
// capture snapshot logs) has nothing to run on; its runes are the slotted
// ones it recorded; its gaps are what it left unrecorded, which is what the
// ledger closes on, as it closes on what a dump cannot see.
function builtFromSheet(r, loadout) {
  return {
    loadout,
    character: r.name,
    unit: r.unit,
    level: loadout.level,
    placed: Object.entries(loadout.gear ?? {}).filter(([, g]) => g?.item)
      .map(([slot, g]) => ({ slot, item: g.item, stars: g.stars ?? 0 })),
    gaps: [...r.gaps],
    affixes: [],
    sockets: [],
    runesKnown: true,
    attrs: {},
    sheet: {},
  };
}

// --- bench verify: an imported sheet as the build, a combat log as the capture --
// Each is a helper called from one line of `verify`, so the command's own body
// stays what it was beside them.
//
// The build can come from a character sheet (readImport, which commonSetup has
// already run and which has said what it read) and the capture can be a
// combat log another program wrote (capture.mjs combatLogOf: a
// farever-combat-log or a Wink timeline). A log names its own character, which
// is then the default --character; a Wink summary alone holds no row to
// compare and is refused with the reader's sentence.
function verifySources(args, game, engine) {
  const at = resolveCapture(game, typeof args.flags.capture === 'string' ? args.flags.capture : null);
  let combatLog = null;
  if (at.exists) {
    try { combatLog = combatLogOf(at.path, { heroKinds: heroKindsOf(engine) })?.log ?? null; } catch (e) {
      if (!(e instanceof CombatLogError)) throw e;
      die(e.message);
    }
  }
  return { imported: args.importedBuild ?? null, combatLog };
}

// A COMBAT LOG IS ONE FIGHT: with no window asked for (and no --snapshot to
// take one from), its whole span is the window - its first row to its last,
// lead-in included - and it is treated as a GIVEN window from there on: dated
// by its rows, refused when it holds nothing of the character's, replayed
// over its own length, opened at the gauge it logs. The ledger says the
// window is the log's own span. (Left to the default, a fight under thirty
// seconds read as "no recorded damage", and a longer one as "the last 3 play
// sessions" of a file that is one.) Null when that is not the case.
function logSpanWindow(combatLog, capturePath, asked, args) {
  if (!combatLog || asked.windows || args.flags.snapshot != null) return null;
  let span = null;
  for (const r of combatLogOf(capturePath).rows) {
    if (!Number.isFinite(r.ts)) continue;
    span ??= { from: r.ts, to: r.ts };
    if (r.ts < span.from) span.from = r.ts;
    if (r.ts > span.to) span.to = r.ts;
  }
  return span;
}

// THE DIFFICULTY A COMBAT LOG NAMES. Which difficulty a fight was is the one
// thing no capture row says (verify.mjs modelTarget, "the difficulty"), and a
// log's header can say it: encounter.difficulty 1 Veteran, 2 Heroic (the
// game's ActivityDifficulty). A log that says so is priced on it -
// <unit>@veteran or @heroic, the unit the --target filter names, else the
// encounter's own boss - and the ledger says the log decided it. --price-as
// still wins, and so does a mode typed on --target (Ratsar@heroic,
// Ratsar#900@veteran); where that mode and the log disagree, the note says so.
//
// Only where the target COULD have stood in Veteran or Heroic: not the
// training dummy (logged at its row's level 1, whatever the activity), not a
// fight whose header says the target was a dummy, and not one whose hits the
// log wrote at a level below MaxLevel - asked of the character's hits on the
// unit priced. A header saying Heroic over a dummy at level 1 priced the
// model as Dummy@heroic at level 25 (-22.5% where the same log at Normal read
// -1.6%), and the logged level's own line went with it. Then the logged level
// prices it, and the note says why the header was not followed. A log that
// does not say (-1, or nothing) gets a line, where it could have mattered.
//
// Returns { priceAs, note }: priceAs is the model's pricing when the log
// decided it, else null.
function logPricing(engine, combatLog, { rawTarget, wantTarget, wantArchetype, priceAs }) {
  if (!combatLog || priceAs) return { priceAs: null, note: null };
  const enc = combatLog.stats.encounter;
  const d = enc.difficulty;
  const typedMode = wantTarget ? (/@([a-z]+)$/.exec(wantTarget)?.[1] ?? null) : null;
  if (typedMode) {
    const logMode = d === 0 || d === 1 || d === 2 ? DIFFICULTIES[d].toLowerCase() : null;
    return {
      priceAs: null,
      note: logMode && logMode !== typedMode && !(typedMode === 'scaled' && d === 0)
        ? `the log says the fight was ${DIFFICULTIES[d]}; --target ${rawTarget} prices it @${typedMode}, as typed` : null,
    };
  }
  const units = engine.cdb.byId('unit');
  const unit = wantArchetype && units.has(wantArchetype) ? wantArchetype : (enc.bossKind && units.has(enc.bossKind) ? enc.bossKind : null);
  const maxLevel = Math.round(engine.ctx.consts.maxLevel);
  const dummy = engine.combat.namedTargets.dummy?.unit ?? null;
  const mine = combatLog.events.filter((e) => e.kind === 'damage' && e.source === combatLog.me);
  const onUnit = unit ? mine.filter((e) => e.targetKind === unit) : [];
  const hits = onUnit.length ? onUnit : mine;
  const logged = (e) => Number.isFinite(e.targetLevel) && e.targetLevel !== maxLevel;
  const couldBeHard = enc.targetDummy !== true && hits.some((e) => !(dummy && e.targetKind === dummy) && !logged(e));
  if (d === 1 || d === 2) {
    const mode = d === 1 ? 'veteran' : 'heroic';
    if (!couldBeHard) {
      const below = [...new Set(hits.filter(logged).map((e) => e.targetLevel))].sort((a, b) => a - b);
      const why = enc.targetDummy === true ? 'its header says the target was a training dummy'
        : dummy && hits.length && hits.every((e) => e.targetKind === dummy) ? `${dummy} is the training dummy`
          : below.length ? `the hits${onUnit.length ? ` on ${unit}` : ''} were logged at level ${below.join(', ')}, below MaxLevel ${maxLevel}`
            : `${combatLog.handle} landed no hit in it`;
      return {
        priceAs: null,
        note: `the log says the fight was ${DIFFICULTIES[d]}, but ${why}, so it was not one: the model is priced at the level the hits were logged at, `
          + `not @${mode} (--price-as <unit>@${mode} prices it so)`,
      };
    }
    let stands = false;
    if (unit) { try { engine.combat.foe(`${unit}@${mode}`, engine.ctx.consts.maxLevel); stands = true; } catch { stands = false; } }
    if (!stands) {
      return {
        priceAs: null,
        note: `the log says the fight was ${DIFFICULTIES[d]}, and names no unit to price that on - --target <unit> or --price-as <unit>@${mode} does`,
      };
    }
    return {
      priceAs: `${unit}@${mode}`,
      note: `the log says the fight was ${DIFFICULTIES[d]}: the model is priced as ${unit}@${mode}`
        + `${wantArchetype ? '' : ', the encounter\'s own boss'} (--price-as, or a mode on --target, prices it otherwise)`,
    };
  }
  if ((d === -1 || d === null) && couldBeHard) {
    return {
      priceAs: null,
      note: 'the log does not say which difficulty the fight was: a target at MaxLevel stood in Veteran or Heroic, '
        + 'and --price-as <unit>@veteran or @heroic says which',
    };
  }
  return { priceAs: null, note: null };
}

// THE CHARACTER A COMBAT LOG NAMES, against the build. A log's header says
// which class and level its character was; a sheet for another character
// priced against it gave a confident ledger at exit 0 (the example Warrior
// log against the Rogue example sheet: "no base attack in this window",
// "model: 0.0 dps"). Another class is refused - its rows cannot be this
// build's - unless a typed --class CONFIRMS the build's own class, which
// says the header is the one wrong: charsheet.mjs classVouch, the rule
// `bench submit` holds the same pair to. Only an imported file that names
// its own class can be confirmed; a modkit dump (imported, or read from the
// game's folder), a sheet with no class and a capture snapshot have no class
// but the one --class gave them, and that word cannot outvote the log's.
// Another level is said (the note returned): --level re-levels the build to
// the log's.
function logCharacterNote(engine, combatLog, built, { capturePath, wantClass, importPath, imported = null }) {
  if (!combatLog) return null;
  const logUnit = logClass(engine.cat, combatLog);
  const { vouchable, vouched } = classVouch(engine.cat, imported, wantClass, { stated: !imported });
  if (logUnit && logUnit !== built.unit && !vouched) {
    const why = vouchable
      ? `, or --class ${built.unit} if the log's header is the one that is wrong.`
      : `.${wantClass != null ? `\n  --class ${wantClass} is the build's only word on its class - ${imported
        ? `${importPath} names none` : 'a dump or a capture snapshot names none'} - so it cannot say the log's header is the one that is wrong.` : ''}`;
    die(`${capturePath} says its character${combatLog.handle ? ` ${combatLog.handle}` : ''} is a ${logUnit}, `
      + `and the build ${importPath ? `${importPath} ` : ''}is a ${built.unit}: its rows cannot be priced as this build.\n`
      + `  Give the build the log was fought in${importPath ? ' (--import <sheet>)' : ''}${why}`);
  }
  const lvl = combatLog.header?.character?.level;
  return Number.isInteger(lvl) && lvl !== built.level
    ? `the log says its character was level ${lvl}, and the build is priced at level ${built.level} - --level ${lvl} prices it at the log's`
    : null;
}

// WHAT THE READER SAID ABOUT THE LOG, which the ledger stands on: every
// problem it named - damage rows it could not read or place on a target
// (none of which a --target filter reads), a recorder's gap, a summary it
// could not use - and the notes a reader of the evidence needs: an estimated
// start, what a Wink file cannot hold, a party fight. Only `bench import`
// said them, and verify printed a ledger over the very rows they qualify.
// Not the reader's line on the difficulty: verify says its own, the log's
// difficulty being its pricing (logPricing). And a farever-combat-log whose
// character's hits carry no affinity or no target level - the reader has no
// line for it (both are bench additions), and the ledger then compares a
// skill logged under two affinities as one row, at its target's row level.
function logFindings(combatLog) {
  if (!combatLog) return null;
  const notes = combatLog.notes.filter((n) => !/^the difficulty is unknown/.test(n));
  if (combatLog.dialect === 'farever-combat-log') {
    const mine = combatLog.events.filter((e) => e.kind === 'damage' && e.source === combatLog.me);
    const noAffinity = mine.filter((e) => typeof e.affinity !== 'string' || e.affinity === '').length;
    const noLevel = mine.filter((e) => !Number.isFinite(e.targetLevel)).length;
    const of = (n) => `${n === mine.length ? 'none' : `${(mine.length - n).toLocaleString('en-US')}`} of ${combatLog.handle}'s ${mine.length.toLocaleString('en-US')} hits`;
    if (noAffinity) notes.push(`${of(noAffinity)} carry an affinity: a skill logged under two affinities is compared as one row`);
    if (noLevel) notes.push(`${of(noLevel)} carry a targetLevel: the target is priced at its row's level`);
  }
  return { problems: [...combatLog.problems], notes };
}

// WHERE A COMBAT LOG LEAVES THE FIGHT TO THE MODEL, said. A log that records
// no press of its character (combatlog.mjs stats.presses: none written, and
// none declared with source.recordsPresses) cannot say what was pressed, so
// the model plays its own rotation over it - and what it presses that the
// log has no row of is its choice, not evidence. And a Mage's fight opens at
// the Spark the log carries on the character's presses and skill starts
// (the bench-addition field `spark`, read by poolAt): a log with none, or
// none in the window, opens the model's fight on a full gauge, where the
// conduits fire from the top. (Spark is the one gauge verify opens a fight
// at; a log's `rage` is carried and not read.) Null lines where there is
// nothing to say.
function logPlayNotes(engine, combatLog, built, { rank, poolStart, replay }) {
  if (!combatLog) return { presses: null, gauge: null };
  const who = `${combatLog.handle}'s`;
  const presses = combatLog.stats.presses ? null
    : `presses: the log records none of ${who}, and does not say it records them (source.recordsPresses) - the model plays its own rotation, `
      + `and what it presses that the log has no row of is its choice, not evidence${replay ? '; --replay has no recorded sequence to play' : ''}`;
  let gauge = null;
  try { gauge = engine.plan.resolve(built.loadout, rank).sparkGauge?.atb ?? null; } catch { gauge = null; }
  if (!gauge || poolStart?.[gauge] != null) return { presses, gauge: null };
  const key = gauge.toLowerCase();
  return {
    presses,
    gauge: (combatLog.stats.pools ?? []).includes(key)
      ? `${gauge}: no row of ${who} in the window carries it, so the model's fight opens on a full gauge`
      : `${gauge}: the log carries no ${key} value on ${who} presses or skill starts (the field \`${key}\`), so the model's fight opens on a full gauge`,
  };
}

// THE REPLAY'S OPENING IN A LOG THAT WRITES NO SKILL START. --replay opens
// the model's fight where the character's state first becomes a skill (a
// go_state row: a probe's, or captureRows' for every skill_use and
// block_use). A log of presses alone has none, and the replayed fight moved
// from its first second where the recorded one stood until the character
// first acted. So it opens at the character's first press or first hit of
// the base-attack chain in the window, whichever is earlier - a hit lands
// after its swing began, so one opens the fight a windup late - and the
// replay line says which. `see` is handed every row in the window.
function logOpeningWatch(character, chainIds) {
  const w = { ts: null, from: null };
  w.see = (r) => {
    if (r.source !== character) return;
    const from = r.event === 'press' ? 'press' : r.event === 'inflict' && chainIds.has(r.skill) ? 'hit' : null;
    if (from && (w.ts === null || r.ts < w.ts)) { w.ts = r.ts; w.from = from; }
  };
  return w;
}
// --- end of bench verify's import and combat-log helpers -------------------------

// --- bench verify --pair: two windows, two gear sets, one difference --------------
// Two ledgers `bench verify --json <file>` wrote - window A in one build,
// window B in another, same character, same target - held as a paired
// difference (verify.mjs pairLedgers): what the hits moved by, measured, with
// its interval, against what the model says the change of build moves them
// by, and the gap held to the bar. No capture is read and nothing is priced
// again; every other flag is refused beside it.
function verifyPair(args) {
  const files = args.repeated.pair ?? [];
  if (files.length !== 2 || files.some((x) => typeof x !== 'string')) {
    die(`--pair takes two ledgers, each written by bench verify --json <file>: --pair <A.json> --pair <B.json> (${files.length} given)`);
  }
  const beside = [
    ...Object.keys(args.flags).filter((flag) => args.flags[flag] != null && flag !== 'json' && flag !== 'bar'),
    ...Object.keys(args.repeated).filter((flag) => flag !== 'pair' && (args.repeated[flag] ?? []).length),
  ];
  if (beside.length) {
    die(`--pair compares two ledgers already written and prices nothing, so --${beside[0]} has nothing to do beside it: `
      + 'give it to the bench verify --json run of each window instead');
  }
  const barFlag = args.flags.bar;
  if (barFlag === true || (barFlag != null && !(Number(barFlag) > 0 && Number(barFlag) < 100))) {
    die('--bar needs the per-hit band as a percent above 0 and under 100, e.g. --bar 1 for ±1%');
  }
  const read = (path) => {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) { return die(`--pair ${path}: ${e.message}`); }
  };
  const [a, b] = files.map(read);
  const out = pairLedgers(a, b, { bar: barFlag != null ? Number(barFlag) / 100 : ACCURACY_BAR.perHit, confidence: ACCURACY_BAR.confidence });
  if (out.refuse) die(`--pair: ${out.refuse}.`);
  const result = { files: { a: files[0], b: files[1] }, ...out };
  if (args.flags.json === true) { console.log(JSON.stringify(result, null, 2)); return; }
  if (typeof args.flags.json === 'string') writeFileSync(args.flags.json, JSON.stringify(result, null, 2));
  const pc = (x) => (x == null ? '-' : `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`);
  const span = (ci) => (ci ? ` (${pc(ci[0])} .. ${pc(ci[1])})` : '');
  console.log(f.bold(`PAIR  ${files[0]} (A) and ${files[1]} (B)`)
    + f.dim(`  ${out.a.character} on ${out.target.filter ?? 'every target'}, priced as ${out.target.pricedAs ?? 'the default'}, one game data`));
  for (const n of out.notes) console.log(f.warn(`  ${n}`));
  const ix = out.index;
  if (!ix) {
    console.log(f.warn('  the two windows price no line in common: there is no difference to hold'));
  } else {
    console.log(`  per hit, B against A, over the ${ix.lines} line${ix.lines === 1 ? '' : 's'} both price (${ix.hitsA.toLocaleString()} and ${ix.hitsB.toLocaleString()} hits):`);
    console.log(`    measured ${pc(ix.measured)}${span(ix.ci)}   the model ${pc(ix.predicted)}   model minus measured ${pc(ix.gap)}${span(ix.gapCi)}`);
    const band = `±${+(100 * out.bar.perHit).toFixed(2)}% on the difference, ${Math.round(100 * out.bar.confidence)}% intervals`;
    // Not judged where either window is not, as a single window's BAR says
    // it - with what it would read, and each window's own reasons.
    const said = (v) => (v === 'off' ? 'OFF' : v);
    console.log(f.bold(`  BAR  ${band}: ${ix.verdict === 'unjudged' ? `not judged (its difference would read ${said(ix.wouldBe)})` : said(ix.verdict)}`)
      + (ix.more && ix.verdict === 'unsettled' ? f.dim(` - about ${ix.more.a.toLocaleString()} more hits in A and ${ix.more.b.toLocaleString()} in B would settle it`) : '')
      + f.dim(`  (${out.bar.provisional ? 'the provisional default' : 'given with --bar'})`));
    if (ix.unjudged?.length) console.log(f.warn(`  why: not judged: ${ix.unjudged.join('; ')}`));
    // A ledger whose model played its own rotation is the one to run again.
    const replay = ['A', 'B'].filter((k) => ix.unjudgedBy?.[k]?.includes('rotation'));
    if (replay.length) {
      console.log(f.dim(`  ${replay.join(' and ')} ${replay.length === 1 ? 'was' : 'were'} priced on the model's own rotation: run verify --replay --window <from>..<to> --json on `
        + `${replay.length === 1 ? 'that window' : 'those windows'} again, then --pair them`));
    }
    console.log(f.dim('  LINE'.padEnd(36) + 'A HITS'.padStart(8) + 'B HITS'.padStart(8) + '  MEASURED'.padEnd(30) + 'MODEL'.padStart(8) + 'GAP'.padStart(8)));
    // (A row that is one affinity of a skill keeps its affinity in the cut.)
    const shown = (id) => {
      const m = /^(.*)( \([A-Za-z]+\))$/.exec(id);
      return id.length <= 33 || !m ? id.slice(0, 33) : `${m[1].slice(0, Math.max(1, 32 - m[2].length))}~${m[2]}`;
    };
    for (const l of [...out.lines].sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap))) {
      console.log(`  ${shown(l.id).padEnd(34)}${String(l.hitsA).padStart(8)}${String(l.hitsB).padStart(8)}  ${(pc(l.measured) + span(l.ci)).padEnd(28)}`
        + `${pc(l.predicted).padStart(8)}${pc(l.gap).padStart(8)}`);
    }
  }
  if (out.onlyA.length || out.onlyB.length) {
    console.log(f.dim(`  in one window only, and in no figure above: ${[...out.onlyA.map((id) => `${id} (A)`), ...out.onlyB.map((id) => `${id} (B)`)].join(', ')}`));
  }
  if (out.dps) {
    console.log(f.dim(`  damage a second, with no interval (each window's clock is its own): measured ${pc(out.dps.measured)}, the model ${pc(out.dps.predicted)}`));
  }
  if (typeof args.flags.json === 'string') console.log(f.dim(`\nwrote ${args.flags.json}`));
}

// `--weapon-rank` values -> { skill id: rank }. An item id stands for every
// skill on it the game ranks - Progress.getSkillRank@48070 reads a rank for
// the AttackCombo, WeaponSkill and WeaponPassive types only - and a skill id
// of one of those types for itself; a later entry wins.
function weaponRanksOf(engine, values) {
  const max = engine.ctx.consts.weaponSkillMaxRank;
  const RANKED = new Set(['AttackCombo', 'WeaponSkill', 'WeaponPassive']);
  const out = {};
  for (const spec of values.flatMap((v) => String(v).split(',')).map((x) => x.trim()).filter(Boolean)) {
    const m = /^([\w-]+)=(\d+)$/.exec(spec);
    if (!m) die(`--weapon-rank "${spec}": write <item or skill>=<rank>, e.g. Crescent_Dance=1`);
    const r = Number(m[2]);
    if (!(r >= 1 && r <= max)) die(`--weapon-rank "${spec}": a weapon-skill rank is a whole number from 1 to ${max}`);
    const item = engine.cat.itemById.get(m[1]);
    const ids = item ? (item.skills ?? []).filter((id) => RANKED.has(engine.plan.typeOf(id)))
      : RANKED.has(engine.plan.typeOf(m[1])) ? [m[1]] : null;
    if (!ids) die(`--weapon-rank "${spec}": ${m[1]} is neither an item nor a skill the game ranks (a combo, a weapon skill or a weapon passive)`);
    if (!ids.length) die(`--weapon-rank "${spec}": ${m[1]} carries no skill the game ranks`);
    for (const id of ids) out[id] = r;
  }
  return out;
}

function commonSetup(args) {
  const saved = readBuildFile(args);
  const env = saved?.envelope ?? {};
  // A saved setting is a default; an explicit flag always wins.
  const from = (flag, key, fallback) => (args.flags[flag] !== undefined && args.flags[flag] !== null
    ? args.flags[flag]
    : (env[key] !== undefined && env[key] !== null ? env[key] : fallback));

  const assume = {};
  if (env.fervorScope) assume.fervorScope = env.fervorScope;
  if (typeof args.flags[`fervor-scope`] === 'string') assume.fervorScope = args.flags[`fervor-scope`];
  if (args.flags['no-fervor-damage']) assume.fervorScope = 'none';
  if (!FERVOR_SCOPES.includes(assume.fervorScope ?? 'all')) die(`--fervor-scope must be one of ${FERVOR_SCOPES.join(', ')}`);
  if (args.flags['no-mastery']) assume.mastery = false;
  // Whose sheet a status tick is priced off. The default is this build's read
  // (the unit that applied the status); 'carrier' is the accepted build's rule.
  // Saved with the build like the fervor scope, so a file written under one
  // rule is not silently re-read under the other.
  if (env.tickSource) assume.tickSource = env.tickSource;
  if (args.flags['tick-source'] != null) assume.tickSource = args.flags['tick-source'];
  if (!TICK_SOURCES.includes(assume.tickSource ?? TICK_SOURCES[0])) die(`--tick-source must be one of ${TICK_SOURCES.join(', ')}`);
  // Reported from play: a skill cast interrupts the base-attack chain, so the
  // fight restarts it at link 1 after every cast. This flag restores the old
  // reading - the chain holding its place through anything - for sensitivity.
  if (args.flags['chain-persists']) assume.chainResets = false;
  // An unpinned item's stats follow its authored/drop level (verified on a
  // real tooltip); `scaled` prices the untested hypothesis that a fresh drop
  // at your level carries your level's stats.
  if (typeof args.flags.drops === 'string') {
    if (!['scaled', 'authored'].includes(args.flags.drops)) die("--drops must be 'scaled' or 'authored'");
    assume.dropsScale = args.flags.drops === 'scaled';
  }
  // The measured floor on a chain link's swing period (0 to trust the
  // authored durations alone).
  // How often basic attacks land from behind, for the upgrade perks that pay
  // there. Default 0.41, the share a player's sessions measured (engine.mjs
  // DEFAULT_ASSUME); 1 is the Shadowstep claim, and a capture block fought
  // from one side of a dummy is 1 or 0.
  if (args.flags['behind-fraction'] != null && args.flags['behind-fraction'] !== true) {
    assume.behindFraction = Number(args.flags['behind-fraction']);
    if (!(assume.behindFraction >= 0 && assume.behindFraction <= 1)) die('--behind-fraction needs 0..1');
  }
  // The share of a passive's ground drops the hero walks into, for a cast
  // armed by collecting them (the Censer's clouds). Default 1 - every drop,
  // the moment it lands - which is the read with nothing subtracted and is
  // not a measurement (engine.mjs DEFAULT_ASSUME; `bench audit`).
  if (args.flags.pickups != null) {
    assume.pickupShare = args.flags.pickups === true ? NaN : Number(args.flags.pickups);
    if (!(assume.pickupShare >= 0 && assume.pickupShare <= 1)) die('--pickups needs 0..1 (the share of the drops you walk into)');
  }
  // The share of a thrown weapon's landings the hero catches, and of a volley
  // thrown around the hero that reaches the target (Spinning Crescent's
  // Snowballs). Defaults measured on one session (engine.mjs DEFAULT_ASSUME).
  if (args.flags.catches != null) {
    assume.catchShare = args.flags.catches === true ? NaN : Number(args.flags.catches);
    if (!(assume.catchShare >= 0 && assume.catchShare <= 1)) die('--catches needs 0..1 (the share of the throws you catch)');
  }
  if (args.flags['volley-lands'] != null) {
    assume.volleyLands = args.flags['volley-lands'] === true ? NaN : Number(args.flags['volley-lands']);
    if (!(assume.volleyLands >= 0 && assume.volleyLands <= 1)) die('--volley-lands needs 0..1 (the share of a volley thrown around you that reaches the target)');
  }
  // Spark Surge: pressed whenever its gauge is full, and/or one Spark Cube at
  // the pull. Neither is in a number unless asked (engine.mjs DEFAULT_ASSUME;
  // `bench audit` says why).
  if (args.flags['spark-surge']) assume.sparkSurge = true;
  if (args.flags['spark-cube']) assume.sparkCube = true;
  if (args.flags['swing-floor'] != null && args.flags['swing-floor'] !== true) {
    assume.swingFloor = Number(args.flags['swing-floor']);
    if (!Number.isFinite(assume.swingFloor) || assume.swingFloor < 0) die('--swing-floor needs a number of seconds');
  }
  // The frame rate the hero is played at: a cast holds the hero 1.5 frames
  // past its authored span (damage.mjs `frameCost`, and `stepLate` where a
  // step's clock ends the hold). Default 60 (engine.mjs
  // DEFAULT_ASSUME); 0 prices the authored clock alone. Saved with the build
  // like the fervor scope: a file written at one rate is re-read at it.
  if (Number.isFinite(env.fps) && env.fps >= 0) assume.fps = env.fps;
  if (args.flags.fps != null) {
    if (args.flags.fps === true) die('--fps needs a value (frames a second, 0 for none)');
    assume.fps = Number(args.flags.fps);
    if (!Number.isFinite(assume.fps) || assume.fps < 0) die('--fps needs a number of frames a second (0 for the authored clock alone)');
  }

  // The fight the numbers are computed over. Every one of these is an input,
  // never a derived number, and each is recorded in --json so a result can be
  // re-derived: a dps figure with no fight length and no target count behind it
  // is not comparable to anything, least of all to an in-game meter.
  const numFlag = (name, fallback, { integer = false } = {}) => {
    // A bare `--fight` with no value is a typo, not a request for the default.
    if (args.flags[name] === true) die(`--${name} needs a value`);
    const raw = args.flags[name] !== undefined ? args.flags[name] : (env[name] ?? fallback);
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) die(`--${name} needs a positive number`);
    // Rounding after validating let `--fights 0.4` pass and then write `0` into
    // an envelope the tool refuses to read back.
    if (integer && !Number.isInteger(v)) die(`--${name} needs a whole number, not ${raw}`);
    return v;
  };
  const fight = {
    seconds: numFlag('fight', 200),
    count: numFlag('fights', 1, { integer: true }),
    // With one fight, the timelines a cooldown handed back, or a status
    // applied, at a chance is rolled over, and the crits a pool eats (sim.mjs
    // "THE COOLDOWNS HANDED BACK ON A ROLL", "THE APPLICATIONS LANDED ON A
    // ROLL", "THE POOLS A CRIT FEEDS"); 1 hands it out evenly spaced on a
    // running credit. Kebab on the command line and
    // camelCase in the envelope, so the saved value is the fallback, as
    // targetHealth's is below.
    giveBackFights: numFlag('give-back-fights',
      typeof env.giveBackFights === 'number' ? env.giveBackFights : GIVE_BACK_FIGHTS, { integer: true }),
    targets: numFlag('targets', 1),
    // A PERCENT on the way in, because that is the number the game prints and
    // the number a player says out loud - "under 35%" is how the rune's own
    // tooltip reads. The engine wants the ratio the scripts compare against,
    // so it is divided here and nowhere else.
    targetHealth: (() => {
      // `numFlag` looks a saved default up in the envelope under the FLAG's own
      // name, and every other fight field is spelled the same in both places.
      // This one is not - the flag is kebab, the envelope is camelCase like the
      // rest of its keys - so the saved value is handed in as the fallback
      // explicitly. Without it `--build` would silently re-run a 35% envelope
      // at full health and report different numbers for the same file.
      const pct = numFlag('target-health',
        typeof env.targetHealth === 'number' ? env.targetHealth * 100 : 100);
      if (pct > 100) die('--target-health is a percent of the target\'s health, so it cannot exceed 100');
      return pct / 100;
    })(),
    // 0 is legal here and means "no lookahead", so it cannot go through numFlag.
    lookahead: (() => {
      if (args.flags.lookahead === true) die('--lookahead needs a value');
      const raw = args.flags.lookahead ?? env.lookahead ?? DEFAULT_LOOKAHEAD;
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0) die('--lookahead needs a number of seconds, or 0 to turn it off');
      return v;
    })(),
  };
  const engine = createEngine({
    game: typeof args.flags.game === 'string' ? args.flags.game : undefined,
    assume, fight,
    // How many of the class-skill bar's slots you get. Not in the data - see
    // CLASS_SKILL_SLOTS in skills.mjs - so it is overridable rather than fixed.
    classSkillSlots: args.flags['class-skills'] != null && args.flags['class-skills'] !== true
      ? Number(args.flags['class-skills']) : undefined,
  });

  // The two hashes travel with every export precisely so a build assembled
  // against different numbers is rejectable rather than silently re-scored.
  if (saved?.envelope?.cdbSha && saved.envelope.cdbSha !== engine.meta.cdbSha) {
    console.error(f.warn(`note: ${saved.path} was written against cdb ${saved.envelope.cdbSha.slice(0, 8)}, ` +
      `this game is ${engine.meta.cdbSha.slice(0, 8)} - the numbers will not match that run`));
  }

  const level = Number(from('level', 'level', engine.ctx.consts.maxLevel));
  if (!Number.isFinite(level) || level < 1) die('--level needs a positive number');
  // Spark Surge asked for and not read on this install is refused: the asked
  // number would be the plain one, under a sentence saying it was priced.
  { const no = engine.plan.sparkSurgeRefusal({ class: null, level }, assume); if (no) die(no); }
  if (level > engine.ctx.consts.maxLevel) {
    console.error(f.warn(`note: --level ${level} is above this build's MaxLevel of ${engine.ctx.consts.maxLevel}; curves extrapolate`));
  }
  const starsFlag = from('stars', 'stars', 'max');
  const stars = starsFlag === 'max' ? 'max' : Number(starsFlag);
  if (stars !== 'max' && !Number.isFinite(stars)) die("--stars needs a number or 'max'");
  const rarities = typeof args.flags.rarity === 'string'
    ? new Set(args.flags.rarity.split(',').map((r) => resolve(r, engine.cdb.lines('rarity').map((x) => x.id), 'rarity')))
    : null;
  const goal = String(from('goal', 'goal', 'dps'));
  if (!GOALS.includes(goal)) die(`--goal must be one of ${GOALS.join(', ')}`);
  // Default to a boss rather than to `Armor_ExpectedReduction`: the authored
  // boss intent is 0.40 against that constant's 0.25, which understates
  // penetration against the content anyone actually gears for. The boss also
  // stands at YOUR level - it used to be Ratsar under a fitted level of 6.9,
  // which froze the pool at 1,177 and left the default mitigating less than
  // world trash. See `bench targets`.
  //
  // An envelope written by this version records the target NAME, with its
  // mode when it has one ("Ratsar@heroic"). One written by an older version
  // recorded only the label ("named boss (Ratsar: 0.4/0.4)"), so the unit id
  // is recovered from the parentheses rather than failing.
  const savedTarget = typeof env.target === 'string'
    ? (/^[A-Za-z0-9_]+(?:@[a-z]+)?$/.test(env.target) ? env.target : (/\(([A-Za-z0-9_]+):/.exec(env.target)?.[1] ?? null))
    : null;
  const targetName = String(args.flags.target ?? savedTarget ?? 'boss');
  // The level the target STANDS at, when it is not the one the target name
  // already implies. The resist pool is built at the target's level and the
  // divisor at the striker's - two dials, and "authored 0.40" is only 40%
  // when they agree. Left unset, a shortcut stands at your level, a unit id
  // at its row's, and `@veteran` / `@heroic` / `@scaled` where those put it
  // (combat.foe has the reads). An envelope that recorded one (`sheet --json`)
  // stands it there again, as a default like the target's name.
  const targetLevel = args.flags['target-level'] != null && args.flags['target-level'] !== true
    ? Number(args.flags['target-level']) : (Number.isFinite(env.targetLevel) && env.targetLevel > 0 ? env.targetLevel : null);
  if (targetLevel !== null && !(Number.isFinite(targetLevel) && targetLevel > 0)) {
    die('--target-level needs a positive number');
  }
  const rank = Number(from('rank', 'rank', engine.ctx.consts.weaponSkillMaxRank));
  // The character's own ranks for the weapons that are not at --rank
  // (engine.mjs `opts.weaponRanks`, damage.mjs `rankOf`). A saved build's
  // are its default, as its --rank is; a typed --weapon-rank replaces them.
  {
    const typed = args.repeated['weapon-rank'] ?? [];
    if (typed.includes(true)) die('--weapon-rank needs <item or skill>=<rank>, e.g. --weapon-rank Crescent_Dance=1');
    const pins = typed.length ? weaponRanksOf(engine, typed)
      : env.weaponRanks && typeof env.weaponRanks === 'object' ? env.weaponRanks : null;
    if (pins && Object.keys(pins).length) engine.opts.weaponRanks = pins;
  }
  const mix = Number(from('mix', 'mix', 0.5));
  const exPattern = args.flags['include-all'] ? null
    : (typeof args.flags.exclude === 'string' ? args.flags.exclude : DEFAULT_EXCLUDE);
  let exclude = null;
  if (exPattern) {
    try { exclude = new RegExp(exPattern); } catch (e) { die(`--exclude is not a valid regex: ${e.message}`); }
  }
  // --include-all also re-admits the rows nothing in this install hands out
  // (sources.mjs). Set once on the catalog, so every candidate list agrees.
  engine.cat.setIncludeUnreleased(!!args.flags['include-all']);
  // Which infusions a search may hand out, and what the bonus roll of a piece
  // nobody owns is taken to be. Both describe the RUN, so they sit on the
  // engine's options beside the fight - optimize() reads them from there -
  // and an envelope's recorded choice is the default, like every other
  // setting.
  {
    const savedSearch = env.infusionSearch ?? null;
    const flag = args.flags.infusions;
    if (flag === true) die('--infusions needs a value: learnable, all, none, or a comma-separated list of infusions');
    if (flag != null) {
      const v = String(flag);
      if (/^all$/i.test(v)) engine.opts.infusions = [...engine.cat.infusions.keys()];
      else if (/^none$/i.test(v)) engine.opts.infusions = [];
      else if (!/^learnable$/i.test(v)) {
        engine.opts.infusions = v.split(',').map((x) => resolveInfusion(engine.cat, x.trim()));
      }
    } else if (Array.isArray(savedSearch?.offered)) {
      engine.opts.infusions = savedSearch.offered.filter((id) => engine.cat.infusions.has(id));
    }
    const st = args.flags['infusion-stat'];
    if (st === true) die('--infusion-stat needs a value: none, best, or a rating (CritChance, Fervor, ArmorPenetration, SpellPenetration)');
    if (st != null) {
      const v = String(st);
      if (/^(none|best)$/i.test(v)) engine.opts.infusionStat = v.toLowerCase();
      else {
        const all = [...new Set((engine.cdb.byId('aptitude').get('InfusionBonus')?.atbScaling ?? []).map((e) => e.endAtb))];
        if (!all.length) die('--infusion-stat: this build of the game has no infusion bonus ratings');
        engine.opts.infusionStat = resolve(v.replace(/Rating$/i, ''), all.map((a) => a.replace(/Rating$/, '')),
          'infusion bonus rating') + 'Rating';
      }
    } else if (typeof savedSearch?.stat === 'string') {
      engine.opts.infusionStat = savedSearch.stat;
    }
  }
  const talentPoints = talentPointsFlag(args);
  const rarityCap = typeof args.flags[`rarity-cap`] === 'string'
    ? resolve(args.flags[`rarity-cap`], engine.cat.cdb.lines('rarity').map((r) => r.id), 'rarity')
    : null;
  // A named stat profile stands in place of the armour, so a weapon or a
  // rotation can be compared at a fixed corner of the stat space instead of
  // against whatever the gear search converged on. See `bench profiles`.
  let profile = null;
  if (args.flags.profile != null || env.profile != null) {
    const raw = args.flags.profile === true ? null : (args.flags.profile ?? env.profile);
    if (!raw) die('--profile needs a name; `bench profiles` lists them');
    profile = resolve(String(raw), engine.profiles.list().map((p) => p.id), 'profile');
  }
  // The rig is hardcoded at 50/100 and both numbers are overridable, because
  // "does the answer change at a different level of gear" is the next question
  // anyone asks after "does it change with the repartition".
  const profileValues = {};
  for (const [flag, key] of [['profile-base', 'base'], ['profile-peak', 'peak']]) {
    if (args.flags[flag] == null || args.flags[flag] === true) continue;
    const v = Number(args.flags[flag]);
    if (!Number.isFinite(v) || v < 0) die(`--${flag} needs a number of stat points, zero or more`);
    profileValues[key] = v;
  }
  // An AUTHORED rotation, played as authored instead of the derived order and
  // the lookahead. The file is the APL shape `bench rotation --json` writes -
  // {entries: [{skill, cond}], excluded} - or, hand-written, a bare array of
  // skill ids / {skill} objects, which becomes a plain priority list. Skills
  // not on the list are never pressed; that is what "authored" means.
  //
  // WHERE THE FILE KEEPS IT. `bench rotation --json` writes an envelope - the
  // kit under `build`, the rotation under `rotation` - and this reader took
  // `raw.apl ?? raw`, so the one file the help names ("the file bench rotation
  // --json writes") was refused as "not a rotation". Both keys are read.
  const asApl = (x) => {
    let apl = x;
    if (Array.isArray(apl)) {
      apl = {
        entries: apl.map((e) => (typeof e === 'string' ? { skill: e, cond: { kind: 'always' } }
          : { skill: e?.skill, cond: e?.cond ?? { kind: 'always' } })),
        excluded: [],
      };
    }
    return Array.isArray(apl?.entries) && apl.entries.every((e) => typeof e?.skill === 'string') ? apl : null;
  };
  const said = (apl) => `${apl.entries.length} line${apl.entries.length === 1 ? '' : 's'}, walked top to bottom and the first that is ready pressed; `
    + 'a skill with no line is never pressed';
  let policy = null, policyNote = null, policyApl = null;
  if (typeof args.flags['rotation-file'] === 'string') {
    const file = args.flags['rotation-file'];
    let text;
    try { text = readFileSync(file, 'utf8'); } catch (e) { die(`${file}: ${e.message}`); }
    // JSON (what bench rotation --json writes) or a HAND-WRITTEN list
    // (rotation.mjs parseAplText): a line a press, highest first, `<skill id>`
    // or `<skill id> if <condition> & ...`. A text list with any line it cannot
    // read is not played: read wrong, it is another rotation under its name.
    let apl = null;
    if (/^\s*[[{]/.test(text)) {
      let raw;
      try { raw = JSON.parse(text); } catch (e) { die(`${file}: ${e.message}`); }
      apl = asApl(raw?.apl ?? raw?.rotation ?? raw);
    } else {
      const got = parseAplText(text);
      if (got.problems.length) {
        die(`${file}: not played - ${got.problems.length} line${got.problems.length === 1 ? '' : 's'} it cannot read:\n`
          + got.problems.map((p) => `  line ${p.line}: ${p.why}`).join('\n'));
      }
      apl = got.apl;
      // A status a condition names that the data has no status of can never
      // stand: the line is dead, and a typo would say nothing.
      const named = new Set(apl.entries.flatMap((e) => (e.cond.kind === 'and' ? e.cond.all : [e.cond]))
        .filter((c) => ['buff', 'debuff', 'remains', 'stacks'].includes(c.kind)).map((c) => c.id));
      const notStatus = [...named].filter((id) => !engine.cdb?.byId?.('skill')?.get(id)?.props?.status);
      // ...and a cooldown or a prayer asked of by an id that is no skill, the same.
      const asked = new Set(apl.entries.flatMap((e) => (e.cond.kind === 'and' ? e.cond.all : [e.cond]))
        .filter((c) => ['ready', 'holding', 'cd'].includes(c.kind)).map((c) => c.id));
      const notSkill = [...asked].filter((id) => !engine.cdb?.byId?.('skill')?.get(id));
      if (notSkill.length && engine.cdb?.byId) {
        die(`${file}: not played - ${notSkill.join(', ')} ${notSkill.length === 1 ? 'is' : 'are'} not a skill in the data, so a condition on ${notSkill.length === 1 ? 'it' : 'them'} could never hold`);
      }
      if (notStatus.length && engine.cdb?.byId) {
        die(`${file}: not played - ${notStatus.join(', ')} ${notStatus.length === 1 ? 'is' : 'are'} not a status in the data, so a condition on ${notStatus.length === 1 ? 'it' : 'them'} could never hold`);
      }
    }
    if (!apl) {
      die(`${file}: not a rotation - expected the file bench rotation --json writes, {entries:[{skill,...}]}, ["Skill_A", ...] or a text list (a line a press: <skill id> [if <condition> & ...])`);
    }
    policyApl = apl;
    policy = makePolicy(apl);
    policyApl = apl;
    policyNote = `authored: the rotation in ${args.flags['rotation-file']} - ${said(apl)}`;
  }
  // THE ROTATION SAVED WITH A BUILD. The envelope `bench rotation --json`
  // writes says what its kit scored UNDER ITS ROTATION (metrics.dps), and
  // `sheet --build` of that file priced the kit under the derived order
  // instead - 210.5 for an envelope that says 225.4 - with nothing said.
  // Handed on here for the one command that re-prices a saved build as it
  // stands (`sheet`); a search is NOT handed it, because an authored list
  // ("a skill with no line is never pressed") changes what a search scores.
  const savedApl = !policy && saved?.envelope ? asApl(saved.envelope.rotation ?? null) : null;
  return {
    engine, stars, rarities, goal, targetName, targetLevel, rank, mix, exclude, rarityCap, talentPoints, policy, policyNote,
    // The authored rotation itself, for a record of what the run played
    // (bench layouts writes it into every pair file).
    policyApl,
    savedRotation: savedApl?.entries.length ? { apl: savedApl, path: saved.path, said: said(savedApl) } : null,
    saved, fight, numFlag, profile, profileValues,
    // A bare loadout carries its own level, and the foe, the rating->percent
    // conversions and the candidate list all have to agree with it. Reporting a
    // level-10 character against a level-25 foe mixed two levels in one page.
    level: (args.flags.level == null && env.level == null && saved?.loadout?.level > 0)
      ? saved.loadout.level : level,
    // On by default: a WEAPON's rarity is rolled at drop, so a Rare-authored
    // sword that can land Epic or Legendary should be on the table (gear never
    // rolls one - see catalog.attainableRarities). --no-rarity-roll pins every
    // weapon to the rarity the CDB authors it at. It round-trips like everything
    // else: an envelope written with --no-rarity-roll re-reads that way.
    rarityRoll: args.flags['no-rarity-roll'] ? false : (env.rarityRoll ?? true),
    // A saved blend must not outrank a typed --goal. It used to: re-reading an
    // envelope written with --weight and passing --goal ehp still optimised the
    // saved dps blend, and no flag could clear it.
    weights: parseWeights(args)
      ?? (args.flags.goal !== undefined ? null : (env.weights ?? null)),
  };
}

function loadBuild(args, engine, level, saved = null) {
  const file = saved ?? readBuildFile(args);
  if (file) {
    const raw = file.loadout;
    // Deep enough to be independent of the parsed file: every one of these is
    // mutated by the pin layer and by the search.
    return {
      ...raw,
      // An explicit --level re-levels a saved build; otherwise it keeps its own.
      level: args.flags.level != null ? level : (raw.level ?? level),
      gear: Object.fromEntries(Object.entries(raw.gear ?? {}).map(([k, v]) => [k, { ...v }])),
      augments: { ...(raw.augments ?? {}) },
      skills: Object.fromEntries(Object.entries(raw.skills ?? {}).map(([k, v]) => [k, [...v]])),
      runes: { ...(raw.runes ?? {}) },
      talents: { ...(raw.talents ?? {}) },
    };
  }
  const cls = args.flags.class;
  if (typeof cls !== 'string') {
    die(`--class is required. One of: ${engine.cat.classes.map((c) => c.unit).join(', ')}`);
  }
  return emptyLoadout(engine.cat, resolve(cls, engine.cat.classes.flatMap((c) => [c.unit, c.aptitude]), 'class'), level);
}

// --- commands --------------------------------------------------------------

/**
 * Every weapon, at several stat corners, and how much the answer moves between
 * them.
 *
 * This is the measurement the "search the rotation, then the gear" plan rests
 * on. If the ranking and the kit hold across corners, a weapon and its skills
 * are ONE decision that can be made once and held fixed while the gear is
 * searched. If they do not, the two are coupled and have to be searched
 * together - which is a far more expensive problem, and worth knowing before
 * building for it rather than after.
 */
function compareAcrossProfiles(s, args, profileIds) {
  const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
  const base = loadBuild(args, s.engine, s.level, s.saved);
  const cls = s.engine.cat.classes.find((c) => c.unit === base.class);
  const restarts = s.numFlag('restarts', 1, { integer: true });
  // (Each search of the sweep prices on worker threads, as `bench optimize`
  // does - --workers, 0 for this thread alone; its answer is the same.)
  const workers = workersFlag(args);
  const skills = s.engine.cdb.byId('skill');

  const seen = new Set();
  const weapons = [];
  for (const c of s.engine.cat.candidates('Slot_Weapon1', {
    aptitude: cls.aptitude, charLevel: s.level, rarities: s.rarities,
    exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
  })) {
    if (seen.has(c.item.id)) continue;
    seen.add(c.item.id);
    weapons.push(c);
  }

  const t0 = Date.now();
  const byProfile = new Map();
  let n = 0;
  for (const p of profileIds) {
    const rows = [];
    for (const c of weapons) {
      if (process.stderr.isTTY) {
        process.stderr.write(`\r  ${++n}/${profileIds.length * weapons.length} ${p} ${c.item.id}      `);
      }
      const loadout = {
        ...base, gear: {}, augments: {}, skills: {}, runes: {}, talents: {},
        profile: p, profileValues: s.profileValues,
      };
      loadout.gear.Slot_Weapon1 = {
        item: c.item.id, rarity: c.rarity, generic: c.generic ?? null,
        stars: s.stars === 'max' ? s.engine.cat.maxStars(c.item, c.rarity)
          : Math.min(s.stars, s.engine.cat.maxStars(c.item, c.rarity)),
      };
      const pinnedGear = new Set(s.engine.cat.combatSlots().map((x) => x.id));
      if (!args.flags['no-arsenal']) pinnedGear.delete('Slot_Weapon2');
      try {
        const r = optimize(s.engine, {
      policy: s.policy ?? null,
          loadout, pinnedGear, pinnedAug: new Set(), goal: s.goal, weights: s.weights, target,
          rank: s.rank, mix: s.mix, rarities: s.rarities, stars: s.stars,
          exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
          talentPoints: s.talentPoints, allowEmpty: true, restarts, workers,
        });
        rows.push({
          id: c.item.id,
          name: c.item.name ?? c.item.id,
          score: r.score,
          skills: (r.loadout.skills?.Slot_Weapon1 ?? []).slice().sort().join('+'),
          talents: Object.keys(r.loadout.talents ?? {}).sort().join('+'),
          runes: Object.entries(r.loadout.runes ?? {}).sort().map(([k, v]) => k + '=' + v).join(','),
        });
      } catch { /* a weapon this class cannot legally hold at this level */ }
    }
    rows.sort((a, b) => b.score - a.score);
    byProfile.set(p, rows);
  }
  if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(60) + '\r');

  console.log(f.header(s.engine, VERSION) + '\n');
  console.log(`${f.bold(base.class + ' ' + s.level)} - every mainhand at ${profileIds.length} stat corners, `
    + `by ${f.bold(s.goal)} vs ${target.name}`);
  console.log(f.dim(`${weapons.length} weapons x ${profileIds.length} profiles in `
    + `${((Date.now() - t0) / 1000).toFixed(1)}s   skills, talents and runes chosen per cell   `
    + 'no armour, no offhand, no augments\n'));

  // The reference ordering is the LAST corner asked for, so the columns read
  // left to right toward the one the table is sorted by.
  const ref = byProfile.get(profileIds[profileIds.length - 1]).map((r) => r.id);
  const cell = (p, id) => {
    const rows = byProfile.get(p);
    const i = rows.findIndex((r) => r.id === id);
    return i < 0 ? '-' : `#${i + 1} ${rows[i].score.toFixed(0)}`;
  };
  console.log(f.table(['WEAPON', ...profileIds],
    ref.map((id) => [
      byProfile.get(profileIds[0]).find((r) => r.id === id)?.name ?? id,
      ...profileIds.map((p) => cell(p, id)),
    ]), { align: [null, ...profileIds.map(() => 'r')] }));

  console.log('\n' + f.bold('HOW FAR THE ORDER MOVES') + f.dim(` - against ${profileIds[profileIds.length - 1]}`));
  console.log(f.table(['  PROFILE', 'WINNER', 'MEAN SHIFT', 'WORST'],
    profileIds.map((p) => {
      const rows = byProfile.get(p);
      let worst = 0, sum = 0;
      for (let i = 0; i < ref.length; i++) {
        const j = rows.findIndex((r) => r.id === ref[i]);
        if (j < 0) continue;
        worst = Math.max(worst, Math.abs(i - j));
        sum += Math.abs(i - j);
      }
      return ['  ' + p, rows[0]?.name ?? '-', (sum / Math.max(1, ref.length)).toFixed(2), String(worst)];
    }), { align: [null, null, 'r', 'r'] }));

  console.log('\n' + f.bold('AND WHETHER THE BUILD FOR ONE WEAPON MOVES WITH THE STATS'));
  console.log(f.table(['  WEAPON', 'SKILLS', 'TALENTS', 'RUNES'],
    ref.slice(0, 8).map((id) => {
      const per = profileIds.map((p) => byProfile.get(p).find((r) => r.id === id)).filter(Boolean);
      const distinct = (k) => new Set(per.map((r) => r[k])).size;
      const say = (nn) => (nn === 1 ? f.dim('same') : f.warn(`${nn} different`));
      return ['  ' + (byProfile.get(profileIds[0]).find((r) => r.id === id)?.name ?? id),
        say(distinct('skills')), say(distinct('talents')), say(distinct('runes'))];
    })));
  console.log('\n' + f.dim(
    'A column that reads `same` everywhere is a decision that does not depend on your gear,\n'
    + 'so it can be made once and held fixed while the gear is searched. One that moves has to\n'
    + 'be re-decided per stat corner - which is cheap, as long as you know it needs doing.'));
}

/**
 * Every ORDERED pair of weapons: what goes in the main hand and what goes in
 * the arsenal, both ways round.
 *
 * The pair is ordered and the model already says why: only the main hand grants
 * a base-attack chain and a combo, while the arsenal grants two CHOSEN skills
 * and `ceil(v * 0.4)` of its stats. So (A main, B arsenal) and (B main, A
 * arsenal) are different builds with different rotations, and on this data they
 * differ by up to 15% - which means a sweep that picks the arsenal greedily per
 * mainhand is answering a smaller question than the one being asked.
 *
 * Both weapon slots are PINNED in every cell. What is searched is everything
 * that hangs off them: the two main-hand skills, the two arsenal skills, four
 * class skills out of five, the runes on each, and the talent points the level
 * gives.
 */
function sweepWeaponPairs(s, args, top) {
  const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
  const base = loadBuild(args, s.engine, s.level, s.saved);
  const cls = s.engine.cat.classes.find((c) => c.unit === base.class);
  const restarts = s.numFlag('restarts', 1, { integer: true });
  // (Each search of the sweep prices on worker threads, as `bench optimize`
  // does - --workers, 0 for this thread alone; its answer is the same.)
  const workers = workersFlag(args);

  const seen = new Set();
  const weapons = [];
  for (const c of s.engine.cat.candidates('Slot_Weapon1', {
    aptitude: cls.aptitude, charLevel: s.level, rarities: s.rarities,
    exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
  })) {
    if (seen.has(c.item.id)) continue;
    seen.add(c.item.id);
    weapons.push(c);
  }
  const byId = new Map(weapons.map((w) => [w.item.id, w]));
  const nameOf = (id) => byId.get(id)?.item?.name ?? id;
  const gearFor = (id) => {
    const c = byId.get(id);
    return {
      item: id, rarity: c.rarity, generic: c.generic ?? null,
      stars: s.stars === 'max' ? s.engine.cat.maxStars(c.item, c.rarity)
        : Math.min(s.stars, s.engine.cat.maxStars(c.item, c.rarity)),
    };
  };

  let done = 0;
  const tick = (label) => {
    done++;
    if (process.stderr.isTTY) process.stderr.write(`\r  ${done} ${label}                    `);
  };
  function cell(mainId, arsId) {
    tick(`${mainId} / ${arsId ?? '-'}`);
    const loadout = {
      ...base, gear: {}, augments: {}, skills: {}, runes: {}, talents: {},
      profile: s.profile, profileValues: s.profileValues,
    };
    loadout.gear.Slot_Weapon1 = gearFor(mainId);
    if (arsId) loadout.gear.Slot_Weapon2 = gearFor(arsId);
    const pinnedGear = new Set(s.engine.cat.combatSlots().map((x) => x.id));
    try {
      const r = optimize(s.engine, {
      policy: s.policy ?? null,
        loadout, pinnedGear, pinnedAug: new Set(), goal: s.goal, weights: s.weights, target,
        rank: s.rank, mix: s.mix, rarities: s.rarities, stars: s.stars,
        exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
        talentPoints: s.talentPoints, allowEmpty: true, restarts, workers,
      });
      return {
        dps: r.score,
        mainSkills: r.loadout.skills?.Slot_Weapon1 ?? [],
        arsSkills: r.loadout.skills?.Slot_Weapon2 ?? [],
        classSkills: r.loadout.skills?.['class/ClassSkill'] ?? [],
        talents: Object.keys(r.loadout.talents ?? {}).sort().join('+'),
        runes: Object.entries(r.loadout.runes ?? {}).sort().map(([k, v]) => k + '=' + v).join(','),
      };
    } catch { return null; }
  }

  const t0 = Date.now();
  // One cheap pass with an empty arsenal decides which weapons are worth
  // pairing. A silent cap reads as "we tried everything", so the count of what
  // was dropped is printed rather than assumed away.
  const solo = [];
  for (const w of weapons) {
    const r = cell(w.item.id, null);
    if (r) solo.push({ id: w.item.id, ...r });
  }
  solo.sort((a, b) => b.dps - a.dps);
  const pool = solo.slice(0, Math.min(top, solo.length)).map((x) => x.id);

  const grid = new Map();  // `${main}|${ars}` -> cell
  for (const m of pool) {
    grid.set(`${m}|`, solo.find((x) => x.id === m));
    for (const a of pool) {
      if (a === m) continue;
      const r = cell(m, a);
      if (r) grid.set(`${m}|${a}`, r);
    }
  }
  if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(60) + '\r');

  console.log(f.header(s.engine, VERSION) + '\n');
  console.log(`${f.bold(base.class + ' ' + s.level)} - every ORDERED weapon pair, by ${f.bold(s.goal)} vs ${target.name}`);
  console.log(f.profileBlock(s.engine.profiles.resolve(s.profile, base.class, s.level, s.profileValues)));
  console.log(f.dim(`${done} cells in ${((Date.now() - t0) / 1000).toFixed(1)}s   `
    + `top ${pool.length} of ${weapons.length} weapons paired both ways`
    + (weapons.length > pool.length
      ? `   ${weapons.length - pool.length} dropped after the solo pass (--top to change)` : '')
    + `\nboth weapon slots pinned per cell; main-hand skills, arsenal skills, class skills, `
    + 'runes and talents searched inside it'));
  console.log('');

  // The matrix. Rows are the main hand, columns the arsenal - which is the
  // whole point, so the two triangles are not the same numbers.
  console.log(f.bold('MAIN HAND (row) x ARSENAL (column)'));
  console.log(f.table(['  MAIN', ...pool.map((a) => nameOf(a).slice(0, 11)), '(none)'],
    pool.map((m) => ['  ' + nameOf(m).slice(0, 26),
      ...pool.map((a) => (a === m ? f.dim('-') : (grid.get(`${m}|${a}`)?.dps.toFixed(0) ?? '-'))),
      f.dim(grid.get(`${m}|`)?.dps.toFixed(0) ?? '-')]),
    { align: [null, ...pool.map(() => 'r'), 'r'] }));

  // The pairs themselves, and what each one chose - which is the substrate a
  // rotation search runs over.
  const ranked = [...grid.entries()]
    .map(([k, v]) => ({ main: k.split('|')[0], ars: k.split('|')[1] || null, ...v }))
    .sort((a, b) => b.dps - a.dps);
  const skillName = (x) => ruleName(s.engine.cdb, x);
  console.log('\n' + f.bold('BEST PAIRINGS'));
  console.log(f.table([s.goal.toUpperCase(), 'MAIN HAND', 'MAIN SKILLS', 'ARSENAL', 'ARSENAL SKILLS', 'CLASS SKILLS'],
    ranked.slice(0, 12).map((r) => [
      r.dps.toFixed(1), nameOf(r.main), r.mainSkills.map(skillName).join(', '),
      r.ars ? nameOf(r.ars) : f.dim('(none)'), r.arsSkills.map(skillName).join(', '),
      r.classSkills.map(skillName).join(', '),
    ]), { align: ['r'] }));

  console.log('\n' + f.bold('AND HOW MUCH THE ORDER MATTERS'));
  const flips = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const ab = grid.get(`${pool[i]}|${pool[j]}`);
      const ba = grid.get(`${pool[j]}|${pool[i]}`);
      if (!ab || !ba) continue;
      const hi = Math.max(ab.dps, ba.dps);
      flips.push({
        a: pool[i], b: pool[j], ab: ab.dps, ba: ba.dps,
        gap: (Math.abs(ab.dps - ba.dps) / hi) * 100,
        sameKit: ab.talents === ba.talents && ab.runes === ba.runes
          && ab.classSkills.join('+') === ba.classSkills.join('+'),
      });
    }
  }
  flips.sort((a, b) => b.gap - a.gap);
  console.log(f.table(['  WEAPON A', 'WEAPON B', 'A MAIN', 'B MAIN', 'GAP', 'SAME KIT?'],
    flips.slice(0, 10).map((x) => ['  ' + nameOf(x.a).slice(0, 24), nameOf(x.b).slice(0, 24),
      x.ab.toFixed(1), x.ba.toFixed(1), x.gap.toFixed(1) + '%',
      x.sameKit ? f.dim('yes') : f.warn('no')]),
    { align: [null, null, 'r', 'r', 'r'] }));
  const mean = flips.reduce((t, x) => t + x.gap, 0) / Math.max(1, flips.length);
  console.log(f.dim(`\n  mean ${mean.toFixed(1)}%, worst ${(flips[0]?.gap ?? 0).toFixed(1)}% - `
    + 'so the pair is ordered, and a sweep that picks the arsenal greedily per mainhand\n'
    + '  is answering a smaller question. SAME KIT? says whether the two orders even want the\n'
    + '  same talents, runes and class skills; where it says no, they are different builds.'));
}

/**
 * Attach a named stat profile to a loadout, and take the armour off.
 *
 * A profile REPLACES the gear - that is the whole point of it - so leaving
 * armour on would double-count. The weapon slots stay live, because the weapon
 * is what grants the skills, sets WeaponPower, and is usually the thing being
 * compared; every other slot is pinned empty so no search can fill it.
 */
function applyProfile(s, loadout, pins) {
  if (!s.profile) return pins;
  loadout.profile = s.profile;
  loadout.profileValues = s.profileValues;
  const weapons = new Set(['Slot_Weapon1', 'Slot_Weapon2', 'Slot_OffhandWeapon']);
  for (const slot of s.engine.cat.combatSlots()) {
    if (weapons.has(slot.id)) continue;
    delete loadout.gear[slot.id];
    pins.pinnedGear.add(slot.id);
  }
  for (const k of Object.keys(loadout.augments ?? {})) {
    if (!weapons.has(k.split('/')[0])) delete loadout.augments[k];
  }
  return pins;
}

// There is no portable "open this URL", so it is one spawn per platform.
// Failing to open is not fatal: the address is already on stdout, and a
// headless or locked-down box simply has nobody to hand it to.
//
// ui/server.mjs's standalone block has the same helper and does not export it.
// Exporting it there deletes this copy.
function openBrowser(url) {
  const [cmd, argv] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    spawn(cmd, argv, { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* no opener on this box - the address is printed */
  }
}

// --- bench submit: what it reads and where it writes ------------------------
//
// A file `bench submit` packs - the fight's log, Wink's summary, an imported
// sheet - read whole, with the size asked first (oversizedImport): the
// submission's own caps (20 MB a log, 512 KB a sheet) are src/submit.mjs's,
// and say themselves; this only keeps a file far past them from dying in V8
// before either can. Sent under the file's base name - which the bundle
// never carries (its entries have fixed names) and the reports print.
function readSubmitPart(path, flag) {
  const tooBig = oversizedImport(path);
  if (tooBig) die(`${flag} ${tooBig}`);
  let data;
  let mtimeMs = null;
  try {
    data = readFileSync(path);
    mtimeMs = statSync(path).mtimeMs;
  } catch (e) {
    die(`${flag} ${path}: ${e.message}`);
  }
  return { name: basename(path), data, mtimeMs };
}

// Where a send's receipt is written: beside the zip it was saved as (its
// name with .receipt.json for .zip); else in the folder the bench keeps its
// receipts in, the UI's own - <FAREVER_BENCH_CACHE, or the bench's .cache>/
// submit-receipts/farever-bench-receipt-<id>.json - and not the current
// folder. Run from a clone of the bench that folder is the repository, and
// the receipt asks for the fight's deletion: `git add -A` published it, and
// anyone could then ask for that. The run prints where it went.
function submitReceiptPath(sub, zipPath) {
  if (zipPath) return `${zipPath.replace(/\.zip$/i, '')}.receipt.json`;
  const cache = process.env.FAREVER_BENCH_CACHE || join(fileURLToPath(new URL('..', import.meta.url)), '.cache');
  return join(cache, 'submit-receipts', `farever-bench-receipt-${sub.id}.json`);
}

// The receipt already standing at `path`, or null when nothing does. A
// receipt is the only way to ask for a sent fight's deletion, so a file there
// that is not this bundle's receipt is never written over: one of another
// submission would leave that one beyond its sender's reach. One saved
// before a send whose answer never came is most often the player's own
// earlier try at this very fight, and the way on is to send that bundle
// again as itself - so that is said before the other name for --zip.
function receiptStanding(path, sub) {
  if (!existsSync(path)) return null;
  let held;
  try {
    held = parseReceipt(readFileSync(path));
  } catch (e) {
    if (!(e instanceof SubmissionError)) throw e;
    die(`${path} is already there and is not a receipt the bench wrote, so it is not written over - give --zip another name, `
      + 'and the receipt goes beside it');
  }
  if (held.id !== sub.id) {
    die(`${path} is the receipt of another submission (${held.id.slice(0, 8)}), and how that one's deletion is asked for - it is not written over. `
      + (held.sentAt
        ? 'Give --zip another name, and the receipt goes beside it.'
        : `It was saved before a send whose answer never came: the same command with --receipt ${path} sends that bundle again as itself; `
          + '--zip with another name packs this one as a new submission, its receipt beside it.'));
  }
  return held;
}

// A receipt written to disk: receiptText's (which names the bundle's SHA-256,
// so --receipt builds that bundle again or refuses), readable by its owner
// alone. Anyone who can read it can ask for the fight's deletion, so the
// file is created 0600, and one already standing there (a receipt
// saved before the send, now answered) is put back to 0600 as well: a mode
// given to writeFileSync applies only to a file it creates. (On Windows the
// mode is the read-only bit and nothing more; the folder's own ACL is what
// keeps other accounts out, as it does for the UI's receipts.)
function writeReceipt(path, receipt) {
  writeFileSync(path, receiptText(receipt), { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* written, and its mode left as the system made it */ }
}

// A path that names a file - not a folder, and not nothing.
function isFileAt(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Wink's summary beside a timeline, read when the player named none: the
// <id>.json of an <id>.json.timeline, when that is a file. The player did not
// type it, so a read that fails is not their --summary failing: the summary
// is left out, and that is said, and the log goes alone. Null when there is
// none to read. Whether the log reader took it as this timeline's summary
// is known only once the bundle is built (see `submit`). Found and read as
// every reader of a log finds it (capture.mjs winkCompanion).
function besideSummary(logPath) {
  const side = winkCompanion(logPath);
  if (!side) return null;
  return { path: side.path, part: side.data ? { name: side.name, data: side.data, mtimeMs: side.mtimeMs } : null, why: side.why };
}

// Where --zip may write. Never over a file this run reads, nor a receipt -
// the one way to ask for a sent fight's deletion, and not in the zip, so a
// receipt written over is a fight whose deletion nobody can ask for - nor
// anything that is not a bundle the bench saved: `--zip mylog.jsonl`
// replaced the player's log with the zip and said "Saved". An earlier bundle
// may be replaced; its receipt, if it was sent, is a file of its own. The
// sentence, or null.
function zipTargetProblem(zipPath, inputs) {
  const key = (p) => {
    const full = resolvePath(p);
    return process.platform === 'win32' || process.platform === 'darwin' ? full.toLowerCase() : full;
  };
  for (const [what, path] of inputs) {
    if (typeof path === 'string' && key(path) === key(zipPath)) {
      return `--zip ${zipPath} is ${what}, and the bundle is not saved over it - give --zip another name`;
    }
  }
  let st;
  try {
    st = statSync(zipPath);
  } catch {
    return null;
  }
  const other = `${zipPath} is already there and is not a bundle the bench saved, so it is not written over - give --zip another name`;
  if (!st.isFile() || st.size > MAX_ZIP_BYTES) return other;
  let bytes;
  try {
    bytes = readFileSync(zipPath);
  } catch (e) {
    return `--zip ${zipPath}: ${e.message}`;
  }
  try {
    const held = parseReceipt(bytes);
    return `${zipPath} is the receipt of submission ${held.id.slice(0, 8)}, and how that one's deletion is asked for - the bundle is not saved over it; `
      + 'give --zip another name';
  } catch {
    /* not a receipt: is it a bundle? */
  }
  try {
    if (zipEntryProblem(readZipDirectory(bytes).map((d) => d.name)) === null) return null;
  } catch {
    /* not a zip at all */
  }
  return other;
}

// What `bench submit` reads, by the way it is asked. Anything else typed
// beside it was stored and never looked at - `--json out.json` wrote
// nothing and exited 0, `--check` checked nothing, `--delete` with a --pin
// beside it asked for a deletion and said nothing of the pin - so it is
// refused, as the command's own flags are refused on every other command
// (SUBMIT_ONLY).
const SUBMIT_READS = ['log', 'summary', 'import', 'note', 'keep-name', 'zip', 'send', 'incomplete', 'receipt', 'class', 'level', 'game', 'class-skills'];
// The flags that assemble a build the way `bench sheet` takes them. A build
// they state - and a build the bench saved (--build) - is the bench's own
// guess at the build, which proves nothing about the fight, and is not sent
// (src/submit.mjs refuses the same in a file --import is given): refused
// before anything is read, in src's headline. Beside --import, each would
// send another build than the one the file recorded. (--class and --level
// beside --import keep their meaning: the class and level of a file that
// carries none, and the class that vouches for the file's own.)
const SUBMIT_BUILD = ['pin', 'no-augment', 'skills', 'rune', 'talent', 'stars', 'rank', 'questlog', 'questlog-build'];
const NOT_EXPORTED = 'The build was not exported from the game.';
const GUESS = 'the bench\'s own guess at the build, which proves nothing about the fight';
const notExported = (why) => `${NOT_EXPORTED} ${why[0].toUpperCase()}${why.slice(1)}. `
  + 'Give the character sheet your in-game exporter wrote, or a modkit inventory dump: --import <file>.';

// The refusal for a flag `bench submit` would not read as it is asked, or
// null. Asked in main() before a questlog link is fetched, so that a refusal
// reaches nothing.
function submitUnread(args) {
  const typed = [
    ...Object.keys(args.flags).filter((flag) => args.flags[flag] != null),
    ...Object.keys(args.repeated).filter((flag) => (args.repeated[flag] ?? []).length),
  ];
  if (args.flags.delete != null) {
    const beside = typed.filter((flag) => flag !== 'delete');
    if (!beside.length) return null;
    return `--delete asks for the deletion of a fight sent earlier and builds nothing, so --${beside[0]} has nothing to do beside it: `
      + `bench submit --delete ${typeof args.flags.delete === 'string' ? args.flags.delete : '<receipt.json>'}`;
  }
  if (args.flags.build != null) {
    return notExported(`--build ${args.flags.build === true ? '<file>' : args.flags.build} is a build the bench saved - ${GUESS}`);
  }
  const unread = typed.filter((flag) => !SUBMIT_READS.includes(flag) && !SUBMIT_BUILD.includes(flag));
  if (unread.length) {
    return `--${unread[0]} is not read by \`bench submit\`, which would ignore it`
      + (unread[0] === 'json' ? ' - --zip saves the bundle, and its manifest.json is what it holds, as data.'
        : unread[0] === 'check' ? ' - bench import <file> --check checks a sheet or a log.'
          : ' - it packs the build and the fight as they are and prices nothing (bench sheet prices the build).');
  }
  if (args.flags.incomplete != null && args.flags.send == null) {
    return '--incomplete is read with --send only: it uploads a fight the bench found incomplete all the same, marked incomplete - '
      + 'bench submit <the same files> --send --incomplete';
  }
  const file = args.flags.import ?? null;
  const stated = typed.filter((flag) => SUBMIT_BUILD.includes(flag) || (file == null && (flag === 'class' || flag === 'level')));
  if (stated.length && file == null) return notExported(`a build typed with flags (--${stated[0]}) is ${GUESS}`);
  if (stated.length) {
    return `--import ${file === true ? '<file>' : file} is the build the fight was fought in, as its exporter recorded it, `
      + `and --${stated[0]} would send another - give the file alone (with --class and --level for a file that does not carry them)`;
  }
  return null;
}

// `bench talents --json`: the trees and the rules the table prints, as data -
// each node with what the model reads it as, what it waits on and what waits
// on it (the same reading as the table's), the points at the level asked, the
// tier thresholds and the rune coverage, with the game data they were read on.
function talentsJson(engine, classes, level) {
  const T = engine.talents;
  return {
    version: VERSION, cdbSha: engine.meta.cdbSha, bootSha: engine.meta.bootSha, level,
    classes: classes.map((c) => {
      const tree = T.treeFor(c.unit);
      const waitsOn = new Map();
      const neededBy = new Map();
      for (const n of tree.nodes) {
        for (const d of T.readableValue(n.skill, 1, { have: new Set([n.skill]) }).needs ?? []) {
          const owner = tree.nodes.find((x) => T.readableValue(x.skill, 1).granted?.includes(d.needs))
            ?? tree.nodes.find((x) => d.needs.startsWith(x.skill));
          if (!owner) continue;
          neededBy.set(owner.skill, [...(neededBy.get(owner.skill) ?? []), n.skill]);
          waitsOn.set(n.skill, owner.skill);
        }
      }
      return {
        unit: c.unit, points: T.pointsAt(level),
        nodes: tree.nodes.map((n) => {
          const v = T.readableValue(n.skill);
          return {
            skill: n.skill, name: n.name, tier: n.tier, branch: n.branch,
            readable: !!v.readable, kind: v.readable ? v.kind ?? null : null, hasScript: !!v.hasScript,
            waitsOn: waitsOn.get(n.skill) ?? null, neededBy: neededBy.get(n.skill) ?? [],
            affixes: v.affixes ?? [], buffs: v.buffs ?? [], effects: v.effects ?? [],
          };
        }),
      };
    }),
    rules: { thresholds: T.thresholds, unlockLevel: T.unlockLevel, pointsAtCap: T.defaultPointsAtCap },
    runes: T.runeCoverage(),
  };
}

const commands = {
  /**
   * The same character sheet the packaged desktop app shows, served out of this
   * process for the browser you already have. Needs Node and your own copy of
   * Farever and nothing else - no Chromium download, and no unsigned binary to
   * talk Windows into running - which is also the only way a Linux or macOS
   * player gets the UI at all.
   *
   * ui/server.mjs is imported HERE and nowhere else, dynamically: it pulls in
   * the icon service, the pak reader and the whole web tree, so a static import
   * would charge `bench rank` for a UI it never starts, and a copy of the bench
   * shipped without ui/ would fail before it could run a single command.
   */
  async ui(args) {
    if (args.flags.port === true) die('--port needs a number, or leave it out for any free port');
    const port = args.flags.port == null ? 0 : Number(args.flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      die('--port needs a whole number from 0 to 65535 (0, or nothing at all, takes any free one)');
    }
    if (args.flags.host === true) die('--host needs an address, e.g. --host 0.0.0.0');
    const host = typeof args.flags.host === 'string' ? args.flags.host : '127.0.0.1';
    if (args.flags.game === true) die('--game needs the path to your Farever install');

    // The engine's own answer to "where is Farever", and its own sentence when
    // there is none: requireGame prints what to do about it and stops, so a
    // missing install reads as a missing install rather than as a stack out of
    // the pak reader three imports later. An explicit --game is handed over
    // rather than left to findGame's default argv, which is this command line
    // and not the one it expects to parse.
    const game = requireGame(typeof args.flags.game === 'string' ? ['--game', args.flags.game] : []);

    let startServer;
    try {
      ({ startServer } = await import('../ui/server.mjs'));
    } catch (e) {
      if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
      die('ui/ is missing or incomplete in this copy, so there is no UI to serve.\n'
        + `  ${e.message}\n`
        + '  Every other command still works. The download that carries the UI is\n'
        + `  farever-bench-v${VERSION}.zip.`);
    }

    const benchRoot = fileURLToPath(new URL('..', import.meta.url));
    const live = await startServer({ benchRoot, host, port, game });

    // A wildcard bind is not an address anyone can open. The loopback one is,
    // and it is inside the wildcard.
    const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const url = `http://${shown.includes(':') ? `[${shown}]` : shown}:${live.port}/`;
    console.log(`farever-bench ${VERSION} ui on ${url}`);
    console.log(f.dim(`  reading ${game}`));
    // The line every other command prints under its header; this one has no
    // header, and the page it serves carries the same sentence.
    if (live.notice) console.log(f.warn(`  ${live.notice}`));
    // On the BOUND address, not the printed one: a wildcard bind prints as
    // loopback and is precisely the case worth warning about.
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
      console.log(f.warn(`  bound to ${host}, so anything that can reach this machine can read it`));
    }
    // ...and Send a fight is off there (ui/server.mjs submitOffFor), in the
    // server's own sentence: every /api/submit/ route answers 403 with it.
    if (live.submitOff) console.log(f.warn(`  ${live.submitOff}.`));
    if (args.flags.open) openBrowser(url);
    else console.log(f.dim('  (--open launches your browser for you)'));
    console.log(f.dim('  press Ctrl+C to stop'));
  },

  classes(args) {
    const { engine } = commonSetup(args);
    console.log(f.header(engine, VERSION, { priced: false }) + '\n');
    console.log(f.table(['CLASS', 'APTITUDE', 'PRIMARY', 'ARMOUR TARGET', 'RESOURCE'],
      engine.cat.classes.map((c) => {
        const apt = engine.cdb.byId('aptitude').get(c.aptitude);
        const primary = (apt.atbScaling ?? []).find((e) => (e.statGroup ?? 0) === 0)?.endAtb ?? '-';
        const unit = engine.cdb.byId('unit').get(c.unit);
        const res = (unit.stats ?? []).map((s) => s.attribute).filter((a) => /^Max(Rage|Spark|ComboPoint|Focus|SpecialEnergy)$/.test(a));
        return [c.unit, c.aptitude, primary, f.pct(apt.props?.armorReduction ?? 0, 0), res.join(', ') || f.dim('(prayer charges)')];
      })));
  },

  slots(args) {
    const { engine } = commonSetup(args);
    console.log(f.header(engine, VERSION, { priced: false }) + '\n');
    console.log(f.table(['SLOT', 'CATEGORY', 'STAT FACTOR', 'HOSTS AUGMENT', 'INFUSION'],
      engine.cat.combatSlots().map((s) => {
        const here = engine.cat.items.filter((i) => i.slots.includes(s.id) && !i.isAugment);
        const types = here.flatMap((i) => engine.cat.socketsFor(i));
        // How many of the slot's rows can carry an infusion - counted, so the
        // column follows whatever tier and type the next patch opens it to.
        const infusable = here.filter((i) => engine.cat.canInfuse(i)).length;
        return [f.short(s.id), s.category, s.affixFactor === 1 ? '' : f.warn('x' + s.affixFactor),
          [...new Set(types)].map((t) => t.replace(/^Augment/, '')).join(', ') || f.dim('-'),
          infusable ? `${infusable} of ${here.length} rows` : f.dim('-')];
      })));
    console.log('\n' + f.dim('Slot factor: Slot_Weapon2 (the arsenal weapon) contributes 40% of its stats.'));
    if (engine.cat.infusions.size) {
      const c = engine.cat;
      console.log(f.dim(`Infusion: ${c.infusionMinRarity} armour with a faction can carry one of ${c.infusions.size} set passives; `
        + `${c.infusionCaps.join(' / ')} pieces of the SAME one are its rank ${c.infusionCaps.map((_, i) => i + 1).join(' / ')}. `
        + 'Pin one with --pin <slot>=<item>~<infusion>[/<rating>][!].'));
    }
  },

  items(args) {
    const s = commonSetup(args);
    const loadout = loadBuild(args, s.engine, s.level, s.saved);
    const cls = classOf(s.engine.cat, loadout);
    const slotIds = s.engine.cat.combatSlots().map((x) => x.id);
    if (typeof args.flags.slot !== 'string') die(`--slot is required. One of: ${slotIds.map(f.short).join(', ')}`);
    const slot = resolve(args.flags.slot, slotIds, 'slot');
    // EVERY row, the withheld ones included and marked: this command is where
    // a player looks an item up, and one that silently is not there reads as a
    // bug. The search does not offer the marked rows unless --include-all.
    const list = s.engine.cat.candidates(slot, {
      aptitude: cls.aptitude, charLevel: s.level,
      rarities: s.rarities, exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
      talentPoints: s.talentPoints, includeUnreleased: true,
    });
    const { cat } = s.engine;
    // What the search holds back (catalog.mjs withheld: nothing hands it out,
    // a dev/test row, or no name and no source), each with its reason.
    const gone = new Map(list.map((c) => [c.item.id, cat.withheld(c.item)]).filter(([, w]) => w));
    const anyInfusable = list.some((c) => cat.canInfuse(c.item));
    const pricedAt = (item) => cat.instanceLevel(item, { charLevel: s.level });
    const anyRaised = list.some((c) => c.item.level != null && pricedAt(c.item) !== c.item.level);
    console.log(f.header(s.engine, VERSION, { priced: false }) + '\n');
    console.log(`${cls.unit} ${s.level} - ${f.short(slot)} - ${list.length} legal ` +
      `${s.rarityRoll ? '(item, rarity) pairs' : 'items'}\n`);
    console.log(f.table(['ITEM', 'NAME', 'RAR', 'ROLL', 'MAX UPG', 'LVL', 'FACTION', 'GIVES', 'SKILLS',
      ...(anyInfusable ? ['INFUSE'] : []), 'SOURCE'],
      list.map((c) => [
        c.item.id, c.item.name === c.item.id ? '' : c.item.name, c.rarity,
        // A share of the rarities this row can roll, its own included - the
        // three of a Rare weapon sum to 100%. Gear does not roll and shows none.
        c.chance != null ? f.pct(c.chance, 0) : '',
        cat.maxStars(c.item, c.rarity),
        // The level an unpinned piece of this row is PRICED at, with the
        // row's own beside it where the two differ: a weapon's or a worn
        // armour piece's authored level is a floor, not a pin
        // (catalog.mjs effectiveLevel), and the column used to print the
        // floor - `1` for the 48 Demon armour rows a level-25 build wears at
        // 25, `18` for breeches priced at 250.
        c.item.level == null ? f.dim('(scales)')
          : pricedAt(c.item) !== c.item.level ? `${pricedAt(c.item)} ${f.dim(`(row ${c.item.level})`)}` : c.item.level,
        c.item.faction ?? (c.generic ? f.warn(c.generic) : f.dim("-")),
        f.ratingGiven(cat, c.item, cls.aptitude, c.rarity, c.generic) ?? f.dim('-'),
        c.item.skills.length ? f.warn(String(c.item.skills.length)) : '',
        ...(anyInfusable ? [cat.canInfuse(c.item)
          ? cat.infusionBonusPool(c.item).map((p) => p.replace(/Rating$/, '')).join('/') : f.dim('-')] : []),
        // Where it comes from: a merchant and its price, loot, a recipe... or
        // why the search holds it back.
        sourceCell(cat, c.item, { charLevel: s.level, rarity: c.rarity }),
      ]), { align: [null, null, null, 'r', 'r', 'r'] }));
    if (anyRaised) {
      console.log(f.dim('\nLVL: the level an unpinned piece is priced at. "N (row n)": the row authors level n and the piece is priced at N - a weapon '
        + 'or worn armour as a drop at yours, its row level being a floor, a world-loot piece as one up to the top of the band '
        + 'world loot makes it in, or a piece every source of which makes it higher '
        + '(--drops authored prices a drop at n; --pin <slot>=<item>^n names one instance).'));
    }
    if (anyInfusable) {
      console.log(f.dim('\nINFUSE: the ratings the piece\'s infusion bonus can roll (the ones it does not already pay).'));
    }
    console.log(f.dim('\nSOURCE: where a piece comes from - a merchant and its price, loot, world loot, a faction\'s drop, a recipe, or "given" '
      + '(a reward or a kit). A merchant is named first only when its copy is the one priced here: a bought piece is made at its shop line\'s own level where the line names one, else at its row\'s, '
      + 'so where the row is priced at another level the other sources lead and the merchant follows with the level it makes the piece at '
      + '(inferred from the client\'s purchase code). `bench shops` lists every merchant and offer.'));
    if (gone.size) {
      console.log(f.warn(`\n${gone.size} row${gone.size === 1 ? '' : 's'} above ${gone.size === 1 ? 'is' : 'are'} held back, and the search does not `
        + 'offer them (--include-all does, and a --pin names one anyway):'));
      const byWhy = new Map();
      for (const [id, r] of gone) { if (!byWhy.has(r.why)) byWhy.set(r.why, []); byWhy.get(r.why).push(id); }
      for (const [why, ids] of byWhy) console.log(f.dim(`  ${ids.join(', ')}: ${why}`));
    }
  },

  /**
   * What can be bought, where, for how much - and every other way the install
   * hands an item out, as one record (sources.mjs acquisitionRecord): the
   * merchants and their offers, the currencies they ask for (the premium one
   * marked), and every shape of reference the search reads, a shape nobody
   * has reviewed flagged. --json writes the whole record, for whatever plans
   * a session that obtains gear.
   */
  shops(args) {
    const { engine } = commonSetup(args);
    const { cdb, cat } = engine;
    if (args.flags.branch === true) die('--branch needs a name: live, beta, or the Steam branch an install plays from (public-test-branch)');
    const branch = typeof args.flags.branch === 'string' ? args.flags.branch : null;
    const rec = acquisitionRecord(cdb, { branch });
    // Which build this is, as `bench update` and `bench sessions` say it:
    // Steam's record of an install, else a custody copy's own custody.json.
    const id = installIdentity(cdb.meta.game, { meta: cdb.meta });
    const install = { buildid: id.build ?? null, branch: id.branch ?? null, source: id.source ?? null, verdict: id.verdict, why: id.why };
    if (args.flags.json) {
      const doc = JSON.stringify({ install, ...rec }, null, 1);
      if (typeof args.flags.json === 'string') {
        writeFileSync(args.flags.json, doc);
        console.log(`the acquisition record -> ${args.flags.json}`);
      } else console.log(doc);
      return;
    }
    console.log(f.header(engine, VERSION) + '\n');
    // Which install, and which server the offers are judged for: the live one
    // unless --branch says otherwise, whatever branch the install came from.
    const rule = rec.branch.rule;
    const playsOn = install.branch && rule ? (rule.map[install.branch] ?? rule.otherwise) : null;
    console.log(`install    ${install.buildid ? `build ${install.buildid} from ${install.source === 'custody' ? 'a custody copy of' : "Steam's"} branch ${install.branch ?? '(not named)'}` : 'build unknown'} - ${install.verdict}`
      + (playsOn ? f.dim(` (it plays on the "${playsOn}" server, by ${rule.at})`) : ''));
    console.log(`judged for the "${rec.branch.server}" server` + (rec.branch.why ? f.warn(` - ${rec.branch.why}`)
      : rec.branch.server === 'live' && playsOn && playsOn !== 'live' ? f.dim(` - Beta-gated merchants are open on "${playsOn}": --branch ${install.branch} judges for it`) : ''));
    // Each store this record could not read, and what that leaves out of it:
    // level files parsed with a release status no rule judges keep their
    // shapes (WAYS TO OBTAIN) and nothing else.
    if (!rec.read.levels) {
      console.log(f.warn(`  ${rec.read.levelsWhy} - ${rec.read.parsed ? 'the level files\' merchants and gear are not in this record, only the ways their rows name items'
        : 'what that store holds is not in this record'}`));
    }
    if (!rec.read.code) console.log(f.warn(`  ${rec.read.codeWhy} - what that store holds is not in this record`));

    const premium = rec.currencies.filter((c) => c.premium);
    const priceWords = (o) => (o.price ? o.price.map((c) => `${c.amount} ${c.name ?? c.currency}${c.premium ? ' (premium)' : ''}`).join(' + ') + (o.defaultPrice ? f.dim(' (default)') : '')
      + (o.open && !o.spendable ? f.warn(' - not a budget') : '')
      : f.warn('not read'));
    const merchants = rec.merchants.slice().sort((a, b) => (b.open - a.open) || String(a.name ?? a.key).localeCompare(String(b.name ?? b.key)));
    const shut = merchants.filter((m) => !m.open);
    console.log('');
    console.log(f.bold(`MERCHANTS  ${merchants.length}`) + f.dim(`  ${merchants.length - shut.length} open, ${shut.length} shut or not placed`));
    if (merchants.length) {
      const currenciesOf = (key) => [...new Set(rec.offers.filter((o) => o.merchant === key).flatMap((o) => (o.price ?? []).map((c) => c.name ?? c.currency)))].join(', ');
      console.log(f.table(['MERCHANT', 'ROW', 'GATE', 'OFFERS', 'OPEN', 'PAID IN'],
        merchants.map((m) => [m.name ?? f.dim('(no name)'), m.key, !m.placed ? f.warn('not placed') : m.gate.open ? (m.gate.status ?? 'none') : f.warn(m.gate.status ?? '?'),
          String(m.offers), m.open ? String(m.open) : f.dim('0'), currenciesOf(m.key)]), { align: [null, null, null, 'r', 'r'] }));
    }

    // The combat gear on offer: what a session that buys gear plans from.
    // ...and an open merchant's later line for the same item, said to be one
    // the purchase never uses (a planner would otherwise take its terms).
    // Each offer names its merchant's row too (MERCHANTS' ROW, --json's
    // `merchant`): placements share a name and ask different prices - on
    // builds 25632706 and 26790459 the Guild Merchant sells Sword_Start for
    // 1000 Gold at element:WanderingMerchant_Npc_Azuram and for 2000 at
    // element:WanderingMerchant_Npc_Crimson.
    const gear = rec.offers.filter((o) => o.item in rec.items && (args.flags.all || o.open || (o.shadowed && o.placed && o.conditions.release.open)));
    console.log('');
    console.log(f.bold(`GEAR ON OFFER  ${gear.length}`) + f.dim(`  ${args.flags.all ? 'every offer of a stat-bearing row, shut ones included' : 'stat-bearing rows an open merchant sells (--all lists the shut ones too)'}`));
    if (gear.length) {
      console.log(f.table(['ITEM', 'NAME', 'RAR', 'ARRIVES AT', 'MERCHANT', 'ROW', 'PRICE', 'CONDITIONS'],
        gear.map((o) => {
          const it = cat.itemById.get(o.item);
          const conds = [o.conditions.reputation ? `${o.conditions.reputation.name} reputation ${o.conditions.reputation.level}` : '',
            o.conditions.unique ? 'one at a time (Unique)' : '', ...o.conditions.other.map((c) => f.warn(`${c} (not read)`)),
            o.open ? '' : o.shadowed ? f.warn('a later line: the purchase uses its first line for this item')
              : f.warn(o.why.replace(/^.*? sells it(, and that merchant is| in )/, ''))].filter(Boolean).join('; ');
          return [o.item, o.itemName === o.item ? '' : o.itemName, it?.rarity ?? cdb.byId('item').get(o.item)?.rarity ?? '',
            o.arrives.level ?? f.dim('none'), o.merchantName ?? f.dim('(no name)'), o.merchant, priceWords(o), conds];
        })));
    }
    console.log(f.dim('ARRIVES AT: the level a bought piece is made at - its shop line\'s own where the line names one, else its row\'s, and "none" where neither states one (the purchase then '
      + 'imports it with no level of its own); its loot record names the rarity Rare. Read off the client\'s copy of the purchase '
      + '(ent.Element.getBuyTransaction), not yet seen in a log.'));

    console.log('');
    console.log(f.bold(`CURRENCIES  ${rec.currencies.length}`));
    // What a planner may spend (acquisitionRecord `spendable`): earned in play
    // - a wallet the data states - and not premium, while the premium read
    // names a currency at all.
    for (const c of rec.currencies) {
      console.log(`  ${(c.name ?? c.id).padEnd(18)} ${c.id.padEnd(16)} ${String(c.offers).padStart(4)} offers  `
        + (c.premium ? f.warn(`PREMIUM - bought with money (${c.premiumBy.slice(0, 2).join(', ')}): never a budget`)
          : c.spendable ? f.dim('earned in play: spendable')
            : c.earned ? f.warn('earned in play, and not spendable while no currency is marked premium')
              : f.dim('no wallet in the data (an item asked for as a price): never a budget')));
    }
    if (!premium.length) console.log(f.warn(`  ${rec.read.premium.why}`));

    // Every way the install hands an item out: the shapes, and the ones
    // nobody has reviewed.
    const unreviewed = rec.shapes.filter((s) => !s.reviewed);
    console.log('');
    console.log(f.bold(`WAYS TO OBTAIN  ${rec.shapes.length} shapes of reference`) + (unreviewed.length ? f.warn(`  ${unreviewed.length} NOT REVIEWED`) : f.dim('  every one reviewed')));
    for (const s of args.flags.all ? rec.shapes : unreviewed) {
      console.log(`  ${s.reviewed ? ' ' : f.warn('!')} ${s.key}  ${f.dim(`${s.readAs}, ${s.ids} ${s.target === 'lootTable' ? 'tables' : 'items'}`)}`);
    }
    if (!args.flags.all) console.log(f.dim('  (--all lists every shape with what the search reads it as)'));
    if (unreviewed.length) {
      console.log(f.warn('  A shape not reviewed is read by a rule nobody has checked against the game\'s code for it: read what uses the column (or, for an undeclared type, what reads its rows), '
        + 'then list it in sources.mjs REVIEWED - until then every bench update routes it as model work.'));
    }
    const unreadCols = Object.entries(rec.offerColumns).filter(([, c]) => c.unread.length);
    for (const [sheet, c] of unreadCols) {
      console.log(f.dim(`  ${sheet}: ${c.unread.join(', ')} - in the data, and not read by the client's shop code this record was ported from`));
    }
  },

  /**
   * The sessions this build owes in game, planned (src/sessions.mjs): the
   * protocols of docs/protocols.json and the ledger's open in-game items,
   * each given a character (read off the capture's snapshots: the class is
   * the data's), what to wear and obtain and for how much, what to press on
   * whom and for how long, the rows that answer it and the `bench verify`
   * call that judges it - bosses first, the dummy optional. It reads and
   * prints; nothing in it sends input to the game.
   */
  async sessions(args) {
    if (args.flags.capture === true) die('--capture needs a file: a bench-probe log (its name alone is looked up in the install\'s hlx/logs folder)');
    const { engine } = commonSetup(args);
    const { cdb, cat } = engine;
    const game = cdb.meta.game;
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const identity = installIdentity(game, { meta: cdb.meta });
    const bosses = bossUnits(cdb);
    const rules = talentRules(cdb);

    // The characters: the capture's snapshots, and the modkit's dumps.
    const resolved = resolveCapture(game, typeof args.flags.capture === 'string' ? args.flags.capture : null);
    let snaps = [], sessionRows = [], captureName = null, captureWhy = null;
    if (resolved.exists) {
      const read = await snapshots(resolved.path);
      snaps = read.snapshots;
      sessionRows = read.sessionRows ?? [];
      captureName = basename(resolved.path);
    } else {
      captureWhy = resolved.defaulted ? 'no capture on this install (hlx/logs/bench-probe.csv): --capture <file> names one'
        : `no capture at ${resolved.path}`;
    }
    const boot = bootFacts(game);
    const bootBuild = identity.build ? { steamBuild: identity.build, branch: identity.branch } : null;
    // A snapshot is of this build when the boot it was written in is (the
    // probe writes one at every login, so it stands inside one boot).
    const eraOf = (s) => captureEra({ sessionRows, from: s.ts, to: s.ts, boot, bootSha: cdb.meta.bootSha, bootBuild }).onThisBuild;
    const dumps = [];
    for (const name of listCharacters(game)) {
      try {
        const d = readDump(game, name);
        const inv = d.inventory ?? {};
        const held = [...(inv.equipped ?? []), ...(inv.bags ?? []), ...(inv.bank ?? [])].map((x) => x?.kind).filter(Boolean);
        if (!(inv.equipped ?? []).length) continue;
        let date = null;
        try { date = statSync(join(game, `farever-inventory-${name}.json`)).mtime.toISOString().slice(0, 10); } catch { /* unstated */ }
        dumps.push({ name: d.character, unit: classFromRunes(cat, d.jobs?.runes ?? []), owns: held, date });
      } catch { /* a dump that cannot be read names no character */ }
    }
    const roster = rosterOf(snaps, { classOf: (s) => classFromSnapshot(cat, rules, s), eraOf, bosses, dumps });

    // What is owed: the ledger's open items, each premise on the data held to
    // this install (a row that moved since makes the item `moved`, and the
    // next --accept carries it); with no ledger, the server-only stubs the
    // accepted build cites are what the standing boss fights stand for.
    const worklog = loadWorklog(repoRoot);
    let owed = null, ledgerWhy = null, serverRules = [];
    if (worklog.error) ledgerWhy = `model/worklog.json is there and ${worklog.error}`;
    else if (!Object.keys(worklog.items ?? {}).length) ledgerWhy = 'no open item: model/worklog.json holds none (the next --accept writes what it leaves owed)';
    else {
      owed = owedItems(worklog, null).items.map((x) => {
        if (x.state !== 'open') return x;
        const moved = (x.premise ?? []).filter((p) => { const now = premiseHashOf(cdb, p.at); return now !== undefined && now !== p.hash; });
        return moved.length ? { ...x, state: 'moved', moved: moved.map((p) => p.at) } : x;
      });
    }
    if (!owed) {
      // One per function: a function cited at several findexes is one rule.
      serverRules = [...new Set(Object.values(loadFingerprint(repoRoot)?.citations ?? {}).filter((r) => r?.stub && r.qualified).map((r) => r.qualified))].sort();
    }
    // The bar verify holds a line to, where this tree's verify has one.
    const bar = (await import('../src/verify.mjs')).ACCURACY_BAR ?? null;
    const plan = planSessions({
      install: identity, protocols: loadProtocols(repoRoot), hashOf: (at) => premiseHashOf(cdb, at),
      roster, captureName, capturePath: captureName ? resolved.path : null, captureWhy, owed, ledgerWhy, serverRules,
      acquisition: acquisitionRecord(cdb, { branch: identity.branch ?? null }), rules, cat, cdb, bosses, bar, foeGating,
    });
    if (args.flags.json === true) { console.log(JSON.stringify(plan, null, 1)); return; }
    console.log(f.header(engine, VERSION, { priced: false }) + '\n');
    for (const line of summaryLines(plan, f)) console.log(line);
    if (typeof args.flags.json === 'string') {
      writeFileSync(args.flags.json, JSON.stringify(plan, null, 1));
      console.log(f.dim(`\nthe plan -> ${resolvePath(args.flags.json)}`));
    }
  },

  sheet(args) {
    const s = commonSetup(args);
    const loadout = loadBuild(args, s.engine, s.level, s.saved);
    const pins = applyProfile(s, loadout,
      applyPins(s.engine, loadout, args, { stars: s.stars, rarityRoll: s.rarityRoll, saved: s.saved }));
    const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
    // (`trace`: the fight writes down the list it walked and its first
    // timeline, press by press - src/played.mjs. A sheet always asks.)
    let ev = s.engine.evaluate(loadout, { target, rank: s.rank, mix: s.mix, goal: simGoalOf(s), policy: s.policy ?? null, trace: true });
    // A build saved with its rotation is priced under that rotation
    // (commonSetup, `savedRotation`) - while the kit is still the one it was
    // written for. A --pin or a --skills that takes a listed skill off the
    // bar leaves a list that would skip that line in silence and never press
    // what replaced it; then the derived order is played, and said.
    let authored = s.policyNote ?? null, rotationGone = null;
    if (!s.policy && s.savedRotation) {
      const held = new Set(ev.rotation.active.map((a) => a.prof.id));
      const gone = [...new Set(s.savedRotation.apl.entries.map((e) => e.skill))].filter((id) => !held.has(id));
      if (gone.length) {
        const nameOf = (id) => ruleName(s.engine.cdb, id);
        rotationGone = `the rotation saved in ${s.savedRotation.path} is NOT played: it presses ${gone.map(nameOf).join(', ')}, `
          + `which this build does not hold (a --pin or a --skills changed the kit it was written for). The derived order is played instead; `
          + `--rotation-file ${s.savedRotation.path} plays the saved list as it is, skipping those lines.`;
      } else {
        ev = s.engine.evaluate(loadout, { target, rank: s.rank, mix: s.mix, goal: simGoalOf(s), policy: makePolicy(s.savedRotation.apl), trace: true });
        authored = `saved: the rotation ${s.savedRotation.path} was written with - ${s.savedRotation.said} (--rotation-file <json> plays another)`;
      }
    }
    // --json: the build as priced, in the envelope optimize writes, with the
    // rotation it was priced under when that was an authored one - so `sheet
    // --build <file>` prices the same build the same way. A bare --json
    // prints it instead of the sheet.
    const playedApl = s.policyApl ?? (s.savedRotation && !rotationGone ? s.savedRotation.apl : null);
    // The list the fight walked and its first timeline (src/played.mjs), in
    // the --json and printed under the rotation.
    const played = playedOf(s.engine, ev, { apl: playedApl, file: s.policyApl ? args.flags['rotation-file'] : playedApl ? s.savedRotation.path : null });
    // --write-rotation <file>: the order this build played, as a hand-written
    // list (rotation.mjs aplText) to start one from - the authored list when
    // one was played, else the order the fight derived, read off the presses
    // it walks (a list pressing the first ready of them in that order).
    if (typeof args.flags['write-rotation'] === 'string') {
      let order = null;
      if (!playedApl) {
        s.engine.evaluate(loadout, {
          target, rank: s.rank, mix: s.mix, goal: simGoalOf(s),
          policy: (ctx) => { order ??= ctx.actives.map((a) => a.via ?? a.prof.id); return ctx.ready.length ? ctx.ready[0] : -1; },
        });
      }
      let apl = playedApl ?? derivedApl([...new Set(order ?? [])]);
      // ...with the weapon skill the fight kept for Chaincast (sim.mjs
      // `keepChoice`) pressed on Chaincast alone, at the top.
      const kept = playedApl ? null : ev.throughput.chainKept?.kept;
      const chainStatus = (ev.empowerments ?? []).find((e) => e.chainSpend?.status)?.chainSpend.status;
      if (kept && chainStatus) {
        apl = { ...apl, entries: [{ skill: kept, cond: { kind: 'buff', id: chainStatus, want: true } }, ...apl.entries.filter((e) => e.skill !== kept)] };
      }
      const nameOf = (id) => ruleName(s.engine.cdb, id);
      const header = [
        `farever-bench ${VERSION}, cdb ${String(s.engine.meta.cdbSha).slice(0, 8)}: ${playedApl ? 'the list played' : 'the order the fight derived'} for ${loadout.class ?? 'this build'}, ${ev.throughput.dps.toFixed(1)} dps`,
        'a line a press, highest first: <skill id> [if <condition> & <condition>]; a skill on no line is never pressed',
        ...apl.entries.map((e) => `  ${e.skill} = ${nameOf(e.skill)}`),
      ];
      writeFileSync(args.flags['write-rotation'], aplText(apl, { header }));
      console.error(`the rotation -> ${resolvePath(args.flags['write-rotation'])}`);
    }
    const asJson = args.flags.json == null ? null : {
      version: VERSION, cdbSha: s.engine.meta.cdbSha, bootSha: s.engine.meta.bootSha,
      goal: s.goal, weights: s.weights, target: s.targetName, targetLevel: s.targetLevel, targetLabel: target.name,
      fervorScope: s.engine.opts.assume.fervorScope,
      tickSource: s.engine.opts.assume.tickSource,
      fps: s.engine.opts.assume.fps,
      stars: s.stars, rank: s.rank, ...(s.engine.opts.weaponRanks ? { weaponRanks: s.engine.opts.weaponRanks } : {}), level: s.level, mix: s.mix, rarityRoll: s.rarityRoll,
      fight: s.fight.seconds, fights: s.fight.count, giveBackFights: s.fight.giveBackFights, targets: s.fight.targets, targetHealth: s.fight.targetHealth, lookahead: s.fight.lookahead,
      ...(s.profile ? { profile: s.profile, profileValues: s.profileValues } : {}),
      pinned: {
        gear: [...pins.pinnedGear], augments: [...pins.pinnedAug], skills: [...pins.pinnedSkills],
        infusions: [...pins.pinnedInfusion], runes: [...pins.pinnedRunes], talents: pins.pinnedTalents,
      },
      infusionSearch: { offered: s.engine.opts.infusions ?? null, stat: s.engine.opts.infusionStat ?? null },
      build: loadout,
      ...(playedApl ? { rotation: playedApl } : {}),
      infusions: ev.infusions,
      metrics: { dps: ev.throughput.dps, hps: ev.throughput.hps, sps: ev.throughput.sps, ehp: ev.survivability.ehp },
      // The list the fight walked and its first timeline, press by press
      // (src/played.mjs). Read by nothing that prices: --build plays a saved
      // list only from `rotation`.
      ...(played ? { priorityList: played.priorityList, timeline: played.timeline } : {}),
      sheet: Object.fromEntries(ev.sheet),
      unmodelled: ev.throughput.unmodelled,
      assumptions: s.engine.audit,
    };
    if (args.flags.json === true) { console.log(JSON.stringify(asJson, null, 2)); return; }
    if (asJson) writeFileSync(args.flags.json, JSON.stringify(asJson, null, 2));
    console.log(f.header(s.engine, VERSION) + '\n');
    if (ev.profile) console.log(f.profileBlock(ev.profile) + '\n');
    console.log(f.gearBlock(s.engine, loadout) + '\n');
    {
      const ib = (ev.infusions?.sets.length || ev.infusions?.pieces.length)
        ? f.infusionBlock(s.engine, loadout, ev, { verbose: true }) : null;
      if (ib) console.log(f.bold('INFUSION') + '\n' + ib + '\n');
    }
    if (s.engine.socketsOf(loadout).length) {
      console.log(f.bold('AUGMENTS'));
      console.log(f.augmentBlock(s.engine, loadout) + '\n');
    }
    if (s.engine.plan.pools(loadout).length) {
      console.log(f.bold('SKILLS'));

      console.log(f.skillsBlock(s.engine, loadout, ev, { pinnedSkills: pins.pinnedSkills }) + '\n');
    }
    console.log(f.sheetBlock(s.engine, ev, { level: s.level }));
    if (rotationGone) console.log(f.warn(rotationGone) + '\n');
    console.log(f.throughputBlock(s.engine, ev, { goal: s.goal, authored }) + '\n');
    if (played) console.log(playedLines(played, f).join('\n') + '\n');
    console.log(f.auditBlock(s.engine));
    if (asJson) console.log(f.dim(`\nwrote ${args.flags.json}`));
  },

  rank(args) {
    const s = commonSetup(args);
    const loadout = loadBuild(args, s.engine, s.level, s.saved);
    applyPins(s.engine, loadout, args, { stars: s.stars, rarityRoll: s.rarityRoll, saved: s.saved });
    const slotIds = s.engine.cat.combatSlots().map((x) => x.id);
    if (typeof args.flags.slot !== 'string') die(`--slot is required. One of: ${slotIds.map(f.short).join(', ')}`);
    const slot = resolve(args.flags.slot, slotIds, 'slot');
    const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
    const { rows, baseScore } = rankSlot(s.engine, loadout, slot, { ...s, target });
    // --json: every row, not the fifteen printed, and the build they were
    // ranked against with the settings - an envelope, so --build reads that
    // build back. A bare --json prints it instead of the table.
    const apt0 = classOf(s.engine.cat, loadout).aptitude;
    const asJson = args.flags.json == null ? null : {
      version: VERSION, cdbSha: s.engine.meta.cdbSha, bootSha: s.engine.meta.bootSha,
      slot, goal: s.goal, weights: s.weights, target: s.targetName, targetLevel: s.targetLevel, targetLabel: target.name,
      fervorScope: s.engine.opts.assume.fervorScope,
      tickSource: s.engine.opts.assume.tickSource,
      fps: s.engine.opts.assume.fps,
      stars: s.stars, rank: s.rank, ...(s.engine.opts.weaponRanks ? { weaponRanks: s.engine.opts.weaponRanks } : {}), level: s.level, mix: s.mix, rarityRoll: s.rarityRoll,
      fight: s.fight.seconds, fights: s.fight.count, giveBackFights: s.fight.giveBackFights, targets: s.fight.targets, targetHealth: s.fight.targetHealth, lookahead: s.fight.lookahead,
      baseScore,
      rows: rows.map(({ item, evaluation, ...rest }) => ({
        item: item.id, name: item.name ?? null, authoredRarity: item.rarity ?? null, faction: item.faction ?? null,
        gives: f.ratingGiven(s.engine.cat, item, apt0, rest.rarity, rest.generic), ...rest,
        metrics: { dps: evaluation.throughput.dps, hps: evaluation.throughput.hps, sps: evaluation.throughput.sps, ehp: evaluation.survivability.ehp },
      })),
      build: loadout,
    };
    if (args.flags.json === true) { console.log(JSON.stringify(asJson, null, 2)); return; }
    if (asJson) writeFileSync(args.flags.json, JSON.stringify(asJson, null, 2));
    console.log(f.header(s.engine, VERSION) + '\n');
    console.log(`${loadout.class} ${s.level} - ranking ${f.short(slot)} by ${f.bold(s.goal)} vs ${target.name}`);
    if (baseScore <= 1e-9) {
      console.log(f.dim(`the slot is empty in this build, so there is nothing to be relative to - showing absolute ${s.goal}`));
    }
    console.log('');
    const limit = args.flags.all ? rows.length : 15;
    const apt = classOf(s.engine.cat, loadout).aptitude;
    console.log(f.table(['', 'ITEM', 'RAR', 'ROLL', 'UPG', 'FACTION', 'GIVES', s.goal.toUpperCase(), 'DELTA', 'SOURCE'],
      rows.slice(0, limit).map((r) => [
        r.equipped ? f.bold('>') : '', r.item.id, r.rarity,
        r.chance != null && r.rarity !== r.item.rarity ? f.pct(r.chance, 0) : '',
        r.stars ? '*'.repeat(r.stars) : '',
        r.item.faction ?? (r.generic ? f.warn(r.generic) : f.dim('-')),
        f.ratingGiven(s.engine.cat, r.item, apt, r.rarity, r.generic) ?? f.dim('-'),
        f.num(r.score, 1),
        r.delta == null ? f.dim('-') : f.signedPct(r.delta),
        sourceCell(s.engine.cat, r.item, { charLevel: s.level, rarity: r.rarity }),
      ]), { align: [null, null, null, 'r', null, null, null, 'r', 'r'] }));
    if (rows.length > limit) console.log(f.dim(`\n... ${rows.length - limit} more (--all to see them)`));
    console.log(f.dim('\nSOURCE: where a piece comes from. A merchant is named first only when its copy is the one ranked here; '
      + 'otherwise it follows the other sources with the level it makes the piece at (inferred). `bench shops` lists every offer.'));
    // A row the search would not offer is ranked only when asked for: say so.
    const held = rows.slice(0, limit).filter((r) => s.engine.cat.withheld(r.item));
    if (held.length) {
      console.log(f.warn(`\n${held.length} of these ${held.length === 1 ? 'is' : 'are'} held back by default and ranked because --include-all takes them back: `
        + held.map((r) => `${r.item.id} (${s.engine.cat.withheld(r.item).why})`).join('; ')));
    }
    console.log('\n' + f.auditBlock(s.engine));
    if (asJson) console.log(f.dim(`\nwrote ${args.flags.json}`));
  },

  optimize(args) {
    const s = commonSetup(args);
    const loadout = loadBuild(args, s.engine, s.level, s.saved);
    const pins = applyProfile(s, loadout,
      applyPins(s.engine, loadout, args, { stars: s.stars, rarityRoll: s.rarityRoll, saved: s.saved }));
    const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
    // Validated like every other number: `--restarts abc` used to make the
    // search loop run zero times and surface as a null dereference inside
    // optimize() rather than as a message.
    const restarts = s.numFlag('restarts', 3, { integer: true });
    // The worker threads the search prices its builds on (src/evalpool.mjs):
    // one a core but this one, as free memory allows. The answer is the same
    // at any count - the workers only price, and the search decides as it
    // always did, in its own order - so 0 is the one-thread search, slower.
    const workers = workersFlag(args);

    const t0 = Date.now();
    // The search's progress on stderr - redrawn in place on a terminal, plain
    // lines off one - so a run of an hour says where it is (progress.mjs).
    // stdout, and the --json file, are the same with it as without.
    const progress = progressReporter({
      label: 'optimize', unit: s.weights || s.goal === 'mixed' ? 'score' : s.goal,
    });
    const res = optimize(s.engine, {
      policy: s.policy ?? null,
      loadout, ...pins, goal: s.goal, weights: s.weights, target,
      rank: s.rank, mix: s.mix, rarities: s.rarities, stars: s.stars,
      exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap, pinnedSkills: pins.pinnedSkills,
      talentPoints: s.talentPoints,
      allowEmpty: !args.flags['no-empty'], restarts,
      onProgress: progress.onProgress, workers,
      // The search as it ran before it searched its seeds over its own count
      // (--settle-seeds) and parted close pairs on their paired timelines at
      // the lower count (--settle-unpaired): both together are that search.
      settleSeeds: !!args.flags['settle-seeds'], settleUnpaired: !!args.flags['settle-unpaired'],
    });
    progress.finish(res);

    console.log(f.header(s.engine, VERSION) + '\n');
    const goalLabel = s.weights
      ? Object.entries(s.weights).map(([k, v]) => `${k}x${v}`).join(' + ')
      : s.goal;
    console.log(`${f.bold(loadout.class + ' ' + s.level)} - maximising ${f.bold(goalLabel)} vs ${target.name}`);
    console.log(f.dim(`upgrade stars: ${s.stars === 'max' ? 'max for rarity' : s.stars}   `
      + `weapon mastery: ${s.rank === s.engine.ctx.consts.weaponSkillMaxRank
        ? `rank ${s.rank}, fully mastered` : `rank ${s.rank}`}   ` +
      `rarities: ${s.rarities ? [...s.rarities].join('/') : 'all'}   ` +
      `drop-rarity: ${s.rarityRoll ? 'rolled' : 'as authored'}` +
      (s.exclude ? `   excluding /${s.exclude.source}/` : '')));
    if (pins.pinnedGear.size || pins.pinnedAug.size) {
      console.log(f.dim(`pinned: ${[...pins.pinnedGear].map(f.short).join(', ') || '-'}` +
        (pins.pinnedAug.size ? `   sockets: ${[...pins.pinnedAug].map((k) => k.replace(/Slot_|Augment/g, '')).join(', ')}` : '') +
        (pins.pinnedInfusion.size ? `   infusions: ${[...pins.pinnedInfusion].map(f.short).join(', ')}` : '')));
    }
    // What the candidate lists left out, and on what evidence - a filter you
    // cannot see is a filter you cannot check (catalog.mjs withheldLine: with
    // a store unread, that no other row could be shown to be unobtainable).
    if (!args.flags['include-all']) {
      const line = s.engine.cat.withheldLine();
      if (line) console.log(f.dim(line));
    }
    // ...and the pieces it never tried because another piece of the same
    // slot beats them on every line (catalog.mjs beatenOutright).
    if (res.beatenOutright?.length) {
      const bySlot = new Map();
      for (const b of res.beatenOutright) bySlot.set(b.slot, (bySlot.get(b.slot) ?? 0) + 1);
      console.log(f.dim(`beaten outright: ${res.beatenOutright.length} piece${res.beatenOutright.length === 1 ? '' : 's'} not tried, `
        + 'each paying no more on any line than another piece of its slot that the search tried ('
        + [...bySlot].map(([k, n]) => `${f.short(k)} ${n}`).join(', ') + '; the --json file names each and its beater)'));
    }
    // The seeds are not all random. After `--restarts` random ones, the search
    // starts once from each secondary rating the class can wear, with every
    // armour slot filled by a piece that pays it - see `themeSeeds`. Saying
    // which seed won is the interesting half: "the ArmorPenetration set" is a
    // statement about the build, and "restart 2" is not.
    // The running commentary and the assumption list are the tool explaining
    // ITSELF, which is worth reading once and not on every run. `--verbose`
    // brings back the search trace, the per-line notes, the rotation's own
    // reasoning, and the audit.
    const verbose = !!args.flags.verbose;
    const won = res.trace.reduce((b, x) => (x.score > b.score ? x : b)).restart;
    if (verbose) {
      console.log(f.dim(`${res.evaluations} distinct loadouts evaluated in ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
        `over ${res.trace.length} seeds (${restarts} random, ${res.trace.length - restarts} themed by rating) - ` +
        `best from ${typeof won === 'number' ? `restart ${won}` : `the ${won} set`}` +
        // ...and how many of them were priced again over more timelines, up
        // to the engine's count, where fewer could not tell two apart
        // (optimize.mjs SEARCH_GIVE_BACK_FIGHTS).
        (Object.keys(res.timelines?.raised ?? {}).length
          ? `; priced over ${res.timelines.search} timelines, and again over more where those could not tell two apart: `
            + Object.entries(res.timelines.raised).map(([k, n]) => `${n} over ${k}`).join(', ')
            + (res.timelines.parted
              ? `; ${res.timelines.parted} close pair${res.timelines.parted === 1 ? '' : 's'} told apart on their paired timelines at the lower count`
              : '')
          : '')));
    }
    console.log('');
    console.log(f.gearBlock(s.engine, res.loadout, {
      pinnedGear: pins.pinnedGear, indifferent: new Set(res.indifferent),
    }));
    if (verbose && res.indifferent.length) {
      console.log(f.dim(`  no effect: emptying ${res.indifferent.map(f.short).join(', ')} scores exactly the ` +
        `same for ${s.goal}.\n  The pick is the best of equals - a shield grants only armour, so a damage goal\n` +
        '  cannot tell one from another, or from none at all.'));
    }
    console.log('');
    {
      const ib = f.infusionBlock(s.engine, res.loadout, res.evaluation, { search: res.infusion, verbose });
      if (ib) console.log(f.bold('INFUSION') + '\n' + ib + '\n');
    }
    console.log(f.bold('AUGMENTS'));
    console.log(f.augmentBlock(s.engine, res.loadout, { pinnedAug: pins.pinnedAug }) + '\n');
    // A sigil the search would not offer, one line each, and why (optimize.mjs
    // `sigilWithheld`): a filter you cannot see is a filter you cannot check.
    for (const w of res.sigils?.withheld ?? []) console.log(f.dim(`  ${w.why}`));
    if (res.sigils?.withheld?.length) console.log('');
    if (res.talentAlloc) {
      console.log(f.bold('TALENTS'));
      console.log(f.talentBlock(s.engine, res.loadout, res.talentAlloc, res.talentCoverage,
        { verbose }) + '\n');
    }
    console.log(f.bold('SKILLS'));
    console.log(f.skillsBlock(s.engine, res.loadout, res.evaluation,
      { pinnedSkills: pins.pinnedSkills, verbose }) + '\n');
    console.log(f.runeBlock(s.engine, res.loadout, res.evaluation) + '\n');
    // The list the answer's fight walked and its first timeline (src/played.mjs).
    const played = playedOf(s.engine, res.evaluation, { apl: s.policyApl ?? null, file: s.policyApl ? args.flags['rotation-file'] : null });
    console.log(f.sheetBlock(s.engine, res.evaluation, { level: s.level }));
    console.log(f.damageBlock(res.evaluation) + '\n');
    if (verbose) {
      console.log(f.throughputBlock(s.engine, res.evaluation, { goal: s.goal, authored: s.policyNote ?? null }) + '\n');
      if (played) console.log(playedLines(played, f).join('\n') + '\n');
      // What the search bought over the seed, when the seed had anything in it.
      const seedScore = s.engine.makeScorer({ ...s, target, ref: res.reference }).scoreFrom(res.reference);
      if (seedScore > 0) {
        console.log(f.dim(`starting build scored ${f.num(seedScore, 2)}; this one scores ${f.num(res.score, 2)} ` +
          `(${f.signedPct(res.score / seedScore - 1)})`) + '\n');
      }
      console.log(f.auditBlock(s.engine));
    }

    if (typeof args.flags.json === 'string') {
      writeFileSync(args.flags.json, JSON.stringify({
        version: VERSION,
        cdbSha: s.engine.meta.cdbSha,
        bootSha: s.engine.meta.bootSha,
        // `target` is the name you can pass back to --target; `targetLabel` is
        // the sentence a reader needs. Recording only the label is what made
        // this file unreadable by the tool that wrote it.
        goal: s.goal, weights: s.weights,
        target: s.targetName, targetLabel: target.name,
        fervorScope: s.engine.opts.assume.fervorScope,
        tickSource: s.engine.opts.assume.tickSource,
        fps: s.engine.opts.assume.fps,
        stars: s.stars, rank: s.rank, ...(s.engine.opts.weaponRanks ? { weaponRanks: s.engine.opts.weaponRanks } : {}), level: s.level, mix: s.mix,
        rarityRoll: s.rarityRoll,
        fight: s.fight.seconds, fights: s.fight.count, giveBackFights: s.fight.giveBackFights, targets: s.fight.targets,
        targetHealth: s.fight.targetHealth,
        lookahead: s.fight.lookahead,
        pinned: {
          gear: [...pins.pinnedGear], augments: [...pins.pinnedAug], skills: [...pins.pinnedSkills],
          infusions: [...pins.pinnedInfusion],
          // The rune slots and the talent tree the run held (a --rune, a
          // --talent, an imported build's), so --build holds them again
          // rather than searching them anew.
          runes: [...pins.pinnedRunes], talents: pins.pinnedTalents,
        },
        // What the infusion search was allowed to do, so --build reproduces it.
        infusionSearch: { offered: res.infusion.offered, stat: res.infusion.statPolicy },
        // ...and the sigils it withheld from a socket it searched, with why,
        // and the talent trees it did not enter for their root's release gate.
        withheldSigils: res.sigils?.withheld ?? [],
        talentTreesNotEntered: res.talentAlloc?.notEntered ?? [],
        // ...and the pieces the candidate lists left out because another
        // piece of their slot beats them on every line: [{slot, item, by}].
        beatenOutright: res.beatenOutright ?? [],
        build: res.loadout,
        // The sets the build wears and each piece's bonus line, as the engine
        // attached them: {sets: [{id, name, pieces, slots, rank, title,
        // priced[], fought[], unpriced[]}], pieces: [{slot, item, infusion,
        // stat, value, lit, prismatic, pool[]}]} - `priced` is what of the set
        // is in the number, `fought` what each part came to in this fight.
        infusions: res.evaluation.infusions,
        metrics: {
          dps: res.evaluation.throughput.dps,
          hps: res.evaluation.throughput.hps,
          sps: res.evaluation.throughput.sps,
          ehp: res.evaluation.survivability.ehp,
        },
        // The list the answer's fight walked and its first timeline (src/played.mjs).
        ...(played ? { priorityList: played.priorityList, timeline: played.timeline } : {}),
        sheet: Object.fromEntries(res.evaluation.sheet),
        unmodelled: res.evaluation.throughput.unmodelled,
        assumptions: s.engine.audit,
      }, null, 2));
      console.log(f.dim(`\nwrote ${args.flags.json}`));
    }
  },

  rarity(args) {
    const s = commonSetup(args);
    const { cat } = s.engine;
    console.log(f.header(s.engine, VERSION, { priced: false }) + '\n');

    console.log(f.bold('WHAT THE DATA SAYS'));
    console.log(f.table(
      ['RARITY', 'FLAGS', 'iLVL', 'MAX UPG', ...['1-10', '11-30', '31-49', '50+'].map((b) => 'drop ' + b)],
      s.engine.cdb.lines('rarity').map((r) => [
        r.id,
        cat.cdb.flagNames('rarity', 'flags', r.flags).join(',') || f.dim('-'),
        r.props?.iLevelBonus != null ? '+' + r.props.iLevelBonus : f.dim('-'),
        r.props?.gearUpgrades ?? f.dim('-'),
        ...[[1, 10], [11, 30], [31, 49], [50, 10000]].map(([lo, hi]) => {
          const b = (r.props?.generationChance ?? []).find((x) => x.minLevel === lo && x.maxLevel === hi);
          return b ? (b.chance ? f.pct(b.chance, 0) : f.dim('0')) : f.dim('-');
        }),
      ]), { align: [null, null, 'r', 'r', 'r', 'r', 'r', 'r'] }));

    console.log('\n' + f.bold('CEILING PER SLOT') + f.dim(`   at level ${s.level}`));
    console.log(f.table(['SLOT', 'KIND', 'CEILING', 'REACHABLE HERE', 'DERIVED FROM'],
      cat.combatSlots().map((slot) => {
        const c = cat.rarityCeiling(slot.id);
        const sample = cat.candidates(slot.id, {
          aptitude: cat.classes[0].aptitude, charLevel: s.level, rarityRoll: true, exclude: s.exclude,
        });
        const seen = [...new Set(sample.map((x) => x.rarity))]
          .sort((a, b) => (cat.rarityOrder.get(a) ?? 0) - (cat.rarityOrder.get(b) ?? 0));
        const above = seen.filter((r) => (cat.rarityOrder.get(r) ?? 0) > (cat.rarityOrder.get(c.rarity) ?? 0));
        return [f.short(slot.id), cat.isWeaponSlot(slot.id) ? 'weapon' : 'gear',
          f.bold(c.rarity),
          seen.map((r) => (above.includes(r) ? f.warn(r + '*') : r)).join(', '),
          f.dim(c.why)];
      })));

    // WHICH COLUMNS SPEAK OF RARITY is read off the schema, every run. This
    // paragraph used to be typed: "no column anywhere declares a rarity
    // ceiling, the seven columns typed on rarity are ..." - and went on saying
    // so on a build with eleven, two of which are exactly a floor and a
    // ceiling. st.skill.GainItem.onStartStep@32109 ops 99-110 copies a
    // container's `gainItem.rarity.min` / `.max` onto every loot entry it
    // opens, and ent.Hero.makeLootItem@7953 ops 140-167 rolls inside them.
    const cdb = s.engine.cdb;
    const rarityCols = [];
    for (const [name, sh] of cdb.sheets) {
      for (const c of sh.columns ?? []) if (c.typeStr === '6:rarity') rarityCols.push(`${name}.${c.name}`);
    }
    const BOUNDS = ['item@props@gainItem@rarity.min', 'item@props@gainItem@rarity.max'];
    const bounds = BOUNDS.filter((c) => rarityCols.includes(c));
    const boxes = cdb.lines('item').filter((i) => i.props?.gainItem?.rarity?.min != null || i.props?.gainItem?.rarity?.max != null);
    const lootTableCols = rarityCols.filter((c) => /^lootTable(@|\.)/.test(c));
    const rarityTypes = [...cdb.customTypes.keys()].filter((k) => /rarity/i.test(k));
    // What a constant holds, as the kinds of its leaves - `range`, `float`...
    const leafKinds = (v, out = new Set()) => {
      if (Array.isArray(v)) for (const x of v) leafKinds(x, out);
      else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          if (k === 'group') leafKinds(x, out);
          else if (k === 'v') leafKinds(x, out);
          else if (k !== 'id' && k !== 'desc') out.add(k);
        }
      }
      return out;
    };
    const stub = cdb.has('constant', 'WeaponRarityChances_Low') ? cdb.row('constant', 'WeaponRarityChances_Low') : null;
    const stubKinds = stub ? [...leafKinds(stub.v)] : [];
    const wrap = (text) => {
      const lines = [];
      let line = ' ';
      for (const word of text.split(/\s+/).filter(Boolean)) {
        if (line.length + 1 + word.length > 76 && line.trim()) { lines.push(line); line = ' '; }
        line += ' ' + word;
      }
      if (line.trim()) lines.push(line);
      return lines.join('\n');
    };
    const para = [];
    para.push(`${rarityCols.length} columns are typed on \`rarity\`: ${rarityCols.join(', ')}.`);
    if (bounds.length) {
      para.push(`${bounds.length === 2 ? 'Two' : 'One'} of them bound${bounds.length === 2 ? '' : 's'} a roll: ${bounds.join(' and ')} - `
        + 'a CONTAINER\'s own floor and ceiling, copied onto every loot entry it opens '
        + '(st.skill.GainItem.onStartStep@32109) and rolled inside (ent.Hero.makeLootItem@7953). '
        + (boxes.length
          ? `${boxes.length === 1 ? 'One row authors' : `${boxes.length} rows author`} it: `
            + boxes.map((i) => `${i.texts?.name ?? i.id} (${i.id}) - `
              + `${i.props.gainItem.rarity.min != null ? `floor ${i.props.gainItem.rarity.min}` : 'no floor'}, `
              + `${i.props.gainItem.rarity.max != null ? `ceiling ${i.props.gainItem.rarity.max}` : 'no ceiling'}`).join('; ') + '.'
          : 'No row authors either on this build.'));
    }
    para.push(`${bounds.length ? 'Beyond that, no' : 'No'} column declares a ceiling for a slot or for an item row. `
      + (lootTableCols.length ? `\`lootTable\` does carry rarity (${lootTableCols.join(', ')}), which this bench does not read. `
        : '`lootTable` carries no rarity column at all. ')
      + (rarityTypes.length ? `There is a custom type named for it (${rarityTypes.join(', ')}), also unread. `
        : 'There is no rarity custom type. ')
      + (stub
        ? `\`WeaponRarityChances_Low\` exists as a constant and holds ${stubKinds.length ? `only ${stubKinds.join(' and ')} leaves` : 'nothing'}`
          + `${stubKinds.some((k) => /float|int|chance/i.test(k)) ? ' - it may no longer be the stub it was; read it' : ' - a level range and no chance'}.`
        : ''));
    console.log('\n' + f.warn('WHAT THE DATA DOES NOT SAY'));
    console.log(para.map(wrap).join('\n\n'));
    console.log([
      '',
      '  So a WEAPON\'s ceiling is set where its loot entry is made - by its',
      '  container\'s bounds where it has one, in code everywhere else - and',
      '  ent.Hero.makeLootItem@7953 rolls inside whatever the entry carries. The',
      '  AllowRandomWeaponDrop flag stands in for that ceiling; --rarity-cap',
      '  overrides it. A weapon\'s ROLL share is its level band\'s chance over the',
      '  sum of the rarities at or above its row\'s, the way the game draws it.',
      '  GEAR does not roll at all (the same function skips everything that is',
      '  not a Weapon): its "ceiling" is only the highest rarity AUTHORED on a',
      '  stat-bearing row this install hands out, and a piece keeps its row\'s.',
    ].join('\n'));
  },

  targets(args) {
    const s = commonSetup(args);
    const { combat, cdb } = s.engine;
    const [a, b] = s.engine.ctx.consts.resistFormula;
    const maxLevel = Math.round(s.engine.ctx.consts.maxLevel);
    // Damage that gets through, at a given penetration.
    const through = (armor, pen) => {
      const r = armor * (1 - pen / 100);
      return 1 - r / (r + a + b * s.level);
    };
    const unitName = (id) => cdb.byId('unit').get(id)?.texts?.name ?? null;
    // Two answers in one column: `immune` is isCCImmune (nothing lands),
    // `no stun` a unit that is not immune and still refuses a stun, `lands`
    // neither. An archetype's is a census of its heirs, not a flag it carries.
    const cc = (t) => (t.ccImmune ? 'immune' : t.stunImmune ? 'no stun' : 'lands')
      + (/^assumed/.test(t.ccImmune ? t.ccImmuneWhy : t.stunImmuneWhy) ? '*' : '');

    console.log(f.header(s.engine, VERSION, { priced: false }) + '\n');
    console.log(`What the world resists at level ${s.level}, and what penetration buys against it.\n`);
    console.log(f.table(
      ['TARGET', 'WHAT', 'PHYS', 'MAG', 'LEVEL', 'ARMOUR', 'NO PEN', '25% PEN', '50% PEN', 'GAIN @50%', 'CC'],
      combat.foes.map((n) => {
        const t = combat.foe(n, s.level);
        const named = combat.namedTargets[n];
        const base = through(t.armor, 0);
        return [
          n, t.unit ? `${named.label} (${t.unit})` : named.label,
          f.pct(t.physReduction, 0), f.pct(t.magicReduction, 0),
          f.num(t.spawnLevel, Number.isInteger(t.spawnLevel) ? 0 : 1), f.num(t.armor, 0),
          f.pct(base), f.pct(through(t.armor, 25)), f.pct(through(t.armor, 50)),
          t.armor > 0 ? f.signedPct(through(t.armor, 50) / base - 1, 1) : f.dim('-'),
          cc(t),
        ];
      }), { align: [null, null, 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', null] }));
    console.log(f.dim([
      '  PHYS / MAG is what the unit row authors: the reduction it would be at its own level.',
      '  ARMOUR is the pool the game builds from it at LEVEL, and the PEN columns are what gets',
      `  through to a level-${s.level} striker. CC: \`immune\` refuses every crowd control (the unit`,
      '  flags a skill reads as isCCImmune); `no stun` is not immune - a root or a slow lands -',
      '  and still refuses a stun (unit flag NoStun); `lands` takes all of it. * is assumed from',
      '  the units built on that archetype, not read off a unit (bench audit has the counts).',
    ].join('\n')));

    // The heroic bosses, each as the unit its row says in Normal and as its
    // heroic rows at MaxLevel - the two things `--target <id>` and
    // `--target <id>@heroic` price.
    if (combat.heroicBosses.length) {
      console.log('\n' + f.bold('HEROIC') + f.dim(`  the ${combat.heroicBosses.length} bosses that author a heroic loot table in a dungeon whose Heroic is released:`
        + `\n  the unit row in Normal, the heroic rows at level ${maxLevel} in Heroic`));
      const side = (t) => [
        `${f.pct(t.physReduction, 0)}${t.magicReduction !== t.physReduction ? ' / ' + f.pct(t.magicReduction, 0) : ''}`,
        f.num(t.spawnLevel, Number.isInteger(t.spawnLevel) ? 0 : 1), f.num(t.armor, 0), f.pct(through(t.armor, 0)),
      ];
      console.log(f.table(
        ['UNIT', 'NAME', 'NORMAL', 'LVL', 'ARMOUR', 'NO PEN', 'HEROIC', 'LVL', 'ARMOUR', 'NO PEN'],
        combat.heroicBosses.map((id) => [
          id, unitName(id) ?? f.dim('(no name)'),
          ...side(combat.foe(id, s.level)), ...side(combat.foe(`${id}@heroic`, s.level)),
        ]), { align: [null, null, 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'] }));
      const named = combat.heroicNamed;
      console.log(f.dim(`  \`--target heroic\` is the Heroic column: ${named.share} of ${named.of} resolve the same row`
        + (named.share === named.of ? '.' : `, and the shortcut stands on ${named.unit}.`)
        + ' `--target <unit>@heroic` names one.'));
      // Authored ahead of the mode: the loot table is wired, the dungeon's
      // level file keeps Heroic shut - not a target anyone meets yet.
      for (const x of combat.heroicAhead ?? []) {
        console.log(f.dim(`  not listed: ${x.id} (${unitName(x.id) ?? 'no name'}) authors a heroic loot table, and ${x.why}`));
      }
      for (const x of combat.heroicUnjudged ?? []) {
        console.log(f.dim(`  listed although unread: ${x.id} - ${x.why}`));
      }
    }

    console.log(f.dim(`\n  ${combat.targetsByUnit.size} units resolve an armour intent through inheritance, ` +
      'so --target also\n  accepts any unit id directly.'));

    // Every count below is taken off the rows as the sentence is printed.
    const units = cdb.lines('unit');
    const isArmourRow = (st) => st.specScaling?.armorReduction != null || st.specScaling?.magicReduction != null;
    const declarers = units.filter((u) => (u.stats ?? []).some((st) => st.heroic !== true && isArmourRow(st)));
    const heroicOnly = units.filter((u) => !declarers.includes(u)
      && (u.stats ?? []).some((st) => st.heroic === true && isArmourRow(st)));
    const bossOwn = declarers.filter((u) => combat.unitFlags(u.id).includes('Boss')).map((u) => u.id);
    // Who splits physical from magical, and why - the model's own list, so the
    // prose and the audit cannot disagree about what a golem is.
    const golems = combat.armourSplits.byStub.map((id) => [id, combat.targetsByUnit.get(id)]);
    const splitOther = combat.armourSplits.authored.map((id) => [id, combat.targetsByUnit.get(id)]);
    const wrap = (parts, sep, width, indent) => {
      const lines = [];
      let cur = '';
      for (const part of parts) {
        const next = cur ? `${cur}${sep}${part}` : part;
        if (next.length > width && cur) { lines.push(cur); cur = part; } else cur = next;
      }
      if (cur) lines.push(cur);
      // A list breaks after its comma; a comparison carries its sign down.
      const list = sep.trim() === ',';
      return lines.map((l, i) => indent + (i && !list ? `  ${sep.trim()}  ` : '') + l
        + (list && i < lines.length - 1 ? ',' : '')).join('\n');
    };
    // The archetype ladder, off the rows: every row that authors a reduction
    // and that other units are built from, by what it authors.
    const isParent = new Set(units.flatMap((u) => (u.inherit ?? [])
      .filter((i) => !i?.textOnly && i?.ref).map((i) => i.ref)));
    const ownRed = (u) => (u.stats ?? [])
      .find((st) => st.heroic !== true && st.specScaling?.armorReduction != null)?.specScaling.armorReduction ?? null;
    const tiers = new Map();
    for (const u of declarers) {
      const r = ownRed(u);
      if (r == null || u.lvl != null || !isParent.has(u.id)) continue;
      if (!tiers.has(r)) tiers.set(r, []);
      tiers.get(r).push(u.id);
    }
    const ladder = [...tiers].sort((x, y) => x[0] - y[0]).map(([r, ids]) => `${ids.join(' / ')} ${r.toFixed(2)}`);
    const bossReds = [...new Set(bossOwn.map((id) => ownRed(cdb.byId('unit').get(id))))].sort();
    // The row whose Armor is a bare multiplier, and the units it lands on.
    const { stubOwners } = combat.armourSplits;
    // A boss whose row stands below the character, to show what a unit id prices.
    const low = bossOwn.map((id) => combat.foe(id, s.level)).find((t) => t.spawnLevel < s.level);
    const dummy = combat.foe('dummy', s.level);
    // A level-less row that some unit summons, found by shape, to show where
    // a summon stands.
    const summon = [...combat.targetsByUnit.keys()]
      .filter((id) => cdb.byId('unit').get(id).lvl == null && combat.summonersOf(id).length)
      .map((id) => combat.foe(id, s.level))
      .find((t) => /^summoned: /.test(t.levelWhy));
    const ref = combat.foe('reference', s.level);
    const boss = combat.foe('boss', s.level);
    const gain = (t) => f.signedPct(through(t.armor, 50) / through(t.armor, 0) - 1, 1);

    console.log('\n' + f.bold('WHERE THESE COME FROM'));
    console.log([
      '  `unit.stats[].specScaling.armorReduction` and `.magicReduction`. Foes',
      '  express armour as a target damage REDUCTION, exactly the way the four',
      `  classes do, and the game turns that intent into a pool at the unit's level.`,
      `  ${declarers.length} units author one` + (heroicOnly.length ? ` (${heroicOnly.length} more only in Heroic)` : '')
        + ' and the rest inherit it,',
      '  so nothing here is invented.',
      '',
      '  A unit resolves ONE armour row: its own when it authors one, the nearest',
      '  inherited otherwise - a child\'s row replaces its parent\'s, it does not add',
      '  to it. So the ladder the world is built on is the ladder the table shows:',
      '',
      wrap(ladder, '  <  ', 66, '    '),
      '',
      `  and ${bossOwn.length} bosses author a row of their own, at ${bossReds.map((r) => r.toFixed(2)).join(' / ')}:`,
      wrap(bossOwn, ', ', 66, '    '),
      '',
      f.bold('  What follows, and matters for gearing:'),
      '',
      `  * Physical and magical reduction are EQUAL on every foe but the ${golems.length} units`,
      `    that inherit ${stubOwners.join(' / ') || '(none)'} - an Armor multiplier with no MagicArmor twin, so a`,
      '    golem is harder to hit than to burn' + (golems.length
        ? ` (${golems[0][0]}: ${f.pct(golems[0][1].phys, 0)} / ${f.pct(golems[0][1].mag, 0)}).` : '.'),
      ...(splitOther.length ? [
        '    The only other rows that split them author it outright:',
        wrap(splitOther.map(([id, i]) => `${id}${unitName(id) ? ` ("${unitName(id)}")` : ''} ${f.pct(i.phys, 0)} / ${f.pct(i.mag, 0)}`),
          ', ', 64, '      ') + '.',
      ] : []),
      '    Against everything else ArmorPenetration and SpellPenetration are worth',
      '    the same, and which one you want is decided by your class and your',
      '    gear\'s faction, not by the fight.',
      '',
      `  * Armor_ExpectedReduction (${cdb.constant('Armor_ExpectedReduction')}) is well below what you actually fight, so`,
      `    it understates penetration against a boss - ${gain(ref)} against ${gain(boss)} at`,
      '    50% penetration. That is why the default target is a boss and not that',
      '    constant.',
      '',
      '  * A foe\'s pool is built at ITS level and divided at YOURS, so a foe below',
      '    you mitigates less than its row says. The archetype shortcuts (trash to',
      '    dungeon) stand at your own level; `dummy` and `heroic` stand where the',
      '    table says. A unit id stands where its row puts it in Normal',
      '    difficulty' + (low
        ? `: \`--target ${low.unit}\` is level ${low.spawnLevel}, ${f.pct(1 - through(low.armor, 0))} to you.` : '.'),
      `    \`<target>@veteran\` and \`<target>@heroic\` stand it at level ${maxLevel}, where those`,
      '    difficulties spawn everything (Heroic also reads the heroic rows);',
      '    `<target>@scaled` builds the pool at your level, which is what a rift does',
      '    to whatever stands in it. `--target-level <n>` overrides any of them.',
      '',
      `  * The training dummy is not a zero any more. Its row authors ${f.pct(dummy.physReduction, 0)} / ${f.pct(dummy.magicReduction, 0)}`,
      `    and it stands at level ${dummy.spawnLevel}, so a level-${s.level} character loses ${f.pct(1 - through(dummy.armor, 0))} on it.`,
      '    `none` is the target that mitigates nothing.',
      '',
      ...(summon ? [
        '  * A unit with no level on its row that something SUMMONS stands at its',
        '    summoner\'s level, not at 1:',
        `    \`--target ${summon.unit}\` is level ${f.num(summon.spawnLevel, Number.isInteger(summon.spawnLevel) ? 0 : 1)}, summoned by`,
        wrap(combat.summonersOf(summon.unit), ', ', 64, '    ') + '.',
        '',
      ] : []),
      f.dim('  Not read: which activity a unit stands in, and the few spawners that name a'),
      f.dim('  level - both ship in the level prefabs, not in data.cdb. A summoned row that'),
      f.dim('  authors a level of its own is priced at that row (bench audit names them).'),
      f.dim('  Not modelled: unitType.props.resistance is an affinity-level resistance'),
      f.dim('  hook and only Bee uses it (Honey), so it is inert.'),
    ].join('\n'));
  },

  talents(args) {
    const s = commonSetup(args);
    const T = s.engine.talents;
    const want = typeof args.flags.class === "string"
      ? resolve(args.flags.class, s.engine.cat.classes.flatMap((c) => [c.unit, c.aptitude]), "class")
      : null;
    const classes = want
      ? s.engine.cat.classes.filter((c) => c.unit === want || c.aptitude === want)
      : s.engine.cat.classes;
    // --json: the same as data (talentsJson); a bare --json prints it instead.
    const asJson = args.flags.json != null ? talentsJson(s.engine, classes, s.level) : null;
    if (args.flags.json === true) { console.log(JSON.stringify(asJson, null, 2)); return; }
    if (asJson) writeFileSync(args.flags.json, JSON.stringify(asJson, null, 2));
    console.log(f.header(s.engine, VERSION, { priced: false }) + "\n");

    for (const c of classes) {
      const tree = T.treeFor(c.unit);
      const readable = tree.nodes.filter((n) => T.readableValue(n.skill).readable);
      console.log(f.bold(c.unit + " - " + (tree.trees.length > 1 ? tree.trees.length + " trees, " : "")
        + tree.nodes.length + " nodes, " + readable.length +
        " this model can read, " + T.pointsAt(s.level) + " points at level " + s.level));
      // Which nodes are the PREREQUISITE for another one. A node that reads as
      // nothing on its own is not necessarily a dead point: Rage Shield's whole
      // value in this model is that Hold the Line waits on the status it
      // applies, and printing "nothing" beside it without saying so is the
      // table telling you to skip the node the branch is built on.
      const neededBy = new Map();
      for (const n of tree.nodes) {
        const alone = T.readableValue(n.skill, 1, { have: new Set([n.skill]) });
        for (const d of alone.needs ?? []) {
          const owner = tree.nodes.find((x) => T.readableValue(x.skill, 1).granted?.includes(d.needs))
            ?? tree.nodes.find((x) => d.needs.startsWith(x.skill));
          if (!owner) continue;
          if (!neededBy.has(owner.skill)) neededBy.set(owner.skill, []);
          neededBy.get(owner.skill).push(n.name);
          n.waitsOn = owner.name;
        }
      }
      // One table per tree: the tiers, the branches and the way in are each
      // tree's own. A tree whose root sits behind a release gate the client
      // refuses cannot be opened on this build, and says so above its table.
      for (const t of tree.trees) {
        if (tree.trees.length > 1 || t.gate.open !== true) {
          console.log("  " + f.bold(t.name + " tree") + f.dim(" - root " + t.root + ", " + t.nodes.length + " nodes")
            + (t.gate.open === false ? "  " + f.warn("shut on this build - " + t.gate.why)
              : t.gate.open === null ? "  " + f.warn("not judged - " + t.gate.why + "; the search takes none of it") : ""));
        }
        console.log(f.table(["  TIER", "BRANCH", "TALENT", "READS AS", "WHAT"],
          t.nodes.map((n) => {
            const v = T.readableValue(n.skill);
            const wanted = neededBy.get(n.skill);
            // A node's own gate, where it is not its tree's (that one is said above).
            const g = n.skill === t.root ? null : T.gateOf(n.skill);
            // A node read and not played says so, with what it does and what
            // the fight lacks to play it (talents.mjs `stateSaid`), where it
            // would otherwise print "nothing" or a declared effect the fight
            // never prices.
            if (v.said && !(v.readable && v.kind !== 'effect')) {
              return ["  " + n.tier, n.branch, n.name, f.dim(v.said.kind),
                (g && g.open !== true ? f.warn(`${g.open === false ? 'shut' : 'not judged'} on this build (${g.status ?? 'its release gate'}); `) : '')
                + (n.waitsOn ? f.dim(`only while ${n.waitsOn} is up; `) : '')
                + (wanted ? f.dim(`${wanted.join(' and ')} need${wanted.length > 1 ? '' : 's'} it; `) : '')
                + f.dim(v.said.why)];
            }
            return ["  " + n.tier, n.branch, n.name,
              v.readable ? f.bold(v.kind) : f.dim(v.bank?.named ? v.kind : "nothing"),
              (g && g.open !== true ? f.warn(`${g.open === false ? 'shut' : 'not judged'} on this build (${g.status ?? 'its release gate'}); `) : '')
              + (n.waitsOn ? f.dim(`only while ${n.waitsOn} is up; `) : '')
              + (wanted ? f.dim(`${wanted.join(' and ')} need${wanted.length > 1 ? '' : 's'} it; `) : '')
              + (v.said ? f.dim(v.said.why + '; ') : '')
              // (A node of an object bank says what the bank makes of it.)
              // A node its reader names says what it waits for, whatever its
              // row declares (the Spark Golem's tree: plan.golemNodeOf).
              + (v.bank?.named ? f.dim(v.bank.what) : v.bank ? "its script - played on the blades' own clock (bench sheet prices it)"
                : v.named ? f.dim(`its script: ${v.named}`)
                : v.affixes.length ? f.affixSummary(v.affixes)
                  : v.buffs.length ? v.buffs.map((x) => x.name + " x" + x.stacks).join(", ")
                    : v.effects.length ? v.effects.map((x) => x.kind).join(", ")
                      // A node read off its SCRIPT declares none of the three, and
                      // the column must not say "nothing" beside what it reads as.
                      : f.dim(v.readable ? "its script - no affix, effect or Status step in the row"
                        // (A node that answers only an event the fight never
                        // raises says which: a block, being hit.)
                        : /^nothing this fight raises: /.test(v.kind) ? v.kind.replace(/^nothing this fight raises: /, '')
                        : "no affix, no effect, no status"))];
          })));
      }
      console.log("");
    }

    // The rule is the client's (talents.mjs, "THE RULE"), and every number
    // in it is the data's: counted here, at print time. What only a build
    // with several trees, or with a release gate on a node, can show is said
    // only where the data has it - on a one-tree build "more than one may be
    // open" is no rule anyone can see, and build 25632706's client refused it.
    // The sigil's line is the one that is not the client's: what it does is
    // what the game showed, and part of it an assumption, and it says so.
    const all = s.engine.cat.classes.flatMap((c) => T.treeFor(c.unit).nodes);
    const caps = [...new Set(all.map((n) => T.maxPointsOf(n.skill)))].sort((a, b) => a - b);
    const most = caps[caps.length - 1];
    const severalTrees = s.engine.cat.classes.some((c) => T.treeFor(c.unit).trees.length > 1);
    const gated = all.filter((n) => T.gateOf(n.skill).value != null).length;
    console.log(f.bold("RULES") + f.dim("   the client's own, every number in them out of the data\n"
      + "        (the DemonSigil line is not: it is what the game showed)"));
    console.log([
      "  points           level - UnlockLevel_Talents + 1: " + T.pointsAt(s.level) + " at level " + s.level
        + (Math.floor(s.level) === Math.floor(T.maxLevel) ? ", the cap" : ", " + T.pointsAtCap + " at the cap, " + T.maxLevel),
      ...(severalTrees ? ["                   one pool, whatever tree they go in"] : []),
      "  unlock level     " + T.unlockLevel,
      "  tier thresholds  " + T.thresholds.map((v, i) => "t" + i + "=" + v).join("  "),
      "                   points needed AT LOWER TIERS in that branch of the node's own",
      "                   tree, root included",
      ...(severalTrees
        ? ["  trees            a tree opens with a point in its root, and more than one may",
          "                   be open at once"]
        : ["  tree             it opens with a point in its root"]),
      ...(gated
        ? ["  release gate     a node whose props.talent.feature the client's checkStatus",
          "                   refuses cannot be taken (" + gated + " of " + all.length + " carry one)"]
        : []),
      "  points per node  " + caps.join(" or ") + " - props.talent.maxPoints, and it is " + most + " on "
        + all.filter((n) => T.maxPointsOf(n.skill) === most).length + " of " + all.length,
      "  DemonSigil       grants one tier-4 talent outright and costs no point - seen in",
      "                   game, not read from the client; that it counts toward no branch",
      "                   threshold is an assumption (no tier sits above 4 for it to open)",
    ].join("\n"));

    console.log("\n" + f.warn("WHY THIS IS MOSTLY STRUCTURE"));
    const rd = all.filter((n) => T.readableValue(n.skill).readable);
    // Counted at print time, like the rune figures below. The sentence this
    // replaced carried a hand count ("72 of them DO ship an hscript body")
    // that had come to exceed the number it was a part of.
    const unreadScripted = all.filter((n) => !T.readableValue(n.skill).readable
      && T.readableValue(n.skill).hasScript).length;
    console.log([
      "  " + rd.length + " of " + all.length + " talent nodes declare something this model reads - a stat affix,",
      "  a self-buff status, a damage effect, or one of the script shapes the fight",
      "  plays (a scoped modifier, a pool, a status on a named event, a rider on a",
      "  status's own hits, cooldown handed to a named skill). The other " + (all.length - rd.length) + " read as",
      "  nothing here: " + unreadScripted + " of them ship an hscript body the readers behind this",
      "  table do not take (the fight scores a few of those through readers of",
      "  its own - a next-cast register, the Mage's chain), and the rest declare",
      "  nothing at all. So what is left of the talent layer is blocked on script",
      "  shapes, not on absent data. Every one of the " + all.length + " nodes also carries a",
      "  texts.desc to check an implementation against.",
      "",
      "  So the optimiser allocates points over the readable nodes and STOPS. It",
      "  does not spend the remainder on nodes it cannot tell apart, because a",
      "  build assembled that way would look authoritative and be arbitrary. The",
      "  one point it does put in such a node is a GATE POINT: a tier it takes",
      "  something from stands on it, and the table tags it. A point bought",
      "  toward a tier the budget then does not reach is taken back. The unspent",
      "  points are reported rather than quietly filled.",
      "",
    ].join("\n"));

    // Every figure below is counted from the sheet at print time. The line this
    // replaced said "17 of 84" from a stale hand count; the data says 26 through
    // steps and props alone, and 31 once mastery-gated affixes are read too.
    const rc = T.runeCoverage();
    console.log([
      f.bold("  Runes are the same shape.") + ` ${rc.skillsWithRunes} skills offer a choice, ` +
        `${rc.total} runes in all, and ${rc.readable} of them`,
      "  declare something this model reads:",
      `    ${String(rc.gatesSteps).padStart(3)}  gate a step        steps[].cond.mastery`,
      `    ${String(rc.excludesSteps).padStart(3)}  suppress a step    steps[].cond.masteryExclude`,
      `    ${String(rc.overridesProps).padStart(3)}  override a prop    mastery[].props (${rc.overrideKeys.join(", ")})`,
      `    ${String(rc.gatesAffixes).padStart(3)}  gate a stat affix  affixes[].conds.mastery`,
      "  The sets barely overlap, and the gates are not local: three gated steps sit",
      "  on a *_Status row while the rune that gates them is declared on the ability",
      `  that applies it, so the count is taken over the whole sheet. The other ${rc.total - rc.readable}`,
      "  promise things in their own description that live in code.",
    ].join("\n"));
    if (asJson) console.log(f.dim(`\nwrote ${args.flags.json}`));
  },

  /**
   * The full build for every ORDERED (mainhand, arsenal) pair.
   *
   * `weapons --pairs` answers the same pairing question on a pinned stat rig -
   * fast, comparable, and wearing no armour. This is the expensive sibling:
   * both weapon slots pinned per cell and EVERYTHING else searched for real -
   * every armour slot, the offhand, every enchant and gem socket, the arsenal
   * skills, the talent points the level gives and the runes - so each pair gets the
   * layout a player would actually wear with it. (A main, B arsenal) and
   * (B main, A arsenal) are different builds with different rotations, and
   * both are here.
   *
   * The cost is stated up front rather than discovered: pairs x a full
   * optimize each. --main / --arsenal narrow the sweep, --restarts trades
   * depth for time, --json records every layout, --show prints the top N in
   * full.
   */
  layouts(args) {
    const s = commonSetup(args);
    const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
    const base = loadBuild(args, s.engine, s.level, s.saved);
    const cls = s.engine.cat.classes.find((c) => c.unit === base.class);
    const restarts = s.numFlag('restarts', 3, { integer: true });
    // (Each search of the sweep prices on worker threads, as `bench optimize`
    // does - --workers, 0 for this thread alone; its answer is the same.)
    const workers = workersFlag(args);
    // 0 is a legitimate ask here - the summary table alone - so this one is
    // not run through numFlag's positive check.
    const show = args.flags.show != null && args.flags.show !== true
      ? Math.max(0, Math.trunc(Number(args.flags.show))) : 1;
    if (Number.isNaN(show)) die('--show needs a number of layouts');

    const candidatesFor = (slotId) => {
      // One entry per item, at its BEST attainable rarity - the same "assume
      // the good version" default a pin gets, or the sweep would quietly
      // compare every weapon at its weakest roll.
      const bestOf = new Map();
      for (const c of s.engine.cat.candidates(slotId, {
        aptitude: cls.aptitude, charLevel: s.level, rarities: s.rarities,
        exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
      })) {
        const held = bestOf.get(c.item.id);
        if (!held || (s.engine.cat.rarityOrder.get(c.rarity) ?? -1)
          > (s.engine.cat.rarityOrder.get(held.rarity) ?? -1)) {
          bestOf.set(c.item.id, c);
        }
      }
      return [...bestOf.values()];
    };
    const filterBy = (list, flag) => {
      if (typeof args.flags[flag] !== 'string') return list;
      const re = new RegExp(args.flags[flag], 'i');
      const out = list.filter((c) => re.test(c.item.id) || re.test(c.item.name ?? ''));
      if (!out.length) die(`--${flag} ${args.flags[flag]} matches no weapon for this class`);
      return out;
    };
    const mains = filterBy(candidatesFor('Slot_Weapon1'), 'main');
    const arsenals = filterBy(candidatesFor('Slot_Weapon2'), 'arsenal');
    const gearFor = (c) => ({
      item: c.item.id, rarity: c.rarity, generic: c.generic ?? null,
      stars: s.stars === 'max' ? s.engine.cat.maxStars(c.item, c.rarity)
        : Math.min(s.stars, s.engine.cat.maxStars(c.item, c.rarity)),
    });

    const pairs = [];
    for (const m of mains) {
      for (const a of arsenals) {
        if (a.item.id === m.item.id) continue;
        pairs.push([m, a]);
      }
    }
    if (!pairs.length) die('no legal (mainhand, arsenal) pairs to sweep');

    // Every pair's full report goes to DISK as it completes, not to RAM:
    // a 200-pair sweep holds hundreds of full evaluations otherwise, and a
    // sweep is exactly the run long enough to want reading before it ends.
    // Each file is an `optimize --json`-shaped envelope, so `--build` reads
    // any one of them back directly; `index.json` is rewritten per pair with
    // the ranking so far. A pair whose file already holds THIS RUN's answer
    // is SKIPPED, which is what turns a crash or a Ctrl+C into a resume
    // instead of a restart - `--fresh` recomputes everything.
    //
    // THIS RUN: every pair file records what it was computed under (`run`,
    // checkpoint.mjs) - the game's data, bytecode and level files, the
    // model's code (src/ and bin/: a commit to the suite, the tools or the UI
    // cannot move a pair's number, and does not stop a resume), every setting
    // its number depends on, and the restarts it searched with - and is
    // resumed only when all of that is this run's and it searched at least as
    // hard. A file of another build, another level, other flags or other
    // model code is computed again and written over, and the run says so
    // before it starts; a bigger --restarts computes again the pairs searched
    // with fewer. A pair this run cannot compute (its search throws) writes
    // nothing, so its file is left as it was - and is listed after the sweep
    // as left, not counted as written over. A pair computed whose file cannot
    // be written (a read-only file, a full disk, a scanner holding it) stays
    // ranked, marked `saved: false` in index.json, and is said, and the run
    // exits 1; a folder whose index.json cannot be written stops the sweep
    // before any pair is computed.
    //
    // The default folder is named by the run less its code and
    // its restarts (checkpoint.mjs runKey): another build - data.cdb,
    // hlboot.dat, or the level files alone, which is how some patches ship -
    // or other settings start a sweep of their own beside it instead of
    // writing over it, while a deeper --restarts or newer code land in the
    // same folder and are judged there file by file.
    //
    // What every pair of this run is computed under. The pair itself - its
    // two weapons - is the file's name; the rest of what its number depends
    // on is here: each setting as it resolved, at the path LAYOUTS_FLAGS
    // (checkpoint.mjs) places its flag at, and under `flags`, as typed, any
    // flag given that the table does not place - a flag added later is in
    // the record before anyone remembers to place it.
    const o = s.engine.opts;
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const run = runRecord({
      cdbSha: s.engine.meta.cdbSha, bootSha: s.engine.meta.bootSha,
      levelsSha: installLevelsSha(s.engine.cdb),
      // Compared: the model's code. Recorded only: the whole tree.
      code: modelTreeHash(repoRoot), tree: treeHash(repoRoot),
      settings: {
        // The build the sweep starts from, less what each pair searches.
        base: { ...base, gear: undefined, augments: undefined, skills: undefined, runes: undefined, talents: undefined },
        level: s.level, goal: s.goal, weights: s.weights, target: s.targetName, targetLevel: s.targetLevel,
        rank: s.rank, mix: s.mix, stars: s.stars, rarities: s.rarities, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
        // (Each weapon skill's own rank, where one is pinned: written only
        // then, so a run that pins none keeps the key it had.)
        ...(o.weaponRanks && Object.keys(o.weaponRanks).length ? { weaponRanks: o.weaponRanks } : {}),
        talentPoints: s.talentPoints, exclude: s.exclude, includeAll: !!args.flags['include-all'],
        rotation: s.policyApl ? { lines: s.policyApl.entries.length, sha: digest(s.policyApl) } : null,
        assume: o.assume,
        fight: { seconds: o.fight, count: o.fights, targets: o.targets, targetHealth: o.targetHealth, lookahead: o.lookahead, seed: o.seed, giveBackFights: o.giveBackFights },
        infusions: o.infusions ?? null, infusionStat: o.infusionStat ?? null,
        classSkills: args.flags['class-skills'] != null && args.flags['class-skills'] !== true ? Number(args.flags['class-skills']) : null,
        profile: s.profile ?? null, profileValues: s.profileValues ?? {},
        flags: flagsBeyond(args, LAYOUTS_FLAGS),
      },
      depth: { restarts },
    });
    const outDir = typeof args.flags.out === 'string' ? args.flags.out
      : `bench-layouts-${base.class}-${s.goal}-${runKey(run)}`;
    mkdirSync(outDir, { recursive: true });

    console.log(f.header(s.engine, VERSION) + '\n');
    console.log(`${f.bold(base.class + ' ' + s.level)} - the best full layout for every ordered ` +
      `(mainhand, arsenal) pair, by ${f.bold(s.goal)} vs ${target.name}`);
    console.log(f.dim(`  ${mains.length} mainhands x ${arsenals.length} arsenals = ${pairs.length} pairs, ` +
      `each a full optimize (${restarts} restart${restarts === 1 ? '' : 's'}) over armour, offhand, ` +
      'augments, arsenal skills, talents and runes'));
    console.log(f.dim(`  reports land in ${outDir}/`
      + (typeof args.flags.out === 'string' ? '' : ' (named by this run\'s game files and settings, so another build or other settings sweep beside it)')
      + ' as they finish - index.json is the ranking so far, '
      + 'each pair file reloads with --build, and a file computed under this same run resumes instead of recomputing'));

    const envelopeOf = (m, a, res) => ({
      version: VERSION, cdbSha: s.engine.meta.cdbSha, bootSha: s.engine.meta.bootSha,
      goal: s.goal, weights: s.weights, target: s.targetName, targetLabel: target.name,
      fervorScope: s.engine.opts.assume.fervorScope,
      tickSource: s.engine.opts.assume.tickSource,
      fps: s.engine.opts.assume.fps,
      stars: s.stars, rank: s.rank, ...(s.engine.opts.weaponRanks ? { weaponRanks: s.engine.opts.weaponRanks } : {}), level: s.level, mix: s.mix,
      rarityRoll: s.rarityRoll,
      fight: s.fight.seconds, fights: s.fight.count, giveBackFights: s.fight.giveBackFights, targets: s.fight.targets,
      targetHealth: s.fight.targetHealth,
      lookahead: s.fight.lookahead, restarts,
      main: m.id, mainName: m.name, arsenal: a.id, arsenalName: a.name,
      // The offhand is SEARCHED, not pinned - a one-handed mainhand gets the
      // best shield the goal can price, skills included - and it belongs in
      // the summary or the choice reads as if it never happened.
      offhand: res.loadout.gear?.Slot_OffhandWeapon?.item ?? null,
      score: res.score,
      pinned: { gear: ['Slot_Weapon1', 'Slot_Weapon2'], augments: [], skills: [] },
      build: res.loadout,
      metrics: {
        dps: res.evaluation.throughput.dps,
        hps: res.evaluation.throughput.hps,
        sps: res.evaluation.throughput.sps,
        ehp: res.evaluation.survivability.ehp,
      },
      unmodelled: res.evaluation.throughput.unmodelled,
      // What the pair was computed under: a later run resumes it only when
      // that is the later run's too (checkpoint.mjs).
      run,
    });
    // What survives in memory per pair: one summary row. The full evaluation
    // is kept only for the --show best, in a list that never exceeds --show.
    const rows = [];
    const keep = [];
    const fileFor = (m, a) => join(outDir, `${m.id}__${a.id}.json`);
    // A pair's summary row, from its file's envelope - read back, or just
    // written - with the restarts its search ran (a resumed file may have
    // searched harder than this run asks).
    const rowOf = (m, a, env, file) => ({
      main: m.item.id, mainName: m.item.name ?? m.item.id,
      arsenal: a.item.id, arsenalName: a.item.name ?? a.item.id,
      score: env.score, metrics: env.metrics,
      offhand: env.build?.gear?.Slot_OffhandWeapon?.item ?? null,
      arsSkills: env.build?.skills?.Slot_Weapon2 ?? [],
      talentCount: Object.keys(env.build?.talents ?? {}).length,
      restarts: env.run?.depth?.restarts ?? null,
      file,
    });
    // Written after every pair; null when it was, else what stopped it. A
    // write that fails is never let pass in silence (the callers say it).
    const writeIndex = () => {
      rows.sort((x, y) => y.score - x.score);
      try {
        writeFileSync(join(outDir, 'index.json'), JSON.stringify({
          version: VERSION, cdbSha: s.engine.meta.cdbSha, bootSha: s.engine.meta.bootSha,
          goal: s.goal, target: s.targetName, targetLabel: target.name,
          level: s.level, rank: s.rank, restarts,
          done: rows.length, of: pairs.length,
          // What every pair below was computed under; each file carries it too.
          run,
          pairs: rows,
        }, null, 2));
        return null;
      } catch (e) {
        return e?.code ?? String(e?.message ?? e).split('\n')[0];
      }
    };

    // WHAT IS ON DISK ALREADY, judged before the sweep starts: a file resumes
    // only when it holds this run's answer for its own pair, and the run says
    // up front how many resume and why the others are computed again. Only
    // what a file's own record says (checkpoint.mjs) makes it ANOTHER RUN's;
    // one that cannot be read, or holds another pair or no score, holds no
    // answer for its pair whoever wrote it - a run cut short while writing
    // leaves one - and is said to be that, not another run's.
    const resumable = new Map();   // file -> its summary row
    const stale = [];              // [{ file, other, reasons: [{ key, said }] }]
    if (!args.flags.fresh) {
      for (const [m, a] of pairs) {
        const file = fileFor(m.item, a.item);
        if (!existsSync(file)) continue;
        let text;
        try { text = readFileSync(file, 'utf8'); } catch (e) {
          stale.push({ file, other: false, reasons: [{ key: 'unreadable', said: `it cannot be read (${e?.code ?? String(e?.message ?? e).split('\n')[0]})` }] });
          continue;
        }
        let env;
        try { env = JSON.parse(text); } catch {
          stale.push({ file, other: false, reasons: [{ key: 'unreadable', said: 'it does not read as JSON' }] });
          continue;
        }
        const ran = staleReasons(env, run).map((r) => ({ ...r, said: `computed under another run: ${r.said}` }));
        const reasons = [...ran];
        if (env?.main !== m.item.id || env?.arsenal !== a.item.id) {
          reasons.push({ key: 'pair', said: `it holds another pair (${env?.main ?? 'none'} / ${env?.arsenal ?? 'none'})` });
        }
        if (typeof env?.score !== 'number' || !env.build) reasons.push({ key: 'score', said: 'it holds no score or no build' });
        if (reasons.length) stale.push({ file, other: ran.length > 0, reasons });
        else resumable.set(file, rowOf(m, a, env, file));
      }
    }
    if (resumable.size) {
      console.log(f.dim(`  ${resumable.size} of ${pairs.length} pairs resume from ${outDir}/, computed under this same run`));
    }
    if (stale.length) {
      const said = new Map();
      for (const st of stale) for (const r of st.reasons) said.set(r.said, (said.get(r.said) ?? 0) + 1);
      const lines = [...said.entries()].sort((x, y) => y[1] - x[1]);
      // "Will be", not "is written over": a pair this run cannot compute
      // writes nothing, and its file is listed as left after the sweep. And
      // what the run knows of them all is that none holds its answer: each
      // line says why, "computed under another run" where the record says so.
      console.log(f.warn(`  ${stale.length} pair file${stale.length === 1 ? '' : 's'} in ${outDir}/ cannot stand for this run's answer, `
        + 'and will be computed again:'));
      for (const [text, n] of lines.slice(0, 8)) console.log(f.warn(`    ${String(n).padStart(4)}  ${text}`));
      if (lines.length > 8) console.log(f.warn(`          and ${lines.length - 8} other difference${lines.length === 9 ? '' : 's'}`));
    }

    // The resumed pairs rank from the start, and index.json is written
    // before any pair is computed: a folder the sweep cannot write in stops
    // it here, with a sentence, and not after hours of answers it could not
    // keep.
    for (const row of resumable.values()) rows.push(row);
    const cannot = writeIndex();
    if (cannot) {
      die(`${join(outDir, 'index.json')} cannot be written (${cannot}) - a sweep writes its ranking there as it goes, and every pair's file `
        + 'beside it; give --out a folder this run can write in');
    }

    const t0 = Date.now();
    let resumed = 0;
    // Pairs computed again over a file that was there: another run's, or one
    // that held no answer for its pair. Counted once the new file is written.
    let redoneOther = 0, redoneNone = 0;
    const staleOther = new Set(stale.filter((st) => st.other).map((st) => st.file));
    const staleFiles = new Set(stale.map((st) => st.file));
    // The files of pairs this run could not compute: nothing was written over
    // them, and the run says so at the end rather than counting them redone.
    const untouched = [];          // [{ file, why }]
    // The pairs computed whose file could not be written: ranked all the
    // same, marked `saved: false` in index.json, said as it happens and
    // after the sweep. Their envelope stays in memory for --json.
    const notSaved = [];           // [{ file, why }]
    const unsavedEnv = new Map();  // row -> envelope
    let indexSaid = false;
    for (let i = 0; i < pairs.length; i++) {
      const [m, a] = pairs[i];
      if (process.stderr.isTTY) {
        const done = i, left = pairs.length - i;
        const eta = done > 0 ? Math.round(((Date.now() - t0) / done) * left / 1000) : null;
        const mb = Math.round(process.memoryUsage().rss / 1048576);
        process.stderr.write(`\r  ${i + 1}/${pairs.length}  ${m.item.id} / ${a.item.id}` +
          `${eta != null ? `  ~${eta}s left` : ''}  ${mb}MB        `);
      }
      const file = fileFor(m.item, a.item);
      if (resumable.has(file)) {
        resumed++;
        continue;
      }
      const loadout = { ...base, gear: {}, augments: {}, skills: {}, runes: {}, talents: {} };
      loadout.gear.Slot_Weapon1 = gearFor(m);
      loadout.gear.Slot_Weapon2 = gearFor(a);
      let res;
      try {
        res = optimize(s.engine, {
      policy: s.policy ?? null,
          loadout, pinnedGear: new Set(['Slot_Weapon1', 'Slot_Weapon2']), pinnedAug: new Set(),
          goal: s.goal, weights: s.weights, target,
          rank: s.rank, mix: s.mix, rarities: s.rarities, stars: s.stars,
          exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
          talentPoints: s.talentPoints, allowEmpty: true, restarts, workers,
        });
      } catch (e) {
        // A pair this class cannot legally hold. Its search threw, so no file
        // was written, and one already there stays as it was.
        if (existsSync(file)) untouched.push({ file, why: String(e?.message ?? e).split('\n')[0] });
        continue;
      }
      // The answer is this run's whether or not its file can be written: a
      // write that fails - a read-only file, a full disk, a scanner holding
      // the file - is said, and the pair stays ranked, never dropped as if it
      // could not be held.
      const env = envelopeOf(m.item, a.item, res);
      try {
        writeFileSync(file, JSON.stringify(env, null, 2));
        rows.push(rowOf(m, a, env, file));
        if (staleOther.has(file)) redoneOther++;
        else if (staleFiles.has(file)) redoneNone++;
      } catch (e) {
        const why = e?.code ?? String(e?.message ?? e).split('\n')[0];
        const row = { ...rowOf(m, a, env, null), saved: false };
        unsavedEnv.set(row, env);
        rows.push(row);
        notSaved.push({ file, why });
        if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(70) + '\r');
        console.log(f.warn(`  ${file} could not be written (${why}) - the pair is ranked all the same, marked not saved in index.json`));
      }
      // Only the --show best keep their full evaluation in memory.
      keep.push({ score: res.score, main: m.item, ars: a.item, res });
      keep.sort((x, y) => y.score - x.score);
      if (keep.length > Math.max(1, show)) keep.pop();
      const problem = writeIndex();
      if (problem && !indexSaid) {
        indexSaid = true;
        if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(70) + '\r');
        console.log(f.warn(`  ${join(outDir, 'index.json')} could not be written (${problem}) - the ranking is kept, and written again after each pair`));
      }
    }
    if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(70) + '\r');
    rows.sort((x, y) => y.score - x.score);
    const indexLeft = writeIndex();
    if (typeof args.flags.json === 'string') {
      // The single-file container, assembled from the per-pair files so it
      // costs no memory during the sweep - and from memory for a pair whose
      // file could not be written (what is on disk there is not its answer).
      writeFileSync(args.flags.json, JSON.stringify({
        version: VERSION, goal: s.goal, target: s.targetName, level: s.level,
        run,
        pairs: rows.map((r) => {
          if (unsavedEnv.has(r)) return unsavedEnv.get(r);
          try { return JSON.parse(readFileSync(r.file, 'utf8')); } catch { return r; }
        }),
      }, null, 2));
    }

    const best = rows[0]?.score ?? 0;
    console.log('');
    console.log(f.table(
      [s.goal.toUpperCase(), 'VS BEST', 'MAIN HAND', 'OFFHAND', 'ARSENAL', 'ARSENAL SKILLS', 'TALENTS'],
      rows.map((r) => [
        f.num(r.score, 1),
        r.score >= best ? f.bold('best') : f.signedPct(r.score / best - 1),
        r.mainName,
        r.offhand ? f.short(r.offhand) : f.dim('-'),
        r.arsenalName,
        (r.arsSkills ?? []).map(f.short).join(', ') || f.dim('-'),
        r.talentCount + ' nodes',
      ]),
      { align: ['r', 'r', null, null, null, null, null] },
    ));
    console.log(f.dim(`  ${rows.length} of ${pairs.length} pairs legal`
      + (resumed ? `, ${resumed} resumed from ${outDir}` : '')
      + (redoneOther ? `, ${redoneOther} computed again over another run's file${redoneOther === 1 ? '' : 's'}` : '')
      + (redoneNone ? `, ${redoneNone} computed again over ${redoneNone === 1 ? 'a file that held no answer for its pair' : 'files that held no answer for their pairs'}` : '')
      + `, ${((Date.now() - t0) / 1000).toFixed(1)}s`));
    // The files nothing was written over: their pair could not be computed on
    // this run. They stay in the folder, outside index.json, and the next run
    // finds them again.
    if (untouched.length) {
      const n = untouched.length;
      console.log(f.warn(`  ${n} pair file${n === 1 ? '' : 's'} in ${outDir}/ ${n === 1 ? 'is' : 'are'} left as ${n === 1 ? 'it was' : 'they were'}: `
        + `${n === 1 ? 'its pair' : 'their pairs'} could not be computed on this run`));
      for (const u of untouched.slice(0, 8)) console.log(f.warn(`      ${basename(u.file)} - ${u.why}`));
      if (n > 8) console.log(f.warn(`      and ${n - 8} more`));
    }
    // The pairs computed whose file could not be written: in the table above
    // and in index.json (`saved: false`), and not on disk - so the run exits
    // 1, after saying which and why.
    if (notSaved.length) {
      const n = notSaved.length;
      console.log(f.warn(`  ${n} pair file${n === 1 ? '' : 's'} in ${outDir}/ could not be written: ${n === 1 ? 'its pair is' : 'their pairs are'} ranked above, `
        + 'and marked not saved in index.json'));
      for (const u of notSaved.slice(0, 8)) console.log(f.warn(`      ${basename(u.file)} - ${u.why}`));
      if (n > 8) console.log(f.warn(`      and ${n - 8} more`));
    }
    if (indexLeft) {
      console.log(f.warn(`  ${join(outDir, 'index.json')} could not be written (${indexLeft}): the table above is this run's ranking, and it is not on disk`));
    }
    if (notSaved.length || indexLeft) process.exitCode = 1;

    // The full blocks for the best pairs COMPUTED THIS RUN. A resumed pair's
    // report lives in its file; reprinting it exactly means re-running its
    // optimize, which is what --fresh is for.
    for (const k of keep.slice(0, Math.max(0, show))) {
      console.log('\n' + '='.repeat(78));
      console.log(f.bold(`${k.main.name ?? k.main.id}  +  ${k.ars.name ?? k.ars.id} (arsenal)`)
        + `   ${s.goal} ${f.num(k.res.score, 1)}`);
      console.log('='.repeat(78) + '\n');
      console.log(f.gearBlock(s.engine, k.res.loadout, {
        pinnedGear: new Set(['Slot_Weapon1', 'Slot_Weapon2']),
        indifferent: new Set(k.res.indifferent),
      }) + '\n');
      console.log(f.bold('AUGMENTS'));
      console.log(f.augmentBlock(s.engine, k.res.loadout, { pinnedAug: new Set() }) + '\n');
      for (const w of k.res.sigils?.withheld ?? []) console.log(f.dim(`  ${w.why}`));
      if (k.res.sigils?.withheld?.length) console.log('');
      if (k.res.talentAlloc) {
        console.log(f.bold('TALENTS'));
        console.log(f.talentBlock(s.engine, k.res.loadout, k.res.talentAlloc, k.res.talentCoverage) + '\n');
      }
      console.log(f.bold('SKILLS'));
      console.log(f.skillsBlock(s.engine, k.res.loadout, k.res.evaluation, { pinnedSkills: new Set() }) + '\n');
      console.log(f.runeBlock(s.engine, k.res.loadout, k.res.evaluation) + '\n');
      console.log(f.throughputBlock(s.engine, k.res.evaluation, { goal: s.goal, authored: s.policyNote ?? null }));
    }
    console.log('\n' + f.dim(`every layout${notSaved.length ? ` but the ${notSaved.length} not saved` : ''} is in ${outDir}/ - `
      + (indexLeft ? '' : 'index.json ranks them, and ') + 'any pair file loads back with --build'));
    console.log('\n' + f.auditBlock(s.engine));
  },

  rotation(args) {
    const s = commonSetup(args);
    const loadout = loadBuild(args, s.engine, s.level, s.saved);
    const pins = applyProfile(s, loadout,
      applyPins(s.engine, loadout, args, { stars: s.stars, rarityRoll: s.rarityRoll, saved: s.saved }));
    const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
    if (!loadout.gear.Slot_Weapon1?.item) {
      die('bench rotation needs a mainhand pinned - a rotation is FOR a weapon.\n'
        + '  bench rotation --class Warrior --profile armorpen \\\n'
        + '    --pin weapon1=GA_Craft --pin weapon2=GA_Demon');
    }
    // A rotation is searched at fixed stats for the same reason a weapon is: a
    // rotation fitted to one gear set is a rotation for that gear set.
    if (!s.profile) {
      console.error(f.warn('note: no --profile, so the rotation is being searched against whatever gear is\n'
        + '  pinned. That is a rotation for that build rather than for the weapon.'));
    }
    const restarts = s.numFlag('restarts', 12, { integer: true });
    const rounds = s.numFlag('rounds', 3, { integer: true });
    const scorer = s.engine.makeScorer({
      goal: s.goal, weights: s.weights, target, rank: s.rank, mix: s.mix,
      ref: s.engine.evaluate(loadout, { target, rank: s.rank, mix: s.mix, goal: simGoalOf(s) }),
    });
    const skillName = (x) => ruleName(s.engine.cdb, x);

    // Both halves of the search price on worker threads, as `bench optimize`
    // does (--workers, 0 for this thread alone): the kit searches their
    // builds (a list a kit answers to goes to the workers as the list it is,
    // `policyApl`), the rotation search the lists of each neighbourhood
    // (aplpool.mjs). The answer is the same at any count.
    const workers = workersFlag(args);
    const kitSearch = (policy, policyApl = null) => optimize(s.engine, {
      loadout, ...pins, goal: s.goal, weights: s.weights, target,
      rank: s.rank, mix: s.mix, rarities: s.rarities, stars: s.stars,
      exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
      pinnedSkills: pins.pinnedSkills, talentPoints: s.talentPoints,
      allowEmpty: !args.flags['no-empty'], restarts: s.numFlag('kit-restarts', 3, { integer: true }),
      policy, ...(policyApl ? { policyApl } : {}), workers,
    });

    const t0 = Date.now();
    let totalFights = 0;
    // Lists the search WANTED to score and did not have to, because it had
    // played that exact list before. Reported rather than swallowed: "570k
    // fights" and "570k lists considered" stopped being the same number the
    // moment the search grew a memo, and quietly printing the smaller one under
    // the old label would understate the search and overstate the machine.
    let totalRepeats = 0;
    // Round 0: the kit, against the rotation the model derives. That is where
    // every other command stops.
    let kit = kitSearch(null);
    let derivedScore = kit.score;
    // The orders the derived fight played for a press that lands on its
    // caster (sim.mjs `simulate`), for the sentence about the baseline below.
    const placed = kit.evaluation?.throughput?.rotationSearched?.landers ?? null;
    let apl = null, aplScore = derivedScore, best = { kit, apl: null, score: derivedScore };
    const log = [];

    for (let round = 1; round <= rounds; round++) {
      // --- search the rotation, kit fixed -----------------------------------
      const ev = s.engine.evaluate(kit.loadout, { target, rank: s.rank, mix: s.mix, goal: simGoalOf(s) });
      const ids = ev.throughput.lines.filter((l) => l.kind === 'active').map((l) => l.id);
      // ...in the order the model derives, so restart 0 reproduces it exactly
      // and the search can only improve on what was already reported.
      const seedApl = apl ? repairApl(apl, ids) : derivedApl(ids);
      // The reported list must never be null. The search can legitimately fail
      // to beat the baseline - `derivedScore` is the better of plain priority
      // order AND an 8-second rollout, and a rollout is not something an APL
      // can express - so when that happens the honest answer is the derived
      // order itself, printed as the list it is.
      if (!best.apl) best.apl = seedApl;
      const vocabulary = vocabularyFor(ev.rotation, ev);
      const scoreOn = (build, candidate) => {
        try {
          return scorer.scoreFrom(s.engine.evaluate(build, {
            target, rank: s.rank, mix: s.mix, policy: makePolicy(candidate), goal: simGoalOf(s),
          }));
        } catch { return -Infinity; }
      };
      const score = (candidate) => { totalFights++; return scoreOn(kit.loadout, candidate); };
      // The workers this round's lists are played on, let go before the kit
      // search that follows starts its own.
      const lists = workers > 0 ? createListScorer({
        engine: s.engine, size: workers, scoreHere: scoreOn,
        search: { target, rank: s.rank, mix: s.mix, goal: s.goal, weights: s.weights, simGoal: simGoalOf(s), refLoadout: loadout },
      }) : null;
      let got;
      try {
        got = searchApl({
          score, ids, vocabulary, restarts, seed: 0x9e3779b9 + round,
          onProgress: process.stderr.isTTY
            ? (p) => process.stderr.write(`\r  round ${round}: ${p.evaluations} fights, best ${p.best.toFixed(1)}   `)
            : null,
          startFrom: seedApl,
          ...(lists ? {
            scoreMany: (apls) => {
              const values = lists.scoreMany(kit.loadout, apls);
              for (const v of values ?? []) if (v !== undefined) totalFights++;
              return values;
            },
          } : {}),
        });
      } finally { lists?.close(); }
      apl = got.apl;
      aplScore = got.score;
      totalRepeats += got.cacheHits ?? 0;
      log.push({
        round, what: 'rotation', score: aplScore, fights: got.evaluations,
        vocab: vocabulary.length, trace: got.trace,
      });
      if (aplScore > best.score + 1e-9) best = { kit, apl, score: aplScore };

      // --- then the kit again, this time answering to that rotation ---------
      // `appendUnlisted` because the kit search moves underneath the list: a
      // change that slots a NEW weapon skill would otherwise be judged with
      // that skill never pressed, so every such change looks like a loss. An
      // explicit drop still sticks.
      const answered = repairApl(apl, ids);
      const next = kitSearch(makePolicy(answered, { appendUnlisted: true }), { apl: answered, opts: { appendUnlisted: true } });
      log.push({ round, what: 'kit', score: next.score });
      if (next.score > best.score + 1e-9) { kit = next; best = { kit, apl, score: next.score }; }
      else break;   // neither half moved; the loop has converged
    }
    if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(60) + '\r');

    // --- report -------------------------------------------------------------
    const finalEv = s.engine.evaluate(best.kit.loadout, {
      target, rank: s.rank, mix: s.mix, policy: best.apl ? makePolicy(best.apl) : null,
      goal: simGoalOf(s),
    });
    console.log(f.header(s.engine, VERSION) + '\n');
    console.log(`${f.bold(loadout.class + ' ' + s.level)} - searching for a rotation, maximising `
      + `${f.bold(s.goal)} vs ${target.name}`);
    if (finalEv.profile) console.log(f.profileBlock(finalEv.profile));
    console.log(f.dim(`main hand ${f.short(loadout.gear.Slot_Weapon1.item)}`
      + (loadout.gear.Slot_Weapon2?.item ? `   arsenal ${f.short(loadout.gear.Slot_Weapon2.item)}` : '')
      + `\n${totalFights} simulated fights in ${((Date.now() - t0) / 1000).toFixed(1)}s over `
      + `${rounds} round${rounds === 1 ? '' : 's'} of (rotation, then kit)`
      + (totalRepeats
        ? `\n${totalFights + totalRepeats} lists considered - ${totalRepeats} of them were lists `
          + 'this search had already played, and were re-scored from the memo'
        : '')));
    console.log('');

    console.log(f.bold('ROTATION') + f.dim('  - walk it top to bottom, press the first line that is ready'));
    console.log(f.table(['  #', 'SKILL', 'WHEN', 'PER CAST', 'EVERY'],
      best.apl.entries.map((e, i) => {
        const line = finalEv.throughput.lines.find((l) => l.id === e.skill);
        return [`  ${i + 1}`, skillName(e.skill),
          condLabel(e.cond, skillName) || f.dim('always'),
          line ? (line.perCast.damage + line.perCast.heal + line.perCast.shield).toFixed(1) : f.dim('-'),
          line ? line.interval.toFixed(2) + 's' : f.dim('never')];
      }), { align: [null, null, null, 'r', 'r'] }));
    const never = [...(best.apl.excluded ?? []),
      ...best.apl.entries.filter((e) => !finalEv.throughput.lines.some((l) => l.id === e.skill)).map((e) => e.skill)];
    if (never.length) {
      console.log(f.dim(`  not pressed: ${[...new Set(never)].map(skillName).join(', ')}`
        + ' - the search found the clock better spent elsewhere'));
    }
    console.log(f.dim('  anything not listed is never pressed; when no line matches, you swing.'));

    console.log('\n' + f.bold('WHAT IT IS WORTH'));
    console.log(f.table(['  ', s.goal.toUpperCase(), 'VS DERIVED'], [
      ['  derived order (what every other command reports)', derivedScore.toFixed(1), ''],
      ['  searched rotation', best.score.toFixed(1),
        f.bold(((best.score / derivedScore - 1) * 100).toFixed(2) + '%')],
    ], { align: [null, 'r', 'r'] }));
    if (best.score <= derivedScore + 1e-9) {
      console.log(f.warn('  The search did not beat the baseline, so the list above IS the derived order.'));
      console.log(f.dim(`  That baseline is the better of plain priority order and a ${s.fight.lookahead}s rollout,`
        + '\n  and a rollout is not something a priority list can express - it re-simulates the next\n'
        + '  few seconds before every cast. Where the rollout wins, an APL starts behind and may\n'
        + '  not catch up. --lookahead 0 compares against plain priority order instead.'));
      // ...and, for a build with a press that lands on its caster for a
      // status that waits for a landing, of every order that places that
      // press (sim.mjs `simulate`) - with or without a lookahead.
      if (placed?.played?.length > 1) {
        console.log(f.dim(`  In this build each of those was also played ${placed.exhaustive ? 'every way' : 'several ways'} `
          + `${placed.of.map((l) => l.name).join(' and ')} can be placed (${placed.played.length} orders: as ranked, last, left out),\n`
          + '  and the baseline is the best of them - with --lookahead 0 too. bench sheet --verbose lists them.'));
      }
    }
    console.log(f.table(['  ROUND', 'SEARCHED', s.goal.toUpperCase(), 'FIGHTS'],
      log.map((l) => ['  ' + l.round, l.what, l.score.toFixed(1), l.fights ? String(l.fights) : ''])
      , { align: [null, null, 'r', 'r'] }));

    // --- is that edge real? -------------------------------------------------
    // The search runs deterministic - procs folded in at their expected rate,
    // and a cooldown handed back or a status applied at a chance, and the
    // crits a pool eats, rolled over
    // --give-back-fights timelines and averaged, which is close to the rolled
    // mean and not it
    // to the decimal. A rotation tuned on that figure still has to beat
    // the other one when the dice are actually rolled, and an edge inside the
    // spread is not an edge. This is the difference between "the search found
    // 0.4%" and "0.4% is there to find".
    const rolls = s.numFlag('validate', 200, { integer: true });
    if (rolls > 1) {
      const rolled = createEngine({
        game: typeof args.flags.game === 'string' ? args.flags.game : undefined,
        assume: s.engine.opts.assume,
        fight: { ...s.fight, count: rolls },
        classSkillSlots: args.flags['class-skills'] != null && args.flags['class-skills'] !== true
          ? Number(args.flags['class-skills']) : undefined,
      });
      const rolledTarget = rolled.combat.foe(s.targetName, s.level, s.targetLevel);
      const run = (p) => rolled.evaluate(best.kit.loadout,
        { target: rolledTarget, rank: s.rank, mix: s.mix, policy: p, goal: simGoalOf(s) }).throughput;
      const a = run(null);
      const b = run(makePolicy(best.apl));
      // Two independent means, so the difference has the pooled standard error.
      const se = Math.sqrt((a.dpsSd ** 2 + b.dpsSd ** 2) / rolls);
      const diff = b.dps - a.dps;
      // A spread of exactly zero is not a suspiciously clean result, it is a
      // build with nothing to roll: the dice touch every proc-applied dot,
      // every triggered skill, the +/-10% swing band and - since the crit
      // decomposition landed - every critical strike. A build with none of
      // those, which now means one that cannot crit either, plays out the same
      // way every time, and saying "clears the noise" about a fight that has no
      // noise would dress a tautology up as a test.
      const deterministic = a.dpsSd < 1e-9 && b.dpsSd < 1e-9;
      console.log('\n' + f.bold('AND WHETHER IT SURVIVES THE DICE')
        + f.dim(`  - ${rolls} fights each, procs and crits rolled rather than averaged`));
      console.log(f.table(['  ', 'MEAN', 'SD', ''], [
        ['  derived order', a.dps.toFixed(1), a.dpsSd.toFixed(2), ''],
        ['  searched rotation', b.dps.toFixed(1), b.dpsSd.toFixed(2), ''],
        ['  difference', (diff > 0 ? '+' : '') + diff.toFixed(2),
          deterministic ? '-' : '+/- ' + se.toFixed(2),
          deterministic ? f.dim('exact')
            : Math.abs(diff) > 2 * se ? f.bold('clears the noise')
              : f.warn('INSIDE THE NOISE - not a real edge')],
      ], { align: [null, 'r', 'r'] }));
      if (deterministic) {
        console.log(f.dim('  This build has nothing for the dice to touch - no proc-applied dot, no\n'
          + '  triggered skill and no crit chance - so every fight plays out identically and the\n'
          + `  difference is exact rather than significant. Rolling it ${rolls} times proves that,\n`
          + '  and nothing more.'));
      } else if (Math.abs(diff) <= 2 * se) {
        console.log(f.dim('  The searched rotation is not distinguishable from pressing whatever is ready.\n'
          + '  That is a fact about this build, not a failure of the search: the mechanics that\n'
          + '  reward sequencing here are mostly ones the model still refuses - see `bench audit`.'));
      }
    }

    // --- does a stat repartition change the ROTATION? -----------------------
    // Not "does this rotation still win elsewhere" - that is the weaker
    // question below. This one searches a FRESH rotation at every corner with
    // the kit held fixed, so the only thing that moved is the stats, and then
    // cross-evaluates every rotation at every corner. If the lists come out the
    // same, a rotation is a property of the weapon and the gear search can run
    // afterwards with it fixed. If they differ, the answer is "it depends", and
    // the matrix says how much it depends.
    if (args.flags['across-search'] !== undefined) {
      const corners = typeof args.flags['across-search'] === 'string'
        ? args.flags['across-search'].split(',').map((x) => resolve(x.trim(), s.engine.profiles.list().map((p) => p.id), 'profile'))
        : ['mid', 'strength', 'vitality', 'crit', 'armorpen', 'fervor'];
      const t1 = Date.now();
      let fights = 0;
      const found = new Map();
      // (The lists of every corner are played on the same workers: a job
      // carries its build, so one pool serves the six - aplpool.mjs.)
      const cornerLists = workers > 0 ? createListScorer({
        engine: s.engine, size: workers,
        scoreHere: (build, candidate) => {
          try {
            return scorer.scoreFrom(s.engine.evaluate(build, {
              target, rank: s.rank, mix: s.mix, policy: makePolicy(candidate), goal: simGoalOf(s),
            }));
          } catch { return -Infinity; }
        },
        search: { target, rank: s.rank, mix: s.mix, goal: s.goal, weights: s.weights, simGoal: simGoalOf(s), refLoadout: loadout },
      }) : null;
      try {
      for (const p of corners) {
        const l2 = { ...best.kit.loadout, profile: p };
        const ev2 = s.engine.evaluate(l2, { target, rank: s.rank, mix: s.mix, goal: simGoalOf(s) });
        const ids2 = ev2.throughput.lines.filter((x) => x.kind === 'active').map((x) => x.id);
        const score2 = (apl2) => {
          fights++;
          try {
            return scorer.scoreFrom(s.engine.evaluate(l2, {
              target, rank: s.rank, mix: s.mix, policy: makePolicy(apl2), goal: simGoalOf(s),
            }));
          } catch { return -Infinity; }
        };
        if (process.stderr.isTTY) process.stderr.write(`\r  searching ${p}: ${fights} fights   `);
        const got = searchApl({
          score: score2, ids: ids2, vocabulary: vocabularyFor(ev2.rotation, ev2),
          restarts, seed: 0x9e3779b9, startFrom: derivedApl(ids2),
          ...(cornerLists ? {
            scoreMany: (apls) => {
              const values = cornerLists.scoreMany(l2, apls);
              for (const v of values ?? []) if (v !== undefined) fights++;
              return values;
            },
          } : {}),
        });
        found.set(p, { apl: got.apl, own: got.score, derived: scorer.scoreFrom(ev2) });
      }
      } finally { cornerLists?.close(); }
      if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(50) + '\r');

      console.log('\n' + f.bold('DOES THE STAT SPREAD CHANGE THE ROTATION?')
        + f.dim(`  - a fresh search at each corner, kit held fixed, ${fights} fights in `
          + `${((Date.now() - t1) / 1000).toFixed(1)}s`));
      const sig = (apl) => apl.entries
        .map((e) => skillName(e.skill) + (e.cond.kind === 'always' ? '' : `[${condLabel(e.cond, skillName)}]`))
        .join(' > ');
      console.log(f.table(['  CORNER', 'DERIVED', 'SEARCHED', 'GAIN', 'THE ROTATION IT WANTS'],
        corners.map((p) => {
          const g = found.get(p);
          return ['  ' + p, g.derived.toFixed(1), g.own.toFixed(1),
            ((g.own / g.derived - 1) * 100).toFixed(2) + '%', sig(g.apl)];
        }), { align: [null, 'r', 'r', 'r'] }));

      // The transfer matrix. Row = the rotation found at that corner, column =
      // the corner it is being played at, cell = how far below that corner's
      // OWN best it lands. A row of zeroes is a rotation that costs nothing to
      // carry everywhere.
      console.log('\n' + f.bold('AND WHAT IT COSTS TO CARRY ONE EVERYWHERE')
        + f.dim('  - % below the best rotation for that corner'));
      const cell = (from, to) => {
        const l2 = { ...best.kit.loadout, profile: to };
        try {
          const v = scorer.scoreFrom(s.engine.evaluate(l2, {
            target, rank: s.rank, mix: s.mix, policy: makePolicy(found.get(from).apl),
            goal: simGoalOf(s),
          }));
          return (v / found.get(to).own - 1) * 100;
        } catch { return NaN; }
      };
      const worst = new Map();
      const rows = corners.map((from) => {
        const cells = corners.map((to) => cell(from, to));
        worst.set(from, Math.min(...cells.filter(Number.isFinite)));
        return ['  ' + from, ...cells.map((v) => (Number.isFinite(v) ? v.toFixed(2) + '%' : '-'))];
      });
      console.log(f.table(['  FOUND AT', ...corners], rows, { align: [null, ...corners.map(() => 'r')] }));
      const best1 = [...worst.entries()].sort((a, b) => b[1] - a[1])[0];
      console.log(f.dim(`\n  Carrying one rotation everywhere costs at most `
        + `${Math.abs(best1[1]).toFixed(2)}% if you pick the one found at "${best1[0]}".\n`
        + '  A distinct list per corner is only worth writing down if that number is one you care about.'));
    }

    // --- does it transfer? --------------------------------------------------
    // The entire reason to search a POLICY rather than a sequence is that its
    // conditions are re-evaluated against whatever build wears it. That is a
    // claim, and it is checkable: run this rotation at other corners of the
    // stat space and see whether it still beats pressing whatever is ready
    // there. A rotation that only wins at the corner it was tuned on is a
    // rotation for that corner.
    if (s.profile && args.flags.across !== undefined) {
      const others = typeof args.flags.across === 'string'
        ? args.flags.across.split(',').map((x) => resolve(x.trim(), s.engine.profiles.list().map((p) => p.id), 'profile'))
        : ['zero', 'mid', 'full', 'crit', 'armorpen', 'fervor'];
      console.log('\n' + f.bold('AND WHETHER IT TRANSFERS')
        + f.dim('  - the same rotation, re-evaluated at other stat corners'));
      const rows = [];
      for (const p of others) {
        const l2 = { ...best.kit.loadout, profile: p };
        let der, run;
        try {
          der = scorer.scoreFrom(s.engine.evaluate(l2, { target, rank: s.rank, mix: s.mix, goal: simGoalOf(s) }));
          run = scorer.scoreFrom(s.engine.evaluate(l2, {
            target, rank: s.rank, mix: s.mix, policy: makePolicy(best.apl), goal: simGoalOf(s),
          }));
        } catch { continue; }
        rows.push(['  ' + p + (p === s.profile ? f.dim('  (tuned here)') : ''),
          der.toFixed(1), run.toFixed(1),
          ((run / der - 1) * 100).toFixed(2) + '%',
          run >= der - 1e-6 ? f.dim('holds') : f.warn('LOSES to the derived order')]);
      }
      console.log(f.table(['  PROFILE', 'DERIVED', 'THIS ROTATION', 'GAIN', ''], rows,
        { align: [null, 'r', 'r', 'r'] }));
      console.log(f.dim('  A rotation that only wins where it was tuned is a rotation for that corner.\n'
        + '  One that holds everywhere is a rotation for the weapon, which is the thing worth having.'));
    }

    // How much of the search agreed. Restarts are independent climbs from
    // random lists, so the fraction that reach the same score is the honest
    // evidence that this is an optimum rather than the best of a few tries.
    const top = log.filter((l) => l.what === 'rotation');
    if (top.length && top[0].trace) {
      const tr = top[top.length - 1].trace;
      const hit = tr.filter((x) => x.score >= best.score - 1e-6).length;
      console.log(f.dim(`\n  ${hit} of ${tr.length} independent restarts reached this score`
        + `; worst reached ${Math.min(...tr.map((x) => x.score)).toFixed(1)}.`));
    }

    console.log('\n' + f.talentBlock(s.engine, best.kit.loadout, best.kit.talentAlloc, best.kit.talentCoverage));
    console.log('\n' + f.bold('SKILLS'));
    console.log(f.skillsBlock(s.engine, best.kit.loadout, finalEv, { pinnedSkills: pins.pinnedSkills }));
    console.log('\n' + f.runeBlock(s.engine, best.kit.loadout, finalEv));
    if (typeof args.flags.json === 'string') {
      writeFileSync(args.flags.json, JSON.stringify({
        version: VERSION, cdbSha: s.engine.meta.cdbSha, bootSha: s.engine.meta.bootSha,
        goal: s.goal, weights: s.weights, target: s.targetName, targetLabel: target.name,
        fervorScope: s.engine.opts.assume.fervorScope,
        tickSource: s.engine.opts.assume.tickSource,
        fps: s.engine.opts.assume.fps,
        stars: s.stars, rank: s.rank, ...(s.engine.opts.weaponRanks ? { weaponRanks: s.engine.opts.weaponRanks } : {}), level: s.level, mix: s.mix, rarityRoll: s.rarityRoll,
        fight: s.fight.seconds, fights: s.fight.count, giveBackFights: s.fight.giveBackFights, targets: s.fight.targets,
        targetHealth: s.fight.targetHealth,
        lookahead: s.fight.lookahead,
        profile: s.profile, profileValues: s.profileValues,
        pinned: { gear: [...pins.pinnedGear], augments: [...pins.pinnedAug], skills: [...pins.pinnedSkills] },
        build: best.kit.loadout,
        // The rotation is part of the result, so it round-trips with the build.
        rotation: best.apl,
        metrics: {
          derived: derivedScore, searched: best.score,
          dps: finalEv.throughput.dps, hps: finalEv.throughput.hps,
          sps: finalEv.throughput.sps, ehp: finalEv.survivability.ehp,
        },
        sheet: Object.fromEntries(finalEv.sheet),
        unmodelled: finalEv.throughput.unmodelled,
        assumptions: s.engine.audit,
      }, null, 2));
      console.log(f.dim(`\nwrote ${args.flags.json}`));
    }
    console.log('\n' + f.auditBlock(s.engine));
  },

  profiles(args) {
    const s = commonSetup(args);
    const want = typeof args.flags.class === 'string'
      ? resolve(args.flags.class, s.engine.cat.classes.flatMap((c) => [c.unit, c.aptitude]), 'class')
      : null;
    console.log(f.header(s.engine, VERSION, { priced: false }) + '\n');
    const classes = want
      ? s.engine.cat.classes.filter((c) => c.unit === want || c.aptitude === want)
      : s.engine.cat.classes;
    console.log(f.dim(
      'A profile PINS every stat to a flat number, replacing whatever the level curve and the\n'
      + 'gear would have produced. Then a weapon or a rotation can be compared with nothing else\n'
      + 'moving - two weapons differ only in the kit they grant and the coefficients they scale by,\n'
      + 'not in which is the better stat stick. The weapon slots stay live; the armour is gone.\n'
      + `The rig is ${'50'} everywhere and ${'100'} on the one stat a profile names, so `
      + '`crit` minus `mid`\nis exactly "+50 CritChanceRating and nothing else moved". '
      + '--profile-base and --profile-peak\nmove both numbers. The budgets below are context, not the source: they say what a real\n'
      + 'set would deliver, so you can see how far from a real character the rig sits.\n'));
    for (const c of classes) {
      const b = s.engine.profiles.budgetsFor(c.unit, s.level);
      console.log(f.bold(`${c.unit} - what one full set delivers at level ${s.level}`));
      const rows = [];
      if (b.primary) rows.push(['  primary', b.primary.atb, b.primary.amount.toFixed(1), '']);
      if (b.vitality) rows.push(['  vitality', b.vitality.atb, b.vitality.amount.toFixed(1), '']);
      if (b.armor) rows.push(['  armor', b.armor.atb, b.armor.amount.toFixed(1), 'from props.armorReduction, not the authored columns']);
      for (const r of b.ratings) {
        rows.push(['  ratings', r.atb, r.amount.toFixed(1),
          r.factions.length ? `factions ${r.factions.join('/')}` : '']);
      }
      console.log(f.table(['  GROUP', 'ATTRIBUTE', 'FULL SET', 'NOTE'], rows,
        { align: [null, null, 'r'] }));
      console.log(f.dim('  One budget is split across the ratings your factions give you, so the three\n'
        + '  rating rows above are one 100%, not three.'));
      console.log('');
    }
    const rows = s.engine.profiles.list().map((p) => {
      const r = s.engine.profiles.resolve(p.id, classes[0].unit, s.level, s.profileValues);
      return ['  ' + p.id, p.desc,
        r.peakAtb ? `${r.peakAtb} ${r.peak} vs ${r.base} elsewhere` : `all ${r.base}`];
    });
    console.log(f.bold('PROFILES') + '\n' + f.table(['  NAME', 'WHAT IT IS', 'PINS'], rows));
    console.log(f.dim(`\n  bench sheet --class ${classes[0].unit} --profile armorpen --pin weapon1=GA_Craft`
      + `\n  bench weapons --class ${classes[0].unit} --profile armorpen`));
  },

  weapons(args) {
    const s = commonSetup(args);
    // `--across` answers the question the whole decomposition rests on: does the
    // ranking depend on the stats? If it does not, a weapon and its skills are
    // one decision and the gear search runs afterwards with them fixed.
    const across = typeof args.flags.across === 'string'
      ? args.flags.across.split(',').map((x) => resolve(x.trim(), s.engine.profiles.list().map((p) => p.id), 'profile'))
      : (args.flags.across === true ? ['zero', 'mid', 'full', 'crit', 'armorpen', 'fervor'] : null);
    if (across) return compareAcrossProfiles(s, args, across);
    if (!s.profile) {
      die('bench weapons needs a --profile, so every weapon is compared at the same stats.\n'
        + '  Without one the answer is "whichever weapon the gear search happened to like".\n'
        + '  `bench profiles` lists them; `--profile armorpen` is the usual place to start,\n'
        + '  `--across` runs several and reports how much the ranking moves between them,\n'
        + '  and `--pairs` sweeps every ORDERED (mainhand, arsenal) pair.');
    }
    // The arsenal is not a lesser copy of the mainhand: it grants two chosen
    // skills and 0.4 of its stats, and no chain. So the pair is ordered, and
    // --pairs is the sweep that treats it that way.
    if (args.flags.pairs) {
      const top = args.flags.top != null && args.flags.top !== true ? Number(args.flags.top) : 6;
      if (!Number.isFinite(top) || top < 2) die('--top needs a number of weapons to pair, at least 2');
      return sweepWeaponPairs(s, args, top);
    }
    const target = s.engine.combat.foe(s.targetName, s.level, s.targetLevel);
    const base = loadBuild(args, s.engine, s.level, s.saved);
    const cls = s.engine.cat.classes.find((c) => c.unit === base.class);
    const restarts = s.numFlag('restarts', 1, { integer: true });
    // (Each search of the sweep prices on worker threads, as `bench optimize`
    // does - --workers, 0 for this thread alone; its answer is the same.)
    const workers = workersFlag(args);
    const arsenal = !args.flags['no-arsenal'];

    // Every distinct mainhand this class can hold. Rarity is pinned to the
    // authored one unless --rarity-roll asks otherwise, because a weapon
    // comparison should not also be a comparison of how lucky the drop was.
    const seen = new Set();
    const weapons = [];
    for (const c of s.engine.cat.candidates('Slot_Weapon1', {
      aptitude: cls.aptitude, charLevel: s.level, rarities: s.rarities,
      exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
    })) {
      if (seen.has(c.item.id)) continue;
      seen.add(c.item.id);
      weapons.push(c);
    }

    const t0 = Date.now();
    const rows = [];
    let n = 0;
    for (const c of weapons) {
      if (process.stderr.isTTY) process.stderr.write(`\r  ${++n}/${weapons.length} ${c.item.id}      `);
      const loadout = {
        ...base, gear: {}, augments: {}, skills: {}, runes: {}, talents: {},
        profile: s.profile, profileValues: s.profileValues,
      };
      loadout.gear.Slot_Weapon1 = {
        item: c.item.id, rarity: c.rarity, generic: c.generic ?? null,
        stars: s.stars === 'max' ? s.engine.cat.maxStars(c.item, c.rarity)
          : Math.min(s.stars, s.engine.cat.maxStars(c.item, c.rarity)),
      };
      // Everything except the mainhand is pinned: the profile is the armour,
      // and the augment sockets are left empty so a weapon is compared on the
      // kit it grants rather than on the enchants it can host.
      const pinnedGear = new Set(s.engine.cat.combatSlots().map((x) => x.id));
      if (arsenal) pinnedGear.delete('Slot_Weapon2');
      const pinnedAug = new Set();
      let res;
      try {
        res = optimize(s.engine, {
          loadout, pinnedGear, pinnedAug, goal: s.goal, weights: s.weights, target,
          rank: s.rank, mix: s.mix, rarities: s.rarities, stars: s.stars,
          exclude: s.exclude, rarityRoll: s.rarityRoll, rarityCap: s.rarityCap,
          talentPoints: s.talentPoints, allowEmpty: true, restarts, workers,
        });
      } catch (err) {
        rows.push({ id: c.item.id, name: c.item.name ?? c.item.id, error: err.message, source: sourceCell(s.engine.cat, c.item, { charLevel: s.level, rarity: c.rarity }) });
        continue;
      }
      const ev = res.evaluation;
      // What the weapon grants, not only what was chosen: a pool of three that
      // hands you two plus an always-on passive reads as one skill otherwise.
      const pool = s.engine.plan.pools(res.loadout).find((p) => p.key === 'Slot_Weapon1');
      rows.push({
        id: c.item.id,
        name: c.item.name ?? c.item.id,
        type: s.engine.cat.handednessOf(c.item) ?? '',
        score: res.score,
        chain: ev.rotation.filler.length,
        skills: (res.loadout.skills?.Slot_Weapon1 ?? []),
        slots: pool ? `${res.loadout.skills?.Slot_Weapon1?.length ?? 0}/${pool.options?.length ?? 0}` : '',
        arsenal: res.loadout.gear.Slot_Weapon2?.item ?? null,
        gaps: (ev.throughput.unmodelled ?? []).filter((u) => u.source !== 'talent'),
        source: sourceCell(s.engine.cat, c.item, { charLevel: s.level, rarity: c.rarity }),
      });
    }
    if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(50) + '\r');

    console.log(f.header(s.engine, VERSION) + '\n');
    console.log(`${f.bold(base.class + ' ' + s.level)} - every mainhand, ranked by ${f.bold(s.goal)} vs ${target.name}`);
    console.log(f.profileBlock(s.engine.profiles.resolve(s.profile, base.class, s.level, s.profileValues)));
    console.log(f.dim(`${weapons.length} weapons in ${((Date.now() - t0) / 1000).toFixed(1)}s   `
      + `weapon mastery: rank ${s.rank}   skills, talents and runes chosen per weapon   `
      + `arsenal: ${arsenal ? 'searched' : 'empty'}   no armour, no offhand, no augments`));
    console.log('');
    rows.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
    const best = rows[0]?.score ?? 0;
    console.log(f.table([s.goal.toUpperCase(), 'VS BEST', 'WEAPON', 'HANDS', 'CHAIN', 'SLOTS', 'SKILLS TAKEN', 'GAPS', 'SOURCE'],
      rows.map((r) => (r.error
        ? [f.warn('-'), '', r.name, '', '', '', f.warn(r.error), '', r.source]
        : [r.score.toFixed(1), best > 0 ? ((r.score / best - 1) * 100).toFixed(1) + '%' : '',
          r.name, r.type, String(r.chain), r.slots,
          r.skills.map((x) => ruleName(s.engine.cdb, x)).join(', '),
          r.gaps.length ? f.warn(String(r.gaps.length)) : '', r.source])),
      { align: ['r', 'r'] }));

    const gaps = new Map();
    for (const r of rows) {
      for (const g of r.gaps ?? []) if (!gaps.has(g.id)) gaps.set(g.id, g.why);
    }
    if (gaps.size) {
      console.log('\n' + f.bold(`NOT SCORED (${gaps.size})`) + f.dim(' - what these weapons declare that the model cannot price'));
      const named = new Map();
      for (const id of gaps.keys()) {
        const nm = ruleName(s.engine.cdb, id);
        named.set(nm, (named.get(nm) ?? 0) + 1);
      }
      for (const [id, why] of gaps) {
        // Five weapon types share the name "Weapon Upgraded" and they are five
        // different rows, so the id goes in wherever the name does not identify.
        const nm = ruleName(s.engine.cdb, id);
        const label = named.get(nm) > 1 || nm === id ? `${nm} (${id})` : nm;
        console.log(`  ${label}  ${f.dim(why)}`);
      }
    }
    console.log('\n' + f.dim('CHAIN is how many links the base-attack chain has. A weapon whose kit the model\n'
      + 'cannot read scores low for a reason the GAPS column names, not because it is weak.\n'
      + 'SOURCE is where the weapon comes from (`bench shops` lists every merchant); a merchant is named\n'
      + 'first only when its copy is the one scored - a bought weapon is made at its row\'s level, so\n'
      + 'otherwise it follows the other sources with the level it makes the weapon at (inferred). A row\n'
      + 'the search holds back is ranked only under --include-all, and says why there.'));
  },

  // The patch-day pipeline. `bench update` diffs the install against the
  // committed fingerprint and prints the work list; --reanchor rewrites the
  // citations whose function merely moved; --accept records the new state
  // once the work is done (or consciously deferred). The two halves are
  // independent on purpose: a bytecode the reader cannot parse (a new HLB
  // version, a new opcode) must not hide the data drift, so the cdb half runs
  // regardless and the citations are reported as UNCHECKED.
  async update(args) {
    // --game lands in flags, so hand it back to the locator or it falls
    // through to the cached path - and with a live and a PTR install side by
    // side that is a report about the wrong build.
    const gameArgv = typeof args.flags.game === 'string' ? ['--game', args.flags.game, ...args._] : args._;
    const game = requireGame(gameArgv);
    // The install marked before the first file a hash is read from (data.cdb
    // here, the level archives and hlboot.dat below), so that an --accept can
    // tell the folder did not move under the report (readUnderMarks).
    const { value: cdb, moved: movedSince } = readUnderMarks(game, () => loadCdb({ game, quiet: true }));
    const srcDir = fileURLToPath(new URL('../src', import.meta.url));
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const withStale = !!args.flags['with-stale-citations'];
    const withUnread = !!args.flags['with-unread-citations'];
    // Which build this is, from which branch, and whether Steam calls it the
    // live one (a custody copy's record is held to the hashes just read).
    const identity = installIdentity(game, { meta: cdb.meta });
    const preview = !!args.flags.preview;

    // A record (--reread, --settle, --reviewed) runs alone and returns: a flag
    // of the report or of an acceptance beside it would be dropped without a
    // word, and a script would take the exit 0 for an acceptance.
    // (Each of these names is read under its own name elsewhere in update().)
    const record = ['reread', 'settle', 'reviewed'].find((name) => args.repeated[name]);
    const beside = record ? ['accept', 'preview', 'with-stale-citations', 'with-unread-citations', 'reanchor', 'write', 'only', 'against', 'row', 'json'].filter((name) => args.flags[name] != null && args.flags[name] !== false) : [];
    if (beside.length) {
      die(`--${record} records, and runs nothing else: ${beside.map((k) => `--${k}`).join(', ')} would not run - nothing was recorded; give ${beside.length === 1 ? 'it' : 'them'} a run of ${beside.length === 1 ? 'its' : 'their'} own.`);
    }

    // Refused before anything is computed: nothing below may tempt a write.
    if (args.flags.accept && args.flags.against) {
      console.log(f.warn(`Not accepted: ${acceptGate({ against: true }).reason}.`));
      process.exitCode = 1;
      return;
    }
    // --row prints one row's changes and writes nothing, so a --json beside
    // it is refused rather than taken and left unwritten (`--row rarity:Epic
    // --json row.json` exited 0 with no file).
    if (args.flags.row && !args.flags.reanchor && args.flags.json != null) {
      die('bench update --row prints one row\'s changes and writes no JSON - run it without --json '
        + '(bench update --json writes the whole report, bench-drift.json by default).');
    }

    let code = null, codeError = null;
    try { code = readHlb(requireBoot(gameArgv)); } catch (e) { codeError = e.message; }

    // --against <path>: diff against an older copy of the data instead of the
    // committed fingerprint - a data.cdb pulled out of an old depot, or a whole
    // install folder. The schema diff can only speak from a real old build,
    // and the fingerprint carries one only from the first --accept after
    // schemas were tracked. Old ROWS are what lets a changed row say what
    // changed in it: --against has them, and so does the copy --accept leaves
    // in .cache/ on the machine that accepted.
    const committed = loadFingerprint(repoRoot);
    let stored = committed, oldCdb = null, oldCode = null, oldCodeError = null;
    // --replaced <a kept copy of the build the stored fingerprint is>: its
    // bytecode, for the functions cited since that acceptance - the record
    // holds no body for them, and whether the fight moved (combatVerdict)
    // holds each to its body there. Only a copy of THAT build: its data and
    // code hash to the stored fingerprint's.
    let replacedCode = null, replacedCdb = null, replacedNote = null;
    if (args.flags.replaced != null) {
      const p = args.flags.replaced;
      if (typeof p !== 'string' || !existsSync(join(p, 'hlboot.dat'))) throw new Error('--replaced needs a kept copy of the build the stored fingerprint is: an install folder, with its data.cdb and hlboot.dat');
      let meta = null;
      try { replacedCdb = loadCdb({ game: p, quiet: true }); meta = replacedCdb.meta; } catch (e) { replacedNote = `--replaced: ${p} could not be read (${e.message.split('\n')[0]})`; }
      if (meta && (meta.cdbSha !== committed?.cdbSha || (committed?.bootSha && meta.bootSha !== committed.bootSha))) {
        replacedNote = `--replaced: ${p} is not the build the stored fingerprint is (cdb ${String(meta.cdbSha).slice(0, 12)} against ${String(committed?.cdbSha).slice(0, 12)}) - not read`;
        replacedCdb = null;
      } else if (meta) {
        try { replacedCode = readHlb(join(p, 'hlboot.dat')); } catch (e) { replacedNote = `--replaced: its hlboot.dat could not be read (${e.message})`; }
      }
    }
    if (args.flags.against) {
      if (typeof args.flags.against !== 'string') throw new Error('--against needs a path: a data.cdb file or an install folder');
      const p = args.flags.against;
      if (!existsSync(p)) throw new Error(`--against: ${p} does not exist`);
      oldCdb = statSync(p).isDirectory()
        ? loadCdb({ game: p, quiet: true })
        : new Cdb(JSON.parse(readFileSync(p, 'utf8')), { game: p, cdbSha: null, bootSha: null });
      // An install folder has its bytecode beside its data: a CHANGED body
      // is then diffed against the function of that name there, when it has
      // the shape the fingerprint recorded (explainChanged).
      if (statSync(p).isDirectory() && existsSync(join(p, 'hlboot.dat'))) {
        try { oldCode = readHlb(join(p, 'hlboot.dat')); } catch (e) { oldCodeError = e.message; }
      }
      // The data of the old copy, and the code half of the committed
      // fingerprint: an old data.cdb has no bytecode beside it. (An install
      // folder's loader column types are its own bytecode's.)
      stored = fingerprintAgainst(oldCdb, committed, `${p} (--against)`, { code: oldCode });
    } else if (committed) {
      const raw = loadAcceptedRows(repoRoot, committed.cdbSha);
      if (raw) oldCdb = new Cdb(raw, { game: acceptedRowsPath(repoRoot), cdbSha: raw.cdbSha, bootSha: null });
      // ...or the rows of the --replaced copy, which are that build's own.
      if (!oldCdb && replacedCdb) oldCdb = replacedCdb;
    }
    // --acquisition-from <folder | file>: how items were obtained on the build
    // before this one stands in for a stored fingerprint that holds no record
    // of it - the first update after the record existed, which would otherwise
    // diff nothing of it. Everything else stays the stored fingerprint's.
    //   a KEPT COPY of that build (its install folder, tools/custody.mjs): its
    //     record is built here, by THIS reader, from the copy's own data, level
    //     files and bytecode - so no change to the reader between keeping the
    //     copy and the update stands between it and the diff;
    //   the record `bench shops --json <file>` saved on it: diffed only by the
    //     reader version that wrote it (diffAcquisition).
    // A stored record another version of the reader wrote is one the stored
    // side lacks as well: nothing diffs it (diffAcquisition), and after the
    // reader's version moves that is the committed record on every update
    // until the next --accept. It is replaced, and the line says so.
    let staleAcq = null;
    if (args.flags['acquisition-from'] != null) {
      const file = args.flags['acquisition-from'];
      if (typeof file !== 'string') {
        throw new Error('--acquisition-from needs a kept copy of the build before this one (its install folder) or the record `bench shops --json <file>` saved on it');
      }
      if (!existsSync(file)) throw new Error(`--acquisition-from: ${file} does not exist`);
      if (!stored) throw new Error('--acquisition-from stands in for one part of a stored fingerprint, and there is no stored fingerprint');
      if (stored.acquisition && stored.acquisition.v !== ACQUISITION_VERSION) {
        staleAcq = `, in place of the stored record, which another version of the reader wrote (v${stored.acquisition.v ?? '?'})`;
      } else if (stored.acquisition) {
        throw new Error(`--acquisition-from stands in for a record of how items are obtained that the stored side lacks, and ${args.flags.against ? `the --against copy (${args.flags.against})` : 'the committed fingerprint'} has one this reader diffs - it is what is diffed`);
      }
      if (statSync(file).isDirectory()) {
        let kept;
        try { kept = loadCdb({ game: file, quiet: true }); } catch (e) {
          throw new Error(`--acquisition-from: ${file} is not a copy of an install the bench can read (${String(e.message).split('\n')[0]})`);
        }
        // Its build: the custody record beside the game files, else the name
        // tools/custody.mjs gives the folder (<buildid>_<date>_manifest-<manifest>).
        let build = null;
        try { build = JSON.parse(readFileSync(join(file, 'custody.json'), 'utf8')).buildid ?? null; } catch { /* no custody record */ }
        build ??= /^(\d+)_\d{4}-\d{2}-\d{2}_manifest-/.exec(basename(resolvePath(file)))?.[1] ?? null;
        // {v, error} when the reader cannot read the copy: diffAcquisition
        // routes that as work, and says nothing was compared.
        const print = acquisitionPrintOf(kept);
        if (!print) throw new Error(`--acquisition-from: ${file} holds no item sheet to read`);
        stored = { ...stored, acquisition: { ...print, baseline: `the kept copy ${file}${build ? ` (build ${build})` : ''}, read by this reader${staleAcq ?? ''}` } };
      }
    }
    if (args.flags['acquisition-from'] != null && !statSync(args.flags['acquisition-from']).isDirectory()) {
      const file = args.flags['acquisition-from'];
      let saved;
      try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`--acquisition-from: ${file} is not JSON (${e.message})`); }
      if (!Array.isArray(saved?.offers) || !Array.isArray(saved?.shapes) || !Array.isArray(saved?.currencies)) {
        throw new Error(`--acquisition-from: ${file} is not a record \`bench shops --json\` writes (no offers, shapes and currencies in it)`);
      }
      // The fingerprint's record is judged for the live server: one saved for
      // another (`bench shops --branch public-test-branch` judges for "beta")
      // opens what live keeps shut, and every offer it opened would read as
      // moved.
      if (saved.branch?.server !== 'live') {
        throw new Error(`--acquisition-from: ${file} was judged for ${saved.branch?.server ? `the "${saved.branch.server}" server (\`bench shops --json --branch ${saved.branch.asked ?? saved.branch.server}\` wrote it)` : 'no server it names'}, `
          + 'and the fingerprint\'s record is judged for "live" - save the record with `bench shops --json <file>`, no --branch');
      }
      // Marked as another build's (`baseline`): everything else in this report
      // runs from the stored fingerprint's build, and the diffs must not mix
      // the two (drift.mjs diffFingerprints, workList's walked notes).
      stored = { ...stored, acquisition: { ...acquisitionPrint(saved), baseline: `the record saved in ${file}${saved.install?.buildid ? ` (build ${saved.install.buildid})` : ''}${staleAcq ?? ''}` } };
    }
    // The qualified names, body shapes and stub annotations a previous
    // --accept recorded. They describe the bytecode, not the data, so they
    // are consulted whatever the data is being diffed against.
    const known = committed?.citations ?? null;
    // Citations are scanned wherever they are stated as current fact: the
    // model, the commands, the tools, the UI server, the living docs, and the
    // comment lines of the suite.
    const roots = citationRoots(repoRoot);
    const current = buildFingerprint(cdb, { code, srcDir: roots, known, prev: committed });
    // What an acceptance of this run records of the build (steamRecordOf).
    current.steam = steamRecordOf(identity);
    // ...and with them what the last acceptance deferred: where each of
    // those citations was estimated to be when it was let through.
    const deferredList = committed?.staleCitations ?? null;
    // The --against install's bytecode too: a record made by another listing
    // version's rules is re-derived from it where it holds the accepted body.
    const oldLabel = args.flags.against ? `${basename(String(args.flags.against))} (--against)` : null;
    // (This install's build: a line that names another one is a read of that
    // build, said and judged there - ELSEWHERE.)
    const cites = code ? resolveCitations(code, roots, { known, deferred: deferredList, oldCode, oldLabel, build: identity.build ?? null }) : { resolved: {}, report: [], sites: [] };
    // The ledger (model/worklog.json): the re-reads of changed formulas, and
    // what the last acceptance left owed. A changed body blocks --accept
    // until a re-read of the body it has now is on the record.
    const worklog = loadWorklog(repoRoot);
    const bodies = code ? changedBodies(cites.report, code, known) : [];
    // The citations written since the table was recorded, on another build
    // than the one it was recorded on: the table holds no body for them, so
    // nothing on the record says which body each sentence was read against
    // (`unreadCites`; one entry per function in `neverRecorded`) - and the
    // functions an earlier acceptance took in so (`takenUnread`), still owed.
    const sameBoot = !!committed?.bootSha && committed.bootSha === cdb.meta.bootSha;
    const unreadCites = code ? unreadCitations(cites.report, { sameBoot }) : [];
    const neverRecorded = neverRecordedBodies(unreadCites, code);
    const takenUnread = code ? acceptedUnread(committed, cites.report, code, { rereads: worklog.rereads }) : [];
    const takenOpen = new Map(takenUnread.filter((d) => d.open).map((d) => [d.qualified, d]));
    for (const c of cites.report) if (takenOpen.has(c.qualified)) c.acceptedUnread = { since: takenOpen.get(c.qualified).since };
    // What --reread can record: a changed body, one never recorded, and one an
    // earlier acceptance took in unread and still owes - each for the body it
    // has now (rereadOf ties a re-read to that shape).
    const rereadable = [...bodies];
    for (const b of [...neverRecorded, ...takenUnread.filter((d) => d.open && d.shapeNow)]) {
      if (!rereadable.some((x) => x.qualified === b.qualified)) rereadable.push(b);
    }
    const gate = acceptGate({ report: cites.report, codeError, withStale, levels: { was: committed?.prefabs ?? null, now: current.prefabs ?? null }, neverRecorded, withUnread, install: identity, preview, bodies, rereads: worklog.rereads });
    // The gate once more just before anything is written, with what moved in
    // the install since the report began: Steam's state, hlboot.dat and every archive.
    const finalGate = () => acceptGate({
      report: cites.report, codeError, withStale, levels: { was: committed?.prefabs ?? null, now: current.prefabs ?? null }, neverRecorded, withUnread, install: identity, preview, bodies, rereads: worklog.rereads,
      moved: movedSince(cdb.meta),
    });
    if (worklog.error && (args.flags.accept || args.repeated.reread || args.repeated.settle || args.repeated.reviewed)) {
      die(`model/worklog.json is there and ${worklog.error} - an acceptance, a re-read, a settlement and a review all write it, so none runs until it reads as a ledger again (git shows what changed in it).`);
    }

    if (args.flags.note != null && !args.repeated.reread && !args.repeated.settle && !args.repeated.reviewed) die('--note is the note a --reread, a --settle or a --reviewed is recorded with; on its own it records nothing.');
    if ([args.repeated.reread, args.repeated.settle, args.repeated.reviewed].filter(Boolean).length > 1) die('--reread, --settle and --reviewed are separate records: run them one at a time.');
    if (args.flags.evidence != null && !args.repeated.settle) die('--evidence is the file a --settle is recorded on; on its own it settles nothing.');
    if (args.flags.void != null && !args.repeated.settle) die('--void goes with --settle <kind:id> and a --note that says why the item needs nothing; on its own it records nothing.');
    if (args.flags.void != null && args.flags.evidence != null) die('--void records that an item needs nothing, on a note - not on evidence: run it without --evidence.');

    // --reviewed <function|all> --note "<who reviewed them, and the verdict>":
    // the owner's review of recorded re-reads, on the record. Every report
    // lists a re-read until it is reviewed (rereadListing). Nothing else runs.
    if (args.repeated.reviewed) {
      const note = typeof args.flags.note === 'string' ? args.flags.note.trim() : '';
      const names = args.repeated.reviewed;
      if (names.some((n) => typeof n !== 'string')) die('--reviewed needs a function - its qualified name as the report lists it - or all.');
      if (!note) die('--reviewed needs --note "<who reviewed them, and the verdict>".');
      const { marked, missing } = reviewRereads(worklog, names, { note });
      if (missing.length) die(`Nothing marked. ${missing.map((n) => `${n}: no re-read listed for review under that name`).join('; ')} - the report lists them (RE-READ).`);
      saveWorklog(repoRoot, worklog);
      console.log(`REVIEWED   ${marked.length} re-read${marked.length === 1 ? '' : 's'}: ${marked.slice(0, 6).map((r) => r.qualified).join(', ')}${marked.length > 6 ? ', ...' : ''}  ${f.dim(note)}`);
      const left = worklog.rereads.filter((r) => !r.reviewed).length;
      console.log(f.dim(`\nRecorded in ${worklogPath(repoRoot)}. ${left ? `${left} re-read${left === 1 ? '' : 's'} still listed for review.` : 'Every recorded re-read is reviewed.'}`));
      return;
    }

    // --settle <kind:id> --note "<what was checked, and the verdict>"
    // [--evidence <bench verify --json output>]: one item the ledger holds,
    // settled on the record. A model item settles on its note; an in-game or
    // SHEET one only on evidence from this build that judges it; a
    // server-only rule only on a reference session's record of this build
    // that names it among the rules it exercised (no command writes one yet:
    // settleItem). With --void, an item the routing raised that needs nothing is
    // recorded as voided, on its note, for the owner's review. Repeatable,
    // one note (and one file) for every item named. Nothing else runs.
    if (args.repeated.settle) {
      const note = typeof args.flags.note === 'string' ? args.flags.note.trim() : '';
      const keys = args.repeated.settle;
      if (keys.some((k) => typeof k !== 'string')) die('--settle needs an item: its key as the report prints it, kind:id.');
      if (!note) die(args.flags.void != null ? '--settle --void needs --note "<why the item needs nothing>".' : '--settle needs --note "<what was checked, and the verdict>".');
      if (args.flags.void != null) {
        const voided = [];
        try {
          for (const key of keys) voided.push([key, voidItem(worklog, key, { note, fp: current, build: buildOf(cdb.meta, identity) })]);
        } catch (e) {
          die(`Nothing voided. ${e.message}.`);
        }
        saveWorklog(repoRoot, worklog);
        if (committed) syncAcceptedStamp(repoRoot, committed, worklog);
        for (const [key, v] of voided) console.log(`VOIDED     ${key}  ${f.dim(`${String(v.at).slice(0, 10)}: ${v.note} - recorded as needing nothing, not settled; every report lists it for the owner's review`)}`);
        const left = owedItems(worklog, current).counts;
        console.log(f.dim(`\nRecorded in ${worklogPath(repoRoot)}. ${left.open} item${left.open === 1 ? '' : 's'} still owed (in-game ${left['in-game']}, SHEET ${left.sheet}, model ${left.model}, server-only ${left.server}); ${left.voided} voided.`));
        return;
      }
      let evidence = null;
      if (args.flags.evidence != null) {
        if (typeof args.flags.evidence !== 'string' || !existsSync(args.flags.evidence)) die(`--evidence: ${args.flags.evidence === true ? 'it needs a file' : `${args.flags.evidence} does not exist`}.`);
        evidence = { file: args.flags.evidence, text: readFileSync(args.flags.evidence, 'utf8') };
      }
      const build = buildOf(cdb.meta, identity);
      const boot = bootFacts(game);
      // The acceptance in force: evidence from off the public branch settles
      // nothing for a live one (settleItem).
      const accepted = (loadAcceptedStamp(repoRoot) ?? committed)?.steam ?? null;
      const done = [];
      try {
        for (const key of keys) done.push([key, settleItem(worklog, key, { note, evidence, fp: current, build, boot, client: identity.client, accepted })]);
      } catch (e) {
        die(`Nothing settled. ${e.message}.`);
      }
      saveWorklog(repoRoot, worklog);
      // The stamp's counts follow the ledger (the fingerprint is not touched).
      if (committed) syncAcceptedStamp(repoRoot, committed, worklog);
      for (const [key, s] of done) {
        const on = `${String(s.at).slice(0, 10)}${s.evidence ? ` on ${evidence.file} (recorded by its sha256 ${s.evidence.sha256.slice(0, 12)})` : ''}: ${s.note}`;
        if (s.provisional) console.log(f.warn(`PROVISIONAL ${key}  ${on} - ${s.why}: on the record, and still owed`));
        else console.log(`SETTLED    ${key}  ${f.dim(on)}`);
        // Settled for a preview on evidence game.log cannot place on a branch.
        if (s.client?.unplaced) console.log(f.warn(`           ${s.client.unplaced}: which branch it was made on is not known, so it is recorded with none - not evidence for a live acceptance, which reopens it`));
      }
      const left = owedItems(worklog, current).counts;
      console.log(f.dim(`\nRecorded in ${worklogPath(repoRoot)}. ${left.open} item${left.open === 1 ? '' : 's'} still owed (in-game ${left['in-game']}, SHEET ${left.sheet}, model ${left.model}, server-only ${left.server}).`));
      return;
    }
    // --reread <function> --note "<what was read, and the verdict>": a changed,
    // never recorded or taken-in-unread formula re-read, put on the record for the body it has now. Repeatable;
    // one note covers every function named. Nothing else runs.
    if (args.repeated.reread) {
      const note = typeof args.flags.note === 'string' ? args.flags.note.trim() : '';
      if (!code) die(`--reread needs the bytecode, and it is unreadable (${codeError}).`);
      if (!note) die('--reread needs --note "<what was read, and the verdict>": the record is for the owner to review, and a re-read without one says nothing.');
      const names = args.repeated.reread.filter((x) => typeof x === 'string');
      if (names.length !== args.repeated.reread.length) die('--reread needs a function: its qualified name, or a citation of it as written (name@findex).');
      const { found, missing } = findChangedBodies(rereadable, names);
      if (missing.length) {
        // Said by what the report says of each function the name can mean
        // (rereadRefusal): ambiguous, unchanged, never recorded, a stub.
        die(`Nothing recorded. ${missing.map((n) => rereadRefusal(n, { bodies: rereadable, report: cites.report })).join('; ')}.`
          + `\n${rereadable.length} cited function${rereadable.length === 1 ? ' is' : 's are'} owed a re-read: ${rereadable.slice(0, 12).map((b) => b.qualified).join(', ')}${rereadable.length > 12 ? ', ...' : ''}`);
      }
      const build = buildOf(cdb.meta, identity);
      for (const b of found) {
        const r = recordReread(worklog, b, { note, build });
        console.log(`RE-READ    ${b.qualified}  ${b.opsWas ?? '?'} -> ${b.opsNow ?? '?'} ops  ${f.dim(`recorded ${r.at.slice(0, 10)}: ${r.note}`)}`);
      }
      saveWorklog(repoRoot, worklog);
      const left = rereadable.filter((b) => !rereadOf(worklog.rereads, b));
      console.log(f.dim(`\nRecorded in ${worklogPath(repoRoot)}. ${left.length ? `${left.length} function${left.length === 1 ? '' : 's'} still owed a re-read: ${left.slice(0, 12).map((b) => b.qualified).join(', ')}${left.length > 12 ? ', ...' : ''}` : 'Every changed function has its re-read on the record.'}`));
      return;
    }
    // The report's opening: this build, and the one the model was accepted on.
    const accStamp = loadAcceptedStamp(repoRoot) ?? (committed ? { at: committed.at, cdbSha: committed.cdbSha, bootSha: committed.bootSha, steam: committed.steam ?? null } : null);
    const levelsHere = levelsShaOf(current.prefabs);
    const opening = () => {
      const paint = { ok: (t) => t, dim: f.dim, warn: f.warn };
      for (const [level, text] of [...installLines(identity, { meta: cdb.meta, levelsSha: levelsHere, gameDir: game }),
        ...acceptedLines(accStamp, accStamp ? acceptedBuild(repoRoot, cdb.meta, levelsHere) : null)]) {
        console.log((paint[level] ?? ((t) => t))(text));
      }
    };
    // What the last acceptance deferred, against what the source says today.
    const deferred = code ? deferredCitations(committed, cites.report) : [];
    // What each CHANGED body changed, against the accepted body where one is
    // on hand: the older install's bytecode, or the listings kept in .cache/.
    const acceptedBodies = loadAcceptedBodies(repoRoot, committed?.bootSha ?? null);
    if (code) explainChanged(cites.report, code, { oldCode, oldLabel, accepted: acceptedBodies, known });

    // --fn <name>: one function's body, the accepted listing against this
    // build's, line by line. <name> is a citation as it is written
    // (name@findex, fn@N for a closure), a citation's name, or a qualified
    // function name; a name that several cited functions answer to, or that
    // several functions end in, is refused with the candidates - never one of
    // them picked.
    if (args.flags.fn) {
      if (!code) die(`--fn needs the bytecode, and it is unreadable: ${codeError}`);
      const want = String(args.flags.fn);
      const pick = fnTarget(want, { report: cites.report, code, known });
      if (pick.refuse) die(`--fn: ${pick.refuse}`);
      // A citation nothing on this build answers to: said, with its hint,
      // and the accepted body by the name the fingerprint recorded for it,
      // where one is on hand. Never the function its number lands on now.
      if (pick.missing) {
        const c = pick.missing, key = `${c.name}@${c.cached}`;
        console.log(f.warn(`--fn ${want}: ${key} is ${c.state} on this build - ${c.state === 'MISSING' ? c.hint?.text ?? 'no function of that name on this build' : anonWhy(c)}`));
        if (c.hint?.successor != null) console.log(f.dim(`  \`bench update --fn fn@${c.hint.successor}\` lists the closure named there`));
        if (pick.rec?.qualified) {
          const got = acceptedBodyOf(pick.rec.qualified, { rec: pick.rec, oldCode, oldLabel, accepted: acceptedBodies });
          const was = got.lines ?? got.other?.lines ?? null;
          if (was) {
            console.log((got.lines ? f.dim : f.warn)(`  the fingerprint recorded it as ${pick.rec.qualified}; ${got.lines ? `the accepted body (${got.from})` : `${got.other.from}'s body, NOT the accepted one (${got.none})`}:`));
            for (const l of was) console.log(`    ${l}`);
          } else console.log(f.dim(`  the fingerprint recorded it as ${pick.rec.qualified}; ${got.none}`));
        } else console.log(f.dim('  the fingerprint recorded no function under it'));
        process.exitCode = 1;
        return;
      }
      const { findex, qualified, cited } = pick;
      const now = bodyListing(code, findex);
      if (!now) die(`--fn: ${qualified}@${findex} has no body on this build to list (a native)`);
      // The accepted body by the rule explainChanged holds it to: the
      // --against install's function only when it has the shape the
      // fingerprint recorded, else the listing --accept kept. (A closure
      // taken by its number has no name to find one by.)
      const got = qualified === 'fn' ? { none: 'a closure taken by its number has no name to find the accepted body by' }
        : acceptedBodyOf(qualified, { rec: recordedBody(known, qualified, cited ? `${cited.name}@${cited.cached}` : null), oldCode, oldLabel, accepted: acceptedBodies });
      console.log(f.bold(`${qualified}@${findex}`) + f.dim(`  ${now.lines.length} lines on this build${cited?.body ? `, body ${cited.body}` : ''}; reads named by the values that reach them (a join as pK = phi(...)), constants by value, jumps to labels`));
      const was = got.lines ?? got.other?.lines ?? null;
      if (!was) {
        console.log(f.dim(`  ${got.none}; this build's listing:`));
        for (const l of now.lines) console.log(`    ${l}`);
        return;
      }
      const d = listingDiff(was, now.lines);
      const against = got.lines ? `the accepted body (${got.from})`
        : `${got.other.from}'s body, NOT the accepted one (${got.none}) - what it shows includes whatever changed between that build and the accepted one`;
      // The lines out and in are what differs by more than numbering: the
      // values a change renumbered are paired again first (listingDiff).
      console.log((got.lines ? f.dim : f.warn)(`  against ${against}: ${d.same ? 'the same program' : `${d.removed} line${d.removed === 1 ? '' : 's'} out, ${d.added} in`}${!d.same && d.renamed ? `, ${d.renamed} value${d.renamed === 1 ? '' : 's'} renumbered` : ''}${now.trailing.length ? `; calls that now end in nulls: ${[...new Set(now.trailing)].join('; ')}` : ''}`));
      for (const hk of d.hunks) {
        console.log(f.dim(`  @${hk.at}`));
        for (const l of hk.out) console.log(`  - ${l}`);
        for (const l of hk.in) console.log(`  + ${l}`);
      }
      return;
    }

    // --reanchor: the mechanical half, on its own. A dry run unless --write.
    if (args.flags.reanchor) {
      if (!code) {
        console.log(f.warn(`Cannot re-anchor: the bytecode is unreadable (${codeError}).`));
        process.exitCode = 1;
        return;
      }
      const only = typeof args.flags.only === 'string' ? args.flags.only : null;
      const plan = planReanchor(code, roots, { known, only, deferred: deferredList, unread: new Map([...takenOpen].map(([q, d]) => [q, d.since])), taken: [...takenOpen.values()], build: identity.build ?? null });
      console.log(f.bold(`RE-ANCHOR  ${plan.edits.length} citation${plan.edits.length === 1 ? '' : 's'} can be rewritten mechanically, ${plan.manual.length} need a person`)
        + f.dim(only ? `  (only files matching ${only})` : ''));
      for (const e of plan.edits) {
        console.log(`  ${`${e.file}:${e.line}`.padEnd(24)} ${e.from} -> ${e.to}  ${f.dim(e.why)}`
          + (e.body === 'CHANGED' ? f.warn('  BODY CHANGED since the accepted build - the number moves, the sentence still needs a re-read') : '')
          + (e.unrecorded ? f.warn('  BODY NEVER RECORDED - cited after the last --accept, and the table holds no body for it: nothing on the record says which body the sentence was read against; the number moves, the sentence still needs a re-read') : '')
          + (e.takenUnread ? f.warn(`  BODY TAKEN IN UNREAD - the acceptance of ${String(e.takenUnread.since).slice(0, 10)} took it in unread (--with-unread-citations), and no re-read is on the record since: the number moves, the sentence still needs a re-read`) : '')
          + (e.body === 'RECOMPILED' ? f.warn(`  BODY RECOMPILED since the accepted build - the same program by its listing, compiled otherwise; the number moves, and \`bench update --fn\` shows the body${e.callees?.length ? ` - but ${describeCallees(e.callees)}: what it does with that parameter left null is the callee's to read` : ''}`) : '')
          + (e.printed ? f.warn('  [printed to the user]') : ''));
      }
      if (plan.manual.length) {
        console.log('');
        console.log(f.bold(`MANUAL     ${plan.manual.length}`) + f.dim('  never rewritten: a fresh number on a sentence nobody re-read would be a forged re-read'));
        for (const m of plan.manual) {
          console.log(`  ${m.state.padEnd(8)} ${m.label ?? m.key}  ${f.dim(m.at.join(', '))}${m.printed ? f.warn('  [printed to the user]') : ''}\n${f.dim('           ' + m.why)}`);
        }
      }
      if (args.flags.json) {
        // A bare --json names a file in the current folder - git ignores the
        // name wherever it lands - and says where that is.
        const out = typeof args.flags.json === 'string' ? args.flags.json : 'bench-reanchor.json';
        writeFileSync(out, JSON.stringify({ edits: plan.edits, manual: plan.manual }, null, 1));
        console.log(f.dim(`\nfull plan -> ${resolvePath(out)}`));
      }
      if (args.flags.write) {
        const done = applyReanchor(plan);
        console.log('');
        for (const w of done.written) console.log(`  wrote ${w.edits} edit${w.edits === 1 ? '' : 's'} to ${w.path}`);
        for (const s of done.skipped) console.log(f.warn(`  SKIPPED ${s}: it changed since it was scanned - nothing written there, run again`));
        if (!done.written.length && !done.skipped.length) console.log(f.dim('  nothing to write'));
      } else {
        console.log(f.dim('\nDry run: nothing was written. --reanchor --write rewrites the files; --only <path> narrows it to the files whose path contains it.'));
      }
      return;
    }

    // --row <sheet>:<id>: everything that changed inside one row.
    if (args.flags.row) {
      const [sheet, ...rest] = String(args.flags.row).split(':');
      const id = rest.join(':');
      if (!sheet || !id) die('--row needs <sheet>:<id>, e.g. --row rarity:Epic');
      const oldSide = stored?.at ?? 'the stored side';
      const here = rowListing(cdb, sheet, id);
      // An added or a removed row has nothing to diff, and is printed whole:
      // the row as the side that has it holds it. One the stored table never
      // held is new whether or not the old rows are in hand.
      const listed = (label, lines, side) => {
        console.log(f.bold(`${sheet} ${id}  ${label}`) + f.dim(`  ${side}; texts and visuals left out, enums by name${lines.some((l) => /^script, \d+ lines?/.test(l)) ? ', the script in full' : ''}`));
        for (const l of lines) console.log(`  ${l}`);
      };
      const storedHas = stored?.sheets?.[sheet] ? Object.hasOwn(stored.sheets[sheet], id) : null;
      if (!oldCdb && here && storedHas === false) {
        listed('ADDED', here, `not in the table of ${oldSide} - the row as this install holds it`);
        return;
      }
      if (!oldCdb) {
        die('--row needs the old rows, and the fingerprint keeps hashes only. Either pass --against <an older data.cdb or install folder>,\n'
          + `or run it on the machine that ran the last --accept (it keeps the accepted rows in ${acceptedRowsPath(repoRoot)}; there is no such file for the accepted build here).`);
      }
      const paths = rowDiff(oldCdb, cdb, sheet, id);
      if (paths == null) {
        const there = rowListing(oldCdb, sheet, id);
        if (here && !there) { listed('ADDED', here, `not on ${oldSide} - the row as this install holds it`); return; }
        if (there && !here) { listed('REMOVED', there, `gone from this install - the row as ${oldSide} held it`); return; }
        die(`--row: no ${sheet} row "${id}" on either side (old side: ${oldSide})`);
      }
      console.log(f.bold(`${sheet} ${id}`) + f.dim(`  ${oldSide} -> this install; texts and visuals left out, enums by name${sheet === 'skill' || paths.some((p) => p.script) ? ', the script on a line of its own' : ''}`));
      const out = rowLines(sheet, paths);
      for (const l of out) console.log(paths.length ? `  ${l}` : f.dim(`  ${l}`));
      return;
    }

    if (!stored) {
      // No fingerprint to diff against: no report is written, so a --json
      // beside it is refused rather than taken and left unwritten.
      if (args.flags.json != null) {
        die('bench update has no fingerprint to diff against here (model/fingerprint.json), so it writes no report as JSON - '
          + 'run it without --json, or with --against <an older data.cdb or install folder>.');
      }
      opening();
      // A packaged copy carries the accepted build's two hashes and not the
      // fingerprint: it can say whether the game moved, and nothing more.
      const stamp = loadAcceptedStamp(repoRoot);
      if (stamp) {
        // (The level files too, as this command read them for its
        // fingerprint - and when they could not be read, it asked all the
        // same and says so.)
        const levelsHere = levelsOfRecord(current.prefabs);
        const acc = acceptedBuild(repoRoot, cdb.meta, levelsHere.sha, { levelsUnread: levelsHere.why });
        const parts = acceptedDiffers(acc);
        console.log(`This copy carries no model/fingerprint.json - a download ships the accepted build's hashes only (${acceptedStampPath(repoRoot)}).`);
        console.log(`  the model was accepted on ${String(stamp.at).slice(0, 10)}: cdb ${String(stamp.cdbSha).slice(0, 12)}  boot ${String(stamp.bootSha ?? '').slice(0, 12) || 'n/a'}`
          + `  levels ${String(stamp.levelsSha ?? '').slice(0, 12) || 'n/a'}`);
        console.log(`  this install:                       cdb ${cdb.meta.cdbSha.slice(0, 12)}  boot ${cdb.meta.bootSha?.slice(0, 12) ?? 'n/a'}`
          + `  levels ${levelsHere.sha?.slice(0, 12) ?? (levelsHere.why ? 'unreadable' : 'n/a')}`);
        // Level files not compared: the stamp holds no record of them, or
        // one of another recipe, or this install's could not be read
        // (acceptedBuild levelsUncompared).
        const unrecorded = acc?.levelsUncompared === 'unrecorded', unread = acc?.levelsUncompared === 'unread';
        console.log(acc?.same && acc.levelsSame === null
          ? f.warn(`  The same data.cdb and hlboot.dat - ${unread ? `but this install's level files could not be read here (${acc.levelsUnread})` : `and level files ${unrecorded ? 'the stamp holds no record of' : 'this copy reads by another recipe than the stamp recorded them by'}`}, so a patch that ships only the level archives cannot be told from here.`)
          : acc?.same
            ? '  The same build: every number is computed on the data the model was accepted on.'
            : f.warn(`  NOT the same build (${parts.differ.join(', ')} differ${parts.differ.length === 1 && parts.differ[0] !== 'the level files' ? 's' : ''}`
              + `${parts.uncompared.length ? `; ${parts.uncompared.join(', ')} ${unrecorded ? 'not recorded by the stamp' : unread ? `unreadable here (${acc.levelsUnread})` : 'recorded by another recipe'}, not compared` : ''}): the game was patched after this copy was released. What changed can only be listed from a clone of the repository (it holds the fingerprint) - or wait for a release accepted on the new build.`));
        // What that acceptance left owed travels with the stamp, the list
        // itself with the fingerprint.
        const reread = Number(stamp.owed?.reread) || 0;
        if (reread) {
          console.log(f.warn(`  That acceptance took ${reread} cited function${reread === 1 ? '' : 's'} in unread (--with-unread-citations): nothing on the record says which body ${reread === 1 ? 'its sentence was' : 'each sentence was'} read against, and the model's account of ${reread === 1 ? 'it is' : 'them is'} owed a re-read - a clone of the repository lists ${reread === 1 ? 'it' : 'them'} (bench update).`));
        }
        console.log(f.dim('Nothing was recorded.'));
        return;
      }
      if (!args.flags.accept) {
        console.log('No fingerprint exists, so there is nothing to diff against.');
        console.log(f.dim(`Recording this build as the baseline is an acceptance like any other: re-run with --accept. ${gate.ok ? 'The citation gate is open.' : `It would be refused now: ${gate.reason}.`}`));
        return;
      }
      const last = finalGate();
      if (!last.ok) {
        console.log(f.warn(`No fingerprint existed, and this build cannot be recorded as the baseline: ${last.reason}.`));
        process.exitCode = 1;
        return;
      }
      if (last.stale.length) current.staleCitations = last.stale;
      current.steam = acceptedSteamRecord(current.steam, last);
      // A baseline has no drift to owe work on - but the server-only rules it
      // cites are owed on it like on any other build. Computed first, and the
      // three files written as one, the ledger first (writeAcceptance).
      const sum = recordAcceptance(worklog, { work: [], report: cites.report, fp: current, at: current.at, build: buildOf(cdb.meta, identity) });
      try {
        writeAcceptance(repoRoot, { fp: current, log: worklog });
      } catch (e) {
        console.log(f.warn(`No fingerprint existed, and the baseline ${e.written?.length ? 'was not completed' : 'was not recorded'}: ${e.message}.`));
        process.exitCode = 1;
        return;
      }
      try { saveAcceptedRows(repoRoot, cdb); } catch (e) { console.log(f.warn(`  the accepted rows could not be kept on this machine (${e.message}) - the next report cannot say what changed inside a row`)); }
      if (code) {
        try { saveAcceptedBodies(repoRoot, code, current.citations, current.bootSha); }
        catch (e) { console.log(f.warn(`  the accepted bodies could not be kept on this machine (${e.message}) - the next CHANGED cannot say what moved in it`)); }
      }
      console.log(`No fingerprint existed. Recorded the current build as the baseline:`);
      console.log(`  cdb ${current.cdbSha.slice(0, 12)}  boot ${current.bootSha?.slice(0, 12)}  - ${describeSteamRecord(current.steam)}${last.note ? f.dim(`; ${last.note}`) : ''}`);
      console.log(`  ${Object.keys(current.sheets).length} sheets, ${Object.keys(current.scripts).length} scripts, ${Object.keys(current.citations ?? {}).length} citations; ${owedCounts(worklog)?.server ?? 0} server-only rules owed an in-game check (model/worklog.json)${sum.settledKept ? `, ${sum.settledKept} earlier item${sum.settledKept === 1 ? '' : 's'} settled and kept` : ''}`);
      console.log(f.dim('Commit model/fingerprint.json, model/accepted-build.json and model/worklog.json. Future runs diff against them.'));
      return;
    }

    opening();
    // Citations first - they are free to check and they gate everything else.
    const chain = captureChain(game, code?.version ?? null, { functions: code?.functions.length ?? null, std: code ? requiredStd(code) : null });
    if (code) {
      const rep = cites.report;
      const of = (st) => rep.filter((c) => c.state === st);
      const moved = of('MOVED'), missing = of('MISSING'), stubs = of('STUB'), anon = of('ANON'), elsewhere = of('ELSEWHERE');
      const ambiguous = moved.filter((c) => c.ambiguous);
      const suspect = rep.filter((c) => c.suspect);
      const changed = rep.filter((c) => c.body === 'CHANGED' && c.state !== 'STUB');
      // UNHASHED, two cases: a table that predates body hashes (none of its
      // records has a shape), or a citation newer than the table (unrecorded)
      // - listed one by one on another build (UNREAD below), as CHANGED is.
      const unhashed = rep.filter((c) => c.body === 'UNHASHED' && !c.unrecorded).length;
      const unrecorded = rep.filter((c) => c.unrecorded);
      // A body an acceptance took in never recorded is hashed now, and the same
      // body since is still not one anybody compared with the sentence: never
      // counted as "same as accepted".
      const takenSame = rep.filter((c) => c.body === 'SAME' && c.acceptedUnread).length;
      console.log(f.bold(`BYTECODE   HLB v${code.version}, ${code.functions.length} functions, ${code.natives.length} natives`));
      // The in-game half, from what the install itself recorded: did the
      // loader run on this boot, and was anything captured against it.
      const cap = captureLine(chain);
      console.log((cap.level === 'warn' ? f.warn : f.dim)(`CAPTURE    ${cap.text}`));
      const staleAnon = anon.filter((c) => c.stale);
      // (MOVED is no fault: the number is a hint, and the name and the body
      // under it are what a citation is held to.)
      console.log(f.bold(`CITATIONS  ${of('OK').length + moved.length} found by name (${moved.length} away from the number written, which is a hint), ${stubs.length} on a server-only stub, ${missing.length} missing`
        + (elsewhere.length ? `, ${elsewhere.length} read on another build that ${elsewhere.length === 1 ? 'its line names' : 'their lines name'}` : '')
        + (anon.length ? `, ${anon.length} anonymous${staleAnon.length ? ` (${staleAnon.length} stale)` : ''}` : ''))
        + (ambiguous.length ? f.dim(`  (${ambiguous.length} of the moved names match several functions - each placed by the shift its nearest unambiguous neighbour measured`) + (suspect.length ? f.warn(`, ${suspect.length} SUSPECT`) : '') + f.dim(')') : ''));
      // What a findex cannot say: whether the function under the name is still
      // the function the sentence read.
      const recompiled = rep.filter((c) => c.body === 'RECOMPILED' && c.state !== 'STUB');
      // (A RECOMPILED body calling a callee with another count of nulls last:
      // a callee that gained or lost an optional parameter, said by name.)
      const calleesMoved = recompiled.filter((c) => c.callees?.length).length;
      const sameProgram = changed.filter((c) => c.bodyDiff?.same).length;
      // Records made by another listing version's rules (bodyVerdict): how
      // many were compared through the --against install's body, and how many
      // read CHANGED by the record's own rules over enums this build leaves
      // nameless.
      const rederived = rep.filter((c) => c.rederived && c.body);
      const byNames = changed.filter((c) => c.byNames).length;
      console.log(f.dim(`  bodies   ${rep.filter((c) => c.body === 'SAME' && !c.acceptedUnread).length} same as accepted, ${changed.length} CHANGED${sameProgram ? ` (${sameProgram} of them the same program compiled otherwise, by the accepted body on hand)` : ''}`
        + (byNames ? ` (${byNames} of them by records that name an enum by its name, over enums this build leaves nameless - maybe the names alone; ${oldLabel ? `${oldLabel} holds no body with the shape those records hold, and an install that holds the accepted bodies would compare them by structure` : '--against <an older install> that holds the accepted bodies compares them by structure'})` : '')
        + `${recompiled.length ? `, ${recompiled.length} RECOMPILED (the same program, by the listing shape the fingerprint recorded${rederived.some((c) => c.body === 'RECOMPILED') ? ' or the one the accepted body --against holds has' : ''}${calleesMoved ? `; ${calleesMoved} of them calling a callee whose optional parameters moved` : ''})` : ''}, ${rep.filter((c) => c.body === 'STRIPPED').length} STRIPPED to a stub`
        + (takenSame ? `, ${takenSame} the same as the body an acceptance took in unread - nothing on the record compared it with what the sentence read (UNREAD below)` : '')
        + (unhashed ? `, ${unhashed} not comparable - the stored fingerprint predates body hashes, so MOVED says where a function is and nothing about what is in it; recorded on --accept` : '')
        + (!unrecorded.length ? ''
          : sameBoot ? `, ${unrecorded.length} cited since the last --accept and never recorded - --accept on this build records the body each sentence was read against`
            : `, ${unrecorded.length} never recorded - cited after the last --accept, and the table holds no body for them: nothing on the record says which body each sentence was read against (${unreadCites.length} citation${unreadCites.length === 1 ? '' : 's'} of ${neverRecorded.length} function${neverRecorded.length === 1 ? '' : 's'} UNREAD below, one line per function)`)));
      if (rederived.length) {
        const n = (b) => rederived.filter((c) => c.body === b).length;
        console.log(f.dim(`  re-derived ${rederived.length} citation${rederived.length === 1 ? '' : 's'} whose records name an enum by its name (listing version 3 and before) compared by version ${LISTING_VERSION}'s rules through ${oldLabel}, whose body has the shape each record holds by its own: ${n('SAME')} same, ${n('RECOMPILED')} RECOMPILED, ${n('CHANGED')} CHANGED`));
      }
      // Each by name: a verdict nobody can see is one nobody can check.
      for (const c of recompiled) {
        const head = `  RECOMPILED ${c.name}@${c.cached}${c.now != null ? ` -> @${c.now}` : ''} ${c.qualified}: ${c.opsWas ?? '?'} -> ${c.ops} ops - its listing (listing version ${LISTING_VERSION}: reads named by the values that reach them) is the one ${c.rederived ? `${c.rederived}'s body has, the body with the shape the fingerprint recorded` : 'the fingerprint recorded'}`;
        // ...and the nulls its calls end in, which the listing leaves out:
        // a callee that gained or lost an optional parameter is said.
        if (c.callees?.length) console.log(f.warn(`${head}, but ${describeCallees(c.callees)} - the caller is the same program, and what the callee does with that parameter left null is the callee's to read; ${(c.at ?? c.in ?? []).slice(0, 2).join(', ')}`));
        else console.log(f.dim(`${head}, and so are the nulls its calls end in, so the program is the same; ${(c.at ?? c.in ?? []).slice(0, 2).join(', ')}`));
      }
      if (oldCodeError) console.log(f.warn(`  the bytecode beside --against could not be read (${oldCodeError}): no CHANGED body is diffed against it`));
      const noBody = changed.filter((c) => c.bodyDiff?.none);
      if (noBody.length) console.log(f.dim(`  ${noBody.length} CHANGED, and nothing says what moved in them: ${noBody[0].bodyDiff.none}`));
      // A number that only moved is no fault, and is listed in --json; one
      // whose body is owed a re-read is listed here, with that.
      const movedOwed = moved.filter((x) => !x.suspect && (x.body === 'CHANGED' || unreadCites.includes(x) || x.acceptedUnread));
      for (const c of movedOwed.slice(0, 20)) {
        console.log(`  MOVED    ${c.name}  @${c.cached} -> @${c.now}  ${f.dim(c.qualified ?? '')}`
          + (c.ambiguous || c.via ? f.dim(`  via ${c.via}`) : '')
          + (c.body === 'CHANGED' ? f.warn(`  BODY CHANGED (${c.opsWas ?? '?'} -> ${c.ops} ops)`) : '')
          + (unreadCites.includes(c) ? f.warn('  BODY NEVER RECORDED') : '')
          + (c.acceptedUnread ? f.warn('  BODY TAKEN IN UNREAD') : ''));
      }
      if (movedOwed.length > 20) console.log(f.dim(`  ...and ${movedOwed.length - 20} more moved with a body owed a re-read (all in --json)`));
      // A read of another build: every line it is written on names that
      // build. Judged there; here only said.
      if (elsewhere.length) {
        console.log(f.dim(`  ELSEWHERE ${elsewhere.length} citation${elsewhere.length === 1 ? '' : 's'} of a function this build does not have under that name, each on lines that name the build its read dates from: `
          + `${elsewhere.slice(0, 6).map((c) => `${c.closure === false ? '' : c.name}@${c.cached} (build ${c.readOn.join(', ')})`).join(', ')}${elsewhere.length > 6 ? ', ...' : ''} - judged on that build, not on this one`));
      }
      for (const c of changed) {
        // With the accepted body on hand, what moved in it - and the same
        // program compiled otherwise is said as that, not as a re-read.
        const what = c.bodyDiff && !c.bodyDiff.none ? ` - ${describeBodyDiff(c.bodyDiff)}` : '';
        const read = rereadOf(worklog.rereads, bodies.find((b) => b.qualified === c.qualified) ?? {});
        if (c.bodyDiff?.same) console.log(f.dim(`  CHANGED  ${c.name}@${c.cached}${c.now != null ? ` -> @${c.now}` : ''} ${c.qualified}: ${c.opsWas ?? '?'} -> ${c.ops} ops${what}`));
        else if (read) console.log(f.dim(`  CHANGED  ${c.name}@${c.cached}${c.now != null ? ` -> @${c.now}` : ''} ${c.qualified}: ${c.opsWas ?? '?'} -> ${c.ops} ops - re-read ${String(read.at).slice(0, 10)} (model/worklog.json)`));
        else console.log(f.warn(`  CHANGED  ${c.name}@${c.cached}${c.now != null ? ` -> @${c.now}` : ''} ${c.qualified}: the body is not the one the fingerprint recorded (${c.opsWas ?? '?'} -> ${c.ops} ops)${c.byNames ? ` by the record's rules, which name an enum by its name, and ${c.byNames} enum${c.byNames === 1 ? '' : 's'} it holds ${c.byNames === 1 ? 'has' : 'have'} no name on this build` : ''} - re-read the formula at ${(c.at ?? c.in ?? []).slice(0, 4).join(', ')}${what}${c.bodyDiff && !c.bodyDiff.none ? ` (\`--fn ${c.qualified}\` prints it)` : ''}`));
      }
      // The re-reads: how many changed functions have one, and every one
      // recorded and not yet reviewed - before its acceptance and after it,
      // with that acceptance's date - in full, for the owner to review.
      if (bodies.length || worklog.rereads.length) {
        const covered = bodies.filter((b) => rereadOf(worklog.rereads, b)).length;
        if (bodies.length) {
          console.log((covered < bodies.length ? f.warn : f.dim)(`  RE-READ  ${covered} of ${bodies.length} changed function${bodies.length === 1 ? ' has' : 's have'} a re-read on the record (model/worklog.json)`
            + (covered < bodies.length ? `; --accept is refused until the rest do: bench update --reread <function> --note "<what was read, and the verdict>"` : '')));
        }
        for (const l of rereadListing(worklog, bodies)) console.log(f.dim(l));
      }
      // Listed whether or not --reanchor rewrote the number since: the rewrite
      // says where the function went, not that anyone read it. One line per
      // function, as the refusal counts them and a re-read is made - a
      // function cited under two spellings is one formula to re-read - with
      // every citation of it as written.
      for (const b of neverRecorded) {
        const written = unreadCites.filter((c) => c.qualified === b.qualified).map((c) => `${c.name}@${c.cached}${c.state === 'MOVED' ? ` -> @${c.now}` : ''}`);
        console.log(f.warn(`  UNREAD   ${b.qualified} (${written.join(', ')}): never recorded by an --accept (${b.opsNow ?? '?'} ops on this build) - the table holds no body for it, so nothing on the record says which body ${written.length > 1 ? 'each sentence was' : 'the sentence was'} read against; re-read the formula at ${b.at.slice(0, 4).join(', ')}${b.at.length > 4 ? ', ...' : ''}`));
      }
      // ...and what an acceptance took in so (--with-unread-citations): its
      // body is on the record now, and that is all - listed on every build
      // for as long as it is cited.
      // A patch that renamed or removed the function leaves the sentence
      // standing: still owed, and said where its name went. A citation under
      // a name of it that resolves to another function now may be the
      // sentence re-anchored there or one rewritten for that function - the
      // same text: said as both, with the spelling that closes the entry
      // when it is the second (acceptedUnread `close`).
      for (const d of takenUnread.filter((x) => x.open)) {
        const taken = `  UNREAD   ${d.qualified}: taken into the acceptance of ${String(d.since).slice(0, 10)} unread (--with-unread-citations)`;
        const where = `${d.at.slice(0, 4).join(', ')}${d.at.length > 4 ? ', ...' : ''}`;
        if (d.state === 'ELSEWHERE' && d.close?.length) {
          // A citation of it that resolves nowhere now is still one of it: the
          // entry closes only once that one is rewritten too (`missing`).
          const missing = d.missing ?? [];
          const there = d.keys.filter((k) => !missing.includes(k));
          const one = d.close.length === 1 && d.now.length === 1;
          console.log(f.warn(`${taken}, and a citation under a name of it (${there.join(', ')}) resolves to another function now (${d.now.join(', ')})`
            + (missing.length ? `, and ${missing.length === 1 ? 'another' : 'others'} (${missing.join(', ')}) ${missing.length === 1 ? 'resolves' : 'resolve'} nowhere now` : '')
            + ` - re-read the sentence at ${where}: `
            + (one
              ? `if it is about ${d.now[0]}, write it as ${d.close[0]} (a spelling that names that function alone)`
              : `if they are about the functions there now, write each under the spelling that names its function alone (${d.close.join(', ')})`)
            + (missing.length ? `, and this entry closes once ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} rewritten too, for where ${d.qualified} went` : ' and this entry closes')
            + `; if ${one ? 'it is' : 'one is'} about ${d.qualified}, rewrite it for where that went`));
          continue;
        }
        if (d.state === 'MISSING' || d.state === 'ELSEWHERE') {
          console.log(f.warn(`${taken}, and ${d.state === 'MISSING' ? 'its name resolves nowhere now' : `its citation resolves to another function now (${d.now.join(', ') || 'an unnamed one'})`}`
            + ` while the sentence still cites it as ${d.keys.join(', ')} - re-read where it went, at ${d.at.slice(0, 4).join(', ')}`));
          continue;
        }
        console.log(f.warn(`${taken}${d.body === 'CHANGED' ? ', and its body CHANGED since the last acceptance' : ''}`
          + ` - nothing on the record says which body the sentence was read against; re-read the formula at ${d.at.slice(0, 4).join(', ')}`));
      }
      // Owed no more: re-read since for the body it has now (the re-read is
      // listed with the others), or cited nowhere.
      const rereadUnread = takenUnread.filter((x) => x.settled);
      if (rereadUnread.length) {
        console.log(f.dim(`  UNREAD   ${rereadUnread.length} function${rereadUnread.length === 1 ? '' : 's'} taken in unread ${rereadUnread.length === 1 ? 'was' : 'were'} re-read since, for the body ${rereadUnread.length === 1 ? 'it has' : 'each has'} now (${rereadUnread.slice(0, 6).map((d) => d.qualified).join(', ')}${rereadUnread.length > 6 ? ', ...' : ''}) - the next --accept drops ${rereadUnread.length === 1 ? 'it' : 'them'} from the list`));
      }
      const goneUnread = takenUnread.filter((x) => x.state === 'GONE');
      if (goneUnread.length) {
        console.log(f.dim(`  UNREAD   ${goneUnread.length} function${goneUnread.length === 1 ? '' : 's'} taken in unread ${goneUnread.length === 1 ? 'is' : 'are'} cited nowhere any more (${goneUnread.slice(0, 6).map((d) => d.qualified).join(', ')}${goneUnread.length > 6 ? ', ...' : ''}) - the next --accept drops ${goneUnread.length === 1 ? 'it' : 'them'} from the list`));
      }
      for (const c of stubs) {
        const at = (c.at ?? c.in ?? []).slice(0, 4).join(', ');
        const head = `  STUB     ${c.name}@${c.cached}${c.stale ? ` -> @${c.now}` : ''} ${c.qualified}: ${c.ops} ops, throws "${c.stub.thrown}"`;
        if (c.stub.recorded) console.log(f.dim(`${head} - annotated since ${String(c.stub.since).slice(0, 10)}; the formula it anchored cannot be re-read on this client`));
        else if (c.stub.dated) console.log(f.dim(`${head} - its lines say its read dates from build ${c.stub.dated.join(', ')}; the formula it anchored cannot be re-read on this client`));
        else if (c.stub.said) console.log(f.dim(`${head} - each line it is cited on says it is server-only, or dates its read to another build; the formula it anchored cannot be re-read on this client`));
        else console.log(f.warn(`${head} - the client no longer carries this body, so the formula it anchored cannot be re-read on this build${c.body === 'STRIPPED' ? ` (the accepted build recorded ${c.opsWas ?? 'a body of unknown'} ops there)` : ''}. Say so where it is cited: ${at}${c.printed ? ' [printed to the user]' : ''}`
          // Accepted stale: the stub got its date, the sentence stayed as it was.
          + (c.stub.acceptedStale ? `. Accepted STALE${c.stub.since ? ` on ${String(c.stub.since).slice(0, 10)}` : ''} (--with-stale-citations): the sentence was not reworded then and still states @${c.cached}` : '')));
      }
      // Intact itself, and calling something that is not.
      for (const c of rep.filter((x) => x.leans?.length && x.state !== 'STUB')) {
        console.log(f.dim(`  LEANS    ${c.name}@${c.cached} ${c.qualified} has its body, and calls ${c.leans.length === 1 ? 'a server-only stub' : 'server-only stubs'}: ${c.leans.join(', ')} - what happens in there cannot be re-read on this client (${(c.at ?? []).slice(0, 3).join(', ')})`));
      }
      for (const c of suspect) {
        console.log(f.warn(`  SUSPECT  ${c.name}@${c.cached} -> @${c.now} ${c.qualified}: ${c.off ?? '?'} slots off ${c.via}; the alternatives: ${(c.candidates ?? []).filter((x) => !x.endsWith('@' + c.now)).join(', ')} - qualify the citation in ${(c.in ?? []).join(', ')} as Class.method@findex`));
      }
      // Placed near its neighbours' shift, and still a guess another build
      // would make otherwise: written qualified, it names one function.
      for (const c of ambiguous.filter((x) => !x.suspect)) {
        console.log(f.warn(`  AMBIGUOUS ${c.name}@${c.cached} -> @${c.now} ${c.qualified}: placed by ${c.via}; ${(c.candidates ?? []).length} functions answer to the name - \`bench update --reanchor\` writes it qualified in ${(c.in ?? []).join(', ')}`));
      }
      for (const c of missing) {
        // "No longer exists" is a claim about the game; say it only when no
        // reading of the spelling finds anything.
        console.log(f.warn(`  MISSING  ${c.name}@${c.cached} in ${(c.at ?? c.in ?? []).slice(0, 4).join(', ')} - ${c.hint?.text ?? 'no function of that name on this build; the formula it anchored is UNVERIFIED until the new code is read'}`));
      }
      for (const c of staleAnon.slice(0, 20)) {
        console.log(f.warn(`  ANON     ${c.closure ? 'fn' : ''}@${c.cached} in ${(c.at ?? []).slice(0, 4).join(', ')} - ${anonWhy(c)}`));
      }
      if (staleAnon.length > 20) console.log(f.dim(`  ...and ${staleAnon.length - 20} more anonymous (all in --json)`));
      const quiet = anon.length - staleAnon.length;
      if (quiet) console.log(f.dim(`  ANON     ${quiet} more land on an unnamed function - nothing but the number identifies them until --accept records the body`));
      // A recorded closure with a twin and no owner to tell them apart: the
      // number is taken at its word, and that is said.
      for (const c of rep.filter((x) => x.name === 'fn' && x.state === 'OK' && x.twins?.length)) {
        console.log(f.dim(`  ANON     fn@${c.cached} lands on the body the fingerprint recorded - and so ${c.twins.length === 1 ? 'does' : 'do'} ${c.twins.map((x) => `fn@${x}`).join(', ')}, with no owner recorded to tell them apart; the written number is taken at its word (${(c.at ?? []).slice(0, 3).join(', ')})`));
      }
      const printed = rep.filter((c) => c.printed && (!['OK', 'MOVED', 'ELSEWHERE'].includes(c.state) || c.suspect || c.body === 'CHANGED' || unreadCites.includes(c) || c.acceptedUnread) && !(c.state === 'STUB' && (c.stub?.recorded || c.stub?.dated)) && !(c.state === 'ANON' && !c.stale));
      if (printed.length) console.log(f.warn(`  ${printed.length} of these sit in strings the bench PRINTS (an audit's why:), so a user is being told it: ${printed.map((c) => `${c.name}@${c.cached}`).join(', ')}`));
      // A deferral is put on the record so that it stays in view: what the
      // last --accept --with-stale-citations let through, and which of those
      // are still owed.
      if (deferred.length) {
        const open = deferred.filter((d) => d.open);
        console.log((open.length ? f.warn : f.dim)(`  DEFERRED ${deferred.length} citation${deferred.length === 1 ? ' was' : 's were'} accepted stale on ${String(committed?.at).slice(0, 10)} (--with-stale-citations); `
          + (open.length ? `${open.length} still ${open.length === 1 ? 'is' : 'are'}: ${open.map((d) => `${d.label} ${d.state}${d.at.length ? ` ${d.at[0]}` : ''}`).join(', ')}` : 'none still is')
          + (open.length < deferred.length ? ` - ${deferred.length - open.length} ${open.length ? 'more' : 'of them'} ${deferred.length - open.length === 1 ? 'was' : 'were'} rewritten since, and the next --accept shortens the list` : '')));
      }
      if (gate.stale.length) console.log(f.dim(`  \`bench update --reanchor\` lists what can be rewritten mechanically (--write does it) and what needs a person.`));
    } else {
      console.log(f.warn(`BYTECODE   unreadable: ${codeError}`));
      const cap = captureLine(chain);
      console.log((cap.level === 'warn' ? f.warn : f.dim)(`CAPTURE    ${cap.text}`));
      console.log(f.warn('CITATIONS  UNCHECKED - every formula anchored in the bytecode is unverified until the reader parses this build'));
    }

    // One recipe for the row hashes on both sides (drift.mjs HASH_VERSION):
    // the stored table re-hashed from the rows .cache keeps, or the install's
    // hashed the stored way where no rows are kept. `current` is untouched -
    // it is what --accept writes.
    const aligned = alignHashes(stored, current, { oldCdb, cdb });
    const diff = diffFingerprints(aligned.stored, aligned.current);
    // What the last acceptance left owed (model/worklog.json), read back on
    // every run - each item judged against this install: still open, settled,
    // or raised on rows that have moved since.
    const owed = owedItems(worklog, current);
    // An acceptance whose write stopped after the ledger (writeAcceptance):
    // the ledger is ahead of the fingerprint or the stamp.
    const partial = worklog.error ? null : incompleteAcceptance(worklog, committed, loadAcceptedStamp(repoRoot));
    const printOwed = () => {
      const c = owed.counts;
      if (worklog.error) {
        console.log(f.warn(`\nOWED       model/worklog.json is there and ${worklog.error} - what the last acceptance left owed cannot be read back`));
        return;
      }
      if (!owed.items.length) {
        console.log(f.dim(`\nOWED       nothing: ${worklog.rereads.length || existsSync(worklogPath(repoRoot)) ? 'the ledger holds no work item' : 'there is no model/worklog.json yet - the next --accept writes the work it leaves owed there'}`));
        if (partial) console.log(f.warn(`           ${partial.text}`));
        return;
      }
      // Which acceptances raised them, and on which build each was made.
      const when = [...new Set(owed.items.map((x) => x.raised).filter(Boolean))].sort().map((at) => {
        const a = (worklog.acceptances ?? []).find((y) => y.at === at);
        return `${String(at).slice(0, 10)}${a?.steamBuild ? ` (build ${a.steamBuild}${a.branch && a.branch !== 'public' ? `, ${a.branch}` : ''})` : ''}`;
      });
      console.log('');
      console.log((c.open ? f.warn : f.dim)(f.bold(`OWED       ${c.open} item${c.open === 1 ? '' : 's'} left open by the acceptance${when.length > 1 ? 's' : ''} of ${when.join(', ')} (model/worklog.json)`))
        + f.dim(`: ${c['in-game']} need an in-game log, ${c.sheet} a SHEET check, ${c.model} a model re-read, ${c.server} server-only rules only an in-game measurement on the build checks; ${c.settled} settled${c.voided ? `, ${c.voided} voided` : ''}`));
      if (partial) console.log(f.warn(`           ${partial.text}`));
      // This install is live: a settlement made on another branch's evidence
      // is open until the live acceptance reopens it.
      const off = new Map();
      for (const x of owed.items.filter((y) => y.offBranch)) {
        // Evidence game.log cannot place on a branch (settleItem): recorded
        // before the launch it describes, or with nothing to place it by.
        const w = x.offBranch.unplaced ? 'evidence game.log cannot place on a branch (recorded before the launch it describes, or with nothing to place it by)'
          : `${x.offBranch.branch ?? 'an unrecorded branch\'s'}${x.offBranch.realm ? ` (realm ${x.offBranch.realm})` : ''} evidence`;
        off.set(w, (off.get(w) ?? 0) + 1);
      }
      for (const [w, n] of off) console.log(f.warn(`           ${n} settled on ${w} - reopened: not evidence for the live build (counted open above; the live --accept reopens ${n === 1 ? 'it' : 'them'} on the record)`));
      // A server-only rule is owed per build: one settled on another build
      // than this install is owed on this one (owedItems).
      const elsewhere = new Map();
      for (const x of owed.items.filter((y) => y.settledElsewhere)) {
        const b = x.settledElsewhere;
        const w = `${b.steamBuild ? `build ${b.steamBuild}` : 'a build'}${b.branch && b.branch !== 'public' ? ` (${b.branch})` : ''}, cdb ${String(b.cdbSha ?? '?').slice(0, 12)}`;
        elsewhere.set(w, (elsewhere.get(w) ?? 0) + 1);
      }
      for (const [w, n] of elsewhere) console.log(f.warn(`           ${n} server-only rule${n === 1 ? '' : 's'} settled on ${w} - owed on this build (counted open above; the next --accept raises ${n === 1 ? 'it' : 'them'} again on the record)`));
      const open = owed.items.filter((x) => x.state === 'open');
      const kinds = new Map();
      for (const x of open) kinds.set(x.kind, (kinds.get(x.kind) ?? 0) + 1);
      if (kinds.size) console.log(f.dim(`           by kind: ${[...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}`));
      // Items no premise could be read for (premiseRead): nothing marks them stale.
      const unknownPremise = premiseUnknownLine(owed.items);
      if (unknownPremise) console.log(f.warn(`           ${unknownPremise}`));
      // What a later drift raised on the rows of an item still open: merged,
      // the older reasons owed with it (recordAcceptance).
      const merged = open.filter((x) => x.owed?.length);
      if (merged.length) {
        console.log(f.dim(`           ${merged.length} of them carry the reasons of earlier items raised on the same rows (owed, in model/worklog.json and --json): `
          + `${merged.slice(0, 6).map((x) => `${x.key} [${x.needs}] <- ${x.owed.map((o) => `${o.key} [${o.needs}] ${String(o.raised).slice(0, 10)}`).join(', ')}`).join('; ')}${merged.length > 6 ? '; ...' : ''}`));
      }
      const moved = owed.items.filter((x) => x.state === 'moved');
      if (moved.length) {
        console.log(f.warn(`  ${moved.length} of them ${moved.length === 1 ? 'was' : 'were'} raised on rows that have moved since - the drift lists the change; the next --accept carries ${moved.length === 1 ? 'it' : 'them'} onto the rows as they are then, merged into whatever it raises there, with ${moved.length === 1 ? 'its' : 'their'} need kept:`));
        for (const x of moved.slice(0, 12)) console.log(f.dim(`    [${x.needs}] ${x.key}  (raised ${String(x.raised).slice(0, 10)}; moved: ${x.moved.map((p) => p.join('.')).join(', ')})`));
        if (moved.length > 12) console.log(f.dim(`    ...and ${moved.length - 12} more (all in --json)`));
      }
      // Standing on the bytecode, which this install's cannot be read: not
      // known to have moved, unless something else they stand on did
      // (premiseUncheckedLine).
      const unchecked = premiseUncheckedLine(owed.items, codeError);
      if (unchecked) console.log(f.warn(`  ${unchecked}`));
      // Voided as needing nothing: not owed, and listed for the owner's
      // review, by the note that voided them.
      const voided = owed.items.filter((x) => x.state === 'voided');
      if (voided.length) {
        const byNote = new Map();
        for (const x of voided) byNote.set(x.voided.note, [...(byNote.get(x.voided.note) ?? []), x]);
        console.log(f.dim(`           ${voided.length} voided as needing nothing - not owed; for the owner's review:`));
        for (const [n, xs] of byNote) {
          console.log(f.dim(`             ${String(xs[0].voided.at).slice(0, 10)} "${n}" (${xs.length}): ${xs.slice(0, 12).map((x) => `${x.key} [${x.needs}]`).join(', ')}${xs.length > 12 ? `, ...and ${xs.length - 12} more (all in --json)` : ''}`));
        }
      }
      const prov = open.filter((x) => x.provisional);
      if (prov.length) console.log(f.dim(`           ${prov.length} of them provisional: evidence on the record judges ${prov.length === 1 ? 'it' : 'them'} within no bar, so ${prov.length === 1 ? 'it is' : 'they are'} still owed (${prov.slice(0, 6).map((x) => x.key).join(', ')}${prov.length > 6 ? ', ...' : ''})`));
      console.log(f.dim('  each is settled on the record: bench update --settle <kind:id> --note "<what was checked, and the verdict>" - a model item on its note; an in-game or SHEET item with --evidence <a bench verify --json output of this build that judges it: its own line met against the bar, a SHEET inside its tolerance>;'
        + ' a server-only rule only with --evidence <a reference session\'s record of this build that lists it among the rules it exercised (exercises), its window met against the bar> - no command writes one yet, and a verify --json output alone never settles one'));
    };
    // The in-game protocols (docs/protocols.json), each premise held to this
    // install's fingerprint: one whose rows moved is STALE, and `bench
    // sessions` plans it only once it is written again (src/sessions.mjs).
    const protocols = protocolStates(loadProtocols(repoRoot), { premiseAt, fp: current, branch: identity.branch ?? null });
    const printProtocols = () => {
      if (!protocols.line) return;
      const stale = protocols.states.some((s) => s.state === 'moved');
      console.log((stale ? f.warn : f.dim)(`PROTOCOLS  ${protocols.line} (bench sessions plans them)`));
    };
    const writeJson = (extra) => {
      if (!args.flags.json) return;
      const out = typeof args.flags.json === 'string' ? args.flags.json : 'bench-drift.json';
      // What can be obtained on this install, readable: the offers, the
      // currencies and every shape (the fingerprint keeps hashes only).
      let acquisition = null;
      try {
        const rec = acquisitionRecord(cdb);
        acquisition = { branch: rec.branch, read: rec.read, shapes: rec.shapes, currencies: rec.currencies, merchants: rec.merchants, offers: rec.offers };
      } catch (e) { acquisition = { error: e.message }; }
      writeFileSync(out, JSON.stringify({
        // Which build this is (installIdentity, Steam's own files) and the
        // build the model was accepted on, as the report opens with them.
        install: identity, accepted: accStamp,
        stored: stored.at, bytecode: code ? { version: code.version, functions: code.functions.length } : { error: codeError },
        capture: chain, diff, citations: cites.report, accept: gate, deferred, acquisition,
        // The changed functions and the re-reads on the record, and what the
        // ledger holds owed, each item with its state on this install.
        bodies, rereads: worklog.rereads, owed: owed.items, owedCounts: owed.counts,
        // The protocols, each premise held to this install (protocolStates).
        protocols: protocols.states,
        hashes: { stored: stored.hashVersion ?? 1, current: current.hashVersion ?? 1, rehashed: aligned.rehashed, downgraded: aligned.downgraded },
        ...extra,
      }, null, 1));
      console.log(f.dim(`\nfull report -> ${resolvePath(out)}`));
    };
    // The one place a fingerprint is written. Gated: see acceptGate - and
    // gated again just before the write (finalGate), so that a folder Steam
    // moved while the report was made is never recorded.
    const accept = (what, work = []) => {
      const last = finalGate();
      if (!last.ok) {
        console.log(f.warn(`\nNot accepted: ${last.reason}.`));
        process.exitCode = 1;
        return;
      }
      if (last.stale.length) current.staleCitations = last.stale;
      current.steam = acceptedSteamRecord(current.steam, last);
      // What it takes in never recorded and not re-read, and what earlier ones
      // took in so and is still owed: on the record, as the stale ones are
      // (unreadRecord).
      const unreadList = unreadRecord(neverRecorded.filter((b) => !rereadOf(worklog.rereads, b)), takenUnread, { at: current.at });
      if (unreadList.length) current.unreadCitations = unreadList;
      // Everything the acceptance records is computed first, in memory, and
      // the three files are written as one (writeAcceptance): the ledger takes
      // its place before the fingerprint, so nothing that stops the write can
      // leave a new fingerprint beside the old ledger - "No drift" and the
      // acceptance's work list gone.
      // The re-reads this acceptance stands on are dated with it; any other
      // recorded since (a function that changed again before it) is closed
      // with it, unused. The ledger keeps them all for the record.
      const usedReads = new Set(rereadable.map((b) => rereadOf(worklog.rereads, b)).filter(Boolean));
      for (const r of worklog.rereads) if (!r.accepted) { r.accepted = current.at; r.used = usedReads.has(r); }
      // The work it leaves owed, with what earlier acceptances left and still
      // holds - and none that did not complete (later than the committed
      // fingerprint's: incompleteAcceptance).
      const sum = recordAcceptance(worklog, { work, report: cites.report, fp: current, at: current.at, build: buildOf(cdb.meta, identity), inForce: committed?.at ?? null });
      // Whether the fight moved since the build this replaces (combatVerdict):
      // a yes records that build, and the ones it was the same fight as, so
      // the release gate takes a suite pass on any of them for this one. An
      // acceptance made again on the same build keeps the record it had.
      const sameBuild = committed && committed.cdbSha === current.cdbSha && (committed.bootSha ?? null) === (current.bootSha ?? null);
      const fight = sameBuild ? null : combatVerdict({ diff, work, report: code ? cites.report : [], neverRecorded, code, oldCode: replacedCode, codeError });
      const carried = combatSameAs(committed, sameBuild ? 'same-build' : fight, { at: current.at });
      if (carried) current.combatSameAs = carried; else delete current.combatSameAs;
      try {
        writeAcceptance(repoRoot, { fp: current, log: worklog });
      } catch (e) {
        console.log(f.warn(`\n${e.written?.length ? 'The acceptance was not completed' : 'Not accepted'}: ${e.message}.`));
        process.exitCode = 1;
        return;
      }
      // The rows are this machine's cache, never committed: one that cannot be
      // kept leaves the acceptance standing, and is said.
      let kept = null;
      try { kept = saveAcceptedRows(repoRoot, cdb); } catch (e) { console.log(f.warn(`\n  the accepted rows could not be kept on this machine (${e.message}) - the next report cannot say what changed inside a row`)); }
      if (code) {
        try { saveAcceptedBodies(repoRoot, code, current.citations, current.bootSha); }
        catch (e) { console.log(f.warn(`  the accepted bodies could not be kept on this machine (${e.message}) - the next CHANGED cannot say what moved in it`)); }
      }
      const left = owedItems(worklog, current).counts;
      const stubbed = Object.values(current.citations ?? {}).filter((r) => r.stub).length;
      console.log(f.bold(`\nAccepted: ${what}`)
        + f.dim(` Commit model/fingerprint.json, model/accepted-build.json and model/worklog.json with the work that justified accepting.`));
      if (usedReads.size) console.log(f.dim(`  ${usedReads.size} changed function${usedReads.size === 1 ? ' was' : 's were'} accepted on the re-read${usedReads.size === 1 ? '' : 's'} recorded in model/worklog.json, now dated with this acceptance`));
      if (fight) {
        const was = `${committed.steam?.build ? `build ${committed.steam.build}` : `cdb ${String(committed.cdbSha).slice(0, 12)}`}`;
        if (fight.same) console.log(f.bold(`  THE SAME FIGHT as ${was}: ${fight.why.join('; ')}.`) + f.dim(' A suite pass on it releases this build (model/accepted-build.json combatSameAs); the code moves on, and the suite with it.'));
        else console.log(f.warn(`  THE FIGHT MAY HAVE MOVED since ${was}, so the suite runs on this build before a release: ${fight.why.join('; ')}.`));
        if (replacedNote) console.log(f.warn(`  ${replacedNote}`));
      }
      console.log((left.open ? f.warn : f.dim)(`  OWED ${left.open} item${left.open === 1 ? '' : 's'}, recorded in model/worklog.json and printed by every later bench update until settled: `
        + `${left['in-game']} in-game, ${left.sheet} SHEET, ${left.model} model, ${left.server} server-only`
        + ` (${sum.raised} raised now, ${sum.replaced} raised again, ${sum.merged} earlier item${sum.merged === 1 ? '' : 's'} merged into what this drift raised on the same rows,`
        + ` ${sum.carried} carried from earlier acceptances${sum.repremised ? `, ${sum.repremised} of them onto rows that moved since` : ''}; ${sum.settledKept} settled and kept${sum.voidedKept ? `, ${sum.voidedKept} voided and kept` : ''})`));
      const unknownPremise = premiseUnknownLine(Object.values(worklog.items ?? {}));
      if (unknownPremise) console.log(f.warn(`  PREMISE  ${unknownPremise}`));
      // An open item is never lost to a weaker one raised later on the same
      // rows: say where it kept its need, and where a note did not clear one.
      for (const m of sum.merges.slice(0, 12)) {
        console.log(f.dim(`  MERGED   ${m.key} keeps ${m.kept} from ${m.from.join(', ')}, owed since ${String(m.first).slice(0, 10)}`));
      }
      if (sum.merges.length > 12) console.log(f.dim(`  ...and ${sum.merges.length - 12} more merges that kept a stronger need (each item's owed and was in model/worklog.json)`));
      if (sum.notesKept.length) {
        console.log(f.dim(`  KEPT     ${sum.notesKept.length} open item${sum.notesKept.length === 1 ? '' : 's'} the drift now calls a note, carried onto ${sum.notesKept.length === 1 ? 'its rows' : 'their rows'} as they are: `
          + `${sum.notesKept.slice(0, 6).map((n) => `${n.key} [${n.needs}] (${n.note})`).join(', ')}${sum.notesKept.length > 6 ? ', ...' : ''} - a note settles nothing`));
      }
      // A live acceptance stands on no evidence made off the public branch.
      if (sum.reopened.length) {
        const by = new Map();
        for (const r of sum.reopened) {
          const w = r.unplaced ? 'evidence game.log cannot place on a branch (recorded before the launch it describes, or with nothing to place it by)'
            : `${r.branch ?? 'an unrecorded branch'}${r.realm ? ` (realm ${r.realm})` : ''} evidence`;
          by.set(w, [...(by.get(w) ?? []), r.key]);
        }
        for (const [w, keys] of by) {
          console.log(f.warn(`  REOPENED ${keys.length} settlement${keys.length === 1 ? '' : 's'} made on ${w} - not evidence for the live build, owed again: ${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ', ...' : ''} (each kept under reopened, with why)`));
        }
      }
      if (sum.dropped.length) {
        console.log(f.dim(`  dropped ${sum.dropped.length} earlier item${sum.dropped.length === 1 ? '' : 's'}: ${sum.dropped.slice(0, 6).map((d) => `${d.key} (${d.why})`).join(', ')}${sum.dropped.length > 6 ? ', ...' : ''}`));
      }
      if (sum.closed.length) {
        console.log(f.dim(`  closed ${sum.closed.length} item${sum.closed.length === 1 ? '' : 's'} this acceptance settles itself, the record it writes being what ${sum.closed.length === 1 ? 'it asks' : 'they ask'} for - not owed: ${sum.closed.slice(0, 6).join(', ')}${sum.closed.length > 6 ? ', ...' : ''}`));
      }
      if (sum.incomplete.length) {
        console.log(f.dim(`  the acceptance${sum.incomplete.length === 1 ? '' : 's'} of ${sum.incomplete.join(', ')}, which did not complete, ${sum.incomplete.length === 1 ? 'is' : 'are'} left off the record, and the items ${sum.incomplete.length === 1 ? 'it' : 'they'} wrote are judged again by this one`));
      }
      console.log((current.steam.verdict === 'live' ? f.dim : f.warn)(`  recorded as ${describeSteamRecord(current.steam).replace(/ when accepted/, '')}`
        + (last.note ? ` - ${last.note}` : '')));
      console.log(f.dim(`  recorded ${Object.keys(current.citations ?? {}).length} citations with their body shapes, ${stubbed} of them annotated as server-only stubs`
        + (last.stale.length ? `, and ${last.stale.length} accepted STALE (--with-stale-citations): ${last.stale.map((x) => x.key).join(', ')}` : '')));
      if (unreadList.length) {
        const earlier = unreadList.filter((d) => !neverRecorded.some((b) => b.qualified === d.qualified)).length;
        console.log(f.warn(`  ${unreadList.length} function${unreadList.length === 1 ? '' : 's'} on the record as taken in UNREAD (--with-unread-citations: ${unreadList.length - earlier} now, ${earlier} from earlier acceptances) - `
          + `${unreadList.slice(0, 6).map((d) => d.qualified).join(', ')}${unreadList.length > 6 ? ', ...' : ''}: every later \`bench update\` names each as owed a re-read`));
      }
      const prevRows = committed?.cdbSha && committed.cdbSha !== cdb.meta.cdbSha ? acceptedRowsArchive(repoRoot, committed.cdbSha) : null;
      if (kept) console.log(f.dim(`  the accepted rows are kept in ${kept} (this working tree on this machine only, never committed) so the next report can say what changed inside a row`
        + (prevRows && existsSync(prevRows) ? `; the rows of the build accepted before are kept beside it, in ${prevRows}` : '')
        + ' - an acceptance made in another working tree leaves them there: copy the .cache/accepted-rows* files into the tree you keep (tools/lanes.mjs clone does), or run --accept there'));
      // The suite stamp a release needs can only be written by a run on this
      // build, and Steam moves the install on at its next update: keep a copy.
      console.log(f.dim('  keep a copy of this build before Steam moves the install (node tools/custody.mjs --to <folder>): the suite stamp a release needs is written only by a run on it'));
    };
    if (diff.same) {
      // The level files can be the one part not compared: a record of another
      // recipe, none at all, or one made when they could not be read - with
      // data.cdb and hlboot.dat the same, a patch that ships only the level
      // archives is then invisible (build 25959898 opened two Heroics in
      // them), and "no drift" alone would say it did not happen.
      const lp = diff.prefabs;
      const levelsUnseen = !lp.unknown || !current.prefabs?.read ? null
        : lp.recipe ? `the level files were recorded by another recipe (${lp.recipe.was} -> ${lp.recipe.now}), so they are not compared on this run`
          : lp.missing?.was ? 'the stored fingerprint holds no record of the level files, so they are not compared on this run'
            : lp.unread && !lp.unread.was ? `the level files could not be read when the fingerprint was recorded (${lp.unread.wasWhy ?? 'no reason given'}), so they are not compared on this run` : null;
      console.log(levelsUnseen ? `\nNo drift in data.cdb or hlboot.dat: the install matches the fingerprint from ${stored.at} there.`
        : `\nNo drift: the install matches the fingerprint from ${stored.at}.`);
      if (levelsUnseen) {
        console.log(f.warn(`  ${'levels'.padEnd(12)} ${levelsUnseen} - a patch that ships only the level archives cannot be told here; --accept on this data.cdb and hlboot.dat records them by this recipe, and the next report compares them`));
      }
      // The same build can still leave --accept something to record: a table
      // written before hooks, talents, schemas or body shapes existed, or
      // citations added to the source since.
      const gaps = fingerprintGaps(stored, current, { report: code ? cites.report : null, code, rereads: worklog.rereads });
      const where = levelsUnseen ? 'this data.cdb and hlboot.dat' : 'this build';
      if (gaps.length) {
        console.log(f.dim(`The stored fingerprint is not what this version would write for ${where} (${gaps.join(', ')}) - --accept rewrites it on ${levelsUnseen ? 'them' : 'this same build'}`
          + (gate.ok ? '.' : `. Its gate is shut now: ${gate.reason}.`)));
      }
      printOwed();
      printProtocols();
      writeJson({ clusters: [], itemsAdded: [], work: [], gaps });
      if (args.flags.accept) {
        if (gaps.length) accept(`the fingerprint is rewritten for this build (${gaps.join(', ')}).`);
        // The fingerprint took its place and the stamp did not: accepted
        // again, the three written as one.
        else if (partial) accept(`the acceptance of ${partial.at}, which did not complete, is made again on this build.`);
        else console.log(f.dim('\nNothing to accept: the fingerprint already records everything this version tracks for this build.'));
      }
      return;
    }
    console.log('');
    console.log(f.bold(`DRIFT since ${stored.at}`)
      + f.dim(`  cdb ${diff.cdbChanged ? 'CHANGED' : 'same'}, boot ${stored.bootSha == null ? 'n/a' : diff.bootChanged ? 'CHANGED' : 'same'}`
        + `, level files ${diff.prefabs.unknown && !diff.prefabs.changed ? 'n/a' : diff.prefabsChanged ? 'CHANGED' : 'same'}`));
    // The row hashes of the two sides, brought to one recipe (alignHashes).
    const readSheets = aligned.downgraded.filter((s) => !s.startsWith('('));
    if (aligned.rehashed.length) {
      console.log(f.dim(`  ${'rows'.padEnd(12)} the stored table hashed rows by recipe ${stored.hashVersion ?? 1}, which counts the order of a row's keys and an empty list as changes; ${aligned.rehashed.length} sheets re-hashed by recipe ${current.hashVersion} from the accepted rows kept in .cache/`));
    }
    if (readSheets.length) {
      console.log(f.warn(`  ${'rows'.padEnd(12)} no accepted rows on this machine for ${readSheets.join(', ')}: compared by the stored table's recipe ${stored.hashVersion ?? 1}, so a row whose keys were only re-ordered, or whose empty list was left out, reads as changed there - --against <an older install> compares them row by row`));
    }
    // A skill row's script has its own hash and its own line, so a row that
    // changed in its script alone is neither "changed in substance" nor
    // "cosmetic": it is counted with the scripts.
    const scriptMoved = new Set([...diff.scripts.changed, ...diff.scripts.removed]);
    for (const [sheet, d] of Object.entries(diff.sheets)) {
      if (d.newlyTracked) { console.log(`  ${sheet.padEnd(12)} ${d.added.length} rows, tracked for the first time`); continue; }
      const scriptOnly = sheet === 'skill' ? (d.cosmeticOnly ?? []).filter((id) => scriptMoved.has(id)).length : 0;
      const cosmetic = (d.cosmeticOnly?.length ?? 0) - scriptOnly;
      const notes = [cosmetic ? `${cosmetic} in texts, visuals or an enum's numbering only` : '', scriptOnly ? `${scriptOnly} in the script alone` : ''].filter(Boolean).join(', ');
      console.log(`  ${sheet.padEnd(12)} +${d.added.length} added  -${d.removed.length} removed  ~${d.changed.length} changed${notes ? f.dim(` (${notes})`) : ''}`);
    }
    if (diff.scripts.changed.length || diff.scripts.added.length || diff.scripts.removed.length) {
      console.log(`  ${'scripts'.padEnd(12)} +${diff.scripts.added.length}  -${diff.scripts.removed.length}  ~${diff.scripts.changed.length}`);
    }
    if (diff.scripts.hooksUnknown) {
      console.log(f.dim(`  ${'hooks'.padEnd(12)} not in the stored fingerprint - recorded on --accept, diffed from then on`));
    } else if (diff.scripts.newHookNames.length) {
      console.log(`  ${'hooks'.padEnd(12)} ${diff.scripts.newHookNames.length} names no script declared before: ${diff.scripts.newHookNames.join(', ')}`);
    }
    if (diff.talentsUnknown) {
      console.log(f.dim(`  ${'talents'.padEnd(12)} not in the stored fingerprint - recorded on --accept, diffed from then on (a moved talent is invisible in this report)`));
    }
    for (const [u, d] of Object.entries(diff.talents ?? {})) {
      console.log(`  ${('talents '.padEnd(12))} ${u}: +${d.added.length} -${d.removed.length} ~${d.changed.length} moved`);
    }
    // The trees, beside the talents: one a build adds is news whatever the
    // work list makes of it, and a tree no character can open yet routes to
    // a note there.
    for (const { unit, tree: t } of talentTreesAdded(diff, cdb)) {
      console.log(`  ${'trees'.padEnd(12)} ${unit}: a new tree, ${t.name} (root ${t.root}, ${t.nodes.length} nodes) - `
        + (t.gate.open === false ? `shut on this build (props.talent.feature ${t.gate.status})` : t.gate.open === null ? 'its release gate not judged' : 'open on this build'));
    }
    for (const [u, d] of Object.entries(diff.talentTrees ?? {})) {
      if (d.removed.length || d.moved.length || d.gates.length) {
        console.log(`  ${'trees'.padEnd(12)} ${u}: -${d.removed.length} removed, ${d.moved.length} node${d.moved.length === 1 ? '' : 's'} moved between trees, ${d.gates.length} release gate${d.gates.length === 1 ? '' : 's'} moved`);
      }
    }
    if (diff.talentTreesUnknown) {
      console.log(f.dim(`  ${'trees'.padEnd(12)} the talent trees are not in the stored fingerprint - recorded on --accept; until then a tree is new when its root is a new talent`));
    }
    if (diff.othersUnknown) {
      console.log(f.dim(`  ${'unread'.padEnd(12)} sheets nothing reads are not in the stored fingerprint - recorded on --accept`));
    } else if (diff.othersChanged.length) {
      // A sheet that can name an item or a loot table is walked for sources
      // (sources.mjs referenceSheets) - not "nothing reads".
      const walked = referenceSheets(cdb);
      const w = diff.othersChanged.filter((s) => walked.has(s)), u = diff.othersChanged.filter((s) => !walked.has(s));
      if (w.length) {
        // Said as far as the acquisition diff compared it (diffAcquisition
        // `rows`), and from where: --acquisition-from runs it from another
        // build than the one these sheets changed since.
        const acq = diff.acquisition;
        console.log(`  ${'walked'.padEnd(12)} sheets the source reader walks for items and loot tables, and nothing else reads, changed: ${w.join(', ')} `
          + (!acq || acq.unknown ? `(what that moved in how items are obtained is NOT diffed: ${acq?.why ?? 'no record of it on either side'})`
            : acq.baseline ? `(the acquisition diff runs from ${acq.baseline}, so what these sheets moved between the stored fingerprint's build and that one is NOT compared`
              + `${acq.rows?.compared ? '' : `; nor, since then, how a stat-bearing row is obtained: ${acq.rows?.why ?? 'the record does not say why'}`})`
              : !acq.rows?.compared ? `(the ways they name items are on the acquisition line; how a stat-bearing row is obtained was NOT compared: ${acq.rows?.why ?? 'the record does not say why'})`
                : '(what that moved is on the acquisition line)'));
      }
      if (u.length) console.log(`  ${'unread'.padEnd(12)} sheets nothing in the bench reads changed: ${u.join(', ')}`);
    }
    // Top-level sheets that arrived or left, and the column types the
    // game's data loader knows.
    if (diff.othersAdded?.length || diff.othersRemoved?.length) {
      console.log(`  ${'sheets'.padEnd(12)} ${diff.othersAdded.length ? `+${diff.othersAdded.join(' +')}` : ''}${diff.othersAdded.length && diff.othersRemoved.length ? '  ' : ''}${diff.othersRemoved.length ? `-${diff.othersRemoved.join(' -')}` : ''}  (top-level sheets of data.cdb)`);
    }
    if (diff.columnTypes?.added?.length || diff.columnTypes?.removed?.length) {
      console.log(`  ${'loader'.padEnd(12)} column types the game's data loader knows: ${[...diff.columnTypes.added.map((x) => `+${x}`), ...diff.columnTypes.removed.map((x) => `-${x}`)].join(' ')}`);
    } else if (diff.columnTypes?.unknown && code) {
      console.log(f.dim(`  ${'loader'.padEnd(12)} the column types the data loader knows are not in the stored fingerprint - recorded on --accept (a new kind of value in the data is invisible in this report)`));
    }
    // The level files: what the search reads there and data.cdb does not
    // hold - a Heroic's release, a merchant's list. Every gate that moved is
    // named here, whatever the work list's length cuts off.
    const pd = diff.prefabs;
    if (pd.unread?.was && !pd.unread.now) {
      console.log(f.warn(`  ${'levels'.padEnd(12)} the accepted build's level files were read and this install's cannot be: ${pd.unread.nowWhy} - nothing in them is judged`));
    } else if (pd.recipe) {
      // The record changed shape - and, this being drift, data.cdb or
      // hlboot.dat moved too (with both the same, "No drift" above says it).
      console.log(f.warn(`  ${'levels'.padEnd(12)} the bench writes its record of the level files another way since they were recorded (recipe ${pd.recipe.was} -> ${pd.recipe.now}), so they are not diffed on this run`
        + ' - and this is another build: a Heroic\'s release, a merchant\'s list or a chest\'s table that moved in them cannot be told here; --accept records this build\'s by this recipe'));
    } else if (pd.unknown) {
      // Each side says its own reason. Under --against nothing is accepted
      // (the gate above), so the record comes from the next --accept on an
      // install, and a copy is diffed against that record from then on.
      const was = pd.unread && !pd.unread.was ? `the stored side read no level files (${pd.unread.wasWhy ?? 'no reason given'})` : 'the level files are not in the stored fingerprint';
      const now = pd.unread && !pd.unread.now ? `, nor can this install's be read (${pd.unread.nowWhy ?? 'no reason given'})` : '';
      if (!args.flags.against && !now && (diff.cdbChanged || diff.bootChanged)) {
        // The build moved and the one accepted is not here to be read: say
        // what that leaves out, and the one way to see across it.
        console.log(f.warn(`  ${'levels'.padEnd(12)} ${was}, and this install is another build than the one accepted ${String(stored.at).slice(0, 10)}: what moved in the level files between the two cannot be listed from here - a Heroic's release, a merchant's list or a chest's table moving there is not in this report. `
          + '`bench update --against <an install folder>` lists their moves against that copy\'s own (read only); the next --accept records this build\'s'));
      } else {
        console.log(f.dim(`  ${'levels'.padEnd(12)} ${was}${now}`
          + (args.flags.against ? ' - and the committed fingerprint records none yet: the next --accept on an install records them, and --against diffs against that record from then on'
            : ' - recorded on --accept, diffed from then on')
          + ' (a Heroic\'s release, a merchant\'s list or a chest\'s table moving there is invisible in this report)'));
      }
    } else if (pd.changed) {
      const n = (d) => d.added.length + d.removed.length + d.changed.length;
      console.log(`  ${'levels'.padEnd(12)} ${n(pd.gates)} release gate${n(pd.gates) === 1 ? '' : 's'} moved, ${n(pd.shops)} shop list${n(pd.shops) === 1 ? '' : 's'}, ${n(pd.levels)} level${n(pd.levels) === 1 ? '' : 's'} in what they name`
        + (n(pd.statusEnum) ? `, the release-status enum` : '')
        + (pd.since ? f.dim(`  against the accepted build's level files (${String(pd.since).slice(0, 10)}) - the copy it is diffed against holds none`) : '')
        // A copy's own level files, with nothing of the accepted build's to
        // tell its moves apart: whatever the two builds share is in here too.
        + (args.flags.against && !pd.since && !committed?.prefabs?.read
          ? f.dim('  against the copy\'s own level files - the accepted build\'s were never recorded, so a move that build already had is listed too') : ''));
      const at = (key) => key.lastIndexOf(' ');
      const named = (key) => { const row = key.slice(0, at(key)); return pd.names?.[row] ? `${pd.names[row]} (${row})` : row; };
      const said = (key) => (key.slice(at(key) + 1) === 'heroicReleaseStatus' ? `the Heroic of ${named(key)}` : `${named(key)} ${key.slice(at(key) + 1)}`);
      for (const c of pd.gates.changed) console.log(`    ~ ${said(c.key)}  ${c.from} -> ${c.to}`);
      for (const c of pd.gates.added) console.log(`    + ${said(c.key)}  ${c.to}`);
      for (const c of pd.gates.removed) console.log(`    - ${said(c.key)}  (was ${c.from})`);
      // ...and every merchant's list and every level that moved, by name: on a
      // real patch the schema items alone fill the work list's twenty model
      // lines, and none of these would be printed anywhere else.
      const count = (v) => String(v ?? '').split(':')[0];
      const shop = (key) => (pd.names?.[key] ? `${pd.names[key]} (${key})` : key);
      for (const c of pd.shops.changed) {
        console.log(`    ~ ${shop(c.key)}  shop list ${count(c.from) === count(c.to) ? `of ${count(c.to)} lines, other items, prices or levels` : `${count(c.from)} -> ${count(c.to)} lines`}`);
      }
      for (const c of pd.shops.added) console.log(`    + ${shop(c.key)}  shop list of ${count(c.to)} lines`);
      for (const c of pd.shops.removed) console.log(`    - ${shop(c.key)}  shop list (was ${count(c.from)} lines)`);
      for (const c of pd.levels.changed) console.log(`    ~ ${c.key}  ${count(c.from)} -> ${count(c.to)} entries`);
      for (const c of pd.levels.added) console.log(`    + ${c.key}  ${count(c.to)} entries`);
      for (const c of pd.levels.removed) console.log(`    - ${c.key}  (was ${count(c.from)} entries)`);
      for (const k of pd.statusEnum.added) console.log(`    + ${k}  a release-status column`);
      for (const k of pd.statusEnum.removed) console.log(`    - ${k}  a release-status column`);
      for (const c of pd.statusEnum.changed) {
        console.log(`    ~ ${c.col}  ${[c.casesAdded?.length ? `gained ${c.casesAdded.join(', ')}` : '', c.casesRemoved?.length ? `lost ${c.casesRemoved.join(', ')}` : '',
          c.reordered ? 'REORDERED' : c.shifted?.length ? `INDEX SHIFT ${c.shifted.join(', ')}` : '', c.casesAdded ? '' : `${c.from} -> ${c.to}`].filter(Boolean).join(' ')}`);
      }
    }
    // How every item is obtained (sources.mjs acquisitionRecord, drift.mjs
    // diffAcquisition): what the search concludes, whatever input moved it -
    // and, with nothing stored to diff, what this install's record holds.
    acquisitionLines(diff.acquisition, cdb);
    // Schema: what the row hashes cannot see - a column or an enum case that
    // appeared. The readers decode those by name, so a new case is silent.
    const sch = diff.schema;
    if (sch.unknown) {
      console.log(f.dim(`  ${'schema'.padEnd(12)} not in the stored fingerprint - recorded on --accept, diffed from then on`));
    } else {
      const sheetChanges = Object.entries(sch.sheets);
      const typeChanges = Object.entries(sch.customTypes);
      if (sheetChanges.length || typeChanges.length) {
        const cols = sheetChanges.reduce((n, [, d]) => n + d.added.length + d.removed.length + d.changed.length, 0);
        console.log(`  ${'schema'.padEnd(12)} ${cols} column changes across ${sheetChanges.length} sheets, ${typeChanges.length} custom types`);
        for (const [sheet, d] of sheetChanges.slice(0, 40)) {
          if (d.newSheet) { console.log(`    + ${sheet}  (${d.added.join(', ')})`); continue; }
          if (d.goneSheet) { console.log(`    - ${sheet}`); continue; }
          for (const c of d.added) console.log(`    + ${sheet}.${c}`);
          for (const c of d.removed) console.log(`    - ${sheet}.${c}`);
          for (const c of d.changed) {
            const what = c.attr && c.attr !== 'type' ? `${c.attr} ` : c.attr === 'type' ? `(borrowed from ${c.via}) ` : '';
            console.log(c.casesAdded
              ? `    ~ ${sheet}.${c.col}  ${what}${c.casesAdded.length ? 'gained ' + c.casesAdded.join(', ') : ''}${c.casesRemoved.length ? ' lost ' + c.casesRemoved.join(', ') : ''}${c.reordered ? ' REORDERED' : ''}`
                + (!c.reordered && c.shifted?.length ? f.warn(`  INDEX SHIFT ${c.shifted.join(', ')} - only a by-name decode survives`) : '')
              : `    ~ ${sheet}.${c.col}  ${what}${c.from ?? 'none'} -> ${c.to ?? 'none'}`);
          }
          for (const p of d.props ?? []) console.log(`    ~ ${sheet}  ${p.key} ${p.from ?? 'none'} -> ${p.to ?? 'none'}`);
        }
        if (sheetChanges.length > 40) console.log(f.dim(`    ...and ${sheetChanges.length - 40} more sheets (all in --json)`));
        for (const [t, d] of typeChanges) {
          console.log(d.newType ? `    + customType ${t}  (${d.added.join(', ')})` : d.goneType ? `    - customType ${t}`
            : `    ~ customType ${t}  ${d.added.length ? 'gained ' + d.added.join(', ') : ''}${d.removed.length ? ' lost ' + d.removed.join(', ') : ''}`);
        }
      }
      // What the stored record could not compare - on the live update's
      // default path, a new column on a merchant's line, a borrowed
      // definition retyped or a new top-level key - and what would.
      const unc = uncomparedSchema(diff, cdb);
      if (unc) console.log(f.warn(`  ${''.padEnd(12)} the stored record of the schema ${unc.text}`));
    }

    // New code: the classes that arrived in the packages the model cites, and
    // the cited classes whose method set moved.
    const cd = diff.code;
    // Always against the committed fingerprint: --against changes what the
    // DATA is diffed against, and an old data.cdb says nothing about code.
    const codeSince = args.flags.against ? `  since the accepted build (${String(committed?.at).slice(0, 10)}) - the code is diffed against the committed fingerprint whatever --against names` : '';
    if (code && cd.unknown) {
      console.log(f.dim(`  ${'code'.padEnd(12)} classes are not in the committed fingerprint - recorded on --accept; this report cannot name a class the patch added`));
    } else if (code && (cd.added.length || cd.removed.length || cd.changed.length)) {
      console.log('');
      console.log(f.bold(`NEW CODE   ${cd.added.length} classes added, ${cd.removed.length} removed, ${cd.changed.length} with another method set`)
        + f.dim(`  in the packages the model cites (${(current.code?.packages ?? []).map((p) => p || '(top level)').join(', ')})${codeSince}`));
      if (cd.added.length) console.log(`  + ${cd.added.slice(0, 24).join(', ')}${cd.added.length > 24 ? f.dim(`, ...and ${cd.added.length - 24} more`) : ''}`);
      if (cd.removed.length) console.log(`  - ${cd.removed.slice(0, 24).join(', ')}${cd.removed.length > 24 ? f.dim(`, ...and ${cd.removed.length - 24} more`) : ''}`);
      for (const c of cd.changed.filter((x) => x.cited)) {
        console.log(`  ~ ${c.cls}  ${c.from} -> ${c.to} methods${c.methodsAdded?.length ? `, gained ${c.methodsAdded.join(', ')}` : ''}${c.methodsRemoved?.length ? `, lost ${c.methodsRemoved.join(', ')}` : ''}`);
      }
      const uncited = cd.changed.filter((x) => !x.cited).length;
      if (uncited) console.log(f.dim(`  ~ ${uncited} more classes nothing cites changed their method set (all in --json)`));
    }

    // The two summaries that turn hundreds of ids into a sentence.
    const groups = clusters(diff);
    if (groups.length) {
      console.log('');
      console.log(f.bold('NEW SYSTEMS?') + f.dim('  ids added in the same patch sharing a word across sheets, largest first, each id counted once - a heuristic, read the rows'));
      for (const g of groups.slice(0, 10)) {
        console.log(`  ${g.token.padEnd(12)} ${Object.entries(g.sheets).map(([s, ids]) => `${s} ${ids.length}`).join(', ')}`
          + f.dim(`  e.g. ${Object.values(g.sheets).flat().slice(0, 4).join(', ')}`));
      }
      if (groups.length > 10) console.log(f.dim(`  ...and ${groups.length - 10} smaller ones: ${groups.slice(10).map((g) => g.token).join(', ')}`));
    }
    const kinds = addedItemsByKind(diff, cdb);
    if (kinds.length) {
      console.log('');
      console.log(f.bold(`ITEMS ADDED  ${diff.sheets.item.added.length}`));
      for (const k of kinds.slice(0, 12)) console.log(`  ${String(k.ids.length).padStart(4)}  ${k.kind.padEnd(28)} ${f.dim(k.ids.slice(0, 3).join(', ') + (k.ids.length > 3 ? ', ...' : ''))}`);
      if (kinds.length > 12) console.log(f.dim(`  ...and ${kinds.length - 12} more kinds`));
    }

    // The bytecode holds a priced target's known-inert attributes to the
    // functions that resolve a hit on it (null: it could not be read).
    const work = workList(diff, cdb, { srcDir, roots, oldCdb, bytecode: code });
    // A skill name the game's text rule leaves at the row's id (cdb.mjs
    // `skillNameGaps`): a template the row hash calls cosmetic, and that every
    // name the bench prints for the row stands on. The ones the accepted rows
    // already left there are not new work. A build whose sheets the names
    // cannot be read off says so, and the report goes on. A name that leads
    // round in a circle, or waits on a live item, is no model work
    // (NAME_GAP_NOTES): it is a note, and the bench already prints the id.
    try {
      const had = new Set(oldCdb ? skillNameGaps(oldCdb).map((g) => g.id) : []);
      for (const g of skillNameGaps(cdb).filter((x) => !had.has(x.id))) {
        work.push(NAME_GAP_NOTES.has(g.cause)
          ? { needs: 'none', kind: 'skill-name-unfilled', id: g.id,
            why: `its name ${JSON.stringify(g.raw)} prints as its id: ${g.why} - ${g.cause === 'cycle'
              ? 'the rows name each other round in a circle, which the client\'s own rule leaves unfilled too; nothing to model unless a row changes'
              : 'only a live item fills it, and where none is known the bench prints the id'}` }
          : { needs: 'model', kind: 'skill-name-unfilled', id: g.id,
            why: `its name ${JSON.stringify(g.raw)} prints as its id: ${g.why} - read the row (--row skill:${g.id}) and the client's $HText.skill before a name is trusted` });
      }
    } catch (e) {
      console.log(f.warn(`  the skill names cannot be read on this install (${e.message.split('\n')[0]}), so which of them print as their id is not listed`));
    }
    // The audit's verified rows, and the RATE entry, that rest on a
    // measurement of another build (claims.mjs): each is owed a session on
    // this one, with the row's own sentence for how it is settled, worded by
    // its KIND (owedWhy). The id is the entry's own key, the same on every
    // build - its WHAT counts things off the install, so it moves with the
    // data - and the WHAT is said in the item. The audit is the engine's; a
    // build the engine cannot be built on says so instead. A measurement is
    // of one build, so each item's premise is the build's identity - the
    // data.cdb and hlboot.dat hashes the fingerprint records - and a ledger
    // that keeps it raises it again on every build.
    try {
      const engineHere = createEngine({ quiet: true, game });
      for (const o of owedMeasurements(engineHere, { repoRoot })) {
        work.push({ needs: 'in-game', kind: 'measurement-owed', id: o.key ?? o.what, what: o.what, why: owedWhy(o),
          premise: [['build', 'cdbSha'], ['build', 'bootSha']] });
      }
    } catch (e) {
      console.log(f.warn(`  the audit cannot be built on this install (${e.message.split('\n')[0]}), so which of its measured rows are owed is not listed - every one of them is`));
    }
    const needsGame = work.filter((w) => w.needs === 'in-game');
    const needsSheet = work.filter((w) => w.needs === 'sheet');
    const needsModel = work.filter((w) => w.needs === 'model');
    const notes = work.filter((w) => w.needs === 'none');
    console.log('');
    console.log(f.bold(`WORK LIST  ${work.length - notes.length} items: ${needsGame.length} need an in-game log, ${needsSheet.length} a SHEET check, ${needsModel.length} a model re-read`)
      + f.dim(`  (+${notes.length} notes needing nothing)`));
    // Both evidence buckets stand on a capture of THIS build. Say whether
    // there is one before listing what needs it - and, first, whether one CAN
    // be made: an hlx-boot the boot cannot start with stops the game.
    const blocked = captureBlocked(chain);
    if (blocked && (needsGame.length || needsSheet.length)) {
      console.log(f.warn(`  BLOCKED: in-game capture cannot start on this install - ${blocked} (see CAPTURE). The in-game and SHEET buckets wait on that first.`));
    }
    if (chain.present && !chain.capturedOnThisBoot && (needsGame.length || needsSheet.length)) {
      console.log(f.warn(`  nothing has been captured in combat on this build yet (see CAPTURE): the in-game and SHEET buckets have no evidence to be checked against${chain.bakedOnThisBoot ? ' - except the item bakes, which tools/bake-diff.mjs holds against the model' : ''}. A snapshot or log from before the patch is evidence about the old build.`));
    }
    if (!oldCdb) {
      console.log(f.dim(`  a changed row is named, not described: the fingerprint keeps hashes. --against <an older data.cdb> (or the rows a previous --accept kept on this machine) lets each item say what changed; --row <sheet>:<id> prints one row in full.`));
    }
    const readerFailed = work.find((w) => w.kind === 'target-reader-failed');
    if (readerFailed) console.log(f.warn(`  ${readerFailed.why}`));
    const show = (list, cap = 25) => {
      for (const w of list.slice(0, cap)) console.log(`  [${w.needs}] ${w.kind.padEnd(22)} ${w.id}\n${f.dim('           ' + w.why)}`);
      if (list.length > cap) console.log(f.dim(`  ...and ${list.length - cap} more (all in --json)`));
    };
    // The SHEET bucket in the order a sheet is built: the player base every
    // class inherits (a unit on the class chain), then the tables every item
    // goes through (a rarity row prices every item of that rarity), then the
    // items themselves.
    const SHEET_ORDER = ['unit', 'rarity', 'attribute', 'aptitude', 'affix', 'constant', 'item'];
    const rank = (w) => { const i = SHEET_ORDER.indexOf(w.kind.split('-')[0]); return i < 0 ? SHEET_ORDER.length : i; };
    const sheetOrdered = [...needsSheet].sort((a, b) => rank(a) - rank(b));
    // Schema items first among the model re-reads: they are few, and each one
    // is a whole kind of thing the readers cannot see yet. The level files'
    // items next, with how items are obtained: as few, and each one moves
    // what the search offers.
    // (What the stored schema record could not compare leads them all: it
    // says which of the rest this report cannot hold. So does a target
    // reader that could not be built: no priced target was routed by it.)
    // (On a real patch the schema items alone fill the twenty lines - they did
    // on every pair of builds there are copies of - which is why the levels
    // line above names every gate, merchant's list and level that moved.)
    const lead = (w) => (w.kind === 'schema-uncompared' || w.kind === 'target-reader-failed' ? -1 : w.kind.startsWith('schema-') ? 0 : /^(prefabs?|acquisition)-/.test(w.kind) ? 1 : 2);
    const modelOrdered = [...needsModel].sort((a, b) => lead(a) - lead(b));
    // The measurements the audit owes this build are in-game work, not rows
    // that moved: a block of their own, first, with their count. Added after
    // the drift's in-game items, they fell past the cap and printed nowhere
    // but in --json. The count is of rows, each with its own way to settle
    // it; how many sessions play them is not this report's to say (many rest
    // on one capture, and one session can settle several).
    const measurementsOwed = needsGame.filter((w) => w.kind === 'measurement-owed');
    if (measurementsOwed.length) {
      console.log(f.bold(`  MEASUREMENTS OWED  ${measurementsOwed.length} audit rows are owed a measurement on this build - each says how to settle it (bench audit says why, row by row)`));
      show(measurementsOwed);
    }
    // The rest of the in-game bucket: the targets every session is measured
    // on first, then what a player summons, then the rest.
    const gameLead = (w) => (w.role === 'target' ? 0 : w.role === 'summon' ? 1 : 2);
    const gameOrdered = needsGame.filter((w) => w.kind !== 'measurement-owed').sort((a, b) => gameLead(a) - gameLead(b));
    show(gameOrdered); show(sheetOrdered, 10); show(modelOrdered, 20);
    const dev = work.filter((w) => / dev\/test row/.test(w.why));
    if (dev.length) console.log(f.warn(`  ${dev.length} rows read like dev/test rows: ${dev.map((w) => w.id).join(', ')}`));
    const todo = work.filter((w) => /named TODO_/.test(w.why));
    if (todo.length) console.log(f.dim(`  ${todo.length} rows are named TODO_: ${todo.map((w) => w.id).join(', ')}`));

    printOwed();
    printProtocols();
    // Whether the fight moved since the accepted build (combatVerdict), said
    // before --accept as after it: a yes lets a suite pass on that build
    // release this one.
    let fightNow = null;
    if (committed && !(committed.cdbSha === current.cdbSha && (committed.bootSha ?? null) === (current.bootSha ?? null))) {
      fightNow = combatVerdict({ diff, work, report: code ? cites.report : [], neverRecorded, code, oldCode: replacedCode, codeError });
      const was = committed.steam?.build ? `build ${committed.steam.build}` : `cdb ${String(committed.cdbSha).slice(0, 12)}`;
      console.log(fightNow.same
        ? f.bold(`\nFIGHT      the same as ${was}: ${fightNow.why.join('; ')}`) + f.dim(' - --accept records it, and a suite pass on that build then releases this one')
        : f.warn(`\nFIGHT      may have moved since ${was}, so the suite runs on this build: ${fightNow.why.join('; ')}`));
      if (replacedNote) console.log(f.warn(`           ${replacedNote}`));
    }
    writeJson({ clusters: groups, itemsAdded: kinds, work, fight: fightNow });
    if (args.flags.accept) accept('the fingerprint now records this build.', work);
    else {
      // (What the acceptance settles itself, acceptCloses, is not left open.)
      const needing = work.filter((w) => w.needs !== 'none' && !w.acceptCloses).length;
      console.log(f.dim(`\nThe fingerprint is unchanged; re-run with --accept once the work list is addressed - what is still open then (${needing} item${needing === 1 ? '' : 's'} now, and the server-only rules the build cites) is recorded in model/worklog.json and printed by every later run until it is settled.`
        + (gate.ok ? '' : ` It would be refused now: ${gate.reason}.`)));
    }
  },

  audit(args) {
    const { engine } = commonSetup(args);
    // --json: every entry as the engine holds it, in the order printed, with
    // the game data it was read on and a KEY that pairs it with the same
    // entry in another build's audit - so two builds' audits can be held side
    // by side. An entry's `what` carries counts and measured values that move
    // with the data (rows of a kind, a level, a percentage), so the key is
    // that sentence with every number masked, as a slug; two entries that
    // read the same once masked are told apart by their order (`~2`). It
    // holds while only the data moves: a reworded claim is a new key, as it
    // is a new claim. An entry its source gives a key of its own - a measured
    // row a build can owe, keyed by a literal no data moves - keeps it. A
    // bare --json prints it instead of the table.
    const auditKeys = (entries) => {
      const seen = new Map();
      return entries.map((a) => {
        const base = String(a.what ?? '').toLowerCase().replace(/\d+(?:[.,]\d+)*/g, '#').replace(/[^a-z#]+/g, '-').replace(/^-+|-+$/g, '') || 'entry';
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        return { key: n > 1 ? `${base}~${n}` : base, ...a };
      });
    };
    const asJson = args.flags.json != null ? {
      version: VERSION, cdbSha: engine.meta.cdbSha, bootSha: engine.meta.bootSha,
      count: engine.audit.length, assumptions: auditKeys(engine.audit),
    } : null;
    if (args.flags.json === true) { console.log(JSON.stringify(asJson, null, 2)); return; }
    console.log(f.header(engine, VERSION, { priced: false }) + '\n');
    console.log(f.auditBlock(engine));
    console.log('\n' + f.dim('See docs/MODEL.md for where each formula came from.'));
    if (asJson) {
      writeFileSync(args.flags.json, JSON.stringify(asJson, null, 2));
      console.log(f.dim(`wrote ${args.flags.json}`));
    }
  },

  /**
   * What a file says, as the bench reads it: a character sheet in any of the
   * four shapes charsheet.mjs reads, or a combat log in any dialect
   * combatlog.mjs reads - told apart by the file itself, so an exporter's
   * author has one command to check their output with. It prints what was
   * read, kept, dropped and why, and runs nothing.
   *
   *   --check        exit 1 when anything was dropped, not understood or
   *                  listed unreadable (a sheet), or when the reader names a
   *                  problem (a log) - for an exporter's own tests
   *   --json <out>   the same as data: for a sheet {kind, sourceFormat, sheet,
   *                  report} - the version-1 sheet of what the file recorded,
   *                  as the bench read it (charsheet.mjs recordedSheet), and
   *                  the report beside it, which --import and this command
   *                  read back as that sheet; a log as its dialect, figures
   *                  and sentences.
   *                  A bare --json prints that to stdout instead
   *   --class, --level   for a shape that does not carry them (a modkit dump)
   *
   * A Wink timeline (<id>.json.timeline) is read with its summary, the
   * <id>.json beside it, which carries the fight's start time.
   */
  import(args) {
    let typed = args._.slice(1);
    if (typed.length > 1) die(`bench import reads one file, not ${typed.length}: ${typed.join(', ')}`);
    if (args.flags.import === true) die('--import needs a file');
    const flagged = typeof args.flags.import === 'string' ? args.flags.import : null;
    // `--check` takes no value, and the parser hands a flag the word after
    // it: `bench import --check <file>`, the natural order, read the file as
    // the flag's value and then said no file was given. With no file
    // otherwise, that word IS the file; beside one, it is a second file.
    if (typeof args.flags.check === 'string') {
      if (!typed.length && !flagged) typed = [args.flags.check];
      else die(`--check takes no value, and "${args.flags.check}" was given after it: bench import <file> --check`);
      args.flags.check = true;
    }
    if (typed[0] && flagged && typed[0] !== flagged) die(`bench import was given two files, ${typed[0]} and --import ${flagged} - give one`);
    const path = typed[0] ?? flagged;
    if (!path) {
      // `bench import --json <file>`: --json took the file as where to write.
      if (typeof args.flags.json === 'string') {
        die(`bench import needs a file to read, and --json took "${args.flags.json}" as the file its report is written to.\n`
          + '  Name the file first: bench import <file> --json [<out>] (a bare --json prints the report).');
      }
      die('bench import needs a file: bench import <file>\n'
        + '  a character sheet (docs/CHARACTER-SHEET.md), a build the bench saved, a bare loadout or a modkit inventory dump;\n'
        + '  or a combat log (docs/COMBAT-LOG.md) - a farever-combat-log, or a Wink DPS Meter fight file');
    }
    if (args.flags.level === true) die('--level needs a number');
    if (args.flags.class === true) die('--class needs a class');
    // It reads a file and prices nothing, so a frame rate has nothing to set
    // (bench submit refuses it the same way) - said once the file is read,
    // with the command that does price it at a rate: a sheet's build is
    // priced by bench sheet, a log's fight by bench verify, and a summary
    // alone holds no fight at all. A file that does not read says why first.
    const refuseFps = (pricedBy) => {
      if (args.flags.fps != null) die(`--fps is not read by \`bench import\`, which reads a file and prices nothing - ${pricedBy}`);
    };
    const jsonOut = args.flags.json;
    const toStdout = jsonOut === true;
    const tooBig = oversizedImport(path);
    if (tooBig) die(tooBig);
    let bytes;
    try { bytes = readFileSync(path); } catch (e) { die(`${path}: ${e.message}`); }

    // WHICH KIND OF FILE, by its contents. Gzip is only ever a log. A file
    // that is one JSON object is a sheet in one of the four shapes, or a log
    // that fits on one line (a Wink summary, a header with no event); a file
    // of JSON lines is a log by its first line.
    const text = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? null : bytes.toString('utf8').replace(/^\uFEFF/, '');
    let whole = null;
    if (text != null) { try { whole = JSON.parse(text); } catch { whole = null; } }
    // What `bench import <sheet> --json` wrote is read as the sheet it holds.
    const wrapped = reportedSheet(whole);
    if (wrapped) whole = wrapped;
    let first = null;
    if (text != null && whole == null) {
      const line = text.split(/\r?\n/).find((l) => l.trim() !== '');
      try { first = line == null ? null : JSON.parse(line); } catch { first = null; }
    }
    const kind = text == null ? 'log'
      : detectSheetDialect(whole) ? 'sheet'
        : detectLogDialect(whole) || detectLogDialect(first) ? 'log' : null;

    const engineFor = () => createEngine(engineOptions(args));
    // A Wink timeline with the summary beside it, as every reader takes it.
    const readAsLog = () => readCombatLogAt(path, { data: bytes });

    if (kind == null) {
      // Neither: both readers say why, each in its own words.
      let asSheet = null;
      let asLog = null;
      try { readSheet(engineFor(), whole ?? bytes); } catch (e) { asSheet = e.message; }
      try { readAsLog(); } catch (e) { asLog = e.message; }
      die(`${path} is neither a character sheet nor a combat log the bench reads.\n`
        + `  As a character sheet: ${asSheet ?? 'not one'}\n  As a combat log: ${asLog ?? 'not one'}`);
    }

    if (kind === 'sheet') {
      const engine = engineFor();
      let r;
      try {
        r = readSheet(engine, whole, {
          cls: typeof args.flags.class === 'string' ? args.flags.class : null,
          level: args.flags.level != null ? String(args.flags.level) : null,
        });
      } catch (e) {
        if (e instanceof SheetError) die(`${path}: ${e.message}`);
        throw e;
      }
      // The --class and --level this read needed travel with the commands it
      // names, by what the read did and not by the file's shape: a file that
      // does not name its class - a modkit dump, or a sheet with no
      // character.class - was read with the one typed (charsheet.mjs
      // readSheet, `classFrom`), and without it the command named dies on
      // that very sentence; and a level typed for a file that records none.
      // --fps is refused only once the file is read, so a file that cannot
      // be read - no class given, or a dump written before a character
      // loaded - says why in its own words, not by naming a command that
      // refuses it.
      const needed = (r.classFrom === 'option' ? ` --class ${args.flags.class}` : '')
        + (args.flags.level != null && ownLevel(whole) == null ? ` --level ${args.flags.level}` : '');
      refuseFps(`bench sheet --import ${path}${needed} --fps <n> prices the build at that frame rate.`);
      const failing = r.dropped.length + r.unknownKeys.length + r.unreadable.length;
      // The build as the bench would hand it on, written only when --json
      // asks for it: the version-1 sheet of what was KEPT - not the file's
      // bytes - recording what the file recorded and leaving open what it
      // left open (charsheet.mjs recordedSheet, the cut a submission's
      // sheet.json is too), with the game build the FILE said it was written
      // on in its source, never this install's. A sheet that does not read
      // back as the import is said beside it, on stderr when stdout is the
      // report.
      const recorded = toStdout || typeof jsonOut === 'string'
        ? recordedSheet(engine, r, { source: 'file', label: 'the --json sheet' })
        : null;
      // `sourceFormat`, not `format`: a top-level format would make this
      // wrapper pass for a sheet of that format (and be refused as one with
      // no character). Given back to --import or here, its `sheet` is read.
      const report = recorded && {
        kind: 'sheet',
        sourceFormat: r.format,
        sheet: recorded.sheet,
        report: {
          dropped: r.dropped, notes: r.notes, gaps: r.gaps, unknownKeys: r.unknownKeys,
          unreadable: r.unreadable, buildMismatch: r.buildMismatch,
        },
      };
      const readBack = (recorded?.problems ?? []).map((p) => f.warn(`note: ${p}.`));
      if (toStdout) {
        console.log(JSON.stringify(report, null, 2));
        for (const line of readBack) console.error(line);
      } else {
        console.log(f.header(engine, VERSION, { priced: false }) + '\n');
        console.log(f.bold(path));
        if (wrapped) console.log(f.dim('  The report `bench import --json` wrote: the sheet under its "sheet" key is read.'));
        for (const item of sheetReportItems(r)) console.log(warnedLine(item) ? f.warn(`  ${item.text}`) : `  ${item.text}`);
        console.log('');
        console.log(failing
          ? f.warn(`${r.dropped.length} dropped, ${r.unknownKeys.length} unknown key${r.unknownKeys.length === 1 ? '' : 's'}, `
            + `${r.unreadable.length} listed unreadable${args.flags.check ? ' - --check fails' : ''}.`)
          : f.dim(`Nothing dropped, unknown or unreadable${r.gaps.length ? `; ${r.gaps.length} gap${r.gaps.length === 1 ? '' : 's'} left open to the search` : ''}.`));
        // A file read here with the class typed carries it (`needed`, above).
        console.log(f.dim(`Every command that builds takes it as its build: bench sheet --import ${path}${needed}, `
          + `bench optimize --import ${path}${needed}.`));
        if (typeof jsonOut === 'string') {
          writeFileSync(jsonOut, JSON.stringify(report, null, 2));
          for (const line of readBack) console.log(line);
          console.log(f.dim(`wrote ${jsonOut}`));
        }
      }
      if (args.flags.check && failing) process.exitCode = 1;
      return;
    }

    let log;
    try { log = readAsLog(); } catch (e) {
      if (!(e instanceof CombatLogError)) throw e;
      // The reader names the file by its base name: that is the path typed.
      const name = basename(path);
      die(e.message.startsWith(name) ? `${path}${e.message.slice(name.length)}` : `${path}: ${e.message}`);
    }
    refuseFps(log.perEvent
      ? `bench verify --capture ${path} --import <character sheet> --fps <n> prices the fight it holds at that frame rate.`
      : 'and a fight summary (per-skill totals, no event) holds no fight for any command to price'
        + (existsSync(`${path}.timeline`)
          ? `; its timeline does: bench verify --capture ${path}.timeline --import <character sheet> --fps <n>.` : '.'));
    const report = { kind: 'log', dialect: log.dialect, stats: log.stats, problems: log.problems, notes: log.notes };
    if (toStdout) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const item of logReportItems(log)) console.log(warnedLine(item) ? f.warn(item.text) : item.text);
      // A summary given alone, with its timeline beside it: the events are there.
      if (!log.perEvent && existsSync(`${path}.timeline`)) {
        console.log(f.dim(`Its timeline is beside it: bench import ${path}.timeline reads the fight's events, with this summary.`));
      }
      if (typeof args.flags.class === 'string' || args.flags.level != null) {
        console.log(f.dim('--class and --level are read for a character sheet that does not carry them; a combat log names its own.'));
      }
      console.log('');
      console.log(log.problems.length
        ? f.warn(`${log.problems.length} problem${log.problems.length === 1 ? '' : 's'}${args.flags.check ? ' - --check fails' : ''}.`)
        : f.dim('No problem.'));
      // A log carries no build: verify takes one from the sheet of the
      // character it was fought by - or, for a modkit player, their dump.
      if (log.perEvent) {
        console.log(f.dim(`bench verify --capture ${path} --import <character sheet> holds the model against it, `
          + 'with the build it was fought in (with the modkit, the login dump stands in for the sheet).'));
      }
      if (typeof jsonOut === 'string') {
        writeFileSync(jsonOut, JSON.stringify(report, null, 2));
        console.log(f.dim(`wrote ${jsonOut}`));
      }
    }
    if (args.flags.check && log.problems.length) process.exitCode = 1;
  },

  /**
   * One fight, packed for the project: the build it was fought in and its
   * combat log, every name taken out, as one zip of fixed entries
   * (src/submit.mjs; docs/SUBMITTING.md is the player's account of it). It
   * prints what the zip holds and where it would go - the same lines the
   * UI's Send dialog shows - and does nothing else unless asked:
   *
   *   --log <file>        the fight, in any dialect combatlog.mjs reads; a
   *                       Wink <id>.json.timeline brings the <id>.json beside it
   *   --summary <file>    Wink's summary, named by hand
   *   --import <file>     the build, as an exporter in the game recorded it (a
   *                       character sheet, a modkit dump); the bench's own -
   *                       --build, the build flags, a sheet it wrote - is
   *                       refused (submitUnread, src/submit.mjs)
   *   --note <text>, --keep-name   what the player adds, and keeps
   *   --zip [<file>]      save the bundle
   *   --send              upload it to the project's pCloud folder, its
   *                       receipt written first; --incomplete with it sends
   *                       a fight the bench found incomplete, marked so
   *   --receipt <file>    build it again as the bundle a receipt names
   *   --delete <receipt>  ask for the deletion of a fight sent earlier
   *
   * What may stand beside what is held in main() (submitUnread), before a
   * questlog link is fetched. Exit 0 when it did what was asked; 1, with one
   * sentence, when it refused or pCloud did.
   *
   * The two calls that reach the network (sendSubmission, deleteSubmission)
   * stand in this method's own body and nowhere else in the file: the suite's
   * "network call sites" group holds the tree to that.
   */
  async submit(args) {
    if (args._.length > 1) {
      die(`bench submit takes its files by flag, and "${args._[1]}" was given on its own: `
        + 'bench submit --log <combat log> --import <character sheet>');
    }

    // --- ask for the deletion of a fight sent earlier: its receipt, and
    // nothing built
    if (args.flags.delete != null) {
      if (args.flags.delete === true || args.flags.delete === '') {
        die('--delete needs the receipt the send wrote: bench submit --delete <receipt.json>');
      }
      let receipt;
      try {
        receipt = parseReceipt(readFileSync(args.flags.delete));
      } catch (e) {
        die(`--delete ${args.flags.delete}: ${e.message}`);
      }
      // Asked through this copy's own upload link and no other: a receipt
      // anyone could have written names any link, and its id and token go
      // there. src/submit.mjs deleteSubmission holds that rule - the UI's
      // Delete asks it too - and says how to ask through the receipt's link
      // when it is another (FAREVER_BENCH_UPLOAD_LINK).
      let link;
      try { link = uploadLink(); } catch (e) {
        if (!(e instanceof SubmissionError)) throw e;
        die(e.message);
      }
      try {
        await deleteSubmission(receipt, { link });
      } catch (e) {
        if (!(e instanceof SubmissionError)) throw e;
        die(e.message);
      }
      console.log(`Asked: the project's pCloud folder now holds a request to delete submission ${receipt.id.slice(0, 8)}. `
        + 'The maintainer deletes the fight and the request when they next read the folder; nothing of it was ever public. '
        + 'Asking again with the same receipt is harmless.');
      return;
    }

    // --- the flags, held to their shapes before a file is read
    for (const flag of ['send', 'incomplete', 'keep-name']) {
      if (typeof args.flags[flag] === 'string') {
        die(`--${flag} takes no value, and "${args.flags[flag]}" was given after it - bench submit takes its files by flag (--log, --import)`);
      }
    }
    if (args.flags.log === true || args.flags.log === '') {
      die('--log needs the fight\'s file: a farever-combat-log (docs/COMBAT-LOG.md), or Wink\'s <id>.json.timeline');
    }
    if (args.flags.summary === true || args.flags.summary === '') die('--summary needs Wink\'s <id>.json, the summary saved beside its timeline');
    if (args.flags.note === true) die('--note needs its text: --note "the bee buff was up the whole fight"');
    if (args.flags.zip === '') die('--zip needs a file name, or nothing at all for the bundle\'s own');
    if (args.flags.receipt === true || args.flags.receipt === '') die('--receipt needs the receipt a send wrote: --receipt <receipt.json>');
    if (args.flags.import === true || args.flags.import === '') {
      die('--import needs a file: the character sheet your in-game exporter wrote, or a modkit inventory dump');
    }
    if (args.flags.log == null && args.flags.summary == null) {
      die('bench submit needs the fight: --log <file> - a farever-combat-log (docs/COMBAT-LOG.md), gzipped or not, '
        + 'or Wink\'s <id>.json.timeline, whose <id>.json beside it is read with it');
    }

    // --- a receipt to build again from, read first. It is given to
    // buildSubmission whole (its `receipt`): its SHA-256 is what the rebuilt
    // bundle is held to, its sentAt says whether its fight arrived and its
    // link is where it may be sent - src/submit.mjs's rules, the UI's
    // `again` too. One that did arrive, or names another upload link, is
    // still built (--zip), and sendRefusal refuses to send it.
    let again = null;
    if (typeof args.flags.receipt === 'string') {
      try {
        again = parseReceipt(readFileSync(args.flags.receipt));
      } catch (e) {
        die(`--receipt ${args.flags.receipt}: ${e.message}`);
      }
    }

    // --- the build the fight was fought in, as its exporter recorded it: what
    // the maintainer is to read - sheet.json leaves open what the file left
    // open (charsheet.mjs recordedSheet). A pin typed beside it, a saved
    // build and a build typed by flags are refused in main() (submitUnread),
    // and a file the bench wrote by src/submit.mjs.
    if (typeof args.flags.import !== 'string') {
      die('bench submit needs the build the fight was fought in: --import <the character sheet your in-game exporter wrote, or a modkit '
        + 'inventory dump> (bench import says what one holds)');
    }
    const sheetPath = args.flags.import;
    const part = readSubmitPart(sheetPath, '--import');
    const engine = createEngine(engineOptions(args));
    const sheet = { name: part.name, data: part.data };
    // What was typed beside the file, and nothing more: a modkit dump with
    // no --class takes the class its log gives it there, or is asked one
    // (src/submit.mjs buildSubmission, the rule the UI's Send reads it by).
    const sheetOptions = {
      cls: typeof args.flags.class === 'string' ? args.flags.class : null,
      level: args.flags.level != null && args.flags.level !== true ? String(args.flags.level) : null,
    };

    // --- the fight. Wink saves one as two files, and the timeline alone
    // carries no start time: the summary beside it is read with it unless
    // another is named.
    const logIn = typeof args.flags.log === 'string' ? readSubmitPart(args.flags.log, '--log') : null;
    const summaryPath = typeof args.flags.summary === 'string' ? args.flags.summary : null;
    const beside = !summaryPath && logIn ? besideSummary(args.flags.log) : null;
    const summaryIn = summaryPath ? readSubmitPart(summaryPath, '--summary') : (beside?.part ?? null);

    const input = {
      sheet,
      sheetOptions,
      log: logIn,
      summary: summaryIn,
      note: typeof args.flags.note === 'string' ? args.flags.note : null,
      keepName: args.flags['keep-name'] === true,
    };
    // The bundle a receipt names, built again (its id, key, time, SHA-256,
    // sentAt and link): the same zip or none - buildSubmission refuses
    // another one under its id, which names one bundle.
    let sub;
    try {
      sub = buildSubmission(engine, again ? { ...input, receipt: again } : input);
    } catch (e) {
      if (!(e instanceof SubmissionError)) throw e;
      // A refusal of the receipt itself (src's `receipt` fact), named by its flag.
      if (e.receipt === true) {
        die(`--receipt ${args.flags.receipt}: ${e.message}\n  bench submit --delete ${args.flags.receipt} asks for the deletion of what it sent.`);
      }
      // That refusal, said with the flags that act on it. It is that one when
      // the same files and flags pack as a new bundle: the receipt is then
      // the only thing they do not match. (Nothing promises that the same
      // files build the receipt's bundle again: after an update of the game
      // or of the bench they make another one - src's sentence says both.)
      let packs = false;
      if (again?.zipSha256 && e.status === 400) {
        try { buildSubmission(engine, input); packs = true; } catch { packs = false; }
      }
      if (packs) {
        die(`--receipt ${args.flags.receipt}: ${e.message}\n`
          + `  bench submit --delete ${args.flags.receipt} asks for the first one's deletion, and the same command without --receipt `
          + 'packs these as a new submission.');
      }
      die(e.message);
    }

    // --- what the zip holds, and where it would go. The readers' own
    // reports follow, and they name what the player's files named - the
    // player's own screen, not the bundle - so a line says so above them.
    // The header names no frame rate: nothing here is priced.
    console.log(f.header(engine, VERSION, { priced: false }) + '\n');
    if (beside) {
      // Said from what was packed: a summary beside the timeline that the
      // log reader did not take is not "read with it".
      const packed = sub.files.some((x) => x.name === 'summary.json');
      console.log(f.dim(packed
        ? `--summary ${beside.path}: Wink's summary beside the timeline, read with it - it carries the fight's start time (--summary <file> names another).`
        : beside.part
          ? `${beside.path} is beside the timeline and was not taken as its summary - the Problem lines below say why; the log goes without it (--summary <file> names another).`
          : `${beside.path} is beside the timeline and could not be read (${beside.why}) - the log goes without its summary (--summary <file> names one).`) + '\n');
    }
    if (again) {
      console.log(f.dim(`--receipt ${args.flags.receipt}: built again as submission ${again.id}, made ${again.createdAt} - `
        + (again.zipSha256
          ? `the same zip, byte for byte, as the one the receipt was written for (SHA-256 ${sub.zipSha256}).`
          : 'the receipt carries no SHA-256 of its bundle, so whether these are the same files is not checked: '
            + 'other files would put a second, different bundle under this id in the project\'s folder.')) + '\n');
    }
    // --- where Send would go, read once. The upload link: one set that is
    // none is said as what it is (uploadLink()'s sentence, which --send dies
    // with below), never as "no upload link is set". And what src/submit.mjs
    // sendRefusal refuses to send - a receipt whose fight arrived, a receipt
    // written for another upload link than this copy's (or for one, when this
    // copy has none), a sheet that does not match its log (another class -
    // unless the --class typed beside a file that names its own class names
    // the same: buildSubmission decided that from sheetOptions - another
    // level, a part of the build the fight shows and the sheet records
    // otherwise) - the rule the UI's Send asks too. Said first in the report,
    // as the UI's preview says it, in a dry run as well: its closing line
    // must not offer --send for a bundle --send refuses, nor --zip for one
    // that goes on no route (route 'content').
    let link = null;
    let uploadProblem = null;
    try {
      link = uploadLink();
    } catch (e) {
      if (!(e instanceof SubmissionError)) throw e;
      uploadProblem = e.message;
    }
    const refused = sendRefusal(sub, { front: 'cli', link });

    // The report in the command line's words (--send, --zip), each line
    // coloured by its kind; the readers' own reports open at the first heading.
    // (After the module's own first two lines when the link set is none:
    // its Problem line and the manual route "until that link is set right".)
    const report = submitReportItems(sub, { front: 'cli', link, uploadProblem });
    if (refused) {
      report.splice(uploadProblem ? 2 : 0, 0, {
        kind: 'refused', text: `Problem: ${/[.!?]$/.test(refused.message) ? refused.message : `${refused.message}.`}`, warn: true,
      });
    }
    const ownFiles = report.findIndex((i) => i.kind === 'heading');
    for (let i = 0; i < report.length; i++) {
      if (i === ownFiles) {
        console.log(f.dim('Below, what the bench read in your own files, for you to check. It is not sent as written: '
          + 'the "Names" line above says which names the bundle carries.'));
      }
      console.log(warnedLine(report[i]) ? f.warn(report[i].text) : report[i].text);
    }
    if (!sub.manifest.log.perEvent) {
      const timeline = [args.flags.log, args.flags.summary].filter((p) => typeof p === 'string').map((p) => `${p}.timeline`).find(isFileAt);
      if (timeline) console.log(f.dim(`Its timeline is beside it: --log ${timeline} sends every hit, with this summary.`));
    }
    // Whether the log and the sheet carry what the bench needs (src's
    // verdict, which the manifest carries), and what --send makes of it.
    if (sub.complete) {
      console.log('\nComplete.');
    } else {
      console.log(f.warn('\nIncomplete - missing:'));
      for (const m of sub.missing) console.log(f.warn(`  ${m.text}`));
    }
    const shut = refused?.route === 'content';

    // --- where it goes. Whatever would stop the run is asked before
    // anything is written, so a refusal leaves the folder as it was: a bundle
    // that goes on no route (sendRefusal's content rule); a --zip over a file
    // it must not replace; and with --send, an upload link set and readable,
    // what src/submit.mjs sendRefusal refuses to send (both read above), an
    // incomplete fight sent without --incomplete (incompleteRefusal), a
    // receipt of another submission standing where this one's goes.
    const zipPath = args.flags.zip == null ? null : args.flags.zip === true ? sub.zipName : args.flags.zip;
    if (zipPath != null && shut) die(refused.message);
    if (zipPath != null) {
      const wrong = zipTargetProblem(zipPath, [
        ['the fight\'s log (--log)', args.flags.log],
        [beside ? 'the summary beside the timeline' : 'the summary (--summary)', summaryPath ?? beside?.path],
        ['the build (--import)', sheetPath],
        ['the receipt --receipt names', args.flags.receipt],
      ]);
      if (wrong) die(wrong);
    }
    let receiptPath = null;
    let standing = null;
    if (args.flags.send) {
      if (uploadProblem) die(uploadProblem);
      // What is not sent is src/submit.mjs sendRefusal's to say (read
      // above). Refused here, before anything is written, and in
      // sendSubmission's order: before whether there is a link at all. Said
      // as it is: its remedy is in the command line's words.
      if (refused) die(refused.message);
      // An incomplete fight without --incomplete - asked only where there is
      // a link: with none, --send stops below on that, and the way on is
      // the manual route, not --incomplete.
      if (link) {
        const gate = incompleteRefusal(sub, { front: 'cli', incomplete: args.flags.incomplete === true });
        if (gate) die(gate.message);
        receiptPath = again ? args.flags.receipt : submitReceiptPath(sub, zipPath);
        standing = receiptStanding(receiptPath, sub);
      }
    }

    // --- saved
    if (zipPath != null) {
      try {
        writeFileSync(zipPath, sub.zip);
      } catch (e) {
        die(`--zip ${zipPath}: ${e.message}`);
      }
      console.log(`\nSaved ${zipPath}: ${sub.zipBytes.toLocaleString('en-US')} bytes, SHA-256 ${sub.zipSha256}.`);
      if (!args.flags.send) {
        console.log(f.dim(`By hand, attach it to a new issue: ${sub.formUrl} - on that route every file in it, and the file's own name, is public.`));
      }
    }
    if (!args.flags.send) {
      // What --send would do with it, as the report above said it: sent,
      // refused (sendRefusal), refused while it is incomplete
      // (incompleteRefusal: --incomplete sends it), or off - for no link, or
      // for one that is none. A bundle on no route is not offered to --zip
      // either. A bundle --receipt built again is that receipt's submission,
      // under its id; any other run packs a new one.
      if (zipPath == null) {
        const id = again
          ? `it is submission ${again.id.slice(0, 8)}, built again under the id --receipt ${args.flags.receipt} names `
            + '(without --receipt, a run packs it anew, under a new id)'
          : 'each run packs it anew, under a new id';
        if (shut) {
          console.log(f.dim(`\nNothing was saved or sent: ${link ? '--zip and --send refuse this bundle - the first Problem line above says why.'
            : `--zip refuses this bundle - the first Problem line above says why - and --send is ${uploadProblem
              ? 'off until the upload link is set right' : 'not available in this copy (no upload link is set)'}.`}`));
        } else if (link) {
          const send = refused ? '--send refuses it - the first Problem line above says why'
            : sub.complete ? '--send sends it'
              : '--send refuses it while it is incomplete, and --send --incomplete uploads it, marked incomplete';
          console.log(f.dim(`\nNothing was saved or sent. --zip [<file>] saves this bundle; ${send}. ${id[0].toUpperCase()}${id.slice(1)}.`));
        } else {
          console.log(f.dim(`\nNothing was saved or sent. --zip [<file>] saves this bundle (${id}); `
            + (uploadProblem
              ? '--send is off until the upload link is set right (the first Problem line above says what is wrong with it) - the route '
                + `meanwhile is --zip, then the GitHub form: ${sub.formUrl}`
              : `--send is not available in this copy (no upload link is set) - the route is --zip, then the GitHub form: ${sub.formUrl}`)));
        }
      }
      return;
    }

    // --- sent
    if (!link) {
      die(zipPath
        ? `Send is off in this copy of the bench (no upload link is set) - ${zipPath} is saved: attach it to a new issue: ${sub.formUrl}`
        : `Send is off in this copy of the bench (no upload link is set) - save the .zip (--zip <file>) and attach it to a new issue: ${sub.formUrl}`);
    }
    // THE RECEIPT FIRST. A send whose answer is lost - a timeout, a dropped
    // connection - may still have put the fight in the project's folder, and
    // the receipt is the player's one way to ask for its deletion: it is on
    // disk before a byte leaves, and completed after. A receipt --receipt
    // named stands already, and is only ever completed.
    if (!standing) {
      try {
        mkdirSync(dirname(receiptPath), { recursive: true });
        writeReceipt(receiptPath, pendingReceipt(sub, { link }));
      } catch (e) {
        if (e instanceof SubmissionError) die(e.message);
        die(`The receipt could not be saved as ${receiptPath} (${e.message}) - nothing was sent: the deletion of a fight sent with no receipt `
          + 'could not be asked for.');
      }
    }
    console.log(`\nSending to the project's pCloud folder - the receipt ${receiptPath} is saved first.`);
    let receipt;
    try {
      // (sendSubmission asks sendRefusal and incompleteRefusal again, in the
      // same words.)
      receipt = await sendSubmission(sub, { link, benchVersion: VERSION, front: 'cli', incomplete: args.flags.incomplete === true });
    } catch (e) {
      if (!(e instanceof SubmissionError)) throw e;
      // Refused by pCloud (src/submit.mjs: `arrived: false`, and no
      // receipt): with nopartial=1 nothing of the zip was kept. A receipt
      // this run saved would ask for nothing, and left standing it would
      // refuse the next run's - it goes. One --receipt named is the first
      // send's, and stays. Asked first: such a refusal carries no receipt,
      // like the one below that never left.
      if (e.arrived === false) {
        const said = /nothing was (?:kept|sent)/.test(e.message) ? e.message : `${e.message} Nothing of this send was kept.`;
        if (standing) {
          die(`${said}\nThe receipt ${receiptPath} is kept: it still asks for the first send's deletion if that one arrived `
            + `(bench submit --delete ${receiptPath}).`);
        }
        let removed = false;
        try { unlinkSync(receiptPath); removed = true; } catch { /* said below */ }
        die(said + (removed ? '\nThe receipt saved before sending is removed: no fight arrived under its id.'
          : `\nThe receipt ${receiptPath} asks for nothing: no fight arrived under its id.`));
      }
      // Refused before the request left: there is nothing to ask for.
      if (!e.receipt) {
        if (!standing) {
          try { unlinkSync(receiptPath); } catch { /* it would ask for nothing: no fight carries its id */ }
        }
        die(e.message);
      }
      die(`${e.message}\n`
        + `The receipt is ${receiptPath}${standing ? '' : ' (saved before sending)'}: `
        + (again ? 'the same command, as typed, sends the same bundle again' : `the same command with --receipt ${receiptPath} sends the same bundle again`)
        + `, and bench submit --delete ${receiptPath} asks for the fight's deletion.`);
    }
    try {
      writeReceipt(receiptPath, receipt);
    } catch (e) {
      console.error(f.warn(`The receipt could not be written as ${receiptPath} (${e.message}). Here it is - save it as a file, it is how this fight's `
        + 'deletion is asked for:\n') + receiptText(receipt));
    }
    console.log(`Sent: submission ${receipt.id.slice(0, 8)} is in the project's pCloud folder as ${receipt.uploadedAs} `
      + `(${sub.zipBytes.toLocaleString('en-US')} bytes, SHA-256 ${sub.zipSha256}). Only the maintainer can read it; nothing was made public.`);
    console.log(`Receipt: ${receiptPath} - keep it. bench submit --delete ${receiptPath} asks for this fight's deletion; anyone holding the file can do that, `
      + 'and nothing else with it.');
  },

  // Hold the model against the record. Every other command reports what the
  // bench BELIEVES; this one reports where that belief disagrees with what the
  // game actually did, per skill, signed.
  async verify(args) {
    // --pair: two ledgers already written, held as one difference (verifyPair).
    if (args.repeated?.pair?.length) return verifyPair(args);
    // `rank` is weapon mastery, and it is not decoration: a script that opens
    // `if (rank >= 3)` is invisible below it. On the accepted build
    // Daggers_DuplicatePoison_Skill1's whole bonus-damage hook sat behind that
    // gate, and evaluating at the default rank of 1 silently priced a quarter
    // of the build's damage at zero. (Build 25782799 emptied that row's script;
    // 109 others in the sheet still test `rank >= 3`.) Every other command
    // takes this from commonSetup; so does this one.
    const { engine, rank, mix, targetLevel, policy: authoredPolicy, fight: fightSetup, saved } = commonSetup(args);
    const game = requireGame(args._);
    // An imported sheet as the build, a combat log as the capture (verifySources).
    const { imported, combatLog } = verifySources(args, game, engine);
    // ...and WHERE THAT RANK CAME FROM: a typed --rank, the imported sheet's
    // weapon-skill ranks, a --build file's, or the bench's default (fully
    // mastered). A snapshot, a modkit dump and a combat log record none, and
    // a weapon skill the character holds no rank for - rank 1, unless a
    // reputation grants more; ranks are kept per skill, so a bought copy of
    // a weapon keeps the ranks its skills already hold - is priced high by
    // whatever its rank gates (6 to 39% of the model's dps on the 2026-10-13
    // characters at --rank 1). Said on the ledger, and named in its gaps.
    const rankFrom = args.flags.rank != null && args.flags.rank !== true ? 'flag'
      : imported && imported.envelope?.rank != null ? 'sheet'
        : !imported && saved?.envelope?.rank != null ? 'build' : 'default';
    const rankFacts = { value: rank, max: engine.ctx.consts.weaponSkillMaxRank, from: rankFrom };
    // THE BAR the ledger is held to (verify.mjs ACCURACY_BAR, provisional):
    // --bar <percent> sets the per-hit band for this run.
    const barFlag = args.flags.bar;
    if (barFlag === true || (barFlag != null && !(Number(barFlag) > 0 && Number(barFlag) < 100))) {
      die('--bar needs the per-hit band as a percent above 0 and under 100, e.g. --bar 1 for ±1%');
    }
    const barBand = barFlag != null ? Number(barFlag) / 100 : ACCURACY_BAR.perHit;
    const character = args.flags.character ?? args.flags.char ?? combatLog?.handle;
    if (typeof character !== 'string') {
      die('verify needs --character <Name> - the character the capture recorded.\n'
        + `Known in this install: ${listCharacters(game).join(', ') || '(none)'}`);
    }

    // Which log. The probe APPENDS to one file across builds, and opens every
    // boot with a session row naming the hlboot.dat it ran on; the readers
    // split a log by those rows (captureEra), so a window is judged by the
    // build it was recorded on whatever file it sits in. A person may move an
    // old log aside before a new build's first boot (nothing has to) - then
    // the default path may not exist yet, and the log beside it is another
    // build's. Reading that one is a decision (--capture <file>), never a
    // fallback: the ledger below would wear the patch as a model error.
    const captureFile = resolveCapture(game, typeof args.flags.capture === 'string' ? args.flags.capture : null);
    const capturePath = captureFile.path;
    const otherLogs = () => describeOtherCaptures(captureFile)
      + (captureFile.others.length ? ' verify says which build its window was recorded on.' : '');
    if (!captureFile.exists) {
      die(describeMissingCapture(captureFile)
        + (captureFile.others.length ? ' verify says which build its window was recorded on.' : ''));
    }

    const wantLevel = args.flags.level != null && args.flags.level !== true ? Number(args.flags.level) : null;
    const wantClass = typeof args.flags.class === 'string' ? args.flags.class : null;

    // A build snapshot written INTO the capture beats the modkit's login-time
    // dump on every axis that matters: it is contemporaneous with the damage,
    // and it carries the talents the dump has no field for. Use one when the
    // probe has written one, unless --dump says otherwise.
    const snaps = args.flags.dump ? { snapshots: [] } : await snapshots(capturePath, { source: character });
    // Choosing between snapshots takes two rules, and they are in this order for
    // a reason.
    //
    // FIRST, how much of a build it actually describes - counted as gear that
    // resolves to something wearable in a combat slot. An early probe build read
    // the backpack instead of the equipment, so a capture can hold snapshots
    // whose "build" is one net and a pile of soulstones. Those are not builds,
    // and no amount of damage recorded under them makes them one.
    //
    // ONLY THEN, how much damage was recorded under it - because the last
    // snapshot of a session is written as the player logs out and has nothing
    // after it at all.
    const combatSlots = new Set(engine.cat.combatSlots().map((s) => s.id));
    const describes = (s) => (s.gear ?? []).reduce((n, g) => {
      const item = engine.cat.itemById.get(g.kind);
      return n + ((item?.slots ?? []).some((x) => combatSlots.has(x)) ? 1 : 0);
    }, 0);

    const usable = snaps.snapshots
      .map((s) => ({ s, slots: describes(s) }))
      .filter((c) => c.slots >= 5);
    // Then by how COMPLETE the description is - sockets and affixes each count,
    // because each was added by a later probe build and a capture spans several.
    // A snapshot missing either cannot be scored properly: without sockets the
    // model loses the augments and the item levels they carry, and without
    // affixes the sheet cannot be checked at all.
    //
    // Only then by how much damage was recorded under it, since the last
    // snapshot of a session is written as the player logs out.
    // Each richness point is a probe generation: sockets and affixes arrived
    // with v3, the weapon-skill selection with v4 - and a snapshot that
    // carries the selection beats one that merely saw more damage, because
    // the selection is the build fact the older snapshot CANNOT have.
    const richness = (x) => ((x.sockets ?? []).length ? 1 : 0) + ((x.affixes ?? []).length ? 1 : 0)
      + (x.weaponSkills && Object.keys(x.weaponSkills).length ? 1 : 0)
      + (x.runes ? 1 : 0);
    // When the run verifies against ONE target, the evidence that matters is
    // events ON that target: a dummy calibration followed by a rift leaves
    // the newest snapshot rich in everything except dummy hits, and a
    // target-blind pick chose it - the whole ledger came back PHANTOM.
    //
    // `--target` is the capture FILTER: hits on that unit. A capture names
    // its targets by unit id, so a shortcut is read through to the unit
    // behind it (`dummy` is Dummy) and a mode suffix is the model's business
    // only (`Ratsar@heroic` filters on Ratsar). What the model is priced
    // against is a second question - see modelTarget below - and `--price-as`
    // answers it separately when the two must differ.
    //
    // ...and a unit id is not ONE target either. `--target Dummy#2180` names an
    // INSTANCE as the capture writes it: the rows are that instance's alone
    // and the model stands on the unit. Without one, a read on a unit is held
    // to the instance the character was fighting at each moment (see where
    // the capture is read, below).
    const rawTarget = typeof args.flags.target === 'string' ? args.flags.target : null;
    const instanceOf = rawTarget ? /^([^#@]+)#(-?\d+)(@[a-z]+)?$/.exec(rawTarget) : null;
    // (Left unnamed, the window's own rows name it once the window is fixed:
    // inferTarget, below.)
    let wantTarget = instanceOf ? instanceOf[1] + (instanceOf[3] ?? '') : rawTarget;
    const wantPriceAs = typeof args.flags['price-as'] === 'string' ? args.flags['price-as'] : null;
    let wantArchetype = null;
    if (wantTarget) {
      let asFoe = null;
      try { asFoe = engine.combat.foe(wantTarget, engine.ctx.consts.maxLevel); } catch (e) {
        // Not something the model can stand on. As a pure filter that is
        // fine - any archetype in the log can be read - provided the model
        // is told what to stand on instead.
        if (!wantPriceAs) die(e.message);
      }
      if (asFoe && !asFoe.unit) {
        die(`--target ${wantTarget} is not a unit, so no capture row is a hit on it.\n`
          + `Filter the capture with --target <unit id> and price the model with --price-as ${wantTarget}.`);
      }
      // A shortcut that carries a MODE is not one either. `heroic` stands on
      // whichever heroic boss the sheet lists first and speaks for all of
      // them: as a filter it would read the hits on that one boss - at any
      // difficulty, the capture cannot tell - drop the other bosses', and
      // price what it kept on heroic rows.
      const shortcut = engine.combat.namedTargets[wantTarget.replace(/@[a-z]+$/, '')];
      if (asFoe && shortcut?.mode) {
        const stoodOn = engine.combat.heroicBosses.includes(asFoe.unit) ? engine.combat.heroicBosses : [asFoe.unit];
        die(`--target ${wantTarget} is not one unit: it is what ${stoodOn.length} units resolve to in ${shortcut.mode} mode `
          + `(${stoodOn.join(', ')}), so it cannot say which capture rows to read.\n`
          + `Filter the capture with --target <unit id> and price the model with --price-as ${wantTarget}, `
          + `or say both at once with --target <unit id>@${shortcut.mode}.`);
      }
      wantArchetype = asFoe?.unit ?? wantTarget.replace(/@[a-z]+$/, '');
    }
    // The instance as the capture spells it: the unit's own id and the number.
    const wantInstance = instanceOf ? `${wantArchetype}#${instanceOf[2]}` : null;
    if (wantPriceAs) {
      try { engine.combat.foe(wantPriceAs, engine.ctx.consts.maxLevel); } catch (e) { die(`--price-as: ${e.message}`); }
    }
    const evidence = (x) => (wantArchetype ? (x.targets?.[wantArchetype] ?? 0) : x.events);
    // WHICH PIECE OF THE CAPTURE, when the caller says: --since / --until are
    // one range, each --window <from>..<to> another, all in the capture's own
    // epoch milliseconds (verify.mjs parseWindows). A given window is priced
    // with the snapshot STANDING when it opens - not with whichever snapshot
    // saw the most damage - and --snapshot names the build outright
    // (verify.mjs chooseSnapshot). Left alone, the choice below stands as it
    // always has: the richest snapshot with evidence on the target, and its
    // own span as the window.
    const asked = parseWindows({
      since: args.flags.since ?? null, until: args.flags.until ?? null, windows: args.repeated?.window ?? [],
    });
    if (asked.error) die(asked.error);
    // A combat log is one fight: its own span is the window (logSpanWindow).
    const logSpan = logSpanWindow(combatLog, capturePath, asked, args);
    if (logSpan) asked.windows = [logSpan];
    const isEquipment = (kind) => (engine.cat.itemById.get(kind)?.slots ?? []).some((x) => combatSlots.has(x));
    const differ = (a, b) => buildDiff(a, b, { relevant: isEquipment });
    const stamp = (ms) => (ms == null ? 'open' : `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)}Z (${ms})`);
    // --snapshots: the character's snapshots, one line each, and what each
    // changed. A capture recorded for a purpose is walked one build at a time
    // (the 2026-10-13 Rogue: eighteen snapshots, one talent point apart), and
    // this is the list a window and a --snapshot number are read off.
    if (args.flags.snapshots) {
      const all = snaps.snapshots;
      // (An imported build plays no part in the list; what was read of it is
      // said first all the same, as on every command.)
      imported?.printReport();
      // As data with --json: printed instead of the list when bare, written
      // to the file named (and the list printed) otherwise.
      // A snapshot that carries rows this bench does not read, or a key or
      // column of a row it does (capture.mjs snapshots), says so - `unread`,
      // set only then: each named as its kind and field ('snap_gear source',
      // 'snap_wskill rank').
      const unreadOf = (x) => [...Object.entries(x.unread ?? {}),
        ...Object.entries(unreadFields(x)).flatMap(([kind, fields]) => Object.entries(fields).map(([k, n]) => [`${kind} ${k}`, n]))];
      const listJson = args.flags.json == null ? null : all.map((x, i) => ({
        index: x.index, ts: x.ts, until: x.until, events: x.events, onTarget: evidence(x),
        usable: describes(x) >= 5, talents: x.talents, changed: i ? differ(all[i - 1], x) : null,
        // (Only where the probe wrote them: v15's sets, v16's bag.)
        ...(x.infusions ? { infusions: x.infusions } : {}),
        ...(x.bag ? { bag: { ts: x.bag.ts, count: x.bag.count, gear: x.bag.gear } } : {}),
        ...(unreadOf(x).length ? {
          unread: {
            kinds: { ...(x.unread ?? {}) }, gearKeys: { ...(x.unreadGearKeys ?? {}) },
            ...(Object.keys(unreadFields(x)).length ? { fields: unreadFields(x) } : {}),
          },
        } : {}),
      }));
      if (args.flags.json === true) { console.log(JSON.stringify(listJson, null, 2)); return; }
      if (listJson) writeFileSync(args.flags.json, JSON.stringify(listJson, null, 2));
      console.log(f.bold(`${character} - ${all.length} snapshot(s) in ${capturePath}`));
      if (!all.length) console.log(f.dim('  none: the probe wrote no build for this character in this log.'));
      for (const [i, x] of all.entries()) {
        const changed = i ? differ(all[i - 1], x) : null;
        console.log(`  #${String(x.index).padEnd(3)} ${stamp(x.ts)}  until ${x.until == null ? 'the end of the log' : stamp(x.until)}`);
        console.log(f.dim(`       ${x.events.toLocaleString()} damage rows under it`
          + (wantArchetype ? `, ${evidence(x).toLocaleString()} on ${wantArchetype}` : '')
          + `; ${describes(x)} worn pieces, ${x.talents.length} talent rows`
          + (describes(x) >= 5 ? '' : ' - too little gear to price a build')));
        // What probe v15 and v16 add (capture.mjs snapshots): the infusion
        // sets the game counted, each by the name its passive's row gives,
        // and the gear carried in the bag - read, and priced nowhere.
        const sets = x.infusions
          ? (x.infusions.length
            ? `infusion sets the game counted: ${x.infusions.map((g) => `${engine.cat.infusions.get(g.id)?.name ?? g.id} (${g.id}) ${g.pieces} piece${g.pieces === 1 ? '' : 's'}`
              + `${g.rank != null ? `, rank ${g.rank}` : ''}`).join('; ')}`
            : 'nothing worn is infused')
          : null;
        const bag = x.bag ? `${x.bag.count} gear piece${x.bag.count === 1 ? '' : 's'} in the bag, priced nowhere` : null;
        if (sets || bag) console.log(f.dim(`       ${[sets, bag].filter(Boolean).join('; ')}`));
        if (unreadOf(x).length) {
          console.log(f.warn(`       carries what this bench does not read: ${unreadOf(x).map(([k, n]) => `${k} (${n})`).join(', ')}`));
        }
        if (changed) {
          console.log(f.dim(changed.length
            ? `       against #${all[i - 1].index}: ${changed.join('; ')}`
            : `       the same build as #${all[i - 1].index} (a snapshot is also written at every login)`));
        }
      }
      console.log(f.dim('\nPrice a window with one of them: --snapshot <n>, with --since / --until or --window <from>..<to> '
        + 'for the rows.\nLeft out, a given window is priced with the snapshot standing when it opens.'));
      if (listJson) console.log(f.dim(`wrote ${args.flags.json}`));
      return;
    }
    const usableSet = new Set(usable.map((c) => c.s));
    const chosen = chooseSnapshot({
      snaps: snaps.snapshots.map((x) => Object.assign(x, { usable: usableSet.has(x) })),
      windows: asked.windows,
      want: args.flags.snapshot != null && args.flags.snapshot !== true ? String(args.flags.snapshot)
        : args.flags.snapshot === true ? '' : null,
      differ,
    });
    if (chosen.error) die(chosen.error);
    // A snapshot with NOTHING recorded on the verified target cannot win on
    // richness: a login-and-out snapshot carries the newest probe fields and
    // zero combat, and it once out-ranked a two-thousand-event window on the
    // strength of its empty rune list.
    const withEvidence = usable.filter((c) => evidence(c.s) > 0);
    const pickFrom = withEvidence.length ? withEvidence : usable;
    const snap = chosen.snap ?? (pickFrom.length
      ? pickFrom.reduce((best, c) => {
        if (c.slots !== best.slots) return c.slots > best.slots ? c : best;
        const cr = richness(c.s);
        const br = richness(best.s);
        if (cr !== br) return cr > br ? c : best;
        return evidence(c.s) > evidence(best.s) ? c : best;
      }).s
      : null);
    // --- where the build comes from: an imported sheet, that snapshot, or the dump --
    // One value from here on. `buildSnap` is the snapshot the build is read
    // off: null for an import, whose sheet IS the build, and for the dump. An
    // import takes no window from a snapshot either - unless --snapshot names
    // one, whose span is then the window, as a given one.
    const buildSnap = imported ? null : snap;
    // A v21 SNAPSHOT RECORDS THE RANKS (snap_wrank: every weapon-skill rank
    // the hero holds, capture.mjs `weaponRanks`). Where nothing typed or
    // saved asks for another rank, they are the ranks priced: every weapon
    // skill the build holds at the rank recorded for it, 1 where none is (set
    // once the build is settled, below). A typed --weapon-rank still pins
    // the skills it names on top.
    const snapRanks = buildSnap?.weaponRanks && rankFacts.from === 'default' ? buildSnap.weaponRanks : null;
    if (snapRanks) rankFacts.from = 'snapshot';
    if (imported && args.flags.snapshot != null && snap && !asked.windows) asked.windows = [{ from: snap.ts, to: snap.until ?? null, snapshot: snap.index }];
    // --- end of where the build comes from ---------------------------------------
    // A WINDOW --replay CANNOT PLAY is refused as soon as the windows are
    // settled - here: one left unasked is a single window, opened below by a
    // snapshot or a session - and before the ledger reads the window (its
    // sessions, frame, hits and presses) and before the import's report is
    // printed: that report is printed with the class bar it settles, and a
    // refusal after it left the report pointing at a class skills line, or a
    // JSON entry, that never followed. (The capture's rows are read above,
    // for its snapshots or a log's span, and a note may already be on
    // stderr.) The replay itself is below. It plays ONE recorded press
    // sequence as one fight...
    if (args.flags.replay && asked.windows?.length > 1) {
      die('--replay plays ONE recorded press sequence as one fight; give it one window (--since / --until), not several.');
    }
    // ...and a fight has a first second. A press is replayed at its offset
    // from where the window opens, so a window with no opening (--until
    // alone, --window ..<to>) has no clock to put the presses on: the
    // offsets came out as epoch seconds, the fight as fifty-seven years, and
    // the command never returned. Taking the origin from the rows instead
    // would replay the log's first sitting against a ledger of every row up
    // to --until, which is two different windows; so it is asked for.
    if (args.flags.replay && asked.windows && asked.windows[0].from == null) {
      die('--replay needs where the fight starts: give --since or --window <from>..');
    }
    // Falling back is fine; falling back QUIETLY is not. A capture that holds
    // snapshots for this character which none of them can be used is a probe
    // problem, and the run must not read as though no snapshot was ever taken.
    const snapNote = (!buildSnap && !imported && snaps.snapshots.length)
      ? `${snaps.snapshots.length} snapshot(s) for ${character} are in the capture but carry no gear `
        + '- an older probe build. Falling back to the login dump; re-capture to use them.'
      : null;

    let built;
    let runeNote = null;
    if (imported) {
      // The imported sheet, as the object the rest of this command reads
      // off a dump or a snapshot. A typed --level re-levels it, as it does
      // a --build file (loadBuild).
      built = builtFromSheet(imported.imported, loadBuild(args, engine, wantLevel, imported));
    } else if (snap) {
      // The class is named by what the snapshot itself holds: the trees its
      // talents are nodes of and the class skills its slotted runes belong
      // to (`classFromSnapshot`). Where they name none, it comes from the
      // dump's rune list when there is one - same character, and the class
      // does not change.
      let unit = wantClass;
      const snapClass = unit ? null : classFromSnapshot(engine.cat, engine.talents, snap);
      unit ??= snapClass?.unit ?? null;
      if (!unit && !(snapClass?.named.length > 1)) {
        try { unit = toLoadout(engine.cat, readDump(game, character)).unit; } catch { unit = null; }
      }
      if (!unit) {
        die(snapClass?.named.length > 1
          ? `${character}'s capture snapshot holds talents or runes of more than one class (${snapClass.named.join(', ')}) - pass --class.`
          : `${character} has a capture snapshot whose talents and runes name no class, and no rune list to name it - pass --class.`);
      }
      built = fromSnapshot(engine.cat, snap, { level: wantLevel, unit, rank: rankFacts });
      // Runes: a v5 snapshot carries the SLOTTED set (per-skill masteries,
      // what hasMastery answers) and stands alone. Only when the capture
      // predates v5 do runes ride in from the modkit's jobs dump - which
      // lists every rune KNOWN, slotted or not, and is still better than
      // pricing every rune-gated step as not taken: RadiantVerdict's whole
      // 8-second zone is behind its M1 rune, and the row read +158% per hit
      // against a live mean that is mostly zone ticks.
      let runeSource = built.runesKnown ? 'snapshot' : null;
      // Runes belong to the character more than to the moment: when the
      // WINDOW's snapshot predates the rune probe, the nearest snapshot that
      // does carry the authoritative set (a later login is enough to write
      // one) beats the jobs dump's known-runes list outright - it is the
      // same character and the slotted truth, just read on a different day.
      if (!built.runesKnown) {
        const runed = snaps.snapshots
          .filter((x) => x.runes)
          .sort((a, b) => Math.abs(a.ts - snap.ts) - Math.abs(b.ts - snap.ts))[0];
        if (runed) {
          const known = new Set();
          for (const row of engine.cdb.lines('skill')) {
            for (const m of row.mastery ?? []) if (m?.id) known.add(m.id);
          }
          built.loadout.runes = {};
          for (const r of runed.runes) if (known.has(r.id)) built.loadout.runes[r.id] = r.id;
          built.runesKnown = true;
          runeSource = 'nearest-snapshot';
        }
      }
      if (!built.runesKnown && !Object.keys(built.loadout.runes ?? {}).length) {
        try {
          built.loadout.runes = toLoadout(engine.cat, readDump(game, character)).loadout.runes ?? {};
          if (Object.keys(built.loadout.runes).length) runeSource = 'dump';
        } catch { /* no dump - the snapshot stands alone */ }
      }
      // Capture-proven overrides. Two reasons to need one: a pre-v5 capture
      // has no slotted truth at all, and a v5 cache read can be stale-EMPTY
      // (the per-instance masteries cache is skipped on client replicas -
      // Emsai's Surging Force decomposed only WITH its M3 in the same window
      // the snapshot claimed zero runes). `--rune A,B` slots them on top of
      // whatever the sources above produced.
      const runeOverrides = (args.repeated?.rune ?? [])
        .flatMap((v) => String(v).split(',')).map((x) => x.trim()).filter(Boolean);
      if (runeOverrides.length) {
        const known = new Set();
        for (const row of engine.cdb.lines('skill')) {
          for (const m of row.mastery ?? []) if (m?.id) known.add(m.id);
        }
        built.loadout.runes ??= {};
        for (const id of runeOverrides) {
          if (!known.has(id)) die(`--rune ${id}: no skill in the data carries a mastery by that id`);
          built.loadout.runes[id] = id;
        }
        runeSource = (runeSource ? runeSource + '+' : '') + 'override';
      }
      if (runeSource === 'dump') {
        runeNote = 'runes: from the jobs dump, which lists what is KNOWN, not what is slotted - '
          + 'rune-gated rows may be phantom (FaithfulWinds was). Re-capture with probe v5+ for the slotted truth.';
      }
    } else {
      // A combat log carries no build. A player without the modkit has no
      // dump either, and the dump's own sentence never named the way out.
      let dump;
      try { dump = readDump(game, character); } catch (e) {
        if (!combatLog) throw e;
        die(`${e.message}\nA combat log carries no build: give the one it was fought in with --import <character sheet> `
          + '(bench import <file> says what a sheet holds).');
      }
      built = toLoadout(engine.cat, dump, { level: wantLevel, unit: wantClass, rank: rankFacts });
    }
    // The character a combat log names, against the build (logCharacterNote), and what its reader said of it.
    const logLevelNote = logCharacterNote(engine, combatLog, built, {
      capturePath, wantClass, importPath: imported?.path ?? null, imported: imported?.imported ?? null,
    });
    const logSaid = logFindings(combatLog);

    // THE MECHANIC SLOTS (conduits, prayers), when nothing carried them. A
    // snapshot writes what they hold where the probe can read it; where it
    // cannot (probe v10 on build 25782799: `snap_err conduit`), the model
    // would fill a pool that allows repeats with its options in turn, and
    // price conduits the character does not slot. So such a pool is filled
    // from what the character's own rows show under the snapshot
    // (verify.mjs fillFromEvidence), `--skills <pool>=<a,b,...>` names it
    // outright - the spelling the build commands use - and the ledger says
    // which of the three it is standing on.
    const poolFacts = [];
    {
      let pools = [];
      try { pools = engine.plan.pools(built.loadout); } catch { pools = []; }
      const nameOf = (id) => ruleName(engine.cdb, id);
      const count = (ids) => [...new Set(ids)].map((id) => {
        const n = ids.filter((x) => x === id).length;
        return `${nameOf(id)}${n > 1 ? ` x${n}` : ''}`;
      }).join(', ');
      built.loadout.skills ??= {};
      for (const spec of args.repeated?.skills ?? []) {
        if (spec === true) die('--skills needs a value, e.g. --skills conduits=Mage_Conduit_Power,Mage_Conduit_Power');
        const eq = String(spec).indexOf('=');
        if (eq < 0) die(`--skills "${spec}" needs the form pool=skill,skill`);
        const alias = new Map(pools.flatMap((p) => [
          [p.key.toLowerCase(), p], [f.short(p.key).toLowerCase(), p],
          [p.label.replace(/\s+/g, '').toLowerCase(), p], [(p.mechanic ?? '').toLowerCase(), p],
        ].filter(([k]) => k)));
        const pool = alias.get(spec.slice(0, eq).trim().toLowerCase());
        if (!pool) {
          die(`--skills: ${character} has no skill pool "${spec.slice(0, eq)}" `
            + `(one of ${pools.map((p) => p.label.replace(/\s+/g, '')).join(', ') || 'none'})`);
        }
        const picks = spec.slice(eq + 1).split(',').map((x) => x.trim()).filter(Boolean);
        for (const id of picks) {
          if (!pool.options.includes(id)) die(`--skills: ${id} is not one of the ${pool.label} (${pool.options.join(', ')})`);
        }
        if (picks.length > pool.slots) {
          die(`${pool.label}: only ${pool.slots} slot${pool.slots === 1 ? '' : 's'} at level ${built.level}, but ${picks.length} were named`);
        }
        if (!pool.repeats && new Set(picks).size !== picks.length) die(`${pool.label}: an option fills one slot only`);
        built.loadout.skills[pool.key] = picks;
        poolFacts.push({
          key: pool.key, label: pool.label, how: 'named', fill: picks,
          note: `${pool.label}: ${count(picks)} - named with --skills`,
        });
      }
      if (buildSnap) {
        const runes = new Set(Object.values(built.loadout.runes ?? {}).flat().filter(Boolean));
        for (const p of pools) {
          if (p.kind !== 'mechanic' || !p.repeats || built.loadout.skills[p.key]?.length) continue;
          const options = p.options.map((id) => {
            let statuses = [];
            try { statuses = engine.plan.statusesOf(id, { rank, runes }).self.map((b) => b.status); } catch { statuses = []; }
            return { id, statuses };
          });
          const evidence = await mechanicEvidence(capturePath, {
            source: character, since: snap.ts, until: snap.until ?? null,
            skills: p.options, statuses: options.flatMap((o) => o.statuses),
          });
          const got = fillFromEvidence({ slots: p.slots, options, evidence });
          const defaulted = engine.plan.defaultSelection(built.loadout)[p.key] ?? [];
          const saw = got.seen.map((s) => `${nameOf(s.id)}: `
            + [s.hits ? `${s.hits.toLocaleString()} hits` : null,
              s.applied ? `its status applied ${s.applied.toLocaleString()} times`
                + (s.perEvent ? `, ${s.perEvent} stack${s.perEvent > 1 ? 's' : ''} at a time` : '') : null]
              .filter(Boolean).join(', ')).join('; ');
          const unseen = p.options.filter((id) => !got.seen.some((s) => s.id === id)).map(nameOf);
          if (got.fill) {
            built.loadout.skills[p.key] = got.fill;
            poolFacts.push({
              key: p.key, label: p.label, how: 'rows', fill: got.fill, exact: got.exact, seen: got.seen,
              note: `${p.label}: the snapshot does not say what the ${p.slots} slots hold; filled from ${character}'s own rows under it - `
                + `${count(got.fill)} (${saw}${unseen.length ? `; no row of ${unseen.join(', ')}` : ''})`
                + (got.exact ? '' : '. How many slots each holds is not in the rows: they take turns')
                + `. --skills ${p.label}=<a,b,...> names them outright.`,
            });
          } else {
            poolFacts.push({
              key: p.key, label: p.label, how: 'default', fill: defaulted, seen: got.seen,
              note: `${p.label}: the snapshot does not say what the ${p.slots} slots hold, and ${character}'s rows under it do not settle it `
                + `(${saw || 'no hit and no status of any option'}). The model fills them in turn - ${count(defaulted)} - `
                + `and a line of one the character did not slot is not this ledger's evidence. --skills ${p.label}=<a,b,...> names them.`,
            });
          }
        }
      }
    }

    // A capture is many hours across many builds; the dump is one instant. The
    // default window is the character's last few play sessions, because that is
    // the stretch most likely to have been played in the gear they are wearing
    // now. Comparing against the whole file reads their entire back catalogue
    // of weapons as missing coverage - the first run of this command did.
    const wantSessions = args.flags.sessions != null && args.flags.sessions !== true
      ? Number(args.flags.sessions) : 3;
    // A GIVEN window stands as given: its rows are whatever falls in the
    // ranges, and `since` / `until` below are its outer ends (what the build
    // check and a replay read).
    let windows = asked.windows;
    let since = windows ? windows[0].from : null;
    let until = windows ? windows.reduce((m, w) => (w.to == null || m == null ? null : Math.max(m, w.to)), -Infinity) : null;
    if (until === -Infinity) until = null;
    let window = windows ? { given: true, ranges: windows, ...(logSpan ? { fromLog: true } : {}) } : null;
    // A snapshot IS the window: the build it describes stands from the moment it
    // was written until the next one. That is a far better boundary than "the
    // last few sessions", which was only ever a guess at when the gear last
    // changed.
    if (!windows && buildSnap) {
      since = snap.ts;
      until = snap.until;
      window = {
        fromSnapshot: true,
        events: snap.events,
        seconds: until ? (until - snap.ts) / 1000 : null,
      };
    }
    if (!windows && since === null) {
      const s = await sessions(capturePath, { source: character, gapMs: 120_000 });
      const real = s.sessions.filter((x) => x.seconds >= 30);
      if (!real.length) {
        die(`${character} has no recorded damage in ${capturePath}.\n`
          + 'Either the probe never saw this character, or the name is wrong'
          + (captureFile.defaulted ? ', or this log was started after the last patch\nand the play is in an older one.\n' : '.\n')
          + otherLogs());
      }
      const take = real.slice(-Math.max(1, wantSessions));
      since = take[0].startTs;
      window = { count: take.length, of: real.length, seconds: take.reduce((a, x) => a + x.seconds, 0) };
    }

    // One list of ranges from here on, whichever way the window was arrived at.
    windows ??= [{ from: since, to: until }];
    const inWindow = (ts) => windows.some((w) => ts >= (w.from ?? -Infinity) && ts <= (w.to ?? Infinity));
    // THE FRAME the window was played at. A cast holds the hero 1.5 frames past
    // its span (damage.mjs `frameCost`), and the frame is the machine's and the
    // sitting's: the 2026-10-13 Rogue ran a Free state of 16.6ms in the first
    // sitting and 9.8 in the second, and the default 60 frames a second would
    // price the second's chain 2.5% slow. So the window is priced at the frame
    // its own rows show - the mean Free state before the hero's next action,
    // over at least 20 of them - unless --fps names one; the whole run starts
    // over at that rate, the engine's every occupancy carrying it. A window
    // too short to read its own takes the frame of the sitting it was played
    // in (capture.mjs freeFrame `sitting`), and only a sitting with none
    // either falls back - to the rate the build file was saved at (--build,
    // or --import of a bench envelope: commonSetup), else the engine's
    // default. A COMBAT LOG holds no Free state at all (combatlog.mjs
    // captureRows writes a skill's start as the Skill state, and no format it
    // reads records the state before it), so its frame is never read: the
    // line says so, and that --fps names it, rather than that the window was
    // too short - unless --fps was typed, whatever the rate: a saved build's
    // is the rate its search ran at, which is the default unless one was
    // typed then (the envelope records `assume.fps` either way), so it is not
    // known to be the player's.
    const frameSeen = args.frameSeen ?? await freeFrame(capturePath, { source: character, windows });
    const frameRead = frameSeen.n >= 20 ? frameSeen : frameSeen.sitting?.n >= 20 ? frameSeen.sitting : null;
    if (args.flags.fps == null && frameRead) {
      return commands.verify({ ...args, flags: { ...args.flags, fps: String(1000 / frameRead.meanMs) }, frameSeen });
    }
    // Where the rate priced came from, in that order: the window's rows (or
    // its sitting's), a typed --fps, the saved build's, the default.
    const savedFps = Number.isFinite(saved?.envelope?.fps) && saved.envelope.fps >= 0;
    const frameFrom = args.frameSeen ? (frameSeen.n >= 20 ? 'capture' : 'sitting')
      : args.flags.fps != null ? 'given' : savedFps ? 'saved' : 'default';
    const frameSaid = {
      capture: 'the capture\'s own', sitting: 'the sitting\'s', given: 'given', default: 'the default',
      saved: `the rate ${saved?.path} was saved at`,
    }[frameFrom];
    const pricedFrame = engine.combat.clock.fps > 0
      ? `${+engine.combat.clock.fps.toFixed(1)} a second priced (${frameSaid}), `
        + 'every cast holding the hero 1.5 frames past its span (a frame more where a step that starts with it holds it, half a frame where one that starts later does)'
      : `none priced (${{ given: '--fps 0', saved: `${saved?.path} was saved at --fps 0`, default: 'the default is 0' }[frameFrom] ?? frameSaid}: `
        + 'the authored clock alone)';
    const noFrameInLog = !!combatLog && frameSeen.n === 0 && !(frameSeen.sitting?.n > 0);
    const frameNote = `frame: ${pricedFrame}; ` + (frameSeen.n >= 20
      ? `the window's rows show a Free state of ${frameSeen.meanMs.toFixed(1)}ms before ${frameSeen.n.toLocaleString()} actions `
        + `(${+(1000 / frameSeen.meanMs).toFixed(1)} a second)`
      : noFrameInLog
        ? 'a combat log holds no Free state before an action (it records when a skill starts, not the state before it), '
          + 'so the frame it was played at cannot be read from it'
          + (frameFrom !== 'given' ? ' - --fps <the rate you play at> prices yours' : '')
        : `the window holds ${frameSeen.n} Free state${frameSeen.n === 1 ? '' : 's'} before an action, too few to read its own`
          + (frameSeen.sitting?.n >= 20
            ? `; the sitting it was played in shows ${frameSeen.sitting.meanMs.toFixed(1)}ms before ${frameSeen.sitting.n.toLocaleString()} `
              + `(${+(1000 / frameSeen.sitting.meanMs).toFixed(1)} a second)`
            : ''));
    // WHICH INSTANCE of the unit. The model fights one target; three yard
    // dummies are three, and what a rotation lands on the two it is not
    // fighting (Acidic Splatter spreads to the enemies around the one hit,
    // and the trinket's curse then rolls on those ticks) is damage the model
    // has no line for. Read together, the 2026-10-13 Rogue's 15-point
    // rotation was 57,304 on three dummies against a single-target model,
    // and from the sixth talent on the two totals agreed only because of the
    // neighbours. So a read on a unit is held to the instance being fought
    // at each moment (capture.mjs aggregate, `follow`: the target of the
    // latest press, or where the latest base attack landed), or to the one
    // `--target <unit>#<n>` names; what that leaves out is counted and
    // said. `--all-instances` reads the unit's every instance, as this
    // command always used to - and so does a model asked to fight several
    // targets (--targets), which has lines for them.
    //
    // THE TARGET, WHEN NONE WAS NAMED (verify.mjs inferTarget): the window's
    // own rows name it - one unit, or a combat log's encounter boss among
    // several - and the run goes on from here exactly as if --target had
    // named it, the instance rule included; rows on several units otherwise
    // are refused, with the list. A --price-as without a --target still reads
    // every row, priced on what it names.
    let targetInferred = null;
    // The rows that name no unit are counted only here, where the window's
    // rows are read for a unit: null where --target or --price-as named it,
    // which reads no row off the filter and so counts none of them.
    let noUnitRows = null;
    if (!wantTarget && !wantPriceAs) {
      const byUnit = await aggregate(capturePath, { source: character, groupBy: 'target', windows });
      // (A unit that is no unit - `?` from the log's reader, `???` from the
      // probe - is passed on: inferTarget counts its rows and says them.)
      const got = inferTarget({
        units: byUnit.groups.filter((g) => g.key).map((g) => ({ unit: g.key, rows: g.hits })),
        bossKind: combatLog?.stats?.encounter?.bossKind ?? null,
        accepts: (u) => { try { return !!engine.combat.foe(u, engine.ctx.consts.maxLevel)?.unit; } catch { return false; } },
      });
      noUnitRows = got.noUnit ?? 0;
      if (got.refuse) die(`${character}: ${got.refuse}.`);
      if (got.unit) {
        wantTarget = got.unit;
        wantArchetype = got.unit;
        targetInferred = { why: got.why, leftOut: got.leftOut, noUnit: got.noUnit ?? 0 };
      }
    }
    const followInstance = wantArchetype != null && !wantInstance && !args.flags['all-instances'] && fightSetup.targets === 1;
    const cap = await aggregate(capturePath, {
      source: character,
      target: wantArchetype,
      groupBy: 'skill',
      windows,
      instance: wantInstance,
      follow: followInstance ? {
        isBaseAttack: engine.plan.isBaseAttack,
        // The build's chain links, whose ends say when the hero swung.
        isSwing: (() => {
          try { const ids = new Set((engine.plan.resolve(built.loadout, rank).filler ?? []).map((x) => x.prof.id)); return (id) => ids.has(id); } catch { return null; }
        })(),
        // ...and the skills whose hit rows are a press's own (capture.mjs
        // `ownIds`): its own, and every follow-up the build plays off its
        // press (a `per-parent-cast` rule: the prayers Judgment releases).
        dealtUnder: (() => {
          try {
            const by = new Map();
            for (const tr of engine.plan.resolve(built.loadout, rank).triggered ?? []) {
              if (tr.rule?.kind !== 'per-parent-cast' || !tr.rule.parent) continue;
              const ids = by.get(tr.rule.parent) ?? by.set(tr.rule.parent, [tr.rule.parent]).get(tr.rule.parent);
              const id = String(tr.prof?.id ?? '').split('#')[0];
              if (id && !ids.includes(id)) ids.push(id);
            }
            return (id) => by.get(id) ?? [id];
          } catch { return null; }
        })(),
      } : null,
      // A summon of the build's that the log files under its owner with no
      // skill (the Spark Golem): the statuses its hits lay name them.
      marks: (() => {
        try { return engine.plan.sparkGolemOf(built.loadout, { wield: engine.plan.wieldOf(built.loadout) })?.marks ?? null; } catch { return null; }
      })(),
      // A number is never named after a skill that cannot deal its damage type.
      affinities: engine.combat.hitAffinities(),
      // ...and a pass of a throw of the build's that bounces in a ground of
      // its own is named after the throw (skills.mjs `groundBounceOf`).
      bounces: (() => {
        try {
          return (engine.plan.resolve(built.loadout, rank).active ?? []).filter((a) => a.groundBounce).map((a) => ({
            skill: a.prof.id, ground: a.groundBounce.ground, groundDelay: a.groundBounce.delay, groundLife: a.groundBounce.life,
            throwDelay: a.groundBounce.throwDelay, throwLife: a.groundBounce.throwLife,
          }));
        } catch { return null; }
      })(),
      // ...and a status of the build's caught off a throw, for its window's
      // throws, catches and volleys (verify.mjs catchVolleyShares).
      catchVolleys: (() => {
        try { return (engine.plan.resolve(built.loadout, rank).catchVolleys ?? []).filter((v) => v.prof).map((v) => ({ from: v.from, status: v.status, laid: v.laid })); } catch { return null; }
      })(),
    });
    // THE WINDOW'S OWN CATCHES AND VOLLEYS (verify.mjs catchVolleyShares):
    // the fight is priced at the shares its rows read, where it threw any;
    // --catches and --volley-lands still name one outright.
    const cvRead = (() => {
      try {
        const r = catchVolleyShares((engine.plan.resolve(built.loadout, rank).catchVolleys ?? []).filter((v) => v.prof), cap.catchVolleys,
          (id) => (cap.groups ?? []).find((g) => g.key === id)?.hits ?? 0);
        if (!r) return null;
        const asked = { catchShare: args.flags.catches != null, volleyLands: args.flags['volley-lands'] != null };
        return { ...r, priced: { ...(asked.catchShare ? {} : { catchShare: r.catchShare }), ...(asked.volleyLands || r.volleyLands == null ? {} : { volleyLands: r.volleyLands }) }, asked };
      } catch { return null; }
    })();
    const catchVolley = cvRead && Object.keys(cvRead.priced).length ? cvRead.priced : null;
    // A GIVEN WINDOW WITH NOTHING IN IT IS NOT A LEDGER. It used to print one:
    // `--since 1 --until 2` dated the window from the numbers that were typed
    // (1970, so "written before this boot was installed", so the Dummy priced
    // with no armour), fell back to the snapshot with the most damage under
    // it, and listed ten lines of a 395 dps model as NOT-PRESSED beside zero
    // capture rows, with exit code 0. A window the caller gave is a claim
    // about where the rows are; when there are none it is said, with where
    // they are - before the build is dated and before anything is priced.
    if (asked.windows && cap.matched === 0) {
      const said = windows.map((w) => `${stamp(w.from)} .. ${stamp(w.to)}`).join(', ');
      if (wantInstance && cap.leftOut.hits > 0) {
        die(`${character} dealt ${cap.leftOut.hits.toLocaleString()} damage row${cap.leftOut.hits === 1 ? '' : 's'} on ${wantArchetype} in the given window (${said}), `
          + `none of them on ${wantInstance}.\n`
          + `They are on ${cap.leftOut.instances.slice(0, 6).map((x) => `${x.target} (${x.hits.toLocaleString()})`).join(', ')}`
          + `${cap.leftOut.instances.length > 6 ? `, and ${cap.leftOut.instances.length - 6} more` : ''}.`);
      }
      const inWindow0 = wantArchetype ? await aggregate(capturePath, { source: character, groupBy: 'target', windows }) : cap;
      if (inWindow0.matched > 0) {
        die(`${character} dealt ${inWindow0.matched.toLocaleString()} damage row${inWindow0.matched === 1 ? '' : 's'} in the given window (${said}), `
          + `none of them on ${wantArchetype}.\n`
          + `They are on ${inWindow0.groups.slice(0, 6).map((g) => `${g.key} (${g.hits.toLocaleString()})`).join(', ')}`
          + `${inWindow0.groups.length > 6 ? `, and ${inWindow0.groups.length - 6} more` : ''}.`);
      }
      const whole = await aggregate(capturePath, { source: character, groupBy: 'target' });
      if (!whole.matched && combatLog) {
        die(`${character} has no damage row in ${capturePath}. The log writes its own character as "${combatLog.handle}", `
          + 'and --character names whose rows are read; bench import <file> prints what the log holds.');
      }
      if (!whole.matched) {
        die(`${character} has no recorded damage in ${capturePath}.\n`
          + 'Either the probe never saw this character, or the name is wrong'
          + (captureFile.defaulted ? ', or this log was started after the last patch\nand the play is in an older one.\n' : '.\n')
          + otherLogs());
      }
      die(`${character} has no damage row in the given window (${said}).\n`
        + `Its ${whole.matched.toLocaleString()} damage rows in ${capturePath} run from ${stamp(whole.firstTs)} to ${stamp(whole.lastTs)}.\n`
        + 'Times are epoch milliseconds, the log\'s own ts_ms; --snapshots lists the character\'s builds and when each was written.');
    }
    // WHICH BUILD the window was recorded on, off the capture's own session
    // rows and the installed bytecode - before anything is priced, because the
    // answer decides what a disagreement below can mean. A given window is
    // dated by its ROWS and never by the bounds that were typed (it holds
    // rows, or the run stopped above).
    const era = captureEra({
      sessionRows: cap.sessionRows,
      from: cap.firstTs ?? (asked.windows ? null : since),
      to: cap.lastTs ?? (asked.windows ? null : until ?? since),
      boot: bootFacts(game),
      // A combat log names its build by the hlboot.dat hash its header
      // carries, and so does a probe's session row from v15 on.
      bootSha: engine.meta.bootSha,
      // ...and where that row names another build than the loaded data's,
      // the sentence names the loaded data's Steam build too, as Steam's own
      // files or a custody record say it (installIdentity). Asked only then.
      bootBuild: cap.sessionRows.some((s) => s.bootSha256 && engine.meta.bootSha && s.bootSha256 !== engine.meta.bootSha.toLowerCase())
        ? (() => { const id = installIdentity(game, { meta: engine.meta }); return id?.build ? { steamBuild: id.build, branch: id.branch ?? null } : null; })()
        : null,
    });
    // PRICE AGAINST WHAT WAS HIT. `--target Dummy` filtered the capture to
    // dummy hits and then priced the model against the default reference foe
    // (0.25/0.25 mitigation) - so every skill read 15-25% low against a target
    // that mitigates nothing, across three classes, and the deficit wore the
    // costume of a formula error. The model's target is the one the capture
    // was filtered to - AS THAT UNIT WAS when the capture was recorded: the
    // Dummy authors 0.40 / 0.40 since the 2026-10 build and authored nothing
    // before it, so a pre-patch dummy window priced on today's row reads
    // every row 10% low for a reason that is the patch's and not the model's
    // (verify.mjs modelTarget). --price-as names the model's target outright.
    //
    // And AT THE LEVEL IT STOOD AT: a unit id alone is its row's level in
    // Normal, and the capture logs where each target actually stood (tlvl).
    // --target-level still wins over both.
    //
    // And the DIFFICULTY, which the logged level only half says: at MaxLevel
    // a unit stood in Veteran or in Heroic, and for a boss with heroic armour
    // rows those are two targets (verify.mjs modelTarget). What each would
    // make of the filtered unit is worked out here, where the engine is.
    const difficulty = (() => {
      if (!wantArchetype || !engine.cdb.byId('unit').has(wantArchetype)) return null;
      const maxLevel = Math.round(engine.ctx.consts.maxLevel);
      let veteran;
      let heroic;
      try {
        veteran = engine.combat.foe(`${wantArchetype}@veteran`, built.level);
        heroic = engine.combat.foe(`${wantArchetype}@heroic`, built.level);
      } catch { return { maxLevel }; }
      const [ra, rb] = engine.ctx.consts.resistFormula;
      const through = (pool) => 1 - pool / (pool + ra + rb * built.level);
      const short = (t) => `S ${(t.physReduction / (1 - t.physReduction)).toFixed(2)}/${(t.magicReduction / (1 - t.magicReduction)).toFixed(2)}, `
        + `${f.pct(1 - through(t.armor), 0)} to a level-${built.level} striker`;
      const span = engine.combat.normalLevelSpan(wantArchetype);
      return {
        maxLevel,
        normalTop: span ? span.hi : null,
        heroicDiffers: veteran.armor !== heroic.armor || veteran.magicArmor !== heroic.magicArmor,
        veteranLabel: short(veteran), heroicLabel: short(heroic),
        // What pricing a Heroic window as Veteran overreads by, per hit.
        overread: through(veteran.armor) / through(heroic.armor) - 1,
        // What the unit's own casts in the window say of it (a skill only
        // one side of Heroic is given).
        evidence: difficultyEvidence(engine.cdb, wantArchetype, cap.targetCasts ?? {}),
      };
    })();
    // The difficulty a combat log names prices the model, where it can (logPricing).
    const fromLog = logPricing(engine, combatLog, { rawTarget, wantTarget, wantArchetype, priceAs: wantPriceAs });
    const priced = modelTarget({
      filter: wantTarget, priceAs: fromLog.priceAs ?? wantPriceAs, unit: wantArchetype, era,
      logged: cap.targetLevels, heroLevel: built.level, difficulty,
    });
    // The log decided the difficulty, not a typed --price-as: said as that.
    if (fromLog.priceAs) priced.note = fromLog.note;
    const verifyTarget = priced.name
      ? engine.combat.foe(priced.name, built.level, targetLevel ?? priced.level)
      : undefined;
    // What the player actually pressed in this window - BEFORE the model runs,
    // because the model is held to it. Left to its own rotation the sim
    // presses every active it owns, and a utility the player never touched
    // can distort a row it feeds: Fortifying Cry doubles Armor for 10 of
    // every 35 seconds and the sim's auto-press read Heartsteel - the one
    // skill that scales off Armor - 31% high against a player who pressed
    // the buff once in the whole capture, out of combat. A skill applied BY
    // a pressed cast (the orb status rides its S1) stays allowed through the
    // via chain; with no press rows at all (an old capture), the model keeps
    // its own rotation.
    const pressAgg = await aggregate(capturePath, {
      source: character, event: 'press', groupBy: 'skill', windows,
    });
    const pressed = new Set(pressAgg.groups.map((g) => g.key));
    // THE CLASS BAR, which no snapshot row carries: the probe writes the
    // weapons' skills (snap_wskill, snap_arsenal) and the runes, and not the
    // class skills slotted. So the model's bar was its own default, and a
    // class skill the window PRESSED and the default left off was in no fight
    // and in no replay - Urge to Kill, pressed twenty times in the Rogue's
    // sixteen talent steps of 2026-10-13 (the default bar holds Shadowstep,
    // Smoke Bomb, Death Mark and Knives Tempest), and with it every point it
    // hands out and every Finisher its window allows. A skill that was
    // pressed was on the bar: the window's class presses are slotted first,
    // and what is left of the default fills the rest (`--skills
    // classskills=<a,b,...>` names the bar outright, and is then left alone).
    // The same wherever the build's source does not say what the bar holds,
    // whatever that source is: the modkit dump carries no bar either, and a
    // sheet may leave it unrecorded, list it as unreadable or record it
    // empty - charsheet.mjs then puts the default picks in, "open to the
    // search", and verify runs no search. What a sheet (or a saved build) DID
    // record of the bar stands (`recordedPicks`: a whole bar is left whole,
    // part of one is kept first), and the window's presses take the slots it
    // leaves open (verify.mjs fillFromPresses). Gated on the bar not being
    // known, never on where the build came from: gated on a snapshot, no
    // combat log - read with the dump or with a sheet - was ever filled.
    {
      let pool = null;
      try { pool = engine.plan.pools(built.loadout).find((p) => p.kind === 'class') ?? null; } catch { pool = null; }
      const named = !!pool && poolFacts.some((pf) => pf.key === pool.key);
      const got = pool && !named && pressed.size ? fillFromPresses({
        slots: pool.slots, options: pool.options, pressed: [...pressed],
        // An import's reader fills an unrecorded pool with the default picks,
        // so what it RECORDED is asked of it; a snapshot's or the dump's bar
        // is what the source gave the loadout (today, nothing).
        recorded: imported ? (imported.imported.recordedPicks?.[pool.key] ?? []) : (built.loadout.skills?.[pool.key] ?? []),
        defaults: engine.plan.defaultSelection(built.loadout)[pool.key] ?? [],
      }) : null;
      if (got) {
        built.loadout.skills = { ...(built.loadout.skills ?? {}), [pool.key]: got.fill };
        const nameOf = (id) => ruleName(engine.cdb, id);
        const from = imported ? imported.path : buildSnap ? 'the snapshot' : 'the modkit dump';
        const rest = got.fill.slice(got.kept.length + got.slotted.length);
        poolFacts.push({
          key: pool.key, label: pool.label, how: 'pressed', fill: got.fill,
          kept: got.kept, slotted: got.slotted, dropped: got.dropped,
          note: `${pool.label}: ${from} `
            + (got.kept.length
              ? `records ${got.kept.length} of the ${pool.slots} slots (${got.kept.map(nameOf).join(', ')}); the ${got.slotted.length} more this window pressed are slotted `
              : `does not say what the ${pool.slots} slots hold; the ${got.slotted.length} this window pressed are slotted `)
            + `(${got.slotted.map(nameOf).join(', ')})`
            + (got.dropped.length ? ` and ${got.dropped.length} more it pressed do not fit` : '')
            + (rest.length ? `, the rest as the model fills it (${rest.map(nameOf).join(', ')})` : '')
            + `. --skills ${pool.label.replace(/\s+/g, '')}=<a,b,...> names them outright.`,
        });
      }
      // The same said in the lists below, pointing at that line: the presses
      // that did not fit counted as it counts them, and the model's default
      // only where the presses left it a slot. A --json ledger prints no
      // such line and no table: there it is the pool's entry in `pools`.
      const lineOf = (where) => (args.flags.json ? `the ${pool.key} entry in the JSON's pools` : `the ${pool.label} line ${where}`);
      const pressedSaid = (where) => `the ${got.slotted.length} the window pressed are slotted (${where})`
        + (got.dropped.length ? ` and ${got.dropped.length} more it pressed do not fit` : '')
        + (got.fill.length > got.kept.length + got.slotted.length ? ', the model\'s default the rest' : '');
      // The dump says nothing of the bar, and its closing list says so, with
      // what stood in its place.
      if (pool && !named && !imported && !buildSnap) {
        built.gaps.push(`the ${pool.label} slotted are not in the dump - `
          + (got ? pressedSaid(lineOf('above the table'))
            : `the model's default stands (${(built.loadout.skills?.[pool.key]?.length ? built.loadout.skills[pool.key] : engine.plan.defaultSelection(built.loadout)[pool.key] ?? []).map((id) => ruleName(engine.cdb, id)).join(', ')}); `
              + `--skills ${pool.label.replace(/\s+/g, '')}=<a,b,...> names it`));
      }
      // WHAT AN IMPORTED SHEET SAID OF THE BAR, said again by what verify did
      // with it. The sheet reader leaves a bar it was not given - not
      // recorded, recorded empty, or no class skills at all - to "the bench's
      // default picks ..., open to the search" (charsheet.mjs readPicks), and
      // verify runs no search: the window's presses took the open slots, or
      // --skills named the bar. The import's report (held by readImport for
      // verify until now) and the closing list of what the file does not
      // record say that instead, each pointing at the ledger's line for it.
      const fate = pool ? poolFacts.find((pf) => pf.key === pool.key && (pf.how === 'pressed' || pf.how === 'named')) : null;
      const STANDS = ' - the bench\'s default picks stand, open to the search';
      const barSaid = (where) => (text) => {
        const at = text.indexOf(STANDS);
        if (!fate || at < 0) return text;
        const type = pool.key.slice('class/'.length);
        if (!new RegExp(`classSkills\\.${type}\\b`).test(text) && !text.includes(`classSkills records no ${pool.label},`)) return text;
        return text.slice(0, at) + ' - ' + (fate.how === 'named'
          ? `--skills names them (${lineOf(where)})`
          : pressedSaid(lineOf(where)))
          + text.slice(at + STANDS.length);
      };
      built.gaps = built.gaps.map(barSaid('above the table'));
      imported?.printReport(barSaid('below'));
    }
    // NO PRESS ROW IS AN ANSWER TOO, where the log writes them. A window
    // opened by a session row was written by probe v10 or later, which logs
    // every press - and a held basic chain writes none (2026-10-13: sixty
    // seconds of left mouse button, 76 damage rows, no press row). So such a
    // window with no press in it is a window in which nothing was pressed,
    // and the model is held to that: the chain alone. Before this, an empty
    // set fell through to "an old capture, keep the model's own rotation",
    // and a basic-attack block was priced against a fight that pressed every
    // cooldown the build owns - Battle Shout's crit chance and Berserk's
    // damage on swings that had neither.
    // (A combat log says on its session row whether it writes presses at all:
    // presses=0 is a log that never could, and its empty set says nothing.)
    const nothingPressed = !pressed.size && era.sessions.some((s) => s.presses !== 0) && cap.matched > 0;
    let policy = null;
    let fightLen = null;
    let chainFeeds = null;
    let useFeeds = null;
    // The snapshot's ranks, on the build as now settled (its arsenal picks
    // included): Progress.getWeaponSkillRank@48313 answers the recorded
    // rank, 1 for a skill with no entry (ops 7-9).
    if (snapRanks) {
      let held = [];
      try { held = heldRankable(engine, built.loadout).map((h) => h.skill); } catch { held = []; }
      engine.opts.weaponRanks = { ...Object.fromEntries(held.map((id) => [id, snapRanks[id] ?? 1])), ...(engine.opts.weaponRanks ?? {}) };
    }
    let divergence = null;
    let replayOpens = null;
    let replayOpensFrom = null;
    // --replay: hold the model to the capture's own PRESS SEQUENCE, not just
    // its press SET. The sim's chooser is replaced by the recorded timeline -
    // each press fires at its recorded offset if the model agrees it is
    // ready - so WHICH press finds a register armed, a conduit spent or a
    // charge banked is the capture's own order. The fight is as long as a
    // GIVEN window, or as --fight says; only a window left open at its end
    // runs to fifteen seconds past the last press. (It used to run there
    // always: a 30.5 s window was replayed over 40 s whatever --fight said,
    // the last ten of them bare chain the capture holds no row of, and the
    // ledger's dps and SHARE were that longer fight's.) Where the model DISAGREES
    // that a recorded press was possible, that is counted and reported, not
    // silently absorbed: a divergence is a finding about the model's
    // cooldown/resource state, which is exactly what this mode exists to
    // expose. (A window it cannot play - several, or one with no opening -
    // was refused where the build was settled, above.)
    // WHAT A REPLAYED SEQUENCE FEEDS that the model holds no press for.
    // Presses the model holds no active for still advance the game's chain
    // counter when their type is active-ish (BaseSkill.isActiveSkill@6156: weapon,
    // class and signature skills - types 7, 9 and 17, and NOT the
    // WeaponSubSkill that BaseSkill.isWeaponSkill@6161 now admits) - Blink and
    // MysticEmpowerment fed the live Mage chain while the model's counter
    // never saw them, which is why replay refused chain-reset presses the
    // player demonstrably made.
    const replayFeeds = (seq) => {
      const out = { chainFeeds: null, useFeeds: null };
      try {
        const rotR = engine.plan.resolve(built.loadout, rank);
        const knownIds = new Set([
          ...(rotR.active ?? []).map((a) => a.prof.id),
          ...(rotR.active ?? []).map((a) => a.via).filter(Boolean),
        ]);
        const activeish = new Set(['WeaponSkill', 'ClassSkill', 'SignatureSkill']);
        out.chainFeeds = seq
          .filter((p) => !knownIds.has(p.id) && activeish.has(engine.plan.typeOf(p.id)))
          .map((p) => p.t);
        // ...and they are USES for a window the talents open on one (skills.mjs
        // `selfWindowOf`: Enrage counts every class and weapon skill used, a
        // weapon sub-skill among them - BaseSkill.isWeaponSkill@12085 is types
        // 7 and 8). The arsenal's Stormtongue Infusion is pressed and is no
        // active of the model's, and the 2026-11-27 rows count it: Enrage's
        // counter climbed on 21 of its presses. A follow-up the model plays
        // off its parent's cast is that cast's, and is not fed twice.
        if (rotR.selfWindow) {
          const played = new Set([...knownIds, ...(rotR.triggered ?? []).map((g) => String(g.prof?.id ?? '').split('#')[0])]);
          const uses = new Set(['WeaponSkill', 'WeaponSubSkill', 'ClassSkill']);
          out.useFeeds = seq.filter((p) => !played.has(p.id) && uses.has(engine.plan.typeOf(p.id)))
            .map((p) => ({ t: p.t, id: p.id, type: engine.plan.typeOf(p.id) }));
        }
      } catch { /* no feeds - replay still runs */ }
      return out;
    };
    // WHEN THE FOE STOOD WITHIN REACH OF THE AREAS THAT FOLLOW THE HERO, for
    // a replay (verify.mjs `readReach`, sim.mjs `reach`): for each status of
    // the build's whose ticking area follows her (skills.mjs a dot's
    // `follows`), her hit rows on the foe by the skills that strike no
    // farther from her than its range (`nearReachOf`) - her chain's links,
    // her presses, the other areas that follow her - never its own rows nor
    // a status its hits lay; a tick in reach within one tick of one of them.
    // `hits`: skill -> [seconds into the fight] of her hit rows on the foe;
    // `feeds`: her own status rows (`statusFeeds`), for the ticks it missed;
    // `end`: the fight's last second. Returns { reach, said }.
    const readReachOf = (hits, feeds, end) => {
      const out = { reach: {}, said: [] };
      let rot;
      try { rot = engine.plan.resolve(built.loadout, rank); } catch { return out; }
      const follows = (rot.dots ?? []).filter((d) => d.follows > 0 && d.to === 'Self' && d.tick > 0);
      for (const d of follows) {
        const caused = new Set((rot.dots ?? []).filter((x) => x.on === 'tick-of' && x.tickOf === d.status).map((x) => x.status));
        const ids = new Set([
          ...(rot.filler ?? []).map((x) => x.prof.id),
          ...(rot.active ?? []).flatMap((x) => [x.prof.id, x.via].filter(Boolean)),
          ...follows.map((x) => x.status),
        ]);
        const proxies = [...ids].filter((id) => id !== d.status && !caused.has(id)
          && engine.plan.nearReachOf(id) != null && engine.plan.nearReachOf(id) <= d.follows + 1e-9).sort();
        const up = [];
        let open = null;
        for (const f of feeds ?? []) {
          if (f.status !== d.status) continue;
          if (f.ev === 'off') { if (open !== null) up.push([open, f.t]); open = null; } else if (open === null) open = f.t;
        }
        if (open !== null) up.push([open, end]);
        const read = readReach({ proxyHits: proxies.flatMap((id) => hits.get(id) ?? []), ownHits: hits.get(d.status) ?? [], upSpans: up, w: d.tick });
        if (proxies.length && read.spans.length) out.reach[d.status] = read.spans;
        out.said.push({ status: d.status, name: d.name, range: d.follows, w: d.tick, proxies, read: proxies.length > 0, ...read.agree });
      }
      return out;
    };
    let reachSaid = null, replayReach = null;
    // (The link hits a replay swung at, for the line that says so.)
    let swungAt = null;
    // ...and the hero's own status rows it read (sim.mjs `statusFeeds`).
    let statusFeeds = null;
    // ...and the steps a block of hers played on the target (sim.mjs `rowSteps`).
    let blockSteps = [];
    // ...and the statuses the target laid on itself, where its rows stand them (sim.mjs `foeWears`),
    // and the ones of them the fight stands, for the line that says so.
    let foeWears = null, wearsSaid = null;
    const sayWears = (wears) => {
      const by = new Map();
      for (const w of wears ?? []) {
        const row = engine.cdb.byId('skill').get(w.status);
        const fx = (row?.affixes ?? []).filter((a) => ['Armor', 'MagicArmor', 'DamageTakenModifier'].includes(a.target?.attribute) && /^TAttribute_[AM]Ratio$/.test(a.ref ?? ''));
        if (!fx.length) continue;
        const o = by.get(w.status) ?? by.set(w.status, { n: 0, s: 0, fx }).get(w.status);
        o.n++; o.s += w.to - w.from;
      }
      return by.size ? [...by].map(([id, o]) => `${ruleName(engine.cdb, id)} (${id}) ${o.n} time${o.n === 1 ? '' : 's'}, ${o.s.toFixed(1)}s, `
        + o.fx.map((a) => `${a.target.attribute} ${/ARatio/.test(a.ref) ? `${a.val >= 0 ? '+' : ''}${Math.round(a.val * 100)}%` : `x${a.val}`}`).join(', ')).join('; ') : null;
    };
    if (args.flags.replay && pressed.size) {
      const presses = [];
      // ...and where the recorded sitting OPENS: the character's first skill
      // state inside the window (a `go_state` row to Skill - a swing or a
      // cast), which is where the model's fight starts moving too
      // (verify.mjs replaySchedule, `opens`).
      let opensTs = null;
      // (A combat log with no skill start opens at a press or a swing: logOpeningWatch.)
      let watch = null;
      const replayHits = new Map();
      // A PRESS MADE AT ANOTHER UNIT than the target (capture.mjs `filedAs`:
      // named at an add's unit and none of its own hits on the target, or
      // named at none and its own hits on other units only) is played for
      // the hero's side alone (sim.mjs `awayBag`), as a window fought
      // instance by instance plays it (verify.mjs windowFight). MEASURED on
      // Emsay's 33 boss windows of build 27121859: 197 of 4,673 presses read
      // as made away, 87 of them on one Robin Hoof window (2 of them, Frozen
      // Orbs, struck the boss later than AWAY_STRUCK_MS). Played on the boss
      // they put Ratsar, Cleodora and that window +20.4%, +21.5% and +23.8%
      // over the live dps; played away, +10.9%, +1.4% and +2.9%. (By its
      // time and skill: the aggregate read the same rows.)
      const awayAt = new Map();
      for (const p of [...(cap.fought ?? []).flatMap((x) => x.presses), ...(cap.unfiled ?? [])]) {
        if (!p.away) continue;
        const k = `${p.ts}\t${p.id}`;
        (awayAt.get(k) ?? awayAt.set(k, []).get(k)).push(p);
      }
      // WHERE A CAST ENDED ON ITS OWN ROW: each press carries the first
      // skill_end row of its skill at or after it and before that skill's
      // next press (`endAt`), and the fight ends there a cast a move may
      // cancel (sim.mjs, A CAST THE HERO MOVED OUT OF). A cast a press
      // interrupts writes none.
      const ownEnds = new Map();
      // THE STATUSES THE TARGET LAID ON ITSELF (verify.mjs `foeWearsOf`): its
      // own status rows, from a minute before the window (one that went up
      // before it and stands into it), for the fight to stand the ones that
      // change what it takes (sim.mjs, A STATUS THE FOE WEARS OF ITS OWN).
      const foeRows = [];
      // THE STEPS A BLOCK OF HERS PLAYED on the target (skills.mjs
      // blockStepOf, sim.mjs `rowSteps`): each step row whose own hit row
      // struck it within ROW_STEP_MS.
      const blockPlays = [];
      if (combatLog) { try { watch = logOpeningWatch(character, new Set((engine.plan.resolve(built.loadout, rank).filler ?? []).map((x) => x.prof.id))); } catch { watch = null; } }
      await streamCapture(capturePath, (r) => {
        if (wantArchetype && r.skill && (r.event === 'status_on' || r.event === 'status_off' || r.event === 'status_stacks')
          && r.target?.split('#')[0] === wantArchetype && since != null && r.ts >= since - 60_000) {
          foeRows.push({ ts: r.ts, ev: r.event.slice(7), source: r.source, target: r.target, status: r.skill, stacks: r.stacks });
        }
        if (!inWindow(r.ts)) return;
        if (opensTs === null && r.event === 'go_state' && r.target === character && parseExtra(r.extra).state === 'Skill') opensTs = r.ts;
        watch?.see(r);
        if (r.target === character && r.skill && (r.event === 'status_on' || r.event === 'status_refresh' || r.event === 'status_off')) {
          (statusFeeds ??= []).push({ t: (r.ts - since) / 1000, status: r.skill, ev: r.event.slice(7), ...(r.stacks != null ? { stacks: r.stacks } : {}) });
        }
        // (Her hit rows on the target, for when it stood in reach: `readReachOf`.)
        if (wantArchetype && r.source === character && r.event === 'hit' && r.skill && r.target?.split('#')[0] === wantArchetype) {
          (replayHits.get(r.skill) ?? replayHits.set(r.skill, []).get(r.skill)).push((r.ts - since) / 1000);
        }
        if (r.source === character && r.event === 'step' && r.skill && parseExtra(r.extra).k === engine.plan.blockStepOf(r.skill)) blockPlays.push({ t: (r.ts - since) / 1000, skill: r.skill });
        // (Her own skill_end rows, for where a cast she moved out of ended: below.)
        if (r.event === 'skill_end' && r.target === character && r.skill) (ownEnds.get(r.skill) ?? ownEnds.set(r.skill, []).get(r.skill)).push((r.ts - since) / 1000);
        if (r.source !== character || r.event !== 'press') return;
        const away = awayAt.get(`${r.ts}\t${r.skill}`)?.shift();
        presses.push({ t: (r.ts - since) / 1000, id: r.skill, ...(away ? { away: true, ...(away.unit != null ? { unit: away.unit } : {}) } : {}) });
      });
      {
        const bySkill = new Map();
        for (const p of presses) (bySkill.get(p.id) ?? bySkill.set(p.id, []).get(p.id)).push(p);
        for (const [id, ps] of bySkill) {
          const ends = (ownEnds.get(id) ?? []).sort((x, y) => x - y);
          ps.sort((x, y) => x.t - y.t);
          let k = 0;
          for (let i = 0; i < ps.length; i++) {
            while (k < ends.length && ends[k] < ps[i].t - 1e-9) k++;
            if (k < ends.length && (i + 1 >= ps.length || ends[k] < ps[i + 1].t - 1e-9)) ps[i].endAt = ends[k];
          }
        }
      }
      blockSteps = blockPlays.filter((p) => (replayHits.get(p.skill) ?? []).some((t) => t >= p.t - 1e-9 && t <= p.t + ROW_STEP_MS / 1000))
        .map((p) => ({ t: p.t, statuses: [], strikes: p.skill }));
      replayOpensFrom = opensTs !== null ? 'state' : watch?.ts != null ? watch.from : null;
      if (opensTs === null && watch?.ts != null) opensTs = watch.ts;
      // The schedule itself - the cut at a two-minute silence, the fight's
      // length, the policy and what it counts - is verify.mjs replaySchedule.
      const schedule = replaySchedule(presses, {
        fight: args.flags.fight !== undefined ? fightSetup.seconds
          : asked.windows && windows[0].to != null ? (windows[0].to - windows[0].from) / 1000 : null,
        opens: opensTs === null ? null : (opensTs - since) / 1000,
      });
      replayOpens = opensTs === null ? null : (opensTs - since) / 1000;
      const seq = schedule.seq;
      fightLen = schedule.fight;
      if (fightLen > 0) ({ reach: replayReach, said: reachSaid } = readReachOf(replayHits, statusFeeds, fightLen));
      if (fightLen > 0 && foeRows.length) {
        foeWears = foeWearsOf(foeRows, { start: since, end: fightLen });
        if (!foeWears.length) foeWears = null;
        wearsSaid = sayWears(foeWears);
      }
      ({ chainFeeds, useFeeds } = replayFeeds(seq));
      // The tally is the schedule's own and is the RETURNED fight's: it starts
      // over with every fight the evaluation plays.
      divergence = schedule.tally;
      policy = schedule.policy;
      // ...and a summon's casts where its own rows end them (sim.mjs, A
      // REPLAYED GOLEM; capture.mjs `summonCasts`).
      {
        const golemCasts = (cap.summonCasts ?? []).map((x) => ({ t: (x.ts - since) / 1000, id: x.id, away: x.away === true }));
        if (golemCasts.length) { policy.golemCasts = () => golemCasts; divergence.golem = golemCasts.length; }
      }
      // WHEN THE HERO SWUNG: the chain is swung where the window's own link
      // hits say it was (capture.mjs aggregate, `swingHits`: the client's hit
      // row of a link, on every instance of the target read), and held
      // between them, as a window of many instances is (verify.mjs
      // windowFight). Swinging whenever nothing was pressed, Emsay's
      // 2026-11-28 window swung 214 times with 41 finishers, where she swung
      // 95 times with 19: some 61 s of her 287 s she neither pressed nor
      // swung.
      // ...and each recorded link hit names its link (`swingLinks`), so the
      // chain swings THAT link there, once (verify.mjs linkGate). Gated on
      // the hits alone, a link could start wherever a hit lay within a second
      // after it, and the deeper links ran on past where she stopped: on the
      // window's clock her staff links read +18.7%, +31.6% and +42.2%, and
      // Emsai's second and third +20.3% and +11.9%; swung link by link they
      // read 0.0%, 0.0% and 0.0%, and 0.0%, +5.3% and 0.0%. The boss windows
      // keep the gate on hits alone: link by link there, their per-hit
      // error went from 3.51% to 3.81%.
      swungAt = Object.values(cap.swingHits ?? {}).flat().map((ts) => (ts - since) / 1000).filter((x) => x >= 0);
      if (swungAt.length) {
        const links = linkSwings(Object.values(cap.swingLinks ?? {}).flat().map(([ts, id]) => [(ts - since) / 1000, id]).filter(([x]) => x >= 0));
        if (links.length) Object.assign(policy, linkGate(links));
        else Object.assign(policy, swingGate(swungAt));
      }
    } else if (pressed.size) {
      const allowed = new Set(pressed);
      try {
        const rotPre = engine.plan.resolve(built.loadout, rank);
        for (const a of rotPre.active ?? []) {
          if (a.via && (pressed.has(a.via) || allowed.has(a.via))) allowed.add(a.prof.id);
        }
      } catch { /* the rotation still resolves inside evaluate */ }
      // A SET of presses, not a sequence (`pressSet`): the fight still makes
      // the choices the set does not, as the model's own does - when to
      // spend a pool inside a window that answers its spender's cooldown
      // (sim.mjs `spendChoice`).
      policy = Object.assign(({ ready, actives }) => {
        for (const i of ready) if (allowed.has(actives[i].prof.id)) return i;
        return -1;
      }, { pressSet: true, allowed });
    } else if (nothingPressed) {
      policy = () => -1;
    }
    // ONE FIGHT OF AN INSTANCE'S LENGTH, when the window held many. The
    // model fights one target from a cold start, and what builds up on it -
    // a stack its own hits feed, a poison's dose count - builds for as long
    // as that fight runs. A window of many instances fought one after
    // another is that many short fights: Emsey's 2026-11-28 Crabgantua
    // window holds 73, and over the default 200 s Venom Infusion's stacks
    // stood well past what any one of them reached. So such a window is
    // priced as one fight of the time in play on an instance (capture
    // aggregate, `instancePlay`); --fight still says otherwise, and a replay
    // keeps its own length. WHICH statistic of the instances' times is
    // verify.mjs INSTANCE_SPAN's, chosen by measured error (the median);
    // --instance-span names another.
    let instanceFight = null;
    if (!args.flags.replay && args.flags.fight === undefined && followInstance && (cap.instancePlay?.length ?? 0) >= 2) {
      const asked = typeof args.flags['instance-span'] === 'string' ? args.flags['instance-span'] : INSTANCE_SPAN.stat;
      if (!INSTANCE_SPAN.stats.includes(asked)) die(`--instance-span must be one of ${INSTANCE_SPAN.stats.join(', ')}`);
      const got = instanceSpan(cap.instancePlay.map((x) => x.ms / 1000), asked);
      if (got.seconds > 0) {
        instanceFight = { ...got, instances: cap.instancePlay.length, asked: asked !== INSTANCE_SPAN.stat };
        fightLen = got.seconds;
      }
    }
    // THE CHAIN, when the window never swung it. A block of isolated presses
    // holds no base attack at all, and a model that fills the gaps with its
    // chain prices those presses inside Brutal Frenzy, Devote and whatever
    // else only a swing puts up. So a window that pressed something and
    // holds not one hit of the build's own chain is played with the chain
    // held - and with every timed status on the character that is not a
    // pressed skill's own priced as down, which reaches past a swing's
    // statuses to a proc's and a conduit's (engine.mjs, the held-chain rule;
    // the ledger names what was priced down). (A window with no press row
    // in a log that writes none says nothing about how it was played, and
    // keeps the model's own fight.)
    let holdChain = false;
    // ...AND WHEN IT NEVER PRESSED EITHER. Nothing pressed and not one swing:
    // the window holds nothing the model can play, and what its rows hold
    // was dealt by something that happened before it opened or is something
    // the model has no line for (the 2026-10-13 Warrior's second login: 3.5
    // seconds, one Rampage hit, its press half a second before the window).
    // Swinging the chain there printed four
    // NOT-PRESSED lines of 66 to 88 model hits beside a window with no swing
    // in it. So the chain is held here too, and the ledger says the fight is
    // empty.
    let nothingToPlay = false;
    if (cap.matched > 0 && (pressed.size > 0 || nothingPressed)) {
      try {
        const chainIds = new Set((engine.plan.resolve(built.loadout, rank).filler ?? []).map((x) => x.prof.id));
        const swung = cap.groups.some((g) => chainIds.has(g.key));
        if (pressed.size > 0) holdChain = chainIds.size > 0 && !swung;
        else nothingToPlay = !swung && !authoredPolicy;
      } catch { /* the rotation still resolves inside evaluate */ }
    }
    // THE GAUGE AT THE OPENING of a given window. The Mage's conduits fire
    // only on a Spark spend from above the gauge, so where the pool stands
    // when the window opens decides whether they fire in it at all: the
    // 2026-10-13 chain block opened at 35.8 of 100 and logged no conduit row
    // in seventy seconds, where a fight opened on a full pool fires five. The
    // log says (every press and state row carries it), and the model's fight
    // opens there.
    let poolStart = null;
    let poolNote = null;
    if (asked.windows && windows[0].from != null) {
      let gaugeAtb = null;
      try { gaugeAtb = engine.plan.resolve(built.loadout, rank).sparkGauge?.atb ?? null; } catch { gaugeAtb = null; }
      if (gaugeAtb === 'Spark') {
        const open = await poolAt(capturePath, { source: character, since: windows[0].from, until: windows[0].to, key: 'spark' });
        if (open) {
          poolStart = { [gaugeAtb]: open.value };
          poolNote = `${gaugeAtb}: ${open.value} when the window opens (the first row that says, `
            + `${((open.ts - windows[0].from) / 1000).toFixed(1)}s in) - the model's fight opens there`;
        }
      }
    }
    // Where a combat log leaves the fight to the model: no press recorded, no gauge carried (logPlayNotes).
    const logPlay = logPlayNotes(engine, combatLog, built, { rank, poolStart, replay: !!args.flags.replay });
    let ev = engine.evaluate(built.loadout, { rank, mix, target: verifyTarget, policy: authoredPolicy ?? policy, fight: fightLen, chainFeeds, useFeeds, statusFeeds, foeWears, rowSteps: blockSteps, reach: replayReach, holdChain: holdChain || nothingToPlay, poolStart, catchVolley });
    // THE SIDE THE WINDOW'S OWN SWINGS LANDED ON, where the build holds a perk
    // that pays from behind and the window holds the swings to read it from
    // (verify.mjs `sideShare`): the model is priced at that share, and
    // --behind-fraction still names one outright.
    let sideRead = null;
    if ((ev.sidePerks?.perks?.length ?? 0) > 0 && args.flags['behind-fraction'] == null && wantArchetype && verifyTarget) {
      try {
        const rotS = engine.plan.resolve(built.loadout, rank);
        const swings = new Set((rotS.filler ?? []).filter((x) => !x.prof.isCombo).map((x) => x.prof.id));
        const hits = await swingStates(capturePath, { source: character, target: wantArchetype, windows, swings, affinities: engine.combat.hitAffinities() });
        const { factorOf } = swingFactors(rotS, {
          armor: verifyTarget.armor ?? 0, pen: ev.sheet.get('ArmorPenetration') ?? 0,
          attackerLevel: built.level, formula: engine.ctx.consts.resistFormula,
          kindOf: (ref) => engine.ctx.affix.kindOf(ref),
        });
        const behind = ev.sidePerks.perks.reduce((n, x) => n + (x.damage ?? 0), 0);
        const roll = engine.cdb.byId('constant').get('WeaponAttack_RandomRange')?.v?.float ?? 0.1;
        // The model's own bare swing from the front: the chain alone against
        // a target with no armour, nothing pressed, no swing from behind.
        const bare = engine.evaluate(built.loadout, { rank, mix, target: engine.combat.foe('none', built.level), fight: 10, policy: () => -1, behindFraction: 0 });
        const link = (bare.throughput.lines ?? []).find((x) => swings.has(x.id) && x.split?.ncHits > 0);
        const near = link ? link.split.ncDamage / link.split.ncHits : null;
        sideRead = sideShare(hits, { factorOf, behind, roll, near });
        if (sideRead) {
          sideRead.was = ev.sidePerks.fraction;
          sideRead.wasFrom = ev.sidePerks.from;
          ev = engine.evaluate(built.loadout, { rank, mix, target: verifyTarget, policy: authoredPolicy ?? policy, fight: fightLen, chainFeeds, useFeeds, statusFeeds, foeWears, rowSteps: blockSteps, reach: replayReach, holdChain: holdChain || nothingToPlay, poolStart, catchVolley, behindFraction: sideRead.share });
        }
      } catch { sideRead = null; }
    }
    // THE ORDER OF THE WINDOW'S PRESSES, SEARCHED (--search-rotation
    // [restarts]). The free fight presses what the window pressed whenever it
    // is ready, in the model's own order, and that order cannot hold one
    // press for another: Emsey's Void Fangs throws went out back to back
    // while Infernal Plunge cooled, so Chaotic Flames never lit (MISSING, 12.7%
    // of the 2026-11-28 Crabgantua window). The rotation search bench
    // rotation runs (rotation.mjs searchApl, from the free fight's order,
    // over the same presses and the build's own vocabulary) finds an order
    // that does. Asked, the free fight plays the better of the two, each
    // scored over SEARCH_TIMELINES timelines, and the one kept is priced as
    // every fight is.
    const SEARCH_TIMELINES = 8;
    // (Every fight played again from here is the one above, on the share the
    // window's swings were read at.)
    const fightOpts = { rank, mix, target: verifyTarget, fight: fightLen, chainFeeds, useFeeds, statusFeeds, foeWears, rowSteps: blockSteps, reach: replayReach, holdChain: holdChain || nothingToPlay, poolStart, catchVolley,
      ...(sideRead ? { behindFraction: sideRead.share } : {}) };
    // THE INSTANCES AS ONE FIGHT, THEIR OWN PRESSES REPLAYED. A window of many
    // instances is the hero walking from one to the next, and the window's
    // rows say which presses went into which (capture.mjs aggregate,
    // `fought`: every instance's stretches of play, a break of more than
    // 30 s ending one, and the presses filed to it - a press that names an
    // instance of the unit names it, an unnamed one or one cast at another
    // unit is the fought instance's; verify.mjs instanceFights). So the
    // window is played as one fight from its first stretch to its last, every
    // press replayed where it was pressed (replaySchedule, never cut at a
    // silence), and the fight's foe turns from one instance to the next
    // (verify.mjs windowFight, sim.mjs FIGHT_STORES): the target's side
    // starts over on an instance the hero had not fought, and hers is
    // carried - save her cooldowns, which such an instance finds ready, as
    // a fight of its own did (windowFight says why). A press filed to an
    // instance after its last row - a Void Fangs press on the way to the
    // next one, which names no target - goes to the next stretch that starts
    // within the break.
    let perInstance = null;
    // WHICH FIGHT a window of many instances is priced with: each instance
    // replayed, one free fight, or the searched order (verify.mjs BOSS_FIGHT,
    // chosen by measured error). --boss-fight names one; --fight <s> and
    // --search-rotation ask for theirs.
    const bossAsked = typeof args.flags['boss-fight'] === 'string' ? args.flags['boss-fight'] : null;
    if (args.flags['boss-fight'] != null && !BOSS_FIGHT.modes.includes(bossAsked)) die(`--boss-fight must be one of ${BOSS_FIGHT.modes.join(', ')}`);
    const manyInstances = (cap.instancePlay?.length ?? 0) >= 2;
    const bossMode = bossAsked ?? (args.flags.fight === undefined && !args.flags['search-rotation'] && manyInstances ? BOSS_FIGHT.mode : null);
    const searchAsked = args.flags['search-rotation'] ?? (bossMode === 'search' ? true : undefined);
    const perInstanceAsked = bossMode === 'instances';
    if (perInstanceAsked && !args.flags.replay && !authoredPolicy && followInstance && pressed.size > 0 && (cap.fought?.length ?? 0) > 0) {
      const { fights, dropped, carried } = instanceFights(cap.fought, { unfiled: cap.unfiled ?? [] });
      // THE TARGET'S HEALTH. A clause of the build's that reads the target's
      // health (`<target>.healthRatio <op> vars.<x>` in a row the fight holds:
      // Demonic Bite's +25% and Bullying the Weak's, at or under 35%) was
      // priced at full health, so it never fired. No v14 row carries the
      // target's health and none says it died, so it is read off the damage:
      // every source's rows on the instance through the stretch, the
      // instance taken to die at its last one (verify.mjs `bandShares`). Each
      // stretch is played once a band its thresholds cut the bar into, and
      // its lines are the bands' lines weighed by the share of the hero's
      // rows that landed in each.
      const healthCuts = (() => {
        const held = new Set([
          ...['active', 'filler', 'triggered', 'passive'].flatMap((k) => (ev.rotation?.[k] ?? []).map((x) => String(x.prof?.id ?? x.id ?? '').split('#')[0])),
          ...Object.keys(built.loadout.talents ?? {}),
        ]);
        const cuts = [];
        for (const row of engine.cdb.lines('skill')) {
          if (!held.has(row.id) || typeof row.script !== 'string') continue;
          for (const m of row.script.matchAll(/(\w+(?:\.\w+)*)\.healthRatio\s*(?:<=|>=|<|>)\s*vars\.(\w+)/g)) {
            if (/^owner\b|\.ownerUnit$/.test(m[1])) continue;
            const v = row.vars?.[m[2]];
            if (typeof v === 'number') cuts.push({ row: row.id, threshold: v });
          }
        }
        return cuts;
      })();
      const bands = healthBands(healthCuts.map((c) => c.threshold));
      const lines = [], tallies = [], bandTime = bands.map(() => 0);
      let windowSelfBuffs = null;
      let seconds = 0, damage = 0, swung = 0;
      // WHEN THE HERO SWUNG: the chain is swung where the window's own link
      // hits say it was (sim.mjs `policy.swingsAt`), and between them the
      // hero stood, walked or dodged - pressing nothing, the fight swung
      // about twice the window's links. Each instance's own: the client's hit
      // rows of a link name the instance struck (the hero's link ends,
      // `skill_end`, were every swing of hers, and on a Crab Summon its fight
      // was swung for every swing at Crabgantua and its other summons - Gash
      // +35% a hit).
      const wf = windowFight(fights, { swingHits: cap.swingHits ?? {}, awaySwings: cap.awaySwings ?? [] });
      // ...and the hero's own status rows over it (sim.mjs `statusFeeds`),
      // and the steps of hers its rows show played from a hook this fight
      // never raises, where they struck the instance it fights then (sim.mjs
      // `rowSteps`): a step its skill's script plays only from onKill, its
      // `step` row and one of its hit rows on that instance within
      // ROW_STEP_MS after it; what that step's effects lay is what it lays.
      let wfFeeds = null, wfSteps = null, wfReach = null;
      // ...and the statuses an instance laid on itself, on the stretches the
      // fight has that instance as its foe (verify.mjs `foeWearsOf`, sim.mjs `foeWears`).
      let wfWears = null;
      const wfFoeRows = [];
      if (wf) {
        const until = wf.from + wf.seconds * 1000;
        const killSteps = new Map();
        const killStatuses = (skill, step) => {
          const key = `${skill}#${step}`;
          if (!killSteps.has(key)) {
            const row = engine.cdb.byId('skill').get(skill);
            const script = row?.script ?? '';
            const onKill = /function\s+onKill\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(script)?.[1] ?? '';
            const plays = (s) => (s.match(new RegExp(`playStep\\s*\\(\\s*Steps\\.${step}\\b`, 'g')) ?? []).length;
            const st = plays(onKill) > 0 && plays(onKill) === plays(script) ? (row.steps ?? []).find((x) => x.id === step) : null;
            const statuses = [...new Set((st?.effects ?? []).map((e) => e.status).filter(Boolean))];
            killSteps.set(key, statuses.length ? statuses : null);
          }
          return killSteps.get(key);
        };
        // ...and A STEP A TALENT PLAYS OFF ANOTHER PRESS'S HIT (`playStep` in
        // its onInflictHit, behind `hit.skillId == Skill.<press>`: Acidic
        // Splatter's Area off the Finisher's first hit), where that press was
        // made away (sim.mjs `awayBag`: the fight lays nothing of it on the
        // foe) and the step's own hit row struck the instance fought then:
        // what the step and the steps its hits play lay is laid there.
        // MEASURED on Emsey's Crabgantua windows: of the Finishers she
        // pressed at another unit than Crabgantua, 15 of 22 and 7 of 9 on the
        // public sessions of 2026-11-29 and 566 of 682 on the PTR session of
        // 2026-11-28 had the splatter's hit on a Crabgantua within a second -
        // its Area is 20 wide, laid where the Finisher's target stood.
        const hitSteps = new Map();
        const hitStepOf = (skill) => {
          if (!hitSteps.has(skill)) {
            const row = engine.cdb.byId('skill').get(skill);
            const script = row?.script ?? '';
            const body = /function\s+onInflictHit\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(script)?.[1] ?? '';
            const press = /\.skillId\s*==\s*Skill\.(\w+)/.exec(body)?.[1] ?? null;
            const step = /playStep\s*\(\s*Steps\.(\w+)/.exec(body)?.[1] ?? null;
            const onHit = engine.cdb.enumValues('skill@steps', 'on').indexOf('Hit');
            const st = press && step ? (row.steps ?? []).find((x) => x.id === step) : null;
            const statuses = st ? [...new Set([
              ...(st.effects ?? []).map((e) => e.status),
              ...(row.steps ?? []).filter((x) => (x.on ?? 0) === onHit).map((x) => x.props?.status?.ref),
            ].filter(Boolean))] : [];
            hitSteps.set(skill, statuses.length ? { press, statuses } : null);
          }
          return hitSteps.get(skill);
        };
        const awayPressAt = new Map();
        for (const p of wf.presses) if (p.away) (awayPressAt.get(p.id) ?? awayPressAt.set(p.id, []).get(p.id)).push(p.t);
        const allPressAt = new Map();
        for (const p of wf.presses) (allPressAt.get(p.id) ?? allPressAt.set(p.id, []).get(p.id)).push(p.t);
        const talentHits = [];
        const played = [], struck = new Map();
        await streamCapture(capturePath, (r) => {
          if (wantArchetype && r.skill && (r.event === 'status_on' || r.event === 'status_off' || r.event === 'status_stacks')
            && r.target?.split('#')[0] === wantArchetype && r.ts >= wf.from - 60_000 && r.ts <= until) {
            wfFoeRows.push({ ts: r.ts, ev: r.event.slice(7), source: r.source, target: r.target, status: r.skill, stacks: r.stacks });
          }
          if (r.ts < wf.from || r.ts > until || !r.skill) return;
          if (r.target === character && (r.event === 'status_on' || r.event === 'status_refresh' || r.event === 'status_off')) (wfFeeds ??= []).push({ t: (r.ts - wf.from) / 1000, status: r.skill, ev: r.event.slice(7), ...(r.stacks != null ? { stacks: r.stacks } : {}) });
          if (r.source !== character) return;
          if (r.event === 'step') {
            const k = /(?:^|;)k=([^;]*)/.exec(r.extra ?? '')?.[1];
            const statuses = k ? killStatuses(r.skill, k) : null;
            if (statuses) played.push({ ts: r.ts, skill: r.skill, statuses });
            else if (k && k === engine.plan.blockStepOf(r.skill)) played.push({ ts: r.ts, skill: r.skill, statuses: [], strikes: r.skill });
          } else if (r.event === 'hit' && r.target && r.target.split('#')[0] === wantArchetype) {
            (struck.get(r.skill) ?? struck.set(r.skill, []).get(r.skill)).push([r.ts, r.target]);
            if (awayPressAt.size && hitStepOf(r.skill)) talentHits.push({ ts: r.ts, skill: r.skill, target: r.target });
          }
        });
        const keyAt = (t) => { let k = null; for (const x of wf.swaps) if (x.at <= t + 1e-9) k = x.key; return k; };
        for (const p of played) {
          const t = (p.ts - wf.from) / 1000;
          const foe = keyAt(t);
          if ((struck.get(p.skill) ?? []).some(([ts, inst]) => ts >= p.ts && ts <= p.ts + ROW_STEP_MS && inst === foe)) (wfSteps ??= []).push({ t, statuses: p.statuses, ...(p.strikes ? { strikes: p.strikes } : {}) });
        }
        // (The press a talent's hit is off: the latest of its skill before
        // the hit, within AWAY_STRUCK_MS; the step is laid only where that
        // one was made away.)
        for (const h of talentHits) {
          const t = (h.ts - wf.from) / 1000;
          if (keyAt(t) !== h.target) continue;
          const { press, statuses } = hitStepOf(h.skill);
          const last = (allPressAt.get(press) ?? []).filter((x) => x <= t + 1e-9 && t - x <= AWAY_STRUCK_MS / 1000).pop();
          if (last != null && (awayPressAt.get(press) ?? []).includes(last)) (wfSteps ??= []).push({ t, statuses });
        }
        if (wfSteps) wfSteps.sort((a, b) => a.t - b.t);
        if (wfFoeRows.length) { wfWears = foeWearsOf(wfFoeRows, { start: wf.from, end: wf.seconds, swaps: wf.swaps }); if (!wfWears.length) wfWears = null; wearsSaid = sayWears(wfWears); }
        // A DEATH OF THE HERO'S hands her every cooldown back (the respawn
        // builds her anew: Hero.doRespawn calls Hero.init), on whatever
        // instance she fights next. MEASURED on Emsey's Crabgantua windows:
        // every gap between two Death Marks shorter than its cooldown, and
        // every one between two Urges to Kill, spans a death of hers on the
        // public sessions of 2026-11-29 (24 and 29 of them), and 58 of 76 and
        // 88 of 96 on the PTR session of 2026-11-28 (the rest a kill while
        // Marked hands Death Mark back, or the cooldown's last second). A
        // swap to an instance she had not fought hands them back too; after a
        // death she returned to one she had, once and six times.
        const deaths = (wfFeeds ?? []).filter((f) => f.status === 'Dead' && f.ev === 'on').map((f) => f.t);
        if (deaths.length) wf.swaps = [...wf.swaps, ...deaths.map((t) => ({ at: t, key: keyAt(t), ready: true }))].sort((a, b) => a.at - b.at);
        // ...and when the target stood in reach of the areas that follow her (`readReachOf`).
        ({ reach: wfReach, said: reachSaid } = readReachOf(new Map([...struck].map(([k, v]) => [k, v.map(([ts]) => (ts - wf.from) / 1000)])), wfFeeds, wf.seconds));
      }
      // (No stretch of play at all: nothing to price.)
      if (wf) {
        const schedule = replaySchedule(wf.presses, { fight: wf.seconds, silence: Infinity });
        Object.assign(schedule.policy, swingGate(wf.swings, { away: wf.away, awayUnits: wf.awayUnits ?? [] }));
        // (A summon's casts where its own rows end them, on the fight's clock: sim.mjs, A REPLAYED GOLEM.)
        {
          const golemCasts = (cap.summonCasts ?? []).map((x) => ({ t: (x.ts - wf.from) / 1000, id: x.id, away: x.away === true })).filter((x) => x.t >= 0 && x.t <= wf.seconds);
          if (golemCasts.length) { schedule.policy.golemCasts = () => golemCasts; schedule.tally.golem = golemCasts.length; }
        }
        const feeds = replayFeeds(schedule.seq);
        // (The health bands weighed over every stretch's time: the share each
        // instance's own damage rows put in each.)
        const pooled = bands.map(() => 0);
        let pooledOver = 0;
        for (const x of fights) {
          const sh = bands.length > 1 ? bandShares(cap.damageOn?.[x.instance] ?? [], bands, { from: x.from, to: x.to }) : [1];
          bands.forEach((b, k) => { pooled[k] += (sh[k] ?? 0) * x.seconds; });
          pooledOver += x.seconds;
        }
        swung = wf.swings.length;
        seconds = wf.seconds;
        bands.forEach((b, k) => {
          const w = pooledOver > 0 ? pooled[k] / pooledOver : (k === 0 ? 1 : 0);
          if (!(w > 0) && k > 0) return;
          const e = engine.evaluate(built.loadout, { ...fightOpts, fight: wf.seconds, policy: schedule.policy, chainFeeds: feeds.chainFeeds, useFeeds: feeds.useFeeds,
            foeSwaps: wf.swaps, statusFeeds: wfFeeds, foeWears: wfWears, rowSteps: wfSteps, reach: wfReach, ...(b.rep < 1 ? { targetHealth: b.rep } : {}) });
          if (k === 0) tallies.push({ ...schedule.tally, cut: { ...schedule.tally.cut }, notReadyBy: { ...schedule.tally.notReadyBy }, unknownBy: { ...schedule.tally.unknownBy } });
          // (...and the self-buffs of the fight its lines come from: the
          // ledger's PRESSED SELF-BUFFS read the free fight's before.)
          if (k === 0) windowSelfBuffs = e.throughput?.selfBuffs ?? null;
          bandTime[k] += w * wf.seconds;
          if (!(w > 0)) return;
          for (const l of e.throughput.lines ?? []) { const sl = scaleLine(l, w); lines.push(sl); damage += sl.total?.damage ?? 0; }
        });
      }
      const tally = addTallies(tallies);
      perInstance = {
        instances: cap.fought.length, stretches: fights.length, seconds, presses: fights.reduce((n, x) => n + x.presses.length, 0), dropped, carried, asked: bossAsked != null,
        // The window's link ends the chain was swung at, and the target's
        // health clauses with the share of the fights' time under their bar.
        swings: swung,
        // ...and what of the hero's she made at the window's other units,
        // played for her side alone (verify.mjs windowFight's `away`).
        awayPresses: wf ? wf.presses.filter((p) => p.away).length : 0, awaySwings: wf ? wf.away.length : 0,
        hookSteps: (wfSteps ?? []).filter((x) => !x.strikes).length, blocks: (wfSteps ?? []).filter((x) => x.strikes).length,
        health: healthCuts.length ? { cuts: healthCuts, below: seconds > 0 ? bandTime.slice(1).reduce((n, v) => n + v, 0) / seconds : 0 } : null,
      };
      // A spender's points a press, over every fight's presses of it.
      const spentBy = new Map();
      for (const l of lines) {
        if (l.poolSpent == null || !(l.hits > 0)) continue;
        const e = spentBy.get(l.id) ?? { s: 0, h: 0 };
        e.s += l.poolSpent * l.hits; e.h += l.hits;
        spentBy.set(l.id, e);
      }
      const merged = lines.map((l) => (spentBy.has(l.id) ? { ...l, poolSpent: spentBy.get(l.id).s / spentBy.get(l.id).h } : l));
      ev = { ...ev, throughput: { ...ev.throughput, lines: merged, fight: seconds, dps: seconds > 0 ? damage / seconds : 0, ...(windowSelfBuffs ? { selfBuffs: windowSelfBuffs } : {}) } };
      fightLen = seconds;
      divergence = tally;
    }
    let searchedOrder = null;
    if (searchAsked && policy?.pressSet && !authoredPolicy && !perInstance) {
      const restarts = searchAsked === true ? 0 : Number(searchAsked);
      if (!Number.isInteger(restarts) || restarts < 0) die('--search-rotation takes a count of restarts, 0 or more');
      const ids = (ev.throughput.lines ?? []).filter((x) => x.kind === 'active' && policy.allowed.has(x.id)).map((x) => x.id);
      const dpsOf = (p) => {
        try { return engine.evaluate(built.loadout, { ...fightOpts, policy: p, giveBackFights: SEARCH_TIMELINES }).throughput.dps; } catch { return -Infinity; }
      };
      if (ids.length > 1 && ev.rotation) {
        const t0 = Date.now();
        const got = searchApl({ score: (apl) => dpsOf(makePolicy(apl)), ids, vocabulary: vocabularyFor(ev.rotation, ev), restarts, startFrom: derivedApl(ids) });
        const free = dpsOf(policy);
        searchedOrder = { apl: got.apl, score: got.score, free, fights: got.evaluations, seconds: (Date.now() - t0) / 1000, restarts, kept: got.score > free + 1e-9 };
        if (searchedOrder.kept) {
          policy = makePolicy(got.apl);
          ev = engine.evaluate(built.loadout, { ...fightOpts, policy });
        }
      }
    }
    // Both clocks, for the RATE: the model's fight as it was played, and the
    // capture's time in play over the rows read.
    const clocks = { modelSeconds: ev.throughput.fight ?? fightLen ?? fightSetup.seconds, liveSeconds: cap.activeMs > 0 ? cap.activeMs / 1000 : null };
    // (The model's own fight, whatever clock the rate is read on: the headline says both.)
    const ownSeconds = clocks.modelSeconds;
    // A window replayed instance by instance is the window: its one fight
    // runs from its first stretch to its last, through the breaks between
    // them that the window's time in play leaves out, so its RATE is taken
    // on the window's own clock, its lines against the window's. So is a
    // window replayed whole whose chain swung only where its own link hits
    // were (`swungAt`): it plays the same presses at the same instants and
    // holds the chain through the same breaks, so the two totals are read
    // on one clock. Read on its own 147.1 s fight against the 126.8 s
    // Emsai's 2026-11-28 dummy window was in play, every line read 13-33%
    // low and the total -18.2% where the totals differ by -5.1%.
    if ((perInstance || swungAt?.length) && clocks.liveSeconds > 0) clocks.modelSeconds = clocks.liveSeconds;
    let cmp = compare({ modelLines: ev.throughput.lines, captureGroups: cap.groups, pressed, ...clocks });
    // WHAT WAS CARRIED INTO A WINDOW THAT PRESSED NOTHING. Such a window is
    // played with the chain alone, and that is right: nothing WAS pressed in
    // it. But a window cut out of a sitting does not open on nothing. The
    // 2026-10-13 Rogue's sixteen "basics" blocks each open one to seven
    // seconds after a rotation with Lethal Poison still on the dummy: its
    // ticks, and Envenom - a base-attack rider gated on that poison, which
    // refreshes it - run for the whole block, and both were printed MISSING,
    // "damage the game did and the bench cannot see", for a model that has
    // both lines whenever it presses. So a row the chain-alone fight has no
    // line for is asked of the build's own unrestricted fight: with a line
    // there it was CARRIED IN - filed as that, out of MISSING and out of
    // coverage (verify.mjs compare) - and the ledger says what stood when
    // the window opened (capture.mjs openingState). MISSING stays for a row
    // neither fight has a line for.
    //
    // This is the FILING, and it is not the whole answer: the model's fight
    // still opens with nothing standing, so a carried-in line is not priced
    // and the window's own lines are priced without what stood (bench audit,
    // "a fight starts COLD").
    let carriedNote = null;
    let opening = null;
    if (nothingPressed && !authoredPolicy && cmp.totals.missing > 0) {
      let free = null;
      try { free = engine.evaluate(built.loadout, { rank, mix, target: verifyTarget, poolStart, catchVolley }); } catch { free = null; }
      if (free) {
        const has = new Set(compare({ modelLines: free.throughput.lines, captureGroups: cap.groups }).rows
          .filter((r) => r.status === 'BOTH').map((r) => r.skill ?? r.id));
        cmp = compare({ modelLines: ev.throughput.lines, captureGroups: cap.groups, pressed, carried: has, ...clocks });
      }
      const rowsIn = cmp.rows.filter((r) => r.status === 'CARRIED-IN');
      if (rowsIn.length && windows[0].from != null) {
        const nameOf = (id) => ruleName(engine.cdb, id);
        const state = await openingState(capturePath, { source: character, at: windows[0].from, wearers: cap.instances });
        const ago = (ts) => `${((windows[0].from - ts) / 1000).toFixed(1)}s`;
        opening = {
          lastPress: state.lastPress ? { skill: state.lastPress.skill, name: nameOf(state.lastPress.skill), ts: state.lastPress.ts } : null,
          standing: state.standing.map((e) => ({
            status: e.status, name: nameOf(e.status), on: e.self ? 'self' : 'target', wearer: e.wearer,
            since: e.since, lastAt: e.lastAt, stacks: e.stacks, expires: e.expires, ...(e.initial ? { initial: true } : {}),
          })),
        };
        // Each carried-in line, with what the log holds behind it: the line
        // is a status standing when the window opens, or a rider the build
        // plays only while such a status stands (`rule.whileStatus`, read off
        // its script's guard), or a skill pressed before the window.
        let riders = [];
        try { riders = engine.plan.resolve(built.loadout, rank).triggered ?? []; } catch { riders = []; }
        for (const r of rowsIn) {
          const skill = r.skill ?? r.id;
          const own = state.standing.find((e) => e.status === skill);
          const gate = own ? null : riders.filter((g) => String(g.prof?.id ?? '').split('#')[0] === skill && g.rule?.whileStatus)
            .map((g) => state.standing.find((e) => e.status === g.rule.whileStatus)).find(Boolean) ?? null;
          r.carriedBy = own ? { standing: skill, since: own.since, ...(own.initial ? { initial: true } : {}) }
            : gate ? { whileStanding: gate.status, since: gate.since }
              : state.pressed[skill] != null ? { pressed: skill, ts: state.pressed[skill] } : null;
        }
        const what = rowsIn.map((r) => {
          const by = r.carriedBy;
          return nameOf(r.skill ?? r.id) + (by?.standing ? (by.initial ? ' (standing when the log opens, its initial[])' : ` (standing, applied ${ago(by.since)} before it)`)
            : by?.whileStanding ? ` (plays while ${nameOf(by.whileStanding)} stands)`
              : by?.pressed ? ` (pressed ${ago(by.ts)} before it)`
                // Nothing in the log behind it: carried in by elimination -
                // the build has the line when it presses, and nothing was.
                : ' (the log before the window does not show what)');
        }).join(', ');
        const standing = opening.standing.slice(0, 6).map((e) => `${e.name} on ${e.on === 'self' ? character : 'the target'}`).join(', ')
          + (opening.standing.length > 6 ? `, and ${opening.standing.length - 6} more` : '');
        const hitsIn = rowsIn.reduce((n, r) => n + r.liveHits, 0);
        carriedNote = `carried in: ${rowsIn.length} line${rowsIn.length > 1 ? 's' : ''}, `
          + `${hitsIn.toLocaleString()} hit${hitsIn === 1 ? '' : 's'}, dealt in this window by what was pressed or applied before it - ${what}.\n`
          + `  The last press before the window: ${opening.lastPress ? `${opening.lastPress.name}, ${ago(opening.lastPress.ts)} earlier` : 'none in this session of the log'}. `
          + `Standing when it opens: ${standing || 'no status of this character\'s'}.\n`
          + '  The model\'s fight opens with nothing standing: the carried-in lines are not priced (they are out of MISSING and out of\n'
          + '  coverage), and the lines that are priced are priced without whatever stood.';
      } else if (rowsIn.length) {
        carriedNote = `carried in: ${rowsIn.length} line${rowsIn.length > 1 ? 's' : ''} of skills this window did not press and the build has a line for when it does. `
          + 'They are out of MISSING and out of coverage.';
      }
    }
    // THE POINTS A SPENDER FOUND. The probe writes a hero's Rage and Spark on
    // its press rows, and no Combo Point, so a press says nothing of what the
    // pool held. A status its spender lays at a chance PER POINT spent
    // (`perPoint`: Acidic Splatter, 20% a Combo Point the Finisher consumes)
    // says it on average: its plays over the spender's presses are the mean
    // of min(1, chance x points), so the points are at least that over the
    // chance - all of them once it reaches 1. Said beside what the model's
    // spender found in its own fight.
    let pointsRead = null;
    {
      const d = (ev.rotation?.dots ?? []).find((x) => x.perPoint && x.castOf && pressed.has(x.castOf));
      const spend = d && (ev.throughput.lines ?? []).find((l) => l.id === d.castOf && l.poolSpent != null);
      if (d && spend) {
        const steps = await aggregate(capturePath, { source: character, event: 'step', groupBy: 'skill', windows });
        const plays = steps.groups.find((g) => g.key === d.from)?.hits ?? 0;
        const presses = pressAgg.groups.find((g) => g.key === d.castOf)?.hits ?? 0;
        const cap = (ev.rotation?.active ?? []).find((a) => a.prof.id === d.castOf)?.prof.poolRider?.full ?? null;
        const read = pointsSpent({ plays, presses, chance: d.perPoint.chance });
        if (read) pointsRead = { ...read, spender: d.castOf, by: d.from, chance: d.perPoint.chance, name: d.perPoint.name ?? d.perPoint.atb, model: spend.poolSpent, cap };
      }
    }
    // THE SPENDER HELD FOR THE POINTS THE WINDOW SPENT. Pressed whenever it
    // is ready, the Finisher of Emsey's free fight on the 2026-11-28
    // Crabgantua window (#6) found 2.7 Combo Points a press, the window's
    // at least 4.7 (above), and it was -24.0% a hit: all of it the points.
    // Held until the pool holds 4, the same fight spends 4.6 a press and
    // the hit is -2.1%. Holding is not what the model would choose - it
    // costs that fight 3.8% a second, so no rotation search keeps it (the
    // search scores the model's damage, and `combopoint>=5` is in its
    // vocabulary) - but it is what the window did. So the free fight is played held for each count of points up to
    // the pool's bar, over SEARCH_TIMELINES timelines, and the hold whose
    // spend comes nearest the window's is kept where it comes nearer than
    // pressing whenever ready; the ledger says which. (A replay presses
    // where the window pressed, and an authored rotation holds as written.)
    let heldFor = null;
    if (pointsRead && pointsRead.cap > 0 && !authoredPolicy && !perInstance && (policy?.pressSet || searchedOrder?.kept)) {
      const atb = (ev.rotation?.active ?? []).find((a) => a.prof.id === pointsRead.spender)?.prof.poolRider?.atb ?? null;
      const inner = policy;
      const held = (n) => heldPolicy(inner, { spender: pointsRead.spender, atb, n });
      const spentOf = (e) => (e.throughput.lines ?? []).find((l) => l.id === pointsRead.spender)?.poolSpent ?? null;
      if (atb) {
        const tried = [];
        for (let n = 1; n <= Math.floor(pointsRead.cap); n++) {
          let spent = null;
          try { spent = spentOf(engine.evaluate(built.loadout, { ...fightOpts, policy: held(n), giveBackFights: SEARCH_TIMELINES })); } catch { spent = null; }
          if (spent != null) tried.push({ n, spent });
        }
        const best = nearestHold(tried, { unheld: pointsRead.model, want: pointsRead.atLeast });
        if (best.n > 0) {
          policy = held(best.n);
          ev = engine.evaluate(built.loadout, { ...fightOpts, policy });
          cmp = compare({ modelLines: ev.throughput.lines, captureGroups: cap.groups, pressed, ...clocks });
          heldFor = { n: best.n, unheld: pointsRead.model, tried };
          pointsRead.model = spentOf(ev) ?? best.spent;
        }
      }
    }
    // A MISSING ROW THE MODEL ALREADY SAYS IT LEAVES OUT. The plan names
    // every step it refuses and why (`unmodelled`: Toxic Miasmas' Area is
    // played from onKill, a death the one-target fight never produces). A
    // row of that skill is still MISSING - damage with no line - but not a
    // silent one: the ledger says the reason beside its share.
    sayMissing(cmp.rows, ev.throughput.unmodelled, new Set((ev.rotation?.dots ?? []).map((d) => d.status)));

    // What the model stood on, in words. With no --target the window's rows
    // named one (inferTarget, above), or --price-as did; only a window that
    // holds no row leaves the model on the engine's own default target.
    const pricedLabel = ev.target?.name ?? verifyTarget?.name ?? null;
    // What the held chain priced as down (engine.mjs marks each row).
    const heldDown = (ev.buffs ?? []).filter((b) => b.heldDown)
      .map((b) => ({ status: b.status, name: b.name ?? ruleName(engine.cdb, b.status), from: b.from }));
    // WHAT THIS BUILD HOLDS THAT A HIT CAN FIND IN TWO STATES, as far as the
    // model itself knows - for the closing paragraph, which used to call a
    // per-hit disagreement "a formula error and nothing else" over a Mage
    // ledger whose three misses were states: Static Nova 450.0 against 451
    // with Queen's Decree and 233 without, block by block, and -28.9% over a
    // span that mixes the two. Three kinds are known from the evaluation:
    //   a USE RIDER (throughput.useRiders): the next press that can spend it
    //   takes its amount and its cooldown starts, so each spender's line is
    //   a mix of presses that found it ready and presses that did not - by
    //   the model's clock in the model's fight, by the recorded one in the
    //   capture;
    //   a RAMPED BUFF priced at its mean stack count (conduitRamps);
    //   a PERK THAT PAYS FROM ONE SIDE of the target (sidePerks): a base
    //   attack from behind takes the daggers' upgrade amount, the model bills
    //   it on --behind-fraction of the swings, and a window fought from one
    //   side is all or none of them. The 2026-10-13 Rogue's ordinary swings
    //   read 18.4-19.1 from behind (100 of them) and 14.6-15.2 from the
    //   front (69), where the model's are 18.1 at --behind-fraction 1, 14.4
    //   at 0 and 15.9 at the default - and the flag was in no help text.
    // Only what the ledger has a row for is named.
    const stateMixes = [];
    {
      const nameOf = (id) => ruleName(engine.cdb, id);
      const inLedger = new Set(cmp.rows.filter((r) => (r.liveHits ?? 0) > 0).map((r) => r.id));
      const linesOf = (id) => (ev.throughput?.lines ?? []).filter((l) => l.id === id || String(l.id).startsWith(`${id}#`));
      for (const u of ev.throughput?.useRiders ?? []) {
        const spec = (ev.rotation?.useRiders ?? []).find((x) => x.from === u.from);
        const spenders = (u.spenders ?? []).filter((id) => inLedger.has(id));
        if (!spenders.length) continue;
        stateMixes.push({
          kind: 'use rider', id: u.from, name: u.name ?? nameOf(u.from), amount: spec?.amount ?? null,
          spenders: spenders.map((id) => ({ id, name: nameOf(id) })),
          // In the model's fight: the presses that spent it, of those that could.
          spent: u.fires, presses: (u.spenders ?? []).reduce((n, id) => n + linesOf(id).reduce((m, l) => m + (l.casts ?? 0), 0), 0),
        });
      }
      for (const g of ev.conduitRamps ?? []) {
        stateMixes.push({ kind: 'ramp', id: g.id, name: nameOf(g.id), mean: g.mean, cap: g.cap });
      }
      // A stack the fight counts: each hit is priced at the count standing
      // when it lands, which the window's own hits stood at in their own mix.
      for (const s of ev.throughput?.stackBuffs ?? []) {
        if (!(s.cap - s.mean > 0.005)) continue;
        stateMixes.push({ kind: 'counted', id: s.status, name: s.name ?? nameOf(s.status), mean: s.mean, cap: s.cap });
      }
      // A CONTROL ON THE TARGET a line's hits read (a rider gated on one -
      // Domination on every hit, Chaotic Distorsion on its own, a Slow for
      // Pyroclasm and Riptide): the fight holds each control it lands as a
      // window on the foe and prices each press or swing at what stands at
      // its hit (sim.mjs "CROWD CONTROL ON THE FOE"), so a reader's line is
      // a mix of hits inside one and outside - how many, by the model's
      // fight, per line the window has a row for (`crowdControl.hits`).
      {
        const cc = ev.throughput?.crowdControl;
        const entries = [...(ev.rotation?.active ?? []), ...(ev.rotation?.filler ?? []), ...(ev.rotation?.triggered ?? [])];
        const readers = [
          ...(ev.rotation?.ownerRiders ?? []).filter((rd) => rd.gate === 'cc')
            .map((rd) => ({ id: rd.from, name: rd.name ?? nameOf(rd.from), ccType: rd.ccType ?? null, lines: null })),
          ...entries.flatMap((e) => (e.prof.runeDamage ?? []).filter((rd) => rd.gate === 'cc' && !rd.ownerWide)
            .map((rd) => ({ id: e.prof.id, name: e.prof.name ?? nameOf(e.prof.id), ccType: rd.ccType ?? null, lines: [e.prof.id] }))),
        ];
        // ...and the window's own: each of its rows of those lines against the
        // controls standing on the instance it landed on (capture.mjs
        // `statusHits`, on the target) - the statuses of the controls the
        // model's fight landed, whoever applied them in the window, as the
        // game asks the target: for a reader of one type, a status typed under
        // it too (`statusTypesUp`, the parents walked as the game's count of a
        // type walks them).
        // (The controls the build can land, where its fight landed none - a
        // window that pressed nothing plays the chain alone.)
        const runesHeld = new Set(ev.rotation?.runes ?? []);
        const statusesOf = (r) => [...new Set([
          ...(cc?.windows ?? []).map((w) => ({ status: w.status, types: w.types ?? [] })),
          ...entries.flatMap((e) => engine.plan.crowdControlOf(e.via ?? String(e.prof.id).split('#')[0], { rank, runes: runesHeld })
            .map((c) => ({ status: c.status, types: c.types ?? [] }))),
        ].filter((w) => w.status && (!r.ccType || engine.statusTypesUp(w.types).includes(r.ccType))).map((w) => w.status))];
        for (const r of cc?.hits ? readers : []) {
          const lines = Object.entries(cc.hits)
            .filter(([id, h]) => (r.lines ? r.lines.includes(id) : true) && inLedger.has(String(id).split('#')[0]) && h.hits > 0)
            .map(([id, h]) => ({ id, name: nameOf(String(id).split('#')[0]), hits: h.hits, under: r.ccType ? (h.byType?.[r.ccType] ?? 0) : h.any }));
          if (!lines.length) continue;
          const sts = statusesOf(r);
          let got = null;
          if (sts.length) {
            try { got = await statusHits(capturePath, { source: character, target: wantArchetype, windows, statuses: sts, on: 'target' }); } catch { got = null; }
          }
          // The foe the model's fight stood on: what it refuses of a cast's
          // own control does not stand (skills.mjs refusalOf, the game's
          // canReceiveStatus), and the fight's own reader (`ccOwn`) is asked
          // with that say - so this is too.
          const foe = ev.target ?? verifyTarget;
          const refused = (c) => engine.plan.refusalOf(c.status, foe);
          for (const x of lines) {
            const row = String(x.id).split('#')[0];
            const w = got?.bySkill?.[row];
            x.window = w ? { hits: w.hits, under: w.any } : null;
            // A cast whose own hits land inside the control it applies is
            // priced inside it by the one reader of its own (`ccOwn`), not by
            // a window the fight held: said apart, not counted as outside.
            // For a reader that asks for one type, a control of that type -
            // and one whose own control this target refuses (a stun on a unit
            // that carries NoStun) is not: its count is the fight's, and the
            // refusal is said.
            const ccAsk = { rank, runes: runesHeld, type: r.ccType ?? null };
            const ownAny = engine.plan.ownCrowdControlOf(row, ccAsk);
            const ownAt = engine.plan.ownCrowdControlOf(row, { ...ccAsk, lands: (c) => !refused(c) });
            x.own = !!ownAt;
            // ...and which steps of it, where only some of its hits land inside
            // it (Blazing Beam's Blast, by the data's step id): null where all do.
            x.ownSteps = ownAt instanceof Set ? [...ownAt] : null;
            x.refused = ownAny && !x.own
              ? [...new Set(engine.plan.crowdControlOf(row, { rank, runes: runesHeld })
                .filter((c) => c.own != null && (!r.ccType || engine.statusTypesUp(c.types ?? []).includes(r.ccType)))
                .map(refused).filter(Boolean))].join(', ') || null
              : null;
          }
          stateMixes.push({ kind: 'control', id: r.id, name: r.name, ccType: r.ccType, statuses: sts, lines });
        }
      }
      // The side perks, when the window holds a base attack for them to ride
      // (BaseSkill.isBasicAttack@6152: skill types Attack..Attack4).
      const skillTypes = engine.cdb.enumValues('skill', 'type');
      const isBasic = (id) => /^Attack[234]?$/.test(skillTypes[engine.cdb.byId('skill').get(id)?.type] ?? '');
      const side = ev.sidePerks;
      if (side?.perks?.length && [...inLedger].some(isBasic)) {
        stateMixes.push({
          kind: 'side', amount: side.perks.reduce((n, p) => n + p.damage, 0), fraction: side.fraction,
          weapons: side.perks.map((p) => {
            const item = engine.cat.itemById.get(built.loadout.gear[p.slot]?.item);
            return { slot: p.slot, id: item?.id ?? null, name: item?.name ?? item?.id ?? p.slot, amount: p.damage };
          }),
        });
      }
    }
    // The difficulty warning is about which ROWS a window at MaxLevel reads, so
    // it stands while the model is priced at the logged level - also when a
    // --target-level says that same level, which answers where and not which.
    const undecidedNote = priced.difficulty && (targetLevel == null || targetLevel === priced.level) ? priced.note : null;
    // WHICH BUILD THE WINDOW WAS PRICED WITH, and whether the window is one
    // build. `chosen.mixed` is every other snapshot that stands somewhere in
    // a GIVEN window and differs; on the default path the window is the
    // chosen snapshot's own span and nothing else can stand in it.
    const snapFacts = buildSnap ? {
      index: snap.index ?? null, of: snaps.snapshots.length, ts: snap.ts, until: snap.until ?? null,
      how: chosen.how ?? 'most evidence', note: chosen.note ?? null,
      // The build standing when the window opens, when that is not the one
      // priced (a --snapshot that names another).
      standing: (() => {
        if (!asked.windows || windows[0].from == null) return null;
        const at = snapshotAt(snaps.snapshots, windows[0].from);
        return at && at !== snap ? { index: at.index, ts: at.ts, differs: differ(snap, at) } : null;
      })(),
    } : null;
    const mixed = buildSnap ? (chosen.mixed ?? []) : [];
    const mixedNote = mixed.length
      ? 'THIS WINDOW MIXES BUILDS. It is priced with snapshot #' + snap.index + '; inside it the character also stood as:\n'
        + mixed.map((m) => `  #${m.index}, ${m.until != null && m.ts <= (windows[0].from ?? -Infinity) ? 'until' : 'from'} `
          + `${stamp(m.until != null && m.ts <= (windows[0].from ?? -Infinity) ? m.until : m.ts)}: ${m.differs.join('; ')}`).join('\n')
        + '\nEvery row dealt under another build is evidence about that build, not about this ledger\'s model. '
        + 'Narrow the window (--since / --until) to one of them, or name the build with --snapshot.'
      : null;
    // WHETHER THE WINDOW IS ONE FIGHT. The ledger with no window flag reads a
    // snapshot's whole span, and on a capture recorded block by block that
    // span is many things at once: the 2026-10-13 Warrior's is 6,716 seconds
    // of chain-only blocks, lone presses, a held skill at three charge
    // levels and a rotation, and its ledger printed Rampage +41.9%, Surging
    // Force +21.3% and the base attacks +8..12% with nothing saying why.
    // Block by block the same model reads Rampage at full charge 852.5
    // against a logged 853, Surging Force pressed alone 155.5 against 154,
    // an ordinary swing of the chain 112.3 against 108-113. The model plays
    // ONE fight that presses, whenever it is ready, everything the window
    // pressed anywhere; a swing dealt in a block that pressed nothing is
    // then compared with a swing priced inside Battle Shout.
    //
    // So the window's stretches of play are counted (capture.mjs stretches)
    // and the ledger says when they were not played alike: some press and
    // some do not, or a pressed skill whose own cast puts a timed status on
    // the character was pressed in fewer than half of the stretches that
    // pressed anything. It is a count off the press rows, said with its
    // numbers; it does not try to find the blocks, which no silence marks
    // (the Rogue's basics blocks open four seconds after a rotation).
    let spanFacts = null;
    let spanNote = null;
    {
      const GAP_MS = 30_000;
      let parts = [];
      try { parts = (await stretches(capturePath, { source: character, target: wantArchetype, windows, gapMs: GAP_MS })).stretches; } catch { parts = []; }
      const pressing = parts.filter((x) => Object.keys(x.pressed).length);
      if (parts.length > 1 && pressing.length) {
        const nameOf = (id) => ruleName(engine.cdb, id);
        const buffCasts = new Set((ev.buffs ?? []).filter((b) => b.duration > 0 && b.trigger?.on === 'cast').map((b) => b.from));
        const partial = [...pressed].filter((id) => buffCasts.has(id))
          .map((id) => ({ skill: id, name: nameOf(id), stretches: pressing.filter((x) => x.pressed[id]).length }))
          .filter((x) => x.stretches * 2 < pressing.length);
        const silent = parts.length - pressing.length;
        spanFacts = { stretches: parts.length, pressing: pressing.length, silent, gapMs: GAP_MS, partial, mixed: silent > 0 || partial.length > 0 };
        if (spanFacts.mixed) {
          spanNote = `THIS WINDOW IS NOT ONE FIGHT. It holds ${parts.length} stretches of play (split at ${GAP_MS / 1000}s without a hit or a press): `
            + `${pressing.length} press something${silent ? `, ${silent} press nothing` : ''}`
            + (partial.length ? `; ${partial.map((x) => `${x.name} was pressed in ${x.stretches} of the ${pressing.length}`).join(', ')}` : '') + '.\n'
            + (authoredPolicy ? 'The model plays one fight, by the rotation it was given.'
              : searchedOrder?.kept ? 'The model plays one fight, by the order the search found over everything the window pressed anywhere.'
              : divergence ? 'The model replays one recorded sequence, as one fight.'
                : 'The model plays one fight that presses, whenever it is ready, everything the window pressed anywhere.')
            + ' PER-HIT below\n'
            + 'therefore mixes states - such as a swing inside a buff and one outside it, a held skill\'s charge levels, an armed\n'
            + 'press and a plain one - and a delta there is the mix before it is a formula. Take one stretch with --since / --until\n'
            + 'or --window (--snapshots lists the builds and their spans), and read it with --split.';
        }
      }
    }
    // WHAT A PRESSED SELF-BUFF STOOD AT, on both sides. The model's fight
    // presses a self-buff whenever it is ready; the window may have pressed
    // it a handful of times in an hour of blocks. Each status a press of the
    // model's fight put up on the character (sim.mjs `selfBuffs`) is named
    // with the share of the window's hits it stood at in the capture
    // (capture.mjs `statusHits`) beside the share of the model's fight it
    // stood: a buff the fight holds far longer than the window did prices
    // every line it rides above the rows by that mix, before any formula.
    // A buff its script swaps for a twin on a roll (`twins`: Mystic
    // Empowerment with Cosmic Singularity) stood at a hit under either id,
    // and is counted once there, as one buff.
    let selfBuffFacts = [];
    {
      const held = (ev.throughput?.selfBuffs ?? []).filter((b) => b.seconds > 0);
      if (held.length) {
        let got = null;
        try {
          got = await statusHits(capturePath, { source: character, target: wantArchetype, windows,
            groups: Object.fromEntries(held.map((b) => [b.status, [b.status, ...(b.twins ?? [])]])) });
        } catch { got = null; }
        const nameOf = (id) => ruleName(engine.cdb, id);
        if (got?.hits > 0) {
          selfBuffFacts = held.map((b) => ({
            status: b.status, name: nameOf(b.status) === b.status ? (b.name ?? b.status) : nameOf(b.status),
            ...(b.twins?.length ? { twins: b.twins } : {}),
            from: b.from, fromName: b.from ? nameOf(b.from) : null,
            hits: got.groups[b.status]?.hits ?? 0, of: got.hits, applications: got.groups[b.status]?.applications ?? 0,
            refreshes: got.groups[b.status]?.refreshes ?? 0,
            capture: (got.groups[b.status]?.hits ?? 0) / got.hits, model: b.uptime,
          }));
        }
      }
    }
    const pct1 = (x) => `${(100 * x).toFixed(1)}%`;
    const selfBuffNote = selfBuffFacts.length
      ? 'PRESSED SELF-BUFFS, the window against the model\'s fight: '
        + selfBuffFacts.map((b) => `${b.name} stood at ${pct1(b.capture)} of the window's hits (${b.hits} of ${b.of}, `
          + `${b.applications} application${b.applications === 1 ? '' : 's'}) and ${pct1(b.model)} of the model's fight`).join('; ')
        + '.' + (selfBuffFacts.some((b) => b.model > b.capture * 1.5 + 0.02)
          ? ' Where the fight holds a buff longer than the window did, every line it rides reads above the rows by that mix.' : '')
      : null;
    // THE WINDOW THE TALENTS OPEN (sim.mjs `selfWindow`: Enraged), as the
    // model's fight played it - what put it up and how often, its stretches,
    // its own loop's points and its gains', its proc and the proc's spends -
    // for the capture's own status rows to be held against (the line above
    // gives the share of the window's hits it stood at, and its lives).
    const winFacts = ev.throughput?.selfWindow ?? null;
    const winNote = winFacts ? (() => {
      const nm = (id) => ruleName(engine.cdb, id);
      const n1 = (x) => String(+x.toFixed(1));
      // The capture's own count of its applications (status_on and
      // status_refresh rows, `statusHits`), from the line above.
      const live = selfBuffFacts.find((b) => b.status === winFacts.status);
      return `${winFacts.name.toUpperCase()}, a window the talents open, in the model's fight: up ${n1(winFacts.upSeconds)}s `
        + `(${pct1(winFacts.share)}), ${n1(winFacts.applied)} lives and ${n1(winFacts.refreshed)} refreshes`
        + (live ? ` (the window: ${live.applications} lives and ${live.refreshes} refreshes)` : '') + ' - '
        + winFacts.by.map((b) => `${nm(b.from)} ${n1(b.on + b.refresh)}`).join(', ')
        + (winFacts.refusedUses > 0 ? `, counting ${n1(winFacts.refusedUses)} presses the replay refused as not ready as the uses they were` : '')
        + `; stretched ${n1(winFacts.extended)} times (+${n1(winFacts.extendedBy)}s)`
        + (winFacts.tickAtb ? `; its own loop paid ${n1(winFacts.tickPaid)} ${winFacts.tickAtb}` : '')
        + winFacts.gainPaid.map((g) => `, ${nm(g.from)} ${n1(g.paid)}`).join('')
        + (winFacts.procs > 0 ? `; ${nm(winFacts.procFrom)} played ${n1(winFacts.procs)} times, and its stacks were spent ${n1(winFacts.spends)} times` : '')
        + ((winFacts.pairs ?? []).length ? `; ${winFacts.pairsFrom}'s sort put up ${winFacts.pairs.map((p) => `${p.status.replace(/^.*_Status_/, '')} ${n1(p.n)}`).join(', ')}` : '')
        + '. Every number in it is the mean of the timelines played.'
        + (live && winFacts.share < live.capture - 0.05
          ? ' It stood less of the model\'s fight than of the window\'s hits - the one a share of the clock, the other of the hits, and a use '
            + 'the game made that the model never plays is one its counter never heard - and every line it rides reads below the rows by that mix.' : '');
    })() : null;
    // THE SAME BUILD, WRITTEN AGAIN. The probe writes a snapshot at every
    // login as well as at every change, so the span of the snapshot chosen
    // above can stop where the same build goes on: the Warrior's second
    // session is snapshot #2, "the same build as #1", and its 178 rows were
    // in no ledger that did not ask for them. The window is not widened -
    // what a snapshot's span means stays one thing - but the ledger says
    // which neighbours are the same build, what they hold, and how to read
    // them together.
    let sameBuild = [];
    if (buildSnap && window?.fromSnapshot) {
      const all = snaps.snapshots;
      const at = all.indexOf(snap);
      for (let i = at + 1; i < all.length && differ(snap, all[i]).length === 0; i++) sameBuild.push(all[i]);
      for (let i = at - 1; i >= 0 && differ(snap, all[i]).length === 0; i--) sameBuild.unshift(all[i]);
      sameBuild = sameBuild.map((x) => ({ index: x.index, ts: x.ts, until: x.until ?? null, events: x.events, onTarget: evidence(x) }));
    }
    // Other players on the same target instances, inside the window.
    const foreign = cap.foreign ?? [];
    const foreignNote = foreign.length
      ? `${foreign.reduce((n, x) => n + x.hits, 0).toLocaleString()} hits by ${foreign.length} other player${foreign.length > 1 ? 's' : ''} `
        + `landed on the same target${wantArchetype ? '' : 's'} inside this window (`
        + foreign.slice(0, 4).map((x) => `${x.source} ${x.hits}`).join(', ') + (foreign.length > 4 ? ', ...' : '')
        + '). Their rows are not in the ledger; whatever they put on the target was there for these hits.'
      : null;
    // THE BAR (verify.mjs judgeLines): each line with both sides held to the
    // per-hit band with its confidence interval - exactly, to the log's
    // rounding, where the model says the line rolls nothing and the window
    // shows it one value a half - and the window as a whole. A base attack
    // rolls, by the constant the fight rolls it by - which rows roll is read
    // by skill.type INDEX, as the bytecode reads it, off the INSTALLED
    // bytecode's getEffectRange at run time (verify.mjs rollingTypes; unread,
    // no line is held exactly, and the BAR says why).
    // And only a window this ledger can judge is judged: one recorded on this
    // build (era), played as one fight (spanFacts) and under one build (the
    // snapshots standing inside it) - otherwise its verdict is 'unjudged',
    // with what it would read.
    // And THE SIZE A WINDOW OF ITS SHAPE NEEDS (verify.mjs metAtOf): its own
    // lines drawn as a model exactly right would have the game deal them, at
    // a handful of sizes, judged alike - the count a session of this shape
    // plans for, beside `more` (which reads the window's own points).
    const accuracy = (() => {
      const range = engine.cdb.byId('constant').get('WeaponAttack_RandomRange')?.v?.float;
      let rolling;
      try { rolling = rollingTypes(readHlb(requireBoot(args._))); } catch (e) { rolling = { indices: null, why: `the installed bytecode could not be read (${e.message})` }; }
      const rolls = rollsByType(engine.cdb, rolling.indices);
      const rollRange = Number.isFinite(range) ? range : 0;
      const judged = judgeLines(cmp, {
        bar: barBand, confidence: ACCURACY_BAR.confidence,
        rolls, rolling,
        rollRange,
        window: {
          onThisBuild: era.onThisBuild, mixed: !!spanFacts?.mixed, stretches: spanFacts?.stretches ?? 1, builds: mixed.map((m) => m.index),
          // Who played the model's fight: the window's own presses replayed,
          // nothing pressed (the chain alone - and the gear-swap protocol's
          // windows), or a rotation of the model's own (the default with
          // presses, an authored rotation, a log that writes no press row).
          played: authoredPolicy ? 'model' : divergence ? 'replayed' : nothingPressed ? 'none' : 'model',
          pressesLogged: pressed.size > 0 || nothingPressed,
        },
      });
      judged.metAt = judged.perHit ? metAtOf(cmp, { bar: barBand, confidence: ACCURACY_BAR.confidence, rolls, rollRange }) : null;
      return judged;
    })();
    const lineBar = new Map(accuracy.lines.map((l) => [l.id, l]));
    for (const r of cmp.rows) if (lineBar.has(r.id)) r.bar = lineBar.get(r.id);
    // THE SHEET, checked against the game's own arithmetic (verify.mjs
    // sheetCheck) - computed here, once, for the JSON and for the text. A
    // status skill's affix row is combat state and stays out of both sides;
    // a row the game's data authors with no target (a bag's
    // InventorySize_Flat: authoredNoTarget) is named apart from the rows on a
    // target the data does not explain; a row of a kind the bake does not
    // take as flat is in no sum, and its attribute is not compared (notFlat).
    const sheet = built.affixes?.length ? (() => {
      const skillRows = engine.cat.cdb.byId('skill');
      const natures = engine.cat.cdb.enumValues('skill', 'nature');
      return sheetCheck({
        affixes: built.affixes, base: engine.baseStatsFor(built.unit, built.level), model: ev.sheet,
        attrs: engine.ctx.attrTable?.attrs ?? [],
        isStatus: (a) => {
          const s = /^ESkill:(.+)$/.exec(String(a.source ?? ''));
          const row = s ? skillRows.get(s[1]) : null;
          return row != null && natures[row.nature] === 'Status';
        },
        authored: authoredNoTarget(engine.cat.cdb),
        kindOf: (id) => engine.ctx.affix.kindOf(id),
      });
    })() : null;
    // The weapon skills the build holds that a rank decides, and the line
    // that says which rank they were priced at (rankFacts, at the top).
    let rankHeld = [];
    try { rankHeld = heldRankable(engine, built.loadout).map((h) => h.skill); } catch { rankHeld = []; }
    const rankSource = imported ? `${imported.path}` : buildSnap ? 'the snapshot' : combatLog ? 'the combat log' : 'the modkit dump';
    // What the snapshot carries that this bench does not read (capture.mjs
    // snapshots: a row kind, or a key or column of a known kind's row, a
    // newer probe adds is counted, never dropped) - a rank among them would
    // be one nothing read, so the rank line never says "records no rank"
    // beside one. `fields`: kind -> key or column -> rows, set only when a
    // row carries one.
    const snapFields = buildSnap ? unreadFields(snap) : {};
    const snapshotUnread = buildSnap && (Object.keys(snap.unread ?? {}).length || Object.keys(snap.unreadGearKeys ?? {}).length || Object.keys(snapFields).length)
      ? { kinds: { ...(snap.unread ?? {}) }, gearKeys: { ...(snap.unreadGearKeys ?? {}) }, ...(Object.keys(snapFields).length ? { fields: snapFields } : {}) } : null;
    // (The kinds, then each field of a row it reads - 'snap_wskill rank' -
    // as the rank gap names them: inventory.mjs unreadNamed.)
    const unreadKinds = buildSnap ? Object.entries(unreadNamed(snap)) : [];
    const weaponRanks = engine.opts.weaponRanks ?? {};
    const pinnedHeld = rankHeld.filter((id) => weaponRanks[id] != null);
    const typedPins = new Set((args.repeated['weapon-rank'] ?? []).length ? Object.keys(weaponRanksOf(engine, args.repeated['weapon-rank'])) : []);
    const rankNote = !rankHeld.length ? null
      : rankFacts.from === 'snapshot'
        ? `rank: the ${rankHeld.length} weapon skill${rankHeld.length === 1 ? '' : 's'} this build holds ${rankHeld.length === 1 ? 'is' : 'are'} priced at the rank${rankHeld.length === 1 ? '' : 's'} the snapshot records `
          + `(${rankHeld.map((id) => `${id} ${weaponRanks[id] ?? rankFacts.value}${typedPins.has(id) ? ' by --weapon-rank' : buildSnap.weaponRanks[id] == null ? ', none recorded' : ''}`).join(', ')}), of ${rankFacts.max}`
          + ' - a skill the snapshot records no rank for is rank 1 (Progress.getWeaponSkillRank answers 1 for a skill with no entry)'
      : `rank: the ${rankHeld.length} weapon skill${rankHeld.length === 1 ? '' : 's'} this build holds ${rankHeld.length === 1 ? 'is' : 'are'} priced at rank ${rankFacts.value} of ${rankFacts.max}`
        + (rankFacts.from === 'flag' ? ' (--rank)'
          : rankFacts.from === 'sheet' ? `, as ${imported.path} records it`
            : rankFacts.from === 'build' ? ', the --build file\'s'
              : `, the bench's default - ${rankSource} holds no rank in a field this bench reads`
                + (unreadKinds.length ? `; it carries what this bench does not read (${unreadKinds.map(([k, n]) => `${k} ${n}`).join(', ')}), and none of it was read as evidence` : '')
                + ', and a weapon skill this character holds no rank for is rank 1 (Progress.getWeaponSkillRank answers 1 for a skill with no entry, and Progress.getSkillRank raises it to a reputation\'s rank)'
                + ' and reads high by whatever its rank gates - ranks are kept per skill, so a bought copy of a weapon keeps the ranks its skills already hold; --rank <n> prices another')
        + (pinnedHeld.length ? `; of them, ${pinnedHeld.map((id) => `${id} at rank ${weaponRanks[id]}`).join(', ')} by --weapon-rank`
          + ' (the game keeps a rank per skill, and what a skill lays takes its rank)' : '');
    // EACH WORN PIECE against the snapshot's own rows (verify.mjs pieceCheck):
    // its level, its item level and its bake - only a capture snapshot logs
    // them. And WHETHER THERE WAS A FIGHT: a snapshot whose span holds no
    // damage row (an equip change, a login) is judged on its sheet and its
    // pieces alone, and the empty damage table is not printed.
    let pieces = null;
    if (buildSnap) {
      try {
        pieces = pieceCheck({
          cat: engine.cat, loadout: built.loadout, placed: built.placed, gear: snap.gear ?? [], affixes: snap.affixes ?? [],
          aptitude: classOf(engine.cat, built.loadout).aptitude, charLevel: built.level,
        });
      } catch (e) {
        // Said, not dropped: the piece check is a judgement too.
        pieces = { pieces: null, error: e.message };
      }
    }
    // WHAT NEITHER CHECK READS, named in the gaps as unread fields are: affix
    // rows on a target that is not an attribute which the game's data does
    // not explain (sheetCheck `otherTargets[].open` - a target kind a patch
    // adds; a row the data authors with no target, a bag's, is no gap), and a
    // piece's rows on an attribute of a kind that is not flat (pieceCheck
    // `notFlat`, in no bake - and in no SHEET sum: sheetCheck leaves out the
    // attribute each stands on). Each is in the JSON and printed beside its
    // check as well; `affixGaps` holds these two, printed under their own
    // consequence (printGaps).
    const affixIds = (ids) => Object.entries(ids).map(([id, n]) => `${id} ${n}`).join(', ');
    const affixOpen = Object.entries(sheet?.otherTargets ?? {}).filter(([, x]) => x.open?.rows > 0);
    const affixGaps = new Set();
    if (affixOpen.length) {
      affixGaps.add(`the snapshot carries affix rows on targets that are not attributes, which no check here reads and the game's data does not explain: ${affixOpen.map(([k, x]) => `${k} (${x.open.rows}: ${affixIds(x.open.ids)})`).join(', ')}`
        + ' - nothing in them reached the sheet or the pieces');
    }
    if (pieces?.notFlat?.rows) {
      affixGaps.add(`${pieces.notFlat.rows} affix row${pieces.notFlat.rows === 1 ? '' : 's'} a piece applied ${pieces.notFlat.rows === 1 ? 'is' : 'are'} of a kind the affix sheet does not call flat, `
        + `in no piece's bake and in no SHEET sum (the attribute it stands on is not compared): ${affixIds(pieces.notFlat.ids)}`);
    }
    built.gaps.push(...affixGaps);
    const noFight = cap.matched === 0;
    // Why there is none: only a capture snapshot (probe v3 on) logs the
    // game's affix rows.
    const sheetReason = sheet ? null
      : imported ? `${imported.path} is a character sheet, which carries no affix rows - only a capture snapshot logs the game's own arithmetic`
        : buildSnap ? 'the snapshot carries no affix rows - a probe older than v3'
          : 'the modkit dump carries no affix rows - only a capture snapshot logs the game\'s own arithmetic';
    // THE LEDGER AS DATA. A bare --json prints it instead of the text; --json
    // <file> writes it there and the text is printed as well (it used to be
    // printed to stdout whatever the value, and no file was ever written).
    if (args.flags.json != null) {
      const ledger = {
        // The bench and the game data the model was priced on: two ledgers
        // are compared (--pair) only on the same.
        game: { version: VERSION, cdbSha: engine.meta.cdbSha, bootSha: engine.meta.bootSha },
        character, unit: built.unit, level: built.level,
        capture: capturePath, since, until, windows, window, gaps: built.gaps,
        // ...of which `gapsInHits` are the affix rows no check reads (the
        // sheet's open otherTargets; the pieces' notFlat, in no bake and in
        // no SHEET sum): the game applied them all the same, so one that
        // bears on damage is in the window's hits and moves PER-HIT, not
        // MISSING - the text's own sentence. A window with no fight
        // (`noFight`) has no hit for them to move: they are what a fight
        // under this snapshot would carry.
        gapsInHits: [...affixGaps],
        // Where the build came from: 'import' (--import, with its file and
        // the shape it was read as), the capture's 'snapshot' or the modkit
        // 'dump'.
        build: imported ? { from: 'import', file: imported.path, format: imported.imported.format } : { from: snap ? 'snapshot' : 'dump' },
        // A combat log as the capture: its dialect, the name its character
        // is written under, the difficulty its header names (null: none) and
        // what the ledger made of that.
        combatLog: combatLog ? {
          dialect: combatLog.dialect, handle: combatLog.handle, difficulty: combatLog.stats.encounter.difficulty,
          note: fromLog.note, pricedByLog: fromLog.priceAs != null,
          // The log's own level for its character, when the build's is another.
          levelNote: logLevelNote,
          // What its reader said of it (logFindings): the problems it named
          // (rows skipped or read against no target, a recorder's gap ...)
          // and the notes the ledger stands on (an estimated start, what a
          // Wink file cannot hold, hits with no affinity or target level).
          problems: logSaid.problems, notes: logSaid.notes,
          // Whether it records its character's presses (false: the model
          // played its own rotation), whether its header or dialect said so,
          // the pools it carries a value of ('rage', 'spark'), and the line
          // for a gauge it does not carry (the model's fight opened full).
          presses: combatLog.stats.presses, pressesDeclared: combatLog.stats.pressesDeclared, pools: combatLog.stats.pools,
          gaugeNote: logPlay.gauge,
        } : null,
        // The window's stretches of play, and whether they were played alike
        // (`mixed`: some press and some do not, or a buff was pressed in
        // fewer than half of those that press - PER-HIT then mixes states).
        // Null when the window is one stretch, or the log holds no press.
        span: spanFacts,
        // Each self-buff a press of the model's fight put up: the share of
        // the window's hits it stood at in the capture against the share of
        // the model's fight it stood (`capture`, `model`).
        selfBuffs: selfBuffFacts,
        // The window the talents open, as the model's fight played it (sim.mjs `selfWindow`).
        selfWindow: winFacts,
        // Neighbouring snapshots that are the same build as the one whose
        // span is the window, with the rows each holds: not in this ledger.
        sameBuild,
        // The build the window was priced with, how it was chosen, and every
        // other build standing inside a given window (empty: it is one build).
        snapshot: snapFacts, mixedBuilds: mixed,
        // The mechanic pools the snapshot did not carry: how each was filled
        // ('named' with --skills, from the 'rows', or the model's 'default').
        // And the class bar where the build's source did not say it,
        // 'pressed': `kept` what the source recorded, `slotted` the window's
        // class presses put on, `dropped` the presses that did not fit, and
        // `fill` the bar priced (the model's default in what is left).
        pools: poolFacts.map(({ note, ...rest }) => rest),
        // Other players' hits on the same target instances inside the window.
        foreign,
        // What was pressed in the window; `nothingPressed` when the log writes
        // presses and the window holds none (the model then plays the chain alone).
        pressed: [...pressed], nothingPressed,
        // ...and no base attack either: there is nothing in the window for
        // the model to play, and its fight is empty.
        nothingToPlay,
        // What stood when a no-press window opened, when rows in it were
        // CARRIED IN from before (null otherwise): the character's last
        // press, and the statuses it had applied that were still up.
        opening,
        // No hit of the build's base-attack chain in the window: the model
        // stood still between presses.
        holdChain: holdChain || nothingToPlay,
        // The frame rate priced, and the Free states the window's rows show
        // (their mean is the frame verify prices at when --fps is not given;
        // `seen.sitting`'s, when the window holds too few). `from` says which
        // it was: capture, sitting, given (--fps), saved (the rate the --build
        // or --import envelope was saved at) or default; a combat log holds
        // no Free state, so it is never capture or sitting.
        frame: { fps: engine.combat.clock.fps, seen: frameSeen, from: frameFrom },
        // ...and what was priced as down for it: every timed status on the
        // character that is not a pressed skill's own - a swing's, and also
        // a proc's or a conduit's (bench audit, "with the chain held").
        heldDown,
        // What the build holds that a hit can find in two states, as far as
        // the model knows: a use rider with the ledger's lines that can spend
        // it (`spent` of `presses` in the model's own fight), a buff priced
        // at its mean stack count. A PER-HIT delta on such a line is the mix
        // before it is a formula.
        stateMixes,
        // --replay: the recorded presses as the RETURNED fight played them
        // (verify.mjs replaySchedule) - how many of `total` it `replayed`,
        // refused as `notReady`, did not know, pressed more than a second
        // late - over a fight of `fight` seconds, the last of `fights` the
        // evaluation played. Null without the flag, or with nothing pressed.
        // `opens`: the second the recorded sitting's first skill state opened,
        // until which the replayed fight stands still (null: the log does not
        // say, and it moves from its first second).
        // `opensFrom`: what said so - 'state' (a skill start), or, in a combat
        // log that writes none, its first 'press' or base-attack 'hit'.
        replay: divergence ? { ...divergence, fight: fightLen, opens: replayOpens, opensFrom: replayOpensFrom } : null,
        // The gauge pool at the opening of a given window, where the log says.
        poolStart,
        // A status caught off a throw, as the window played it (verify.mjs
        // catchVolleyShares: each status's throws cast, catches, volleys and
        // hits on the target, and the pooled shares), and the shares the
        // model was priced at (`priced`; a share given as a flag is not
        // the window's). Null where the window threw none.
        catchVolleys: cvRead,
        // The points a spender found, read off its per-point status (null:
        // none to read), and the hold the free fight was played at to spend
        // as many (`held`: null when pressing whenever ready came nearest).
        points: pointsRead, held: heldFor,
        // --search-rotation: the order found, what it and the free fight
        // scored, and whether it was `kept`.
        searched: searchedOrder,
        // A window of many instances: the statistic of their time in play
        // the fight was priced at, and its length.
        instanceSpan: perInstance ? null : instanceFight,
        // ...or each of its instances a fight of its own, its presses
        // replayed (`instances`, `stretches`, `presses`, their `seconds`, the
        // presses `dropped`, and whether --boss-fight `asked`): null where
        // the window was priced otherwise.
        perInstance,
        // ...and, for a replay, when the target stood within reach of each area
        // that follows the hero: what it was read from and how that agrees
        // with the area's own rows (`readReachOf`), or null.
        reach: reachSaid,
        // Which build the window was recorded on: true, false, or null when
        // it cannot be told - and the sentence that says why.
        captureEra: {
          onThisBuild: era.onThisBuild, reason: era.reason, from: era.from, to: era.to,
          probe: era.probe, sessions: era.sessions, boot: era.boot,
          // The build a v15+ session row names, in words (null before v15).
          captureBuild: era.captureBuild ?? null,
        },
        // What the rows are hits on, what the model stood on and at which
        // level - with the levels the capture itself logged for those rows.
        target: {
          filter: wantArchetype, pricedAs: priced.name, pricedLabel, note: priced.difficulty ? undecidedNote : priced.note,
          // No --target was given and the window's rows named the filter
          // (verify.mjs inferTarget): `inferredFrom` says how, `otherUnits`
          // the rows on other units that were left out (a combat log's boss
          // among several), `noUnit` the rows that name no unit (left out
          // too). False when --target named it, or nothing did. `noUnit` is
          // null where --target or --price-as named the unit: not counted,
          // since no row off it was read (a combat log's own count of such
          // rows is in combatLog.problems).
          inferred: !!targetInferred, inferredFrom: targetInferred?.why ?? null, otherUnits: targetInferred?.leftOut ?? [], noUnit: noUnitRows,
          // Which INSTANCES of the unit the rows are on: the one named
          // (`--target <unit>#<n>`: 'named'), the one being fought at each
          // moment ('followed'), or every one ('all': --all-instances, a
          // model of several targets, or no unit asked for) - and the rows
          // of the character's on the unit's other instances that this left
          // out of every figure in the ledger, per instance.
          instances: wantInstance ? 'named' : followInstance ? 'followed' : 'all',
          read: cap.instances, leftOut: cap.leftOut,
          // 'veteran-or-heroic' when the window stood at MaxLevel, the two
          // difficulties are different targets for this unit and nothing
          // says which it was (the note says what each costs); else null.
          difficulty: undecidedNote ? priced.difficulty : null,
          // What the unit's own casts in the window said of the difficulty
          // ({ said: 'heroic' | 'not', casts: [{ id, name, rows }] }: a skill
          // the game gives it only in Heroic, or only outside it), where they
          // said one thing; else null. With --price-as, a mode on the name or
          // a combat log's own difficulty, the caller's answer stood instead.
          difficultyFrom: priced.fromCasts ?? null,
          level: verifyTarget?.spawnLevel ?? null,
          levelNote: targetLevel == null ? priced.levelNote : null,
          loggedLevels: cap.targetLevels,
        },
        // THE SHEET against the game's own affix arithmetic (verify.mjs
        // sheetCheck): every attribute compared - the text prints ten that
        // are off at most - and what was left out and why (`otherTargets`:
        // the rows on a target that is not an attribute, by its kind, split
        // into `open` - the data does not explain them, a gap - and
        // `authored` - the game's data gives them no target, a bag's); null,
        // with `sheetReason`, when the build carries no affix row to check.
        sheet, sheetReason,
        // EACH WORN PIECE (verify.mjs pieceCheck), for a build read off a
        // snapshot: what it logged (level, item level, rarity, Flawless,
        // stars), the level the bench gives it unpinned, the item level the
        // game records on it (`model.iLevel`) beside the one its bake is made
        // at (`model.bakeILevel`: stars, Flawless, sockets), and its bake
        // against its own affix rows - each with whether they agree (null:
        // the snapshot does not say).
        // Null for an import, a dump or a combat log, which log none.
        // `piecesNotFlat`: the pieces' rows of a kind that is not flat, in
        // no bake - { rows, ids: { <affix id>: rows } } (null: no pieces
        // checked). The rows on a target that is not an attribute are the
        // sheet's `otherTargets`.
        pieces: pieces?.pieces ?? null, piecesNotFlat: pieces?.notFlat ?? null, ...(pieces?.error ? { piecesError: pieces.error } : {}),
        // No damage row in the window: the judgement is the sheet's and the
        // pieces' alone (the text prints no damage table).
        noFight,
        // THE BAR (verify.mjs judgeLines): the band and confidence it was
        // held to (provisional while ACCURACY_BAR is), every priced hit
        // together with its interval and how many more hits would settle
        // it, MISSING against the band, PHANTOM, how many lines are met /
        // off / unsettled, the window's verdict and why - and `metAt`, the
        // size a window of its shape needs to read met on a model exactly
        // right (verify.mjs metAtOf; null where nothing is priced). Each row
        // carries its own as `bar`.
        accuracy: { ...accuracy, lines: undefined },
        // What the build's source could not give, said as the text says it:
        // snapshots of the character that carry no gear (the dump stood in),
        // and runes read off the jobs dump, which lists what is known.
        snapshotNote: snapNote, runeNote,
        // The weapon-skill rank priced, of the most there is, and where it
        // came from: 'flag' (--rank), 'sheet' (the imported sheet records
        // it), 'build' (a --build file) or 'default' (no field this bench
        // reads holds one); the weapon skills of the build it decides (none:
        // it decides nothing here); and, on the default, what the snapshot
        // carries that nothing read (`unread`: its row kinds, then each field
        // of a row it reads, as 'snap_wskill rank'), which may hold one.
        // `weaponRanks`: the skills --weapon-rank (or the --build file) prices
        // at their own rank instead, skill id -> rank, where any are.
        rank: { ...rankFacts, held: rankHeld, ...(rankFacts.from === 'default' ? { unread: unreadKinds.map(([k]) => k) } : {}),
          ...(Object.keys(weaponRanks).length ? { weaponRanks: { ...weaponRanks } } : {}),
          // (v21: the ranks the snapshot records, and each weapon's kills.)
          ...(buildSnap?.weaponRanks ? { recorded: { ...buildSnap.weaponRanks } } : {}),
          ...(buildSnap?.weaponExp ? { kills: { ...buildSnap.weaponExp } } : {}) },
        // What the snapshot carries that this bench does not read: its row
        // kinds, its gear rows' keys, and (`fields`, only when there is one)
        // every key or column of a row of a known kind, each with how many
        // rows (null: it carries none, or the build is not a snapshot's) - a
        // newer probe's rows and fields, for the model work to read.
        snapshotUnread,
        // The fight the model played, in seconds, and what it dealt a second.
        // The capture's side of that - its damage per second over its time
        // in play, and the model's over the capture's - is `totals.rate`.
        modelSeconds: clocks.modelSeconds,
        // (...and the model's own fight, which a window's rate may not be read on.)
        fightSeconds: ownSeconds,
        modelDps: ev.throughput.dps, ...cmp,
      };
      if (args.flags.json === true) { console.log(JSON.stringify(ledger, null, 2)); return; }
      writeFileSync(args.flags.json, JSON.stringify(ledger, null, 2));
    }

    console.log(f.header(engine, VERSION) + '\n');
    console.log(f.bold(`${character} - ${built.unit} ${built.level}`) + f.dim(
      `  ${built.placed.length} slots from ${imported ? `the imported sheet ${imported.path}` : snap ? 'the capture\'s own snapshot' : 'the modkit dump'}`));
    const eraNote = eraWarning(era);
    if (eraNote) console.log(f.warn(eraNote));
    else console.log(f.dim(`capture: ${era.reason}`));
    if (priced.note && (!priced.difficulty || undecidedNote)) console.log(f.warn(priced.note));
    // What the log said about the difficulty, when it did not price it.
    if (fromLog.note && !fromLog.priceAs) console.log(f.dim(fromLog.note));
    if (logLevelNote) console.log(f.warn(logLevelNote));
    for (const p of logSaid?.problems ?? []) console.log(f.warn(`log: ${p}`));
    for (const n of logSaid?.notes ?? []) console.log(f.dim(`log: ${n}`));
    console.log(f.dim(`target: capture rows on ${wantInstance ?? wantArchetype ?? 'every target'}`
      + (followInstance ? `, held to the instance being fought${cap.instances.length ? ` (${cap.instances.slice(0, 4).join(', ')}${cap.instances.length > 4 ? ', ...' : ''})` : ''}` : '')
      + `; model priced against ${pricedLabel ?? '(none)'}`));
    if (sideRead) {
      console.log(f.dim(`side: ${Math.round(sideRead.share * 100)}% of the window's ${sideRead.n.toLocaleString()} ordinary swings landed from behind, `
        + `read off the swing roll's two bands over what stood on each; the model is priced at that share`
        + ` (otherwise ${Math.round(sideRead.was * 100)}%, ${sideRead.wasFrom === 'dummy' ? 'your share on a training dummy' : sideRead.wasFrom === 'other' ? 'your share off the dummy' : 'as given'}; --behind-fraction says another)`));
    }
    if (cvRead) {
      const pct = (x) => `${Math.round(x * 100)}%`, given = engine.opts.assume ?? {};
      const caught = cvRead.asked.catchShare ? `${pct(given.catchShare)} caught (--catches)` : `${pct(cvRead.catchShare)} caught`;
      const lands = cvRead.asked.volleyLands ? `${pct(given.volleyLands)} landing (--volley-lands)`
        : cvRead.volleyLands != null ? `${pct(cvRead.volleyLands)} landing` : `${pct(given.volleyLands)} landing (the window threw no volley to read)`;
      for (const x of cvRead.each) {
        console.log(f.dim(`${x.name}: the window cast ${ruleName(engine.cdb, x.from)} ${x.casts.toLocaleString()} times and caught it ${x.catches.toLocaleString()} (${pct(x.catchShare)}${x.by === 'stacks' ? ', read off its stacks: the log holds no hit row of yours' : ''}), `
          + `and threw ${x.volleys.toLocaleString()} volley${x.volleys === 1 ? '' : 's'} of ${x.count}`
          + `${x.volleyLands != null ? `, ${x.hits.toLocaleString()} of their ${(x.volleys * x.count).toLocaleString()} projectiles on the target (${pct(x.volleyLands)})` : ''}`
          + `; the model is priced at ${caught} and ${lands}`
          + `${cvRead.asked.catchShare && cvRead.asked.volleyLands ? '' : `, where a fight with no window takes ${pct(DEFAULT_ASSUME.catchShare)} and ${pct(DEFAULT_ASSUME.volleyLands)} (--catches, --volley-lands)`}`));
      }
    }
    if (pointsRead) {
      const p = pointsRead, nameOf = (id) => ruleName(engine.cdb, id);
      console.log(f.dim(`${p.name}s: the probe writes none on a press. ${nameOf(p.by)} came up on ${p.plays.toLocaleString()} of the window's `
        + `${p.presses.toLocaleString()} ${nameOf(p.spender)} presses (${Math.round(p.chance * 100)}% a point), so they spent at least `
        + `${p.atLeast.toFixed(1)} a press on average${p.rate >= 0.999 ? ' - the most its roll can tell' : ''}; `
        + (heldFor
          ? `the model's fight holds the ${nameOf(p.spender)} until the pool holds ${heldFor.n}, the hold whose spend comes nearest, and spends ${p.model.toFixed(1)}`
            + ` (${heldFor.unheld.toFixed(1)} pressed whenever it is ready; ${heldFor.tried.filter((x) => x.n !== heldFor.n).map((x) => `${x.spent.toFixed(1)} held for ${x.n}`).join(', ')})`
            + `${p.cap != null ? `; the pool holds ${p.cap}` : ''}`
          : `the model's spent ${p.model.toFixed(1)}${p.cap != null ? ` (the pool holds ${p.cap})` : ''}`)));
    }
    if (perInstance) {
      console.log(f.dim(`  the window holds ${perInstance.instances} instance${perInstance.instances === 1 ? '' : 's'} of ${wantArchetype}: its ${perInstance.stretches} stretches of play are one fight of ${perInstance.seconds.toFixed(1)}s `
        + `whose target turns from one instance to the next, the hero's side carried and the target's started over on one she had not fought (her cooldowns ready on it), `
        + `its ${perInstance.presses.toLocaleString()} presses replayed where they were pressed`
        + (perInstance.carried ? ` (${perInstance.carried.toLocaleString()} of them made before any instance was fought, each in the stretch that opened within a break after it)` : '')
        + (perInstance.dropped ? ` (${perInstance.dropped.toLocaleString()} presses filed to its instances that fall in no stretch of play are left out)` : '')
        + `; the chain is swung where the window's ${perInstance.swings.toLocaleString()} link hits on its instances say it was`
        + (perInstance.awayPresses || perInstance.awaySwings ? `; ${perInstance.awayPresses.toLocaleString()} presses and ${perInstance.awaySwings.toLocaleString()} link hits she made at its other units are played for her side alone, their damage and their statuses kept off the target` : '')
        + (perInstance.hookSteps ? `; ${perInstance.hookSteps.toLocaleString()} plays of a step from a hook the fight never raises (a kill) lay their statuses on the target where its rows say they struck it` : '')
        + (perInstance.blocks ? `; ${perInstance.blocks.toLocaleString()} steps a block of hers played strike it where the rows say they did` : '')
        + (perInstance.health ? `, and ${(perInstance.health.below * 100).toFixed(0)}% of the time the target stood under `
          + `${[...new Set(perInstance.health.cuts.map((c) => `${+(c.threshold * 100).toFixed(2)}%`))].join(', ')} health (${[...new Set(perInstance.health.cuts.map((c) => ruleName(engine.cdb, c.row)))].join(', ')}), `
          + 'read off the damage every source dealt it, the instance taken to die at its last row' : '')
        + (perInstance.asked ? ' (--boss-fight)' : ` - ${BOSS_FIGHT.why}`)
        + '; --boss-fight free prices one fight of the median time in play on one instead'));
    } else if (instanceFight) {
      console.log(f.dim(`  the window holds ${instanceFight.instances} instances of ${wantArchetype}, fought one after another: the model is priced as one fight `
        + `of the ${INSTANCE_SPAN.label[instanceFight.stat]} time in play on one, ${instanceFight.seconds.toFixed(1)}s`
        + (instanceFight.asked ? ' (--instance-span)' : ` - ${INSTANCE_SPAN.why}`)
        + ' (--fight <s> says otherwise)'));
    }
    if (searchedOrder) {
      const nameOf = (id) => ruleName(engine.cdb, id);
      const order = searchedOrder.apl.entries.map((e) => nameOf(e.skill) + (condLabel(e.cond) ? ` if ${condLabel(e.cond)}` : '')).join(' > ');
      const scored = `${searchedOrder.score.toFixed(1)} a second against ${searchedOrder.free.toFixed(1)} pressing each whenever it is ready, `
        + `over ${SEARCH_TIMELINES} timelines (${searchedOrder.fights} fights, ${searchedOrder.seconds.toFixed(0)}s, ${searchedOrder.restarts} restart${searchedOrder.restarts === 1 ? '' : 's'})`;
      console.log(f.dim(searchedOrder.kept
        ? `rotation: searched over the window's presses (--search-rotation), the fight plays ${order} - ${scored}`
        : `rotation: the search over the window's presses (--search-rotation) found no order better than pressing each whenever it is ready - ${scored}`));
    }
    if (targetInferred) {
      const lo = targetInferred.leftOut;
      const nu = targetInferred.noUnit;
      // (The rows that name no unit: said in `why` where every other row is
      // on one unit, and here beside a boss's other units.)
      const nuSaid = nu && lo.length ? `, nor the ${nu.toLocaleString()} row${nu === 1 ? '' : 's'} that name${nu === 1 ? 's' : ''} no unit` : '';
      console.log(f.dim(`  no --target was given: ${targetInferred.why}, so the window is read as --target ${wantArchetype}`
        + (lo.length ? `; the rows on ${lo.map((u) => `${u.unit} (${u.rows.toLocaleString()})`).join(', ')} are in no figure below${nuSaid}` : '')));
    }
    if (cap.leftOut.hits > 0) {
      const lo = cap.leftOut;
      console.log(f.warn(`  left out: ${lo.hits.toLocaleString()} hit${lo.hits === 1 ? '' : 's'}, ${Math.round(lo.total).toLocaleString()} damage, that ${character} landed on `
        + `${lo.instances.length} other instance${lo.instances.length === 1 ? '' : 's'} of ${wantArchetype} `
        + `(${lo.instances.slice(0, 4).map((x) => `${x.target} ${x.hits.toLocaleString()} / ${Math.round(x.total).toLocaleString()}`).join(', ')}${lo.instances.length > 4 ? ', ...' : ''})`
        + (wantInstance ? '.' : ' while it was fighting another: a spread, an area.')
        + `\n  The model fights one target and has no line for them; they are in no figure below. --all-instances reads them`
        + (wantInstance ? '.' : `, --target ${wantArchetype}#<n> names one instance outright.`)));
    } else if (wantArchetype && !followInstance && !wantInstance && cap.instances.length > 1) {
      console.log(f.dim(`  the rows are on ${cap.instances.length} instances of ${wantArchetype}, all read`
        + (args.flags['all-instances'] ? ' (--all-instances)' : ` (the model fights ${fightSetup.targets} targets)`)
        + '; a model of one target has a line for one of them.'));
    }
    if (priced.levelNote && targetLevel == null) console.log(f.dim(`  ${priced.levelNote}`));
    if (rankNote) console.log(rankFacts.from === 'default' ? f.warn(rankNote) : f.dim(rankNote));
    if (snapNote) console.log(f.warn(snapNote));
    if (runeNote) console.log(f.warn(runeNote));
    for (const pf of poolFacts) console.log(pf.how === 'default' ? f.warn(pf.note) : f.dim(pf.note));
    if (divergence) {
      console.log(f.dim(`replay: ${divergence.replayed}/${divergence.total} presses replayed over ${(fightLen ?? 0).toFixed(1).replace(/\.0$/, '')}s`
        + (replayOpens > 0 ? `, opening ${replayOpens.toFixed(2)}s in ${replayOpensFrom === 'press' ? `at ${character}'s first press (the log writes no skill start)`
          : replayOpensFrom === 'hit' ? `at ${character}'s first base-attack hit (the log writes no skill start or press before it; the swing began a windup earlier)`
            : 'where the log\'s first skill state does'}` : '')
        + (divergence.beyond ? ` (${divergence.beyond} more were pressed after the fight's end)` : '')
        + (swungAt?.length ? `, the chain swung where the window's ${swungAt.length.toLocaleString()} link hit rows say it was and held between them` : '')
        + (divergence.cut && divergence.cut.kept + divergence.cut.voided > 0
          ? `, ${divergence.cut.kept + divergence.cut.voided} swing${divergence.cut.kept + divergence.cut.voided === 1 ? '' : 's'} cut short by a press that interrupts - ${divergence.cut.voided} before the hit (nothing landed), ${divergence.cut.kept} after it` : '')
        + (divergence.cut?.cast > 0 ? `, ${divergence.cut.cast} cast${divergence.cut.cast === 1 ? '' : 's'} ended after its hit by a press that interrupts it` : '')
        + (divergence.cut?.cancel > 0 ? `, ${divergence.cut.cancel} cast${divergence.cut.cancel === 1 ? '' : 's'} cancelled mid-cast by the next press (what it reached by then dealt)` : '')
        + (divergence.cut?.moved > 0 ? `, ${divergence.cut.moved} cast${divergence.cut.moved === 1 ? '' : 's'} ended where ${character} moved out of ${divergence.cut.moved === 1 ? 'it' : 'them'}, at ${divergence.cut.moved === 1 ? 'its' : 'their'} own end row (what ${divergence.cut.moved === 1 ? 'it' : 'they'} reached by then dealt)` : '')
        + (divergence.away ? `, ${divergence.away} made at another unit than the target played for ${character}'s side alone (their damage and statuses kept off it)` : '')
        + (divergence.golem ? `; ${character}'s summon's ${divergence.golem} cast${divergence.golem === 1 ? '' : 's'} played where its own rows end ${divergence.golem === 1 ? 'it' : 'them'}` : '')
        + (divergence.notReady ? `, ${divergence.notReady} the model refused as not ready` : '')
        + (divergence.unknown ? `, ${divergence.unknown} outside the model's rotation` : '')
        + (divergence.pressedLate ? `, ${divergence.pressedLate} landed >1s late` : '')));
      // Which skills they were, so each refusal can be traced to its row.
      const bySkill = (by) => Object.entries(by ?? {}).sort((a, b) => b[1] - a[1])
        .map(([id, n]) => `${ruleName(engine.cdb, id)} (${id}) x${n}`).join(', ');
      if (divergence.notReady) console.log(f.dim(`  refused as not ready: ${bySkill(divergence.notReadyBy)}`));
      if (wearsSaid) console.log(f.dim(`  what the target laid on itself, stood where its own rows have it and priced on what it takes: ${wearsSaid}`));
      if (divergence.unknown) console.log(f.dim(`  outside the model's rotation: ${bySkill(divergence.unknownBy)}`));
      // ...and the replayed presses the fight took on cooldown that the rolls
      // since it started could still have handed back (sim.mjs `slackOn`).
      if (divergence.rollsRead) console.log(f.dim(`  taken before the replay's own rolls had the cooldown back, on rolls that could still have handed it back by then (the press says they came): ${bySkill(divergence.rollsReadBy)}`));
    }
    // WHERE THE HERO STOOD, for each area that follows her (`readReachOf`):
    // what its reach was read from, and how the read agrees with the area's
    // own rows - said, never fitted.
    for (const r of reachSaid ?? []) {
      const pct = (a, b) => (b > 0 ? ` (${(100 * a / b).toFixed(1)}%)` : '');
      const unreached = (ev.throughput.lines ?? []).find((l) => l.id === r.status)?.unreached ?? 0;
      console.log(f.dim(`reach: ${r.name} (${r.status}) strikes the target only within ${r.range} of ${character}, and no row says where either stood; `
        + (r.read
          ? `a tick is read in reach within ${r.w}s of a hit of hers on it by ${r.proxies.join(', ')} (each striking no farther from her than that, `
            + `none of them its own rows or a status its hits lay) - of its ${r.struck.toLocaleString()} ticks the rows show striking the target the read puts `
            + `${r.struckIn.toLocaleString()} in reach${pct(r.struckIn, r.struck)}, and of the ${r.missed.toLocaleString()} it missed while it stood, `
            + `${r.missedOut.toLocaleString()} out of reach${pct(r.missedOut, r.missed)}; the fight's ticks struck nothing at ${unreached.toFixed(1).replace(/\.0$/, '')} of them`
          : 'no skill of hers in the window strikes no farther than that, so its ticks are read in reach throughout')));
    }
    if (mixedNote) console.log(f.warn(mixedNote));
    if (window?.given) {
      for (const w of window.ranges) console.log(f.dim(`window: ${stamp(w.from)} .. ${stamp(w.to)}`
        + (w.from != null && w.to != null ? `, ${((w.to - w.from) / 1000).toFixed(1)}s` : '')
        + (window.fromLog ? ' - the combat log\'s own span, first row to last (--since / --until or --window take a part of it)'
          : w.snapshot != null ? ` - the span of snapshot #${w.snapshot} (--snapshot), priced with the imported sheet` : ' (given)')));
    }
    if (snapFacts && (window?.given || chosen.how === 'asked')) {
      console.log(f.dim(`build: snapshot #${snapFacts.index} of ${snapFacts.of}, written ${stamp(snapFacts.ts)} - `
        + (snapFacts.how === 'asked' ? 'named with --snapshot'
          : snapFacts.how === 'standing' ? 'the one standing when the window opens'
            : snapFacts.how === 'next' ? 'the first one inside the window'
              : snapFacts.how === 'nearest' ? 'the nearest one that describes a build, none standing in the window' : 'the one with the most evidence')));
      if (snapFacts.note) console.log(f.warn(snapFacts.note));
      if (snapFacts.standing) {
        console.log(f.warn(`the build standing when the window opens is snapshot #${snapFacts.standing.index}, not the one priced: `
          + (snapFacts.standing.differs.length ? snapFacts.standing.differs.join('; ') : 'the same build, written again')));
      }
    }
    if (foreignNote) console.log(f.warn(foreignNote));
    if (nothingToPlay) {
      console.log(f.warn('presses: none in this window, in a log that writes them, and no base attack either - there is nothing in it for the model to play.\n'
        + '  Its fight is empty. A row below was dealt by something pressed or applied before the window opens (CARRIED-IN),\n'
        + '  or is one no fight of this build has a line for (MISSING).'));
    } else if (nothingPressed) {
      console.log(f.dim('presses: none in this window, in a log that writes them - the model plays the base-attack chain alone'));
    }
    if (logPlay.presses) console.log(f.warn(logPlay.presses));
    if (carriedNote) console.log(f.warn(carriedNote));
    if (poolNote) console.log(f.dim(poolNote));
    if (logPlay.gauge) console.log(f.warn(logPlay.gauge));
    if (holdChain) {
      const names = [...new Set(heldDown.map((b) => b.name))];
      console.log(f.dim('chain: no base attack in this window - the model stands still between presses, and every timed status of the\n'
        + '  character\'s that is not a pressed skill\'s own is priced as down'
        + (names.length
          ? `: ${names.join(', ')}.\n  What only a swing applies is rightly down. One that a proc on any damage, a conduit or a passive raises off a press is\n`
            + '  down with it, and may stand in the rows (bench audit, "with the chain held").'
          : ' (this build has none).')));
    }
    if (window?.fromSnapshot) {
      console.log(f.dim(`window: the snapshot's own span - ${window.events.toLocaleString()} events`
        + (window.seconds ? ` over ${Math.round(window.seconds)}s` : ', open-ended')));
      const more = sameBuild.reduce((n, x) => n + x.onTarget, 0);
      if (more > 0) {
        const first = Math.min(snap.ts, ...sameBuild.map((x) => x.ts));
        const lastUntil = [snap, ...sameBuild].some((x) => x.until == null) ? null : Math.max(snap.until, ...sameBuild.map((x) => x.until));
        console.log(f.warn(`  snapshot${sameBuild.length > 1 ? 's' : ''} ${sameBuild.map((x) => `#${x.index}`).join(', ')} `
          + `${sameBuild.length > 1 ? 'are' : 'is'} the same build, written again (one is written at every login): `
          + `${more.toLocaleString()} more row${more === 1 ? '' : 's'}${wantArchetype ? ` on ${wantArchetype}` : ''} that this window does not read.\n`
          + `  --since ${first}${lastUntil == null ? '' : ` --until ${lastUntil}`} reads them together.`));
      }
    } else if (window && !window.given) {
      console.log(f.dim(`window: last ${window.count} of ${window.of} sessions, `
        + `${Math.round(window.seconds)}s of recorded combat`));
    }
    // The sheet, checked against the game's own arithmetic (verify.mjs
    // sheetCheck, computed above for the JSON too): the off rows, ten at most.
    const printSheet = () => {
      if (!sheet) return;
      const off = sheet.rows.filter((r) => !r.within);
      console.log('');
      console.log(f.bold(`SHEET  ${sheet.within}/${sheet.of} within 1% of the game's own affix arithmetic`));
      for (const r of off.slice(0, 10)) {
        console.log(`  ${r.attr.padEnd(24)}${r.live.toFixed(1).padStart(9)}${r.model.toFixed(1).padStart(9)}`
          + `${((r.rel > 0 ? '+' : '') + (100 * r.rel).toFixed(1) + '%').padStart(9)}`);
      }
      if (off.length > 10) console.log(f.dim(`  ... and ${off.length - 10} more off by over 1% (--json lists every row)`));
      // (The rows on a target that is not an attribute: in no sum, said - the
      // ones the data does not explain as a warning, the ones it authors with
      // no target, a bag's, named as such.)
      const other = Object.entries(sheet.otherTargets ?? {});
      const open = other.filter(([, x]) => x.open?.rows > 0);
      if (open.length) {
        const n = open.reduce((s, [, x]) => s + x.open.rows, 0);
        console.log(f.warn(`  ${n} affix row${n === 1 ? '' : 's'} on a target that is not an attribute, in no sum here: `
          + open.map(([k, x]) => `${k} ${x.open.rows} (${Object.keys(x.open.ids).join(', ')})`).join('; ')));
      }
      const authored = other.filter(([, x]) => x.authored?.rows > 0);
      if (authored.length) {
        const n = authored.reduce((s, [, x]) => s + x.authored.rows, 0);
        console.log(f.dim(`  ${n} affix row${n === 1 ? '' : 's'} the game's data authors with no target, in no sum: `
          + authored.map(([, x]) => Object.entries(x.authored.ids).map(([id, k]) => `${id} ${k}`).join(', ')).join(', ')
          + ' - neither the affix nor the item or skill that applied it names one'));
      }
      // (The rows of a kind the bake does not take as flat: in no sum, and
      // the attribute each stands on is not base plus a sum, so not compared.)
      const nf = sheet.notFlat;
      if (nf?.rows) {
        console.log(f.dim(`  ${nf.rows} affix row${nf.rows === 1 ? '' : 's'} of a kind that is not flat, in no sum (${Object.entries(nf.ids).map(([id, k]) => `${id} ${k}`).join(', ')}): `
          + `${Object.keys(nf.attrs).join(', ')} ${Object.keys(nf.attrs).length === 1 ? 'is' : 'are'} not base plus a sum, so not compared`));
      }
      if (off.length) {
        // The affix rows are the RECORDING build's arithmetic. On a window
        // from another build a difference here is the patch before it is the
        // model: the 2026-10 build moved the Epic and Legendary item-level
        // bonus, and a pre-patch snapshot of such a weapon reads several
        // percent off (Emsey's August window: Dexterity 169 against 175).
        console.log(f.dim(era.onThisBuild === true
          ? '  game (base + its own affixes) vs model. A damage delta on a wrong sheet\n'
            + '  is not a damage error - fix the sheet first.'
          : '  game (base + its own affixes, as the RECORDING build baked them) vs the\n'
            + '  model on today\'s data. On a window from another build a row here is the\n'
            + '  patch before it is the model, and a damage delta on a moved sheet is not\n'
            + '  a damage error.'));
      }
    };
    // Each worn piece (verify.mjs pieceCheck): the ones that disagree with
    // the snapshot, each said; the rest counted.
    const printPieces = () => {
      if (pieces?.error) console.log('\n' + f.warn(`PIECES  not checked: ${pieces.error}`));
      const ps = pieces?.pieces ?? [];
      if (!ps.length) return;
      const off = ps.filter((p) => p.levelAgrees === false || p.iLevelAgrees === false || p.bakeAgrees === false);
      const unsaid = ps.filter((p) => p.levelAgrees == null && p.iLevelAgrees == null && p.bakeAgrees == null).length;
      console.log('');
      console.log(f.bold(`PIECES  ${ps.length - off.length - unsaid}/${ps.length - unsaid} worn pieces agree with the snapshot`)
        + f.dim(' - the level the bench gives one unpinned, the item level the game records on the piece (level x 10 + its rarity\'s bonus;'
          + ' stars, Flawless and sockets reach the bake, not this row), the bake against its own affix rows'));
      for (const p of off) {
        const bits = [];
        if (p.levelAgrees === false) bits.push(`logged at level ${p.logged.level}, the bench gives ${p.model.level}`);
        if (p.iLevelAgrees === false) bits.push(`item level ${p.logged.ilevel}, the bench ${p.model.iLevel}`);
        if (p.bakeAgrees === false) {
          const wrong = p.bake.filter((b) => Math.abs(b.live - b.model) >= 0.5);
          bits.push(`bake${p.copies > 1 ? ` (its ${p.copies} copies, one sum)` : ''}: ${wrong.slice(0, 3).map((b) => `${b.attr} ${b.live} against ${b.model}`).join(', ')}`
            + (wrong.length > 3 ? `, and ${wrong.length - 3} more` : ''));
        }
        console.log(f.warn(`  ${f.short(p.slot).padEnd(14)}${p.item.padEnd(28)} ${bits.join('; ')}`));
      }
      if (unsaid) console.log(f.dim(`  ${unsaid} more the snapshot logs nothing of to check (no level, item level or affix row)`));
      // (A piece's rows of a kind that is not flat: in no bake, said - nor in
      // a SHEET sum, which leaves out the attribute each stands on.)
      const nf = pieces?.notFlat;
      if (nf?.rows) {
        console.log(f.warn(`  ${nf.rows} affix row${nf.rows === 1 ? '' : 's'} a piece applied ${nf.rows === 1 ? 'is' : 'are'} of a kind the affix sheet does not call flat, in no bake here nor in a SHEET sum: `
          + Object.entries(nf.ids).map(([id, k]) => `${id} ${k}`).join(', ')));
      }
      if (off.length) {
        console.log(f.dim(era.onThisBuild === true ? '  game (its own rows) against the model.'
          : '  game (as the RECORDING build made them) against the model on today\'s data: a row here can be the patch.'));
      }
    };
    // (The affix rows no check reads are not damage the bench cannot see:
    // the game applied them, so one that bears on damage is in the window's
    // hits and moves PER-HIT - their own sentence, after the others'. A
    // window with no fight has no hit for them to be in.)
    const printGaps = () => {
      if (!built.gaps.length) return;
      const unseen = built.gaps.filter((g) => !affixGaps.has(g));
      const unread = built.gaps.filter((g) => affixGaps.has(g));
      console.log('\n' + f.warn(imported ? `${imported.path} does not record:` : 'the dump cannot see:'));
      for (const g of unseen) console.log(f.warn(`  - ${g}`));
      // What a gap does to the table is what stands in for it, and that is
      // not only damage the model has no line for: a stat, a level or a skill
      // on the bar moves the lines it feeds (a Rogue's log read its Finisher
      // -40.5% per hit on the default class bar and -19.1% on the one the
      // window pressed).
      if (unseen.length) {
        console.log(f.dim('  Where what stands in for one of these is not what the character had, it shows as\n'
          + '  MISSING (damage from something this build lacks), as PHANTOM (from something it holds\n'
          + '  that the character did not) or in the PER-HIT and RATE of the lines it feeds (a stat,\n'
          + '  a level, a skill on the bar) - and is not evidence that a formula is wrong.'));
      }
      for (const g of unread) console.log(f.warn(`  - ${g}`));
      if (unread.length) {
        console.log(f.dim(noFight
          ? '  An affix row no check here reads was applied by the game all the same. This\n'
            + '  window holds no hit, so nothing here moved with it; under a fight, one that\n'
            + '  bears on damage is in the hits and moves PER-HIT, not MISSING.'
          : '  An affix row no check here reads was applied by the game all the same: one\n'
            + '  that bears on damage is in the window\'s hits and moves PER-HIT, not MISSING,\n'
            + '  so a window OFF while one stands may be that affix rather than the formula.'));
      }
    };
    // NO FIGHT: a window with no damage row of the character's in it (a
    // snapshot written at an equip change or a login, with nothing after it)
    // has no damage table to print - only lines the model claims beside
    // nothing. Its build is judged on its sheet and its pieces.
    if (noFight) {
      console.log(f.warn(`no damage row of ${character}'s${wantArchetype ? ` on ${wantInstance ?? wantArchetype}` : ''} in this window: `
        + 'there is no fight to hold the model to - the build is judged on its sheet and its pieces alone.'));
      printSheet();
      printPieces();
      printGaps();
      if (typeof args.flags.json === 'string') console.log(f.dim(`\nwrote ${args.flags.json}`));
      return;
    }
    // THE RATE, beside the model's. A ledger that printed `model: 613.3 dps`
    // and nothing for the capture left the one number a reader came for to
    // be worked out by hand - and it was worked out against three dummies.
    const rate = cmp.totals.rate;
    console.log(f.dim(frameNote));
    console.log(f.dim(`capture: ${cap.matched.toLocaleString()} events over ${cap.groups.length} skills`
      + (rate ? `, ${rate.liveDps.toFixed(1)} damage a second over the ${rate.liveSeconds.toFixed(1)}s it was in play` : '')
      + `   model: ${ev.throughput.dps.toFixed(1)} dps over its ${(ownSeconds ?? 0).toFixed(1).replace(/\.0$/, '')}s fight`
      // ...and, where the rate reads the model's damage on the window's clock
      // instead (a replay of the window, a window of many instances), that
      // clock and the rate it gives: Emsai's 147.1 s replay used to print
      // "dps over a 126.8s fight", the window's clock beside its own rate.
      + (rate && ownSeconds > 0 && Math.abs(rate.modelSeconds - ownSeconds) > 0.05
        ? `; read over the window's ${rate.modelSeconds.toFixed(1).replace(/\.0$/, '')}s in play, ${rate.modelDps.toFixed(1)} a second` : '')));
    // ...and the two compared - where they can be. A window that is several
    // stretches of play not played alike (lone presses with pauses between
    // them, a chain-only block, a rotation) has a "time in play" that is all
    // of those, and its rate against ONE fight that presses everything
    // whenever it is ready is no comparison: the 2026-10-13 Mage's whole span
    // reads 88 a second against a model of 228. So there the line says that
    // instead of a percentage.
    if (rate && cmp.totals.matched > 0) {
      const pc = (x) => `${x > 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
      if (spanFacts?.mixed) {
        console.log(f.warn(`rate: not like for like on this window - it is ${spanFacts.stretches} stretches of play that were not played alike (above the table), `
          + `and the capture's ${rate.liveDps.toFixed(1)} a second is over all of them, pauses of up to ${spanFacts.gapMs / 1000}s between presses included. `
          + 'Take one stretch (--since / --until, --window) before reading a rate, or RATE below.'));
      } else {
        console.log(f.dim(`rate: the model's lines deal ${rate.modelDps.toFixed(1)} a second against the capture's ${rate.liveDps.toFixed(1)}: ${pc(rate.delta)}`
          + (rate.perHitPart != null ? `, of which ${pc(rate.perHitPart)} is the size of the hits (the capture's own hit counts at the model's mean hit) and the rest how often they land (RATE below)` : '')
          + '.'));
      }
    }
    console.log('');

    const t = cmp.totals;
    const poolRows = t.pools.match + t.pools.close + t.pools.miss;
    const pctOf = (x) => (x === null ? '-' : `${(100 * x).toFixed(1)}%`);
    console.log(f.bold(`coverage ${pctOf(t.coverage)}`) + f.dim(t.coverage === null && t.carriedIn
      ? '  every row of this window was carried into it: there is nothing here for the model to cover.'
      : t.carriedIn
        ? '  of the damage the game recorded that was not carried into the window, the model has a line for.'
        : t.unnamedDamage > 0
          ? '  of the damage the game recorded under a skill\'s name, the model has a line for.'
          : '  of the damage the game recorded, the model has a line for.'));
    console.log(`  matched ${t.matched}   MISSING ${t.missing}   PHANTOM ${t.phantom}`
      + (t.carriedIn ? `   carried-in ${t.carriedIn}` : '')
      + (t.unnamedDamage > 0 && t.liveDamage > 0 ? `   unnamed ${pctOf(t.unnamedDamage / t.liveDamage)} of the damage` : '')
      + (t.notPressed ? `   not-pressed ${t.notPressed}` : '')
      + `   per-hit: ${t.verdicts.match} match / ${t.verdicts.close} close / ${t.verdicts.miss} miss`
      // A pool has no per-hit claim (verify.mjs `globalPool`): counted apart,
      // by the SHARE it is held to.
      + (poolRows ? `   pool${poolRows > 1 ? 's' : ''} by share: ${t.pools.match} match / ${t.pools.close} close / ${t.pools.miss} miss` : ''));
    console.log('');

    const n = (x, d = 1) => (x === null || x === undefined ? '-' : x.toFixed(d));
    const sd = (x) => (x === null || x === undefined ? '-' : `${x > 0 ? '+' : ''}${(100 * x).toFixed(1)}%`);
    if (spanNote) console.log(f.warn(spanNote) + '\n');
    if (selfBuffNote) console.log((selfBuffFacts.some((b) => b.model > b.capture * 1.5 + 0.02) ? f.warn(selfBuffNote) : f.dim(selfBuffNote)) + '\n');
    if (winNote) console.log(f.dim(winNote) + '\n');
    console.log(
f.dim('SKILL'.padEnd(38) + 'STATUS'.padEnd(9) + 'MODEL'.padStart(8) + 'LIVE'.padStart(8)
        + 'PER-HIT'.padStart(9) + 'SHARE'.padStart(8) + 'RATE'.padStart(8) + 'HITS'.padStart(8) + 'CRIT'.padStart(7))
    );
    // A row that is ONE AFFINITY of a skill (verify.mjs compare: the capture
    // logs the skill under several and the model prices them as separate
    // hits) says which in its name, and the cut to the column's width must
    // not be what removes it: the skill's id is shortened instead.
    const shown = (r, w) => {
      if (!r.affinity) return r.id.slice(0, w);
      const tail = ` (${r.affinity})`;
      return (r.skill.length + tail.length <= w ? r.skill : r.skill.slice(0, Math.max(1, w - tail.length - 1)) + '~') + tail;
    };
    for (const r of cmp.rows) {
      // A status wider than its column (NOT-PRESSED, CARRIED-IN) takes the
      // room from the MODEL column beside it, which such a row leaves empty,
      // so LIVE and everything after it stay under their headers.
      const over = Math.max(0, r.status.length + 1 - 9);
      const line = shown(r, 37).padEnd(38) + r.status.padEnd(9)
        + n(r.modelMean).padStart(Math.max(2, 8 - over)) + n(r.liveMean).padStart(8)
        // A pool other hits feed ticks at a rate, not a per-event amount: it
        // is held to SHARE and prints no per-hit figure (the footer says so).
        + (r.globalPool ? 'pool' : sd(r.perHitDelta)).padStart(9) + sd(r.shareDelta).padStart(8) + sd(r.rateDelta).padStart(8)
        + String(Math.round(r.liveHits || r.modelHits)).padStart(8)
        + (r.liveCrit === undefined ? '-' : pctOf(r.liveCrit)).padStart(7);
      if (r.status === 'MISSING' || r.status === 'PHANTOM') console.log(f.warn(line));
      else if (r.status === 'NOT-PRESSED' || r.status === 'CARRIED-IN' || r.status === 'UNNAMED') console.log(f.dim(line));
      else console.log(line);
    }
    // ...and what the model says of a MISSING row it leaves out on purpose.
    for (const r of cmp.rows.filter((x) => x.said)) {
      console.log(f.dim(`  said: ${r.id}, ${pctOf(r.liveShare)} of the window's damage (${Math.round(r.liveHits)} hits) - ${r.said}`));
    }

    // THE TWO HALVES OF THE DIE (--split). PER-HIT above is a mean over
    // whatever the window happened to roll; here the ordinary hits are held
    // to the model's ordinary hit and the critical ones to its critical one,
    // with how many of each the window holds and the range they span - a
    // line that reads one integer every time says so by itself.
    if (args.flags.split) {
      const rng = (lo, hi) => (lo === null || lo === undefined ? '' : lo === hi ? `=${n(lo, 0)}` : `${n(lo, 0)}-${n(hi, 0)}`);
      console.log('');
      console.log(f.bold('ORDINARY AND CRITICAL HITS APART') + f.dim('  model / live (hits, range) / delta; crit rate model vs live'));
      console.log(f.dim('SKILL'.padEnd(34) + 'ORDINARY'.padStart(9) + 'LIVE'.padStart(8) + ' '.repeat(15) + 'DELTA'.padStart(8)
        + 'CRITICAL'.padStart(10) + 'LIVE'.padStart(8) + ' '.repeat(15) + 'DELTA'.padStart(8) + 'RATE'.padStart(13)));
      for (const r of cmp.rows) {
        if (r.status !== 'BOTH' && r.status !== 'MISSING') continue;
        const half = (model, live, hits, lo, hi, delta) => n(model).padStart(9) + n(live).padStart(8)
          + (hits ? ` (${hits}, ${rng(lo, hi)})` : '').padEnd(15).slice(0, 15) + sd(delta).padStart(8);
        console.log(shown(r, 33).padEnd(34)
          + half(r.modelNonCrit, r.liveNonCrit, r.liveNonCritHits, r.liveNonCritMin, r.liveNonCritMax, r.nonCritDelta)
          + ' ' + half(r.modelCrit, r.liveCritMean, r.liveCritHits, r.liveCritMin, r.liveCritMax, r.critHitDelta)
          + `${r.modelCritRate == null ? '-' : pctOf(r.modelCritRate)} / ${pctOf(r.liveCrit ?? 0)}`.padStart(15));
      }
      console.log(f.dim('A row with no model figure is one the fight kept no decomposition for (a pool, a\n'
        + 'counter priced after the fight). A half with no live figure did not occur in the window.'));
    }

    // THE BAR (judgeLines, above): the window against the band, every priced
    // hit together, and each line's own - worst first.
    {
      const pc = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
      const rate = (x) => `${(100 * x).toFixed(1)}%`;
      // (A point on the band's edge needs a count no session reaches.)
      const howMany = (m) => (m >= 1e6 ? 'over a million' : `about ${m.toLocaleString()}`);
      const a = accuracy;
      const band = `±${+(100 * a.bar.perHit).toFixed(2)}% per hit, ${Math.round(100 * a.bar.confidence)}% intervals`;
      console.log('');
      if (!a.perHit) {
        console.log(f.bold(`BAR  ${band}`) + f.dim(' - no line has both sides, so nothing is held to it'));
      } else {
        const said = (v) => (v === 'off' ? 'OFF' : v);
        // (The family OFF is held to: its first step's level, over how many tests.)
        const lv = (x) => `${(100 * x).toFixed(x >= 0.9995 ? 2 : 1)}%`;
        const family = a.tests ? `; OFF at ${lv(a.offLevel)} over its ${a.tests} test${a.tests === 1 ? '' : 's'} (Holm)` : '';
        console.log(f.bold(`BAR  ${band}${family}: ${a.verdict === 'unjudged' ? `not judged (its lines would read ${said(a.wouldBe)})` : said(a.verdict)}`)
          + f.dim(`  (${a.bar.provisional ? 'the provisional default' : 'given with --bar'} - --bar <percent> sets the band)`));
        const ph = a.perHit;
        // (The lines it leaves out, named with their hits: a mix of states,
        // each value inside the model's range - and the ones it prices at
        // the range's nearest end, their value outside it.)
        const phLeft = ph.leftOut ?? [];
        const phLeftSaid = phLeft.map((x) => `${x.id} x${x.hits.toLocaleString()}`).join(', ');
        const phEnd = ph.atRangeEnd ?? [];
        console.log(!ph.lines
          ? `  every priced hit together: no line is in it - ${phLeftSaid} ${phLeft.length === 1 ? 'is' : 'are'} one value a half inside the model's range against several in its fight, a mix of states no count of hits settles`
          : `  every priced hit together: ${pc(ph.delta)}${ph.ci ? ` (${pc(ph.ci[0])} .. ${pc(ph.ci[1])})` : ''}`
            + ` over ${ph.hits.toLocaleString()} hit${ph.hits === 1 ? '' : 's'} on ${ph.lines} line${ph.lines === 1 ? '' : 's'}`
            + (ph.more != null ? ` - ${howMany(ph.more)} more in the same mix would settle this figure alone` : '')
            + (phEnd.length ? `; at the model's range's nearest end: ${phEnd.map((x) => `${x.id} x${x.hits.toLocaleString()}`).join(', ')}, logged outside its range (a mix of states)` : '')
            + (phLeft.length ? `; left out: ${phLeftSaid}, one value a half inside the model's range against several in its fight (a mix of states: its mean never off, its crit rate held all the same)` : ''));
        // The window's own count: what settles every test that keeps it from
        // met - or the least that makes it OFF, where a test points outside.
        if (a.more) {
          const times = `${a.more.scale < 10 ? a.more.scale.toFixed(1) : Math.round(a.more.scale).toLocaleString()} times this window's`;
          console.log(a.more.off
            ? `  ${howMany(a.more.hits)} more hits in the same mix (${times}) would make it OFF: ${a.more.offBy} points outside the band`
            : `  ${howMany(a.more.hits)} more hits in the same mix (${times}) would settle every test that keeps it from met`);
        } else if (a.moreWhy) console.log(f.dim(`  ${a.moreWhy}`));
        // The size a window of this shape needs on a model exactly right
        // (metAtOf): what a session of it plans for.
        if (a.metAt) {
          const m = a.metAt;
          console.log(f.dim(m.hits != null
            ? `  a model exactly right reads met in ${Math.round(100 * a.bar.confidence)}% of windows of this shape at about ${m.hits.toLocaleString()} priced hits `
              + `(${m.scale < 10 ? m.scale.toFixed(1) : Math.round(m.scale).toLocaleString()} times this window's; simulated, ${m.trials} windows at each size) - the size a session of it plans for`
            : `  ${m.why} (simulated, ${m.trials} windows at each size)`));
        }
        // Each crit chance the fight booked lines at, judged once for them.
        for (const g of a.groups ?? []) {
          if (g.lines.length < 2) continue;
          console.log((g.verdict === 'met' ? (x) => x : f.dim)(`  crit, the ${g.lines.length} lines at ${rate(g.chance)} together: ${rate(g.live)} (${rate(g.ci[0])}..${rate(g.ci[1])}) of ${g.hits.toLocaleString()} hits, `
            + `${pc(g.effectCi[0])} .. ${pc(g.effectCi[1])} on the hit: ${g.offAtWindow ? 'OFF' : g.verdict === 'off' ? 'off at 95%' : g.verdict}`
            + (g.more != null ? ` (${howMany(g.more)} more hits settle it)` : '')));
        }
        if (a.why.length) console.log(f.warn(`  ${a.verdict === 'unjudged' ? 'why' : 'not met'}: ${a.why.join('; ')}`));
        // (What rolls, when it could not be read off the bytecode.)
        for (const note of a.notes ?? []) console.log(f.warn(`  ${note}`));
        // A line's own verdict at the bar's confidence, and OFF where it makes
        // the window OFF.
        const shownVerdict = (b) => (b.offAtWindow ? 'OFF' : b.verdict === 'off' ? 'off at 95%' : b.verdict);
        const order = { OFF: 0, 'off at 95%': 1, unsettled: 2, met: 3 };
        const judged = cmp.rows.filter((r) => r.bar?.verdict)
          .sort((x, y) => order[shownVerdict(x.bar)] - order[shownVerdict(y.bar)] || (y.liveDamage - x.liveDamage));
        // A model figure's range over its fight: one number where it is one.
        const spanOf = (rg) => (Math.abs(rg[1] - rg[0]) < 0.005 ? `${+rg[0].toFixed(2)}` : `${+rg[0].toFixed(2)}..${+rg[1].toFixed(2)}`);
        // The crit roll of a line (judgeLines `crit`): the window's rate with
        // its interval against the model's, and what it says - and the group
        // its rate is judged with, where it has one.
        const critSaid = (c, b) => (!c ? '' : `; crit ${rate(c.live)} (${rate(c.ci[0])}..${rate(c.ci[1])}) against the model's `
          + (c.modelRange ? `${rate(c.modelRange[0])}..${rate(c.modelRange[1])}` : rate(c.model))
          + (c.structural ? (c.verdict === 'off' ? ' - OFF, the model\'s is no chance but a rule' : '')
            : c.effectCi ? `, ${pc(c.effectCi[0])} .. ${pc(c.effectCi[1])} on the hit: ${c.offAtWindow ? 'OFF' : c.verdict === 'off' ? 'off at 95%' : c.verdict}`
              + (c.more != null ? ` (${howMany(c.more)} more hits settle it)` : '') : '')
          + (b.group != null && (a.groups ?? []).some((g) => g.chance === b.group && g.lines.length > 1) ? `, judged with the lines at ${rate(b.group)}` : ''));
        for (const r of judged) {
          const b = r.bar;
          const detail = b.kind === 'exact'
            ? b.halves.map((h) => `${h.half} ${h.logged} x${h.hits}, the model ${h.value} (its hit ${spanOf(h.range)})${h.exact ? '' : ' - not it'}`).join('; ') + ` (exact: ${b.rule})`
            : b.kind === 'halves'
              ? b.halves.map((h) => `${h.half} ${pc(h.delta)}${h.ci ? ` (${pc(h.ci[0])} .. ${pc(h.ci[1])})` : ''} x${h.hits.toLocaleString()}`
                + (h.offAtWindow ? ' OFF' : h.verdict === 'met' ? '' : ` ${h.verdict === 'off' ? 'off at 95%' : h.verdict}`)).join('; ')
                + (b.more != null ? `, ${howMany(b.more)} more hits to settle it` : '')
                + (b.halves.some((h) => h.sdFrom === 'roll') ? '; spread taken as the roll\'s own' : '')
              : b.states === 'model'
                ? b.range.map((h) => `${h.half} ${h.logged} x${h.hits} against the model's ${spanOf(h.range)} (mean ${+h.model.toFixed(2)})`).join('; ')
                  + ` - one state in the window, a mix in the model's fight: ${b.why}`
                  + (b.pricedAt ? `; priced in every priced hit together at the range's nearest end: ${b.pricedAt.map((h) => `${h.half} ${h.priced}`).join(', ')}` : '')
                : `${pc(b.delta)}${b.ci ? ` (${pc(b.ci[0])} .. ${pc(b.ci[1])})` : ''} over ${b.hits.toLocaleString()} hit${b.hits === 1 ? '' : 's'}`
                  + (b.more != null ? `, ${howMany(b.more)} more to settle it` : b.ci || b.states ? '' : ', too few for a spread')
                  + (b.states ? '; it rolls nothing and shows several values: a mix of states, which more hits of the same mix do not settle' : '')
                  + (b.sdFrom === 'roll' ? '; spread taken as the roll\'s own' : b.sdFrom === 'crit' ? '; spread taken as its crit mix\'s'
                    : b.sdFrom === 'range' ? '; spread taken as the model\'s range\'s' : '');
          // (The ceiling's unknown lift in its interval, and what the window
          // logged outside the model's range.)
          const doubt = b.liftDoubt ? `; ±${(100 * b.liftDoubt).toFixed(1)}% of it the ceiling's lift, which no count of hits narrows` : '';
          const beyond = b.outside?.length
            ? `; logged outside the model's range: ${b.outside.map((o) => `${o.half} ${o.values.map(([val, k]) => `${val} x${k}`).join(', ')}`
              + (o.moreValues ? ` and ${o.moreValues} more values` : '')).join('; ')} - ${b.outsideWhy}` : '';
          const v = shownVerdict(b);
          const line = `  ${shown(r, 33).padEnd(34)}${v.padEnd(11)}${detail}${doubt}${critSaid(b.crit, b)}${beyond}`;
          console.log(v === 'OFF' ? f.warn(line) : v === 'met' ? line : f.dim(line));
        }
        console.log(f.dim('  Each line is held to the band by the interval of its mean over the hits the window holds, the model\'s hit\n'
          + '  as the log would read it; a line that rolls by each half\'s mean, its crit luck judged once with the lines\n'
          + '  the model booked at the same crit chance. One the model says rolls nothing is held exactly to the log\'s\n'
          + '  rounding only where both sides hold it at one value a half - the window logged one, and the model\'s fight\n'
          + '  booked it at one; one value against several in the model\'s fight is a mix of states no count of hits\n'
          + '  settles and whose mean is never off - left out of every priced hit together where the value lies\n'
          + '  inside the model\'s range, priced there at the range\'s nearest end where it lies outside. A crit rate\n'
          + '  is held with its binomial interval, by what it moves the hit. Every interval is at the bar\'s confidence,\n'
          + '  and a line says its verdict there; the WINDOW is OFF on a figure only where it clears the band at its\n'
          + '  level in the window\'s family of tests (Holm) - and OFF where MISSING is over the band, a line is PHANTOM,\n'
          + '  an exact half is not the logged value or a crit rate the model holds at 0 or 1 is broken - and is met\n'
          + '  only where every crit group, the per-hit figure and all but a half-band share of its lines are met.\n'
          + '  "More" is how many more hits in the same spread would settle it either way, at the window\'s own points;\n'
          + '  "a model exactly right" is the size its shape needs drawn as the game would deal it were the model right.'));
      }
    }

    printSheet();
    printPieces();

    console.log('');
    console.log(f.dim(
      'PER-HIT, SHARE and RATE are model MINUS capture, so a positive number is the model\n'
      + 'claiming too much. Read PER-HIT first: what one hit deals does not depend on how often\n'
      + 'it lands. It holds a mean to a mean: the model\'s hit, its ordinary and critical outcomes\n'
      + 'weighed at the build\'s crit chance over the model\'s own fight, against whichever hits\n'
      + 'this window holds.\n'
      + 'A disagreement there is a formula error or a STATE - something the hit found standing,\n'
      + 'which the window holds in one mix and the model\'s fight in another: a charge level, a\n'
      + 'buff\'s stack count, a register another press had spent, the side of the target you\n'
      + 'stood on. The model\'s mix is its own fight\'s press order, so it moves with anything\n'
      + 'that moves a press - the frame rate it was priced at (--fps) among them; --replay\n'
      + 'prices the recorded presses instead.\n'
      + 'Over a few hits it is also the die: which of them happened to crit. It is the\n'
      + 'formula only where the ORDINARY and CRITICAL halves (--split) disagree on a window that\n'
      + 'is one state: one block of play (--window <from>..<to>, or --since / --until), played\n'
      + 'as it was pressed (--replay) or for as long as it lasted (--fight <s>).\n'
      + (stateMixes.length
        ? 'What this build holds of that kind, as far as the model knows:\n'
          + stateMixes.map((m) => (m.kind === 'use rider'
            ? `  ${m.name}${m.amount != null ? ` puts +${Math.round(m.amount * 100)}% in the damage bracket of` : ' is spent by'} the next of `
              + `${m.spenders.map((x) => x.name).join(', ')} to find it ready, and is then away for its cooldown: each of those lines is a mix\n`
              + `  of presses that found it and presses that did not - ${+m.spent.toFixed(1)} of ${+m.presses.toFixed(1)} in the model's fight, and the capture's mix is its own.\n`
            : m.kind === 'side'
              ? `  A base attack landed from behind the target takes +${Math.round(m.amount * 100)}% (the upgrade perk of ${m.weapons.map((w) => w.name).join(' and of ')}), and the model\n`
                + `  bills it on ${Math.round(m.fraction * 100)}% of the swings${sideRead ? ", the share this window's own swings read" : ''}: a window fought from one side holds all of them or none - --behind-fraction 1 from behind, 0 from the front.\n`
              : m.kind === 'counted'
                ? `  ${m.name} is counted: each hit is priced at the count the model's fight holds when it lands, ${m.mean.toFixed(m.cap > 1 ? 1 : 2)} of its ${m.cap} stack${m.cap === 1 ? '' : 's'}\n`
                  + `  on average over that fight, from cold - a window whose hits stood at another count (several cold starts, a long press) reads the difference.\n`
              : m.kind === 'control'
                ? `  ${m.name} pays only on a target ${m.ccType ? `under a ${m.ccType}` : 'under crowd control'}, and each line it rides is a mix of hits inside one and outside -\n`
                  + `  model / window: ${m.lines.map((x) => `${x.name} ${x.own ? `own${x.ownSteps ? ` (${x.ownSteps.join(', ')})` : ''}` : `${+x.under.toFixed(1)} of ${+x.hits.toFixed(1)}`}`
                    + `${x.refused ? ` (its own ${x.refused} refused by the target)` : ''} / `
                    + (x.window ? `${x.window.under} of ${x.window.hits}` : '-')).join(', ')}\n`
                  + `  (the model's presses and swings priced inside a control another of its casts landed - 'own': its hits land inside its own`
                  + (m.lines.some((x) => x.own && x.ownSteps)
                    ? `,\n  'own (a step)': only that step's hits do, and the line's other hits stand at whatever control another cast left, not counted here`
                    : '')
                  + `;\n`
                  + `  the window's rows on a target wearing ${m.statuses.join(', ') || 'one'}).\n`
                : `  ${m.name} is priced at ${m.mean.toFixed(1)} of its ${m.cap} stacks, the mean over the model's fight: a hit landed at another count is off by the difference.\n`)).join('')
        : '')
      + (spanFacts?.mixed
        ? 'This window is several stretches that were not played alike (see above the table):\n'
          + 'the mix comes first here.\n'
        : '')
      + (era.onThisBuild === true ? ''
        : 'This window is not known to be recorded on this build (see the top): a disagreement\n'
          + 'can also be whatever the patch changed about that skill.\n')
      + (undecidedNote
        ? 'On this window it can also be the difficulty: the target stood at MaxLevel,\n'
          + 'Heroic reads other armour rows for it, and the model was priced on the rows\n'
          + 'every other difficulty reads (see the top). The same offset on every row is\n'
          + 'that, not a formula.\n'
        : '')
      + (rate
        ? 'RATE is how often a line lands - its rows per second of the model\'s fight against its\n'
          + 'rows per second of the capture\'s time in play (first hit to last, breaks over 30s left\n'
          + 'out) - and the two totals above the table are compared the same way. It is like for\n'
          + 'like on a window that is one fight on one target; a disagreement there with PER-HIT in\n'
          + 'agreement is the rotation or the clock: what was pressed when, what a cast cut short,\n'
          + 'how fast a bar filled.\n'
        : '')
      + (poolRows
        ? 'A line whose PER-HIT reads `pool` is a pool other hits pay into - a part of their damage,\n'
          + 'paid out again tick by tick. What one tick deals follows how much the fight was dealing,\n'
          + 'not a formula of its own: it has no per-hit figure, is held to SHARE, and is counted apart.\n'
        : '')
      + 'MISSING is damage the game did and the bench cannot see. PHANTOM is damage the\n'
      + 'bench claims and the game never recorded. Both outrank any delta.'
      + (t.carriedIn
        ? '\nCARRIED-IN is damage dealt in this window by something pressed or applied before\n'
          + 'it opened. The model has a line for it in a fight that presses it and none in\n'
          + 'this one, which pressed nothing: it is no hole in the model and no evidence\n'
          + 'about it either, and coverage and SHARE are measured without it.'
        : '')
      + (cmp.rows.some((r) => r.status === 'UNNAMED')
        ? '\nUNNAMED is damage the combat log holds without a skill\'s name. Since a recent game\n'
          + 'update the combat data no longer ties some hits to the skill that dealt them, so\n'
          + 'the meter cannot name them: their skill is lost to the log, not unknown to the\n'
          + 'bench. They belong to lines above, so coverage is measured without them, and\n'
          + 'those lines\' SHARE and RATE read low by the hits taken from them.'
        : '')
      + (cmp.rows.some((r) => r.affinity)
        ? '\nA row named <skill> (<Affinity>) is one affinity of a skill the capture logs under\n'
          + 'several, where the model prices them as different hits (a status\'s tick and the\n'
          + 'direct hit its re-application plays): each is held to its own rows.'
        : '')));
    {
      // The ceiling, said where it matters: a line that logs whole numbers is
      // compared half a point up, and a hit that never varies can still sit
      // half a point from that.
      const small = cmp.rows.filter((r) => r.status === 'BOTH' && r.logLift > 0 && r.liveMean > 0 && r.liveMean < 60);
      console.log(f.dim(
        'A direct hit is logged as a whole number, the CEILING of what the formula gives, so a\n'
        + `whole-number line is compared with the model's figure plus ${INTEGER_STREAM.lift} (the MODEL column prints\n`
        + 'the figure itself). On a hit that never varies the true lift is anywhere in (0, 1]'
        + (small.length
          ? ':\n' + small.slice(0, 6).map((r) => `  ${r.id} is within ±${(100 * 0.5 / r.liveMean).toFixed(1)}% of where it is printed`).join('\n')
          : '.')));
      if (!args.flags.split) {
        const few = cmp.rows.filter((r) => r.status === 'BOTH' && r.liveHits > 0 && r.liveHits < 30).length;
        if (few) {
          console.log(f.dim(`${few} line${few > 1 ? 's hold' : ' holds'} fewer than 30 hits: there the mean is mostly which hits happened to crit.\n`
            + '--split compares ordinary and critical hits apart.'));
        }
      }
    }
    printGaps();
    if (typeof args.flags.json === 'string') console.log(f.dim(`\nwrote ${args.flags.json}`));
  },
};

// --- entry -----------------------------------------------------------------

const USAGE = `farever-bench ${VERSION} - a gear bench for Farever

  bench ui         the character sheet, talent tree, rune page and optimizer in
                   your own browser, served from this machine only
  bench optimize   fill every unpinned slot and socket with the best combination
  bench rank       rank every item that fits one slot, against your current build
  bench sheet      show the stat sheet a build produces
  bench items      list every item legal in a slot for a class
  bench shops      what can be bought, where and for how much: every merchant
                   and offer, the currencies (the premium one marked, never a
                   budget), and every way the install hands an item out, a
                   way nobody has reviewed flagged. --json [<file>] writes the
                   whole record, --all lists the shut offers and every shape
  bench sessions   the in-game sessions this build owes, planned: the
                   protocols of docs/protocols.json and the in-game items the
                   last acceptance left owed (model/worklog.json), each given
                   a character off the capture's snapshots (--capture <file>
                   names the log; its class is read off its own talents and
                   runes), what to wear and obtain and for how much (never the
                   premium currency), what to press on whom and for how long,
                   the rows that answer it and the bench verify call that
                   judges it - bosses first, the training dummy optional, a
                   boss fight the capture already holds judged rather than
                   played. A protocol whose premise moved is listed stale; a
                   check above every character's level, by reading only. Ends
                   with the one question the plan needs. --json [<file>]
                   writes the plan
  bench classes    the playable classes and what they scale off
  bench slots      the slots, their stat share, and which augments they host
  bench rarity     which rarities each slot can reach, and how that is derived
  bench targets    what the world actually resists, and what penetration buys
  bench talents    the talent trees and runes, and how much of them is readable
  bench profiles   the stat corners a weapon or a rotation can be compared at
  bench weapons    every mainhand, ranked at one of those corners
  bench layouts    the best FULL build for every ordered (mainhand, arsenal)
                   pair - armour, offhand, augments, arsenal skills, talents
                   and runes searched per pair. Every report is written to
                   disk AS IT FINISHES - by default into
                   bench-layouts-<class>-<goal>-<run>/, <run> naming what
                   the run is computed under less its code and restarts:
                   the game's data, bytecode and level files, and every
                   setting - so another build, even one that ships only
                   level files, or other settings sweep beside it and not
                   over it - and --out <dir> moves it: index.json
                   is the live ranking, each pair file reloads with --build,
                   and re-running skips the pairs on disk that were
                   computed under the same run - the same game data and
                   level files, model code (src/ and bin/) and settings,
                   and at least as many restarts - so a crash or Ctrl+C
                   resumes instead of restarting (--fresh recomputes every
                   pair). Any other pair file - another run's, or one that
                   holds no answer for its pair (cut short, another
                   pair's) - is computed again and written over, and the
                   run says why before it starts; one whose pair cannot be
                   computed on this run is left as it was and listed after
                   the sweep. A pair file that cannot be written is listed
                   with why, its pair still ranked and marked not saved in
                   index.json, and the run exits 1. --main/--arsenal
                   narrow the sweep, --restarts <n> trades depth for time
                   (default 3), --show <n> prints the top layouts in full,
                   --json <file> also collates every pair into one file
  bench rotation   search for the rotation a weapon wants, and the kit with it
  bench update     the patch-day pipeline: diff the install against the
                   committed fingerprint - every sheet row, every script,
                   every bytecode citation - and print the work list, split
                   into what needs an in-game log, what the SHEET check can
                   confirm, and what is a model re-read. The report opens
                   with which build is installed, from which Steam branch,
                   whether Steam lists it as live (its own files say), and
                   which build the model was accepted on. A citation
                   (name@findex) is found by its function's name, the
                   number only a hint, and opened, not just located: its
                   body is held to the one the fingerprint recorded - SAME,
                   RECOMPILED (the same by structure), CHANGED, or never
                   recorded (UNREAD) - and a citation is MISSING, a STUB
                   (the client no longer carries the body), SUSPECT or
                   AMBIGUOUS (a name several functions answer to, placed
                   far from or near its neighbours' shift), or ELSEWHERE
                   (read on another build its lines name, judged there). A
                   number that merely moved is no fault. --reanchor lists
                   what it can place and what needs a person (--write
                   rewrites the former in place, --only <path> narrows it).
                   --accept records the new build once addressed, and is
                   refused while a citation is stale (--with-stale-citations
                   defers them, on the record: every later run lists the
                   ones still owed), while a cited body was never recorded
                   and has no re-read (--with-unread-citations takes them
                   in as they are, on the record, owed a re-read), on a
                   build Steam does not show as the live
                   branch's: a test branch's, one older than the live
                   build appinfo.vdf lists, or a public install's while
                   appinfo.vdf, refreshed after the install, still lists
                   an older live build (--preview accepts it, recorded as
                   not live; tools/release.mjs never releases it) - a
                   public install appinfo.vdf cannot speak for is taken as
                   live on Steam's app manifest - and while a cited
                   function's body CHANGED with no re-read on the record:
                   --reread <function> --note "<what was read, and the
                   verdict>" records one in model/worklog.json (repeatable;
                   every report lists each recorded re-read, before its
                   acceptance and after, until --reviewed <function|all>
                   --note "<who reviewed them>" marks it reviewed). What an
                   acceptance leaves open - every item
                   that needs something, and every server-only rule the
                   build cites - goes into that ledger, and every later run
                   prints it until it is settled: --settle <kind:id> --note
                   "..." (repeatable) settles a model item on its note, and an
                   in-game or SHEET one only with --evidence <a bench verify
                   --json output of this build that judges it: its own line
                   met against the bar, a SHEET inside its tolerance>, which
                   stands for a live acceptance only when its window lies in
                   the launch game.log describes, on the public branch; a
                   server-only rule settles only on a reference session's
                   record of this build that lists it among the rules it
                   exercised - no command writes one yet, and a verify
                   output alone never settles one. Evidence that judges an
                   item within no bar is recorded provisional, and stays
                   owed; --settle
                   <kind:id> --void --note "<why it needs nothing>" records an
                   item the routing raised in error as voided, not settled:
                   it leaves the open count, and every report lists it for
                   the owner's review; while a body cited since the last
                   acceptance was never recorded and this is another build
                   (UNREAD: owed a re-read - --reread records one as for a
                   changed body, or --with-unread-citations takes them in,
                   on the record: every later run names them until they
                   are cited nowhere or re-read), and while this install's
                   level files cannot be read and the accepted build's
                   were; --json <file> dumps the report;
                   --against
                   <data.cdb or install dir> diffs the game data against an
                   older copy instead of the fingerprint (the code still
                   against the fingerprint), and then says what changed
                   inside each row; --row <sheet>:<id> prints one row's
                   changes in full, a skill's script among them (an added
                   or a removed row is printed whole); --fn <name> (a
                   citation as it is written, or a qualified name) prints a
                   function's body against the accepted one (the --against
                   install's when its shape is the recorded one, or the
                   listings --accept keeps; else against the --against
                   install's own body, labelled as not the accepted one);
                   --acquisition-from <dir or file> diffs how items are
                   obtained, where the stored side holds no record of it
                   this reader can diff (none, or one another version of
                   the reader wrote), against a kept copy of the previous
                   build (an install
                   folder, read by this reader) or a record
                   \`bench shops --json\` saved on it (with no --branch); the
                   rest of the report stays the stored side's; --replaced
                   <a kept copy of the build the stored fingerprint is> lets
                   --accept hold the functions cited since that acceptance
                   to their bodies there, for whether the fight moved:
                   an acceptance that finds it did not (every change the
                   drift raised needs nothing, no cited body moved) records
                   the build it replaces as the same fight, and
                   tools/release.mjs takes a suite pass on that build for
                   this one
  bench audit      every assumption and gap in the model; a verified row, or
                   any row that carries a measurement, that does not stand on
                   this install - measured on another build, read on code that
                   differs here from the accepted build's, or read on code
                   nothing could re-check here - is marked * and says which
                   first
  bench import     what a character sheet or a combat log says, as the bench
                   reads it: kept, dropped and why (--check for an
                   exporter's tests). Every command that builds takes a
                   sheet as its build with --import <file>
  bench submit     one fight for the project: the build it was fought in
                   and its combat log, names removed, as one zip. Prints
                   what it holds and where it would go, and sends nothing
                   without --send (docs/SUBMITTING.md)
  bench verify     hold the model against a recorded capture and print the
                   per-skill difference, signed. Needs --character <Name>,
                   whose gear comes from the modkit's own inventory dump and
                   whose damage comes from the HLX probe's log - or from a
                   character sheet (--import) and a combat log (--capture),
                   which names its own character. Defaults to
                   the span of the capture's richest snapshot of that
                   character (else its last 3 play sessions, --sessions n),
                   optionally one target archetype (--target). --json <file>
                   writes the whole ledger as JSON beside the printed one (a
                   bare --json prints it instead). This is the only command
                   that can report the model wrong without a person deciding
                   that it is.
                   ONE PIECE OF A CAPTURE: --since <ms> and --until <ms> give
                   a window by its two ends (epoch milliseconds, the log's
                   own ts_ms; either alone leaves the other open), and
                   --window <from>..<to> gives one too and may be repeated
                   for several at once. A given window that holds no row of
                   the character (or none on --target) is refused, with
                   where its rows are. A given window is priced with the
                   snapshot STANDING when it opens - the first written
                   inside it when none stands, else the nearest in time,
                   and the build line says which; --snapshot <n> (or
                   @<ms>) names the build instead, and --snapshots lists
                   every snapshot of the character with what each changed.
                   A window is compared with ONE model fight: when it is
                   several stretches of play that were not played alike
                   (some press, some do not; a buff pressed in few of them)
                   the ledger says so above the table, because PER-HIT then
                   mixes states - which a snapshot's whole span usually
                   does. It also says when a neighbouring snapshot is the
                   same build written again, with rows it did not read.
                   The ledger says when a window holds two builds, when
                   other players hit the same target inside it, when it
                   holds no press (the model then swings its chain and
                   presses nothing) and when it holds no base attack (the
                   model then stands still between presses). What a
                   window with no press holds of skills pressed, or of
                   statuses applied, before it opened is filed CARRIED-IN
                   instead of MISSING, with what the log shows standing at
                   the opening; the model's fight opens on nothing. --split
                   compares ordinary and critical hits apart, which is the
                   comparison to read on a window of a few presses.
                   --behind-fraction <0..1> says which side of the target a
                   window was fought from (1 behind, 0 in front), for a
                   build whose weapon upgrade pays only from behind: the
                   ledger names the perk when the build holds one. A pool
                   other hits pay into is held to SHARE and prints "pool"
                   for PER-HIT.
                   A skill the log holds under two affinities, where the
                   model prices them as two hits (a status's tick and the
                   direct hit its re-application plays), is two rows,
                   <skill> (<Affinity>). The model's fight is as long as
                   --fight says (200 s): on a window where something ramps
                   from nothing - a stack counter - give it the window's
                   own length. --replay plays one window's recorded presses
                   at their own times instead of the model's rotation, which
                   is what holds a use-on-cooldown register to the presses
                   that really found it ready; the window has to say where
                   it starts (--since, or --window <from>..), because that
                   is the fight's first second, and the replayed fight is
                   as long as the window (or as --fight says; fifteen
                   seconds past the last press when the window is left
                   open). A recorded press that falls inside a swing of the
                   chain cuts it, as the game does: before the swing's hit
                   it deals nothing and the chain stays on that link, after
                   it the hit stands and the swing ends there.
                   ONE TARGET: a unit is not one target (three yard dummies
                   are three), so with --target <unit> each row is held to
                   the INSTANCE the character was fighting at that moment -
                   the target of its latest press, or where its latest base
                   attack landed - and what it landed on the unit's other
                   instances meanwhile (a spread, an area) is left out,
                   counted and said. --target <unit>#<n> names one instance
                   as the log writes it; --all-instances reads them all (so
                   does --targets above 1). The ledger prints the capture's
                   damage a second over its time in play beside the model's,
                   and RATE per line: how often it lands, model against
                   capture. A window of many instances is priced as that
                   many fights, each stretch of play on an instance a fight
                   of its own with its own presses replayed (the fight of
                   least measured error); --boss-fight free prices it as
                   one fight of the median time in play on one instead
                   (--instance-span mean|median|weighted names another
                   statistic), and --boss-fight search as that fight in the
                   searched order.
                   --search-rotation [restarts] plays the window's presses
                   in the order the rotation search finds (bench rotation's
                   search, from the free fight's order) where it beats
                   pressing each whenever it is ready, and says which; on a
                   long window it costs a minute or more.
                   A summon's swings are logged under the pet's own skill
                   and compared there when the capture holds them under the
                   character's name (probe v10 on). Slots the snapshot
                   cannot read - the Mage's conduits on build 25782799 -
                   are filled from what the character's own rows show, and
                   the ledger says so; --skills <pool>=<a,b,...> names them
                   (--skills conduits=Mage_Conduit_Power,Mage_Conduit_Power).
                   A given window opens the Mage's fight at the Spark the
                   log carries for its first row: under half the pool no
                   conduit fires until Spark comes back.
                   --capture <file> reads another log than the live
                   hlx/logs/bench-probe.csv (a bare name is looked up in that
                   folder): the probe appends every boot to one log, each
                   opened by a session row naming its build's hlboot.dat,
                   and the ledger says which build its window was recorded
                   on.
                   --dump builds the character from the modkit's inventory
                   dump even when the capture holds a snapshot of it.
                   --target <unit> picks the capture rows (hits on that
                   unit) and prices the model on it, at the level the
                   capture logged. Left out, the window's own rows name it:
                   rows all on one unit are read as --target <that unit>
                   (a combat log's encounter boss, among several), and rows
                   on several units are refused with the list (--price-as
                   reference reads every row, the open-world read).
                   --price-as <target> prices the model on
                   something else (a mode: Ratsar@heroic, a rift:
                   ImpDemon_Rift@scaled, or none). A dummy window recorded
                   before the 2026-10 build is priced on \`none\` by itself:
                   the Dummy had no armour then. A boss logged at MaxLevel
                   stood in Veteran or in Heroic, the capture does not say
                   which, and Heroic reads other armour rows for some: the
                   ledger opens by saying so when it matters, and
                   --price-as <unit>@heroic or @veteran settles it. \`heroic\`
                   speaks for every heroic boss and cannot filter a capture.
                   --capture also reads a combat log another program wrote
                   (docs/COMBAT-LOG.md): a farever-combat-log, or a Wink DPS
                   Meter <id>.json.timeline with its <id>.json beside it.
                   Its whole span is the window unless one is given, its
                   own character is the default --character, and a header
                   that names the difficulty (Veteran, Heroic) prices the
                   model on it unless --price-as, or a mode on --target
                   (Ratsar@heroic), says otherwise. A log whose header
                   names another class than the build's is refused. A Wink
                   summary alone holds totals and no row, and is refused.
                   --import <sheet> builds the character from a character
                   sheet instead of a snapshot or the dump (bench import
                   says what the file holds); no snapshot is chosen then,
                   unless --snapshot names one to take the window from.
                   THE BAR: every line is held to a per-hit band with the
                   confidence interval of its mean (95%) - a line that
                   rolls by each half's mean - and one that rolls nothing,
                   at one value a half both in the log and in the model's
                   own fight, exactly to the log's rounding (one value
                   against the fight's several is a mix of states: it
                   stays unsettled, and out of the priced hits together
                   where the value lies inside the fight's range - outside
                   it, priced there at the range's nearest end);
                   crit rates are held with their binomial interval, once
                   for the lines at one chance. The window is OFF where a
                   test clears the band at its Holm level among the
                   window's tests, or where MISSING is over the band, a
                   line is PHANTOM, an exact half is not the logged value
                   or a 0/1 crit rate is broken; it is met only where its
                   priced hits together, every crit group and
                   all but half a band's share of its lines are met, with
                   MISSING within the band and nothing PHANTOM; the ledger
                   says how many more hits would settle it, and at how many
                   a window of its shape reads met on a model exactly right
                   (simulated: what a session plans for). Only a window
                   the model played as it was played is judged: judge one
                   with --replay --window <from>..<to> (a window with no
                   press is judged as it is). The band is a provisional
                   ±1% (verify.mjs ACCURACY_BAR); --bar <percent> sets it.
                   A build read off a snapshot is checked piece by piece as
                   well (PIECES): each worn piece's level against the one
                   the bench gives it unpinned, the item level the game
                   records on the piece (level x 10 + its rarity's bonus;
                   stars, Flawless and sockets reach the bake, not this
                   row), and its bake against its own affix rows. A
                   snapshot with no damage row under it (--snapshot <n>) is
                   judged on its SHEET and its PIECES alone.
                   --pair <A.json> --pair <B.json> holds two ledgers that
                   verify --json wrote - one character on one target, in
                   two builds (a gear swap on the dummy) - as one paired
                   difference: what its hits moved by from A to B, measured
                   with its interval, against what the model says the
                   change moves them by, the gap held to the bar - and not
                   judged when either window is not - line by line too.
                   It reads no capture and prices nothing again.

The UI in your browser
  The same sheet the packaged desktop app shows, out of this process. It costs
  no Chromium download and needs no code signature to get past SmartScreen, and
  it is how a Linux or macOS player gets the UI at all - the packaged build is
  a Windows binary. Everything is read from your own copy of the game; nothing
  is sent anywhere unless you send a fight to the project yourself, with the
  Send button, and the server listens on this machine only unless you say
  otherwise.

  bench ui --open

  --open                  open the default browser once the server is up
  --port <n>              a fixed port           (default: any free one)
  --host <h>              bind address    (default 127.0.0.1, this machine only)
  --game <path>           your Farever install, if it is not auto-detected

Searching a rotation
  What is searched is a POLICY, not a sequence: an ordered list of (skill,
  condition) that a player can follow, and that transfers across gear because
  its conditions are re-evaluated rather than baked in. A sequence would be
  optimal for one build against one fight, and would learn to dump every
  cooldown before the bell.

  bench rotation --class Warrior --profile armorpen \\
    --pin weapon1=GA_Craft --pin weapon2=GA_Demon

  --rounds <n>            rounds of (search the rotation, then search the kit
                          against it). Default 3; it stops early when neither
                          half moves.
  --restarts <n>          random restarts per rotation search (default 12).
                          Restart 0 always starts from the order the model
                          derives, so the answer can never be worse than it.
  --kit-restarts <n>      restarts for the kit search inside each round (3)
  --validate <n>          how many rolled fights the rotation found is held
                          against the derived order over, to say whether its
                          edge is outside the spread (default 200; 1 skips it)

Stat profiles
  A profile PINS every stat to a flat number, replacing whatever the level curve
  and the gear would produce. Two weapons then differ only in the kit they grant
  and the coefficients they scale by, not in which is the better stat stick. The
  weapon slots stay live; the armour is gone. The rig is 50 everywhere and 100 on
  the one stat a profile names, so "crit" minus "mid" is exactly +50
  CritChanceRating and nothing else moved.

  --profile <name>        zero | mid | strength | dexterity | intellect | faith
                          | vitality | armor | magicarmor | crit | armorpen
                          | spellpen | fervor
  --profile-base <n>      what every stat is pinned to     (default 50)
  --profile-peak <n>      what the named stat is pinned to (default 100)
  --across <p1,p2,...>    (bench weapons) run several corners and report how far
                          the ranking moves between them; (bench rotation)
                          re-evaluate the ONE rotation found at other corners.
  --across-search <list>  (bench rotation) the stronger question: search a FRESH
                          rotation at every corner with the kit held fixed, then
                          cross-evaluate every rotation at every corner. Answers
                          "does a stat repartition change the rotation", and what
                          carrying a single rotation everywhere costs.
  --no-arsenal            (bench weapons) leave the arsenal slot empty
  --pairs                 (bench weapons) sweep every ORDERED (mainhand,
                          arsenal) pair of the best weapons instead
  --top <n>               (with --pairs) how many weapons are paired
                          (default 6, at least 2)

Common flags
  --help, -h              this text
  --version, -V           the version, and nothing else
  --class <name>          Warrior | Rogue | Mage | Priest
  --level <n>             default: the game's MaxLevel
  --verbose               optimize prints the build and where its damage came
                          from. This adds back everything that explains those
                          numbers: the search trace, the rotation's own
                          reasoning, the per-skill refusal causes, the talent
                          coverage note, and the assumptions-and-gaps list
  --goal <g>              dps | hps | sps | ehp | mixed (default dps)
  --weight <g>=<n>        blend goals, e.g. --weight dps=1 --weight ehp=0.25
  --mix <0..1>            the physical share of the damage effective HP is
                          computed against; the rest is magical (default 0.5)
  --slot <slot>           (bench rank, bench items) the slot to rank or list;
                          required there, and bench slots names them
  --all                   (bench rank) every row, not the first fifteen;
                          (bench shops) the shut offers and every shape too
  --no-empty              (optimize, rotation) the search may not leave a slot
                          empty - the off hand excepted
  --workers <n>           (optimize, rotation, weapons, layouts) how many worker
                          threads a search prices its builds on at once - and,
                          in rotation, the lists of a neighbourhood; in weapons
                          and layouts, each search of the sweep (default one a
                          core but one, at most 15, a gigabyte each out of
                          half the memory free when it starts). The answer is
                          the same at any count: workers only price builds,
                          and the search decides in its own order. 0 prices
                          every build on one thread
  --settle-seeds          (optimize) settle every seed's close comparisons over
                          more timelines, not the winner's polish alone:
                          slower. With --settle-unpaired, the search as it ran
                          before it was made faster in 2026-12
  --settle-unpaired       (optimize) price every close pair again over more
                          timelines: none is told apart on its paired 64
  --target <t>            none | dummy | reference | trash | small | big | elite
                          | boss | dungeon | heroic | any unit id   (default
                          boss, 0.40/0.40 at your own level). \`none\` mitigates
                          nothing; \`dummy\` is the training dummy's own row,
                          which carries armour since the 2026-10 build. A unit
                          id stands at its row's level in Normal difficulty;
                          add @veteran or @heroic to stand it at MaxLevel
                          (Heroic also reads its heroic rows - Nepsilon@heroic),
                          @scaled to build its pool at your level, as a rift
                          does. \`bench targets\` prints all of it
  --target-level <n>      the level the foe STANDS at. The resist pool is
                          built at its level and divided at yours, so a foe
                          below you mitigates less than its row says. Overrides
                          whatever the target name implies (see bench targets)
  --fight <s>             how long the simulated fight is    (default 200s)
  --fights <n>            roll the procs for real n times and report the mean
                          and the spread; 1 (the default) folds them in at
                          their expected rate, except a cooldown handed back
                          and a status applied at a chance, and the crits a
                          pool eats, which are rolled over --give-back-fights
                          timelines and averaged. That is not the rolled mean
                          to the decimal - it can read over or under it, and
                          --fps and --fight move it. --fights 200 says by how
                          much
  --give-back-fights <n>  with --fights 1, how many timelines a build holding
                          a cooldown handed back at a chance (Nimble Fingers,
                          Prosecutor, Wild Whirlwind), a status applied at
                          one (Gash) or a pool a crit feeds (Hemorrhage) is
                          played over, those rolls rolled and
                          everything else at its rate
                          (default 512: every build measured reads within
                          0.5% of 20,000 rolled fights there on each of eight
                          seeds, the Warrior at worst 0.25%; the fight line
                          gives the error of their mean). 1 hands the time
                          out evenly spaced, as the bench did before, which
                          reads off the rolled mean by up to 9%. Each
                          timeline is a play of the fight: at 512 one
                          evaluation of such a build takes 4 to 8 times as
                          long as at 1 (0.7 to 1.1 s: Mage, Priest, Warrior)
                          and a Rogue's 33 to 52 times (6.5 to 11 s), at
                          --lookahead 0. A search prices its candidates over
                          8, two that 8 cannot tell apart over 64 and then
                          512, and its finalists over 512: the UI's 60 s Mage
                          search took 2,000 s, where all at 8 took 200 s
  --rotation-file <file>  play an AUTHORED rotation instead of the derived
                          order and the lookahead: the file bench rotation
                          --json writes, a bare ["Skill_A", ...] priority
                          list, or a hand-written text list - a line a press,
                          highest first: <skill id> [if <cond> & <cond>], a
                          # starting a comment, the conditions buff.<status>
                          .up|down, debuff.<status>.up|down, buff|debuff
                          .<status>.remains>=<s>, .stacks>=<n> or <=<n>,
                          cd.<skill><=<s>, ready.<skill>, holding.<skill>
                          (a prayer's id too: ready to be released, or not),
                          charges>=<n>, spark|rage|combopoint>=<n> or <=<n>,
                          swung (you have swung since your last press)
                          (the driver's priority op plays the same file in
                          game). --write-rotation <file> writes the order the
                          fight derived, to start one from. Skills not listed
                          are never pressed. bench
                          sheet --build <that file> plays the rotation saved
                          in it without being asked, as long as the build
                          still holds every skill it presses, and says so
                          on its ROTATION line; a search (optimize, rank) is
                          handed a rotation only by this flag
  --lookahead <s>         seconds of rollout when choosing a cast (default 8);
                          0 gives a plain first-available priority list. The
                          fight is played both ways and the better kept.
  --targets <n>           how many enemies stand in an area  (default 1)
                          Only Area and Aura steps scale with it, and nothing
                          in the data says how many there are - it is an input.
  --target-health <pct>   what percent of its health the target is standing at
                          (default 100). Some script clauses compare the
                          TARGET's health against a threshold - Execution is
                          +25% under 35%; bench audit counts them and says
                          which are priced - and which phase of a fight you are
                          asking about is an input, not something the tool can
                          derive. At 100 an execute rider is correctly worth
                          zero and the output says which ones those were.
  --stars <n|max>         upgrade stars to assume       (default max)
                          Weapons only: the game upgrades weapons, and armour
                          has no upgrade path at all.
  --rarity <list>         restrict to e.g. Rare,Epic
  --rank <n>              weapon mastery rank 1-3      (default max, i.e. fully
                          mastered). A weapon levels with kills and each of its
                          skills - passives included - takes two upgrades, so
                          rank 3 is a weapon you have finished. It applies to
                          weapon skills, combos and weapon passives; class
                          skills do not rank, they take a rune instead.
  --weapon-rank <id>=<n>  one weapon's own rank, where it is not --rank's: an
                          item id ranks every skill the game ranks on it (its
                          combo, skills and passive), a skill id that one
                          skill. Repeat it or list them with commas, e.g.
                          --weapon-rank Crescent_Dance=1 for an arsenal weapon
                          you have not levelled. The game keeps a rank per
                          skill, and what a skill lays takes its rank.
  --class-skills <n>      how many class skills fit on the bar (default 4).
                          Six exist per class, at levels 3/5/10/15/20/30, so a
                          level-25 character has learned five and slots four.
                          That count is not in the game data.
  --rune <skill>=<rune>   fix one rune slot; repeatable, and PER SLOT - every
                          other rune is still searched. Use =none to force it
                          empty
  --talent <node>=<rank>  fix the talent tree; repeatable. Naming ANY node fixes
                          the WHOLE allocation, because the tree has tier
                          thresholds and a half-pinned allocation is not
                          something the search can complete legally. The
                          allocation is checked against the real rules, so a
                          combination a character could not have is refused
  --talent-points <n>     talent points to spend  (default: the full allowance)
  --rarity-cap <r>        highest rarity a roll may reach (default: derived
                          per slot - see bench rarity)
  --no-rarity-roll        pin every weapon to the rarity the CDB authors it at
                          (by default a weapon's rarity is treated as rolled at
                          drop, so Epic and Legendary versions are on the
                          table; gear never rolls one and keeps its row's)
  --exclude <regex>       drop matching item ids       (default: none)
  --include-all           no id exclusions at all, and offer the rows held
                          back by default: what nothing in this install hands
                          out (bench audit says how that is read), a row whose
                          id reads like a dev/test row, and a nameless row
                          nothing names. A --pin takes any of them anyway
  --branch <b>            (bench shops) the server the offers are judged for:
                          live (default, whatever branch the install came
                          from), beta, or a Steam branch such as
                          public-test-branch - placed on its server by the
                          game's own rule. Only Beta-gated merchants differ
  --infusions <list>      which infusions the search may hand out: learnable
                          (default - every one this install does not show to
                          be unobtainable), all, none, or a comma list of ids
                          or names
  --infusion-stat <s>     what an infused piece nobody owns is taken to have
                          rolled as its bonus stat: none (default, priced 0),
                          best, or a rating (CritChance, Fervor,
                          ArmorPenetration, SpellPenetration). Only a piece of
                          the infusion's own faction is ever paid it
  --fervor-scope <s>      all | skills | none   (default all)
                          measured in game: a combo finisher moved by exactly
                          its Fervor, so base attacks get it too
  --no-fervor-damage      the same as --fervor-scope none
  --no-mastery            drop the unverified mastery multipliers
  --tick-source <s>       instigator | carrier   (default instigator)
                          whose Fervor, mastery and crit a status tick takes:
                          the unit that applied it (read on build 25782799,
                          measured on one foe-worn poison on 2026-10-13) or
                          the unit wearing it (the 2026-08-11 build's rule)
  --chain-persists        let the base-attack chain hold its place through a
                          skill cast (reported from play: it does not)
  --behind-fraction <f>   0..1   (default ${BEHIND_SHARE.dummy.share} on a dummy, ${BEHIND_SHARE.other.share} elsewhere)
                          the share of base attacks that land from behind the
                          target. The daggers' upgrade perk pays only there
                          (+8% on its row, more with the weapon's rarity) and
                          where you stand is not in the game data. The
                          default is what the owner's own swings read on
                          build 26954612 (${BEHIND_SHARE.dummy.swings} on a dummy, ${BEHIND_SHARE.other.swings.toLocaleString('en-US')}
                          elsewhere), and bench verify reads a window's own
                          off its swings. 1 is every swing from behind, 0 none
  --pickups <f>           0..1   (default 1)
                          the share of a weapon passive's ground drops you
                          walk into, for a cast armed by collecting them (the
                          clouds a censer drops around you). The drops are on
                          an authored timer; whether you reach one is not in
                          the game data. 1 takes every drop the moment it
                          lands and is not a measurement - a build that holds
                          such a passive says what rides on it, and bench
                          audit names the rows and their numbers
  --catches <f>           0..1   (default 1)
                          the share of a thrown weapon's landings you walk
                          into, for a status the catch lays (Spinning
                          Crescent's Snowballs). Where it lands is random and
                          whether you reach it is not in the game data: 1 is
                          the build played well, every throw caught (six boss
                          fights of one player caught 194 of 623); bench
                          verify reads a window's own
  --volley-lands <f>      0..1   (default 1)
                          the share of a volley thrown all around you that
                          reaches the target (Snowballs' twenty a weapon
                          skill). Where you stand is not in the game data: 1
                          is every snowball on the target (the same six
                          fights put 4.4 of a volley on the boss); bench
                          verify reads a window's own
  --spark-surge           play Spark Surge, pressed the moment its gauge is
                          full: 10 particles a first hit to 100, then 20s
                          that bank 20% of your damage and pay it back as Raw
                          damage at the end. Off by default: the gauge's skill
                          sits on no class's own unit row (bench audit).
                          Refused, naming the part not read, where this
                          install does not read the bank or the gauge
  --spark-cube            use one Spark Cube at the pull (the same 20s; one
                          charge, refilled at an Obelisk). Off by default.
                          Refused, naming the part not read, where this
                          install does not read the bank or has no cube
  --drops <s>            authored | scaled   (default scaled)
                          whether an unpinned WEAPON or piece of WORN ARMOUR
                          is priced at its own row's level or as a drop at
                          yours, the row's level then being a floor (measured:
                          armour whose row authors level 1 logs 25 on a
                          level-25 character). A neck or ring that is not
                          crafted is world loot, and so is some armour: made
                          only within a band of its row's level, so scaled it
                          stands at yours up to that band's top (a level-15
                          necklace at 17, as the capture logged; a level-2
                          chest at 4; from build 27062809, whose data holds
                          no band, from its row's level to the level below
                          the next row of its kind; bench audit says what is
                          inferred).
                          Whatever is crafted keeps its row's level either way.
                          Only a weapon rolls its rarity
  --swing-floor <s>       the measured floor on a chain link's swing period
                          (default 0; --swing-floor 0.7 restores the old read)
  --fps <n>               the frame rate you play at (default 60). Every cast
                          ends on a frame and the next starts on the frame
                          after, 1.5 frames a cast, a frame more where a
                          step that starts with it holds it and half a
                          frame where one that starts later does (measured on the
                          dummies: 4.9% on a dagger chain at 102 fps, 8.4%
                          at 60); 0 prices every span as its rows author it
                          with no frame (not an older tree's numbers). The game's
                          own Framerate setting is a cap, not the rate you
                          reach. bench verify prices a bench-probe window at
                          the frame its own rows show; a combat log records
                          none, so give --fps there (else a saved build's
                          rate, or 60). --json records the rate and its source
  --build <file.json>     start from a saved build - either a bare loadout or
                          the envelope --json writes, whose recorded goal,
                          target, level, fight and pins become the defaults
  --import <file>         start from a build another program wrote down: a
                          character sheet (docs/CHARACTER-SHEET.md), a modkit
                          inventory dump (with --class, or beside a combat
                          log of its character - verify --capture, submit
                          --log - in the class the log names), a bare
                          loadout or a saved envelope - every shape bench
                          import reads. What it recorded is held, empty
                          included; what it left out is searched and named;
                          a typed --pin, --skills, --rune or --talent wins
                          for what it names; its weapon-skill rank is the
                          default --rank.
                          What was read and dropped is printed first. Not
                          with --build or a questlog link, nor on a command
                          that builds nothing (classes, slots, targets,
                          talents, profiles, rarity, audit, ui, update,
                          sessions)
  --json <file.json>      write the result as JSON. A bare --json prints it
                          instead (update writes bench-drift.json; optimize,
                          rotation and layouts need the file named); a
                          command that writes no JSON refuses the flag. What
                          sheet, rank, optimize, rotation and layouts write
                          is a build --build reads back to reproduce the
                          run; audit, talents, verify, import, update and
                          sessions write a report, not a build
  --game <path>           the Farever install, if it cannot be found. Without
                          it the bench reads FAREVER_DIR, then the install it
                          found last (remembered in .cache/game-path.txt),
                          then Steam's own library list and the usual paths
                          - so --game or FAREVER_DIR is how a kept copy of
                          another build is read instead of the one Steam has
                          installed

Pinning
  --pin chest=Chest_RManfish_Cle       fix an item
  --pin weapon1=Sword_Swarm*3          fix an item at 3 upgrade stars
  --pin trinket=none                   force a slot empty
  --pin feet/enchantfeet=none          force one socket empty
  --pin weapon1=Spear_Eruption@Epic    a weapon at the rarity it rolled (only a
                                       weapon rolls one - gear keeps its row's)
  --pin weapon1=Spear_Eruption^10*0    an instance that dropped at level 10, 0 stars
  --pin chest=Chest_EBee_Fig~Infusion_Bee_DPS/CritChance
                                       an infused piece: ~<infusion>, then
                                       optionally /<the rating its bonus stat
                                       rolled> and ! if the piece is Prismatic.
                                       ~none pins it not infused; with no ~ part
                                       the search chooses the infusion
  --pin neck=Necklace_Z2RCraft+MaPen   craft jewellery pays ONE of the generic
                                       aptitudes it names; this picks which

A questlog.gg build, as pins
  Hand any command a character-builder link and it is fetched, translated into
  the pins above, and run. The class and the level come from the link, so
  neither has to be typed, and anything you DO type wins over what the link
  said - so the last line below asks what that build looks like at level 20
  with a different trinket.

  bench sheet     https://questlog.gg/farever/en/character-builder/<slug>
  bench optimize  https://questlog.gg/farever/en/character-builder/<slug>
  bench optimize  <link> --level 20 --pin trinket=Trinket_Kobold

  --questlog <slug>        the same thing by slug, when a link is awkward
  --questlog-build <n>     which of the character's builds, from 0  (default 0)

  Whatever questlog records and the bench cannot take is printed before the
  run rather than dropped - the cosmetic slots, per-skill arsenal ranks, runes
  on skills the build has no slot for, and the class-skill bar, which questlog
  does not store at all. That last one is why an imported build is not quite
  fully pinned: the bench still searches which class skills are on the bar.
  This, and sending a fight to the project, or asking for its deletion, when
  you do it yourself (bench submit --send or --delete, or the UI's Send and
  Delete), are the only things in the tool that touch the network.
  To see the translation without running it:
    node tools/questlog-import.mjs <link>

Importing a character sheet
  A character sheet is the build a real character wears, written down by
  whatever could read it - an in-game mod, the bench's own save, the modkit's
  login dump (docs/CHARACTER-SHEET.md is the format for an exporter's author).
  Every command that builds takes one as its build with --import <file>.

  bench import <file>     what the file says, as the bench reads it: the
                          character, what was kept, what was dropped and why,
                          what was left open. It reads a combat log too
                          (docs/COMBAT-LOG.md) and says what it holds. It
                          runs nothing.
  --check                 exit 1 when anything was dropped, not understood or
                          listed unreadable (a sheet), or when the log reader
                          names a problem - for an exporter's own tests
  --json <out>            the same as data: for a sheet, {kind, sourceFormat,
                          sheet, report} - under "sheet" the version-1 sheet
                          of what it recorded, as the bench read it (what it
                          left out is left out; a piece's stars, rarity and
                          flags are written as priced), which --import and
                          bench import read back; for a log, its dialect,
                          figures and sentences (a bare --json prints it
                          instead)
  --class, --level        for a file that does not carry them (a modkit dump)

Sending a fight to the project
  The bench gets closer to the game each time its numbers are held against a
  real fight. bench submit packs one - the build it was fought in and its
  log, every other player's name removed and yours made "Submitter", as one
  zip whose files have fixed names - and prints what it holds and where it
  would go. Nothing leaves this machine without --send (or --delete, which
  asks for the deletion of a fight you sent). docs/SUBMITTING.md says what is
  sent, where it goes, and how its deletion is asked for.

  bench submit --log fight.jsonl --import sheet.json
  bench submit --log <id>.json.timeline --import farever-inventory-<Name>.json
  bench submit --log fight.jsonl --import sheet.json --zip fight.zip --send

  --log <file>            the fight: a farever-combat-log (docs/COMBAT-LOG.md),
                          gzipped or not, or Wink's <id>.json.timeline - its
                          <id>.json beside it is read with it, and said
  --summary <file>        Wink's summary for that timeline, named by hand
                          (given with no --log, it is sent as totals only,
                          and the fight is incomplete)
  --import <file>         the build, as an exporter in the game wrote it: a
                          character sheet whose source.exporter names one,
                          or a modkit inventory dump (--class and --level
                          for a file that does not carry them). The bench's
                          own builds are refused before anything is read -
                          "The build was not exported from the game." - a
                          build typed by flags (--class, --level, --pin,
                          --no-augment, --skills, --rune, --talent, --stars,
                          --rank, --questlog <slug>), a saved one (--build,
                          or given to --import) and a sheet farever-bench
                          wrote: each is the bench's guess, and proves
                          nothing about the fight. Nothing else the build
                          commands take is read here
  --note <text>           a note for the maintainer, 2000 characters at most
                          (private with --send, public on the manual route)
  --keep-name             keep your character's name where your files had it
  --zip [<file>]          save the bundle; with no name, as farever-bench-
                          submission-<first 8 of its id>.zip (-incomplete.zip
                          for an incomplete fight), which names nothing of
                          yours. Never written over a file it was built
                          from, a receipt, or anything but a bundle.
                          Attached to a new issue by hand, every file in it
                          is public. Refused for a sheet that does not
                          match its log, as --send is
  --send                  upload it to the project's folder on pCloud, where
                          only the maintainer can read it; nothing is made
                          public. Its receipt is written BEFORE it is
                          sent - beside the zip (<name>.receipt.json), or
                          with no --zip in the folder the UI keeps its
                          receipts in (.cache/submit-receipts), never the
                          current folder - so the deletion of a fight whose
                          answer is lost can still be asked for. Refused
                          while no upload link is set (naming the GitHub
                          form to use instead), and when the sheet does not
                          match the log - another class (a --class naming
                          the sheet's own class says the log is wrong),
                          another level, or a part of the build the fight
                          shows and the sheet records otherwise. A run
                          says "Complete." or "Incomplete - missing:" and
                          the list; an incomplete fight is not sent
  --incomplete            with --send: upload an incomplete fight anyway,
                          as <id>.incomplete.zip, its manifest saying what
                          is missing. It overrides no other refusal
  --receipt <file>        build the bundle again as the one that receipt names
                          (its id, key and time), held to the SHA-256 the
                          receipt carries: anything but that zip is refused -
                          other files, note or flags, or the same ones after
                          an update of the game or of the bench. Sent
                          again after a lost answer, it is the same bundle
                          under the same id: if the first did arrive, the
                          maintainer drops the duplicate. A receipt whose
                          fight arrived, or one written for another upload
                          link, is not sent (--zip still saves it)
  --delete <receipt>      ask for a sent fight's deletion: a small request
                          goes to the project's pCloud folder, and the
                          maintainer deletes the fight and the request when
                          they next read it. Asked only through this copy's
                          own upload link; a receipt of another is refused,
                          unless FAREVER_BENCH_UPLOAD_LINK names that one

  FAREVER_BENCH_UPLOAD_LINK, when set, is the upload link sending goes
  through instead of the project's own; none or off switches sending off.

Skill selection
  --skills weapon1=Skill1,Passive      slot two of the three a weapon offers
  --skills prayers=Smite,Life          choose the prayer sequence
  (left alone, the optimiser chooses and prints what it dropped)
  --no-augment weapon1                 no augments at all on that slot

Example
  bench optimize --class Priest --pin weapon1=Sword_Swarm --no-augment weapon1
`;

// --- a questlog.gg link, as pins -------------------------------------------
// One of the two places the bench reaches the network; the other is
// src/submit.mjs, which sends a fight to the project only on `bench submit
// --send` or the UI's Send button, and asks for one's deletion only on `bench
// submit --delete` or the UI's Delete (test/run.mjs "network call sites"
// holds the tree to exactly those). A link is turned into the same
// --pin/--skills/--talent/--rune flags a person would have typed, and pushed
// in FRONT of the ones they did type - so anything named on the command line
// overrides what the link said rather than fighting it.
const QUESTLOG_LINK = /questlog\.gg|character-builder/i;

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`questlog answered ${r.status} ${r.statusText}\n  ${url}`);
  return r.json();
}

// The commands whose second argument is their own: `bench import <file>`
// reads that file, and `bench submit` takes its files by flag. A link is not
// looked for there, and nothing there is refused as stray.
const OWN_ARGUMENTS = new Set(['import', 'submit']);

async function applyQuestlog(args) {
  const flagged = typeof args.flags.questlog === 'string' ? args.flags.questlog : null;
  // `bench import` reads a file and builds nothing: a link would be fetched
  // for a command that never looks at it.
  if (args._[0] === 'import' && (flagged || args.flags['questlog-build'] != null)) {
    die('bench import reads a file and does not build from a questlog link - give the link to the command that runs the build');
  }
  const positional = OWN_ARGUMENTS.has(args._[0]) ? [] : args._.slice(1);
  const link = flagged ?? positional.find((a) => QUESTLOG_LINK.test(a)) ?? null;
  // A second positional has never meant anything, so anything else there is a
  // mistake worth naming rather than ignoring.
  const stray = positional.filter((a) => a !== link);
  if (stray.length) {
    die(`unexpected argument "${stray[0]}"\n` +
      '  the only thing a second argument can be is a questlog.gg build link');
  }
  if (!link) return;
  // Two builds to start from, and nothing to say which one: the link would be
  // pushed in front as typed pins and merged with the imported file's.
  if (args.flags.import != null) {
    die('--import and a questlog link are both the build a command starts from - give one of them');
  }

  const slug = slugOf(link);
  const character = await getJson(endpoints(slug).character);
  const authorSlug = character?.result?.data?.character?.user?.slug;
  if (!authorSlug) throw new Error('the questlog payload names no author, so its talents cannot be reached');
  const talents = await getJson(endpoints(slug, authorSlug).talents);

  const which = args.flags['questlog-build'];
  const buildIndex = which == null || which === true ? 0 : Number(which);
  if (!Number.isInteger(buildIndex) || buildIndex < 0) die('--questlog-build needs a whole number from 0');

  const build = normalize(character, talents, { buildIndex });
  const out = translate(build, createEngine({ quiet: true }));

  // The link carries a class and a level, so neither has to be typed - but a
  // typed one still wins, which is what makes "this build at level 20" work.
  if (typeof args.flags.class !== 'string') args.flags.class = out.class;
  if (args.flags.level == null || args.flags.level === true) args.flags.level = String(out.level);

  const ahead = (key, vals) => {
    if (vals.length) args.repeated[key] = [...vals, ...(args.repeated[key] ?? [])];
  };
  ahead('pin', out.pins.filter((p) => !p.isSkills).map((p) => p.arg));
  ahead('skills', out.pins.filter((p) => p.isSkills).map((p) => p.arg));
  ahead('talent', out.talentPins.map((t) => t.arg));
  ahead('rune', out.runePins.map((r) => r.arg));
  ahead('weapon-rank', out.rankPins.map((r) => r.arg));

  console.log(f.bold(build.name) + f.dim('  by ' + (build.author ?? '?') + '  -  questlog.gg/'
    + slug + (build.buildCount > 1 ? '  (build ' + (buildIndex + 1) + '/' + build.buildCount + ')' : '')));
  for (const w of out.warnings) console.log(f.warn('  ' + w));
  console.log();
}

// The commands that read --character. One entry today; a command that learns
// to build from a dump or a snapshot adds itself here.
const READS_CHARACTER = new Set(['verify']);

// The flags `bench verify` reads and no other command does: the capture and
// its window, the build it is priced with, the target it is priced on, the
// bar and the paired ledgers. FLAGS is one table for every command, so each
// of these was taken anywhere else and never looked at - `bench audit --bar 1`,
// `bench classes --pair x.json --pair y.json` and `bench audit --price-as
// Dummy` all exited 0 with nothing said - and they are refused there, as
// --character is. A command that learns to read one leaves this list for it.
const VERIFY_ONLY = ['capture', 'sessions', 'dump', 'since', 'until', 'window', 'snapshot', 'snapshots',
  'split', 'replay', 'all-instances', 'price-as', 'bar', 'pair'];
// ...and the commands that read one of them too: `bench sessions` plans from
// the capture --capture names (the install's own log without it).
const VERIFY_ALSO = { capture: ['sessions'] };

// The commands that build nothing from a build source, and so refuse
// --import: they list the data (classes, slots, targets, talents, profiles,
// rarity, audit), serve the UI, or read the game for a patch (update, and
// sessions, which plans what the game must settle). A command that learns to
// read a build (loadBuild) leaves this list.
const NO_BUILD = new Set(['classes', 'slots', 'targets', 'talents', 'profiles', 'rarity', 'audit', 'ui', 'update', 'sessions']);

// The flags `bench submit` reads and no other command does. Anywhere else
// they would be stored and never looked at - `bench verify --log <fight>`
// pricing the live capture instead of the fight named - so they are refused.
// (--note is `bench update`'s too: the note a re-read or a settlement is
// recorded with, which update refuses without one of those.)
const SUBMIT_ONLY = ['log', 'summary', 'note', 'keep-name', 'zip', 'send', 'incomplete', 'receipt', 'delete'];
const ALSO_READ = { note: ['update'] };

// The commands that read --json, and what a bare --json (no file) does there:
// 'stdout' prints the JSON instead of the text, 'default' writes the command's
// own file in the current folder (update), 'file' needs the file named. `bench
// audit --json <file>`, `rank`, `talents` and `sheet` used to take the flag and
// write nothing, with exit 0 - the next `sheet --build` of that file died on
// ENOENT - and `verify --json <file>` printed to stdout and never wrote the
// file. A command that writes no JSON refuses the flag, as --character is
// refused. A command that learns to write one adds itself here.
const READS_JSON = {
  sheet: 'stdout', rank: 'stdout', audit: 'stdout', talents: 'stdout', verify: 'stdout', import: 'stdout',
  // (`bench shops --json <file>` is the record --acquisition-from diffs.)
  shops: 'stdout',
  // (`bench sessions --json` prints the plan; with a file it writes it and
  // prints the summary.)
  sessions: 'stdout',
  update: 'default', optimize: 'file', rotation: 'file', layouts: 'file',
};

async function main(argv) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  // Before the usage, so a bare `bench --version` answers the question asked
  // rather than printing two hundred lines that do not contain the answer.
  if (args.flags.version || args.flags.V) { console.log(VERSION); return; }
  if (!cmd || args.flags.help || args.flags.h) { console.log(USAGE); return; }
  const fn = commands[cmd];
  if (!fn) die(`unknown command "${cmd}"\n\n${USAGE}`);
  // --character names the character a capture recorded, and `verify` is the
  // one command that reads it. Everywhere else it was ignored without a word:
  // `bench sheet --class Warrior --character Emsai` printed an empty sheet.
  if ((args.flags.character ?? args.flags.char) != null && !READS_CHARACTER.has(cmd)) {
    die(`--character is read by \`bench verify\` only. \`bench ${cmd}\` would ignore it: `
      + 'a build is given with --class and --pin, or a questlog link.');
  }
  // --branch names the server `bench shops` judges offers for. Every other
  // command models the live server, and would take it without a word.
  // --workers is the searches' - optimize's, rotation's two halves, and each
  // search of a weapons or layouts sweep; no other command prices on workers.
  if (args.flags.workers != null && !['optimize', 'rotation', 'weapons', 'layouts'].includes(cmd)) {
    die(`--workers is read by \`bench optimize\`, \`bench rotation\`, \`bench weapons\` and \`bench layouts\` only. \`bench ${cmd}\` would ignore it.`);
  }
  // ...and --settle-seeds and --settle-unpaired are the optimize search's.
  for (const flag of ['settle-seeds', 'settle-unpaired']) {
    if (args.flags[flag] != null && cmd !== 'optimize') {
      die(`--${flag} is read by \`bench optimize\` only. \`bench ${cmd}\` would ignore it.`);
    }
  }
  if (args.flags.branch != null && cmd !== 'shops') {
    die(`--branch is read by \`bench shops\` only. \`bench ${cmd}\` would ignore it: every other command judges what is obtainable on the live server.`);
  }
  // ...and the rest of verify's own (VERIFY_ONLY).
  const verifyFlags = cmd === 'verify' ? [] : VERIFY_ONLY.filter((flag) => (args.flags[flag] != null || (args.repeated[flag] ?? []).length) && !VERIFY_ALSO[flag]?.includes(cmd));
  if (verifyFlags.length) {
    const readers = ['verify', ...(VERIFY_ALSO[verifyFlags[0]] ?? [])].map((c) => `\`bench ${c}\``).join(' and ');
    die(`--${verifyFlags[0]} is read by ${readers} only, and \`bench ${cmd}\` would ignore it`
      + (cmd === 'import' && verifyFlags[0] === 'capture' ? ' - bench import reads a combat log as its own argument: bench import <file>.' : '.'));
  }
  // --import is a build to start from, and these commands start from none.
  // Read anyway, the file was validated and its whole report printed above a
  // listing that never looked at it (`bench talents --import <a Rogue>`
  // printed the Rogue's report, then every class's tree from the Warrior's).
  if (args.flags.import != null && NO_BUILD.has(cmd)) {
    die(`--import is a build to start from, and \`bench ${cmd}\` builds nothing from one`
      + (cmd === 'ui' ? ' - the Import button in the UI reads the same files.'
        : ['talents', 'profiles', 'targets', 'rarity'].includes(cmd) ? ' - --class and --level say what it is asked about.' : '.'));
  }
  const submitFlags = cmd === 'submit' ? [] : SUBMIT_ONLY.filter((flag) => args.flags[flag] != null && !ALSO_READ[flag]?.includes(cmd));
  if (submitFlags.length) {
    // Who reads it: submit, and whatever command the table says reads it too.
    const readers = ['submit', ...(ALSO_READ[submitFlags[0]] ?? [])].map((c) => `\`bench ${c}\``).join(' and ');
    die(`--${submitFlags[0]} is read by ${readers} only, and \`bench ${cmd}\` would ignore it`
      + (cmd === 'verify' && submitFlags[0] === 'log' ? ' - bench verify reads a combat log with --capture <file>.'
        : cmd === 'import' && submitFlags[0] === 'summary' ? ' - bench import reads a Wink timeline with the summary beside it.' : '.'));
  }
  // ...and the other way round: what `bench submit` would not read is
  // refused there, before a questlog link is fetched.
  if (cmd === 'submit') {
    const unread = submitUnread(args);
    if (unread) die(unread);
  }
  // --json, where the command writes none, or needs the file named (READS_JSON).
  if (args.flags.json != null && cmd !== 'submit') {
    if (!Object.hasOwn(READS_JSON, cmd)) {
      die(`--json is not read by \`bench ${cmd}\`, which writes nothing as JSON and would ignore it.\n`
        + `  The commands that write JSON: ${Object.keys(READS_JSON).map((c) => `bench ${c}`).join(', ')}.`);
    }
    if (READS_JSON[cmd] === 'file' && typeof args.flags.json !== 'string') {
      die(`bench ${cmd} --json needs the file to write: --json <file.json>`);
    }
  }
  try {
    await applyQuestlog(args);
    // `verify` streams a capture, so a command may be async now. Awaiting a
    // non-promise is free, and without it a rejection would escape this catch.
    await fn(args);
  } catch (e) {
    die(`\n${e.message}\n` + (process.env.BENCH_DEBUG ? '\n' + e.stack : f.dim('\n(BENCH_DEBUG=1 for a stack trace)')));
  }
}

main(process.argv.slice(2));
