#!/usr/bin/env node
// ---------------------------------------------------------------------------
// release.mjs - cut a version: run the suite, bump both package.json files,
// write the changelog entry, build the download, print the new version.
//
//   node tools/release.mjs <patch|minor|major> [--notes "..."] [--notes-out f]
//   node tools/release.mjs --zip-only          the download, no bump, no writes
//   node tools/release.mjs --check             may this tree be released? exit 0/1
//
// Zero dependencies, git through child_process, stdout is ONLY the new version
// so CI can do `VERSION=$(node tools/release.mjs patch)`; every other word
// goes to stderr. `--zip-only` puts the zip's path there instead, because that
// is the one thing a caller wants back from a run that changes nothing.
//
// It writes files and nothing else - no commit, no tag, no push. A release is
// a human (or a workflow) deciding to publish; this script only prepares the
// diff, which also means running it locally to see what a release WOULD say
// costs nothing but a `git checkout`.
//
// The two package.json versions move together on purpose: the UI reports
// `meta.version` from the root one while the exe is stamped from ui's, and a
// user reading "0.3.1" in the window while holding "0.2.0" the binary has no
// way to tell which is true. So a mismatch is a hard stop, not a fixup.
//
// Double-bumping is the failure mode that matters (run twice, and 0.1.0
// becomes 0.3.0 with a changelog that lies about both). Four guards, all of
// them fatal: package.json's version must still match HEAD's - a bump that is
// written but not yet committed is a release in flight, not a starting point -
// the two package versions must agree, the tag v<new> must not exist, and
// CHANGELOG.md must not already carry a `## [<new>]` heading.
// ---------------------------------------------------------------------------

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, readFileSync, writeFileSync, readdirSync, statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { availableParallelism, freemem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { findGame } from '../src/lib/game.mjs';
import { treeHash, loadSuiteStamp, suiteGate, liveAcceptanceGate, loadAcceptedStamp, loadFingerprint, levelsShaOf, recipeOf } from '../src/drift.mjs';
import { knownInstallDir, installIdentity, branchVerdict } from '../src/drift.mjs';
import { loadCdb } from '../src/cdb.mjs';
import { zipBytes, ZipError } from '../src/lib/zip.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const say = (...a) => console.error(...a);

function die(msg) {
  console.error(`release: ${msg}`);
  process.exit(1);
}

function git(args, { soft = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (e) {
    if (soft) return null;
    die(`git ${args.join(' ')} failed: ${String(e?.stderr || e?.message).trim()}`);
  }
}

// --- arguments --------------------------------------------------------------

function parseArgs(argv) {
  const out = { bump: null, notes: '', notesOut: null, skipTests: false, zipOnly: false, unverified: false, check: false, shards: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--notes') out.notes = argv[++i] ?? '';
    else if (a.startsWith('--notes=')) out.notes = a.slice(8);
    else if (a === '--notes-out') out.notesOut = argv[++i] ?? null;
    else if (a.startsWith('--notes-out=')) out.notesOut = a.slice(12);
    else if (a === '--skip-tests') out.skipTests = true;
    else if (a === '--shards' || a.startsWith('--shards=')) {
      const v = a === '--shards' ? argv[++i] : a.slice(9);
      if (!/^\d+$/.test(v ?? '') || Number(v) < 1 || Number(v) > 32) die(`--shards takes a whole number of processes from 1 to 32, got ${JSON.stringify(v ?? null)}`);
      out.shards = Number(v);
    }
    else if (a === '--unverified') out.unverified = true;
    else if (a === '--check') out.check = true;
    else if (a === '--zip-only') out.zipOnly = true;
    else if (a === '-h' || a === '--help') {
      say('usage: node tools/release.mjs <patch|minor|major|none> [--notes "..."] [--notes-out FILE]');
      say('                              [--skip-tests] [--unverified] [--shards N]');
      say('       node tools/release.mjs --zip-only');
      say('       node tools/release.mjs --check');
      say('');
      say('  --skip-tests  do not run test/run.mjs here. The committed suite stamp');
      say('                (model/suite-pass.json) still has to vouch for this tree.');
      say('  --shards N    how many processes test/run.mjs is spread over (its own');
      say('                --shards: one result, one stamp). Left out, as many as this');
      say('                machine has cores and memory for, eight at most; 1 runs it in');
      say('                one process, as `node test/run.mjs` does.');
      say('  --unverified  release with nothing vouching for it. Said in the changelog');
      say('                entry and in the release notes. It never releases a model');
      say('                accepted with --preview: it stands in for a suite stamp only.');
      say('  --check       evaluate that gate and exit 0 or 1. Runs nothing, writes nothing.');
      say('');
      say('  patch|minor|major  the new version\'s entry is the text under CHANGELOG.md\'s');
      say('        "## [Unreleased]" heading, which stays, empty, above it; --notes goes on');
      say('        top. With no such text the entry is the commit list since the last tag.');
      say('');
      say('  none  cut the version already in package.json instead of raising it.');
      say('        The first release needs it: 0.1.0 is written in the manifests');
      say('        and in the README, and every other bump would publish 0.1.1.');
      process.exit(0);
    } else if (!out.bump) out.bump = a;
    else die(`unexpected argument: ${a}`);
  }
  // --zip-only writes nothing and moves no version, so there is nothing to
  // bump and naming one would be a lie about what the run did.
  if (out.zipOnly) {
    if (out.bump) die('--zip-only builds the download from the version already in package.json - drop the bump');
    return out;
  }
  if (out.check) {
    if (out.bump) die('--check only answers whether this tree may be released - drop the bump');
    return out;
  }
  if (!['patch', 'minor', 'major', 'none'].includes(out.bump))
    die('first argument must be patch, minor, major or none');
  return out;
}

// --- versions ---------------------------------------------------------------

// A targeted rewrite, not JSON.stringify: these files are hand-formatted
// (inline keyword arrays, nested build config) and a release should show one
// changed line in the diff, not a reflow of the whole file.
const VERSION_RE = /("version"\s*:\s*")([^"]+)(")/;

function readVersion(file) {
  const m = VERSION_RE.exec(readFileSync(file, 'utf8'));
  if (!m) die(`no "version" field in ${file}`);
  return m[2];
}

function writeVersion(file, from, to) {
  const src = readFileSync(file, 'utf8');
  const m = VERSION_RE.exec(src);
  if (!m || m[2] !== from) die(`${file} no longer reads ${from} - refusing to write`);
  writeFileSync(file, src.slice(0, m.index) + m[1] + to + m[3] + src.slice(m.index + m[0].length));
}

function bumped(version, kind) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) die(`version ${version} is not x.y.z - bump it by hand`);
  let [major, minor, patch] = m.slice(1).map(Number);
  // `none` cuts what the manifests already say. The first release needs it:
  // 0.1.0 is written in both package.json files and quoted in the README's
  // download links, and every other kind would publish 0.1.1 and make those
  // links wrong on day one.
  if (kind === 'none') return version;
  if (kind === 'major') { major++; minor = 0; patch = 0; }
  else if (kind === 'minor') { minor++; patch = 0; }
  else patch++;
  return `${major}.${minor}.${patch}`;
}

// npm ci does not care about the lockfile's own version field, but a lock
// claiming 0.1.0 next to a package claiming 0.2.0 is a lie somebody will
// eventually read. Best effort: only rewritten when it still says the old one.
// Only the lock's own two version fields - its top one and its root package's
// (packages[""]) - are the project's: a dependency at the same number
// (node_modules/source-map is 0.6.1) is not, and a rewrite of every
// "version" equal to the old one moved it too.
function syncLock(file, from, to) {
  if (!existsSync(file)) return;
  const src = readFileSync(file, 'utf8');
  let lock;
  try { lock = JSON.parse(src); } catch { return; }
  let moved = false;
  if (lock.version === from) { lock.version = to; moved = true; }
  if (lock.packages?.['']?.version === from) { lock.packages[''].version = to; moved = true; }
  if (!moved) return;
  // npm writes it two-space indented, with a closing newline, in this order.
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  writeFileSync(file, JSON.stringify(lock, null, 2).replace(/\n/g, eol) + eol);
}

// --- the commit list --------------------------------------------------------

// Subjects since the last v* tag. No tag yet (a first release) means the whole
// history, which is right: everything in it is new to whoever downloads it.
function subjectsSince(prevTag) {
  const range = prevTag ? `${prevTag}..HEAD` : 'HEAD';
  const out = git(['log', '--no-merges', '--pretty=format:%s', range], { soft: true });
  if (out == null) return [];
  return out.split('\n').map((s) => s.trim())
    // The previous release's own bookkeeping commit is not news.
    .filter((s) => s && !/^release v?\d+\.\d+\.\d+/i.test(s));
}

// `ui: fixed the picker` style subjects group under their prefix; a one-off
// prefix is not a group, it is a sentence with a colon in it, so a prefix
// needs at least two commits before it earns a heading.
function group(subjects) {
  const prefixOf = (s) => {
    const m = /^([a-z][a-z0-9._/-]{0,20}(?:\([^)]{1,30}\))?)!?:\s+(\S.*)$/.exec(s);
    return m ? { key: m[1], rest: m[2] } : null;
  };
  const counts = new Map();
  for (const s of subjects) {
    const p = prefixOf(s);
    if (p) counts.set(p.key, (counts.get(p.key) ?? 0) + 1);
  }
  const groups = new Map();
  const loose = [];
  for (const s of subjects) {
    const p = prefixOf(s);
    if (p && counts.get(p.key) >= 2) {
      if (!groups.has(p.key)) groups.set(p.key, []);
      groups.get(p.key).push(p.rest);
    } else loose.push(s);
  }
  const sections = [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([key, lines]) => ({ title: key, lines }));
  if (loose.length) sections.push({ title: sections.length ? 'Other' : 'Changes', lines: loose });
  return sections;
}

function sectionBody(sections, notes) {
  const out = [];
  if (notes.trim()) out.push(notes.trim(), '');
  if (!sections.length) out.push('- No commits since the previous release.', '');
  for (const s of sections) {
    if (sections.length > 1 || s.title !== 'Changes') out.push(`### ${s.title}`, '');
    for (const line of s.lines) out.push(`- ${line}`);
    out.push('');
  }
  return out.join('\n').replace(/\n+$/, '\n');
}

// --- changelog --------------------------------------------------------------

const CHANGELOG_HEAD = `# Changelog

Every release of farever-bench, newest first:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) shape,
[semver](https://semver.org/spec/v2.0.0.html) numbers. \`package.json\` and
\`ui/package.json\` always carry the same version - \`tools/release.mjs\` moves
them together and refuses to run when they disagree.
`;

// The text under `## [x.y.z]`, up to the next `## ` heading. Used when a
// release cuts a version whose section was written by hand rather than
// generated - the release page should show what the changelog says.
function sectionOf(file, version) {
  if (!existsSync(file)) return null;
  // Split on the headings rather than matching across them: a lookahead of
  // `^## |\s*$` is zero-width at the first line end, so it captured nothing
  // and every release silently fell back to the raw commit list.
  const lines = readFileSync(file, 'utf8').split('\n');
  const head = new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return rest.slice(0, end < 0 ? rest.length : end).join('\n').trim() || null;
}

function prependSection(file, heading, body) {
  const src = existsSync(file) ? readFileSync(file, 'utf8') : CHANGELOG_HEAD;
  const entry = `${heading}\n\n${body}`;
  // A file that keeps an `## [Unreleased]` heading gets the new version
  // UNDER it (see unreleasedOf): inserted above the first `## ` heading, the
  // version landed above the Unreleased section and stranded it below.
  const draft = unreleasedOf(src);
  if (draft) {
    const after = draft.lines.slice(draft.end).join('\n');
    return `${draft.lines.slice(0, draft.start + 1).join('\n')}\n\n${entry}${after ? `\n${after}` : ''}`;
  }
  const ix = src.search(/^## /m);
  if (ix < 0) return `${src.replace(/\s*$/, '\n')}\n${entry}`;
  return `${src.slice(0, ix)}${entry}\n${src.slice(ix)}`;
}

// The section Keep a Changelog 1.1.0 keeps at the top for what the next
// version will say: `## [Unreleased]`, written by hand as the work lands,
// and at release time moved under the new version's heading. So a bump takes
// that text as its entry and leaves the heading in place, empty, for the next
// one. The generated commit list is dropped when the section has text: the
// format's own rule is that a changelog is the noteworthy difference written
// for the people who use the tool, and that a dump of commit subjects is the
// thing it is not - the subjects of this repository are titles, not a
// record of what changed for a user. The list stays the entry only when
// nobody wrote one (no such section, or nothing in it), which is what a bump
// always did. `none` releases what is already written under its own version
// heading and reads none of this.
//
// Returns {start, end, body, lines}: the heading's line, the line the section
// stops at - the next `## ` heading or the end, less the block of
// link-reference definitions (`[unreleased]: https://...`) that the format
// keeps at the foot of the file, which belongs to no one section - and the
// text between them trimmed; or null when the file has no such heading.
function unreleasedOf(src) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => /^## \[Unreleased\]/i.test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const next = rest.findIndex((l) => /^## /.test(l));
  let end = next < 0 ? lines.length : start + 1 + next;
  const linkRef = (l) => /^\[[^\]]+\]:\s/.test(l);
  let foot = end;
  while (foot > start + 1 && (linkRef(lines[foot - 1]) || !lines[foot - 1].trim())) foot--;
  // Stop above the trailing definitions only when there are some.
  if (lines.slice(foot, end).some(linkRef)) {
    while (foot < end && !lines[foot].trim()) foot++;
    end = foot;
  }
  return { start, end, body: lines.slice(start + 1, end).join('\n').trim(), lines };
}

// --- the suite --------------------------------------------------------------
//
// Nothing ships until `node test/run.mjs` passes. The gate lives HERE, in the
// script a person runs, and not as a step in .github/workflows/release.yml,
// for one reason: test/run.mjs opens `loadCdb()` and `requireBoot()` on the
// first line and asserts every number against the player's own data.cdb and
// hlboot.dat - by design, so a balance patch that moves a constant is caught
// rather than agreed with. A GitHub runner has no Farever installed, so the
// suite cannot pass there; it cannot even start. The only machine that can
// check a release is a machine that owns the game, which is the machine a
// release is cut from.
//
// So: an install present means the suite runs and a failure is fatal. No
// install means the suite is unrunnable here - that is the CI case, and it
// used to be said out loud and then WAVED THROUGH: releases are dispatched
// from the Actions tab, so every release was cut on the one machine that
// could not check it, and one could go out with the suite crashing and the
// model unaccepted on the live build.
//
// What can travel to a runner is a statement. A full green run of
// test/run.mjs writes model/suite-pass.json: the tree it passed on (a hash
// over src/, bin/, tools/, test/, the UI server, its page and the exe's
// packaging list - drift.mjs treeHash) and the game build it
// passed against. It is committed with that tree. The gate below needs no
// game: the stamp must describe THIS tree, and the build it passed on - its
// data, its code and, where both recorded them, its level files - must be
// the build the model is accepted on (model/accepted-build.json) - a suite
// that is green on a patch nobody has accepted is patch work in flight, not a
// release. Where the suite can run it runs first, and refreshes the stamp.
//
// --skip-tests skips the run, not the gate. --unverified skips both, and the
// release says so in its own changelog entry and notes.
//
// And the acceptance must be of the LIVE build: one made with --preview (a
// test-branch build, or one Steam did not list as live) is recorded as such
// in the stamp (`steam.verdict`), and the gate refuses it whatever the suite
// says - and --unverified does not override that: it stands in for a missing
// suite stamp, never for the live build (liveAcceptanceGate, checked before
// anything is written, on every bump and on `none`).
function acceptedForGate() {
  const fp = loadAcceptedStamp(ROOT) ?? loadFingerprint(ROOT);
  return fp ? { at: fp.at, cdbSha: fp.cdbSha, bootSha: fp.bootSha ?? null, levelsSha: fp.levelsSha ?? levelsShaOf(fp.prefabs), steam: fp.steam ?? null, combatSameAs: fp.combatSameAs ?? [] } : null;
}
function releaseGate() {
  return suiteGate({ stamp: loadSuiteStamp(ROOT), tree: treeHash(ROOT), accepted: acceptedForGate(), installed: installedHashes() });
}

// The install's own two hashes, where this machine has one, and what it is -
// so a refusal for a stale stamp can say whether a run here could write a new
// one, and whether accepting this install would give a build a release can be
// cut from. Read once; none on a runner with no game. Located by
// knownInstallDir, never findGame: --check runs nothing and writes nothing,
// and findGame writes .cache/game-path.txt when there is none and exits on a
// FAREVER_DIR that is no install. Everything here only reads.
let installedCache;
function installedHashes() {
  if (installedCache !== undefined) return installedCache;
  installedCache = null;
  try {
    const game = knownInstallDir(ROOT);
    if (game) {
      const meta = loadCdb({ game, quiet: true }).meta;
      const id = installIdentity(game, { meta });
      const branch = branchVerdict(id);
      installedCache = { cdbSha: meta.cdbSha, bootSha: meta.bootSha, build: id.build, branch: id.branch, verdict: id.verdict, acceptedAs: branch.ok ? branch.recorded : null };
    }
  } catch { /* no readable install: the refusal says less, and nothing else changes */ }
  return installedCache;
}

// GitHub refuses a release whose notes are longer than 125000 characters
// (HTTP 422 "body is too long": 0.7.0's first run, whose entry covered seven
// weeks of work in 158931). The workflow sets a preamble of about 2600 in
// front of what this writes, so the notes are held to NOTES_BUDGET. A longer
// entry keeps every heading and every paragraph of prose; its lists are cut,
// each at the end of an item, to the one length that lets them all fit, so a
// short list stays whole and only the longest lose their tails - and a list
// that was cut says how many items it left out and where the whole entry is.
// CHANGELOG.md itself always keeps everything.
const NOTES_BUDGET = 115000;
function fitNotes(text, whole) {
  if (text.length <= NOTES_BUDGET) return text;
  const lenOf = (ls) => ls.reduce((n, l) => n + l.length + 1, 0);
  // The text before the first `### ` heading, then each subsection: its
  // heading, its prose, and its items - a top-level `- ` line with every
  // line under it up to the next one.
  const parts = [{ head: null, lines: [] }];
  for (const l of text.split('\n')) {
    if (/^### /.test(l)) parts.push({ head: l, lines: [] });
    else parts[parts.length - 1].lines.push(l);
  }
  for (const p of parts) {
    const first = p.lines.findIndex((l) => /^[-*] /.test(l));
    p.prose = first < 0 ? p.lines : p.lines.slice(0, first);
    p.items = [];
    if (first >= 0) {
      for (const l of p.lines.slice(first)) {
        if (/^[-*] /.test(l)) p.items.push([l]);
        else p.items[p.items.length - 1].push(l);
      }
    }
  }
  const left = (n) => `- *...and ${n} more, left out of these notes for length: the whole entry is in ${whole}.*`;
  const fixed = parts.reduce((n, p) => n + (p.head ? p.head.length + 1 : 0) + lenOf(p.prose) + left(0).length + 16, 0);
  const sizes = parts.map((p) => lenOf(p.items.flat()));
  const room = NOTES_BUDGET - fixed;
  // The largest length every list may keep with all of them fitting.
  let lo = 0, hi = Math.max(0, ...sizes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sizes.reduce((n, s) => n + Math.min(s, mid), 0) <= room) lo = mid;
    else hi = mid - 1;
  }
  const out = [];
  for (const p of parts) {
    if (p.head) out.push(p.head);
    out.push(...p.prose);
    let used = 0, kept = 0;
    for (const it of p.items) {
      if (used + lenOf(it) > lo) break;
      used += lenOf(it);
      kept++;
    }
    for (const it of p.items.slice(0, kept)) out.push(...it);
    if (kept < p.items.length) out.push(left(p.items.length - kept), '');
  }
  let fitted = out.join('\n');
  // Prose alone past the budget: cut at a line, and say so.
  if (fitted.length > NOTES_BUDGET) {
    const cut = `\n\n*...cut here for length: the whole entry is in ${whole}.*\n`;
    fitted = fitted.slice(0, fitted.lastIndexOf('\n', NOTES_BUDGET - cut.length)) + cut;
  }
  return fitted;
}
// Where the whole entry is, for a list cut above: the changelog at this
// version's tag, on the repository the workflow runs in (or origin's, run
// by hand), else the file by name.
function wholeEntryAt(version) {
  const env = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}` : null;
  const origin = env ? null : /^https:\/\/[^\s]+?(?=\.git$|$)/.exec(git(['remote', 'get-url', 'origin'], { soft: true }) ?? '')?.[0] ?? null;
  const repo = env ?? origin;
  return repo ? `[CHANGELOG.md](${repo}/blob/v${version}/CHANGELOG.md)` : 'CHANGELOG.md, in the repository and in the zip';
}

const UNVERIFIED_NOTE = '> **Unverified release.** Cut with `--unverified`: no run of `test/run.mjs` '
  + 'vouches for this tree against the game build the model is accepted on.';

function runSuite() {
  // The one refusal --unverified does not override: a model accepted with
  // --preview is never released.
  const live = liveAcceptanceGate(acceptedForGate());
  if (!live.ok) {
    die(`${live.reason}. Nothing has been written.${args.unverified ? ' --unverified does not override this: it stands in for a suite stamp, never for the live build - accept the live build first.' : ''}`);
  }
  if (args.unverified) {
    say('');
    say('  ###########################################################');
    say('  ##  --unverified: NOTHING vouches for this release. No   ##');
    say('  ##  suite ran, no stamp was checked. The changelog entry ##');
    say('  ##  and the release notes say so. The next person to     ##');
    say('  ##  trust these numbers is trusting you.                 ##');
    say('  ###########################################################');
    say('');
    say(`release: for the record, the gate says: ${releaseGate().reason}`);
    return;
  }
  // An empty argv on purpose: this script's own flags are not the CLI's, and
  // `--notes patch` must never be read as a path to an install.
  const game = args.skipTests ? null : findGame([]);
  if (args.skipTests) {
    say('release: --skip-tests - test/run.mjs is not run here; the committed suite stamp has to vouch for this tree.');
  } else if (!game) {
    say('release: no Farever install on this machine, so test/run.mjs cannot run here');
    say('release: (it reads data.cdb and hlboot.dat) - the committed suite stamp has to vouch for this tree.');
  } else {
    // The suite is hours in one process and its groups are independent of
    // each other, so it is spread over processes (test/run.mjs --shards: the
    // same groups, added up into the one result and the one stamp a run in
    // one process writes). How many: a share is one thread and a few GB, so
    // half the logical cores (the suite's long groups are fights, which gain
    // nothing from a core's second thread), one per 4 GB of memory free now,
    // eight at most; the suite gives the searches of its longest groups
    // worker threads from the memory the shares leave. --shards 1 is the
    // run in one process.
    const shards = args.shards ?? Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2), Math.floor(freemem() / (4 * 2 ** 30))));
    say(`release: running test/run.mjs against ${game}${shards > 1 ? `, over ${shards} processes${args.shards ? '' : ' (--shards N says how many; 1 is one process)'}` : ''}`);
    const r = spawnSync(process.execPath, [join(ROOT, 'test', 'run.mjs'), ...(shards > 1 ? ['--shards', String(shards)] : [])],
      { cwd: ROOT, stdio: 'inherit' });
    if (r.error) die(`could not run test/run.mjs: ${r.error.message}`);
    if (r.status !== 0)
      die(`test/run.mjs exited ${r.status} - nothing has been written. Fix the suite; `
        + '--unverified releases anyway and says so in the changelog.');
  }
  const gate = releaseGate();
  if (!gate.ok)
    die(`${gate.reason}. Nothing has been written.`
      + (gate.preview ? '' : ' --unverified releases anyway, and writes that fact into the changelog entry and the release notes.'));
  say(`release: ${gate.reason}`);
}

// --- the download -------------------------------------------------------------
//
// One zip carries both ways of running the bench without the desktop app,
// because they are the same thing: `bench <command>` and `bench ui` are one
// source tree with one dependency (Node 18, and your own copy of Farever).
// Nothing game-derived is in it - every number and every icon is read at
// runtime out of the install the user already has.
//
// Written with node:zlib (src/lib/zip.mjs, the writer a fight sent to the
// project is packed with too) rather than shelled out to PowerShell's
// Compress-Archive. A windows-latest runner has PowerShell, but a release that
// can only be built on Windows is a release nobody can cut from a laptop, and
// filtering a tree for Compress-Archive means staging a copy of it first. This
// is the ZIP container (APPNOTE 4.3) and it runs wherever Node does.

// Everything option 2 (`bench ui`) and option 3 (`bench <command>`) need, and
// nothing else. ui/electron and ui/package.json are deliberately absent: they
// describe the Electron build, which is the OTHER download.
//
// model/accepted-build.json is one of the two files of model/ that ship: the
// date and the two hashes of the game build the model was accepted on.
// Without it a downloaded copy cannot know the game was patched after it was
// released, and the header line that says so never prints. The other is
// model/rate-ledger.json, the record of the count the audit's RATE entry
// quotes (src/rate-record.mjs): without it a downloaded copy's audit cannot
// say whose figures those are. The fingerprint itself (half a megabyte of row
// hashes) stays in the repository; the suite checks that this list and the
// exe's (ui/package.json extraResources) both carry both.
const SHIPPED = [
  'bin', 'src', 'docs', 'model/accepted-build.json', 'model/rate-ledger.json',
  'ui/server.mjs', 'ui/api.mjs', 'ui/view.mjs', 'ui/icons.mjs',
  'ui/optimize-worker.mjs', 'ui/lib', 'ui/web', 'ui/API.md', 'ui/README.md',
  'bench.cmd', 'bench-ui.cmd', 'bench-ui.sh',
  'package.json', 'LICENSE', 'README.md', 'CHANGELOG.md',
];

// bin/, src/, docs/, ui/lib and ui/web are taken WHOLE, so anything that grows
// inside one of them ships with it. These are the things that do: build output,
// installed packages, the machine-local cache, and the sweep reports - which
// are derived from the player's own game data and are the one category that
// must never leave a machine. Dotted names go too; none of them are source.
const NEVER = /^(node_modules|dist|out|bench-layouts-.*)$/;

// The screenshots stay in the repository and out of the download. They are the
// one part of the documentation made of the game's own art and text - decoded
// icons, an item's flavour line - and while a screenshot in a README is
// ordinary documentation, a copy of it inside a distributed archive is a
// different thing to defend. So the bundle refers to the repository's README
// for them, which also takes the download from 2.7MB to well under one.
const REPO_URL = 'https://github.com/Blaakan/farever-bench';
const SHIPPED_SKIP = /^docs\/img(\/|$)/;

// Relative paths, forward slashes, sorted - so two builds of the same tree
// produce the same entry order.
function collect(rel, into) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs))
    die(`the download is missing ${rel} - it is on the list and not on disk`);
  if (SHIPPED_SKIP.test(rel)) return into;
  if (statSync(abs).isFile()) { into.push(rel); return into; }
  for (const name of readdirSync(abs).sort()) {
    if (name.startsWith('.') || NEVER.test(name)) continue;
    collect(`${rel}/${name}`, into);
  }
  return into;
}

// The bundle's markdown, with the screenshots turned back into a pointer. A
// relative link to a file the archive does not carry renders as a broken image
// in every viewer, which reads as a build mistake rather than as a decision -
// so each one becomes a line naming the repository, and the reader is told once
// at the top where the illustrated version lives.
function forBundle(buf) {
  let text = buf.toString('utf8');
  if (!/\]\(docs\/img\//.test(text)) return buf;
  text = text.replace(/!\[([^\]]*)\]\(docs\/img\/[^)]+\)/g,
    (_, alt) => `> ${alt || 'Screenshot'} - see ${REPO_URL}#readme`);
  const note = `> The screenshots in this guide live with the repository:\n`
    + `> ${REPO_URL}#readme\n\n`;
  // After the title line, so the document still opens with its own name.
  const nl = text.indexOf('\n');
  return Buffer.from(text.slice(0, nl + 1) + '\n' + note + text.slice(nl + 1).replace(/^\n+/, ''), 'utf8');
}

// The zip carries the working tree byte for byte, and the working tree is
// whatever the builder's git checked out. `core.autocrlf=true` is git's
// Windows default and is what the windows-latest runner uses, so on the
// machine that cuts the release bench-ui.sh is CRLF on disk - and v0.1.0's zip
// shipped it that way, which is `/bin/sh` reading the shebang as `/bin/sh\r`
// and answering "bad interpreter: /bin/sh^M". .gitattributes pins eol=lf for
// the checkout; this pins it for the artifact, so the download is right even
// when built from a tree that is not.
//
// Bytes, not text: a script is not guaranteed to be valid UTF-8 and a
// round-trip through a string would rewrite bytes this has no business
// touching. Only a CR that is part of a CRLF goes; a lone CR is data.
function lfOnly(buf) {
  if (!buf.includes(0x0D)) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0D && buf[i + 1] === 0x0A) continue;
    out[n++] = buf[i];
  }
  return out.subarray(0, n);
}

// What a shell or the kernel parses, rather than what a person reads: the .sh,
// and anything carrying a shebang - bin/*.mjs do, and `#!/usr/bin/env node\r`
// fails the same way the moment somebody marks one executable. The .cmd files
// are deliberately left alone: cmd.exe is their only reader and CRLF is its
// native form.
const runsAsScript = (rel, data) =>
  rel.endsWith('.sh') || (data.length > 1 && data[0] === 0x23 && data[1] === 0x21);

// ...and the other direction, for the one reader that wants CRLF. cmd.exe
// seeks through a batch file byte by byte, so a `goto` in an LF-only .cmd can
// land in the wrong place - and bench-ui.cmd goes to :failed to keep a
// double-clicked window open. .gitattributes pins these to CRLF in the working
// tree; this pins them in the ARTIFACT, so a checkout configured otherwise
// cannot ship a batch file Windows mis-seeks.
const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const wantsCrlf = (rel) => rel.endsWith('.cmd') || rel.endsWith('.bat');

function crlfOnly(buf) {
  const text = buf.toString('binary');
  // Normalise to LF first, then raise every LF - idempotent, and it cannot
  // double a CR that is already there.
  const out = text.split(CRLF).join(NL).split(NL).join(CRLF);
  return out === text ? buf : Buffer.from(out, 'binary');
}

function buildZip(version) {
  const files = [];
  for (const rel of SHIPPED) collect(rel, files);
  // Under one directory named after the release, so unzipping into Downloads
  // leaves one folder rather than twenty files, and two versions can sit side
  // by side.
  const root = `farever-bench-v${version}`;
  const entries = files.map((rel) => {
    let data = readFileSync(join(ROOT, rel));
    if (rel.endsWith('.md')) data = forBundle(data);
    if (runsAsScript(rel, data)) data = lfOnly(data);
    else if (wantsCrlf(rel)) data = crlfOnly(data);
    return {
      name: `${root}/${rel}`,
      data,
      // S_IFREG, and +x only on the shell script - the one file in here that
      // is run rather than read.
      mode: rel.endsWith('.sh') ? 0o100755 : 0o100644,
    };
  });
  const out = join(ROOT, `${root}.zip`);
  // Deflated at level 9, and dated now in this machine's own time - which is
  // how an extractor shows a file's time back - with each entry's mode, so
  // bench-ui.sh arrives executable on the platforms that need it to be.
  let bytes;
  try { bytes = zipBytes(entries, { local: true, level: 9 }); } catch (e) {
    if (e instanceof ZipError) die(e.message);
    throw e;
  }
  writeFileSync(out, bytes);
  say(`release: ${root}.zip - ${entries.length} files, ${(bytes.length / 1024).toFixed(0)}KB`);
  return out;
}

// --- main -------------------------------------------------------------------

const args = parseArgs(process.argv.slice(2));

// May this tree be released? The gate alone: no suite, no version, no write.
if (args.check) {
  const gate = releaseGate();
  say(`release: ${gate.reason}`);
  process.exit(gate.ok ? 0 : 1);
}

const rootPkg = join(ROOT, 'package.json');
const uiPkg = join(ROOT, 'ui', 'package.json');
for (const f of [rootPkg, uiPkg]) if (!existsSync(f)) die(`missing ${f}`);

const current = readVersion(rootPkg);
const uiCurrent = readVersion(uiPkg);
if (current !== uiCurrent)
  die(`package.json says ${current} but ui/package.json says ${uiCurrent} - `
    + 'put them back in lockstep before releasing');

// A build of the tree as it stands, for checking that the download extracts
// and runs. It cuts no release - no version moves, no changelog is written,
// and the zip carries the version package.json already had - so it does not
// go through the suite gate either.
if (args.zipOnly) {
  const path = buildZip(current);
  process.stdout.write(path + '\n');
  process.exit(0);
}

const next = bumped(current, args.bump);
const tag = `v${next}`;

const inRepo = git(['rev-parse', '--git-dir'], { soft: true }) != null;
if (!inRepo) say('release: not a git checkout - no commit list, guards reduced to the changelog');

// The guard that catches the rerun: a second run would happily take 0.2.0 to
// 0.3.0, tag two releases one commit apart and write a changelog that splits
// one set of commits across both. Committed version == working version means
// no release is half-done.
if (inRepo) {
  const head = git(['show', 'HEAD:package.json'], { soft: true });
  const m = head && VERSION_RE.exec(head);
  if (m && m[2] !== current)
    die(`package.json says ${current} but HEAD says ${m[2]} - a bump is already `
      + 'written and uncommitted. Commit or revert it before releasing again.');
}

if (inRepo && git(['tag', '--list', tag], { soft: true }))
  die(`tag ${tag} already exists - the bump has already happened`);

const changelog = join(ROOT, 'CHANGELOG.md');
const hasSection = existsSync(changelog)
  && new RegExp(`^## \\[${next.replace(/\./g, '\\.')}\\]`, 'm').test(readFileSync(changelog, 'utf8'));
// Cutting the version already in the manifests, its section is SUPPOSED to be
// there already - that is what is being released. Only a real bump can find
// its own section written, and that means the bump already happened.
if (hasSection && args.bump !== 'none')
  die(`CHANGELOG.md already has a section for ${next} - the bump has already happened`);
if (!hasSection && args.bump === 'none')
  die(`CHANGELOG.md has no section for ${next}. Cutting the current version means `
    + 'releasing what is already written down; write that section first, or bump instead.');

// After the guards - a suite is a minute and "the tag already exists" is a
// millisecond - and before the first write, so a failure leaves the tree
// exactly as it was found.
runSuite();

const prevTag = inRepo
  ? git(['describe', '--tags', '--abbrev=0', '--match', 'v*'], { soft: true })
  : null;
const subjects = inRepo ? subjectsSince(prevTag) : [];
const extra = args.unverified ? [UNVERIFIED_NOTE, args.notes.trim()].filter(Boolean).join('\n\n') : args.notes;
// A bump's entry is the hand-written Unreleased section when there is one
// with text in it (unreleasedOf says why), the commit list when there is not;
// --notes and the unverified warning go on top of either.
const draft = existsSync(changelog) ? unreleasedOf(readFileSync(changelog, 'utf8')) : null;
const fromDraft = args.bump !== 'none' && !!draft?.body;
const body = fromDraft ? `${[extra.trim(), draft.body].filter(Boolean).join('\n\n')}\n` : sectionBody(group(subjects), extra);
const date = new Date().toISOString().slice(0, 10);

// `none` moves no version and adds no section - the manifests and the
// changelog already say what is being cut, and rewriting them would only
// restate it with today's date.
if (args.bump !== 'none') {
  writeVersion(rootPkg, current, next);
  writeVersion(uiPkg, current, next);
  syncLock(join(ROOT, 'ui', 'package-lock.json'), current, next);
  writeFileSync(changelog, prependSection(changelog, `## [${next}] - ${date}`, body));
}
// The notes are what the release page shows, so they come from the section
// being released - the one already written when nothing was bumped, and the
// one just written (the Unreleased text, or the commit list) when it was.
// (An unverified `none` release has no new section to carry the warning, so
// the notes carry it in front of the section already written - unless that
// section already opens with it, as a version commit written by hand for an
// unverified cut does: 0.7.0's notes said it twice in the dry run.)
if (args.notesOut) {
  const written = args.bump === 'none' ? sectionOf(changelog, next) : null;
  const warned = !!written && written.trimStart().startsWith(UNVERIFIED_NOTE);
  const notes = written ? (args.unverified && !warned ? `${UNVERIFIED_NOTE}\n\n${written}` : written) : body;
  writeFileSync(args.notesOut, fitNotes(notes, wholeEntryAt(next)));
}

// Last, so the package.json and the CHANGELOG.md inside the zip are the ones
// this release just wrote rather than the previous release's.
buildZip(next);

say(args.bump === 'none'
  ? `release: cutting ${next} as it stands - no version moved, no changelog section added`
  : `release: ${current} -> ${next}`
    + `  (${subjects.length} commit${subjects.length === 1 ? '' : 's'} since ${prevTag ?? 'the first commit'}; `
    + `the entry is ${fromDraft ? 'the changelog\'s Unreleased section, and the commit list is left out' : 'the commit list - the changelog has no Unreleased text to release'})`);
// Say what was actually written. Claiming three files were rewritten when the
// run deliberately left them alone is the kind of line somebody trusts.
const wrote = [
  ...(args.bump === 'none' ? [] : ['package.json', 'ui/package.json', 'CHANGELOG.md']),
  ...(args.notesOut ? [args.notesOut] : []),
];
say(wrote.length ? `release: wrote ${wrote.join(', ')}` : 'release: wrote nothing but the zip');

process.stdout.write(next + '\n');
