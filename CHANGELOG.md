# Changelog

Every release of farever-bench, newest first:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) shape,
[semver](https://semver.org/spec/v2.0.0.html) numbers. `package.json` and
`ui/package.json` always carry the same version - `tools/release.mjs` moves
them together and refuses to run when they disagree.

## [Unreleased]

## [0.10.0] - 2026-12-22

The model is accepted on build 27572020, the live build since 2026-12-22.
The whole test suite passed on this version: 10,677 checks, none failed.

**Best build of each class**, as the bench prices it: level 35, full
upgrades, weapon mastery rank 3, 200 seconds on one boss.

| Class | DPS | Main hand | Arsenal | Infusions |
|---|---|---|---|---|
| Mage | ~4,850 | Eye of the Storm | Stalagmite Ripper | Energizing Flux x4, Balance of Justice x2, Overwhelming Tides x2 |
| Mage, Winterwaker | ~4,220 | Winterwaker | Stalagmite Ripper | Balance of Justice x4, Hive Venom x2, Overwhelming Tides x2 |
| Priest | ~3,570 | Flying Blades of the Tormented Bird | Censer of Wool Hollow | Balance of Justice x2, Hive Venom x2, Overwhelming Tides x2, Seals of Atonement x2 |
| Priest, no links to break | ~3,030 | Censer of Wool Hollow | Eye of the Storm | Balance of Justice x4, Hive Venom x2, Overwhelming Tides x2 |
| Rogue | ~3,120 | Twin Pillars of Justice | Blade of the Four Winds | Fermentation x6, Overwhelming Tides x2 |
| Warrior | ~2,930 | Blade of the Four Winds | Twin Pillars of Justice | Fermentation x6, Overwhelming Tides x2 |

The first Mage build comes from a new search with this version's two Mage
rules: Spinning Crescent kept for Chaincast, and no dash between a crescent's
throw and its catch. The Winterwaker build keeps Frozen Orb for Chaincast.
The other builds are the best of earlier searches (the Priest's of
2026-12-19, the Rogue's and the Warrior's of 2026-12-08) at today's prices,
so a new search could find better ones. The Priest's first build needs you
to step away after every weapon skill, to break Thunderlink's link. Break
about four links in five, as the players in our logs did, and it prices
about 2,470.

The UI shows about 3,280 and 3,000 for the two Priest builds. It plays the
plain priority order, where the command line also tries one that looks 8
seconds ahead and keeps the better. The other classes read the same in both.

### Fixed
- **Snow Dance and Blink wait for Spinning Crescent's catch.** The catch
  lands 3 to 5 m from the target, back toward you, 1.5 s after the crescent
  hits, and you have to stand in it. The bench timed it but never checked
  where you stood, so it dashed away with Snow Dance right after each throw
  and still caught every crescent. Now no skill the game flags as movement
  (Snow Dance's first cast, Blink) is pressed from the throw until the catch
  lands. The walk to the spot is not counted, and every crescent is still
  caught. The Snowballs line says how many catches a dash waited for. Eye of
  the Storm with Stalagmite Ripper goes from 5,499.8 to 4,809.4, Winterwaker
  with Stalagmite Ripper from 4,861.3 to 4,219.9. A recorded fight still
  replays your own presses as you made them.
- **Pyroclasm comes back on any Magic crit you deal.** At rank 3 each of
  your Magic critical strikes has a 20% chance to reset it. The bench rolled
  that only on your presses and swings, so a conduit, a Flame Bomb, a
  Snowball volley or another triggered hit that crit gave nothing. Blazing
  Beam, which always crits, looked better than Flame Bomb because of it. On
  the top Mage build with Radiance in the arsenal instead (Winterwaker in the
  main hand): Pyroclasm and Flame Bomb 2,073.4 to 2,244.1, Pyroclasm and
  Blazing Beam 2,139.8 to 2,245.9. No saved build moves: none of them has
  Pyroclasm.
- **A priority list sees Chaincast.** `buff.Mage_Talent_Chaincast_Status.up`
  was never true, because the fight kept Chaincast apart from the statuses a
  list reads. It reads it now, and
  `buff.Mage_Talent_Chaincast_Accum_Status.stacks` counts the skills used
  toward the next one.
- **Tooltips give a status's cap at your rank.** Blizzard says Ice Stake
  stacks up to 10 from rank 2, and Freezing Cold says 15, as the fight
  already counted them. They said 5 and 10 at every rank.
- **Power-driven Current's Blast is priced off Eye of the Storm.** The bench
  read it off the weapon in your main hand. With Horns of the Wind in hand, a
  Blast priced 478 where a player's Mage fight of 2026-12-21 logged 313. It now
  prices 368. The rest of that gap is not found yet. Beside a Censer of Wool
  Hollow the scepter reads the same Weapon Power, so no Priest price moves.
- **Ram Trap's root is priced like the bow's other hits**, off the weapon's
  mix of attributes: 458.5 where the same fight logged 459 (483.3 before).
- **Hunter Net and Ram Trap make your next swing a Spark Shot.** Both of
  Horns of the Wind's weapon skills put a status on you that turns your next
  basic attack into the finisher. The bench did not read it. The same fight
  held 95 Spark Shots for 91 of those casts; the bench's replay of it had 65
  and now has 107. With the two fixes above, the replay reads 5.1% below the
  log's damage, where it read 15.2% below. That build (Horns of the Wind with
  Eye of the Storm) prices 1,763 on a boss, up from 1,677. No saved build
  holds the bow, and none moves.
- **verify no longer calls the hits a combat log names no skill for MISSING.**
  Since a recent game update, the combat data no longer ties some hits to the
  skill that dealt them, and Wink's DPS Meter files them as "Unknown damage":
  34.7% of the damage in that fight. That damage is lost to attribution, not
  unknown to the bench: those hits belong to lines the bench has, so the row
  now reads UNNAMED and coverage is measured without it.

### Added
- **The fight behind a price.** `bench sheet` now prints the priority list
  the fight was played with, each line's condition in words, and the first
  10 seconds of the fight press by press: when each press and swing
  started, what it dealt itself and how long it held you. Its `--json`
  carries both whole, as `priorityList` and `timeline`, and so does the
  file `bench optimize --json` saves. Where the look-ahead's sequence won,
  the list says no single list describes the fight and shows the order it
  started from. The timeline is one fight: the first of the fights the price
  is the mean of. No price moves, and a search takes the time it took: only
  the sheet and a search's answer write the fight down.
- **A timeline in the UI.** A Damage | Timeline switch over the result's
  damage meter shows the fight: one row per ability, with its icon and name,
  and one mark per use along a time axis in seconds. Hover a mark for its
  time, its skill and what it dealt. It zooms, fits the whole fight, and
  scrolls sideways. The priority list the fight was played with sits under
  both. `/api/sheet` and the optimizer's answer carry the two (ui/API.md).
- **Frozen Orb kept for Chaincast.** The weapon skill you press on Chaincast
  comes straight back, so Frozen Orb, pressed only then, is ready for every
  Chaincast. `rotations/mage-winterwaker-ripper.txt` now does this: 4,497.5
  to 4,760.3 on the top Mage build (Winterwaker and Stalagmite Ripper).
  `rotations/mage-winterwaker-radiance.txt` is new, for Winterwaker with
  Radiance: 2,771.0 with Flame Bomb, 2,703.8 with Blazing Beam.
- **`bench rotation` tries Chaincast** (up or down) as a condition when it
  searches for an order.

### Changed
- **The model follows build 27572020 (2026-12-22).** No price moves: the
  patch changes no combat rule. In the game's data, one boss skill gained a
  sound, one unit's loot table was renamed and the credits grew. In its
  code, the version number, the data's checksum, the compass, the prompt
  shown over some objects, the Snowball Fight event and when an event's
  season starts.
- **A patch that changes no combat needs no new run of the test suite.**
  `bench update` now says whether the fight moved since the accepted build
  (`FIGHT`): it did not when every change it found needs nothing and no
  game function the bench reads changed. Functions cited since the last
  acceptance are compared in a kept copy of that build (`--replaced <dir>`).
  When it did not, `--accept` records the build it replaces, and
  `tools/release.mjs` takes a suite pass on that build for this one. Build
  27572020 is the same fight as 27509207.
- **The bench's own play keeps a weapon skill for Chaincast.** With no list
  given, the fight now tries each weapon skill kept for Chaincast: pressed
  first while Chaincast is up, and held otherwise unless it would be back in
  time for the next one. It plays each of these next to the old order and
  keeps the best. The sheet names the skill it kept and what each choice came
  to, and `--write-rotation` writes it as the list's first line. The top Mage
  build (Winterwaker and Stalagmite Ripper) goes from 4,208.2 to 4,861.3 with
  Spinning Crescent kept, above its hand-written list (4,760.3). With
  Radiance in the arsenal instead, Frozen Orb is kept, and Flame Bomb is now
  ahead of Blazing Beam: 2,244.1 to 2,718.0 with Flame Bomb, 2,245.9 to
  2,557.2 with Blazing Beam. Only builds with Chaincast play the extra
  fights, so no other class moves. A Mage price takes about a quarter longer.
  A full Mage search, with the catch rule above, picks Eye of the Storm with
  Stalagmite Ripper, Spinning Crescent kept for Chaincast: 4,850.1. The
  search took 1 h 18 min on 3 threads.
- **Priority lists are played as written around Chaincast.** The fight used
  to swap the press a list chose on Chaincast for a weapon skill that hit
  harder. Now it only does that in its own order. The two in-game Mage lists
  move by 0.1% at most.
- **`bench rotation` prices on worker threads.** Both halves of the
  search do, as `bench optimize` does: the kit search its builds - also
  the one that answers to a searched list - and the rotation search the
  lists of each neighbourhood it scores, at every stat corner of
  `--across` too. `--workers <n>` says how many (`0` is one thread);
  the answer, the count of fights and the `--json` file are the same at
  any count. Each search of a `bench weapons` or `bench layouts` sweep
  prices on worker threads too.
- **A fight is priced faster, to the same number.** The search work of
  the December speed branch is in (its phases timed, fewer prices thrown
  away, a leaner look-ahead), and a fight keeps one object for each
  count of stacks across its timelines, where each timeline made its
  own and missed the fight's cache of states. A build over 512
  timelines prices in 65% to 80% of the time it took (a Rogue's: 62 s
  to 41 s); every price compared is the same to the bit. On top of
  that: the key of a set of statuses is sorted and written once a set,
  not once for each order the fight meets it in (a level-35 Rogue's
  price took 13% less); what stood of crowd control over a timeline is
  summed without a list built at every start and end of a window, and
  its windows are written out for the last timeline alone (a level-10
  Mage's gear search with no look-ahead: 169 s to 121 s on eight
  workers, the same build); a status's pool context, a timeline's die
  and a rolled hit's crit shares ask without building a string or a
  second copy of the hit.
- **The release runs the suite over several processes.**
  `tools/release.mjs` starts `test/run.mjs --shards` over as many
  processes as the machine has cores and memory for, eight at most
  (`--shards N` to say, `1` for one process). The suite's longest
  groups, whole gear searches, price on worker threads; in a
  `--shards` run the memory the processes leave goes to the longest of
  them.

## [0.9.0] - 2026-12-19

The model is accepted on build 27509207, the live build since 2026-12-18.
This version went out before the full test suite had ended on it. The last
whole run passed 10,538 checks and failed 3, none of them a price. Those three
are fixed and pass, and no price has changed since.

**Best build of each class**, as the bench prices it: level 35, full
upgrades, weapon mastery rank 3, 200 seconds on one boss.

| Class | DPS | Main hand | Arsenal | Infusions |
|---|---|---|---|---|
| Mage | ~4,210 | Winterwaker | Stalagmite Ripper | Balance of Justice x4, Hive Venom x2, Overwhelming Tides x2 |
| Priest | ~3,570 | Flying Blades of the Tormented Bird | Censer of Wool Hollow | Balance of Justice x2, Hive Venom x2, Overwhelming Tides x2, Seals of Atonement x2 |
| Priest, no links to break | ~3,030 | Censer of Wool Hollow | Eye of the Storm | Balance of Justice x4, Hive Venom x2, Overwhelming Tides x2 |
| Rogue | ~3,120 | Twin Pillars of Justice | Blade of the Four Winds | Fermentation x6, Overwhelming Tides x2 |
| Warrior | ~2,930 | Blade of the Four Winds | Twin Pillars of Justice | Fermentation x6, Overwhelming Tides x2 |

The Priest's builds come from new searches. The other three are the best
builds of the 2026-12-08 searches at today's prices, so a new search could
find better ones. The Priest's first build needs you to step away after every
weapon skill, to break Thunderlink's link. Break about four links in five, as
the players in our logs did, and it prices about 2,470.

The UI shows about 3,280 and 3,000 for the two Priest builds. It plays the
plain priority order, where the command line also tries one that looks 8
seconds ahead and keeps the better. The other classes read the same in both.

### Changed
- **The model follows build 27509207 (2026-12-18).** No price moves.
  Hidden Power (the Censer of Wool Hollow) now damages enemies in the
  game, and the bench already priced it that way. The Storm scepter's
  passive gained a safety check, which the bench reads as the same rule.
  Without that, a Storm Mage would have priced 10% lower on this build.
- **The model follows build 27478629 (2026-12-17).** The bench still
  prices earlier builds by their own rules: each rule below that moves a
  price is read off the install's scripts or bytecode. What changed:
  - Storm Mark (Storm scepter): a hit of a status that a weapon skill laid
    now lays and spends the mark as a weapon skill's hit does. A volley of
    Snow Dance's Snowballs therefore sets off a Blast wherever a mark
    stands. The level-35 Mage with the Storm scepter and the Crescent
    prices 4.0% higher than on 27147161. Read, not measured.
  - A cooldown reset no longer drops what had recharged of a skill's next
    charge. It matters only to a skill that is still short of a charge
    after the reset.
  - Energy Accumulation (the Hasaki Katana) scales with 0.03 instead of
    0.025, and a movement skill restarts its loop at every weapon rank. On
    the saved top builds the Warrior prices 2.9% higher. The Rogue prices
    2.3% higher, with Shadowstep and Knives Tempest raised as well.
  - Resilience no longer cuts Raw damage. No unit a hero fights has any.
  - The Zealot and Devote weapon enchants roll once a swing, on its first
    hit, instead of on every hit of it. A swing that hits more than once
    raises them less often.
  - Frozen Orb's chill (Frost staff) now counts as a slow. Whatever pays
    against a slowed target gets more from it: the Manfish infusion's Wet,
    the Craft staff's and the Water Uppercut fists' first skills, and the
    Totem halos' second.
  - Spell Cast Time reduction and Knock Resistance are gone from the game.
    Nothing granted either, so no price moves.

### Added
- **Priest talents the bench had named and left out.** Each is read from its
  own script:
  - Miraculous Surge: your next swing is your combo finisher each time you
    enter Ascendancy. On the level-35 Priest's session of 2026-12-19 the
    swing after one was the finisher 85 times of 85. It is worth 208 dps
    (9.2%) added to the saved top Priest build.
  - Ascendant Verdict: a Judgment pressed under Ascendancy also casts
    Radiant Verdict, at 25% of its damage (50% at two points). Read, not
    measured: no capture holds the talent.
  - Oppressive Rays: 10% critical chance a point on Sunlight's hits alone.
- **The Storm scepter's Lightning Speed.** Five stacks turn the next swing
  into the finisher, at rank 3. Measured on the same session: 75 times of 77.
- **Thunderlink's passive.** A weapon skill's hit links you to the enemy, and
  stepping away breaks the link: a hit of twice your weapon power and, from
  rank 3, your next swing as your combo finisher. The bench priced it at
  nothing, so no search could pick it. On the saved top Priest build, taking
  it instead of the weapon's second skill prices 3,031.6 dps where the two
  skills price 2,258.6. That assumes you break every link, 0.7 s after it is
  laid, as the median player in the log does; the players logged broke 78% of
  theirs. The damage of the break is read from the data, not measured.
- **The splash of the Censer staff's finisher**, at two targets and more. It
  deals 35% of what the cast's bolts dealt to each enemy around the one they
  hit. It rolls its own critical, and sets off on them what a finisher's hit
  sets off. `--targets 2` prices it. A Storm Mark it would lay on
  another enemy is not priced.
- A hand-written priority list can ask two more things: `ready.` and
  `holding.` take a Priest prayer's id, and `swung` holds once you have
  swung since your last press. The order search tries them too.
  [`rotations/priest-guide-censer.txt`](https://github.com/Blaakan/farever-bench/blob/v0.9.0/rotations/priest-guide-censer.txt)
  writes the community's Priest guide with them. Two more lists hold the best
  orders found for the Flying Blades with the Censer staff and for the Censer
  staff with the Storm scepter.
- `bench verify` reads the weapon-skill ranks that bench-probe v21 records,
  and prices each weapon skill at its recorded rank, or at 1 where none is
  recorded, as the game does. A typed `--rank` replaces them, and a typed
  `--weapon-rank` still sets the skills it names. `--json` also lists each
  weapon's kill count.

### Fixed
- **The Storm scepter's passive is paid at the rank you hold.** The bench paid
  its Blast at the rank-1 entry whatever the rank, on a measurement of an
  older build. Over 282 Blasts of three Nepsilon pulls (2026-12-19, build
  27509207) that read 23% to 32% low; at rank 3 it reads within 3%.
- **Two hits of one instant, each logged under the other's name, are told
  apart more often.** Checked against two logs of 2026-11-29 whose every
  number carries the name the game gave it: the new rule puts 215 names right
  and 4 wrong, where the old one put 37 right and none wrong. With the Storm passive it
  brings the three Nepsilon pulls from 1.9% low to even.
- Sunlight's area hit needs the Sun Halo talent, and was priced without it at
  two targets and more.
- **The Priest with the Censer of Wool Hollow.** On a level-35 Priest's two
  Yet'Ina pulls of 2026-12-19, the staff read about half of what she
  dealt. Four things were wrong, and a replay now reads 3.6% above her log:
  - A replay armed Hidden Power by its own count of clouds. The count ran
    ahead of the game's, so the ultimate took Judgment's slot and the replay
    refused her presses. Where the capture records the ultimate's status,
    the replay follows it. The same goes for Ascendancy and for Sunlight's
    window.
  - Luon Mark never went off on a finisher. A finisher now spends the mark
    that stands and lays a new one, and another staff skill sets it off and
    leaves it standing.
  - Hysterical and Skillful Prayer were listed as not played. Each prayer
    released under Ascendancy now adds its stack, the next finisher or
    weapon skill spends them, and a full bank casts its free prayer.
  - Burning Rays was not priced. A critical Sunlight now leaves its burn,
    and a new one replaces what was left of the old.
- **Buffs reach a status's hits by when the status went up.** A hit takes
  its crit chance, crit damage, Fervor, mastery and damage bonus from the
  moment its skill started. For a status that is when it went up, and a
  refresh does not renew it. For a passive that starts by itself it is
  before any buff. For a prayer it is just before its release raises
  anything. The bench read them at the hit, so Crusader or Ascendancy
  raised hits they do not raise in game. Measured on 3,189 hits of four
  statuses, and the rule holds for every class. Four statuses the fight
  keeps only as a count still read them at the hit: Snowballs, Ice-infused
  Blades, Energy Accumulation and Bladeleaf.
- **A buff that adds a hit to your swings is asked for when the swing hits.**
  The bench asked when the swing started, so a buff that ran out in between
  still paid. A buff a cast puts up now also counts from the moment the cast
  lands it, not from the press. And where one such hit raises another buff,
  as Sunlight raises Purging Strikes, a swing that hits several times gets
  one hit of it if the buff was down before, and all of them if it was
  already up. On a Yet'Ina pull of 2026-12-19, Purging Strikes lands 24
  times, as it did in the log. The rule holds for every class.
- A replay plays the empowered block of the Shell of the Devourer where the
  capture shows one, and takes its 5 s off Depth Shield. On seven boss
  fights it was 3.0% of the damage, with no model line. A search still
  prices none, because the simulated foe never attacks.
- `bench verify` trades back the names of two hits that landed together and
  were filed under each other's skill. It does so only when the log's own
  sizes say so for both. Over six Phrixes pulls, Swarm (the poison of
  Beefury, Blessed Blade of the Farseeker) read 22.6% below its logged
  ticks, and now reads 2.6% below.
- `bench verify` names Sunlight's hit by the Purging Strikes it lays, and
  Luon Mark by the moment it is spent.
- `bench verify` keeps the Priest's procs apart when they land on one
  swing. Luminescent Cleave's hit is named by the debuff Supremacy lays
  just before it, but its step and hit rows stayed unused and took the
  next numbers: Purging Strikes' at the same instant, and Sunlight's a
  frame later. On two Veteran Phrixes fights the bench and the DPS Meter
  now name the same skill on all but 15 of the hits both name (190
  before). Over seven boss fights of 2026-12-18, Purging Strikes reads
  0.0% on its ordinary hits (it read -12.6%), Sunlight gets 36 of its hits
  back, and Luminescent Cleave keeps only its own.
- `bench verify` files the Priest's Luminescent Cleave under its own line.
  The Supremacy talent's script names that skill `Cleave`, and the bench
  took the name for the skill itself, so a Luminescent Cleave hit that
  carried Supremacy's debuff went to a "Cleave" line the model has no
  price for. Over seven boss fights of 2026-12-18, 180 hits (1.7% of the
  damage) move back to Luminescent Cleave, and the damage with no model
  line falls from 5.1% to 3.4%. Found by reading the same dummy fight's
  DPS Meter file beside bench-probe's log: the two record the same 153
  hits, and the meter names all 7 of those Luminescent Cleave.
- Each weapon is priced at its own level. Before, a weapon's Weapon Power
  and its share of its skills' scaling were priced at the character's
  level, even when the gear gave the weapon a lower level. A level-32
  Priest with level-25 weapons read 16.8% above her logged damage over
  seven boss fights, and now reads 0.4% below it. A weapon with no level
  given is still priced at the character's level.
- `bench verify` reads Snowballs' catches off their stacks when a log holds
  no hit row of yours, as bench-probe v19 writes on this build. Before, it
  counted no catch and left every Snowball with no model line. On six boss
  fights of 2026-12-17 that was about a quarter of the damage, and the
  model's Snowball now reads within 1.1% of theirs.

## [0.8.0] - 2026-12-12

> **Unverified release.** Cut with `--unverified`: no run of `test/run.mjs` vouches for this tree against the game build the model is accepted on.

The model is accepted on build 27147161 (2026-12-04). The live game has been
build 27235224 since 2026-12-08, and the bench has not accepted it yet, so
every command and every page of the UI says that this install is not the
build the model was accepted on. The bench still reads the install's own data.
A Mage build priced the same on both builds, and Mage fights captured on
27235224 read within about 1% a hit. The patch rebalanced the Rogue, and no
Rogue number has been checked on it.

### Added
- **Priority lists you write by hand.** `--rotation-file` now also
  reads a text file: a line a press, highest first, `<skill id>` or
  `<skill id> if <condition> & <condition>`, with `#` starting a
  comment. Conditions test a status on you (`buff.`) or on the target
  (`debuff.`): up or down, time left, and a new one, `stacks>=<n>` or
  `<=<n>`. They also test another skill's cooldown (`ready.`,
  `holding.`, `cd.<skill><=<s>`), the line's own charges, and Spark,
  Rage or combo points. A status the fight keeps apart from its status
  lists can now be tested too: Freezing Cold's stacks on the target,
  Hand of Frost and Snowballs. Stacks are counted live for those and the
  next-weapon-skill registers; any other status counts as one stack while
  it stands. `bench sheet --write-rotation <file>`
  writes the order the fight derived, as a list to start from. A list
  with a line it cannot read, or a condition on something that is not a
  status in the data, is not played. The first list is
  `rotations/mage-winterwaker-ripper.txt`: the derived order with Ice
  Lance moved second when Hand of Frost stands or the target holds 10
  Freezing Cold stacks. On the level-35 Mage's top build it prices
  4,560.0 dps against the derived order's 4,266.1. The driver's in-game
  priority player (farever-hlx) plays the same file.

- **`capture cooldowns` reads what a fight's cooldowns did.** Captures
  said when a skill was pressed and never when it was ready, so a
  cooldown the game handed back and a player who waited read the same.
  The probe's v17 rows record every change to a skill's charges, the
  mechanism behind it and the script that gave it. From those,
  `node bin/capture.mjs cooldowns --source <name> [--from ms] [--to ms]`
  gives, skill by skill, the cooldown each cast started on, the time
  handed back by mechanism and by the talent, rune or skill whose script
  gave it, and the server's corrections. It also gives how long the skill
  sat ready before each press: the charges fill at 1/cooldown a second
  between rows, and a once-a-second poll re-anchors them. A log older
  than v17 is said to be one.

- **The suite runs over several processes at once.** `node test/run.mjs
  --shards <n>` deals the groups to n processes of the suite, longest
  first by what each took the last time it ran on this machine, and adds
  their counts up into one summary. A whole run that passes this way
  writes the same stamp a release checks as a run in one process, and it
  refuses to: when a process failed, died, ran other groups than it was
  dealt, or read other game files than the rest, and when the tree changed
  while they ran. It says which groups took longest.
- **Each weapon skill is priced at its own mastery rank.** The game keeps
  a rank per skill (`Progress.getWeaponSkillRank` reads it by the skill's
  id), and what a skill lays or recasts (its statuses, its sub-skills)
  takes that skill's rank; the bench priced one rank for every skill.
  `--weapon-rank <item or skill>=<rank>` sets one: an item stands for its
  combo, skills and passive, so `--weapon-rank Crescent_Dance=1` prices an
  arsenal weapon never levelled, while `--rank` stays the rest's. A
  character sheet whose held skills differ prices each at its own (it
  priced them at the main hand's and warned), a questlog link's arsenal
  ranks come across the same way (they were dropped), and a saved build
  keeps them. `bench verify` says which skills it priced at their own.
- **`bench verify` tells a Heroic boss fight from the boss's own casts.**
  A boss fought in Veteran or Heroic stands at the top level either way,
  and seven bosses take 40% of a level-35 striker's damage in Heroic where
  they take 30% in Veteran. `verify` priced every such window as Veteran
  and said no capture row could tell, so a Heroic fight read every hit
  about 17% model-high. The game gives a boss some skills only in Heroic,
  or only outside it, and creates the rest only on that side
  (`ent.Unit.addUnitSkills`): a window where the boss casts one is now
  priced on that side, and the ledger names the cast that decided it.
  Seven of the twelve bosses with a released Heroic have one: Nepsilon,
  Gatsbee, Crabgantua, Munster Chuck, Sponge Blob, High Inquisitor
  Chakram and Queen Honeyzabeth. `--price-as` still decides when it is
  given. Over Emsay's 49 boss fights of 2026-12-04 to 12-06, 12 carry such
  a cast, all of them Heroic-only. Five of those are among the 33 earlier
  Mage fights; each was priced as Veteran, and its Ice Lance crits read
  5-13% model-high, where they read +0.1% priced as Heroic. The 33 fights
  read -5.1% where they read -2.5%, mean fight error 6.1% where 5.2%: the
  Veteran price had hidden Frozen Orb's missing hits on Nepsilon, Sponge
  Blob and Gatsbee.

### Changed

- **A search skips pieces another piece for the same slot beats
  outright.** `bench optimize`, `bench layouts`, the kit search of
  `bench rotation` and the UI's optimizer try every candidate in every
  slot on every pass. Most armour and jewellery rows can never win: the
  world-loot Uncommons below your level, the starter pieces, a Rare
  faction piece next to its Epic twin, a low craft ring next to a higher
  one. A piece is now left out when another piece for its slot pays at
  least as much on every stat line and more on one, with nothing lost by
  the swap. The beaten piece grants no skill, takes no infusion, and has
  no socket the other lacks; it has the same faction where it names one.
  The beater grants no skill either, and can be worn in both ring slots
  (no gear piece is held to one copy today). At level 35 that is 244 to 258 of
  each class's 412 to 436 candidates, and 258 of the Mage's 310 armour
  and jewellery rows. No weapon is left out, because each carries its
  own skills. The level-35 green necklaces and rings stay, because no
  other piece pays as much of their one rating. The exceptions are the
  Ring and Ringlet of Zeal (Fervor 56): a craft ring pays Fervor 58 and
  Vitality 12. The run says how many pieces it skipped, slot by slot, and
  the `--json` file names each one and the piece that beats it.
  `bench rank` and `bench items` still list every piece.

### Fixed

- **A summon's tick moves its status's own clock too.** A status the
  Spark Golem lays (Spark Burn) has two clocks in the capture reader: the
  golem's, which names its ticks, and the status's own, set from its
  status row. A tick the golem's clock named left the other where its
  row put it, so it stayed due for a tick already taken and took the next
  unnamed number near that time. On a 60 s dummy run of 2026-12-09 the
  burn's ticks came 6 to 53 ms before that clock, and it took Snow Dance
  3's critical 1,557, 105 ms after its hit row, as a burn tick. Now
  verify reads Snow Dance 3 at 12 of 12 hits, 1,099.7 against the model's
  1,096.5, and the burn at 59 ticks against the model's 59. On a 310 s
  hand-played session Snow Dance 3 gets its 57th hit back and the error
  per hit goes from -0.8% to -0.6%.

- **A refresh keeps a damage-over-time's tick clock.** The capture
  reader names a tick by the clock of the status that deals it, and it
  treated every refresh as one that might restart that clock. Only a
  loop the refresh itself starts does. In the data that is one status,
  Void Fangs' passive (its step fires on Refresh). The others keep their
  clock: over the captures whose damage rows name their skill, 4,273
  ticks after a refresh came on the kept clock and none on a restarted
  one. On a level-35 Mage's 30 s training-dummy run of 2026-12-09 (build
  27235224), Spark Burn is refreshed about every second. Its
  refreshes took 9 of Hive Venom's 2 s ticks, so the burn read 37 hits at
  81.2 against the model's 28 at 63.3, the only line verify judged off.
  Hive Venom read 5 of its 14. Now the burn reads 28 at 63.6 and the
  venom 14, the window has no line off, and the replay's per-hit error
  goes from -2.6% to -0.9%.
- **A cast holds you through the step it plays after its cast bar.** A
  step the game starts when the cast bar ends waits its delay from there;
  the bench read that delay from the press, so the step ended inside the
  cast it follows. Lightning Strike (a 0.1 s cast, then 0.3 s) was held
  0.3 s where the game holds it 0.4, and Dazzling Storm (0.5 s, then 0.2)
  0.5 s where it holds 0.7. On the probe log of 2026-12-07 (build
  27147161) they held 425 ms (n 6,005) and 725 ms (n 2,155) from the press
  to their end, which is the new figure with its 1.5 frames at 60. With
  those two a quarter too short, the model's own rotation pressed weapon
  skills faster than the game allows, and Mystic Empowerment, half a
  second longer for each weapon charge back, stood almost the whole fight.
  Emsay's 526.8 s training-dummy window of that day, played by the
  model's own rotation, read 3,256.6 damage a second with Mystic
  Empowerment up 95.3% of the fight. It now reads 2,740.7 with it up
  60.1%. Her own presses replayed read 2,125.5 before and 2,132.6 now,
  against the rows' 2,111.4. Frozen Ground's book skill, Rampage and the
  censer's ultimate move the same way (measured on earlier builds), and
  the audit lists every skill it moves.
- **`bench verify --replay` reports Mystic Empowerment for the life the
  fight gave it.** The fight cut the buff where its rows went off, or
  held it where they held it, but the report kept the life it had
  computed before. A recast the rows opened and the press that opened
  the same window each counted as a weapon charge back, so the buff was
  lengthened twice for one charge. A charge back while the rows still
  held the buff also lengthened it past their own end. On Emsay's 308.5 s
  training-dummy window of 2026-12-07 the replay reported the buff up
  35.4% of the fight against 24% in the rows. It now reports 24.3%, and
  the damage it prices does not move (2,087.3).
- **Snowballs are priced as the build played well, and `bench verify`
  reads each fight's own.** Spinning Crescent's Snowballs rest on two
  shares no game row holds: how many of your throws you walk into, and
  how many snowballs of a volley reach the target. Both defaults came from
  one session at a training dummy, 79% caught and 69% landing. They are
  now every throw caught and every snowball on the target (`--catches 1`,
  `--volley-lands 1`): the bench prices a build played well, and a
  player's misses are not the build's. Players do miss: on Emsay's six
  Storm boss fights of 2026-12-06 (build 27147161) she caught 194 of 623
  throws (31%), and 2,205 snowballs of 500 volleys hit the boss, 4.4 a
  volley (12-43% caught a fight). On the level-35 Mage's Winterwaker and
  Stalagmite Ripper build the Snowballs come to about 690 dps, against
  87.6 at her catches and 37% of each volley landing, and the build to
  3,860.9 against 3,258.5. The crescent is still thrown whenever it is
  ready, though a catch that lands while stacks still stand resets them
  to three. Holding it back, at three timings tried, threw fewer crescents
  and no more volleys, and scored 27 to 55 dps less. The crescent is also
  ranked on the volleys it buys, not on its own hit alone: it came seventh
  of nine in the press order and went out only when nothing above it was
  ready, every 8.7 s. Ranked first, it goes out every 5.2 s, the Snowballs
  volleys go from 59.6 to 101.9 a fight, and the Winterwaker and Stalagmite
  Ripper build reads 4,225.5 against 3,872.2 (Eye of the Storm and
  Stalagmite Ripper 3,874.2 against 3,649.3). `bench verify`
  counts a window's throws, catches and volleys and the snowballs' hits
  on the target, prices the fight at that window's own shares and says
  them; `--catches` and `--volley-lands` still name others. At the
  dummy's shares the model threw three to twenty-one times the snowballs
  those fights logged, and the six read 15.3% high (11.9-23.8% a fight);
  at their own, each fight's snowballs come within -19% to +14% of the
  rows, and the six read 3.8% high (3.0-7.3%), mean fight error 4.4%.
- **Power-driven Current's Blast comes as often, and as large, as the game
  plays it.** The Scepter's passive plays its Blast on the first hit a
  weapon skill lands on a target only where the Storm Mark on that target
  was laid by another skill in the last 15 seconds, and each such hit lays
  the mark again in its own name. The fight played it on every change of
  skill, never asking whose mark stood or whether it had run out; it now
  keeps the mark on each foe. Measured on Emsay's six Storm and Crescent
  Dance boss fights of 2026-12-06 (build 27147161): 97.5% of 4,097 first
  hits on another skill's standing mark played a Blast, 18.1% of 487 on
  their own and 0.2% of 438 on none. The Blast also pays its rank-1 entry
  (1 x Weapon Power) where the data gives 1.25 from rank 2: 1,131 Blasts
  that Lightning Strike played sat at 227-246 where 1.25 prices 296. (No
  longer so on build 27509207: see the Storm scepter's passive above.)
- **A Spark Golem's casts at adds, or at nothing, deal the boss nothing.**
  A replayed golem played every cast of its rows on the boss. The reader
  now ties each cast to where its number landed: on Emsay's two
  Crabgantua fights, 307 of 740 Spark Bolt casts and 43 of 136 Spark
  Beams landed on an add or named no number. Such a cast still spends its
  charge, counts toward Cadence Surge and starts its cooldown. On those
  two fights the golem's bolts landed 52% and 60% more hits than the rows
  name, and now 6% fewer; its beams 44% and 54% more, now 2% and 1%.
  With the Blast's mark, the six fights read 15.3% high (Crabgantua 23.8%
  and 21.2%), mean fight error 18.0%: Snowballs, priced at a training
  dummy's shares, threw three to twenty-one times the snowballs those
  fights logged; priced at each fight's own (below), they read 3.8% high,
  mean fight error 4.4%. On staff builds the same casts hid a bolt
  that hits 6-10% under its live size: over the 33 earlier boss fights
  the golem's bolts land 3% fewer hits than the rows name where they
  landed 24% more, and the Mage reads 2.5% low where it read 0.4% low
  (mean fight error 5.2% where it was 5.5%); over ten staff fights of
  2026-12-05 it reads 3.1% low where it read 1.5% high (4.2% to 5.0%).
- **The capture reader names Dazzling Storm's and the Blast's numbers
  right.** Dazzling Storm at rank 3 runs a loop that deals nothing every
  0.2 seconds beside its damage loop's second, and the client writes a hit
  row for each tick of both. The reader let the quiet rows name other
  skills' numbers (Spark Burn's ticks, the golem's, the conduit's): the
  storm read 1.7 times its hits, and Lightning Strike, Snow Dance 2 and 3
  and Power-driven Current read 13-26% under the model a hit. It now tells
  the two loops apart by their period. And a step the game plays as a hit
  lands (the Blast) took that hit's own number, which the server sends
  first: Snow Dance 3 read 126 a hit where it reads 293, and Power-driven
  Current 348 where it reads 243.
- **The talent view draws every tree.** Every class has two talent trees
  open on this build, and a build can spend points in both: a full
  level-35 Mage search puts 14 in Chaincast and 12 in Spark Golem. The
  editor and the search's result pane drew one tree and named the other
  in a line, so half of such a build could not be seen or edited. Each
  tree is now drawn under its name and the points spent in it (a
  sigil-granted talent counted apart). A tree the game shuts on the
  build is drawn only while the build holds a point in it, headed as
  shut; otherwise a note names it, and the editor refuses a point in it.

- **Frozen Orb lands what is in reach of the boss.** Build 27147161 cut
  the orb's reach from 20 metres to 7, and the fight still counted all
  seven of its hits on the target (0.7.0's known issue). The orb goes down
  on its target and drifts away from it at 2 metres a second; a hit lands
  while the orb's 7-metre circle still touches the boss's own width (its
  model's hit radius times its skin's scale, read from the game's
  collision code). So a boss up to 2.9 metres wide takes 5 of the 7 hits,
  one up to 4.9 metres 6, and a wider one all 7: High Inquisitor Chakram,
  Nepsilon, Mary'Lyn Monrowl, Yet'Iri Anri, Yet'Ina Turr'ner, Sponge
  Blob, Gatsbee and the training dummy take 5; Golcano, Yet'Ibear the
  Frostbound, Reblochonk and ul'Serous (the default `boss` target) 6; and
  Egglektra 7. The orb gives back a quarter second of its cooldown on
  each hit from rank 2, and now only on the hits that land. A target that
  is not a unit (`reference`, `none`) has no width and takes all 7.
  Measured against 33 boss fights logged on this build (736 orbs), each
  boss whose fights were also logged on the build before took about the
  rule's share of what it took at 20 metres: Reblochonk 5.8 hits a cast
  against 5.65, Yet'Ina Turr'ner 4.53 against 4.51. Over the 33 fights the
  Mage reads 0.4% low, where it read 4.2% high counting every hit, and the
  mean fight error falls from 6.0% to 5.5%. Two underwater bosses take
  about one hit more than their width gives (Nepsilon 5.9, Sponge Blob
  5.8, against 4.6), and nothing in their rows says why, so Frozen Orb's
  own line still reads 14% low over these fights and stays owed an
  in-game check in `model/worklog.json`. A flat cut fitted to the same
  fights instead did no better (also 5.5%).
- **A patch that changes a model's size now shows in `bench update`.** The
  widths Frozen Orb is priced by come from the game's model rows, a sheet
  the patch report did not watch: a patch that resized a model would have
  gone unnoticed. The report now watches it, row by row, and the suite
  check that every sheet the bench reads is watched passes again. A sheet
  the bench starts to read is also something `--accept` records on the
  same build, where it used to say there was nothing to accept and leave
  the next patch's report comparing none of that sheet's rows.
- **Release notes longer than GitHub takes.** GitHub refused 0.7.0's first
  run: its notes ran to 158,931 characters, past the 125,000 a release may
  carry. Notes that long now keep every heading and all the prose, and
  only the longest lists are shortened, each ending at a whole entry with
  the count it left out and a link to the whole entry in the changelog,
  which keeps everything. An unverified cut of a version whose entry
  already carries the warning says it once.

## [0.7.0] - 2026-12-05

> **Unverified release.** Cut with `--unverified`: no run of `test/run.mjs` vouches for this tree against the game build the model is accepted on.

A fight sent to the project is its combat log and the build it was fought
in, as programs that read the game wrote them, and the bench now checks
both before anything leaves: it sends no build of its own, refuses a sheet
that does not match its fight, and says what a fight leaves out - which the
player may upload anyway, marked incomplete.

The fight is also closer to the game. Every chance it rolls is rolled over
512 timelines of the same fight, and the number printed is their mean. A
control is now state of the foe, read by each hit as it lands. The Mage's
and the Rogue's kits are played as their scripts write them. Where the
reader cannot follow a script, the line says so instead of pricing it as
certain. A patch to the level files (merchants, Heroic gates) is now seen
and judged by `bench update`.

And the bench runs its own patch day. `bench update` opens with which build
is installed, from which Steam branch, and whether it is the live one. It
finds every citation by its function's name and holds it to the body it
recorded, so one set of citations stands on the live build and a test
branch's alike, and the bench prices the two side by side, each from its own
code and data. What an acceptance leaves open is kept in a committed ledger
until it is settled on the record; `bench sessions` plans what only the game
can settle, and `bench verify` judges each window against a stated,
provisional bar. [docs/PATCH-DAY.md](docs/PATCH-DAY.md) is the order of
work. A replayed fight reads more of its window off the window's own rows -
where a cast was cut short, which unit a press was made at, when the hero
died - and pooled over the owner's six saved windows of build 26954612 the
per-hit error went from 4.00% to 3.33% (`bench verify` prints each window's).

The bench also reads build 27062809, the test branch's "Major Update
Playable Preview" of 2026-12-01. Its talent, item and level numbers are its
data's, read as they are. Every rule its code changed is read off that
build's own code, so the live build prices as it did. Every function the
bench cites that the preview changed or added is re-read, on the record, so
the day it goes live `bench update` owes no re-read before it accepts it.
None of it is measured yet: no fight has been logged on that build. The
whole test suite passes on it, in one unbroken run, and that pass is on the
record (`model/suite-pass.json`).

The update went live on 2026-12-03 as build 27117741, not as the preview's
27062809, and was hot-fixed the same evening as build 27121859, which is
the build the bench now reads. The live data moved again from the
preview's: some weapon skills' coefficients, Frozen Ground's durations, a
few Warrior and Rogue talent values (Combat Focus's rank 2 now asks 40 Rage
spent per cut, not 30). These are read as they are. The hotfix changed no
data the bench reads; in code it guards a hit's missing instigator before
resolving it to its owner, which changes nothing for a hit that has one.
Every function the bench cites that either build changed is re-read, on
the record. The whole test suite passes on 27121859 in one unbroken run,
and that pass is on the record.

A second hotfix, build 27147161 of 2026-12-04, is the build the bench now
reads. It rewrites three scripts the fight plays (Heat Emission, the Flamie
status and Nova of Absolution), shortens Frozen Orb's reach from 20 metres
to 7, and in code guards a missing instigator or data row in three
functions.
Every function the bench cites that it changed is re-read, on the record.
No fight has been logged on it yet.

### Changed

- **Hotfix 27147161.** Nova of Absolution now resets Judgment inside a
  `wait(0, ...)`, so the reset runs on the row's next update, after the
  press that entered Ascendancy has spent its charge. Judgment's own
  release now hands its charge back where on 27121859 it gave nothing. On
  the suite's level-35 Priest (Flamie and Benediction, Ascendancy's root)
  Nova of Absolution now gives 22 Judgments where it gave 17, and 206.2 dps
  where it gave 199.6. Heat Emission now counts each wearer's Flamie with
  `getStatusCount` and plays its Burst at that wearer. The fan reader reads
  that form as the stack count it read before, so the line prices as it did.
  The Flamie status now plays Heat Emission's Trigger from its own
  `onSkillProc` at Hot, hot, hot! rank 3, on a wearer's final combo while
  it wears a Flamie that is not the passive's permanent one. Those plays
  are not priced, and the line's note says so with the test in front of
  them. Beacon of Safety's status no longer persists after death, which
  changes nothing in a fight the hero survives. The code guards
  (`GameObject.receiveHit`, `GameObject.update`, `BaseSkill.onHit`) skip a
  hit with no instigator or a skill with no data row; every hit the fight
  prices has both.
- **`bench optimize` searches its seeds over its own count of timelines,
  and settles the winner's.** A default search climbs from some 18 seeds,
  and it settled every close comparison of every one of them over 64 and then
  512 timelines: 77% of a level-35 Mage's first seed went on pricing close
  pairs over 512 timelines, 4.2 s a price where 8 take 0.07 s, for builds the
  final ranking then threw away. Each seed's ascent now compares its builds
  over the search's 8 timelines, dealt the same rolls; the seeds' builds are
  ranked over the engine's 512 as before, and the winner's polish settles
  its close comparisons over 64 and 512 (`--settle-seeds`, `settleSeeds` in
  `optimize()`, settles every seed's too). A seed climbed over 8 timelines
  may climb to another build than one settled over 512, so the answer can
  differ from the slower search's. Held to the search before these changes
  on build 27121859 (one thread there, two workers here), `--settle-seeds`
  found its build on every case tried: a default Priest in 42 minutes
  against 75, a level-10 Warrior in 15 against 31, a level-10 Mage in 3
  against 4, a level-10 Rogue in 38 against 88. The default found the same
  score on each, in 42, 5, 2 and 8 minutes: the same build for the Priest,
  the Mage and the Warrior, and for the Rogue another ring at the same
  score to the last digit, a tie the first ring met keeps. On a search cut
  to one seed and one pass (a level-10 Warrior, two slots open) it climbed
  to another build, scoring 0.4% higher. Measured on build 27121859 before
  that comparison: a default Priest found the same build at the same
  1,876.2 dps, its whole `--json` the same; a level-10 Warrior over 512
  timelines the same build at the same score in 192 seconds, against 954,
  on two workers; a default Mage searched in 2 hours 8 minutes on three
  workers, where its first seed alone had taken 53 minutes and the line
  read some 15 hours left for the rest.
- **The polish tells two builds apart over 64 timelines when their paired
  timelines already do.** Of two builds priced over different counts, the
  one over more keeps its timelines from each count it climbed through.
  Held to them pair by pair, dealt the same rolls, a candidate over 64
  timelines that already parts from it by four of the pairs' own errors, the
  same way round as their scores, is not priced again over 512. Anything
  closer climbs as before, and so do pairs that differ by one amount on
  every timeline - a roll none of the 64 happened to roll - whose spread of
  nothing parts nothing. `--settle-unpaired` (`settleUnpaired`) turns the
  rule off; with `--settle-seeds` too the search is the one before both
  rules. The verbose search line counts the pairs so parted, and
  `auditParted` in `optimize()` prices each of them over 512 as well and
  says whether 512 order it the same. Measured on build 27121859, on a level-35 Mage's
  first seed searched with every comparison settled, 107 of 140 such
  candidates were parted at 64, and the 512 ranked each of the 107 the
  same way. A default Mage then found the same build, its whole `--json`
  the same, in 1 hour 24 minutes against 2 hours 8: its polish priced 191
  builds over 512 timelines where it had priced 696, and took some 25
  minutes against an hour. A level-10 Warrior over 512 timelines found the
  same build at the same score in 143 seconds against 192. A default
  Priest prices no build over 512 in its search, so the rule leaves it as
  it was. On the same build a default Warrior searched in 1 hour 32
  minutes on seven workers (its seeds an hour, its polish 32 minutes) and a
  default Rogue in 4 hours 27 on ten (its seeds 3 hours, its polish 1 hour
  27): the search before these changes had run each of them, and the Mage,
  for 17 hours on one thread without an answer.
- **Live build 27117741, and its hotfix 27121859.** Thrill of the Hunter marks only a foe now (its
  script tests `!isAlly` first); the fight's target is a foe, so nothing
  moves. Pocket Hive's status lasts 10 seconds (15 before) and its rank-3
  extension adds 2 (3 before), never past 16 seconds of a bee's life; the
  extension stays refused, a floor, as on the preview. Mad Buzz lost its
  `onProxyDamage`, so its bees' bolts roll no Buzzing and a summon's hit
  feeds two of the owner's scripts, not three.
- **A stacking status's value is rounded where the build rounds it.** On
  27062809 `getStackFactor` passes a status's value through its
  instigator's `flattenAtbScaling` before the stack multiply and before the
  spread division: up on the hero's own statuses, down on another unit's
  (the Spark Golem's Spark Burn). Gash's ticks read 0.19% higher, and
  Energy Accumulation strikes 10, 20, 30 a stack.
- **A charge is spent whatever reset landed before its spend**, where the
  build tests its flag only off the server's branch, as 27062809 does. So
  Nova of Absolution hands back no Judgment whose own release enters
  Ascendancy there, while an entry made by Crusader still does. That is a
  reading of the code, not a measurement: the server's half is not shipped.
- **Slam, on 27062809, rolls on a weapon skill's hits as well as a base
  attack's**, never on a damage-over-time tick. Its third stack is spent on
  its Empowered Slam strike (always critical, +0.5 damage), which replaces
  the area row the build removed.
- **Ascendancy's nodes, on 27062809.** Divine Aura's +5 to both masteries
  stands exactly while the state does; it was also counted as a buff of
  its own for the whole fight. Luminescent Cleave's chain reaches one more
  target. Luminous Path hands back Radiant Verdict. Supremacy's debuff
  ignores Armor on every hit while it stands, behind a melee main hand, and
  MagicArmor on the chain's hits behind a ranged one; before, it was a flat
  10-15% Armor ignore all fight.
- **A buff put on you from a hook the fight never raises is refused, named
  by the hook**: a foe dying (`onKill`, and `onKillParticipation` on
  27062809) or you being hit. Anesthesia's +50 FervorRating, Stone of
  Resist's armour, and the move speed of Lost Relic Found and Energizing
  Weapon each stood for the whole fight. This holds on every build.
- **The new trinkets and the Snowball enchant are priced.** Snowball plays
  its Proc on every 4th weapon, class or signature use. Energized Talon
  stacks only on a movement press. Ice Cream Cone stacks on the first hits
  of a press, and its line says it is priced as never hit, a ceiling.
  `Scepter_Storm`'s passive is read off its new `onInflictHitNewTarget` hook.
- **World loot's level band, on 27062809**, is read off
  `$HItem.getWorldLoot`, since the constant that held it is gone. A row
  stands from its own level to the level below the next row of its kind. That
  the server hands it the level uncapped is inferred, and the audit says so.
- On 27062809 a stat's sources add up in a new place (`ent.AffixManager`) by
  the same rule, so no number moves. The talent points are checked in a new
  place by the same rules. A weapon bought from a vendor arrives at its shop
  line's level, 35, whatever its row's level, and the Blade of the Four Winds
  dummy session is written against the build as it is.

- **A citation is found by its function's name, and held to the body the
  fingerprint recorded.** The number written beside it is only a hint, so
  one set of citations stands on the live build and a preview alike, and a
  function that only moved is no fault (`bench update --reanchor --write`
  still rewrites the number). A citation whose lines name the build their
  read dates from, and it is another, is ELSEWHERE: said, and judged on that
  build only. A bare name several functions answer to, placed by its
  neighbours' shift, is AMBIGUOUS, and `--accept` refuses it until it is
  written in full, as it refuses MISSING, SUSPECT and a stale anonymous
  number. `--accept` also refuses a body that CHANGED, or one cited since the
  last acceptance and never recorded, while no re-read is on the record for
  the body it has now: `bench update --reread <function> --note "<what was
  read, and the verdict>"` records one, and `--with-unread-citations` takes
  the never-recorded ones in, on the record. A body compiled otherwise from
  the same program is RECOMPILED, not CHANGED, and a CHANGED one says what
  moved where the accepted body is on hand (`--against <an older install>`,
  or the listings `--accept` now keeps in `.cache/`).
- **The fingerprint sees every sheet's shape, and routes what moved by what
  it is.** It records the schema of every sheet: a new or removed sheet, a
  new or retyped column, a new top-level key is a work item. A row is hashed
  by what it holds, so a key order or an empty list is no change. A unit is
  routed by what it is - the player base to a SHEET check, a player's summon
  and the targets the model prices to the game, other foes to a note - and
  layout-only script changes and duplicate talents no longer reach the
  in-game list. The level files are read as the client reads them, HBSON or
  JSON text. Both READMEs are citation roots, scanned and re-anchored like
  the living docs.
- **A character's talent points are the client's, at every level.** The rule
  is read from the client's own checks with every constant from the data:
  `level - UnlockLevel_Talents + 1` points, one pool for every tree, a tree
  opened by a point in its root, the tier thresholds counted inside the
  node's own tree, and a node behind a shut release gate refused. The same
  code gives 16 points at level 25 on a build of one tree a class and 19 at
  level 28 on build 26790459's two, and a level-28 sheet imports with its
  talents. The search, the rotation and the layouts only recommend what the
  client accepts. A tree the search does not enter for its root's release
  gate is named with why, and so is a Demon sigil whose node sits in a tree
  the client shuts, which is withheld (`--include-all` or a pin of the socket
  offers it); `bench optimize --json` and the UI's saved build carry both
  (`talentTreesNotEntered`, `withheldSigils`).
- **What the search is offered.** Rows whose id reads like a dev or test
  row, and rows with no name (or a placeholder such as `TODO`) that nothing
  names, are withheld by default beside the rows nothing hands out, each
  with its reason; `--include-all` or a pin re-admits them. `bench items`,
  `bench rank` and `bench weapons` print a SOURCE column: a merchant and its
  price, loot, world loot, a faction's drop, a recipe. A piece bought from a
  merchant's line is made at the line's own level where it names one, as
  the client's purchase code reads on builds 26297974 and 26954612 (on
  25959898 it took the row's).
- **`bench audit` says what does not stand on this build.** A verified row,
  or any row that carries a measurement, that was measured on another build,
  read on code that differs here from the accepted body, or read on code
  nothing could re-check here is marked `*`, its WHY opens with which, and a
  summary line counts them. `bench update` lists each as a measurement the
  build owes.
- **`--json <file>` is written by every command that takes it**, and a
  command that writes no JSON refuses the flag with a sentence; a bare
  `--json` prints it where a printed report makes sense. A flag only another
  command reads is refused (`--branch` outside `bench shops`, a flag of
  `verify`'s elsewhere). `bench verify` with no `--target` reads the unit its
  rows are on, and refuses several, naming `--price-as reference`.
- **Where the client keeps no body, the audit says so.** From build 26790459
  on, the client keeps `generateWorldLootItem` only as a server-only stub, so
  the world-loot level cap is unread there: the audit entry says why, and the
  bench prices a world-loot jewel at its row and world-loot armour at your
  level.
- **The release gate never releases a preview.** An acceptance made with
  `--preview` is recorded as one, and `tools/release.mjs` refuses it,
  `--unverified` or not; `--check` says when an acceptance records no Steam
  build, and finds the install without writing a cache.
- **Housekeeping.** A `bench layouts` sweep keeps its pair files in a folder
  named by the run they were computed under (the game files and every
  setting), resumes only those of the same run and model code, says why it
  computes the others again, and ranks a pair whose file could not be
  written, exiting 1. The help defines each flag once. The download and a
  fight's bundle share one zip writer, byte for byte as before.
  `bin/capture.mjs sources` names its column TARGETS, and
  `tools/timing-audit.mjs` and `tools/hook-coverage.mjs` read only the
  installed build's sessions of the probe's log unless `--all` is given.
  Every link in the documents leads to a file git tracks, and the suite
  holds it.
- **The share of swings that land from behind is read off the swings
  themselves.** The daggers' upgrade perks pay a swing from behind (+20%
  on Emsey's pair), and where the hero stands is in no data. The fight
  billed 41% of swings, a 2026-08 figure with no swing roll to split them
  by. Now bench verify reads a window's own share. Each ordinary swing is
  divided by what stood on it, as the model reads those statuses: the
  target's armour breaks and Death Mark's taken-rider, and the hero's
  penetration. The result falls in one of the swing roll's two bands
  (WeaponAttack_RandomRange ±10%): the front one, or the one 20% above it.
  The share and the front price are fitted to the rows, the price held
  near the model's own, since a window of one band is otherwise all front
  or all behind at a sixth less. The ledger prints the share and its
  sample. Elsewhere the fight takes the owner's share for the kind of
  target, from every window of build 26954612 whose build holds a perk:
  85% on a training dummy (25 swings, one window) and 61% on anything
  else (7 432 swings over six windows: Crabgantua 63% and 65%, its Crab
  Summons 68% and 84%, the Crabs of the Lost City 0.5% and 0%).
  `--behind-fraction` still names one outright. Emsey's base attacks on
  Crabgantua go from -4.7..-8.1% to -1.1..-4.6% per hit (63% of 3 735
  swings). On the dummy they go from -4.7% to +2.9% over the four links
  together (84% of 25).
- **A window of many instances of its target is priced as one fight of
  the mean time in play on one.** The model fights one target from a cold
  start, and what builds up on it builds for as long as that fight runs:
  Venom Infusion's stacks, which a Lethal Poison blast adds to, and Gash's.
  A window of many instances fought one after another is many shorter
  fights: Emsey's Crabgantua window of 2026-11-28 holds 73, a mean of
  125.2 s in play on each. A followed window of two or more instances is
  now priced at that mean (the median since, in the next entry), and the
  ledger says so with the count; a
  replay keeps its own length and `--fight` still names one. On Emsey's
  window, against the 200 s fight, Lethal Poison's blast goes from +15.1%
  to +11.1% per hit, its tick from +17.0% to +13.2%, Gash's tick from
  +12.6% to +11.4% and Demonic Bite from -2.6% to -0.8%; the Finisher goes
  the other way, from -18.9% to -22.6%. Emsei's Crabgantua window (4
  instances, 175.4 s) goes from 407.5 to 411.6 a second. Emsai's and
  Emsay's replays do not change by a digit.
- **That one fight is the median time in play on an instance, the
  statistic that leaves the least error.** The instances of a window are
  not one length. Emsey's 73 Crabgantuas run a mean of 125.2 s and a
  median of 81.6 s, a few long fights pulling the mean up. Three
  statistics were priced over the owner's twelve many-instance windows of
  build 26954612: the mean, the median, and the play-weighted mean (the
  span of the instance a moment of play falls on). The windows are
  Emsey's Crabgantua, its Crab Summons and the Crabs of the Lost City on
  snapshots #6 and #7, and Emsei's Crabgantua, Crabs of the Lost City,
  Feeder Bees, Prince Beelliams, Prince Beeter and Princess Beeatrice. The
  error is taken on the 131 lines whose price moves with the span and
  whose per-hit the ledger judges (a pool's is judged by its share), with
  the Finisher held as the next entry says. Weighed by hits, it is 5.9% a
  hit at the median, 7.1% at the mean and 8.4% at the play-weighted mean
  (root mean square 8.2%, 9.8% and 12.0%). The median is the least on each
  character: Emsey 5.8%, 7.1% and 8.4%; Emsei 7.1%, 7.3% and 7.3%. It is
  the default now, and the ledger names the statistic and why.
  `--instance-span mean|median|weighted` names another, and `--fight`
  still names a length outright. On Emsey's Crabgantua window (#6) Lethal
  Poison's tick goes from +11.9% to +3.6% per hit, its blast from +10.4%
  to +1.3% and Gash's tick from +15.4% to +10.7%. The swings go the other
  way by a point or two: Infernal Plunge from -2.6% to -5.3%, Demonic Bite
  from -3.9% to -5.3%, the base attacks from -0.6..-4.3% to -2.1..-5.5%,
  and the Finisher from -1.0% to -2.1%. Emsei's Crabgantua window (161.9 s
  against 175.4 s) moves toward the game by half a point or less a line,
  and Heartsteel (29 hits) from -5.1% to -2.3%. Emsai's and Emsay's
  replays do not change by a digit.
- **The free fight holds the Finisher for the points the window's own
  Finishers spent.** It used to press the Finisher whenever it was ready.
  On Emsey's Crabgantua window of 2026-11-28 (#6) that found 2.7 Combo
  Points a press, where Acidic Splatter's roll says the window's found
  4.75, and the hit was -24.0%: all of it the points. Held until the pool
  holds 4, the same fight spends 4.6 a press and the hit is -2.1%. Holding
  is not the model's best play: it costs that fight 3.8% a second (776.4
  against 746.7), so the rotation search never keeps it, though
  `combopoint>=5` is in its vocabulary. But it is what the window did.
  Wherever the window's spend is read, bench verify now plays the free
  fight held for each count of points up to the pool's bar. It keeps the
  hold whose spend comes nearest the window's, or none where pressing
  whenever ready comes nearer, and the ledger says which and what the
  others spent. Over Emsey's six windows of build 26954612 the Finisher
  goes from -9.8..-24.0% to -2.1..+16.2% a hit (weighed by hits, 21.6% off
  to 4.1%). The per-hit error of every line, weighed by hits, goes from
  6.6% to 6.1%, and the shares from 257.8 to 251.5 points summed. On the
  short windows (the Crab Summons and the Crabs of the Lost City, 6 to
  19 s) the held Finisher lands 8% to 16% above the window's hit, which
  the points do not explain. A replay presses where the window pressed,
  and a given rotation holds as it is written.
- **`bench verify --search-rotation [restarts]` plays the window's presses
  in the order the rotation search finds.** The free fight presses what
  the window pressed whenever it is ready, in the model's own order, and
  that order cannot hold one press for another. Void Fangs' throws went
  out back to back while Infernal Plunge cooled, so Chaotic Flames never
  lit: MISSING, 12.7% of Emsey's Crabgantua window. The search `bench
  rotation` runs, started from the free fight's order over the same
  presses, finds orders that light it, and the flag plays the better of
  the two. It is not the default, because the model's damage does not
  tell the window's order among the ones it finds. On that window (81.6 s)
  one climb found an order 4.1% above the free fight (809.3 against
  777.2 a second over 8 timelines, 5 671 fights in 66 s). Coverage goes
  from 95.9% to 98.2%, but Flames lands 77% fewer hits than the window's.
  Four climbs on 125.2 s found another order, Void Fangs' throws first, at
  847.5 against the free fight's 812.8. Played on the window, it lands
  Flames 2% short of the window's rate and 10.8% high a hit (55.7 against
  50.7). The two orders come within 0.5% of each other in the model and
  light Flames at rates about four times apart.
- **A window of many instances is replayed instance by instance.** Each
  stretch of play on an instance is a fight of its own, from a fresh
  target, with the presses the window filed to that instance replayed
  where they were pressed. A press that names an instance of the unit
  goes to it. An unnamed press, or one cast at another unit, goes to the
  instance being fought. A press filed after an instance's last row, such
  as Void Fangs on the way to the next crab, opens the next stretch that
  starts within 30 s. The ledger compares the window's rows with all the
  stretches' lines together, over their summed time. Three fights were
  priced over the owner's twelve boss windows of build 26954612, Emsey's
  six and Emsei's six: this replay, the held free fight of the median
  time in play, and that fight in the searched order. On the lines all
  three price per hit (54 474 hits), the per-hit error weighed by hits is
  6.05% replayed, 6.13% free and 6.35% searched. It is the least on each
  character (Emsey 5.98%, 6.05% and 6.16%; Emsei 6.96%, 7.24% and 8.89%)
  and on 9 of the 12 windows. It also prices as much of the windows'
  damage as the free fight or more on all twelve: Emsei's Feeder Bees go
  from 29.4% to 97.5%, the Crabs of the Lost City from 65.7..74.4% to
  93.0..96.5%, and Emsey's Crabgantua lights Chaotic Flames (95.9% to
  98.2%). Replaying the whole window as one sequence (`--replay`) comes
  to 11.5%. The three windows the replay loses are Emsey's two
  Crabgantuas (5.3% and 5.5% against 3.8% and 4.3%: the swings and
  Demonic Bite land lower) and Emsei's Crabgantua (6.0% against 4.5%).
  On every line each fight prices, not the same lines, the free fight
  reads lower (6.11% against 6.96%), because it leaves out what it does
  not price. Leaving out the presses cast at another unit whose hits all
  landed there helps Emsey (5.66%) but hurts Emsei (7.56%), so they are
  kept. The hero's state between two instances (cooldowns, the pool) is
  not carried; each fight opens cold. The Finisher's hold (above) is the
  free fight's: replayed, it is pressed where it was, and on Emsey's
  Crabgantua it is -2.1% a hit either way. This is now the default for a
  followed window of two or more instances that pressed something.
  `--boss-fight free` prices one fight of the median time in play as
  before, `--boss-fight search` prices that fight in the searched order,
  and `--fight` or `--search-rotation` still ask for theirs. A replay of
  the whole window is unchanged. Emsey's Crabgantua window takes about
  75 s for 75 stretches, against 15 s. Emsai's and Emsay's replays do not
  change by a digit.
- **A replayed instance swings its chain where the window swung it, and
  prices its target-health clauses at the health the damage dealt it
  says.** Three gaps of the replay were each measured on their own and
  together, over the same twelve windows and lines as above (54 474 hits):
  - **The chain's cadence: kept.** Pressing nothing, the fight swung the
    chain whenever it could, about twice as often as the window's links (a
    base attack's rate +212% on Emsey's Crabgantua). The rows say when
    each link ended (`skill_end`). A link now starts only where a recorded
    link ends within a second after it; between them the hero stood,
    walked or dodged. Alone it takes the error from 6.05% to 5.11%. Demonic
    Bite on Emsey's Crabgantua goes from -18.7% to -3.4% a hit, the base
    attacks' rate from +212% to +39%, and Emsei's Crabgantua from 5.95% to
    3.70% (the free fight's 4.48%).
  - **The target's health: kept.** Demonic Bite's +25% and Bullying the
    Weak's bonus, at or under 35% of the target's health, were priced at
    full health and never fired. No v14 row carries a target's health,
    and none says it died. So the health is read off the damage every
    source dealt the instance through the stretch, taking it to die at the
    stretch's last row. Crabgantua's stretches end anywhere from 3 000 to
    159 000 dealt, so its own health row cannot stand in for this. Each
    stretch is played once a band the build's thresholds cut the bar into,
    and its lines are weighed by the share of the hero's rows in each band;
    on Emsey's Crab Summons that share is 33% under the bar. Alone it takes
    the error from 6.05% to 5.90%. Of the four classes' rows, the target
    clauses are the Rogue's two, Raging Smash's 20% (Warrior) and some
    weapon rows (Spark Shot, Thrill of the Hunter, Hiveborn Blossom,
    Nectar-infused Blade, Ice-infused Blades, Glacial Sash, Blind
    Breakthrough, Scatterbloom). Emsei's Hive Bite reads her own health
    and is left as it was.
  - **Carrying the hero's state from one stretch to the next: left out.**
    The only way this fight can carry cooldowns, Combo Points and the
    hero's statuses is one fight through the walks, and that carries the
    target's statuses into the next instance too. It took the error to
    8.72% (Emsey 8.83%), and 7.63% with the other two.

  Together, the cadence and the health come to 4.85%, against 6.13% for
  the free fight and 6.35% searched. That is the least on each character
  (Emsey 4.80%, Emsei 5.59%) and on 10 of the 12 windows. On every line
  each fight prices, not just the shared ones, it is 5.58% against 6.11%.
  The free fight still wins Emsey's two Crabgantuas, 3.8% and 4.3% against
  4.8% and 5.0%. There Gash's tick reads a fifth low (-20.6% over 2 478
  hits), and its bonus counts the hero's other statuses on the target.
  Each stretch with a health clause is played twice: Emsey's Crabgantua
  window takes about 110 s. Emsai's and Emsay's replays do not change by a
  digit.
- **Gash is rolled on a weapon skill's hits as well as a swing's, and
  Chaotic Flames counts the seven hits its step lands.** These were the two
  largest lines left on Emsey's Crabgantua. Both were read off the window's
  rows, tick by tick, against the replay.
  - **Gash, -20.6% a hit over 2 478 ticks.** Its bonus counts the hero's
    other statuses on the target. At each Gash tick the rows hold 8.3 of
    them and the replay held 7.9, so the count was not the gap; Death Marks
    the probe logged on an unknown instance were placed where their
    `status_off` puts them. The stacks were the gap: 3.98 a tick in the
    rows, 3.53 in the replay. Sharpen Fangs rolls Gash on every damage
    instance of a base attack or a weapon skill (`dmg.isBaseAttack ||
    dmg.isWeaponSkill`). The reader took it for the swing and finisher
    clock and said its roll named more (`wider`); the fight never rolled
    it on Infernal Plunge, Void Fangs or Gaping Wound. Now a status whose
    roll names a weapon skill's hits rides them too. The replay holds 3.92
    stacks and Gash reads -9.8%. On the Crab Summons, where it already read
    high, it goes from +16.6% to +35.0%.
  - **Chaotic Flames, +12.0% a hit and 13% fewer hits.** At its ticks the
    rows split Flames by what stood: with Death Mark up it is 16.4% higher,
    and the model's own split is the same, 16.5%. So no rider the window
    lacked was the cause. Flames is an area loop on its wearer, a hit as it
    goes down and one every second after: seven hits over its six seconds,
    the rows' hits on Crabgantua landing at 0, 1 ... 6 s on 169 whole
    casts. The fight ticks a status once a second over its duration, six
    ticks, and paid the step's seven hits over them. A line now counts the
    events its step lands when they outnumber the ticks; the damage is
    unchanged. On Emsey's Crabgantua (#6) Flames goes from +12.0% to
    -3.8% a hit and from -13% to +1% in rate.

  On the lines the free fight and the replay both price (54 566 hits),
  this takes the replay from 4.85% to 4.06%: Gash alone does all of it,
  since the free fight prices no Flames. On the replay's own lines (60 084
  hits, Flames among them) it goes from 5.58% to 4.93% with Gash, 4.99%
  with Flames and 4.34% with both. The free fight goes the other way, from
  6.14% to 6.53%: its Gash was already high, from swings the window never
  made. Against the free fight and the searched order, the replay is now
  4.21% against 6.60% and 6.41%, the least on all twelve windows. That
  includes Emsey's two Crabgantuas, 3.6% and 3.7% against the free fight's
  4.1% and 4.8%. Emsay's replay does not change by a digit. Emsai's dps
  does not either, but one line of hers is the same kind of area loop:
  `GM_Winter_Passive_Buff` goes from +20.5% to +0.5% a hit and from -15.1%
  to +1.8% in rate.
- **A replayed instance swings where its own instance was struck, rows the
  probe wrote on an unknown instance are placed, and a replay's rate is
  taken on the window's clock.** Four items were measured over the twelve
  windows, each alone and together, on the lines the free fight and the
  replay both price (54 760 hits). The replay was at 4.32% (Emsey 4.22%,
  Emsei 5.63%):
  - **The swings of the instance: kept, 3.61%.** The replay swung its chain
    where the hero's own link ends (`skill_end`) said she swung. Those are
    every swing of hers, the adds' fought at the same moment among them.
    On a Crab Summon a stretch was swung for every swing at Crabgantua and
    the other summons, and Gash read +35% a hit there. The client's hit
    row of a link names the instance struck, and a stretch now swings
    where its own instance was. Gash on the Crab Summons (#6) goes from
    +35.0% to -2.7% and that window from 6.3% to 2.8% (#7 from 4.8% to
    5.1%), the Crabs of the Lost
    City from 13.1% and 11.3% to 4.5% and 6.7%, and Emsey's two
    Crabgantuas from 3.6% and 3.7% to 3.1% and 3.6%. Emsey goes from 4.22%
    to 3.39%. Emsei goes the other way, from 5.63% to 6.46%. Her stretches
    on the Feeder Bees are a few seconds each and open cold, and with only
    their own swings Luminescent Cleave goes unpriced there (coverage
    97.5% to 88.0%). Princess Beeatrice goes from 11.4% to 14.6%. A link the
    client logs as striking the hero (Hive's finisher) was also tried
    against its own ends; it changed nothing.
  - **One model link a recorded link: left out, 4.61%.** It brought the
    base attacks to the window's rate (+39% to +1%). But Demonic Bite fell
    29% short in rate, the chain reset where the game's did not, and Gash
    went from -9.8% to -17%. Both swing changes together came to 4.73%.
  - **The hero's statuses ended where the log ended them early: left out,
    4.33%.** A replay could take a status of the hero's off at the log's
    `status_off` when the log ended it short of its row's duration (Prayer:
    Virtue's shield broken under hits, 39 of its 72 ends in Emsei's log,
    and Potent Fortitude with it). The fight holds neither of those as a
    status, so ending them moved nothing. Ending every logged status
    regardless of its duration came to 8.8% on Prince Beelliams instead of
    7.5%.
  - **Rows on an unknown instance: kept, no change on these windows.** The
    probe writes `<unit>#-1` where it did not know the instance. That is
    183 status_on rows on 2026-11-28, 122 of them Death Mark laid on
    Crabgantua before the fight named it, plus 53 hit and 6 step rows.
    The capture reader now places such a row where a later row names the
    instance: a status where it comes off (`status_off` of the same status
    on the unit), and a hit, step or damage row on the instance the same
    source's next row on that unit names, within 2 s. A life spent wholly
    on the unknown instance stays there. 132 of the 183 statuses and 52 of
    the 53 hits are placed, and no per-hit figure of the twelve windows
    moves.

  The replay's RATE is now taken on the window's clock. Its fights run
  side by side where adds were fought at once: the Crab Summons' 59
  stretches add up to 2 515 s of a window in play for 961. Rate per
  window, before and after:

  | Window | Before | After |
  |---|---|---|
  | Emsey's Crabgantua (#6, #7) | +10.0%, +17.0% | +2.9%, +1.2% |
  | Emsei's Crabgantua | +14.4% | +6.8% |
  | Crab Summons | +0.8%, -7.1% | +80%, +73% |
  | Crabs of the Lost City | +78%, -6% | +152%, +50% |

  The adds' rates are what the summed clock hid: the instances' fights
  deal more there than the window did. Pooled by damage, Emsey goes from
  +11.5% to +17.8% and Emsei from +39.7% to +12.0%. Against the free
  fight and the searched order the replay is 3.60%, 6.61% and 7.02%. It is
  the least on each character and on 10 of the 12 windows, losing Emsei's
  Feeder Bees and Princess Beeatrice. Emsai's and Emsay's replays do not
  change by a digit.
- **A replay reads the hero's own status rows.** A replay played the
  presses and the swings the log recorded and rolled the hero's procs
  itself. On Emsay's 2026-11-28 window Ice Lance was refused as not ready
  22 times, and at 45 of the 58 refusals its timelines made, the rows had
  Hand of Frost up: the status Freezing Cold lays with the reset that
  hands Ice Lance back. Snow Dance 2 and 3 were refused at every one of
  theirs with their own recast status up. The replay now reads the hero's
  status rows (sim.mjs `statusFeeds`), each as its data says:
  - the status a cooldown roll lays with its reset (Hand of Frost) going up
    is that roll: the cooldown is handed back there, and the fight no
    longer rolls it - no row, no reset;
  - a recast's status (Snow Dance 2's and 3's) going up opens the recast;
  - Chaincast's arm is put up and taken down where the rows say;
  - a status the rows end early - before its own life from where they last
    put it up - ends the fight's copy there. One that ran out, or that the
    rows put straight back up, ends nothing.

  | | per-hit | rate | refused |
  | --- | --- | --- | --- |
  | Emsai (#18) | 8.41% to 8.40% | -18.0% to -18.2% | 10 to 10 |
  | Emsay (#21) | 2.21% to 2.23% | -16.8% to -9.5% | 48 to 27 |
  | the 12 boss windows | 3.51% to 3.51% | | |

  Emsay's Ice Lance is refused 7 times, Snow Dance 3 once, Snow Dance 2
  never. The per-hit error does not move: lines that now land more often
  are priced where the fight used to miss them (Ice Lance +2.1% to +3.7% a
  hit). Ending every status at its last row, not only the early ends, cut
  Ascendancy, Blessing of Fervor and the Swarm on Emsei's windows where the
  rows had them run out, and took her error from 6.33% to 7.08%. Emsai's
  ten refusals (Raging Smash 5, Glacial Sash 3, Freezing Blast 1,
  Electrified Ground 1) do not move: none waits on a status this reads.
- **What the hero pressed or swung at another unit is played for her side
  alone, and Toxic Miasmas' Area lays its poison where the rows say it
  struck.** In a window of many instances, a press named at another kind
  of unit (an add's `T:<unit>#<n>`) was played in full on the instance being
  fought. On Emsey's Crabgantua (#6), 59 of the 1 140 presses she named at
  an add had a hit row of their own on the boss within 1.5 s (Knives
  Tempest 39 of 115, the Finisher 10 of 81). Such a press is now played for
  her side alone: her cooldown, resources, prayers, Combo Points and
  statuses. Its damage and the statuses it lays stay off the target, unless
  one of its own hit rows struck the target within 1.5 s. A link she swung
  at another unit inside a stretch is played the same way, unless it fell
  within 50 ms of a link that struck the target. Read event by event on
  Crabgantua #6, playing those presses for her alone had cut Venom
  Infusion on the boss from 7.43 to 4.90 stacks a poison hit (rows: 7.54).
  The cause was not the hand-back of the boss's side, which undoes only the
  press itself. It was 151 of the boss's 929 Blasts of Lethal Poison, which
  came from no press: they fell within 60 ms of Toxic Miasmas' hit rows.
  The Area plays from onKill, when an enemy wearing Lethal Poison dies, and
  it lays Lethal Poison on the enemies around it. The fight has no kill. So
  a replayed window reads the Area's `step` rows and, where one of its hit
  rows struck the instance the fight is on within 100 ms, lays that
  application there. A Blast is laid where the poison stands. The presses
  at the adds had been standing in for those Blasts. Without them the
  poison dropped where the rows hold it (13 fresh applications on
  Crabgantua#454 against the rows' 6), and Venom Infusion ran out under it.

  | the 12 boss windows | per-hit | line rate (by damage) |
  | --- | --- | --- |
  | before | 3.32% (Emsey 3.06%, Emsei 6.81%) | 32.36% (Emsey 31.96%, Emsei 40.19%) |
  | presses at other units for her alone | 3.87% | 15.70% |
  | ...and the swings at them | 3.71% | 15.56% |
  | ...and the Area laid from the rows (kept) | 3.05% (Emsey 2.88%, Emsei 5.35%) | 13.71% (Emsey 12.30%, Emsei 40.71%) |
  | the Area alone, every press played in full | 3.54% | 32.78% |

  Window by window (per-hit / line rate / rate): Emsey's Crab Summons #6
  2.89% / 85.5% / +86% to 1.69% / 24.7% / +17%, and #7 4.34% / 85.2% / +80%
  to 3.31% / 13.0% / +6%. Her Crabgantua #7 goes from 3.29% to 2.84%, and
  Emsei's Champions from 10.29%, 8.98% and 13.11% to 5.93%, 5.14% and
  10.03%. Her refusals there fall from 36, 19 and 26 to 7, 6 and 4. Three
  windows lose per hit: Emsey's Crabgantua #6 (2.72% to 2.98%), her Crabs
  of the Lost City #6 (2.89% to 3.55%) and Emsei's Crabs of the Lost City
  (8.10% to 9.30%). The rate overshoots on Emsei's Champions (+17% to +34%
  on the first). Emsai's and Emsay's dummy replays do not move (7.09% and
  2.09% per hit). Toxic Miasmas' own damage keeps no line: the ledger still
  says it MISSING.
- **A window of many instances says the self-buff uptimes of the fight its
  lines come from.** Its lines are the replay's, and PRESSED SELF-BUFFS
  printed the free fight's uptimes beside them. On Princess Beeatrice it
  read Ascendant Crusader at 69.3% of the model's fight; the replayed fight
  that priced the lines holds it 18.5%, against 62.6% of the window's
  hits. No number moves.
- **Mystic Empowerment's first mastery counts a weapon sub-skill getting
  its charge, and an early end is read against the copy's life as
  extended.** The mastery extends the status 0.5 s each time a weapon skill
  gets a charge back. A weapon sub-skill is a weapon skill (types 7 and
  8), and a recast's window opening is its charge. Inside her two
  31 s and 34 s spans Emsay pressed 35 and 39 weapon skills and
  sub-skills: 32.5 s and 34.5 s counting the sub-skills, 26 s and 27.5 s
  without them. A status the rows end before the copy's own life (its
  row's, and what the charges since the rows put it up added) is ended
  there, extended or not.

  | | per-hit | line rate (by damage) | rate | refused |
  | --- | --- | --- | --- | --- |
  | Emsay's replay (#21) | 2.08% to 2.09% | 6.98% to 6.92% | -3.0% to -3.6% | 17 to 18 |
  | Emsai's replay (#18) | 8.42% to 8.42% | 13.74% to 13.74% | -5.5% to -5.5% | 11 to 11 |
  | the 12 boss windows | 3.49% to 3.49% | Emsey 32.21%, Emsei 40.07%, unchanged | | |
  | Emsay's own fight (free) | 2.38% to 2.41% | 17.96% to 19.29% | +10.5% to +12.9% | |

  In her own fight Mystic Empowerment now stands 34.1% of it, against
  29.1% of the window's hits: that fight presses weapon skills 10.5% more
  often than she did, so it is extended more. It is not a judge of this.
  Line by line, the replay's per-hit loses on Blizzard (-5.6% to -5.9% a
  hit) and gains on Ice Lance (-0.4% to +0.1%) and Snow Dance (-0.2% to
  0.0%). On rate, Conduits go from +14.0% to +10.8%, Ice Lance from -2.8%
  to -4.2% and Snow Dance from -7.0% to -8.7%. Read against the row's life
  alone, the early end left the copy standing past the rows' end: 2.12%
  and 6.27%. Without the charge of a recast the rows opened: 2.08% and
  7.45%.
- **A replay counts Blizzard's Ice Stakes from the rows.** Blizzard's script
  lays an Ice Stake on the hero for every critical hit a weapon skill
  lands, up to its bank's cap, and its finisher fires every stake it holds.
  The fight laid the expected share of a crit on every weapon-skill hit,
  so each finisher fired the mean. Emsay's 15 finishers fired 4 to 15
  (about 9.8 a finisher), and the rows count the bank stack by stack
  (Staff_Magefrost_Combo_Stack). A replay now holds the bank at the rows'
  count and lays none of its own there; the fight's own prediction keeps
  the expected crits.

  | | per-hit | line rate (by damage) | rate |
  | --- | --- | --- | --- |
  | Emsay (#21) | 2.10% to 2.08% | 7.22% to 6.98% | -2.8% to -3.0% |
  | Emsai (#18) | 8.42% to 8.42% | 13.74% to 13.74% | -5.5% to -5.5% |

  Blizzard's line goes from 165 hits to 159 against the window's 147
  (+12.0% to +8.1% on rate), and from -5.9% to -5.6% a hit.
- **A replay holds the hero's statuses as long as the rows hold them.**
  Emsay's refused presses were cooldowns the model held longer than the
  game. Her cooldowns are her rows' at her rank (Snow Dance 16 s, Spinning
  Crescent 15 s, Ice Lance 8 s, Frozen Orb 20 s), and what shortens them
  is Mystic Empowerment's Cooldown Reduction: 0.71 of the cooldown while it
  stands. Its row says 15 s, and its first mastery extends it each time a
  weapon skill gets a charge back. The rows hold it 31 s and 34 s, so the
  fight let it run out and the next presses waited on full cooldowns.
  Where the rows hold a status of the hero's longer than the fight's own
  copy, the copy now stands as long as the rows hold it, the mirror of the
  early end it already read.

  | | per-hit | line rate (by damage) | rate | refused |
  | --- | --- | --- | --- | --- |
  | Emsay (#21) | 2.11% to 2.10% | 8.24% to 7.22% | -7.1% to -2.8% | 25 to 17 |
  | Emsai (#18) | 8.47% to 8.42% | 13.74% to 13.74% | -5.6% to -5.5% | 11 to 11 |
  | Emsey, 6 boss windows | 3.29% to 3.28% | 32.21% to 32.21% | | |
  | Emsei, 6 boss windows | 6.34% to 6.25% | 39.99% to 40.07% | | |

  Emsai and Emsei move because their own statuses are held to the rows
  too. Emsei's Crabgantua goes from 4.07% to 3.68% and her Champion2 from
  8.09% to 7.89%; her Feeder Bees go from 6.12% to 6.63% and her Champion
  from 8.55% to 9.08%. Emsay's 17 left: Snow Dance 5, Spinning Crescent 5,
  Ice Lance 3, Frozen Orb 3, Snow Dance 3 1; Spark Beam's two are gone.
  The model's own Mystic Empowerment (21.2% of its fight against 29.1% of
  the window's hits) is still short where no rows hold it.
- **The headline says which clock each number is on.** It printed the
  model's dps on its own fight beside the clock the rate was read on:
  Emsai's replay read "model: 796.1 dps over a 126.8s fight" for a 147.1 s
  fight, the 126.8 s being the window's time in play, and Emsei's
  Crabgantua "277.7 dps over a 742.7s fight" for a 792.5 s one. It now
  reads "model: 791.7 dps over its 147.1s fight; read over the window's
  126.8s in play, 918.2 a second", and a fight read on its own clock says
  only the first half. `--json` carries the model's own fight as
  `fightSeconds` beside `modelSeconds`, the clock the rate is read on.
- **A replay reads a status row as early as it plays a press, and a recast
  window the rows opened lets the root's late press through.** Two of
  Emsay's remaining refusals were the replay's own:
  - The recorded press is played up to 50 ms before its row, and the status
    row its press set off was read only at its own instant. Chaincast's arm
    went up as Ice Lance was pressed at 34.55 s, and the Ice Lance that
    spent it in game did not find it, so its cooldown was not handed back
    and the next Ice Lance, a second later, was refused. A row is now read
    as far ahead as a press is played.
  - A recast window the rows opened (Snow Dance 2's status) held back the
    very press of Snow Dance that laid it, when the fight played that
    press late behind a cast: the root's key answers with a standing link.
    A window the rows opened no longer does.

  | | per-hit | rate | refused |
  | --- | --- | --- | --- |
  | Emsay (#21) | 2.16% to 2.11% | -7.2% to -7.1% | 28 to 25 |
  | Emsai (#18) | 8.47% to 8.47% | -5.6% to -5.6% | 11 to 11 |
  | the 12 boss windows | 3.51% to 3.51% | | |

  Emsay's 25 left: Snow Dance 6, Spinning Crescent 6, Ice Lance 5, Frozen
  Orb 4, Spark Beam 2, Snow Dance 3 1. They wait on cooldowns the model
  holds longer than the game did (0.1 s to 15 s left at the refused
  press), not on a row this reads. Cadence Surge's counter is on the golem and the model's count of it
  is the rows' or above (the golem's bolts -2.5% on rate); Nimble Fingers
  writes no row. Holding a status the rows ended until the replay had
  played the presses before it took Emsay's rate to -6.6% and her
  refusals to 24, but her per-hit to 2.16% (to 2.13% for the chain's arm
  alone): left out.
- **A replayed window swings each link where that link was swung.** Each
  recorded link hit names its link, and the replay's chain now swings that
  link there, once, started so its hit lands where the recorded one did: a
  reset or a finisher where the game had one, and no link the game did not
  swing. Gated on the hits alone, a link could start wherever a hit lay
  within a second after it, and the deeper links ran on past where the
  hero stopped. On the window's clock:

  | | before | now |
  | --- | --- | --- |
  | Emsay's staff links 1 / 2 / 3, rate | +18.7% / +31.6% / +42.2% | 0.0% / 0.0% / 0.0% |
  | Emsai's links 1 / 2 / 3, rate | -2.0% / +20.3% / +11.9% | 0.0% / +5.3% / 0.0% |
  | Emsai per-hit, rate | 8.40%, -5.1% | 8.47%, -5.6% |
  | Emsay per-hit, rate | 2.23%, -4.7% | 2.16%, -7.2% |

  Pooled by hits (3 081), 3.20% becomes 3.16%. The totals' rates fall
  because the extra links had been covering presses that land too seldom.
  Blizzard's hits go from +16.5% to +12.7%, Ice Smash from +1.3% to +8.3%
  (13 against 12: the replay swings at links on every instance of the
  target, the window counts the one fought). The boss windows keep the
  gate on hits alone: swung link by link there, their per-hit error went
  from 3.51% to 3.81%.
- **A window replayed whole reads its RATE on the window's clock.** Once
  its chain swings only where its own link hits were (below), it plays the
  same presses at the same instants as the window and holds the chain
  through the same breaks, as a window of many instances does. Its rate
  was still taken on its own fight's length against the window's time in
  play. Emsai's 2026-11-28 dummy window was replayed over 147.1 s and was
  in play 126.8 s, so every line read 13-33% low. The two totals are now
  read on one clock: Emsai's rate goes from -18.2% to -5.1%, Emsay's
  (302.2 s against 287.0 s) from -9.5% to -4.7%. Per-hit does not move.
- **A replayed window swings its chain where its own link hits were, and
  holds it between them.** A window replayed whole (`--replay`) swung
  whenever nothing was pressed. Emsay's 2026-11-28 window swung 214 times
  with 41 finishers, where she swung 95 times with 19: some 61 s of her
  287 s she neither pressed nor swung. The chain is now swung only where
  the client's hit row of a link says it was, as a window of many
  instances already is. Measured on the two dummy replays:

  | | per-hit | model / window dps | rate |
  | --- | --- | --- | --- |
  | Emsai (#18), before | 9.37% | 908.3 / 972.7 | -6.6% |
  | Emsai, now | 8.41% | 797.3 / 972.7 | -18.0% |
  | Emsay (#21), before | 2.63% | 1305.1 / 1413.6 | -7.7% |
  | Emsay, now | 2.21% | 1175.5 / 1413.6 | -16.8% |

  Pooled by hits (3 081), 3.69% becomes 3.19%. The swung lines come to the
  window's counts: Emsai's Ice Smash 24 to 12 against 12 and her base
  attacks 45/33/28 to 31/23/16 against 32/19/14; Emsay's staff base attacks
  95/69/50 to 51/39/25 against 43/28/18, Blizzard's hits 282 to 173
  against 147, and the golem's Spark Bolts 323 to 250 against 238 (+6.1%
  to +0.9% a hit). The rate falls because the swings had been hiding the
  presses the replay lands too seldom: Raging Smash -27%, Steel Storm
  -27%, Energy Accumulation -32%, Ice Lance -38%, Snowballs -27%. One link per
  recorded link, a link's own hits read as one swing, was tried as well:
  Emsai 8.50%, Emsay 2.76%, left out. The boss windows do not take this
  path and do not move.
- **A window of many instances is played as one fight whose target
  changes.** The replay played each stretch of play as a fight of its own,
  each opened cold. On Emsei's Feeder Bees the stretches are seconds long:
  the chain never reached the finisher that sets Luminescent Cleave off,
  and the window's coverage fell to 88.0%. The window's stretches are now
  one fight from the first to the last. Each press is replayed where it was
  pressed, and the target turns from one instance to the next.
  - **What changes on a turn.** The target's side starts over on an
    instance the hero had not fought, and is handed back on one she returns
    to. Her own side is carried: resources, the chain's place, Combo
    Points, her statuses. Every store the fight keeps now says whose it is
    (`FIGHT_STORES`, `FIGHT_FIELDS` in sim.mjs). The suite reads every
    store off the source and fails on one that does not say, so a new store
    cannot be forgotten without a word.
  - **Her cooldowns are not carried: an instance she had not fought finds
    them ready.** Carried, the model refused presses the game made. On
    Emsey's Crabgantua #7 it refused 709 of 3 987 presses against 426 when
    each stretch was its own fight: Death Mark 4 to 34, Urge to Kill 2 to
    32, Finisher 71 to 138. The window's rows have Death Mark pressed 85
    times and Marked put up 85 times, 23 of the gaps under 30 s against its
    90 s cooldown. A kill while Marked hands Death Mark back (its mastery
    M1), and the fight plays no death. Urge to Kill was pressed 83 times
    for 80 of its statuses, 20 gaps under 30 s against 120 s, and nothing
    in its data says why. Marked stood at 37.1% of the priced hits, where
    the rows have it at 59.5%, and every line there lost about 3 points a
    hit. Carried, the per-hit error over the twelve windows was 5.05%.
  - **Measured over the twelve windows**, on the 60 010 hits both price:

    | | each stretch cold | one fight |
    | --- | --- | --- |
    | all | 3.60% | 3.58% |
    | Emsey | 3.36% | 3.37% |
    | Emsei | 6.85% | 6.34% |
    | Feeder Bees, coverage | 88.0% | 97.5% |
    | Crabs of the Lost City (Emsey #6, #7) | 3.6%, 5.2% | 2.9%, 4.5% |
    | Princess Beeatrice | 14.6% | 12.8% |
    | Emsei's Champion | 8.0% | 8.6% |

    Against the free fight and the searched order, on the lines all three
    price, it is 3.56%, 6.61% and 7.02%. That is the least on each
    character and on 10 of the 12 windows. It loses the Feeder Bees on the
    five lines the free fight prices there at all, and Emsei's Champion.
    The rate on the window's clock grows, from +17.8% to +20.1% for Emsey
    and from +12.0% to +22.8% for Emsei (the Feeder Bees +6% to +64%).
    Emsai's and Emsay's replays do not change by a digit.
  - **Presses made at another unit: measured and left out.** The probe
    names the hero's target on every press row. On the Crab Summons (#6),
    1 239 of the 2 537 presses filed to them were named at Crabgantua: a
    summon still followed while the hero struck the boss. Played for the
    hero's side alone, their damage and their statuses off the window's
    target, those presses closed the adds' rates (Emsey +17.8% to -8.8%,
    Emsei +12.0% to +5.9%). But the per-hit error went from 3.60% to 4.20%,
    and to 4.23% together with the one fight. On Crabgantua #6 Lethal
    Poison's ticks lost 5 points a hit (-0.8% to -5.8%), most likely the
    Venom Infusion counter on the boss no longer fed by those presses
    (inferred, not counted). A press whose own hits also landed on the window's
    unit was kept as the window's; that changed nothing on Crabgantua (72 of
    its 1 007).
- **A fight is the mean of 512 timelines.** Each chance the game rolls
  during a fight, where the roll changes what comes next, is rolled over
  512 seeded timelines of the one fight, each roll dealt once in each
  512th of the die:
  - a cooldown handed back on a roll or on a crit;
  - a status applied at a chance (Gash);
  - a pool a crit feeds;
  - a cast whose hits crit at different chances, rolled hit by hit.

  The printed number is the timelines' mean, and the windows a landing
  opens on the hero are their mean too. 512 is the count at which every
  build measured reads within 0.5% of 20,000 rolled fights on every seed.
  On build 26790459 the default Warrior read within 0.22% on 8 seeds out
  of 8, and the Mage within 0.05%. One timeline at the expected rates had
  read the Warrior 8% high, and handing cooldowns back evenly spaced had
  read it 7.7% high.

  The sheet prints the error of the mean. `--give-back-fights` sets the
  count and is saved with a build, and the envelope the UI saves records
  it. The help and `bench audit` say what it costs.
- **A search prices in stages.** Its candidates are priced over 8
  timelines. Two that 8 cannot tell apart are priced again over 64, then
  over 512. The final ranking is at 512. The search says how many builds
  it priced again.
- **Crowd control is state of the foe.** A hit reads the control standing
  on the target at its own instant. A control typed under a type counts as
  that type everywhere: a slow typed under Slow is a Slow, and a stun
  typed under Stun is a Stun. That holds in the fight's windows, its
  share, what waits on a control, and verify's statuses. Type parents are
  walked the way the game walks them when it counts a type.

  A rider that asks for one type of control takes the hit that lands that
  type itself: Blazing Beam's Blast takes Pyroclasm's +30%. A stun the
  target refuses is not said to hold a cast's hits, and the refusal is
  named. A control a press lands only on a controlled target is played:
  Tide Rising's Uppercut stuns what Going With the Flow slowed.
- **Holds follow the frame.** A cast holds the hero 1.5 frames past its
  span, at the frame rate stated. A hold that a step's clock ends runs one
  frame later when it has no delay, and half a frame later when it has
  one. Every use the hero makes holds the Skill state, whatever its steps.
  A prayer, a conduit and a status never do.
- **Recasts and throws.** A press's recast uses hold the hero and are
  thrown back to back at the recast's own cooldown. Each throw is spaced
  at the Cooldown Reduction its cooldown starts at. Each orb a recast
  throws is a first hit of its own. A weapon sub-skill's use pays its
  Spark or takes the chain, and it spends a waiting register and banks a
  stack.
- **The Rogue's Finisher is played as its rows write it:**
  - Urge to Kill opens a window on the Finisher's cooldown, and the spend
    inside it is chosen by score;
  - Killing Spree pays a point back after the spend;
  - the Combo Point bar is Combo Ruler's alone;
  - Finality's critical lane is the mastery the Combo Points script asks
    for, by name.
- **The Mage's kit is played as its scripts write it:**
  - Expulse throws what Abyssal Rise left, so the fight keeps Tide,
    spheres and charges, including spheres played without a Rise;
  - Flame Bomb pops at its cap;
  - Chrono Reset is pressed for the cooldowns it hands back;
  - six talents are priced off their own scripts;
  - Spark Surge is priced only when asked for, and never in a default
    number. Where this install's bank cannot be read, `--spark-surge` and
    `--spark-cube` are refused, and the refusal names the part that was
    not read.
- **A roll the reader cannot read is named, never priced as certain.**
  This covers a roll, a rune test or a rank test handed to a function of
  the script's own, written into a var, braced as a way out, or picked by
  a ternary. It is read where the function can be put back. Where it
  cannot, it is named by its call. The same holds for Going With the
  Flow's rule, Void Fangs' stacks and fangs, Expulse's recast, Bladeleaf's
  register, Urge to Kill's window and the Combo Point bar's gate: a
  spelling the reader does not follow names itself on the line it would
  have priced.
- **A world-loot roll makes a row only within a band of its level**, and a
  jewel is priced to that band's top.
- **`bench update` reads the level files.** The fingerprint records each
  merchant's list and level and each Heroic gate. `bench update` names
  every one that moved, and judges a Heroic gate by each side's own links
  from a boss to its dungeons. Level files recorded by another recipe, or
  that cannot be read, are said to be uncompared: a patch to them alone
  cannot be told. They are never reported as "no drift". `--accept` is
  refused while this install's level files cannot be read and the
  accepted build's could be.
- **A formula taken in unread stays owed.** `--with-unread-citations`
  writes the list of functions it took in unread into the fingerprint.
  Every later report names each one, with where its name went, until a
  re-read on the record settles it.
- **The release gate** says which files of the accepted build the suite's
  stamp was compared with. The stamp's tree now holds the page the suite
  drives and the exe's packaging list.
- **Verify:**
  - it names each pressed self-buff, and each control a rider is paid on,
    with the window's share beside the model's;
  - it slots the class skill a window pressed wherever the bar is not
    known;
  - it says where its frame rate came from;
  - it refuses a window `--replay` cannot play before the import's
    report.

  A status stands in a capture until the row that ends it, and a combat
  log's `initial[]` is not an application.
- **Names are filled as the game fills them.** The CLI and the UI print a
  name the data writes as a template through one reader of the client's
  rule: a link, a description's name, a rune's host, a tooltip. Every skill
  name the bench prints now goes through that one port of the client's text
  rule (`src/cdb.mjs`): a nameless row takes its reference's name, a name
  that authors a link prints the link's name, and a name the rule cannot
  fill prints the row's id, and `bench update` lists it. A talent tree goes
  by its root's name as the game prints it.
- **Faster where it changes nothing.** These are each read once instead of
  over and over:
  - what is live in a script, once per text;
  - the sheet's empowerments, once per rank and runes;
  - the worn pieces, once per evaluation.

  A hold that never bites is not played again. The UI server lets a
  finished search go once its end is read, and keeps at most four that
  nobody read.
- **Send takes only a build exported from the game**: a character sheet
  whose `source.exporter` names an exporter other than `farever-bench`, or
  a modkit inventory dump. The build in the editor, a build typed with
  `bench submit`'s flags (`--pin`, `--talent`, `--rune`, `--skills`,
  `--stars`, `--rank`, `--questlog`, `--class` without `--import`...), a
  saved bench build (`--build`, or one given to `--import`), a bare
  loadout, a sheet the bench wrote (`bench import --json`, a bundle's
  `sheet.json`) and a sheet that names no exporter are the bench's own
  guess, and are refused before anything is packed: "The build was not
  exported from the game.", the reason, and the way on - give the character
  sheet your in-game exporter wrote, or a modkit inventory dump. The app's
  dialog no longer offers the editor's build and asks for the character
  sheet file your exporter wrote, and the API refuses `sheet.editor` with
  the same sentence. The `bench-editor` label, and what a build stated in
  the editor or by flags was told (it wears nothing, no weapon, none of the
  log's weapons, or holds what nothing pins), went with that route.
- **A sheet that does not match its fight is refused**, with every reason
  and the way on (send the sheet of the build this fight was fought in):
  "The character sheet does not match the combat log." A class other than
  the one the log names was already refused, and is vouched for as before;
  a level other than the log's, which was only a problem line, is now
  refused too, and so is a part of the build the fight shows beyond doubt
  that the sheet records otherwise - a weapon, a talent node, a prayer,
  class skill or conduit, an infusion. The fight's evidence is traced
  through the game's data (`src/evidence.mjs`) and held against the sheet
  only where it leaves no doubt: a false refusal is worse than a missed one.
  Only what the character did during the fight refuses - a skill used, a
  status put up; a status already standing when the log opens (a buff cast
  before the pull, from a bar changed since) shows the build had it once,
  and never refuses.
- **Both refusals stop the manual route too.** For such a bundle the app
  shows no Save .zip and no Open the GitHub form, `bench submit --zip`
  refuses it and prints no form address, and `/api/submit/bundle` answers
  it with a 409. The receipt refusals (a send pCloud confirmed, another
  upload link) still stop Send alone.
- **Complete or incomplete.** Every bundle says whether the log and the
  sheet carry what the bench needs: of the log, every hit (a timeline, not
  Wink's summary alone), a hit of the character's own, its class and a
  fight known to be solo; of the sheet, every part that can change the
  numbers - each combat slot, a weapon's rarity and stars, Flawless,
  sockets, infusions where they apply, talents from level 10, runes, the
  skill picks that are a real choice (a Mage's three conduit slots of three
  conduits among them: one may fill two), the weapon-skill ranks where a
  held skill takes one - and none of the parts that cannot (a Priest's
  prayers, an offhand that cannot be held). A part the import dropped from
  the file (an id this install lacks, a value of the wrong shape) is not
  recorded either: it is missing, said "(dropped on import)", and never a
  mismatch. An incomplete fight is still sent when the player says so:
  **Upload anyway** in the app, with a second tick ("I understand it is
  sent marked incomplete"), and `--send --incomplete` on the command line,
  where `--send` alone exits 1 with the list (in a copy with no upload
  link, Send is off is said first, and no "upload anyway" offered). It goes as
  `<id>.incomplete.zip` (saved as
  `farever-bench-submission-<id8>-incomplete.zip`), its manifest carries
  `complete` and `missing`, and the manual form's title says
  "(incomplete)".

### Added

- **`bench optimize` says where it is, and prices on every core.** A default
  search printed nothing for an hour or more. It now writes its progress to
  stderr: the seed and pass (or polish round), the builds priced at each
  count of timelines, the best score a finished seed reached, the time spent,
  and the time left once a seed has been timed (`unknown` before that). On a
  terminal it is one line redrawn in place; elsewhere, a plain line at each
  seed and once a minute. stdout and `--json` are unchanged. The UI's
  optimize log shows the same. The builds are priced on worker threads
  (`--workers <n>`, by default one a core but one, a gigabyte each out of
  half the free memory; `0` for one thread). The search still takes every
  decision on its own thread, in its own order, from the same prices: a price
  is one evaluation of a build at one count of timelines, and the fight's
  rolls are seeded. The workers price ahead of need: the moves a pass will
  try, and, as prices come back, the re-pricings over 64 and 512 timelines
  that close comparisons in the current step will ask for. Each worker's first
  price is priced again on the search's own engine and must match it to the
  bit, or the search runs on one thread as before; a worker whose first
  price fails is checked on its next. A worker that stops answering is let
  go alone and its price handed to another, and the closing line counts the
  workers that priced (`on 2 of 3 worker threads (1 never priced a build)`).
  The UI's search prices on as many workers as the command line's, sends
  every change of phase, seed, pass or round through its throttle, and says
  what its time left covers: the seeds' alone until the polish starts. On
  build 27121859 a default Priest search took 36 minutes on three workers,
  against 76 on one thread, and found the same build at the same 1,876.2
  dps; a level-10 Warrior's took 262 seconds on four, against 805.
- **The live build and a test branch's, priced side by side.** Build
  26297974 (the live one) and 26954612 (the public test branch's) are each
  read from their own code and data. Where the two clients spell a rule
  otherwise, it is read in each spelling: Sharpen Fangs' walk over the
  statuses its owner laid, who a script hands a status to, the Lethal Dose
  marker Gash counts. A two-aptitude piece's primary is scaled as the
  install's own `computeAtbScaling` says - halved on 26297974, three
  quarters on 26954612 - so Emsey's public sheet reads her Dexterity 165,
  Intellect 70 and Faith 40 as the game does. The infusion bonus line is
  measured on 26297974: Emsey's rows give +14 on her infused head and chest,
  0.4 of each piece's own rating, as the bench prices it.
- **The patch-day tools**, each said in its own header and in
  [docs/PATCH-DAY.md](docs/PATCH-DAY.md):
  - `tools/steam-state.mjs`: which build is installed, from which Steam
    branch, and whether it is the live one (`live`, `live-behind`, `preview`
    or `unknown`), read offline from Steam's own files; `--require <verdict>`
    exits 1 on any other.
  - `tools/custody.mjs --to <root>`: a copy of the installed build, checked
    file by file and named by its build, date and manifest, before Steam
    replaces it; `FAREVER_DIR` or `--game` reads it as an install.
  - `tools/capture-archive.mjs --to <root>`: the probe's logs, `game.log` and
    the modkit's dumps copied out of the game folder with their hashes,
    hard-linked where an earlier archive holds the same bytes, and refused
    inside a git work tree.
  - `tools/smoke.mjs`: every command a patch day relies on, run against the
    installed build with the network refused, failing on a crash, a raw
    template, `undefined` or `NaN`, or a refusal that did not come.
  - `node test/run.mjs --failures <file>` and `tools/suite-diff.mjs`: which
    of the suite's failures a change caused, and which were the data moving
    under a test that did not change.
- **`bench update` opens with the install and the acceptance**: `INSTALL`,
  the build, its Steam branch and whether Steam lists it as live (from
  Steam's files, or a custody copy's record), and `ACCEPTED`, the build the
  model was accepted on. `--accept` takes the live branch's build alone;
  `--preview` accepts another, recorded as a preview.
- **The work ledger, `model/worklog.json`.** `--accept` records every item it
  leaves open - and every server-only rule the build cites - keyed by the
  fingerprint entries it was raised on, and every later `bench update` prints
  it (`OWED`) and marks an item whose rows moved. An item is settled on the
  record: `--settle <kind:id> --note "..."` for a model item, with
  `--evidence <a bench verify --json file>` for an in-game or SHEET one, which
  settles it only where it judges it within the bar on this build; `--void`
  records one raised in error. `--reread <function> --note "..."` records a
  re-read of a changed formula, and every report lists it until `--reviewed
  <function|all> --note "..."` marks it read. Each runs alone.
- **`bench shops`**: every merchant and offer the install holds, read the
  way the client reads a merchant's line - the price it states or the
  game's default, the currency, reputation and release conditions, the
  level the piece arrives at - with the premium currency marked and never a
  budget. Under it, every way the data and the level files name an item or
  a loot table, keyed by its shape: a shape nobody has reviewed is flagged,
  and `bench update` routes it as model work, so a new way of obtaining gear
  arrives as a work item. `--all`, `--branch <live|beta|a Steam branch>`,
  `--json [<file>]`; `bench update --acquisition-from <a kept copy, or that
  file>` diffs how items are obtained against the build before.
- **`bench sessions`** plans what a build owes in game: the protocols of
  [docs/protocols.json](docs/protocols.json), now data with the rows each was
  written against, and the ledger's open in-game items. Each session names
  the character the capture's snapshots say plays that class, what to wear
  and obtain and for how much (never the premium currency), what to press on
  whom and for how long, the rows that answer it, and the `bench verify` call
  that judges it; bosses first, the dummy optional. `bench update` lists a
  protocol whose rows moved as stale (`PROTOCOLS`, and `protocols` in
  `--json`). `--capture <file>`, `--json [<file>]`.
- **`bench verify` judges.** Every line carries its sample count and the 95%
  interval of its mean against a per-hit band, a line that rolls nothing is
  held exactly to the log's rounding, and crit rates are held with their
  binomial interval; the window is `met`, `off`, `unsettled` (with how many
  more hits would settle it) or `unjudged` (with why). The band is a
  provisional default, `--bar <percent>` sets another. `--pair <A.json>
  --pair <B.json>` holds two ledgers of one character on one target, in two
  builds, as one paired difference with its interval. A snapshot's pieces are
  checked one by one (`PIECES`), and a snapshot with no fight under it is
  judged on its SHEET and PIECES. `--json` carries every judgement printed.
- **The measurements a build owes.** `bench update` lists every audit row
  verified on another build's measurement, and the RATE entry, as an in-game
  item (`measurement-owed:<key>`), and every skill name the client's text
  rule leaves at its id.
- **bench-probe v15 and v16 are read on any build.** A session row places
  its window on a build by the `hlboot.dat` hash it names, with its Steam
  build and branch; a file that starts at a session row - one boot copied
  out of the log - is read from there. The infusion bonus stat reaches the
  loadout (Emsey's CritChanceRating and ArmorPenetrationRating read 146 and
  275 against the game's 160 and 289, and now agree), `snap_infusion` is
  read, and the v16 bag is listed by `bench verify --snapshots`.
- [docs/PATCH-DAY.md](docs/PATCH-DAY.md): a new build, step by step, from
  detection to release, and what only the owner does.
- **The Blade of the Four Winds (Katana_Hasaki) is played as its scripts
  write it** (build 26954612):
  - **Steel Storm is a press of its own.** Steel Thrust's hit hands its slot
    to Steel Storm for 10 s, and the two share one cooldown (the override's
    CopyCDIn and CopyCDOut), so the slot is pressed Thrust, Storm, Thrust.
    Steel Storm had been a follow-up played at the Thrust's own instant. So
    a free fight pressed the slot twice as often as the game allows, and a
    Storm spent none of the Havoc Reaper it finds in the rows.
  - **Its tornado bounces in Electrified Ground from rank 3.** The tornado
    holds a ground of yours that stands when it spawns, or one put down
    while it lives. Each bounce restarts its life and its wait on a target,
    so it lives as long as the ground. Each pass over the target is a hit
    of the Storm's own, at the cast's context. How often it passes the
    target is assumed (Known issues).
  - **Energy Accumulation strikes per stack on its own clock.** A bolt of
    0.05 x WeaponPower a stack lands when the status goes up, 2.1 s later,
    then every 2 s for 10 s from the last stack. The tenth stack strikes at
    once, and a Charge starts the loop over. Electrified Ground lays a stack
    every 2 s while you stand on it, five a ground. The passive's knock-ups
    and Tense Slash on the ground lay one each.

  On Emsai's 2026-11-28 window (snapshot 18) the model reads 908.3 a
  second against 972.7, where it read 769.7. 99.6% of the damage now has a
  model line, against 84.5%. Over the window's first 50 s, the two grounds
  the replay presses as Emsai did, it reads 977.8 against 985.7, where it
  read 854.0 (87.8% of the damage with a line, now 99.8%). There
  Energy Accumulation reads +5.9% a hit and +3.3% in rate, and Steel Storm
  +5.8% a hit and +2.3% in rate.
- **`bench verify` names a bouncing tornado's passes.** The client logs a
  hit row for Steel Storm's first hit and none for the passes after. On
  Emsai's window those 39 numbers had no line, or were filed under Raging
  Smash, Glacial Sash and Battle Shout. The capture reader now names a
  number with no row after the throw (`by: bounce`). It does so only for a
  type the throw can deal, while a ground holds the throw, and in a capture
  that logs the throw's own row. A number whose own hit row comes up to
  20 ms after it keeps its cast.
- **The bytecode of build 26954612 (HLB v7) is read**: the 20-byte block
  after the version, a name for each parameter of an enum constructor, and
  the index that opens each function's debug info. `bench update` runs on
  it.
- **A hit that names no skill gets one.** On build 26954612 a hit's own row
  carries no skill: the client's `DamageInfo.unserialize` never reads it.
  The capture reader names the hit from what the game sent at the same
  instant: the next unpressed skill to end, for a swing; or a step, a
  projectile or the client's own hit on the same target, from bench-probe
  v12 and v13. A hit with none of these is named by the cast it fell in.
  Each hit says which signal named it. A hit whose row names its skill
  passes through unchanged.
- **The Warrior's Enrage tree is priced** (build 26954612). Enraged is a
  status its nodes put up, stretch and test before they do anything, so 14
  of the tree's 22 nodes read as nothing. The fight now holds it as a
  window. Enrage puts it up at 3 class or weapon skill uses, Rapid Assault
  on Raging Smash, and Infinite Rage at a full Rage bar. Unstoppable
  Momentum stretches it. While it stands its own loop pays Rage, Flurry of
  Fury adds damage to attacks, Fueled by Anger pays Rage, and Slam plays on
  base-attack hits. Two-handed Master adds crit damage to Slam's hits, and
  One-handed Master crit chance to attacks, finishers and Slam. Combat
  Science raises a pair of attributes, picked at every application by its
  script's own sort. That sort starts from the order the last application
  left and asks the weapons' primary attributes, so with Mace_Ice and
  Shield_Avalanche the pair alternates Strength-Faith and
  Strength-Intellect, as the rows did. Slam's stacks start its area on a
  Raging Smash. Havoc Reaper, Unbroken Streak and Combat Focus are read
  beside it. Every number comes from the rows. What the server decides was
  held to Emsai's 2026-11-27 dummy sessions: a refresh puts the window back
  to 5 s, and a stretch is 0.15 s with no cap seen. `bench verify` says
  what put the window up and how often, beside the window's own lives and
  refreshes, and a press its replay refused as not ready counts as the use
  it was. `bench talents` says what each node does.
- **The Mage's Spark Golem tree is priced** (build 26954612). The root's
  golem fights beside the Mage for the whole fight, on its own timeline: a
  Spark Beam whenever one is ready, a Spark Bolt otherwise. Feed the Core
  shortens the bolt, Spark-charged Bolt charges it every 3 of your attacks,
  Overload and Cadence Surge ride its casts, and its hits spend Magic Burn
  Mark's mark for Spark Burn. Its hits are priced on your sheet as a
  summon's. A capture names a golem hit by the statuses your hooks laid at
  that instant. After each cast the golem waits 0.093 s before the next,
  the pause Emsay's 2026-11-27 rows show after every bolt and beam; no
  field authors it.
- **The Priest's Ascendancy tree is priced** (build 26954612). Ascendancy
  is entered on every second Judgment that releases three prayers, and on
  each Crusader with Ascendant Crusader. Awaken Mind, Unstoppable Zealot,
  Transcendance, Nova of Absolution, Luminous Path, Undying Will and Divine
  Aura ride it. Sunlight is spent by the finisher that plays it again, and
  Solar Devotion keeps it. Every node of both Priest trees is priced, or
  says what the fight lacks to play it.
- **The Rogue's Shadow Blades tree is priced** (build 26954612). The fight
  keeps a bank of blades: one for each movement press and Finisher, the
  newest five thrown by the chain's finisher. Every node of the tree is
  priced on those blades, or named where it depends on where you stand.
- **Stalagmite Ripper's Snow Dance is three presses** (build 26954612).
  While the status a press lays stands, the key presses the next link: Snow
  Dance's dash, then its spin, then its jump and smash. Each link is its own
  row with its own hits, open for the 3 s the status before it lasts. The
  links leave Snow Dance's cooldown alone, and from rank 3 the smash's hit
  gives it 6 s back. The fight now presses all three, and `bench verify`'s
  replay takes the recorded presses of the links. The bench had priced the
  dash alone. On Emsay's 2026-11-28 session the two other links logged 85
  hits with no line of the model's; they are now priced at 862.3 and 1347.7
  a plain and a critical smash, where the rows log 867 and 1355, and 492.5
  and 769.7 a spin, where they log 496 and 775.
- **Spinning Crescent's Snowballs are priced** (build 26954612). A throw
  that hits lands again 1.5 s later a few units off. If you walk into it,
  it sets Snowballs to 3 stacks, and each weapon-skill use after it spends
  one and throws 20 snowballs around you (12 at rank 1). The fight keeps the
  stacks and throws the volleys, the links of Snow Dance among the uses. On
  Emsay's session the snowballs were 799 hits, a fifth of the damage, with
  no line of the model's. A plain one is priced at 86.1 and a critical one
  at 134.6, where the rows log 87 and 136.
- `--catches <f>` and `--volley-lands <f>`: the share of a thrown weapon's
  landings you walk into, and of a volley thrown around you that reaches
  the target. Neither is in the game data. The defaults are Emsay's
  2026-11-28 session: 22 catches of 28 throws (0.786), and 822 of 1,200
  snowballs (0.685).
- **An affix row from bench-probe v14 is read.** Build 26954612 names no
  enum constructor, so v13 wrote `?` for every affix row's target and
  source, and `bench verify` had no sheet to check. v14 writes the
  constructor's index and the id it carries (`#0:Intellect`), and the
  capture reader names it as earlier builds did (`ETAttribute:Intellect`).
- `--incomplete` on `bench submit`, read with `--send` only.
- `complete`, `missing` and `refusal` (`kind`, `headline`, `reasons`) in
  `/api/submit/preview`'s answer; `complete` and `missing` in a bundle's
  `manifest.json`, and `complete` in its public manifest.
- `docs/examples/sheet-warrior.json`: a complete level-25 Warrior sheet
  that is the build of `docs/examples/combat-log.jsonl`, so the example
  pair is a complete submission.
- `tools/inbox.mjs` reads `<id>.incomplete.zip`, marks an incomplete
  submission with its `missing` list, and carries `complete` and `missing`
  in `--json`. The list is a stranger's data: entries of another shape are
  named as such, at most 19 are shown and one line says how many more, each
  text has its blanks run together and is cut at 300 characters.
- What a fight sent to the project needs of a sheet
  (`docs/CHARACTER-SHEET.md`, for exporter authors) and of a log
  (`docs/COMBAT-LOG.md`).

### Fixed

- **What a boss lays on itself is read off its own rows.** Yetiri takes
  300% more damage for 20 seconds after its charge breaks a cube
  (`SpaBoss_Charge_Stunned`, DamageTakenModifier ARatio 3). A replay now
  stands each status a foe laid on itself from its row up to its row off,
  when the status's own row changes the foe's Armor, MagicArmor or
  DamageTakenModifier. Every hit and tick in between is priced against it,
  and the replay says which statuses stood and for how long. Emsay's
  numbers on Yetiri inside its five stuns read 4.21 times those outside
  them, and 91 s of the 367 s window held 58% of her damage. Her Yetiri
  window read -42.9%; it now reads -0.9%. A status the foe laid on itself
  does not count among the hero's own statuses on it. NOT CARRIED: a
  script rider of such a status (Mokshi's Chrysalis zeroes damage over
  time; it stood before her Mokshi windows, not in them).
- **A replay that read the hero's status rows takes a missing row as a
  roll that never came.** Hand of Frost and Pyroclasm's Proc go up on the
  Mage only on the roll that hands their skill back, and the probe writes
  every status that goes up on her. The replay rolled such a roll on its
  own dice wherever the window had no row of its status. On her Yetiri
  window, 59 Ice Lances and not one Hand of Frost row: the fight no longer
  hands Ice Lance back there.
- **A replayed cast the Mage moved out of ends where its own row ends it.**
  A running skill stops when its owner asks to move, once it has run
  0.1 s, if `hasMoveCancel` holds (`BaseSkill.shouldCancel`, from
  `BaseSkill.update`). It holds while the cast step runs with
  `CastEndCancelToleranceTime` or more left, for a skill that is not held
  and whose cast step carries none of BlockMove, AllowMove and Hold.
  Blazing Beam carries none of them. A cast cancelled this way writes its
  own `skill_end` row; one a press interrupts writes none. A replayed press
  now carries the first end row of its skill after it, and a cast a move
  may cancel ends there, dealing what it reached. On Emsay's 33 boss
  windows of build 27121859 the replay ends 162 casts this way, and the
  replay line counts them. Blazing Beam's damage read +10.8% over the
  rows; it reads +1.5%.
- **A DirectStart loop ticks at its step's start.** `SkillStep.start` runs
  a loop flagged DirectStart once as it starts, then 1.05 ticks in, then
  every tick; a plain loop first ticks 0.95 of a tick in
  (`SkillStep.shouldApplyOnStart`). Spark Beam's channel is DirectStart.
- **The Spark Golem casts where its own rows end its casts.** A replay with
  the golem's `skill_end` rows plays each of its 3,239 bolts and beams over
  Emsay's 33 windows where its row ends it, instead of on the golem's own
  cadence. Its bolts read +39.8% more hits than the rows name; they read
  +24.4% (see Known issues).

  Over the 33 windows, with the four entries above, the model reads +1.6%
  dps where it read -0.8%, and its mean window error is 4.7%, down from
  6.0%. 20 windows are within 5%, against 23 before; Known issues lists
  the ones outside it.
- **A cast that a recorded press cancels ends at that press, and deals what
  it reached.** The use of any skill but a base attack cancels a running cast
  once its cast step is 0.25 s in and until 0.25 s before its end, whatever
  the skill's interrupt style says: `Skill.canInterruptOnUse` asks
  `canCastCancel` first, and both tolerances come from the `constant`
  sheet. The steps still to come never start, and a loop that ends with
  the skill ticks no more. A replayed cast now ends at the first recorded
  press inside that window that would go off, a dodge or a block included,
  and that press is played there instead of after the cast. Before, the
  replay held Blazing Beam for its whole 3.25 s. On Emsay's 33 boss
  windows of build 27121859 the replay now cuts 313 casts this way, and 43
  of her presses go off more than a second late, down from 404.
- **Pyroclasm's reset is read off its Proc rows, and Temporal Compression's
  rolls off the presses.** At rank 3 Pyroclasm lays its instant cast's Proc
  status in the same block as its cooldown reset
  (`Staff_Craft_S1.onInflictDamage`). So a replay that has her Proc rows
  takes the reset wherever a Proc goes up, and never rolls it, as it
  already did for Hand of Frost. 647 of her 914 Pyroclasm casts came after
  a Proc row since her previous cast. Temporal Compression's spend roll
  (2% a Spark point spent, for a second off every weapon skill) is read
  like the other cooldown rolls: a press the game took early, within what
  a roll that did not come up could have handed back, says that roll came
  up. With the entry above, over Emsay's 33 windows the replay now refuses
  45 Pyroclasm presses (311 before), 29 Ice Lances (125), 56 Frozen Orbs
  (138) and 12 Blazing Beams (49). In all it refuses 221 of 4,673 presses,
  down from 735.
- **The Spark Golem's numbers are named on a build that lays no summon
  mark.** None of Emsay's talents lays one of the marks the reader named
  the golem's hits by. So those hits went to the Mage's own cast windows,
  or had no name at all. The reader now names them from the golem's own
  `skill_end` rows. A number of hers that no row of her own names is the
  golem's cast when it lands within a Spark Bolt's flight after the bolt's
  end, or on one of its Spark Beam's ticks before the beam's end. A golem
  hit that spends the Magic Burn Mark lays a Spark Burn. A number led by
  that Burn is the golem's, and the Burn ticks as hers. A skill that deals
  nothing (Dash, Spark Shield, Withstand, Blink) no longer owns a number in
  its window.
  Over the 33 windows:
  - 54 numbers have no name, down from 2,331.
  - None is filed under a skill that deals nothing, down from about 1,000.
  - Blazing Beam, which always crits from rank 2, reads 95% crits (56%
    before), and its crit reads +1.5% a hit (+30.1% before).
  - Pyroclasm's ordinary hit reads -0.4% (+83.2% before), and Ice Lance's
    crit rate reads 87.6% against the model's 85.6% outside the Yeti pair
    (see Known issues).
- **A plain replay plays a press made at an add for the hero's side
  alone.** `bench verify --replay` of one instance played every press at
  the window's target. It now reads each press as the per-instance fight
  does: a press named at another kind of unit with none of its own hits on
  the target within 1.5 s, or a press named at no unit whose hits in that
  time struck other units only, keeps her cooldowns, resources and own
  statuses, and lays nothing on the target. The replay line says how many.
  On Emsay's 33 windows, 197 of 4,673 presses read this way, 87 of them on
  one Robin Hoof window. Only 2 of them, both Frozen Orbs, struck the boss
  later. Her Ratsar window reads +10.9% (+20.4% before), Cleodora +1.4%
  (+21.5%) and that Robin Hoof window +2.9% (+23.8%). Static Nova reads
  -7.9% (+127.9%).

  With the entries above, the model reads -0.8% dps against Emsay's 33
  windows, against -18.7% before. 23 of the 33 windows now fall within ±5%,
  against 4 before, and the mean error of a window is 6.0%, against 19.6%.
- **A replayed cast ends at the next recorded press that interrupts it.** No
  link is swung into the gap before a press, and a press a frame ahead of its
  cooldown waits for it, so Emsey's Demonic Bite lays its Chaos Mark before
  the Infernal Plunge she pressed after it: her three Crabgantua windows
  refuse 32, 38 and 303 Plunges where they refused 61, 49 and 404.
- **A press made at another unit is played against that unit's side.** A
  press or a swing named at an add finds the add's own side as the hero last
  left it, so the Chaos Mark a Void Fangs throw laid there is there for the
  Infernal Plunge pressed at it (the three windows refuse 20, 33 and 213). A
  press whose release struck the target is not made away: the Smites of nine
  of Emsei's Judgments at crab summons land on Crabgantua, and Prayer:
  Smite's rate reads -1.7% where it read -17.2%. A talent's step played off
  such a press lays its status where its own hit row struck, so the Acidic
  Splatter of a Finisher Emsey pressed at an add lands on Crabgantua, and its
  ticks read -2.9% a second where they read -17.9%. A press that names no
  unit is filed to the instance its own hit struck: Emsey's Shadowsteps open
  her next Crabgantua, and their rate reads +12.1% and +8.8% on her public
  sessions where it read +89.5% and +125%.
- **A death hands the hero's cooldowns back** at the instant her rows say she
  died, so Emsey's second public Crabgantua window refuses none of her Death
  Marks and Urges to Kill where it refused five of each.
- **A stacking status applied on each damage instance is applied once an
  instance.** Demonic Bite's two hits lay Gash at 20% each, so Emsey's Gash
  stands at 4.04 stacks a tick on her first public Crabgantua window where
  her rows hold 4.05 and the model held 3.90, and its ticks read -3.4%, -5.2%
  and -7.9% a hit on her three windows where they read -7.1%, -9.7% and
  -11.2%. The instances of one event are one draw of the timelines' die,
  stopped at the status's cap.
- **Gash counts the Lethal Dose marker on the build that counts it**: on
  26954612, whose loop asks a status's instigator, and not on 26297974, whose
  loop asks its source skill's owner. Emsey's Gash on her test-branch window
  reads -3.8% a hit where it read -7.9%.
- **An area that follows its wearer** deals its ticks in the Fervor, mastery
  and damage modifier its life began with, through every refresh, and a
  replay reads when the foe stood within its reach from the hero's own
  swings and the other such areas striking it. Hive Swarm on Emsei's
  Crabgantua window reads -3.9% a hit where it read +4.9%, and its rate -4.5%
  where it read +35.1%.
- **A status's own hits roll the crit chance its life began with**, through
  every refresh: Bitter Cold's ticks under Battle Shout crit at 16% and not
  36%, and its per-hit on Emsai's dummy window reads +4.6% where it read
  +7.0%. A status refreshed while it stands lands its area's spawn hit once a
  life, and its Pulse plays from rank 3 alone, as its script's rank test
  says.
- **Surge of Faith** takes a second off Blessing of Fervor's cooldown for
  each prayer a release starts, so Emsei's Crabgantua window refuses none of
  her 9 presses of it where it refused 3.
- **Swirling Embers stands longer on its owner's critical hits**, as its own
  script lengthens it: it ticks 296 times on Emsei's Crabgantua window, as
  her rows stand it 296 s, where it ticked 224.
- **A prayer-releaser press is played where the rows pressed it**, where
  the fight would have held it for its count of ready prayers: Emsei's
  Crabgantua window refuses 1 of her Judgments where it refused 6.
- **Chaotic Flames counts a press the replay refuses as not ready** as the
  use it was, for a status handed out on the Nth use: it goes up 407 times
  for 2,365 s on Emsey's test-branch Crabgantua window, where her rows hold
  400 for 2,329 s and the replay held 341 for 1,979 s.
- **A Shoot of Void Fangs pays a Combo Point at its use and another at its
  fang's first hit**, so Emsey's Finishers find 4.5 points where they found
  4.3, and read -4.7% and -5.4% a hit on her public sessions where they read
  -7.4% and -7.7%.
- **A status's hits are counted on its own clock**: Hive Venom's
  script-played eruption is no tick of it, so its line reads -3.0% and -7.7%
  a hit on Emsey's public sessions where it read -27.6% and -30.6%; Bitter
  Cold's Pulse, which lands on the target, is counted again on 26954612.
- **A shield's skills share their item as the install's own code says**: the
  weapon ratio on 26954612, so Emsai's Avalanche reads the shield's Strength
  and Faith (418.3 against 404.7 logged, where the mace in the other hand
  priced 533.6), and nothing on 26297974.
- **An area that carries a status puts it on what stands in it**, so
  Fermentation's Cheese leaves its debuff on the foe again on 26954612.
- **A skill whose press starts another row is read with that row**, so
  Deceiver Trick's stun, its damage step and its rank-3 reset of Chaotic
  Distorsion are found again on 26954612.
- **Lightning Strike is priced and pressed.** Its Damage step is played once
  at each target that bears a Storm Mark you laid, and the cast is enabled
  only while one is out. So every cast plays it at least once, and on one
  target exactly once: a target holds one mark, and laying it again
  refreshes it. The step had been refused whole as "a count this reader does
  not read", so the 125 presses on Emsay's Storm window were outside the
  rotation. Past one target the line is a floor, and it says so. It is
  priced this way only where a passive the build wears lays the marks
  (Power-driven Current, on whatever each weapon-skill hit strikes). From
  the arsenal, where that passive is not worn, it stays refused.
  - From rank 3, the mark its hit leaves hands 4 s of its cooldown back
    when another weapon skill's hit consumes it (Power-driven Current
    consumes and lays the marks), once a cast. The fight plays this as a
    mark the cast supplies and another weapon skill's use spends.
  - Measured on Emsay's snapshot #19 of the 2026-11-28 full capture
    (written 2026-11-27, Scepter_Storm in the hand), the window with the
    rows. Presses: 113 of the 125 are replayed, and 12 are refused as not
    ready. The rows hold 123 hits from them; the median gap between presses
    is 3.5 s against the 8 s cooldown.
  - The window's per-hit error goes from 12.11% to 12.84% (4 066 to 4 160
    hits). The damage-weighted line rate goes from 29.52% to 23.06%, the net
    rate from −20.4% to −7.9%, and coverage from 96.2% to 100%. On the
    lines priced before as well, per-hit goes from 12.11% to 12.05% and the
    line rate from 29.52% to 23.19%. Power-driven Current's rate goes from
    −57.4% to −39.9%.
  - The per-hit rise is Lightning Strike's own line: +47.2% on the 94
    numbers the capture reader names it. Most of those are the Blast's.
    Lightning Strike's number comes 16 to 66 ms after its hit row (24 to
    42 ms for nine in ten), at the same instant as the Blast its hit sets off (263, or 410 when it is
    critical), and the reader hands Lightning Strike the Blast's number and
    Power-driven Current its own.
  - Read apart by those values, the rows check the price. 91 ordinary hits
    average 369.6 (61 at 375, 25 at 360) against the model's 374.6, +1.4%.
    28 critical hits average 651.0 (18 at 660) against 659.3, +1.3%. Three
    critical 410s cannot be told apart, and one hit row has no number.
  - Still unchecked: the floor past one target (the window fights one
    dummy); the 4 s itself, which the rows show only through how often she
    pressed; and what lowers 25 of the ordinary hits to 360. The fight
    gives the time back at the next weapon skill's use, not at that use's
    next hit, which the rows place sooner while Dazzling Storm is ticking.
  - Emsay's #20 and #21, Emsai's, Emsey's and Emsei's seven verifies do not
    change.
- **The rest of Ice-infused Blades is played: its debuff, its bonus at low
  health, and what Circle of Cold does while a charge stands.** All of it is
  read off the scripts (skills.mjs `attackChargesOf`).
  - From rank 3, each of its hits lays a stack of a debuff on what it hit
    (MagicArmor −4% a stack, up to 3, for 6 s). The fight lays it after the
    hit, one stack a hit. On Emsay's Ripper window (#20) the rows show the
    debuff on the dummy, stacked to 3 and refreshed there 39 times.
  - From rank 2, its hits take +0.3 to their bracket at or below 35% of the
    target's health, wherever the evaluation states one below that. A
    training dummy never drops that low, so her windows cannot check it.
  - From rank 3, Circle of Cold, the Ripper's finisher, is a certain crit
    while a charge stands. Its hit also hands Spinning Crescent back then.
    That reset had been read as a mark the passive supplied, banked off a
    passive that never lands, so it never fired. It now rides the fight's
    own count of charges.
  - On her rows a charge stood at 1 of her 17 finishers; in her own fight,
    at 0.5 of 19.7.

  On that window the per-hit error goes from 3.35% to 3.22% and refusals
  from 12 to 10. The damage-weighted line rate goes from 17.96% to 19.73%,
  and the net rate from +3.7% to +6.2%. Taken one at a time:
  - the debuff alone gives 3.21% per hit, with the line rate unchanged;
  - the crit alone moves nothing;
  - the reset alone takes Spinning Crescent's rate from −15.7% to −8.8%,
    and the Snowballs' from +160.8% to +182.9%.

  The Snowballs are the line-rate cost. That window already throws 2.6
  times the Snowballs she did, at the catch and landing shares measured on
  her Winterwaker window (#21). Emsay's #21, Emsai's, Emsey's and Emsei's
  verifies do not change.
- **Ice-infused Blades is played.** Stalagmite Ripper's passive lays a
  charge of its buff on each use of a weapon skill, to the buff's cap (2).
  Each damage instance of an attack that finds a charge, a base attack or
  the finisher, plays the buff's Damage step on what it hit (0.6 x
  WeaponPower, Magic) and spends the charge. The bench named it "no rate"
  and priced it at nothing. The shape is read off the two scripts
  (skills.mjs `attackChargesOf`), and the fight lays the charges at the
  uses and spends them at the chain's hits, each priced at the state it
  lands in (sim.mjs `acSt`).
  - On Emsay's 2026-11-28 window with the Ripper in the hand (snapshot
    #20), its 59 numbers were 3.1% of her damage with no line. The
    replay's line now reads 170.5 a hit against 171.2 (ordinary 150.9
    against 150.9, critical 235.5 against 236.4), and lands as often as
    hers.
  - That window's per-hit error goes from 3.45% to 3.35%, its
    damage-weighted line rate from 18.59% to 17.96%, and coverage from
    88.6% to 91.8%. The net rate goes from +0.6% to +3.7%.
  - Her Winterwaker window (#21) holds no Ripper passive and does not
    change. Neither do Emsai's, Emsey's or Emsei's verifies.

  Not read yet: the finisher's crit behind the buff (Circle of Cold's
  `critChance = 1` while it stands, from rank 3), the rank-2 bonus below
  35% health, and the rank-3 MagicArmor debuff its hits lay.
- **Three of the Mage's coverage sentences were false, and say what is
  true now.** None of them moves a number.
  - Below rank 3, Freezing Cold's reset is off and its stacks on the
    target are all it does. The fight lays them for Ice Lance, but it was
    said that "everything it does lives in its hscript body".
  - Blizzard's Frost Pillar is counted toward only from rank 3, behind
    `rank >= 3` in the release. It was said to wait on a hook this fight
    does not raise, and is now said to be off at this rank.
  - The Spark Golem's burn on a marked target is priced as its own line
    (Spark Burn, 275 ticks on Emsay's 2026-11-28 window). Beside that line
    it was said that "nothing gives Magic Burn Mark a rate".

  On the same window, Snow Dance's three links laid 84 of the 200
  Freezing Cold stacks, each in the millisecond of one of their numbers.
  Frozen Orb laid 87, Spinning Crescent 21, and the Snowballs 2 of 821.
  The fight lays them from every weapon-skill hit but Ice Lance, the links
  among them, and not from the Snowballs. That matches.
- **Potent Fortitude stands while Prayer: Virtue's shield does.** Its
  script lays its +15 PhysicalMastery when the shield lands on you
  (onInflictStatus) and takes it off when the shield ends (onStatusEnd).
  Its status authors no life of its own. The bench folded it onto the
  sheet for the whole fight. Emsei's 2026-11-28 snapshots carry no
  attribute sheet, so nothing came from them; the fold was the bench's.
  - On her rows it stood on exactly the hits the shield did: 93.1% on
    Crabgantua, 48.7% to 68.7% on the five Cleodora and Lost City windows,
    and 59.5% on Cleodora.
  - Virtue's own hit lays the shield (`onHit(hit) { addStatus(hit.target,
    ...) }`) for the shield row's 10 s, and its area admits its caster. So
    the fight now holds the shield as a state, put up by a Judgment that
    finds Virtue ready (skills.mjs companionsOf `laid-ended` and
    hitStatusOf, sim.mjs `stateUp`), and Potent Fortitude rides it.
  - The fight's foe never strikes, so the shield always lives its full
    10 s. On Cleodora it was broken on 9 of 11 lives, after 5.6 s on the
    mean. A replay that reads the hero's status rows (`statusFeeds`) now
    ends it there where the rows end it early.

  In her free fights Potent Fortitude now stands on 76% to 84% of the
  fight, where it stood on all of it. Cleodora's per-hit error goes from
  9.77% to 8.84%, its swings from +6.1% to +4.1% a hit, and its hit-size
  share of the gap from +9.5% to +8.7%. Crabgantua's free fight goes from
  4.48% to 4.31%.

  Her six replayed boss windows read worse, 6.33% to 7.01% weighed by
  hits. The replay holds the shield on 22.5% to 80.7% of her hits there,
  against her 48.7% to 93.1%. It plays fewer Judgments that find Virtue
  ready: the replay refuses 9 to 19 of her Judgment presses, because the
  prayers she readied on the other units of those fights are not in it.
  The permanent fold had been making up for that. With the replay ending
  the shield where the rows broke it early, the six windows read 7.15%,
  against 6.34% folded. Held exactly as the rows had it (the shield put up
  and ended at its own rows, measured only), they read 6.67%. Her swings
  then read -3.8% a hit on Crabgantua, -6.7% on Princess Beeatrice and
  -8.8% on Prince Beelliams, where the fold showed -3.1%, +0.1% and
  -5.1%. So the swings carry a shortfall of their own, which the fold hid:
  the replay holds Ascendancy on 8.5% to 22.7% of her hits on those
  windows, against her 61% to 66%. Emsai's, Emsay's and Emsey's verifies
  do not change.
- **`bench verify` names a hit after the row it came with.** Three rules
  of the capture reader filed numbers of Emsai's 2026-11-28 dummy window
  under another skill:
  - **An attack's number and another's.** A number is an attack
    (`attack=1`) or it is not, and so is what a row deals: a row of the
    five attack types deals attacks only, and nothing else does but the one
    step the data flags BaseAttack (damage.mjs `hitAffinities`, `attacks`).
    A swing's number had taken Slam's hit row at its instant (an Ice Smash
    644 and a base attack's 199 filed under Slam, whose hits are 168-202),
    and a strike's number a base attack's row (83 among swings of 128-308).
  - **Two numbers at one instant.** The cast's own number comes first and
    what stood beside it after, whatever order the client wrote their hit
    rows in. The oldest row took the first number: Glacial Sash's 479 went
    to Slam's area and the area's 63 to Glacial Sash, and so with Raging
    Smash's 336 and the area's 53, and Freezing Blast's 630 and the
    passive's 58. The first number of a group now takes the row of the cast
    it falls in.
  - **A step's own hit row.** A number its step row names takes the step's
    hit row, up to 10 ms behind it, as a step a script plays at once
    already did. Left unused, Energy Accumulation's took Raging Smash's 349
    40 ms later, and Raging Smash took a tornado pass's 996.

  On build 26954612 (snapshot 18), per-hit error weighed by hits and the
  rate error of the lines weighed by their damage:

  | | per-hit | line rate | net rate |
  | --- | --- | --- | --- |
  | Emsai (#18) | 8.46% to 8.12% | 12.86% to 12.15% | -5.6%, unchanged |
  | Emsey (Crabgantua) | 3.57% to 3.06% | 15.13% to 14.96% | +2.7%, unchanged |

  Slam's area goes from -17.0% to +7.6% a hit (its ordinary hits -23.6% to
  +4.2%), Slam's ordinary hits from -9.9% to +0.6%, Glacial Sash's from
  +9.9% to +1.2%, Raging Smash's critical hits from -7.7% to -1.8%, and
  Energy Accumulation's ordinary hits from -25.3% to -13.6%. Freezing
  Blast goes the other way, -20.7% to -26.0%: its 630 is its own, and the
  fight does not play the Glacial Sash buff that doubles it. Emsey's base
  attacks go from -1.0..-4.5% to -1.2..+1.3% a hit. Emsay's and Emsei's
  verifies do not change.
- **The Warrior earns the Rage her rows say.** Every press row carries the
  Rage the hero held, and between Emsai's presses of 2026-11-28 she earned
  487 where the replay earned 430, so it refused Raging Smash six times
  with its cooldown ready. Two incomes were short:
  - **Seasoned Soldier pays on every Physical critical strike.** Its
    `onInflictDamage` gives 1 Rage when `hit.isPhysical && hit.critical`.
    The fight paid it once a press or a swing at the crit chance, whatever
    the cast's root or count of hits, so Raging Smash (a class cast) and
    Energy Accumulation's strikes paid nothing and Freezing Blast (all
    Magic) paid. It is now paid where the fight books each hit, on the
    cast's expected Physical crits (damage.mjs `physicalCrits`, a tick that
    can crit among them). The rows hold 60 such crits; the replay paid
    38.6 Rage for them, and pays 61.3.
  - **Berserk's status pays its own Rage.** Its `onInflictHit` is the Rage
    passive's line again: +1 on the first hit of a swing, a finisher or a
    weapon skill, not the signature's. The row carries no RageGainFactor
    affix any more, and the income was read nowhere. A self-buff a class
    cast puts up now has its script's income read, paid while it stands
    (`whileStatus`). The rows hold 19 such first hits under her two
    Berserks; the replay pays 22.5.

  The replay earns 471 Rage between the presses against 487. On Emsai's
  window (snapshot 18), with the naming above:

  | | per-hit | line rate | net rate | refused |
  | --- | --- | --- | --- | --- |
  | before | 8.12% | 12.15% | -5.6% | 11 |
  | now | 8.08% | 9.94% | -2.5% | 7 |

  Raging Smash is refused twice where it was six times, and its rate goes
  from -16.0% to -7.3%. Freezing Blast's rate goes from -6.7% to -3.3%,
  Glacial Sash's from -18.5% to -16.5%. Emsay's, Emsey's and Emsei's
  verifies do not change.
- **Glacial Sash's buff doubles the next Freezing Blast.** Glacial Sash
  plays its Buff step on its first hit at `vars.chance` (0.5), and the step
  lays a status whose `onUseSkill` adds `vars.damage` (1) to the context of
  a press of Freezing Blast and whose `onSkillProc` stops it there. Nothing
  read it, and nothing said so. It is now a register one named skill spends
  (skills.mjs `namedSpendRegisters`): the armer's roll arms it, the next
  Freezing Blast alone spends it for its amount in the cast's dmgMult
  bracket, and it runs out with the status's 10 s. In a replay the hero's
  own status rows arm and end it, not the roll. On Emsai's 2026-11-28
  window 7 of her 15 Freezing Blasts found it (630-703 against 287-410),
  each the first after a Glacial Sash whose Buff step the rows logged.
  Freezing Blast goes from -24.8% to +7.5% a hit (its ordinary hits -24.4%
  to +8.0%: two of the seven buffed casts crit, which the mix of the
  ordinary half does not hold), and Emsai's per-hit error from 8.08% to
  7.54%; the line rate (9.94%) does not move, nor does any other line.
  Emsay's, Emsey's and Emsei's verifies do not change.
- **A reset on a roll is read off the replay's own presses.** From rank 3
  Freezing Blast resets Glacial Sash at `vars.chance` (0.5), and no row
  says when it did. The replay rolled it on each timeline, so six of
  Emsai's Glacial Sashes of 2026-11-28 were refused on half the timelines
  each, every one 9 to 13 s short of its 15 s cooldown and each after a
  Freezing Blast: the game had taken the press, so the reset had come. A
  plain reset at a chance, of a skill the replay presses, is now not rolled
  there. An event that would roll it while its target cools leaves it owed,
  and the target's next recorded press, found not ready, takes it; a press
  of the target spends what was owed (sim.mjs `pressReads`). A free fight
  rolls it as before. On Emsai's window:

  | | per-hit | line rate | net rate | refused |
  | --- | --- | --- | --- | --- |
  | before | 7.54% | 9.94% | -0.3% | 7 |
  | now | 7.62% | 8.91% | +1.0% | 2 |

  Glacial Sash's rate goes from -16.5% to 0.0%, and its per-hit from +17.2%
  to +15.3% (its ordinary hits +2.1% to +0.8%). Freezing Blast's one
  refusal goes too. The per-hit error rises by 0.08: Energy Accumulation's
  strikes read 1.3% lower a hit (-17.3% to -18.5%, 57 hits) with the
  presses played after the accepted Glacial Sashes. Emsay's, Emsey's and
  Emsei's verifies do not change.
- **A replay hands Combat Focus's seconds back where its counter's rows
  say.** Combat Focus writes the Rage spent into a status of the hero's
  (`setStatus(owner, Combat_Focus_AccumStatus, accum)`), and the status
  goes off where the count drops past 30: the hand-back of 1 s to every
  active skill. A replay whose rows hold that status now hands back there
  and keeps no count of its own. Its own count ran a Raging Smash out of
  step on the timelines where one was refused or played late, and every
  hand-back after it with it. On Emsai's 2026-11-28 window the counter went
  off 16 times; on one timeline the replay's gave two of the three between
  her Electrified Grounds at 61.3 s and 78.9 s, and two of three after the
  one at 99.9 s:

  | | per-hit | line rate | net rate |
  | --- | --- | --- | --- |
  | before | 7.62% | 8.91% | +1.0% |
  | now | 6.98% | 7.30% | +2.4% |

  Energy Accumulation goes from -18.5% to -14.3% a hit and from -20.6% to
  -15.8% in rate, Steel Storm's passes from -16.5% to -11.5% in rate,
  Electrified Ground from -21.7% to -16.7%, and Freezing Blast's rate from
  -3.3% to 0.0%. Emsay's, Emsey's and Emsei's verifies do not change.
- **Blizzard fires its Ice Stakes and its Frost Pillar.** Winterwaker's
  finisher lays an Ice Stake on each critical hit of your weapon skills, up
  to the stack's cap (5, 10 from rank 2). Its ShootShards step fires every
  one held. From rank 3, each 15 fired lay a Frost Pillar, fired by the
  next Blizzard. Both steps were named "not read" and priced at nothing.
  The script's shape is read whole (skills.mjs `shardBanksOf`). The fight
  lays the expected crits of each weapon-skill event and fires them where
  the chain plays the finisher. Each stake is priced at the foe's state
  then, with Chain Strike where it strikes the finisher: a stake is a hit of
  the finisher's own step, so `hit.skill.isBaseAttack()` holds for it.
  - On Emsay's 2026-11-28 rows, 117 stacks were added, each in the
    millisecond of a weapon skill's crit. None came from the Snowballs' 205
    crits or the finisher's own.
  - Her 17 releases held 2 to 10 stakes, and each was followed by as many
    stake hits where the bolts hit the dummy.
  - Each Frost Pillar laid at a release was fired by the next one.
  - Stakes read 0.918 of a bolt on their crits, against 0.909 for
    0.3 / 0.33 x WeaponPower.

  Her replayed window now prices 109 stakes over 41 finishers against the
  107 she released over 19. The ordinary stake reads 97.8 against 99.8 and
  the critical one 182.2 against 186.3. The model goes from 1253.9 to
  1305.1 a second against 1413.6 (-11.3% to -7.7%), and her own model fight
  from 1503.5 to 1572.2. The pillar's crit is not read: all 5 of hers
  critted, and it rolls the sheet's chance. Blizzard's row still over-counts
  because the replay swings 41 finishers where she swung 19, so its RATE
  reads +81.9%. Emsai's, Emsey's and Emsei's verifies do not change.
- **A projectile's number is named by its own projectile row.** The client
  writes a `proj_hit` row just after a projectile's number, before the next
  number of that source on that target. On the 2026-11-28 rows that holds
  for 5 248 of Shadow Blades' 5 263 rows, 1 932 of the conduit's 1 934 and
  all 288 of Blizzard's. A projectile's hit rows come 20-35 ms earlier
  (the conduit writes two), and the reader took the oldest unused hit row
  first. So on Emsay's window Ice Lance's crit took the conduit's row from
  20 ms before it, and the conduit's number took Ice Lance's. The conduit
  then read 232.8 a crit (its own are 128-142), and Ice Lance 198.4 an
  ordinary hit against its 165-466. The conduit's spare row and the
  Snowballs' spare rows named Frozen Orb's, Snow Dance's and the base
  attacks' numbers.
  - A `proj_hit` row just after a number now names it first, and the
    projectile's own hit row is spent with it.
  - A hit row of a row whose every Damage lands only from a projectile (a
    Projectile step's own effects, or a step played on ProjectileHit) names
    nothing (damage.mjs hitAffinities `projectile`). This applies once the
    capture writes that projectile's rows. A capture without them reads as
    before.

  Emsay's replayed window goes from per-hit 4 / 8 / 4 to 9 / 7 / 0, and its
  hit-size share of the gap from -1.4% to +1.1%. Every number now has a
  line. Per-hit, model against live:
  - Ice Lance: +20.7% to +2.3%.
  - the conduit: -18.4% to +3.1%.
  - the Snowballs: -6.2% to -0.7%.
  - the first base attack: -18.5% to -0.7%.

  On Emsey's Crabgantua fight, 69 attack-0 numbers that her combo's spare
  hit rows had named move to Shadow Blades. The combo's only damage is a
  Mono step, so every number it deals is an attack. Where one blade's hit
  row and its proj_hit had named two numbers, the second (30 of them) now
  goes to the poison's clock. No line's figure moves by more than 1.8
  points. Emsai's and Emsei's verifies do not change.
- **Blizzard casts its four frost bolts.** Its MainProjectiles step is a
  Projectile step that carries its own Damage effect and generates four
  projectiles. The bench read a projectile count only for a step that lands
  on ProjectileHit, so the finisher was priced as one bolt. A Projectile
  step with its own effects now lands once per projectile it generates when
  its base seeks the target: MissileHoming follows its target for its whole
  life (`followTime` -1) and passes through everything else
  (IgnoreNonTarget). Blades Maelstrom's fifteen kunais fly straight
  (MissileStraight) and stay one hit at one target. On Emsay's dummy rows
  of 2026-11-28 the step landed 15 bursts of 4. Her replayed window's
  Blizzard RATE goes from -72.9% to +8.4%, and her model from 1180.6 to
  1253.9 a second against 1413.6 (-16.5% to -11.3%). Ice Stakes (82 hits)
  and Frost Pillars (5) were left unpriced here; the entry above prices
  them. The replay also swings more
  finishers than she did (about 41 against 19 in 300 s), so the line's
  rate agreement is partly those two cancelling. Emsai's, Emsey's and
  Emsei's verifies do not change.
- **Judgment's Alacrity is played, and Judgment waits for its three
  prayers.** The rune's script counts the charged prayers in Judgment's
  onRegUpdate and gives Judgment 2 s back for each one gained. The bench
  said it declared only a description. In the fight a prayer Judgment
  fires is a window its own condition opens: a finisher for Smite, a
  main-hand weapon skill for Life, an arsenal one for Virtue. So a prayer
  readied is one of those windows opening, and Judgment's cooldown takes the
  time back there (`prayerReadyGiftOf`, `on: 'prayer-ready'`).
  - Pressed as soon as its cooldown came back, Judgment released 35 times
    in 200 s with 3 entries of Ascendancy.
  - On Emsei's rows of 2026-11-28, 59 of her 61 releases on Crabgantua
    were of three prayers, and 43 of her 44 on Cleodora. So a releaser that
    takes its time back this way now waits for the count its state rides,
    as one with a reset on entering it already did.
  - Her model fight now holds Ascendancy on 72.5% of its time. Her
    Crabgantua window held it on 71.4% of its hits, where the fight held it
    on 43.8%.

  Replaying her Crabgantua window, 221 of 279 presses are found ready, with
  5 Judgments refused where 23 were. Its per-hit lines go from 4 / 7 / 4 to
  2 / 12 / 1. In her own model fight they go from 3 / 12 / 0 to 7 / 6 / 2
  on Crabgantua, and from 2 / 11 / 2 to 3 / 5 / 7 on Cleodora. The
  remaining misses are lines she pressed mostly outside Ascendancy: Hive's
  Sunder 25 of 38 presses, Radiant Verdict 9 of 13. Emsai's, Emsay's and
  Emsey's verifies do not change.
- **What a talent does on another row's hits is done where that row's line
  fires.** Three of Emsei's talents act on the hits of a row the fight plays
  as a line of its own, and none was played: a triggered line carried no
  status and gave no time.
  - Melting Faith lays -8% Armor and MagicArmor for 10 s on the enemy each
    Sunlight hit lands on.
  - Ascendant Blame lays +4% damage taken for 8 s on 25% of Luminescent
    Cleave's chain hits.
  - Swift Justice takes 1 s off every weapon skill each time Sunlight deals
    damage.

  Each talent's own hook is read (`hitRidersOf`) and done where the line it
  names fires, at that fire's share and roll. On Emsei's rows of 2026-11-28,
  729 ordinary swings fitted on what stood at each read x1.030 with Melting
  Faith on the target and x1.040 with Ascendant Blame. On Crabgantua her
  per-hit lines go from 4 match / 7 close / 4 miss to 3 / 12 / 0, the swings
  from -10.9%, -7.8% and -12.8% to -5.7%, -2.4% and -7.6%, and Purging
  Strikes from -11.7% to -4.6%. On Cleodora they go from 8 / 5 / 2 to
  2 / 11 / 2: that window held Ascendant Blame on 21% of its hits, where
  Crabgantua's held it on 38%. Emsai's and Emsay's verifies do not change.
- **Void Fangs' throws are presses of their own.** Each press of the key
  while the counter stands is a use of the Shoot: its own span, its own
  0.5 s cooldown, one fang. On Emsey's rows of 2026-11-28 every throw is a
  press row (1 297 beside 467 presses of Void Fangs), and she throws them
  between Infernal Plunges. Each fang's hit lays the Chaos Mark the next
  Plunge spends for its cooldown. The fight threw all three straight after
  the press, so it marked once, never lit Chaotic Flames (a third Plunge
  inside five seconds), and lost the Combo Point a change of skill earns.
  Now the press deals nothing and opens a recast of one use a fang, inside
  the counter's 8 s. The fang is priced on each throw, under Void Fangs'
  own row, which the log names, and the mark is the throw's. The replay
  plays each throw where she pressed it. On the dummy it replays 22 of her
  25 presses (13 before), refuses no Plunge (3 before), and her Finisher's
  ordinary hit reads -0.3% (it read -19.7%): the pool holds the five
  points her throws earned. The free fight chooses the order itself, and
  on Crabgantua it still throws all three at once while Plunge is cooling
  down: 803.4 a second (777.9 before), the Finisher from -26.3% to -18.9%
  as the change of skill pays its point, Void Fangs from -2.0% to +0.6%.
  Held for a ready Plunge, a throw lights Chaotic Flames (32.4 hits in
  200 s at 56.6; the window's 51.3) and the fight deals 815.0 (+1.4%):
  the order is the rotation's to find, and Chaotic Flames stays MISSING
  in the free fight. Emsai's and Emsay's verifies do
  not change by a digit.
- **A MISSING row of a step the model refuses says why, beside its share.**
  The plan names every step it leaves out and why. Toxic Miasmas
  explodes when an enemy carrying Lethal Poison dies, and the one-target
  fight produces no such death, so its 181 hits on Crabgantua (1.1% of
  Emsey's damage) were as silent as a hole the model does not know of.
  Such a row stays MISSING and the ledger now prints the reason with its
  share. A status the rotation prices as a dot where its fight plays it is
  not one it leaves out, and says nothing.
- **The ledger says how many Combo Points a window's Finishers spent.** The
  probe writes Rage and Spark on a press row and no Combo Point. A status
  the spender lays at a chance per point spent says it on average: Acidic
  Splatter's poison came up on 1 008 of Emsey's 1 062 Finishers at 20% a
  point, so they spent at least 4.7 points each. The ledger prints that
  beside what the model's Finisher found: 2.7 in the free fight on
  Crabgantua, 5.0 in the dummy's replay. The pool holds 5 in data
  (Rogue_ComboMax, 6 only with Combo Ruler).

- **A step a cast plays on a roll counts as that share of a hit.** A step
  the cast's own script plays at a chance is folded into the cast at that
  chance. Its damage was folded at the chance, but each one still counted
  as a whole hit. Void Fangs' rank-3 splash (30% a fang) made every throw
  two hits, so the line's figure for one hit read two thirds of a fang. On
  Emsey's rows of 2026-11-28 the fang read -33.1% on the dummy and -36.1%
  on Crabgantua; it now reads +2.7% and -2.0%. A press is now 1.3 hits a
  fang. Emsai's and Emsay's verifies do not change by a digit.
- **Gash's bonus stands on the Rogue while a Gash of hers holds its cap.**
  From rank 3 Sharpen Fangs' onUpdate keeps Gash (the buff: +10
  ArmorPenetration) on its owner while any Gash she laid is max-stacked,
  and takes it off when none is. The bench now reads that shape, whole or
  not at all. The fight puts the buff up on the application that fills the
  cap, and keeps it until that Gash runs out. A status's stacks never fall
  before it ends. On Emsey's Crabgantua rows the buff stood on 48.5% of her
  hits. With it, her direct hits gain 1-3%: Infernal Plunge goes from
  -6.8% to -4.7%, base attacks from -10.8% to -8.3%, and Shadow Blades
  from -4.6% to -2.2%.
- **Knives Tempest deals its damage again, and lays its Shred.** Build
  26790459 moved its damage into an Area step that its script plays.
  Its Trigger, a Visuals step `on: CastEnd`, starts, and onStep plays the
  Area at the caster. The bench refused it as "an event this fight does
  not produce", so the press dealt nothing and laid no Shred (-20%
  Armor). Every step a skill starts is handed to its script's onStep:
  SkillStep.start@48481 op 36 calls the skill's onStartStep (proto 76),
  and BaseSkill.onStartStep@12162 op 4 calls script.onStep (proto 10). So
  a step that onStep plays, gated on a step the cast plays at Start or
  CastEnd, is played once a cast. Emsey pressed it 312 times on
  2026-11-28 and the log holds 300 Area steps. Her line now reads -4.8%
  against 218 hits that were MISSING, and her coverage on Crabgantua goes
  from 94.7% to 95.9%.
- **Death Mark's mark is read in the spelling build 26790459 gave its
  guard.** The mark's onReceiveDamageEval went from
  `dmg.sourceObject == status.instigator` to
  `dmg.sourceObject == sourceObject`. A status script's bare
  `sourceObject` is the same unit: SkillScript.get_sourceObject@38770
  returns its skill's getSourceObject (proto 57), and a Status answers
  with its instigator (Status.getSourceObject@12240). The bench read only
  the old spelling, so the mark was nothing and Death Mark left the
  rotation. On Emsey's Crabgantua rows it stood on 52% of her hits. (Half
  of its status_on rows name the target `#-1`, its later rows the real
  instance.) With it read, Infernal Plunge goes from -9.2% to -4.7% per
  hit, base attacks from -12.8% to -8.3%, Envenom from -9.7% to -4.6%,
  Shadow Blades from -8.6% to -2.2% and Shadowstep from -3.4% to +1.2%.
- **A row that deals nothing names no number in a capture; a hit row
  names one number of each damage type its step deals; and a status a
  damage hook lays names the number it rode.** Three rows at one
  millisecond named the wrong number on Emsey's Crabgantua fights of
  2026-11-28:
  - Acidic Splatter's Area carries no effect; the poison it lays does the
    damage. Its step and hit rows took the Finisher's own number, whose
    hit row comes up to 10 ms after it. They also took the Lethal Poison
    blast beside it: 626 numbers, 5.9% of her damage, MISSING under a row
    the model has no line for. A row whose steps deal nothing, and which
    reaches nothing that could (`stepGlobal`, a SkillObject, a Summon,
    `applyDamage`, a step played on another skill), no longer names one.
  - The blast has no row of its own, and it went under the presses it
    fell in. Venom Infusion's hook (`onInflictDamage`, guarded
    `dmg.skillId == Skill.Rogue_Talent_LethalPoison_Status`) lays its
    stack on the target as the blast is worked out, so the stack's row
    comes up in front of the blast. A status that such a hook alone lays,
    guarded by one skill's id, now names the number behind it after that
    skill (`hitAffinities().marks`): 926 blasts at a mean of 465.5, where
    the line held 47.
  - Demonic Bite's one step deals a Physical and a Magic effect: two
    numbers under one hit row. The second went unnamed, 367 numbers at a
    mean of 91. A row whose one step deals two damage types now names one
    number of each.

  Emsey's coverage on Crabgantua goes from 87.0% to 94.7%. Lines that took
  the wrong numbers now read close to the model: Shadowstep from -48.2% to
  -9.1%, Shadow Blades from -23.6% to -10.9%, Lethal Poison's blast from
  +49.7% to +6.8%, and Demonic Bite from -13.1% to -9.4%. On the dummy it
  goes from 94.3% to 100.0%. Emsai's, Emsay's and Emsei's verifies do not
  change by a digit.
- **Another player's rows on the hero's target count only while the hero
  is fighting that instance.** `verify` names the other players who hit the
  same target inside the window, since what they put on it was there for
  the hero's hits too. It counted every row on an instance the hero hit
  anywhere in the window. A window left open to the end of the log took in
  an instance id the game had handed out again hours later: on Emsei's
  Crabgantua window of 2026-11-28 it said "1 567 hits by 1 other player
  ... (Emsey 1567)", all of them the next character of the same owner on
  Crabgantua#1 and its fellows. A row counts now only inside a stretch of
  the hero's own rows on that instance, or within 30 s of one: a gap of
  more than 30 s ends a stretch (the break the time in play is taken on).
  Emsei's windows name no other player, and nothing else in them moves.
- **`verify` reads the class off what a capture snapshot holds.** A
  level-35 snapshot of 2026-11-28 carries the character's talents and
  slotted runes, but the character had no modkit rune list. So `verify`
  stopped with "no rune list to name the class - pass --class", though every
  talent Emsei held was a Priest's and every rune a Priest skill's (Emsey's
  the Rogue's). The class is now the one the snapshot's own rows name, by
  the data: the trees its talents are nodes of, and the class skills whose
  runes it has slotted (`classFromSnapshot`). The dump's rune list is asked
  only where they name none. A snapshot whose rows name two classes is
  refused with both named. Emsei's and Emsey's windows read the same with
  and without `--class`.
- **Piercing Light's armour ignore is taken off Sunlight's hits.** Its
  script writes `dmg.magicArmorIgnore += vars.damage` for Sunlight's hits
  alone: 50%, and 100% at rank 2. The profile read it, but the category
  router takes no clause scoped to one row, so it was said and not played.
  It is now carried to the row it names, as a weapon passive's is, and
  `mitigate` takes it off that row's hits and no other's. Once its numbers
  were no longer Purging Strikes' (the entry on a step a script plays at
  once), Sunlight read 26% short on Emsei's Crabgantua fights of 2026-11-28
  (rank 2): 120.2 an ordinary hit against a logged 160.9 on 76. It now
  reads 160.3, and 170.5 a hit
  against 173.7 overall; on Cleodora 170.5 against 169.1. Emsai's and
  Emsay's verifies do not change.
- **Luminescent Cleave's chain is played.** It was read and not played,
  and on Emsei's Crabgantua fights of 2026-11-28 it was 5.3% of her damage,
  with no line. Its script sets off the chain on every hit of a combo
  finisher while Ascendancy stands. It also does so on a base attack, at
  Radiant Annihilation's chance where that node is held (25% at rank 2).
  The chain hits for 80% of that hit as it landed, first on the enemy hit,
  then on up to 2 more within 15. The rows agree: 84 of 304 base attacks
  under Ascendancy set it off on Crabgantua, 71 of 71 finishers, and none
  outside it. The fight now pays each such hit its share
  (`swingChainOf`). The chain's own hit is priced at the build's rest,
  with what stands on the target. Its context's bracket is a server-only
  stub here, so this was measured on the rows. Held to the swing that set
  it off, the chain's first number reads 0.8 x the swing x her resting
  bracket (1.0497) x the target's Magic reduction, to +0.6% on both bosses
  (77 ordinary chains of swings of 60 or more). It does not move with
  Blessing of Fervor or Crusader standing on her: x1.035 and x1.034 with
  them, x1.041 without. Coverage goes from 94.3% to 99.5% on Crabgantua and
  from 93.9% to 99.8% on Cleodora. The chain reads 65.1 a hit against 71.1
  on Crabgantua, as short as the swings it is a share of, and 65.1 against
  61.4 on Cleodora. Ascendant Blame, which rides the chain's hits, still
  lays nothing, and says so. Emsai's and Emsay's verifies do not change.
- **A number at the instant of a step a script plays at once is that
  step's, before a hit row another number left.** A talent's or a status's
  step played straight from its hook lands its number at its step row's
  instant, and the client's hit row for it comes 0-10 ms after the number:
  on Emsei's rows of 2026-11-28, 691 of Purging Strikes' 789 within 3 ms
  and 96 more within 10. That is past the hit-row window, so the number fell
  to the next signal. Sometimes that was a hit row another skill's number
  had left unused 20 ms earlier: Swirling Embers' tick took Purging
  Strikes' 36, and Purging Strikes took the tick's 152. Sometimes it was
  the Light Chain's step row at the same instant. Which steps land at once
  is read from each row's script (`playStep` or `chainStep` in a hook, not
  from onStep and not inside a wait) and from each step's own Damage
  effects, so a Trigger that deals nothing names nothing. Such a step's row
  now names the number at its instant first, and its own hit row goes with
  it. A chain lands at once only on the unit it starts from
  (SkillScript.chainStep@39038 op 146); its links come from a wait
  (op 174), 37-39 ms after their rows, and keep their hit rows. So does
  Sunlight's Damage, played from onStep, 29-38 ms after its row. On
  Crabgantua, Purging Strikes read 50.5 a hit with 39 of its 359 numbers
  over 120; it now reads 37.3, inside its band of 25-40 (44-60 critical).
  Sunlight read 125.7, 28 of its 86 numbers Purging Strikes'; it now reads
  173.7. Emsey's Envenom had 108 of its 3 606 ordinary numbers outside
  50-100; it now has 1 of 3 514. Coverage moves by less than 0.3% for both.
  Emsai's and Emsay's verifies do not change by a digit.
- **A damage-over-time tick that lands during a press is named after its
  own status, by the status's clock.** On build 26954612 a hit's own row
  names no skill, and a tick has no hit row at all. So a poison's tick that
  fell inside a press went under that press: on Emsey's Crabgantua fights
  of 2026-11-28, Void Fangs' channel took 3 874 numbers of every damage
  type, 13.6% of her damage, and the Finisher, Infernal Plunge, Knives
  Tempest and the dash took more. Each looping status now ticks on the
  period its data gives (`props.loop.tick`) from the row that laid it. The
  first tick comes up to 150 ms early: 4 108 of 5 094 first ticks of her
  2 s poisons came 75-100 ms ahead of the row plus the period. Each tick
  then sets the clock again, and a refresh that restarts the loop moves it.
  A number due on such a clock is that status's tick. Emsey's coverage on
  Crabgantua goes from 72.7% to 87.0%, and the poisons' own hits now read
  within 2-6% of the model. Emsei's goes from 93.5% to 94.1%. Emsai's and
  Emsay's verifies do not change by a digit.
- **What a closure captures no longer makes a cited function read as
  rewritten.** A closure keeps its captured values in an enum with no name
  of its own, and the bytecode names it by the first string of its table:
  "String" up to build 26790459, "" on 26954612. So `bench update` read
  every cited function that holds one as CHANGED across that patch. Both
  body shapes now name such an enum by what it holds: its constructors in
  order, each with its parameter types. An enum the source declares keeps
  its name, so a constructor it gains still moves no body that only holds
  it. Of the cited functions on both builds, those whose body shape differs
  between 26790459 and 26954612 went from 51 to 26, and those whose listing
  differs from 41 to 16. Between 25632706 and 26790459 nothing moved.
  - These are the rules of listing version 4, now recorded beside both
    shapes.
  - A record made before is compared by its own rules, never SAME or
    RECOMPILED by the new ones. With `--against <install>`, a record is
    re-derived from that install where it holds the accepted body. Without
    it, the record is compared by names, and a CHANGED over a nameless
    enum says it may be the names alone.
  - Against the committed fingerprint, `--against` the 26790459 copy turns
    15 CHANGED citations into SAME and 3 into RECOMPILED.
  - Listings kept in `.cache/` by version 3 are compared with nothing
    until the next `--accept`.
- **A reset in the pressed skill's own `onProc` is a reset on each press.**
  The game raises `onProc` on the used skill's script once a use, as it
  does `onSkillProc` with an own-skill test; the bench named it an event
  the fight does not produce. Freezing Blast (Chasm-Carver) resets Glacial
  Sash there at rank 3, half the time, behind its rank test. On one Warrior
  fight the Glacial Sash presses the replay refused went from 6 to 3.
- `bench verify --replay` names the skill behind each press it refused as
  not ready or left outside the model's rotation.
- **Discipline's PhysicalMastery is half the MagicMastery.** The affix
  authors a value of 1 that the talent's script fills each regeneration tick
  from the owner's finished MagicMastery; the bench read the raw 1. The
  sheet now adds such a line after its first pass, from the attribute it is
  read off, and a dynamic affix of any other script shape is left out rather
  than read raw. A level-35 Mage's sheet matches the game on all twelve
  attributes it checks.
- `tools/bake-diff.mjs` takes a row's authored affixes (the starter
  weapons' +1 to +3) back out before comparing: the game's bake does not
  return them. On build 26954612's bake log it now reads 3,176 lines exact
  of 3,176.
- **Avalanche waits for its Ice Block stacks.** Its cast plays its area
  only at 4 stacks of Ice Block, and from rank 3 its eruption only at 6.
  Only blocking lays Ice Block. The script asks for the count through a
  function of its own, and the reader of a step a script plays did not
  follow it, so it played both steps on every cast. That reader now reads
  such a test with the function put back, as every other guard reader
  does, and refuses both steps, naming the count. At level 35 against a
  boss, a Warrior's Avalanche went from 4,927 to 2,403 at rank 1, and from
  6,417 (with 1,640 healed) to 3,130 at rank 3. A Priest's went from 4,833
  to 2,357 and from 6,338 to 3,092. No other weapon's line moved, and no
  talent's.
- **Mark of Ice and Touch of the Storm's stack are priced.** Glacial
  Fissure lays Mark of Ice, and the next finisher's hit consumes it for 1 x
  WeaponPower: one consume for each Glacial Fissure, 1,482 for a rank-1
  Warrior. Touch of the Storm's blades lay a stack each, and when they fill
  9 stacks (6 from rank 2) the stack deals 3 x WeaponPower: 5,182 for a
  rank-1 Rogue and 8,061 at rank 2. Neither had a line or a sentence
  before. The armour buff Mark of Ice also hands you from rank 3 is named on
  its line, not priced.
- **Nothing the build hands out goes unsaid.** Some rows carry damage, a
  heal or a shield, are reached from what the build holds, and had no line
  and no entry. That is a status a step or a script puts up, or a row a
  script starts. Each is now in the unscored list, with how it is reached
  in the script's own words: each hand-off, its hook and the tests in front
  of it. A shield is said as worth nothing against a foe that never
  attacks. The weapon survey of build 26954612 found eight such rows on six
  weapons:
  - Avalanche's shield;
  - Chaotic Flames;
  - the Chronicles of the First Bagon's mortars, burn, heal and shield;
  - Radiance's shield;
  - Heat Emission's shield.

  The same walk names a class skill's or a prayer's shield the same way. A
  step behind a rune or a rank the build lacks is not named. The area a
  Flamie casts is said to be worth nothing: its Burst sits on a step no
  script plays.
- **`bench verify` names a hit only after a skill that can deal its damage
  type.** A status's tick has no hit row of its own, so the oldest unused hit
  row before it took it: a Warrior's Raw bleed was filed under Rage Strike
  and the Katana's thrust, and a Magic weapon passive under Physical base
  attacks. Each logged number's affinity is now checked against the damage
  effects of the skill a signal would name it after, and a tick nothing else
  names goes to a status of the hero's own standing on that target that can
  deal its type. On one Warrior fight the bleed's line went from no rows to
  62 (its rate within 7%), and the share of damage with a model line from
  81.7% to 84.5%.
- **Ice Lance spends the Freezing Cold stacks on its target** (Winterwaker,
  build 26954612). Freezing Cold lays a stack on the target for every hit
  of a weapon skill but Ice Lance, up to 15. Ice Lance takes up to 10 of
  them, +20% each, and at 10 it always crits. Hand of Frost counts as 10
  taken and takes none. Freezing Cold's roll puts it up as it hands Ice
  Lance back. The bench had named both clauses "not read" and priced Ice
  Lance bare: 207 a hit, where Emsay's 2026-11-28 window logs 832 to 839
  on 59 of its 70 casts. The fight now keeps the count on the target and
  the register. It prices ten stacks at 837.7 and 831.4 in the window's
  two states, where the rows log 838 and 832 (the log rounds up), and
  each smaller count the window took within one of those two states. Ice
  Lance's own hits no longer hand Ice Lance back, as Freezing Cold's
  script leaves them out. The line says how many casts found Hand of Frost
  and how many stacks the rest took.
- **A two-aptitude piece pays three quarters of each primary, not half.**
  Since build 26790459 the data's `GearStats_BiAptitudesScale` (0.75) scales
  a primary line on an item naming two aptitudes, where every other line is
  still divided by the count; the bench halved it. Every such piece read its
  Strength, Dexterity, Intellect or Faith at two thirds of the game's: on the
  game's own bake log of build 26954612, 692 of 3,176 lines were off, and 4
  are now (the two starter weapons, already off before). A Warrior's sheet
  read Strength 158 where the game shows 202.
- **An area hits the same target again only after its wait.** Since build
  26790459 the data writes the wait as `{ cd, perArea }` instead of a
  number, and the bench compared the object as a number. So no area was
  thinned: Smite counted its fifteen ticks on one target, and the Katana's
  tornado counted twenty a cast. The wait is read as `AreaStep.canHitTarget`
  reads it.
- **An arsenal weapon's skills read their own weapon's WeaponPower.** A
  WeaponPower entry is priced off the item that grants the skill: its flat,
  and the mean of its own aptitudes' attributes. The bench priced every cast
  off the main hand's. So Stalagmite Ripper (Assassin and Wizard) behind
  Winterwaker (Wizard) read Intellect alone where the game reads the mean of
  Dexterity and Intellect. On Emsay's 2026-11-28 session Snow Dance's
  critical hit read 676.2 against 547.9 logged, and reads 547.9 now;
  Spinning Crescent's read 460.2 and reads 372.8, against 375.9. The
  Katana (Strength, Dexterity) behind Chasm-Carver (Strength, Intellect)
  read Intellect where the game reads Dexterity: Electrified Ground's
  2 x WeaponPower priced at 407.6 where it logs 369, and every Katana hit
  read 5 to 10% high. Its 33% per-hit excess on Emsai's window is now
  +2.4% on its ordinary hits; the rest is the die (none of its six hits
  crit) and where the replay's Havoc Reaper fell. Steel Storm and Energy
  Accumulation, which its Electrified Ground stacks, read the Katana's
  too, and so does a skill's tooltip. A weapon whose aptitudes'
  attributes are the main hand's prices as it did.
- **A press `bench verify`'s replay refuses as not ready still moves the
  Mage's chain counter.** The game took the press, and Chaincast counts
  every active-skill use. The replay let the other use counters hear such a
  press but not this one, so a replayed Mage's chain arms fell on other
  presses than the game's. A weapon skill the game had reset by taking an
  arm was then refused in turn. On Emsay's 2026-11-28 window the replay
  refused 78 presses of 293; it refuses 53, and Snow Dance's 13 refused of
  45 are 6.
- **A recorded press is refused only when no roll its cooldown could still
  hand back would have readied it.** The replay rolls its own cooldown cuts,
  and they can fall otherwise than the fight's did, so a press the game took
  was refused as not ready. `bench verify` lists each press taken on what
  the rolls could still give. Emsey's Void Fangs on her PTR Crabgantua
  window is refused 14 times where it was 35, and Emsei's Judgment once
  where it was three times.
- **Alacrity hands Judgment its 2 s on a prayer readied, and nowhere else.**
  A weapon skill's cast or hit handed them too.
- **A press made before a window's first fight goes to the fight that opens
  right after it**, within the break any press is held to. The replay of
  Emsey's first public Crabgantua window plays the Void Fangs, Death Mark
  and Urge to Kill she opened with, and refuses none of the 10 presses it
  refused in its first 11 s. A press the rows put just before a death, or
  before the turn to the next fight, keeps the cooldowns that death or turn
  hands back.
- **Void Fangs' throws end where the hero's rows take its counter off**, a
  death among them, and the key is the press's again: Emsey's PTR window
  refuses 10 Void Fangs where it refused 14 and 144 Infernal Plunges where
  it refused 152, and her second public window 18 presses where 25. Together
  with the entries above, the per-hit error of her three Crabgantua windows
  reads 1.96%, 1.63% and 2.28% where it read 2.11%, 1.84% and 2.51%.
- `tools/release.mjs` moves only the UI lockfile's own two version fields. A
  dependency that carried the old version number was moved with them.
- A Wink summary given alone was said to file its rows under the skill that
  started each hit; the first real one filed them under the ids that dealt
  them - a status's own, a pet's own skill - and the note, the report's
  heading and the docs now say so.
- `tools/inbox.mjs` shows every control, format (direction marks,
  zero-width and tag characters, the word joiner, the soft hyphen) and
  separator character of a file name or a manifest's text as `?`; it let
  the format characters other than the direction marks through.
- **A status a script hands its owner goes to the owner, whatever unit its
  guard tests, and a negated ally test is a foe's.** `!isAlly(hit.target)`
  read as "to an ally". Power-driven Current's Storm Mark now lands on the
  target and its Lightning Speed on the Mage. Hoarfrost's Biting Cold now
  lands on the foe. `addStatus`'s third argument is read as its count.
- **A step played from `onAreaElapsed` is played once for each area that
  ends**, whether it runs out or is removed. On 27062809 Mad bombing, a
  skill of Munster Chuck, explodes once for each of the 15 areas a cast
  lays; it was counted once a cast.
- `bench rotation --json` writes its file again: two calls named a skill
  wrongly, and it exited before writing.
- `sheet --json` and `rank --json` record `giveBackFights` beside the fights,
  so a saved build plays its timelines again.
- A talent sheet that holds Divine Aura without Ascendancy, its root, says
  the node gives nothing without Ascendant Crusader, as the fight prices
  it. It said +5 to both masteries while Ascendancy stands.

### Known issues

- **Frozen Orb's shorter reach is not priced.** On build 27147161 the
  orb's Ball strikes within 7 metres, not 20. The orb is set at the aim
  position and drifts forward at 2 metres a second for 6 seconds, so it
  leaves 7 metres of where it was set after 3.5 seconds. The fight does not
  follow the drift: it counts every tick of the orb on the target, as it
  did at 20 metres, where the whole 12-metre path stayed in reach. How many
  ticks a boss now takes depends on where the orb is set and how large the
  boss is, and no fight has been logged on this build yet. It is owed an
  in-game measurement in `model/worklog.json`.
- **How often a bouncing tornado passes its target is assumed.** The fight
  takes one pass for each chord: a diameter through the target, the
  caster at the ground's centre facing it. That is 0.75 passes a second,
  and half a pass after the ground ends. It is the most a tornado can pass
  a target that stands still, and where you and the target stand decides
  how much of it lands. The share measured on Emsai's sittings that log
  hit rows: 0.85 in the verify window (39 passes of 45.8), 0.75 and 0.88
  at two other dummies, 0.08 at a third.
- **Assumed on the Katana, not measured.** That you stand on Electrified
  Ground for all of its 10 s: Emsai did on each of her six. That the
  passive's onTryApplyKnockUp lays a stack for each hit that lifts: who
  raises the hook is server-only, and no capture holds the passive. That
  Tense Slash lays one on the ground. With the Katana in the main hand,
  that knock-up reading puts most of the passive's bolts at the cap.
  Emsai's 2026-11-28 window does not test it: every rise of the stacks
  there (30 of 30) is the ground's 2 s tick, and her arsenal holds the
  Katana's two weapon skills, not its passive. A dummy sitting with the
  Katana in the main hand, Steel Storm pressed with no ground down, would
  show it: a stack coming up at each tornado hit says the hook fires on a
  dummy.
- **Electrified Ground's sixth press is refused in Emsai's replay by 7 ms.**
  With Combat Focus's hand-backs where the rows put them, the ground of
  99.9 s comes back at 117.103 s and she pressed the next at 117.096 s.
  The replay pressed that one 42 ms late: Glacial Sash, pressed before it,
  holds the hero 0.555 s (its 0.53 s and a frame and a half), where she
  pressed the ground 0.513 s after it. That ground's ten strikes of 6 to 10
  stacks are then missing, which is most of what Energy Accumulation reads
  low: let the replay wait 50 ms for a press whose skill is about to come
  back, and it goes from -14.3% to +2.2% a hit and from -15.8% to +3.5% in
  rate (not done: a rule of the replay's, not the class's).
- **A pass that lands beside another skill's number can swap names with
  it.** A pass and another skill's hit can land within about 60 ms of each
  other, with one hit row between them. The row then goes to whichever
  number comes first. The counts stay right. On Emsai's window this
  happened twice: a Raging Smash 322 was filed as a pass and the pass's
  944 under Raging Smash, and the same at Electrified Ground's sixth press.
- **A modkit dump always makes a fight incomplete**: it carries no
  sockets, talents, skill picks, runes or weapon-skill ranks.
- **A Wink log never names its character's level**, so the level is never
  held against the sheet for one; and a Wink timeline without its summary
  names neither the class nor the party, so its fight is incomplete.
- A piece's instance `level` is not asked for: the format reads `0`,
  `null` and absent alike, so a missing level cannot be told from the
  row's own.
- **A search takes far longer.** An evaluation of the UI's default build
  costs about 0.44 s at 512 timelines, against 16 ms at 8. Pricing in
  stages keeps a search from costing that on every candidate. Even so,
  the UI's default search took 1,997 s on the machine it was measured on
  (55,730 evaluations: 11,483 raised to 64 and 7,740 to 512).
  `--give-back-fights` trades accuracy for time.
- **Radiant Verdict (Priest) reads 3.7% below the rolled fights at every
  count of timelines**: 494.65 a hit against 512.09, on the same casts and
  hits. That is 0.05% of the build. The rule behind the gap was not found.
- **Not read in the Enrage tree.** Stonewall Stance, Second Breath and
  Hardened Aegis answer a block or a hit, which the fight never raises.
  Indomitable Spirit's status is still folded into the sheet whole, not
  only while Enraged stands. One-handed Master's crit chance is paid on the
  base-attack chain and Slam only, not on a weapon skill's step flagged as
  an attack.
- **Slam's area reads 7 to 25 points further below the game** than the
  other lines of the same window, on its ordinary hits. The rule behind the
  gap was not found. On Emsai's 2026-11-28 window it was the capture's
  names: two of the area's hit rows took Glacial Sash's 479 and Raging
  Smash's 336, and with each number named after the row it came with
  (Fixed, above) its ordinary hits read +4.2%.
- **The sheet cannot be checked on a build-26954612 capture of probe v13**:
  its affix rows name no target. Its hits read 13 to 29% low on most lines
  of Emsai's and Emsay's windows, crits lower still. A v14 capture is what
  says which attributes the model's sheet lacks.
- **Assumed on the new trees, not measured.** Fulminating Mark's free
  conduit volley rests on two functions this client ships only as stubs.
  Spark-Link Resonance's Static Nova assumes the golem closes to its 6 m.
  Divine Aura's aura is laid only when Ascendancy is added while it stands.
  Luminescent Cleave is named, not priced. Thousand Blades' free Knives
  Tempest pays its Combo Point and spends no charge. Each line says so.
- **The golem's casts land more numbers in a replay than the rows name.**
  Played where its own rows end them, its bolts land 24% more hits than
  the reader names on the boss over Emsay's 33 windows of build 27121859,
  and its beam 8% more. A cast whose number no row names on the boss did
  not always miss: playing only the casts with a named number on the boss
  read every window 5 to 10% lower, so some of the golem's numbers are
  named to the Mage's own lines. Which ones was not traced.
- **Blazing Beam lands 11% more ticks in a replay than in the game**, now
  that a Beam she moved out of ends at its own row. What ends the rest
  early was not found.
- **The Mage's lines read up to 11% apart a hit.** Over Emsay's 33
  windows, with Yetiri's stun stood, the ordinary hit reads -3.5% on Spark
  Beam, -6.4% on the golem's bolt, -6.1% on its beam and -7.6% on the
  Spark Burn; +6.1% on Pyroclasm and +10.7% on the frost staff's combo
  attack. The conduit, Frozen Orb and Ice Lance read within 2.5%. What is
  missing was not found.
- **Emsay's Ice Lance was below rank 3 on her two Yeti windows.** Ice Lance
  crits for certain only at rank 3, on ten stacks spent or Hand of Frost.
  On Yetina she pressed it 39 times with Hand of Frost up and it crit on
  11 of its 61 hits; on Ratsar, a day later, on 92% of them. On Yetiri no
  Hand of Frost went up at all in 59 presses, so Freezing Cold was below
  rank 3 there too. The snapshot holds no weapon-skill rank, and the bench
  prices rank 3: Ice Lance reads +48.6% on Yetiri and +53.3% on Yetina.
- **Four of Emsay's 33 boss windows read more than 10% apart**: Munster
  Chuck's fifth +15.0%, Bagon King +12.1%, Egglektra's seventh -12.3% and
  fourteenth -11.5%. Reblochonk's second reads +8.8%, Ratsar +7.6%,
  Munster Chuck's first +7.3% and Yetina +6.6%. Ratsar's Sparkling Shield
  makes it Invulnerable for 11 s three times a window, yet the rows still
  log her hits on it at full value, so the shield is not what lifts it.
  Not traced.
- **Ice Lance finds Hand of Frost on fewer casts than in the game**: on
  about half of a replay of Emsay's 2026-11-28 window, where the rows show
  46 casts of 70. Snow Dance's two recasts lay 86 of the window's 290
  stacks and are not lines of the fight, so it rolls Hand of Frost less
  often. A cast's hits roll it at the press, not each at its own hit.
  Blizzard's Ice Stakes, which your weapon skills' critical hits store, are
  named and not priced.
- **Enraged stands less of a replayed fight than of the window's hits**:
  74 to 81% of the model's clock against 87 to 92% of the hits, with about
  as many applications. Every line it rides reads below the rows by that
  mix.
- **Snow Dance and its links land 13 to 19% less often in a replay than in
  the game.** On Emsay's 2026-11-28 window the replay refuses 6 of 45 Snow
  Dance presses as not ready, and with each the two links it would have
  opened. Mystic Empowerment, whose Cooldown Reduction shortens Snow Dance,
  stands 20% of the model's fight against 29% of the window's hits. One
  Snow Dance went off 0.4 s after another while its first link stood: the
  key was queued during the first cast, before the status came, and the
  fight answers that key with the link. The snowballs follow Spinning
  Crescent's throws, and the replay refuses 7 of its 28.
- **Ice-infused Blades is not priced.** Stalagmite Ripper's passive, held
  when the weapon is in the hand or the passive is one of the arsenal's two
  skills, puts up a stack for each weapon-skill use, and the next attack
  spends it for an extra hit. Circle of Cold resets Spinning Crescent and
  crits on that stack. The fight plays none of it: the stack is spent a
  frame after the hit, which the swing-rider reader does not follow. Emsay's
  2026-11-28 window holds the Ripper in the arsenal with its two weapon
  skills, so none of it is in that window.

## [0.6.0] - 2026-10-20

Real characters and real fights, from outside the bench: a character sheet
format any exporter can write and every build command reads; a combat log
format, with Wink's DPS Meter files read as the meter saves them, that
`bench verify` holds the model against; and a way for a player to send one
fight, and the build it was fought in, to the project with every name taken
out. Send uploads it to the project's folder on pCloud, where only the
maintainer can read it, and makes nothing public; the GitHub issue form
takes the same zip, in public, for whoever prefers it.

### Known issues

- **Anyone can upload to the project's folder.** The upload link's code
  ships in every copy of the bench, so anyone holding a copy can upload any
  file to the folder, and nothing tells a person from a program. The link
  takes 1,000 MiB in all, then answers that the folder is full; it has no
  file limit and no expiry, so a flood of small files is not stopped.
- **pCloud tells anyone holding the code the owner's e-mail address**: its
  `showuploadlink` answers without a login, and the answer carries it. The
  bench never asks; anyone else with a copy can.
- **A deletion is a request.** `bench submit --delete` and "Delete a
  submission I sent…" upload a request to the folder, and the maintainer
  carries it out when they next read the folder, not at once.
- **Old copies cannot be turned away** except by rotating the link (a new
  link, and a release that carries it): they then hear that the project's
  upload link is closed. pCloud cannot answer one version of the bench and
  not another.
- **Wink's `skill_use` is read as a press, unverified.** Wink writes one for
  every skill its character starts, automatic and child starts included;
  the bench takes one as a press when no other skill started it. Whether
  that matches the presses the bench's own probe records, and whether the
  two see the same hits, has not been checked side by side in game.
- A sheet's buffs and stats are printed and carried, and neither is priced
  nor compared. A rift recap is not read.

### Added

- **Character sheet v1** (`farever-character-sheet`): the format
  (`docs/CHARACTER-SHEET.md`), its JSON Schema and two examples, which the
  suite reads on every run. One rule for presence at every depth: a key
  that is absent is not recorded and left to the search, `null` or empty is
  recorded empty, and `unreadable` names what an exporter tried and failed
  to read. Every id is checked against the install; what the game would not
  allow is dropped with its reason, and an unknown key is named.
- **`--import <file>`** on every command that builds: a character sheet, a
  build the bench saved, a bare loadout or a modkit inventory dump, as the
  build to start from. What it recorded is held, what it left out is
  searched and named; a typed pin wins for what it names, and its
  weapon-skill rank is the default `--rank`.
- **`bench import <file>`**: what a sheet or a combat log says, as the bench
  reads it, with `--check` (exit 1 when anything was dropped, unknown or
  unreadable, or when the log reader names a problem) and `--json <out>`,
  which writes `{kind, sourceFormat, sheet, report}` - the version-1 sheet
  of what the file recorded, and the report - and is read back as that
  sheet by `--import` and `bench import`.
- **Combat log v1** (`farever-combat-log`: `docs/COMBAT-LOG.md`, a schema
  and an example): Wink's timeline layout and field names, a header with
  the start time, the character, the encounter and the build, and optional
  fields the bench can use - a hit's affinity, the target's level,
  `source.recordsPresses`, and the character's Rage and Spark on its
  presses and skill starts.
- **`bench verify --capture` reads a combat log**: a `farever-combat-log`,
  gzipped or not, or a Wink DPS Meter `<id>.json.timeline` with the
  `<id>.json` beside it, unchanged. Its whole span is the window, its
  character the default `--character`; a Veteran or Heroic header prices
  the target in that mode; the first skill start opens `--replay`'s fight
  (in a log that writes none, the first press or base-attack hit, and the
  replay line says which), and the Spark on the character's first press or
  skill start opens a Mage's - on a full gauge when the log carries none,
  and said. The ledger prints what the log's reader found as `log:` lines,
  and says when a log records no press of the character (the model then
  plays its own rotation); `--json` carries it all under `combatLog`
  (`problems`, `notes`, `presses`, `pressesDeclared`, `pools`, `gaugeNote`)
  and `replay.opensFrom`. `--import <sheet>` is the build; a modkit dump of
  the log's own character takes the class the log names. A Wink summary on
  its own is refused: totals, no row. `bin/capture.mjs` reads the same
  files.
- **`bench submit`**: one fight packed for the project - the build (a
  sheet, a saved build, or typed flags, sent as typed), the log and an
  optional note - as one zip of fixed entries, every record rebuilt from a
  field allowlist, other players' names removed (`Player <n>` in the log),
  the player's own made `Submitter` unless `--keep-name`, every uid
  renumbered, the log's text facts held to their shapes; a bundle in which
  a removed name turns up, whole or inside any value but the note, is
  refused. It prints what Send does with it and what the manual route makes
  public, and sends nothing without `--send`. `--zip [<file>]` saves it;
  `--send` writes the receipt before anything leaves (beside the zip, or in
  `.cache/submit-receipts/`), uploads the zip to the project's pCloud
  folder as `<id>.zip`, and completes the receipt when pCloud answers;
  `--receipt <file>` sends a bundle whose send was not answered again under
  its id, held to the SHA-256 the receipt names (if the first did arrive,
  the folder holds two identical copies and the maintainer drops one); and
  `--delete <receipt>` asks for a sent fight's deletion through this copy's
  own upload link only. The zip's `manifest.json` carries the SHA-256 of
  the receipt's delete token (`deleteTokenSha256`), never the token, so
  only the receipt's holder can make a valid request. The link is
  `UPLOAD_LINK` in `src/submit.mjs`; `FAREVER_BENCH_UPLOAD_LINK` replaces it
  (`none` or `off` switches Send off). `docs/SUBMITTING.md` is the player's
  account of it.
- UI: **Import** and **Send a fight** in the top band. Import, or a `.json`
  dropped on the window, loads a sheet into the editor and shows its
  report. Send a fight previews what Send does and the files, saves the
  zip, opens the issue form, sends, asks for a sent fight's deletion, and
  keeps a copy of every receipt. The build in the editor goes as its pins
  state it: what no pin holds is sent as not recorded, not as empty - by
  the same rule, and
  under the same label (`bench-editor`), as a build `bench submit` typed
  with flags; a piece's Prismatic flag goes with its infusion and never on
  its own, in both. A sheet imported into the editor and sent from there
  says of each piece only what its file said (`/api/import`'s `pieces`):
  a rarity or stars the file left out are not sent as the character's. A
  sheet file has *Its class* beside it, what `--class` is beside
  `--import`. What Send refuses, what a stated build is told (it wears
  nothing, no weapon, none of the log's weapons, or holds what nothing
  pins), the class a modkit dump takes from a log of its own character, and
  which report lines are warned of are `src/`'s (`sendRefusal`,
  `problemsOf`, `dumpClassFromLog`, and `warn` on the readers' report
  items): the CLI and the page decide and say them alike, each in its own
  words. Routes
  `POST /api/import` and `POST /api/submit/preview`,
  `/bundle`, `/send`, `/delete` and `/receipts` (`ui/API.md`).
- `tools/inbox.mjs` and `docs/INTAKE.md`, the maintainer's side: the
  upload link (making, limiting and rotating it), what arrives in the
  folder, and carrying out deletion requests. `node tools/inbox.mjs
  <folder> [--json]` reads a local copy of the folder and says, per
  submission id, the zip to keep, its duplicates and conflicts, and which
  deletion requests hold the right token - a request is kept, and looked
  at, while a zip of its id, or a folder, could not be read; it touches no
  network and deletes nothing.
- `.github/ISSUE_TEMPLATE/data-submission.yml`: the manual route, a form
  that takes the saved zip. Everything attached there is public.
- `src/lib/game.mjs` gains `steamBuildId`, the install's Steam build, which
  a submission's manifest names.

### Changed

- **The network statement has two cases.** The tool reaches the network
  when handed a questlog.gg link, and when the player sends a fight or asks
  for its deletion; nothing is sent without that click or flag. The suite
  holds the tree to exactly those two call sites.
- **The UI server's `/api/` guard.** A request must be addressed to this
  server by one of its own names (Host) and, from a browser, come from its
  own page (Origin); a POST must be `application/json`; another method is
  a 405; a body over its cap is drained and answered 413 with a sentence -
  40 MB for the two routes that take a file, 1 MB for the rest. On a
  `--host` beyond this machine, Send a fight is off.
- **A saved build holds its runes and talents.** The envelope that
  `optimize --json` and the UI's Save build write records the rune slots
  and the talent tree the run held, and `--build` holds them again instead
  of searching them anew.
- New refusals, each with its sentence: `--import` on a command that builds
  nothing, or beside `--build` or a questlog link; a combat log given where
  a build goes, and a modkit dump with nothing equipped; a combat log whose
  header names another class than the build's; `--send` with a sheet and a
  log of different classes (a `--class` beside a sheet that names its own
  class, naming the same, sends it - in the app, the same class chosen
  beside the file; a modkit dump or a stated build cannot; the UI turns
  Send off for such a bundle - and `bench verify` holds a sheet and a log
  to the same rule, so a dump read as the `--class` given is no longer
  priced against a log of another class); `--send` of a bundle built again
  from a receipt whose send pCloud confirmed, or one written for another
  upload link than this copy's (`--zip` and Save .zip still save it);
  `--delete` with a receipt from another upload link than this copy's; a
  `FAREVER_BENCH_UPLOAD_LINK` that is not a pCloud upload link;
  a `bench submit` flag on another command, and a flag `bench submit`
  would not read. A modkit dump beside a log of its own character takes the
  log's class only when its weapons fit it, in `bench verify` and
  `bench submit` alike; otherwise the class is asked, with why the log's
  was not taken.

## [0.5.0] - 2026-10-18

The September 30 update (Farever build 25782799, bytecode v6), end to end,
and the two hotfix builds that followed it (25933712 on 2026-10-14, 25959898
on 2026-10-15). The update went through `bench update` first on the public
test branch and then live; the pipeline was fixed where it fell short, every
rule the update moved was re-read on the new build, what it added was
implemented, on 2026-10-13 the game was measured on it for the first time,
and the model was then held against those rows one block of play at a time.
The hotfixes went through the same pipeline before any of it was accepted.
Every default number moves, on every class. What moved them is READ from the
new build; `bench audit` says, entry by entry, which of it the capture
measured (44 of its 121 entries are verified) and which is still an
assumption, with both numbers where the read and the rows disagree. The
capture is of build 25782799; nothing has been measured on either hotfix.

### Known issues

What the 2026-10-13 capture or the reads already show is off in this
version. Each one is an entry in `bench audit`, with both figures where the
read and the rows disagree.

- **Base attacks run 5-8% fast in rate.** In game the hero stands in a Free
  state for a frame before every link of the chain; the fight does not, so
  every line that rides the chain is over-rated by that much a second (per
  hit they agree).
- **Infusion sets have never been measured.** They are read from their
  scripts; no captured character wore one. Their own lines are 3-12% of
  each class's default build, and three of those builds also count Wet's
  +6% damage taken.
- **The Rogue's rate reads 4.8% high** over sixteen rotation steps, like
  for like, and Urge to Kill is in no number: the model's Finishers spend
  2.1 points where the capture's spent 4.1.
- **Domination's rank-3 bonus is averaged** over the share of the fight the
  foe is controlled, where the game pays it per hit (Raging Smash +5.5%,
  Tear Reality +4.9% in their own blocks).
- **The Raclette Pan's crit stacks are priced as read** (+0.5 CritChance
  each), and the one wearer measured did not show them: 16.1% critical at
  ten stacks against 21.7% priced.
- **The search can stop short.** The Warrior's default search settles at
  841.7 where its previous optimum still prices 846.3 on the same rows.
- **Read and not priced:** Spark Surge and the Spark Cube, six Mage talents,
  Expulse beyond one orb, Going With the Flow, Water Veil's heal. Each says
  so in `bench audit` and under `--verbose`.
- **Nothing is measured on the two hotfix builds**, and heroic targets are
  read from the client, not measured.

### Fixed

- The bytecode reader refused the new build outright: the update ships HashLink
  bytecode version 6, which adds one index per debug local (the op where its
  scope ends). The reader now accepts v2-v6 and still parses the whole file
  to exactly EOF.
- **Base attacks were priced by the previous build's rule**, which the update
  replaced: a swing now scales on the mean, over the weapon's aptitudes, of
  0.4 x the aptitude's budget + 0.6 x its attribute, where it was 0.4 x the
  SUM of the budgets plus the whole attribute. A dual-aptitude swing prices
  about 0.53x what it did and a single-aptitude one about 0.76x. Read on the
  new build and measured on four weapons on 2026-10-13: with each weapon in
  a chain block of its own, the ordinary swing reads within 3% of its price
  on fifteen of seventeen links; the two others are the Warrior's third
  (the model 4.1% over on 17 swings) and the Mage's second (6.6% over on 13).
- **Gear was offered at rarities it cannot have.** Only a weapon rolls its
  rarity; armour and jewellery keep their row's, and the update's Epic armour
  is a separate set of rows. The search no longer prices a Rare chest "as
  Epic", `--pin <gear>@Epic` is refused with the id of the row that is Epic,
  and a weapon's roll share is normalised the way the game draws it (a
  Rare-authored weapon at level 25: Rare 71.4%, Epic 27.1%, Legendary 1.4%).
- **Epic pieces were offered to characters who cannot have one.** Every Epic
  armour piece and trinket is made at the level cap, by a Heroic boss or a
  cache; below it they are not offered, and at it they are priced at item
  level 300, not at an authored level plus the rarity bonus.
- **The training dummy is not a zero-mitigation target any more.** Its row
  authors 40% armour on this build and it stands at level 1, so a level-25
  character gets 89.9% through. `--target dummy` is that unit; the new
  `--target none` mitigates nothing.
- **A unit's armour is one row, not a sum over its parents.** The target
  ladder read 12 to 18 points of mitigation too hard wherever a unit inherits
  a row and authors its own (`small` 43% for 25%, `big` 49% for 35%, `elite`
  52% for 40%), and bosses stood at fitted levels the logged levels
  contradict. A unit now stands at its row's level and resolves one row.
- **The Rogue's Finisher was priced twice** - its melee and its ranged step
  are one hit, chosen by what is in the main hand.
- **The Rogue's poison tree was priced at nothing**: Lethal Poison is applied
  by three doses of different kinds on this build, re-applying it deals a
  direct hit, and twelve talents ride it. All read and played in the fight;
  see Added.
- **The Mage's chain register was lost** on the new build (the talent's
  script reads another accessor), and a node held both as a talent point and
  from a sigil armed two chains. One chain, keyed to Chaincast's counter, and
  Chain Strike reaches the finisher.
- **Prayers fired on every combo finisher.** A prayer is readied by its own
  event and RELEASED by Judgment: the pre-patch capture shows 2,052 of one
  Priest's 2,060 Smite casts within 1.5s of a Judgment press.
- **Sunlight was worn on every press.** It is put up when a hit of a skill or
  a released prayer of yours lands on an ally (solo: on you), lasts 6s, and
  the first finisher spends it unless Solar Devotion is held.
- **A weapon whose row lists fewer chain links than its weapon class declares
  was padded with other rows.** Nothing on this build reads that length:
  Flame of Argol is one swing and its finisher, Twin Pillars of Justice three
  and its finisher. Read, not yet watched in game, and said on the weapon's
  line.
- **Brutal Frenzy's second strike** is rolled at a quarter for 0.63 of the
  hit now, not 15% of every attack for a fifth; the row was retuned and the
  reader followed it. The strike rolls again on its own hit, so a finisher
  is followed by a third of a strike on average (0.25 / 0.75), not a
  quarter: 42 strikes after 112 finishers in the 2026-10-13 rows, 0.375.
- **A pet's hit reached its owner through the wrong hook.** The build routes
  a summon's damage through proxy hooks: the Silhouette of Almaz's imp rider
  and charge feed, Mad Buzz and Swarmstrike Accord are read there.
- **A status tick took its wearer's Fervor, mastery and crit.** On this build
  the code reads the unit that APPLIED the status; `--tick-source carrier`
  keeps the previous build's rule.
- **A pool bleed that is not Raw** (Bonethrow's) takes the target's armour on
  each tick as well as on the hit that banked it.
- **An enchant in the arsenal weapon was priced, and does nothing.** The
  arsenal weapon hands out no skill from its sockets (read from the two
  gates in `Gear.getSkills` and `Weapon.canGiveSlotSkills`; a Rogue with
  Devote in her arsenal daggers logged not one stack in 15,489 damage rows).
  All four default optima wore a second enchant there. Nor does it hand out
  its Block: a staff with dual swords behind it reads Withstand's 50, not
  100.
- **A status was scaled off its wearer where the game scales it through the
  item that granted it.** A trinket's status prices off the trinket alone
  (Finger of Sukuna'Maatata: 36.25 a tick where the bench said 45, 37
  logged), and a weapon-granted Raw tick takes the weapon mix.
- **A tick's divisor, its target and its riders.** A spread loop is divided
  by the ticks its step expects (Gash pays its whole amount over four ticks,
  not four and a half); a tick is priced against what the TARGET wears when
  it lands, the applier's side staying as it was applied; the `dmgMult`
  hooks and the crit grants reach Raw status hits; what a status on the
  target adds to the hits it receives sums with the attacker's own riders
  instead of multiplying (Death Mark's +15%).
- **A looping area landed a hit at spawn it does not land.** Only an
  instantiated area does; an aura that follows its wearer for the row's life
  is not one. Hive Swarm 11 events to 10, Swirling Embers 9 to 8,
  Pestilential Aura 7 to 6, each held by the rows.
- **A slotted rune's `vars` were ignored** where the rune restates a key of
  its row (Radiant Verdict under Consecration: four floor hits, not five).
- **A status step a swing plays was taken for an attack.** It is one only
  where the step carries the flag, so Zealous Fighter's crit chance and
  Might of the Executioner's crit damage no longer ride Purging Strikes or
  Sunlight (9.9% critical over 302 hits where the swings read 17.6%).
- **Queen's Decree, Worldsplitter's passive and the Chaos Mark were refused
  or mispriced.** Queen's Decree adds 1 inside the damage bracket of the
  next magic skill that finds it ready, and at rank 3 strikes on your
  critical hits while its cooldown runs; Resilience of the Unkillable Demon
  King adds 30% to a finisher pressed while it is ready and its cooldown is
  shortened by swings; Demonic Bite lays a mark Infernal Plunge consumes for
  a reset, and Chaotic Flames waits for a third use inside five seconds.
- **A weapon upgrade that "attacks twice"** is a second hit at the perk's
  chance, not that much more damage on the first.
- **Riders behind a status type were paid always.** Scorch's crit chance
  against a burning target is paid while one of your own burns stands.
- **Judgment was pressed with nothing to release.** It needs a ready prayer;
  it is kept for a release worth something to the goal, and a status handed
  out at a count of ready prayers the build cannot reach is said to be off.
- **An arsenal passive's stack-driven cast was on two lines**, both in the
  headline, when the passive was also slotted (one counter per host now).
- **The fight opened the window of a debuff the target refuses**, and a
  counting dot counted it.
- **Combo Points were paid on every weapon skill and finisher.** The row
  pays a skill different from the last one it paid, and the Finisher is
  priced at the points the pool holds when it is pressed; Acidic Splatter
  rolls on those points.
- **A damaging status rolled in a damage hook was floored to the swing
  clock.** It is rolled on every damage instance you land (the Finger of
  Sukuna'Maatata's curse).
- **Cooldown Reduction on a timed status was worth nothing to cooldowns.** It
  is read when a cooldown starts and held for that cooldown (read off
  `Skill.onTriggerCD` and `Skill.update`; measured on four cooldowns that
  straddle Mystic Empowerment), so Mystic Empowerment is priced on the Mage
  who casts it, with its three runes, and Crusader's and Dark Gift's
  reductions are live.
- **The Mage's conduits**: copies of one conduit add their stacks, the Power
  buff ramps from the fight's own trigger events when no damage conduit is
  slotted, and Spark is spent and never required (a press short of Spark
  goes off, as logged). Inner Demon's clock opens ready and takes Cooldown
  Reduction.
- **The level a piece is priced at was described wrongly.** A weapon and a
  piece of worn armour stand at the drop's level with the row's as a floor
  (held by the capture); jewellery at its row's level is an assumption the
  capture does not hold, said with both numbers. `bench items` prints the
  priced level beside the row's.
- **A talent point that bought nothing is handed back.** The default Mage
  reads "14 of 16 points spent, 2 unspent".
- **Unknown flags ran the defaults.** A flag the command line does not read
  is refused with the nearest names; `--talent` is read before `--skills`
  and `--rune`, so a conduit a talent grants can be named in the same
  command; an infusion the command line cannot place is refused with what
  was typed and the list.
- `--rotation-file` refused the file `bench rotation --json` writes. It
  reads it, and `bench sheet --build <that file>` plays the saved rotation
  and says so.
- **Refusals whose reason was false, second pass**: Opportunity Strike is
  filed `off in this build` with the rows that show it does nothing (187 of
  381 basic hits carried the refresh and no swing landed twice); Mystic
  Empowerment's status is the caster's, not "an ally's"; the Mage's third
  conduit slot is no longer listed as an unscored skill; Zeal says it works
  on Zealous Spins alone; Going With the Flow says what its script does and
  that it is not priced; Soothing Rays is priced as a share of Sunlight's
  damage.
- **Rank gates on a rider were read off the wrong object or the wrong
  namespace** in several kits: Deadeye Focus's status is applied at every
  rank and rank 3 gates its bonus; a talent's amount is its `rankOverride`
  value, not the first rank times the points (Red Tempo, Magic Conduction);
  a braceless `if` no longer lends its condition to the statement after it
  (Nectar-infused Blade's extra hit is not crit-gated).
- **Refusals whose stated reason was false**, across all four classes: a
  clause the tool had read and answered no was filed under "cannot evaluate";
  `bench talents` printed "nothing" for nodes the fight scores and a
  structure paragraph that contradicted its own table; the optimize header
  said "13 of 16 points spent" above sixteen points; Rampage's kill-reset
  sentence was printed at ranks where the script has no reset.
- **Three readers the hotfix scripts moved under** (build 25959898).
  Expulse's recast (the Book of Mi'Mizan) counts its orbs through a helper
  of its script, and the reader priced one orb a press whether or not the
  spheres it pulls in were there, without a word; it reads the helper, and
  the recast is again worth nothing without Abyssal Rise and one orb a
  press with it, said on the line. Acidic Splatter's script reads the Combo Points when the
  Finisher is used and rolls on its first hit or its projectile's: the
  reader had lost the chance per point (a flat 20%) and filed the armour
  break as unreadable, and both are back. Shred, Knives Tempest's armour
  break, lasts 10s on that build where it lasted 3s, and the audit reads its
  lifetime off the row.
- **A heroic boss is one whose dungeon has Heroic released.** Build 25959898
  links a heroic loot table on four more bosses and releases the Heroic of
  two of their dungeons, Cheese Station (Munster Chuck) and Crimson Barracks
  (Robin Hoof); Chakram's Chapel and Honeyzabeth's Hivetrunk still mark
  Development. The release is read from the dungeon's level file, where the
  loot side reads it: ten heroic bosses, and what is withheld follows.
- **A press flagged NonInterupting takes no control of the hero.**
  `GameObject.doUseSkill` neither stops the running skill for it nor, since
  build 25959898, puts the hero in the Skill state; the fight reads the flag
  off the row (Bubble Bullet and the row that uses a consumable carry it).
- `bench update` aborted entirely when the bytecode could not be read, hiding
  the data drift behind it. The two halves are now independent: an unreadable
  bytecode reports its citations as UNCHECKED and the rest still prints.
- A bare citation name matching several functions (`reset` matches forty)
  re-anchored to whichever came first in the table. A patch moves each class
  block by its own amount (+55, +74 and +1192 on the test build), so the
  resolver measures that shift from the unambiguous citations nearest the
  cache and takes the candidate nearest the predicted findex; a pick still
  off the prediction is SUSPECT, listed with its alternatives, never
  recorded, and blocks `--accept` until the citation is qualified.
- `bench update` dropped its `--game` flag and fell through to the cached
  install path - with a live and a test build side by side, a report about
  the wrong one. It is honoured now. A refused `--accept` and a refused
  baseline exit 1, and `--json` is written even when there is no drift.
- `moveSet` (a weapon class's range, which a step condition now asks about)
  and `craft` (what counts as crafted) are read by the model but were not
  fingerprinted, so a patch to either was invisible; nor were `gameTerm`,
  `color`, `icon`, `gameBeat`, `text`, `faction` and `lootTable`, which the
  UI server and the source reader use. All are tracked now, and the suite
  lints the sheet list against every sheet name read through a cdb in src/,
  bin/, tools/ and ui/.
- `--character` on a command other than `bench verify` is refused instead of
  ignored.
- Opcode 101, carried as a fork-only opcode of unknown purpose, is upstream
  HashLink's `OCatch`; renamed, and the listing prints the caught type.
- The suite pinned the bytecode version, the function count and findexes as
  literals; it checks the version range, finds functions by name, and holds
  each bytecode read it relies on to the shape of the function it was read
  from.
- UI: tooltip corrections against the game's own text builder (a `1 - val`
  multiplier, two-decimal percents, metres, link order and postfix letters);
  the weapon-upgrade passive's rank in skill tooltips; a sigil's effect line;
  armour rarity in the picker; list order by the level a piece is priced at;
  and a skill pool is pinned only when your selection fills it, with a pip to
  unpin - any click used to pin it, and the optimizer returned your own
  half-made selection.
- UI: a request the engine refuses is a 400 with the engine's sentence -
  an unknown target, a loadout that is not an object, an illegal seed, an
  infusion on a slot that is not pinned or a bonus stat that is not one, a
  `targetLevel`, `targets`, `rank`, `lookahead` or `mix` that is not a
  number in range - `/api/catalog` asks for its class, and
  `/api/optimize/start` refuses before it supersedes a running search.

### Added

- **Infusion**, the update's gear system. An infusion is a set passive on a
  piece of Epic faction armour; 2 / 4 / 6 pieces carrying the same one are
  its rank 1 / 2 / 3, a rank of its own that `--rank` does not reach. The
  bench reads which pieces can carry one, the set's stat rows, the bonus
  rating a faction-matched or Prismatic piece pays (+14 / +10 / +7 by slot at
  level 25), and what 8 of the 15 set scripts do in a fight - Hive Venom, Wet
  and Bubble Bullet, Melted Cheese and Fermented, Seals of Atonement and the
  rest - each at the set's own rank; everything else a set does is refused
  by name with its reason. The search plans sets across the eight armour
  slots. Pins: `--pin <slot>=<item>~<infusion>[/<rating>][!]`, `~none`.
  Flags: `--infusions learnable|all|none|<list>`, `--infusion-stat
  none|best|<rating>`. `bench sheet` and `bench optimize` print an INFUSION
  block, `bench slots` and `bench items` an infusion column. All of it is
  read. None of the four captured characters wears one; other players' rows
  in the same log (9,657 of them, with no build or sheet behind them) settle
  when Seals of Atonement, Hive Venom and Fermentation fire and how often,
  and no amount. A set's status on the foe is a status of its type to every
  reader of that type: Hive Venom is one more poison to Intent to Kill and
  a Poison hit to Gaping Wound's crit grant.
- **What your install hands out.** The tool reads the loot tables, the
  prefabs inside every pak (with a reader for their container format) and
  the literals in compiled code, and withholds what nothing hands out: on
  build 25959898, 13 Epic rows that sit only in loot tables nothing opens,
  and two infusions whose pattern drops in a Heroic the level files mark
  unreleased (26 rows and four infusions on 25782799, before two dungeons
  opened their Heroic). Each is
  printed with its reason; a source the reader cannot judge withholds
  nothing. `--include-all` offers the rows. There is no default exclusion by
  id any more, which had been hiding Pocket Hive.
- **Targets with a level and a mode.** `--target none` and `--target heroic`;
  `<unit>@veteran`, `<unit>@heroic` (the level cap; Heroic also reads the
  heroic stat rows, 35 on 11 units on build 25959898) and `<unit>@scaled` (a
  rift); a summoned unit stands at its summoner's level. `bench targets`
  prints the level, the pool and a CC column, and a table of the heroic
  bosses (ten on 25959898, eight on 25782799). Heroic trash is
  named as unmodelled: its rescale is server code the client does not carry.
- **Crowd-control immunity.** Every target says whether it is immune to crowd
  control and whether it refuses a stun (a wider set: 69 units take a root or
  a slow and refuse a stun). A bonus that needs the target controlled is
  worth zero on an immune one - the default boss is - and the output names it
  under `off against this target`.
- **Domination's register** (Judgement): a stun you apply arms the next
  weapon skill as a certain critical strike with +10% / +15%, and the rank-3
  bonus rides every hit you land on a controlled target. Measured on the
  dummy 2026-10-13: every armed cast a crit, x1.150 on top.
- **The Rogue's reworked tree**: the dose gate, Lethal Poison's direct hit as
  its own line, Envenom, Powerful Toxins, Deadly Poison, Venom Infusion,
  Improved Mixture's bank, Intent to Kill, Noxious Stratagem, Venomous
  Assassin, Acidic Splatter with its armour debuff, Finish the Job, Bullying
  the Weak against `--target-health`; Opportunity Strike, Urge to Kill's
  window and Footwork are named with their reason.
- **A weapon sub-skill is a weapon skill** for every guard and scope that
  asks; `AllAttributes` scaling (the mean of the four main attributes); a hit
  flagged `ignoreResistance` (Groundswell Strike, Aimed Shot from rank 2)
  skips the armour pool; a heal or shield scaled on MaxHealth reads yours.
- **Kit mechanics that were refused and are played**: cooldown handed back
  by a script in every spelling (the skill's own id, a local, a hit of one
  named skill, a Magic critical strike); a mark the next finisher spends; a
  bank of petals; a mark that detonates; an instant cast after a reset; a
  recast; a hit a status deals when it ends; armour taken off one named
  skill; a counter the build fills itself; riders counted per hit of a
  swing. `--targets` answers the clauses that ask how many enemies a cast
  hit.
- **New causes in the unscored list**: `off against this target`, `off at
  this target count` and `off in this build` - a clause that was read and is
  worth zero for the fight you described, with what would switch it on -
  beside `off at this target health`; `not pressed`, a slotted skill the
  fight was played with and without and left unpressed, with both numbers;
  and `lands on an ally`, a status a script hands to an ally or a summon.
- **A press that lands on its own caster is played in several orders.** In a
  build holding a status such a landing puts up (Faithful Winds under
  Sunlight), the fight is also played with that press last in the order and
  without it, and the best is kept; a releaser kept for nothing but a
  release that lands on its caster gets the same choice. The sheet lists
  each order with what it came to.
- `--tick-source instigator|carrier`, saved in the `--json` envelope.
- `--pickups <0..1>` (default 1): the share of a passive's ground drops you
  walk into, for a cast armed by collecting them (Hidden Power). It is an
  input, not a measurement, and a build that leans on it says so beside its
  number. `--behind-fraction`, which the fight has read since 0.3.0, is in
  `--help` with it.
- **`bench verify`, pointed at one piece of a capture.** `--since` /
  `--until` / `--window <from>..<to>` give a window, priced with the
  snapshot standing when it opens (`--snapshot`, `--snapshots`); `--split`
  compares ordinary and critical hits apart; `--replay` plays a window's
  recorded presses at their own times; `--target <unit>#<n>` and
  `--all-instances` say which instance of a unit is read, and by default
  each row is held to the instance being fought. The ledger says when a
  window is not one fight, holds two builds, or holds other players' hits;
  files what a window with no press inherited as CARRIED-IN; prints the
  capture's rate beside the model's and a RATE column; compares a
  whole-number stream with the ceiling the log writes; splits a skill
  logged under two affinities into two rows; compares a summon's swings
  under the pet's own skill; and names the states a per-hit disagreement
  can be instead of calling it a formula error.
- **The suite survives a bad day.** A throw costs its own group one failure
  and the run goes on (on this patch day one TypeError had hidden 35 real
  failures behind it); `node test/run.mjs --only "<regex>"` runs the groups
  whose title matches and `--list` prints the titles; a group that asserts
  nothing fails; the summary and the stamp wait until nothing asynchronous
  is left.
- **`bench verify` knows which build a capture is from.** `--capture <file>`
  reads another log; `--target` filters the capture and `--price-as` prices
  the model on something else; the ledger says the build, the level the
  target was logged at, and warns when a boss at the level cap could have
  been Veteran or Heroic. A dummy window from before this build is priced on
  `none` by itself.
- **`bench update --reanchor`** lists the citations whose function merely
  moved and what needs a person; `--write` rewrites the former in place and
  never touches the latter. A citation is opened, not just located: STUB (the
  client no longer carries the body - 202 server-side functions on this
  build), body CHANGED, MISSING and anonymous numbers are separate answers,
  and a LEANS line names an intact function that calls a stub.
- `bench update --row <sheet>:<id>` prints what changed inside one row, a
  skill's script included; `--accept` is a gate (refused on any stale
  citation; `--with-stale-citations` defers them and every later run lists
  what is still owed); a missing fingerprint is baselined only with
  `--accept`.
- The fingerprint records the column schema of every consumed sheet and every
  custom type, each script's hook names, the talent trees, a row hash that
  decodes enums by name, the classes and methods of the code the model cites,
  and a body shape per cited function - so a new enum case, a renumbered
  enum, a moved talent, a new hook and a changed function body are each
  their own event. New cases are checked against the source: one not quoted
  in executed code is a model re-read.
- The work list cross-references removed rows against the source, routes a
  skill by who can reach it (a kit, a foe, nobody), groups added ids that
  share a word across sheets as a possible new system, and counts added
  items by rarity and type. `--against <data.cdb or install dir>` diffs
  against an older copy of the game data.
- `bench update` prints a CAPTURE line from evidence: whether a probe log
  holds rows after a session row that names this `hlboot.dat`, counted over
  every session recorded on that boot.
- Citations are scanned in bin/, tools/, ui/, src/lib, ui/lib, the suite's
  comments and the living documents (docs/MODEL.md, docs/GROUND-TRUTH.md,
  docs/TODO.md, ui/API.md) as well as src/.
- Every command's header, and the UI as a strip across the page, say when the
  install is not the build the model was accepted on. The accepted build is
  a stamp that ships with a release, and a release is gated on a suite pass
  recorded against it (`tools/release.mjs --check`).
- Dumps and snapshots carry `infusion`, `infusionStat`, `prismatic` and
  `flawless` on a gear entry, and a dump's rolled rarity; unknown keys are
  named, not dropped.
- UI: the Infusions block (sets worn, what of each is scored, what is not,
  each piece's bonus line), three infusion controls in the picker, a *Not
  offered* section listing the rows nothing hands out and the rows made only
  above your level with the reason for each, a source line from the install
  when the atlas file is absent, the infusion set ladder in a set's tooltip,
  and skill icons decoded from the game's BC7 atlases.

### Changed

- **Every default optimum moves.** `bench optimize --class <c>`, level 25,
  default target, as the tool priced the same build before this work and
  after:

  | | before | after |
  |---|---|---|
  | Warrior | 603.6 | 841.7 |
  | Rogue | 626.1 | 1,082.3 |
  | Mage | 467.3 | 718.8 |
  | Priest | 498.2 | 579.1 |

  None of the four is one change. Down: the base-attack rule (Warrior -8.6%
  alone), the Finisher counted once (Rogue -12.9%), the Epic rows nothing hands
  out withheld (26 on build 25782799, 13 on 25959898). Up: Domination's register and the builds the search makes around
  it, the Rogue's poison tree, the Mage's chain, and infusion sets - the
  largest single contribution on every class that no captured character
  wears.

  The read-only pass stood at 852.2 / 1,036.4 / 677.7 / 571.4; holding the
  model to the capture then moved each by its own causes. Warrior: the
  arsenal's second enchant gone, partly given back by Brutal Frenzy's
  re-roll. Rogue: the same enchant down, Gash's divisor and the Raw-tick
  rules up, Death Mark summing with the riders down, Combo Points by the
  row's rule with the Finisher pressed at the points held up (1,054.2), and
  Hive Venom counted as a poison by Intent to Kill and Gaping Wound's grant
  (1,068.9). Mage: the enchant and Chaotic Flames' third-use gate down, the
  armour break of Nibsham's Liberators and the Finger of Sukuna'Maatata on
  the damage-instance clock up (675.1), and Mystic Empowerment priced with
  its rune (718.8). Priest: a re-searched build with the Censer of Wool
  Hollow in hand - the auras lose their spawn hit, the swing-played statuses
  lose two talents, Faithful Winds' lane is pressed for Sunlight, and
  Crusader's Cooldown Reduction moves the press times (575.2).

  The hotfixes then moved three of the four, on the data alone. Warrior
  846.3 to 841.7: the previous optimum still prices 846.3, and the search,
  with Balance of Justice in its pool now that Robin Hoof's Heroic is open,
  settles on a four-piece Balance of Justice build that reads less - a
  search result, not a rule. Rogue 1,068.9 to 1,082.3, all of it Shred's
  10s (with the row at 3s the same build reads 1,068.9). Priest 575.2 to
  579.1, a re-searched build with four pieces of Balance of Justice. The
  Mage reads 718.8 as before.
- The default target is still `boss`, and it is now a statement about level
  too: ul'Serous, Herald Avatar (40% / 40%) at your own level, immune to crowd
  control.
- A piece of armour that a kill generates is priced at your level and a
  crafted piece or a piece of jewellery at its row's; the level slider in the
  UI appears for armour.
- The search takes longer: it plans infusion sets, plays more per tick, and
  plays a Priest build that holds Sunlight in several orders. On build
  25959898 a default optimize took about three minutes (Warrior 177s, Mage
  206s), eight (Priest, 472s) and twelve (Rogue, 702s), timed one after the
  other for this entry while the full suite and two other searches ran
  beside them.
- The Priest's Hidden Power is priced on a stated input, `--pickups` (every
  cloud collected by default). It was priced that way before and did not
  say so.
- The files of the UI's icon cache are named differently (the name hashes
  the build's stamp with the key); the old `.cache/ui-icons/*.png` are never
  read again and can be deleted.
- `tools/bake-diff.mjs` reads the install's own bake log by default, only the
  rows after its last session row, and says which build that was.

## [0.4.0] - 2026-09-07

- A bee nobody summoned, a bank nobody spent, and pets counted twice
- Inner Demon was readable all along: a reset every thirty seconds, paid in blood
- The owner the shell swallowed
- A summoner is worth its pets, for the whole twelve seconds
- The probe's seventh eye, written into the reader and the plan
- Verify reads the authored rotation from the right scope

## [0.3.0] - 2026-08-22

The model audit release: nine combat subsystems were traced op-by-op through
the game's compiled code, every divergence adversarially verified, and the
fixes landed with in-game measurements as the referee. Baselines move on
every class — Rogue and Mage come DOWN because two phantom-income laws died;
the capture, not the old number, is the authority.

### Global

- Fixed CooldownReduction using the wrong formula: the game multiplies
  cooldowns by (1 − CDR/100), the bench divided by (1 + CDR/100) — cooldowns
  ran up to 10% long and the stat was undervalued at every value. 100 CDR now
  correctly means no cooldown.
- Fixed skill cooldowns not starting at the attack animation's execution
  point: the press-to-press cycle is animation offset + cooldown, measured
  live to 48ms of spread.
- Fixed guaranteed and script-granted critical strikes not being captured —
  Blazing Beam's "always critically strikes", stun-gated bonuses, and eight
  more script riders now price.
- Fixed rider bonuses scoped to "base attacks" not reaching the combo
  finisher where the game's own predicate includes it.
- Fixed looping area skills missing their spawn hit, and spread loops now pay
  the spawn's share — measured on GS Nova's capture events.
- Fixed skills whose payload fires through a launcher step pricing at zero
  (Crescent's Flower Spiral).
- Fixed damage-over-time riders that fire "when the status is applied" being
  priced per tick instead of per application, at the per-hit application
  rate — 98.8% of 71,578 captured procs sit within 5ms of an application row.
- Added the self-CC rule: a skill that applies its own Stun/Root/Slow-typed
  status pays CC-gated bonuses on its own hit (Charge lands its stun the same
  millisecond before its damage — five clean-dummy Charges at exactly ×1.25).
- Some casts never take the hero's control: a skill whose payload is pure
  status or script (Swirling Embers, Depth Shield) now costs no clock and no
  longer resets the attack combo, while animation-carrying casts still break
  it — reported from play, confirmed in the bytecode.
- The rear-hit assumption is measured now: behind-fraction defaults to the
  capture's 0.41 instead of a promised 1.0.
- New: `--rotation-file <json>` plays an authored rotation or priority list
  exactly as written, instead of the derived order and the lookahead.
- New: `tools/timing-audit.mjs` — the capture audits every skill's billed
  occupancy with no hypothesis; its first run validated the basic chain to
  the centisecond and flagged four occupancy over-reads for the next pass.
- Latent guards, ready before a patch needs them: offensive Resilience,
  target-sourced MaxHealth rows, the MRatio × MRatioMin channel split,
  Override stacking as stop-and-recreate, rank-zero reading every rank row,
  zero-ratio scaling rows.

### Mage

- Fixed passive in-combat Spark generation not being accounted for: +1.95
  per 3s tick at cap 100, ticking through casts, exactly as measured.
- Fixed weapon-skill Spark costs not following the CDR-reduced cooldown.
- Fixed Chain Strike contributing zero (+15% per rank on basics while the
  chain is armed — a state the fight already tracked).
- Fixed the chain arm counter advancing while an arm was banked and arms
  never expiring: the counter freezes while armed and an unspent arm lapses
  after 15 seconds.

### Warrior

- Fixed Rage gain factors applying to trickle income: only per-attack script
  gains ride the live factor (Berserk doubles your swings' Rage, never the
  Infinite Rage trickle), matching the two code paths.

### Rogue

- Fixed Death Mark's +15% not reaching Raw damage-over-time: script riders
  bypass the Raw gate in the game, so a marked target's bleed pays it.
- Fixed the Finisher rune's +1 combo point per critical missing from the
  income - up to ~1.5x the point rate at high crit.
- Virulent Magic rides Lethal Poison's application clock now; capture parity
  held at −6.5% per-hit while the optimizer's synthetic builds lose the
  phantom pricing the old per-tick law invented.

## [0.2.2] - 2026-08-20

- The Linux icon is a png, which is what the builder can read

## [0.2.1] - 2026-08-20

- A Linux build, and a cache that survives a read-only mount
- Line endings decided here, not by whoever cloned the repo
- The optimizer runs in a thread, not a second Electron
- Edit what is equipped, and search what an item says
- Fixed an issue that could result in epic rarity performing better than legendary in some cases

## [0.2.0] - 2026-08-12

- A boss you fight at your own level, and a buff that stops growing
- What you made keeps the level you made it at

## [0.1.0] - 2026-08-12

First numbered version: everything the repo does today, before any release
automation existed.

### bench

- `bin/bench.mjs`, the CLI over the model: `optimize` fills every unpinned
  slot and socket, `sheet` prints the stat sheet a build produces, `rank`
  ranks one slot against a build, `weapons` and `layouts` sweep weapon
  choices, `rotation` searches the rotation a weapon wants, and `items`,
  `classes`, `slots`, `rarity`, `targets`, `talents`, `profiles` read the
  game's own tables back out.
- `verify` holds the model against a recorded capture; `audit` lists every
  assumption and gap in it; `update` is the patch-day pipeline.
- Warrior is calibrated against data, bytecode and the training dummy; the
  other three classes are modelled from the same tables and not yet
  measured end to end (`docs/ROADMAP.md`).
- Zero runtime dependencies, Node 18+. Nothing derived from the game ships
  in the repo - every number is read from the player's own install, found
  through `--game`, `FAREVER_DIR`, or Steam's own library list.

### ui

- `ui/server.mjs` + `ui/api.mjs`: a local HTTP host for the bench engine,
  contract in `ui/API.md`. Character sheet, item picker with the exact
  in-game affix bake and drop locations, talent tree, rune page, and an
  optimizer that streams progress over SSE and answers on a second,
  read-only sheet with a damage meter.
- `ui/icons.mjs`: the game's own art, straight out of `res.pak` - PNG atlas
  crops served as rects, BC7 DDS portraits decoded in pure JS and cached.
- `ui/electron/`: the desktop shell, packaged as a portable Windows exe with
  `cd ui && npm run dist`. It carries the engine and the whole UI; the only
  thing it needs from the machine is the game install.
