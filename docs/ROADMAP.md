# Roadmap: finish the model, class by class

The objective: every class covered the way the **Warrior** now is — every point
of damage either scored from a read formula, or refused with a reason a player
can check. This document is the handoff: the method that got there, the exact
remaining items with the reads already done against them, and what "done" means
per class.

## Where this stood on build 25959898 (2026-10-17)

What stands today is printed, not written here: `bench update` says which
build is installed, which the model was accepted on and what that
acceptance left owed, `node tools/release.mjs --check` whether the suite
vouches for the tree, and `bench sessions` what a build owes in game.
[PATCH-DAY.md](PATCH-DAY.md) is the order of work on a new build.

This document was written as the handoff of 2026-08-03 and most of it is the
record of that program. The September 30 update (build 25782799) moved the
ground under it, and two hotfix builds followed (25933712 on 2026-10-14,
25959898 on 2026-10-15), so read the rest through this section. The live work
list is [TODO.md](TODO.md); the rules are [MODEL.md](MODEL.md); what was
measured is [GROUND-TRUTH.md](GROUND-TRUTH.md).

**State then.** Build 25959898 accepted on 2026-10-17, the full suite green
on it (`model/suite-pass.json`). Baselines, `optimize`,
level 25, default target: Warrior 841.7, Rogue 1,082.3, Mage 718.8, Priest
579.1. They are not comparable with any baseline below: another game build,
another default target (ul'Serous at your level, where it was Ratsar at a
fitted level), an Epic tier of armour, and infusion sets.

**What changed in the method.** The three steps below - read the data, read
the compiled code, measure in game - stand, with three amendments the update
forced.

- *The compiled code is half of what it was.* The client ships 202
  server-side functions as a bare `throw` on build 25782799 and on 25959898:
  `applyDamage`, `addStatus`, `Status.refresh`, `applyAffixes`, `playStep`,
  `dropLoot`. A rule read in one of those bodies in August cannot be re-read;
  the pipeline calls such a citation STUB and will not re-anchor it for you.
  What is left is the shared code, and a rule read from it is a rule about
  what the client computes - for several of them the server's use of it is
  assumed, and the capture is the only referee.
- *The dummy is not a zero.* Every protocol below that says "the 0-armor
  dummy" was written when the Dummy unit authored no armour. It authors 40%
  now, at level 1: a level-25 character gets 89.9% through, penetration
  shows on it, and a single swing no longer reads a formula bare. Design a
  protocol as a RATIO of two hits on the same dummy, or price it with
  `--target dummy`.
- *A measurement is a window, and it is of one build.* The first capture on
  the new build was misread on its first night by ledgers over whole
  snapshot spans; the same rows one block at a time settled most of it. The
  rules a comparison now rests on - the log ceils, a window must match what
  was pressed, a rate is comparable only like for like - are at the end of
  GROUND-TRUTH.md, and `bench verify` takes `--since` / `--until` /
  `--window`, `--split`, `--replay`, `--fight` and `--behind-fraction` for
  them. And a capture is evidence about the build it was recorded on: on
  25959898 every ledger of the 2026-10-13 capture says it is another build's.

**Where each class is against the program below.** All of it measured on
2026-10-13, on build 25782799.

- *Warrior*: still the calibrated class. The dummy's pool to the integer,
  Domination's register (the armed Shockwave's ×1.722 included), Rampage's
  three charge levels, Brutal Frenzy's second strike and its re-roll, base
  attacks within 1.3% on two links of the chain block and +4.1% on the
  third. Surging Force's +21% was the window (154 alone). Open: Domination's
  rank-3 bonus paid at a share of the fight, the Raclette Pan's crit chance,
  and a default search that ends below its previous optimum on 25959898.
- *Rogue*: its tree was rebuilt by the update, re-read node by node off the
  scripts, and stepped through in game one talent point at a time. The dose
  gate, the Blast and the riders' one bracket hold, and the night corrected
  the Combo Points' rule, Gash's divisor and count, the trinket's item
  scaling and the arsenal enchant; the position effect was the daggers'
  perks. Open: Urge to Kill (its Finishers held 4.07 points where the model
  finds 2.12), Infernal Plunge pressed too eagerly, the rate (+4.8% a second).
- *Mage*: Queen's Decree, refused until then, was what read three spells 21
  to 36% low; the imps' line folds onto the capture's, Demonic Discharge is
  priced per bolt, Mystic Empowerment and its Cooldown Reduction latch are
  priced. Open: Chaos Bolts' reset rolled once a finisher where the game
  rolls per bolt, the staff's second link (+6.6%), six talents unpriced.
- *Priest*: the whole-span ledger read 11 match, 2 close, 0 miss (before
  `bench verify` judged a window against a bar). The auras
  lose their spawn hit, the status steps a swing plays are not attacks,
  Faithful Winds' lane is pressed for Sunlight, Soothing Rays is priced. Its
  search is about 2.4 times as long as it was.

**What is new and unmeasured.** Infusion amounts (other players' rows say
when three sets fire, nothing says how much), heroic targets, crowd-control
immunity, and what the install hands out are all read from the client; they
are the largest block of assumption in the tool. Build 25959898 released two
Heroics, and the withheld list followed with no change of code. See
MODEL.md, "The September 30 update".

## The 2026-08-03 handoff

State at handoff (2026-08-03): **832 checks green**; baselines Warrior 617.5,
Rogue 351.8, Mage 238.3, Priest 316.5 (`optimize`, level 25, named boss). The
Warrior and the Priest moved when the buff-cooldown bucketing was fixed — see
"What is open now" — and the earlier 479.7 the Warrior read is itself suspect,
so treat pre-2026-08-03 baselines as unverified rather than as a comparison.
Unscored lists: Warrior 3, Rogue 7, Mage 5, Priest 7 — and a GS build went 3 → 1
when the stack counter landed.

Those baselines fell 1–3% when **scaling and the rarity roll were confined to
weapons**. Gear is authored: it keeps its own level and its own rarity. The
optimizer had been recommending items the world cannot drop — a level-6 Uncommon
necklace offered as Rare at iLevel 260 — and anything ranked before that fix is
worth re-running.

**A pull starts cold.** Any measured fight assumes zero extra resources unless it
says otherwise: no food, no banked aura stacks, no enchant buff still running
from the last pull, no pre-cast. It is in the audit, and it is what makes a
measured pull reproducible.

`optimize` now leads with a DAMAGE block — overall dps and damage, then one row
per ability in decreasing damage with its dps, damage, share and hit count. The
column adds up, which took a real per-line total: `perCast x fight/interval`
reads 30% over, because for the chain `interval` is the cycle time while the
chain only runs for its share of the clock. Everything that explains a number
rather than being one — the search trace, the rotation's reasoning, the refusal
causes, the assumptions list — moved behind `--verbose`.

## READ FIRST: docs/GROUND-TRUTH.md

An instrumented capture (4,916 logged damage events, 88s dummy session) now
supersedes several things below and settles others. **Landed from it so far:**
the swing floor is retired — 12 uninterrupted cycles measure 1903ms against the
model's floored 2850ms, a ratio of 1.498, and the authored durations were right
all along.

**Still open from that document, each with a measured target — this is the live
work list, ahead of everything in the older sections:**

1. **Crit conversion — CLOSED.** Never the rating conversion, which reproduces
   the game to five digits. Two permanent +5 CritChance rows were dropped:
   Bloodrage Aura's status (`3a99d83`) and `Axe_Boomerang_Combo`'s own affix
   (`a43c2a6`). Captured build 19.62% → 29.62% against a measured 27.8–28.8%.
2. **Three refused script riders — LANDED** (`ac30118`). All read off the skills'
   own scripts now: the combo's +20% vs a bleeding target (dmgMult, which the
   clean 1.5325 crit ratio proves), Bonethrow's rank-3 +20% critDmgMult, and
   Domination's +25% inside a stun window. Two traps recorded in MODEL.md:
   Domination's `rank >= 3` belongs to ONE alternative of a disjunction, and its
   amount is 0.15 in the row but 0.25 from rank 2 through `props.rankOverride`.
   *(2026-10: all of this is the 2026-08 build's Domination. The update
   rewrote the script - a stun-armed register at 0.10 / 0.15 and an
   owner-wide 0.25 at rank 3 - and retuned Bloodrage Aura's crit from +3 / +5
   to +2 / +3. The reader rules learnt here stand.)*
3. **ComboWindow — SETTLED** (`980e9ac`), and the disputed read was right. One
   cumulative clock from the END of the last completed basic to the START of the
   next predicts **52/52**; literal start-to-start scores 18/52 and a banked
   finisher 50/52, whose two misses are mid-chain links surviving casts — which
   banking cannot produce. **The banked-chain concept is retired, not deferred.**
4. **Rage Strike — DISSOLVED** by the v2 capture, and Surge of Violence is
   modelled (`2ffa8b5`). Observed Surge windows decompose every crit: 2 forced,
   1 inside the Battle Shout window, 2 steady natural = 2/7 = 28.6% against a
   fleet steady 30.2%. The "mechanically ineligible crit" class is empty, and
   the Rage ledger closing to the point **refutes the M2 mastery**.
5. **Damage riders SUM — LANDED** (`bf5a60a`). Berserk is authored at exactly
   0.20 and was not retuned; v1's ×1.183 was Enchant_Devote ramp contamination.
   `computeDamage@4841` (the 2026-08 build's number; `ent.Unit.computeDamage@4920`
   on build 25959898) seeds one `modMult` from `hitData.dmgMult` that every
   rider `+=`s, so two +20% riders give ×1.40. Scripted `dmgMult` also stopped
   going through the sheet's DamageModifier, which multiplies.
6. **Bleed tick ratio — CLOSED, measurement-side.** `ceil(round(0.100 × H) / 4)`
   reproduces 0.1023–0.1028 on its own, because the log ceils like the display.
   The model's 0.100 is the correct real-damage coefficient. Retire the
   Fervor-applied-twice hypothesis; what needs fixing is the COMPARISON, which
   must quantise the same way the engine does before differencing.
7. **The bake — CLOSED, and it is ground truth now** (`e2c00d9`, `c7878f1`). The
   v2 capture logs `generateItemAffixes`' own return for **632 signatures /
   2,115 affix lines**, and the model reproduces every one. Three rules got it
   there: round once per target attribute, the Uncommon statGroup drop
   (single-aptitude loses primary, multi loses vitality), and generic aptitudes
   paying like any other. The "uniform −6.9% multiplier" is **dead** — the
   player's photographed sheet is an exact linear sum, the gap was +8 of
   enchants the inventory dump has no field for, and the reconstructed loadout
   reads Strength 144 / Vitality 179 / Armor 1930 to the integer.
   Harness: `tools/bake-diff.mjs`.

Also confirmed correct and needing no work: the ±10% band (and the log ceils like
the display), the crit multiplier to 0.3%, the whole Hemorrhage ledger, status
ticks never critting (0/98), and full-charge Rampage as the standing assumption.
Bonethrow's 269ms pairs are cleave, not a return hit — retire that hypothesis.

### The meter's 705, and what came out of it

The player laddered a damage meter's 705 dps against the model's 436 rung by
rung and closed it to 0.4 dps — full reconciliation in
`farever-hlx/captures/DPS-GAP-METER.md`, summarised in GROUND-TRUTH. **Two
thirds of that gap is the target**: the meter fights were not against
Ratsar-class armour, which is a comparison artefact and not a model defect. What
the exercise *did* expose was four ways the tool made itself hard to check
against, and all four are fixed:

| owed | landed |
|---|---|
| score Anger Release from `maxStacks` + the fight's event counter | `44db73a`, analytically — the search is not given a new pressable |
| the refusal filter must report riders on accounted skills | `2bfdc6a` — `scriptGapsOf` |
| print the chain per link | `cc53235` — Mania stops being invisible |
| name the beneficiary in Rampage's conditional refusal | `2bfdc6a` — it gates Shockwave, and says so |

Still unresolved from that document and needing a screenshot each: the live
talent pane (×1.16 residual under model talents, ×1.25 under none), and the
weapon tooltips against the Legendary 5★ pin. Neither can rescue Ratsar.

### What is open now

- **The Warrior baseline reads 488.6, and `467c32c`'s message says 479.7.** The
  same command, against the same `cdb b7a48efb / boot 90b98741`, read 479.7
  three times earlier on 2026-08-03 and reads 488.6 now. That claim in the
  commit message does not reproduce, and the cause is NOT any of: uncommitted
  work (stashed, still 488.6), the CLI change that commit carried (the parent's
  own `bin/bench.mjs` gives 488.6), search nondeterminism (three consecutive
  identical runs, and `src/` is untouched between the two commits), a data patch
  (both hashes unchanged), or CPU contention (488.6 with the suite running
  alongside — the leading hypothesis, and it is wrong). Until it is explained,
  **no baseline in this document should be trusted to a tenth**, and any change
  measured against 479.7 wants re-measuring. Priest is 296.3 clean and 296.3
  with the current working tree, so whatever moved it is not the current work.

- **The Priest talent search sits in a valley four points wide.** Not a model
  bug — the 298.4 allocation re-scored under the pending status-scope read still
  scores 298.4, and the search returns 293.2. Three fixes tried and ruled out
  (bulk move, heuristic seed, both greedy allocations as seeds); see task #21 for
  what each cost. It blocks a **correct** read that would take cooldown wave 2
  from 4 of 8 to 6 of 8.
- ~~A slow projectile needs a launch-time snapshot~~ — **not owed; the model
  already does it.** `runFight` calls `hit(prof, now)` *before* `tickTo(end)`
  advances the clock, and `setUp` runs after, so a cast is priced against the
  state it was pressed in. The v2 measurement (`GA_Craft_Skill1` fitting ±0.2%
  at press against ±4.6% at damage time) therefore *confirms* the model rather
  than indicting it. Two corrections to that entry while checking: the row has
  no projectile at all — its steps are Cast/Visuals/Dash/Area — so the 3.2–3.3s
  is its **charge hold**, not flight.
- **Seven rune choices across three classes cannot be ranked**, and the search
  leaves the socket empty *because* it cannot — so every option ties and the
  tiebreak picks none. One mechanism, not seven bugs.
- **TODO — Execution (`Warrior_RageStrike_M3`) is an execute the fight cannot
  see.** `onDamageEval` adds `vars.damage` when `hit.targetUnit.healthRatio <=
  vars.threshold`, and the rune's own `vars` override those of the row it sits
  on: **+25% below 35%**, not the base row's 0.5/0.2. The fight tracks no target
  health at all, so the gate is unanswerable — a fight-model change, not a read.
  One thing still to fix with it: the mastery `vars` override now reaches
  `amountOf`, but not the REFUSAL TEXT, which still quotes the base row and so
  prints 0.5/0.2 for a rider that is 0.25/0.35.

  A var read only inside a clause gated on the rune that overrides it can never
  be observed at its base value. Rage Strike shows both halves of that: nothing
  can see `damage 0.5` or `threshold 0.2`, and `var1` is not on the base row at
  all — `evalCost` reads it and only `M2` supplies it. So a row's `vars` are
  defaults, not values, and six rows in the sheet have one replaced.
- ~~The fight never presses a pure-buff skill~~ — **FIXED, and it was the
  largest thing left on the Warrior.** Not a rotation-search problem at all: a
  bucketing one. A pressable skill with a cooldown was only kept as a cast if
  its status carried a ONE-SHOT amount (a shield, a lump heal); a status
  carrying an AFFIX fell past that test into `passive`, the bucket for things
  that are simply true. So the fight never cast it, the window never opened,
  and the buff sat in `timedBuffs` waiting for a `setUp` that could not come —
  the skill read as worth NEGATIVE, because it occupied a bar slot and did
  nothing. Four skills across three classes: **Battle Shout** and **Berserk**
  (Warrior), **Blessing of Fervor** (Priest) — the audit's own worked example
  of a self-buff at 13% uptime — and **Smoke Bomb** (Rogue).

  Priced in isolation on one fixed build, Berserk is +4.7% (613.4 against
  585.9) and Battle Shout +4.8%, both consistent with ~22% uptime of what they
  declare. The free Warrior optimum moved much further, 488.6 → 617.5, because
  two dead bar slots becoming real cooldowns changes which KIT wins, not just
  what the old one scores.
- **`bench talents` undercounts what the model reads.** *(2026-10: largely
  closed. The table reads script shapes now - Surge of Violence prints "a
  next-cast register", Chaincast "the chain: every 4 skills, ..." - and its
  structure paragraph is computed from the same table: 62 of 88 nodes read on
  build 25782799. What is left is in TODO.md.)* The READS AS column
  called `talents.readableValue()`, which only saw declared affixes, effects and
  statuses, so `Warrior_Talent_SurgeOfViolence` printed "nothing" while the same
  run's augment line printed "grants Surge of Violence - a next-cast register".
  Measured on the questlog build: granting it is worth **+20.6 dps** (629.3 vs
  608.7), 44 Raging Smash casts against 34 and a higher figure per cast, so both
  halves of the register — the cost waiver and the forced crit — are live. A
  refusal whose reason is false is a bug (see `src/skills.mjs:1425`); this is
  the same class, in the talent table rather than the coverage list.
- **`(D + Σ)` vs `D × (1 + Σ)`** is undecidable at DamageModifier = 100. Needs a
  capture with a permanent non-100 source.
- The **three-rider sum** is still untested together: the v2 session was a GS
  build, so the axe's combo-bleed rider never fired. It wants an axe session with
  a finisher on a bleeding target inside Berserk during the stun.
- **~~TODO~~ LANDED in the verification era (2026-08-06 .. 11): mitigation
  composes as two multiplies** - see MODEL.md §4 - and since 2026-10 the
  operator split noted at the end of this item is carried too: an ignore a
  script ASSIGNS on one named skill's hits is a `set`, one it adds is an
  `add`, and the larger of a set and the category riders stands. The item as
  it was written: **`armorIgnore` is folded into penetration additively, and the game
  multiplies.** `mitigate()` at `src/damage.mjs:922-923` computes
  `pen = sheet(ArmorPenetration) + armorIgnore × 100` and applies one
  `(1 - pen/100)`. `getAffinityDamageReduction@4510` (the 2026-08 build's
  number and ops; @4582 on build 25959898, whose ops MODEL.md §4 gives)
  applies **two** separate
  multiplies on the pool: `resist ×= (1 - clamp(armorIgnore, 0, 1))` at ops
  133–147 (physical) / 80–95 (magic), and only then `resist ×= (1 - pen/100)`
  at ops 259–263. So the model computes `(1 - a - b)` where the game computes
  `(1 - a)(1 - b)`, and OVERSTATES damage whenever both are non-zero. Exact when
  either is zero, which is why it never showed on the calibrated Warrior — the
  captured build had no `armorIgnore` source live.

  Measured, lv25 vs a 0.40 elite (Armor 1923.33): 10% ignore + 40% pen gives
  pool 1038.6 in game vs 961.7 in the model, **73.53 vs 75.00 per 100 base
  (+2.0%)**; at 60% pen it is 80.65 vs 83.33 (+3.3%). The live carrier is
  `Warrior_ExposedEssence` — a script talent, `maxPoints 2`, `vars.var1 = 0.05`
  with `rankOverride minRank 2 → 0.10`, setting BOTH `dmg.armorIgnore` and
  `dmg.magicArmorIgnore` when the target `hasStatusType(Bleed)`. Rank 2 alone is
  worth exactly 10 points of ArPen (+4.17% on a 0.40 boss); the error is the
  interaction, not the term.

  The fix cannot be done inside `penetrationPct` — folding into pen cannot
  express the two-multiply form. `damageReduction()` in `src/model.mjs:79` needs
  its own `ignore` parameter applied before the pen multiply, and
  `survivability()` at `src/damage.mjs:1417` wants the same treatment for
  symmetry. The comment at `src/damage.mjs:919` states the additive reading
  explicitly, so this was a deliberate simplification, not an oversight — it
  should be replaced, not just patched around.

  Note also the operator split across the five scripts that write these fields:
  `Warrior_ExposedEssence`, `Daggers_Demondash_Skill1` and `Staff_Censer_Passive`
  use `=` (last writer wins, no stacking), while `DS_Bladeleaf_Skill1` and
  `Priest_Talent_PiercingLight` use `+=`. Whatever carries `armorIgnore` into
  `mitigate()` has to preserve that distinction or two sources will compose
  wrongly once Priest and Rogue are in scope.

## The method (proven, in order of preference)

1. **Read `data.cdb`** — rows, scripts, vars. Most refusals die here.
2. **Read the compiled code** — `node bin/hl.mjs find/disasm/grep-str`. This is
   how WeaponPower, the 60/40 mix, the fervor+mastery bracket, Spark costs,
   Combo Points, `on: Code`, `getStackFactor` and `areaHit` were settled. Full
   debug info: follow the `; L####` source lines.
3. **Measure in game** — the user runs 5-minute protocols on the training
   dummy (which authored no armour when this was written, and authors 40% at
   level 1 since the 2026-10 build - see the section at the top):
   naked character sheet, bag-vs-equipped tooltips, single-swing damage,
   stopwatch cadences. Since 2026-10-13 the faster instrument is a probe
   capture: the probe logs every hit with its target's level, and
   `bench verify` prints the model minus the capture per skill. Every past measurement reproduced the model to the
   integer once the formula was right; design the protocol so one read
   discriminates between candidate formulas.
4. **Refuse and NAME** what none of the three can price. A refusal without a
   named reason is a bug — and so is a refusal whose reason is *false*. Four of
   them were: a Rogue's Combo Points were called "a pool nothing declares income
   for", a shield was called "a status that declares nothing readable", and two
   Mage talents were called "no effect anywhere in the row" while `bench talents`
   printed a damage effect for them on the same build. Check the sentence, not
   just the zero.

Discipline: check every finding against the data before acting — this pass
re-checked every read and it caught a hook name that does not exist
(`onStatusApply`; the real one is `onInflictStatusEval`), four stale line cites,
a memo-key hazard, and a tick schedule driven by `Refresh` rather than `Start`.
Roughly one claim in six needed correcting. Every change lands with tests in
`test/run.mjs` style; suite + all-four baselines before every commit; commit
messages in the repo's voice; caches must stay bounded
(see "A cache that never evicts is a leak with a hit rate").

## What landed in this pass

- **A rune's vars OVERRIDE its skill's, and the fight now reads the resolved
  duration.** Three things in one mechanism. `applyVars` runs per slotted
  mastery on top of the row, so `amountOf` had the precedence backwards — six
  rows across four classes declare a key their rune replaces, and Execution is
  the visible one (the row says +50% below 20%, the rune says the tooltip's
  +25% below 35%). `extendStatusDuration` is now a channel: three rows call it,
  one per class, and Battle Fury's whole body is one of them. And the fight was
  reading `b.duration` off the ROTATION ENTRY's copy of a buff, which is a
  different object from the one in `timedBuffs` because the two are built under
  different `statusesOf` keys — so a duration computed correctly reached
  nothing. Found by forcing a 120-second duration and watching the dps not move
  by a single digit.

- **Crit rolls in `--fights`.** A cast decomposes as `fixed + base × (1+p(cd−1))`
  because crit chance and multiplier are properties of the *skill*; rolling *k*
  of *n* hits has the deterministic value as its binomial mean. Pool feeds follow
  the same die. Spread on a crit corner went 0.2% → 2.5%; the answer did not move.
- **Three new rotation atoms and a memo.** `buff.X.remains>=n`, `rage<=n`,
  `cd.X<=n`, with thresholds drawn from the build's own cast occupancies. 43% of
  a search was re-simulating lists it had already played. Searched-over-derived
  went +0.5% → +2.2%.
- **`on: Code` steps are not part of the cast.** 158 steps declare it, 72 carry
  a real amount, and all of them were billed on their skill's cast. *(2026-10:
  214 steps and 107 with an amount of their own on build 25782799.)* Brutal
  Frenzy's finisher now prices the measured 133 instead of 161, and its 0.3 step
  rides a 15% base-attack roll. Refusing `Halos_Demon_Skill2`'s leash damage (the
  foe must walk out) freed the Mage search onto an arsenal worth 24 dps more.
- **The stack counter, damage side.** `getStackFactor@20772` (the 2026-08
  build's number; `$HSkill.getStackFactor@21771` on build 25959898) multiplies a DoT
  tick by the live stack count. Five stacks of Lethal Poison were priced as one.
  *(2026-10: true of the 2026-08 build's stacking Lethal Poison, which the
  update removed - the poison is one stack behind a gate of three doses now.
  The stack factor itself stands.)*
- **`Mono` never cleaves** — settled at the opcode level, promoted from
  `unmodelled` to `verified`, with a patch tripwire on `props.hitCount`.
- **The gear bake, LANDED.** Gear ratio, the aptitude divisor, the item's own
  armour mean, and a drop at your level rather than the authored row level. Three
  measured tooltips and twelve integers, all exact, with the naked control
  untouched. It was the largest error in the tool and it moved every baseline by
  20–30%.
- **Proc-applied buffs that block their own renewal.** `!owner.hasStatus(<the
  status this very call applies>)` is a readable self-block, not live state. The
  four trinket Stones went from scoring zero to scoring, at `rD/(1+rD)` rather
  than at the cap.
- **The conduit gauge, read and then measured.** Conduits fire when Spark is
  spent from above half of MaxSpark, all together. Measured in game both ways —
  five stacks when starved, twenty when fed — which confirmed the rule to the
  integer *and* retired a permanent +10 MagicMastery the Mage had been carrying.

## Per-class expansion program

Repeat the Warrior program for **Priest, Rogue, Mage**, in that order (Priest
has the most refusals outstanding):

1. **Walk the talent tree node by node** (the Warrior standard: all 16 spent
   points readable). `bench talents --class X` prints live counts. Extend the
   shared readers when a shape repeats (scoped modifiers, status deps, resource
   gains, cooldown mutations); park what the game truly keys on presence alone.
2. **Drain the unscored list.** Run `optimize`, `weapons --across`, and
   `layouts` per class; every `not scored in this build` entry gets a data-read,
   a bytecode-read, or a measurement protocol — or a better reason.
3. **Finish the class resource.** *(2026-10 status. Mage: the three
   economies landed on 2026-08-11 - chain, summons, conduits - and Conduit
   Residues is paid through the gauge; six talents remain unpriced and
   named (TODO.md). Rogue: Combo Points landed in August; the update then
   rebuilt the tree and it was re-read whole - what remains is Urge to
   Kill's window. Priest: prayers are released by Judgment, each readied by
   its own event; Alacrity is still a rune the model cannot rank. The three
   bullets below are the 2026-08-03 list.)*
   - Mage: the conduit gauge and the finisher's flat 10 Spark have landed.
     Remaining — base Spark regen as time income (0.005 × MaxSpark × 1.3 per
     second on a 3s tick, plus the talent income: Infinite Resources +3/2s,
     Conduit Residues 25% × 5 per trigger, Prodigious Mind, Spark Flask),
     Foresight's free cast, the chaincast bypass and `Reverberate`'s second
     forced volley, and `Mage_ChronoReset`. And `Conduit: Power`'s mean stack
     count, which waits on the stack counter's affix side.
   - Rogue: CP income/spend lands; remaining — the distinct-kind dedup
     (consecutive same skill pays once), M1 crit extra, M2 cap 5, M3 refund 1,
     UrgeToKill (8s→1s finisher CD + 1 CP/s window). *(2026-10: the dedup is
     done - a point is paid to a skill different from the last one that paid,
     measured on 157 to 160 of 181 Finishers - and the Finisher spends what the
     pool holds. What remains for the points is Urge to Kill.)*
   - Priest: prayer charging is modelled; verify each prayer's rank riders and
     Judgment's rune choices (Alacrity −2s/prayer is a cooldown mutation).
4. **Calibrate once per class in game.** One naked-dummy session each — the
   protocols are written out at the bottom of this file.

## Cross-class engine items, with the reads already done

- **Stack counter, affix side.** `applyAffixes@6083` (the 2026-08 build's
  number; `BaseSkill.applyAffixes@6190` on build 25959898, a server-only stub
  there, so this body can no longer be re-read) multiplies every affix by
  `getAffixMultiplier() = stacks`; a stat buff is still counted at its cap. Three
  call shapes consume `stacks`, not one — `applyAffix` in engine.mjs, the local
  `put` inside the memoised `restat`, and `talents.mjs`'s weighing loop — and one
  of them is a **cache key** (`b.status + '#' + b.stacks`), so a fractional mean
  must be quantised before it goes in or a bounded cache of integer states
  becomes an unbounded one of float states.
- **Proc-applied self-buffs — LANDED for the blocked shape, remainder below.**
  The four Stones now score at `rD/(1+rD)`. What is left: **PrismaticPearl**,
  which is not a proc at all but a deterministic `onUpdate` clock alternating two
  statuses every `vars.time` seconds — ~100% uptime of exactly one of them,
  needing its own case rather than thinning; and the **event rate**, currently
  estimated from the rotation's swing cadence when the real trigger is
  `onInflictDamage`, which fires per damage instance *including your own dot
  ticks*, so the present number is a floor. Two closed forms, both Monte-Carlo
  checked:
  - *blocked-while-up* (Stones, Pearl): `uptime = rD/(1+rD)` — 34% to 72%, never
    saturating. On a fixed cadence *T* with per-event probability *p*:
    `D / (D + T(1/p − 1/2))`.
  - *refresh-and-add-a-stack* (everything else): `q = 1 − e^(−rD)`,
    `uptime = q`, `mean stacks = q(1−q^S)/(1−q)`.
  `Enchant_Zealot` and `Enchant_Devote` must stay frozen at the cap — gate on
  those two status ids or on `item.type === 'AugmentEnchantWeapon'`, **not** on
  "chance < 1" (catches `Staff_SummonDemon_Combo_R3_Buff`) or "is a Passive"
  (catches the Stones). The measured cost of leaving them frozen: <1% in a
  filler-heavy fight, ~40% at a 25% swing clock.
  Two traps: `isBaseAttack` **includes** the combo finisher
  (`BaseSkill.isBaseAttack@6046` then, `@6152` on build 25782799), which the
  model's `attack` bucket did not when this was written and does since
  2026-10: a bare `isBaseAttack` guard reaches the finisher in every reader —
  a 25% under-count that is invisible at uptime 1 and immediate under thinning;
  and `onInflictDamage` fires per damage instance **including your own dot
  ticks**, so a bleed Warrior's proc rate is far above its swing rate.
- **Cooldown mutations, wave 2.** *(2026-10: READ. `skill.kind`, a bare `kind`
  and a no-argument `resetCooldown()` are all taken as the script's own skill;
  `onSkillProc` and `onHitNewTarget` are events; a reset on a Magic critical
  strike and a refund per hit of one named skill are played in the fight.
  Still refused and named: the `s.kind` broadcast form and a method call on
  another object, the off-hand skill excepted. The census below is the
  2026-08 one.)* The dynamic-target family is **26 sites in 20
  rows**, not ~15: `skill.kind`, bare `kind` and no-arg `resetCooldown()` all
  resolve to the script's own skill id, so every one is a pure self-mutation;
  `s.kind` is the loop variable of `forAllWeaponSkills`/`forAllClassSkills` and
  is the only broadcast form. `reduceWeaponsCooldown` has **8** sites and the
  model credits exactly one (`Warrior_RedTempo`, verified by running
  `talents.modifiersOf`) because that reader only runs over talent rows. And the
  "cooldown-gated star procs" premise is **wrong**: none of the twenty
  `<Type>_Upgrade` rows has a cooldown and none uses the ICD idiom, so their rate
  is plain linear Bernoulli — and only seven of the twelve scripted rows carry a
  `checkProba` at all (`Thrown_Upgrade`'s var named `chance` is an additive crit
  bonus, not a roll). Bonus finding that contradicts current behaviour: the
  `<Type>_Upgrade` skill's rank is the weapon's **rarity index** and it does not
  attach below 3 upgrade levels.
- **"Next cast free/empowered" register.** *(2026-10: a build carries a LIST
  of registers now, armed three ways - a finisher's roll (Surge of Violence),
  a counter of active casts (the Mage chain), a stun attempt (Domination,
  measured 2026-10-13) - each one flag, spent before it is armed. Phase
  Strike has not been re-checked.)* One shape, four realisations: a
  damage multiplier on the cast's SkillContext, a forced crit on the HitData, a
  cost waiver via `evalCost`, and a cooldown/cast-time waiver.
  `Warrior_Talent_SurgeOfViolence` is a cost waiver **and** a forced crit on the
  next `Warrior_Rage_Strike`, armed at 25% per landed AttackCombo;
  `Mage_Blink_Mastery3` (Phase Strike) is `+0.15` into `ctx.dmgMult` on the next
  `WeaponSkill`, armed once per Blink. Neither status declares a duration, so
  both are infinite — pure booleans that persist until spent, which is exactly
  why `arm rate × multiplier` over-counts and a register is needed. 31 further
  sites censused. `Warrior_BurstOfAnger` is authored WIP with zero steps and no
  reader anywhere: inert, not unmodelled.
- **Depth Shield orbs.** `Shield_OrbitWater_S1` has zero declared steps; pressing
  it runs `onProc`, which wipes and re-fills a watcher status to its stack cap.
  The payload is a **declared step** (0.55×Faith damage / 0.30×Faith heal), not a
  script dynVal; the only scripted quantity is a rank-3 `ctx.dmgMult += 1` on the
  final orb. Charges 3 (rank 1) / 4 (rank ≥2), one per pulse. Total per cast =
  `(N + [rank≥3]) × 0.55 × Faith` on a 15s cooldown.
  Of the 13 trinkets: 2 fully scored, 1 scored-but-inert, 2 correctly refused
  (foe passive), and **8 refused for causes that are mostly fixable** — five of
  those (four Stones + PrismaticPearl) only because of the `hasStatus`
  self-block above, and all five are exactly computable. `Trinket_Demon`'s DoT is
  fully authored and worth 0 today. *(2026-10: it is priced, through its item:
  36.25 a tick against 37 logged on 2026-10-13.)* `Trinket_Bee` now prices: its summon step is
  `on: Code`, played by a 5%-per-weapon-skill roll rather than by a press, and
  the pet's cadence is taken as the slowest of the three numbers its own row
  authors (steps, cooldown, duration), with the Foe AI loop named as unread.
  `PurifiedHeart` is blocked by a magic-crit trigger **and is flagged `Bug` by
  the authors on all three of its rows**.
- **The conduit gauge** — the missing rate behind three Mage refusals. Every
  equipped conduit fires *together* when the Spark gauge crosses its threshold;
  `Reverberate` forces a second full volley 0.4s after a Chaincast consumption,
  and both ignore the 50% threshold. Conduit damage is a **sum over equipped
  conduits**, not one of them.
- **Rotation search: stack-count atoms.** `buff.X.stacks>=n` waits on the affix
  side of the stack counter landing, or the atom gates on a number the damage
  does not respect. Note also that the vocabulary currently mints atoms the fight
  can never satisfy — a DoT's status is offered as a `debuff.X.up` although the
  dot table is not exposed to the policy at all, and a non-timed buff is offered
  although `setUp` will never put it up. Fix that first; every new atom family
  multiplies against the same defect.

## Measured 2026-08-02: three character sheets and a damage meter

A level-25 Warrior, 0-armour dummy. These are the numbers the gear-bake rewrite
has to land against, and the first one already retired a hypothesis.

*(2026-10: the sheet arithmetic in this section still reproduces on build
25782799. The swing arithmetic in (1) does not carry over: the dummy authors
armour now, `GS_Base_Attack`'s ratio is 0.7 where it was 0.95, and the
WeaponPower rule under it was replaced - the "do not re-open this without a
naked read" below is about the 2026-08 rule, which that naked read
confirmed for its build.)*

**(0) COMPLETELY NAKED — the control, and it is exact.** All sixteen attributes
match to the displayed digit: Vitality 38, Strength 34, Dexterity/Faith/Intellect
28, CritChance 5.8%, Critical Bonus 151.2%, ArPen/MPen/Fervor/Block/both
Masteries 0, Dodge 0.3%, MaxHealth 114, HealthRegen 1.1. So the attribute curve,
the rating→percent conversion, the health pool and the crit derivation are all
right, and **every error below enters through the ITEM stat bake** — it grows
with the number of items worn and with nothing else. That is the whole
justification for doing the bake rewrite next rather than hunting elsewhere.

**(1) Naked + GS_Nova, Rare 0★.** The swing formula is CONFIRMED EXACT and needs
no change: the model predicts a `GS_Base_Attack` band of **94–115** and the
measured hits are **94–113**, matching the weapon's own written damage line.
`GS_Base_Attack` authors `0.95 × WeaponPower`, and although the in-game tooltip
renders that as "95% Strength", reading it literally predicts 76 and is wrong —
the flat belongs in the term. A rival hypothesis fitted from the geared meter
alone (flat = the FULL primary budget rather than 0.4 × it) predicted 174 here
and is dead. **Do not re-open this without a naked read.**

The same sheet exposes the bake, though, at 5–9% per line:

| | game | model |
|---|---|---|
| Strength | 59 | 61 |
| Vitality | 70 | 73 |
| Dex / Faith / Int | 28 / 28 / 28 | 28 / 28 / 28 ✓ |
| Critical Bonus | 151.7% | 151.8% ✓ |
| Critical Chance | 9.4% | 8.8% |
| Max Health | 210 | 219 |

The weapon's tooltip reads +32 Vitality / +25 Strength / +69 Critical; the model
reads +35 / +27 and slightly low on crit.

**(2) Fully geared** (the build in `.scratch/_meterbuild.mjs`). **CAVEAT, and it
is load-bearing: the GS_Nova instance in this reading is NOT the one in (1).**
"Martyr of Enripit" is the only GreatSword row in the game, so both readings are
that item — but at different rarity/stars/drop level, and the geared instance is
not yet identified. Until it is, the ATTRIBUTE rows below cannot be used to fit
the bake, because the weapon's own contribution is unknown. Fit against (0) and
(1), which are fully specified, and use this only as a confirmation afterwards.

Strength lands to one point — 173 against 174 — but that was computed with the
weapon ASSUMED Legendary 5★, which is circular: the same assumption that makes
Strength match is the one the bake error would hide in. What is safe to read here
is the shape rather than the size, because these three miss identically across
every weapon rarity and star count tried, so none of them is the weapon:

| | game | model |
|---|---|---|
| Dexterity | 32 | **45** |
| Faith | 32 | **28** |
| Armor | 1,949 | **1,576** |
| Fervor | 20.2% | 18.0% |
| Critical Chance | 20.8% | 23.2% |

Dexterity is 28 naked plus 4 from the two Honed augments, so the game pays
`Waist_RCrimson_FigAss`'s **Assassin half nothing** while the model pays it +13.
Faith is 28 plus 4 the model pays nothing for, most likely the three
Fervor-aptitude jewellery pieces. That is in direct tension with the audit's
verified "an item pays EVERY aptitude it names" — which was measured on a
**weapon** (Cheese Moon), never on armour or on jewellery. Armour may simply not
follow the same rule.

**(3) The damage meter**, 75s, same build: **703 dps**, 53k total, 127 hits, 24%
crit. Per-line totals are in the table in `.scratch/_meterbuild.mjs`. Two things
it settles on its own: `GS Base Attack`'s **max hit was 604**, which no crit on
the top of the model's ±10% band can reach (~429), so the geared swing really is
too small; and **Anger Release fired twice**, which the model scores at zero.

## The gear bake: LANDED 2026-08-02

Three terms were missing and they only reconcile **together** — each alone makes
the other two look wrong, which is why a first attempt at the gear ratio by
itself was implemented and reverted.

1. **Gear ratio.** The level curve runs a second time on
   `GearStatsRatio_Scaling_Bounds` (0.5 → 0.9) and multiplies every row not
   flagged `gearOnly`. Armour and the ratings *are* `gearOnly`, which is what
   lets them pin an item's level independently of the term under test.
2. **The aptitude divisor.** Every row is divided by the number of aptitudes the
   ITEM names. A dual-aptitude item pays a shared line ONCE at the mean; what the
   second aptitude buys is its own primary. The model summed them and read
   **double** on every dual-aptitude item in the game.
3. **Armour takes the ITEM's aptitude mean**, not the wearer's. A Fighter+Cleric
   belt reads 158 Armor on a Warrior — 0.325, where the Warrior's own 0.4 would
   read 219.

Plus the level: an item's stats follow **a drop at your level**, not its authored
row level. The Cheese Moon is photographed as "Axe Level 25" with three stars,
iLevel 290 — the level the old tests pinned at 10 was never read off a tooltip,
it was the level at which the two missing terms happened to cancel.

Measured against one level-25 Warrior in four equip states, three items, twelve
integers, **all exact**, with the naked control still exact on all sixteen
attributes:

| item | aptitudes | measured |
|---|---|---|
| GS_Nova, Rare 0★ | 1 | +25 Str, +32 Vit, +69 Crit |
| Waist_RDemon_FigCle | 2 | +4 Str, +4 Faith, +8 Vit, 158 Armor |
| Axe_Boomerang, Rare 3★ | 2 | +36 Vit, +15 Str, +18 Dex, +39 Crit, +39 ArPen |

On the fully geared character the sheet went from Vitality 226 / Armor 1576 to
the measured **213 / 1949**, and Dexterity and Faith land exactly once the waist
is specified correctly. Baselines fell accordingly: Warrior 539.5 → 438.2,
Rogue 399.0 → 306.7, Mage 328.5 → 223.0, Priest 385.6 → 296.3.

**Still open from the same trace:** the Uncommon `statGroup` rules — Vitality is
dropped off a dual-aptitude Uncommon and Primary off a single-aptitude one — which
no measurement here touches.

## Historical: why half of it must not land

**`gearRatio` is real, and it is measured.** `generateItemAffixes@20747` (the
2026-08 build's number; `$HItem.generateItemAffixes@21736` on build 25959898) runs the
level curve a SECOND time on `GearStatsRatio_Scaling_Bounds` (0.5 → 0.9) and
multiplies every row that is not flagged `gearOnly` by the result. Four
independent derivations of the function — one reading the disassembly top-down,
one working backwards from the measurement, one focused on rounding position, one
on the level and ratio terms — all reproduced the tooltip of a level-25 Rare
0★ GS_Nova to the integer:

| | model @ L21 | @ L26 | × gearRatio(26) = 0.6749 | tooltip |
|---|---|---|---|---|
| Strength | 27 | 37 | 24.97 → **25** | **25** |
| Vitality | 35 | 47 | 31.72 → **32** | **32** |
| CritChanceRating | 57 | **69** | *gearOnly, skipped* | **69** |

Two separate errors, and they partly cancel on the attributes while not
cancelling at all on the rating — which is why the model looked only 9% off.
The level is one: the model evaluates the item at its AUTHORED row level (20 →
iLevel 210 → L 21) where the instance is a level-25 drop (iLevel 260 → L 26).
`--drops scaled` already computes exactly that, so the default is wrong, not the
code.

**But landing gearRatio ALONE was tried and reverted, and it must not be tried
again on its own.** It breaks twelve measured assertions — the Spear_Eruption and
Cheese Moon tooltips — and no instance level rescues them:

| Spear_Eruption, instance level | Vit / Dex / Faith | Crit / ArPen |
|---|---|---|
| 10 (what the model infers today) | 20 / 10 / 9 | **39 / 39 ✓** |
| 18 | **35 / 18 / 15 ✓** | 53 / 53 |
| tooltip | 36 / 18 / 15 | 39 / 39 |

The attributes and the ratings want different levels, so a single level plus
gearRatio cannot satisfy both. The `gearOnly` flags are uniform across every
aptitude (Primary and Vitality false, Armor and Ratings true), so it is not a
per-item difference either.

**THE FULL SEARCH, and it does not close.** The four ambiguous choices were
implemented switchable and swept against all three tooltips at once
(`.scratch/_bakefit.mjs`):

| group | gearRatio | divisor | GS_Nova (single apt) | Spear (dual) | Cheese Moon (dual) |
|---|---|---|---|---|---|
| mean | **true** | false | **EXACT** | err 30 | err 30 |
| row | false | false | err 27 | **EXACT** | **EXACT** |
| either | true | true | EXACT | err 90 | err 50 |
| mean | false | false | err 27 | err 1 | err 1 |

No combination satisfies all three. Two things ARE settled by the sweep: the
divisor must be OFF (the bytecode's per-row re-add cancels it exactly, and
turning it on makes every dual case three times worse), and `mean` versus
per-row grouping is worth at most one point, so it is not the discriminator.

The remaining conflict cannot be traded against level either, because **each
item pins its own level through its `gearOnly` ratings row**, which gearRatio
never touches: GS_Nova's Critical of 69 forces L = 26, the Spear's 39/39 forces
L = 11, and at exactly those levels the attributes want x0.675 and x1.0. With
gearRatio on, the dual items land on exactly 0.5617x their tooltips — which is
`gearRatio(11)` to four figures, so the term is being applied and is simply not
wanted there.

So one of the two measurement families is not what it is assumed to be. The
GS_Nova reading is the stronger of the two: it is fresh, and it comes with a
naked control, a full character sheet, the item tooltip and a damage meter that
all agree. The Spear and Cheese Moon readings are older, and what they actually
pin is the tooltip integers — their *instance level* was inferred by the very
model now in question, which makes them circular in precisely the way the geared
sheet was.

**THE DISCRIMINATING MEASUREMENT, and it is one tooltip:** equip any
DUAL-APTITUDE item at a known level and read its stat lines. If a dual item at a
known level shows gearRatio applied, the old Spear/Cheese Moon level attributions
are wrong and gearRatio lands globally. If it does not, aptitude count really
does change the rule and the bake needs a branch. Until then, nothing lands.

**What separates the two cases is the APTITUDE COUNT.** GS_Nova is single
(Fighter); Spear_Eruption and Cheese Moon are dual. The bytecode GROUPS the
surviving rows by `endAtb`, takes the arithmetic MEAN of `start`/`end` across the
group, evaluates the curve once, and divides by `item.aptitudes.length` — then
re-adds that one amount once per row. The model instead sums a separately-rounded
budget per aptitude. On a single-aptitude item the two agree and gearRatio is the
only difference; on a dual-aptitude item they differ by a factor that gearRatio
then compounds. So **the grouping, the mean, the aptitude divisor and gearRatio
have to land in one change**, validated against all three tooltips at once, or
each half makes the other look wrong.

## Model verification remainder

- **Gear bake REWRITE** (not a read — the read is done, in the audit). Landing it
  moves every stat in the tool, so it needs the ten measured tooltip integers
  re-verified against the new decomposition in the same change. Three gaps it
  closes: the Uncommon `statGroup` rules, Armor's reduction term taking the
  ITEM's aptitude mean rather than the wearer's, and `gearRatio` entirely absent.
- **Fresh-drop stats** (`--drops scaled` hypothesis): one in-game check — pick
  up any new drop at level 25, read its stat lines vs the authored-level
  prediction.
- **D7/D8 dummy experiments** (documented in git history): Exsanguination crit
  semantics on bleed ticks; snapshot-vs-live on a non-pool dot.
- **Foe model, optional**: kills (arms Rampage's rank-3 reset and every `onKill`
  hook — a trash-pack mode) and an attacking foe (arms `foe is passive` items,
  which is now the *largest* named refusal family). Big design; flag-gated if
  attempted.

## The in-game protocols, written out

Each is one session on the training dummy - a 0-armor target when these were
written, a 40%-armour unit at level 1 since the 2026-10 build, so read a
protocol below as a ratio of two hits (`bench verify` prices a dummy window
on the dummy's own row). The checks a build owes in game are data now, in
[protocols.json](protocols.json), which `bench sessions` plans; TODO.md keeps
the older queue not yet written as protocols. Design note: every one of these is
built so a single reading discriminates between candidate formulas.

1. ~~**Mage conduit gauge.**~~ **DONE, 2026-08-02.** The trigger rule turned out
   to be fully readable (`Mage_Conduit_SparkBounds`), so only the buff needed a
   reading. Result: `+0.5%` MagicMastery a stack, cap **20** (`+10%`), and the
   five-stack ceiling that first showed up was the *gauge*, not the cap — the
   row's `maxStacks: 20` and `duration: 15` are both correct, and a claim that
   the row authored neither is retired. The measurement's real value was the
   second half: it proved the model had been standing at a cap the fight cannot
   reach, worth 13% of the class.
2. **Censer's Hidden Power absorption (5 min).** (i) Enter combat and stand
   still 60s: count the clouds (expect 20 at one per 3s) and confirm the stack
   counter stays at 0 — that proves absorption is positional. (ii) Play normally
   for 120s walking into every cloud and stopwatch from combat start to the
   prompt lighting up; that number *is* the absorption fraction,
   `f = 30 / seconds`. *(2026-10: on build 25782799 the constant is 21 - seven
   clouds, the cap, at one per 3s - and `f` is what `--pickups` takes.)* (iii) Cast it and read the damage integer — it should be
   `ceil(3 × (Faith + Intellect) × your brackets)`, which also confirms the
   rank-2 full magic-armour ignore.
3. **Blessing's rank-3 crit rider (2 min).** `Mace_Benediction_Passive_Status`
   adds `sourceSkill.vars.chance = 0.7` on empowered base attacks at rank 3. If
   `hit.critChance` is a 0..1 fraction — which `Rogue_Talent_DeadlyPoison`'s
   "2% per stack" tooltip implies — that is **+70 percentage points** on two or
   three base attacks per weapon-skill cast, which is enormous. Swing 20 empowered
   base attacks and count the crits.
4. **Fresh-drop stats (1 min).** Pick up any drop at level 25 and read its stat
   lines. If they match the authored-level prediction the current model stands;
   if they match your level, `--drops scaled` becomes the default.
5. **Per-class calibration (5 min each, the Warrior protocol).** A swing pair, a
   finisher, and one class-mechanic cadence — prayer charge rate for the Priest,
   Spark drain for the Mage, Combo Point fill for the Rogue.

## Acceptance criteria ("100% covered")

Per class: (1) `bench talents` shows every spent point readable or
reason-named; (2) `optimize`/`layouts` unscored lists contain ONLY entries whose
kind is `foe is passive`, `crowd control`, `utility`, or a named
kill/live-state/fight-model gate — nothing left saying `script`, `no rate`, or
`script magnitude` without a read having been attempted and documented, and
nothing left whose stated reason is false; (3) one in-game calibration session
reproduced the class's numbers to display rounding; (4) suite green, baselines
re-recorded, `bench audit` and `docs/MODEL.md` updated in the same commit as the
change they describe.
