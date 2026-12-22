# farever-bench

A gear bench and damage simulator for **Farever** (Shiro Games). Every number
it prints comes out of `data.cdb` in your own installed copy of the game — and
in the UI, every icon comes out of your own `res.pak` — so the answers are your
game's answers, at the patch you are actually playing. Pin whatever you have
already decided — a weapon, a chest piece, an empty trinket slot — and it fills
the rest: every armour slot, both weapons, the offhand, all the enchant and gem
sockets, the talent tree, the runes, and the skills each weapon lets you slot.

**You need Farever installed**, whichever way you run it. Nothing game-derived
is redistributed here, so there is no standalone mode and no bundled database.

![The optimizer: your build on the left, the result and its damage meter on the right](docs/img/optimize.png)

---

## Quick setup

| | what it needs | how you start it |
|---|---|---|
| **`FareverBench.exe`** — the desktop app | Windows 10+ x64. Nothing else to install: Node, the engine and the UI are inside it. It is **unsigned**, so SmartScreen says *"Windows protected your PC"* — click **More info** → **Run anyway**. | Double-click it. |
| **`bench ui`** — the same UI, in your own browser | [Node.js](https://nodejs.org/) 18+. Windows, Linux or macOS. No Chromium download and no signature dialog. | `bench ui --open` |
| **`bench <command>`** — the command line | [Node.js](https://nodejs.org/) 18+. Windows, Linux or macOS. | `bench optimize --class Warrior` |

The last two are the same download and the same source tree, so choosing
between them is a matter of taste, not of installing anything twice.

### The shortest path to a first result

**The desktop app.** Take `FareverBench-v<version>.exe` from
[Releases](https://github.com/Blaakan/farever-bench/releases), run it, click
past SmartScreen, pick a class, press **Optimize**. On first run it finds the
game through Steam's library list; if it cannot, it asks for the folder — the
one holding `Farever.exe` and `hlboot.dat` — and remembers the answer.

**The UI in your browser.** Take `farever-bench-v<version>.zip` from the same
place, unzip it, and from the folder it makes:

```bash
bench-ui            # Windows          (bench-ui.cmd)
./bench-ui.sh       # Linux, macOS
```

Either one is `bench ui --open` and nothing else: it starts a server bound to
`127.0.0.1`, opens your browser at it, and prints the URL. `--port <n>` pins
the port; `Ctrl+C` stops it.

**The command line.** Same zip, same folder:

```bash
bench optimize --class Warrior                  # Windows      (bench.cmd)
node bin/bench.mjs optimize --class Warrior      # Linux, macOS
```

Everything below writes `bench`; on Linux and macOS that is
`node bin/bench.mjs`. Cloning the repo works too — there is nothing to build
and nothing to install, because the tool has no runtime dependencies:

```bash
git clone https://github.com/Blaakan/farever-bench
cd farever-bench
node test/run.mjs                    # every check, against your own game data - a long run; it prints its count at the end
node bin/bench.mjs optimize --class Warrior
```

`node test/run.mjs --list` prints the suite's group titles and `--only
"<regex>"` runs the groups whose title matches. A group that asserts
nothing fails, and a throw costs only its own group. `--shards <n>` runs
the same groups over n processes at once and adds them up into one result
(each takes a few GB of memory); a whole green run that way writes the
same stamp a release checks as a run in one process. The longest groups are
whole gear searches and price on worker threads, as `bench optimize` does:
eight at most in a run in one process; in a `--shards` run the memory
the shares leave goes to the longest of them, two or three workers apiece.
`node tools/release.mjs` runs the suite spread that way by itself
(`--shards N` says over how many processes; `1` is one).

**The numbers are your patch's, and the tool says when it has not caught up
with it.** Every command opens with the fingerprint of the game files it
read. If that is not the build the model was last accepted on, the next line
says so:

```
this install is not the build the model was accepted on (<date>) - run bench update
```

The numbers are computed either way; they are not vouched for until
[`bench update`](#the-patch-day-commands) has been worked through. The UI
carries the same sentence as a strip across the page. Which build is
installed, from which Steam branch, and which build the model was accepted on
is what `bench update` opens with; [docs/PATCH-DAY.md](docs/PATCH-DAY.md) is
how a new build is worked through.

### Finding the game

Auto-detection reads Steam's own registry keys, which only exist on Windows.
Anywhere else — and on Windows when the library list is unusual — name the
folder:

```bash
bench optimize --class Warrior --game "E:\SteamLibrary\steamapps\common\Farever"
bench ui --open --game ~/.steam/steam/steamapps/common/Farever   # a Proton install
```

The path is remembered in `.cache/`, so you answer once. The packaged exe
unpacks to a fresh temp folder every launch and so keeps its answer in
`%APPDATA%\farever-bench-ui\settings.json` instead; run it with `--setup` to
change it.

The bench looks in this order, and the first install it finds is the one it
reads: `--game <path>`; the `FAREVER_DIR` environment variable; the install it
found last (`.cache/game-path.txt`); Steam's library list, through the
registry and then at Steam's default install paths; a few common paths. So
`--game` or `FAREVER_DIR` is also how a kept copy of another build is read
instead of the one Steam has installed - `FAREVER_DIR` for every command of a
shell at once:

```bash
FAREVER_DIR="<a kept copy of the game>" bench update     # Linux, macOS, Git Bash
set FAREVER_DIR=<a kept copy of the game>                # Windows cmd, then bench as usual
```

Everything is read-only. The tool never touches the game process and writes
nothing to the install directory. It reaches the network in two cases, each
only when you ask for it in so many words: handing it a [questlog.gg build
link](#importing-a-build-from-questloggg) fetches that build and pins it; and
[sending a fight to the project](#sending-a-fight-to-the-project) yourself -
`bench submit --send`, or Send in the app's "Send a fight" dialog - uploads
that one bundle to the project's folder on pCloud, and asking for the
deletion of one you sent (`bench submit --delete`, or "Delete a submission I
sent…") uploads a small request to the same folder. Nothing is sent without
that click or that flag.

---

## What it simulates, stated plainly

A dps figure is only worth as much as the fight it was measured over, so the
fight is stated with every number rather than assumed. The defaults:

| | default | what it means |
|---|---|---|
| fight length | `--fight 200` | a 200-second fight, which is what a damage meter reports |
| target | `--target boss` | a **named boss** (ul'Serous, Herald Avatar: 40% / 40%) standing at your own level, immune to crowd control — not the training dummy, and not the game's own `Armor_ExpectedReduction` constant, which sits well under what you actually fight |
| target health | `--target-health 100` | it stands at **full** health, so every execute rider in the game is off |
| enemies hit | `--targets 1` | honest single-target: nothing scales with a crowd |
| weapon mastery | `--rank max` | rank 3 — a weapon you have finished. Every skill it grants, passives included, takes two upgrades. A weapon at another rank takes `--weapon-rank <item>=<n>` (the game keeps a rank per skill, so an arsenal never levelled is priced at its own) |
| upgrade stars | `--stars max` | weapons at the most stars their rarity allows; armour has no upgrade path at all |

Four of those are the levers that move an answer most, and each is an **input**
rather than a derived number for a reason the data itself gives:

- **`--targets <n>`** — most of a build's damage is area-borne. The geometry is
  fully authored, shape and range and an expanding radius, but *nothing
  anywhere says how many enemies stand inside it*: placement is level data.
  This is the first flag to reach for when the tool's number looks low against
  an in-game meter.
- **`--target-health <pct>`** — eight script clauses across seven weapons
  compare the target's health against a threshold. Which phase of a fight you
  are asking about is not something a table can answer, so you say it, and the
  comparison is then answered exactly.
- **`--target <t>`** — `none | dummy | reference | trash | small | big | elite
  | boss | dungeon | heroic`, or any unit id. What penetration buys depends
  entirely on this: at 50% penetration, nothing against `none`, +5.3% on the
  training dummy, +25.0% against the default boss. Two things about that list
  changed with the September 30 update. **The training dummy is not a zero
  any more**: its row authors 40% armour and it stands at level 1, so a
  level-25 character loses about 10% on it; `none` is the target that
  mitigates nothing. And a target has a **level**: a unit id stands where its
  row puts it in Normal difficulty, `<unit>@veteran` and `<unit>@heroic` stand
  it at the level cap (Heroic also reads its heroic armour rows),
  `<unit>@scaled` builds its pool at your level as a rift does, and
  `--target-level <n>` overrides any of them. `bench targets` prints the
  whole ladder, heroic bosses included.
- **`--fight <s>`** — a 20-second pull and a 200-second one weight cooldowns
  completely differently. The default matches what a meter shows you.

Two more worth knowing: `--fights <n>` rolls the procs, the ±10% swing band
and the crit for real instead of folding them in at their expected rate, and
reports the mean and the spread; `--goal <g>` swaps the objective between
`dps`, `hps`, `sps`, `ehp` and `mixed`.

The damage column **adds up**: every ability's total sums to the overall, the
base-attack chain is broken out per link rather than hidden behind one row, and
HITS counts damage *events* — a dot's tick, each hit of a multi-hit cast, one
per target of a cleave — which is what a damage meter counts, so the two
reconcile row by row.

---

## The UI

The same page whether it arrived as an exe or through `bench ui`. Three tabs —
**Profile**, **Talents**, **Runes** — over a character sheet built to the
game's own layout, with the game's own icons and tooltips. Beside
**Optimize** in the top band, **Import** reads a character sheet, a saved
build or a modkit dump into the editor ([Importing a character
sheet](#importing-a-character-sheet)), and **Send a fight** packs a fight's
log and the character sheet an exporter wrote of the build it was fought
in, for the project ([Sending a fight to the
project](#sending-a-fight-to-the-project)).

### The character sheet

![The Profile tab: attributes, the paper doll, weapons and the arsenal](docs/img/sheet.png)

Twelve armour slots down the middle in the game's visual order, attributes on
the left, weapons on the right. Click a slot to pick an item; right-click it to
unpin it again. A number in a slot's corner is the level the piece is
**priced at** — its instance level, which for a drop is yours and for a
crafted or authored piece is its row's — the stars under the icon are its
upgrade level, and the small disc at the bottom right is its socket — click
that instead and you are choosing the enchant or the gem rather than the item.

Every slot you touch becomes a **pin**: **Optimize** holds it and searches
around it. A slot you never touch is left free. Those are three different
states and the picker names all three — an item, *Empty this slot* (pinned
empty, and the optimizer keeps it that way), and *Unpin* (let the optimizer
fill it). One thing on a pinned piece can still be left to the search: its
**infusion** is pinned only when the picker states one (or states "none");
otherwise the optimizer chooses it.

The screenshots on this page were taken before the September 30 update. The
layout is the same; what they do not show is the Infusions block under the
sheet, the infusion controls in the picker and its *Not offered* list, all
described below, and the Import and Send a fight buttons in the top band.

The left column starts on the five primaries. **More stats** turns it over to
everything else — the same second page the game shows you, with the conversions
the game does not:

![More stats: the derived page, percentages and all](docs/img/stats.png)

Armour carries its own reduction next to it (`1991`, `-40.8%`), because the
number alone means nothing without the target it was computed against.

### Picking an item

![The item picker: rarity, stars, drop level, and the full tooltip](docs/img/item-picker.png)

The list is every item legal in that slot for that class, at that level. The
right-hand pane is what you are about to equip, and the controls above it are
the things about an item that are not fixed by its row:

- **Rarity** — a weapon rolls its rarity when it drops, so the dropdown gives
  every rarity it can roll and the share of each *at your level*. Gear does
  not roll: its rarity is its row's, an Epic chest is a different item from
  the Rare one, and the dropdown says so.
- **Stars** — upgrade level. **Only weapons can be upgraded**; the game's own
  window text says so and the twenty `<WeaponType>_Upgrade` skills exist for
  weapon types only. Armour has no star row at all.
- **Drop level** — a weapon or a piece of armour that a kill generates takes
  the level of whatever dropped it, so the slider is which instance you are
  holding. Jewellery and crafted pieces keep the level on their row, and an
  Epic piece can only be made at the level cap, so its band is one level.
- **Infusion** — on a piece that can carry one (Epic armour with a faction),
  three more controls: which infusion — or *the optimizer's choice*, or
  *none* — which rating its bonus line rolled, and whether the piece is
  Prismatic. The list is the infusions something in your install hands out.
- **The tooltip** — the exact affix bake, the weapon's damage range and
  WeaponPower, the skills it grants, its faction, and **where it comes
  from**: the modkit atlas's coordinates when that file is present, otherwise
  what the install's own loot tables, merchants and recipes say.

The list ends with a **Not offered** section, dimmed, each row with the
sentence that says why: rows nothing in your install hands out (`bench
audit` counts them on your install), rows whose id reads like a dev or test
row, rows with no name (or a placeholder one) that nothing names, and rows
whose every copy is made above your level. You can still equip one. The
optimizer never picks one, and its result lists what it was not offered.

Sockets are their own picker, listing every augment the socket can host with
what each one pays and what crafting it costs:

![The socket picker: every jewel this socket can host](docs/img/augment-picker.png)

### Weapons and the arsenal

![The weapons column: main hand, off hand, arsenal, class skills](docs/img/weapons.png)

Under each weapon are the skills it offers. A lit tile with a tick is slotted;
a dimmed one is not. **A weapon offers three skills and you get two**, so this
is a real build decision — click a tile to change it. A pool is held for the
optimizer only once your selection **fills** it, and a held pool wears a gold
pip; click the pip to hand the choice back. (Before that rule any click
pinned the pool, deselecting included, and the optimizer quietly returned
your own half-made selection.)

The **arsenal** is the second weapon. It contributes `ceil(stat × 0.4)` of its
stats and its two slotted skills, and nothing else: you do not swap to it, so
it brings no base-attack chain and no combo. That is checked against the game —
the same spear reads +36/+18/+15/+39/+39 in the main hand and +15/+8/+6/+16/+16
in the arsenal.

The tile marked **P** is a passive, and it is one of the pool's picks like any
other: **taking the arsenal's passive spends one of its two skill slots.** That
is the surprising part of the arsenal, so the badge is there to say it out
loud. A passive with no badge was granted rather than chosen, and costs
nothing.

### The talent tree

![The Warrior tree: three branches, tier thresholds, the sigil-granted node](docs/img/talents.png)

The real tree with the real rules, as the client checks them. Left-click a
node to spend a point, right-click to take one back — and taking a point out
of a node that another one stands on empties what it fed, because the tier
thresholds are counted the way the game counts them: points spent **at lower
tiers in that branch of the node's own tree**, root included, `t1=1 t2=2 t3=4
t4=8`. A class can have more than one tree; a tree opens with a point in its
root, all of them draw on one pool of points, and a tree whose root the data
does not release cannot be entered. The editor draws the tree whose root
holds a point of the allocation (else the first open one) and names the
others in a note.

The counter at the top left is what you have left to spend: the client's own
allowance at the build's level (`level - UnlockLevel_Talents + 1`). A node
badged **SIGIL** was granted outright by a Demon sigil in your head slot: it
costs no point, and is taken to count toward no branch threshold - an
assumption, since no tier sits above 4 for it to open.

Touch any node and the whole allocation becomes a pin — a half-pinned tree is
not something the search can legally complete.

### The rune page

![The rune page: three runes per skill, with the unreadable ones marked](docs/img/runes.png)

Every skill the build knows, with its three runes. Click one to slot it; click
it again to empty the slot.

A rune marked with a dot is one **the bench cannot score** — its effect lives
in a script rather than in a column, so it is shown and described but never
chosen by the optimizer. A rune is readable when it gates a step, suppresses
one, overrides a cooldown or charge count, or gates a stat affix; the rest
promise things that live in code, and `bench talents` counts both on your
install. Slotting one by hand
still pins it, which is how you ask *what does the rest of the build look like
if I take this*.

### Optimize

Press **Optimize** and the search fills every slot and socket you did not pin,
picks the skills, allocates the tree, slots the runes, hands out infusions,
and plays a 200-second fight. It runs in a worker thread and streams progress
while it goes; a full class from nothing takes about three minutes (Warrior,
Mage), eight (Priest) and twelve (Rogue) on build 25959898, as timed for
this page one after the other on a machine that was running the suite and
two other searches beside them - alone each is quicker. The Priest's
is the one that grew: a build that holds Sunlight is played in several
orders (see [The fight](#the-fight)).

The **Infusions** block under the sheet is where the set layer is read and
steered. On your side it chooses what the optimizer may hand out (the lit
orbs) and what it takes an unowned piece's bonus roll to be. On the result it
shows the sets worn — pieces, the set rank reached — what of each set is in
the number, everything the set does that is NOT scored, folded under it, and
each piece's bonus line: lit, dark (and why), or not stated.

The answer arrives on a **second sheet beside yours**, marked `read-only`:

![The result sheet beside yours, with the damage meter beneath it](docs/img/optimize.png)

Nothing on the right can be edited — it is the search's answer, not a build in
progress — but every tooltip works, and its own **Profile / Talents / Runes**
tabs show what it chose in the tree and the rune page. **Apply to editor**
moves the whole thing to your side, where it becomes yours to change; **Save
build (.json)** writes the same envelope `--json` writes, which
`bench optimize --build <file>` reads back and reproduces exactly.

Under it, the damage meter, in the game's names and icons:

![The damage meter: dps, total, share and hit count per ability](docs/img/meter.png)

Per row: dps, total damage, share of the whole, and **hits** — damage events,
the same thing an in-game meter counts. `not modelled: 2 abilities` at the
bottom expands into what the model could not score and why, which is the part
of the answer worth reading before you trust the rest of it.

The **Damage | Timeline** switch above the meter shows the fight in its place:
one row per ability, with its icon and name, and one mark per use along a time
axis in seconds, as long as the use held you. Hover a mark for when it was
pressed and what it dealt. **+** and **−** zoom, **Whole fight** fits all 200
seconds in the pane, and the timeline scrolls sideways. It is one fight: the
first of the fights the price is the mean of.

Under both, the **Priority list** the fight was played with, top to bottom, in
the game's names, each line's condition in words. Where the look-ahead won (see
[The fight](#the-fight)), the list says so: no single list describes that
fight, and the one shown is the order it started from.

---

## The command line

| | |
|---|---|
| [`optimize`](#bench-optimize) | fill every unpinned slot and socket with the best combination |
| [`sheet`](#bench-sheet) | the stat sheet a build produces, with rating→percent conversions |
| [`rank`](#bench-rank) | rank every item that fits one slot against your current build |
| [`items`](#bench-items) | every item legal in a slot for a class |
| [`shops`](#bench-shops) | what can be bought, where and for how much, and every way the install hands an item out |
| [`weapons`](#bench-weapons) | every mainhand, ranked at one stat corner |
| [`layouts`](#bench-layouts) | the best full build for every ordered (mainhand, arsenal) pair |
| [`rotation`](#bench-rotation) | search for the rotation a weapon wants, and the kit that goes with it |
| [`talents`](#bench-talents) | the talent trees and runes, and how much of them is readable |
| [`targets`](#bench-targets) | what the world actually resists, and what penetration buys |
| [`profiles`](#bench-profiles) | the stat corners a weapon or a rotation can be compared at |
| [`classes`](#bench-classes) | the playable classes and what they scale off |
| [`slots`](#bench-slots) | the slots, their share of the stat budget, and which augments they host |
| [`rarity`](#bench-rarity) | which rarities each slot can reach, and how that is derived |
| [`audit`](#bench-audit) | every assumption and gap in the model |
| [`ui`](#quick-setup) | the same sheet in your own browser |
| [`update`, `verify`](#the-patch-day-commands) | the patch-day pipeline, and the model against a recorded capture or another program's combat log |
| [`sessions`](#bench-sessions) | the in-game sessions a build owes, planned |
| [`import`](#importing-a-character-sheet) | what a character sheet or a combat log says, as the bench reads it |
| [`submit`](#sending-a-fight-to-the-project) | one fight for the project: its log and the build an exporter wrote, checked, names removed, as one zip |

Every command takes `--class`, `--level`, `--target`, `--fight`, `--goal`,
`--game` and the pins, and every command that builds takes `--import <file>`,
a [character sheet](#importing-a-character-sheet) as the build to start from;
`bench --help` prints the lot, each flag defined once. A flag the command line
does not read is refused with the nearest names (`unknown flag --target-lvl -
did you mean --target-level?`) where it used to run the defaults in silence,
and so is a flag only another command reads (`--branch` outside `shops`, a
flag of `verify`'s on any other). `--json <file>` writes a command's
result as JSON wherever there is one to write - a build `--build` reads back
(`sheet`, `rank`, `optimize`, `rotation`, `layouts`) or a report (`audit`,
`talents`, `verify`, `import`, `update`, `shops`, `sessions`) - and a bare
`--json` prints it instead, except where only a file makes sense (`optimize`,
`rotation` and `layouts` need the file named, and `update` writes
`bench-drift.json`). A command that writes no JSON refuses the flag.
Every command prints its
provenance first — the tool's version, the fingerprint of the `data.cdb` and
`hlboot.dat` it read, and where it read them:

```
farever-bench 0.10.0
cdb bc7ee48e  boot c7173926  game E:\SteamLibrary\steamapps\common\Farever
```

That header is elided from the examples below. Long outputs are trimmed, and
the trim is marked `...`. The samples on this page were regenerated on
2026-10-17 from the commands shown, on Farever build 25959898 (the second
hotfix after the September 30 update) at level 25, unless one says
otherwise; your numbers follow your own install. Names are printed as the
game prints them: one port of the client's own text rule fills every
templated name, in the command line and the UI alike, and a name the rule
cannot fill prints the row's id (`bench update` lists those).

### Pinning

Pinning is the point. Anything you pin is held fixed and everything else is
optimised around it.

```bash
--pin chest=Chest_RManfish_Cle       # fix an item
--pin weapon1=Sword_Swarm*3          # fix an item at 3 upgrade stars
--pin trinket=none                   # force a slot empty
--pin feet/enchantfeet=none          # force one socket empty
--pin weapon1=Spear_Eruption@Epic    # a weapon at the rarity it rolled
--pin weapon1=Spear_Eruption^10*0    # the instance that dropped at level 10, unupgraded
--pin chest=Chest_EBee_Fig~Infusion_Bee_DPS/CritChance   # an infused piece
--no-augment weapon1                 # no augments at all on that slot
```

The grammar on an item is `id` `^instanceLevel` `@rarity` `*stars`
`~infusion`, every suffix optional but in that order, and `none` in place of
an item pins the slot empty. Slot and item names are matched loosely —
`chest`, `Chest`, `Slot_Chest` and `fingerleft` all work — and an ambiguous
name is an error that lists the candidates rather than a silent guess.

`@rarity` is for **weapons only**: only a weapon rolls one. Gear keeps its
row's rarity, so `--pin chest=Chest_RBee_Fig@Epic` is refused with the id of
the row that IS the Epic piece. With no `@rarity` on a weapon you get the
best the slot can reach, the same "assume the good version" default
`--stars max` already applies.

`~<infusion>` puts an infusion on a piece that can carry one (Epic armour
with a faction), by id or by name. `/<rating>` after it states the rating its
bonus line rolled, and a trailing `!` says the piece is Prismatic; `~none`
pins it not infused, and with no `~` part at all the search chooses the
infusion.

Three more pins are not gear:

```bash
--skills weapon1=GA_Craft_Skill1,GA_Craft_Skill2                # slot 2 of the 3 a weapon offers
--skills prayers=Smite,Life                                     # choose the prayer sequence
--rune Warrior_Berserk=Warrior_Berserk_M3                       # one rune slot; repeatable, =none empties it
--talent Warrior_Hemorrhage=1 --talent Warrior_Talent_Sever=1   # naming ANY node fixes the WHOLE tree
```

`--rune` is per slot: every other rune is still searched. `--talent` is not,
and cannot be — the tree has tier thresholds, and a half-pinned allocation is
not something the search can complete legally. Which is why the pair above is
two flags and not one: Sever is tier 1 in the Center branch and wants a point
below it, so pinning it alone is refused with the reason, not silently fixed
up. A wrong id in any of the three is an error that prints the ones that exist.

### `bench optimize`

Fill every unpinned slot and socket with the best combination.

```bash
bench optimize --class Warrior
```

```
Warrior 25 - maximising dps vs named boss (Ulserous: S 0.67/0.67)
upgrade stars: max for rarity   weapon mastery: rank 3, fully mastered   rarities: all   drop-rarity: rolled
withheld: 13 stat-bearing rows nothing in this install hands out (--include-all offers them; `bench audit` says how that was read)

SLOT           ITEM                                RAR        UPG    iLVL  FACTION  GIVES              INFUSION
Weapon1        Judgement                           Legendary  *****   370  World    ArmorPenetration                       rolled
Weapon2        Twin Pillars of Justice             Legendary  *****   370  Crimson  Fervor+CritChance                      rolled
OffhandWeapon  (empty)
Head           Visor of the Sea Titan              Epic               300  Manfish  ArmorPenetration   Overwhelming Tides
Neck           Necklace of Fracture                Uncommon           150  ArPen    ArmorPenetration
Shoulders      Jaws From Another World             Epic               300  Demon    Fervor             Balance of Justice
Chest          Cuirass of the Queenslayer          Epic               300  Bee      ArmorPenetration   Hive Venom
Back           Shroud of the Ancient King          Epic               300  Crimson  Fervor             Balance of Justice
Hands          Holy Crimson Gloves                 Epic               300  Crimson  Fervor             Balance of Justice
Waist          Shell Swimming Belt                 Epic               300  Manfish  ArmorPenetration   Overwhelming Tides
Legs           Mine Estrone's Safety Thigh Guards  Epic               300  Kobold   CritChance         Balance of Justice
Feet           Sabatons of the Golden Swarm        Epic               300  Bee      ArmorPenetration   Hive Venom
FingerLeft     Set Eye of Fracture                 Rare               260  ArPen    ArmorPenetration
Trinket        Raclette Pan                        Epic               300  Kobold   ArmorPenetration
FingerRight    Set Eye of Fracture                 Rare               260  ArPen    ArmorPenetration

INFUSION
  SET                 PIECES  RANK        SCORED
  Balance of Justice       4  2  (4) Set  +2.5 PhysicalMastery
                                          +2.5 MagicMastery
                                          +5 PhysicalMastery (Infusion_Crimson_DPS_Physical) and +5 MagicMastery (Infusion_Crimson_DPS_Magic), swapped every 10s in combat - one at a time, each up its share of the fight
  Hive Venom               2  1  (2) Set  Hive Venom (Infusion_Bee_DPS_Dot) on the foe: stacking to 5, applied on every status you land on the foe
  Overwhelming Tides       2  1  (2) Set  Wet (Infusion_Manfish_DPS_Status) on the foe: +2% DamageTakenModifier a stack, up to 3, one stack on every crowd control you try to apply and every knockback one of your hits applies
  Balance of Justice in this fight: +5 PhysicalMastery: up 50% of the fight; +5 MagicMastery: up 50% of the fight
  Hive Venom in this fight: Hive Venom: 100 ticks, 26.1 dps
  Overwhelming Tides in this fight: Wet: 2.99 of 3 stacks on the foe on average, up 100% of the fight, 145 applications
  bonus stat: 8 with no roll stated, priced at 0 (up to 65 rating if the faction-matched ones are lit)
  searched: 13 of 15 infusions; an unowned piece's bonus roll is priced at 0 (--infusion-stat best|<rating> to ask)
  withheld: Resine Armor - Queen Honeyzabeth drops it on Heroic only (loot table Cleodora_LT2), and Heroic is not released for Honeyzabeth’s Hivetrunk (heroicReleaseStatus Development, which $HData.checkStatus@21563 refuses)
  withheld: Honorable Defender - High Inquisitor Chakram drops it on Heroic only (loot table Phrixes_LT2), and Heroic is not released for Chakram's Chapel (heroicReleaseStatus Development, which $HData.checkStatus@21563 refuses)
  (--infusions all offers them anyway)

AUGMENTS
SLOT         SOCKET         AUGMENT                           EFFECT
Weapon1      EnchantWeapon  Magic Formula: Devote
Weapon1      Demon          Corrupted Gift                    -40 SpellPenetrationRtg +40 ArmorPenetrationRtg
Weapon2      EnchantWeapon  (none)
Weapon2      Demon          Corrupted Gift                    -40 SpellPenetrationRtg +40 ArmorPenetrationRtg
Head         DemonSigil     Sigil of Bet'Hatesht              grants Surge of Violence - a next-cast register
Neck         Jeweller       Cursed Eye of Brutality           +9 CritChanceRtg +9 FervorRtg +9 ArmorPenetrationRtg -9 SpellPenetrationRtg
...

TALENTS
  16 of 16 points spent, 1 granted by a sigil
  TIER  BRANCH  TALENT             RANK                    GIVES
  4     Left    Surge of Violence  from sigil              a next-cast register
  0     Root    Hemorrhage                                 35% of physical crits as a bleed
  1     Center  Sever                                      +20% crit damage on weapon skills
  1     Left    Seasoned Soldier                           +1 Rage per crit
  2     Left    Bloodletting       2/2                     +20% damage on bleeds
  3     Left    Bruise                                     +4% damage physical
  2     Left    Exsanguination     2/2                     +20% crit chance on bleeds
  3     Left    Master-at-arms     1/2                     +15% crit damage attack-or-combo
  1     Right   Rage Shield                    gate point  nothing readable
  2     Right   Bloodfeast         2/2                     +30% of it healed back on bleeds
  3     Right   Hold the Line      2/2                     status
  3     Right   Zealous Warrior    2/2                     +4 Fervor

SKILLS
POOL              SLOTS  TAKEN
main-hand skills  2/2    Rampage, Shockwave                            always on: Domination
arsenal skills    2/3    Iron Cyclone, Zeal                            not taken: Zealous Spins
class skills      4/5    Charge, Battle Shout, Surging Force, Berserk  not taken: Ignore Pain

not scored in this build (5) - --verbose for what and why

RUNES
  SKILL          SLOTTED              READABLE  WHAT IT CHANGES
  Raging Smash   Scent of Battle      3/3       changes its cost
  Charge         Juggernaut           3/3       +5 Rage
  Ignore Pain    (none)               0/3
  Battle Shout   Battle Fury          1/3       nothing this model can read
  Surging Force  Concentrated Impact  2/3       +40% damage at one target
  Berserk        Releasing the Beast  1/3       overrides cooldown
...

Primary
  attribute  value
  Strength     195
  Dexterity     46
  Intellect     28
  Faith         28
  Vitality     249

Offence
  attribute                value
  WeaponPower              49.43
  CritChanceRating            84  -> CritChance 4.42pp   +1 = +0.0526pp
  CritChance               14.46
  CritDamage              154.46
  ArmorPenetrationRating     479  -> ArmorPenetration 63.05pp   +1 = +0.1316pp
  ArmorPenetration         63.05
...

DAMAGE
                               DPS   DAMAGE  SHARE  HITS
  overall                    841.7  168,339          512
  Hemorrhage                 181.8   36,360  21.6%   100
  Rampage                    168.2   33,641  20.0%    13
  Iron Cyclone               124.1   24,813  14.7%    76
  Raging Smash               107.4   21,477  12.8%    45
  Brutal Frenzy (filler)      52.0   10,395   6.2%    29
  GA_Base_Attack              43.0    8,609   5.1%    49
  Shockwave                   42.7    8,533   5.1%     8
  GA_Base_Attack2             29.0    5,800   3.4%    33
  GA_Base_Attack3             27.1    5,418   3.2%    31
  Hive Venom                  26.1    5,224   3.1%   100
  Charge                      22.3    4,454   2.6%    13
  Brutal Frenzy (triggered)   10.9    2,181   1.3%    10
  Surging Force                7.2    1,435   0.9%     5
```

Four things in that output arrived with the September 30 update, and each is
a statement about what the number does and does not contain:

- **`withheld:`** — rows the item sheet authors and nothing in your install
  hands out are not offered, and the line counts them by kind: since that
  sample it also holds back rows whose id reads like a dev or test row and
  rows with no name (or a placeholder one) that nothing names. Where a store
  the reader needs could not be read, the line says so and that no other row
  could be shown to be unobtainable. `--include-all` offers them all; `bench
  items` prints each one's reason.
- **The INFUSION block.** An infusion is a set passive on a piece of Epic
  faction armour, and its rank is the count of pieces carrying the SAME one
  against 2 / 4 / 6. `SCORED` is what of each set is in the number, one row
  per part, followed by what that part came to in this fight. When a set
  also does something NOT scored, a line under it counts those sets and
  `--verbose` names what is left out; none of these three does.
- **`bonus stat: ... priced at 0`.** An infused piece also rolls a bonus
  rating when it is looted. Nobody owns the pieces a search invents, so the
  roll is not assumed: `--infusion-stat best` or `--infusion-stat CritChance`
  asks what it would be worth, and a pin states one outright.
- **What an infusion does is read; when it fires is partly measured; how
  much it deals is not.** None of the four captured characters wears one.
  Other players in the same log do - 9,657 rows of 20 infusion statuses and
  steps from 33 of them, with no build, sheet or set rank behind them. Those
  rows settle when three sets fire and how often (Seals of Atonement once
  per damage instance of the wearer's own swings, Hive Venom's two-second
  clock and its stacks, Fermentation one stack per damage instance of a
  weapon skill) and no amount. `bench audit` has an entry per priced set
  with its counts and the reading that would settle the rest.

A line added since: **`beaten outright:`** counts, slot by slot, the pieces
the search never tried. Another piece for the same slot pays at least as
much on every stat line and more on one, and nothing is lost by the swap.
The skipped piece grants no skill, takes no infusion, has no socket the
other lacks, and has the same faction where it names one. The beater grants
no skill either, and is not held to one copy, so both ring slots can wear it.
The level-35 green necklaces and rings stay: no other piece pays as much of
their one rating. They are the world-loot Uncommons below your level, the
starter pieces, a Rare faction piece next to its Epic twin, a low craft ring
next to a higher one: at level 35, about three in five of a class's
candidates and none of its weapons. The `--json` file names each piece and
its beater. `bench items` and `bench rank` still list them all.

One line of that output is a correction the first capture on this build
forced: `Weapon2 EnchantWeapon (none)`. An enchant is a skill its formula
grants, and the weapon in your arsenal hands out no skill from its sockets.
READ: `st.item.Gear.getSkills@9762` skips its first loop for a piece in
`Slot_Weapon2` (ops 4-6) and runs its second only when `canGiveSlotSkills`
holds (ops 76-79), which `st.item.Weapon.canGiveSlotSkills@9839` answers
false for the hero's secondary weapon (the numbers of build 25959898). MEASURED 2026-10-13: a Rogue with
Devote in her arsenal daggers logged not one Devote stack in 15,489 damage
rows, beside 1,531 Flaming Weapon hits from her main hand. The stat lines of
a socketed augment are affixes and still count, which is why Corrupted Gift
stays in the arsenal's Demon socket. Until then the search had put a second
enchant there and priced it.

In TALENTS, `gate point` tags a node the bench cannot read and the
allocation cannot lose: a tier it took stands on that point. A point in an
unreadable node that nothing stands on is handed back rather than spent
blind - the default Mage search printed `14 of 16 points spent, 2 unspent` -
and `bench talents` says both. A talent tree the search does not enter
because the data does not release its root is named with why (`N points
unspent: the X tree is not entered - ...`), and so is a Demon sigil whose
node sits in a tree the client shuts: the search withholds it, one line
each under AUGMENTS, and `--include-all` or a pin of the socket offers it.
`--json` carries both as `talentTreesNotEntered` and `withheldSigils`.

`--infusions learnable|all|none|<list>` says which infusions the search may
hand out (the default leaves out the ones your install shows to be
unobtainable), and `--tick-source instigator|carrier` switches whose Fervor,
mastery and crit a status tick takes — the unit that applied it, the rule
read on build 25782799 and measured on one foe-worn poison on 2026-10-13, or
the unit wearing it, the 2026-08-11 build's rule.

`--verbose` adds back everything that *explains* a number rather than being
one: the search trace, the rotation and its reasoning, the cause of every
refusal, the talent coverage note, and the assumptions-and-gaps list. `--json
<file>` writes the whole envelope, and `--build <file>` reads it back and
reproduces the run — its recorded goal, target, level, fight and pins become
the defaults, so a saved build is a starting point as well as a record.

A default search runs for many minutes, so it says where it is on stderr:
the seed and pass (or the polish round), the builds priced at each count of
timelines, the best score a finished seed reached, the time spent, and the
time left once a seed has been timed - `unknown` before that, never a guess.
On a terminal it is one line redrawn in place; anywhere else, a plain line at
each seed and once a minute. stdout and `--json` are the same with it as
without. The builds are priced on worker threads, one a core but one, a
gigabyte each out of half the free memory (`--workers <n>`; `0` for one
thread). The search still takes every decision itself, in its own order,
from the same prices, so the answer is the same at any count; only the wait
is shorter. Each seed is climbed over the search's own 8 timelines; the
seeds' builds are ranked over the engine's 512, and the winner's polish
prices each comparison 8 cannot tell apart over 64 and then 512. A build
over 64 that its paired timelines already part from one over 512 is not
priced again over 512, unless the pairs differ by one amount on every
timeline: that is no spread to judge by, and it climbs. Both rules buy time;
on every case measured (the changelog has them) the search found the same
answer without them. Each can be turned off: `--settle-seeds` settles
every seed's comparisons as the winner's are, and `--settle-unpaired` prices
every close pair again over 512. With both, the search runs as it did before
these rules, slower.

### `bench sheet`

The stat sheet a build produces, with the rating→percent conversions.

```bash
bench sheet --class Warrior --pin weapon1=GA_Craft
```

```
SLOT           ITEM       RAR        UPG    iLVL  FACTION  GIVES
Weapon1        Judgement  Legendary  *****   370  World    ArmorPenetration  rolled
Weapon2        (empty)
...

SKILLS
POOL              SLOTS  TAKEN
main-hand skills  2/2    Rampage, Shockwave                                always on: Domination
class skills      4/5    Charge, Ignore Pain, Battle Shout, Surging Force  not taken: Berserk

not scored in this build (3), by cause:
  conditional  it procs, but only while something this reader cannot evaluate holds
    Rampage (GA_Craft_Skill1)
  gated off  its script gates it on a rank or a talent this build does not have
    Ignore Pain (Warrior_IgnorePain#SelfHeal)
  off against this target  read and correctly worth zero against this target - a stunnable one moves it
    Domination (GA_Craft_Passive)
      Domination is read, and its clause is worth zero here: dmgMult +0.25 on every hit against a crowd-controlled target, and this target is immune to crowd control (unit flags: Boss) - nothing this build casts can put it in that state

Primary
  attribute  value
  Strength      88
  Dexterity     28
  Intellect     28
  Faith         28
  Vitality     108
...

METRIC                        VALUE
damage / s                    141.3  <- goal
healing / s                     0.0
shielding / s                   0.0
effective HP                  1,174
  physical / magical  1,174 / 1,174  reduction 0.0% / 0.0%
time on cooldowns             38.0%  62.0% swinging, 0.1% idle
fight                          200s  one 200s fight, procs at their expected rate

ROTATION   attacks 0.66/s, combos 0.17/s
  played both ways over a 8s lookahead and kept the better: priority order 141.3, sequenced 140.5 - nothing here rewards ordering, so priority order stands
  SKILL            KIND       PER CAST    EVERY  SHARE
  Rampage          active        764.8   15.38s    20%
  Brutal Frenzy    filler        111.2    5.71s    15%
  GA_Base_Attack   filler         54.5    4.00s    19%
  Raging Smash     active        107.0    8.00s     5%
  Shockwave        active        313.9   25.00s     4%
  GA_Base_Attack2  filler         54.3    4.55s    15%
  GA_Base_Attack3  filler         54.4    5.41s    13%
  Charge           active         80.2   15.38s     7%
  Brutal Frenzy    triggered      68.8   17.14s         Brutal Frenzy's Attack step is played on the combo finisher, once for every hit the swing lands, 25% of the time - and again on its own hit, which rolls the same chance
  ...
```

The unscored list is grouped by **cause**, and three of the causes are not
gaps at all: `off against this target`, `off at this target health` and
`off in this build` are things the tool read, answered, and found worth zero
for the fight you described — with what would switch each on printed under
it. Here Domination's rank-3 bonus needs the target to be crowd-controlled
and the default boss cannot be; `--target dummy` moves it.

After the rotation, two more blocks: the **priority list** the fight was played
with, each line's condition in words, and the **timeline**, the first 10 seconds
of the fight press by press: when each press and swing started, what it dealt
itself and how long it held you. `--json` carries both whole, as
`priorityList` and `timeline` (the list also as text `--rotation-file` reads),
and so does the file `bench optimize --json` saves. Where the look-ahead's
sequence won, the list block says no single list describes the fight.

```
PRIORITY LIST   the look-ahead sequence won (3,567.5 against 3,274.8 in priority order): ...
  #  SKILL               KIND             WHEN
  1  Blinding Light      arsenal skill    whenever it is ready  Staff_Censer_Skill2
  2  Storm Flip          weapon skill     whenever it is ready  Thrown_Thunderlink_Skill1
  ...

TIMELINE   the first 10s of the one fight played, as the look-ahead's sequence played it; --json holds the whole fight
     AT  SKILL                KIND              DAMAGE  HOLDS YOU
  0.00s  Crusader             class skill          0.0      0.82s
  0.82s  Blessing of Fervor   class skill          0.0      0.47s
  1.30s  Blinding Light       arsenal skill    1,181.5      0.38s
  ...
```

Nothing is searched here: `sheet` evaluates exactly the build you describe,
which makes it the command to reach for when you want to know what one specific
set of gear does — and, run twice with one pin changed, what that change is
worth. `METRIC` is every goal at once, so a dps run still tells you what it cost
you in effective health.

### `bench rank`

Rank every item that fits one slot, against your current build.

```bash
bench rank --class Warrior --slot chest --pin weapon1=GA_Craft
```

```

Warrior 25 - ranking Chest by dps vs named boss (Ulserous: S 0.67/0.67)

  ITEM                      RAR       ROLL  UPG  FACTION  GIVES                                DPS    DELTA
  Chest_EBee_Fig            Epic                 Bee      ArmorPenetration                   156.7  +10.89%
  Chest_RBee_Fig            Rare                 Bee      ArmorPenetration                   153.3   +8.52%
  Chest_RCrimson_Fig_Craft  Rare                 Craft    ArmorPenetration                   149.9   +6.11%
  Chest_ECrimson_FigCle     Epic                 Crimson  Fervor                             149.5   +5.83%
  Chest_EKobold_FigAss      Epic                 Kobold   CritChance+ArmorPenetration        148.9   +5.36%
  Chest_EManfish_FigWiz     Epic                 Manfish  ArmorPenetration+SpellPenetration  148.5   +5.15%
  Chest_EDemon_FigCle       Epic                 Demon    Fervor+SpellPenetration            148.3   +4.95%
  Chest_RCrimson_FigCle     Rare                 Crimson  Fervor                             148.2   +4.87%
  Chest_RManfish_FigWiz     Rare                 Manfish  ArmorPenetration+SpellPenetration  147.4   +4.31%
  Chest_RDemon_FigCle       Rare                 Demon    Fervor+SpellPenetration            147.1   +4.15%
  ...

... 14 more (--all to see them)
```

The Epic chest and the Rare one of the same family are two rows of the
ranking, because they are two items: gear does not roll a rarity. The `ROLL`
column is filled on a weapon slot, where one weapon is one row per rarity a
drop at your level can come out as, with its share (`--slot weapon2`:
Legendary 1%, Epic 27%).

Every row is the whole objective re-evaluated with that item equipped, not a
stat weight — see [why not stat weights](docs/MODEL.md#why-not-stat-weights).

### `bench items`

Every item legal in a slot for a class.

```bash
bench items --class Warrior --slot chest
```

```



Chest_C_BaseClothes       White Shirt                           Common                0     (scales)  -        -                                          -
Chest_Starter_Fig         Squire's Brigandine                   Common                0   25 (row 1)  -        -                                          -
Chest_Z1U1_Fig            Reinforced Hauberk of the Exile       Uncommon              0   25 (row 2)  -        -                                          -
Chest_Z1U2_Fig            Reinforced Hauberk of the Trespasser  Uncommon              0   25 (row 8)  -        -                                          -
Chest_RBee_Fig            Whirring Gem of Apix                  Rare                  0     (scales)  Bee      ArmorPenetration                           -
Chest_EBee_Fig            Cuirass of the Queenslayer            Epic                  0     (scales)  Bee      ArmorPenetration                           CritChance/Fervor/SpellPenetration
Chest_RCrimson_Fig_Craft  Scarlet Breastplate                   Rare                  0           20  Craft    ArmorPenetration                           -
...
Chest_RKobold_FigAss      Cantal Goya's Breastplate             Rare                  0            6  Craft    ArmorPenetration+CritChance                -
Chest_EKobold_FigAss      Breastplate of Chuck "No Rice"        Epic                  0     (scales)  Kobold   CritChance+ArmorPenetration                Fervor/SpellPenetration
...
Chest_RManfish_FigWiz     Fin Armor                             Rare                  0     (scales)  Manfish  ArmorPenetration+SpellPenetration          -
Chest_EManfish_FigWiz     Warplate of the Meropsian Reef        Epic                  0     (scales)  Manfish  ArmorPenetration+SpellPenetration          CritChance/Fervor
...
Chest_RCrimson_FigCle     Breastplate of Recklessness           Rare                  0     (scales)  Crimson  Fervor                                     -
Chest_ECrimson_FigCle     Vestplate of the First Zealot         Epic                  0     (scales)  Crimson  Fervor                                     CritChance/ArmorPenetration/SpellPenetration
...
Chest_RDemon_FigCle       Soul Visage                           Rare                  0   25 (row 1)  Demon    Fervor+SpellPenetration                    -
Chest_EDemon_FigCle       Chaotic Embrace                       Epic                  0   25 (row 1)  Demon    Fervor+SpellPenetration                    CritChance/ArmorPenetration

LVL: the level an unpinned piece is priced at. "N (row n)": the row authors level n and the piece is priced at N - a weapon or worn armour as a drop at yours, its row level being a floor, or a piece every source of which makes it higher (--drops authored prices a drop at n; --pin <slot>=<item>^n names one instance).

INFUSE: the ratings the piece's infusion bonus can roll (the ones it does not already pay).
```

`GIVES` is the item's secondary stat, and it is decided by the **faction**, not
by the item: the same Manfish chest gives a Priest Fervor and a Warrior
ArmorPenetration out of one data row. Gear with no faction has no secondary
stat at all.

`INFUSE` marks the pieces that can carry an infusion — Epic armour with a
faction — with the ratings its bonus line can roll. Since that sample the
table always carries a `SOURCE` column, as `bench rank` and `bench weapons`
do: where a row comes from - a merchant and its price, loot, a recipe - read
from the loot tables, the level files inside the paks, the merchants' lines
and the compiled code. A merchant leads only when its copy is the one
priced; otherwise the cell says the level the merchant makes it at. The rows
held back are listed under the table with their reasons (nothing hands them
out, a dev or test id, no name), and a row the tool cannot judge is offered,
not withheld. On a weapon slot `ROLL` carries the share of each rarity.

`LVL` is the level the piece is priced at, not the one its row authors. A
weapon and a piece of worn armour stand at the level of the drop, with the
row's level as a floor, so a row that authors level 1 prints `25 (row 1)` on a
level-25 character; `(scales)` marks a row that authors none. The 2026-10-13
capture holds it for armour (eight Demon armour rows that author level 1 were
logged at 25 or 24). Jewellery is priced at its row's level, which is an
assumption the same capture does not hold - two necklaces that author 15 were
logged at 17 - and `bench audit` carries both numbers.

### `bench shops`

What can be bought, where and for how much, and every way the install hands
an item out.

```bash
bench shops                     # the merchants and their offers, judged for the live server
bench shops --all               # the shut offers too, and every way of naming an item
bench shops --branch beta       # judged for another server: live, beta, or a Steam branch name
bench shops --json <file>       # the whole record, for bench update --acquisition-from on the next build
```

A merchant's line is read the way the client reads it: the item, the price
it states or the game's default price, the currency, the conditions
(reputation, a release gate, whether the merchant is placed in the world at
all) and the level the piece arrives at - the line's own level where it
names one, else the item's row's. `MERCHANTS` lists every merchant with its
gate and what it is paid in, and `GEAR ON OFFER` every stat-bearing row an
open merchant sells, with the merchant's row (two placements that share a
name can ask different prices). A merchant's later line for an item it
already sells is shadowed, and said. The premium currency, and anything
bought with money, is marked as such and is never a budget - nothing
downstream spends it. `--branch` places the server by the game's own rule;
only a merchant gated to the Beta differs between them, and every other
command judges for the live server.

Underneath is the acquisition record: every place the data and the level
files name an item or a loot table, keyed by the shape of the path. A shape
nobody has reviewed - a new sheet, a new column, a new structure in the
level files - is flagged here, and `bench update` routes it as model work
on every run until it is read in the client's code and listed in
`src/sources.mjs`'s reviewed set. That is how a way of obtaining gear the
game has not shipped yet would arrive: as a shape, before anyone reads it.

### `bench weapons`

Every mainhand, ranked at one stat corner.

```bash
bench weapons --class Warrior --profile armorpen
```

```
Warrior 25 - every mainhand, ranked by dps vs named boss (Ulserous: S 0.67/0.67)
profile: ArmorPenetrationRating at 100  - every stat pinned to 50, ArmorPenetrationRating to 100
  pinned: Strength 50   Dexterity 50   Intellect 50   Faith 50   Vitality 50   Armor 50   MagicArmor 50   CritChanceRating 50   ArmorPenetrationRating 100   SpellPenetrationRating 50   FervorRating 50
  ! these stats are pinned to flat values, not earned from gear - the number is a comparison between builds on the same rig, never a dps anyone will read in game
14 weapons in 88.2s   weapon mastery: rank 3   skills, talents and runes chosen per weapon   arsenal: searched   no armour, no offhand, no augments

  DPS  VS BEST  WEAPON                                   HANDS       CHAIN  SLOTS  SKILLS TAKEN                          GAPS
245.8     0.0%  Judgement                                THWeapon    4      2/2    Rampage, Shockwave                    3
233.7    -4.9%  Wingsabers                               DualWeapon  5      2/2    Hiveborn Blossom, Swarmstrike Accord  2
217.6   -11.4%  Twin Pillars of Justice                  DualWeapon  4      2/2    Zealous Spins, Iron Cyclone           5
211.8   -13.8%  Pocket Hive                              THWeapon    4      2/2    Reverse Honey Spin, Brood Leap        5
206.5   -16.0%  Iron Fins of the Leviathan               DualWeapon  5      2/2    Abyssal Fury, Groundswell Strike      3
184.6   -24.9%  Worldsplitter                            THWeapon    4      2/2    Tear Reality, Dark Gift               3
181.4   -26.2%  Lady Bee’s Ceremonial Stinger            LongWeapon  4      2/2    Stingerang, Apix Dash                 6
174.1   -29.2%  Beefury, Blessed Blade of the Farseeker  OHWeapon    4      1/1    Hive's Sunder                         2
173.0   -29.6%  Cheese Moon                              OHWeapon    4      1/1    Bonethrow                             2
166.7   -32.2%  Martyr of Enripit                        THWeapon    4      2/2    Wild Whirlwind, Outburst              4
158.5   -35.5%  Light Practice Sword                     OHWeapon    4      1/1    Cleave                                1
156.7   -36.3%  Amon Ram, the Creator                    OHWeapon    4      1/1    Ram Veil                              4
155.1   -36.9%  Glory                                    OHWeapon    4      1/1    Conquer                               5
 78.0   -68.3%  Large Butterfly Net                      THWeapon    0                                                   2

NOT SCORED (27) - what these weapons declare that the model cannot price
  Rampage  Rampage's own damage IS scored; what is not is the cooldown it gives Shockwave - its script resets Shockwave's cooldown from an onKill hook, an event this fight does not produce, so Shockwave comes back slower here than in game
  Domination  Domination is read, and its clause is worth zero here: dmgMult +0.25 on every hit against a crowd-controlled target, and this target is immune to crowd control (unit flags: Boss) - nothing this build casts can put it in that state
  ...
```

`CHAIN` is the number of links the weapon's own row lists, finisher included,
and nothing pads it: Twin Pillars of Justice plays 4 where its weapon class
declares 5, because nothing in the September 30 build reads that length any
more. The run says so on the weapon's own line under `NOT SCORED`.

The `--profile` is the point of this command and is explained
[below](#comparing-weapons-without-the-gear-in-the-way): it pins every stat to
a flat number so two weapons differ only in the kit they grant and the
coefficients they scale by, never in which is the better stat stick.
`--across` re-runs the ranking at every corner and reports how far it moves.

### `bench layouts`

The best FULL build for every ordered (mainhand, arsenal) pair.

Where `weapons` compares mainhands on a bare rig, `layouts` gives each pair a
**whole build** — armour, offhand, augments, arsenal skills, talents and runes
searched per pair — and ranks the results. It is the expensive one.

```bash
bench layouts --class Warrior --main GA_Craft --restarts 1 --show 1
```

```
Warrior 25 - the best full layout for every ordered (mainhand, arsenal) pair, by dps vs named boss (Ulserous: S 0.67/0.67)
  1 mainhands x 18 arsenals = 17 pairs, each a full optimize (1 restart) over armour, offhand, augments, arsenal skills, talents and runes
  reports land in bench-layouts-Warrior-dps/ as they finish - index.json is the ranking so far, each pair file reloads with --build, and an existing file resumes instead of recomputing

  DPS  VS BEST  MAIN HAND  OFFHAND  ARSENAL                                  ARSENAL SKILLS                                       TALENTS
841.7     best  Judgement  -        Twin Pillars of Justice                  DM_Multispin_Skill2, DM_Multispin_Passive            12 nodes
783.7   -6.90%  Judgement  -        Martyr of Enripit                        GS_Nova_Skill1, GS_Nova_Passive                      12 nodes
746.7  -11.29%  Judgement  -        Worldsplitter                            GA_Demon_Skill1, GA_Demon_Skill2                     11 nodes
724.6  -13.92%  Judgement  -        Wingsabers                               DS_Bladeleaf_Skill1, DS_Bladeleaf_Passive            11 nodes
708.3  -15.85%  Judgement  -        Cheese Moon                              Axe_Boomerang_Skill1, Axe_Boomerang_Skill_Passive    12 nodes
699.5  -16.90%  Judgement  -        Beefury, Blessed Blade of the Farseeker  Sword_Swarm_Skill1, Sword_Swarm_Passive              12 nodes
698.5  -17.01%  Judgement  -        Iron Fins of the Leviathan               DA_Water_Skill1, DA_Water_Skill2                     12 nodes
697.4  -17.14%  Judgement  -        Pocket Hive                              GM_MassGrab_Skill2, GM_MassGrab_Passive              13 nodes
692.4  -17.74%  Judgement  -        Light Practice Sword                     Sword_Start_Skill1                                   13 nodes
675.9  -19.70%  Judgement  -        Lady Bee’s Ceremonial Stinger            Spear_Goo_Skill1, Spear_Goo_Passive                  12 nodes
660.5  -21.52%  Judgement  -        Rough Shield                             Shield_Start_Skill1                                  11 nodes
639.9  -23.97%  Judgement  -        Glory                                    Sword_Craft_Skill1, Sword_Craft_Passive              12 nodes
633.2  -24.77%  Judgement  -        Dominion                                 Shield_Craft_Skill1, Shield_Craft_Passive            12 nodes
620.5  -26.28%  Judgement  -        Large Butterfly Net                      -                                                    11 nodes
613.7  -27.09%  Judgement  -        Crabgantua's Kneecap                     Shield_OrbitWater_S1, Shield_OrbitWater_P            13 nodes
603.7  -28.27%  Judgement  -        Amon Ram, the Creator                    Mace_Benediction_Skill1, Mace_Benediction_Passive    12 nodes
568.2  -32.49%  Judgement  -        Magma Mia                                Shield_Firebreath_Skill1, Shield_Firebreath_Passive  12 nodes
  17 of 17 pairs legal, 2979.8s

==============================================================================
Judgement  +  Twin Pillars of Justice (arsenal)   dps 841.7
==============================================================================

SLOT           ITEM                                RAR        UPG    iLVL  FACTION  GIVES              INFUSION
Weapon1        Judgement                           Legendary  *****   370  World    ArmorPenetration                       pinned
Weapon2        Twin Pillars of Justice             Legendary  *****   370  Crimson  Fervor+CritChance                      pinned
OffhandWeapon  (empty)
Head           Visor of the Sea Titan              Epic               300  Manfish  ArmorPenetration   Overwhelming Tides
Neck           Necklace of Fracture                Uncommon           150  ArPen    ArmorPenetration
Shoulders      Jaws From Another World             Epic               300  Demon    Fervor             Balance of Justice
Chest          Cuirass of the Queenslayer          Epic               300  Bee      ArmorPenetration   Hive Venom
...
```

That run was 17 pairs at the cheapest setting and took fifty minutes, with the
full suite and two other searches running on the same machine. Each pair is a
full optimize: a search that also plans infusion sets plays 1.2 to 2 times
the fights it did before the September 30 update, and a Priest's, which plays
a build holding Sunlight in several orders, about four fights an evaluation
where it played one. Its best pair is the default optimum above, 841.7. Drop
`--main` and it sweeps every mainhand too, which on the Warrior is 14 × 18.
Which is why **every report is written to disk as it finishes**: one JSON per
pair plus a live `index.json`, so a crash or a `Ctrl+C` resumes instead of
restarting rather than losing the afternoon. Since that sample the default
folder is `bench-layouts-<class>-<goal>-<run>/` (moved with `--out <dir>`),
`<run>` naming what the run is computed under less its code and restarts -
the game's data, bytecode and level files, and every setting - so another
build, or other settings, sweep beside the last one and not over it.
Re-running skips only the pair files computed under the same run (the same
game files and settings, the same model code under `src/` and `bin/`, and at
least as many restarts); any other pair file is computed again and written
over, and the run says why before it starts. A pair whose file cannot be
written is still ranked, marked not saved in `index.json`, and the run exits
1. `--fresh` recomputes every pair, `--arsenal` narrows the other half,
`--restarts <n>` trades depth for time (default 3), `--show <n>` prints the top
layouts in full, `--json <file>` also collates every pair into one file, and
any pair file reloads into a normal run with `--build`.

### `bench rotation`

Search for the rotation a weapon wants, and the kit that goes with it.

```bash
bench rotation --class Warrior --profile armorpen \
  --pin weapon1=GA_Craft --pin weapon2=GA_Demon --restarts 60 --across
```

```
Warrior 25 - searching for a rotation, maximising dps vs named boss (Ulserous: S 0.67/0.67)
profile: ArmorPenetrationRating at 100  - every stat pinned to 50, ArmorPenetrationRating to 100
  ...
main hand GA_Craft   arsenal GA_Demon
1167525 simulated fights in 1306.5s over 3 rounds of (rotation, then kit)
1697752 lists considered - 530227 of them were lists this search had already played, and were re-scored from the memo

ROTATION  - walk it top to bottom, press the first line that is ready
  #   SKILL          WHEN                                         PER CAST    EVERY
  1   Dark Gift      cd.Surging Force<=1                               0.0   33.33s
  2   Berserk        cd.Rampage<=0.5                                   0.0   66.67s
  3   Raging Smash   buff.Battle Shout.up                             86.2    7.14s
  4   Shockwave      always                                          287.7   20.00s
  5   Rampage        always                                          918.5   13.33s
  6   Battle Shout   ready.Tear Reality                                0.0  100.00s
  7   Dark Gift      debuff.Tear Reality.remains>=0.5 & rage>=10       0.0   33.33s
  8   Surging Force  debuff.Tear Reality.down                         45.5   40.00s
  9   Tear Reality   always                                          369.4   18.18s
  10  Raging Smash   holding.Dark Gift                                86.2    7.14s
  11  Charge         debuff.Tear Reality.remains>=1                   69.7   18.18s
  12  Dark Gift      cd.Tear Reality<=3                                0.0   33.33s
  anything not listed is never pressed; when no line matches, you swing.

WHAT IT IS WORTH
                                                      DPS  VS DERIVED
  derived order (what every other command reports)  210.1
  searched rotation                                 234.7      11.69%
  ROUND  SEARCHED    DPS  FIGHTS
  1      rotation  223.8  378670
  1      kit       225.8
  2      rotation  231.6  371827
  2      kit       232.9
  3      rotation  234.7  417028
  3      kit       231.9

AND WHETHER IT SURVIVES THE DICE  - 200 fights each, procs and crits rolled rather than averaged
                       MEAN        SD
  derived order       210.0      5.13
  searched rotation   234.3      4.03
  difference         +24.33  +/- 0.46  clears the noise

AND WHETHER IT TRANSFERS  - the same rotation, re-evaluated at other stat corners
  PROFILE                 DERIVED  THIS ROTATION    GAIN
  zero                      107.2          100.9  -5.88%  LOSES to the derived order
  mid                       205.6          229.6  11.68%  holds
  crit                      209.8          225.2   7.34%  holds
  armorpen  (tuned here)    210.1          234.7  11.67%  holds
  fervor                    210.1          234.7  11.68%  holds
  A rotation that only wins where it was tuned is a rotation for that corner.
  One that holds everywhere is a rotation for the weapon, which is the thing worth having.

  18 of 60 independent restarts reached this score; worst reached 222.7.
```

Three things are checked rather than claimed, and they are the three lines
above: what the list is worth against the order the model derives, whether the
difference survives rolling the dice for real, and whether it transfers to
other stat corners. The rotation is followed by the kit it was searched
alongside — the talent allocation, the skills, the runes — because the two were
optimised against each other, in alternating rounds, until neither moved.

Both halves price on worker threads, as `bench optimize` does (`--workers <n>`;
`0` for one thread): the kit search its builds, the rotation search the lists
of each neighbourhood it scores. The answer is the same at any count.

The gain is **+11.7%** here, where the same command found +2.9% before the
September 30 update. Two lines of the list suggest why, and they are offered
as a reading of the list, not as a measured decomposition: `Shockwave`
(line 4) sits above `Rampage` (line 5), so when both are ready the stun goes
first, and on this build a stun arms a register on Judgement's passive that
the next weapon skill spends as a certain critical strike; which weapon
skill follows the stun is the kind of decision a derived priority order
cannot make. The search ran three rounds this time, and in two of them the
kit round moved the number the rotation round had reached.

This list does NOT hold everywhere: at the `zero` corner, where nothing is
statted, it loses 5.9% to the derived order, so by the output's own closing
line it is a rotation for the corners with stats on them, not for the weapon.
The restart count is worth reading twice: **18 of 60**. A richer vocabulary
and a mechanic that rewards ordering make the basin around the best list
narrower, not wider — which is exactly why the search kicks the incumbent
instead of restarting at random. `--across-search` asks the stronger
question and is described [below](#searching-a-rotation).

### A priority list you write

A list you write is a text file: one line a press, highest first. Each
line is `<skill id>`, or `<skill id> if <condition> & <condition>`, and
`#` starts a comment. A skill on no line is never pressed. A skill may
sit on two lines: high up under a condition, and lower down bare.

```
Crescent_Dance_Skill2                                                   # Spinning Crescent
Staff_Magefrost_Skill1 if buff.Staff_Magefrost_Passive_Proc.up            # Ice Lance on Hand of Frost
Staff_Magefrost_Skill1 if debuff.Staff_Magefrost_Passive_Stack.stacks>=10 # ...or on 10 Freezing Cold stacks
Staff_Magefrost_Skill2                                                  # Frozen Orb
...
```

The conditions are the ones `bench rotation` prints, plus stacks:

- `buff.<status>` tests a status on you, `debuff.<status>` one on the
  target: `.up`, `.down`, `.remains>=<s>`, `.stacks>=<n>` or `<=<n>`;
- `ready.<skill>`, `holding.<skill>` and `cd.<skill><=<s>` test another
  skill's cooldown; with a Priest prayer's id, `ready.` and `holding.` say
  whether that prayer is ready to be released;
- `swung` holds once you have swung since your last press (one auto between
  two skills, which keeps the combo going);
- `charges>=<n>` tests the line's own charges;
- `spark>=<n>`, `rage<=<n>` and the like test a resource.

Stacks are counted live for Freezing Cold on the target, Snowballs and
the next-weapon-skill registers; any other status counts as one stack
while it stands. Chaincast is read too: `buff.Mage_Talent_Chaincast_Status`
is up while its free weapon skill waits, and
`buff.Mage_Talent_Chaincast_Accum_Status.stacks` counts the skills used
toward the next one.

`bench sheet --rotation-file <list>` prices it. A line the bench cannot
read, or a condition on something that is not a status in the data,
stops the run and names the line. `bench sheet --write-rotation <file>`
writes the order the fight derived for a build, as a list to start from.
For a Mage with Chaincast, that order keeps one weapon skill for Chaincast.
The fight plays each weapon skill kept that way, plus the order that keeps
none, and uses whichever does best. The sheet names the skill on its line,
and the written list puts it first, pressed only while Chaincast is up.
The lists live in `rotations/`, the first of them
[`mage-winterwaker-ripper.txt`](rotations/mage-winterwaker-ripper.txt).
It and [`mage-winterwaker-radiance.txt`](rotations/mage-winterwaker-radiance.txt)
press Frozen Orb only on Chaincast: the skill pressed then comes straight
back, so Frozen Orb is ready for every Chaincast.
The in-game driver (farever-hlx) plays the same file with perfect input,
so a list can be checked in game as written. (It does not know `swung` or a
prayer's id yet.)

[`priest-guide-censer.txt`](rotations/priest-guide-censer.txt) is the
community's Priest guide for this build, written as a list: a main-weapon
skill, an arsenal skill, an auto between each, and Judgment on three prayers.
[`priest-flying-blades-censer.txt`](rotations/priest-flying-blades-censer.txt)
and [`priest-censer-storm.txt`](rotations/priest-censer-storm.txt) are the best
orders found for two pairs of weapons.

### `bench talents`

The talent trees and runes, and how much of them is readable.

```bash
bench talents --class Warrior
```

```
Warrior - 22 nodes, 19 this model can read, 16 points at level 25
  TIER  BRANCH  TALENT               READS AS                                                              WHAT
  0     Root    Hemorrhage           35% of physical crits as a bleed                                      its script - no affix, effect or Status step in the row
  1     Left    Seasoned Soldier     +1 Rage per crit                                                      its script - no affix, effect or Status step in the row
  2     Left    Bloodletting         +10% damage on bleeds                                                 its script - no affix, effect or Status step in the row
  ...
  3     Left    Master-at-arms       +15% crit damage attack-or-combo                                      its script - no affix, effect or Status step in the row
  4     Left    Surge of Violence    a next-cast register                                                  its script - no affix, effect or Status step in the row
  1     Center  Sever                +20% crit damage on weapon skills                                     its script - no affix, effect or Status step in the row
  ...
  3     Center  Exposed Essence      +5% magic armour ignored vs bleeding, +5% armour ignored vs bleeding  its script - no affix, effect or Status step in the row
  ...
  1     Right   Rage Shield          nothing                                                               Hold the Line needs it; no affix, no effect, no status
  ...
  3     Right   Hold the Line        status                                                                only while Rage Shield is up; Warrior_Talent_HoldTheLine_Status x1
  ...

RULES   the client's own, every number in them out of the data
        (the DemonSigil line is not: it is what the game showed)
  points           level - UnlockLevel_Talents + 1: 16 at level 25, the cap
  unlock level     10
  tier thresholds  t0=0  t1=1  t2=2  t3=4  t4=8
                   points needed AT LOWER TIERS in that branch of the node's own
                   tree, root included
  tree             it opens with a point in its root
  points per node  1 or 2 - props.talent.maxPoints, and it is 2 on 48 of 88
  DemonSigil       grants one tier-4 talent outright and costs no point - seen in
                   game, not read from the client; that it counts toward no branch
                   threshold is an assumption (no tier sits above 4 for it to open)

WHY THIS IS MOSTLY STRUCTURE
  62 of 88 talent nodes declare something this model reads - a stat affix,
  a self-buff status, a damage effect, or one of the script shapes the fight
  plays (a scoped modifier, a pool, a status on a named event, a rider on a
  status's own hits, cooldown handed to a named skill). The other 26 read as
  nothing here: 25 of them ship an hscript body the readers behind this
  table do not take (the fight scores a few of those through readers of
  its own - a next-cast register, the Mage's chain), and the rest declare
  nothing at all. So what is left of the talent layer is blocked on script
  shapes, not on absent data. Every one of the 88 nodes also carries a
  texts.desc to check an implementation against.
  ...

  Runes are the same shape. 28 skills offer a choice, 84 runes in all, and 31 of them
  declare something this model reads:
     17  gate a step        steps[].cond.mastery
      1  suppress a step    steps[].cond.masteryExclude
      9  override a prop    mastery[].props (charges, cooldown)
      5  gate a stat affix  affixes[].conds.mastery
```

`WHAT` says where the reading comes from: an affix or an effect the row
declares, or `its script` when the row declares nothing and the value was
read out of the node's hscript. The second paragraph is computed from the
same table, so it cannot contradict it.

The RULES block is the client's own talent check, read from its code with
every constant from the data: the points a level gives, a tree opened by its
root, the tier thresholds inside the node's own tree. (That RULES block is
of build 26297974 at level 25, a build of one tree a class; the rest of the
sample is of 25959898.) On a build whose
classes have several trees it adds that the trees share one pool, and a tree
whose root's release status the client refuses is printed as shut, its
nodes refused; `bench optimize` names a tree it did not enter for that
reason.

### `bench targets`

What the world actually resists, and what penetration buys.

```bash
bench targets
```

```
What the world resists at level 25, and what penetration buys against it.

TARGET     WHAT                            PHYS  MAG  LEVEL  ARMOUR  NO PEN  25% PEN  50% PEN  GAIN @50%  CC
none       no mitigation                     0%   0%     25       0  100.0%   100.0%   100.0%          -  lands
dummy      training dummy (Dummy)           40%  40%      1     323   89.9%    92.3%    94.7%      +5.3%  lands
reference  Armor_ExpectedReduction 0.25     25%  25%     25     962   75.0%    80.0%    85.7%     +14.3%  lands
trash      world trash (W_Base)             30%  30%     25   1,236   70.0%    75.7%    82.4%     +17.6%  lands*
small      small world mob (W_Base_Small)   25%  25%     25     962   75.0%    80.0%    85.7%     +14.3%  lands*
big        big world mob (W_Base_Big)       35%  35%     25   1,553   65.0%    71.2%    78.8%     +21.2%  no stun*
elite      world elite (W_Base_Elite)       40%  40%     25   1,923   60.0%    66.7%    75.0%     +25.0%  immune*
boss       named boss (Ulserous)            40%  40%     25   1,923   60.0%    66.7%    75.0%     +25.0%  immune
dungeon    dungeon mob (D_Base_Big)         35%  35%     25   1,553   65.0%    71.2%    78.8%     +21.2%  no stun*
heroic     heroic dungeon boss (Nepsilon)   40%  40%     25   1,923   60.0%    66.7%    75.0%     +25.0%  immune
  PHYS / MAG is what the unit row authors: the reduction it would be at its own level.
  ARMOUR is the pool the game builds from it at LEVEL, and the PEN columns are what gets
  through to a level-25 striker. CC: `immune` refuses every crowd control (the unit
  flags a skill reads as isCCImmune); `no stun` is not immune - a root or a slow lands -
  and still refuses a stun (unit flag NoStun); `lands` takes all of it. * is assumed from
  the units built on that archetype, not read off a unit (bench audit has the counts).

HEROIC  the 10 bosses that author a heroic loot table in a dungeon whose Heroic is released:
  the unit row in Normal, the heroic rows at level 25 in Heroic
UNIT          NAME           NORMAL  LVL  ARMOUR  NO PEN  HEROIC  LVL  ARMOUR  NO PEN
Nepsilon      Nepsilon          30%    5     379   88.4%     40%   25   1,923   60.0%
Reblochonk    Reblochonk        30%    8     508   85.0%     40%   25   1,923   60.0%
...
RobinHoof     Robin Hoof        30%   23   1,151   71.5%     40%   25   1,923   60.0%
  `--target heroic` is the Heroic column: 10 of 10 resolve the same row. `--target <unit>@heroic` names one.
  not listed: Phrixes (High Inquisitor Chakram) authors a heroic loot table, and Heroic is not released for Chakram's Chapel (heroicReleaseStatus Development, which $HData.checkStatus@21563 refuses)
  not listed: Cleodora (Queen Honeyzabeth) authors a heroic loot table, and Heroic is not released for Honeyzabeth’s Hivetrunk (heroicReleaseStatus Development, which $HData.checkStatus@21563 refuses)

  433 units resolve an armour intent through inheritance, so --target also
  accepts any unit id directly.
  ...
```

Four things follow, and all four matter for gearing.

**A target is a rating at a level, not a percentage.** The pool is built at
the foe's level and divided at yours, so a foe below you mitigates less than
its row says: King Ratsar authors 40% and lets 75.8% through to a level-25
character in Normal, where he stands at level 10, and 60.0% in Heroic, where
everything stands at the level cap. The archetype shortcuts stand at your
own level; a unit id stands where its row puts it, and `@veteran`,
`@heroic`, `@scaled` or `--target-level` move it.

**The training dummy is not a zero.** Since the September 30 update its row
authors 40% and it stands at level 1: a level-25 character gets 89.9%
through. Anything you calibrate on it has that in it; `--target none` is the
target that mitigates nothing. (READ from the unit's row, and MEASURED on
2026-10-13: every dummy hit that logged a level logged level 1, and hits
that do not vary land on that pool to the integer. A level-25 Warrior at
48.3% penetration gets 0.9453 of a hit through, and Rampage at full charge
prices 852.5 where the log reads 853, nine hits of nine. The 89.9% is the
same pool with no penetration.)

**Physical and magical reduction are equal on almost every foe** — the
exceptions are the 17 golems, harder to hit than to burn, and three rows that
author a split outright — so ArmorPenetration and SpellPenetration are worth
the same against everything else, and which one you want is decided by your
class and your gear's faction, never by the fight. And
`Armor_ExpectedReduction` (0.25) is well below what you actually fight, which
is why the default target is a boss and not that constant.

**Crowd control is a property of the target too.** `immune` targets refuse
every stun, root and slow, so a bonus that needs the target controlled is
worth nothing there — and the default boss is one. `no stun` targets take a
slow and refuse a stun. The build output names every rider that went to zero
for that reason, under `off against this target`.

### `bench profiles`

The stat corners a weapon or a rotation can be compared at.

```bash
bench profiles --class Warrior
```

```
...
Warrior - what one full set delivers at level 25
  GROUP     ATTRIBUTE               FULL SET  NOTE
  primary   Strength                   123.6
  vitality  Vitality                   171.6
  armor     Armor                     1923.3  from props.armorReduction, not the authored columns
  ratings   ArmorPenetrationRating     379.9  factions Manfish/Bee/World/Craft
  ratings   CritChanceRating           379.9  factions Kobold/Starter
  ratings   FervorRating               379.9  factions Crimson/Demon
  One budget is split across the ratings your factions give you, so the three
  rating rows above are one 100%, not three.

PROFILES
  NAME        WHAT IT IS                                              PINS
  zero        every stat pinned to 0                                  all 0
  mid         every stat pinned to 50                                 all 50
  strength    every stat pinned to 50, Strength to 100                Strength 100 vs 50 elsewhere
  ...
  crit        every stat pinned to 50, CritChanceRating to 100        CritChanceRating 100 vs 50 elsewhere
  armorpen    every stat pinned to 50, ArmorPenetrationRating to 100  ArmorPenetrationRating 100 vs 50 elsewhere
  spellpen    every stat pinned to 50, SpellPenetrationRating to 100  SpellPenetrationRating 100 vs 50 elsewhere
  fervor      every stat pinned to 50, FervorRating to 100            FervorRating 100 vs 50 elsewhere

  bench sheet --class Warrior --profile armorpen --pin weapon1=GA_Craft
  bench weapons --class Warrior --profile armorpen
```

### `bench classes`

The playable classes and what they scale off.

```bash
bench classes
```

```
CLASS    APTITUDE  PRIMARY    ARMOUR TARGET  RESOURCE
Warrior  Fighter   Strength   40%            MaxRage
Rogue    Assassin  Dexterity  30%            MaxComboPoint
Mage     Wizard    Intellect  25%            MaxSpark
Priest   Cleric    Faith      25%            (prayer charges)
```

### `bench slots`

The slots, their share of the stat budget, and which augments they host.

```bash
bench slots --class Warrior
```

```
SLOT           CATEGORY  STAT FACTOR  HOSTS AUGMENT         INFUSION
Weapon1        Weapons                EnchantWeapon, Demon  -
Weapon2        Weapons   x0.4         EnchantWeapon, Demon  -
OffhandWeapon  Weapons                Demon                 -
Head           Left                   DemonSigil            15 of 53 rows
Neck           Left                   Jeweller              -
Shoulders      Left                   -                     15 of 51 rows
Chest          Left                   Blacksmith            15 of 78 rows
Back           Left                   Outfitter             15 of 73 rows
Hands          Right                  EnchantHands          15 of 72 rows
Waist          Right                  -                     15 of 71 rows
Legs           Right                  -                     15 of 74 rows
Feet           Right                  EnchantFeet           15 of 76 rows
FingerLeft     Left                   Jeweller              -
Trinket        Right                  -                     -
FingerRight    Right                  Jeweller              -

Slot factor: Slot_Weapon2 (the arsenal weapon) contributes 40% of its stats.
Infusion: Epic armour with a faction can carry one of 15 set passives; 2 / 4 / 6 pieces of the SAME one are its rank 1 / 2 / 3. Pin one with --pin <slot>=<item>~<infusion>[/<rating>][!].
```

### `bench rarity`

Which rarities each slot can reach, and how that is derived.

```bash
bench rarity
```

```
WHAT THE DATA SAYS
RARITY     FLAGS                  iLVL  MAX UPG  drop 1-10  drop 11-30  drop 31-49  drop 50+
Common     -                         -        -          -           -           -         -
Uncommon   AllowRandomWeaponDrop    +0        2        40%         30%         15%         0
Rare       AllowRandomWeaponDrop   +10        3        60%         50%         59%       60%
Epic       AllowRandomWeaponDrop   +50        4          0         19%         25%       35%
Legendary  AllowRandomWeaponDrop   +70        5          0          1%          1%        5%

CEILING PER SLOT   at level 25
SLOT           KIND    CEILING    REACHABLE HERE                   DERIVED FROM
Weapon1        weapon  Legendary  Uncommon, Rare, Epic, Legendary  highest rarity flagged AllowRandomWeaponDrop
...
Head           gear    Epic       Uncommon, Rare, Epic             highest rarity AUTHORED on a stat-bearing item for this slot - gear keeps its row's rarity and never rolls one
Neck           gear    Rare       Uncommon, Rare                   highest rarity AUTHORED on a stat-bearing item for this slot - gear keeps its row's rarity and never rolls one
...
Trinket        gear    Epic       Rare, Epic                       highest rarity AUTHORED on a stat-bearing item for this slot - gear keeps its row's rarity and never rolls one
...

WHAT THE DATA DOES NOT SAY
  11 columns are typed on `rarity`:
  ...

  Two of them bound a roll: item@props@gainItem@rarity.min and
  item@props@gainItem@rarity.max - a CONTAINER's own floor and ceiling,
  copied onto every loot entry it opens
  (st.skill.GainItem.onStartStep@32109) and rolled inside
  (ent.Hero.makeLootItem@7953). One row authors it: Hero Weapon Cache
  (HM_Weapon_Cache_25) - floor Epic, no ceiling.

  Beyond that, no column declares a ceiling for a slot or for an item row.
  ...
  GEAR does not roll at all (the same function skips everything that is
  not a Weapon): its "ceiling" is only the highest rarity AUTHORED on a
  stat-bearing row this install hands out, and a piece keeps its row's.
```

**A weapon rolls its rarity; gear never does.** A weapon's row is a floor and
a drop can come out above it, so the search treats each attainable rarity as
its own candidate, with its share. A chest, a ring or a trinket is the rarity
its row says, and the Epic tier the September 30 update added is a set of
separate rows. `--no-rarity-roll` pins every weapon to the rarity the CDB
authors it at; `--rarity-cap <r>` lowers the weapon ceiling by hand.

### `bench audit`

Every assumption and gap in the model.

```bash
bench audit
```

Each entry carries a WHY that is a paragraph long - the bytecode function it
was read out of, the measurement that settled it, or the one reading in game
that would. There are 121 of them on build 25959898 as this sample was taken
(44 verified, 66 assumption, 8 unmodelled, 3 info); only the KIND and WHAT
columns fit here:
```
ASSUMPTIONS AND GAPS (121) - read these before trusting a number
  KIND        WHAT
  info        aptitude Fighter: authored Armor start 261 implies armorReduction 0.350, props.armorReduction says 0.4
  assumption  a heroic target is the unit's heroic stat rows at MaxLevel - read from the client, not yet measured in game
  unmodelled  heroic dungeon trash - the server rescales it, and the client does not say how
  verified    a unit's armour is ONE row - its own, else the nearest inherited - and not a sum over its parents
  assumption  a target stands at its unit row's level; Veteran, Heroic and dynamic scaling are things you say
  verified    the training dummy is not a zero-mitigation target - it lets 89.9% through at level 25, read and measured on this build
  assumption  crowd-control immunity is read off the unit's flags, and on an archetype it is a census
  assumption  a target that is not crowd-control immune can still refuse a stun - `stunImmune` is read off the unit row, and on an archetype it is a census
  verified    Fervor and the matching mastery share ONE additive bracket, on everything except Raw damage
  verified    a base attack scales on R x MEAN over the weapon's aptitudes of (0.4 x budget + 0.6 x attribute) - read on build 25782799 and measured on its dummy
  verified    a weapon skill's attribute scaling is 60% attribute + 40% of that attribute's own budget curve - from either hand
  verified    an item pays every aptitude it names, each divided by how many it names
  ...
  verified    a summon's hit reaches its owner's scripts through the proxy hooks, once per damage event
  ...
  assumption  Domination: a stun arms a certain-crit weapon skill (measured), and its rank-3 bonus is paid at the controlled SHARE of the fight (an average)
  ...
  verified    Cooldown Reduction is read when a cooldown STARTS and held for that cooldown - so a timed status that carries it shortens the cooldowns begun under it
  assumption  a status a script hands to the caster's whole party is the caster's - Mystic Empowerment is priced, and placed by the order, not chosen
  ...
  verified    displayed damage is the ceiling of the raw float; health loses the float
  verified    an augment socketed in the ARSENAL weapon grants no skill - its enchant does nothing
  verified    a cooldown-gated passive can carry a finisher bonus and a cooldown its swings shorten - Worldsplitter's does
  verified    a passive that runs its own cooldown as a clock: Queen's Decree adds to the next magic skill's damage-ratio bracket, and strikes on your critical hits while the cooldown runs
  assumption  the Raclette Pan's stacks are priced as +0.5 CritChance each - and the capture did not see them
  ...
  assumption  RATE against the capture, like for like: the Rogue's own rotation reads +4.5% a second on the dummy it fought - its hits -4.1% in size, +9.0% in number
  ...
  verified    a WEAPON and a piece of WORN ARMOUR are generated - each stands at the drop's level, its row's level being a floor - and only a weapon rolls its rarity
  assumption  jewellery is priced at the level its row authors - and the capture logged two necklaces ABOVE theirs
  ...
  assumption  Hidden Power: a cast armed by walking into what a passive drops is priced with every drop collected - an input (--pickups), not a measurement
  ...
  info        13 of 15 infusions can be learned on this build; Resine Armor, Honorable Defender cannot
  assumption  gear nothing in this install hands out is withheld from the search
  assumption  a DemonSigil is taken because a free talent beats an empty socket, not because it scored

See docs/MODEL.md for where each formula came from.
```

`verified` was read out of the bytecode or measured in the running game;
`assumption` is a stated convention, a rule that was READ on the new build
and has not been measured there, or one the 2026-10-13 capture measured only
in part - the entry says which, and they are the largest group, 66 of the
121; `unmodelled` is named rather than approximated; `info` is a fact about
the data worth knowing. An assumption that was read and not measured is
still SCORED: the entry says which single reading in game would move it to
verified or correct it. Where the read and the capture disagree and the
cause was not found, the read stands and the entry carries both numbers (the
Raclette Pan's crit chance is one: priced at its row, 62 critical hits of
385 at ten stacks in the rows, 16.1% where the price says 21.7%). Most of
the row counts an entry quotes are counted off your installed sheet when the
list is printed, so they follow a patch; a measurement it quotes is of the
build it was taken on, and the entry says which. A `verified` row - or any
row that carries a measurement - that does not stand on the installed build
is marked `*`, and its WHY opens with the reason: measured on another build,
read on code that differs here from the body the accepted build carries, or
read on code nothing could re-check here. A summary line counts them, and
`bench update` lists each as a measurement the build owes. The list is
printed with every `sheet` and `rank` result too, because a number without its
caveats is the thing this tool is trying not to be. `--json` keys each entry
(`key`), the name `bench update --settle measurement-owed:<key>` takes.

### The patch-day commands

[docs/PATCH-DAY.md](docs/PATCH-DAY.md) is the order these are used in when
the game ships a new build, step by step.

**`bench update` is the patch-day pipeline.** It diffs the install against
the committed fingerprint — every sheet row (hashed by what it holds, so a
key order or an empty list is no change), the schema of every sheet, every
script and the hooks it declares, every enum and custom-type case the
readers decode by name, the talent trees, the level files (each merchant's
list and level, each Heroic gate), every way the install hands an item out,
every bytecode citation — and prints the work list, split into what needs an
in-game log, what the sheet check can confirm, and what is a model re-read.
Added ids that share a word across sheets are grouped as a possible new
system, and added items are counted by rarity and type.

```bash
bench update                          # the report
bench update --reanchor               # which citations merely moved, and which need a person
bench update --reanchor --write       # rewrite the ones that merely moved
bench update --row skill:GA_Craft_Passive --against <an older data.cdb>
bench update --fn <function>          # one cited function's body against the accepted one
bench update --reread <function> --note "<what was read, and the verdict>"
bench update --settle <kind:id> --evidence <a bench verify --json file> --note "<what was played>"
bench update --accept                 # record the new build, once the work is done
```

The report opens with `INSTALL` - which build is installed, from which Steam
branch, and whether Steam lists it as the live one, read from Steam's own
files - and `ACCEPTED`, the build the model was last accepted on. Then the
citations. A citation is found by its function's **name** and held to the
**body** the fingerprint recorded; the number written beside it is only a
hint, so one set of citations stands on the live build and a preview alike.
A number that only moved is no fault (`--reanchor --write` rewrites it). A
body that **CHANGED**, or one cited since the last acceptance and never
recorded, is owed a re-read: read the formula the sentence states, and record
it with `--reread`. **RECOMPILED** is the same program compiled otherwise.
**STUB** is a function the client carries only as a server-only stub (the
September 30 build ships 202 of them as a bare `throw`): its sentence says so,
or names the build its read dates from. **ELSEWHERE** is a citation whose
lines name the build their read dates from, and it is not this one: it is
judged on that build, not here. **MISSING**, **SUSPECT**, **AMBIGUOUS** and
**ANON** cannot be placed - no such name, a guess far from its neighbours, a
bare name several functions answer to, a number with no name - and are
fixed by writing the name in full. A fresh number on a sentence nobody
re-read would be a forged re-read, so nothing else is rewritten for you.

`--accept` records the new build, and is refused on a build Steam does not
list as the live branch's (`--preview` accepts it, recorded as a preview
that is never released) or that Steam is still at work on; while a citation
cannot be placed (`--with-stale-citations` takes it in, on the record); while
a changed body, or a never-recorded one on another build, has no re-read on
the record for the body it has now (`--with-unread-citations` takes the
never-recorded ones in, on the record); and while this install's level files
cannot be read and the accepted build's could. What it leaves open - every
work item still owed, and every server-only rule the build cites - goes into
the ledger `model/worklog.json`, keyed by what each item was raised on, and
every later report prints it (`OWED`) until it is settled: `--settle <kind:id>
--note` for a model item, with `--evidence <a bench verify --json file of this
build>` for an in-game or SHEET one, or `--void` for one raised in error.
Every recorded re-read is listed until the owner marks it with `--reviewed
<function|all> --note "<who reviewed them>"`. Without `--accept` nothing is
recorded, a missing fingerprint included.

The report also says whether the fight moved since the accepted build
(`FIGHT`): it did not when every change the work list raised needs nothing
and no cited function's body moved, with each function cited since the last
acceptance held to its body in the kept copy of that build `--replaced <dir>`
names. An acceptance that finds the same fight records the replaced build
(`combatSameAs` in `model/accepted-build.json`), and `tools/release.mjs`
then takes a suite pass on that build for this one: a patch that changes no
combat owes no new run of the suite.

`--against <data.cdb or install dir>` diffs the data against an older copy
instead of the fingerprint (the code half is still diffed against the
fingerprint), and `--row <sheet>:<id>` prints what changed inside one row, a
skill's script among its columns, or an added or removed row whole.
`--acquisition-from <a kept copy of the previous build, or a record bench
shops --json saved on it>` diffs how items are obtained where nothing stored
can. A bytecode the reader cannot parse does not hide the data half: the
citations are reported as unchecked and the rest still prints. The CAPTURE
line says whether anything has been recorded in game on this build — it
reads the probe's own session rows, which name the `hlboot.dat` they ran
against, and counts every session recorded on the installed one, so a last
launch that wrote nothing does not read as a build nobody measured — and a
copy downloaded from Releases, which ships the accepted-build stamp but no
fingerprint, says whether the game was patched since and records nothing.
The work list opens its in-game items with the audit rows owed a
measurement on this build (`MEASUREMENTS OWED`), and the report closes with
the in-game protocols [docs/protocols.json](docs/protocols.json) holds for
the install's branch, each one whose premise moved marked stale
(`PROTOCOLS`, and `protocols` in `--json`), and with whether `--accept`
would be refused, and why.

**`bench verify` holds the model against a recorded capture** and prints the
per-skill difference, signed; it is the only command that can report the
model wrong without a person deciding that it is.

```bash
bench verify --character Emsai --target Dummy
bench verify --character Emsey --target Dummy --snapshots
bench verify --character Emsai --target Dummy --since 1791844203301 --until 1791844271325 --split
bench verify --character Emsay --target Dummy --window 1791846350797..1791846411249 --replay --split
bench verify --character Emsai --target Ratsar --price-as Ratsar@heroic
bench verify --character Emsai --capture bench-probe.2026-08-02_2026-08-29.build-2026-07-29.csv
bench verify --import me.json --capture fight.jsonl                 # a combat log, and the sheet it was fought in
bench verify --import me.json --capture <id>.json.timeline --split  # a Wink DPS Meter fight, as the meter saved it
```

**Read a ledger on one block of play, not on a whole capture.** The bare
command reads the span of the richest snapshot the probe wrote of that
character, and a span is rarely one fight: on the 2026-10-13 capture the
Warrior's is eleven stretches of play, five that press something and six
that do not, and the ledger says so above its table (`THIS WINDOW IS NOT ONE
FIGHT`). The model plays ONE fight that presses everything the window
pressed anywhere, so `PER-HIT` there mixes states - a swing inside a buff
and one outside it, a held skill's three charge levels, an armed press and a
plain one. That ledger reads Rampage +41.9% and the base attacks +8 to +12%;
the same rows one block at a time read 852.5 against a logged 853 and 112.3
against 113.2 / 111.4 / 108.3. The first number is the mix, the second is
the formula.

- `--since <ms>` / `--until <ms>` give a window by its ends, `--window
  <from>..<to>` gives one too and repeats; the times are the log's own
  `ts_ms`. A given window with no row of the character is refused with where
  its rows are. It is priced with the snapshot STANDING when it opens;
  `--snapshot <n>` names the build, and `--snapshots` lists every snapshot
  with what each changed (a talent point, a piece, a rune).
- `--split` compares ordinary hits with ordinary hits and critical with
  critical, with counts and ranges, and prints the crit rate of both sides.
  On a few presses this is the comparison to read: the blended `PER-HIT` is
  mostly which hits happened to crit.
- `--replay` plays one window's recorded presses at their own times instead
  of the model's rotation. It is what holds a register on a cooldown to the
  presses that really found it ready, and it needs the window's start. A
  replay also reads the window's own rows for what the model cannot know: it
  swings the chain where the window's link hits were, holds the hero's
  statuses as long as the rows hold them, ends a cast at the next press that
  interrupts it, files a press made at another unit to that unit's side, and
  hands the cooldowns back where the rows say the hero died. A window of many
  instances of its target is replayed one instance at a time. The ledger
  says which clock its RATE is read on.
- `--fight <s>` sets the model fight's length. Where something ramps from
  nothing (a stack counter, a bank of doses) give it the window's own length.
- `--behind-fraction <0..1>` says which side of the target a window was
  fought from, for a build whose weapon upgrade pays only from behind; the
  ledger names the perk when the build holds one. Nothing in a log marks the
  side, so verify reads a window's own share off its swings (the swing roll
  falls in one of two bands, the front one or the one the perk lifts), and
  the ledger prints it with its sample; `bench --help` gives the default
  elsewhere and what it was measured on.
- `--target <unit>` holds each row to the INSTANCE being fought at that
  moment (three yard dummies are three targets) and counts what landed on
  the others as left out; `--target <unit>#<n>` names one, `--all-instances`
  reads them all.
- `--skills <pool>=<a,b,...>` names what the snapshot could not read (the
  Mage's conduit slots); without it they are filled from the rows and the
  ledger says how.

A row's status is `BOTH`, `MISSING` (the game did it and the model has no
line), `PHANTOM` (the model claims it and the game never logged it),
`NOT-PRESSED`, `CARRIED-IN`: in a window that pressed nothing, damage of
a skill pressed or a status applied before it opened, which is left out of
the coverage and named with what the log shows standing at the opening, or
`UNNAMED`: hits the combat log holds under no skill's name (Wink's "Unknown
damage"; since a recent game update the combat data no longer names the
skill of some hits), left out of the coverage and kept in the shares. The
`RATE` column and the line above the table compare how often things land,
model against the capture's time in play; that is like for like only on a
window that is one fight on one target. A pool other hits pay into prints
`pool` for its per-hit figure and is judged on its share. The ledger's
closing paragraph says what a per-hit disagreement can be - the formula, a
state the window holds in another mix than the model's fight, or over a few
hits the die - and names the states the build is known to hold.

A direct hit is logged as a whole number, the CEILING of what the formula
gives, so a whole-number stream is compared with the model's figure lifted
by a half; `--json` carries the unlifted one as `perHitRaw`.

The ledger opens by saying which build its window was recorded on and what
the target was priced as. The probe appends every boot to one log, each
opened by a session row that names its build's `hlboot.dat` (from probe v15
on, its Steam build and branch too), so a window is placed on its build by
that row, whatever build the bench is reading; moving an old log aside is
optional. `--capture <file>` reads another log, and a bare name is looked up
in `hlx/logs`. On build 25959898 every ledger read from the 2026-10-13
capture said it was another build's - the probe's session rows named the
`hlboot.dat` of 25782799 - and a disagreement could then also be whatever
the hotfixes changed.
`--target <unit>` is the FILTER — the capture rows on that unit — and the
model is priced on it at the level the capture logged; `--price-as <target>`
prices the model on something else, a mode or `none`. Left out, the window's
own rows name the target: rows all on one unit are read as that unit, and
rows on several are refused with the list (`--price-as reference` reads
them all). Two cases it will not decide for you and says so: a dummy window
recorded before the September 30 build is priced on `none`, because the
dummy had no armour then; and a boss logged at the level cap stood in
Veteran or in Heroic, the capture does not say which, and where Heroic
reads other armour rows the ledger warns with the size of the difference.

**The bar.** Every line is held to a per-hit band with the 95% confidence
interval of its mean, a line that rolls nothing is held exactly to the log's
rounding, and crit rates with their binomial interval; the ledger says how
many hits each line rests on, and whether the window is `met`, `off`,
`unsettled` (and how many more hits would settle it) or `unjudged` (and
why). Only a window the model played as it was played is judged: one with
presses is judged with `--replay --window <from>..<to>`. The band is a
provisional default the owner sets, printed with the verdict; `--bar
<percent>` names another, and `bench --help` says exactly how a window is
judged. A build read off a snapshot is also checked piece by piece
(`PIECES`: each worn piece's level, item level and bake), and a snapshot with
no fight under it (`--snapshot <n>`) is judged on its SHEET and PIECES alone.
`--pair <A.json> --pair <B.json>` holds two ledgers of one character on one
target, in two builds (a gear swap on the dummy), as one paired difference:
what the swap moved the hits by, measured with its interval, against what
the model says it moves them by. `--json <file>` writes the whole ledger,
every judgement it prints included (the SHEET comparison, `accuracy`, each
line's `bar`), and a bare `--json` prints it instead.

**A combat log another program wrote is a capture too.** `--capture` reads
a [`farever-combat-log`](docs/COMBAT-LOG.md), gzipped or not, or a Wink DPS
Meter `<id>.json.timeline` as the meter saved it, with the `<id>.json` beside
it read as its summary. Such a log is one fight: its whole span is the window
unless `--since`, `--until` or `--window` take a part of it, and its own
character is the default `--character`. A header that names the difficulty
(Veteran, Heroic) prices the target in that mode unless `--price-as`, or a
mode on `--target`, says otherwise. A log whose header names another class
than the build's is refused, and so is a Wink summary on its own: it holds
per-skill totals, filed under the id that dealt each hit (a status's own,
a pet's own skill), and no row. A log whose header carries the installed
`hlboot.dat`'s sha256 is said to be on this build; any other is "cannot
tell", never "another build". `--import
<sheet>` builds the character from a [character
sheet](#importing-a-character-sheet) instead of a snapshot or the modkit
dump, and no snapshot is chosen then unless `--snapshot` names one.
Above the table the ledger says what the log let it check: what the log's
reader found as `log:` lines (a hit against no target, a recorder's gap, an
estimated start, hits with no affinity), a `presses:` line when the log
records no press of the character and does not say it records them (the
model then plays its own rotation), a `Spark:` line when a Mage's log
carries no Spark (its fight opens on a full gauge), and with `--replay`
where the fight opened: at the first skill start, else at the first press
or base-attack hit. `--json` carries the same under `combatLog` and
`replay.opensFrom`.
[docs/COMBAT-LOG.md](docs/COMBAT-LOG.md) says what each field of a log lets
verify check, what verify says about a log, and what Wink's files cannot
carry. One of those is not settled:
Wink writes a `skill_use` for every skill its character starts, automatic and
child starts included, and the bench reads one as a press when no other
skill started it - whether that matches the presses the bench's own probe
records, and whether the two see the same hits, has not been checked side by
side.

### `bench sessions`

The in-game sessions a build owes, planned.

```bash
bench sessions                          # the plan, on the installed build
bench sessions --capture <file>         # the characters of another probe log
bench sessions --json [<file>]          # the plan as data
```

It reads what only the game can settle - the protocols of
[docs/protocols.json](docs/protocols.json) for the install's branch, and the
in-game items the last acceptance left open in `model/worklog.json` - and
turns each into a session: a character, taken off the capture's snapshots
(its class read off its own talents and runes, never written down), what to
wear and what to obtain, with its cost by currency (never the premium one),
what to press on whom and for how long, the log rows that answer it, and the
`bench verify` call that judges it against the bar. Bosses come first, the
training dummy is optional, and a boss fight the capture already holds on
this build is judged rather than played again. A protocol whose premise
moved is listed as stale and not planned; a check above every character's
level is routed to "by reading only". The plan ends with the one question it
needs: the go for the sessions, with what they cost. It reads and plans and
nothing else: a player plays the sessions.

A protocol is data: who plays (a class), on which branch, what to wear, take
and press, on whom and for how long, what answers it, how it is judged, and
its premise - the rows it was written against, with their hashes on the
build it was written on - which `bench update` holds to each new build.

### Importing a build from questlog.gg

[questlog.gg](https://questlog.gg/farever/) stores a character-builder link as
the game's own ids — `"mainHand":{"id":"GS_Nova"}`,
`"Warrior_Talent_Sever":{"rank":1}` — so translating one into pins is a
renaming job, not a matching one. Hand any command a link:

```bash
bench optimize https://questlog.gg/farever/en/character-builder/<slug>
```

The class and the level come from the link, so neither has to be typed, and
every other flag works as normal. Every id is resolved against the catalog
first, so a renamed item is an error naming the item and not a silently missing
slot. The link's pins go in *front* of the ones you type, so anything you name
wins — which is what makes "that build, but at level 20 and without the
trinket" a one-liner:

```bash
bench optimize <link> --level 20 --pin trinket=none
```

`--questlog <slug>` takes the slug instead of the URL, and `--questlog-build
<n>` picks between a character's builds (numbered from 0). **This, and
[sending a fight to the project](#sending-a-fight-to-the-project) or
asking for its deletion when you do it yourself, are the only things in the
tool that touch the network.**

To see the translation without running it — a table of what it read, and the
command line that reproduces it:

```bash
node tools/questlog-import.mjs <link>
```

Three things questlog records do not survive the trip, and all three are
printed before the run rather than dropped: the **cosmetic slots** (mount,
glider, sickle, job tool, pickaxe), which have no combat slot at all; **runes
on skills the build offers no slot for**, named individually; and the
**class-skill bar**, which questlog does not store at all — so the bench still
searches that choice, and an imported build is not quite fully pinned. The
arsenal skills' ranks come across, each its own (`--weapon-rank`); the main
hand's, which questlog does not record, stay at `--rank`.

Two more since the September 30 update. A rarity override on a piece of
**gear** is ignored with a warning that says which rarity the row is,
because only a weapon rolls one and gear keeps its row's. And an entry's **infusion** fields, where a
link carries them, become the `~` part of the pin. No builder link seen so
far carries one, so what the site calls those fields is unknown: the game's
own names are accepted, and any key on an entry that the translation does
not read is named rather than dropped.

### Importing a character sheet

A character sheet is a real character written down as it stands - its
class and level, every piece it wears with its stars, rolled rarity, flags,
infusion and sockets, the talents it spent, the skills and runes it
slotted - by whatever can read it: an in-game mod, a memory reader, a
converter. The bench ships no exporter for the game itself.
[docs/CHARACTER-SHEET.md](docs/CHARACTER-SHEET.md) is the format for whoever
writes one, with a [JSON Schema](docs/schema/character-sheet.v1.json) and three
examples ([minimal](docs/examples/sheet-minimal.json),
[full](docs/examples/sheet-full.json), and a
[Warrior](docs/examples/sheet-warrior.json) that is the build of the example
[combat log](docs/examples/combat-log.jsonl)).

Every command that builds takes one as its build:

```bash
bench sheet --import me.json
bench optimize --import me.json --pin trinket=none
bench verify --import me.json --capture fight.jsonl
```

What the sheet recorded is held, an empty slot included; what it left out is
searched, and named as a gap - a key the sheet does not have means "not
recorded", never "none". A typed `--pin`, `--skills`, `--rune` or `--talent`
wins for what it names, and the sheet's weapon-skill rank is the default
`--rank`. What was read, kept and dropped, and why, is printed before the
command's own output. `--import` is refused beside `--build` or a questlog
link, and by the commands that build nothing (`classes`, `slots`, `targets`,
`talents`, `profiles`, `rarity`, `audit`, `ui`, `update`, `sessions`).

The same reader takes four shapes, told apart by their keys: a character
sheet (`"format": "farever-character-sheet"`); a build the bench saved
(`optimize --json`, the UI's **Save build (.json)**), whose pins and
settings come back with it; a bare loadout; and the modkit's inventory dump
(`farever-inventory-<Name>.json`), which names no class (give `--class`;
beside a combat log of the same character, the log's class is taken when the
dump's weapons fit it, and said) and no level (the highest equipped item's is taken, and said, unless
`--level` is given), and holds no sockets, talents, picks or runes. A dump
with nothing equipped, written before a character loaded, is refused, and
so is a combat log given where the build goes - named as one, with where it
goes instead.

`bench import <file>` runs nothing. It prints what the file says, as the
bench reads it - the character, what was kept, what was dropped and why,
what was left open, the keys it did not know - and it is the validation tool
for an exporter's author:

```bash
bench import me.json                   # what was read, kept, dropped and why
bench import me.json --check           # the same, and exit 1 if anything was dropped, unknown or unreadable
bench import me.json --json out.json   # the sheet as the bench read it, and the report, as data
bench import fight.jsonl --check       # a combat log: what it holds, and exit 1 on a problem
```

The file `--json` writes is `{kind, sourceFormat, sheet, report}`, with
the version-1 sheet of what the file recorded under `sheet`, and
`--import` or `bench import` reads it back as that sheet. `--class` and
`--level` give what a file does not carry. `bench import` reads a
[combat log](docs/COMBAT-LOG.md) as well and says what it holds: the
character, the encounter, the build it names, whether it records the
character's presses, and the damage by skill.

In the UI, **Import** in the top band - or a `.json` dropped anywhere on the
window - reads the same files into the editor and shows the same report in
a panel; for a modkit dump it asks which class to read it as. The imported
build replaces the one in the editor, and what it recorded becomes your
pins.

### Sending a fight to the project

The bench gets closer to the game each time its numbers are held against a
real fight. A player who records one can send it: its combat log and the
character sheet of the build it was fought in, as an exporter in the game
wrote it, packed as one zip with every other player's name taken out and the
player's own made `Submitter`. [docs/SUBMITTING.md](docs/SUBMITTING.md) is
the player's account of it: what the bench asks of the two files, what is
sent, where it goes, what stays private, and how to ask for its deletion.

Send uploads the zip to the project's folder on pCloud, in pCloud's EU
region (`eapi.pcloud.com`), where only the maintainer can read it: no issue
is opened and nothing is made public. pCloud is a third party and sees the
sender's IP address, as any website does; the uploader name the bench gives
it is always "farever-bench", never the player's. The link is `UPLOAD_LINK`
in `src/submit.mjs`, and `FAREVER_BENCH_UPLOAD_LINK` in the environment
replaces it (`none` or `off` switches Send off).
[docs/INTAKE.md](docs/INTAKE.md) is the maintainer's side: the link, its
limits, and reading what arrived.

```bash
bench submit --log fight.jsonl --import me.json                       # what would be sent, and nothing else
bench submit --log <id>.json.timeline --import farever-inventory-<Name>.json
bench submit --log fight.jsonl --import me.json --zip --send          # save it, and send it
bench submit --log fight.jsonl --import me.json --send --incomplete   # send it marked incomplete
bench submit --delete <receipt.json>                                  # ask for a sent fight's deletion
```

- `--log <file>` is the fight: a [`farever-combat-log`](docs/COMBAT-LOG.md),
  gzipped or not, or Wink's `<id>.json.timeline` as the DPS Meter saved it -
  the `<id>.json` beside it is read with it, and said (`--summary <file>`
  names another). A summary on its own makes the fight incomplete.
- The build is `--import <file>`: a character sheet an exporter in the game
  wrote, or a modkit inventory dump. The bench sends no build of its own,
  since its own guess proves nothing about the fight: the flags that would
  state one (`--class`, `--pin`, `--skills`, `--rune`, `--talent`,
  `--stars`, `--rank`, `--questlog`...) are refused before anything is
  read, and so are `--build`, a saved build or a bare loadout given to
  `--import`, and a sheet whose `source.exporter` is `farever-bench` or
  missing. The refusal reads "The build was not exported from the game.",
  then why, then the way on: give the character sheet your in-game
  exporter wrote, or a modkit inventory dump. `--class` beside `--import`
  still gives the class of a file that names none, and vouches for a
  sheet's own (below).
- Before anything is sent, the run says whether the fight is complete:
  "Complete.", or "Incomplete - missing:" and the parts the log or the sheet
  leaves out - every hit (a timeline, not a summary alone), the character's
  class, a fight known to be solo; every combat slot, the weapons' rarity
  and stars, Flawless, sockets, infusions, talents, runes, the picks that
  are a choice, the weapon-skill ranks
  ([docs/CHARACTER-SHEET.md](docs/CHARACTER-SHEET.md#what-a-fight-sent-to-the-project-needs)
  says what a sheet must record). A part the import dropped from the file
  (an id this install lacks, a value of the wrong shape) counts as not
  recorded, and its line says "(dropped on import)". `--send` on an
  incomplete fight sends nothing and exits 1 with the list; `--send
  --incomplete` uploads it anyway, marked incomplete (`--incomplete`
  without `--send` is refused). With no upload link set, `--send` says Send
  is off instead.
- `--note <text>` is up to 2,000 characters for the maintainer, and
  `--keep-name` keeps your character's name where your files had it.
- `--zip [<file>]` saves the bundle; with no name, as
  `farever-bench-submission-<first 8 of its id>.zip` (or
  `farever-bench-submission-<first 8 of its id>-incomplete.zip`), which
  names nothing of yours.
- `--send` sends it, as `<id>.zip`, or as `<id>.incomplete.zip` when it is
  incomplete. Its receipt is written before anything leaves - beside the
  zip as `<name>.receipt.json`, or with no `--zip` in
  `.cache/submit-receipts/` - so the deletion of a send whose answer is
  lost can still be asked for; pCloud's answer completes the receipt.
  `--receipt <file>` builds the same bundle again under that receipt's id,
  held to the SHA-256 the receipt carries (other files, a changed note or
  flags are refused, and so are the same ones after an update of the game
  or of the bench: that refusal says to ask for the first one's deletion
  and send these as a new submission), and sends it as itself: pCloud
  keeps every upload, so if the first send did arrive, the folder holds two
  identical copies under one id and the maintainer drops the duplicate. A
  receipt whose send pCloud confirmed is built again (`--zip`) but not
  sent - a second copy would only be stored beside the first - and so is
  one written for another upload link than this copy's: it goes there or
  nowhere. A sheet that does not match the log is refused - "The character
  sheet does not match the combat log.", every reason, and to send the
  sheet of the build this fight was fought in: another class than the log
  names (a `--class` beside a sheet that names its own class, naming the
  same, says the log is the one that is wrong - in the app, the same class
  chosen beside the file; a modkit dump names no class and cannot; `bench
  verify` holds the pair to the same rule), another level, or a part of the
  build the fight shows beyond doubt - a weapon, a talent node, a prayer,
  class skill or conduit, an infusion - that the sheet records otherwise.
  `--incomplete` overrides neither this nor "The build was not exported
  from the game.", and both stop `--zip` too, with no form address
  printed. Every refusal is `src/submit.mjs`'s, the same sentence the app's
  Send gives, with the remedy in each one's words. When pCloud turns the
  upload away - the link closed, the folder full - nothing was kept, and
  the receipt saved for that send is removed; a receipt named by
  `--receipt` is kept, since the first send may have arrived.
- `--delete <receipt>` asks for a sent fight's deletion: it uploads
  `<id>.withdraw.json`, holding the receipt's delete token, to the same
  folder, and the maintainer deletes the fight and the request when they
  next read it. The zip's `manifest.json` carries only the token's SHA-256,
  so only the receipt's holder can ask. Only this copy's own upload link is
  asked; a receipt naming another is refused unless
  `FAREVER_BENCH_UPLOAD_LINK` names that link.

Without `--send` (or `--delete`) nothing leaves the machine, and each run
packs the bundle anew, under a new id - except with `--receipt`, which
builds it again under that receipt's id. Such a run also says first when
`--send` would refuse that bundle, as the app's preview does.

**What becomes public, and what does not.** With Send, nothing: the zip -
the sheet, the log with its start time to the millisecond, the note - goes
to the project's folder on pCloud, which only the maintainer reads. Every
record in it is rebuilt from a list of known fields: display names are
dropped, every unit is renumbered (you are `1`, another player
`Player <n>`), the log's text facts are held to their shapes, and a bundle
in which a removed name still turns up, as a whole value or inside one, is
not built.

**The manual route.** Save the zip (**Save .zip**, or `--zip`) and attach it
to a new issue with the [issue form](.github/ISSUE_TEMPLATE/data-submission.yml)
(**Open the GitHub form** in the app), whose title says "(incomplete)" for
an incomplete fight. It needs a GitHub account, and on that route every
file in the zip, and the zip's own name, is public. A build that was not
exported from the game, or a sheet that does not match its log, is not
saved and gets no form: the route holds to the rules Send does.

In the UI, **Send a fight** in the top band opens a dialog: the character
sheet file your exporter wrote, or a modkit dump, with *Its class* beside
it as `--class` is beside `--import` - the build in the editor is not
offered, since it is the bench's own and proves nothing about the fight -
the log files (a Wink `.json.timeline` and its `.json` chosen together, or
dropped on the dialog), a note, and *Keep my character's name*.
**Preview** packs the bundle and shows whether the fight is complete
("Complete: the log and the sheet carry what the bench needs.", or
"Incomplete - missing:" and the list), what Send does with it - the zip
goes to the project's folder on pCloud, and nothing is made public - and
every file with its size. **Send** needs the consent box ticked, and is
there only when an upload link is set and the module does not refuse the
bundle; for an incomplete fight it reads **Upload anyway**, and needs a
second tick, "I understand it is sent marked incomplete". A build not
exported from the game, or a sheet that does not match the log, is stopped
with that headline in bold and the reasons under it, and has no Send, no
**Save .zip** and no **Open the GitHub form**. A bundle built again from a
receipt whose send pCloud confirmed, or that was written for another upload
link than this copy's, has no Send, and keeps **Save .zip** and **Open the
GitHub form**. A send pCloud did not answer can be sent again as
itself (**Send again**); if the first did arrive, the maintainer drops the
duplicate. After a send comes **Save receipt**, and the UI
keeps its own copy of every receipt in the same `submit-receipts` folder
(for the desktop app, `%APPDATA%\farever-bench-ui\bench-cache\submit-receipts`).
*Delete a submission I sent…* at the bottom of the dialog takes a receipt
and uploads its deletion request. A UI started with `--host` beyond this
machine turns Send a fight off - Preview, Send and Delete, and every
`/api/submit/` route answers 403: anything on the network could then send
fights to the project's folder from your address, read the receipts this
bench keeps and ask for those fights' deletion.

A receipt asks for the deletion of the fight it names, for whoever holds
it: keep it out of anything you publish. Everything else under `.cache/`
can be deleted and is made again; `.cache/submit-receipts/` cannot.

---

## How it knows anything

Farever runs on Shiro's own stack — Haxe → HashLink → Heaps.io — and ships two
things that make this tool possible:

1. **`data.cdb`**, a CastleDB with the whole stat system in it: 80 attributes
   *with their formulas*, per-class stat budgets, per-slot budget shares,
   1,098 skill rows with timed damage effects, and 93 augments with explicit
   affixes (counted on the September 30 build).
2. **`hlboot.dat`**, HashLink bytecode **with full debug info** — version 6
   from that build and version 7 from build 26954612, with source filenames
   and per-opcode line numbers across every function (48,047 on the
   September 30 build). The repo ships its own reader for both versions
   (`node bin/hl.mjs find/disasm/grep-str`), so the composition rules are read
   out of the compiled game rather than guessed, and every citation
   reproduces from your install. A citation is held to its function's name
   and body, not to its number, so the same sentence stands on two builds
   whose functions are numbered otherwise - the bench reads a live build and
   a test branch's side by side, each from its own code and data, and
   `bench update` says what differs.

One thing the September 30 build took away: the client no longer carries its
server half. 202 functions — `applyDamage`, `addStatus`, the status refresh,
the loot drop among them — are a bare `throw` now. What they did was read on
the previous build and cannot be re-read on this one; the shared code that
prices a hit, builds a unit's armour and rolls a weapon is still there, and
that is what the rules below are read from.

Seven formulas carry the whole model. All seven were read from the bytecode
and each is cited to its function index and source line in
[docs/MODEL.md](docs/MODEL.md):

```
budget(L, min, max) = min * (max/min)^((L-1)/(EarlyMaxLevel-1))     one curve, everything
rating contribution = (rating / budget(L, min, max)) * target        `scale` is NOT read
armor budget        = red * (385 + 100L) / (1 - red)                 authored columns are dead
attribute           = (stored + scaling + flat) * modAdd * modMul
base-attack term    = ratio * MEAN over the weapon's aptitudes of (0.4*budget + 0.6*attribute)
weapon-skill term   = ratio * (0.6*attribute + 0.4*its own curve)    either hand; class skills pure
one hit             = (amount + adds) * dmgMult * crit               * (1+fervor+mastery) * (1-reduction) * taken
```

The fifth line is the one the update changed. Until it, a base attack scaled
on 0.4 × the SUM of the weapon's aptitude budgets plus the whole attribute,
and every dummy reading of that build fits that. The new rule was read on the
new build and prices a swing 24% to 47% lower. MEASURED 2026-10-13 on four
weapons, ordinary hits against ordinary hits, each weapon in its own chain
block of about a minute: Judgement 112.3 priced against 113.2 / 111.4 /
108.3 logged by link (17 swings each), Beefury 14.6 against 15.0 / 15.1 /
15.1 (28 / 25 / 29), Silhouette of Almaz 28.8 against 28.6 / 27.5 / 28.9
(14 / 13 / 15), Nibsham's Liberators 18.1 against 18.5 / 19.1 / 18.4 / 18.7
from behind and 14.4 against 14.6 / 15.2 / 15.1 / 15.1 from the front. The
log writes the ceiling of a hit, so a 15-damage swing carries up to 3% of
rounding. That excludes the old rule. It is not the last word on the new
one: the Warrior's third link and the Mage's second read 4 to 7% under the
model on 17 and 13 swings, the staff's swing is two states (26.5 against a
logged 27.1 without the finisher's buff, 28.9 against 29.0 with it), and
critical swings are too few in any one block to hold a crit multiplier to.
The first whole-capture ledgers read these same swings 3 to 12% high; that
was the window, not the rule (see `bench verify`).

Four consequences worth knowing as a player, none of them visible in game:

- **Rating is linear, and it depreciates.** At level 25 one point of
  CritChanceRating is +0.0526 percentage points of crit, and every point loses
  **3.8% of its value per character level you gain**.
- **Faction decides your secondary stat.** The same Manfish chest gives a
  Priest Fervor and a Warrior ArmorPenetration, out of one data row. Gear with
  no faction has no secondary stat at all.
- **An item naming two aptitudes pays you both halves** — everything its
  tooltip shows, which is why a Kobold spear lists +39 Critical and +39 Armor
  Penetration at once and you receive both. Read off the character sheet: a
  naked Warrior at 38/34/28 Vitality/Strength/Dexterity equips a
  Fighter+Assassin axe showing +36/+15/+18 and reads exactly 74/49/46.
  Armour is the one exception — its budget is the wearer's own reduction
  target, so it pays once however many aptitudes the row names. Dual-aptitude
  gear therefore carries roughly two budgets of primaries and ratings, and
  shared pieces really are stat-denser than exclusive ones. Generic jewellery
  follows the same rule and is **not** a choice: the game's own
  `generateItemAffixes` return for Pendant of Adaptability is Vitality 4 plus
  four rating lines of 11, each a quarter of the budget because the item names
  four aptitudes. It reads as one line paying 46 only if you sum them.
- **Only weapons can be upgraded.** The game's own window text says so, and the
  twenty `<WeaponType>_Upgrade` skills exist for weapon types only. Reading the
  per-rarity `gearUpgrades` column alone put three stars on every armour piece.

### The fight

Throughput is a **simulated fight**, not a steady state. Banked charges are
spent, statuses tick and expire, and the base-attack chain fills what is left.

The fight **holds state**: buffs and debuffs land, change what the next cast is
worth, and expire. Without that, stripping a quarter of the target's armour and
then nuking it is worth exactly the same as nuking it first — and a buff window
is worth the same whether you burst inside it or outside it.

```bash
--fight 200          # how long the fight is (default 200s, what a meter reports)
--fights 50          # roll the procs, the swing band and the crit for real, and
                     # report the mean and the spread
--targets 3          # how many enemies stand in an area effect (default 1)
--target-health 35   # what percent of its health the target is standing at
                     # (default 100), for the script clauses that ask
--lookahead 8        # seconds of rollout when choosing a cast; 0 for a plain
                     # first-available priority list
--behind-fraction 0.41  # the share of base attacks that land from behind the
                     # target (default 0.41), for a weapon perk that pays only
                     # there; where you stand is not in the game data
--pickups 1          # the share of a weapon passive's ground drops you walk
                     # into (default 1), for a cast armed by collecting them
```

The last two are inputs, not measurements, and a build that leans on one
says so beside its number: the default Priest build prints `priced on an
input: Hidden Power is 43.3 dps (9 casts) on walking into every cloud its
passive drops`. With every cloud collected the Censer of Wool Hollow build
reads 579.1 and the best Flame of Argol build the search finds 548.5; the
same Censer build keeps the lead down to three casts of the nine (550.2 at
`--pickups` 0.35) and loses it at two (545.4 at 0.3).

**On the rotation.** SimulationCraft answers dependency order with a
human-authored Action Priority List and does no search — its wiki says outright
there is *"no lookahead or optimization of action orderings"*. Nobody authors
those lists for this game, so `--lookahead` stands in for one: it scores each
ready cast by what the next few seconds are worth if you press it. That is
worth up to +97% on a rotation built to reward it. It is a heuristic and it can
lose to plain priority order, so the fight is played **both ways and the better
kept**, and the output says which won.

One kind of press is also played out of that order: a press that lands on
its own caster, in a build holding a status such a landing puts up (the
Priest's Faithful Winds under Sunlight). What it buys is the status's
window, which the ranking does not see, so the fight is also played with
that press LAST in the order and WITHOUT it - every combination while there
are at most 8, one press at a time past that - and the best is kept. A
releaser that is in the rotation for nothing but a release that lands on its
caster (Judgment with a heal as its only prayer, in a dps fight) gets the
same choice. The sheet's ROTATION block lists each order with what it came
to, and a press left out is named under the cause `not pressed` with both
numbers. These are orders the simulator can play, not a rule of the game,
and they cost time: a full Priest search takes about two and a half times
as long as it did without them.

**What the order still gets wrong, said in `bench audit`.** A cast that puts
a status up is kept for it whatever the status carries, so a defensive or a
movement buff is pressed on cooldown in a dps fight and costs the swings it
takes; and a press that deals damage and displaces more than it deals is
pressed whenever it is ready (on the tree before the hotfixes, Zealous Spins
in the arsenal of that day's default Warrior build read 812.1 where the same
build with the slot empty read 846.3; the search does not pick it, a pin is
priced with it pressed). The
rule that would settle both - keep a press only where the fight with it
beats the fight without it, for every cast - is one more fight per press per
evaluation and was not taken.

**`--target-health` is stated, not derived.** Ten script clauses in nine rows
of the September 30 sheet compare the **target's** health against a threshold
(`bench audit` counts them off your install), and the comparison
is answered **exactly** — no assumption that the fight ends in a kill, none
that damage is even, none that some share of the clock is spent below the line.
Because one stated number carries no more precision than that, `<` and `<=`
differ only exactly *at* the boundary, and the tool does not pretend otherwise.
Priced today, each checked by stating a health on a build that holds the row:
Execution's `+25% damage under 35% health` on Raging Smash; Demonic Bite and
Scatterbloom, which are the same shape; Nectar-infused Blade's ×1.3 on its
own hits; Bullying the Weak's bonus on weapon skills; the crit chance Thrill
of the Hunter adds to the finisher that spends its mark; Spark Shot's extra
hit, a step its script plays under 35% and, from weapon rank 3, above 80%;
and Hiveborn Blossom's `+200%` above 80%. The last two run the other way, so
the default of 100 switches every execute clause **off** and those two **on**
— a large number, and it is what the rows say. The one clause left, Blind
Breakthrough's, asks something else *as well* as the health and stays refused
on that other guard, named on its own line. Seven more clauses read the
OWNER's health and stay refused: your health over a fight is not simulated.
And the output names each rider that switched off, under
`off at this target health`, so a rune you slotted never reads as worthless
when what actually happened is that the tool was never told about the
execute phase.

`--targets` works the same way for the clauses that ask how many enemies a
cast hit: read, answered at the number you stated, and listed under
`off at this target count` when the answer is no.

Your **own** health is not an input, because the fight does not model it: six
more clauses read `owner.healthRatio` and those stay refused and named.

### Searching a rotation

**What is searched is a policy, not a sequence.** A sequence is optimal for one
build against one deterministic fight, transfers to nothing, and learns to dump
every cooldown before the bell — none of which is a rotation anyone can play.
An ordered list of `(skill, condition)` — what SimulationCraft calls an Action
Priority List — is stationary and re-evaluates against whatever build wears it.

A condition may only say things the fight already tracks: `buff.X.up/.down`,
`debuff.X.up/.down`, `buff.X.remains>=n` for how much of a window is left,
`rage>=n` and `rage<=n` at a threshold something actually costs or wastes,
`ready.X` / `holding.X` / `cd.X<=n` for another skill, `charges>=n` for its own.
Up to three of them may be ANDed.

The `remains` and `cd` thresholds are not a continuum. The only question a
remaining-time test can answer is *is there room for what I am about to press*,
so the discrete set is the **occupancies of this build's own casts** — the
durations actually on offer — rounded to the half second and capped at three
distinct values. Arbitrary thresholds would mostly duplicate each other, and
every one of them costs a fight to find that out. A skill may appear **more
than once** under different conditions, which is the commonest idiom in a real
list.

Steepest ascent over reorder / relocate / re-condition / conjoin / relax / drop
/ add, with **iterated local search**: every third restart is a fresh random
list and the rest are kicks away from the best found so far. That matters —
climbing from random lists alone reached the best score in 1 restart out of 30,
because the basin around a sensible order is narrow. Restart 0 is always the
order the model derives, so the answer can never be worse than what every other
command reports. Ties break toward the simpler list, which is what keeps
tautologies like `ready.X` on X's own line out of the output.

Rounds alternate — search the rotation with the kit fixed, then the kit with
the rotation fixed — until neither moves (`--rounds`, `--restarts`,
`--kit-restarts`). Every run then rolls the procs, the ±10% swing band and the
crit for real instead of averaging them, and says outright when a difference is
inside the spread. `--across` re-runs the rotation at other stat corners: one
that only wins where it was tuned is a rotation for that corner.

**Does a stat repartition change the rotation?** `--across-search` asks the
stronger version: search a **fresh** rotation at every corner with the kit held
fixed — so the only thing that moved is the stats — then cross-evaluate every
rotation at every corner. On the build this was last run on (August 2026) the
answer was **barely**: three of the six corners converged on the *same*
four-line list, and carrying any one of them everywhere cost at most
**0.63%**. It has not been re-run since the September 30 update, where a
searched list is worth more than it was (see the `bench rotation` sample
above), so treat that figure as the previous build's. Whether a distinct list
per stat spread is worth writing down is a decision with a number attached
rather than a guess; run it for your weapon.

### Comparing weapons without the gear in the way

The best rotation depends on the weapon, the talents, the runes and the stats;
the best gear depends on the rotation. Searched together that is one problem
with two moving halves, and the gear half is the expensive one.

A **stat profile** cuts it: a fixed, named corner of the stat space that stands
in place of the armour. Nothing about it is invented — `itemType.atbRatio` sums
to exactly 1.0 per stat group over one item per core slot, so one budget *is* a
complete set, and `budget(level, start, end)` is the same curve every other
number here comes off.

A profile **pins** every stat to a flat number — 50 everywhere, 100 on the one
it names — and those values *replace* whatever the level curve and the gear
would have produced. So `crit` minus `mid` is exactly *"+50 CritChanceRating
and nothing else moved"*. **Forced, not added**, which is the point: a weapon
that happens to be a better stat stick cannot win on that, so two weapons
differ only in the kit they grant and the coefficients they scale by. The
pinning happens inside the sheet's topological walk, so everything downstream
follows — pin Dexterity and the CritChance that scales off it moves with it.

The numbers are arbitrary and deliberately so. 50 is not half of anything; it
is a fixed rig, the same for every weapon and every class. A profile
denominated in budget fractions cannot do that job — a Warrior's full primary
budget is 123.6 and a Rogue's is 148.3, so "half a budget" is a different
number per class and carries the budget's own shape into the comparison.
`bench profiles` prints the real budgets alongside, so you can see how far from
a real character the rig sits.

`--across` answers the question the decomposition rests on, and on this data
the answer is encouraging: above the bare corner the **weapon ranking barely
moves** (mean shift 0.6–0.9 places out of 14, on
`bench weapons --class Warrior --across zero,mid,crit,armorpen,fervor,strength`)
and the **skill choice does not move at all**. Talents and runes do — two to
four different sets across six corners — which is exactly what you would
expect from nodes that trade crit against penetration. So a weapon and its two skills are one decision that can
be made once; the tree and the runes are re-decided per corner, which is cheap.

A profile also probes corners gear cannot reach — a Warrior in Faith gear — and
says so rather than presenting a hypothetical as a build. That is how you find
out whether a weapon's kit scales off a stat its class never gets.

### Which skills to slot

A weapon offers three skills and you get two. That is a build decision, so the
optimiser makes it and tells you what it dropped. Slot counts come from the
game's own constants — `UnlockLevel_WeaponSkillSlots`, `UnlockLevel_Arsenal`,
`Priest_Prayer_Slot_Unlocks`, `Mage_Conduit_Levels` — so a level-12 character
correctly gets two main-hand skills and only one arsenal skill.

The base-attack chain is **the weapon's own rows**: the swings its item row
lists, then its finisher, and nothing pads it. Two weapons list fewer links
than their weapon class declares in `moveSet.comboLength` — Flame of Argol 2
where the scepter class says 4, Twin Pillars of Justice 4 where dual maces
say 5 — and until the September 30 update the game filled the difference by
repeating the weapon's last swing (the capture shows it: the same swing three
times, then the finisher). On the new build nothing reads that length any
more, so those two weapons play exactly what they list. It matters because
the combo finisher is what every proc guard rolls against: a 2-link chain
fires them twice as often. That is read from the bytecode and not yet watched
in game, it is the flattering direction, and the output says so on the
weapon's own line.

Only the **main-hand** weapon's base-attack chain is used. Confirmed in game:
you do not swap to the arsenal, so it contributes no chain and no combo, and
its two slotted skills and its discounted stats are its entire contribution.
The 0.4 factor is read from `itemType Slot_Weapon2 slot.affixFactor`, so a
patch moves it on its own.

### Goals

```bash
--goal dps          # default
--goal ehp          # effective health
--goal hps          # healing throughput
--goal sps          # shielding
--goal mixed        # dps + 0.25*ehp, the default blend
--weight dps=1 --weight ehp=0.25    # a blend, normalised against your seed build
```

The optimiser evaluates the real objective for every candidate rather than
using stat weights, because the objective is not linear in the stats — see
[docs/MODEL.md](docs/MODEL.md#why-not-stat-weights).

---

## What it does not do

Stated plainly, because a tool that hides its gaps is worse than no tool.
`bench audit` prints this list with every result.

- **Much of each new build is read before it is measured.** A rule read from
  a new build's data and compiled code is scored at once, and sits in the
  audit with the one reading in game that would settle it. What stands on
  the installed build and what does not is printed, not written here: `bench
  audit` marks every verified row that does not stand on it, and `bench
  update` lists the measurements it owes and the in-game sessions that would
  settle them. The September 30 update is the worked example. It changed how a base attack scales, whose stats a damage-over-time tick
  takes, how a unit's armour is resolved, the Rogue's poison, the Warrior's
  Domination, and added a whole gear system. Each of those rules was read
  from the new build's data and compiled code before anything was measured.
  The first capture
  on the new build (2026-10-13, four level-25 characters on the training
  dummies, two sessions, build 25782799) was then held against the
  model block by block. What it SETTLED: the dummy's armour, the new base-attack rule on
  four weapons, Domination's register, the dose gate of Lethal Poison and
  most of the Rogue's poison tree one talent point at a time, whose stats a
  tick takes (on one poison), and the log's rounding (it writes the
  ceiling). What it showed WRONG, now fixed: Queen's Decree was unpriced
  (the three Mage spells the first ledgers read 22 to 36% low), an enchant
  in the arsenal weapon does nothing, a trinket's status scales through its
  item, a tick reads the target as it lands, an aura that follows its wearer
  has no hit at spawn, Combo Points pay a skill different from the last one
  that paid. What turned out to be PROTOCOL and not a formula: a window that
  mixes states - Rampage's +42% (three charge levels and armed crits in one
  window), Surging Force's +21% (statuses only a swing applies), most of the
  3 to 12% on base attacks (buffs the chain block never pressed, the crit
  die, the ceiling). What it left OPEN went into `bench audit` with both
  numbers: the Raclette
  Pan's crit chance (62 critical of 385 where the price expects 21.7%), the
  Rogue's rate (the model's own rotation lands +4.5% a second, and Urge to
  Kill is in no number), the Finisher below a full bar, buffs priced at their
  fight average, and the level of a dropped necklace. That capture measured
  nothing about bosses, heroic targets or crowd-control immunity, and of
  Infusion only when three sets fire, on other players' rows; it predates
  the two hotfix builds that followed (25933712, 25959898), and every ledger
  read from it says so. Later captures, of later builds, are read the same
  way. [docs/GROUND-TRUTH.md](docs/GROUND-TRUTH.md) has the record and
  [docs/TODO.md](docs/TODO.md) what is open.
- **The composition order is READ.** `ent.Unit.computeDamage` is disassembled
  (`node bin/hl.mjs disasm ent.Unit.computeDamage`): one folded multiplier
  `(amount + adds) × dmgMult × crit × (1 − reduction) × taken`, Fervor and the
  matching Mastery additive inside one bracket, Raw damage bypassing all of
  it. The receiving half — `applyDamage` and its neighbours — was read on the
  previous build and is not in this client any more; where a rule rests on
  it, the audit says so.
- **How many enemies you are hitting is an input, not an answer.** Most of a
  build's damage comes from area steps, and the geometry is fully authored —
  shape, range, height, an expanding radius — but *nothing anywhere says how
  many enemies stand inside it*. `--targets` defaults to 1, so the headline
  figure is single-target and an open-world pull reads higher.
- **Which difficulty you are in is an input too.** A unit id is priced at its
  row's level, which is Normal. Veteran and Heroic stand everything at the
  level cap and Heroic reads the heroic rows of the ten bosses whose Heroic
  is released; a rift rebuilds
  a foe's armour at your level. The tool reads all of that and cannot see
  which one you are standing in, so you say it (`@veteran`, `@heroic`,
  `@scaled`). Heroic *trash* is rescaled by server code the client no longer
  carries, and is unmodelled beyond its armour.
- **Partial skill scripts.** Close to half the skill rows carry hscript
  bodies this tool does not execute (`node tools/hook-coverage.mjs` weighs
  how much of a capture's damage flows through them). What is read out of them, because the data
  records it nowhere else: the status a skill applies, the *event* that
  applies it, the roll that guards it, the rest of the guard — a rank, a
  talent, a rune, a critical strike, the target's health, the number of
  targets, whether the target is crowd-controlled — and a growing list of
  shapes the fight then plays: a pool that banks a share of a hit, cooldown
  handed to another skill, a register the next cast spends, a mark or a bank
  the finisher spends, a counter that arms a cast. A guard that asks about
  live state the fight does not hold keeps its rate **refused and named**
  rather than approximated — Tide Warlord is held up only while your own
  health is under a threshold, and your health over a fight is a trajectory
  this model does not simulate. See [docs/MODEL.md §14](docs/MODEL.md) for the
  shapes.
- **A zero is not always a gap.** The unscored list is grouped by cause, and
  the causes are different kinds of statement: `off at this target health`,
  `off against this target`, `off at this target count` and
  `off in this build` are clauses the tool READ and answered no for the fight
  you described, each with what would switch it on; `not pressed` is a
  slotted skill the fight was played with and without and was better
  without, with both numbers; `lands on an ally` is a status a script hands
  to an ally or a summon and not to you or your target; `conditional`,
  `no rate`, `script magnitude`, `script` and `status` are things it could
  not price; `foe is passive` and `crowd control` are worth nothing because
  the simulated foe does not act; `utility`, `rune` and `nothing declared`
  say what they say.

  **A rune can turn any of them into something else, so the choice is
  printed.** A teleport is not inherently worth zero — `Rogue_Shadowstep` with
  *Combo Step* generates 2 ComboPoints, `Mage_Blink` with *Phase Strike*
  amplifies your next weapon skill, `Warrior_Charge` with *Juggernaut*
  generates 5 Rage. Where the search cannot price an option it leaves the
  socket to a tie and says so, and the options are listed under the skill
  with their numbers filled in from the data.
- **Talents and runes are structure more than value.** The trees are allocated
  and validated against the client's own rules - its points per level, a
  tree opened by its root, its release gates; `bench talents` counts what is
  readable on your install. A Demon sigil grants a tier-4 talent outright;
  the search takes one because free beats empty, and says so when the pick
  is not scoreable - except a sigil whose node sits in a tree the client
  shuts, which the search withholds with why (`--include-all` or a pin of
  the socket offers it).

  **Two trees were walked node by node.** On the Warrior all sixteen points
  land on something the model values: two pool bleeds, six scoped modifiers,
  penetration against a bleeding target, Rage income per critical strike,
  cooldown earned back per bleed tick, and a proc rolled against each of
  those ticks. The Rogue's tree was rebuilt by the September 30 update, re-read
  off its scripts, and then stepped through in game one point at a time.
  The Mage and the Priest have the shared readers and have not been audited
  that way, so their exposure is under-reading rather than over-reading.

  **A node can depend on another node, and it says so in script.** Hold the
  Line is +6% damage *while Rage Shield is up*, and Rage Shield is a different
  branch you may not have taken. Such nodes are resolved against the
  allocation, and a build that cannot arm one is told which one it is
  missing.
- **Resources are a second kind of cooldown** — you wait for income instead of
  a timer — and all three are played in the fight. For the Warrior both
  halves are authored: `MaxRage` is 20 and `NoAutoFill` says you start a fight
  at zero; `Warrior_Rage`'s script generates 1 from every attack, combo
  finisher and weapon skill (and explicitly *not* from a signature skill, so
  it cannot fund itself); `Warrior_InfiniteRage` adds 1 every 3s in combat;
  Raging Smash spends 10. The Mage and Rogue pools were unreadable from data
  and are read from the bytecode: `Skill.getSparkCost` prices a weapon skill
  at `round(max(5, cooldown × 1.0))` Spark, and `Rogue_ComboPoints` pays a
  point to a weapon skill or a final attack that is a different skill from
  the last one it paid. The Finisher needs no point: it is pressed whenever
  it is ready, spends what the pool holds and is priced there, +30% a point
  (179 logged at none and 448 at five on the 2026-10-13 dummy). Spark is
  spent and never required: a press short of Spark goes off. What is still
  simplified is named in the audit - Urge to Kill above all: the captured
  Rogue's Finishers held 4.07 points each where the model's own rotation
  finds 2.12, and that skill is in no number.
- **Infusion is half a search and half an assumption.** The tool reads which
  pieces can carry an infusion, counts the set rank, prices the stat rows and
  eight of the fifteen scripted effects, and refuses the rest by name. Two
  things it cannot know: what a piece nobody owns rolled as its bonus stat
  (priced at zero unless you say), and whether one infused piece below the
  first cap already switches the set on (assumed not).
- **What your install hands out is the client's answer.** Rows are withheld
  when no loot table, level file, merchant, recipe or compiled function in
  your install names them, when their id reads like a dev or test row, and
  when they have no name (or a placeholder one) that nothing names; an
  infusion is withheld when the Heroic that drops it is marked unreleased in
  the level files. `bench audit` says which, on your install. A server that
  opened those dungeons anyway would make the list too short; `--include-all`
  and `--infusions all` offer everything.
- **A thin player model.** The fight is simulated, but the priority is derived
  — press the ready skill with the highest damage per second of commitment —
  not authored. There is no movement, no target switching, no interrupt, and
  the foe does not act, so a control is worth nothing *as a control* and
  mitigation-through-avoidance is worth nothing at all. A control is still
  read as a state other effects ask about, and the target's immunity to it is
  read off its unit row. Position is not modelled either: the rear-hit
  bonuses are billed at a stated share of swings (`--behind-fraction`, whose
  default `bench --help` gives with what it was measured on; `bench verify`
  reads a window's own off its swings). The 2026-10-13 capture measured what that share
  stands for: the Rogue's base attacks land about ×1.27 harder from behind
  one dummy than from its front, which is her two daggers' upgrade perks
  read off their rows (+12% and +14%, ×1.26).
- **A calibration is of the build it was made on.** The model was calibrated
  extensively on the build before the September 30 update: a naked
  level-25 character sheet reproduced to the decimal; in August two weapons
  were measured live on a dummy that then had no armour (swings, crits,
  bleed ticks, charge timings) and every formula reproduced the displayed
  integers; six expanded tooltips rendered the weapon-skill mix; a 1.8 GB
  event capture closed every class's ledger to full coverage. Those readings
  are still the record of how each rule was found, and the sheet arithmetic
  they settled held on the next build — its first capture matched it within
  1% on all 40 attributes it checked across the four characters, the Mage's
  Block once the arsenal's was found to hand out nothing. What they no
  longer do is vouch for a number on a later build: `bench audit` marks
  every such row. See [docs/MODEL.md](docs/MODEL.md).

---

## Relation to farever-mods

`src/lib/pak.mjs`, `src/lib/game.mjs` and `src/lib/hbson.mjs` are copied from
[farever-mods](https://github.com/Blaakan/farever-mods) — the `.pak` reader,
the Steam-library install finder, and the reader for the prefab container the
level files ship in — same MIT licence, copied rather than depended on so this
repo clones and runs on its own. `game.mjs` changes its cache path and adds
`steamBuildId` (the install's Steam build, which a submission's manifest
names), and of `hbson.mjs` only the reader was taken.

Everything else is new.

## Licence, and the game's assets

The code is **MIT** — see [LICENSE](LICENSE).

**Farever, its data and its art are Shiro Games'**, and none of it is
redistributed here. There is no `data.cdb` in this repository, no extracted
`res.pak`, no dumped tables and no icon sheets; nothing derived from the game
is committed either. Every number the tool prints and every icon it draws is
read out of **your own installed copy** at runtime, which is why the game is a
requirement rather than a convenience — and why the download is under a
megabyte of source rather than a database.

The screenshots in `docs/img/` are of this tool's own interface, drawing the
game's icons the way any screenshot of a game does. They are documentation, not
a distribution: nine images of the pages this file describes, and no asset dump
behind them. They live **with the repository and not in the download** — the
zip refers back here for them, so what you unpack is source and nothing else.
