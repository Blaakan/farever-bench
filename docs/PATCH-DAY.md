# Patch day

What a person maintaining the bench does when Farever ships a new build:
from "a new build is installed" to "the model is accepted on it, verified
where the game can verify it, and released". Every step is a command of this
repository, run by hand, in this order:

1. [Detect the build](#1-detect-the-build)
2. [Keep it in custody, and archive the captures](#2-keep-it-in-custody-and-archive-the-captures)
3. [Run `bench update`](#3-run-bench-update)
4. [Work the list](#4-work-the-list): model work, then in-game sessions
5. [Suite-diff and smoke](#5-suite-diff-and-smoke)
6. [Accept](#6-accept)
7. [Release](#7-release)

and [what only the owner does](#what-only-the-owner-does) closes the page.

This page holds no build number, count or date as a fact of the day: they
move with every patch. Where one is wanted, the command that prints it is
named instead. `bench` is `node bin/bench.mjs`; every command below reads the
install it finds, or the one `--game <dir>` or `FAREVER_DIR` names
([Finding the game](../README.md#finding-the-game)).

## The rules the work keeps

- **Every number is read from the game's data or bytecode.** A number in the
  model moves only for a rule read there, cited where it is read, never for a
  constant fitted to a capture. Where the data and a capture disagree and the
  cause is not found, the read stands and `bench audit` carries both numbers.
- **Every game noun is resolved from the data or the localisation**, or said
  to be unknown. A mechanism is checked to be enabled in the data (its
  release status, the rows that hand it out) before anything is built on it.
- **A capture is evidence about the build it was recorded on**, and about no
  other. `bench verify` says which build a window was recorded on, and an
  item is settled only by evidence of the build being accepted.
- **The premium currency is never a budget.** What is bought with it, or
  with money, is never planned, priced into a session or recommended.
- **The game folder is read, never written, by the bench.** The capture logs
  are read where the probe writes them (`hlx/logs/` in the install), which is
  what `bench verify` and the capture tools do by default. Every write into
  the game folder - installing or updating the probe and its loader, moving a
  log aside - is the owner's own step, done with the probe's own install
  instructions. Copies kept for later go to an archive outside the game
  folder (step 2).
- **Captures are private.** The probe's logs, the modkit's dumps and the
  smoke gate's outputs carry other players' names and account ids: they are
  never committed, attached or quoted, and the tools that write a copy of
  them refuse a folder a git work tree would commit.

## 1. Detect the build

```bash
node tools/steam-state.mjs              # the installed build, its branch, and the verdict
node tools/steam-state.mjs --json       # the whole state Steam's files give
node tools/steam-state.mjs --require live   # exit 1 unless the verdict is live
```

It reads Steam's own files, offline: the install's app manifest,
`appcache/appinfo.vdf` and `logs/content_log.txt`. The verdict is one of:

| verdict | what it means for the day |
|---|---|
| `live` | the public branch at the build Steam lists as live, and Steam done with the install - the build to accept |
| `live-behind` | the public branch, and Steam lists a newer live build: let Steam finish before anything else |
| `preview` | a test branch's build: work it, accept it only with `--preview`, never release it |
| `unknown` | something is missing, or Steam is still at work on the install; the output says which |

`bench update` opens with the same reading (its `INSTALL` line) beside the
build the model was last accepted on (`ACCEPTED`).

## 2. Keep it in custody, and archive the captures

Steam keeps one build of a game. The next update overwrites the install, and
a test branch's old build cannot be downloaded again. Every comparison across
a patch needs the old build on disk, so a build is copied **the day it is
installed**, before Steam can replace it:

```bash
node tools/custody.mjs --to <custody root> --dry-run   # what would be copied and left out
node tools/custody.mjs --to <custody root>
```

The copy lands in `<custody root>/<build>_<date>_manifest-<manifest>/` with a
`custody.json` that records the build, branch, manifest and the hashes of
every file; it takes that name only once every file is read back and checked
(until then it is `<name>.partial`). It leaves out what is not the game's: the
probe, the modkit, logs, saves and the caches the game rebuilds. Point any
command at a kept copy with `--game <copy>` or `FAREVER_DIR=<copy>`: that is
how `bench update --against`, `--acquisition-from` and a suite run on an
older build read it.

The captures live in one copy, in the game folder, and the next session or
patch can move them:

```bash
node tools/capture-archive.mjs --to <archive root>
```

copies the probe's logs, `game.log`, the modkit's log and its inventory dumps
into `<archive root>/<date>_build-<build>/` with each file's hash, hard-linking
what an earlier archive under the same root already holds. Run it before a
patch and after every session. The archive is private (see the rules above).

## 3. Run `bench update`

```bash
bench update --acquisition-from <the kept copy of the previous build>
bench update --json <file>          # the same report as data
```

It diffs the install against the committed fingerprint
(`model/fingerprint.json`): every sheet row, the schema of every sheet, every
script and the hooks it declares, the talent trees, the level files, every way
an item is handed out, and every bytecode citation in the code and the living
documents. The report reads top down:

- `INSTALL` and `ACCEPTED`: which build is installed, from which branch,
  whether Steam lists it as live, and the build the model was accepted on.
- `BYTECODE` and `CAPTURE`: whether the bytecode reader parses this build,
  and whether anything has been recorded in game on it (the probe's session
  rows name the `hlboot.dat` they ran against).
- `CITATIONS` and the bodies line: how each cited function was found, and
  whether its body is the one the fingerprint recorded ([below](#citations)).
- `DRIFT`, `NEW CODE`, `NEW SYSTEMS?` and `ITEMS ADDED`: what moved.
- `WORK LIST`: every change routed to what it needs - an in-game log, a SHEET
  check, or a model re-read - with the notes that need nothing counted apart,
  and the audit rows owed a measurement on this build (`MEASUREMENTS OWED`).
- `OWED`: what the last acceptance left open (`model/worklog.json`).
- `PROTOCOLS`: the in-game checks written as data in
  [protocols.json](protocols.json), and whether each one's premise still
  holds on this build.
- The closing sentence: whether `--accept` would be refused, and why.

Until an `--accept` has recorded how items are obtained, a plain run diffs
none of it; `--acquisition-from <a kept install folder, or a record bench
shops --json saved on the previous build>` diffs it against that build
instead. A saved record is diffed only by the reader version that wrote it; a
kept install folder is read by this one.

Three more reads, each a run of its own, never instead of the plain one:

```bash
bench update --against <the kept copy>       # what changed inside each row (the code half still against the fingerprint)
bench update --row skill:<id> --against <the kept copy>   # one row, in full
bench update --fn <function>                 # one cited function's body against the accepted one
```

`--against` replaces the stored data side with the copy, so its work list
leaves out every change between the accepted build and the copy, and
`--accept` is refused under it. Where the report lists `schema-uncompared`
among the model items, an `--against` run is what compares the schema.

## 4. Work the list

### Citations

A citation is a function cited by name in the source or a living document.
It is found by its name and held to the body the fingerprint recorded; the
number written beside it is only a hint. What the report says of each:

| state | what it is | what to do |
|---|---|---|
| `MOVED` | the function is at another number | nothing is wrong; `bench update --reanchor --write` rewrites the number |
| body `CHANGED` | the body is not the one recorded | re-read the formula the sentence states, then record the re-read |
| never recorded (`UNREAD`) | cited since the last acceptance, and read on another build | re-read and record it, or accept with `--with-unread-citations`, on the record |
| `RECOMPILED` | the same program compiled otherwise | nothing to re-read; the report says what differs |
| `STUB` | the client carries the body only as a server-only stub | the sentence says it is server-only, or names the build its read dates from |
| `ELSEWHERE` | the citing lines name the build their read dates from, and it is another | not judged on this build; judged on the build it names |
| `MISSING`, `SUSPECT`, `AMBIGUOUS`, `ANON` | the citation cannot be placed: no such name, a guess far from its neighbours, a bare name several functions answer to, a number with no name | write the name in full (`bench update --reanchor` says which); `--accept` refuses these, or takes them with `--with-stale-citations`, on the record |

A re-read is recorded with what was read and the verdict:

```bash
bench update --reread <function> --note "<what was read, and the verdict>"
```

It goes into `model/worklog.json` for the body the function has now. Every
report lists each recorded re-read, before its acceptance and after, until
the owner marks it reviewed:

```bash
bench update --reviewed <function|all> --note "<who reviewed them, and the verdict>"
```

`bench update --fn <function>` shows what moved in a changed body, against
the accepted one where a kept copy (`--against`) or the listings an earlier
`--accept` kept on this machine hold it.

### Model work

The rest of the model items are code work: a column, hook, enum case or sheet
the readers never consumed; a way of naming items nobody has reviewed (read
what uses it in the client, then list it in `src/sources.mjs`'s reviewed
set); a skill name the client's text rule leaves at its id; a priced target
whose reading moved. Each is done with a test that holds the code to the
game's rule, and a game number moves only with the rule's citation. An item
the work closes, or one the routing raised in error, is recorded:

```bash
bench update --settle <kind:id> --note "<what settles it>"
bench update --settle <kind:id> --void --note "<why it needs nothing>"
```

A voided item leaves the open count and stays listed for the owner's review.
A re-read, a settlement or a review runs alone: nothing else on the command
line beside it.

### In-game sessions

What only the game can settle - an in-game item, a SHEET check, a measurement
owed, a protocol - is planned as sessions:

```bash
bench sessions [--capture <file>] [--json [<file>]]
```

It reads the protocols of [protocols.json](protocols.json), the open in-game
items of the ledger, the characters the capture's snapshots hold (which
character plays which class is read off the capture, never written down), the
offers the install's merchants make, and the client's talent rule. Each
session names a character, what to wear and obtain (and for how much, by
currency - never the premium one), what to press on whom and for how long,
the log rows that answer it, and the `bench verify` call that judges it.
Bosses come first; the training dummy is optional; a boss fight the capture
already holds on this build is judged rather than played again. A check above
every character's level is routed to "by reading only" until a character
reaches it. The plan ends with the one question it needs of the owner: the go
for the sessions, with their cost by currency.

The owner plays the sessions with the probe on. After each one the captures
are archived (step 2), and each window is judged:

```bash
bench verify --character <Name> --replay --window <from>..<to> --json <file>
bench verify --character <Name> --snapshot <n> --json <file>      # an equip change with no fight: SHEET and PIECES
bench verify --pair <A.json> --pair <B.json>                      # a gear swap, as one paired difference
```

The verdict is `accuracy.verdict` in the file: `met`, `off`, `unsettled`
(with `accuracy.more`, the hits that would settle it) or `unjudged` (with
why). Only a window the model played as it was played is judged, so a window
with presses is judged with `--replay --window`; an `unjudged` pair asks for a
fresh one-fight session on this build. The bar is provisional and the
owner's to set: `bench --help` says what it is (THE BAR, under `bench
verify`), and `--bar` sets another.

The judgement settles its item:

```bash
bench update --settle <kind:id> --evidence <the verify --json file> --note "<what was played>"
```

Evidence settles an item only where it judges it within the bar, and only on
this build; for a live acceptance its window must lie in the launch
`game.log` describes, on the public branch. Evidence that judges an item
within no bar is recorded as provisional, and the item stays owed. A
server-only rule is settled only by a reference session's record that names
it, and no command writes one yet: `bench update` says what each is owed.

A protocol is data, not prose: who plays, on which branch, what to wear, take
and press, on whom, what answers it, how it is judged, and its premise (the
rows it was written against, with their hashes on the build it was written
on). When a premise moves, `bench update` lists the protocol as stale and
`bench sessions` stops planning it until it is written again against the
rows as they are.

## 5. Suite-diff and smoke

On a new build the suite fails for two reasons that look the same in one run:
data that moved under an unchanged test, and a change that broke something.
Two runs on the same install tell them apart:

```bash
node test/run.mjs --failures before.json      # on the tree before the change
node test/run.mjs --failures after.json       # on the tree with it
node tools/suite-diff.mjs before.json after.json [--ref <another run.json>]
```

`suite-diff` lists what fails in both, what is new (unexplained unless a
`--ref` run fails it too) and what was fixed; it exits 1 on an unexplained new
failure. Never compare runs made on two different installs. While working,
`node test/run.mjs --only "<regex>"` runs the groups a change touches
(`--list` prints the titles). A full run is long: run it with nothing else
heavy on the machine. `node test/run.mjs --shards 4` spreads it over four
processes, dealt by what each group took the last time it ran on this
machine (`.cache/suite-times.json`), and writes the stamp when every group
passed; it says which groups took longest. `node tools/release.mjs` runs it
that way by itself, over as many processes as the machine has cores and
memory for (eight at most; `--shards N` to say).

```bash
node tools/smoke.mjs --quick        # every command a patch day relies on, minus the long searches
node tools/smoke.mjs                # all of them
```

Each command runs in its own process against the installed build, with the
network refused; `--list` names the runs (`bench sessions`, `bench shops`
and its JSON record among them) and `--only <names>` picks some. A run fails on a crash, a template marker or the words
`undefined`, `NaN` or `[object Object]` printed, a refusal that did not come
or came where none was due, or a `--json` file that is not JSON. Its outputs
carry the capture's rows: keep `--out` private.

## 6. Accept

```bash
bench update --accept --replaced <the kept copy of the previous build> --acquisition-from <the same copy>   # the live build
bench update --accept --preview --acquisition-from <the kept copy of the previous build>   # a test branch's build
```

`--accept` records the build, and is refused:

- on a build Steam does not list as the live branch's (`--preview` accepts
  it, recorded as a preview, and `tools/release.mjs` never releases it), or
  on an install Steam is still at work on;
- while a citation cannot be placed (`--with-stale-citations` takes it in,
  listed in the fingerprint and in every later report);
- while a cited body CHANGED, or one never recorded on another build, has no
  re-read on the record for the body it has now (`--with-unread-citations`
  takes the never-recorded ones in, on the record; a changed one needs its
  re-read);
- while this install's level files cannot be read and the accepted build's
  were.

It writes `model/fingerprint.json`, `model/accepted-build.json` and the
ledger `model/worklog.json` together: every item still open - with every
server-only rule the build cites - is kept there, keyed by what it was raised
on, and every later `bench update` prints it (`OWED`) until it is settled or
voided, and marks it when the rows it stands on move. It also keeps the
accepted rows and function listings in `.cache/` of the working tree that ran
it, which later reports diff against: run it in the tree you keep.

It also says whether the fight moved since the build it replaces (`FIGHT`
in the report, `THE SAME FIGHT` or `THE FIGHT MAY HAVE MOVED` after
`Accepted`). The fight is the same when every change the work list raised
needs nothing (texts, visuals, a foe's own skill, a unit no priced target
is...; the audit's measurements owed on every build do not count) and no
cited function changed its body, lost it or went missing. A function cited
since the last acceptance has no body on the record, so it is held to its
body in the kept copy `--replaced` names; without that copy the answer is no.

- **The same fight:** the acceptance records the replaced build in
  `combatSameAs` (with the builds that one was the same fight as), and the
  release gate takes a suite pass on any of them for this build. When the
  tree has not moved since its last green run, commit the three files and
  stop: there is no suite to run. When it has moved, run the suite once, on
  this build or on any of those.
- **The fight may have moved:** run the whole suite on the accepted build.

Run the suite with `FAREVER_DIR` set to a custody copy, never the live
install (a Steam update in the middle of a run mixes two builds). A green
run writes `model/suite-pass.json`; commit it with the rest.
`node tools/release.mjs --check` says whether the tree may be released, and
why not.

## 7. Release

A release is cut from GitHub's Actions tab, never from a machine. Only a tree
whose model was accepted on the live build is released, and only when
`node tools/release.mjs --check` passes on it.

The usual way cuts the version a commit already wrote:

1. A version commit on `master`, by hand:
   - `"version"` in `package.json` and `ui/package.json`;
   - in `ui/package-lock.json`, the two entries of the package itself (the
     top-level `"version"` and that of `packages[""]`) and no other line - a
     dependency can carry the same number;
   - the sample header line `farever-bench <version>` in the
     [README](../README.md);
   - in `CHANGELOG.md`, `## [Unreleased]` renamed to `## [<version>] - <date>`,
     with a new, empty `## [Unreleased]` above it.
2. `node tools/release.mjs --check` once more, then push `master` (never
   tags: the workflow makes the tag).
3. Actions, **Release**, **Run workflow** on `master`, with `bump` set to
   `none`. It checks what can be checked without the game, builds the exe, the
   zip and the AppImage, tags the version and publishes the release, with the
   version's changelog section as its notes.
4. Pull `master` afterwards.

`bump: patch|minor|major` raises the version in the workflow instead: it
writes both `package.json` files, rewrites every `"version"` of the lockfile
that holds the old number (a dependency at that number included, so look at
the diff), and moves the text under `## [Unreleased]` under the new version's
heading, leaving `## [Unreleased]` empty. It does not move the README's
sample line. `unverified` releases a tree
no suite stamp vouches for and says so in the release; it never releases a
preview acceptance. [The release workflow's
header](../.github/workflows/release.yml) says what each job does.

## What only the owner does

Everything above can be run by whoever maintains the bench, except these:

- **Steam.** Which branch the install follows, and when Steam may update it -
  after the custody copy is made.
- **The game folder.** Installing, updating or taking out the probe and its
  loader, and anything else written there.
- **Playing the sessions.** `bench sessions` plans them; the owner gives the
  go, with what they may cost by currency, and plays them with the probe on.
  A check above every character's level waits until the owner levels one.
- **Reviewing.** Every re-read recorded with `--reread`, and every item
  voided with `--void`, is listed in each report until the owner has read it;
  `--reviewed` marks the re-reads read. The accuracy bar is the owner's to
  set.
- **Publishing.** Committing to `master`, pushing, and running the release.
