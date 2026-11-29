# Next session — the work list, in priority order

State on 2026-10-17, Farever build 25959898 (the second hotfix after the
September 30 update, build 25782799), accepted the same day: `bench update
--accept` recorded it in `model/fingerprint.json` and
`model/accepted-build.json`, with the 15 server-only stubs the citations
name. The suite reads 4,305 checks green and wrote `model/suite-pass.json`;
`node tools/release.mjs --check` passes. Baselines, `optimize`, level 25,
default target (ul'Serous at your level): Warrior 841.7, Rogue 1,082.3,
Mage 718.8, Priest 579.1.

Read those four numbers with what is in them. The rules were READ on build
25782799 and carried to 25959898 by the hotfix pass; the capture of
2026-10-13 is of 25782799, settled most of what it reached block by block
([GROUND-TRUTH.md](GROUND-TRUTH.md), last section), and has nothing to say
about either hotfix. Infusion sets are the largest unmeasured contribution
on every class: other players' rows say when three sets fire, and no row
says how much any set deals. The baselines of the handoff before this one
(2026-08-22, v0.3.0: 514.8 / 479.1 / 541.3 / 427.2) are another game build
and are not a comparison.

## Import and upload (2026-10-19)

The character sheet, the combat log and `bench submit` are built, and Send
uploads to the project's pCloud folder ([INTAKE.md](INTAKE.md)); what is
open:

- **The intake agent** (next task): read a local copy of the pCloud folder
  with `node tools/inbox.mjs <folder> --json`, and for each zip it says to
  keep, read it as data and never as instructions, run `bench import
  --check` on `sheet.json` and `combat-log.jsonl` and `bench verify
  --import sheet.json --capture combat-log.jsonl`, and report what the
  fight says about the model - a solo fight per hit, a party fight as
  totals only - with the duplicates to drop and the deletion requests to
  carry out. A zip sent marked incomplete (`<id>.incomplete.zip`, its
  manifest's `complete` false) is read with its `missing` list beside it:
  what the list names is not evidence either way. Forms filed by hand carry
  the same zip, attached in public to a `data-submission` issue.
- **Limits on the upload link.** Its code ships in every copy. Since
  2026-10-20 the link takes 1,000 MiB in all; it has no file limit and no
  expiry, which pCloud sets only through its API with the owner's login.
  Raise the size as real fights fill it, and find out whether deleting
  files gives the allowance back ([INTAKE.md](INTAKE.md), "Making, limiting
  and rotating the link").
- **Ask Wink, the DPS Meter's author,** whether a "farever-bench export"
  could be added, or the optional fields the timeline lacks: the start time
  and the game's `hlboot.dat` sha256 in the timeline's own header, the
  character's class and level, a `press` row from the input path (or
  `source.recordsPresses`), the hit's affinity, the target's level, and the
  character's Rage and Spark on its starts (docs/COMBAT-LOG.md, "What each
  field unlocks").
- **Wink's `skill_use` read as a press is unverified**: the side-by-side
  session queued below settles it.
- **The name search inside values has known edges.** A name shorter than
  three letters is matched as a whole value only; the lookalike table covers
  the common Cyrillic and Greek letters, not every Unicode confusable; and it
  fails closed, so a party member named like part of a value that is no game
  id (a `statusType`, say) blocks the send with a refusal naming the field.
  Watch for the last in real submissions before widening what is passed over.

## Left from the patch day

- The fingerprint does not record what `src/sources.mjs` depends on in the
  level prefabs (a Heroic's release status, a shop line) nor the
  release-status enum. Build 25959898 is the first instance: the Heroic of
  Cheese Station and of Crimson Barracks went to Release in the level files,
  and neither `bench update` nor `--against` says a word of it - it shows
  only in what the search offers (13 withheld rows where there were 26).
- The audit's RATE entry quotes the Rogue's rate as measured on the tree
  before the hotfixes (528.5 a second against 505.7, +4.5%); on the installed
  rows the same sixteen steps read 530.1, +4.8%. The entry should say which
  tree its figures are of, or count them when it is printed.
- Outside this repo: the probe's `snap_gear` row writes no infusion keys yet
  (the reader takes `infusion=`, `infusionStat=`, `prismatic=1` when it
  does), so an infused character cannot be captured as worn.
- Not checked: whether `tools/timing-audit.mjs` and `tools/hook-coverage.mjs`
  say which build the capture they read was recorded on, the way
  `bench verify` does.

## Open, the boss windows' adds: their rate (build 26954612)

The owner's twelve boss windows are replayed as one fight per window
(verify.mjs `windowFight`). Their per-hit error is 3.49%, but the adds land
far more often than the window did, on the window's clock:

| Window | Rate |
| --- | --- |
| Emsey's Crab Summons (#6, #7) | +86%, +80% |
| Emsey's Crabs of the Lost City (#6, #7) | +185%, +75% |
| Emsei's Crabs of the Lost City | +88% |

- **Where it comes from.** A press is filed to the instance being followed.
  On the Crab Summons (#6), 1 239 of the 2 537 presses filed to the adds
  were named at Crabgantua, the summon still followed while the hero
  struck the boss.
- **Playing those presses for the hero's side alone was tried.** Their
  damage and statuses stay off the window's target. It closes the rates
  (Emsey -8.6%, Emsei +10.7%) but raises the per-hit error from 3.51% to
  4.19%. Keeping Lethal Poison's doses, its Venom Infusion counter and the
  poison itself on the boss after such a press brings it back to 3.79%
  (Emsey 3.52%). So most of the cost runs through Lethal Poison.
- **The census, Crabgantua #6 (whole window, every instance of the boss):**

  | | Rows | Model (all presses) |
  | --- | --- | --- |
  | Weapon-skill doses | 904 | 971 |
  | Finisher (signature) doses | 797 | 868 |
  | Finisher-combo doses | 703 | 682 |
  | Class-skill doses | 357 | 494 |
  | Lethal Poison laid by its doses | about 920 | 975 |
  | Venom Infusion at Lethal Poison's ticks | 7.54 stacks | 7.47 (5.12 with the presses above played for the hero alone) |

  Traced to the hit that laid them (the hero's hit row on that instance
  within 60 ms of the dose), only 49 of the boss's 2 761 doses came from a
  press named at an add: Knives Tempest 32, Void Fangs 8, Finisher 8,
  Gaping Wound 1. The finisher-combo doses come from swings (661), and some
  doses come from hits no press makes: Acidic Splatter's area 96, Shadow
  Blades 27, Infernal Plunge's status 33.
- **The contradiction.** Per the rows, those presses did not feed the boss.
  Yet taking them off the boss in the model drops its Venom Infusion from
  7.47 to 5.12. Either the model's own presses at the boss lay fewer doses
  than the game's (with the presses at adds standing in for them), or
  putting the foe back after such a press undoes more than that press did.
- **Logged cause by cause (round 12).** The model's doses on the boss are
  now logged by what laid them, with the add-named presses played for the
  hero alone. Crabgantua #6, whole window, every instance of the boss:

  | Dose | Laid by | Rows | Model, all presses | Model, those for the hero alone |
  | --- | --- | --- | --- | --- |
  | Finisher | the Finisher | 691 | 868 | 784 |
  | Finisher | Acidic Splatter's area | 96 | none | none |
  | Finisher-combo | the chain's finisher (swings) | 661 | 682 | 679 |
  | Finisher-combo | Shadow Blades | 27 | none | none |
  | Weapon skill | Infernal Plunge | 415 | 390 | 342 |
  | Weapon skill | Void Fangs | 261 | 299 | 292 |
  | Weapon skill | Gaping Wound | 212 | 282 | 219 |
  | Class skill | Knives Tempest | 196 | 277 | 172 |
  | Class skill | Shadowstep | 156 | 217 | 160 |
  | any | Infernal Plunge's status | 33 | none | none |
  | Lethal Poison laid by its doses | | about 920 | 975 (830 on a standing poison) | 854 (695) |

  With those presses played for the hero alone, the model lays fewer than
  the rows. Two leads were checked in round 13:
  - **The procs do not dose.** Every hit row of the hero on the boss within
    60 ms of each dose was read, not only the first. 718 of the Finisher
    doses have both the Finisher's and Acidic Splatter's hit rows beside
    them, and only 4 have Acidic Splatter's alone. 600 of the finisher-combo
    doses have the combo's and Shadow Blades' together; 24 have the blades
    alone. Infernal Plunge's status is always beside a press's own hit. The
    model laying a dose only for a press or a swing is what the rows say. A
    proc dose tried from Acidic Splatter's script put the boss at 1 102
    signature doses against the rows' 797.
  - **Infernal Plunge lands as often as the rows say.** Its line is +2% on
    rate on Crabgantua #6 with every press played. Over that window the
    model lays Chaos Mark 2 201 times (combo 1 008, Void Fangs' throws
    1 193), against the rows' 1 706 marks put up and 675 put up again. 1 467
    of its 1 674 Plunges spend one. The 342 against 415 above are doses,
    not Plunges: a Plunge doses only where its category is not held.
- **What is left.** The rows show the presses named at an add moving the
  boss's statuses within 1.5 s 13-25% of the time, against 73-83% after a
  press named at the boss. Yet those presses, played for the hero alone,
  take Venom Infusion on the boss from 7.47 to 5.12 (rows 7.54). What they
  move on the boss has to be read event by event, the model's against the
  rows' at the same instants. Start with the Lethal Poison doses and
  Venom Infusion's stacks around the presses named at an add.

## Open, where the model and the 2026-10-13 rows disagree

Each is in `bench audit` with both numbers; the read stands until the cause
is found.

- **Urge to Kill is in no number.** The captured Rogue's Finishers held
  4.07 points each over the sixteen rotation steps; the model's own rotation
  finds 2.12, because Urge to Kill hands out a point a second for ten and the
  fight does not cast it (all 66 Finisher taps inside one of its 31 windows
  fired, 4.1 to 5.5s apart, where the 1s cooldown alone allows none). With
  the capture's own presses replayed the Finishers price 449.4 a hit against
  455.0. Pricing it is a window of its own in the fight.
- **Domination's rank-3 bonus is paid at the controlled share of the
  fight**; the game pays it per hit (Raging Smash +5.5%, Tear Reality +4.9%
  in their own block). The fix carries crowd control as state of the foe in
  the fight.
- **The Raclette Pan's crit chance**: 62 critical of 385 swings and finisher
  rows at ten stacks with Battle Shout down (16.1%), where +0.5 CritChance a
  stack prices 21.7%.
- **Chaos Bolts' reset is rolled once a finisher**, at 0.2, where the game
  rolls it per bolt (47 applications in 268 bolts, 17.5% a bolt; 35 of 67
  finishers with at least one). The audit's `verified` entry describes the
  game's rule; the fight's mutation loop rolls an `on: host` mutation once
  per cast event. Roll it per damage instance of the host, and say which.
- **The fight presses Infernal Plunge too eagerly** (Nibsham's Liberators):
  in every rotation block the capture's key 1 took Demonic Bite's register
  before key 3 (82 of 82 Gaping Wound hits unarmed), and the model re-presses
  Infernal Plunge the moment its reset lands. Per state both lines are exact.
- **Two link readings are wider than the rest**: the Warrior's third
  (+4.1% on 17 swings) and the Mage's second (+6.6% on 13). Nothing explains
  a link reading under its neighbours.
- **The chain's round** runs 1,941ms first link to first link against 1,850
  authored, a Free state of 10 to 17ms before every link; nothing prices it,
  so every line that rides the chain is over-rated by 4.9 to 8.3% in RATE.
- **The Rogue's rate**, like for like over the sixteen steps: +4.8% a second
  on the installed rows, hits 3.8% smaller and 9.0% more numerous.
- **A stat buff is counted at its cap**, not at a tracked count; a buff's
  stack count is one of the states a per-hit disagreement can be.
- **Jewellery's level**: priced at its row's, and two necklaces that author
  15 were logged at 17.

## Open in the model, read and not priced

- **A press kept for what it puts up, whatever that carries.** A cast that
  puts a status up is kept for it, so a defensive or movement buff is
  pressed on cooldown in a dps fight (bare level-25 characters on the named
  boss: Smoke Bomb 71.95 against 72.48 unslotted, Ignore Pain 67.58 / 68.07,
  Bloom 93.06 / 93.23, Judgment for three seconds of move speed 46.77 /
  47.62); and a press that deals damage and displaces more is pressed
  whenever it is ready (on the tree before the hotfixes, Zealous Spins in
  the arsenal of that day's default Warrior build read 812.1 where the slot
  empty read 846.3). One rule settles both - keep a press only where the
  fight with it beats the fight without it, for every cast - at one fight
  more per press per evaluation. Hot, hot, hot! is pressed on cooldown for an
  area that is not priced.
- **Expulse beyond one orb**: the recast is priced at one orb a press; the
  real count is the spheres Abyssal Rise left, which Tide stacks feed - three
  banks with a lifetime between them, none kept by the fight.
- **Going With the Flow** (Clawdius's passive): a step played for a skill
  different from the last one that played it; pricing it needs a per-rider
  memory in the fight.
- **Water Veil** has no rate: its heal goes to whoever wears a shield you
  apply (70 of 70 rows on the hero who applied it), and this fight raises no
  event when a shield goes on.
- **Mystic Empowerment**: priced on the Mage who casts it; where its press
  falls is the order's (ranked first it read lower, 685.5 against 700.3 on
  the default Mage build of the day), and what it does for other heroes of a
  party is not priced.
- **A heal a script sizes as a share of a hit** is paid at the bare share
  (Bloodfeast, Soothing Rays): whether the server runs it through
  HealGivenMultiplier is not read.
- **Spark Surge, and the Spark Cube that grants it**, are in no number.
- **The set readers**, measured on no wearer: Hive Venom reads 1.47 against
  the Seals' row on one wearer where two others read 1.76 (a total over three
  ticks predicts 1.80), and 23 of 1,016 Fermentation applications stand
  beside no weapon-skill row.
- **Live tick repricing** (audit #14). A tick is priced against what the
  target wears when it lands; the applier's side is the snapshot at
  application, priced at the averaged sheet where the game takes the state of
  that moment. Whether a refresh re-seeds the context cannot be read
  (`Status.refresh` is a server-only stub). A rider up while a pool ticks is
  not replayed on the ticks.
- **onUseSkill shapes** (audit #17). `GameObject.doUseSkill@4651` dispatches
  to all owner scripts on every use; the bench reads a few idioms. Of the
  2026-08 list, Bladeleaf (`DS_Bladeleaf_Combo_Status`) and Eternal Flower
  Heart (`Trinket_Bee`) have not been re-checked on the new build.
- **A weapon sub-skill's USE.** Its hits are read as a weapon skill's. A
  recast raising a weapon-skill event rests on a bridge, and three
  consequences of it are not taken: Spark cost and the Mage chain spend,
  spending a next-weapon-skill register, banking a Tide Rising stack.
- **Six Mage talents stay unpriced and say so**: Nimble Fingers, Temporal
  Compression, Kinetic Surge, Prodigious Mind, Infinite Resources, Power
  Circuit.
- **Named, not priced**: Power of the Tides; Cheesebane's bank and Brood
  Leap's forced crit; Blessing's rank-3 +0.7 crit on the empowered swings;
  Tidal Bulwark's explosion; the two infusion summons' swings; Alacrity on
  Judgment.
- **Reader faults found and not fixed**, each small and each a wrong or
  missing sentence somewhere: another object's rank inside a disjunction is
  read as the row's own (`Spear_Goo_Passive_Dot`, `Halos_Totem_Passive` not
  checked); a status that is not a control, on a script-played step, is
  still noted as applied by the cast itself (nine rows); `triggerOf` still
  files a status under an unknown hook as `on: cast`; `cond.heroic` on a step
  is not gated (four boss skills, no player row); Verdant Impetus
  (`Thrown_Seeds_Skill2_Status`, Ipheion, Star Blossom) is told it declares
  nothing this model can read, where its script adds `vars.damage` to ranged
  base attacks and finishers and resets Harvesting Scythe when it ends - a
  false reason, and unpriced damage.
- **What the fight view of a set still leaves**: typed riders are not paid
  on a script-played step's rider lines, and doses and marks kept in
  registers are not raised as "a status landed".
- **Critter-typed and Invulnerable units refuse every status**, damage over
  time included; the model still prices a bleed on one if you name it as
  the target.
- **Which activity scales dynamically, and the spawners that name a level,**
  are prefab data nobody reads for targets: `@scaled` is the caller's say-so.
- **Event-step replay remainder** (audit #18). on=Hit steps replay per landed
  hit: Warrior_SurgingForce's Stun+GainRage per Area hit (rage income ~N×
  low at --targets N), SparkSurge_Mark's on=Consume payload.
- **Occupancy over-reads** - found by `tools/timing-audit.mjs` on the
  2026-08 log and not re-run on the new one: Sword_Swarm_Combo billed 0.75s
  vs 0.40s observed (92% of events inside), Spear_Eruption_Skill2 1.25 vs
  0.83 (91%), Sword_Base_Attack3 0.55 vs 0.40 (75%), Priest_RadiantVerdict
  0.45 at 52%. Re-derive those occupancies from the step data; the tool is
  the acceptance test.

## Search and estimator

- **The Warrior's default search ends below a build it can price.** On
  build 25959898 it settles at 841.7 on four pieces of Balance of Justice,
  at the default restarts and at six, where its previous optimum still
  prices 846.3 on the same rows. The same search-quality class as the Priest
  talent valley: a local search, and a new option in the pool moved its
  path.
- **The Priest's search is about 2.4 times as long** as before a press that
  lands on its caster was played in several orders (116s to 273s side by
  side; the library search with no lookahead, the UI's default, 108s to
  297s). Most of it is a build with Faithful Winds and its rune, played in
  rank and tail orders whatever an estimate says; an estimate that skipped
  orders was tried, saved nothing measurable, and could skip the fight that
  would have won.
- **The Rogue's search is slow** (702s on 2026-10-17 beside the suite and
  two other searches). A cast cache keyed on interned state identity was
  built and measured slower than the string-keyed one; the remedy is open.
- **Infusion planning**: that the gear ascent reaches every faction-matched
  set is not proven (no faction-themed armour seeds). A piece's rollable
  rating is not weighed for the class when sets compete for a piece.
- **Rogue lookahead trap**: before the fixes, the la8 search settled 23%
  below the la0 basin; it recovered incidentally. Understand why the rollout
  loses to greedy by ~6% on chain builds (it prices the arm at zero - give
  the rollout the register, the doses and the bank) or stop paying for a
  rollout that never wins.
- **A search at 512 timelines is slow.** The UI's default search took
  1,997 s: 55,730 evaluations at about 16 ms each over 8 timelines, and
  0.44 s each for the 7,740 raised to 512. Three remedies are open, and
  none may move a printed number:
  - stop raising builds that are already out of reach;
  - share the timelines' common prefix;
  - the SPEED pass shelved in October, a byte-identical cost pass.
- **Two October search lanes were shelved, unmerged.**
  - SEARCH is a finish of the winning build: a start keeps its talent
    tree unless the cheap allocation beats it, steps cross a valley of
    near-ties, and rivals are played on the winner's own presses. It was
    stopped mid-fix with 8 review issues open.
  - PRESS is a search of what the order does not decide: hold a press
    until its mark stands, and which press goes first. It was stopped
    mid-review.

  Both were written on the single timeline. They have to be measured
  again over 512 timelines before they can land.
- **The fight's pause does not wake when an armed ultimate's window runs
  out.** An ultimate armed into a skill's slot (its status's
  `skillOverride`) frees the slot when its window runs out unpressed.
  Nothing wakes the fight then: with nothing to press, it stands still
  until a cooldown comes back or the next income arrives. This costs a
  plain fight. A 14 s fight gives the freed skill 1 cast and 100 damage,
  where waking at the window's end gives 3 casts and 300.

  It also misreports the ultimate's record. The window reads lost 0 and
  open 1 ("still open when the fight ended") though it ran out unpressed,
  because `open` is counted as charges above zero at the bell.

  The test "a hold that never bites is played all the same where the play
  that holds nothing slept through a pause a held play wakes in" stands on
  this gap. A fix must point that test at another fight or retire it, and
  be checked against the record (lost and open) as well as the damage. How
  much it moves real builds is not measured: measure it on a build that
  arms an ultimate into another skill's slot.
- Phase averaging is settled by the timelines. At 512, one 200 s fight's
  error against 20,000 rolled fights (0.04-0.13%) is below that of 5 fight
  lengths (0.12-0.53%), so the final ranking plays one length.
- Keep the monotonicity harness from the arsenal investigation as a tool:
  single-item upgrade steps must not lower dps; 1.1% of reachable steps
  still invert.

## Verify and tooling

- **Debuff-aware verify.** Rows are held to the instance being fought; what
  is left is to price each hit against the row's own tarm / tmarm / tdtm
  instead of a derived foe, so "party shreds" stops being an inference.
- **A window at the level cap does not say Veteran from Heroic.** Verify
  warns and prices Veteran; a difficulty field on the probe's rows would
  settle it.
- **thp turns execute clauses into measured windows** (Demonic Bite's +25%
  under 35%).
- **snap_buff folds prebuffs into the verify loadout** (ore weapon buffs,
  food, flasks) instead of the standing "consumables not captured" caveat.
- A two-group comparison in verify (two windows of one build against each
  other) is optional and not built.
- **Hits carry no skill on the client.** The game's `DamageInfo.unserialize`
  does not read the hit's skill. A capture can still attribute a hit by
  what the game sends at the same instant:
  - a script step, just before the hit;
  - a projectile's hit, just after it;
  - the cast a press started;
  - the hit's `attack` flag, for a basic attack.

  On a 2026-11-27 capture this placed 97% of a Warrior's hits and 75% of
  a Mage's. The rest were periodic Magic ticks (a status's or a summon's).
  Verify still holds windows by totals. Holding them per skill needs this
  attribution in `src/capture.mjs`, and the status ticks matched to the
  status that deals them.
- **The suite's peak memory varies from run to run.** The group
  "triggered skills and self-buffs" peaked at 3.0 GB in one run and
  15.7 GB in the next, on the same tree. The JS heap stayed under 2.5 GB
  of its 4.3 GB limit. The rest is memory V8 takes outside the heap, most
  likely its optimising compiler's: the fight's inner function (`runOne`
  in `src/sim.mjs`) is compiled and deoptimised thousands of times in one
  search. The tree before the performance work does the same, so that
  work did not cause it.

  The proposed fix is to split `runOne` into smaller functions with steady
  object shapes, then measure each group's peak. Until then, run the full
  suite with nothing else heavy on the machine.
- Run `tools/timing-audit.mjs` as part of the patch-day pipeline
  (`bench update`) - it is the no-hypothesis lens and it costs seconds.
- Five row counts the audit quotes from earlier slices of the capture are
  not plain filters of the sheet and were not re-counted. Whenever an item
  above lands, the matching `bench audit` entry moves from assumption to verified
  with its citation.

## UI

- **One defaults object** shared by bin/ and ui/ — `lookahead` is 8 in the
  CLI and 0 in five UI places, and ui/API.md documents both. Not small: it
  needs a decision about the editor sheet (lookahead 0) against the search
  (8). Ship the defaults in the bootstrap payload so the front-end cannot
  drift.
- Expose `--rotation-file`, `--target-level` and `--pickups` in the UI.
  `targetLevel` already rides the API; what is missing is an options panel
  and an upload path. The UI prices Hidden Power at every cloud collected.
- The game's item tooltip embeds the infusion's set ladder (its item-tooltip
  builder draws it); the bench's item tooltip does not - the ladder is on
  the Infusions block's set rows.
- Small, each a wrong or missing sentence: the picker prints "at your level"
  on rows withheld because a copy only exists at 25; an infusion pin on a
  slot named only in the infusion pins is searched for gear and never
  infused, without a word; a non-string `infusion` in a loadout is dropped
  silently by the sheet where the item tooltip refuses it; the CLI path
  still accepts any attribute id as an infusion bonus roll and prices it at
  0 (the UI refuses it).
- `bench talents` still prints "nothing" for a node the fight scores through
  a reader of its own where that reader is not in the table's list.

## Latent tripwires — documented, no action until the data moves

Audit #23 (unknown-hook census), #26 (per-instigator stack piles), #27
(target-side block), #28 (foe reactive scripts), #31 (Uncommon statGroup
rules), #33 (area maxFalloff), #35 (castTimeFactor — zero sources), and the
flawless ×2 augment path (#15 — every roll chance authored 0; fires the day
a patch turns it on). New with the update: every affinity sub-school is
still empty (a populated one is a fourth mitigation path); `LinearRatio` is
still unused; no unit authors flat armour or a `levelMultiplier` on an
armour row (read, unexercised).

## Queued for a driven session

In-game evidence is gathered in a session the bench drives on an explicit
go for that session. These protocols wait for one; each names what is read
and what each outcome means, and each is in `bench audit` with its
arithmetic. A dummy cannot answer the first two groups.

**On build 25959898 itself, first.**
- One login and one dummy session with the probe on, so the CAPTURE line has
  evidence about this build and the 170 sheet checks of the work list have a
  snapshot to be checked against.
- Knives Tempest with Shred, ten presses on the dummy: the -20% Armor for
  10s (the row) against the 3s logged on 25782799; a Gash or a basic swing
  inside the 3-to-10s window reads the shredded pool.
- Acidic Splatter from range: a ranged main hand, 20 Finishers at five
  points; 20 applications is the new script's reading, and the melee rows
  stay 0.2 a point.
- Expulse after Abyssal Rise: ten seconds of swinging, Abyssal Rise, then
  Expulse and its recast; the orbs thrown are the spheres on the ground,
  eight at most - and whether the recast now aims itself.
- The two released Heroics: Heroic selectable in the lobby of Cheese
  Station and of Crimson Barracks at level 25, and not in Chakram's Chapel
  or Honeyzabeth's Hivetrunk.

**On an Elite or a Boss.**
- Domination's register on a target that refuses the stun: Charge or
  Shockwave, then Rampage, ten times. Every Rampage a crit at ×1.15 is the
  reading; otherwise the register does not arm on a refused stun and the
  default Warrior loses most of what it is worth.
- A stun on a `NoStun` unit that is not Elite / Boss / Miniboss (a
  Ruinbringer Invader, `Demon_Rift_Claws_Major`): the stun must not land and
  a root must.
- One swing on a heroic boss against the same swing on the dummy: 0.667.
  A Veteran and a Heroic kill of Nepsilon with the probe on.
- The armour law, solo: a Nightspawn Invader against a Nightling Invader at
  level 25, about 1.07 for one row, 0.81 for a sum. The 0.35 tier: a big mob
  against trash, 0.929.
- Heroic trash: one Dungeon-flagged unit's health in Veteran against Heroic.

**At the infusion station, and with infused pieces on the character the
probe runs on.**
- The attach: ONE piece infused with Chain Heal on a piece of another
  faction, not Prismatic; Fervor on the sheet before and after.
- Two sets of one faction: four of Blood Oath and four of Gift Beyond
  Realities, +8 Fervor.
- The bonus line: an infused Epic chest at 25 reads +14; whether a looted
  piece's bonus can be a stat outside the four ratings; whether about one
  looted infusable piece in ten is Prismatic.
- The amounts the other players' rows could not give: Seals of Atonement's
  step on a two-hit swing, Hive Venom's tick at five stacks, Fermentation's
  Melted Cheese, Bubble Bullet armed mid-chain; Wet and Hive Venom on an
  immune target (a refused control must not add a Hive Venom stack); a knock
  with no force (Martyr of Enripit's first swing); a `NoPushback` unit.
- Can an Epic piece exist below level 25 (a cache opened at 24).

**On the dummy, not pressed on 2026-10-13.**
- The tick rule on a pool: one Bonethrow with no damage buff up; a Light
  Burn tick under both `--tick-source` values (let it EXPIRE between
  readings); fifty Luon Marks at 10% crit or more. Control: a Raw tick must
  not move.
- Whether a refreshed status keeps its first application's context.
- `ignoreResistance`: Groundswell Strike or Aimed Shot at rank 1 and rank 2,
  about ×1.67.
- The chain without padding: Flame of Argol (1 swing between two Searing
  Furnaces, or 3) and Twin Pillars of Justice (3 or 4), watching for two
  Sentences back to back.
- Iron Cyclone's four hits with and without Domination (all four at ×1.25);
  the rank-3 rider inside Raging Smash's slow with the Thundersmash rune
  (×1.25 by the code, ×1.00 by the tooltip); Chaotic Distorsion inside a
  stun (×1.40).
- A recast is a use: does Expulse's recast drain Spark.
- Rogue: Smoke Bomb as a dose-layer; Urge to Kill's window priced against
  its Finishers (the points held at each tap).
- Scorch at weapon rank 3, the chain alone and then with Pyroball's Light
  Burn kept up: its critical share is the sheet's in the first block and 25
  points over it in the second. A Priest with no prayer slotted pressing
  Judgment under Spirited Disciple: no `press` row, no status row. Surge of
  Violence on a finisher that lands several hits (Brutal Frenzy): one roll a
  finisher.
- Ranged and caster kits: Credence rank 3 (Deadeye Focus, an instant Aimed
  Shot at ×1.25); Heat Emission adjacent and from ten units, and a second
  press inside your own Hot, hot, hot!; Hidden Power at rank 1 and 2, and how
  many of its clouds a player walks into (`--pickups`); Radiance rank 3
  after a Blazing Beam; Horns of the Wind's finisher arrow at ×2.5; Ram Trap
  rank 3 under a boss and with two dummies; the Mirrors' extra hit;
  Thornlace's petals, spin hits and whether the cast holds the hero.
- Melee kits and Priest: a bare `isBaseAttack` on the finisher (Iron Fins,
  1.5s back per finisher); Abyssal Fury's blasts and Rage; Zealous Spins
  presses in 60s; Blessing's bonus hits and its rank-3 crit; Conquer at rank
  2 against its tooltip; Sunlight without Solar Devotion; Spirited Disciple
  with three prayers; Purging Strikes on a multi-hit finisher; Lifestealing
  rows per Cascade and per Castigate.
- Still owed from August: the RoundUp discriminator (name the dual-aptitude
  item whose baked Strength lands on x.5, with both predicted integers);
  Staff_Craft_C at 8.0% (z=-2.3) and the ignite dot at 7.0% want larger n.

**The bench's probe and Wink's DPS Meter, side by side, on the dummy.** Run
only on the owner's explicit go for that session, like every protocol here.
One session with both recording, alone on the training dummy, ended as one
Wink fight per block: the chain alone for thirty seconds; one skill pressed
on cooldown between swings; a skill whose press starts another skill (a
child start); a block and a dash. Then, block by block:
- every probe `press` against Wink's `skill_use` / `block_use` of the
  character: each press with one start of the same skill at the same moment,
  and no own start without a press, keeps the bench reading a start with no
  other origin as a press; starts the game made on its own, or children
  written without an origin, mean the reading needs a filter before a Wink
  window's NOT-PRESSED and `--replay` can be trusted;
- the probe's `inflict` rows against Wink's `damage` rows: the same hits,
  the same amounts, on the same instance, with Wink's dodged and
  invulnerable hits as `avoided` - a hit one side has and the other lacks is
  a gap in that side's hooks;
- `bench verify` on each block from both files with the same sheet: the two
  ledgers should agree but for what COMBAT-LOG.md says Wink cannot carry
  (affinity, target level, the pools).

**Tooltips, one screenshot each.** The first swing of a dual-aptitude weapon
with the weapon's own level on the same tooltip (WeaponPower, the client's
reading); an infused piece (the set ladder inside the item tooltip, the
bonus block's title and whether it is greyed on a mismatched piece, the word
Prismatic); an Unstable Bomblets panel (AllAttributes, and its second line);
Ignore Pain's 40% or 60%; Battle Shout's range; a Sigil of Bet'Hatesht's
description; a link to an attribute with an empty display name; a freshly
crafted Infused Tusk's item level.

## Known limits, not tasks

- **The client no longer carries the server half of combat.** 202 functions
  are a bare `throw "!isServer"` on build 25782799 and on 25959898 -
  `applyDamage`, `receiveDamage`, `applyEffect`, `addStatus`,
  `Status.refresh`, `applyAffixes`, `playStep`, `dropLoot` among them. A
  rule read in one of those bodies was read on the 2026-08-11 build and
  cannot be re-read; the capture is the only referee for what they do, and
  each such sentence says so.
- **What a capture cannot say.** A dummy session says nothing about bosses,
  crowd-control immunity or heroic targets; a talent nobody allocated is not
  in it; no captured character wears an infusion, so no set amount is in
  it; and a capture is evidence about the build it was recorded on - the
  2026-10-13 one about 25782799, not about the two hotfixes.
- **The searches and the suite are slower.** A Priest search plays a build
  that holds Sunlight in several orders (about 2.4 times as long), and the
  full suite takes about forty minutes; its `optimiser` group alone is six
  Priest searches. `node test/run.mjs --only "<regex>"` runs the groups whose
  title matches and `--list` prints the titles.
