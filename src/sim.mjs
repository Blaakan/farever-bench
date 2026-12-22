// ---------------------------------------------------------------------------
// sim.mjs - a fight, played out second by second.
//
// The model this replaces was a steady state: every cooldown was assumed to be
// pressed exactly on cooldown, the base-attack chain filled whatever fraction
// of the clock was left, and if the cooldowns oversubscribed the clock they
// were all slowed down together to fit. That is a closed form, it is fast, and
// it is wrong in three ways a player would notice:
//
//   * It has no clock, so it cannot spend a BANKED CHARGE. `charges` was read
//     out of the data and then never used, because "(charges - 1) extra casts
//     over the fight" is not a sentence a steady state can say.
//   * It has no priority. When cooldowns oversubscribe, a real player drops the
//     weakest skill; the steady state slowed all of them down, which is the one
//     thing no player does.
//   * It has no memory, so a damage-over-time effect had nowhere to tick and a
//     buff had nowhere to expire. Both were simply absent.
//
// So this plays the fight instead. One decision loop over the timeline, a
// priority order the simulator derives from what each cast is actually worth,
// cooldowns and charges tracked per skill, and statuses that tick and expire.
//
// DETERMINISTIC BY DEFAULT. Procs are folded in at their expected rate, which
// is the mean of the distribution - so the default answer is close to the
// average without paying for repeated rolls, and not it to the decimal (where
// the presses fall moves it, the audit's entry on the ONE timeline). Three
// kinds of roll cannot be folded in: a cooldown handed back at a chance, which
// handed out evenly spaced reads off the mean by up to 8%, a status applied
// at a chance, which evenly spaced holds up through the gaps a roll leaves,
// and a pool a crit feeds, which fed the expected crit share of every hit
// stands on the target nearly always. A build that holds any is played over
// `giveBackFights` timelines, only those rolls rolled, on a seeded die (so it
// still re-derives exactly), and its figure is their mean with their error
// beside it ("THE COOLDOWNS HANDED BACK ON A ROLL", "THE APPLICATIONS LANDED
// ON A ROLL", "THE POOLS A CRIT FEEDS"); it costs a play of the fight a
// timeline. `fights > 1` rolls every die for real with
// a seeded PRNG and reports the mean and the spread, which is the honest way
// to show how much of a build's damage is luck.
// ---------------------------------------------------------------------------

// What the fight is FOR. The derived player model - which skill is worth
// pressing, which of the two played fights is reported - used to maximise
// dps+hps+sps whatever the caller asked, so a dps query on a Priest spent
// GCDs on heals and could keep the branch that healed more and damaged less.
// A single goal weights the objective; a blend keeps everything, because the
// fight cannot see the caller's normalisation.
function goalWeights(goal) {
  return goal === 'dps' ? [1, 0, 0]
    : goal === 'hps' ? [0, 1, 0]
      : goal === 'sps' ? [0, 0, 1]
        : [1, 1, 1];
}

// Reproducibility matters: a build a user shares has to re-derive. Nothing here
// touches Math.random.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

// The game's skill-type predicates, by the type NAMES the profile carries.
// They are different sets and the scripts ask for each on purpose:
//   BaseSkill.isWeaponSkill@6161   ops 5-11: type == 7 || type == 8
//                                  (WeaponSkill, WeaponSubSkill - the second
//                                  is new on build 25782799; it was 7 alone)
//   BaseSkill.isActiveSkill@6156   op 7: types 7, 9 and 17 only
//                                  (WeaponSkill, ClassSkill, SignatureSkill)
export const WEAPON_SKILL_TYPES = new Set(['WeaponSkill', 'WeaponSubSkill']);
export const ACTIVE_SKILL_TYPES = new Set(['WeaponSkill', 'ClassSkill', 'SignatureSkill']);

// THE CHANCE THAT AT LEAST ONE OF A CAST'S MAGIC CRITS PASSES ITS ROLL - what
// a reset on "your Magic critical strikes" needs of one cast or swing. Each of
// `events` Magic damage instances crits with q = crits / events and then rolls
// `chance`, independently: 1 - (1 - q x chance)^events. Taking the EXPECTED
// crit count as the exponent - 1 - (1 - chance)^crits - is the same number
// only when every event crits (Blazing Beam from rank 2); below that it is
// higher (four hits at 25% crit behind a 20% roll: 0.2000 against 0.1855),
// the wrong direction for a rate the audit calls a floor.
export function anyOf(chance, crits, events) {
  if (!(crits > 0) || !(chance > 0)) return 0;
  const n = events > 0 ? events : crits;
  return 1 - Math.pow(1 - Math.min(1, crits / n) * chance, n);
}

// A status whose applier hands it out only at a COUNT OF READY PRAYERS
// (`trigger.readyPrayers`, read in skills.mjs: Judgment's Spirited Disciple is
// `if (prayers == vars.var1) addStatus(owner, ...)`, "when you activate 3
// [Prayer]s all at once"). `ready` is what the pressing cast found; null is
// "this caller releases nothing", which never satisfies a count.
const readyAllows = (b, ready) => {
  const need = b.trigger?.readyPrayers;
  if (!need) return true;
  if (ready == null) return false;
  return need.op === '==' ? ready === need.n : need.op === '!=' ? ready !== need.n
    : need.op === '>=' ? ready >= need.n : need.op === '<=' ? ready <= need.n
      : need.op === '>' ? ready > need.n : ready < need.n;
};

// THE CRIT DECOMPOSITION OF WHAT A LINE DEALT. A capture marks every row as a
// critical strike or not, and a short window's mean is mostly which of the
// two it happened to hold - so `bench verify` compares the halves apart, and
// the fight has to keep them apart to be compared: what a line's ordinary
// hits dealt and how many there were, and the same for its critical ones, in
// EXPECTATION (a hit that crits with chance p counts p of an event on one
// side and 1 - p on the other).
//
// A priced cast already decomposes as `fixed + base x (1 + p(cd-1))`
// (damage.mjs castOutput, `critRoll`), so the halves are (1-p)(fixed+base)
// and p(fixed + base x cd) - which is what makes an ARMED press come out
// right: a register that forces the crit sets p to 1 and the press leaves the
// ordinary half entirely, as its row leaves the capture's. Whatever the
// fight multiplied onto the cast after pricing (a spent bank, a charge dump)
// scales both halves alike, which is `k`.
//
//   s        the line's running object; the tally lives on `s.split`
//   out      the priced cast
//   weight   how many times it is booked (a proc's expected share)
//   scale    what the booking multiplies its damage by
//   events   how many capture rows one booking is; default the cast's own
//
// Booked beside every `damage +=` of the four line kinds a capture row can be
// held to (a press, a chain link, a status tick, a triggered step). A site
// this does not reach leaves the tally short of the line's damage, and
// `splitOf` withholds a tally that does not add up to its line rather than
// hand over half of one.
//
// Beside each half's sums the tally keeps that half's per-hit EXTREMES over
// the fight (`ncLo`/`ncHi`, `cLo`/`cHi`) and the crit chance's (`pLo`/`pHi`):
// a line's mean is a mix of every state it was booked in - a buff up or down,
// a stack count, an armed press - and only where the fight booked it at one
// value is that value "the hit" a log can be held to exactly (verify.mjs
// judgeLines). A half's extremes are kept only while it has weight: the
// ordinary one while 1 - p is above 0, the critical one while p is.
//
// Returns the critical events it booked, in expectation: the fight's own
// `splitAdd` (in runOne) is this plus what a critical hit of the owner's
// raises while a use rider's cooldown runs.
function splitTally(s, out, weight = 1, scale = 1, events = null) {
  const sp = (s.split ??= { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 });
  const dmg = (out.damage ?? 0) * weight * scale;
  const n = (events ?? out.hits ?? 0) * weight;
  const cr = out.critRoll;
  const expected = cr ? cr.fixed + cr.base * (1 + cr.p * (cr.cd - 1)) : 0;
  if (!cr || !(cr.p > 0) || !(expected > 0)) {
    sp.ncDamage += dmg; sp.ncHits += n;
    if (n > 0) { splitExtreme(sp, 'nc', dmg / n); splitExtreme(sp, 'p', 0); }
    return 0;
  }
  const k = dmg / expected;
  sp.ncDamage += (1 - cr.p) * (cr.fixed + cr.base) * k;
  sp.ncHits += (1 - cr.p) * n;
  sp.cDamage += cr.p * (cr.fixed + cr.base * cr.cd) * k;
  sp.cHits += cr.p * n;
  if (n > 0) {
    if (cr.p < 1) splitExtreme(sp, 'nc', ((cr.fixed + cr.base) * k) / n);
    splitExtreme(sp, 'c', ((cr.fixed + cr.base * cr.cd) * k) / n);
    splitExtreme(sp, 'p', cr.p);
  }
  return cr.p * n;
}
// (The fields are named, not built or looked up: a name built by a template
// at every hit was 3% of a search's time, and a name looked up 2.5%.)
function splitExtreme(sp, half, v) {
  if (!Number.isFinite(v)) return;
  if (half === 'nc') {
    if (sp.ncLo == null || v < sp.ncLo) sp.ncLo = v;
    if (sp.ncHi == null || v > sp.ncHi) sp.ncHi = v;
  } else if (half === 'c') {
    if (sp.cLo == null || v < sp.cLo) sp.cLo = v;
    if (sp.cHi == null || v > sp.cHi) sp.cHi = v;
  } else {
    if (sp.pLo == null || v < sp.pLo) sp.pLo = v;
    if (sp.pHi == null || v > sp.pHi) sp.pHi = v;
  }
}
// Two tallies of one line folded into one (`into` is changed): the sums add,
// and each half's extremes are the wider of the two - kept only where every
// side that booked hits of that half kept its own, since a tally from before
// the extremes were kept has none, and half a range is not a range. The crit
// chance's are kept where both sides booked any hit.
export function foldSplit(into, from) {
  const had = { nc: into.ncHits > 1e-9, c: into.cHits > 1e-9 };
  const has = { nc: from.ncHits > 1e-9, c: from.cHits > 1e-9 };
  had.p = had.nc || had.c;
  has.p = has.nc || has.c;
  for (const h of ['nc', 'c', 'p']) {
    const lo = `${h}Lo`, hi = `${h}Hi`;
    if (!has[h]) continue;
    if (had[h] && into[lo] != null && from[lo] != null) {
      into[lo] = Math.min(into[lo], from[lo]); into[hi] = Math.max(into[hi], from[hi]);
    } else if (!had[h] && from[lo] != null) {
      into[lo] = from[lo]; into[hi] = from[hi];
    } else {
      delete into[lo]; delete into[hi];
    }
  }
  for (const k of ['ncDamage', 'ncHits', 'cDamage', 'cHits']) into[k] += from[k];
  return into;
}
// The tally as a line carries it - only from the deterministic fight (a
// rolled cast is one outcome of the die, not its two halves), and only when
// it accounts for the whole of the line's damage.
// The affinities a line's damage is dealt in, as the capture names them
// ("Magic", "Physical|Raw"), or null. A capture row carries one, and it is
// the only thing that tells two hits logged under one skill id apart - a
// status's tick from the step its re-application plays (verify.mjs).
function affinitiesOf(prof) {
  const ids = new Set();
  for (const e of prof?.effects ?? []) if (e.kind === 'Damage' && e.affinity) ids.add(e.affinity);
  return ids.size ? [...ids].sort().join('|') : null;
}
function splitOf(s, damage, rolls) {
  const sp = s?.split;
  if (rolls !== 1 || !sp || !(damage > 0)) return {};
  if (Math.abs(sp.ncDamage + sp.cDamage - damage) > 1e-6 * damage) return {};
  return { split: { ...sp } };
}

/**
 * @param spec {
 *   rotation,          // as resolved by skills.mjs - or the engine's VIEW of
 *                      // it, which may also carry what an attached set
 *                      // passive does in a fight: `foeDebuffs` (a stacking
 *                      // debuff an event applies), `eventProcs` (a cast a
 *                      // counter of status applications arms),
 *                      // `castEvents` (by cast id: `cc`, the statuses of the
 *                      // crowd controls it attempts, `knock`, how many
 *                      // knockbacks it lands, and `noForce`, how many of its
 *                      // knocks author no force and are only tallied) and
 *                      // `foeRefuses` (the statuses this target turns away).
 *                      // All four are optional and absent from a resolved
 *                      // rotation.
 *   cast(prof),        // -> { damage, heal, shield, singleTargetDamage }
 *   dotOutput(dot),    // -> { damage, heal } for ONE tick of a status
 *   cooldownMult,      // max(0, 1 - CooldownReduction/100) - the game's rule,
 *                      // off the sheet the fight starts from
 *   cooldownFactor,    // (state) => that same multiplier against what is up:
 *                      // asked when a cooldown STARTS and held for it
 *                      // (`cdScaleOf`). Optional; without it every cooldown
 *                      // of the fight runs at cooldownMult
 *   weaponSkillRefund, // event-earned cooldown per second, WeaponSkills only
 *   ccOnFoe,           // Map: entry id -> [{ status, types, duration, at,
 *                      // atInstant }], the crowd controls that entry LANDS
 *                      // on this target (`at`: seconds from the press, or
 *                      // null - at its hit; `types`: every type it counts
 *                      // as, the parents walked - a window answers for each).
 *                      // Given, the fight carries crowd control as state of
 *                      // the foe and every state it prices against says
 *                      // what stands at that hit (`state.cc`); absent, a
 *                      // state says nothing and the pricing keeps the share
 *                      // it was handed. See "CROWD CONTROL ON THE FOE".
 *   fight,             // seconds
 *   fights,            // how many to roll; 1 = deterministic, procs at their
 *                      // expected rate (but see giveBackFights)
 *   giveBackFights,    // with fights = 1, the timelines a cooldown handed
 *                      // back on a roll, a status applied on one and the
 *                      // crits a pool eats are rolled over, everything else
 *                      // at its rate (default
 *                      // 1: on a running credit; the engine passes
 *                      // GIVE_BACK_FIGHTS)
 *   seed,
 * }
 */
export function simulate(spec) {
  // An AUTHORED rotation is played as authored. `policy` is a function the
  // caller supplies that picks the cast, so the fight stops deriving an order
  // and executes one instead - which is the only way to ask "is THIS rotation
  // better than that one". Playing it against the derived orders as well would
  // answer a different question and quietly report the better of the three.
  // (Asked below, once the spend choice is defined: an order that is only a
  // SET of presses - `policy.pressSet`, verify's "what the window pressed,
  // whenever it is ready" - still makes the choice the order does not, when
  // to spend a pool inside a window.)
  // Judged on the caller's goal, not on everything at once - a dps query
  // must never keep the branch that healed more and damaged less.
  const [wd, wh, ws] = goalWeights(spec.goal);
  const total = (r) => r.dps * wd + r.hps * wh + r.sps * ws;
  // Play it both ways when a lookahead is asked for, and keep the better. See
  // the note above `rolls` for why: the rollout is myopic and can lose to plain
  // priority order, and a model that reports the worse of two rotations it can
  // both execute is reporting a number nobody would play.
  // WHEN TO SPEND A POOL INSIDE A WINDOW THAT ANSWERS ITS SPENDER'S COOLDOWN
  // (sim `cdWindows`). Urge to Kill makes the Finisher ready every second for
  // ten while a Combo Point arrives every second, and the Finisher is worth
  // its bare hit plus 30% of it for every point it finds. Pressed whenever it
  // is ready, each press finds a point or two and lands a bare hit more;
  // held for a number of points, it lands fewer and finds as many points in
  // all - and the time between is the chain's or another press's. How many
  // to hold for is not a rule of the game (the capture's hands pressed it
  // every 4.1 to 5.5 s on a fixed key cycle, which is none of them); each is
  // a rotation this fight can play, so EVERY ONE is counted - whenever ready,
  // and held for 1, 2 ... up to the full bar - and the best is kept, and the
  // spender's line says which and what the others came to. Every number, not
  // the two ends: the score is not monotone in it (the 2026-10-13 Rogue's
  // last step build against the named boss: whenever ready 544.4 a second,
  // held for three 553.6, for four 548.1, for five 553.5; with Combo Ruler's
  // bar of six, held for five 554.0 and for six 546.1), so neither end
  // stands in for the rest.
  // Played only where such a window and such a spender are both in the build.
  const holdTargets = new Set((spec.rotation.cooldownWindows ?? []).flatMap((w) => (w.overrides ?? []).map((o) => o.target))
    .filter((id) => (spec.rotation.active ?? []).some((a) => a.prof.id === id && a.prof.poolRider)));
  // The largest bar among them: the last number worth holding for.
  const holdCap = Math.max(0, ...(spec.rotation.active ?? []).filter((a) => holdTargets.has(a.prof.id))
    .map((a) => Math.floor(a.prof.poolRider.full ?? 0)));
  // A hold that never bites plays the same fight as the one before it: where
  // the play last played let a held spender through inside its window, the
  // pool held at least `least` points, and a larger hold that asks for no
  // more than that lets it through at every one of those moments too - each
  // later decision then follows from the same state, the fight is the same
  // fight, and its total is that one's to the last bit. (The play that holds
  // nothing also sleeps through a pause where any hold would wake: `woke`.
  // As far as is known that matters only where the pause misses a wake: the
  // spender stood ready in its window, something else kept it back, and what
  // lifts that is no moment the pause wakes for - an armed ultimate's window
  // running out is one - so a held play, waking on income, finds it lifted
  // first. The test 'a hold that never bites is played all the same where
  // the play that holds nothing slept through a pause a held play wakes in'
  // is such a fight, and stands on that gap.)
  // Such a play is not played again; it comes to the same total, and the
  // first of equal totals is the one kept.
  // The fight reads the hold in three places: where it lets a held spender
  // through inside its window, where it wakes for income to do so - the two
  // `least` and `woke` watch - and where it writes the spender's line ("held
  // there until the pool holds" so many). A play not played again carries the
  // line of the one it copies, which names that one's hold; it is right only
  // because such a play is never the one kept: it ties the play it copies,
  // and of equal totals the first is kept (`>` below, not `>=`).
  const holdsLike = (watch, n) => !!watch && !(watch.hold === 0 && watch.woke)
    && watch.caps.every((c) => !c.pool || !(watch.least.get(c.i) < Math.min(n, c.full, c.max) - 1e-9));
  const spendChoice = (s) => {
    if (!holdTargets.size || !(holdCap > 0)) return runFight(s);
    const plays = [];
    let watch = null;
    for (let n = 0; n <= holdCap; n++) {
      if (n > 0 && holdsLike(watch, n)) { plays.push({ hold: n, r: plays[plays.length - 1].r }); continue; }
      const r = runFight(n ? { ...s, holdSpender: n, holdWatch: true } : { ...s, holdWatch: true });
      watch = { ...r.holdWatch, hold: n };
      delete r.holdWatch;
      plays.push({ hold: n, r });
    }
    let kept = plays[0];
    for (const p of plays) if (total(p.r) > total(kept.r) + 1e-9) kept = p;
    const best = kept.r;
    best.spendSearched = {
      // `kept`: the points the spender was held for inside the window, 0 for
      // whenever it is ready; `holds[n]` what holding for n came to.
      kept: kept.hold, full: holdCap, ids: [...holdTargets],
      whenReady: total(plays[0].r), fullBar: total(plays[holdCap].r),
      holds: plays.map((p) => total(p.r)),
    };
    for (const l of best.lines ?? []) {
      if (!holdTargets.has(l.id) || !l.why) continue;
      l.why += ` (every hold was counted, a second: ${+total(plays[0].r).toFixed(1)} pressed whenever it is ready there, `
        + plays.slice(1).map((p) => `${+total(p.r).toFixed(1)} held for ${p.hold}`).join(', ') + ')';
    }
    return best;
  };
  if (spec.policy) return spec.policy.pressSet ? spendChoice({ ...spec, lookahead: 0 }) : runFight({ ...spec, lookahead: 0 });
  // WHICH WEAPON SKILL TO KEEP FOR CHAINCAST. Chaincast goes up on every
  // `armEveryActiveCasts` uses (4, its talent's var1) and the next weapon
  // skill spends it: that press pays no Spark, fires every conduit whatever
  // the gauge, gets its own cooldown straight back, and takes what rides
  // the chain (Kinetic Surge's bracket, High Voltage's status)
  // (Mage_SparkMaster.onPreSkillProc, Mage_Talent_Chaincast.onMageChainCast).
  // Pressed in the order's ranks, the chain falls on whatever weapon skill
  // is ready next; a player keeps one for it, and the skill pressed only on
  // the chain is ready for every chain. Which one is not a rule of the game:
  // it is what the skill hits for, the cooldown and the Spark the chain hands
  // it, and what the uses between two chains are - all of them in the fight.
  // So each weapon skill that can take the chain is PLAYED kept for it
  // (`keepForChain`, in the order's ranks, no lookahead) beside the order
  // that keeps none, and the best is kept and said on its line. A recast
  // is not a candidate: it rides its parent's press, and has no cooldown
  // of its own to hand back.
  const chainBuild = (spec.empowerments ?? []).some((e) => e.chainSpend && (e.armEveryActiveCasts ?? 0) > 0);
  const keepCandidates = chainBuild
    ? (spec.rotation.active ?? []).filter((e) => WEAPON_SKILL_TYPES.has(e.prof.type) && !e.recast && (e.prof.cooldown ?? 0) > 0)
    : [];
  const keepChoice = (s) => {
    const base = spendChoice(s);
    if (!keepCandidates.length) return base;
    const plays = [{ id: null, r: base }];
    for (const e of keepCandidates) plays.push({ id: e.prof.id, name: e.prof.name ?? e.prof.id, r: spendChoice({ ...s, keepForChain: e.prof.id }) });
    let kept = plays[0];
    for (const p of plays) if (total(p.r) > total(kept.r) + 1e-9) kept = p;
    const best = kept.r;
    best.chainKept = {
      kept: kept.id,
      plays: plays.map((p) => ({ id: p.id, name: p.name ?? null, total: total(p.r) })),
    };
    const line = kept.id ? (best.lines ?? []).find((l) => l.id === kept.id) : null;
    if (line) {
      const said = plays.filter((p) => p !== kept).map((p) => `${+total(p.r).toFixed(1)} ${p.id ? `with ${p.name} kept` : 'with none kept'}`);
      line.why = `${line.why ? `${line.why}; ` : ''}kept for Chaincast: pressed while Chaincast stands, which hands its cooldown back, `
        + `and otherwise only where it is back before the next one (each weapon skill that can take Chaincast was played kept for it: `
        + `${+total(kept.r).toFixed(1)} with this one, ${said.join(', ')})`;
    }
    return best;
  };
  const play = (placing) => {
    const s = placing ? { ...spec, placing } : spec;
    if (!(spec.lookahead > 0)) return keepChoice(s);
    const greedy = keepChoice({ ...s, lookahead: 0 });
    const ahead = spendChoice(s);
    const best = total(ahead) > total(greedy) + 1e-9 ? ahead : greedy;
    best.rotationSearched = {
      lookahead: spec.lookahead,
      greedy: total(greedy),
      sequenced: total(ahead),
      won: best === ahead ? 'sequenced' : 'greedy',
    };
    return best;
  };
  const base = play(null);

  // A PRESS THAT LANDS ON ITS OWN CASTER, WHERE A RIDER WAITS FOR A LANDING
  // (`landers`, from the fight: Faithful Winds under Sunlight is the row).
  // What such a press buys is the rider's window, and two things about it the
  // priority order cannot see, because it ranks a press by what the press
  // itself deals:
  //
  //   WHEN. A lane holds the window for as long as it keeps landing, and a
  //   window is not stacked - pressed while another landing already holds it
  //   open, the seconds the two share are bought twice. Ranked by its own
  //   damage, a lane that deals a little is pressed among the first things
  //   after the pull, on top of whatever opened the window there; the same
  //   lane dealing nothing sorts last and chains with it instead. So a rune
  //   that only ADDS a hit to Faithful Winds priced a build LOWER than the
  //   empty socket did.
  //   WHETHER. A press with nothing of its own is worth its time only if the
  //   window it opens is not open already. Where something else lands on the
  //   hero at least as often as the window lasts, the press buys no fire of
  //   the rider and costs the chain its clock - and a skill slotted for
  //   nothing priced the build LOWER than the empty slot did.
  //
  // (The numbers both were found on are in the audit: engine.mjs, the entry
  // on how the rotation is derived.)
  //
  // Neither is a rule of the game. Both are orders this simulator can play,
  // like the two above, so they are PLAYED and the best kept: each lander
  // where the order ranks it, last in the order (`tail` - for one whose
  // landing lasts), and left out (`out` - for one that is in the rotation
  // for its landing alone). A hold on "the window is open" was tried as the
  // rule instead and is not one: it lowers a build whose lane is worth
  // pressing a few seconds INTO a prayer's window (565.3 as ranked and
  // 561.7 held, on the Priest build the first of the two was found on).
  //
  // EVERY way of placing them is played while there are few (`LANDER_WAYS`:
  // two landers at three and two places are six); two placings that come to
  // the same order are one fight. Past that, one lander at a time against
  // the best so far, round again until a round changes nothing - an order
  // tried, not all of them.
  const landers = (base.landers ?? []).map((l) => ({
    ...l, places: ['rank', ...(l.lasts > 0 ? ['tail'] : []), ...(l.onlyLands ? ['out'] : [])],
  })).filter((l) => l.places.length > 1);
  if (!landers.length) return base;
  const orderOf = (placing) => runFight({ ...spec, placing, lookahead: 0, orderOnly: true }).order.join('>');
  const played = new Map([[orderOf({}), { placing: {}, result: base, total: total(base) }]]);
  const tryWay = (placing) => {
    const key = orderOf(placing);
    if (!played.has(key)) { const r = play(placing); played.set(key, { placing, result: r, total: total(r) }); }
    return played.get(key);
  };
  // (A releaser that may be left out - `releases` - is not counted against
  // the budget: there is one to a class, its two places double the fights at
  // most, and a build is not to lose the exhaustive search of its other
  // landers for holding it. Counted, it took a Priest build with two lanes
  // and a heal as the only prayer past the budget, and the search missed the
  // order that leaves the releaser out AND moves a lane.)
  const ways = landers.filter((l) => !l.releases).reduce((n, l) => n * l.places.length, 1);
  if (ways <= LANDER_WAYS) {
    let all = [{}];
    for (const l of landers) all = all.flatMap((p) => l.places.map((at) => (at === 'rank' ? p : { ...p, [l.id]: at })));
    for (const p of all) tryWay(p);
  } else {
    let cur = {}, curTotal = total(base);
    for (let round = 0, moved = true; moved && round <= landers.length; round++) {
      moved = false;
      for (const l of landers) {
        for (const at of l.places) {
          if ((cur[l.id] ?? 'rank') === at) continue;
          const { [l.id]: was, ...rest } = cur;
          const p = at === 'rank' ? rest : { ...rest, [l.id]: at };
          const w = tryWay(p);
          if (w.total > curTotal + 1e-9) { cur = p; curTotal = w.total; moved = true; }
        }
      }
    }
  }
  // The first played wins a tie, and the order as ranked was played first.
  let kept = null;
  for (const w of played.values()) if (!kept || w.total > kept.total + 1e-9) kept = w;
  const best = kept.result;
  best.rotationSearched = {
    ...(best.rotationSearched ?? { lookahead: 0, greedy: kept.total, sequenced: null, won: 'greedy' }),
    // Every order played for the landers, with what it came to on the goal,
    // and the one kept: `placing` names each lander that was moved (`tail`)
    // or left out (`out`); one it does not name stood where the order ranks
    // it.
    landers: {
      of: landers.map((l) => ({ id: l.id, name: l.name, places: l.places, placed: kept.placing[l.id] ?? 'rank' })),
      played: [...played.values()].map((w) => ({ placing: w.placing, total: w.total, kept: w === kept })),
      exhaustive: ways <= LANDER_WAYS,
    },
  };
  // A press left out is a slotted skill that deals nothing and is never
  // pressed: said on the build, with the numbers it was left out on, or it
  // is a silent zero.
  const sat = landers.filter((l) => kept.placing[l.id] === 'out');
  if (sat.length) {
    const secs = (x) => `${+x.toFixed(1)}s`;
    best.unmodelled = [...(best.unmodelled ?? []), ...sat.map((l) => {
      // The best fight that PRESSED it, to hold the kept one against.
      let pressed = null;
      for (const w of played.values()) if (w.placing[l.id] !== 'out' && (!pressed || w.total > pressed.total + 1e-9)) pressed = w;
      const without = best.landings ?? [], withIt = pressed?.result.landings ?? [];
      const opens = [...new Set([...withIt, ...without].map((w) => w.name))];
      const fires = (r, w) => +r.lines.filter((x) => w.riders.includes(x.id)).reduce((sum, x) => sum + (x.hits ?? 0), 0).toFixed(1);
      // (a mean when the fight was played more than once, to the tenth)
      const landingsOf = (x) => `${+x.opens.toFixed(1)} landing${x.opens === 1 ? '' : 's'}`;
      return {
        id: l.id, name: l.name, source: l.source, kind: 'not pressed',
        why: `${l.name} is slotted and not pressed. All its press does ${l.releases ? 'toward this goal is release what lands' : 'in this build is land'} on you, which opens `
          + `${opens.join(', ') || 'a window something else already holds'}; the fight was played with the press and without it, and reads `
          + `${+pressed.total.toFixed(1)} a second with it and ${+kept.total.toFixed(1)} without. `
          + (without.length
            ? without.map((w) => {
              const was = withIt.find((x) => x.status === w.status);
              const struck = `Without it ${w.name} still plays ${fires(best, w)} times in the ${best.fight}s fight`
                + (was ? ` (${fires(pressed.result, was)} with it)` : '');
              // A window a swing spends is re-armed by each landing: who
              // lands, and how often, is all there is to say of it.
              if (w.counted) {
                return `${struck}: a swing spends it, and what else lands on you arms it again - `
                  + [...w.by].sort((x, y) => y.opens - x.opens).map((x) => `${x.name} (${landingsOf(x)})`).join(', ');
              }
              return `${struck}: its window is held open ${secs(w.seconds)}` + (was ? ` (${secs(was.seconds)} with it)` : '')
                + ' by what else lands on you - '
                + w.by.filter((x) => x.seconds > 0).sort((x, y) => y.seconds - x.seconds)
                  .map((x) => `${x.name} (${landingsOf(x)}, ${secs(x.seconds)} of it)`).join(', ');
            }).join('. ')
            : 'Nothing else opens it, and what the press would add is worth less than the time it takes'),
      };
    })];
  }
  return best;
}

// How many ways of placing a build's landers `simulate` plays in full before
// it falls back to one lander at a time. A budget of fights, not a number of
// the game's.
export const LANDER_WAYS = 8;

// How many timelines the engine's fight plays a build in when it holds a
// cooldown the game hands back on a roll, a status it applies on one, or a
// pool a crit feeds (`giveBackFights`, --give-back-fights, and "THE COOLDOWNS
// HANDED BACK ON A ROLL", "THE APPLICATIONS LANDED ON A ROLL" and "THE POOLS
// A CRIT FEEDS" in `runFight`). A budget of
// fights, not a number of the game's: what it buys is the error of their
// mean, which the fight reports beside it (`giveBack.se`), and what it costs
// is a play of the fight each - the audit's entry on it has both, measured.
// CHOSEN BY THE ERROR, NOT THE COST: the smallest power of two at which every
// build measured reads within 0.5% of 20,000 rolled fights on every one of
// eight seeds with the spread to spare. The Warrior's timelines scatter most:
// from seed to seed it spreads 0.36% at 64 (one seed of eight past 0.5%),
// 0.23% at 256 (none of the eight, but about one seed in thirty would be) and 0.13%
// at 512 (0.25% at worst); every other build is within 0.15% at 512 (build
// 26954612; the audit's entry on the give-backs has the figures).
export const GIVE_BACK_FIGHTS = 512;

// The die those timelines roll the give-backs, the applications and the crits
// a pool eats on, and nothing else. Each
// timeline alone is a run of independent uniform rolls, as the game's are; the
// K of them are stratified roll by roll (Latin hypercube): the i-th roll of a
// give-back (`key`: what it is - a group of mutations that one roll serves is
// one key; an application is keyed by its status) is read in timeline k as (pi_i(k) + w) / K, where pi_i is a
// permutation of 0..K-1 the K timelines share and w a uniform of timeline k's
// own - so the K timelines hold one roll in each K-th of the unit at every
// roll, and their mean is not also at the mercy of how many fired. Both
// streams are seeded by the key and the fight's seed (scrambled, so seeds
// that sit next to each other start streams that do not), so the i-th roll of
// a give-back is the same number in every build the bench compares at one K
// (common random numbers: two builds are dealt the same luck). Rotating one
// stream by k/K instead, as this die first did, shares the count out as
// evenly, but two timelines then fire on the same rolls and their mean keeps
// one stream's luck however many read it: on the default Warrior of build
// 26790459 (60 frames a second, 20 seeds) its spread from seed to seed stood
// near 0.9% at 8, 16 and 64 timelines alike, where this one's is 1.2%, 0.9%
// and 0.4%.
const keyHash = (key) => {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
  return h;
};
const scrambled = (x) => {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
};
const warmRng = (seed) => {
  const s = rng(seed || 1);
  for (let j = 0; j < 8; j++) s();
  return s;
};
// `shared` holds, per key, the stream the permutations are drawn from and the
// ones drawn so far; one map serves the K timelines of one fight. (Exported
// for the suite, which holds the die to the two properties above.)
export function giveBackDie(seed, k, K, shared) {
  const own = new Map();
  return (key) => {
    let o = own.get(key);
    if (!o) {
      o = { s: warmRng(scrambled(((keyHash(key) ^ seed) + Math.imul(k + 1, 0x9e3779b9)) >>> 0)), i: 0, sh: null };
      own.set(key, o);
    }
    // (The key's shared stream is found once a timeline, at its first roll.)
    let sh = o.sh;
    if (!sh) {
      sh = shared.get(key);
      if (!sh) shared.set(key, (sh = { s: warmRng(scrambled((keyHash(key) ^ seed) >>> 0)), perms: [] }));
      o.sh = sh;
    }
    while (sh.perms.length <= o.i) {
      // (Filled by a plain loop: Array.from with a callback took 14 us a
      // permutation of 512 where this takes half of one, and a fight over
      // 512 timelines draws one per roll.)
      const a = new Array(K);
      for (let j = 0; j < K; j++) a[j] = j;
      for (let j = K - 1; j > 0; j--) { const r = Math.floor(sh.s() * (j + 1)); const t = a[j]; a[j] = a[r]; a[r] = t; }
      sh.perms.push(a);
    }
    return (sh.perms[o.i++][k] + o.s()) / K;
  };
}
// HOW MANY OF `n` INSTANCES AT `p` SUCCEED, read off one draw `u` of the die:
// the largest k whose upper tail P(X >= k) of the binomial still lies above
// u. One instance succeeds where u < p, as a lone roll does, and the n of an
// event cost the die one draw, not n; `max` stops the count where more would
// change nothing (a status's stack cap). (Exported for the suite.)
export function binomialTail(u, n, p, max = n) {
  let k = 0, pk = Math.pow(1 - p, n), tail = 1;
  while (k < n && k < max) {
    tail -= pk;
    if (!(tail > u)) break;
    pk *= ((n - k) / (k + 1)) * (p / (1 - p));
    k++;
  }
  return k;
}

// WHOSE EACH STORE OF A FIGHT IS, when the fight's foe changes. A window of
// many instances is played as one fight (bench verify, verify.mjs
// windowFight): the hero walks from one instance to the next, and the fight
// has one foe, so it is told when its foe changes and to which (`foeSwaps`:
// { at, key, ready }), and every store `runOne` keeps answers to one of:
//
//   hero     the hero's, kept by a swap: resources, the chain's place, the
//            Combo Points, the hero's own statuses and counters, and the
//            cooldowns - save where a swap says `ready`, which hands every
//            skill's charges back (verify.mjs windowFight says why);
//   foe      the foe's, started over by a swap to a foe the fight has not
//            fought and handed back when it returns to one it has
//            (statuses, marks, doses, counters on the target);
//   split    both: the named `foe` fields are the foe's (a status in `live`
//            is the foe's when it is worn by the foe, `wornByFoe`);
//   line     a line's own count (its damage, hits, casts, ticks): the
//            window is every instance, so a swap keeps it;
//   report   counted over the whole fight (what a reader is told: windows
//            opened, events, uses);
//   fixed    built from the plan before the fight, the same all through it;
//   scratch  rebuilt each time it is read.
//
// A store given as `{ side, foe, line }` names the fields of its entries that
// are the foe's or a line's, the rest being `side`'s. `FIGHT_FIELDS` does the
// same for the fields the fight starts over on the plan's own entries. The
// suite reads every declaration at the top of `runOne` and every field its
// first lines start over, and fails on one that is not here, so a store
// cannot be added without saying whose it is; and on a store of the foe's
// that `foeBag` does not take or `foeLoad` does not hand back.
export const FIGHT_STORES = {
  priced: 'fixed', recastChild: 'fixed', recastParent: 'fixed', chainRoot: 'fixed', chainLinks: 'fixed', rollChainLinks: 'fixed',
  state: 'hero', handCount: 'hero',
  live: { side: 'split', foe: 'wornByFoe' },
  upSelf: 'hero', upFoe: 'foe',
  ccWins: 'foe', ccLog: 'report', ccEdge: 'foe', ccStale: 'foe', ccHits: 'report', ccIfTally: 'report',
  chargeExtends: 'report', stateResets: 'report', stateExtends: 'report', pressGiven: 'report',
  readyGifts: 'fixed', releaseGifts: 'fixed', ultIdx: 'fixed', ultSt: 'hero',
  t: 'hero', chainIndex: 'hero', swRepl: 'hero', comboLink: 'fixed', useRegs: 'hero', incomeMemory: 'hero', incomeTally: 'report',
  lastSwingEnd: 'hero', voidedTime: 'report',
  gates: { side: 'split', foe: ['held'] },
  comboBank: 'hero', stackOn: 'foe', NO_LIVE: 'fixed', foeIds: 'scratch', ccMiss: 'scratch',
  selfProcState: 'hero', emp: 'hero', comboRegs: 'hero', activeCasts: 'hero', chainFeedAt: 'hero', useFeedAt: 'hero',
  summonState: { side: 'hero', line: ['hits', 'damage', 'fires'] },
  chargeBank: 'hero', shotOf: 'hero', sphereSt: 'hero', stackMult: 'hero',
  tBank: { side: 'split', foe: ['value', 'pending'] },
  wsRegs: { side: 'hero', line: ['volleys', 'thrown', 'damage', 'hits', 'fires'] },
  comboMark: { side: 'split', foe: ['until'] },
  detoState: { side: 'split', foe: ['value', 'stacks', 'last'], line: ['fires', 'damage'] },
  burnSt: { side: 'split', foe: ['lives'], line: ['laid', 'hits', 'damage'] },
  castShareBy: 'fixed', shareOut: 'report',
  blkSt: { side: 'hero', line: ['fires', 'damage', 'heal', 'shield', 'hits', 'split'] },
  mkSt: { side: 'split', foe: ['until'], line: ['fires', 'laid', 'byCombo', 'damage', 'heal', 'shield', 'hits', 'split'] },
  mcState: { side: 'split', foe: ['count'], line: ['fed', 'fires', 'damage', 'hits'] },
  cvState: { side: 'hero', line: ['throws', 'caught', 'uses', 'volleys', 'thrown', 'damage', 'hits', 'split', 'held'] }, cvMovers: 'fixed',
  statusMarks: 'fixed', statusHitCredit: 'hero',
  wsResetReadyAt: 'hero', wsResetShield: 'report', wsResetFires: 'report', summonCursor: 'hero',
  golSt: { side: 'split', foe: ['markUntil'], line: ['lines', 'heal'] },
  golemPause: 'fixed',
  swings: 'report', combos: 'report', busy: 'report', fillerTime: 'report', physicalHits: 'report',
  damageEvents: 'hero', now: 'scratch', stateDirty: 'scratch',
  selfStacks: 'hero', capFor: 'scratch', capOf: 'scratch', selfSpans: 'hero', stRoutes: 'hero', fedEntries: 'hero', ENTRY_SLACK: 'fixed', stAuras: 'fixed',
  sw: 'hero', critGains: 'hero', critResets: 'fixed', fbState: 'hero', sbState: 'hero', pbState: 'hero', lifeSelf: 'hero',
  foeRolls: 'foe', foeRefuses: 'fixed', eventCount: 'report',
  foeStacks: { side: 'split', foe: ['stacks', 'obj', 'expires'] },
  applyDepth: 'scratch', applyCounters: 'hero', castEvents: 'fixed', timeIncome: 'hero',
  foeAt: 'scratch', selfAt: 'scratch', lastSelfAt: 'scratch', lastSelfState: 'scratch',
  gauge: 'fixed', gaugePool: 'fixed', conduitTriggers: 'fixed', conduitEvents: 'report', groupFire: 'hero',
  pendingInstances: 'hero', ob: 'fixed', bk: 'hero', bkObjs: 'hero', useLog: 'hero', shieldCredit: 'hero',
  subUses: 'hero', subSkillUses: 'report', recastUseOf: 'hero',
  surge: 'fixed', surgeGauge: 'hero', surgeUntil: 'hero', surgeFrom: 'hero', surgeBank0: 'hero', surgeOut: 'report',
  groundHosts: 'fixed', groundsUp: 'foe', throwsOut: 'foe', FIRST_TICK: 'fixed', boltSt: 'hero',
  landingTally: 'report', swapNext: 'hero', lastReadyAt: 'hero', rowStepAt: 'hero', foeNow: 'hero', foeBags: 'hero', awayBags: 'hero', FRESH_MARK: 'fixed', FRESH_RIDER_MARK: 'fixed', FRESH_POOL: 'fixed',
  fedStatuses: 'fixed', fedMu: 'fixed', scheduled: 'fixed', pressReads: 'fixed', pendingReset: 'hero', resetsRead: 'report', fedUlts: 'fixed', slackOn: 'fixed', rollsRead: 'report', fedRegs: 'fixed', fedRecasts: 'fixed', heldRecasts: 'fixed', statusFeedAt: 'hero', feedOffs: 'hero', fedShards: 'fixed', chargeExt: 'hero', feedLastUp: 'hero', FEED_LEAD: 'fixed', rowSpans: 'fixed', spanAt: 'hero',
  foeWearAt: 'hero', rowsAnswer: 'fixed', golemRec: 'fixed',
  dotTicks: 'scratch', meanState: 'scratch',
  shardSt: { side: 'hero', line: ['fires', 'shards', 'damage', 'pillars', 'pillarDamage', 'capped', 'ss', 'ps'] },
  acSt: { side: 'hero', line: ['fires', 'laid', 'lost', 'crits', 'damage', 'ss'] },
};
export const FIGHT_FIELDS = {
  actives: {
    casts: 'line', hits: 'line', damage: 'line', heal: 'line', shield: 'line', instantCasts: 'line', instantSaved: 'line',
    poolPresses: 'line', poolHeld: 'line', split: 'line', heldPast: 'line', reHits: 'line', latched: 'line',
  },
  chain: { damage: 'line', heal: 'line', shield: 'line', hits: 'line', fires: 'line', split: 'line' },
  boltLines: { damage: 'line', hits: 'line', fires: 'line', split: 'line', stats: 'line' },
  // (`lives`: the lives the line's spawn hits are paid on, ONCE A LIFE - a line's
  // count like its ticks, so a life a press made at another unit began is
  // handed back with them: its spawn hit landed there.)
  dots: { damage: 'line', heal: 'line', ticks: 'line', lives: 'line', unreached: 'line', credit: 'hero', split: 'line', splitUnknown: 'line' },
  dotChannels: { credit: 'hero' },
  triggers: {
    fires: 'line', damage: 'line', heal: 'line', shield: 'line', hits: 'line', split: 'line',
    nextReady: 'hero', spentAt: 'hero', openUntil: 'hero', openSeconds: 'hero', refreshCredit: 'hero', reappliedAt: 'hero', lastKind: 'hero',
    markKind: 'foe', markAt: 'foe', linkUntil: 'foe',
  },
  // (`bank` and `markUntil` are a mark's on the target, `mu.mark`.)
  cdMutations: { credit: 'hero', bank: 'foe', markUntil: 'foe', instantUntil: 'hero' },
  cdWindows: { openAt: 'hero', closeAt: 'hero', stacks: 'hero', opens: 'report', seconds: 'report', paid: 'report', presses: 'report' },
  // (The foe's fields of a pool worn by the foe: one on the hero is the hero's.)
  poolDots: {
    fed: 'line', damage: 'line', heal: 'line', ticks: 'line', paid: 'line', paidHit: 'line', paidB: 'line', paidLive: 'line',
    fedHit: 'line', fedB: 'line', fedLive: 'line',
    expires: 'foe', nextTick: 'foe', owed: 'foe', perTick: 'foe', ctx: 'foe', ctxB: 'foe',
  },
  gatedDots: { applications: 'report', reapplications: 'report' },
  swLines: { fires: 'line', damage: 'line', heal: 'line', shield: 'line', hits: 'line', split: 'line' },
  wsRegs: { stacks: 'hero', until: 'hero', volleys: 'line', thrown: 'line', damage: 'line', hits: 'line' },
  pools: { value: 'hero' },
  // (What a summon fired, set on its own entry once the fight is over.)
  summonState: { fires: 'line' },
};
const lineFields = (name) => Object.keys(FIGHT_FIELDS[name] ?? {}).filter((f) => FIGHT_FIELDS[name][f] === 'line');
// ...and every field a line keeps of one store, whichever table says it.
const lineKept = (name) => [...new Set([...lineFields(name), ...(FIGHT_STORES[name]?.line ?? [])])];
// (A line's tallies, copied: plain objects and arrays all the way down, a
// Map's entries each.)
const tallyCopy = (v) => (v instanceof Map ? [...v].map(([k, x]) => [k, tallyCopy(x)])
  : Array.isArray(v) ? v.map(tallyCopy)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tallyCopy(x)])) : v);
const foeFields = (name) => Object.keys(FIGHT_FIELDS[name] ?? {}).filter((f) => FIGHT_FIELDS[name][f] === 'foe');

function runFight(spec) {
  const {
    rotation, cast, dotOutput, rollCrit = null, cooldownMult = 1, weaponSkillRefund = 0, fight = 200, fights = 1,
    timedBuffs = [], lookahead = 0, seed = 0x9e3779b9, resources = null,
    poolMultiplier = 1, poolHealShare = 0, critChance = 0, policy = null,
    poolScale = null, poolFactor = null, poolContext = null, statusContext = null, sheetOf = null, goal = null, chainResets = true, wsReset = null,
    swingVariance = 0, comboWindow = 0.6, empowerments = [], stackProcs = [], markProcs = [], chainFeeds = [], useFeeds = [],
    // When the fight's foe changes, and to which ({ at, key, ready }, in order): FIGHT_STORES.
    foeSwaps = [],
    // The hero's own status rows a replay read ({ t, status, ev: 'on' | 'refresh' | 'off' }, in order):
    // `statusFeeds` in runOne.
    statusFeeds = [],
    // The statuses the foe laid on itself that change what it takes, where a
    // replay's rows stand them ({ from, to, d }, in order of `from`):
    // `foeWears` in runOne.
    foeWears = [],
    // The steps a replay's rows show played from a hook the fight never
    // raises, where they struck its foe ({ t, statuses, strikes? }, in order):
    // `rowSteps` in runOne. `statuses` is what the step lays, `strikes` the
    // status a block played it off, whose own hit the fight then deals.
    rowSteps = [],
    // When the foe stood within reach of each area that follows the hero, as
    // a replay's rows read it ({ <status>: [[from, to], ...] }, sorted and
    // merged: verify.mjs `readReach`): `reach` on the dots. Absent, in reach
    // throughout.
    reach = null,
    holdChain = false,
    statusHitScale = null, whileTyped = [],
    detonations = [],
    shardBanks = [],
    attackCharges = [],
    magicCounters = [],
    objectBank = null,
    placing = null, orderOnly = false,
    pickupShare = 1, cooldownFactor = null, sparkSurge = null,
    // The share of a throw's catches the hero makes and of a volley that
    // lands, for a status laid on the catch (`cvState`).
    catchShare = 1, volleyLands = 1,
    ccOnFoe = null,
    ccIfOnFoe = null,
    holdSpender = 0,
    // The weapon skill kept for Chaincast, by id, or null (`keepIdx`).
    keepForChain = null,
    stackBuffs = [],
    // A state the hero enters and what rides it (engine.mjs, "A STATE THE
    // HERO ENTERS"): { routes, gains, resets, extends, auras }, or null.
    stateBuffs = null,
    // The least a press or a link holds the hero. The engine passes the
    // profile's own (two frames at --fps, 0.1s on the authored clock - see
    // HOLD_FLOOR in damage.mjs); 0.05s is only for a caller with no clock.
    holdFloor = 0.05,
    // Whether a cooldown reset leaves a skill that still lacks a charge what
    // had recharged of it (build 27478629), or drops it (the builds before:
    // codefacts.mjs `readResetFloor`).
    resetKeepsPartial = false,
    // With fights = 1, how many timelines a build that holds a cooldown the
    // game hands back on a roll is played in, those rolls rolled and every
    // other chance at its expected rate (see "THE COOLDOWNS HANDED BACK ON A
    // ROLL" below). 1 hands them out whole on a running credit, which reads
    // high; the engine passes GIVE_BACK_FIGHTS.
    giveBackFights = 1,
    // Write down the first timeline press by press (`trace` in the result).
    // Off unless asked: a search never asks.
    trace = false,
  } = spec;
  // THE FIGHT AS IT WAS PLAYED: every press and every swing of the first
  // timeline, while it is played (`trace` above, and in the result).
  let traceLog = null;
  // A COOLDOWN RESET, on a skill's clock: the next charge is due now, and -
  // where a reset keeps the partial recharge and the skill is still short of
  // its bank after it - the one after comes when the one now handed over
  // would have (`owed`, taken by the recharge loops at the hand-over).
  const resetClock = (st, max, at) => {
    if (!(st.nextCharge > at)) return false;
    st.owed = resetKeepsPartial && st.charges + 1 < max ? st.nextCharge - at : 0;
    st.nextCharge = at;
    return true;
  };
  const rechargeStep = (st, full) => {
    const step = st.owed > 0 ? st.owed : full;
    st.owed = 0;
    return step;
  };
  // The objective the derived player maximises - see `goalWeights`.
  const [wDmg, wHeal, wShield] = goalWeights(goal);
  const worth = (dmg, heal, shield) => dmg * wDmg + heal * wHeal + shield * wShield;
  // Every metric here is a total over the fight length, so a non-positive one
  // is a division by zero and a sheet full of NaN. The CLI guards it; the
  // library entry point has to guard it too.
  if (!(fight > 0)) throw new Error(`simulate: fight length must be positive, got ${fight}`);

  // --- live state -----------------------------------------------------------
  // What is up right now, on you and on the target. Everything the fight prices
  // is priced against this, and its `key` is what the pricing cache is keyed on:
  // a fight cycles through a handful of distinct combinations, not hundreds.
  function makeState() {
    return { self: [], target: [], key: '' };
  }
  // A state of the fight also says what crowd control stands on the target
  // (`cc`, see "CROWD CONTROL ON THE FOE" in the run) - when the fight carries
  // it. `bare` never does: a price asked of it is the closed-form one, at the
  // share the pricing was handed, and the cache keeps the two apart.
  // (`baseKey` is the key without it, for a cast no rider of which asks.)
  // A debuff the deterministic fight carries at a share (`rolledShare`, see
  // "A DEBUFF A CAST LANDS AT A CHANCE") is keyed by that share too: it keeps
  // its own status id, which Gash's count and the hooks' status gates look
  // up, and a key by id alone priced every share at the one that stood when
  // the cache first met it (Sinister Fracture at 77% of its rolled worth).
  const foeKey = (d) => (d.rolledShare != null ? d.status + '~' + d.rolledShare : d.status);
  // A KEY IS WRITTEN ONCE FOR THE STATUSES IT NAMES. A fight meets a few
  // thousand sets of statuses and each in a great many orders (a status that
  // ends and is laid again goes to the back), and the key is the same for
  // every order: its names, sorted. So each name is given a number the first
  // time a status carrying it is met (`keyPartOf`), a set is looked up by
  // its numbers in order (`keyTrie`), and the string is sorted and joined
  // only the first time the set is seen - every state of the set then holds
  // the same string, which the pricing caches keyed on it find by identity.
  // (A status's name and the share it is carried at are what it is keyed by
  // and are not written again once it has stood in a state, which the tree of
  // states below already rests on.)
  const keyParts = new Map();
  const keyPartOf = (byStatus, x, name) => {
    let id = byStatus.get(x);
    if (id === undefined) {
      const part = name(x);
      id = keyParts.get(part);
      if (id === undefined) keyParts.set(part, (id = keyParts.size));
      byStatus.set(x, id);
    }
    return id;
  };
  const selfParts = new Map(), foeParts = new Map(), foeOnlyParts = new Map();
  const selfPartName = (b) => b.status, foePartName = (d) => '!' + foeKey(d);
  const keyTrie = { next: new Map(), base: null, withCc: null };
  const keySorted = [];
  const keyNodeOf = (trie, k) => {
    let node = trie;
    for (let i = 0; i < k; i++) {
      const id = keySorted[i];
      let n = node.next.get(id);
      if (!n) node.next.set(id, (n = { next: new Map(), base: null, withCc: null }));
      node = n;
    }
    return node;
  };
  const keySort = (k, id) => {
    let j = k;
    while (j > 0 && keySorted[j - 1] > id) { keySorted[j] = keySorted[j - 1]; j--; }
    keySorted[j] = id;
  };
  const keyWithCc = (node, cc) => {
    let key = (node.withCc ??= new Map()).get(cc.key);
    if (key === undefined) node.withCc.set(cc.key, (key = node.base + '|cc' + cc.key));
    return key;
  };
  const rekey = (st) => {
    let k = 0;
    for (let i = 0; i < st.self.length; i++) keySort(k++, keyPartOf(selfParts, st.self[i], selfPartName));
    for (let i = 0; i < st.target.length; i++) keySort(k++, keyPartOf(foeParts, st.target[i], foePartName));
    const node = keyNodeOf(keyTrie, k);
    if (node.base === null) node.base = st.self.map((b) => b.status).concat(st.target.map((d) => '!' + foeKey(d))).sort().join(',');
    st.baseKey = node.base;
    st.key = st.cc ? keyWithCc(node, st.cc) : node.base;
    return st;
  };
  // ...and the key of what stands on the target alone, with the control on
  // it (a tick's: `tickOutput`), kept the same way.
  const foeTrie = { next: new Map(), base: null, withCc: null };
  const foeKeyOf = (list, cc) => {
    let k = 0;
    for (let i = 0; i < list.length; i++) keySort(k++, keyPartOf(foeOnlyParts, list[i], foeKey));
    const node = keyNodeOf(foeTrie, k);
    if (node.base === null) node.base = list.map(foeKey).sort().join(',');
    return cc ? keyWithCc(node, cc) : node.base;
  };
  // One state per run of the same statuses, in the same order, under the
  // same control: a fight comes back to a handful of them thousands of times,
  // and a state is its statuses (none of the fields that make its key is ever
  // written again), so the one built the first time is handed back rather
  // than keyed again. The order is part of what is remembered, because a
  // sheet built for a state reads its statuses in order.
  const stateTrie = { next: new Map(), leaf: new Map() };
  const STATE_SEP = {}, STATE_NO_CC = {};
  const stateNode = (node, x) => {
    let n = node.next.get(x);
    if (!n) node.next.set(x, (n = { next: new Map(), leaf: new Map() }));
    return n;
  };
  const stateOf = (selfUp, targetUp, cc = null) => {
    let node = stateTrie;
    for (const b of selfUp) node = stateNode(node, b);
    node = stateNode(node, STATE_SEP);
    for (const d of targetUp) node = stateNode(node, d);
    const ccLeaf = cc || STATE_NO_CC;
    let st = node.leaf.get(ccLeaf);
    if (!st) node.leaf.set(ccLeaf, (st = rekey({ self: selfUp, target: targetUp, ...(cc ? { cc } : {}), key: '' })));
    return st;
  };
  // The same, of what two maps hold (status -> its end) in the order they
  // hold it: the lists are made only for a state not met before.
  const stateOfUp = (selfMap, foeMap, cc = null) => {
    let node = stateTrie;
    for (const b of selfMap.keys()) node = stateNode(node, b);
    node = stateNode(node, STATE_SEP);
    for (const d of foeMap.keys()) node = stateNode(node, d);
    const ccLeaf = cc || STATE_NO_CC;
    let st = node.leaf.get(ccLeaf);
    if (!st) node.leaf.set(ccLeaf, (st = rekey({ self: [...selfMap.keys()], target: [...foeMap.keys()], ...(cc ? { cc } : {}), key: '' })));
    return st;
  };
  // CROWD CONTROL ON THE FOE. A rider behind `isCrowdControlled(hit.target)`
  // (Domination's rank-3 +25%, GA_Craft_Passive.onInflictDamageEval@44728
  // ops 7-19) or `hit.target.isUnderAnyCC()` (Chaotic Distorsion's +40%,
  // Halos_Demon_Skill1.onDamageEval@44841 ops 2-20) asks GameObject
  // .isUnderAnyCC@4635 -> hasStatusFlag@21820(inf, 1) of the target AS THAT
  // HIT IS EVALUATED; one behind `hasStatusType(StatusType.Slow)` asks the
  // same of one type. So it is a fact of the hit, not of the fight: the fight
  // holds each control a cast lands as a window on the foe and every hit it
  // prices reads the windows standing at that hit.
  // MEASURED 2026-10-13 (Emsai, rank-3 Judgement, on a dummy; "inside" is
  // read off the probe's own Stun rows on the target). Outside any stun
  // (P1d-what-arms, Dummy#10109): Raging Smash logs a bare 248 on 3 of 3
  // (ceil(1.6 x 155 x 0.9453 x 1.0553)) and Tear Reality 324 on 3 of 3, where
  // a fight that paid every hit 0.25 x the share of the fight a stun stood
  // priced them 261.1 and 339.3 in its own schedule (+5.5%, +4.9%) and 253.8
  // and 331.4 replayed on the recorded presses; an armed Rampage pressed 0.5 s
  // after a Charge logs 1507 on 10 of 10 (P1b) - the register's +0.15 and
  // nothing else in the bracket, Charge's one-second stun having ended 2.6 s
  // before the hit - where the share priced 1525.5 replayed. Inside one
  // (E-rotation, Dummy#12242): Raging Smash 310 = ceil(247.4 x 1.25) under
  // Surging Force's stun, and its two critical hits inside a stun 537 and 537
  // against 428 and 430 outside, x1.2517; the three base attacks 138.9,
  // 138.9 and 147.5 inside on 25 ordinary hits against 114.9, 113.2 and 111.0
  // outside on 78 (buffs differing between hits). Rampage at full charge
  // never landed inside one (0 of 11).
  //
  // WHEN. A window opens where the step that lands it plays, when the row
  // says (`at` from the press, `crowdControlOf`), else at the hit of the cast
  // that lands it; and a hit reads the windows standing at its own instant: a
  // press's each at the press plus its own time (`ccOverHits`, off the
  // profile's `hitTimes`; one an event plays at the exec offset), a swing's at
  // its link's, a tick at its tick, a proc where it fires. Everything else the
  // fight books at the press. A stun of a Charge
  // pressed just before a three-second Rampage is over by the time the
  // Rampage lands; read at the press it was not. Blazing Beam's slow rides
  // the Blast at the END of its three-second channel (3.25 s, measured
  // 3.27), not its first tick: opened at the tick, it stood on the foe for
  // three seconds before it was there and was gone three seconds early. A
  // window ends at its duration's end, and a hit AT that instant finds it
  // gone - as `refresh` lets a debuff go.
  // A cast's OWN control is not read from these windows for its own hits: the
  // window it opens is opened after it is priced, and which of its own hits
  // land inside it is the one reader's answer (`ccOwn`, damage.mjs). One it
  // opened on an earlier press is read like anyone's.
  // HOW MUCH. A window is an application and carries the chance it happened:
  // 1 for a press or a swing, a proc's expected share for a proc (the fight's
  // convention for every rolled event). At a hit the target is under control
  // with probability 1 - PROD(1 - p) over the windows standing, overall and
  // per type - so two stuns that overlap are one controlled stretch, ending
  // at the later of their two ends. Status.refresh@15820 is a server-only stub
  // on this client; the capture's status rows on the target say it: on 10
  // re-applications of Stun to a dummy (2026-10-13, both sessions) the stun
  // ended at the later end every time - a one-second Charge 0.50 s into
  // Shockwave's four seconds left it at 3.47 s to run (`status_refresh
  // ... refresh_dur=3.47`, off 4.70 s later only because Surging Force's two
  // seconds came 3.20 s in and outlasted it: off 2.00 s after that).
  // Only what the caller hands in (`ccOnFoe`) lands: what this target turns
  // away (a stun on a NoStun unit, anything on one immune to crowd control)
  // and what has no seconds of its own never reaches the fight.
  const ccOf = ccOnFoe instanceof Map ? ccOnFoe : null;
  const CC_NONE = ccOf ? Object.freeze({ any: 0, types: Object.freeze({}), key: '' }) : null;
  // What stands at `h` of a list of windows - `CC_NONE` when nothing does, so
  // a state that holds no control shares one key. One object per combination
  // of the windows standing (`ccMemo`, by their signatures): asked at every
  // refresh and every hit, it neither allocates nor hands two equal answers
  // that are different objects.
  // (The signatures are kept as numbers - `ccSigId`, one to a distinct
  // signature, which a window carries as `sid` - and the combinations as a
  // tree of them, so asking builds no string: a signature ends on its own
  // bar, so a run of them and their string are one and the same key.)
  const ccMemo = { next: new Map(), hit: null };
  const ccSigIds = new Map();
  const ccSigId = (sig) => {
    let id = ccSigIds.get(sig);
    if (id === undefined) ccSigIds.set(sig, (id = ccSigIds.size));
    return id;
  };
  // ...and the windows that stood at the last asking, with their answer: the
  // same windows in the same order are the same signature, so the tree is
  // walked again only when what stands has changed.
  const ccStand = [], ccLastStand = [];
  let ccLastN = 0, ccLastHit = null;
  const ccOver = (wins, h) => {
    if (!ccOf) return null;
    let k = 0, same = ccLastHit !== null;
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i];
      if (!(w.from <= h && h < w.until)) continue;
      if (same && ccLastStand[k] !== w) same = false;
      ccStand[k++] = w;
    }
    if (!k) return CC_NONE;
    if (same && k === ccLastN) return ccLastHit;
    return ccStanding(k);
  };
  // What the first `k` windows of `ccStand` come to, standing together.
  const ccStanding = (k) => {
    let node = ccMemo;
    for (let i = 0; i < k; i++) {
      const id = ccStand[i].sid;
      let n = node.next.get(id);
      if (!n) node.next.set(id, (n = { next: new Map(), hit: null }));
      node = n;
    }
    let hit = node.hit;
    if (!hit) {
      let miss = 1;
      const missBy = {};
      for (let i = 0; i < k; i++) {
        const w = ccStand[i];
        miss *= 1 - w.p;
        for (const ty of w.types) missBy[ty] = (missBy[ty] ?? 1) * (1 - w.p);
      }
      // To the ten-thousandth, so the pricing cache keeps a bounded key space.
      const r4 = (x) => Math.round(x * 1e4) / 1e4;
      const types = {};
      for (const ty of Object.keys(missBy).sort()) types[ty] = r4(1 - missBy[ty]);
      const any = r4(1 - miss);
      hit = { any, types, key: any + ':' + Object.entries(types).map(([ty, v]) => ty + v).join(',') };
      node.hit = hit;
    }
    for (let i = 0; i < k; i++) ccLastStand[i] = ccStand[i];
    ccLastN = k;
    ccLastHit = hit;
    return hit;
  };
  // The windows one landing of entry `id` opens, with chance `p`: at `at`
  // (its hit), or - for a press or a swing that started at `press` - where
  // the row says the step that applies it plays (`c.at`, `c.atInstant` for
  // a press played instantly).
  const ccWindowsOf = (id, at, p, press = null, instant = false) => {
    const list = ccOf?.get(id);
    if (!list?.length || !(p > 0)) return [];
    return list.filter((c) => c.duration > 0).map((c) => {
      const q = Math.min(1, p), types = c.types ?? [];
      const lag = instant && c.atInstant != null ? c.atInstant : c.at;
      const from = press != null && lag != null ? press + lag : at;
      const sig = `${types.join('+')}@${q}|`;
      return { by: id, from, until: from + c.duration, p: q, types, status: c.status, sig, sid: ccSigId(sig) };
    });
  };
  // What stands at EACH hit of a press that lands at `t0`, weighed by its
  // hits (`hitTimes`, damage.mjs: a beam's ticks across its channel, a
  // spin's four hits, a step on CastEnd at the cast bar's end; a hit an
  // event plays at the exec instant). A control's standing is a share
  // already (`ccOver`), and a rider the gate pays per hit is linear in it, so
  // the press is priced at the share of its hits a control stands at: a
  // channel whose later ticks outlast a stun is no longer read at its first.
  const ccMix = new Map();
  const ccOverHits = (wins, t0, exec, ht) => {
    if (!ccOf || !ht || ht.length < 2) return ccOver(wins, t0 + exec);
    const seen = ht.map((h) => ccOver(wins, t0 + (h.at ?? exec)));
    if (seen.every((c) => c === seen[0])) return seen[0];
    let W = 0, any = 0;
    const by = {};
    ht.forEach((h, i) => {
      W += h.w; any += seen[i].any * h.w;
      for (const [ty, v] of Object.entries(seen[i].types)) by[ty] = (by[ty] ?? 0) + v * h.w;
    });
    if (!(W > 0)) return ccOver(wins, t0 + exec);
    const r4 = (x) => Math.round(x * 1e4) / 1e4;
    const types = {};
    for (const ty of Object.keys(by).sort()) if (r4(by[ty] / W) > 0) types[ty] = r4(by[ty] / W);
    const a = r4(any / W);
    if (!(a > 0) && !Object.keys(types).length) return CC_NONE;
    const key = a + ':' + Object.entries(types).map(([ty, v]) => ty + v).join(',');
    let hit = ccMix.get(key);
    if (!hit) ccMix.set(key, (hit = { any: a, types, key }));
    return hit;
  };
  // The same state with what stands at `h` in place of what it said.
  const ccState = (st, c) => (!c || st.cc === c || st.cc?.key === c.key ? st : stateOf(st.self, st.target, c));
  // The windows of the fight being played (the run resets it), which the
  // lookahead copies the way it copies the debuffs.
  let ccWins = [];

  // --- resource pools -------------------------------------------------------
  // A resource is a second kind of cooldown: instead of waiting for a timer you
  // wait for income. Both halves are in the data and only one of them was ever
  // read - `props.costs` says a cast takes 10 Rage, and `Warrior_Rage`'s script
  // says you make 1 from every attack, combo finisher and weapon skill while
  // `Warrior_InfiniteRage` adds 1 every 3 seconds. So the rate IS derivable, and
  // a skill gated on a pool is no longer "unmodelled" - it is castable exactly
  // as often as the fight can pay for it.
  //
  // Caps come from the sheet (`MaxRage` 20, `MaxComboPoint` 4). A pool starts
  // EMPTY where the attribute is flagged NoAutoFill, which is what Rage,
  // ComboPoint and SpecialEnergy all declare - you walk into a fight with no
  // Rage, and that is worth a cast or two over a short one.
  const pools = new Map();
  for (const [atb, spec] of Object.entries(resources ?? {})) {
    pools.set(atb, {
      max: spec.max ?? Infinity,
      start: spec.start ?? 0,
      value: spec.start ?? 0,
      factor: spec.factor ?? 1,
      gainAtb: spec.gainAtb ?? null,
      regen: spec.regen ?? 0,
    });
  }
  const tracked = (atb) => pools.has(atb);
  // A cost derived from a cooldown follows the EFFECTIVE cooldown, not the
  // authored one: getSparkCost@9623 reads cooldownDuration after the CDR
  // modifier, so a CDR-stacking Mage pays less Spark per weapon skill, not
  // just more often. The plan attaches the formula (`cdCost`) because it
  // cannot know the sheet; the amount resolves here, where cooldownMult is.
  // ...and it is the cooldown AS LATCHED AT THAT PRESS (`cdScaleNow`, below):
  // onTriggerCD@9634 writes cooldownDuration at op 8 and consumes the
  // resources at op 11, and getSparkCost reads the field it just wrote.
  let cdScaleNow = 1;
  const costOf = (c, prof) => (c.cdCost
    ? Math.round(Math.max(c.cdCost.min, prof.cooldown * cooldownMult * cdScaleNow * c.cdCost.ratio))
    : c.amount);
  // A cost marked `spendOnly` is taken when the cast goes off and never
  // holds it back (the Mage's Spark: see where the plan attaches it).
  // One marked `all` takes WHATEVER IS HELD and never holds the press back
  // either (the Rogue's Finisher consumes all Combo Points and asks for
  // none): its `amount` is what a full bar is, for a reader of the profile.
  const canPay = (prof) => (prof.costs ?? []).every((c) => {
    if (c.spendOnly || c.all) return true;
    const p = pools.get(c.atb);
    return !p || p.value >= costOf(c, prof) - 1e-9;
  });
  const pay = (prof, share = 1) => {
    for (const c of prof.costs ?? []) {
      const p = pools.get(c.atb);
      if (p) p.value = Math.max(0, p.value - (c.all ? p.value : costOf(c, prof)) * share);
    }
  };
  // WHAT A PRESS FINDS IN A POOL IT EMPTIES. A profile that carries a
  // `poolRider` is priced with a FULL pool (`full` points at `per` each, in
  // the cast's additive bracket), and the fight takes back what the pool was
  // short of when the press went off: the Finisher's script reads the points
  // at its Damage step (`consumed = getCp(); damageBonus = consumed * var1`,
  // then `hit.dmgMult += damageBonus`). The pool here is an EXPECTATION - a
  // critical-gated point is banked at its chance - so it is not rounded as
  // the game rounds a whole count: the amount is linear in the points and
  // the mean of the rounded counts is the mean. (To the hundredth, so the
  // pricing cache keeps a bounded key space.)
  const poolHeldBy = (prof, valueOf) => {
    const pr = prof.poolRider;
    if (!pr) return null;
    const held = Math.round(100 * Math.max(0, Math.min(pr.full, valueOf(pr.atb) ?? 0))) / 100;
    return { atb: pr.atb, held, add: -pr.per * (pr.full - held) };
  };
  // INCOME THAT PAYS A SKILL DIFFERENT FROM THE LAST ONE IT PAID (`distinct`
  // on a gain - the Rogue's Combo Points, skills.mjs where the gain is
  // declared). The memory is per gain. A plain gain remembers the last skill
  // that paid, and an event of that same skill pays nothing. A critical-gated
  // one is paid at the crit chance, so its memory is a distribution: the
  // chance that the last skill that paid was each one. An event of skill K at
  // crit chance c pays c x (1 - P[K]), after which P[K] has risen by that
  // much and every other skill's share has fallen by c of itself.
  const distinctShare = (memory, g, kind, crit) => {
    if (!g.critGated) {
      if (memory.get(g) === kind) return 0;
      memory.set(g, kind);
      return 1;
    }
    let dist = memory.get(g);
    if (!dist) { dist = new Map(); memory.set(g, dist); }
    const pK = dist.get(kind) ?? 0;
    for (const [j, pj] of dist) if (j !== kind) dist.set(j, pj * (1 - crit));
    dist.set(kind, pK + crit * (1 - pK));
    return crit * (1 - pK);
  };
  const cloneMemory = (memory) => new Map([...memory].map(([g, v]) => [g, v instanceof Map ? new Map(v) : v]));
  // The skill an event is OF: a recast entry is its row's second press.
  // The key a roll of the timelines' die is read under, for a status
  // (`instance:`, `apply:` and its id): written once a status, so the die
  // finds its stream by the same string each roll.
  const dieKeys = new Map();
  const dieKey = (kind, status) => {
    let by = dieKeys.get(kind);
    if (!by) dieKeys.set(kind, (by = new Map()));
    let k = by.get(status);
    if (k === undefined) by.set(status, (k = kind + status));
    return k;
  };
  // (Asked at every event, of a handful of ids: each is split once.)
  const kindOfs = new Map();
  const kindOf = (id) => {
    let k = kindOfs.get(id);
    if (k === undefined) kindOfs.set(id, (k = String(id).split('#')[0]));
    return k;
  };
  // WHERE A `distinct` GAIN IS ASKED, and under which skill. Combo Points'
  // script asks at two sites, against one memory: the use
  // (`onSkillProc(ctx)`, the used skill's kind) and the use's first hit
  // (`onInflictDamage(dmg)` behind `dmg.isFirstHit`, the kind of the row the
  // damage is OF), the critical lane at the first hit alone
  // (Rogue_ComboPoints.tryGetComboPoint@45222). For most events the two
  // kinds are one and the hit finds its own use there, so one ask was all.
  // They part on a throw whose damage is its parent's (`dealtBy`, skills.mjs:
  // each Shoot of Void Fangs throws a fang Void Fangs laid, and the rows log
  // its hit under Daggers_Demondash_Skill2): the Shoot pays at its use, and
  // its fang's first hit pays again where Void Fangs is not the last that
  // paid. MEASURED on Emsey's two Crabgantua sessions of 2026-11-29 (build
  // 26297974, v16 rows that name each hit's skill): the script's rules
  // replayed over the rows give 4.78 and 4.86 points a Finisher, where
  // Acidic Splatter (20% a point) came up on 173 of 182 and 181 of 193; the
  // fang's first hit, after its Shoot, paid 95 and 104 of those points, and
  // without it the same rules give 4.57 and 4.64. Returns the kinds asked,
  // in order.
  const distinctAsks = (g, kind, dealtBy, landed) => {
    const hitKind = dealtBy ?? kind;
    if (g.critGated) return hitKind === kind ? [kind] : landed ? [hitKind] : [];
    return hitKind !== kind && landed ? [kind, hitKind] : [kind];
  };
  // What is up right now, for the gain factor below. The fight sets this to
  // its live state as it runs; the rollout deliberately does not - it is a
  // bounded heuristic and keeps the frozen resting factor.
  const stateRef = { now: null };
  const earn = (atb, amount, liveFactor = true) => {
    const p = pools.get(atb);
    if (!p || !(amount > 0)) return;
    // `attribute.gainAtb` is a multiplier on INCOME, and it is a live stat:
    // `Warrior_BerserkStatus` carries RageGainFactor ARatio +1, so Rage earned
    // inside a Berserk window doubles. But only the script addAtb path reads
    // it (Unit.addAtb@4876 op 21) - Unit.addResource@4885, authored GainAtb steps
    // and passive regen take the raw stored factor, so a Berserk window
    // doubles your per-attack Rage and not the InfiniteRage trickle.
    let f = 1;
    if (liveFactor) {
      f = p.factor;
      if (poolFactor && p.gainAtb && stateRef.now) {
        const live = poolFactor(p.gainAtb, stateRef.now);
        if (live > 0) f = live;
      }
    }
    p.value = Math.min(p.max, p.value + amount * f);
  };
  // What each event pays, pre-bucketed the way the fight raises them. `cast` is
  // keyed BY SKILL, not pooled: a gain whose guard names no event fires when
  // its own skill goes off, so `Warrior_Charge` with Juggernaut pays 5 Rage per
  // Charge - pooling it paid 5 Rage per cast of anything and filled a 20-point
  // bar roughly nine times faster than the game does.
  const income = { attack: [], combo: [], 'weapon-skill': [], time: [] };
  // A crit-gated gain of an onInflictDamage script is income on a critical
  // damage instance, not on an event: the fight pays it where it books each
  // hit (`critEarn` in `runOne`), and the events below carry it only for the
  // lookahead's estimate.
  const paidPerCrit = (g) => g.critGated === true && g.hook === 'onInflictDamage' && !g.needsSkill;
  const onCastGain = new Map();
  for (const g of rotation.resources?.gains ?? []) {
    if (!tracked(g.atb)) continue;
    if (g.on === 'time') { income.time.push(g); continue; }
    for (const ev of Array.isArray(g.on) ? g.on : [g.on]) {
      if (ev === 'cast') {
        if (!onCastGain.has(g.from)) onCastGain.set(g.from, []);
        onCastGain.get(g.from).push(g);
      } else if (income[ev]) income[ev].push(g);
    }
  }
  const hasIncome = onCastGain.size > 0 || Object.values(income).some((l) => l.length);

  // --- what the character can press ----------------------------------------
  // A cooldown skill is worth pressing at all only if it emits something. One
  // that does not is not "zero dps in the rotation", it is not in the rotation.
  //
  // A skill that emits NOTHING but puts a debuff up is a different case and it
  // is the one a priority list gets wrong: it is worth exactly what it makes
  // everything else worth. Those are kept, marked, and the lookahead is what
  // decides whether pressing one pays.
  const bare = makeState();
  // The state a line priced AFTER the fight from its count is priced at -
  // a pet's swings, a use rider's step, a proc counted over the fight: every
  // stack the fight counts (`selfStacks`) at the mean count it held it at -
  // exactly, there being one such price an evaluation - which is the count
  // the averaged sheet holds too. `bare` holds them at the cap, which a fight
  // from cold does not; with none short of it, `bare`.
  const meanStackState = (means) => {
    const objs = [];
    stackBuffs.forEach((sb, i) => {
      const d = sb.cap - (means[i] ?? sb.cap);
      if (!(d > 1e-9)) return;
      objs.push({ status: `${sb.status}#-${d}`, affixes: sb.affixes, stacks: -d, duration: sb.duration, deficitOf: sb.status });
    });
    return objs.length ? stateOf(objs, []) : bare;
  };
  // The period a skill actually cycles at: the CooldownReduction STAT
  // multiplies the base by (1 - v/100) - the game's GameObject.getCooldownModifier@4600,
  // measured live to 48ms - while an EVENT refund (`Red Tempo` earning
  // seconds back per bleed tick, WeaponSkills only) divides the period,
  // because income per second against a fixed cost is a rate, not a discount.
  const isWeaponSkill = (prof) => WEAPON_SKILL_TYPES.has(prof.type);
  const periodFor = (prof) => {
    const refund = isWeaponSkill(prof) ? weaponSkillRefund : 0;
    const period = (prof.cooldown * cooldownMult) / (1 + refund);
    // An AUTHORED zero cooldown means "pool-gated or free" and the press site
    // maps it to Infinity-after-one-charge; a cooldown REDUCED to zero by 100
    // CooldownReduction means the opposite - press at will, paced only by the
    // occupancy clock. Keep a hair of period so the two never collide.
    return prof.cooldown > 0 ? Math.max(period, 1e-3) : period;
  };
  // COOLDOWN REDUCTION IS READ WHEN A COOLDOWN STARTS, AND HELD FOR THAT
  // COOLDOWN. READ: Skill.onTriggerCD@9634 ops 0-8 write the field
  // cooldownDuration = getEffectiveCooldown() - the row's cooldown times
  // GameObject.getCooldownModifier@4600, max(0, 1 - CooldownReduction) off the
  // owner as it stands at that instant - and Skill.update@9639 ops 18-21
  // advance the charge by dt / getCooldown(), which is that field
  // (getCooldown@9604 is two ops). Nothing rewrites it while the cooldown
  // runs. MEASURED 2026-10-13 on the captured Mage (Cooldown Reduction 4; a
  // 20 s passive clock read off its ready marker, polled every half second;
  // Mystic Empowerment's +30 for 15 s): a cooldown begun UNDER the buff, with
  // the buff gone 4.9 s in, took 13.03 s (20 x 0.66 = 13.2; a rate that
  // followed the buff would be 17.0); three begun BEFORE it, with the buff
  // arriving 9.9, 3.1 and 8.2 s in, took 18.99, 19.68 and 19.26 s (19.2; a
  // rate that followed it would be 16.3, 14.2 and 15.8).
  //
  // So a timed status that carries Cooldown Reduction shortens exactly the
  // cooldowns that START while it is up, each by its whole length - which a
  // fight with one multiplier for all of it could not say: such a status was
  // worth nothing, on every row that has one. The fight asks the sheet as it
  // stands when a cooldown starts (`cooldownFactor`, priced against what is
  // up like any cast) and holds the answer as a scale on the resting period.
  // A press's OWN status is not up yet when its cooldown starts here: read
  // for a cast with no execution step (Mystic Empowerment - its charge is
  // consumed in Skill.start@9625 ops 1-2 (ops 3-4 of Skill.start@16714 on build 27062809,
  // after it clears cooldownChanged), before any step runs, and the step
  // that hands the status out waits 0.25 s), an assumption and a floor for
  // the rest. A skill holding several charges is latched again by EACH of its
  // presses, and the charge already on its way goes on at the new length
  // from there (`relatch`): the field is one per skill, and Skill.update@9639
  // divides by whatever it holds that frame.
  const cdScaleOf = (st) => {
    if (!cooldownFactor || !st || !(cooldownMult > 0)) return 1;
    const f = cooldownFactor(st);
    return f === cooldownMult ? 1 : f / cooldownMult;
  };
  // When a charge that is `was`-scaled and due at `due` comes back, once the
  // skill is latched at `now` instead: the share of it still to run, at the
  // new length.
  // The cooldown an active starts at a scale: its resting period times the
  // scale, never under the hair `periodFor` keeps (a status that takes
  // Cooldown Reduction to a hundred must not hand a free cast back in the
  // instant that spent it), and no clock at all for a row that has none.
  const scaledCooldown = (a, scale) => (a.cooldown > 0 ? Math.max(a.cooldown * scale, 1e-3) : Infinity);
  const relatch = (due, t, was, now) => (now === was || !Number.isFinite(due) || !(due > t) || !(was > 0)
    ? due : t + (due - t) * now / was);
  // THE TIME A PRESS'S RECAST USES TAKE (`recastUses`, skills.mjs: Void Fangs'
  // Shoot, one throw a use). Each throw is a skill of its own: it holds the
  // hero for its row's own span, and the next cannot start before the row's
  // own cooldown has run - so `plays` throws back to back are
  // (plays - 1) x max(hold, cooldown) + hold, on top of the press.
  // MEASURED 2026-10-13 (go_state Skill -> skill_end of the Shoot, five
  // players): a throw holds 0.32 s (medians 319, 317, 323, 341 and 312 ms;
  // the row's span is 0.3); thrown back to back, one starts 0.5 s after the
  // last (medians 500 ms, n 16, and 502, n 4, on the two players who threw
  // all three each press; the row's cooldown is 0.5); and a held swing chain
  // waits for every throw to end - on the captured Rogue, LMB held, the next
  // link started 10-22 ms after each of 14 throws' end and never inside one.
  // A throw is a use of its own and holds the hero (`takesControlOf`), and
  // so does the parent's press, billed as any press is.
  // The row's cooldown is latched when each throw starts, at the Cooldown
  // Reduction the hero has then (`cdScaleOf`, the rule every cooldown of the
  // fight follows): `scale` is that against the resting `cooldownMult`, and
  // the press asks it at its own instant (`pressHold`) - its throws start
  // inside a second of it. At rest (scale 1) this is the actives' billing.
  const throwSpan = (ru, scale = 1) => {
    if (!(ru.plays > 0)) return 0;
    const hold = Math.max(ru.prof?.occupancy ?? 0, holdFloor);
    return (ru.plays - 1) * Math.max(hold, (ru.prof?.cooldown ?? 0) * cooldownMult * scale) + hold;
  };
  // A press's hold with its throws spaced at `scale`.
  const pressHold = (a, scale) => (a.recastThrows?.length && scale !== 1
    ? a.occupancy - a.throwTime + a.recastThrows.reduce((s, ru) => s + throwSpan(ru, scale), 0) : a.occupancy);
  const actives = [];
  // The presses that land on their caster for a rider that waits for one,
  // and where this fight was told to put each (`placing`, from `simulate`).
  const landerFacts = [];
  // What a press is worth to the order counts the shots it hands its
  // sub-skill (skills.mjs `shots`): the fight prices that many projectiles,
  // and bills the time the shots hold the hero on the press - `throwSpan`
  // where they are its recast uses, each shot's `hold` otherwise. The order's
  // density divides by that time too, as it does a recast use's.
  const shotsPer = new Map((rotation.shots ?? []).map((s) => [s.parent, s]));
  for (const { prof, source, applies, via, recast, groundBounce, releases, needsReady, landsOnCaster } of rotation.active) {
    const shotOf0 = shotsPer.get(prof.id);
    const out0 = cast(prof, bare), shotK = shotOf0?.perPress ?? 1, shotTime = shotOf0 ? shotOf0.perPress * (shotOf0.hold ?? 0) : 0;
    const out = shotK === 1 ? out0
      : { ...out0, damage: out0.damage * shotK, heal: out0.heal * shotK, shield: out0.shield * shotK, hits: (out0.hits ?? 0) * shotK };
    const setsUp = (applies?.self?.length ?? 0) + (applies?.target?.length ?? 0);
    // A cast whose entire payload is a DOT is worth pressing even though the
    // cast itself outputs nothing: Swirling Embers deals zero on the press and
    // 0.25x(Dex+Faith) per second for eight seconds after it. The dot fires
    // off this skill's own cast event, so dropping the cast dropped the dot
    // with it - a quarter of the Priest's recorded damage, refused as "nothing
    // gives it a rate" while the rate was its own cooldown.
    const appliesDot = (rotation.dots ?? []).some((d) => d.from === prof.id && d.on === 'cast');
    // A SUMMONER's worth is its pets': the cast itself emits nothing and the
    // imps swing for twelve seconds after it.
    const appliesSummon = (rotation.summons ?? []).some((sp) => sp.from === prof.id);
    // Worth nothing TOWARD THE GOAL and sets nothing up: not in this rotation.
    // A dps fight does not spend GCDs on a pure heal; an hps fight does not
    // spend them on a nuke. A buff-applier stays - the lookahead prices it.
    // ...and so is a cast that opens a WINDOW for a swing rider: Swarmstrike
    // Accord deals nothing on the press and plays a bonus hit on every attack
    // for the seconds after it.
    const opensWindow = (rotation.triggered ?? []).some((tr) => tr.rule?.window?.from === prof.id);
    // ...and so is a cast that lays a DOSE toward a gated status worth
    // something to this goal - itself, or through what rides its application.
    // An hps fight drops every nuke, and with them went the three doses that
    // apply Lethal Poison, and with the poison the heal Recovery Toxins hangs
    // on each application of it: the node read zero healing for a reason the
    // fight had manufactured.
    const laysDose = !worth(out.damage, out.heal, out.shield) && (out.hits ?? 0) > 0
      && (rotation.dots ?? []).some((d) => {
        if (d.on !== 'dose-gate' || !d.gate) return false;
        const cat = WEAPON_SKILL_TYPES.has(prof.type) ? 'weapon-skill'
          : prof.type === 'ClassSkill' ? 'class-skill' : prof.type === 'SignatureSkill' ? 'signature' : null;
        if (!cat || !d.gate.categories.some((c) => c.on === cat)) return false;
        const pays = (x) => { const o = dotOutput(x, bare); return worth(o.damage, o.heal, 0) > 0; };
        return pays(d) || (rotation.dots ?? []).some((x) => x.on === 'apply-of' && x.applyOf === d.status && pays(x));
      });
    // ...and a cast whose worth is the FOLLOW-UP it enables. Expulse deals
    // nothing itself and is the only way to its recast, which throws the
    // orbs; dropped for emitting nothing, the parent was never pressed, so the
    // follow-up never fired, and the weapon's second skill was worth zero
    // without a line saying so.
    const appliesFollowUp = (rotation.triggered ?? []).some((tr) => {
      if (tr.rule?.kind !== 'per-parent-cast' || tr.rule.parent !== prof.id) return false;
      const fo = cast(tr.prof, bare);
      return worth(fo.damage, fo.heal, fo.shield) > 0;
    });
    // ...and a cast whose whole worth is what it RELEASES - Judgment and the
    // prayers that fire off its press. The riders are the kind a follow-up
    // is, so `appliesFollowUp` above is what keeps it: for a release worth
    // something to the goal. (It used to be kept on the flag alone, and a
    // build whose only prayer heals pressed Judgment sixteen times in a dps
    // fight - 0.85 dps of swings for healing the goal does not count, where
    // every other cast worth nothing to the goal is left out.) `releasesSome`
    // says there IS something to release: its press is refused whenever none
    // of it is ready - `releases` below.
    // (A cast the press starts besides, `whileUp`, is not one it releases.)
    const releasesSome = releases === true && (rotation.triggered ?? [])
      .some((tr) => tr.rule?.kind === 'per-parent-cast' && tr.rule.parent === prof.id && !tr.rule.whileUp);
    // ...and a cast whose whole worth is that it LANDS ON ITS CASTER, for a
    // build whose rider waits for exactly that (`window.opensOn.allyHit`).
    const landsForRider = !!landsOnCaster
      && (rotation.triggered ?? []).some((tr) => tr.rule?.window?.opensOn?.allyHit);
    // ...and a releaser one of whose RELEASES lands on the caster, for the
    // same rider: Prayer: Life heals nobody a dps fight counts, and its
    // landing is what puts Sunlight back up.
    const releasesForRider = releasesSome
      && (rotation.triggered ?? []).some((tr) => tr.rule?.window?.opensOn?.allyHit)
      && (rotation.triggered ?? []).some((tr) => tr.rule?.kind === 'per-parent-cast' && tr.rule.parent === prof.id
        && tr.landsOnCaster != null);
    // A releaser the game refuses to press with nothing ready, in a build
    // where nothing can ever be ready, is not a cast - not even for the status
    // a rune hangs on its press (skills.mjs `refusesEmptyPress`). Kept on the
    // strength of that status it was pressed on every cooldown for nothing:
    // sixteen presses in 200 s, each costing the chain its clock.
    if (releases === true && needsReady === true && !releasesSome) continue;
    // ...and a press that opens a WINDOW ON ANOTHER SKILL'S COOLDOWN, for a
    // skill this fight casts or a pool it keeps (`cdWindows` below: Urge to
    // Kill, inside which the Finisher's cooldown is 1 s and a Combo Point
    // arrives every second).
    const opensCdWindow = (rotation.cooldownWindows ?? []).some((w) => w.host === prof.id
      && (w.overrides.some((o) => rotation.active.some((x) => x.prof.id === o.target)) || (!!w.income && pools.has(w.income.atb))));
    // ...and a press that hands OTHER skills of this fight their cooldown as
    // it starts (`atPress` mutations, skills.mjs `pressCooldownsOf`: Chrono
    // Reset's charge back to every weapon skill).
    const handsCooldowns = (rotation.cdMutations ?? []).some((mu) => mu.atPress && mu.host === prof.id
      && rotation.active.some((x) => x.prof.id === mu.target));
    // Kept for the statuses it puts up and for nothing else: whether those
    // can ever land is asked once every press is known (`neverLands` below).
    // ...and a press whose throws are presses of their own (skills.mjs, "each
    // throw a press of its own"): it deals nothing and opens them.
    const opensThrows = (rotation.active ?? []).some((x) => x.recast?.uses > 0 && x.recast.of === prof.id);
    const beyondSetUp = !!worth(out.damage, out.heal, out.shield) || appliesDot || appliesSummon || opensWindow
      || laysDose || appliesFollowUp || releasesForRider || opensCdWindow || handsCooldowns || opensThrows;
    const keptForMore = beyondSetUp || setsUp > 0;
    if (!keptForMore && !landsForRider) continue;
    // A lander is one of two things to the order (see `simulate`): a press
    // whose landing LASTS, which may be asked for last, and a press kept for
    // its landing ALONE, which may be left out. The fight reports both.
    if (landsForRider && (landsOnCaster.lasts > 0 || !keptForMore)) {
      const asked = placing?.[prof.id] ?? null;
      const placed = asked === 'out' && !keptForMore ? 'out' : asked === 'tail' ? 'tail' : 'rank';
      landerFacts.push({ id: prof.id, name: prof.name, source: source ?? null, lasts: landsOnCaster.lasts ?? 0, onlyLands: !keptForMore, placed });
      if (placed === 'out') continue;
    }
    // ...and so is a RELEASER that is in the rotation for nothing but a
    // release that lands on its caster (`releasesForRider` with none of the
    // reasons above it): Judgment with Prayer: Life as its only prayer, in a
    // dps build that holds Sunlight. It was kept on that flag alone and
    // pressed on every cooldown whether or not the landing paid - with Flame
    // of Argol in the main hand, whose own area lands on the hero as often as
    // Sunlight lasts, sixteen presses for 500.6 against the 516.0 of the
    // same build with no prayer slotted (the default Priest search's build
    // with that main hand, level 25, named boss). It is the same kind of
    // press as the lander kept
    // for its landing alone, one remove away, and it is given the same
    // choice: the fight is played with it and without it (`simulate`), and
    // the better is kept and said. A status it also sets up is in that
    // comparison, not in front of it.
    if (releasesForRider && !landsForRider && !worth(out.damage, out.heal, out.shield)
      && !appliesDot && !appliesSummon && !opensWindow && !laysDose && !appliesFollowUp) {
      const placed = placing?.[prof.id] === 'out' ? 'out' : 'rank';
      landerFacts.push({ id: prof.id, name: prof.name, source: source ?? null, lasts: 0, onlyLands: true, releases: true, placed });
      if (placed === 'out') continue;
    }
    const cooldown = Math.max(periodFor(prof), 0);
    // (The throws its recast uses take, on top: `throwSpan`. ONE time charge:
    // a press whose shots are also its recast uses - Void Fangs - is billed
    // `throwSpan`, the measured spacing; one with shots and no recast uses
    // read is billed each shot's hold, `shotTime`.)
    const ownRecasts = (rotation.recastUses ?? []).filter((ru) => ru.parent === prof.id);
    const throwTime = ownRecasts.length ? ownRecasts.reduce((s, ru) => s + throwSpan(ru), 0) : shotTime;
    actives.push({
      prof, source, out, applies, via: via ?? null,
      cooldown,
      // A use that never takes the hero's control (takesControl false - a
      // row flagged NonInterupting, which leaves the running skill in
      // charge) costs no clock at all: the swing chain plays through it, so
      // billing its occupancy both slowed the fight AND broke the chain the
      // one-clock rule was protecting. Every other press holds the Skill
      // state for its occupancy, Swirling Embers and Depth Shield included
      // (measured: see takesControlOf).
      // ...and the shots a press hands its sub-skill hold the hero each, on
      // top: they are uses of their own (Void Fangs' Shoot - see `shots`),
      // billed as `throwTime` says.
      occupancy: (prof.takesControl === false ? 0 : Math.max(prof.occupancy, holdFloor)) + throwTime,
      throwTime,
      recastThrows: ownRecasts.length ? ownRecasts : null,
      maxCharges: prof.charges ?? 1,
      // A skill with no cooldown that costs a resource is gated by the POOL,
      // not by a charge. Running it through the charge machinery spends its one
      // charge and then sets the next recovery to Infinity, so it fires once
      // per fight - `Warrior_Rage_Strike` read one cast in 200 seconds when its
      // income supports one every eight.
      poolGated: cooldown <= 0 && (prof.costs ?? []).some((c) => !c.spendOnly && !c.all && pools.has(c.atb)),
      // The cooldown clock starts at the EXEC STEP, not the press - measured
      // to 48ms on GA_Demon_Skill1 - so the cycle a press buys is
      // execOffset + cooldown. The cost is still paid at press here (the game
      // pays at exec too, but nothing in this fight earns inside the gap).
      execOffset: Math.max(0, prof.execOffset ?? 0),
      // The base priority: what a second of your time buys toward the goal,
      // before anything is up. With a lookahead this is only the tiebreak;
      // without one it is the whole player model.
      density: worth(out.damage, out.heal, out.shield) / (Math.max(prof.occupancy, holdFloor) + throwTime),
      casts: 0, damage: 0, heal: 0, shield: 0,
      // A releaser cannot be pressed with nothing to release (its own
      // checkEnabled refuses it), and is worth what it releases.
      releases: releasesSome,
      source: source ?? null,
      // The second press of a recast skill - see `recastOf` in skills.mjs.
      // It has no clock of its own: its first press opens it, for `window`
      // seconds, once.
      recast: recast ?? null,
      // ...and a throw that bounces in a ground of the build's own while one
      // stands - `groundBounceOf` in skills.mjs (Steel Storm on Electrified
      // Ground, played in "A THROW THAT BOUNCES IN A GROUND" below).
      groundBounce: groundBounce ?? null,
      // Whether a press lands a hit of the pressed skill on the hero, and
      // for how long it keeps landing - `landsOnCaster` in skills.mjs.
      landsOnCaster: landsOnCaster ?? null,
      onlySetsUp: !beyondSetUp && !landsForRider,
    });
  }
  // THE ULTIMATES A COUNTER ARMS (`stackProcs`, skills.mjs `stackProcsOf`):
  // Anger Release behind Hysteria's physical hits, Hidden Power behind the
  // Censer's clouds. A full counter puts a status on the owner (`proc`) that
  // hands the ultimate to a slot for that status's life (`window`: 10 s, and
  // until used) and stops on its use, so the use is a PRESS like any other -
  // a use of a weapon skill (both rows are type 8, BaseSkill.isWeaponSkill@6161),
  // with its own hits priced at the state it lands in, its time, its Spark,
  // the chain it takes and what rides a weapon skill's use - possible only
  // inside that window (`ult` below; the counter is kept in the fight:
  // `ultFeed`). It used to be priced after the fight off the count alone, and
  // its uses raised no event and took none of the hero's time. (What its hits
  // lay on the target comes in by its id, as any press's: the control its
  // counter's host lays on them, `ccOnFoe` - Hysteria's rank-3 slow - and the
  // mark its Damage effect lays, the engine's `markProcs` - Hidden Power's
  // Luon Mark. It sets nothing else up: its row's statuses read none.)
  const ults = [];
  for (const sp of stackProcs ?? []) {
    if (!sp.prof || !sp.out || !sp.proc) continue;
    let prof = { ...sp.prof, isFiller: false, isCombo: false };
    // (The Mage's price of a weapon skill, the rule `resolve` attaches to the
    // ones it holds - round(max(SpellMinCost, cooldown x ratio)), spent, never
    // required.)
    const sc = spec.sparkGauge?.subCost;
    if (sc && WEAPON_SKILL_TYPES.has(prof.type)) {
      const amount = Math.round(Math.max(sc.min, (prof.cooldown ?? 0) * sc.ratio));
      if (amount > 0) prof = { ...prof, costs: [...(prof.costs ?? []), { atb: spec.sparkGauge.atb, amount, cdCost: sc, spendOnly: true }] };
    }
    const out = cast(prof, bare);
    const occ = prof.takesControl === false ? 0 : Math.max(prof.occupancy, holdFloor);
    const a = {
      prof, source: sp.from, out, applies: { self: [], target: [] }, via: null,
      cooldown: 0, occupancy: occ, throwTime: 0, maxCharges: 1, poolGated: false,
      execOffset: Math.max(0, prof.execOffset ?? 0),
      density: worth(out.damage, out.heal, out.shield) / Math.max(occ, holdFloor),
      casts: 0, damage: 0, heal: 0, shield: 0, releases: false, recast: null, landsOnCaster: null, onlySetsUp: false,
      ult: sp,
    };
    actives.push(a);
    ults.push(a);
  }
  // A STATUS THAT CAN NEVER LAND IS NOT A SETUP, for any cast. The one shape
  // read with a condition the build can rule out is a status handed out at a
  // COUNT OF READY PRAYERS (`readyAllows`: Judgment's Spirited Disciple,
  // "when you activate 3 Prayers all at once"). How many a press can ever
  // find ready is the rows it releases that hold a charge, are priced, and
  // whose readying event this fight plays - the finisher, or a press it keeps
  // from the slot the prayer's script names - and a press is refused with
  // none (the ready test at the pick), so the counts it can find are 1 to
  // that many. With one prayer slotted, "exactly 3" is never. Counted as a
  // setup all the same, that status kept Judgment on every cooldown in a dps
  // build whose only prayer heals: sixteen presses in 200 s for a status that
  // was never up and a release the goal does not count, 46.77 dps against
  // the 47.62 of the same build without the rune.
  //
  // Such a status is said, pressed or not; and a cast kept for nothing but
  // statuses of that kind is not in the rotation. (A status that DOES land
  // and moves nothing the goal reads - the same rune row's sibling, three
  // seconds of move speed - still keeps its press: that is this fight's rule
  // for every buff, a Smoke Bomb or an Ignore Pain in a dps build alike, and
  // the audit says what it costs.)
  const neverLands = [];
  {
    const mostReady = (a) => {
      const rows = new Map();
      if (!a.releases) return rows;
      for (const tr of rotation.triggered ?? []) {
        const w = tr.rule?.window;
        if (tr.rule?.kind !== 'per-parent-cast' || tr.rule.parent !== a.prof.id || !w?.charges) continue;
        const o = w.opensOn;
        const opened = !o ? true
          : o.combo ? rotation.filler.some((f) => f.prof.isCombo === true)
            : o.sources ? actives.some((x) => x !== a && o.sources.includes(x.source) && (!o.weaponSkill || isWeaponSkill(x.prof)))
              : true;     // an opener this does not judge is not ruled out
        const made = cast(tr.prof, bare);
        if (opened && (made.damage || made.heal || made.shield)) rows.set(tr.via ?? String(tr.prof.id).split('#')[0], tr.prof.name);
      }
      return rows;
    };
    const idle = [];
    for (const a of actives) {
      const hung = [...(a.applies?.self ?? []), ...(a.applies?.target ?? [])];
      if (!hung.some((b) => b.trigger?.readyPrayers)) continue;
      const rows = mostReady(a);
      const lands = (b) => { for (let k = 1; k <= rows.size; k++) if (readyAllows(b, k)) return true; return false; };
      const dead = hung.filter((b) => b.trigger?.readyPrayers && !lands(b));
      if (!dead.length) continue;
      const out = a.onlySetsUp && dead.length === hung.length;
      if (out) idle.push(a);
      for (const b of dead) {
        const need = b.trigger.readyPrayers;
        neverLands.push({
          id: a.prof.id, name: a.prof.name, source: a.source ?? null, kind: 'off in this build',
          why: `${a.prof.name} hands out ${b.name && b.name !== b.status ? b.name : b.status} only on a press that finds `
            + `${need.op === '==' ? 'exactly' : need.op} ${need.n} prayer${need.n === 1 ? '' : 's'} ready, and this fight can make `
            + (rows.size ? `${rows.size} ready at most (${[...rows.values()].join(', ')})` : 'none ready')
            + ' - so it is never up'
            + (out ? `, and ${a.prof.name} is not pressed for it` : ''),
        });
      }
    }
    for (const a of idle) actives.splice(actives.indexOf(a), 1);
  }
  actives.sort((a, b) => b.density - a.density);

  // The base-attack chain is one cycle: you cannot press swing 3 without 1 and
  // 2, so it advances a step at a time and wraps.
  const chain = rotation.filler.map(({ prof, applies }) => ({
    prof, applies, occupancy: Math.max(prof.occupancy, holdFloor),
  }));
  const chainTime = chain.reduce((s, x) => s + x.occupancy, 0);
  // The casts that make your next swing the finisher (`swRepl` below), for
  // the rollout: its next swing after one is the finisher.
  const castSwingIds = new Set((stateBuffs?.swings ?? []).flatMap((r) => r.casts ?? []));
  const castSwingLink = castSwingIds.size ? chain.findIndex((l) => l.prof.isCombo === true) : -1;
  // A window-opener's place in the priority order. Its own cast is worth
  // nothing, so the base density above files it last, behind every filler-
  // grade cooldown; what it buys is the rider on every swing event of its
  // window, and that is what it is ranked on. Only the ORDER reads this - the
  // damage is whatever the fight then lands inside the window.
  if (chain.length && chainTime > 0) {
    let moved = false;
    for (const a of actives) {
      let w = 0;
      for (const tr of rotation.triggered ?? []) {
        // What a releaser releases, once per press.
        if (a.releases && tr.rule?.kind === 'per-parent-cast' && tr.rule.parent === a.prof.id) {
          const out = cast(tr.prof, bare);
          w += worth(out.damage, out.heal, out.shield);
          continue;
        }
        if (tr.rule?.window?.from !== a.prof.id) continue;
        const out = cast(tr.prof, bare);
        w += worth(out.damage, out.heal, out.shield) * tr.rule.window.duration * chain.length / chainTime;
      }
      if (w > 0) { a.density += w / Math.max(a.prof.occupancy, holdFloor); moved = true; }
    }
    if (moved) actives.sort((a, b) => b.density - a.density);
  }
  // A THROW THAT BUYS A STATUS'S VOLLEYS (`rotation.catchVolleys`: Spinning
  // Crescent's Snowballs) is ranked on them as well as on its own hit: its
  // catch sets the status to `laid` stacks, and each stack is a volley of
  // `count` projectiles on a later weapon-skill use - catchShare x laid x
  // count x volleyLands of them a press. Ranked on its own hit alone, the
  // crescent came seventh of nine on the level-35 Mage's Winterwaker and
  // Stalagmite Ripper build (423 a second of its cast), pressed only when
  // nothing above it was ready, while what it buys was the build's second
  // line (690 of 3,860.9 dps). Only the ORDER reads this - the volleys are
  // whatever the fight then throws.
  {
    let moved = false;
    for (const v of rotation.catchVolleys ?? []) {
      if (!v.prof) continue;
      const a = actives.find((x) => x.prof.id === v.from);
      if (!a) continue;
      const out = cast(v.prof, bare);
      const w = catchShare * v.laid * v.count * volleyLands * worth(out.damage ?? 0, out.heal ?? 0, out.shield ?? 0);
      if (w > 0) { a.density += w / Math.max(a.occupancy ?? a.prof.occupancy, holdFloor); moved = true; }
    }
    if (moved) actives.sort((a, b) => b.density - a.density);
  }
  // (A press that puts COOLDOWN REDUCTION on the hero is NOT ranked on the
  // cooldowns it shortens. It deals nothing, so it sorts last and is pressed
  // when nothing else is ready - the skills it finds on cooldown come back
  // inside its window and start their next one under it. Ranked first
  // instead - on (1 - scale) of every other press - it was tried on the
  // default Mage search's build and read LOWER: 685.5 against 700.3 with
  // Mystic Empowerment left where the order files it, twice pressed either
  // way. The audit says the press is placed by the order, not chosen.)
  // A lander asked for LAST goes behind everything the order holds - pressed
  // when nothing else is ready. The order is final from here, and a caller
  // that only wants to know it (`orderOnly`: two placings that come to one
  // order are one fight) is handed it without the fight.
  {
    const last = new Set(landerFacts.filter((l) => l.placed === 'tail').map((l) => l.id));
    if (last.size) {
      const moved = actives.filter((a) => last.has(a.prof.id));
      const rest = actives.filter((a) => !last.has(a.prof.id));
      actives.splice(0, actives.length, ...rest, ...moved);
    }
  }
  if (orderOnly) return { order: actives.map((a) => a.prof.id), landers: landerFacts };
  // A WEAPON SKILL KEPT FOR CHAINCAST (`keepForChain`, one of the ways
  // `simulate` plays): the press that spends the chain gets its own cooldown
  // back (`chainSpend.resetsCooldown`), so a skill pressed only on the chain
  // is ready for every one. -1 where nothing is kept. `keepUses` are the
  // other presses the chain's counter hears (an active skill's own press;
  // a recast and an ultimate ride another's).
  const keepIdx = keepForChain ? actives.findIndex((a) => a.prof.id === keepForChain && !a.recast) : -1;
  const keepUses = keepIdx < 0 ? [] : actives.map((a, i) => i)
    .filter((i) => i !== keepIdx && ACTIVE_SKILL_TYPES.has(actives[i].prof.type) && !actives[i].recast && !actives[i].ult);

  // --- statuses that tick ---------------------------------------------------
  // Every damage-over-time this rotation can apply, with what applies it. A DoT
  // is not scored per cast: it is applied, it ticks, and re-applying it before
  // it expires REFRESHES rather than stacks, so the overflow is lost. That
  // clamp is the whole difference between a 10-second bleed on a 10-second
  // cooldown (100% of it lands) and the same bleed on a 40-second cooldown.
  // A proc-applied DoT is rolled for real when the run repeats, and rolled on
  // the timelines' die when it does not (thinned deterministically only at
  // one timeline - see "THE APPLICATIONS LANDED ON A ROLL").
  //
  // The thing that is NOT allowed is scaling the tick by the chance. A status's
  // value is uptime-gated, and uptime SATURATES: `Daggers_DuplicatePoison`
  // lands on 20% of swings, but at 1.4 swings a second against a 9-second
  // bleed it is up ~94% of the fight, at full strength. Multiplying the tick by
  // 0.2 instead gave 100% uptime at a fifth of the damage and read 4.6x low -
  // and because the optimiser scores every candidate that way, it undervalued
  // every proc-applied DoT in the search. Thinning the APPLICATIONS comes
  // close to the rolled mean (evenly spaced, still over it: the gaps a roll
  // leaves are what the timelines add); thinning the magnitude cannot.
  const rolled = Math.max(1, fights | 0) > 1;
  // A POOL dot is a share of the damage that triggered it, and because it is
  // `DurationBased` with unlimited stacks nothing is ever lost - every
  // re-application carries the remainder forward. So its total over the fight
  // is exactly `fraction x the damage that fed it`, and the fight can accumulate
  // that instead of tracking individual bleed instances. Hemorrhage is the case:
  // 35% of every physical critical strike, excluding damage from other dots so
  // a bleed cannot feed itself.
  // Its TOTAL needs no schedule, but things ride its ticks - `Cracking Blood`
  // rolls 35% every time the bleed hurts the target - so the fight tracks when
  // it is up and when it ticks even though the damage is settled at the end.
  // Feeding it refreshes its life, which is what a `DurationBased` status does.
  const poolDots = (rotation.dots ?? []).filter((d) => d.pool)
    .map((d) => ({
      ...d, fed: 0, damage: 0, heal: 0, ticks: 0, expires: -1, nextTick: 0,
      // The payout ledger. `DurationBased` redistributes what is still OWED
      // plus the new amount over a fresh window - that is the in-game reading,
      // a second crit two ticks in adds the 35 still owed to the new 35 - so
      // each feed resets the per-tick rate and each tick pays it down. What
      // the bell catches un-paid is the tail a damage meter never saw.
      owed: 0, paid: 0, perTick: 0,
      // The applier's context the last feed seeded, as a ratio to the
      // averaged one the settle multiplies by (damage.mjs `poolContext`), and
      // what the ticks came to at it and at the DamageModifier standing when
      // each one landed (or, for a pool with no tick, the feeds at the
      // context and the averaged modifier).
      ctx: 1, ctxB: 1, paidHit: 0, paidB: 0, paidLive: 0, fedHit: 0, fedB: 0, fedLive: 0,
      lifeTicks: d.tick > 0
        ? Math.max(1, Math.round((Number.isFinite(d.duration) ? d.duration : fight) / d.tick))
        : 1,
    }));
  // The pools a crit feeds where the crit can come out either way: a physical
  // one at a crit chance strictly between 0 and 1, and one a magic crit feeds
  // at each hit's own chance (see "THE POOLS A CRIT FEEDS" in `runFight`).
  const critFed = poolDots
    .filter((p) => p.pool.crit && ((critChance > 0 && critChance < 1) || !p.pool.physical))
    .map((p) => p.status);
  const dots = (rotation.dots ?? []).filter((d) => !d.pool).map((d) => ({
    ...d, out: dotOutput(d, bare), damage: 0, heal: 0, ticks: 0, credit: 0,
  })).filter((d) => d.out.damage || d.out.heal);
  // The ones that lengthen themselves on their owner's critical hits
  // (skills.mjs `extendOnCrit`: Swirling Embers): every critical damage
  // instance the fight books (`splitAdd`, its expected crits) adds that much
  // to a life that stands.
  const critExtenders = dots.filter((d) => d.extendOnCrit > 0);
  // ...and an area that follows the hero, read out of the foe's reach where a
  // replay's rows put it there (`reach`): a tick then strikes nothing.
  for (const d of dots) d.reach = d.follows > 0 && reach?.[d.status]?.length ? reach[d.status] : null;
  const reachAt = (spans, t) => {
    let lo = 0, hi = spans.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (spans[m][1] < t) lo = m + 1; else hi = m; }
    return lo < spans.length && spans[lo][0] <= t;
  };
  // A status is applied by an EVENT, and which event is read off the guard in
  // front of the `addStatus` call: `Sword_Swarm_Passive` puts its swarm up on
  // every weapon skill you press, not on its own cast - it has no cast. Each
  // bucket below is an event this fight already produces, so nothing here needs
  // a rate the model invented.
  const onCast = new Map();     // applier id -> dots
  const onWeaponSkill = [];
  const onAttack = [];
  const onCombo = [];
  // Two events no weapon kit asked for and a set passive does. `skill` is
  // every ACTIVE press - `ctx.isSkill` in onSkillProc, the weapon, class and
  // signature skills (BaseSkillAccess.get_isSkill@5193). `status-apply` is
  // every status the build lands on the foe: the hook is onInflictStatusEval
  // and its one dispatch site is ent.GameObject.addStacks@4637 ops 23-77 (build 25959898),
  // which run it on every skill and status of the status's INSTIGATOR, on
  // every application - a fresh one, a stack gained, a re-application at the
  // cap alike (the cap is ops 130-144, after the hooks).
  const onSkill = [];
  const onStatusApply = [];
  // ...and one that is no event of the fight's but a count: every damage
  // instance the owner lands (`damage-instance` - a roll with no predicate
  // in a damage hook; played in "the instance clock" below).
  const onInstance = [];
  // ...and one more the fight raises itself: a shield SET ON THE HERO
  // (`shield`) - an onShield hook is raised on the scripts of the unit that
  // wears the shield (Status.setShield@15840), so a script of yours hears
  // every shield the fight sets on you (`shieldSet` in the run).
  const onShieldSet = [];
  // A dot may be fed by several appliers at once - the same status instance,
  // refreshed and stacked from every channel its build gives it. Each channel
  // is a wrapper around the ONE descriptor, carrying its own chance and its
  // own thinning credit; the dot's identity, tally and stacks stay single.
  const dotChannels = [];
  const channel = (d, on, chance) => {
    const w = { d, chance: chance ?? 1, credit: 0 };
    dotChannels.push(w);
    if (on === 'attack') onAttack.push(w);
    else if (on === 'combo') onCombo.push(w);
    else if (on === 'weapon-skill') onWeaponSkill.push(w);
    else if (on === 'attack-or-combo') { onAttack.push(w); onCombo.push(w); }
    else if (on === 'skill') onSkill.push(w);
    else if (on === 'status-apply') onStatusApply.push(w);
    else if (on === 'damage-instance') onInstance.push(w);
    else if (on === 'shield') onShieldSet.push(w);
    return w;
  };
  // Three more appliers, each an event this fight raises itself:
  //
  //   'cast-of'    the cast of ONE named skill, whoever owns the hook - a
  //                talent that says `hit.skillId == Skill.X && hit.isFirstHit`
  //                rides X's own press (Acidic Splatter rides the signature
  //                Finisher, not the base-attack chain's combo).
  //   'dose-gate'  a counter of distinct one-stack statuses, one per skill
  //                CATEGORY, converted into the status when `need` of them
  //                are held - the build-25782799 Lethal Poison. Played below.
  //   'apply-of'   every application ATTEMPT of another status - what an
  //                onTryAddStatus hook guarded on that status's id rides.
  //   'tick-of'    every hit of another status of the build's own - a roll
  //                written behind `dmg.skillId == Skill.<that status>`
  //                (Swarm Lord's poison, on Hive Swarm's hits).
  const onCastOf = new Map();   // skill id -> channel wrappers
  const onApplyOf = new Map();  // status id -> dots
  const onTickOf = new Map();   // status id -> channel wrappers
  const gatedDots = [];
  for (const d of dots) {
    if (d.on === 'weapon-skill' || d.on === 'attack' || d.on === 'combo' || d.on === 'attack-or-combo'
      || d.on === 'skill' || d.on === 'status-apply' || d.on === 'damage-instance' || d.on === 'shield') {
      channel(d, d.on, d.chance);
    } else if (d.on === 'cast-of' && d.castOf) {
      if (!onCastOf.has(d.castOf)) onCastOf.set(d.castOf, []);
      onCastOf.get(d.castOf).push(channel(d, 'cast-of', d.chance));
    } else if (d.on === 'dose-gate' && d.gate) {
      gatedDots.push(d);
    } else if (d.on === 'apply-of' && d.applyOf) {
      if (!onApplyOf.has(d.applyOf)) onApplyOf.set(d.applyOf, []);
      onApplyOf.get(d.applyOf).push(d);
    } else if (d.on === 'tick-of' && d.tickOf) {
      if (!onTickOf.has(d.tickOf)) onTickOf.set(d.tickOf, []);
      onTickOf.get(d.tickOf).push(channel(d, 'tick-of', d.chance));
    } else {
      if (!onCast.has(d.from)) onCast.set(d.from, []);
      onCast.get(d.from).push(d);
    }
    for (const c of d.coAppliers ?? []) channel(d, c.on, c.chance);
  }
  const dotByStatus = new Map(dots.map((d) => [d.status, d]));
  // The Spark Golem's casts, priced as a summon's (`proxied`: a summon's hit
  // reaches none of your onInflictDamageEval riders - evalDamage@6124), and
  // its lines: one for its attack (its Overload twin and the explosion a
  // charge plays are the same skill's steps, logged under that skill) and one
  // for each cooldown cast. Its burn is a dot of the fight's own.
  const golem = rotation.golem ?? null;
  const asPet = (p) => (p ? { ...p, proxied: true } : null);
  const golemProfs = golem ? {
    plain: asPet(golem.attack.plain), over: asPet(golem.overload?.over), explosion: asPet(golem.charge?.explosion),
    casts: golem.casts.map((c) => asPet(c.prof)),
  } : null;
  const golemLines = golem ? [
    { key: golem.attack.id, from: golem.from, prof: golem.attack.prof, name: golem.attack.name },
    ...golem.casts.map((c) => ({ key: c.id, from: c.from, prof: c.prof, name: c.name })),
  ] : [];
  const golemBurnDot = golem?.burn ? dots.find((d) => d.golemBurn && d.status === golem.burn.dot.status) ?? null : null;
  const skillName = (id) => golem?.names?.[id] ?? id;
  // A status that strikes per stack on its own loop (skills.mjs
  // `stackBoltsOf`: Energy Accumulation): a line each, booked by its
  // timeline in the run ("A STATUS THAT STRIKES PER STACK").
  const boltLines = (rotation.stackBolts ?? []).filter((b) => b.prof && !b.unread).map((b) => ({
    b, prof: b.prof, damage: 0, heal: 0, shield: 0, hits: 0, fires: 0, split: null,
  }));
  // Which dots have riders the fight has to read off live state at each hit
  // (see `liveRiders` in the run), and which set something off when they
  // land. Constants of the build, so the tick lane pays one flag test.
  for (const d of dots) {
    d.hasLiveRiders = !!statusHitScale && (
      (d.isDoT === true && (rotation.dotRiders ?? []).length > 0)
      || !!d.stackRider || (d.critFrom ?? []).length > 0);
    d.afterHit = !!d.stackRider || (d.cooldownRiders ?? []).length > 0;
  }
  // The statuses each cast puts on the foe ITSELF, by cast id - a debuff it
  // sets up (`setUp`), a status attached to the cast (`put`). Where the plan
  // also lists one of them among that cast's crowd controls (`castEvents`) it
  // is still ONE application, counted where the fight applies it: Spark
  // Beam's rune slow is a control to `crowdControlOf` and, for its
  // MoveSpeedFactor row, a debuff to the rotation.
  const castHolds = new Map();
  if (rotation.castEvents) {
    const holds = (id, status) => {
      if (!castHolds.has(id)) castHolds.set(id, new Set());
      castHolds.get(id).add(status);
    };
    for (const e of [...rotation.active, ...rotation.filler]) {
      for (const d of e.applies?.target ?? []) holds(e.prof.id, d.status);
    }
    for (const [id, list] of onCast) for (const d of list) if (d.to !== 'Self') holds(id, d.status);
  }
  // Every weapon skill the fight PLAYS, by the game's own test
  // (BaseSkill.isWeaponSkill@6161: type 7 or 8). The sub-skills are the ones
  // that matter here and they never sit in `active`: a recast rides its
  // parent's cast in `triggered`. Built from `active` alone the set named the
  // right two types and held no row of the second.
  const weaponSkillIds = new Set([...rotation.active, ...(rotation.triggered ?? []), ...ults]
    .filter((a) => isWeaponSkill(a.prof))
    .map((a) => a.prof.id));
  // What each active is worth as the CONSUMER of an armed chain register, and
  // whether any two of them disagree about it. -1 is "cannot spend one".
  // Both are constants of the build, so the press site pays only a lookup.
  const armWorth = actives.map((a) => (weaponSkillIds.has(a.prof.id)
    ? worth(a.out.damage, a.out.heal, a.out.shield) : -1));
  const anyArmRival = armWorth.some((w, i) => w >= 0 && armWorth.some((v, j) => j !== i && v > w));

  // --- things that fire at you ---------------------------------------------
  // A proc is an event inside the fight, not a rate applied to it afterwards.
  // Handling it in the loop is what lets `fights > 1` roll it for real: with
  // the rate applied afterwards, repeating the fight produced the same answer
  // every time and the spread was always exactly zero.
  const triggers = [];
  for (const tr of rotation.triggered) {
    const out = cast(tr.prof);
    // A rider that prices nothing of its own is no line - unless its gate is
    // what a finisher's bonus hangs on (`gateComboAdd`): then the gate has to
    // be played for the finisher to read it, and `gateOnly` keeps the
    // empty rider off the report.
    const gateOnly = !out.damage && !out.heal && !out.shield;
    if (gateOnly && !(tr.rule.gateComboAdd > 0)) continue;
    triggers.push({
      prof: tr.prof, source: tr.source, out, rule: tr.rule, gateOnly,
      // Duplicate mechanic slots (two Projectile conduits) fire per instance.
      instances: tr.instances ?? 1,
      // Which event this rides. A follow-up rides its parent's cast, which is
      // neither a swing nor a combo - collapsing every rule to those two put it
      // on the base-attack rate and read it several times too fast.
      on: tr.rule.kind === 'per-parent-cast' ? 'parent'
        : tr.rule.kind === 'per-combo' ? 'combo'
          : tr.rule.kind === 'per-dot-tick' ? 'dot-tick'
            : tr.rule.kind === 'per-dot-apply' ? 'dot-apply'
              : tr.rule.kind === 'per-weapon-skill' ? 'weapon-skill'
                : tr.rule.kind === 'per-conduit-trigger' ? 'conduit'
                  // A class-skill press (`ctx.isClassSkill`, type 9), any
                  // active press (`ctx.isSkill`), and a step another piece
                  // of the fight's own state plays by name - `linked`, fired
                  // where that state changes.
                  : tr.rule.kind === 'per-class-skill' ? 'class-skill'
                  : tr.rule.kind === 'per-skill' ? 'skill'
                    : tr.rule.kind === 'linked' ? 'linked'
                      : tr.rule.kind === 'per-weapon-skill-or-combo' ? 'weapon-skill-or-combo'
                        : tr.rule.kind === 'per-attack-or-combo' ? 'attack-or-combo' : 'attack',
      // A step played only for a skill other than the one that played it
      // last (`distinct`: Going With the Flow's `lastSkillProc`): the rider
      // remembers that skill, per fight.
      distinct: tr.rule.distinct === true, lastKind: null,
      // ...or, where the rule names a mark (`rule.mark`: Power-driven
      // Current's Storm Mark), for a skill other than the one whose mark
      // stands on the foe: the mark is the foe's (`markKind`, laid
      // `markAt`), every landing lays it again in its skill's name, and it
      // stands its life.
      markKind: null, markAt: -Infinity,
      // ...and until when the link a weapon skill laid stands (`rule.link`:
      // Thunderlink, skills.mjs `linkBreakOf`).
      linkUntil: -Infinity,
      parent: tr.rule.parent ?? null,
      // A crit gate is a rate, not a mystery: the fight already computes a crit
      // expectation for every hit it prices, so a rider that only plays on a
      // critical strike fires that fraction as often.
      chance: (tr.rule.chance ?? 1) / Math.max(1, tr.rule.divisor ?? 1)
        * (tr.rule.critGated ? critChance : 1),
      // A dot-tick rider knows which ticks it rides. `isStatusType(Bleed)` is
      // the pool-dot event only; `isDoT()` and onInflictStatusEval are every
      // tick of everything; `status.kind == Skill.X` is that one status's
      // ticks and no other's (the accepted build's Virulent Magic rode Lethal
      // Poison alone that way).
      bleedOnly: !!tr.rule.bleedOnly,
      statusFilter: tr.rule.status ?? null,
      // "The first <event> after each cooldown" - Dominion fires its bonus hit
      // on the first combo finisher every 20s. The gate is the authored
      // cooldown; between fires the events pass through untouched.
      gate: tr.rule.cooldownGate ?? 0, nextReady: 0,
      // ...and the two clauses that can ride that cooldown (skills.mjs
      // gateClausesOf): what each swing takes off it, and what the finisher
      // that finds it ready deals on top.
      gateRelief: tr.rule.gateRelief ?? null,
      gateComboAdd: tr.rule.gateComboAdd ?? 0,
      // A rider that lives only inside a WINDOW one of the actives opens -
      // a status its cast puts on you, whose script plays this step on your
      // swings while it is worn. `perHit` is the hook's own granularity
      // (onInflictDamage is raised per damage instance), and `proxy` says the
      // same step also plays on a summon's hit.
      //
      // A window can also be opened by a KIND of press (`window.on`: every
      // weapon skill, or every class skill), be closed by another kind
      // (`window.closeOn`), and hold a counted number of swings
      // (`window.charges`): the status is applied that many stacks deep and
      // each swing spends one. `left` is what the current window still holds.
      window: tr.rule.window ?? null, perHit: !!tr.rule.perHit, proxy: !!tr.rule.proxy,
      // Per HIT of the swing rather than per damage instance of it
      // (onInflictHit: skills.mjs swingHookPerLanding).
      perLanding: !!tr.rule.perLanding,
      openUntil: -Infinity, openSeconds: 0, left: 0,
      // A rider that plays only WHILE a status this build applies is on the
      // target (`hasStatus(ctx.target, Skill.S)`), and one that refreshes
      // that status when it plays (`getStatus(...).refresh(null)`). Envenom
      // is both. The fight knows whether S is ticking, so this is a gate it
      // answers per event rather than a rate anyone has to assume.
      whileDot: tr.rule.whileStatus ?? null, refreshes: tr.rule.refreshes ?? null, refreshCredit: 0,
      // A cast its parent's press starts besides its own (skills.mjs
      // `pressStartOf`: Ascendant Verdict), where a state of yours stood as
      // the press was made - before anything the press puts up (`pressHeld`,
      // set at the press) - with its share written on the cast's own context.
      whileUp: tr.rule.whileUp ?? null, pressHeld: false, ctxAdd: tr.rule.ctxAdd ?? 0,
      // A rider that rolls only while a status of its owner is AT ITS CAP
      // (`status.stacks >= status.getMaxStacks()`: Cascade's Axe on
      // Cascade) - asked of the fight's own count where it keeps one
      // (`selfStacks`), and taken as full where it does not.
      capOf: tr.rule.capOf ?? null,
      // This rider's own fire may be a hit that lands on you, and so open a
      // window a hit on an ally opens (`landsOnCaster`: a prayer whose area
      // admits its caster).
      landsOnCaster: tr.landsOnCaster ?? null,
      // The row this rider is started as - a prayer priced off the status it
      // applies is still that one prayer.
      row: tr.via ?? String(tr.prof.id).split('#')[0],
      // The last press on which another rider's fire (re)applied the status
      // this one is played from - see the per-event loop.
      reappliedAt: -Infinity,
      // A CHAIN A SWING'S HIT SETS OFF (skills.mjs `swingChainOf`: Luminescent
      // Cleave): `out` is its hit per unit of the hit that set it off, and
      // each swing pays it `share` of what that swing dealt, on a finisher's
      // hits (`combo`) and at the chance node's roll on a base attack's
      // (`attack`), while the state `while` stands. Its mean per play is the
      // fight's own, not `out`'s.
      chain: tr.rule.chain ?? null,
      ...(tr.rule.chain ? { meanPerCast: true } : {}),
      fires: 0, damage: 0, heal: 0, shield: 0,
    });
  }
  // A STATUS'S OWN STEP, PLAYED WHEN THE STATUS IS RE-APPLIED. Lethal Poison's
  // "Blast": `onTryAddStatus(sInf, target) { if (sInf.id == Skill.S &&
  // hasStatus(target, Skill.S)) target.getStatus(Skill.S).playStep(Steps.Blast) }`
  // - a direct hit of the status itself, once per application attempt that
  // finds it already up. It is a line of its own (the capture logs a row per
  // hit) and it is raised by the applier below, never by a swing or a cast.
  for (const d of dots) {
    if (!d.reapply?.prof) continue;
    const out = cast(d.reapply.prof);
    if (!out.damage && !out.heal && !out.shield) continue;
    d.reapplyTrig = {
      prof: d.reapply.prof, source: d.source ?? null, out,
      rule: { kind: 'per-dot-reapply', why: d.reapply.why ?? null },
      instances: 1, on: 'reapply', parent: null, chance: 1,
      bleedOnly: false, statusFilter: null, gate: 0, nextReady: 0,
      window: null, perHit: false, proxy: false, openUntil: -Infinity, openSeconds: 0, left: 0,
      whileDot: null, refreshes: null, refreshCredit: 0,
      // The fields every rider carries for the windows another rider's fire
      // opens; a re-application hit opens none and holds no charge.
      landsOnCaster: null, row: String(d.reapply.prof.id).split('#')[0], reappliedAt: -Infinity,
      // Its riders are live state (see `liveRiders`), so the line prints
      // what a hit was worth on average rather than the bare price.
      meanPerCast: true,
      fires: 0, damage: 0, heal: 0, shield: 0,
    };
    triggers.push(d.reapplyTrig);
  }

  // WHO OPENS A WINDOW A LANDING ON THE HERO OPENS, AND FOR HOW LONG - kept
  // per fight so a press left out of the order for buying nothing (see
  // `simulate`) can be said with what holds the window without it. One
  // status can host several riders, each carrying the same window: the first
  // stands for it. `seconds` is what each landing ADDED - a window is not
  // stacked - so the openers' seconds sum to the window's.
  const allyWindows = new Map();
  for (const g of triggers) {
    const w = g.window;
    if (w?.opensOn?.allyHit && !allyWindows.has(w.from ?? g.prof.id)) allyWindows.set(w.from ?? g.prof.id, g);
  }
  // The riders a fire can open a window for, in their order: the rest have no
  // window to open, and a fire need not walk them (a rider's window is fixed
  // when it is made).
  const windowOpeners = triggers.filter((h) => h.window?.opensOn);
  let landingTally = new Map();
  const noteLanding = (g, opener, added) => {
    const key = g.window.from ?? g.prof.id;
    if (allyWindows.get(key) !== g) return;
    let w = landingTally.get(key);
    if (!w) {
      // `riders`: the lines that play inside this window. `counted`: a
      // window a swing SPENDS (its seconds are then what the landings armed,
      // not what stood - a spend closes it early).
      const riders = triggers.filter((x) => x.window?.opensOn?.allyHit && (x.window.from ?? x.prof.id) === key).map((x) => x.prof.id);
      w = { status: key, name: g.prof.name, riders, counted: !!g.window.charges, seconds: 0, by: new Map() };
      landingTally.set(key, w);
    }
    let b = w.by.get(opener.id);
    if (!b) { b = { id: opener.id, name: opener.name, opens: 0, seconds: 0 }; w.by.set(opener.id, b); }
    b.opens += 1; b.seconds += added; w.seconds += added;
  };

  // The order riders are taken in on one event: a rider whose fire puts
  // another rider's status up (`window.opensOn.firesOf`) goes first, so the
  // second sees what the first did to it on this very press. Everything else
  // keeps its place, and nothing but that loop reads this order.
  const openerHosts = new Set(triggers.map((g) => g.window?.opensOn?.firesOf).filter(Boolean));
  const opensAnother = (g) => (openerHosts.has(String(g.prof.id).split('#')[0]) ? 0 : 1);
  const fireOrder = openerHosts.size ? [...triggers].sort((a, b) => opensAnother(a) - opensAnother(b)) : triggers;

  // A RELEASER HELD FOR THE COUNT A STATE RIDES (engine.mjs, "A STATE THE
  // HERO ENTERS"): the Ascendancy root counts only a release of k prayers at
  // once, so a press made with fewer spends what was ready, counts nothing
  // and starts the releaser's cooldown. Where the state's own entry hands the
  // releaser back (Nova of Absolution resets Judgment) it comes back with
  // nothing ready, and pressed at once on one prayer it put the next count a
  // whole cooldown off - the node read as a loss (-0.83 dps on the 2026-11-28
  // Priest rig). So that releaser, in a build that can make k ready together
  // (k distinct prayers, each readied by an event this fight plays - the rows
  // `readyNow` counts), waits for them on EVERY press, as a player who wants
  // the state does - not only on the press after a reset: held only then,
  // the same rig's Nova of Absolution was worth +6.29 dps over the root, held
  // on every press +7.23. Any other releaser presses as it did: held for the
  // count with its own 12 s cooldown between presses and no reset, the same
  // rig lost 1.0 dps, so a hold is not a rule for every build. (A policy of
  // the fight's, not the game's.)
  // ...and one that takes its own time back for each prayer readied
  // (`on: 'prayer-ready'`, Alacrity) waits for them too: the wait is paid
  // back by the prayers it waits for. Pressed as soon as its cooldown came
  // back, Emsei's build of 2026-11-28 released 35 times in 200 s for 3
  // entries of the state, where on her rows 59 of 61 releases on
  // Crabgantua, and 43 of 44 on Cleodora, were of three prayers (the
  // counter laid or the state entered on each). (A replay presses it where
  // the rows did, held or not: see the ready test, `scheduled`.)
  const holdReady = new Map();
  const releasers = new Set(actives.filter((a) => a.releases).map((a) => a.prof.id));
  for (const r of stateBuffs?.routes ?? []) {
    const k = r.trigger?.every ? r.trigger?.readyPrayers?.n : null;
    const i = actives.findIndex((a) => a.prof.id === r.cast && a.releases);
    if (!(k > 1) || i < 0) continue;
    // (A reset its own entry hands it is no reason to wait where the press
    // spends its one charge after it all the same: `stEntered`.)
    if (!(stateBuffs.resets ?? []).some((rs) => rs.of === r.buff.status && rs.targets.includes(r.cast)
      && !(r.beforeSpend && rs.ownEntrySpent?.includes(r.cast) && actives[i].maxCharges <= 1))
      && !(rotation.cdMutations ?? []).some((m) => m.on === 'prayer-ready' && m.of === r.cast)) continue;
    const rows = new Set(triggers.filter((g) => g.on === 'parent' && g.parent === r.cast && g.window?.charges).map((g) => g.row));
    if (rows.size >= k) holdReady.set(i, Math.max(holdReady.get(i) ?? 0, k));
  }
  // Cooldown mutations: "reset Bonethrow when Tear crits". Resolved to the
  // active they mutate; one whose target is not in the rotation is inert.
  // A deterministic run played once thins the applications the way `put`
  // thins a proc dot - a 30%-per-combo reset fires once every ~3.3 combos,
  // never "30% of a reset"; the engine's deterministic run rolls the ones
  // that come at a chance over `giveBackFights` timelines instead (`rollKey`
  // names a mutation's own die there - its group's, where one roll serves a
  // group), and rolled runs roll.
  const cdMutations = (rotation.cdMutations ?? [])
    .map((m) => ({
      ...m, targetIdx: actives.findIndex((a) => a.prof.id === m.target), credit: 0,
      rollKey: m.group ?? `${m.host}>${m.target}:${m.on}:${m.of ?? ''}:${m.per ?? ''}:${m.kind}`,
    }))
    .filter((m) => m.targetIdx >= 0);
  // A WINDOW ON ANOTHER SKILL'S COOLDOWN (skills.mjs `cooldownWindowOf`, with
  // the reads and the rows): the host's press puts a status on the hero
  // `delay` seconds later, for `duration` seconds, and while it stands
  //   * a cooldown of a named skill that STARTS is the number that skill's
  //     own script answers (`overrides`) - the whole cooldown, Cooldown
  //     Reduction not applied to it, held for that cooldown as every latch of
  //     the fight is (`cdScaleOf`). It is asked when the cooldown starts, at
  //     the press's exec step, which is where this fight starts every clock;
  //   * a pool is paid `amount` every `every` seconds of it, the first one
  //     `every` after it goes up and the last at its end (`income`, on the
  //     fight's time-income clock: an addAtb from the status's script);
  //   * with the rune that asks for it, each press of the named skill adds a
  //     stack before its hit and the hit takes `per` a stack in its additive
  //     bracket, all of them gone with the window (`rampUp`).
  // The host's reset of the skill is a cooldown mutation like any other.
  const cdWindows = (rotation.cooldownWindows ?? []).map((w) => ({
    w,
    hostIdx: actives.findIndex((a) => a.prof.id === w.host),
    overrides: (w.overrides ?? []).map((o) => ({ ...o, idx: actives.findIndex((a) => a.prof.id === o.target) })).filter((o) => o.idx >= 0),
    income: w.income && pools.has(w.income.atb) ? w.income : null,
    rampIdx: w.rampUp ? actives.findIndex((a) => a.prof.id === w.rampUp.target) : -1,
    openAt: -Infinity, closeAt: -Infinity, stacks: 0,
    opens: 0, seconds: 0, paid: 0, presses: 0,
  })).filter((cw) => cw.hostIdx >= 0 && (cw.overrides.length || cw.income));
  // The cooldown a press of active `i` starts at `at` is answered with, or
  // null: the first open window that names it.
  const windowAnswer = (i, at) => {
    for (const cw of cdWindows) {
      if (!(at >= cw.openAt && at < cw.closeAt)) continue;
      for (const o of cw.overrides) if (o.idx === i) return o.seconds;
    }
    return null;
  };
  // A press that spends a pool and that a window's answer has made ready more
  // often than the pool fills: `holdSpender` (a number of points, a choice
  // `simulate` plays at every number) keeps it inside the window until the
  // pool holds that many, or its full bar if that is fewer.
  const holdFor = (i) => {
    const pr = actives[i].prof.poolRider, p = pools.get(pr.atb);
    return p ? Math.min(holdSpender, pr.full, p.max) : 0;
  };
  const holdable = new Set(cdWindows.flatMap((cw) => cw.overrides.map((o) => o.idx))
    .filter((i) => !!actives[i].prof.poolRider));
  // What `simulate` asks of a play to know whether a larger hold would play
  // it again decision for decision (`holdWatch`): the fewest points the pool
  // held wherever a held spender was weighed inside its window and let
  // through, and - for the play that holds nothing - whether a pause ever
  // found one ready there, which a play that holds wakes on.
  const holdSeen = spec.holdWatch ? { least: new Map(), woke: false } : null;

  // Statuses the fight puts up itself, rather than ones already averaged into
  // the sheet it started from.
  const timedIds = new Set(timedBuffs.map((b) => b.status));
  // How long each one actually lasts, which is NOT always what the buff object
  // reached by `applies.self` says. `timedBuffs` is the resolved list - the one
  // the engine has already extended for a build whose own script adds time back
  // while the status runs (Battle Fury) - and it is a DIFFERENT object from the
  // one the rotation entry carries, because the two are built under different
  // statusesOf keys. Reading the entry's own field is how an extension that was
  // computed correctly changed nothing at all.
  // Only the EXTENDED ones override. The two objects agree on duration in every
  // other case, and preferring the resolved list wholesale would quietly change
  // which of two copies wins wherever they ever disagreed for some other
  // reason - a much wider blast radius than this fix is entitled to.
  // `b.extended.to`, not `b.duration`: the engine no longer writes the
  // extension back onto the buff, because that object is cached across
  // evaluations and feeding it its own output compounded the duration on
  // every call.
  const timedDur = new Map(timedBuffs.filter((b) => b.extended).map((b) => [b.status, b.extended.to]));
  const lifeOf = (b) => {
    const d = timedDur.get(b.status) ?? b.duration;
    return d > 0 ? d : fight;
  };

  /**
   * What the next `lookahead` seconds are worth if you press `pick` now, then
   * fall back to plain priority order.
   *
   * This is where SimulationCraft and this model part company. SimC does no
   * search at all: it walks a human-authored Action Priority List top to bottom
   * and casts the first available entry, and its wiki says so outright - "there
   * is no lookahead or optimization of action orderings". That works because a
   * community writes and tunes the list per specialisation, with conditions
   * like `buff.x.up` and `debuff.y.remains` doing the sequencing by hand.
   *
   * Nobody writes those lists for this game, so the choice is between a greedy
   * order that cannot see a setup cast and a short rollout that can. A rollout
   * it is - bounded, deterministic, and cheap because the pricing cache is keyed
   * on state rather than on time.
   *
   * `pick = -1` means "swing instead", which is how holding a cooldown for a
   * window is expressed.
   */
  // The links of each chain of sub-skills by its root's index (`chainLinks`
  // in runOne, which sets this when the order is final), for the rollout.
  let rollChainLinks = new Map();
  // What the rollout asks of the bar at every step that the bar answers the
  // same way all fight, once the order is final: for each active, the
  // ultimates whose open window takes its slot, the parent a press handed its
  // parent's slot waits on, the recasts that block it, the links of its chain
  // (`rollChainLinks`, per run), and the mutations its press hands out as it
  // starts. The questions are the ones the loop asked of the lists each step,
  // in the same order; only the lists' own parts are worked out once.
  let rollBar = null;
  const rollBarOf = () => {
    if (!rollBar) {
      const atPress = new Map();
      for (const mu of cdMutations) if (mu.atPress) atPress.set(mu.host, [...(atPress.get(mu.host) ?? []), mu]);
      const some = (xs) => (xs.length ? xs : null);
      rollBar = {
        ultsOver: actives.map((a) => (ults.length && !a.ult
          ? some(ults.filter((u) => u.ult.slot === a.prof.type).map((u) => actives.indexOf(u))) : null)),
        parentOf: actives.map((a) => (a.recast?.after === 'parent'
          ? actives.findIndex((p) => !p.recast && p.prof.id === a.recast.of) : null)),
        blockedBy: actives.map((a) => (a.recast ? null
          : some(actives.flatMap((c, j) => (c.recast?.blocks && c.recast.of === a.prof.id ? [j] : []))))),
        atPress: actives.map((a) => atPress.get(a.prof.id) ?? null),
        links: null, linksOf: null,
      };
    }
    if (rollBar.links !== rollChainLinks) {
      rollBar.links = rollChainLinks;
      rollBar.linksOf = actives.map((_, i) => rollChainLinks.get(i) ?? null);
    }
    return rollBar;
  };
  // A rollout's cast in a state it has priced it in before is that price
  // again: `cast` keeps every price by its skill and its state's key for the
  // whole fight, and a state of the fight is one object for its statuses
  // (`stateOf`), so the rollout keeps the same answers by its own handles -
  // the state, and the active's index or the chain link's after them.
  const rollCasts = new Map();
  const castIn = (st, slot, prof) => {
    let row = rollCasts.get(st);
    if (!row) rollCasts.set(st, (row = []));
    return row[slot] ?? (row[slot] = cast(prof, st));
  };
  function rollout(pick, t0, state0, self0, foe0, live0, chainIdx0 = 0, timeCursors = null, memory0 = null, swingNow = -1) {
    const horizon = Math.min(t0 + lookahead, fight);
    const { ultsOver, parentOf, blockedBy, atPress, linksOf } = rollBarOf();
    // Cheap copies: the horizon is short and these are all small.
    const cd = state0.map((s) => ({ charges: s.charges, nextCharge: s.nextCharge, cdScale: s.cdScale ?? 1, useAt: s.useAt, owed: s.owed ?? 0 }));
    // A time no charge comes back before (`owe`): the step's recharge pass
    // runs only once the clock reaches it, as before it found nothing to do.
    let due = Infinity;
    const owe = (i) => { if (cd[i].charges < actives[i].maxCharges && cd[i].nextCharge < due) due = cd[i].nextCharge; };
    for (let i = 0; i < cd.length; i++) owe(i);
    // ...including the pools. Without them the rollout believes it can spend a
    // resource it does not have and scores a rotation nobody can play.
    const bank = new Map();
    for (const [k, p] of pools) bank.set(k, p.value);
    const affordable = (prof) => (prof.costs ?? []).every((c) => c.spendOnly || c.all || !bank.has(c.atb)
      || bank.get(c.atb) >= costOf(c, prof) - 1e-9);
    const spend = (prof) => {
      for (const c of prof.costs ?? []) {
        if (bank.has(c.atb)) bank.set(c.atb, c.all ? 0 : Math.max(0, bank.get(c.atb) - costOf(c, prof)));
      }
    };
    // The income's memory goes on from where the fight's stands, on a copy.
    const memory = memory0 ? cloneMemory(memory0) : new Map();
    const gain = (atb, amount) => {
      const p = pools.get(atb);
      if (!p || !(amount > 0)) return;
      bank.set(atb, Math.min(p.max, (bank.get(atb) ?? 0) + amount * p.factor));
    };
    const awardTo = (list, isSig, skillId, dealtBy = null) => {
      for (const g of list) {
        if (g.excludeSignature && isSig) continue;
        // (A gain behind a self-buff's life is left out of the estimate.)
        if (g.whileStatus) continue;
        gain(g.atb, g.amount * (g.chance ?? 1)
          * (g.distinct ? distinctAsks(g, kindOf(skillId), dealtBy, true).reduce((x, k) => x + distinctShare(memory, g, k, critChance), 0)
            : g.critGated ? critChance : 1));
      }
    };
    const self = new Map(self0), foe = new Map(foe0);
    let selfDue = Infinity, foeDue = Infinity, tickDue = Infinity;
    for (const e of self.values()) if (e < selfDue) selfDue = e;
    for (const e of foe.values()) if (e < foeDue) foeDue = e;
    const dotsUp = new Map();
    for (const [d, st] of live0) {
      dotsUp.set(d, {
        expires: st.expires, nextTick: st.nextTick, out: st.out, stacks: st.stacks ?? 1,
      });
      if (st.expires < tickDue) tickDue = st.expires;
      if (st.nextTick < tickDue) tickDue = st.nextTick;
    }
    // Income from the clock keeps arriving inside the horizon too - without it
    // the rollout judged a Rage-funded cast unaffordable that the real loop
    // would fund - and the chain continues from where the fight actually IS,
    // not from link 1: which swing comes next decides where the finisher lands.
    // (A window's clock stops at the window's end - `until`.)
    const cursors = timeCursors ? timeCursors.map((e) => ({ g: e.g, next: e.next, until: e.until ?? Infinity })) : null;
    // (Each of these passes keeps a time nothing in it happens before - the
    // next income, the first status to end, the next tick or end of a status
    // ticking - and runs only once the clock reaches it.)
    let clockDue = Infinity;
    if (cursors) for (const e of cursors) if (e.next < clockDue) clockDue = e.next;
    const advanceClock = (until) => {
      if (!cursors || until < clockDue) return;
      clockDue = Infinity;
      for (const e of cursors) {
        while (e.next <= until && e.next <= e.until) { gain(e.g.atb, e.g.amount); e.next += e.g.every; }
        if (e.next < clockDue) clockDue = e.next;
      }
    };

    let t = t0, total = 0, idx = chainIdx0, first = true;
    // (`open`: a key whose charge is in and whose window stands.)
    const open = (j) => cd[j].charges > 0 && t < state0[j].openUntil;
    // The lookahead runs the same one-clock rule as the fight. It used to
    // assume any cast reset the chain, which made a setup cast look free.
    // (Short of the banks: it keeps none, so a press that spends one - Flower
    // Spiral's petals, Expulse's orbs - holds here only its own time, without
    // the petals' or the recast's that the fight bills, and is worth here what
    // it deals without them. Billing the holds alone on its first press moved
    // a bare Thornlace Priest +0.7%, a bare Thornlace Rogue -1.1%, a bare Book
    // of Mi'Mizan Mage not at all, and no default build: no direction.)
    let lastSwingEnd = t0;
    let dirty = true, st = null;
    // ...and the crowd control on the foe, which its own presses add to.
    const ccw = ccOf ? ccWins.filter((w) => w.until > t0) : null;
    const at = () => {
      if (t >= selfDue) {
        selfDue = Infinity;
        for (const [b, e] of self) if (e <= t) { self.delete(b); dirty = true; } else if (e < selfDue) selfDue = e;
      }
      if (t >= foeDue) {
        foeDue = Infinity;
        for (const [d, e] of foe) if (e <= t) { foe.delete(d); dirty = true; } else if (e < foeDue) foeDue = e;
      }
      const c = ccOver(ccw, t);
      if (dirty) { st = stateOfUp(self, foe, c); dirty = false; } else if (c) st = ccState(st, c);
      return st;
    };
    // A status gated on a count of ready prayers is left out of the rollout:
    // it does not follow which prayers are ready (it fires no rider at all),
    // so it cannot say whether the press would hand the status out.
    const putUp = (applies) => {
      for (const b of applies?.self ?? []) {
        if (timedIds.has(b.status) && readyAllows(b, null)) {
          const e = t + lifeOf(b);
          self.set(b, e); dirty = true;
          if (e < selfDue) selfDue = e;
        }
      }
      for (const d of applies?.target ?? []) {
        if (!readyAllows(d, null)) continue;
        const e = t + (d.duration > 0 ? d.duration : fight);
        foe.set(d, e); dirty = true;
        if (e < foeDue) foeDue = e;
      }
    };
    // Everything already ticking keeps ticking, at the value it snapshot.
    const tick = (until) => {
      if (until < tickDue) return;
      tickDue = Infinity;
      for (const [d, s] of dotsUp) {
        const k = d.scaleByStacks ? s.stacks : 1;
        while (s.nextTick <= Math.min(until, s.expires)) {
          total += worth(s.out.damage * k, s.out.heal * k, 0);
          s.nextTick += d.tick;
        }
        if (s.expires <= until) dotsUp.delete(d);
        else {
          if (s.expires < tickDue) tickDue = s.expires;
          if (s.nextTick < tickDue) tickDue = s.nextTick;
        }
      }
    };
    const startDots = (skillId) => {
      for (const d of onCast.get(skillId) ?? []) {
        // (a status behind a use count is not worth anything a rollout this
        // short can promise)
        if (d.trigger?.uses) continue;
        const out = dotOutput(d, st ?? at());
        const e = t + (Number.isFinite(d.duration) ? d.duration : fight);
        const cur = dotsUp.get(d);
        if (cur) {
          cur.expires = e;
          cur.out = out;
          cur.stacks = Math.min(d.stacks ?? 1, (cur.stacks ?? 1) + 1);
        } else {
          const next = t + d.tick;
          dotsUp.set(d, { expires: e, nextTick: next, out, stacks: 1 });
          if (next < tickDue) tickDue = next;
        }
        if (e < tickDue) tickDue = e;
      }
    };

    while (t < horizon) {
      at();
      let chose = -1;
      if (first && pick >= 0) chose = pick;
      else if (!(first && pick < 0)) {
        for (let i = 0; i < actives.length; i++) {
          if (cd[i].charges <= 0) continue;
          const ai = actives[i];
          // (An ultimate only inside the window its status opened, and the
          // slot it takes answering with it meanwhile - the fight's own rules.)
          if (ai.ult && !(t < state0[i].openUntil)) continue;
          if (ultsOver[i]?.some(open)) continue;
          // (A link of a chain of sub-skills only inside the window the fight
          // has open, once, and its root's key answering with it meanwhile.)
          if (ai.recast?.sub && !(t < state0[i].openUntil)) continue;
          if (ai.recast?.uses > 1 && t < (cd[i].useAt ?? -Infinity)) continue;
          if (linksOf[i]?.some(open)) continue;
          // (A press a status hands its parent's slot: inside its window,
          // once the parent's cooldown is back, the parent off the bar
          // meanwhile - `slotHandOf`, the fight's own rules.)
          const pi = parentOf[i];
          if (pi !== null && (pi < 0 || !(cd[pi].charges > 0) || !(t < state0[i].openUntil))) continue;
          if (blockedBy[i]?.some(open)) continue;
          if (t + ai.occupancy > horizon) continue;
          if (!affordable(ai.prof)) continue;
          chose = i; break;
        }
      }
      first = false;

      if (chose >= 0) {
        const a = actives[chose];
        // (Its throws spaced as the fight spaces them: `pressHold`.)
        const held = pressHold(a, cdScaleOf(st));
        if (!a.poolGated) {
          // (Latched against what the rollout itself has up - `cdScaleOf` -
          // or answered by a window the fight has open: `windowAnswer`. A
          // window the rollout's own press would open is not opened in it.)
          const ans = windowAnswer(chose, t + a.execOffset);
          const scale = ans != null && a.cooldown > 0 ? ans / a.cooldown : cdScaleOf(st);
          if (cd[chose].charges === a.maxCharges) {
            cd[chose].nextCharge = t + a.execOffset + scaledCooldown(a, scale);
          } else {
            cd[chose].nextCharge = relatch(cd[chose].nextCharge, t, cd[chose].cdScale ?? 1, scale);
          }
          cd[chose].cdScale = scale;
          cd[chose].charges--;
          // (A chain's link has no clock to come back on: once a window.)
          if (a.recast?.uses > 1) { cd[chose].useAt = t + (a.recast.useCooldown ?? 0) * cooldownMult * scale; cd[chose].nextCharge = Infinity; }
          else if (a.recast?.sub) { cd[chose].charges = 0; cd[chose].nextCharge = Infinity; }
          owe(chose);
        }
        // (What the press itself hands the other cooldowns as it starts -
        // `atPress`: Chrono Reset's charge back to every weapon skill - is
        // what it is worth here, as in the fight.)
        for (const mu of atPress[chose] ?? []) {
          if (cd[mu.targetIdx].charges >= actives[mu.targetIdx].maxCharges) continue;
          if (mu.kind === 'reset') resetClock(cd[mu.targetIdx], actives[mu.targetIdx].maxCharges, t); else cd[mu.targetIdx].nextCharge -= mu.seconds;
          owe(mu.targetIdx);
        }
        // (What it finds in a pool it empties, before it empties it.)
        const found = poolHeldBy(a.prof, (atb) => bank.get(atb));
        spend(a.prof);
        // (Read at its own hits, and its own control opened after it.)
        const hitAt = t + (a.execOffset ?? 0);
        const pst = ccw ? ccState(st, ccOverHits(ccw, t, a.execOffset ?? 0, a.prof.hitTimes)) : st;
        const out = found && found.add !== 0 ? cast(a.prof, pst, { add: found.add }) : castIn(pst, chose, a.prof);
        if (ccw) ccw.push(...ccWindowsOf(a.prof.id, hitAt, 1, t));
        // (A press worth the shots it hands its sub-skill is worth them here
        // too: `shotsPer`, as the fight prices it.)
        const sk = shotsPer.get(a.prof.id)?.perPress ?? 1;
        total += worth(out.damage * sk, out.heal * sk, out.shield * sk);
        for (const g of out.gains ?? []) gain(g.atb, g.amount);
        if (hasIncome) {
          const isSig = a.prof.type === 'SignatureSkill';
          if (weaponSkillIds.has(a.prof.id)) awardTo(income['weapon-skill'], isSig, a.prof.id, a.prof.dealtBy ?? null);
          awardTo(onCastGain.get(a.prof.id) ?? [], isSig, a.prof.id);
        }
        putUp(a.applies);
        startDots(a.prof.id);
        if (castSwingLink >= 0 && castSwingIds.has(a.prof.id)) swingNow = castSwingLink;
        const end = Math.min(t + held, horizon);
        tick(end); advanceClock(end);
        t = end;
      } else if (chain.length) {
        // (The finisher a status made the next swing, `swRepl`: that one first.)
        if (swingNow >= 0) { idx = swingNow; swingNow = -1; } else if (chainResets && t - lastSwingEnd > comboWindow) idx = 0;
        const li = idx++ % chain.length;
        const link = chain[li];
        const hitAt = t + Math.min(link.prof.execOffset ?? 0, link.occupancy);
        const out = castIn(ccw ? ccState(st, ccOver(ccw, hitAt)) : st, actives.length + li, link.prof);
        if (ccw) ccw.push(...ccWindowsOf(link.prof.id, hitAt, 1, t));
        total += worth(out.damage, out.heal, out.shield);
        for (const g of out.gains ?? []) gain(g.atb, g.amount);
        if (hasIncome) awardTo(link.prof.isCombo ? income.combo : income.attack, false, link.prof.id);
        putUp(link.applies);
        startDots(link.prof.id);
        const end = Math.min(t + link.occupancy, horizon);
        tick(end); advanceClock(end);
        t = end;
        lastSwingEnd = end;
      } else {
        tick(horizon); advanceClock(horizon);
        break;
      }
      if (t >= due) {
        due = Infinity;
        for (let i = 0; i < actives.length; i++) {
          while (cd[i].charges < actives[i].maxCharges && cd[i].nextCharge <= t) {
            cd[i].charges++;
            cd[i].nextCharge += rechargeStep(cd[i], scaledCooldown(actives[i], cd[i].cdScale ?? 1));
          }
          owe(i);
        }
      }
    }
    tick(horizon);
    return total;
  }

  // --- A WINDOW ON THE HERO THAT THE TALENTS OPEN (skills.mjs `selfWindowOf`)
  //
  // Enraged is the one (the Warrior's Enrage tree). The fight holds it as a
  // window on the hero: put up by the events its appliers name, put back to
  // its row's life by a second application while it stands, stretched by its
  // extenders, and gone when its time runs out. While it stands it is a
  // status in the state every cast is priced against (`swObj`, which carries
  // the affixes of the statuses its companions hold with it, and beside it
  // the pair Combat Science's sort puts up, `swBest`), the swing rider it
  // gates is paid (`chainStrike`) and so are its companions' (`swSwing`,
  // `swProcProf`), its own loop pays its Rage, its gains are paid, and its
  // proc rolls on every damage instance of a base attack. The proc's stacks
  // are counted, and the named skill's use at the cap spends them on the
  // area its script starts.
  //
  // THE SERVER'S HALF IS NOT READ, AND THE CAPTURE HOLDS IT. addStatus,
  // Status.refresh@12255 and Status.extendDuration@12251 are server-only stubs
  // on this client. MEASURED 2026-11-27 (Emsai, 23 lives of it in one sitting,
  // 45 refreshes): every refresh row reads `dur` = the time it had stood + 5
  // (within 0.06 s) - a second application puts the remaining time back to
  // the row's 5 s - and every life ended 5 s after its last application plus
  // 0.15 s for each finisher used and each Slam Fury stack received since
  // (within -0.04..+0.05 s, up to nine stretches in one life): a stretch is
  // its vars.dur1, and none was capped. Whether an application cuts a longer
  // remaining time back to 5 s, no row says (none stood longer than 5 s when
  // it came); the fight keeps the longer, the reading Status.refresh had on
  // the 2026-08-11 build. Its loop step paid its first point 1 ms after each
  // status_on row and then one every 1.007 s on average, through refreshes,
  // so the fight pays one at the application and one every `every` after it
  // while the window stands. And 131 Slam steps were played on 374
  // base-attack hits under it with Two-handed Master's status up: 0.350, the
  // row's 0.25 and the status's 0.10 (on 74 such hits with GM_Winter, 26).
  //
  // ROLLED ON THE TIMELINES' DIE (`back`, "THE APPLICATIONS LANDED ON A
  // ROLL"): each roll its scripts make - the proc on each damage instance,
  // Rapid Assault's on each later Raging Smash, Flurry of Fury's Rage on each
  // stack - is a coin there, so a timeline is one run of the window, and the
  // figure is their mean. Played once with no die, it thins each roll on a
  // running credit like `put`.
  const swSpec = rotation.selfWindow?.duration > 0 ? rotation.selfWindow : null;
  const swObj = swSpec ? {
    status: swSpec.status, name: swSpec.name, from: swSpec.appliers?.[0]?.from ?? null,
    affixes: swSpec.affixes ?? [], stacks: 1, duration: swSpec.duration,
  } : null;
  const swProc = swSpec?.proc?.prof ? swSpec.proc : null;
  // What a companion held with it writes on the proc's own hits (Two-handed
  // Master's `hit.critDmgMult += vars.damage` on Slam, One-handed Master's
  // crit chance): a rider of the hit like any its row carries (`runeDamage`,
  // priced at the hit's crit and damage brackets in damage.mjs). The proc
  // plays only while the window stands, and the companion stands with it.
  const swProcProf = swProc?.riders?.length
    ? { ...swProc.prof, runeDamage: [...(swProc.prof.runeDamage ?? []), ...swProc.riders.map((r) => ({ field: r.field, amount: r.amount, from: r.from }))] }
    : swProc?.prof ?? null;
  // ...and what one writes on every link of the chain while it stands
  // (One-handed Master): a crit chance, or a damage share into the swing's
  // one bracket, at the swing's hit.
  const swSwing = (swSpec?.swingRiders ?? []).filter((r) => r.field === 'critChance' || r.field === 'dmgMult');
  // COMBAT SCIENCE'S PAIR (`swBest`, skills.mjs reads its sort and engine.mjs
  // the primaries of the weapons its comparator asks about): one status of a
  // set, the one the script's sort leaves first, put up at every application
  // and gone with the window. Each pair is one object on the hero, so a state
  // under one is priced apart from a state under another.
  const swBest = (swSpec?.best ?? []).map((c) => ({
    c, objs: new Map(c.best.pairs.map((p) => [p, { status: p.status, name: p.status, from: c.from, affixes: p.affixes, stacks: 1, duration: swSpec.duration }])),
  }));
  // Its damage lines, booked as a trigger's are.
  const swProcLine = swProc ? { prof: swProcProf, source: swProc.from, fires: 0, damage: 0, heal: 0, shield: 0, hits: 0, split: null } : null;
  // The spend: a row of its own (build 26954612's Slam area), or a step of
  // the proc's own row (build 27062809's empowered Slam) - a hit of that row,
  // which takes what a companion writes on the row's hits as the proc does.
  const swSpendProf = swProc?.spend?.prof && swProc.spend.step && swProc.riders?.length
    ? { ...swProc.spend.prof, runeDamage: [...(swProc.spend.prof.runeDamage ?? []), ...swProc.riders.map((r) => ({ field: r.field, amount: r.amount, from: r.from }))] }
    : swProc?.spend?.prof ?? null;
  const swSpendLine = swSpendProf
    ? { prof: swSpendProf, source: swProc.from, fires: 0, damage: 0, heal: 0, shield: 0, hits: 0, split: null } : null;
  const swLines = [swProcLine, swSpendLine].filter(Boolean);
  // The finisher's banks a named cast arms (Unbroken Streak), and the
  // cooldown handed back every so many points spent (Combat Focus).
  const finisherBanks = rotation.finisherBanks ?? [];
  const prayerBanks = rotation.prayerBanks ?? [];
  const spendBanks = (rotation.spendBanks ?? []).filter((b) => pools.has(b.atb));

  // A CAST A RECORDED PRESS CANCELS. A use of anything but a base attack
  // interrupts a running skill whose cast may be cancelled, whoever's row
  // authors what (damage.mjs `castCancelOf`: the cast step running, 0.25 s
  // into it and 0.25 s from its end, Skill.canCastCancel), and the skill
  // stops there: its steps still to come are never started, and a loop
  // that ends with the skill ticks no more. So a replayed cast ends at the
  // first recorded press inside its window that goes off (`policy.ahead`),
  // and what it deals is what it reached by then (`cutProf`). That press may
  // be one the fight does not play (a dodge, a block: the rows say it was
  // made); one of a skill the fight plays goes off where the fight would
  // take it then - ready, owed a reset (`pendingReset`) or within what its
  // rolls could have handed back (`slackOn`). One that would be refused
  // cancels nothing, and the next is asked. A base attack never cancels
  // (`chainIds`). MEASURED on Emsay's Reblochonk window of 2026-12-03 (build
  // 27121859): the model held her in Blazing Beam its whole 3.25 s, 67 of
  // her 434 replayed presses went off more than 0.3 s late (45 of them held
  // by a Beam), and a Pyroclasm reset that came while the late press had
  // not yet spent its charge was lost.
  const chainIds = new Set(chain.map((l) => l.prof.id));
  // ...and what such a cast keeps: of each damage effect the share of its
  // step's hits that landed by the cut (`hitTimes`, each with the step it
  // lands from), the rest priced away the way a rider folded in at a chance
  // is (skills.mjs `foldRider`: the effect's base and ratios, and its events,
  // at that share). An effect whose step lands nothing by the cut is gone
  // (Blazing Beam's Blast, on CastEnd); one whose hits the profile does not
  // time is kept whole. One copy per profile and share, so the pricing cache
  // (keyed on the profile) keeps one entry each.
  const cutMemo = new Map();
  const cutProf = (prof, at, exec) => {
    const ht = prof.hitTimes ?? [];
    const share = new Map();
    for (const h of ht) {
      if (h.step == null) continue;
      const sh = share.get(h.step) ?? { n: 0, k: 0 };
      sh.n++;
      if ((h.at ?? exec) <= at + 1e-9) sh.k++;
      share.set(h.step, sh);
    }
    const key = [...share].map(([st, sh]) => `${st}:${sh.k}/${sh.n}`).join(',');
    let byKey = cutMemo.get(prof);
    if (!byKey) cutMemo.set(prof, (byKey = new Map()));
    let cut = byKey.get(key);
    if (cut) return cut;
    const effects = [];
    for (const e of prof.effects ?? []) {
      const sh = e.kind === 'Damage' ? share.get(e.stepAt) : null;
      if (!sh || sh.k === sh.n) { effects.push(e); continue; }
      if (!sh.k) continue;
      const f = sh.k / sh.n;
      effects.push({
        ...e, baseVal: (e.baseVal ?? 0) * f,
        scaling: (e.scaling ?? []).map((sc) => ({ ...sc, ratio: (sc.ratio ?? 0) * f })),
        eventShare: (e.eventShare ?? 1) * f,
      });
    }
    cut = { ...prof, effects, hitTimes: ht.filter((h) => (h.at ?? exec) <= at + 1e-9) };
    byKey.set(key, cut);
    return cut;
  };

  // THE OBJECT A COUNT OF STACKS IS HELD AS, MADE ONCE A FIGHT. A stack the
  // fight counts stands in its state as one object per count (`stackSync`'s
  // deficit of a stack on the hero, `foeStacks`' count of one on the foe, a
  // rolled debuff's share: `foeRollSync`), and each is its status and that
  // count and nothing else - nothing writes to one once it is made. Made
  // afresh by every timeline, the same count was a new object in each, the
  // states they stand in (`stateOf`, kept by the objects in them) were never
  // found again from one timeline to the next, and a fight over 512 timelines
  // built and kept each of its states 512 times over: 53,065 states built for
  // 1,909 different ones on the level-35 Rogue over 8 timelines, and
  // gigabytes of them over 512. Kept here they are the same objects in every
  // timeline, and a state is built the first time the fight comes to it.
  const stackObjs = stackBuffs.map(() => new Map());   // per stack on the hero: deficit -> object
  const foeStackObjs = [];                             // per stacking debuff: [count] -> object
  const foeRollObjs = new Map();                       // per rolled debuff: share -> object
  // (...and the object a status of the bank stands as, `bkObj` and
  // `bkFoeSet`: one per plan row it was made from. A timeline still holds, by
  // status, the one made from the first row it met with it.)
  const bankObjs = new Map(), bankFoeObjs = new Map();

  // `back`: in a deterministic fight played over several timelines, the die
  // its cooldowns handed back on a roll are rolled on (`giveBackDie`), and
  // nothing else; null hands them out on the credit.
  function runOne(rand, back = null) {
    // Crit is a die like any other, and until this it was the one die the
    // repeated fight did not throw: procs rolled, the ±10% swing band rolled,
    // and crit stayed at its expectation - so a build whose entire damage
    // profile is "did the crit land" reported a spread of essentially zero.
    // `rollCrit` re-rolls one cast's crits without disturbing its mean, so the
    // deterministic answer is untouched and only the SPREAD changes.
    //
    // The pricing cache in damage.mjs is keyed on state, so the roll has to
    // happen here rather than inside `cast` - a cached roll is the same roll
    // every time, which is how a die stops being one.
    //
    // On a timeline the share of a hit that crit is rolled there too, on the
    // timelines' die, and only where a pool a crit feeds eats it (`critFed`,
    // "THE POOLS A CRIT FEEDS" in `runFight`): the hit's damage stays at its
    // expectation, and the crit share rolled is all a pool reads of it.
    const critFeedDie = () => back('crit-feed');
    const priced = rand && rollCrit
      ? (prof, st, xr, life) => rollCrit(cast(prof, st, xr, life), rand)
      : back && rollCrit && critFed.length ? (prof, st, xr, life) => {
        const o = cast(prof, st, xr, life);
        if (!o?.critRoll) return o;
        // (`rollCrit.shares`: the two crit shares of the same roll, without
        // the copy of the hit `rollCrit` makes around them.)
        const r = rollCrit.shares ? rollCrit.shares(o, critFeedDie) ?? o : rollCrit(o, critFeedDie);
        return { ...o, critPhysical: r.critPhysical, critMagic: r.critMagic };
      } : cast;
    // THE CONTEXT A STATUS WENT UP IN (damage.mjs `contextOfStep`): what its
    // own steps hit with keeps the bracket and the die that stood as it went
    // up, through every refresh. The statuses of the hero's that stood then,
    // by status: set where one that was down goes up (`wentUp`).
    const lifeSelf = new Map();
    const hit = (prof, st, xr) => priced(prof, st, xr, lifeSelf.get(prof.id) ?? null);
    const wentUp = (id, at) => lifeSelf.set(id, refresh(at).self);
    // An authored order that keeps its own place - a recorded press sequence
    // has a cursor - starts over with every fight (`policy.reset`). One
    // evaluation plays the fight more than once: each roll here, and a whole
    // second pass in engine.mjs when a conduit buff or the crowd-control gate
    // is closed on the first one's schedule. A schedule left where the
    // previous fight ended is a spent one, and the fight that was RETURNED
    // pressed nothing: `verify --replay` printed every pressed line of the
    // 2026-10-13 Warrior's rotation as MISSING, beside "45/48 presses
    // replayed" - the count of the pass that was thrown away.
    if (policy?.reset) policy.reset();
    if (policy?.resetSwings) policy.resetSwings();
    for (const a of actives) { a.casts = 0; a.hits = 0; a.damage = 0; a.heal = 0; a.shield = 0; a.instantCasts = 0; a.instantSaved = 0; a.poolPresses = 0; a.poolHeld = 0; a.split = null; }
    for (const a of actives) { a.heldPast = 0; a.reHits = 0; a.latched = 0; }
    for (const L of boltLines) { L.damage = 0; L.hits = 0; L.fires = 0; L.split = null; L.stats = { applied: 0, refreshed: 0, capProcs: 0, restarts: 0, stackSum: 0, by: {} }; }
    for (const d of dots) { d.damage = 0; d.heal = 0; d.ticks = 0; d.lives = 0; d.unreached = 0; d.credit = 0; d.split = null; d.splitUnknown = false; }
    for (const w of dotChannels) w.credit = 0;
    for (const g of triggers) {
      g.fires = 0; g.damage = 0; g.heal = 0; g.shield = 0; g.nextReady = 0; g.spentAt = -Infinity; g.split = null;
      g.openUntil = -Infinity; g.openSeconds = 0; g.refreshCredit = 0; g.reappliedAt = -Infinity;
      g.lastKind = null; g.markKind = null; g.markAt = -Infinity; g.linkUntil = -Infinity;
    }
    for (const mu of cdMutations) { mu.credit = 0; mu.bank = 0; mu.markUntil = -Infinity; mu.instantUntil = -Infinity; }
    for (const cw of cdWindows) { cw.openAt = -Infinity; cw.closeAt = -Infinity; cw.stacks = 0; cw.opens = 0; cw.seconds = 0; cw.paid = 0; cw.presses = 0; }
    landingTally = new Map();
    for (const p of poolDots) {
      p.fed = 0; p.damage = 0; p.heal = 0; p.ticks = 0; p.expires = -1; p.nextTick = 0;
      p.owed = 0; p.paid = 0; p.perTick = 0; p.ctx = 1; p.ctxB = 1;
      p.paidHit = 0; p.paidB = 0; p.paidLive = 0; p.fedHit = 0; p.fedB = 0; p.fedLive = 0;
    }

    // Which entry is whose second press, by index, now that the order is final.
    const recastChild = new Map(), recastParent = new Map();
    // ...and, for a link of a chain of sub-skills (`recast.sub`, skills.mjs
    // subRecastChainOf), the press that opens it may be a link itself, and
    // the row whose key they all answer is the chain's root: that row is not
    // pressed while a link of its chain stands open (`chainOpen`) - the key
    // presses the link (getOverrideSkill asks the link's status first).
    const chainRoot = new Map();
    actives.forEach((a, i) => {
      if (!a.recast) return;
      const pi = actives.findIndex((p, j) => j !== i && (a.recast.sub || !p.recast) && p.prof.id === a.recast.of);
      if (pi >= 0) { recastChild.set(pi, i); recastParent.set(i, pi); }
      if (a.recast.sub) {
        const ri = actives.findIndex((p) => !p.recast && p.prof.id === a.recast.parent);
        if (ri >= 0) chainRoot.set(i, ri);
      }
    });
    const chainLinks = new Map();
    for (const [i, ri] of chainRoot) chainLinks.set(ri, [...(chainLinks.get(ri) ?? []), i]);
    rollChainLinks = chainLinks;
    // A skill opens the fight with its full bank of charges - that is exactly
    // what a charge is - and regains one per cooldown thereafter. A recast
    // opens with none: only its first press hands it one. (`slack`: the
    // seconds the rolls landed on its running cooldown could still have
    // handed it, for a replay to read off its next press - `slackOn`.)
    const state = actives.map((a) => (a.recast || a.ult
      ? { charges: 0, nextCharge: Infinity, openUntil: -Infinity }
      : { charges: a.maxCharges, nextCharge: a.cooldown, slack: 0 }));
    // A parent whose slot a status hands to its sub-skill (`slotHandOf`) is
    // off the bar while that status stands; the status is laid by the
    // parent's hit once a counter of `every` presses fills, inside the
    // counter's life (`handCount`: its stacks, and when they lapse).
    const handHeld = (i, at) => {
      const ci = recastChild.get(i);
      return ci != null && !!actives[ci].recast?.blocks && state[ci].charges > 0 && at < state[ci].openUntil;
    };
    const handCount = new Map();
    const live = new Map();   // dot -> { expires, nextTick, out }
    const upSelf = new Map(); // buff -> expires
    const upFoe = new Map();  // debuff -> expires
    // The crowd control on the foe, one window per landing (see "CROWD
    // CONTROL ON THE FOE"): `ccWins` holds those still to end, `ccLog`
    // every one the fight opened, for what the run reports of them.
    ccWins = [];
    const ccLog = [];
    let ccEdge = Infinity, ccStale = false;
    const ccLand = (id, at, p = 1, press = null, instant = false) => {
      if (!ccOf) return;
      const ws = ccWindowsOf(id, at, p, press, instant);
      if (!ws.length) return;
      ccWins.push(...ws);
      ccLog.push(...ws);
      ccStale = true;
    };
    const ccAt = (h) => ccOver(ccWins, h);
    // ...and, per entry, how many of its presses or swings were priced and
    // how much control stood at their hits (the expected number under any of
    // it, and under each type) - what the run reports beside the windows.
    const ccHits = new Map();
    // ...and how often a control that waits on another (`ccIfOnFoe`) found it.
    const ccIfTally = new Map();
    const ccCount = (id, c) => {
      if (!ccOf || !c) return;
      let e = ccHits.get(id);
      if (!e) ccHits.set(id, (e = { hits: 0, any: 0, byType: {} }));
      e.hits++;
      e.any += c.any;
      for (const ty in c.types) e.byType[ty] = (e.byType[ty] ?? 0) + c.types[ty];
    };
    // How many times a returning weapon-skill charge extended a status
    // (`extendOn`), by status - for the build's report.
    const chargeExtends = new Map();
    // What entering a state handed back, by the node that hands it (`stEntered`):
    // the entries, and how many of them found a cooldown to give.
    const stateResets = new Map();
    // ...and how often a combo finisher lengthened one (`stateBuffs.extends`).
    const stateExtends = new Map();
    // What a press handed the other cooldowns as it started (`atPress`), and
    // what a conduit trigger handed back (`on: 'conduit'`), by host.
    const pressGiven = new Map();
    const noteGiven = (mu) => {
      const pg = pressGiven.get(mu.host) ?? { charges: 0, seconds: 0, conduit: 0 };
      if (mu.on === 'conduit') pg.conduit += mu.kind === 'reset' ? 0 : mu.seconds;
      else if (mu.kind === 'reset') pg.charges++;
      else pg.seconds += mu.seconds;
      pressGiven.set(mu.host, pg);
    };
    // A PRAYER READIED (`on: 'prayer-ready'`, skills.mjs `prayerReadyGiftOf`:
    // Alacrity). A prayer a releaser fires is held as a window its own
    // condition opens, counted (`charges`) and spent when released; one that
    // opens while it was not open is a prayer readied, and the releaser's
    // cooldown takes the time back - nothing where it is not running.
    const readyGifts = cdMutations.filter((m) => m.on === 'prayer-ready');
    const openNow = (g, at) => at < g.openUntil && (!g.window?.charges || g.left > 0);
    const prayerReadied = (g, at, was) => {
      if (!was) wentUp(g.prof.id, at);
      if (was || !readyGifts.length || g.on !== 'parent' || !g.window?.charges) return;
      for (const mu of readyGifts) {
        if (mu.of !== g.parent) continue;
        const stT = state[mu.targetIdx];
        if (stT.charges >= actives[mu.targetIdx].maxCharges) continue;   // nothing to give back
        noteGiven(mu);
        stT.nextCharge -= mu.seconds;
      }
    };
    // ...and A PRAYER RELEASED (`on: 'prayer-release'`, skills.mjs: Surge of
    // Faith): a releaser's press starts each prayer it finds ready, and each
    // start hands the time back - once a prayer, at the press
    // (`prayersReleased`, with the press's `readyNow`).
    const releaseGifts = cdMutations.filter((m) => m.on === 'prayer-release');
    const prayersReleased = (n) => {
      if (!(n > 0)) return;
      for (const mu of releaseGifts) {
        const stT = state[mu.targetIdx];
        if (stT.charges >= actives[mu.targetIdx].maxCharges) continue;   // nothing to give back
        for (let k = 0; k < n; k++) noteGiven(mu);
        stT.nextCharge -= mu.seconds * mu.chance * n;
      }
    };
    // THE ULTIMATES' COUNTERS (`ults`), kept in the fight from a cold start.
    // Hysteria's is GS_Nova_Passive.onInflictDamage: a stack on each non-DoT
    // Physical damage instance while the proc is NOT up, and at maxStacks the
    // stacks go and the proc comes - in the same call, so the rest of a
    // press's hits land under the proc (`ultArm`) - counted, as before, on
    // the hits of presses and swings (triggered steps and conduits left out:
    // a floor).
    // The Censer's is its passive's onRegUpdate: a cloud every vars.time
    // seconds of combat, absorbed (a stack) on walking into it while the proc
    // is not up - the stated share of them (`pickupShare`), each the moment it
    // lands. A full counter arms the ultimate for the proc's life; its use
    // stops the proc (and the counting starts again), and a window that runs
    // out unpressed is lost.
    // (In a replay whose log holds the hero's own status rows, the proc's
    // rows arm it and end it, and neither counter does: `fedUlts`.)
    const ultIdx = ults.map((u) => actives.indexOf(u));
    const ultSt = ults.map((u) => ({ count: 0, nextDrop: u.ult.on === 'timer' ? (u.ult.drop?.every ?? Infinity) : Infinity, arms: 0, lost: 0, events: 0, taken: 0 }));
    const ultArmed = (k, at) => state[ultIdx[k]].charges > 0 && at < state[ultIdx[k]].openUntil;
    const ultArm = (k, at) => {
      const s = state[ultIdx[k]];
      s.charges = 1;
      s.openUntil = at + ults[k].ult.window;
      // (The hits of the arming event past the cap are nobody's: the call
      // that fills the counter converts it, and every later hit lands under
      // the proc, which stacks nothing - GS_Nova_Passive.onInflictDamage adds
      // a stack only while `!hasStatus(owner, UltProc)`. So a press of
      // fourteen hits that fills it on its third leaves eleven uncounted.
      // Only what is under one hit carries: the fight's counts are
      // expectations, a stack is one damage instance in game.)
      const over = Math.max(0, ultSt[k].count - ults[k].ult.cap);
      const keep = Math.max(0, over - Math.floor(over + 1e-9));
      ultSt[k].events -= ults[k].ult.on === 'timer' ? 0 : over - keep;
      ultSt[k].taken -= over - keep;
      ultSt[k].count = keep;
      ultSt[k].arms++;
    };
    const ultFeed = (n, at) => {
      for (let k = 0; k < ults.length; k++) {
        if (ults[k].ult.on !== 'physicalHit' || !(n > 0) || fedUlts.has(k) || ultArmed(k, at)) continue;
        ultSt[k].events += n;
        ultSt[k].count += n;
        ultSt[k].taken += n;
        if (ultSt[k].count >= ults[k].ult.cap - 1e-9) ultArm(k, at);
      }
    };
    const ultClock = (until) => {
      for (let k = 0; k < ults.length; k++) {
        const u = ults[k].ult, s = ultSt[k];
        if (u.on !== 'timer' || fedUlts.has(k)) continue;
        for (; s.nextDrop <= until; s.nextDrop += u.drop.every) {
          s.events++;
          if (ultArmed(k, s.nextDrop) && u.drop.heldWhileArmed) continue;
          const got = rand ? (rand() < pickupShare ? 1 : 0) : pickupShare;
          s.count += got;
          s.taken += got;
          if (s.count >= u.cap - 1e-9) ultArm(k, s.nextDrop);
        }
      }
    };
    let t = 0;
    let chainIndex = 0;
    // A NEXT SWING THAT IS THE FINISHER (skills.mjs `swingReplaceOf`): a
    // status that stands, at its cap of stacks, until a finisher starts - laid
    // by a state's entry (`stateBuffs.swings`: Miraculous Surge) or by a
    // rider's mark (`rule.mark.swing`: Lightning Speed, a stack for each Storm
    // Mark laid where none stood and each spent), or by a cast at its hit
    // (`stateBuffs.swings` with `casts`: Hunter Net). While one stands full the
    // chain's next link is its finisher wherever the chain was, and however
    // long ago the last swing ended; the finisher ends every one that stands,
    // and the chain goes on from its first link, as after any finisher.
    const swRepl = [
      ...(stateBuffs?.swings ?? []),
      ...triggers.filter((g) => g.rule?.mark?.swing ?? g.rule?.link?.free).map((g) => ({ ...(g.rule.mark?.swing ?? g.rule.link.free), rider: g, from: g.prof.id })),
    ].map((r) => ({ r, stacks: 0, since: 0, until: -Infinity, armed: 0, spent: 0, due: [] }));
    const comboLink = swRepl.length ? chain.findIndex((l) => l.prof.isCombo === true) : -1;
    const swArm = (x, at) => {
      if (!(x.until > at)) x.stacks = 0;
      if (x.stacks < x.r.cap && ++x.stacks === x.r.cap) { x.since = at; x.armed++; }
      x.until = x.r.life != null ? at + x.r.life : Infinity;
    };
    const swFull = (x, at) => x.stacks >= x.r.cap && x.until > at && x.since <= at + 1e-9;
    // (One armed later than the event that arms it waits its time: `due`.)
    const finisherNow = (at) => {
      for (const x of swRepl) while (x.due.length && x.due[0] <= at + 1e-9) swArm(x, x.due.shift());
      return comboLink >= 0 && swRepl.some((x) => swFull(x, at));
    };
    // A USE RIDER (rotation.useRiders, skills.mjs `useRiderOf`): a passive
    // that runs its own cooldown as a clock. The next press of a row that can
    // spend it takes the amount in its damage-ratio bracket and starts the
    // cooldown (onUseSkill: `if (!isInCooldown()) { ctx.magicDmgMult += x;
    // consumeCooldown(); }`), and while that cooldown runs every critical
    // damage instance of the owner's own plays the rider's step. The clock
    // opens ready, like every cooldown of the fight, and takes the sheet's
    // Cooldown Reduction (measured: back 19.0-19.5 s after a 20 s cooldown
    // was spent at 4%, 13.0-13.5 s under +30 more).
    const useRegs = (rotation.useRiders ?? [])
      .map((u) => ({ u, spenders: new Set(u.spenders ?? []), readyAt: 0, fires: 0, crits: 0 }));
    // Every booking of a line's crit halves is also where the fight learns
    // how many critical hits it just landed: a summon's swings are booked
    // nowhere here (they are settled in closed form, and reach the owner's
    // scripts as onProxyDamage), and the rider's own step is priced after the
    // fight, so neither feeds it - which is the script's own two exclusions.
    const splitAdd = (s, out, weight = 1, scale = 1, events = null) => {
      const crits = splitTally(s, out, weight, scale, events);
      if (!(crits > 0)) return;
      for (const r of useRegs) if (r.u.critStep && t < r.readyAt) r.crits += crits;
      for (const d of critExtenders) { const st = live.get(d); if (st && st.expires > t) st.expires += d.extendOnCrit * crits; }
    };
    // What each `distinct` gain last paid (see `distinctShare`), and how many
    // events asked it and how many it paid, for the line that says so.
    const incomeMemory = new Map();
    const incomeTally = new Map();
    // The end of the last COMPLETED basic attack. The chain clock runs from
    // here to the start of the next one, and nothing else refreshes it.
    let lastSwingEnd = -Infinity;
    // Seconds spent in swings a recorded press stopped before their hit
    // (a replay only - see "a recorded press inside this swing").
    let voidedTime = 0;

    // --- THE DOSE GATE, and what rides a status's own hits -------------------
    //
    // A gated status is not applied by an event; it is applied by a COUNT of
    // them. Each skill category the gate names lays one unique dose on the
    // target - the hook is onInflictHitNewTarget, raised by
    // BaseSkill.onHit@6233 ops 18-78 once per (cast context, target), so a
    // cast that lands no hit of its own lays none - and when `need` distinct
    // doses are held they are all consumed and the status is applied. Nothing
    // rolls, so nothing is thinned: the cadence is the rotation's own.
    const gates = gatedDots.map((d) => ({
      d, need: d.gate.need,
      doseOf: new Map(d.gate.categories.map((c) => [c.on, c.status])),
      held: new Set(), fires: 0,
    }));
    for (const d of gatedDots) { d.applications = 0; d.reapplications = 0; }
    // Is this dose status on the target right now?
    const doseHeld = (statusId) => gates.some((g) => {
      for (const [cat, sid] of g.doseOf) if (sid === statusId && g.held.has(cat)) return true;
      return false;
    });
    // A bank on the OWNER fed by those doses and spent by the combo finisher
    // (Improved Mixture) - see where the chain is played.
    const comboBank = rotation.comboBank
      ? { ...rotation.comboBank, value: 0, spent: 0, combos: 0 } : null;
    // Is a status this build applies on the target at `at`? A tick that lands
    // exactly as the status runs out still finds it there.
    const statusUp = (statusId, at) => {
      const d2 = dotByStatus.get(statusId);
      const s2 = d2 ? live.get(d2) : null;
      if (s2 && s2.expires >= at) return true;
      for (const p of poolDots) if (p.status === statusId && p.expires >= at && p.owed > 0) return true;
      return false;
    };
    // A debuff counter on the target that one status's own hits feed and the
    // same status's hits read (Venom Infusion: +1 per Blast, to a cap, and
    // +2.5% a stack on every hit of Lethal Poison). dot -> { stacks, expires }
    const stackOn = new Map();
    // WHAT A STATUS HIT TAKES FROM LIVE STATE, as additions to its one
    // additive dmgMult bracket and to its crit chance. All of these are
    // `+=` hooks evalDamage@6124 runs on the hit - the attacker's skills
    // (onInflictDamageEval) and the target's statuses (onReceiveDamageEval) -
    // so they sum with each other and with the status-type talents
    // `statusHit.scale` already carries:
    //
    //   * per status of a TYPE on the target (Intent to Kill: `if (dmg.isDoT)
    //     dmg.dmgMult += vars.damage * target.getStatusesCount(isType(T))` -
    //     instances, not stacks, the hitting status itself included);
    //   * per stack of a counter this status feeds (Venom Infusion);
    //   * a crit chance on one named step (Deadly Poison on the Blast);
    //   * the applier's own crit chance while a crit-granting status is on
    //     the target (Gaping Wound's onReceiveDamageEval, for the status
    //     types it names). A DoT-typed status hit starts from zero crit
    //     chance (SkillContext.initVars@5241 ops 10-30), so these are all it has.
    const NO_LIVE = { add: 0, critAdd: 0 };
    const liveRiders = (d, at, stepId = null) => {
      let add = 0, critAdd = 0;
      if (d.isDoT) {
        for (const r of rotation.dotRiders ?? []) {
          let n = 0;
          for (const sid of r.statuses) if (statusUp(sid, at)) n++;
          add += r.amount * n;
        }
      }
      const sr = d.stackRider ? stackOn.get(d) : null;
      if (sr && sr.expires >= at) add += d.stackRider.per * sr.stacks;
      if (stepId && d.reapply?.stepId === stepId) {
        critAdd += d.reapply.critAdd ?? 0;
        add += d.reapply.add ?? 0;
      }
      for (const sid of d.critFrom ?? []) if (statusUp(sid, at)) critAdd += critChance;
      return { add, critAdd };
    };
    // ...and what such a hit SETS OFF once it has landed: the counter it
    // feeds, and cooldown its owner earns back per damage instance (Noxious
    // Stratagem: a roll per hit of the status for seconds off every weapon
    // skill still on cooldown - reduceWeaponsCooldown). Expectation-priced in
    // a deterministic fight played once, rolled when the fight is - and on
    // the give-back die when the deterministic fight plays its timelines.
    const afterStatusHit = (d, at, stepId = null) => {
      const sr = d.stackRider;
      if (sr && (sr.fedByStep == null || sr.fedByStep === stepId)) {
        const cur = stackOn.get(d);
        const held = cur && cur.expires >= at ? cur.stacks : 0;
        stackOn.set(d, { stacks: Math.min(sr.cap, held + 1), expires: at + sr.duration });
      }
      for (let j = 0; j < (d.cooldownRiders ?? []).length; j++) {
        const r = d.cooldownRiders[j];
        const give = rand ? (rand() < r.chance ? r.seconds : 0)
          : back && r.chance < 1 ? (back(`${d.status}#cooldown${j}`) < r.chance ? r.seconds : 0)
            : r.chance * r.seconds;
        // (...and what it could still have given, where a replay reads it:
        // `slackOn`.)
        const could = r.chance < 1 ? r.seconds - give : 0;
        if (!(give > 0) && !(could > 0 && slackOn)) continue;
        for (let i = 0; i < actives.length; i++) {
          if (!weaponSkillIds.has(actives[i].prof.id)) continue;
          if (state[i].charges >= actives[i].maxCharges) continue;
          if (could > 0 && slackFor(i)) state[i].slack += could;
          state[i].nextCharge -= give;
        }
      }
    };
    // How many statuses of the OWNER's sit on the target beside `except` -
    // what a count-scaled companion rider (Gash) reads. Distinct statuses:
    // every other dot still running, every debuff window still open, each
    // dose held, a mark a reset is waiting for, a fed counter.
    //
    // WHOSE a status is, is the script's own test: on build 26297974 (as on
    // the accepted 25959898)
    // `s.getSourceSkill().owner == owner`. A status a script adds with
    // addStatus carries that script's skill as its source
    // (SkillScript.addStatus@6879 ops 13-16), so it is the owner's. The
    // visible Lethal Dose MARKER over the doses is not added that way:
    // enforceStatusCount@6887 passes a null source skill (op 16, handed to
    // addStatus at op 27), Status.getSourceSkill@15829 then falls back to the
    // status itself, and a status's owner is whoever wears it - the target.
    // So there the doses count and the marker does not. On build 26954612
    // the test is `s.getSourceObject() == owner`, the status's instigator,
    // which enforceStatusCount@38977 sets to the owner (ops 17-28; the null
    // source skill is still op 16), so the marker counts too (`perOtherBy`
    // 'object', below); that build's Status.getSourceSkill@12267 answers
    // null, not the status, for a status with no source skill, and the loop
    // no longer asks it.
    // MEASURED 2026-10-13 (five stacks, the +10 penetration of the passive
    // up, nothing else on the dummy): Lethal Poison alone 82, with the Chaos
    // Mark 90, with one dose and its marker 97, with two doses 104, and a
    // dose more or the trinket's curse or a Stun 112 - one tenth a status,
    // the marker never one of them.
    //
    // ON THE TARGET is the game's own loop - `for (s in dmg.target.statuses)`
    // in Daggers_DuplicatePoison_Passive.onInflictDamageEval - so a ticking
    // status of the owner's that the OWNER wears is not in it. `live` holds
    // those too since a talent can hang a heal over time on the poison's
    // application (Recovery Toxins, `addStatus(owner, ...)`), and counting it
    // paid a self heal out as Gash damage.
    const wornByFoe = (x) => x.to == null || x.to === 'Target';
    const foeIds = new Set();   // one set for the run: this is asked at every tick of the counting dot
    const ownStatusesOnFoe = (at, except) => {
      foeIds.clear();
      for (const [od, os] of live) if (od !== except && os.expires > at && wornByFoe(od)) foeIds.add(od.status);
      // (A status the object bank keeps on the target counts at the share of
      // the fight it stands in now - `bkFoeShare`.)
      let banked = 0;
      for (const [b, exp] of upFoe) {
        if (!(exp > at) || b.status === except.status) continue;
        // (A status the foe laid on itself is not one of the hero's: `foeWears`.)
        if (b.foeOwn) continue;
        if (b.bankFoe) banked += bkFoeShare(b, at); else foeIds.add(b.status ?? b);
      }
      for (const p of poolDots) if (p.owed > 0 && p.expires > at && wornByFoe(p)) foeIds.add(p.status);
      // A mark a cooldown reset is waiting for is a status of the owner's on
      // the target while it stands (the Chaos Mark: Demonic Bite's own hit
      // effect lays it, six seconds, and Infernal Plunge consumes it).
      for (const mu of cdMutations) {
        if (mu.mark && mu.bank > 0 && mu.markUntil > at && mu.mark.status !== except.status) foeIds.add(mu.mark.status);
      }
      for (const g of gates) {
        for (const cat of g.held) foeIds.add(g.doseOf.get(cat));
        // ...and the marker over them, where the count asks a status's
        // instigator (skills.mjs `perOtherByOf`: 'object'), which the
        // marker's is: up while a dose is.
        if (except?.perOtherBy === 'object' && g.d.gate?.marker && g.held.size) foeIds.add(g.d.gate.marker);
        // What the build keeps on the target while the gated status or any
        // of its doses is there (statuses a talent applies off them).
        const up = statusUp(g.d.status, at);
        for (const c of g.d.gate.companions ?? []) if (up || (c.withDoses && g.held.size)) foeIds.add(c.status);
      }
      for (const [od, sr] of stackOn) if (sr.expires > at && sr.stacks > 0) foeIds.add(od.stackRider.status);
      // ...and a control of the owner's standing on the target (`ccWins`, the
      // fight's crowd control on the foe): a status like any other in the
      // loop - the measurement above counted a Stun - one per control status
      // however many landings hold it, at the chance one stands (the windows
      // carry the chance their landing happened). One the target turns away
      // never opened a window.
      let held = 0;
      if (ccOf) {
        ccMiss.clear();
        for (const w of ccWins) {
          if (!(w.from <= at && at < w.until) || foeIds.has(w.status)) continue;
          ccMiss.set(w.status, (ccMiss.get(w.status) ?? 1) * (1 - w.p));
        }
        for (const miss of ccMiss.values()) held += 1 - miss;
      }
      return foeIds.size + held + banked;
    };
    const ccMiss = new Map();
    // A talent rider on your own casts that holds only while the TARGET
    // wears a status of some type (`dmg.target.hasStatusType(T)`), for the
    // types the fight tracks as statuses of its own. Finish the Job is the
    // shape: +crit chance on swings and finishers against a poisoned target.
    // It used to be credited whole, with nothing poisoned in the fight.
    const scopeHolds = (scope, prof) => (scope === 'all' ? true
      : scope === 'attack' ? (prof.isFiller === true && prof.isCombo !== true)
        : scope === 'combo' ? prof.isCombo === true
          : scope === 'attack-or-combo' ? prof.isFiller === true
            : scope === 'weaponSkill' ? WEAPON_SKILL_TYPES.has(prof.type) : false);
    const typedRiders = (prof, at) => {
      let add = 0, critAdd = 0;
      for (const r of whileTyped) {
        // `row` is a cast's own clause: its hits and nobody else's.
        if (r.scope === 'row' ? prof.id !== r.row : !scopeHolds(r.scope, prof)) continue;
        let up = false;
        for (const sid of r.statuses) if (statusUp(sid, at)) { up = true; break; }
        if (!up) continue;
        if (r.field === 'critChance') critAdd += r.amount;
        else if (r.field === 'dmgMult') add += r.amount;
      }
      // ...and what a status your crits put on you adds to hits of one root
      // (`selfProcs`), at the chance it stands now.
      let critAddBy = null;
      for (const s of selfProcState) {
        const u = selfUp(s, at);
        if (u > 0) (critAddBy ??= {})[s.sp.affinity] = (critAddBy[s.sp.affinity] ?? 0) + s.sp.amount * u;
      }
      // (To the hundredth, so the pricing cache keeps a bounded key space.)
      if (critAddBy) for (const k of Object.keys(critAddBy)) critAddBy[k] = Math.round(critAddBy[k] * 100) / 100;
      return { add, critAdd, critAddBy };
    };
    // A STATUS YOUR CRITICAL STRIKES PUT ON YOU (`selfProcs`, skills.mjs
    // selfCritProcsOf: Power Circuit, on every Magic damage instance that
    // crits, for 6 s). The fight prices crits as an expectation, so the
    // status is held as the CHANCE it stands: each event with Magic hits
    // that can crit puts it up with the chance that one of them did -
    // 1 - (1 - q)^n over its n hits at crit chance q (`anyOf`) - and it
    // stands at `at` unless every such event of the last `duration` seconds
    // missed. A hit it boosts is priced at that chance times the amount,
    // which is exactly its expectation: a cast's price is linear in its crit
    // chance (`fixed + base x (1 + p(cd - 1))`). Counted: presses, swings,
    // conduit fires and triggered steps; not a status's ticks - a floor.
    const selfProcState = (rotation.selfProcs ?? []).map((sp) => ({ sp, q: [] }));
    // (`rolled`: the caller rolls the cooldowns your Magic crits hand back
    // itself - `applyDots`, a press's or a swing's - so they are not rolled
    // twice. Every other caller is one more Magic damage instance of yours
    // that crit: `critResets`, below.)
    let critResets = null;
    const noteCrits = (at, crits, events, share = 1, rolled = false) => {
      if (!rolled && crits > 0) critResets?.(at, crits, events, share);
      if (!selfProcState.length || !(crits > 0)) return;
      const p = Math.min(1, share * anyOf(1, crits, events));
      for (const s of selfProcState) s.q.push([at, p]);
    };
    const selfUp = (s, at) => {
      while (s.q.length && s.q[0][0] <= at - s.sp.duration) s.q.shift();
      let miss = 1;
      for (const [t0, p] of s.q) if (t0 <= at) miss *= 1 - p;
      return 1 - miss;
    };

    // A NEXT-CAST REGISTER, carried as the PROBABILITY that it is armed rather
    // than as a coin - the same convention crit already uses, whose binomial
    // mean is the deterministic number. A finisher arms it with probability
    // `chance` and a proc that lands while it is already armed is WASTED, so
    // the update is `p += (1 - p) * chance` and never saturates past 1.
    //
    // Spending it is ONE event, not two. The cost check runs at press and the
    // forced-crit check at damage eval, which looks like it should let a second
    // press slip in free while the first cast is still running - but
    // `GameObject.doUseSkill@4651` op 10 calls `stopActiveSkill@4655` as its
    // FIRST action (ops 0-9 skip it only for a NonInterupting row or the skill
    // already running), and that is `BaseSkill.stop@6200` on the running skill,
    // which runs `onStop` and removes the status before the new cast evaluates
    // anything. Pressing again cannot outrun its own stop. Queueing cannot
    // either: a queued press resolves when the current cast ENDS, which is the
    // same removal. So one arm buys exactly one free critical cast.
    const emp = new Map();   // skill id -> { chance, p }
    // A register the COMBO FINISHER itself consumes, re-armed by a cast
    // counter rather than by the finisher: HighVoltage's status forces the
    // next finisher critical and is planted on every mage chain cast, which
    // the Chaincast talent raises every `armEveryActiveCasts` active casts.
    // The chain is the counter's, not the crit register's: without High
    // Voltage `chance` is 0 and everything below still runs - the free
    // press, the volleys, the cooldown handed back - while the finisher
    // keeps its own roll.
    const comboRegs = [];
    for (const e of empowerments ?? []) {
      if (e.consume === 'combo') {
        comboRegs.push({
          chance: e.chance, every: e.armEveryActiveCasts ?? 0,
          firesConduits: !!e.firesConduits,
          conduitVolleys: e.conduitVolleys ?? (e.firesConduits ? 1 : 0),
          // The chain SPEND semantics: the arm is consumed by the next
          // weapon-skill press, which pays no Spark, fires every
          // onMageChainCast conduit volley, resets its own cooldown, and
          // arms the forced-crit register - all one instant, per
          // Mage_SparkMaster.onPreSkillProc@45397.
          chainSpend: e.chainSpend ?? null,
          // What an onMageChainCast hook writes into the spending cast's
          // own bracket, by affinity root (Kinetic Surge's physicalDmgMult).
          castBracket: e.castBracket ?? null,
          // How long an unspent arm lasts: the arm status's own authored
          // duration, read with the register. A status that authors none
          // does not expire.
          armWindow: e.armWindow > 0 ? e.armWindow : Infinity,
          p: 0, armed: false, armedAt: -Infinity, count: 0,
        });
      } else emp.set(e.skill, { chance: e.chance, p: 0 });
    }
    const armAll = () => { for (const r of emp.values()) r.p += (1 - r.p) * r.chance; };
    // (What the hero's own status rows answer, when a replay read them: `statusFeeds`, below.)
    const fedStatuses = new Set((statusFeeds ?? []).map((f) => f.status));
    // The status a roll's rows answer it by: the one it lays with its reset
    // (`mu.arms`: Hand of Frost), else, for a reset, the instant cast's own
    // status that comes with it (`mu.instant.status`: Pyroclasm's rank-3
    // `addStatus(owner, Proc); resetCooldown();`, Staff_Craft_S1.onInflictDamage,
    // the same block - skills.mjs `instantOf`). Either goes up on the roll and
    // on nothing else the call site does, so its row going up is the roll come
    // up (`statusFeeds`, below). MEASURED on Emsay's 33 boss windows of
    // 2026-12-03/04 (build 27121859): 647 of her 914 Pyroclasm casts came
    // after a Proc row since her previous cast, and the replay, rolling the
    // reset on its own dice, refused 311 of her Pyroclasm presses.
    const fedStatusOf = (mu) => mu.arms ?? (mu.kind === 'reset' && mu.instant?.status ? mu.instant.status : null);
    // ...and a window whose rows of the hero's statuses the replay read at
    // all answers every such roll, a roll with no row of its status
    // included: the probe writes every status that goes up on the hero
    // (Hand of Frost and Pyroclasm's Proc are both laid on the owner, and
    // read with `hasStatus(owner, ...)`), so a status with no row in the
    // window never went up in it, and the roll that lays it never came up.
    // MEASURED on Emsay's Yetiri window of build 27121859: 59 Ice Lances, 60
    // of her hit rows, and not one Hand of Frost row (46 on her Yetina
    // window an hour later, 25 on Ratsar's); her Ice Lance crit on 11 of the
    // 60, where a fight that rolled Hand of Frost itself crit it on 85.6%.
    const rowsAnswer = (statusFeeds ?? []).length > 0;
    const fedMu = new Set(cdMutations.filter((mu) => { const s = fedStatusOf(mu); return !!s && (rowsAnswer || fedStatuses.has(s)); }));
    // A RESET ON A ROLL THE WINDOW'S OWN PRESSES SAY CAME. A replay plays the
    // presses the window made, and a press the game took before the skill's
    // own cooldown was back says a reset came - here, a roll's (no row of its
    // own says so). So a plain reset at a chance, of a skill the replay
    // presses (`policy.presses`), is not rolled: an event that would roll it
    // while its target is cooling leaves it owed (`pendingReset`), and the
    // target's next recorded press, found not ready, takes it then. A press
    // of the target spends what was owed, taken or not. MEASURED on Emsai's
    // 2026-11-28 window: Freezing Blast's rank-3 reset of Glacial Sash (0.5)
    // refused six of her Glacial Sashes on half the timelines each, every one
    // 9 to 13 s short of the cooldown, each after a Freezing Blast.
    const scheduled = typeof policy?.presses === 'function' ? policy.presses() : null;
    const pressReads = new Set(scheduled ? cdMutations.filter((mu) => mu.kind === 'reset' && !fedMu.has(mu)
      && !mu.supply && !mu.instant && !mu.arms && !mu.group && mu.on !== 'spend' && mu.on !== 'conduit'
      && mu.chance * (mu.critGated ? critChance : 1) < 1 && scheduled.has(actives[mu.targetIdx]?.prof.id)) : []);
    const pendingReset = new Set();
    let resetsRead = 0;
    // ...AND TIME OFF A COOLDOWN ON A ROLL, READ THE SAME WAY. A roll that
    // hands seconds back (Noxious Stratagem: 0.5 s off every weapon skill on
    // 30% of Lethal Poison's damage instances, a status's `cooldownRiders`;
    // Prosecutor: 1 s off Judgment on 15% of the critical swings and
    // finishers, a cooldown mutation at a chance) is rolled where nothing
    // says how it came out, and a replay's timeline that rolled short of the
    // game's luck refused the press the game took. So in a replay each
    // skill the schedule presses keeps what the rolls landed on its running
    // cooldown could still have handed it (`slack`: each such roll's seconds
    // less what this play gave, gone with the charge it was for), and a
    // recorded press found not ready by no more than that takes it: the
    // press says the rolls came. A press the rolls could not have paid for
    // stays refused. Each skill is read off its own presses: Noxious
    // Stratagem's one roll serves every weapon skill, so a reading on one
    // says the rolls in its own stretch came, and not which of them, and
    // another's stretch is not moved by it. MEASURED on Emsey's PTR
    // Crabgantua window of 2026-11-28: of the 188 gaps between her Void
    // Fangs shorter than its 20 s with no death between, 140 are within the
    // rule's expectation over the poison's rows in the gap and 186 within
    // what its rolls could give at all; the replay refused 35 Void Fangs,
    // 24 of them by under 3.6 s, and 108 of their throws. Read off the
    // presses it takes 27 of those Void Fangs and refuses 14, and 51 throws.
    // The spend rolls are read the same way (`spendCooldowns`): Temporal
    // Compression's 2% a Spark point spent for a second off every weapon
    // skill. (Not read this way: the magic-crit ones, and a roll on a mark.)
    const slackOn = !!scheduled;
    let rollsRead = 0;
    const slackFor = (i) => slackOn && !actives[i].recast && !actives[i].ult && scheduled.has(actives[i].prof.id)
      && state[i].charges < actives[i].maxCharges;
    const fedRegs = new Set(comboRegs.filter((r) => r.chainSpend?.status && fedStatuses.has(r.chainSpend.status)));
    // AN ULTIMATE THE ROWS ARM. Its counter's full stack is a status on the
    // hero (`ult.proc`: Hidden Power's Staff_Censer_Ultimate_Proc), so where
    // the replay read the hero's rows, that status going up arms it and its
    // coming off ends it. The fight's own counter takes every cloud the
    // Censer drops as walked into (`pickupShare`), and an ultimate that
    // stands armed holds the Signature key: MEASURED on the level-35 Priest's second
    // Yet'Ina pull of 2026-12-19 (build 27509207), she took 13 of the 39
    // clouds and it stood armed once, from 67.0 s; the fight had it armed at
    // 24 s and refused 15 of her 18 Judgments. A recorded press of the
    // ultimate with no row of its status says the log does not write that
    // status, and the counter arms it as before.
    const fedUlts = new Set(ults.map((u, k) => k).filter((k) => rowsAnswer && ults[k].ult.proc
      && (fedStatuses.has(ults[k].ult.proc) || !scheduled?.has(ults[k].prof.id))));
    const fedRecasts = new Map();
    actives.forEach((x, i) => { if (x.recast?.status && fedStatuses.has(x.recast.status)) fedRecasts.set(x.recast.status, [...(fedRecasts.get(x.recast.status) ?? []), i]); });
    // ...and A WINDOW OF THROWS THE ROWS CLOSE: the throws stand on their
    // counter (`recast.heldBy`: Void Fangs' getOverrideSkill hands the slot
    // to them while hasStatus(owner, Counter), and its onStatusEnd destroys
    // the fangs), so the counter's row going off closes the window, and the
    // key is the parent's again. A death takes every status of the hero's
    // off. MEASURED on Emsey's PTR Crabgantua window of 2026-11-28: 4 of the
    // 14 Void Fangs the replay still refused came 7.1-8.0 s after a press of
    // it 0.3-2.6 s before a death of hers, where the rows have its counter
    // off at the death; the fight held the window it opened to its 8 s and
    // the key to the throws.
    const heldRecasts = new Map();
    actives.forEach((x, i) => { if (x.recast?.heldBy && fedStatuses.has(x.recast.heldBy)) heldRecasts.set(x.recast.heldBy, [...(heldRecasts.get(x.recast.heldBy) ?? []), i]); });
    let activeCasts = 0;
    let chainFeedAt = 0;
    let useFeedAt = 0;
    // Is this chain arm still standing at `at`? ONE test, used by the spend,
    // the hold, the counter and Chain Strike alike - they used to carry
    // three copies of a literal 15 and one site with no expiry at all.
    const chainUp = (r, at) => !!r.chainSpend && r.armed && at - r.armedAt <= r.armWindow;
    // ONE ACTIVE-SKILL USE, as the chain counter sees it. Called from the
    // press site and from the replay feed, so a press the model never made
    // moves the same counter a modelled one does - the feed used to count
    // on its own modulus and arm without a timestamp, so its arms read as
    // expired from second 15 on.
    //
    // The counter FREEZES while an arm is banked -
    // Mage_Talent_Chaincast.onSkillProc@45436 ops 14-16 return outright when
    // the armed status is up - and the arm itself expires unspent after its
    // window. Counting modulo forever banked free chains through every
    // cooldown-starved stretch.
    const countActiveUse = (at) => {
      activeCasts++;
      for (const r of comboRegs) {
        if (!(r.every > 0)) continue;
        // (An arm the log's rows put up and take down is theirs: `statusFeeds`.)
        if (fedRegs.has(r)) continue;
        if (r.chainSpend) {
          if (r.armed && !chainUp(r, at)) r.armed = false;
          if (r.armed) continue;
          r.count++;
          if (r.count % r.every === 0) { r.armed = true; r.armedAt = at; }
        } else if (activeCasts % r.every === 0) {
          // A register without chain-spend semantics keeps the old arm-time
          // behaviour.
          r.p += (1 - r.p) * r.chance;
          if (r.firesConduits) fireConduits(at);
        }
      }
    };
    // --- summons, and the charge bank they feed -------------------------------
    // A summoner's cast opens a window; its pets swing on their own authored
    // period inside it, each swing crediting a pet line AND one charge; a
    // combat timer and the summon-expiry proc feed the same bank; the charge
    // dump spends the whole bank as one multiplied cast. All expectations,
    // like everything else in the deterministic fight.
    const petOut = (sp, st) => {
      let out = cast(sp.petProf, st);
      // The summoner's own script can raise its pets' crit chance - the
      // Almaz grants its imps +15% - and the guard that is unanswerable on
      // the player's casts is always TRUE on the pet line. It is a crit
      // CHANCE (`hit.critChance += vars.var2`), so it joins the chance the
      // swing already rolls rather than multiplying the finished swing: a
      // cast priced with its die re-reads `fixed + base x (1 + p(cd-1))` at
      // the raised p; one priced without takes the game's flat 1.5.
      // MEASURED 2026-10-13: the imps' swings crit 23 times in 56 (41%) on a
      // sheet of 22.1% + the rank-2 15%.
      if (sp.petCritBonus > 0) {
        const cr = out.critRoll;
        if (cr && cr.cd > 1) {
          const p = Math.min(1, cr.p + sp.petCritBonus);
          out = { ...out, damage: cr.fixed + cr.base * (1 + p * (cr.cd - 1)), critRoll: { ...cr, p } };
        } else out = { ...out, damage: out.damage * (1 + sp.petCritBonus * 0.5) };
      }
      return out;
    };
    const summonState = (rotation.summons ?? []).map((sp) => ({ sp, out: petOut(sp, bare), until: 0, hits: 0, damage: 0 }));
    const chargeBank = rotation.chargeDump ? { ...rotation.chargeDump, value: 0, spent: 0, presses: 0 } : null;
    // A press's shots of its sub-skill (skills.mjs `shots`), by the press.
    const shotOf = new Map((rotation.shots ?? []).map((s) => [s.parent, { ...s, presses: 0, thrown: 0 }]));
    // --- THREE BANKS WITH A LIFETIME BETWEEN THEM (skills.mjs `sphereBank`)
    //
    // Book of Mi'Mizan is the shape. Abyssal Rise's Tide fills one a
    // `every` seconds of combat (its onRegUpdate timer, which runs from the
    // pull and keeps running at the cap) and by `combo.amount` with each of
    // the weapon's finishers, to `tideCap`; a press of Abyssal Rise spends it
    // all into that many spheres plus `plus`, each lying `life` seconds;
    // Expulse gathers up to `most` of those still lying, each a charge; and
    // its recast throws every charge. The fight keeps all three, so the
    // recast is worth what the Rise before it left - one orb a press was the
    // single-sphere case, and a Rise on a full Tide is eight.
    const sphereSt = rotation.sphereBank
      ? { ...rotation.sphereBank, tideNow: 0, nextTide: rotation.sphereBank.every > 0 ? rotation.sphereBank.every : Infinity,
        lying: [], charges: 0, rises: 0, spawned: 0, gathers: 0, gathered: 0, recasts: 0, thrown: 0, comboSpheres: 0, landSpheres: 0 }
      : null;
    const tideAt = (at) => {
      while (sphereSt.nextTide <= at + 1e-9) {
        sphereSt.tideNow = Math.min(sphereSt.tideCap, sphereSt.tideNow + 1);
        sphereSt.nextTide += sphereSt.every;
      }
      return sphereSt.tideNow;
    };
    const lyingAt = (at) => {
      sphereSt.lying = sphereSt.lying.filter((s) => s.until > at && s.n > 0);
      return sphereSt.lying.reduce((n, s) => n + s.n, 0);
    };
    // The recast throws every charge, and the throw empties them: it is
    // played that many times (its `share`), and not at all with none - its
    // own canRecast asks for one.
    // ...and each orb leaves a sphere where it ends (`landSphere`), lying its
    // life from the throw (the flight is not timed).
    const thrownBy = (g, at = null) => {
      if (!sphereSt || g.on !== 'parent' || g.prof.id !== sphereSt.recast) return 1;
      const k = sphereSt.charges;
      sphereSt.charges = 0;
      if (k > 0) { sphereSt.recasts++; sphereSt.thrown += k; }
      if (k > 0 && at != null && sphereSt.landSphere) { sphereSt.lying.push({ n: k, until: at + sphereSt.life }); sphereSt.landSpheres += k; }
      return k;
    };
    // --- an OWN-STACK MULTIPLIER: a bank the actives fill and one press spends
    //
    // Clawdius is the shape. Every ACTIVE press banks a stack of `Tide Rising`
    // and `Tide Rising Uppercut` spends the whole bank for +50% each - x6.0 at
    // the ten-stack cap, measured in game to the integer.
    //
    // It is SIMULATED rather than closed-form because the answer is
    // spacing-sensitive, not merely rate-sensitive: the bank's own six-second
    // duration refreshes on each application, so what binds is the longest GAP
    // between presses, not the cast rate. A Rogue at rank 2 has the same
    // 0.335 presses a second as at rank 1 and banks three fewer stacks, because
    // its gaps fall either side of six seconds. min(cap, rate x cooldown) gets
    // rank 3 about right and rank 2 wrong by three stacks, which is the whole
    // difference between a weapon that is worth pressing and one that is not.
    const stackMult = rotation.stackMult
      ? { ...rotation.stackMult, value: 0, last: -Infinity, spent: 0, presses: 0 }
      : null;
    // What the bank holds NOW: the whole climb is lost, not one stack of it,
    // when the gap since the last application exceeds the status's duration.
    const bankAt = (at) => (!stackMult || at - stackMult.last > stackMult.window
      ? 0 : Math.min(stackMult.cap, stackMult.value));
    // --- THE TARGET'S STACKS A PRESS SPENDS (`targetBank`, skills.mjs
    // targetStackSpendOf): Freezing Cold on the target, one for each damage
    // instance of a weapon skill but Ice Lance's (Freezing Cold's
    // onInflictDamage), up to its cap and with no duration of its own - the
    // 2026-11-28 capture's stacks stand until a spend takes them (its one
    // status_off that no spend explains is at the window's end, all fifteen
    // at once). Each lands at its hit (a
    // Frozen Orb's seven over six seconds), and a spend first takes in what
    // landed by its own hit. Ice Lance spends up to `most` for +`per` each in
    // its own dmgMult bracket, and crits for certain at `critAt` - unless
    // Hand of Frost stands at the press: its onProc takes the register off
    // and counts `counts` spent, which spends none of the target's.
    // The register is put up by the roll that hands Ice Lance back
    // (`mu.arms`), its life from there; the reset and it are one roll.
    const tBank = rotation.targetBank
      ? {
        ...rotation.targetBank, value: 0, pending: [], procUntil: -Infinity, except: new Set(rotation.targetBank.except ?? []),
        // (Only a row the build holds lays a stack: no feeder, no stacks.)
        fed: (rotation.targetBank.feeds ?? []).length > 0,
        presses: 0, spent: 0, withProc: 0, forced: 0, armed: 0, laid: 0, capped: 0,
      }
      : null;
    // What stands on the target at `at`: the stacks landed by then, each
    // capped as it lands.
    const tBankAt = (at) => {
      if (!tBank) return 0;
      if (tBank.pending.length) {
        tBank.pending.sort((x, y) => x.at - y.at);
        while (tBank.pending.length && tBank.pending[0].at <= at + 1e-9) {
          const p = tBank.pending.shift();
          const room = Math.max(0, tBank.cap - tBank.value);
          tBank.value += Math.min(room, p.n);
          tBank.laid += p.n;
          tBank.capped += Math.max(0, p.n - room);
        }
      }
      return tBank.value;
    };
    // The next-weapon-skill register: armed by the finisher, by a named cast
    // or by any cast that applies a named status, and spent by the next
    // weapon-skill press. HOW it is spent is the register's own hook:
    //
    //   level 'ctx' - written in onSkillProc, which tryConsumeCharge@9631
    //     raises once per USE before the cast's hits exist. The script writes
    //     the cast's CONTEXT (`ctx.dmgMult += x`, `ctx.critChance = 1`) and
    //     every hit the cast then makes copies it
    //     ($ScriptHitData.__constructor__@6318 op 10 -> $BaseSkillContext.copy@5232), so the
    //     whole cast is RE-PRICED with the amount in the one additive dmgMult
    //     bracket and, where the script says so, every hit a critical strike.
    //   level 'hit' - written in onInflictDamageEval with a stop() behind it
    //     (Demondash's finisher status). Kept as the straight multiplier it has
    //     always been: the cast's other riders are ~4%, so the additive-bracket
    //     exact form differs by under a point, stated not hidden.
    //
    // A build can carry more than one - a finisher-armed register on the main
    // hand and Domination on the arsenal - and each is its own status with
    // its own armer, so each keeps its own flag. A press spends every one
    // that is armed: they are separate scripts answering the same hook.
    const wsRegs = (rotation.wsRiders ?? (rotation.wsRider ? [rotation.wsRider] : []))
      .map((r) => ({ r, armed: false, fires: 0, credit: 0 }));
    // Who spends one: the next weapon-skill press, or the one skill it names
    // (`spentBy`, skills.mjs namedSpendRegisters: Glacial Sash's buff, spent
    // and paid by the next Freezing Blast alone).
    const wsSpends = (w, id) => (w.r.spentBy ? w.r.spentBy.has(id) : weaponSkillIds.has(id));
    // ...and one whose status the replay's own rows put up and take down
    // (`statusFeeds`) is armed by them, not by its armer's roll.
    const wsFed = (w) => !!w.r.armChance && fedStatuses.has(w.r.status);
    // A register with a SECOND SPENDER and a count (`otherSpend`, skills.mjs
    // otherSpendOf: Royal Severance's Bladeleaf) keeps its stacks and its
    // status's life: each arm adds `perArm` (and the armer's per-hit roll,
    // `perHit`, for each hit it landed), to the rank's cap, and puts the
    // status's life back; when the life runs out the status is gone - the
    // +X% for the next weapon skill with it - and a Signature press while it
    // stands fires one projectile a stack and consumes it (the volley).
    // ...and every register whose status has a life of its own (`life`, the
    // row's duration: Demonic Bite's and Killer Instinct's 6 s) keeps it: an
    // arm puts it back, and a register still unspent when it runs out is gone.
    // MEASURED 2026-10-13 on other players' rows: Demonic Bite's status ended
    // 6.0 s or more after it was last put up 96 times of 362 (74 with reason
    // End), the rest spent sooner; Killer Instinct's 27 of 128.
    for (const w of wsRegs) if (w.r.otherSpend?.prof || w.r.life > 0) Object.assign(w, { stacks: 0, until: -Infinity, volleys: 0, thrown: 0, damage: 0, hits: 0 });
    // Who arms one: 'combo' is the finisher, anything else a set of cast ids.
    const armWs = (id, isCombo = false, at = 0, hits = 1) => {
      for (const w of wsRegs) {
        if ((isCombo && w.r.armedBy === 'combo') || (w.r.armedBy instanceof Set && w.r.armedBy.has(id))) {
          // An arm on a roll (`armChance`: the armer's checkProba in front of
          // the step that lays it) is rolled on the timelines' die, or
          // credited; one the rows feed is theirs.
          if (w.r.armChance != null) {
            if (wsFed(w) || !(hits > 0)) continue;
            const q = w.r.armChance;
            let won;
            if (q >= 1) won = true;
            else if (rand) won = rand() < q;
            else if (back) won = back(`register:${w.r.status}`) < q;
            else { w.credit += q; won = w.credit >= 1 - 1e-9; if (won) w.credit -= 1; }
            if (!won) continue;
          }
          if (w.until !== undefined) {
            const os = w.r.otherSpend?.prof ? w.r.otherSpend : null;
            if (os) w.stacks = Math.min(os.cap, (w.armed && w.until > at ? w.stacks : 0) + os.perArm + os.perHit * Math.max(0, hits));
            w.until = at + (os ? os.duration : w.r.life);
          }
          w.armed = true;
        }
      }
    };
    // THE FINISHER'S MARK (rotation.comboRider): a weapon skill's hit marks
    // the target for the mark's own duration and the next finisher spends
    // it. One mark, one finisher hit.
    const comboMark = rotation.comboRider ? { r: rotation.comboRider, until: -Infinity, fires: 0 } : null;
    // DETONATING MARKS: stacks an applier's hits leave on the target, to the
    // cap, on one refreshing timer; the next weapon-skill cast that lands
    // Magic damage spends the lot for the mark's step, once per stack.
    const detoState = (detonations ?? []).filter((d) => d.prof && d.out)
      .map((d) => ({ d, value: 0, last: -Infinity, fires: 0, stacks: 0, damage: 0 }));
    // A MARK ITS OWN APPLICATIONS SET OFF (`markProcs`, skills.mjs
    // markProcsOf: Luon's Mark): an applier's hit that finds it standing plays
    // its step and leaves it standing, and a finisher's hit plays it and takes
    // it off (`byCombo`) - before the mark that finisher lays itself.
    const mkSt = (markProcs ?? []).filter((mp) => mp.prof && mp.out)
      .map((mp) => ({ mp, prof: mp.prof, until: -Infinity, fires: 0, laid: 0, byCombo: 0, damage: 0, heal: 0, shield: 0, hits: 0, split: null }));
    // A BURN A LINE'S CRITICAL HIT LEAVES (`rotation.critBurns`, skills.mjs
    // critBurnOf: Burning Rays). Each critical SETS it to a share of itself,
    // paid over its ticks, so what stands is the last critical's: `lives`
    // holds the burns that can be standing, each at the chance `w` that it is
    // the one (one at 1 in a rolled fight). A fire of `n` hits leaves a new
    // one at 1 - (1 - p)^n and what stood at the rest. A burn laid on one
    // that stands keeps its clock and the hero's bracket it went up in. (`at`
    // is the swing's hit, ahead of the fight's clock: what stands then is
    // looked up, and nothing is moved on to it.)
    const castShareBy = new Map((rotation.castShares ?? []).map((x) => [x.id, x]));
    const shareOut = { damage: 0, hits: 0, casts: 0 };
    const burnSt = (rotation.critBurns ?? []).map((b) => ({ b, prof: b.prof, lives: [], laid: 0, hits: 0, damage: 0 }));
    function burnLit(s, out, share, at) {
      const cr = out.critRoll;
      const n = (out.hits ?? 1) * share;
      if (!cr || !(cr.hits > 0) || !(n > 0) || !(out.damage > 0)) return;
      const none = rand ? (out.critMagic + out.critPhysical > 0 ? 0 : 1) : Math.max(0, 1 - cr.p) ** n;
      const lit = 1 - none;
      if (!(lit > 1e-9)) return;
      const amount = cr.base * cr.cd / cr.hits * s.b.share / s.b.ticks;
      const until = at + s.b.life;
      const next = [];
      let stood = 0;
      for (const x of s.lives) {
        if (!(x.until > at)) continue;
        if (x.w * lit >= 1e-3) { next.push({ ...x, w: x.w * lit, amount, until }); stood += x.w; }
        if (x.w * none >= 1e-3) next.push({ ...x, w: x.w * none });
      }
      next.push({ w: Math.max(0, 1 - stood) * lit, amount, until, nextTick: at + s.b.first, self: selfStateAt(at).self });
      s.lives = next.filter((x) => x.w > 0);
      s.laid += lit;
      foeApplied(s.b.status, lit, at);
    }
    function burnTicks(until) {
      for (const s of burnSt) {
        for (const x of s.lives) {
          while (x.nextTick <= Math.min(until, x.until, fight)) {
            const on = x.nextTick;
            if (foeWears.length) wearTo(on);
            const foe = [...upFoe].filter(([, exp]) => exp > on).map(([d]) => d);
            const out = priced(s.prof, stateOf(selfStateAt(on).self, foe, ccOf ? ccAt(on) : null), undefined, x.self);
            s.damage += out.damage * x.amount * x.w;
            s.hits += x.w;
            landed(x.w);
            fireDotTick(s.b.status, true, x.w, on);
            settleInstances(on);
            x.nextTick += s.b.tick;
          }
        }
        if (s.lives.length) s.lives = s.lives.filter((x) => x.until > until && x.nextTick <= x.until);
      }
    }
    // PROJECTILES A FINISHER HOLDS (`shardBanks`, skills.mjs shardBanksOf:
    // Blizzard's Ice Stakes). Each critical damage instance of a weapon skill
    // lays one, to the bank's cap - the expected crits of the event
    // (`crits`) - and the host finisher's hit fires every one held, a hit of
    // the shard step each. From the rank the row names, every `every` shards
    // fired lay a pillar, fired with the next finisher. From a cold start;
    // what is held at the bell is never fired.
    const shardSt = (shardBanks ?? []).filter((b) => b.shard?.out)
      .map((b) => ({ b, value: 0, pend: 0, fires: 0, shards: 0, damage: 0, pillars: 0, pillarDamage: 0, capped: 0, ss: {}, ps: {} }));
    // The host finisher's hit fires every shard held - and the pillar laid at
    // the release before - each priced at what stands on the foe then.
    const shardFire = (id, st, add = 0) => {
      for (const s of shardSt) {
        if (id !== s.b.host) continue;
        const k = s.value;
        s.fires++;
        if (k > 0) {
          const o = add ? hit(s.b.shard.prof, st, { add }) : hit(s.b.shard.prof, st);
          s.shards += k;
          s.damage += o.damage * k;
          splitTally(s.ss, o, k);
        }
        if (s.b.pillar && s.b.pillarPriced?.prof) {
          if (s.pend > 0) {
            const o = add ? hit(s.b.pillarPriced.prof, st, { add }) : hit(s.b.pillarPriced.prof, st);
            s.pillars += s.pend;
            s.pillarDamage += o.damage * s.pend;
            splitTally(s.ps, o, s.pend);
          }
          s.pend = k / s.b.pillar.every;
        }
        s.value = 0;
      }
    };
    // A CHARGE YOUR NEXT ATTACK SPENDS (`attackCharges`, skills.mjs
    // attackChargesOf: Ice-infused Blades). Each use of a weapon skill - a
    // press, or a sub-skill's use - lays one, to the status's cap; each damage
    // instance of an attack (a link of the chain, the finisher among them)
    // that finds one plays the status's step on the target, priced at the
    // state it lands in, and spends it. From a cold start.
    const acSt = (attackCharges ?? []).filter((b) => b.prof && b.out)
      .map((b) => ({ b, stacks: 0, fires: 0, laid: 0, lost: 0, crits: 0, damage: 0, ss: {} }));
    const acSpend = (st, hits, at) => {
      for (const s of acSt) {
        const k = Math.min(s.stacks, Math.max(0, Math.round(hits)));
        if (!(k > 0)) continue;
        s.stacks -= k; s.fires += k;
        // Priced at what stands at the swing's hit; the debuff its hits lay
        // (onInflictHit) goes on after them, one application a hit.
        const o = s.b.add ? hit(s.b.prof, st, { add: s.b.add }) : hit(s.b.prof, st);
        s.damage += o.damage * k;
        splitTally(s.ss, o, k);
        if (s.b.debuff) for (const fs of foeStacks) if (fs.fd.on.includes(`charge:${s.b.status}`)) for (let i = 0; i < k; i++) applyFoeStack(fs, at);
      }
    };
    // A COUNTER EVERY MAGIC HIT CLIMBS ON THE TARGET (`magicCounters`, skills.mjs
    // magicCountersOf: Flame Bomb). Each non-periodic Magic damage instance of
    // the owner's own adds a stack (`hitsMagic`, a cast's own events), a
    // critical one a second where the rank says (`critExtra`: the expected
    // crits, `magicCrits`), a named row's hits roll for one more (`feeders`:
    // Scorching Embers), and at `cap` the status plays its step and is gone.
    // Fed where the fight books a cast, a swing, a rider's play or a conduit -
    // not a tick, which is periodic, and not a summon's hit, which raises no
    // onInflictDamage of the owner's. From a cold start, like every counter.
    const mcState = (magicCounters ?? []).filter((c) => c.prof && c.out)
      .map((c) => ({ c, count: 0, fed: 0, fires: 0, damage: 0, hits: 0 }));
    const mcFeed = (out, share = 1, at = 0, id = null) => {
      if (!mcState.length || !out || !(share > 0)) return;
      for (const s of mcState) {
        let n = (out.hitsMagic ?? 0) * share;
        if (s.c.critExtra) n += (out.magicCrits ?? 0) * share;
        const f = id != null ? s.c.feeders.find((x) => x.id === id) : null;
        if (f) n += f.chance * (out.hits ?? 1) * share;
        if (!(n > 0)) continue;
        s.count += n;
        s.fed += n;
        if (s.count < s.c.cap - 1e-9) continue;
        const k = Math.floor(s.count / s.c.cap + 1e-9);
        s.count = Math.max(0, s.count - k * s.c.cap);
        const o = hit(s.c.prof, now);
        s.fires += k;
        s.damage += o.damage * k;
        s.hits += (o.hits ?? 1) * k;
        damageEvents += (o.hits ?? 1) * k;
        if (o.damage > 0) landed((o.hits ?? 1) * k);
        noteCrits(at, o.magicCrits ?? 0, o.magicCritHits ?? 0, k);
      }
    };
    // A STATUS CAUGHT OFF A THROW, SPENT A VOLLEY AT A TIME (`catchVolleys`,
    // skills.mjs catchVolleyOf: Spinning Crescent's Snowballs). The throw's
    // press schedules its catch `catchAt` later; what the hero walks into of
    // it (`catchShare`) sets the stacks to the count the catch lays (an
    // expectation: the share of the throws caught take the stacks to it, the
    // rest leave them where they stood); each weapon-skill use after it
    // spends one, up to what stands, and throws the volley - `count`
    // projectiles, of which `volleyLands` reach the target - priced at the
    // state of the use. A use the catch has not landed by finds none.
    const cvState = (rotation.catchVolleys ?? []).filter((v) => v.prof)
      .map((v) => ({ v, stacks: 0, due: [], throws: 0, caught: 0, uses: 0, volleys: 0, thrown: 0, damage: 0, hits: 0, split: null, held: 0, heldAt: null }));
    // ...and A MOVE WAITS FOR THE CATCH (skills.mjs `movers`: the presses
    // whose row carries IsMovement - Snow Dance's dash, Blink): from the
    // throw to its landing the hero stands where the catch will land, so
    // none of them is ready (`cvHold`, the ready test) - in a fight that
    // chooses its presses, as a hold is; a recorded press (`scheduled`) is
    // the hand that chose. None for a fight that takes no catch. `held`
    // counts the catches a move waited on.
    const cvMovers = new Set(catchShare > 0 ? cvState.flatMap((s) => (s.v.movers ?? []).map((m) => m.id)) : []);
    const cvHold = (at) => {
      let flying = false;
      for (const s of cvState) {
        let d = null;
        for (const x of s.due) if (x > at + 1e-9) { d = x; break; }
        if (d == null || !(s.v.movers ?? []).length) continue;
        flying = true;
        if (s.heldAt !== d) { s.heldAt = d; s.held++; }
      }
      return flying;
    };
    const cvSettle = (at) => {
      for (const s of cvState) {
        while (s.due.length && s.due[0] <= at + 1e-9) {
          s.due.shift();
          const q = catchShare;
          s.stacks = s.v.setsTo ? q * s.v.laid + (1 - q) * s.stacks : Math.min(s.v.cap ?? Infinity, s.stacks + q * s.v.laid);
          s.caught += q;
        }
      }
    };
    const cvThrow = (id, at) => {
      for (const s of cvState) {
        if (s.v.from !== id) continue;
        s.due.push(at + s.v.catchAt);
        s.throws++;
      }
    };
    const cvUse = (at, weight = 1) => {
      if (!cvState.length || !(weight > 0)) return;
      cvSettle(at);
      for (const s of cvState) {
        s.uses += weight;
        if (!(s.stacks > 1e-9)) continue;
        const k = Math.min(1, s.stacks) * weight;
        s.stacks = Math.max(0, s.stacks - k);
        const o = hit(s.v.prof, now);
        const n = s.v.count * volleyLands * k;
        s.volleys += k;
        s.thrown += n;
        s.damage += o.damage * n;
        s.hits += (o.hits ?? 1) * n;
        splitTally(s, o, n);
        damageEvents += (o.hits ?? 1) * n;
        if (o.damage > 0) landed((o.hits ?? 1) * n);
        mcFeed(o, n, at);
        critEarn(o, n);
        noteCrits(at, o.magicCrits ?? 0, o.magicCritHits ?? 0, n);
        // (...and is a hit of a status a weapon skill laid, for a mark that
        // takes those: the volley's first snowball to land on the target. It
        // is raised at the use, before the press's own hit: the two land
        // within a tenth of a second of each other, in either order.)
        if (o.damage > 0) statusSkillHit(s.v.status, s.v.from, at, k * (1 - (1 - volleyLands) ** s.v.count));
      }
    };
    // A HIT OF A STATUS A WEAPON SKILL LAID, AS A MARK ON THE TARGET HEARS IT
    // (`rule.mark.statuses`, `mu.mark.statuses`: Power-driven Current's Storm
    // Mark on build 27478629, skills.mjs `weaponSkillStatusHits`). The hook is
    // raised on the first hit a context lands on a unit (BaseSkill.onHit@12224
    // on that build: ctx.hitObjects), the hit's skill is the status, and the
    // script asks the standing mark's getSourceSkill - the skill that laid the
    // status, a status's being its instigatorSkill's - against that status: no
    // mark is ever the status's own, so a hit that finds one standing plays
    // the step whoever laid it, its own last one included. The mark it lays
    // goes by the skill behind the status, so that skill's own next hit finds
    // its own. `q`: the share of one such hit this is, banked to whole ones.
    const statusMarks = triggers.some((g) => g.distinct && g.rule.mark?.statuses) || cdMutations.some((mu) => mu.mark?.statuses);
    let statusHitCredit = 0;
    const statusSkillHit = (status, from, at, q = 1) => {
      if (!statusMarks || !(q > 0)) return;
      if (rand) { if (!(rand() < q)) return; } else {
        statusHitCredit += q;
        if (statusHitCredit < 1 - 1e-9) return;
        statusHitCredit -= 1;
      }
      applyDots(status, at, { statusHit: from, subUse: true, hits: 1, landed: true });
    };
    // The passive's own cooldown is a cooldown like any other: it opens the
    // fight ready and it takes the sheet's Cooldown Reduction.
    // MEASURED 2026-10-13 (Inner Demon, rank 2 or more: 20s; Cooldown
    // Reduction 4): its ready marker was up at the first weapon skill of every
    // block and came back 19.26-19.74s after each of twelve spends, on a
    // marker polled every half second - a cooldown of 19.2s, where an
    // unreduced 20s could not show under 20.0.
    let wsResetReadyAt = wsReset ? 0 : Infinity;
    let wsResetShield = 0, wsResetFires = 0;
    let summonCursor = 0;
    // --- THE SPARK GOLEM (skills.mjs `sparkGolemOf`) ------------------------
    // A companion for the whole fight, played on its own timeline beside the
    // hero's: it casts back to back - a cooldown cast (a Spark Beam) the
    // moment one is ready, its attack (the Spark Bolt) otherwise - each on
    // the authored clock, its attack's Cast step shortened by Feed the Core's
    // stacks at the use (`castTimeFactor = 1 - stacks x time / castTime`),
    // and the next one after the pause the game's rows show after each
    // (`golem.recovery.pause`, measured).
    // What it hears of yours - an attack, a finisher, a weapon skill's mark -
    // is queued at its own time and played in order with its casts, so a
    // counter armed after a cast started reaches the next one, as in the
    // game (the Charged Bolt's status is spent at the use: onSkillProc).
    // Every golem hit is priced on your sheet as a proxy hit, and is then a
    // damage of the golem's: its attack's debuffs go on the target, it spends
    // a standing mark for the burn, a share of it comes back as healing. Its
    // critical hits are its own (no rider of yours on a crit hears them).
    const golSt = golem ? {
      next: 0, hits: [], queue: [],
      feedStacks: 0, feedUntil: -Infinity, charged: false, chargeCount: 0,
      overUntil: -Infinity, overCount: 0, cadenceCount: 0, cadenceGiven: 0,
      ready: golem.casts.map(() => 0), markUntil: -Infinity, marksSpent: 0, burstCount: 0, bursts: 0,
      lines: new Map(golemLines.map((L) => [L.key, { ...L, hits: 0, damage: 0, casts: 0, away: 0, split: null }])),
      heal: 0, chargedCasts: 0, overloadedCasts: 0,
    } : null;
    const golemPause = golem?.recovery?.pause ?? 0;
    // (Its queue and its hits are kept in time order as they are added to, a
    // new entry behind every one at its time or before: the order a stable
    // sort by time gives them, without sorting either at every step.)
    const inTimeOrder = (list, e) => {
      let i = list.length;
      while (i > 0 && list[i - 1].t > e.t) i--;
      if (i === list.length) list.push(e); else list.splice(i, 0, e);
    };
    const golemOwnerEvent = (e) => { if (!golSt) return; inTimeOrder(golSt.queue, e); };
    const golemDamaged = (at, out, fromAttack) => {
      for (const db of golem.debuffs) {
        if (db.on === 'attack' && !fromAttack) continue;
        upFoe.set(db.d, at + (db.d.duration > 0 ? db.d.duration : fight));
        stateDirty = true;
      }
      if (golem.heal) golSt.heal += (out.damage ?? 0) * golem.heal.share;
      if (golemBurnDot && golSt.markUntil > at) {
        golSt.markUntil = -Infinity;
        golSt.marksSpent++;
        put([golemBurnDot], at);
        if (golem.conduitBurst && ++golSt.burstCount >= golem.conduitBurst.every) {
          golSt.burstCount = 0;
          golSt.bursts++;
          fireConduits(at, golem.conduitBurst.add);
        }
      }
    };
    const golemPrice = (prof, add) => {
      const st = stateDirty ? stateOfUp(upSelf, upFoe, now.cc ?? null) : now;
      return add ? hit(prof, st, { add }) : hit(prof, st);
    };
    const golemOwner = (e) => {
      const g = golem;
      if (e.kind === 'mark') { if (g.burn) golSt.markUntil = e.t + g.burn.markDuration; return; }
      if (g.feed && e.combo) {
        const held = golSt.feedUntil > e.t ? golSt.feedStacks : 0;
        golSt.feedStacks = Math.min(g.feed.cap, held + 1);
        golSt.feedUntil = e.t + g.feed.duration;
      }
      if (g.charge && !golSt.charged && (g.charge.on === 'attack' || e.combo)) {
        if (++golSt.chargeCount >= g.charge.every) { golSt.chargeCount = 0; golSt.charged = true; }
      }
      if (g.overload && !(golSt.overUntil > e.t) && (g.overload.on === 'attack' || e.combo)) {
        if (++golSt.overCount >= g.overload.every) { golSt.overCount = 0; golSt.overUntil = e.t + g.overload.duration; }
      }
    };
    // (A cooldown cast `k` started at `at`, and the attack: what golemStart
    // plays, and a replayed golem's recorded casts below.)
    const golemCast = (at, k, away = false) => {
      const g = golem;
      const c = g.casts[k];
      golSt.ready[k] = at + c.cooldown;
      const L = golSt.lines.get(c.id);
      L.casts++;
      // (A replayed cast at another unit - `away` - deals its ticks there.)
      if (away) { L.away++; return at + c.castTime + golemPause; }
      const out = golemPrice(golemProfs.casts[k], g.castAdd?.amount ?? 0);
      const n = Math.max(1, Math.round(out.hits ?? 1));
      const delay = c.prof.execOffset > 0 ? Math.min(c.prof.execOffset, c.castTime) : 0;
      const step = n > 1 ? (c.castTime - delay) / n : 0;
      for (let i = 0; i < n; i++) inTimeOrder(golSt.hits, { t: at + delay + i * step, line: L, out, share: 1 / n, attack: false });
      return at + c.castTime + golemPause;
    };
    const golemAttack = (at, hitAt = null, away = false) => {
      const g = golem;
      // The attack: its use spends a charge and counts toward Cadence Surge.
      const stacks = g.feed && golSt.feedUntil > at ? golSt.feedStacks : 0;
      const castTime = Math.max(0, g.attack.castTime - (g.feed ? stacks * g.feed.per : 0));
      const charged = !!g.charge && golSt.charged;
      if (charged) { golSt.charged = false; golSt.chargedCasts++; }
      if (g.cadence && ++golSt.cadenceCount >= g.cadence.every) {
        golSt.cadenceCount = 0;
        golSt.cadenceGiven++;
        for (let i = 0; i < actives.length; i++) {
          if (!weaponSkillIds.has(actives[i].prof.id)) continue;
          if (state[i].charges >= actives[i].maxCharges) continue;
          state[i].nextCharge -= g.cadence.seconds;
        }
      }
      golSt.lines.get(g.attack.id).casts++;
      // (...and a replayed one at another unit lands there: its use is the
      // golem's all the same - a charge spent, a count toward Cadence Surge.)
      if (away) { golSt.lines.get(g.attack.id).away++; return at + castTime + golemPause; }
      inTimeOrder(golSt.hits, { t: hitAt ?? at + castTime, line: golSt.lines.get(g.attack.id), attack: true, charged });
      return at + castTime + golemPause;
    };
    const golemStart = (at) => {
      const k = golSt.ready.findIndex((r) => r <= at);
      return k >= 0 ? golemCast(at, k) : golemAttack(at);
    };
    // A REPLAYED GOLEM casts where its own rows say (`policy.golemCasts`,
    // bin/bench.mjs: capture.mjs `summonCasts`, each skill_end row of its
    // unit in the window, { t, id } on the fight's clock). Each cast ends at
    // its row: the attack's hit lands there, a cooldown cast's ticks run up
    // to it from its cast time before. What it hears of yours, its charges
    // and stacks are the fight's, as above. A row of a skill it has no line
    // for is passed over. MEASURED on Emsay's 33 boss windows of build
    // 27121859: the rows hold 2,798 Spark Bolts and 441 Spark Beams of the
    // golem's in 5,640 s, with 767 s in gaps of more than 2 s between two of
    // its casts (it is summoned, it follows the boss); cast back to back,
    // the fight landed 3,171 bolts where the rows name 2,268 hits.
    // ...and a cast that dealt the target nothing (`away`: capture.mjs
    // summonCasts - its number fell on an add, or nowhere) is played for its
    // use alone: a charge spent, a count toward Cadence Surge, a cooldown
    // started, and no hit here - no Spark Mark spent, no burn, no volley.
    // MEASURED on Emsay's two Crabgantua fights of 2026-12-06 (build
    // 27147161): 307 of 740 Spark Bolt casts and 43 of 136 Spark Beams were
    // such. Played on the boss, the fights landed the golem's bolts +52%
    // and +60% over the rows' hits, its beams +44% and +54%, the Spark Burn
    // +29% and +33%; played for their use alone, -6% and -6%, +2% and +1%,
    // +6% and +14%.
    const golemRec = golem && typeof policy?.golemCasts === 'function' ? policy.golemCasts() : null;
    const golemRecIdx = (r) => (r.id === golem.attack.id ? -1 : golem.casts.findIndex((c) => c.id === r.id));
    const golemRecKnown = (r) => r.id === golem.attack.id || golemRecIdx(r) >= 0;
    const golemRecStart = (i) => {
      while (i < golemRec.length && !golemRecKnown(golemRec[i])) i++;
      golSt.rec = i;
      if (i >= golemRec.length) return Infinity;
      const r = golemRec[i], k = golemRecIdx(r);
      return Math.max(0, r.t - (k < 0 ? golem.attack.castTime : golem.casts[k].castTime));
    };
    const golemReplay = (at) => {
      const r = golemRec[golSt.rec], k = golemRecIdx(r);
      if (k < 0) golemAttack(at, Math.max(at, r.t), r.away === true);
      else golemCast(Math.max(0, r.t - golem.casts[k].castTime), k, r.away === true);
      return golemRecStart(golSt.rec + 1);
    };
    if (golemRec) golSt.next = golemRecStart(0);
    const golemHit = (h) => {
      const g = golem;
      if (h.attack) {
        const over = !!golemProfs.over && golSt.overUntil > h.t;
        if (over) golSt.overloadedCasts++;
        const out = golemPrice(over ? golemProfs.over : golemProfs.plain, (g.castAdd?.amount ?? 0) + (h.charged ? g.charge.add : 0));
        h.line.hits += out.hits ?? 1;
        h.line.damage += out.damage;
        splitTally(h.line, out);
        golemDamaged(h.t, out, true);
        if (h.charged && golemProfs.explosion) {
          // The explosion is a step played in a context of its own
          // (playStepNewCtx): neither the charge's dmgMult nor Static
          // Affliction's, which ride the cast's own context, reach it.
          const boom = golemPrice(golemProfs.explosion, 0);
          h.line.hits += boom.hits ?? 1;
          h.line.damage += boom.damage;
          splitTally(h.line, boom);
          golemDamaged(h.t, boom, true);
        }
        return;
      }
      const part = { damage: h.out.damage * h.share };
      h.line.hits += (h.out.hits ?? 1) * h.share;
      h.line.damage += part.damage;
      splitTally(h.line, h.out, h.share);
      golemDamaged(h.t, part, false);
    };
    const advanceGolem = (until) => {
      if (!golSt) return;
      const end = Math.min(until, fight);
      for (let guard = 0; guard < 1e6; guard++) {
        const tq = golSt.queue.length ? golSt.queue[0].t : Infinity;
        const th = golSt.hits.length ? golSt.hits[0].t : Infinity;
        const tn = Math.min(tq, th, golSt.next);
        if (!(tn <= end)) break;
        if (tq === tn) { golemOwner(golSt.queue.shift()); continue; }
        if (th === tn) { golemHit(golSt.hits.shift()); continue; }
        golSt.next = golemRec ? golemReplay(golSt.next) : golemStart(golSt.next);
      }
    };
    // What a golem line says it played.
    const golemWhy = (L, isAttack) => {
      const g = golem;
      const nm = (id) => skillName(id);
      const parts = [];
      if (isAttack) {
        parts.push((golemRec ? `your ${g.name}'s own ${L.name}, cast where the window's own rows end one of its casts (its skill_end rows): `
          : `your ${g.name}'s own ${L.name}, cast back to back for the whole fight whenever no cooldown cast of its is ready: `)
          + `${L.casts} casts of ${g.attack.castTime}s`
          + (L.away ? ` (${L.away} of them at another unit: the number the reader named after each landed there, so it deals nothing here and its use is the golem's all the same)` : '')
          + (g.feed ? `, less ${g.feed.per}s a stack of ${nm(g.feed.status)} standing at the use (a combo finisher adds one, up to ${g.feed.cap}, for ${g.feed.duration}s)` : ''));
        if (g.castAdd) parts.push(`+${+(g.castAdd.amount * 100).toFixed(2)}% on each from ${nm(g.castAdd.from)}`);
        // (The charge counts the HERO's attacks, so this line's hit rate
        // follows the fight's swings: more swings than the game, more
        // charged bolts and explosions.)
        if (g.charge) parts.push(`${golSt.chargedCasts} charged by ${nm(g.charge.from)} (every ${g.charge.every} of your ${g.charge.on === 'combo' ? 'combo finishers' : 'attacks'}: +${+(g.charge.add * 100).toFixed(2)}%`
          + (golemProfs.explosion ? ` and its ${g.charge.step} in a context of its own` : '')
          + `; it counts every ${g.charge.on === 'combo' ? 'finisher' : 'swing'} of yours, so a fight that ${g.charge.on === 'combo' ? 'finishes' : 'swings'} more than the game charges${golemProfs.explosion ? ' and explodes' : ''} more)`);
        if (g.overload) parts.push(`${golSt.overloadedCasts} under ${nm(g.overload.from)} (every ${g.overload.every} finishers, ${g.overload.duration}s: the overloaded step`
          + (g.overload.chain ? `; its ${g.overload.chain} goes only to OTHER enemies in range, and this fight has one` : '') + ')');
        if (g.cadence) parts.push(`${golSt.cadenceGiven} x ${g.cadence.seconds}s off your weapon skills from ${nm(g.cadence.from)} (every ${g.cadence.every} of these casts)`);
        if (g.debuffs.length) parts.push(`each hit puts ${g.debuffs.map((d) => nm(d.d.status)).join(', ')} on the target`);
        if (g.burn) parts.push(`${golSt.marksSpent} ${nm(g.burn.mark)} spent by the golem's hits for ${nm(g.burn.dot.status)} (laid by each hit of a weapon skill of yours, a sub-skill's whole play included)`);
        // (Fulminating Mark's volley rests on two server-side bodies: see
        // skills.mjs `sparkGolemOf` (g) and the audit.)
        if (g.conduitBurst) parts.push(`${golSt.bursts} free conduit volleys from ${nm(g.conduitBurst.from)} (every ${g.conduitBurst.every} ${nm(g.conduitBurst.mark)} spent: `
          + `each slotted conduit once at +${+(g.conduitBurst.add * 100).toFixed(2)}% in its own dmgMult, paying what a conduit trigger pays on onConduitTriggers - Conduit Residues' Spark, a cooldown handed back; `
          + 'ASSUMED: this client ships neither the consume that raises its onStatusConsumed nor the volley (GameObject.consumeStatus and MageComponent.triggerConduits are server-side), taken as builds 24452851 and 25632706 ship them)');
        if (g.heal) parts.push(`${+(g.heal.share * 100).toFixed(2)}% of the golem's damage healed back (${nm(g.heal.from)})`);
      } else {
        const c = g.casts.find((x) => x.id === L.key);
        parts.push(`your ${g.name}'s ${L.name} (${nm(L.from)}), ${golemRec ? "cast where the window's own rows end one of its casts (its skill_end rows)" : "cast the moment its cooldown is up and the golem's cast in hand ends"}: ${L.casts} casts`
          + (L.away ? ` (${L.away} of them at another unit, dealing nothing here)` : '')
          + (g.castAdd ? `, +${+(g.castAdd.amount * 100).toFixed(2)}% from ${nm(g.castAdd.from)}` : ''));
        if (c?.nearer && !golemRec) {
          parts.push(`its AI casts it from within ${c.range} m (aiProps.castMaxRange; the ${g.attack.name}'s is ${g.attack.range}), so the ${c.cooldown}s cadence ASSUMES the golem closes to ${c.range} m of the target, which its AI decides on the server`);
        }
      }
      parts.push('priced on your sheet as a summon\'s hit, which none of your onInflictDamageEval riders reach');
      // The pause between its casts: Foe.getSkillRecoveryTime@20089 is read
      // (skills.mjs `sparkGolemOf`, `recovery`), and what the rows show
      // beyond it is waited after every cast, measured.
      const paused = g.recovery?.pause > 0
        ? `, and ${+g.recovery.pause.toFixed(3)}s after each cast before the next, the pause the 2026-11-27 rows show (MEASURED: 1,212 bolt-to-bolt intervals, the cast time plus 0.093s on average; no field authors it)`
        : '';
      if (!golemRec) parts.push(g.recovery?.authored?.length
        ? `a recovery time is authored on ${g.recovery.authored.join(', ')} (Foe.getSkillRecoveryTime@20089) and the fight does not play it, so the cadence is the authored clock${paused}`
        : `no recovery time applies between its casts (Foe.getSkillRecoveryTime@20089: none authored on its skills or its unit, and 0 for a hero's summon), so the cadence is the authored clock${paused}`);
      return parts.join('; ');
    };
    // (Energy Accumulation's timeline, set below: "A STATUS THAT STRIKES PER STACK".)
    let advanceBolts = () => {};
    const advanceSummons = (until) => {
      advanceGolem(until);
      advanceBolts(until);
      if (!(until > summonCursor)) return;
      const dt = until - summonCursor;
      if (chargeBank && chargeBank.timerPeriod > 0) {
        chargeBank.value = Math.min(chargeBank.cap, chargeBank.value + dt / chargeBank.timerPeriod);
      }
      for (const s2 of summonState) {
        const overlap = Math.max(0, Math.min(until, s2.until) - summonCursor);
        if (overlap > 0) {
          const petSwings = overlap * s2.sp.count / s2.sp.period;
          s2.hits += petSwings;
          s2.damage += petSwings * s2.out.damage;
          if (chargeBank && chargeBank.petFed) {
            chargeBank.value = Math.min(chargeBank.cap, chargeBank.value + petSwings);
          }
        }
        // The expiry proc: a chance at a charge per pet, once per window end.
        if (chargeBank && s2.sp.elapsedChargeChance > 0
          && s2.until > summonCursor && s2.until <= until) {
          chargeBank.value = Math.min(chargeBank.cap,
            chargeBank.value + s2.sp.elapsedChargeChance * s2.sp.count);
        }
      }
      summonCursor = until;
    };
    let swings = 0, combos = 0, busy = 0, fillerTime = 0;
    // Non-DoT physical damage EVENTS, which is what a stack counter arms on.
    let physicalHits = 0;
    // EVERY damage instance, of any affinity, which is what an onInflictDamage
    // hook rolls on - the same quantity engine.mjs estimates before the fight
    // to price a proc-applied buff's uptime, except that here the fight has
    // already produced it and no estimate is needed.
    let damageEvents = 0;

    // The state everything is priced against, rebuilt only when it changes.
    // (A fight that carries crowd control opens on a state that says none
    // stands, which `bare` does not say - see `rekey`.)
    let now = ccOf ? stateOf([], [], CC_NONE) : bare;
    stateRef.now = now;
    let stateDirty = false;

    // --- A STACK THE FIGHT COUNTS -------------------------------------------
    //
    // A buff a swing, a finisher or a cast hands you a stack of, with nothing
    // on a cooldown behind it (engine.mjs `trackStack`: Raclette Pan, Devote,
    // Zealot, Brutal Frenzy, Chaos Bolts' rank-3 buff ...). The sheet the
    // fight starts from holds it AT ITS CAP, which is what it used to be
    // priced at from the first second; the fight takes off what is missing
    // while the count is below it - a DEFICIT object on the hero, `-d` stacks
    // of the same affixes, which `restat` multiplies like any count. At the
    // cap there is no object at all, so a build that sits there prices
    // exactly as it did.
    //
    // THE RULE, as read: each application adds ONE stack up to
    // props.status.maxStacks and restarts the whole status's window, and the
    // whole status goes at once when its duration runs out with nothing new
    // (GameObject.addStacks@4637 ops 130-144 clamp the count, ops 153-156
    // refresh the window; nothing decrements a stack on a timer). That a
    // refresh runs to a full duration from the application was read in
    // Status.refresh on the 2026-08-11 build; Status.refresh@15820 is a
    // server-only stub since build 25782799. MEASURED 2026-10-13: the
    // Raclette Pan's refresh row says `dur=10.63;refresh_dur=10` 0.63 s after
    // the first stack - the life now ends ten seconds after the last one -
    // and its count climbs one stack per base-attack row (0, 4, 8, 10 at the
    // first swing of four chain rounds).
    //
    // A ROLLED application (Devote's 30% a hit, the rank-3 buff's 20% a bolt)
    // is not thinned one success every 1/p events: evenly spaced arrivals
    // keep a ten-second buff that a 0.11-a-second roll feeds up for good,
    // where the real process holds it 1 - e^(-1.1) = 67% of the time. The
    // deterministic fight carries the count's EXPECTATION, exactly: a
    // distribution over (count, which application last succeeded). The
    // status stands while its last success is younger than its duration;
    // once that one is older the mass goes back to no stack, and the next
    // success starts it at one. The mean of that is the count it is priced
    // at, quantised so a cache of states stays bounded (integers stay
    // exact). A rolled fight (--fights) rolls.
    const selfStacks = stackBuffs.map((sb, i) => ({
      sb,
      // `none` is the mass with no stack standing; each entry of `runs` is
      // the mass whose last success was the application at `t`, by count.
      none: 1, runs: [],
      count: 0, expires: -Infinity,
      // (`objs`: the fight's, the same in every timeline - `stackObjs`.)
      deficit: 0, obj: null, objs: stackObjs[i],
      step: 1 / Math.ceil(20 / sb.cap),
      since: 0, area: 0, applications: 0,
    }));
    // What lapsed by `at` goes back to no stack.
    const stackPrune = (ss, at) => {
      const D = ss.sb.duration;
      while (ss.runs.length && ss.runs[0].t <= at - D) {
        const r = ss.runs.shift();
        for (let k = 1; k < r.dist.length; k++) ss.none += r.dist[k];
      }
    };
    // The count the fight held since it was last banked, up to `at`: the
    // time-weighted mean the fight reports (`area`), banked BEFORE anything
    // changes the runs - an application, or a lapse let go. Each run of the
    // mass stands at its own count until its own end (its last success plus
    // the duration), and that end falls between two decisions of the fight as
    // often as not: a press every 30 s laying a 2 s stack held it 2 s in 30,
    // where the count read at one decision and carried to the next said all 30.
    // (Rolled: the one count, to its own end.)
    const stackAccrue = (ss, at) => {
      const end = Math.min(at, fight);
      if (!(end > ss.since)) return;
      if (rand) {
        if (ss.count > 0) ss.area += ss.count * Math.max(0, Math.min(end, ss.expires) - ss.since);
      } else {
        const D = ss.sb.duration;
        for (const r of ss.runs) {
          let e = 0;
          for (let k = 1; k < r.dist.length; k++) e += k * r.dist[k];
          ss.area += e * Math.max(0, Math.min(end, r.t + D) - ss.since);
        }
      }
      ss.since = end;
    };
    const stackMean = (ss, at) => {
      stackAccrue(ss, at);
      if (rand) {
        if (ss.count > 0 && ss.expires <= at) ss.count = 0;
        return ss.count;
      }
      stackPrune(ss, at);
      let e = 0;
      for (const r of ss.runs) for (let k = 1; k < r.dist.length; k++) e += k * r.dist[k];
      return e;
    };
    // The share of the fight's mass at the cap at `at` (rolled: whether the
    // count is there).
    const stackFull = (ss, at) => {
      const cap = ss.sb.cap;
      if (rand) return ss.count >= cap && ss.expires > at ? 1 : 0;
      stackAccrue(ss, at);
      stackPrune(ss, at);
      let p = 0;
      for (const r of ss.runs) p += r.dist[cap] ?? 0;
      return p;
    };
    // Price the count as it stands at `at`: the deficit object (and, through
    // `stackMean`, the time-weighted mean for the report, banked to `at`).
    const stackSync = (ss, at) => {
      const e = stackMean(ss, at);
      let d = Math.round((ss.sb.cap - e) / ss.step) * ss.step;
      if (d < ss.step / 2) d = 0;
      if (d === ss.deficit && (d === 0 || ss.obj)) return;
      if (ss.obj) upSelf.delete(ss.obj);
      ss.deficit = d;
      ss.obj = null;
      if (d > 0) {
        let o = ss.objs.get(d);
        if (!o) {
          o = { status: `${ss.sb.status}#-${+d.toFixed(4)}`, affixes: ss.sb.affixes, stacks: -d, duration: ss.sb.duration, deficitOf: ss.sb.status };
          ss.objs.set(d, o);
        }
        ss.obj = o;
        upSelf.set(o, Infinity);
      }
      stateDirty = true;
    };
    // `n` applications at chance `p` each, at `at`.
    const stackApply = (ss, at, n, p) => {
      if (!(n > 0) || !(p > 0)) return;
      stackAccrue(ss, at);
      const cap = ss.sb.cap;
      if (rand) {
        for (let i = 0; i < Math.round(n); i++) {
          if (rand() >= p) continue;
          ss.count = Math.min(cap, (ss.expires > at ? ss.count : 0) + 1);
          ss.expires = at + ss.sb.duration;
          ss.applications++;
        }
      } else {
        stackPrune(ss, at);
        // How many of this event's rolls succeed: a whole roll at p for each
        // application, and the fraction of one at its share.
        const whole = Math.floor(n + 1e-9);
        let succ = [1];
        const roll = (q) => {
          const next = new Array(succ.length + 1).fill(0);
          for (let s = 0; s < succ.length; s++) { next[s] += succ[s] * (1 - q); next[s + 1] += succ[s] * q; }
          succ = next;
        };
        for (let i = 0; i < whole; i++) roll(p);
        if (n - whole > 1e-9) roll(p * (n - whole));
        // Every success refreshes the status, so all the mass that gained a
        // stack has THIS application as its last success.
        const dist = new Array(cap + 1).fill(0);
        for (let s = 1; s < succ.length; s++) dist[Math.min(cap, s)] += ss.none * succ[s];
        ss.none *= succ[0];
        for (const r of ss.runs) {
          for (let k = 1; k <= cap; k++) {
            if (!r.dist[k]) continue;
            for (let s = 1; s < succ.length; s++) dist[Math.min(cap, k + s)] += r.dist[k] * succ[s];
            r.dist[k] *= succ[0];
          }
        }
        ss.runs = ss.runs.filter((r) => r.dist.some((x) => x > 1e-15));
        if (dist.some((x) => x > 0)) ss.runs.push({ t: at, dist });
        ss.applications += p * n;
      }
      stackSync(ss, at);
    };

    // A STATUS THE FOE WEARS OF ITS OWN (spec `foeWears`, a replay's: { from,
    // to, d }, in order of `from`): a status the foe laid on itself, read off
    // its own rows, that changes what the hero's hits take off it - Yetiri's
    // Stunned (SpaBoss_Charge_Stunned: DamageTakenModifier ARatio 3, "Takes
    // 300% more damage", 20 s after its charge breaks a cube). The fight
    // stands it on the foe from its row's up to its row's down, among the
    // statuses the hero put there (`upFoe`), so every hit and every tick in
    // between is priced against it (damage.mjs `targetState`). MEASURED on
    // Emsay's Yetiri window of build 27121859: her numbers on Yetiri inside
    // its five stuns read x4.21 a hit (334 rows, 311 against 74) and x3.86 a
    // critical one (122 rows) of those outside them; 91 s of the 367 s
    // window held 58% of her damage.
    let foeWearAt = 0;
    const wearTo = (at) => {
      while (foeWearAt < foeWears.length && foeWears[foeWearAt].from <= at + 1e-9) {
        const w = foeWears[foeWearAt++];
        if (w.to > at) { upFoe.set(w.d, w.to); stateDirty = true; }
      }
    };
    const refresh = (at) => {
      if (foeWears.length) wearTo(at);
      for (const ss of selfStacks) stackSync(ss, at);
      for (const fr of foeRolls.values()) foeRollSync(fr, at);
      for (const [b, exp] of upSelf) if (exp <= at) { upSelf.delete(b); stateDirty = true; }
      for (const [d, exp] of upFoe) if (exp <= at) { upFoe.delete(d); stateDirty = true; }
      // A control's window starts and ends on the clock, not on an event: what
      // stands is asked again when a window was landed or the clock has passed
      // the next start or end (`ccEdge`), and not otherwise.
      let cc = now.cc ?? null;
      if (ccOf && (ccStale || at >= ccEdge)) {
        ccWins = ccWins.filter((w) => w.until > at);
        cc = ccAt(at);
        ccEdge = ccWins.reduce((m, w) => Math.min(m, w.from > at ? w.from : w.until), Infinity);
        ccStale = false;
        if (cc.key !== now.cc?.key) stateDirty = true;
      }
      if (stateDirty) { now = stateOfUp(upSelf, upFoe, cc); stateDirty = false; stateRef.now = now; }
      return now;
    };
    // An INFUSION's part - a set's dot, a step its script plays - is priced
    // as it was before the fight counted stacks: every counted stack at the
    // cap the sheet holds, whatever the count stands at. Nothing about an
    // infusion has been measured on a wearer, and this pass does not move it.
    // (The crowd control standing on the foe stays in it: see "CROWD CONTROL
    // ON THE FOE".)
    let capFor = null, capOf = null;
    const stateFor = (part) => {
      if (part?.source !== 'infusion') return now;
      if (capFor !== now) {
        capFor = now;
        capOf = now.self.some((b) => b.deficitOf) ? stateOf(now.self.filter((b) => !b.deficitOf), now.target, now.cc ?? null) : now;
      }
      return capOf;
    };
    // HOW LONG A PRESSED SELF-BUFF STOOD, per status: the union of its lives
    // inside the fight - what `bench verify` sets beside the share of the
    // window's hits it stood at in the capture (a fight that presses Battle
    // Shout on cooldown holds it about 15% of 200 s; a window recorded block
    // by block may hold it at 6% of its hits). Reported, never priced.
    // A life ends where the fight's own clock for that status stands
    // (`upUntil`: the latest expiry a buff of it holds in `upSelf`), which a
    // press sets and a weapon skill's charge coming back while it stands
    // (`extendOn`, below) moves on: Mystic Continuum's half second a charge
    // held the 2026-10-13 Mage's Mystic Empowerment 18 s a press in her
    // fight, and the span, cut at the row's 15 s, said 15.
    const selfSpans = new Map();
    const upUntil = (status) => {
      let end = -Infinity;
      for (const [x, exp] of upSelf) if (x.status === status && exp > end) end = exp;
      return end;
    };
    const selfSpan = (b, at) => {
      const until = upUntil(b.status);
      const s = selfSpans.get(b.status);
      if (!s) {
        // (A twin its script swaps in on a roll is this buff too, under its
        // own id: `twins`, skills.mjs, which a capture is read for as well.)
        selfSpans.set(b.status, { status: b.status, name: b.name ?? b.status, from: b.from ?? null, ...(b.twins?.length ? { twins: b.twins } : {}),
          start: at, until, seconds: 0, casts: 1 });
        return;
      }
      s.casts++;
      if (s.until > at) { s.until = until; return; }
      s.seconds += Math.max(0, Math.min(s.until, fight) - Math.min(s.start, fight));
      s.start = at; s.until = until;
    };
    // A STATE THE HERO ENTERS (engine.mjs, and skills.mjs "A STATE THE HERO
    // ENTERS"): a status a talent puts up on a press this fight plays - on
    // the n-th release of k prayers at once (the Ascendancy root), or on every
    // press of one named skill (Ascendant Crusader) - and what rides its
    // entry: another status put up with it (Luon Shield's shield), cooldowns
    // handed back (Transcendance, Nova of Absolution, Luminous Path). ONE buff
    // object a status, whatever route put it up, so a second route renews the
    // same life rather than stacking a second copy of its rows; the root's
    // entry is fresh (it removes the state before it adds it), so a whole
    // life either way. The count a route keeps lives in this timeline and
    // starts at nought - a fight starts cold - and is dropped when the
    // counter's own row would have run out.
    const stRoutes = new Map();
    for (const r of stateBuffs?.routes ?? []) {
      if (!stRoutes.has(r.cast)) stRoutes.set(r.cast, []);
      stRoutes.get(r.cast).push({ r, n: 0, until: -Infinity });
    }
    // (...and a COUNTED state a replay's rows follow is entered where they have
    // it go up, not where a count from nought would: a window opens mid-count,
    // and one release out shifts every entry after it. A release takes the row
    // within ENTRY_SLACK of it (`fedEntry`); a row no release took - its press
    // was refused here - is entered by itself once that has passed
    // (`feedStatusesTo`). MEASURED on the level-35 Priest's Yet'Ina pulls of
    // 2026-12-19: 28 and 42 of her Castigate bolts fell inside Ascendancy,
    // where the count from the pull put 36 and 48 there.)
    const ENTRY_SLACK = 0.35;
    const fedEntries = new Map();
    for (const list of stRoutes.values()) {
      for (const { r } of list) {
        const status = r.buff.status;
        if (!r.trigger?.every || !fedStatuses.has(status) || fedEntries.has(status)) continue;
        const own = statusFeeds.filter((f) => f.status === status);
        const ons = own.filter((f) => f.ev === 'on').map((f) => ({ t: f.t, buff: r.buff, used: false }));
        // (A first row that is no going up: it stood as the window opened.)
        if (own[0].ev !== 'on') ons.unshift({ t: -ENTRY_SLACK, buff: r.buff, used: false });
        fedEntries.set(status, ons);
      }
    }
    const fedEntry = (status, at) => fedEntries.get(status)?.find((e) => !e.used && Math.abs(e.t - at) <= ENTRY_SLACK) ?? null;
    // `by`: the press whose route entered it, and `ownSpent` where that press
    // still holds the charge it is about to spend whatever lands first -
    // its release is the onStep of its spending step and it held all its
    // charges at the press - which a reset of its own on a build that spends
    // regardless (engine.mjs, `ownEntrySpent`) leaves as it is: nothing back.
    const stEntered = (status, at, by = null) => {
      for (const x of swRepl) if (x.r.of === status) swArm(x, at);
      for (const g of stateBuffs?.gains ?? []) {
        if (g.of !== status) continue;
        upSelf.set(g.buff, at + lifeOf(g.buff));
        stateDirty = true;
        selfSpan(g.buff, at);
      }
      for (const rs of stateBuffs?.resets ?? []) {
        if (rs.of !== status) continue;
        for (const id of rs.targets) {
          const i = actives.findIndex((a) => a.prof.id === id);
          if (i < 0) continue;
          const tl = stateResets.get(rs.from) ?? { entries: 0, given: 0 };
          tl.entries++;
          if (by?.ownSpent && id === by.cast && rs.ownEntrySpent?.includes(id)) {
            tl.spentAnyway = (tl.spentAnyway ?? 0) + 1;
          } else if (state[i].charges < actives[i].maxCharges) {
            resetClock(state[i], actives[i].maxCharges, at);
            tl.given++;
          }
          stateResets.set(rs.from, tl);
        }
      }
    };
    // AN AURA LAID ONLY ON A STATE THAT ALREADY STANDS (engine.mjs: a
    // companion its script plays in onReceiveStatusEval behind
    // hasStatus(the state) - Divine Aura on build 26954612, whose Eval hook
    // takes the application's context, an st.StatusApplyContext, before the
    // stacks land, and Mokshi_ChrysalisStatus.onReceiveStatusEval@41006 (build 26954612)
    // refuses one by writing its stackAmount to 0), as the attempt hook does
    // (THE GATE CONVERTS, below): so hasStatus holds only when the state stood
    // before. A fresh entry - the root removes the state, which ends the aura
    // (onStatusEnd stops its areas), and adds it - lays none; an application
    // to a state that stands lays it, and it then lasts as long as the state
    // does. Build 27062809's Divine Aura is no such aura: it plays it from
    // onReceiveStatus, which takes the status received (an st.skill.Status,
    // after it landed), with no test in front - stopAreas then playStep
    // (script.skills.Priest_Talent_DivineAura.onReceiveStatus@40592, build 27062809, ops 0-21) -
    // so it stands exactly while the state does, its rows the state's own
    // (engine.mjs), and nothing here lays it.
    const stAuras = stateBuffs?.auras ?? [];
    const auraSync = (host, at) => {
      for (const a of stAuras) {
        if (a.of !== host.status || !(upSelf.get(a.buff) > at)) continue;
        upSelf.set(a.buff, upSelf.get(host));
        const sp = selfSpans.get(a.buff.status);
        if (sp) sp.until = upUntil(a.buff.status);
      }
    };
    const auraEnd = (host, at) => {
      for (const a of stAuras) {
        if (a.of !== host.status || !(upSelf.get(a.buff) > at)) continue;
        upSelf.delete(a.buff);
        stateDirty = true;
        const sp = selfSpans.get(a.buff.status);
        if (sp && sp.until > at) sp.until = at;
      }
    };
    const auraLay = (host, at) => {
      for (const a of stAuras) {
        if (a.of !== host.status) continue;
        upSelf.set(a.buff, upSelf.get(host));
        stateDirty = true;
        selfSpan(a.buff, at);
      }
    };
    // (`only`: a prayer started beside a release lays what it lays, and no more.)
    const stateUp = (castId, at, ready, readyRows = null, heldAll = false, only = null) => {
      for (const x of stRoutes.get(castId) ?? []) {
        const { r } = x;
        if (!readyAllows(r, ready)) continue;
        // (A status a released PRAYER lays on you - Prayer: Virtue's shield -
        // goes up only on a release that finds that prayer ready.)
        if (r.trigger?.prayer && !readyRows?.has(r.trigger.prayer)) continue;
        if (only && r.trigger?.prayer !== only) continue;
        const every = r.trigger?.every;
        const row = fedEntry(r.buff.status, at);
        if (every && fedEntries.has(r.buff.status)) {
          if (!row) continue;
        } else if (every) {
          if (!(x.until > at)) x.n = 0;
          x.n += 1;
          if (x.n < every.n) { x.until = every.within > 0 ? at + every.within : Infinity; continue; }
          x.n = 0;
          x.until = -Infinity;
        }
        if (row) row.used = true;
        const fresh = r.trigger?.reapply === 'fresh';
        const standing = upSelf.get(r.buff) > at;
        if (fresh) auraEnd(r.buff, at);
        upSelf.set(r.buff, at + lifeOf(r.buff));
        stateDirty = true;
        selfSpan(r.buff, at);
        if (!fresh && standing) auraLay(r.buff, at);
        stEntered(r.buff.status, at, { cast: castId, ownSpent: !!r.beforeSpend && heldAll });
      }
    };
    // What a cast puts up. Only the TIMED buffs: the permanent ones are already
    // in the sheet the fight started from, and applying them again would count
    // them twice.
    // `ready` is how many prayers the pressing cast finds ready, for a status
    // its script hands out only at a count of them (`readyAllows`). A press
    // that releases nothing passes none, and such a status is not put up.
    const setUp = (applies, at, ready = null, hits = 1) => {
      for (const b of applies?.self ?? []) {
        if (!timedIds.has(b.status) || !readyAllows(b, ready)) continue;
        upSelf.set(b, at + lifeOf(b));
        stateDirty = true;
        selfSpan(b, at);
      }
      for (const d of applies?.target ?? []) {
        if (!readyAllows(d, ready)) continue;
        // A status the target turns away never stands on it (`foeRefuses`
        // below: a slow or a root on a Boss). Its window used to open all the
        // same - worth nothing itself, the rows that are refused carry only
        // MoveSpeedFactor - and whatever counts the statuses on the foe counted
        // it: Gash read one status more than the target wore.
        if (foeRefuses?.has(d.status)) continue;
        // ...and one its script lands at a chance is landed at it (`foeRoll`).
        const p = (d.trigger?.chance ?? 1) * (d.trigger?.critGated ? critChance : 1);
        // What it counts as a status LANDED (`foeApplied`) stays what it was
        // before the fight read the chance: one application a cast, and none
        // for a debuff behind a crit of the cast's own, which the reader
        // refused then - whatever the crit chance, so a cast certain to crit
        // hears none either. Every reader of that count is an infusion's
        // (Hive Venom's rider on the statuses you land, a counter of one
        // named status: infusion.mjs builds them all), and nothing about an
        // infusion moves for the roll. The share that stands is the roll's.
        // (The game's count is the chance on each instance that raises the
        // hook, as `put` counts a rolled dot - Ravenous Sprout 3 x 0.45 =
        // 1.35 a Scatterbloom; the share at least one lands, 0.83, is
        // neither. Taking the game's count moves an infusion line, which is
        // the user's call: the audit's entry on this debuff says so.) A debuff
        // whose chance is nothing never lands, and is not heard.
        const heard = !d.trigger?.critGated && p > 0;
        if (p < 1) {
          foeRoll(d, at, p, hits);
          if (heard) foeApplied(d.status, 1, at);
          continue;
        }
        upFoe.set(d, at + (d.duration > 0 ? d.duration : fight));
        stateDirty = true;
        if (heard) foeApplied(d.status, 1, at);
      }
    };
    // --- THE WINDOW THE TALENTS OPEN (`swSpec`, above `runOne`), this run ----
    const sw = swSpec ? {
      until: -Infinity, nextTick: Infinity, lifeFrom: 0, upSeconds: 0,
      // the use counter (`uses` appliers), each named use's count, and each
      // pool-full applier's cooldown
      count: 0, countUntil: -Infinity, named: new Map(), poolCd: new Map(),
      // the proc's counter
      stacks: 0, stacksUntil: -Infinity,
      credit: new Map(),
      applied: 0, refreshed: 0, by: new Map(), extended: 0, extendedBy: 0,
      ticks: 0, tickPaid: 0, procs: 0, spends: 0, lapsed: 0, gainPaid: new Map(),
      // each sorting companion's array, in the order its script lists it at
      // the fight's start (the script's own `final attributes = [...]`), the
      // pair standing, and how often each pair went up; and the presses the
      // schedule refused that were uses all the same
      order: new Map(swBest.map((b) => [b, [...b.c.best.among]])), pairOn: new Map(), pairs: new Map(), refusedUses: 0,
    } : null;
    for (const l of swLines) { l.fires = 0; l.damage = 0; l.heal = 0; l.shield = 0; l.hits = 0; l.split = null; }
    const swUp = (at) => !!sw && at < sw.until;
    // ONE APPLICATION'S SORT (`swBest`): the client's insertion sort over the
    // script's array as the last application left it, the comparator's value
    // tests on the live sheet - the window and the pair standing in it - and
    // then each weapon's primaries; the pair of its first two goes up, and
    // every other pair of the set comes down (the script's loop over them).
    const swPick = (at) => {
      if (!swBest.length) return;
      const sh = sheetOf ? sheetOf(refresh(at)) : null;
      const val = (atb) => sh?.get(atb) ?? 0;
      for (const b of swBest) {
        const { tests, slots } = b.c.best;
        const cmp = (a1, a2) => {
          const v = { a: val(a1), b: val(a2) };
          for (const t of tests) if (t.op === '>' ? v[t.l] > v[t.r] : v[t.l] < v[t.r]) return t.ret;
          for (const s of slots) {
            const prim = b.c.primaries?.[s];
            if (!prim) continue;
            const h1 = prim.includes(a1), h2 = prim.includes(a2);
            if (h1 && !h2) return -1;
            if (!h1 && h2) return 1;
          }
          return 0;
        };
        const ord = sw.order.get(b);
        for (let i = 1; i < ord.length; i++) {
          for (let j = i; j > 0 && cmp(ord[j], ord[j - 1]) < 0; j--) [ord[j - 1], ord[j]] = [ord[j], ord[j - 1]];
        }
        const pair = b.c.best.pairs.find((p) => (p.atbs[0] === ord[0] || p.atbs[0] === ord[1]) && (p.atbs[1] === ord[0] || p.atbs[1] === ord[1]));
        const obj = pair ? b.objs.get(pair) : null;
        const was = sw.pairOn.get(b) ?? null;
        if (was && was !== obj) upSelf.delete(was);
        if (obj) {
          upSelf.set(obj, sw.until);
          sw.pairs.set(obj.status, (sw.pairs.get(obj.status) ?? 0) + 1);
        }
        sw.pairOn.set(b, obj);
        stateDirty = true;
      }
    };
    // One of its scripts' rolls: rolled, on the timelines' die, or thinned.
    const swRoll = (key, p) => {
      if (!(p > 0)) return false;
      if (p >= 1) return true;
      if (rand) return rand() < p;
      if (back) return back(`selfwin:${key}`) < p;
      const c = (sw.credit.get(key) ?? 0) + p;
      sw.credit.set(key, c >= 1 - 1e-9 ? c - 1 : c);
      return c >= 1 - 1e-9;
    };
    // The window's clock on the hero, and its span for the report.
    const swHold = () => {
      upSelf.set(swObj, sw.until);
      for (const o of sw.pairOn.values()) if (o && upSelf.has(o)) upSelf.set(o, sw.until);
      stateDirty = true;
      const sp = selfSpans.get(swObj.status);
      if (sp) sp.until = upUntil(swObj.status);
    };
    // Its own loop: a point at each application and one every `every` after,
    // while it stands (an authored GainAtb step: the raw gain factor).
    const swTicks = (upTo) => {
      const tk = swSpec.tick;
      if (!tk) return;
      while (sw.nextTick <= upTo + 1e-9 && sw.nextTick < sw.until && sw.nextTick < fight) {
        const at = sw.nextTick;
        const p = pools.get(tk.atb);
        const before = p ? p.value : 0;
        earn(tk.atb, tk.amount, false);
        sw.ticks++;
        sw.tickPaid += p ? p.value - before : 0;
        sw.nextTick += tk.every;
        swPoolFull(at);
      }
    };
    // An application: a new life, or the one standing put back to its row's
    // life (never shorter than it has left).
    const swApply = (at, from) => {
      swTicks(at);
      const tl = sw.by.get(from) ?? { on: 0, refresh: 0 };
      if (at < sw.until) {
        sw.until = Math.max(sw.until, at + swSpec.duration);
        sw.refreshed++; tl.refresh++;
        swHold();
      } else {
        if (sw.until > -Infinity) sw.upSeconds += Math.max(0, Math.min(sw.until, fight) - sw.lifeFrom);
        sw.lifeFrom = at;
        sw.until = at + swSpec.duration;
        sw.nextTick = at;
        sw.applied++; tl.on++;
        upSelf.set(swObj, sw.until);
        stateDirty = true;
        selfSpan(swObj, at);
      }
      sw.by.set(from, tl);
      // (onReceiveStatus, on a new life and on a refresh alike.)
      swPick(at);
      swTicks(at);
    };
    // A stretch, while it stands.
    const swExtend = (at, on, status = null) => {
      if (!(at < sw.until)) return;
      let by = 0;
      for (const x of swSpec.extenders ?? []) if (x.on === on && (on !== 'status' || x.status === status)) by += x.by;
      if (!(by > 0)) return;
      sw.until += by;
      sw.extended++; sw.extendedBy += by;
      swHold();
    };
    // The pool at its cap puts it up, off the cooldown status's clock.
    const swPoolFull = (at) => {
      for (const a of swSpec.appliers) {
        if (a.kind !== 'pool-full' || at < (sw.poolCd.get(a.from) ?? -Infinity)) continue;
        const p = pools.get(a.atb);
        if (!p || !Number.isFinite(p.max) || p.value < p.max - 1e-9) continue;
        sw.poolCd.set(a.from, at + a.cooldown);
        swApply(at, a.from);
      }
    };
    // A gain its scripts pay (addAtb: the live gain factor).
    const swEarn = (g, at) => {
      const p = pools.get(g.atb);
      const before = p ? p.value : 0;
      earn(g.atb, g.amount, g.addAtb === true);
      sw.gainPaid.set(g.from, (sw.gainPaid.get(g.from) ?? 0) + (p ? p.value - before : 0));
      swPoolFull(at);
    };
    // A line of its own, booked as a trigger's is - and its hits are the
    // owner's damage instances like any other: they feed the pools, the
    // crit-gated Rage of an onInflictDamage script (Seasoned Soldier), and
    // what counts instances - every damage event, the physical ones a stack
    // counter or an ultimate's counter arms on, and a Magic counter's.
    const critGains = (rotation.resources?.gains ?? [])
      .filter((g) => paidPerCrit(g) && pools.has(g.atb));
    // ...paid on each critical damage instance of its root that the hero's
    // own hits make (`hit.isPhysical && hit.critical`: Seasoned Soldier), at
    // every place the fight books one - a press, a swing, a proc, a sub-use,
    // a pass, a strike - `n` times what `o` prices. It was paid once a press
    // or a swing at the crit chance, whatever the cast's root or count of
    // hits: so Raging Smash, a class cast, and Energy Accumulation's strikes
    // paid none, and Freezing Blast, all Magic, paid one. MEASURED on
    // Emsai's 2026-11-28 dummy window (snapshot 18): 60 Physical critical
    // strikes in the rows, where the replay paid 38.6 Rage for them.
    const critEarn = (o, n = 1) => {
      if (!critGains.length || !o || !(n > 0)) return;
      for (const g of critGains) {
        const k = g.affinity === 'Physical' ? (o.physicalCrits ?? 0)
          : g.affinity === 'Magic' ? (o.magicCrits ?? 0) : (o.crits ?? 0);
        if (k > 0) earn(g.atb, g.amount * (g.chance ?? 1) * k * n, g.liveFactor !== false);
      }
    };
    const swBook = (line, o, at, share = 1) => {
      line.fires += share;
      line.damage += o.damage * share;
      line.heal += (o.heal ?? 0) * share;
      line.shield += (o.shield ?? 0) * share;
      line.hits += (o.hits ?? 1) * share;
      damageEvents += (o.hits ?? 1) * share;
      physicalHits += (o.hitsPhysical ?? 0) * share;
      if (ults.length) ultFeed((o.hitsPhysical ?? 0) * share, at);
      if (o.damage > 0) landed((o.hits ?? 1) * share);
      mcFeed(o, share, at, line.prof.id);
      noteCrits(at, o.magicCrits ?? 0, o.magicCritHits ?? 0, share);
      splitAdd(line, o, share);
      feedPools(o, at, line.prof.id, share);
      critEarn(o, share);
    };
    // A USE - a press, or a sub-skill a press fires: what puts the window up
    // on a use, and the proc's spend.
    const swUse = (prof, at) => {
      for (const a of swSpec.appliers) {
        if (a.kind === 'uses') {
          if (!a.types.includes(prof.type)) continue;
          if (!(at < sw.countUntil)) sw.count = 0;
          sw.count++;
          if (sw.count < a.count) { sw.countUntil = at + a.within; continue; }
          sw.count = 0; sw.countUntil = -Infinity;
          swApply(at, a.from);
        } else if (a.kind === 'use-of' && prof.id === a.skill) {
          const n = sw.named.get(a.from) ?? 0;
          sw.named.set(a.from, n + 1);
          if ((a.first && n === 0) || swRoll(a.from, a.chance)) swApply(at, a.from);
        }
      }
      // The named skill's use with the counter at its cap: the counter goes,
      // and the area its script starts (or the step it plays) is played,
      // priced as it stands now.
      const sp = swProc?.spend;
      if (sp && prof.id === sp.skill && swProc.stack.cap && at < sw.stacksUntil && sw.stacks >= swProc.stack.cap) {
        sw.stacks = 0; sw.stacksUntil = -Infinity; sw.spends++;
        swBook(swSpendLine, hit(swSpendLine.prof, refresh(at)), at);
      }
    };
    // The damage instances of a base attack, at `at`: the proc rolls on each
    // while the window stands, and each play lays a stack of its counter -
    // which is a status received, and what waits on that runs. (A weapon
    // skill's too, where the proc's script asks for them: `swSkillHits`.)
    const swAttackHits = (at, n) => {
      if (!swProc || !swUp(at) || !(n > 0)) return;
      const p = Math.min(1, swProc.chance + (swProc.plus ?? 0));
      let k = 0;
      const whole = Math.floor(n + 1e-9);
      for (let i = 0; i < whole; i++) if (swRoll(swProc.from, p)) k++;
      if (n - whole > 1e-9 && swRoll(swProc.from, p * (n - whole))) k++;
      if (!k) return;
      const o = hit(swProcProf, now);
      const st = swProc.stack;
      for (let i = 0; i < k; i++) {
        swBook(swProcLine, o, at);
        sw.procs++;
        sw.stacks = Math.min(st.cap ?? Infinity, (at < sw.stacksUntil ? sw.stacks : 0) + 1);
        sw.stacksUntil = st.duration > 0 ? at + st.duration : Infinity;
        swExtend(at, 'status', st.status);
        for (const g of swSpec.gains ?? []) {
          if (g.on !== 'status' || g.status !== st.status || !swUp(at)) continue;
          if (swRoll(`${g.from}:${g.status}`, g.chance)) swEarn(g, at);
        }
      }
    };
    // A weapon skill's damage instances, where the proc rolls on those too
    // (build 27062809's Slam: `dmg.skill.isBaseAttack() || dmg.isWeaponSkill`,
    // BaseSkill.isWeaponSkill@12060: types 7 and 8). Raised where the fight
    // raises the weapon-skill-hit event (a press, a sub-skill's use), on the
    // hits that event counts: a floor like that event's.
    const swSkillHits = (at, n) => { if (swProc?.weaponSkills) swAttackHits(at, n); };
    // A weapon skill's first hit, while the window stands.
    const swFirstHit = (at) => {
      if (!swUp(at)) return;
      for (const g of swSpec.gains ?? []) if (g.on === 'weapon-skill-first-hit') swEarn(g, at);
    };
    // THE FINISHER'S BANKS A NAMED CAST ARMS (`finisherBanks`, skills.mjs
    // `talentArmedRegisters`: Unbroken Streak). Each use of the armer adds a
    // stack to the bank's cap and puts its life back; the next finisher's use
    // writes per x stacks into its context - the one additive bracket, every
    // hit of it - and the status stops itself (`stop()`).
    const fbState = finisherBanks.map((b) => ({ b, stacks: 0, until: -Infinity, arms: 0, spent: 0, combos: 0 }));
    const fbArm = (id, at) => {
      for (const f of fbState) {
        if (f.b.armedBy !== id) continue;
        f.stacks = Math.min(f.b.cap, (at < f.until ? f.stacks : 0) + 1);
        f.until = f.b.life > 0 ? at + f.b.life : Infinity;
        f.arms++;
      }
    };
    const fbSpend = (at) => {
      let add = 0;
      for (const f of fbState) {
        if (!(at < f.until) || !(f.stacks > 0)) continue;
        add += f.b.per * f.stacks;
        f.spent += f.stacks; f.combos++;
        f.stacks = 0; f.until = -Infinity;
      }
      return add;
    };
    // THE BANKS A RELEASE OF PRAYERS LAYS (`prayerBanks`, skills.mjs
    // `prayerBankOf`: Hysterical and Skillful Prayer). A stack a prayer
    // released while the state stood before the release; the next finisher's,
    // or weapon skill's, use writes per x stacks into its context and stops the
    // status, and one that finds it full starts a prayer besides. In a replay
    // whose rows hold the status, the rows hold the count.
    const pbState = prayerBanks.map((b) => ({ b, fed: fedStatuses.has(b.status), stacks: 0, until: -Infinity, arms: 0, spent: 0, uses: 0, free: 0, lost: 0 }));
    const pbArm = (n, at) => {
      for (const p of pbState) {
        if (p.fed || !(upUntil(p.b.while) > at)) continue;
        p.stacks = Math.min(p.b.cap, (at < p.until ? p.stacks : 0) + n);
        p.until = p.b.life > 0 ? at + p.b.life : Infinity;
        p.arms += n;
      }
    };
    const pbSpend = (by, at) => {
      let add = 0;
      for (const p of pbState) {
        if (p.b.spentBy !== by || !(p.stacks > 0) || !(at < p.until)) continue;
        add += p.b.per * p.stacks;
        p.spent += p.stacks; p.uses++;
        const full = p.stacks >= p.b.cap;
        p.stacks = 0; p.until = -Infinity;
        if (full && p.b.free && freePrayer(p.b.free, at)) p.free++;
      }
      return add;
    };
    // A PRAYER STARTED BESIDES A RELEASE: what Judgment's release of it plays -
    // its lines, what it opens on you, the status it lays - with its charge
    // left as it was (measured: skills.mjs `prayerBankOf`).
    const freePrayer = (row, at) => {
      const lines = triggers.filter((g) => g.on === 'parent' && g.row === row && g.window?.charges);
      for (const g of lines) {
        // (Its own release, so its own bracket: what stands as it starts.)
        wentUp(g.prof.id, at);
        const out = hit(g.prof, stateFor(g));
        payLine(g, out, 1, at);
        openedBy(g, out, 1, at);
      }
      for (const [castId, routes] of stRoutes) if (routes.some((x) => x.r.trigger?.prayer === row)) stateUp(castId, at, 1, new Set([row]), false, row);
      return lines.length > 0;
    };
    // COOLDOWN HANDED BACK EVERY SO MANY POINTS SPENT (`spendBanks`, skills.mjs
    // `spendBanksOf`: Combat Focus). The points the pool LOST climb a count;
    // at `every` the count drops by it - once a spend - and every active of
    // the types it names gets `seconds` off what is left of its recharge.
    // In a replay whose rows hold the counter's status (`b.status`, the
    // count the script writes with setStatus), the rows say where each
    // hand-back came: the status goes off where the count drops to nothing.
    // There the fight hands back, and keeps no count of its own: one spend
    // the replay refused or paid late put every hand-back after it a press
    // out. MEASURED on Emsai's 2026-11-28 window: the counter went off 16
    // times, three times between each pair of Electrified Grounds 17.2 s
    // apart, where the replay's count, a Raging Smash short on some
    // timelines, gave two and refused the second ground on all of them.
    const sbState = spendBanks.map((b) => ({ b, accum: 0, fires: 0, given: 0, fed: !!b.status && fedStatuses.has(b.status) }));
    const sbGive = (s) => {
      s.fires++;
      for (let i = 0; i < actives.length; i++) {
        if (!s.b.types.includes(actives[i].prof.type) || !(actives[i].cooldown > 0)) continue;
        if (state[i].charges >= actives[i].maxCharges) continue;
        state[i].nextCharge -= s.b.seconds;
        s.given += s.b.seconds;
      }
    };
    const sbSpent = (atb, lost) => {
      if (!(lost > 0)) return;
      for (const s of sbState) {
        if (s.b.atb !== atb || s.fed) continue;
        s.accum += lost;
        if (s.accum < s.b.every - 1e-9) continue;
        s.accum -= s.b.every;
        sbGive(s);
      }
    };
    // A DEBUFF A CAST LANDS AT A CHANCE - a roll in its script, or a crit of
    // its own hits (`critGated`: Sinister Strike's Sinister Fracture, on a
    // critical one of its two instances) - rolled on each damage instance or
    // hit where its hook is raised per instance (`trigger.per`). `setUp`
    // used to put every such debuff up on every cast: Scatterbloom's
    // Ravenous Sprout (Ipheion, Star Blossom), 45% a petal, stood whole from
    // the first finisher.
    // The deterministic fight carries the expectation, the way it carries a
    // rolled stack on the hero (`selfStacks`): the share of the mass whose
    // last success is younger than the status's life, priced as that share
    // of its affixes (`stacks`, which the target's state scales by), to the
    // twentieth. A rolled fight rolls.
    const foeRolls = new Map();
    const foeRoll = (d, at, p, hits) => {
      const per = d.trigger?.per;
      const n = per === 'instance' || per === 'hit' ? Math.max(1, Math.round(hits ?? 1)) : 1;
      const q = 1 - Math.pow(1 - Math.min(1, p), n);
      if (!(q > 0)) return;
      const life = d.duration > 0 ? d.duration : fight;
      if (rand) {
        if (rand() < q) { upFoe.set(d, at + life); stateDirty = true; }
        return;
      }
      let fr = foeRolls.get(d);
      if (!fr) {
        let objs = foeRollObjs.get(d);
        if (!objs) foeRollObjs.set(d, (objs = new Map()));
        foeRolls.set(d, (fr = { d, life, runs: [], k: 0, obj: null, objs }));
      }
      for (const r of fr.runs) r.m *= 1 - q;
      fr.runs.push({ t: at, m: q });
      foeRollSync(fr, at);
    };
    const foeRollSync = (fr, at) => {
      fr.runs = fr.runs.filter((r) => r.t > at - fr.life && r.m > 1e-12);
      const up = fr.runs.reduce((s, r) => s + r.m, 0);
      const k = Math.round(up * 20) / 20;
      const until = fr.runs.length ? fr.runs[fr.runs.length - 1].t + fr.life : -Infinity;
      if (k === fr.k && (k === 0 || fr.obj)) { if (fr.obj) upFoe.set(fr.obj, until); return; }
      if (fr.obj) upFoe.delete(fr.obj);
      fr.k = k;
      fr.obj = null;
      if (k > 0) {
        let o = fr.objs.get(k);
        if (!o) fr.objs.set(k, (o = { ...fr.d, stacks: (fr.d.stacks ?? 1) * k, rolledShare: k }));
        fr.obj = o;
        upFoe.set(o, until);
      }
      stateDirty = true;
    };

    // --- what the build lands ON THE FOE, as events --------------------------
    //
    // Four events a kit never needed and a set passive rides. Each is raised
    // where this fight already does the thing the game's hook is named for:
    //
    //   status-apply      a status of the build's lands on the foe - `put`
    //                     (a dot), `setUp` (a debuff), a pool feed, a control
    //                     the cast applies, one of the stacking debuffs below
    //   cc-apply          a cast ATTEMPTS a crowd control (onTryAddStatus)
    //   knockback         an effect of the cast knocks what it hits
    //                     (onApplyKnockback)
    //   weapon-skill-hit  a damage instance of a weapon skill
    //                     (onInflictDamage behind `dmg.isWeaponSkill`)
    //
    // The counts are EXPECTED, like every other event here - a 20% proc on a
    // two-hit swing is 0.4 of an application - and a rider takes whole
    // applications off a running credit, the way `put` thins a proc.
    //
    // A FLOOR, all four: a status the fight holds no state for (a counter on
    // the foe) and a control or a knock inside a step the cast does not play
    // itself are not counted; nor is a knock that authors no force, which is
    // only tallied (`knock-no-force`, no hook of its own - nothing can ride
    // it).
    //
    // ...and so are the statuses the fight keeps in a REGISTER OF THEIR OWN
    // rather than through `put` or `setUp`: the doses a cast lays toward a
    // gated status (`gates`: each is an addStatus on the target, and a
    // re-dose goes through GameObject.addStacks@4637 (build 25959898; a server-only
    // stub on 26954612), which raises the hook a
    // status-application rider is written in), the mark a weapon skill
    // leaves for the next finisher (`comboMark`), the stacks a detonating
    // mark collects (`detoState`). None of them is raised as a status landed.
    // What a dose pass CONVERTS is - the gated status goes through `put`.
    // Counted, the doses alone are some 450 more applications in a 200 s
    // fight of a poison build, and move nothing there: the one rider that
    // rides them is at its cap from the conversions already.
    //
    // A status the TARGET TURNS AWAY is not a status landed, wherever the
    // fight would have counted it (`rotation.foeRefuses`, the plan's answer
    // for this target - ent.GameObject.canReceiveStatus@4634 refuses a
    // crowd-control status on an immune unit before anything is applied).
    // The ATTEMPT is still raised: that is `cc-apply`, a different hook. What
    // the fight does with a refused debuff's own window is not changed here -
    // `setUp` opens it as it always has.
    const foeRefuses = rotation.foeRefuses ?? null;
    const eventCount = { 'status-apply': 0, 'cc-apply': 0, knockback: 0, 'weapon-skill-hit': 0, 'knock-no-force': 0 };
    // A STACKING DEBUFF AN EVENT APPLIES. One more stack per application up to
    // the cap, the whole status gone at once when its duration runs out with
    // no new application (GameObject.addStacks@4637 on build 25959898: ops 130-144 clamp the count, ops
    // 153-156 refresh the window on every positive application; nothing
    // decrements a stack on a timer). The fight holds it as ONE object per
    // stack count, so the pricing cache keys on how many are up.
    // (...and the debuff a charge's hits lay, `acSt`: each spend one application.)
    const foeStacks = [...(rotation.foeDebuffs ?? []), ...(attackCharges ?? []).filter((b) => b.debuff)
      .map((b) => ({ status: b.debuff.status, name: b.debuff.name, affixes: b.debuff.affixes, cap: b.debuff.cap, duration: b.debuff.duration, on: [`charge:${b.status}`] }))].map((fd, i) => ({
      fd, stacks: 0, obj: null, expires: -Infinity, credit: 0, since: 0,
      applied: 0, consumed: 0, stackSeconds: 0, upSeconds: 0,
      // (The fight's, the same in every timeline - `foeStackObjs`: the list is
      // the plan's, in the plan's order, whichever timeline reads it.)
      byStacks: (foeStackObjs[i] ??= Array.from({ length: fd.cap + 1 }, (_, k) => (k
        ? { status: `${fd.status}#${k}`, affixes: fd.affixes, stacks: k, duration: fd.duration } : null))),
    }));
    // Bank the time spent at the current count, and let a lapsed one go.
    const settleFoe = (fs, at) => {
      const end = Math.min(at, fs.expires, fight);
      if (fs.stacks > 0 && end > fs.since) {
        fs.stackSeconds += fs.stacks * (end - fs.since);
        fs.upSeconds += end - fs.since;
      }
      if (fs.stacks > 0 && fs.expires <= at) { fs.stacks = 0; fs.obj = null; }
      fs.since = Math.max(fs.since, Math.min(at, fight));
    };
    const applyFoeStack = (fs, at) => {
      settleFoe(fs, at);
      const fd = fs.fd;
      // A CONSUMER: at `consumeAt` stacks the application is spent instead -
      // the script takes every stack off and plays a step of its own.
      if (fd.consumeAt != null && fs.stacks >= fd.consumeAt) {
        if (fs.obj) { upFoe.delete(fs.obj); stateDirty = true; }
        fs.stacks = 0; fs.obj = null; fs.expires = -Infinity; fs.consumed++;
        fireLinked(fd.consumePlays, 1, at);
        return;
      }
      if (fs.obj) upFoe.delete(fs.obj);
      fs.stacks = Math.min(fd.cap, fs.stacks + 1);
      fs.obj = fs.byStacks[fs.stacks];
      fs.expires = Math.max(fs.expires, at + (fd.duration > 0 ? fd.duration : fight));
      upFoe.set(fs.obj, fs.expires);
      stateDirty = true;
      fs.applied++;
      foeApplied(fd.status, 1, at);
    };
    function foeEvent(name, n, at) {
      if (!(n > 0)) return;
      eventCount[name] = (eventCount[name] ?? 0) + n;
      for (const fs of foeStacks) {
        if (!fs.fd.on.includes(name)) continue;
        fs.credit += n;
        while (fs.credit >= 1 - 1e-9) { fs.credit -= 1; applyFoeStack(fs, at); }
      }
    }
    // A step the fight's own state plays by name: the rider(s) carrying that
    // key fire, and a debuff the same step leaves behind lands with it - first,
    // so what the step then deals is priced with it on (its first tick is the
    // only one that is not).
    function fireLinked(key, n, at) {
      if (!key || !(n > 0)) return;
      for (const fs of foeStacks) {
        if (!fs.fd.on.includes('linked:' + key)) continue;
        for (let i = 0; i < Math.round(n); i++) applyFoeStack(fs, at);
      }
      refresh(at);
      for (const g of triggers) {
        if (g.on !== 'linked' || g.rule.key !== key) continue;
        const share = g.chance * n;
        if (!share) continue;
        payLine(g, hit(g.prof, stateFor(g)), share, at);
      }
    }
    // What a fire opens for another rider (`firesOf`, an ally's hit: see the
    // loop of procs), from where that fire hit (`hitAt`: a swing's hit is
    // ahead of the fight's clock).
    function openedBy(g, out, share, at, hitAt = at) {
      if (!(share > 0) || !windowOpeners.length) return;
      const host = kindOf(g.prof.id);
      for (const h of windowOpeners) {
        const o = h.window.opensOn;
        if (h === g) continue;
        const lands = o.allyHit && share >= 1 ? g.landsOnCaster : null;
        const opens = (o.firesOf && o.firesOf === host && out.damage > 0) || !!lands;
        if (!opens) continue;
        const until = hitAt + h.window.duration;
        const added = Math.max(0, Math.min(until, fight) - Math.max(hitAt, h.openUntil));
        const was = openNow(h, hitAt);
        h.openSeconds += added;
        h.openUntil = Math.max(h.openUntil, until);
        if (lands) noteLanding(h, g.prof, added);
        if (!lands && !was) h.reappliedAt = at;
        if (h.window.charges) h.left = h.window.charges;
        prayerReadied(h, at, was);
      }
    }
    // A line played off no press and no swing: its amounts, and what they feed.
    function payLine(g, out, share, at) {
      g.fires += share;
      damageEvents += (out.hits ?? 0) * share;
      if (out.damage > 0) landed((out.hits ?? 0) * share);
      mcFeed(out, share, at, g.prof.id);
      critEarn(out, share);
      g.damage += out.damage * share;
      splitAdd(g, out, share);
      g.heal += out.heal * share;
      g.shield += out.shield * share;
      if (out.shield > 0) shieldSet(at, share);
      // A control the step lands is held on the foe like any rider's
      // (`ccLand`; the four sites that fire no press used to hold none).
      ccLand(g.prof.id, at, share, at);
    }
    // One or more statuses landed on the foe - or would have: one the target
    // turns away is dropped here, the one place every site goes through.
    // `statusId` is the status that landed: a rider that excludes its own
    // status - `s.status.kind != Skill.<itself>` - is not fed by it.
    let applyDepth = 0;
    function foeApplied(statusId, n, at) {
      if (!(n > 0)) return;
      if (foeRefuses?.has(statusId)) return;
      eventCount['status-apply'] += n;
      // A rider's own application is an application too, and feeds the OTHER
      // riders; two that fed each other would never stop, in the game either.
      if (applyDepth > 1) return;
      applyDepth++;
      for (const w of onStatusApply) {
        if (w.d.status === statusId) continue;
        w.credit += n;
        while (w.credit >= 1 - 1e-9) { w.credit -= 1; put([w.d], at); }
      }
      // The same hook with a status NAMED: a counter that climbs once per
      // application of that one status.
      for (const c of applyCounters) if (c.status === statusId) c.count += n;
      applyDepth--;
    }
    const applyCounters = (rotation.eventProcs ?? []).map((ep) => ({ ep, status: ep.countsStatus, count: 0 }));
    // What a cast lands beyond its damage, counted off the plan: the controls
    // it attempts, the knocks, and each control as a status landed - unless
    // the target turns it away (`foeApplied` asks), or the cast holds that
    // status in this fight itself (`castHolds`), in which case `setUp` or
    // `put` has counted the application already and it is not counted twice.
    const castEvents = rotation.castEvents ?? null;
    const raiseCastEvents = (id, at, scale = 1) => {
      const ce = castEvents?.get(id);
      if (!ce) return;
      if (ce.cc.length) foeEvent('cc-apply', ce.cc.length * scale, at);
      if (ce.knock) foeEvent('knockback', ce.knock * scale, at);
      // A knock that authors no force is not a `knockback` (the plan says
      // why); it is tallied so the build can be told what was left out.
      if (ce.noForce) eventCount['knock-no-force'] += ce.noForce * scale;
      const held = castHolds.get(id);
      for (const status of ce.cc) if (!held?.has(status)) foeApplied(status, scale, at);
    };

    // Income that comes from the clock rather than from an event -
    // `Warrior_InfiniteRage`'s 1 Rage every 3 seconds. Reset per run, and
    // advanced wherever the clock is.
    for (const p of pools.values()) p.value = p.start;
    // Passive regen rides the same clock as scripted time income, on the
    // game's own 3-second tick (measured: Spark arrives as 1.95 every 3.0s,
    // during casts included, never smoothly). Lumping matters: the conduit
    // gauge asks whether the pool sits ABOVE half at the spend, and a lump
    // crosses that line at a different moment than a drip.
    const timeIncome = income.time.map((g) => ({ g, next: g.every }));
    for (const [atb, p] of pools) {
      if (p.regen > 0) timeIncome.push({ g: { atb, amount: p.regen * 3, every: 3 }, next: 3 });
    }
    // A window's clock (`cdWindows`) joins this list when the window goes
    // up, runs to its `until` and leaves it; it is an addAtb from the
    // status's script, so it takes the live gain factor, and what it actually
    // put in the pool (a point arriving on a full bar is lost) is tallied on
    // the window.
    const advanceIncome = (until) => {
      let ended = false;
      for (const e of timeIncome) {
        const stop = e.until ?? Infinity;
        while (e.next <= until && e.next <= stop) {
          if (e.cw) {
            const before = pools.get(e.g.atb).value;
            earn(e.g.atb, e.g.amount, true);
            e.cw.paid += pools.get(e.g.atb).value - before;
          } else earn(e.g.atb, e.g.amount, false);
          e.next += e.g.every;
        }
        if (e.next > stop) ended = true;
      }
      if (ended) {
        for (let k = timeIncome.length - 1; k >= 0; k--) {
          if (timeIncome[k].until != null && timeIncome[k].next > timeIncome[k].until) timeIncome.splice(k, 1);
        }
      }
      // ...and the window's own loop, and the pool reaching its cap on the
      // clock (`swSpec`).
      if (sw) { swPoolFull(until); swTicks(until); }
    };


    // Feed the pool dots from what this cast landed. WHO may feed a pool is
    // the hook's rule, read in skills.mjs: an `onInflictDamage` pool eats the
    // whole rotation's matching damage (Hemorrhage), an `own` pool only its
    // own skill's (Bonethrow). WHICH slice is the guard's rule: a crit-guarded
    // pool takes the crit share, an unguarded one takes everything. Feeding
    // also (re)applies the dot - starting and refreshing its tick schedule -
    // and banks the amount into the ledger the ticks pay down.
    const feedPools = (out, at, fromId, scale = 1) => {
      for (const p of poolDots) {
        if (p.pool.own && p.from !== fromId) continue;
        // A weapon-skill-scoped pool eats weapon-skill hits ONLY - the guard
        // is `dmg.isWeaponSkill`, which is skill type 7 or 8
        // (BaseSkill.isWeaponSkill@6161; 7 alone before build 25782799) - so swings,
        // finishers and class casts must not feed it. Demondash's Burn was
        // fed from the whole rotation, an overcount that happened to cancel
        // its under-read fraction until a better arsenal moved the two apart.
        // A script rider's `host#step` id feeds as its host: the duplicate
        // hits are the weapon skill's own damage in the game's eyes.
        if (p.pool.weaponSkill) {
          const host = fromId?.includes('#') ? fromId.slice(0, fromId.indexOf('#')) : fromId;
          if (!weaponSkillIds.has(host)) continue;
        }
        const src = scale * (p.pool.crit
          ? (p.pool.magic ? (out.critMagic ?? 0)
            : p.pool.physical ? (out.critPhysical ?? 0)
              : (out.critPhysical ?? 0) + (out.critMagic ?? 0))
          : (p.pool.magic ? (out.totalMagic ?? 0)
            : p.pool.physical ? (out.totalPhysical ?? 0)
              : (out.totalPhysical ?? 0) + (out.totalMagic ?? 0)));
        if (!(src > 0)) continue;
        p.fed += src;
        p.owed += src;
        p.perTick = p.owed / p.lifeTicks;
        // The context this application seeds, at the state the feeding hit was
        // priced at, not at the fight's average (damage.mjs `poolContext`). A
        // feed while the pool stands is a refresh and keeps the one it went
        // up in (`contextOfStep`). The banked hit's own DamageModifier
        // is NOT taken here: the ticks put it back at whatever stands when
        // each lands (below), which is the measurement. A pool with no tick
        // has no such moment and keeps the averaged one.
        if (!(p.expires > at)) {
          const live = poolContext ? poolContext(p, now) : null;
          p.ctxB = live?.bracket ?? 1;
          p.ctx = p.ctxB * (live?.context ?? 1);
        }
        p.fedHit += src;
        p.fedB += src * p.ctxB;
        p.fedLive += src * p.ctx;
        // A feed IS an application: the script banks with addStatus(target,
        // <status>, amount), once per damage instance its guard lets through -
        // every hit of the cast, or the share of them that crit.
        if (p.to !== 'Self') {
          foeApplied(p.status, (p.pool.physical ? (out.hitsPhysical ?? out.hits ?? 1) : (out.hits ?? 1))
            * (p.pool.crit ? (out.critRoll?.p ?? critChance) : 1), at);
        }
        // The loop RESTARTS on every application, not only on expiry: the
        // live lattice shows a 2s-tick status silent through sub-2s spam and
        // each tick landing ~1.9s after the last feed - the refresh resets
        // the clock (dur=6;refresh_dur=6 on every status_on). But only where
        // the SIM's feeds are discrete events too: a crit-gated pool is fed
        // the EXPECTED crit share of every swing - a continuous smear where
        // the game feeds one event per actual crit - and resetting on the
        // smear stalls the clock forever. Discrete live, discrete in the sim:
        // reset. Smeared in the sim: expiry-anchored, as before. (Rolled fights
        // and the timelines feed it on the crits that land, discrete as live,
        // and keep the expiry-anchored clock all the same, so the two stand on
        // one rule; that the restart would be the live one there is not
        // measured.)
        if (p.pool.crit) {
          if (p.expires <= at) p.nextTick = at + p.tick;
        } else {
          p.nextTick = at + p.tick;
        }
        // max(new window, remaining) - a refresh never shortens the status
        // (read in Status.refresh on the 2026-08-11 build; Status.refresh@15820
        // is a server-only stub on this client).
        p.expires = Math.max(p.expires, at + (Number.isFinite(p.duration) ? p.duration : fight));
        // A debuff the same script lays beside the pool and that stops itself
        // when the pool's status is gone (skills.mjs companionDebuffOf):
        // Chaos Scorch's rank-3 armour break. Up exactly as long as the pool.
        if (p.debuff) { upFoe.set(p.debuff, p.expires); stateDirty = true; }
      }
    };

    // Advance every live status up to `until`, crediting each tick that lands.
    // A DoT ticks at the value it SNAPSHOT when it was applied, not at the
    // current one - that is SimulationCraft's convention and the one this model
    // follows, and it is why `out` is stored per instance rather than read off
    // the dot.
    //
    // ...ON THE APPLIER'S SIDE. What the TARGET is wearing is read when the
    // tick lands: a tick is a damage instance, and the target's armour and the
    // hooks of the statuses it wears are evaluated on every one.
    // MEASURED 2026-10-13 (Rogue, dummy): one application of Lethal Poison
    // ticked 71, 71, 71, 69, 71, 71, 71, 69, 69 ... as Chaos Scorch's armour
    // break came and went on the target; Gaping Wound's bleed, applied 0.8 s
    // BEFORE Death Mark landed, read 189 on all four of its ticks (165 plain,
    // x1.15); the trinket's curse 42 inside the mark and 37 outside it.
    // So a tick is re-priced when the target's side has changed since the
    // application: the applier's side as it was snapshot, the target's as it
    // stands. (A DurationBased carry is a sum of two applications and keeps
    // its snapshot.) Whether the applier's own buffs are read live too is
    // not something the capture shows - nothing on the Rogue's sheet moved
    // inside a tick's life.
    // (What is on the target AT the tick is what the fight has put there,
    // less what will have run out by then: the ticks between two decisions
    // are advanced in one go, and a debuff that lapses among them must not
    // be read by the ones after it.)
    // ...the crowd control standing on it included (see "CROWD CONTROL ON THE
    // FOE": a tick is a hit, and Domination's clause rides it).
    const targetKeyOf = (s) => (s.tkey ??= foeKeyOf(s.target, s.cc ?? null));
    const foeAt = [];
    const tickOutput = (d, st, at) => {
      if (!st.snap || st.fixedOut) return st.out;
      // (A status the foe wears of its own that has gone up by this tick: `foeWears`.)
      if (foeWears.length) wearTo(at);
      foeAt.length = 0;
      for (const [x, exp] of upFoe) if (exp > at) foeAt.push(x);
      const cc = ccOf ? ccAt(at) : null;
      const key = foeKeyOf(foeAt, cc);
      if (key === targetKeyOf(st.snap)) return st.out;
      if (st.liveKey !== key) {
        st.liveKey = key;
        st.liveOut = lifeCrit(lifeContext(d, dotOutput(d, stateOf(st.snap.self, [...foeAt], cc)), st.ctxAt, st.snap), st.critAt);
      }
      return st.liveOut;
    };
    // A STATUS'S OWN DIE IS ITS LIFE'S FIRST. The hits a status deals of its
    // own (not DoT-typed: `ownCrit`) roll the CritChance and take the
    // CritDamage of the context they are dealt in, and that context is made
    // once: SkillContext.initVars@48375 (ops 36-45) reads the owner's
    // CritChance and CritDamage into it, and the context of an area a
    // status's step lays is made when the area is (SkillArea.initData@48276,
    // op 41; op 40 on build 26297974) - once a life, as its spawn hit is (see "ONCE A LIFE"). A
    // refresh lays no new area, and initVars is not run again outside a
    // debug helper (BaseSkill.refreshCtx@12017). So a refresh re-prices the
    // tick's value from what stands then (a DoT's snapshot), but its crit
    // chance and multiplier stay the ones its life began with (`critAt`).
    // MEASURED on Emsai's dummy window of 2026-11-28 (snapshot 18): both of
    // her lives of Bitter Cold began before Battle Shout (+20 CritChance)
    // went up and were refreshed through it; its 19 ticks under Battle Shout
    // crit 4 times (21%), its 98 others 18 (18.4%), where the fight rolled
    // them at 36% and 16%. (The +20% of Berserk, which came with the shout,
    // does reach them: 59 -> 71, as a DamageModifier read at the hit.)
    function lifeCrit(out, at) {
      const cr = out?.critRoll;
      if (!at || !out.ownCrit || !cr || (cr.p === at.p && cr.cd === at.cd)) return out;
      const expect = (p, cd) => (cr.fixed ?? 0) + cr.base * (1 + p * (cd - 1));
      const was = expect(cr.p, cr.cd);
      if (!(was > 0)) return out;
      const f = expect(at.p, at.cd) / was;
      return { ...out, damage: out.damage * f, ...(out.plain != null ? { plain: out.plain * f } : {}), critRoll: { ...cr, p: at.p, cd: at.cd } };
    }
    function critOf(out) {
      return out?.ownCrit && out.critRoll ? { p: out.critRoll.p, cd: out.critRoll.cd } : null;
    }
    // ...AND THE AREA'S CONTEXT BRACKET TOO. An area that follows its wearer
    // (a dot's `follows`) deals every tick in the context its area made when
    // it was laid, once a life (SkillArea.initData@48276 op 41, op 40 on build
    // 26297974 ->
    // SkillContext.initVars@48375 ops 49-54): (1 + Fervor + mastery) x
    // DamageModifier as they stood then (damage.mjs `statusContext`, a
    // script hook's dmgMult left out - it is the hit's own). So a refresh
    // prices the tick's value from what stands then, and takes that bracket
    // back to its life's first (`ctxAt`). MEASURED on Emsei's Crabgantua
    // window of 2026-11-28: Hive Swarm's ordinary ticks under Blessing of
    // Fervor (+10 Fervor) averaged 49.3 over 74 where its life began before
    // the blessing and 59.0 over 35 where it began under it; under Crusader
    // (+10% DamageModifier) 48.8 over 68 against 64.3 over 44; with neither,
    // 53.6 and 52.5.
    function lifeContext(d, out, at, state) {
      if (!(at > 0) || !statusContext || !out) return out;
      const now = statusContext(d, state);
      if (!(now > 0) || Math.abs(at - now) < 1e-12) return out;
      const f = at / now;
      const cr = out.critRoll;
      return {
        ...out, damage: out.damage * f, heal: (out.heal ?? 0) * f,
        ...(out.plain != null ? { plain: out.plain * f } : {}),
        ...(cr ? { critRoll: { ...cr, base: cr.base * f, fixed: (cr.fixed ?? 0) * f } } : {}),
      };
    }
    function ctxOf(d, state) {
      return statusContext ? statusContext(d, state) : null;
    }
    // The hero's side as it stands at `at`, for a pool's tick: what is up on
    // you less what ran out since the fight last looked. (A buff a cast of
    // this same step put up after `at` is in it already - the reach
    // `tickOutput` has on the target's side.)
    // (The same statuses as the tick before are the same state: its key is
    // theirs, so the one built then is handed back rather than built again.)
    const selfAt = [];
    let lastSelfAt = [], lastSelfState = null;
    const selfStateAt = (at) => {
      selfAt.length = 0;
      let gone = false;
      for (const [b, exp] of upSelf) { if (exp > at) selfAt.push(b); else gone = true; }
      if (!(gone || stateDirty)) return now;
      if (lastSelfState && selfAt.length === lastSelfAt.length && selfAt.every((b, i) => b === lastSelfAt[i])) return lastSelfState;
      lastSelfAt = [...selfAt];
      return (lastSelfState = stateOf([...selfAt], []));
    };
    // A SWAP TO ANOTHER FOE inside the step (`foeSwaps`): the old foe's
    // statuses tick up to it, and the new one's from it.
    let swapNext = 0, foeNow = null;
    const foeBags = new Map();
    // ...and when the fight last handed every cooldown back (a death, or an
    // instance not fought before: `ready`), for a press the rows put before
    // it that the fight plays after it (`lastReadyAt`, at the press).
    let lastReadyAt = -Infinity;
    // ...and A STEP PLAYED FROM A HOOK THE FIGHT NEVER RAISES (spec
    // `rowSteps`, a replay's): a kill is not a thing this fight has, and
    // Toxic Miasmas' Area is played from onKill - an enemy wearing Lethal
    // Poison dies and explodes, laying Lethal Poison on the enemies around
    // it. Where the rows show the step played and its hit rows on the foe,
    // the fight makes each status its effects lay an application on the foe
    // at that instant: an attempt at a gated status (`convert`: its Blast
    // where it stands), or the status itself.
    // MEASURED on Emsey's Crabgantua (#6, build 26954612): 151 of the 929
    // Blasts of Lethal Poison on the boss came within 60 ms of the Area's hit
    // rows on it, 144 of its 186 hits there; with none of them the poison
    // dropped where the rows hold it and Venom Infusion ran out under it.
    let rowStepAt = 0;
    // A STEP A BLOCK PLAYS (`rotation.blockStrikes`, skills.mjs
    // blockStrikesOf: Shell of the Devourer's empowered block), where a
    // replay's rows show it struck the foe (`rowSteps`, `strikes`): its own
    // hit at what stands then, and the seconds it takes off a cooldown.
    // MEASURED on the level-35 Priest's log of 2026-12-18 (build 27478629):
    // 80 plays, every hit row within 4 ms of its step's row.
    const blkSt = (rotation.blockStrikes ?? []).map((b) => ({ b, prof: b.prof, fires: 0, damage: 0, heal: 0, shield: 0, hits: 0, split: null }));
    const blockStruck = (status, at) => {
      const s = blkSt.find((x) => x.b.status === status);
      if (!s) return;
      const out = priced(s.prof, refresh(at));
      s.hits += out.hits ?? 0;
      payLine(s, out, 1, at);
      // (Depth Shield is priced as the status it puts up: `via` is the skill.)
      const i = s.b.cut ? actives.findIndex((a) => (a.via ?? a.prof.id) === s.b.cut.skill) : -1;
      if (i >= 0 && state[i].charges < actives[i].maxCharges) state[i].nextCharge -= s.b.cut.seconds;
    };
    const rowStep = (e) => {
      if (e.strikes) blockStruck(e.strikes, e.t);
      for (const sid of e.statuses ?? []) {
        const g = gates.find((x) => x.d.status === sid);
        if (g) { convert(g, e.t); continue; }
        const d = dotByStatus.get(sid);
        // (Laid: the rows say so, whatever chance its applier rolls.)
        if (d && d.to !== 'Self') put([{ d, chance: 1, credit: 0, laid: true }], e.t);
      }
      stateDirty = true;
    };
    const tickTo = (until) => {
      for (;;) {
        const sw = swapNext < foeSwaps.length && foeSwaps[swapNext].at <= until ? foeSwaps[swapNext].at : Infinity;
        const rs = rowStepAt < rowSteps.length && rowSteps[rowStepAt].t <= until ? rowSteps[rowStepAt].t : Infinity;
        if (sw === Infinity && rs === Infinity) break;
        if (sw <= rs) {
          const due = foeSwaps[swapNext++];
          tickBare(due.at);
          foeTurn(due.key, due.at, due.ready === true);
        } else {
          const e = rowSteps[rowStepAt++];
          tickBare(e.t);
          rowStep(e);
        }
      }
      tickBare(until);
    };
    const tickBare = (until) => {
      advanceSummons(until);
      for (const [d, st] of live) {
        while (st.nextTick <= Math.min(until, st.expires) && st.nextTick <= fight) {
          // (An area that follows the hero, the foe out of its reach at this
          // tick by a replay's rows: it strikes nothing, and raises nothing.)
          if (d.reach && !reachAt(d.reach, st.nextTick)) { d.unreached++; st.nextTick += d.tick; continue; }
          const tOut = tickOutput(d, st, st.nextTick);
          // THE STACK COUNT IS LIVE, not snapshot. `getStackFactor@21771` reads
          // `Status.stacks` at every tick, downstream of everything else the
          // value went through - so the per-tick amount is the snapshot times
          // however many stacks are on the target RIGHT NOW. The value snapshots;
          // the multiplier does not. (Build 27062809's getStackFactor@3818 rounds the value
          // before the multiply and runs before the spread division, which only
          // divides the product: the rounding is in the priced tick, damage.mjs
          // `stackFlattened`, and the count is still a factor of it.)
          const k = d.scaleByStacks ? st.stacks : 1;
          // The count-scaled companion rider (Gash): +x per OTHER status the
          // owner has on the wearer AT TICK TIME. The count is this fight's
          // own live state - every other running dot plus every debuff window
          // still open - which undercounts multi-instance statuses (the live
          // decode reached k=7 with stacked Burn instances; this map holds
          // one entry per descriptor) and marks, and says so here rather
          // than inflating the ratio to compensate.
          //
          // Since build 25782799 the count is wider, and the fight holds all
          // of it: the Rogue's doses, the debuffs its talents keep on a
          // poisoned target and a mark a reset is waiting for are statuses
          // of the owner's too - and the visible marker over the doses is
          // not (`ownStatusesOnFoe`). So is a control of the owner's the
          // fight holds on the foe (a Stun from Shadowstep), at the chance
          // it stands.
          //
          // ON THE WEARER: the script walks `dmg.target.statuses`, the
          // statuses on whoever this one ticks on. A status its owner wears
          // (a heal over time on YOU, which `live` holds beside the foe's
          // dots) is not among them - counted, a self-heal read as damage -
          // and `ownStatusesOnFoe` leaves those out (`wornByFoe`).
          const countAdd = d.perOtherStatus ? d.perOtherStatus * ownStatusesOnFoe(st.nextTick, d) : 0;
          if (statusHitScale) {
            // ONE additive bracket: the count rider, the live riders, the
            // status-type talents and whatever the priced tick already
            // carried (`st.out.riders`: a mark on the target, a rider naming
            // the status) are all `dmg.dmgMult +=` on the same hit. So the
            // tick is re-priced from its PLAIN value - before any hook - with
            // the whole bracket as it stands at this tick, and the crit the
            // hooks give it is a die of its own on top. Raw or not: see
            // `statusHit` in damage.mjs.
            const lr = d.hasLiveRiders ? liveRiders(d, st.nextTick) : NO_LIVE;
            const x = statusHitScale.parts(d, lr.add + countAdd, lr.critAdd, tOut.riders ?? 0);
            // (`plain` is absent from a tick priced by hand, which has no hook
            // inside it to take back out.)
            const plain = (tOut.plain ?? tOut.damage) * k * x.mult;
            const dmg = x.p > 0 ? plain * (1 + x.p * (x.cd - 1)) : plain;
            d.damage += dmg;
            // The tick's two halves. Its die is the hooks' (`x.p`) or the
            // source's own (`ownCrit`, a status that is not DoT-typed);
            // both at once are two dice on one hit, and those halves are not
            // known apart.
            if (tOut.ownCrit) {
              if (x.p > 0 || !tOut.critRoll || !(tOut.damage > 0)) d.splitUnknown = true;
              else splitAdd(d, tOut, 1, dmg / tOut.damage, 1);
            } else if (x.p > 0) {
              splitAdd(d, { damage: dmg, critRoll: { p: x.p, cd: x.cd, hits: 1, base: plain, fixed: 0 } }, 1, 1, 1);
            } else splitAdd(d, { damage: dmg }, 1, 1, 1);
          } else {
            // No hook reader handed in (a fight built by hand): the snapshot
            // and the count rider, as priced.
            d.damage += tOut.damage * k * (1 + countAdd);
            if (tOut.critRoll || tOut.critFree) splitAdd(d, tOut, 1, k * (1 + countAdd), 1);
            else d.splitUnknown = true;
          }
          d.heal += st.out.heal * k;
          d.ticks++;
          // A tick that deals damage is a damage instance of the owner's -
          // but the golem's burn is the golem's (its addStatus names the
          // golem as the source), a damage of the golem's like its casts: it
          // spends a standing mark and refreshes itself.
          if (d === golemBurnDot) golemDamaged(st.nextTick, { damage: tOut.damage * k }, false);
          else if (tOut.damage > 0) landed(1);
          if (d.afterHit) afterStatusHit(d, st.nextTick, null);
          // What is rolled on this status's own hits ('tick-of').
          { const fed = onTickOf.get(d.status); if (fed) put(fed, st.nextTick); }
          // A regular dot's tick is an event too. Riders that asked for a
          // bleed skip these - `fireDotTick` filters - but an any-dot or
          // status-filtered rider fires here - where the accepted build's
          // Virulent Magic lived, on Lethal Poison's own ticks.
          fireDotTick(d.status, false, k, st.nextTick);
          settleInstances(st.nextTick);
          st.nextTick += d.tick;
        }
        if (st.expires <= until) live.delete(d);
      }
      // A pool dot's own ticks. Each one pays down the ledger - so the tail
      // still owed when the bell goes is dropped, exactly what a damage meter
      // would have missed - and each is an EVENT: a proc guarded on
      // `isStatusType(Bleed)` rides it rather than riding a swing.
      for (const p of poolDots) {
        if (!(p.tick > 0)) continue;
        while (p.nextTick <= Math.min(until, p.expires) && p.nextTick <= fight) {
          const pay = Math.min(p.owed, p.perTick);
          // A tick that pays nothing is not a tick: the live log records no
          // row for an empty bank, and counting one diluted the per-hit mean
          // the ledger prints.
          if (pay > 0) {
            p.ticks++;
            // The banked hit's DamageModifier comes back at what stands when
            // THIS tick lands, not at the feed: checked in game, a bleed fed
            // with nothing up goes 21 -> 26 when Berserk is pressed over it,
            // and one fed inside Berserk drops 30 -> 25 when it ends (Berserk's
            // +20% both ways, to the displayed integer; nothing is banked -
            // docs/MODEL.md "A pool dot banks BASE damage"). The tick's context
            // stays the one the last feed seeded.
            const payLive = pay * (poolContext ? (poolContext(p, selfStateAt(p.nextTick)).hit ?? 1) : 1);
            p.paidHit += payLive;
            p.paidB += payLive * p.ctxB;
            p.paidLive += payLive * p.ctx;
            p.paid += pay;
            p.owed -= pay;
            landed(1);
            fireDotTick(p.status ?? null, true, 1, p.nextTick);
            settleInstances(p.nextTick);
          }
          p.nextTick += p.tick;
        }
      }
      if (burnSt.length) burnTicks(until);
    };
    // THE CONDUIT GAUGE. A conduit fires when Spark is SPENT while the pool
    // BEFORE the spend was strictly above the threshold - all three tiers of
    // `Mage_Conduit_SparkBounds` are 0.5, so it is all-or-nothing - and when it
    // fires, EVERY equipped conduit fires at once.
    //
    // This is why "one trigger per weapon skill" would have been badly wrong.
    // In-combat Spark income is 0.65/s against roughly 5/s of spend, so a full
    // pool buys a handful of triggers at the start of a fight and then the
    // gauge sits under the threshold for the rest of it. Measured in game: five
    // triggers from a full 100, and the sixth spend starts at exactly 50, which
    // is not strictly above it.
    const gauge = spec.sparkGauge ?? null;
    const gaugePool = gauge ? pools.get(gauge.atb) : null;
    const conduitTriggers = triggers.filter((g) => g.on === 'conduit');
    // How often the conduits were triggered, whatever they are: a build whose
    // slots hold only conduits that BUFF has no line to read the cadence off,
    // and its buff's stacks follow these events all the same.
    let conduitEvents = 0;
    // `add`: a dmgMult the trigger hands every conduit it fires (Fulminating
    // Mark's `triggerConduits(..., function(ctx) { ctx.dmgMult += x; })`).
    // Such a volley pays (below) what any trigger pays: on build 26954612
    // MageComponent.triggerConduits@21171 is a stub (ops 4-6 throw), and the
    // body it was split from on build 25632706 (triggerAllConduits@30760 ops
    // 55-131) raised onConduitTriggers once after the conduits - taken as
    // such for this build, an assumption the audit names.
    const fireConduits = (at, add = 0) => {
      conduitEvents++;
      for (const g of conduitTriggers) {
        for (let i = 0; i < (g.instances ?? 1); i++) {
          const out = add ? hit(g.prof, now, { add }) : hit(g.prof, now);
          g.fires += 1;
          damageEvents += out.hits ?? 0;
          noteCrits(at, out.magicCrits ?? 0, out.magicCritHits ?? 0);
          if (out.damage > 0) landed(out.hits ?? 0);
          mcFeed(out, 1, at, g.prof.id);
          critEarn(out);
          g.damage += out.damage;
          if (surge && (out.hits ?? 0) > 0) surgeGain(at);
          splitAdd(g, out);
          g.heal += out.heal;
          g.shield += out.shield;
          if (out.shield > 0) shieldSet(at);
          ccLand(g.prof.id, at, 1, at);
        }
      }
      // ConduitResidues: +Spark at a chance, once per trigger EVENT (its
      // hook is onConduitTriggers, raised once by triggerAllConduits@30806;
      // on build 26954612 behind triggerConduits@21171, a stub, see above).
      if (gauge?.residues > 0 && conduitTriggers.length) earn(gauge.atb, gauge.residues, false);
      // ...and a cooldown handed back on that same hook, once a trigger
      // (`on: 'conduit'`: Rekindle, a second off Chrono Reset).
      if (conduitTriggers.length) {
        for (const mu of cdMutations) {
          if (mu.on !== 'conduit' || fedMu.has(mu)) continue;
          const stT = state[mu.targetIdx];
          if (stT.charges >= actives[mu.targetIdx].maxCharges) continue;   // nothing to give back
          noteGiven(mu);
          if (mu.kind === 'reset') resetClock(stT, actives[mu.targetIdx].maxCharges, at); else stT.nextCharge -= mu.seconds;
        }
      }
    };
    // COOLDOWN ON A POOL'S SPEND (`on: 'spend'`: Temporal Compression). The
    // event is the pool FALLING - Unit.addResource@4885 raises
    // onOwnerConsumeResource with post - prev - so `drained` is what the pool
    // lost, not the price; the roll is `perPoint` of it, certain from
    // 1/perPoint. `except` is the press that paid: its spend runs in
    // onPreSkillProc, before its own charge is consumed (tryConsumeCharge@9631
    // op 125, doConsumeCharge after both hook loops), so the time it would
    // hand that skill lands on a full charge and is lost.
    const groupFire = new Map();
    const spendCooldowns = (atb, drained, at, except = -1) => {
      if (!(drained > 0)) return;
      groupFire.clear();
      for (const mu of cdMutations) {
        if (mu.on !== 'spend' || mu.atb !== atb) continue;
        const p = Math.min(1, drained * mu.perPoint);
        let fire = 0;
        if (mu.group && groupFire.has(mu.group)) fire = groupFire.get(mu.group);
        else if (rand) fire = rand() < p ? 1 : 0;
        else if (back && p < 1) fire = back(mu.rollKey) < p ? 1 : 0;
        else { mu.credit += p; if (mu.credit >= 1 - 1e-12) { mu.credit = Math.max(0, mu.credit - 1); fire = 1; } }
        if (mu.group && !groupFire.has(mu.group)) groupFire.set(mu.group, fire);
        if (mu.targetIdx === except) continue;
        // (...and what a roll that did not come could still have handed a
        // cooling target, for a replay to read off its press: `slackOn`. A
        // spend's roll is one roll whatever it drained, so it can hand its
        // seconds once.)
        if (!fire && slackOn && p < 1 && slackFor(mu.targetIdx)) state[mu.targetIdx].slack += mu.seconds;
        if (!fire) continue;
        const stT = state[mu.targetIdx];
        if (stT.charges >= actives[mu.targetIdx].maxCharges) continue;   // nothing to give back
        stT.nextCharge -= mu.seconds;
      }
    };
    /** Spend, then fire if the pool was above the gauge BEFORE the spend. */
    const spendAndGauge = (amount, at) => {
      if (!gaugePool || !(amount > 0)) return;
      const before = gaugePool.value;
      gaugePool.value = Math.max(0, before - amount);
      if (gaugePool.max > 0 && before / gaugePool.max > gauge.ratio + 1e-12) fireConduits(at);
      spendCooldowns(gauge.atb, before - gaugePool.value, at);
    };
    // A WEAPON SUB-SKILL'S USE, as the Mage's class passive sees it. A recast
    // is started like any press - client.UnitController.tryUseSkill@13211 op
    // 37 sends the useSkill RPC (GameObject.useSkill@4736), whose body
    // (GameObject.useSkill__impl@4652 op 28) runs Hero.doUseSkill@7817 ->
    // GameObject.doUseSkill@4651, and op 18 there starts the skill (Skill.start@9625),
    // which reaches tryConsumeCharge@9631 (op 2 - op 4 of Skill.start@16714 on build
    // 27062809 - or Skill.onStartStep@9630 op 10
    // for a skill with an execution step) - no skill-type gate on the way.
    // MEASURED 2026-10-13: the probe's press row is that client funnel, and
    // Void Fangs' recast came through it 14 times; on two other Mages' rows
    // (22 recasts) the pool fell by 5 a recast, never more, and the one that
    // found Chaincast armed took it and paid nothing. So
    // Mage_SparkMaster.onPreSkillProc@45397 runs for it, and its test is isWeaponSkill
    // (type 7 OR 8): the use spends an armed chain - free, the volleys, the
    // crit register armed - or else pays its own Spark, through the same
    // gauge test as any spend. Chaincast's reset hands back the context's own
    // skill (Mage_Talent_Chaincast.onMageChainCast@45437 op 12 waits on the
    // closure op 11 makes, whose ops 1-10 reset `ctx.skill`) - the SUB-SKILL's cooldown,
    // not its parent's - so a chain a recast takes buys no cast. Returns the
    // arm it spent, or null.
    const subSkillSpend = (prof, at) => {
      let spent = null;
      if (comboRegs.length) {
        spent = comboRegs.find((r) => chainUp(r, at)) ?? null;
        if (spent) spent.armed = false;
      }
      if (spent) {
        for (let v = 0; v < Math.max(1, spent.conduitVolleys); v++) fireConduits(at);
        spent.p += (1 - spent.p) * spent.chance;
        if (spent.chainSpend.freeSpark) return spent;
      }
      if (gaugePool) {
        const cost = (prof.costs ?? []).reduce((s, c) => (c.atb === gauge.atb ? s + costOf(c, prof) : s), 0);
        spendAndGauge(cost, at);
        if (cost > 0 && gauge.refund > 0) earn(gauge.atb, cost * gauge.refund, false);
      }
      return spent;
    };

    // What a tick sets off. Deterministic runs credit the expected fraction of
    // a fire, rolled ones roll - the same treatment every other proc gets, and
    // priced against whatever is up at the time.
    //
    // Which tick matters. A bleed-gated rider (isStatusType(Bleed)) rides pool
    // dots only, which was all any dot-tick rider could do until the poison
    // family arrived; an any-dot rider (isDoT, onInflictStatusEval) rides every
    // tick of every status; a status-filtered one rides exactly the status its
    // script named.
    const fireDotTick = (statusId = null, isPool = true, stacks = 1, at = null) => {
      for (const g of triggers) {
        if (g.on !== 'dot-tick') continue;
        if (g.bleedOnly && !isPool) continue;
        if (g.statusFilter && g.statusFilter !== statusId) continue;
        // A stacked dot's tick raises onInflictStatusEval once PER STACK, not
        // once per logged row: on the accepted build Virulent Magic recorded
        // exactly five procs per Lethal Poison tick at five stacks, against
        // the model's one (both rows were rebuilt in build 25782799). Applied
        // only to riders that NAME their status - the per-stack evidence is
        // exactly there, and widening it to every any-dot rider without its
        // own measurement would be the flattering guess this file refuses.
        const mult = g.statusFilter && !isPool ? Math.max(1, stacks) : 1;
        let share = (rand ? (rand() < g.chance ? 1 : 0) : g.chance) * mult;
        if (!share) continue;
        const out = hit(g.prof, stateFor(g));
        g.fires += share;
        damageEvents += (out.hits ?? 0) * share;
        if (out.damage > 0) landed((out.hits ?? 0) * share);
        mcFeed(out, share, t, g.prof.id);
        critEarn(out, share);
        g.damage += out.damage * share;
        splitAdd(g, out, share);
        g.heal += out.heal * share;
        g.shield += out.shield * share;
        if (at != null) ccLand(g.prof.id, at, share, at);
      }
    };
    // The APPLICATION clock, for status-named onInflictStatusEval riders:
    // GameObject.addStacks@4637 (build 25959898) is the hook's only dispatch site, so the
    // rider fires once per application or stack-gain of the status it names
    // and never on a tick. The accepted build's Virulent Magic showed it:
    // 71k captured procs within 5ms of Lethal Poison applications. The tick
    // lane above never sees such a rider.
    const fireDotApply = (statusId, expected = 1, at = null) => {
      if (!(expected > 0)) return;
      for (const g of triggers) {
        if (g.on !== 'dot-apply') continue;
        if (g.statusFilter && g.statusFilter !== statusId) continue;
        const share = (rand ? (rand() < g.chance ? 1 : 0) : g.chance) * expected;
        if (!share) continue;
        const out = hit(g.prof, stateFor(g));
        g.fires += share;
        damageEvents += (out.hits ?? 0) * share;
        if (out.damage > 0) landed((out.hits ?? 0) * share);
        mcFeed(out, share, t, g.prof.id);
        critEarn(out, share);
        g.damage += out.damage * share;
        splitAdd(g, out, share);
        g.heal += out.heal * share;
        g.shield += out.shield * share;
        if (at != null) ccLand(g.prof.id, at, share, at);
      }
    };

    // THE INSTANCE CLOCK. A status whose applier rolls in onInflictDamage with
    // no predicate is rolled on every damage instance its owner lands: each
    // row of a cast, of a swing, of a rider those play, each tick of a status
    // and each hit a status deals - its own included. The fight raises no
    // such event, so the sites that land damage count it (`landed`) and the
    // count is settled where the fight's clock stands (`settleInstances`):
    // after a press or a swing and everything it set off, and after each tick.
    //
    // The deterministic fight lets one application through every 1/p
    // instances, like every other thinned application, and rolls each one on
    // its timelines; the rolled one rolls each instance. An applier that refuses to renew its own status
    // (`blocked`: `!hasStatus(dmg.target, <it>)`) does not roll while it
    // stands, so nothing accrues then and the count starts over when the
    // status ends - a cycle of the status's life plus 1/p instances, which is
    // the mean of the renewal process the game plays.
    //
    // A summon's swings are not counted: they reach the owner's scripts as
    // onProxyDamage, another hook.
    let pendingInstances = 0;
    const landed = (n) => { if (onInstance.length && n > 0) pendingInstances += n; };

    // --- AN OBJECT BANK (`objectBank`, skills.mjs objectBankOf: Shadow Blades)
    //
    // A press of a movement skill or of a skill the bank's guard names lays
    // one object at the hero's feet, for the step's life; only the newest
    // `cap` lie (limitSkillObjects shifts the oldest off). The chain's
    // finisher, at its use, throws every one lying and every orbiting stack
    // - one shot each, its row's Projectile step, priced at the state the
    // finisher's use finds - and raises the bank's thrown hook with the count
    // before the shots land; each shot's hit raises the bank's hit hooks.
    // What is not on the client (how a status already up takes another
    // application, server-only) is the stacks' rule the fight keeps
    // everywhere: the stacks add to the row's cap and the life starts again -
    // which another Rogue's status rows on build 26954612 show for the
    // orbiting stacks, the debuff, the counter, the marks and the bleed (each
    // below, and the audit's entry on the bank).
    // The rolls are carried at their expectation (a shot crits at the share
    // its own price gives; a chance is that share of a shot), so a count can
    // be a fraction; a test against a count (`>= 5`) is asked of it as it
    // stands - exact while nothing rolled fed it.
    const ob = objectBank?.shot ? objectBank : null;
    const bk = ob ? {
      lying: [], orbit: 0, orbitUntil: -Infinity, urgeNext: Infinity, urgeUntil: -Infinity, urgeEvery: 0, grants: [],
      laid: 0, trimmed: 0, expired: 0, throws: 0, thrown: 0, emptyThrows: 0, phantoms: 0, shots: 0, hits: 0, damage: 0, heal: 0,
      orbitAdded: 0, relaid: 0, created: 0, casts: 0, castDamage: 0, castHeal: 0, castSlotted: 0, castStatuses: 0, castGains: {},
      stage: { stacks: 0, until: -Infinity, spent: 0, presses: 0, added: 0 },
      marks: { stacks: 0, up: 0, until: -Infinity, fires: 0, spent: 0, damage: 0, heal: 0 },
      counter: { count: 0, until: -Infinity, fires: 0, damage: 0, hits: 0 },
      dot: { runs: [], since: 0, apps: 0, damage: 0 },
      opens: new Map(), resets: 0, resetsGiven: 0,
      healSeen: 0, foe: new Map(),
    } : null;
    const bkObjs = new Map();
    const bkObj = (x) => {
      let o = bkObjs.get(x.status);
      if (!o) {
        o = bankObjs.get(x);
        if (!o) bankObjs.set(x, (o = { status: x.status, name: x.statusName ?? x.status, affixes: x.affixes ?? [], duration: x.duration, types: x.types ?? [], stacks: 1, objectBank: true }));
        bkObjs.set(x.status, o);
      }
      return o;
    };
    const bkGround = (at) => {
      let n = 0;
      bk.lying = bk.lying.filter((x) => { if (x.until > at) { n += x.n; return true; } bk.expired += x.n; return false; });
      return n;
    };
    // What a named cast hands out (`onCast`: Urge To Slice off Urge to
    // Kill) lands with that cast's status, not at the press: its objects,
    // its orbiting stacks, and the clock it starts. MEASURED (build
    // 26954612, another Rogue's status rows, two Urge to Kill windows): the
    // three Orbiting Blade stacks and Rogue_UrgeToKill_Status went up on the
    // same millisecond both times - the status's step plays 0.55 s into the
    // cast (its row's delay), and the fight hands the grant there.
    const bkGrant = (c, at) => {
      bkLay(c.blades, at);
      if (ob.orbit && c.charges > 0) {
        const before = bk.orbitUntil > at ? bk.orbit : 0;
        bk.orbit = Math.min(ob.orbit.cap, before + c.charges);
        bk.orbitAdded += bk.orbit - before;
        if (ob.orbit.life > 0) bk.orbitUntil = at + ob.orbit.life;
      }
      if (c.whileStatus && c.every > 0) {
        bk.urgeEvery = c.every;
        bk.urgeNext = at + c.every;
        bk.urgeUntil = at + c.statusLife;
      }
    };
    const bkAdvance = (at) => {
      // The clock a cast's status runs on hands an orbiting stack each
      // `every` seconds it stands (`timer > vars.time`, the timer adding each
      // frame's dt while the status is up) - the last one at the status's
      // own end included. MEASURED (build 26954612, the same two windows):
      // ten stacks in each ten-second status, the first +0.97 s after it went
      // up and the last +9.98 s and +9.99 s, the status ending at +10.05 s and
      // +9.99 s (the second on the last stack's own millisecond) - so the k-th
      // crossing lands inside the life whenever k x every reaches no further
      // than its end. Each stack starts the counted status's life again
      // (`refresh_dur` 30 on every one; three that were never thrown went
      // 30.0 s after the last of them).
      for (;;) {
        const tick = bk.urgeNext <= bk.urgeUntil + 1e-9 ? bk.urgeNext : Infinity;
        const grant = bk.grants.length ? bk.grants[0].at : Infinity;
        if (!(Math.min(tick, grant) <= at)) break;
        if (grant <= tick) { const g = bk.grants.shift(); bkGrant(g.c, g.at); continue; }
        const before = bk.orbitUntil > tick ? bk.orbit : 0;
        bk.orbit = Math.min(ob.orbit.cap, before + 1);
        bk.orbitAdded += bk.orbit - before;
        if (ob.orbit.life > 0) bk.orbitUntil = tick + ob.orbit.life;
        bk.urgeNext += bk.urgeEvery;
      }
      if (bk.orbitUntil <= at) bk.orbit = 0;
    };
    // The dot a shot's critical hit puts on the target: one stack, its life
    // started again by each application (the mass of the fight whose last
    // application is each one, as a counted stack is kept), paying its
    // authored total over that life at the rate the throw that put it up
    // priced (each run keeps its own).
    // MEASURED (build 26954612, another Rogue's status rows): one stack;
    // 23 of 24 went 6.0 s after the last application, and each of the six
    // re-applications wrote its life as the time elapsed plus 6.
    const bkDotSettle = (h, at) => {
      const end = Math.min(at, fight), D = h.duration;
      if (!(end > bk.dot.since)) { bk.dot.since = Math.max(bk.dot.since, end); return; }
      for (const r of bk.dot.runs) bk.dot.damage += r.mass * r.rate * Math.max(0, Math.min(end, r.start + D) - Math.max(bk.dot.since, r.start));
      bk.dot.since = end;
      bk.dot.runs = bk.dot.runs.filter((r) => r.start + D > end);
    };
    // THE BANK'S STATUSES ON THE TARGET - the counter its hits climb, the
    // marks they leave, the bleed a critical one puts on - are the owner's
    // there, like the debuff: each script adds them with
    // addStatus(dmg.target, ...) from the hero's own row, so their source
    // skill is the hero's (SkillScript.addStatus@6879 ops 13-16). Each joins
    // the foe's statuses while it may stand (`upFoe`, for every reader of
    // them), until its own life ends or it is spent; it carries no affix, so
    // no price moves for it. A count of the owner's statuses on the target
    // (Gash) takes each at the share of the fight it stands in at that
    // instant (`bkFoeShare`): the counter whole while any of it is left, the
    // marks at the chance one was laid since the last spend, the bleed at the
    // mass of the runs still inside their life.
    // MEASURED (build 26954612, another Rogue's rows): the counter's life is
    // 10 s from the last blade hit (`refresh_dur=10` on all 61 applications),
    // it goes on the millisecond of its fifth stack (5 times) and otherwise
    // 10.0 s after the last hit (14 of 15); a mark's is 12 s from the last
    // application (84 of 85), and one nothing spent went 12.0 s after it
    // (11 times).
    const bkFoeSet = (h, until) => {
      let o = bk.foe.get(h.status);
      if (!o) {
        o = bankFoeObjs.get(h);
        if (!o) {
          bankFoeObjs.set(h, (o = { status: h.status, name: h.statusName ?? h.status, affixes: [], duration: h.duration ?? h.life,
            types: h.types ?? [], stacks: 1, objectBank: true, bankFoe: h.kind, life: h.duration ?? h.life }));
        }
        bk.foe.set(h.status, o);
      }
      if (!upFoe.has(o)) stateDirty = true;
      upFoe.set(o, until);
    };
    const bkFoeDrop = (h) => {
      const o = bk.foe.get(h.status);
      if (o && upFoe.delete(o)) stateDirty = true;
    };
    const bkFoeShare = (o, at) => {
      if (o.bankFoe === 'counter') return bk.counter.until > at && bk.counter.count > 1e-9 ? 1 : 0;
      if (o.bankFoe === 'mark') return bk.marks.until > at ? Math.min(1, bk.marks.up) : 0;
      if (o.bankFoe === 'dot') {
        let s = 0;
        for (const r of bk.dot.runs) if (r.start <= at && r.start + o.life > at) s += r.mass;
        return Math.min(1, s);
      }
      return 1;
    };
    const bkShots = (n, at, st) => {
      if (!(n > 0)) return;
      const o = hit(ob.shot, st);
      const k = n * (o.hits ?? 1);
      bk.shots += n; bk.hits += k; bk.damage += o.damage * n;
      damageEvents += k;
      physicalHits += (o.hitsPhysical ?? 0) * n;
      if (o.damage > 0) landed(k);
      const pc = Math.max(0, Math.min(1, o.critRoll?.p ?? critChance));
      for (const h of ob.onHit) {
        if (h.kind === 'heal') {
          bk.heal += h.share * o.damage * n * (ob.healGiven ?? 1);
        } else if (h.kind === 'debuff') {
          upFoe.set(bkObj(h), at + (h.duration > 0 ? h.duration : fight)); stateDirty = true;
          bk.opens.set(h.status, (bk.opens.get(h.status) ?? 0) + 1);
        } else if (h.kind === 'dot' && h.prof) {
          bkDotSettle(h, at);
          const q = 1 - (1 - pc) ** k;
          if (q > 0) {
            const d = hit(h.prof, st);
            for (const r of bk.dot.runs) r.mass *= 1 - q;
            bk.dot.runs.push({ start: at, mass: q, rate: h.duration > 0 ? d.damage / h.duration : 0 });
            bk.dot.apps += q;
            bkFoeSet(h, at + (h.duration > 0 ? h.duration : fight));
          }
        } else if (h.kind === 'mark') {
          const m = bk.marks;
          if (!(m.until > at)) { m.stacks = 0; m.up = 0; }
          const add = h.chance * k;
          if (add > 0) {
            m.stacks = Math.min(h.cap, m.stacks + add);
            m.up = 1 - (1 - m.up) * (1 - Math.min(1, h.chance)) ** k;
            if (h.life > 0) m.until = at + h.life; else m.until = Infinity;
            bkFoeSet(h, m.until);
          }
        } else if (h.kind === 'counter' && h.prof) {
          const c = bk.counter;
          if (!(c.until > at)) c.count = 0;
          c.count += k;
          if (h.life > 0) c.until = at + h.life; else c.until = Infinity;
          const f = Math.floor(c.count / h.need + 1e-9);
          if (f > 0) {
            c.count -= f * h.need;
            const a = hit(h.prof, st);
            c.fires += f; c.damage += a.damage * f; c.hits += (a.hits ?? 1) * f;
            damageEvents += (a.hits ?? 1) * f;
            if (a.damage > 0) landed((a.hits ?? 1) * f);
          }
          if (c.count > 1e-9) bkFoeSet(h, c.until); else bkFoeDrop(h);
        } else if (h.kind === 'relay') {
          bk.relaid += h.chance * pc * k;
          bkLay(h.chance * pc * k, at);
        }
      }
    };
    function bkLay(n, at) {
      if (!(n > 0)) return;
      bk.lying.push({ n, until: at + ob.life });
      bk.laid += n;
      let over = bkGround(at) - ob.cap;
      while (over > 1e-12 && bk.lying.length) {
        const x = bk.lying[0], take = Math.min(x.n, over);
        x.n -= take; over -= take; bk.trimmed += take;
        if (!(x.n > 1e-12)) bk.lying.shift();
      }
      // Each object laid raises the bank's created hook: a counter that
      // casts a skill at its cap casts it here, priced as its row's cast -
      // and its Status steps put up what a press of it puts up (`setUp`,
      // the statuses the build's slotted skill carries, pressed or not; its
      // hit priced with those that land with it, as a press is), so a cast
      // the build does not slot plays none.
      for (const c of ob.onCreate) {
        if (c.kind !== 'cast' || !c.prof) continue;
        bk.created += n;
        while (bk.created >= c.cap - 1e-9) {
          bk.created -= c.cap;
          const a = rotation.active.find((x) => x.prof.id === c.cast && !x.via);
          const own = (a?.applies?.target ?? []).filter((d) => d.withHit === true && !upFoe.has(d) && !d.trigger?.readyPrayers);
          const out = hit(c.prof, own.length ? stateOf(now.self, [...now.target, ...own], now.cc ?? null) : now);
          bk.casts++; bk.castDamage += out.damage; bk.castHeal += out.heal ?? 0;
          damageEvents += out.hits ?? 0;
          if (out.damage > 0) landed(out.hits ?? 0);
          for (const g of out.gains ?? []) { earn(g.atb, g.amount, false); bk.castGains[g.atb] = (bk.castGains[g.atb] ?? 0) + g.amount; }
          if (a) bk.castSlotted++;
          if ((a?.applies?.self?.length ?? 0) + (a?.applies?.target?.length ?? 0) > 0) { setUp(a.applies, at, null, out.hits ?? 1); bk.castStatuses++; }
        }
      }
    }
    // A press: lays one if it is a mover or one the guard names; a named
    // cast lays its objects and orbiting stacks and starts its clock; the
    // mark's spender spends the marks with its hit.
    const bkPress = (id, at) => {
      if (!bk || id == null) return;
      bkAdvance(at);
      if (ob.movers.includes(id) || ob.laidBy.includes(id)) bkLay(1, at);
      for (const c of ob.onCast) {
        if (c.cast !== id) continue;
        // (with the cast's status, where the reader found the step that
        // plays it - `bkGrant`)
        const g = at + (c.whileStatus && c.delay > 0 ? c.delay : 0);
        if (g > at) bk.grants.push({ at: g, c }); else bkGrant(c, at);
      }
      for (const h of ob.onHit) {
        if (h.kind !== 'mark' || h.spender !== id || !h.prof) continue;
        const m = bk.marks;
        if (!(m.until > at) || !(m.stacks > 0)) continue;
        const o = hit(h.prof, now);
        const dmg = o.damage * m.stacks;
        m.fires++; m.spent += m.stacks; m.damage += dmg;
        // (An Unmodifiable heal takes no HealGivenMultiplier - see the
        // audit's entry on the bank.)
        m.heal += h.heal * dmg * (h.healUnmodifiable ? 1 : (ob.healGiven ?? 1));
        m.up = 0;
        bkFoeDrop(h);
        damageEvents += o.hits ?? 1;
        if (o.damage > 0) landed(o.hits ?? 1);
        m.stacks = 0; m.until = -Infinity;
      }
    };
    // A link of the chain: the finisher throws (its use, before its hit), a
    // swing or the finisher rolls the second throw off the orbiting ones
    // (`ctx.isAttack`, before the throw takes them), and the rider on
    // attacks counts what orbits at the link's hit. Returns that rider's
    // add for the link's own bracket.
    const bkLink = (at, isCombo) => {
      if (!bk) return 0;
      bkAdvance(at);
      const orbiting = bk.orbit;
      if (isCombo) {
        const n = bkGround(at) + bk.orbit;
        bk.lying = []; bk.orbit = 0;
        bk.throws++; bk.thrown += n;
        if (!(n > 0)) bk.emptyThrows++;
        for (const x of ob.onThrow) {
          if (x.kind === 'stage') {
            if (!(n > 0)) continue;
            const s = bk.stage;
            if (!(s.until > at)) s.stacks = 0;
            s.stacks = Math.min(x.cap ?? Infinity, s.stacks + n); s.added += n;
            s.until = x.life > 0 ? at + x.life : Infinity;
            continue;
          }
          if (!(n >= x.min - 1e-9)) continue;
          if (x.kind === 'buff') {
            upSelf.set(bkObj(x), at + (x.duration > 0 ? x.duration : fight)); stateDirty = true;
            bk.opens.set(x.status, (bk.opens.get(x.status) ?? 0) + 1);
          } else if (x.kind === 'reset') {
            bk.resets++;
            const i = actives.findIndex((a) => a.prof.id === x.target);
            if (i >= 0 && state[i].charges < actives[i].maxCharges && resetClock(state[i], actives[i].maxCharges, at)) bk.resetsGiven++;
          }
        }
        if (stateDirty) refresh(at);
        bkShots(n, at, now);
      }
      if (ob.phantom && orbiting > 0 && ob.phantom.chance > 0) {
        bk.phantoms += ob.phantom.chance;
        bkShots(ob.phantom.chance, at, now);
      }
      if (stateDirty) refresh(at);
      let add = 0;
      for (const r of ob.riders) if (r.kind === 'per-orbit') add += r.per * bk.orbit;
      return add;
    };
    // A weapon skill's use spends the stacks the throws put up (onSkillProc,
    // `ctx.isWeaponSkill`, stop()): their amount in the press's bracket.
    const bkStage = (at) => {
      if (!bk) return 0;
      const s = bk.stage, x = ob.onThrow.find((y) => y.kind === 'stage');
      if (!x || !(s.until > at) || !(s.stacks > 0)) return 0;
      const add = x.per * s.stacks;
      s.spent += s.stacks; s.presses++; s.stacks = 0; s.until = -Infinity;
      return add;
    };
    const settleInstances = (at) => {
      const n = pendingInstances;
      if (!(n > 0)) return;
      pendingInstances = 0;
      for (const w of onInstance) {
        const d = w.d;
        if (d.blocked) {
          const st = live.get(d);
          // (Standing through its own last tick: that tick is the status's.)
          if (st && st.expires >= at - 1e-9) { w.credit = 0; continue; }
        }
        let fire = false;
        if (rand || back) {
          // Rolled, or on a timeline rolled on the timelines' die.
          const roll = rand ?? (() => back(dieKey('instance:', d.status)));
          const whole = Math.floor(n);
          for (let i = 0; i < whole && !fire; i++) fire = roll() < w.chance;
          if (!fire && n > whole) fire = roll() < w.chance * (n - whole);
        } else {
          w.credit += w.chance * n;
          if (w.credit >= 1 - 1e-9) { w.credit = d.blocked ? 0 : w.credit - 1; fire = true; }
        }
        if (fire) put([{ d, chance: 1, credit: 0 }], at);
      }
    };
    // A status handed out on the Nth use inside a window (`trigger.uses`,
    // skills.mjs triggerOf): the uses still inside the window, per status.
    const useLog = new Map();
    // `spent`: the pools the cast that raised this emptied, by attribute. A
    // status whose roll is per point of one (`perPoint`: Acidic Splatter's
    // `checkProba(vars.chance * cp)`, read at the Finisher's first hit, 0.02 s
    // before the points are consumed) is rolled at the points THIS cast found.
    const put = (list, at, hits = 1, spent = null) => {
      // (An application the rows say landed, or one past an event's first
      // whose roll is rolled already, is not rolled again.)
      const chanceOf = (entry, d) => (entry.laid || entry.more ? 1 : d.perPoint
        ? Math.min(1, d.perPoint.chance * (spent?.[d.perPoint.atb] ?? 0))
        : entry.chance ?? d.chance ?? 1);
      // (The applications past an event's first, where its hook is raised on
      // each of its damage instances: below.)
      let more = null;
      for (const entry of list) {
        {
          const u = (entry.d ?? entry).trigger?.uses;
          if (u && !entry.more) {
            const key = entry.d ?? entry;
            const log = useLog.get(key) ?? [];
            useLog.set(key, log);
            log.push(at);
            while (log.length && at - log[0] > u.within) log.shift();
            if (log.length < u.count) continue;
            log.length = 0;
          }
        }
        // The APPLICATION CLOCK counts expected applications, per HIT: the
        // script rolls its chance on every damage instance a swing lands, so
        // a dual-dagger swing at 20% is 0.4 expected applications - and the
        // capture's 2.35 applications/s only reconciles per-hit. (An
        // application past an event's first, below, is in this count already.)
        if (!entry.more) {
          const d0 = entry.d ?? entry;
          const p0 = chanceOf(entry, d0);
          fireDotApply(d0.status, p0 * Math.max(1, hits), at);
          // ...and, where the FOE wears it, the same count is statuses landed
          // on the foe - a heal-over-time on yourself is not one.
          if (d0.to !== 'Self') foeApplied(d0.status, p0 * Math.max(1, hits), at);
        }
        // A channel wrapper carries its own chance and its own thinning
        // credit; the descriptor underneath is shared, so every channel feeds
        // the SAME live status instance - which is the whole point.
        const d = entry.d ?? entry;
        const p = chanceOf(entry, d);
        // ONE APPLICATION A DAMAGE INSTANCE, where the hook that applies it is
        // raised on each (skills.mjs `hookCountOf`: onInflictDamage, no
        // first-hit test) and the status stacks: each instance is an
        // addStatus of its own, and a stack. Sharpen Fangs' Gash is the case:
        // Demonic Bite lands two (its Physical and its Magic effect), and on
        // Emsey's public Crabgantua window of 2026-11-29 (v16 boot 1) 84 of
        // the 385 Gash applications rode its 409 rows - 20% of each row, 41%
        // of each finisher - where the fight laid one at 20% a finisher.
        // Elsewhere, and where an event's count of instances is no number
        // (a loop the fight holds open), an event applies it at most once.
        const n = !entry.more && (d.trigger?.per === 'instance') && (d.stacks ?? 1) > 1 && Number.isFinite(hits) ? Math.max(1, hits) : 1;
        let reps = 1;
        if (p < 1) {
          if (rand) {
            reps = 0;
            for (let i = 0; i < Math.max(1, Math.round(n)) && reps < (d.stacks ?? 1); i++) if (rand() < p) reps++;
          } else if (back) {
            // On a timeline the roll is rolled, on the timelines' die (see
            // "THE APPLICATIONS LANDED ON A ROLL" in `runFight`): the whole
            // instances on one draw, read off the upper tail of their count
            // (`binomialTail` - one instance succeeds below p, as before), and
            // a part instance at its part of the chance.
            const whole = Math.floor(n);
            reps = whole > 0 ? binomialTail(back(dieKey('apply:', d.status)), whole, p, d.stacks ?? 1) : 0;
            if (n > whole && back(dieKey('apply:', d.status)) < p * (n - whole)) reps++;
          } else {
            // Deterministic thinning: let one application through every 1/p
            // events - the same mean gap between applications as the roll,
            // but not the same gaps, so a status whose life a roll's gaps
            // outlast reads up longer than rolled fights hold it (the
            // timelines roll it instead; this is what --give-back-fights 1
            // plays).
            entry.credit += p * n;
            reps = entry.credit < 1 ? 0 : Math.floor(entry.credit);
            entry.credit -= reps;
          }
          if (!reps) continue;
        } else reps = Math.max(1, Math.round(n));
        if (reps > 1) (more ??= []).push([d, reps - 1]);
        const st = live.get(d);
        const expires = at + (Number.isFinite(d.duration) ? d.duration : fight);
        // Snapshot at application, from whatever is up right now.
        const snapNow = stateFor(d);
        let out = dotOutput(d, snapNow);
        // How a re-application composes is AUTHORED, in
        // `props.status.stackingPolicy`. Absent, or `Override`, and it refreshes:
        // the overflow of what was already running is lost, which is the whole
        // difference between a 10-second bleed on a 10-second cooldown and the
        // same bleed on a 40-second one.
        //
        // `DurationBased` CARRIES THE REMAINDER, and that is on record from the
        // game: a 200 crit banks 70 damage over 8s (four ticks of 17.5), and a
        // second crit for 100 two ticks later ADDS the 35 still owed to the new
        // 35, redistributing 70 over a fresh 8s. Four statuses declare it, all
        // of them ticking. Reading it off the column rather than guessing from
        // "is the declared amount a total" is what keeps it to those four -
        // the guess matched nearly every dot in the game, including ones
        // applied on every swing, and took the answer to 44,000 dps.
        if (st) {
          // One more stack, up to the cap. Read from `GameObject.addStacks@4637` (build 25959898): the
          // count carried forward is the current one, EXCEPT under
          // `DurationBased`, where it is `ceil(stacks x durationProgress)` -
          // sampled at the moment of application and never continuously, which
          // is why a stack table needs no per-tick decay. Nothing anywhere
          // decrements a stack on a timer; the whole status expires at once.
          //
          // Every data-driven application is exactly ONE stack:
          // `props.status.stacks` is authored on none of the 100 Status steps,
          // so `?? 1` at SkillStep.hx:262 is what every one of them uses.
          // `Override` STOPS the old instance and creates a fresh one (ops
          // 40-48 of addStatus on the 2026-08-11 build; GameObject.addStatus@4636
          // is a server-only stub on this client): stacks reset to the new application's
          // own, and the duration can SHORTEN - never-shorten belongs to
          // refresh. The three rows authoring it today are inert item
          // carriers, so this branch waits for the first combat Override.
          const carried = d.stacking === 'Override' ? 0
            : d.stacking === 'DurationBased'
              ? Math.ceil(st.stacks * Math.max(0, (st.expires - at) / Math.max(1e-9, st.window)))
              : st.stacks;
          st.stacks = Math.min(d.stacks ?? 1, carried + 1);
          st.window = d.stacking === 'Override' ? expires - at : Math.max(expires, st.expires) - at;
          if (d.stacking === 'DurationBased') {
            const ticks = Math.max(1, Math.round(
              (Number.isFinite(d.duration) ? d.duration : fight) / d.tick));
            const left = Math.max(0, Math.min(ticks, Math.ceil((st.expires - at) / d.tick - 1e-9)));
            // (The remainder rides in the plain tick too, and the carried
            // total is no longer the roll the fresh application handed over.)
            out = {
              ...out,
              damage: out.damage + (st.out.damage * left) / ticks,
              heal: out.heal + (st.out.heal * left) / ticks,
              ...(out.plain != null ? { plain: out.plain + ((st.out.plain ?? 0) * left) / ticks } : {}),
              critRoll: undefined, critFree: undefined,
            };
            st.fixedOut = true;
          }
          // The window is max(new duration, what was left) - a refresh never
          // SHORTENS a status (Status.refresh, read on the 2026-08-11 build;
          // Status.refresh@15820 is a server-only stub now). Override is the one
          // policy that CAN shorten, because it is a stop-and-recreate.
          st.expires = d.stacking === 'Override' ? expires : Math.max(expires, st.expires);
          // (Its die stays its life's first: `lifeCrit`. Override's
          // stop-and-recreate begins a life, and a die, of its own.)
          if (d.stacking === 'Override') { st.critAt = critOf(out); st.ctxAt = ctxOf(d, snapNow); } else out = lifeCrit(lifeContext(d, out, st.ctxAt, snapNow), st.critAt);
          st.out = out;
          st.snap = snapNow; st.liveKey = undefined;
          // (Override's stop-and-recreate is a life of its own: ONCE A LIFE.)
          if (d.stacking === 'Override') d.lives = (d.lives ?? 0) + 1;
        } else {
          // A fresh life (see "ONCE A LIFE" where the run is summed).
          d.lives = (d.lives ?? 0) + 1;
          live.set(d, {
            expires, nextTick: at + d.tick, out,
            // The state it was priced in, for the ticks (see `tickOutput`).
            snap: snapNow,
            // A fresh status lands at one stack: `Status.__constructor__` never
            // sets the field, so `addStacks(1)` takes it from 0 to 1.
            stacks: 1,
            // The window a DurationBased carry-over is measured against.
            window: expires - at,
            // ...and the die its own hits roll for the whole life (`lifeCrit`),
            // and an area's context bracket (`lifeContext`).
            critAt: critOf(out), ctxAt: ctxOf(d, snapNow),
          });
        }
        // A ticking status can carry stat rows as well, and those belong to
        // the target for as long as it wears the status. A cast's own
        // statuses arrive through `applies.target`; one a TALENT applies has
        // no cast to carry it, so it rides the application here - Acidic
        // Splatter's poison is also Armor -10% and MagicArmor -10% for its
        // six seconds, and until this the shred reached no hit at all.
        if (d.debuff) {
          upFoe.set(d.debuff, at + (d.debuff.duration > 0 ? d.debuff.duration : fight));
          stateDirty = true;
        }
        // ...and a buff the applier keeps on the HERO while this status holds
        // its cap (skills.mjs `keptAtCapOf`: Gash's +10 ArmorPenetration).
        // It goes up on the application that fills the cap and stands until
        // that instance runs out - its stacks never fall before it ends - so
        // each application at the cap carries it to the new expiry.
        if (d.atCap) {
          const now2 = live.get(d);
          if (now2 && now2.stacks >= (d.stacks ?? 1) && !(upSelf.get(d.atCap) >= now2.expires)) {
            upSelf.set(d.atCap, now2.expires);
            stateDirty = true;
          }
        }
      }
      // (At the instant of the first, each is a stack more on the instance it
      // laid - the same price, the same expiry - and the buff kept while the
      // cap stands goes up where they fill it. A stacking policy of its own
      // is applied once for each.)
      for (const [d, k] of more ?? []) {
        const st = live.get(d);
        if (st && d.stacking !== 'DurationBased' && d.stacking !== 'Override') {
          st.stacks = Math.min(d.stacks ?? 1, st.stacks + k);
          if (d.atCap && st.stacks >= (d.stacks ?? 1) && !(upSelf.get(d.atCap) >= st.expires)) {
            upSelf.set(d.atCap, st.expires);
            stateDirty = true;
          }
        } else for (let i = 0; i < k; i++) put([{ d, chance: 1, credit: 0, more: true }], at);
      }
    };
    // A SHIELD SET ON THE HERO raises onShield on the hero's own scripts
    // (`onShieldSet`, above): wherever the fight prices a shield - a press, a
    // rider, a tick, Inner Demon's life paid - it is one shield set, at the
    // share the fight played it at. Whole sets only: a rolled rider's
    // expected share is banked until it makes one.
    let shieldCredit = 0;
    const shieldSet = (at, n = 1) => {
      if (!onShieldSet.length || !(n > 0)) return;
      shieldCredit += n;
      while (shieldCredit >= 1 - 1e-9) { shieldCredit -= 1; put(onShieldSet, at); }
    };
    // THE GATE CONVERTS. The application attempt comes first and is an event
    // of its own - onTryAddStatus, which the script guards with
    // `hasStatus(target, <the status>)`: when the status is already up, its
    // re-apply step is played (the Blast) and it is refreshed; when it is
    // not, it simply starts. What else rides the attempt ('apply-of') lands
    // either way. That the attempt hook runs BEFORE the status lands - so
    // the first application plays no Blast - is the script's own hasStatus
    // test plus the tooltip ("If it is already applied, deal direct ...");
    // its raise site is in GameObject.addStatus@4636, a server-only stub on
    // this client. The refresh is the accepted one-timer reading: never
    // shortened, tick cadence kept (Status.refresh@15820, read on the
    // 2026-08-11 build and a stub now).
    const convert = (g, at) => {
      const d = g.d;
      const st = live.get(d);
      const wasUp = !!st && st.expires > at;
      if (wasUp && d.reapplyTrig) {
        const tg = d.reapplyTrig;
        const lr = liveRiders(d, at, d.reapply.stepId);
        const base = hit(tg.prof, now);
        // The same bracket and the same die as a tick of the status (above):
        // what the priced step already carries, the hooks added to it, and
        // the crit they give a hit that starts with none.
        const x = statusHitScale ? statusHitScale.parts(d, lr.add, lr.critAdd, base.riders ?? 0) : null;
        const plain = base.damage * (x ? x.mult : 1);
        const dmg = x && x.p > 0 ? plain * (1 + x.p * (x.cd - 1)) : plain;
        tg.fires += 1;
        damageEvents += base.hits ?? 0;
        if (dmg > 0) landed(base.hits ?? 0);
        tg.damage += dmg;
        if (x && x.p > 0) {
          if (base.critRoll) tg.splitUnknown = true;
          else splitAdd(tg, { damage: dmg, critRoll: { p: x.p, cd: x.cd, hits: 1, base: plain, fixed: 0 } }, 1, 1, base.hits ?? 1);
        } else splitAdd(tg, base, 1, x ? x.mult : 1);
        tg.heal += base.heal;
        tg.shield += base.shield;
        d.reapplications++;
        afterStatusHit(d, at, d.reapply.stepId);
        // A hit of a status is a damage instance like its ticks are, for
        // whatever rides those.
        fireDotTick(d.status, false, 1, at);
      }
      put([d], at);
      put(onApplyOf.get(d.status) ?? [], at);
      d.applications++;
      g.fires++;
    };
    // Weapon sub-skill uses a pass of the trigger loop fired, waiting to be
    // raised as weapon-skill events, and how many the fight raised in all.
    const subUses = [];
    let subSkillUses = 0;
    // The recasts a press hands over (`recastUses`), by parent, with what
    // this run made of them: uses played, and how many took a chain arm.
    const recastUseOf = new Map();
    for (const ru of rotation.recastUses ?? []) {
      if (!recastUseOf.has(ru.parent)) recastUseOf.set(ru.parent, []);
      const plays = ru.plays ?? ru.uses;
      recastUseOf.get(ru.parent).push({ ...ru, plays, time: throwSpan({ ...ru, plays }), fires: 0, chains: 0 });
    }
    // A COOLDOWN YOUR MAGIC CRITS HAND BACK (`mu.on === 'magic-crit'`:
    // Pyroclasm's rank-3 `if (dmg.isMagic && dmg.critical && rank >= 3)` in
    // onInflictDamage, Staff_Craft_S1), rolled on a Magic damage instance of
    // yours that is not a press or a swing: a conduit volley, a counter's pop
    // (Flame Bomb), a volley caught off a throw, a triggered line's hit, a
    // register's projectiles. onInflictDamage is raised for every damage the
    // owner deals, not only a cast's own - Flame Bomb's counter, the same
    // hook, climbs on the same events (`mcFeed`). A press and a swing roll it
    // in `applyDots`, with the rest of what rides them. The events of `share`
    // plays roll as that many: one success among them is all a reset needs.
    critResets = (at, crits, events, share = 1) => {
      for (const mu of cdMutations) {
        if (mu.on !== 'magic-crit' || fedMu.has(mu)) continue;
        const readOff = pressReads.has(mu);
        if (mu.charge && !readOff && !acSt.some((x) => x.b.status === mu.charge && x.stacks > 0)) continue;
        if (readOff) {
          if (state[mu.targetIdx].charges < actives[mu.targetIdx].maxCharges) pendingReset.add(mu.targetIdx);
          continue;
        }
        const n = (events > 0 ? events : crits) * share;
        const p = mu.kind === 'reset' ? anyOf(mu.chance, crits * share, n) : mu.chance * crits * share;
        if (!(p > 0)) continue;
        let fire = 0;
        if (rand) fire = rand() < p ? 1 : 0;
        else if (back && p < 1) fire = back(mu.rollKey) < p ? 1 : 0;
        else { mu.credit += p; if (mu.credit >= 1) { mu.credit -= 1; fire = 1; } }
        if (!fire) continue;
        if (mu.instant) mu.instantUntil = at + mu.instant.window;
        if (mu.arms && tBank?.register && mu.arms === tBank.register.status) {
          tBank.procUntil = at + tBank.register.life;
          tBank.armed++;
        }
        const stT = state[mu.targetIdx];
        const aT = actives[mu.targetIdx];
        if (stT.charges >= aT.maxCharges) continue;   // nothing to give back
        if (mu.atPress) noteGiven(mu);
        if (mu.kind === 'reset') resetClock(stT, aT.maxCharges, at);
        else stT.nextCharge -= mu.seconds;
      }
    };
    const applyDots = (skillId, at, ev = {}) => {
      const { weaponSkill = false, attack = false, combo = false, cast: wasCast = false } = ev;
      // (What it landed of Magic crits puts up what your crits put on you.)
      if (ev.magicCrits > 0) noteCrits(at, ev.magicCrits, ev.magicCritHits, 1, true);
      // A cast-attached status applies once per cast; the per-hit channels
      // roll their chance on every damage instance the event landed - a
      // dual-dagger swing rolls twice.
      const hits = Math.max(1, ev.hits ?? 1);
      // A state a finisher lengthens while it stands (skills.mjs
      // `stateExtendsOf`: Undying Will, once a finisher on its first hit) -
      // added to what is left, uncapped: the cap is the server's.
      if (combo && ev.landed !== false && !ev.subUse) {
        for (const x of stateBuffs?.extends ?? []) {
          const exp = upSelf.get(x.buff);
          if (x.on !== 'combo' || !(exp > at)) continue;
          // (Not past the end a replay's rows hold it to: `rowsHold`.)
          if (!rowsHold(x.buff.status, at, exp)) upSelf.set(x.buff, exp + x.amount);
          stateExtends.set(x.from, (stateExtends.get(x.from) ?? 0) + 1);
          const sp = selfSpans.get(x.buff.status);
          if (sp) sp.until = upUntil(x.buff.status);
          // (An aura laid on it lasts as long as it does: `auraSync`.)
          auraSync(x.buff, at);
        }
      }
      if (!ev.subUse) put(onCast.get(skillId) ?? [], at);
      // ...and what rides THIS skill's cast from someone else's script. One
      // roll per cast: the guard is `skillId == Skill.X && isFirstHit`.
      if (wasCast && !ev.subUse && ev.landed !== false) put(onCastOf.get(skillId) ?? [], at, 1, ev.spent ?? null);
      if (weaponSkill) put(onWeaponSkill, at, hits);
      // Freezing Cold's stack on the target (`tBank`): one a damage instance
      // of a weapon skill the feeder does not leave out, landed at its hit -
      // the press hands its hits' times (`hitAt`), a use without them lands
      // them at the event.
      if (tBank?.fed && weaponSkill && ev.landed !== false && !tBank.except.has(skillId) && (ev.hits ?? 0) > 0) {
        const n = Math.round(ev.hits);
        if (Array.isArray(ev.hitAt) && ev.hitAt.length === n) for (const x of ev.hitAt) tBank.pending.push({ at: x, n: 1 });
        else tBank.pending.push({ at, n });
      }
      // A stack the fight counts (`selfStacks`), on the event its hook names
      // and as many times as the event raises that hook (`sb.per`): Raclette
      // Pan on each damage instance of a swing or a finisher, Devote on each
      // hit of one, Chaos Bolts' rank-3 buff on each of the finisher's four
      // bolts, a finisher's own Status step once a finisher.
      if (ev.landed !== false && !ev.subUse) {
        for (const ss of selfStacks) {
          const sb = ss.sb;
          // (`press-of`: a press of one of the skills its guard's kinds name -
          // engine.mjs trackStack - and, where the guard asks for the use's
          // first hit, one that landed a hit. Build 27062809's Energized Talon
          // and Ice Cream Cone.)
          const fires = sb.on === 'cast' ? (skillId === sb.from && (wasCast || attack || combo))
            : sb.on === 'press-of' ? (wasCast && (sb.presses ?? []).includes(skillId) && (!sb.landed || (ev.hits ?? 1) > 0))
            : sb.on === 'attack' ? attack : sb.on === 'combo' ? combo
              : sb.on === 'attack-or-combo' ? (attack || combo) : false;
          if (!fires) continue;
          const n = sb.per === 'instance' ? (ev.hits ?? 1) : sb.per === 'hit' ? (ev.landings ?? ev.hits ?? 1) : 1;
          stackApply(ss, at, n, sb.chance);
        }
      }
      // A weapon skill that LANDS A HIT marks the target (a cast that deals
      // nothing marks nothing: the script arms in onInflictHit).
      if (weaponSkill && comboMark && (ev.hits ?? 1) > 0) comboMark.until = at + comboMark.r.window;
      // A weapon skill's use lays a charge your next attack spends (`acSt`):
      // onSkillProc, once a use, a press's or a sub-skill's.
      if (weaponSkill && (wasCast || ev.subUse === true)) {
        for (const s of acSt) {
          if (s.stacks >= s.b.cap) { s.lost++; continue; }
          s.stacks++; s.laid++;
        }
      }
      // A weapon skill's crits lay the finisher's held projectiles (fired
      // where the chain plays the finisher: `shardFire`).
      for (const s of shardSt) {
        // (A bank the rows count is theirs: `statusFeeds`.)
        if (fedShards.has(s)) continue;
        if (weaponSkill && ev.landed !== false && (ev.crits ?? 0) > 0) {
          const held = s.value + ev.crits;
          s.capped += Math.max(0, held - s.b.cap);
          s.value = Math.min(s.b.cap, held);
        }
      }
      if (ev.landed !== false && (ev.hits ?? 1) > 0) {
        for (const s of mkSt) {
          const play = () => { const out = hit(s.prof, refresh(at)); s.hits += out.hits ?? 0; payLine(s, out, 1, at); };
          if (combo && s.mp.byCombo && at < s.until) { play(); s.byCombo++; s.until = -Infinity; }
          if (!s.mp.appliers.includes(skillId)) continue;
          if (at < s.until) play(); else wentUp(s.mp.status, at);
          s.laid++;
          s.until = at + s.mp.life;
        }
      }
      for (const s of detoState) {
        // Spend first: a cast that both detonates and applies (none today)
        // would find the stacks it left on an earlier hit, not its own.
        // WHAT SPENDS IT is the mark's own (`spender`, skills.mjs
        // detonationsOf): a weapon skill landing Magic damage (Void
        // Bomblet), or a finisher that lands a hit (Mark of Ice).
        const spends = s.d.spender === 'combo' ? combo && ev.landed !== false && (ev.hits ?? 1) > 0
          : s.d.spender === 'cap' ? false
            : weaponSkill && ev.magic === true;
        if (spends && s.value > 0 && at - s.last <= s.d.window) {
          s.damage += s.d.out.damage * (s.d.perStack === false ? 1 : s.value);
          s.stacks += s.value;
          s.fires++;
          s.value = 0;
        }
        if (s.d.appliers.includes(skillId) && (ev.hits ?? 1) > 0) {
          const held = (at - s.last > s.d.window ? 0 : s.value) + (ev.hits ?? 1);
          s.last = at;
          if (s.d.spender !== 'cap') { s.value = Math.min(s.d.cap, held); continue; }
          // ...or the hit that FILLS it (Touch of the Storm): each full stack
          // plays the step once and is gone, and the hits left over start
          // the next one.
          const k = Math.floor(held / s.d.cap + 1e-9);
          s.value = held - k * s.d.cap;
          if (k > 0) {
            s.damage += s.d.out.damage * (s.d.perStack ? s.d.cap : 1) * k;
            s.stacks += s.d.cap * k;
            s.fires += k;
          }
        }
      }
      if (attack) put(onAttack, at, hits);
      if (combo) put(onCombo, at, hits);
      // The dose pass. The four predicates are separate `if`s in the script
      // and are skill TYPES, so one cast is one category: BaseSkill.isWeaponSkill@6161
      // (types 7, 8), BaseSkill.isClassSkill@6158 (9), BaseSkill.isFinalAttack@6154 (4, the
      // chain's last link - NOT the signature), BaseSkill.isSignature@6159 (17-20).
      // Only a cast that LANDED a hit of its own: the hook is raised by
      // onHit, and a class skill whose enemy-facing step is a Status step
      // (Death Mark) or that only buffs its owner goes through
      // SkillStep.applyStatus@5999, not hitEntity - no hit, no dose. Read
      // from the dispatch, not measured (the audit says what to count).
      //
      // It runs BEFORE this event's cooldown riders and procs because the
      // game runs it first: BaseSkill.onHit@6233 raises the new-target hooks at ops
      // 18-78 and onInflictHit only at ops 102-114.
      if (gates.length && ev.landed) {
        const cats = [];
        if (weaponSkill) cats.push('weapon-skill');
        if (ev.classSkill) cats.push('class-skill');
        if (combo) cats.push('combo');
        if (ev.signature) cats.push('signature');
        for (const g of gates) {
          for (const cat of cats) {
            if (!g.doseOf.has(cat)) continue;
            // One application of that category's dose. A category already
            // dosed adds nothing to the count (each dose row caps at one
            // stack) - and nothing to whatever banks on doses either. The
            // bank listens on onInflictStatus, and that hook has ONE raise
            // site on build 25959898 (a server-only stub on 26954612): GameObject.onApplyStatus@4602 ops 15-19,
            // called by Status.start@15819 op 3, called by
            // Status.postInit@15818 op 15 - once per Status object that
            // starts (on build 26954612 Status.start@12254 calls
            // BaseSkill.start alone and Status.postInit@12253 raises no
            // onApplyStatus either: the raise is the server's, and this rule
            // is carried over to that build unread). Re-dosing a held category starts none: the dose is
            // found by getStackableStatus@4629 (Status.stacksWith@15830:
            // same kind, both without a duration, same instigator) and goes
            // to GameObject.addStacks@4637 (build 25959898), which raises
            // onInflictStatusEval (ops 46, 76), the receiver's hooks (ops 99,
            // 128, 157) and a refresh
            // (op 156), never onInflictStatus. That the found status skips
            // Status.create was read in GameObject.addStatus on the
            // 2026-08-11 build, and that a running status is not started
            // again in Status.refresh; GameObject.addStatus@4636 and
            // Status.refresh@15820 are server-only stubs on this client. So
            // the income is one stack per NEW dose: `need` of them per
            // conversion, and one per category, once, in a build whose gate
            // never fills.
            if (!g.held.has(cat) && comboBank && comboBank.feeds.includes(g.doseOf.get(cat))) {
              comboBank.value = Math.min(comboBank.cap, comboBank.value + 1);
            }
            g.held.add(cat);
            if (g.held.size >= g.need) {
              convert(g, at);
              g.held.clear();
            }
          }
        }
      }
      // An ACTIVE press - the only caller that says `cast` - is `ctx.isSkill`.
      if (wasCast && onSkill.length) put(onSkill, at);
      // What this cast lands on the foe beyond its damage (see `foeEvent`).
      if (weaponSkill) foeEvent('weapon-skill-hit', hits, at);
      if (!ev.subUse) raiseCastEvents(skillId, at);
      // Resources ride the same events. `excludeSignature` is the Warrior's own
      // rule: a signature skill does not generate the Rage it spends.
      if (hasIncome) {
        const isSig = ev.signature === true;
        const award = (list) => {
          for (const g of list) {
            if (g.excludeSignature && isSig) continue;
            if (paidPerCrit(g)) continue;
            // A gain a self-buff's own script pays (`whileStatus`: Berserk's
            // status) pays only while that status stands.
            if (g.whileStatus && !(upUntil(g.whileStatus) > at)) continue;
            // A crit-gated gain pays on the fraction of hits that crit; a
            // `distinct` one pays a skill other than the last it paid.
            let share = g.critGated ? critChance : 1;
            if (g.distinct) {
              const asks = distinctAsks(g, kindOf(skillId), ev.dealtBy ?? null, ev.landed !== false);
              share = asks.reduce((s, k) => s + distinctShare(incomeMemory, g, k, critChance), 0);
              const tl = incomeTally.get(g) ?? { asked: 0, paid: 0 };
              tl.asked += asks.length; tl.paid += share;
              incomeTally.set(g, tl);
            }
            earn(g.atb, g.amount * (g.chance ?? 1) * share, g.liveFactor !== false);
          }
        };
        if (weaponSkill) award(income['weapon-skill']);
        if (attack) award(income.attack);
        if (combo) award(income.combo);
        if (wasCast) award(onCastGain.get(skillId) ?? []);
      }
      // Cooldown riders fire off the same events - the value of "reset
      // Bonethrow when Tear crits" IS the extra casts the reset buys.
      groupFire.clear();
      for (const mu of cdMutations) {
        // Bank a mark whenever a supplier LANDS; a supply-gated reset spends
        // one, and without one it simply does not fire. Ungated, the dash
        // pressed at three times the rate its marks could arrive.
        //
        // A supplier is a press or a link of the chain alike: Demonic Bite is
        // the finisher of Nibsham's Liberators' chain and its hit carries the
        // Chaos Mark (the effect's own `status`), so a rotation that only
        // swings still marks. Counted on presses alone, that weapon's dash was
        // reset by nothing but Void Fangs - MEASURED 2026-10-13: 14 Infernal
        // Plunges landed in 91 s against a 12 s cooldown with Void Fangs never
        // pressed, each after a finisher.
        // And the mark is a status (`mu.mark`): it runs out, and the target
        // holds no more of it than its row stacks to.
        if (mu.supply && (wasCast || combo || attack) && mu.supply.includes(skillId)) {
          if (mu.mark) {
            mu.bank = Math.min(mu.mark.stacks, (mu.markUntil > at ? mu.bank : 0) + 1);
            mu.markUntil = mu.mark.duration != null ? at + mu.mark.duration : Infinity;
          } else mu.bank++;
        }
        // 'magic-crit': every Magic damage instance of the owner's that
        // crits rolls the mutation. The cast or swing brings its expected
        // count; one success among them is all a reset needs.
        // 'skill-hit': every damage instance of ONE NAMED skill's cast rolls
        // it (Nectar-infused Blade's refund on each hit of Flower Spiral).
        // The cast brings its hit count; a reset needs one success among
        // them, a refund is paid once for each. A sub-skill's use is such a
        // cast too (Expulse's refund on each hit of its recast: its orbs).
        // ('spend' is a pool's event, raised where the pool is paid -
        // `spendCooldowns` - and not by a cast; 'conduit' is a conduit
        // trigger's, raised in `fireConduits`; 'prayer-release' a releaser
        // press's, raised in `prayersReleased`; and 'prayer-ready' a prayer
        // readied, raised in `prayerReadied` and nowhere else. Let through,
        // it fell to the last case below and was a weapon skill's: Alacrity
        // handed Judgment its 2 s on every weapon-skill cast and hit as well
        // as on each prayer readied, where Judgment's onRegUpdate reduces
        // its cooldown only by the count of charged prayers gained.)
        if (mu.on === 'prayer-release' || mu.on === 'prayer-ready') continue;
        // A skill the guard leaves out (`except`: Freezing Cold's
        // `dmg.skillId != Skill.Staff_Magefrost_Skill1`) raises nothing here.
        if (mu.except && mu.except.includes(skillId)) continue;
        // (A roll the log's own rows say the outcome of is not rolled: `statusFeeds`.)
        if (fedMu.has(mu)) continue;
        // (...nor one its presses do: `pressReads`, below.)
        const readOff = pressReads.has(mu);
        // (A clause behind a charge an attack spends - Circle of Cold's reset
        // while Ice-infused Blades stands - rides the fight's own count of it,
        // read before the hit spends one; where a replay reads the reset off
        // the game's own presses, the press says it came.)
        if (mu.charge && !readOff && !acSt.some((x) => x.b.status === mu.charge && x.stacks > 0)) continue;
        const hit = mu.on === 'spend' || mu.on === 'conduit' ? false
          : mu.on === 'host' ? (skillId === mu.host)
            : mu.on === 'skill-hit' ? ((wasCast || ev.subUse === true) && skillId === mu.of && (ev.hits ?? 1) > 0)
              : mu.on === 'magic-crit' ? (ev.magicCrits ?? 0) > 0
                : mu.on === 'attack' ? attack
                  : mu.on === 'combo' ? combo
                    : mu.on === 'attack-or-combo' ? (attack || combo)
                      : weaponSkill || (ev.statusHit != null && mu.mark?.statuses === true);
        if (!hit) continue;
        if (readOff) {
          if (state[mu.targetIdx].charges < actives[mu.targetIdx].maxCharges) pendingReset.add(mu.targetIdx);
          continue;
        }
        const q = mu.chance * (mu.critGated ? critChance : 1);
        // HOW MANY ROLLS THE EVENT IS. 'skill-hit' rolls on each damage
        // instance of the named cast; any other shape rolls as often as the
        // event raises the hook its clause is written in (`mu.per`, read by
        // hookCount in skills.mjs): an onDamage clause once per damage
        // instance, an onHit one once per hit, an onFirstHit or onSkillProc
        // one once. Chaos Bolts is the measurement: its onDamage reset of
        // Summon: Vile Imps was rolled once per finisher at 0.2, where the
        // game rolls each of its four bolts (the audit has the rows). An
        // event that landed no instance raises no damage hook.
        const perHit = mu.on === 'skill-hit' || (mu.on !== 'magic-crit' && (mu.per === 'instance' || mu.per === 'hit'));
        const n = mu.on === 'skill-hit' ? (mu.per === 'hit' ? Math.max(1, Math.min(hits, ev.landings ?? hits)) : hits)
          : mu.per === 'instance' ? Math.max(0, ev.hits ?? 1)
            : mu.per === 'hit' ? Math.max(0, ev.landings ?? ev.hits ?? 1) : 1;
        const p = mu.on === 'magic-crit'
          ? (mu.kind === 'reset' ? anyOf(mu.chance, ev.magicCrits, ev.magicCritHits) : mu.chance * ev.magicCrits)
          : perHit ? (mu.kind === 'reset' ? 1 - Math.pow(1 - q, n) : q * n)
            : q;
        if (!(p > 0)) continue;
        // How many times it fires on this event: once at most, except a
        // per-hit refund, which several hits of one cast can each pay.
        let fire = 0;
        // A closure run over every weapon skill off ONE roll (`group`):
        // the first of its mutations rolls for all of them.
        if (mu.group && groupFire.has(mu.group)) fire = groupFire.get(mu.group);
        else if (perHit && mu.kind !== 'reset') {
          if (rand) { for (let i = 0; i < Math.round(n); i++) if (rand() < q) fire++; }
          else if (back && q < 1) {
            // (A part instance rolls at its part of the chance, so the
            // expectation stays q x n.)
            const whole = Math.floor(n);
            for (let i = 0; i < whole; i++) if (back(mu.rollKey) < q) fire++;
            if (n > whole && back(mu.rollKey) < q * (n - whole)) fire++;
          } else { mu.credit += p; fire = Math.floor(mu.credit); mu.credit -= fire; }
        } else if (rand) fire = rand() < p ? 1 : 0;
        else if (back && p < 1) fire = back(mu.rollKey) < p ? 1 : 0;
        else { mu.credit += p; if (mu.credit >= 1) { mu.credit -= 1; fire = 1; } }
        if (mu.group && !groupFire.has(mu.group)) groupFire.set(mu.group, fire);
        // (...and what the rolls could still have handed a cooling target,
        // for a replay to read off its press: `slackOn`.)
        if (slackOn && mu.kind !== 'reset' && !mu.supply && mu.on !== 'magic-crit' && q < 1 && slackFor(mu.targetIdx)) {
          const most = perHit ? n : 1;
          if (most > fire) state[mu.targetIdx].slack += (mu.alt && !doseHeld(mu.alt.absent) ? mu.alt.seconds : mu.seconds) * (most - fire);
        }
        if (!fire) continue;
        if (mu.supply) {
          if (mu.mark && !(mu.markUntil > at)) mu.bank = 0;   // the mark ran out unspent
          if (mu.bank <= 0) continue;
          mu.bank--;
        }
        // "...and make it instant": the status that comes with the reset is
        // applied whether or not there was a cooldown to hand back, and it
        // waits its own duration for the cast it speeds up.
        if (mu.instant) mu.instantUntil = at + mu.instant.window;
        // ...and the register the same roll puts up (`arms`: Hand of Frost),
        // re-applied for its whole life whether or not a cooldown was given.
        if (mu.arms && tBank?.register && mu.arms === tBank.register.status) {
          tBank.procUntil = at + tBank.register.life;
          tBank.armed++;
        }
        const stT = state[mu.targetIdx];
        const aT = actives[mu.targetIdx];
        if (stT.charges >= aT.maxCharges) continue;   // nothing to give back
        if (mu.atPress) noteGiven(mu);
        if (mu.kind === 'reset') {
          resetClock(stT, aT.maxCharges, at);
        } else {
          // The seconds can be one of two authored values, picked by whether
          // a named status is on the target at the hit (`alt`): Venomous
          // Assassin gives 1 s back, 2 s when the target does NOT carry the
          // Final-Combo dose. This runs after the dose pass above, as
          // onInflictHit runs after the new-target hooks, so the dose is
          // absent in exactly two cases: nothing in the build lays it (the
          // talent held from a sigil without the tree's root), or this very
          // hit completed the gate and the doses were just consumed.
          const secs = mu.alt && !doseHeld(mu.alt.absent) ? mu.alt.seconds : mu.seconds;
          // ...once for each time it fired on this event (`fire` is above one
          // only for a per-hit refund).
          stT.nextCharge -= secs * fire;
        }
      }
      // Procs ride the same events. Deterministic runs credit the expected
      // fraction of a fire; rolled ones roll. Priced against live state too.
      // A window the FINISHER opens (a prayer made ready by it) opens here,
      // before anything rides this event. (`hookAt`: where a swing hits, which
      // is when its hooks run - its start is `at`.)
      const hookAt = ev.strikesAt ?? at;
      if (combo) {
        for (const g of triggers) {
          if (!g.window?.opensOn?.combo) continue;
          const was = openNow(g, hookAt);
          g.openUntil = hookAt + g.window.duration;
          if (g.window.charges) g.left = g.window.charges;
          prayerReadied(g, at, was);
        }
      }
      for (const g of fireOrder) {
        // A dot-tick proc is raised by `tickTo`, a dot-apply one by the
        // application site, a conduit by the gauge - not by a cast or swing.
        const fires = g.on === 'dot-tick' || g.on === 'dot-apply' || g.on === 'conduit' || g.on === 'reapply' || g.on === 'linked' ? false
          : g.on === 'parent' ? (wasCast && g.parent === skillId)
            : g.on === 'class-skill' ? ev.classSkill === true
            : g.on === 'skill' ? (wasCast && !ev.subUse)
            : g.on === 'weapon-skill' ? weaponSkill
              // ...on a damage instance: a weapon skill or a finisher that
              // landed a hit (the script's hook is onInflictDamage) - each
              // only where the row's guard names it.
              : g.on === 'weapon-skill-or-combo'
                ? (((g.rule.weaponSkill === true && weaponSkill) || (g.rule.combo === true && combo)
                  || (ev.statusHit != null && g.rule.mark?.statuses === true))
                  && ev.landed !== false && (ev.hits ?? 1) > 0)
              : g.on === 'attack-or-combo' ? (attack || combo)
                : g.on === 'attack' ? attack : combo;
        if (!fires) continue;
        // Outside the window its host opened, the status is not worn and
        // its script does not run. A swing's hook is its hit's
        // (`hookAt`), not the swing's start: Castigate's bolts land about
        // a second after it begins, and on the level-35 Priest's Yet'Ina pull
        // of 2026-12-19 Sunlight ran out between the two on two finishers,
        // which dealt none. (Where a replay's rows have it up or gone by
        // then, that is asked before the fight has come to them: `rowsHave`.)
        if (g.window && !(rowsHave(g, hookAt) ?? hookAt < g.openUntil)) continue;
        // ...and a rider gated on a status of the build's being ON THE
        // TARGET does not play while it is not.
        if (g.whileDot && !statusUp(g.whileDot, at)) continue;
        if (g.whileUp && !g.pressHeld) continue;
        // ...and one that rolls only while a stack of the owner's the fight
        // counts is at its cap plays on that share of its events: the count's
        // mass at the cap (deterministic), or the count itself (rolled). The
        // stack this very event lays is already in (applied above), as a
        // finisher's Status step reads before its later hits.
        let atCap = 1;
        if (g.capOf) {
          const ss = selfStacks.find((x) => x.sb.status === g.capOf);
          if (ss) atCap = stackFull(ss, at);
          if (!(atCap > 0)) continue;
        }
        if (g.gate > 0) {
          if (at < g.nextReady) continue;
          g.nextReady = at + g.gate;
          g.spentAt = at;
        }
        // ...and one that plays only for a skill other than the one that
        // played it last keeps that skill: the same row twice running plays
        // it once (`lastSkillProc = s.kind` is written where the step plays).
        // ...and one behind a mark on the foe plays where the mark stands in
        // another skill's name, and the landing lays it again in its own.
        // A link a weapon skill's hit lays: one stands at a time, and it deals,
        // and hands its finisher, as it breaks (`rule.link.after` later). Its
        // damage is booked at the hit that laid it.
        if (g.rule.link) {
          if (ev.statusHit != null || at < g.linkUntil - 1e-9) continue;
          g.linkUntil = at + g.rule.link.after;
          if (g.linkUntil > fight) continue;
          for (const x of swRepl) if (x.r.rider === g) x.due.push(g.linkUntil);
        }
        if (g.distinct && g.rule.mark) {
          // (...and for a hit of a status a weapon skill laid - `statusSkillHit` -
          // any mark standing is another's, and the one it lays its skill's.)
          const k = ev.statusHit ?? kindOf(skillId);
          const life = g.rule.mark.life;
          const other = g.markKind != null && (ev.statusHit != null || g.markKind !== k) && !(life > 0 && at - g.markAt > life);
          const stood = g.markKind != null && !(life > 0 && at - g.markAt > life);
          g.markKind = k; g.markAt = at;
          if (other || !stood) for (const x of swRepl) if (x.r.rider === g) swArm(x, at);
          if (!other) continue;
        } else if (g.distinct) {
          const k = kindOf(skillId);
          if (k === g.lastKind) continue;
          g.lastKind = k;
        }
        // A counted window spends one stack per swing, on the swing's first
        // hit - so the swing that spends the LAST one plays the step for that
        // hit alone: the status is gone before its second lands.
        let swingHits = hits;
        if (g.window?.charges) {
          if (!(g.left > 0)) continue;
          g.left -= 1;
          if (g.left === 0) { swingHits = 1; g.openUntil = at; }
        }
        // ...and so does a rider whose status ANOTHER rider's fire put up on
        // this very press: it was down for the hits before that, and plays
        // for the last one. MEASURED on the level-35 Priest's two Yet'Ina
        // pulls of 2026-12-19 (Castigate's four bolts, Sunlight on each):
        // Purging Strikes played on all four in the 4 presses it stood
        // before, on one in 15 of the 16 that Sunlight's own hit raised it
        // on. (The event capture of 2026-08 had the same two counts without
        // the reason: one row in 194 of 317 such presses, four in 90.)
        if (g.reappliedAt === at) swingHits = 1;
        // A hook raised per HIT counts the swing's hits, which are fewer
        // than its damage instances when one step carries two effects.
        if (g.perLanding && ev.landings != null) swingHits = Math.min(swingHits, Math.max(1, ev.landings));
        // A CHAIN A SWING'S HIT SETS OFF (`g.chain`) plays on a swing's hits
        // alone - the site hands their damage - while its state stands, at
        // the finisher's chance or the base attack's, for its share of each
        // hit: the hit as it landed, so everything it carried is in it.
        let chainEach = 0;
        if (g.chain) {
          if (!(ev.swingDamage > 0) || !(upUntil(g.chain.while) > at)) continue;
          chainEach = g.chain.share * ev.swingDamage / Math.max(1, ev.hits ?? 1);
        }
        const pFire = g.chain ? (combo ? g.chain.combo : g.chain.attack) : g.chance;
        const share = (rand ? (rand() < pFire ? 1 : 0) : pFire) * (g.perHit ? swingHits : 1) * thrownBy(g, at) * atCap;
        if (!share) continue;
        // A step the finisher's OWN script plays is a hit of that same cast,
        // so it copies what the gate wrote into the cast's context
        // (`ev.ctxAdd`, the `gateComboAdd` of the swing site): measured on
        // Brutal Frenzy's second strike, 188 under Worldsplitter's passive
        // against 145 without, the finisher's own x1.30.
        const ownStep = ev.ctxAdd > 0 && String(g.prof.id).startsWith(`${skillId}#`);
        // A weapon sub-skill fired off its parent is a USE of its own, and
        // the class passive runs before its hits (`subSkillSpend`).
        // A chain it spends writes into its own bracket (`castBracket`).
        const subArm = g.on === 'parent' && share >= 1 && isWeaponSkill(g.prof) ? subSkillSpend(g.prof, at) : null;
        const subBracket = subArm?.castBracket ?? null;
        // A WEAPON SUB-SKILL'S USE IS A USE, and it answers what waits for
        // one before its hits exist. READ: Skill.tryConsumeCharge@9631 raises
        // onPreSkillProc (ops 10-66) and onSkillProc (ops 67-121) on every
        // script of the owner and then the used skill's own onProc (op 124),
        // with no skill-type gate in front (ops 0-9: triggeredCD and the
        // cooldown style); op 124 is the only site in this client that raises
        // a script's onProc. MEASURED 2026-10-13: Expulse's recast removes
        // its own Recast_Proc in onProc, and that status went off with
        // reason=ForceEnd at the recast on the other players' rows; and on
        // player B's (Nibsham's Liberators and Clawdius) every one of the Void
        // Fangs shots raised Tide Rising by one in the same millisecond. So a
        // whole use spends an armed next-weapon-skill register (its
        // onSkillProc is `isWeaponSkill` -> write the context, stop) - the
        // cast is priced with it - and banks a Tide Rising stack, as a press
        // does. A register written on ONE HIT (level 'hit': onInflictDamageEval
        // and a stop()) is the use's first hit's - one orb of the `share` a
        // recast throws, so the play is worth (share + amount) orbs - and a
        // use that lands no hit leaves it waiting.
        const subUse = g.on === 'parent' && share >= 1 && g.prof.type === 'WeaponSubSkill';
        const wsSub = subUse ? wsRegs.filter((w) => w.armed && (!w.r.spentBy || w.r.spentBy.has(g.prof.id)) && (w.r.level === 'ctx' || (g.out?.damage ?? 0) > 0)) : [];
        for (const w of wsSub) { w.armed = false; w.fires++; }
        const subAdd = wsSub.reduce((sum, w) => sum + (w.r.level === 'ctx' ? w.r.amount : 0), 0);
        const subCrit = wsSub.some((w) => w.r.level === 'ctx' && w.r.forcedCrit === true);
        // (The finisher's own step is priced at `now`; any other hit at
        // `stateFor`, which holds an infusion's part at every counted stack's
        // cap. The chain's bracket and the register's context ride either.)
        const xr = { add: (ownStep ? ev.ctxAdd : 0) + subAdd + (g.ctxAdd ?? 0), ...(subBracket ? { bracket: subBracket } : {}), ...(subCrit ? { crit: true } : {}) };
        let out = ownStep ? hit(g.prof, now, xr)
          : subBracket || subAdd || subCrit || g.ctxAdd ? hit(g.prof, stateFor(g), xr) : hit(g.prof, stateFor(g));
        // The chain's own hit: per unit of the hit, at the fight's rest state
        // with what stands on the target (see `chain` above and skills.mjs
        // `swingChainOf` for the measurement), scaled to its share of the hit.
        if (g.chain) {
          const st = stateFor(g);
          const o = hit(g.prof, stateOf([], st.target, st.cc ?? null));
          const k = chainEach;
          out = {
            ...o,
            damage: (o.damage ?? 0) * k, singleTargetDamage: (o.singleTargetDamage ?? 0) * k,
            totalMagic: (o.totalMagic ?? 0) * k, totalPhysical: (o.totalPhysical ?? 0) * k,
            critMagic: (o.critMagic ?? 0) * k, critPhysical: (o.critPhysical ?? 0) * k,
            ...(o.critRoll ? { critRoll: { ...o.critRoll, fixed: (o.critRoll.fixed ?? 0) * k, base: (o.critRoll.base ?? 0) * k } } : {}),
          };
        }
        for (const w of wsSub) if (w.r.level !== 'ctx') out = { ...out, damage: out.damage * (1 + w.r.amount / share) };
        if (subUse && stackMult && g.prof.id !== stackMult.skill) {
          stackMult.value = bankAt(at) + 1;
          stackMult.last = at;
        }
        // (...and spends a stack of a status caught off a throw, `cvState`.)
        if (subUse && cvState.length) cvUse(at);
        g.fires += share;
        noteCrits(at, out.magicCrits ?? 0, out.magicCritHits ?? 0, share);
        // (Its rows are damage instances of the owner's, like the press's.)
        if (out.damage > 0) landed((out.hits ?? 1) * share);
        mcFeed(out, share, at, g.prof.id);
        critEarn(out, share);
        g.damage += out.damage * share;
        for (const s of burnSt) if (s.b.on === String(g.prof.id).split('#')[0]) burnLit(s, out, share, hookAt);
        // A weapon sub-skill's damage marks the target for the golem as a
        // press's does (Magic Burn Mark's `dmg.isWeaponSkill`: type 7 or 8,
        // BaseSkill.isWeaponSkill@12085 ops 0-14):
        // a whole play only - a mark is up or it is not.
        if (golemBurnDot && share >= 1 && weaponSkillIds.has(g.prof.id) && out.damage > 0) {
          const hitAt = (g.prof.hitTimes ?? []).length ? g.prof.hitTimes.map((h) => h.at) : [g.prof.execOffset ?? 0];
          for (const x of hitAt) if (at + x <= fight) golemOwnerEvent({ t: at + x, kind: 'mark' });
        }
        // (One first hit for each play of `share`: each orb a recast throws
        // is a context of its own - measured, see THE GAUGE.)
        if (surge && g.on === 'parent' && isWeaponSkill(g.prof) && (out.hits ?? 0) > 0) surgeGain(at, share);
        splitAdd(g, out, share);
        g.heal += out.heal * share;
        g.shield += out.shield * share;
        if (out.shield > 0) shieldSet(at, share);
        // WHAT A TALENT DOES ON THIS LINE'S HITS (skills.mjs, "WHAT A HELD
        // TALENT DOES ON A TRIGGERED LINE'S HITS"): a status laid on the enemy
        // the hit lands on, at its roll, once for each hit this fire is - and
        // at the fire's own share where that is less than one - and time off
        // every weapon skill still on cooldown each time the line deals damage.
        if (g.rule.lays?.length && out.damage > 0) {
          for (const d of g.rule.lays) {
            if (foeRefuses?.has(d.status)) continue;
            const p = (d.trigger?.chance ?? 1) * Math.min(1, share);
            if (p >= 1) { upFoe.set(d, at + (d.duration > 0 ? d.duration : fight)); stateDirty = true; }
            else foeRoll(d, at, p, Math.max(1, Math.round(share)));
            foeApplied(d.status, 1, at);
          }
        }
        if (g.rule.weaponCooldown > 0 && out.damage > 0) {
          for (let i = 0; i < actives.length; i++) {
            if (!weaponSkillIds.has(actives[i].prof.id) || state[i].charges >= actives[i].maxCharges) continue;
            state[i].nextCharge -= g.rule.weaponCooldown * share;
          }
        }
        // The same play REFRESHES that status (`status.refresh(null)`): its
        // timer goes back to its full authored life, never shorter than
        // what was left. One refresh per expected play, thinned like any
        // other application.
        if (g.refreshes) {
          g.refreshCredit += share;
          if (g.refreshCredit >= 1 - 1e-9) {
            g.refreshCredit = Math.max(0, g.refreshCredit - Math.floor(g.refreshCredit + 1e-9));
            const rd = dotByStatus.get(g.refreshes);
            const rs = rd ? live.get(rd) : null;
            if (rs && rs.expires > at && Number.isFinite(rd.duration)) {
              rs.expires = Math.max(rs.expires, at + rd.duration);
            }
          }
        }
        // What this fire opens for another rider: a status put up when THIS
        // one deals damage (`firesOf`, by the status that hosts it), or one
        // put on an ally a skill's hit lands on - a released prayer whose
        // area admits its caster, whether or not it heals. Only a WHOLE fire
        // opens that one: a hit either landed or it did not, and a rolled
        // rider's expected share is not an application.
        openedBy(g, out, share, at, hookAt);
        // ...and what this fire lands on the foe beyond its damage: the
        // controls and knocks of the step it played (see `foeEvent`).
        raiseCastEvents(g.prof.id, at, share);
        // ...and as state of the foe, at the chance the fire happened, where
        // its own step plays from the fire: a script-played step lands what
        // rides it its own delay after the playStep (engine.mjs `ccAll`,
        // skills.mjs `ccStepOf`), a whole row fired as a rider at its row's
        // step times from the fire.
        ccLand(g.prof.id, at, share, at);
        // A WEAPON SUB-SKILL'S USE IS A WEAPON-SKILL EVENT since build
        // 25782799 (BaseSkill.isWeaponSkill@6161 admits type 8), and the fight raised
        // none for it: the only `weaponSkill` event was the ACTIVE cast site,
        // and no sub-skill is ever an active. A recast that rides its parent
        // is one whole use per fire, so it is raised here - after this pass,
        // not inside it - for what rides the event: the income, the
        // per-weapon-skill procs, the cooldown riders.
        if (g.on === 'parent' && share >= 1 && isWeaponSkill(g.prof)) {
          subUses.push({ id: g.prof.id, type: g.prof.type, hits: (out.hits ?? 1) * share, crits: (out.crits ?? 0) * share, magic: (out.totalMagic ?? 0) > 0 });
        }
        // NOTE deliberately absent: a status a TRIGGER applies. No triggered
        // entry ships an `applies` today, and wiring one through casually
        // would hand a 10%-per-hit proc buff ~100% uptime in deterministic
        // mode (the damage is chance-scaled; an application is not). When the
        // data grows one, thin the applications like `put` does - never put
        // the buff up on every eligible event.
      }
      // The sub-skill uses this pass fired, each as its own weapon-skill
      // event. `subUse` keeps it to the event: no cast-attached status of the
      // row itself (nothing applied one before, and this is not where that
      // changes), and no second look for a follow-up of a follow-up.
      for (const u of subUses.splice(0)) {
        subSkillUses++;
        // (A use for the window, and a weapon skill's first hit while it
        // stands, as a press is - `swSpec` - and its hits for the proc.)
        if (sw) {
          swUse({ id: u.id, type: u.type }, at);
          if (u.hits > 0) { swFirstHit(at); swSkillHits(at, u.hits); }
        }
        applyDots(u.id, at, { weaponSkill: true, hits: u.hits, crits: u.crits ?? 0, subUse: true, landed: u.hits > 0, magic: u.magic === true });
      }
      // Everything this event landed is in: roll what rides the count.
      if (!ev.subUse) settleInstances(at);
    };

    // --- SPARK SURGE, when the fight is told to play it (`sparkSurge`) -------
    // Its status banks `share` of every damage instance of yours and your
    // summons' (onInflictDamage and onProxyDamage, the mark's own excepted) as
    // stacks of a mark on the target, and its onStop consumes them: the mark's
    // Consume step deals one Raw, unmodifiable point a stack. So a window is
    // worth `share` x what the fight dealt inside it, paid when it ends - and
    // nothing for a window the bell cuts (the target outlived nothing).
    // MEASURED on other players' rows of 2026-10-13: the stacks came to 0.966,
    // 0.973 and 1.02 of 0.2 x the logged damage of three windows (15, 77 and 6
    // hits), a stack per instance rounded (a fourth gives no ratio: its mark
    // came into the log whole, 2,526 stacks, in the window's last millisecond,
    // with six other statuses on that target - INFERRED, the log saw the target
    // only then; it holds 2 of the hits that fed it); both
    // payouts that came were the stack count exactly (2,540 there, and 37),
    // Raw and never critical; two targets that died with stacks on them paid
    // nothing.
    // THE GAUGE (`viaGauge`): `per` particles on the first hit of each context
    // (a press, a swing, each conduit, a sub-skill's use, a recast's throw -
    // a press whose hits are all its throws' lands none of its own - and each
    // ORB of Expulse's recast: the step every orb plays goes through
    // BaseSkill.playStep@6214, a server-only stub, so whether it opens a
    // context is not read here; MEASURED 2026-10-13, 180 of the 186 orb rows
    // of four players carry the context's hit count 1 - the probe's `hits=` is
    // DamageResult._hitCount, $DamageResult.__constructor__@15281 ops 42-45
    // copying ctx.hitCount, which BaseSkill.onHit@6233 ops 1-5 count up - and
    // the other six continue a count an orb began 0.06-0.2 s before them),
    // none while the status stands, the press made the moment it is full - it
    // is instant and ignores the global cooldown (the row's flags). A status's
    // first tick is a context too and is not counted: the fill is a ceiling
    // on its time. THE CUBE (`viaCube`): one use at the pull.
    const surge = sparkSurge && (sparkSurge.viaGauge || sparkSurge.viaCube) ? sparkSurge : null;
    let surgeGauge = 0, surgeUntil = -Infinity, surgeFrom = 0, surgeBank0 = 0;
    const surgeOut = { windows: 0, paid: 0, damage: 0, dropped: 0, upSeconds: 0, gaugePresses: 0, cubes: 0 };
    // What the fight has dealt so far, every line it books as it goes: the
    // sources the run's own total adds up below (`totals`) but the mark's -
    // presses, swings, ticks, pool ticks, triggers, summons, detonations,
    // marks their own applications set off (Luon's), magic-counter pops
    // (Flame Bomb) and a register's volleys (Bladeleaf). The game banks every
    // damage instance of yours but Spark Surge's own mark's; the
    // closed-form lines priced after the bell are not in it (a floor).
    const dealtNow = () => {
      let d = 0;
      for (const a of actives) d += a.damage;
      for (const link of chain) d += link.damage ?? 0;
      for (const x of dots) d += x.damage;
      for (const p of poolDots) {
        const sc = poolScale?.get(p.status) ?? { mult: poolMultiplier };
        d += (p.tick > 0 ? p.paid : p.fed) * p.pool.fraction * sc.mult;
      }
      for (const g of triggers) d += g.damage;
      for (const s2 of summonState) d += s2.damage;
      for (const s of detoState) d += s.damage;
      for (const s of mkSt) d += s.damage;
      for (const s of burnSt) d += s.damage;
      for (const s of blkSt) d += s.damage;
      for (const s of shardSt) d += s.damage + s.pillarDamage;
      for (const s of acSt) d += s.damage;
      for (const s of mcState) d += s.damage;
      for (const w of wsRegs) d += w.damage ?? 0;
      return d;
    };
    const surgeOpen = (at) => {
      surgeUntil = at + surge.duration; surgeFrom = at; surgeBank0 = dealtNow(); surgeOut.windows++;
    };
    const surgeSettle = (at, bell = false) => {
      if (!(surgeUntil > -Infinity) || (!bell && at < surgeUntil)) return;
      const owed = surge.share * surge.perStack * Math.max(0, dealtNow() - surgeBank0);
      if (surgeUntil <= fight + 1e-9) { surgeOut.damage += owed; surgeOut.paid++; } else surgeOut.dropped += owed;
      surgeOut.upSeconds += Math.min(surgeUntil, fight) - surgeFrom;
      surgeUntil = -Infinity;
    };
    const surgeGain = (at, n = 1) => {
      if (!surge?.viaGauge || surgeUntil > at) return;
      surgeGauge = Math.min(surge.gauge.max, surgeGauge + surge.gauge.per * n);
      if (surgeGauge >= surge.gauge.max - 1e-9) { surgeGauge = 0; surgeOut.gaugePresses++; surgeOpen(at); }
    };
    if (surge?.viaCube) { surgeOut.cubes++; surgeOpen(0); }

    // --- A THROW THAT BOUNCES IN A GROUND (skills.mjs `groundBounceOf`) -----
    // Steel Storm at rank 3 on Electrified Ground: the tornado holds a ground
    // of the hero's - one standing when it spawns, or one put down while it
    // lives - and bounces in it until the ground ends; each pass over the
    // target after a bounce is a hit of the cast's own, its context riding
    // every one (what the press spent: Havoc Reaper's +0.20 is on all of a
    // Storm's hits in the 2026-11-28 rows, 443 against the Electrified Ground
    // 369 beside it). The passes are the reader's rate - `rate` a second from
    // the hit or the hold, and `tail` after the ground ends - priced with the
    // press's own output (a cast's hits are priced at its press here, as every
    // long area is) and booked on the press's line, as the game logs them.
    const groundHosts = new Map();   // the ground's skill -> the throws that bounce in it
    for (const a of actives) {
      if (!a.groundBounce) continue;
      const g = a.groundBounce.ground;
      if (!groundHosts.has(g)) groundHosts.set(g, []);
      groundHosts.get(g).push(a);
    }
    const groundsUp = [];            // { host, from, until }
    let throwsOut = [];              // a throw no ground holds yet: { a, out, dies }
    const strikesAgain = (a, from, until) => {
      const gb = a.groundBounce;
      return Math.max(0, Math.min(until, fight) - from) * gb.rate + (until < fight ? gb.tail : 0);
    };
    const bookStruck = (a, out, n, at) => {
      if (!(n > 0) || !out) return;
      a.hits = (a.hits ?? 0) + (out.hits ?? 0) * n;
      a.damage += out.damage * n;
      a.heal += (out.heal ?? 0) * n;
      splitAdd(a, out, n);
      damageEvents += (out.hits ?? 0) * n;
      physicalHits += (out.hitsPhysical ?? 0) * n;
      if (ults.length) ultFeed((out.hitsPhysical ?? 0) * n, at);
      if (out.damage > 0) landed((out.hits ?? 0) * n);
      mcFeed(out, n, at, a.prof.id);
      feedPools(out, at, a.prof.id, n);
      critEarn(out, n);
      boltKnock(a.prof, at, n);
      a.reHits += n;
      a.latched++;
    };
    const groundPressed = (host, at) => {
      for (const a of groundHosts.get(host) ?? []) {
        const gb = a.groundBounce;
        const from = at + gb.delay, until = from + gb.life;
        groundsUp.push({ host, from, until });
        throwsOut = throwsOut.filter((w) => {
          if (w.a !== a) return true;
          if (w.dies >= from) bookStruck(a, w.out, strikesAgain(a, from, until), from);
          return false;
        });
      }
    };
    const throwOut = (a, out, at) => {
      const gb = a.groundBounce;
      const dies = at + gb.throwLife;
      throwsOut = throwsOut.filter((w) => w.dies >= at);
      let held = null;
      for (const g of groundsUp) if (g.host === gb.ground && g.from <= dies && g.until >= at) held = g;
      if (held) bookStruck(a, out, strikesAgain(a, Math.max(at, held.from), held.until), Math.max(at, held.from));
      else throwsOut.push({ a, out, dies });
    };

    // --- A STATUS THAT STRIKES PER STACK ON ITS OWN LOOP (skills.mjs
    // `stackBoltsOf`) --------------------------------------------------------
    // Energy Accumulation: a stack laid on a status that is down puts it up
    // and strikes at once, the next strike 1.05 x tick later
    // (SkillStep.start@48481 ops 158-174), then every tick while it stands;
    // a stack laid on a standing one refreshes its life to the row's own and
    // leaves the clock,
    // and at the cap strikes at once (onStatusRefresh, from its rank); a use
    // of a movement skill starts the loop over, a strike now (onUseSkill,
    // from its rank). A strike is the bolt priced at the hero's state as it
    // lands, times the stacks standing, a hit of the hero's own: it feeds
    // what a hit feeds. What lays a stack is queued at its own time and
    // played in order with the strikes, a stack before a strike at one
    // instant (on Emsai's 2026-11-28 rows the second stack's strike read two
    // stacks). A strike due as the status runs out still lands.
    const FIRST_TICK = 1.05;
    const boltSt = boltLines.map((L) => ({ L, b: L.b, stacks: 0, expires: -Infinity, next: Infinity, queue: [], sorted: true, credit: 0, grounds: [] }));
    const boltQueue = (bs, e) => { bs.queue.push(e); bs.sorted = false; };
    const boltStrike = (bs, at) => {
      const st = stateDirty ? stateOfUp(upSelf, upFoe, now.cc ?? null) : now;
      const o = hit(bs.b.prof, st);
      const k = Math.max(1, bs.stacks);
      const L = bs.L;
      L.fires++;
      L.hits += o.hits ?? 1;
      L.damage += o.damage * k;
      L.stats.stackSum += k;
      damageEvents += o.hits ?? 1;
      physicalHits += o.hitsPhysical ?? 0;
      if (ults.length) ultFeed(o.hitsPhysical ?? 0, at);
      if (o.damage > 0) landed(o.hits ?? 1);
      splitAdd(L, o, 1, k);
      feedPools(o, at, bs.b.status, k);
      critEarn(o);
    };
    const boltAdd = (bs, at, by) => {
      const { b, L } = bs;
      L.stats.by[by] = (L.stats.by[by] ?? 0) + 1;
      if (bs.stacks > 0 && bs.expires >= at) {
        bs.stacks = Math.min(b.cap, bs.stacks + 1);
        bs.expires = at + b.life;
        L.stats.refreshed++;
        if (b.atCap != null && bs.stacks >= b.cap) { boltStrike(bs, at); L.stats.capProcs++; }
        return;
      }
      bs.stacks = 1;
      bs.expires = at + b.life;
      L.stats.applied++;
      boltStrike(bs, at);
      bs.next = at + b.tick * FIRST_TICK;
    };
    const boltEvent = (bs, e) => {
      if (e.kind === 'restart') {
        if (!(bs.stacks > 0)) return;
        boltStrike(bs, e.t);
        bs.next = e.t + bs.b.tick * FIRST_TICK;
        bs.L.stats.restarts++;
        return;
      }
      bs.credit += e.n;
      while (bs.credit >= 1 - 1e-9) { bs.credit -= 1; boltAdd(bs, e.t, e.by); }
    };
    advanceBolts = (until) => {
      const end = Math.min(until, fight);
      for (const bs of boltSt) {
        if (!bs.sorted) { bs.queue.sort((x, y) => x.t - y.t); bs.sorted = true; }
        for (let guard = 0; guard < 1e6; guard++) {
          const tq = bs.queue.length ? bs.queue[0].t : Infinity;
          const up = bs.stacks > 0;
          const tn = up ? bs.next : Infinity;
          const te = up ? bs.expires + 1e-9 : Infinity;
          const tm = Math.min(tq, tn, te);
          if (!(tm <= end)) break;
          // (A stack laid at a strike's instant comes first: the two clocks
          // are sums of their own steps and can sit an ulp apart.)
          if (tq <= tm + 1e-9) { boltEvent(bs, bs.queue.shift()); continue; }
          if (tn <= te) { boltStrike(bs, tn); bs.next = tn + bs.b.tick; continue; }
          bs.stacks = 0; bs.next = Infinity; bs.expires = -Infinity;
        }
      }
    };
    // What a press of the hero's lays (the ground's status and its loop, a
    // movement skill's use), and what a hit that lifts lays.
    const boltPressed = (id, at) => {
      for (const bs of boltSt) {
        for (const f of bs.b.feeds) {
          if (f.kind !== 'ground' || f.host !== id) continue;
          const s0 = at + f.delay, s1 = s0 + f.life;
          bs.grounds.push({ from: s0, until: s1 });
          for (let k = 0; k < 1000; k++) {
            const when = k === 0 ? s0 : s0 + f.tick * (FIRST_TICK + k - 1);
            if (!(when < s1 - 1e-9) || when > fight) break;
            boltQueue(bs, { t: when, kind: 'add', n: 1, by: 'ground' });
          }
        }
        if (bs.b.movers.includes(id)) boltQueue(bs, { t: at, kind: 'restart' });
      }
    };
    function boltKnock(prof, at, scale = 1) {
      if (!boltSt.length || !prof) return;
      let n = 0;
      for (const e of prof.effects ?? []) if (e.kind === 'Damage' && e.knockUp) n += e.hits ?? 1;
      if (!(n > 0)) return;
      for (const bs of boltSt) {
        if (bs.b.feeds.some((f) => f.kind === 'knock')) boltQueue(bs, { t: at, kind: 'add', n: n * scale, by: 'knock' });
      }
    }
    const boltCombo = (id, at) => {
      for (const bs of boltSt) {
        for (const f of bs.b.feeds) {
          if (f.kind !== 'combo' || f.from !== id) continue;
          if (bs.grounds.some((g) => g.from <= at && at < g.until)) boltQueue(bs, { t: at, kind: 'add', n: 1, by: 'combo' });
        }
      }
    };

    // THE FOE'S SIDE OF THE FIGHT AS ONE BAG (FIGHT_STORES): taken when the
    // fight leaves a foe and handed back when it returns to it (`foeTurn`),
    // none for a foe it has not fought.
    function foeBag() {
      return {
        live: [...live].filter(([d]) => wornByFoe(d)).map(([d, x]) => [d, { ...x }]),
        upFoe: [...upFoe],
        ccWins: ccWins.slice(),
        gates: gates.map((g) => [...g.held]),
        stackOn: [...stackOn].map(([d, x]) => [d, { ...x }]),
        tBank: tBank ? { value: tBank.value, pending: tBank.pending.map((x) => ({ ...x })) } : null,
        comboMark: comboMark ? comboMark.until : null,
        detoState: detoState.map((x) => ({ value: x.value, stacks: x.stacks, last: x.last })),
        mkSt: mkSt.map((x) => x.until),
        burnSt: burnSt.map((x) => x.lives),
        mcState: mcState.map((x) => x.count),
        golSt: golSt ? golSt.markUntil : null,
        foeRolls: [...foeRolls].map(([d, fr]) => [d, { ...fr, runs: fr.runs.map((x) => (x && typeof x === 'object' ? { ...x } : x)) }]),
        foeStacks: foeStacks.map((x) => ({ stacks: x.stacks, obj: x.obj, expires: x.expires })),
        groundsUp: groundsUp.map((x) => ({ ...x })),
        throwsOut: throwsOut.slice(),
        cdMutations: cdMutations.map((mu) => (mu.mark ? foeFields('cdMutations').map((f) => mu[f]) : null)),
        triggers: triggers.map((g) => (g.rule.mark || g.rule.link ? foeFields('triggers').map((f) => g[f]) : null)),
        poolDots: poolDots.map((x) => (wornByFoe(x) ? foeFields('poolDots').map((f) => x[f]) : null)),
      };
    }
    // (A foe the fight has not fought: every one of these as the fight starts.)
    const FRESH_MARK = { bank: 0, markUntil: -Infinity };
    const FRESH_RIDER_MARK = { markKind: null, markAt: -Infinity, linkUntil: -Infinity };
    const FRESH_POOL = { expires: -1, nextTick: 0, owed: 0, perTick: 0, ctx: 1, ctxB: 1 };
    function foeLoad(b, at) {
      for (const d of [...live.keys()]) if (wornByFoe(d)) live.delete(d);
      for (const [d, x] of b?.live ?? []) live.set(d, x);
      upFoe.clear();
      for (const [d, e] of b?.upFoe ?? []) upFoe.set(d, e);
      ccWins = b ? b.ccWins.slice() : [];
      ccEdge = Infinity; ccStale = true;
      gates.forEach((g, i) => { g.held.clear(); for (const x of b?.gates[i] ?? []) g.held.add(x); });
      stackOn.clear();
      for (const [d, x] of b?.stackOn ?? []) stackOn.set(d, x);
      if (tBank) { tBank.value = b?.tBank?.value ?? 0; tBank.pending = b?.tBank?.pending ?? []; }
      if (comboMark) comboMark.until = b ? b.comboMark : -Infinity;
      detoState.forEach((x, i) => Object.assign(x, b?.detoState[i] ?? { value: 0, stacks: 0, last: -Infinity }));
      mkSt.forEach((x, i) => { x.until = b?.mkSt[i] ?? -Infinity; });
      burnSt.forEach((x, i) => { x.lives = b?.burnSt[i] ?? []; });
      mcState.forEach((x, i) => { x.count = b?.mcState[i] ?? 0; });
      if (golSt) golSt.markUntil = b ? b.golSt : -Infinity;
      foeRolls.clear();
      for (const [d, fr] of b?.foeRolls ?? []) foeRolls.set(d, fr);
      foeStacks.forEach((x, i) => Object.assign(x, b?.foeStacks[i] ?? { stacks: 0, obj: null, expires: -Infinity }));
      groundsUp.length = 0;
      groundsUp.push(...(b?.groundsUp ?? []));
      throwsOut = b ? b.throwsOut.slice() : [];
      cdMutations.forEach((mu, i) => { if (mu.mark) foeFields('cdMutations').forEach((f, k) => { mu[f] = b ? b.cdMutations[i][k] : FRESH_MARK[f]; }); });
      triggers.forEach((g, i) => { if (g.rule.mark || g.rule.link) foeFields('triggers').forEach((f, k) => { g[f] = b ? b.triggers[i][k] : FRESH_RIDER_MARK[f]; }); });
      poolDots.forEach((x, i) => { if (wornByFoe(x)) foeFields('poolDots').forEach((f, k) => { x[f] = b ? b.poolDots[i][k] : FRESH_POOL[f]; }); });
      stateDirty = true;
      refresh(at);
    }
    // A PRESS OR A SWING MADE AT ANOTHER UNIT (`policy.lastAway`,
    // `policy.swingAway`: verify.mjs windowFight's `away`) is the hero's all
    // the same - her cooldown, her resources, her prayers, her Combo Points
    // and her own statuses - and none of the foe's: what it dealt and laid
    // there landed on another unit. So the fight takes the foe's side and
    // every line's tallies before it and hands them back after it (`awayBag`,
    // `awayLoad`), and keeps the rest. Nothing moves the clock in between.
    // (Every store that keeps a line's tallies, by its FIGHT_STORES name.)
    const lineStores = () => ({ actives, chain, boltLines, dots, poolDots, triggers, swLines, wsRegs, summonState, cvState, detoState, mkSt, burnSt, blkSt, mcState, shardSt, acSt, golSt });
    // ...and WHAT IT FOUND THERE is that unit's own side, where the recording
    // names the unit (`unit`): what the hero's last press or swing at it left
    // there (`awayBags`, by unit; a fresh one where she made none), less what
    // has run out since. A mark a throw laid on an add is the one her next
    // press at that add consumes, and the fought foe's is not. MEASURED on
    // Emsey's public Crabgantua window of 2026-11-29 (v16 boot 1): a Void
    // Fangs throw at an add laid the Chaos Mark there and the Infernal
    // Plunge she pressed at it 0.6 s later consumed it and was handed its
    // cooldown back; played on the fought foe's side, the Plunge found the
    // mark a Plunge had spent there and was not, and the next Plunge was
    // refused.
    const awayBags = new Map();
    function awayBag(unit = null, at = 0) {
      const lines = Object.entries(lineStores()).map(([name, v]) => (Array.isArray(v) ? v : v ? [v] : []).map((o) => lineKept(name).map((f) => tallyCopy(o[f]))));
      const b = { foe: foeBag(), lines, unit };
      if (unit != null) {
        foeLoad(awayBags.get(unit) ?? null, at);
        for (const [d, x] of [...live]) if (wornByFoe(d) && !(x.expires > at)) live.delete(d);
      }
      return b;
    }
    function awayLoad(b, at) {
      if (b.unit != null) awayBags.set(b.unit, foeBag());
      Object.entries(lineStores()).forEach(([name, v], i) => (Array.isArray(v) ? v : v ? [v] : []).forEach((o, j) => lineKept(name).forEach((f, k) => {
        const x = b.lines[i][j][k];
        if (o[f] instanceof Map) for (const [key, y] of x) Object.assign(o[f].get(key), y);
        else o[f] = x;
      })));
      foeLoad(b.foe, at);
    }
    function foeTurn(key, at, ready = false) {
      if (key !== foeNow) {
        foeBags.set(foeNow, foeBag());
        const b = foeBags.get(key) ?? null;
        foeBags.delete(key);
        foeLoad(b, at);
        foeNow = key;
      }
      // (`ready`: every skill's charges handed back - not a recast's
      // window or an ultimate's counter, which have their own clocks. A
      // swap that stays on its foe hands them back all the same: the hero's
      // death, read off her own status rows where bench verify builds the
      // window's fight: "A DEATH OF THE HERO'S".)
      if (ready) { actives.forEach((x, i) => { if (!x.recast && !x.ult) { state[i].charges = x.maxCharges; state[i].slack = 0; } }); lastReadyAt = at; }
    }
    // THE HERO'S OWN STATUS ROWS (spec `statusFeeds`, a replay's: { t,
    // status, ev }). Where the log says a status of the hero's went up or
    // came off, the fight does what that status's data says, at that
    // instant, and does not roll it itself:
    //   * the status a cooldown roll lays with its reset (`mu.arms`: Hand of
    //     Frost, laid by the Freezing Cold roll that hands Ice Lance back; or
    //     the instant cast's status a reset comes with, `mu.instant.status`:
    //     Pyroclasm's Proc - `fedStatusOf`) going up, or up again, is that
    //     roll come up: the cooldown is handed back, and the status's
    //     register opens. A roll whose status the window has rows of is never
    //     rolled by the fight: no row, no reset;
    //   * a recast's status (`recast.status`: Snow Dance 2's and 3's) going up
    //     opens that recast, as its parent's press would;
    //   * the chain's arm (`chainSpend.status`: Chaincast's) going up arms it,
    //     and coming off ends it - spent or run out; the counter does not arm
    //     it on its own;
    //   * any status of the hero's coming off early - before its own life
    //     from where the rows last put it up: a shield the hits broke, a buff
    //     a press spent - ends the fight's own copy there, where that copy
    //     would stand longer. One that ran its life out ends nothing (the
    //     fight's copy has its own clock), and neither does one the rows put
    //     straight back up (a refresh written as two rows).
    // A status coming off is read a tenth of a second late: the press that
    // spends it is logged at the same instant, and is played first.
    // MEASURED on Emsay's 2026-11-28 window: Ice Lance was refused 22 times
    // where Hand of Frost stood in the rows at 45 of the 58 refusals its
    // timelines made; Snow Dance 2 and 3 at all of theirs with their own
    // recast status up. The refusals went from 48 to 27. An end read at
    // every off, not only the early ones, cut Ascendancy, Blessing of Fervor
    // and the Swarm on Emsei's windows where the rows had them run out, and
    // took her per-hit error from 6.33% to 7.08%.
    let statusFeedAt = 0;
    const feedOffs = [];
    // (A finisher's bank of projectiles the rows count, stack by stack - Blizzard's
    // Ice Stakes, one a critical weapon-skill hit: the rows' crits, not the
    // fight's expected ones. MEASURED on Emsay's 2026-11-28 window: her 15
    // finishers fired 4 to 15 stakes; Blizzard's line read 165 hits against
    // 147 and 159 once the rows count them.)
    const fedShards = new Set(shardSt.filter((s) => s.b.bank && fedStatuses.has(s.b.bank)));
    // (When each status of the hero's last went up in the rows, to tell an early end from a run-out one.)
    const feedLastUp = new Map();
    // (...and each status's spans in the rows, up to down, for one the rows held longer than the fight's copy.)
    const rowSpans = new Map();
    {
      const open = new Map();
      for (const f of statusFeeds) {
        if (f.ev === 'off') { if (open.has(f.status)) { (rowSpans.get(f.status) ?? rowSpans.set(f.status, []).get(f.status)).push([open.get(f.status), f.t]); open.delete(f.status); } }
        else if (!open.has(f.status)) open.set(f.status, f.t);
      }
      for (const [st, from] of open) (rowSpans.get(st) ?? rowSpans.set(st, []).get(st)).push([from, Infinity]);
    }
    // (An ultimate whose status's first row is not its going up stood armed
    // when the window opened.)
    for (const k of fedUlts) {
      const first = statusFeeds.find((f) => f.status === ults[k].ult.proc);
      if (first && first.ev !== 'on') ultArm(k, 0);
    }
    const spanAt = new Map();
    // (A row is read as far ahead as a recorded press is played early -
    // replaySchedule takes one 50 ms before its row - and what it does is
    // done by the instant it is read: the arm Chaincast puts up as Ice
    // Lance is pressed is the one that press spends.)
    const FEED_LEAD = 0.05;
    // Whether the rows have a window a landing on the hero opens up (true) or
    // gone (false) at `hitAt`, by a row the fight has not acted on yet: null
    // where there is none, and the window as it stands says.
    const rowsHave = (g, hitAt) => {
      if (!statusFeeds.length || g.window.charges || !g.window.opensOn?.allyHit) return null;
      const id = g.window.from;
      let up = null;
      for (const o of feedOffs) if (o.status === id && !((feedLastUp.get(id) ?? -Infinity) > o.t - 0.1 + 1e-9)) up = false;
      for (let j = statusFeedAt; j < statusFeeds.length && statusFeeds[j].t <= hitAt; j++) {
        if (statusFeeds[j].status === id) up = statusFeeds[j].ev !== 'off';
      }
      return up;
    };
    function feedStatusesTo(now) {
      for (const list of fedEntries.values()) {
        for (const e of list) {
          if (e.used || now <= e.t + ENTRY_SLACK) continue;
          e.used = true;
          upSelf.set(e.buff, Math.max(now, e.t + lifeOf(e.buff))); stateDirty = true;
          selfSpan(e.buff, now);
          stEntered(e.buff.status, now);
        }
      }
      while (statusFeedAt < statusFeeds.length && statusFeeds[statusFeedAt].t <= now + FEED_LEAD) {
        const f0 = statusFeeds[statusFeedAt++];
        const f = f0.ev === 'off' ? f0 : { ...f0, t: Math.min(f0.t, now) };
        if (f.ev === 'off') {
          // (An off the same status's going up again follows at once is a
          // refresh the log writes as two rows, and ends nothing.)
          let again = false;
          for (let j = statusFeedAt; j < statusFeeds.length && statusFeeds[j].t <= f.t + 0.2; j++) {
            if (statusFeeds[j].status === f.status && statusFeeds[j].ev !== 'off') { again = true; break; }
          }
          if (!again) feedOffs.push({ t: f.t + 0.1, status: f.status, up: feedLastUp.get(f.status) ?? -Infinity });
          // (A spend bank's counter going off is its hand-back: `sbState`.)
          if (!again) for (const sb of sbState) if (sb.fed && sb.b.status === f.status) sbGive(sb);
          continue;
        }
        feedLastUp.set(f.status, f.t);
        for (const mu of fedMu) {
          if (fedStatusOf(mu) !== f.status) continue;
          if (mu.supply) {
            if (mu.mark && !(mu.markUntil > f.t)) mu.bank = 0;
            if (mu.bank <= 0) continue;
            mu.bank--;
          }
          if (mu.instant) mu.instantUntil = f.t + mu.instant.window;
          if (tBank?.register && mu.arms === tBank.register.status) { tBank.procUntil = f.t + tBank.register.life; tBank.armed++; }
          const stT = state[mu.targetIdx];
          if (stT.charges >= actives[mu.targetIdx].maxCharges) continue;
          if (mu.atPress) noteGiven(mu);
          if (mu.kind === 'reset') resetClock(stT, actives[mu.targetIdx].maxCharges, f.t); else stT.nextCharge -= mu.seconds;
        }
        for (const r of fedRegs) if (r.chainSpend.status === f.status) { r.armed = true; r.armedAt = f.t; }
        // (...and the ultimate its full counter hands over: `fedUlts`. Up
        // again while it stands, it stands its window from here.)
        for (const k of fedUlts) {
          if (ults[k].ult.proc !== f.status) continue;
          if (ultArmed(k, f.t)) state[ultIdx[k]].openUntil = f.t + ults[k].ult.window;
          else if (f.ev === 'on') ultArm(k, f.t);
        }
        // (...and a finisher's bank of projectiles, Blizzard's Ice Stakes, holds
        // what the rows count: the crits that laid them are the game's.)
        if (f.stacks > 0) for (const s of fedShards) if (s.b.bank === f.status) s.value = Math.min(s.b.cap, f.stacks);
        // (...and the stacks a release of prayers laid: `pbState`.)
        for (const p of pbState) {
          if (!p.fed || p.b.status !== f.status) continue;
          const n = Math.min(p.b.cap, f.stacks > 0 ? f.stacks : Math.max(1, p.stacks));
          p.arms += Math.max(0, n - p.stacks);
          p.stacks = n;
          p.until = p.b.life > 0 ? f.t + p.b.life : Infinity;
        }
        // (...and a window a landing on the hero opens - Sunlight's - by a
        // landing the fight's own presses did not make: `windowOpeners`.)
        for (const g of windowOpeners) {
          if (!g.window.opensOn.allyHit || g.window.charges || g.window.from !== f.status) continue;
          const was = openNow(g, f.t), until = f.t + g.window.duration;
          g.openSeconds += Math.max(0, Math.min(until, fight) - Math.max(f.t, g.openUntil));
          g.openUntil = Math.max(g.openUntil, until);
          prayerReadied(g, f.t, was);
        }
        // (...and a register laid on a roll, its life from the row.)
        for (const w of wsRegs) {
          if (!wsFed(w) || w.r.status !== f.status) continue;
          w.armed = true;
          if (w.until !== undefined) w.until = f.t + (w.r.life ?? Infinity);
        }
        if (f.ev === 'on') {
          for (const ci of fedRecasts.get(f.status) ?? []) {
            const rc = actives[ci].recast;
            const again = recastOpenedAlready(ci, f.t);
            state[ci].charges = rc.uses ?? 1;
            state[ci].useAt = f.t;
            state[ci].openUntil = f.t + rc.window;
            state[ci].fedOpen = true;
            if (weaponSkillIds.has(actives[ci].prof.id) && !again) chargeGained(f.t);
          }
        }
      }
      // A status of the hero's the rows hold up longer than the fight's own
      // copy would stand - Mystic Empowerment, 15 s by its row, that the
      // rows hold 31 s and 34 s while each weapon skill's charge returning
      // extends it - stands as long as the rows hold it.
      for (const [b, exp] of upSelf) {
        const spans = rowSpans.get(b.status);
        if (!spans) continue;
        let k = spanAt.get(b.status) ?? 0;
        while (k < spans.length && spans[k][1] < now) k++;
        spanAt.set(b.status, k);
        const sp = spans[k];
        if (sp && sp[0] <= now + 1e-9 && sp[1] > exp && Number.isFinite(sp[1])) {
          upSelf.set(b, sp[1]); stateDirty = true;
          // (...and the life the report holds is the one the fight now holds.)
          const ss = selfSpans.get(b.status);
          if (ss) ss.until = upUntil(b.status);
        }
      }
      while (feedOffs.length && feedOffs[0].t <= now) {
        const o = feedOffs.shift();
        const at = o.t - 0.1;
        for (const r of fedRegs) if (r.chainSpend.status === o.status && r.armed && r.armedAt <= at + 1e-9) r.armed = false;
        for (const w of wsRegs) if (wsFed(w) && w.r.status === o.status) w.armed = false;
        // (...a rider's window, where the rows have its status gone: MEASURED
        // on the level-35 Priest's Yet'Ina pull of 2026-12-19, where Sunlight
        // ran out 0.3, 0.7 and 1.2 s before three finishers the fight's own
        // copy still stood for, 56 hits of it against her 46.)
        for (const g of windowOpeners) {
          if (g.window.charges || g.window.from !== o.status || !(g.openUntil > at + 1e-9)) continue;
          // (...and not up again since: an end is read a tenth late.)
          if ((feedLastUp.get(o.status) ?? -Infinity) > at + 1e-9) continue;
          g.openSeconds -= Math.max(0, Math.min(g.openUntil, fight) - at);
          g.openUntil = at;
        }
        // (...a bank of prayers the game's press spent and this fight's did not,
        // counted where it did not run out.)
        for (const p of pbState) {
          if (!p.fed || p.b.status !== o.status || !(p.stacks > 0)) continue;
          if (at < p.until - 0.25) p.lost++;
          p.stacks = 0; p.until = -Infinity;
        }
        // (...and an ultimate whose status is gone, unpressed here: `fedUlts`.)
        for (const k of fedUlts) if (ults[k].ult.proc === o.status && state[ultIdx[k]].charges > 0) { state[ultIdx[k]].charges = 0; ultSt[k].lost++; }
        // (...and a window of throws its counter held: `heldRecasts`.)
        for (const ci of heldRecasts.get(o.status) ?? []) if (state[ci].openUntil > at + 1e-9) state[ci].openUntil = at;
        // (...and the register a reset's status opens - Hand of Frost's on Ice Lance - is gone with it.)
        if (tBank?.register && tBank.register.status === o.status && [...fedMu].some((mu) => mu.arms === o.status) && tBank.procUntil > at) tBank.procUntil = at;
        // (Only an end the rows have come early - before the status's own life
        // from where it last went up: a shield the hits broke, a buff spent.)
        // (...against the copy's own life as it now stands: its row's, and
        // what each charge returned since the rows put it up added to it.)
        for (const [b, exp] of upSelf) {
          if (b.status !== o.status || !(exp > at + 1e-9)) continue;
          const ext = (chargeExt.get(b.status) ?? []).reduce((n, [x, v]) => (x >= o.up - 1e-9 && x <= at + 1e-9 ? n + v : n), 0);
          if (at - o.up < lifeOf(b) + ext - 0.25) {
            upSelf.set(b, at); stateDirty = true;
            // (...the report's life ends there too: it had every charge
            // returned since added to it, and kept them past the cut.)
            const ss = selfSpans.get(b.status);
            if (ss) ss.until = upUntil(b.status);
          }
        }
        for (const [d, x] of live) if (d.status === o.status && !wornByFoe(d) && x.expires > at + 1e-9 && d.duration > 0 && at - o.up < d.duration - 0.25) x.expires = at;
      }
    }

    // A WEAPON SKILL GETS A CHARGE BACK, and a status its owner's script
    // extends on that hook (`extendOn`, skills.mjs: Mystic Empowerment's
    // first mastery, `onSkillGainCharge` behind `s.isWeaponSkill()`) is
    // extended, if it still stands then. A weapon sub-skill is a weapon
    // skill (BaseSkill.isWeaponSkill@6161: types 7 and 8), and a recast's
    // window opening is its charge: Snow Dance's two recasts gain one each
    // time it is pressed. MEASURED on Emsay's 2026-11-28 window: Mystic
    // Empowerment, 15 s by its row and 0.5 s more a charge, stood 31 s and
    // 34 s; inside them she pressed 35 and 39 weapon skills and sub-skills,
    // 22 and 25 weapon skills alone - 32.5 s and 34.5 s counting the
    // sub-skills, 26 s and 27.5 s without them. (`chargeExt`: when each copy
    // was extended and by how much, for the early end the rows can read.)
    const chargeExt = new Map();
    // A copy the rows hold to their own end (above: `rowSpans`) already
    // stands as long as every charge returned inside that span made it, so
    // a charge returned there is counted (`chargeExt`, for the early end the
    // rows can read) and does not move the copy past the rows' end. It used
    // to: on Emsay's 2026-12-07 dummy window the first copy, held to the
    // rows' 145.2 s, ran on to 172.2 s on the 54 charges inside it, and only
    // the cut at the rows' end brought it back - a cut that waits on the
    // charges counted, where a copy that counted fewer ran on past the rows.
    // A finisher's half second on Ascendancy (`stateBuffs.extends`) is the
    // same: on the level-35 Priest's Yet'Ina pull of 2026-12-19 her state went
    // off at 82.15 s and the copy ran to 83.15 s on the two finishers inside
    // it, past the finisher at 83.0 s that found it gone.
    function rowsHold(status, at, exp) {
      const held = (rowSpans.get(status) ?? []).find(([a, e]) => a <= at + 1e-9 && at <= e + 1e-9 && Number.isFinite(e));
      return !!held && exp >= held[1] - 1e-9;
    }
    function chargeGained(at) {
      for (const [b, exp] of upSelf) {
        if (b.extendOn?.on === 'weapon-skill-charge' && exp > at) {
          if (!rowsHold(b.status, at, exp)) upSelf.set(b, exp + b.extendOn.amount);
          chargeExtends.set(b.status, (chargeExtends.get(b.status) ?? 0) + 1);
          (chargeExt.get(b.status) ?? chargeExt.set(b.status, []).get(b.status)).push([at, b.extendOn.amount]);
          // ...and the life the report holds is the one the fight now holds.
          const sp = selfSpans.get(b.status);
          if (sp) sp.until = upUntil(b.status);
        }
      }
    }
    // ONE WINDOW, ONE CHARGE. In a replay a recast's window is opened twice:
    // by the rows (its status going up, `fedRecasts`) and by the press the
    // fight plays (`recastChild`), a few tenths of a second apart. The game
    // raises onSkillGainCharge once for it, so the second opening of a
    // window still standing, within a second of the first, is the same
    // window and hands no charge. MEASURED on Emsay's 2026-12-07 dummy
    // window (308.5 s, 43 Snow Dances): counted at both openings, the
    // replay's Mystic Empowerment stood 35.4% of the fight where her rows
    // hold it 24%, 15 s and 0.5 s a press she made inside it (33.0, 41.0
    // and 34.0 s against 34.0, 42.0 and 35.5); see the test group.
    function recastOpenedAlready(ci, at) {
      const s = state[ci];
      return s.openUntil > at + 1e-9 && s.useAt != null && Math.abs(at - s.useAt) < 1;
    }

    while (t < fight) {
      // (The hero's own status rows up to here: `statusFeeds`.)
      if (statusFeeds.length) feedStatusesTo(t);
      // (A swap due at this instant - the fight's first foe's, or one a step
      // ended on.)
      if (swapNext < foeSwaps.length && foeSwaps[swapNext].at <= t) tickTo(t);
      if (surge) surgeSettle(t);
      if (ults.length) ultClock(t);
      // (A counted register whose status ran out is gone, both its spenders with it.)
      for (const w of wsRegs) if (w.until !== undefined && w.armed && !(w.until > t)) { w.armed = false; w.stacks = 0; }
      // A recorded press due now of a skill a roll was owed for, not ready:
      // the roll came (`pressReads`).
      if (pendingReset.size && policy?.peek) {
        const nx = policy.peek();
        const i = nx && nx.t <= t + 0.05 ? actives.findIndex((x) => x.prof.id === nx.id || x.via === nx.id) : -1;
        if (i >= 0 && pendingReset.has(i) && state[i].charges < 1 && state[i].nextCharge > t) {
          resetClock(state[i], actives[i].maxCharges, t);
          pendingReset.delete(i);
          resetsRead++;
        }
      }
      // ...and one the rolls since its cooldown started could still have
      // brought back by now: they came (`slackOn`).
      if (slackOn && policy?.peek) {
        const nx = policy.peek();
        const i = nx && nx.t <= t + 0.05 ? actives.findIndex((x) => x.prof.id === nx.id || x.via === nx.id) : -1;
        const st = i >= 0 ? state[i] : null;
        if (st && st.slack > 0 && st.charges < 1 && st.nextCharge > t && st.nextCharge - t <= st.slack + 1e-9) {
          st.slack -= st.nextCharge - t;
          st.nextCharge = t;
          rollsRead++;
          if (policy.rollsCame) policy.rollsCame(actives[i].prof.id);
        }
      }
      // Recharge anything whose timer has come round.
      for (let i = 0; i < actives.length; i++) {
        const a = actives[i], st = state[i];
        while (st.charges < a.maxCharges && st.nextCharge <= t) {
          st.charges++;
          // A status of the hero's that its script extends each time a
          // weapon skill gets a charge back (`extendOn`, skills.mjs): the
          // time is added when the charge returns, if the status still
          // stands at that instant. A charge a RESET hands back comes
          // through here too (a reset sets the clock to now and this loop
          // hands the charge over), as it raises the hook in game.
          if (weaponSkillIds.has(a.prof.id) && !a.recast) chargeGained(st.nextCharge);
          st.nextCharge += rechargeStep(st, scaledCooldown(a, st.cdScale ?? 1));
          // (A full bank has nothing left for a roll to hand it.)
          if (st.charges >= a.maxCharges && st.slack) st.slack = 0;
        }
      }

      refresh(t);
      // What a cooldown that starts now is latched at (`cdScaleOf`).
      cdScaleNow = cdScaleOf(now);

      // Which casts are ready and still fit before the bell. "Ready" now means
      // the charge is back AND the pool can pay for it.
      advanceSummons(t);
      // Off-model active presses (a replay feed) advance the chain counter:
      // Blink and MysticEmpowerment fed the live Mage chain while the model
      // never pressed them.
      while (chainFeedAt < chainFeeds.length && chainFeeds[chainFeedAt] <= t) {
        countActiveUse(chainFeeds[chainFeedAt]);
        chainFeedAt++;
      }
      // ...and they are uses for the window the talents open (`useFeeds`).
      while (sw && useFeedAt < useFeeds.length && useFeeds[useFeedAt].t <= t) {
        swUse(useFeeds[useFeedAt], useFeeds[useFeedAt].t);
        useFeedAt++;
      }
      if (sw && stateDirty) refresh(t);
      // WHAT A LIST SEES OF A STATUS (rotation.mjs `buff.`, `debuff.`,
      // `remains`, `stacks`): `{ up, stacks, until }` of one status on the hero
      // (`buff`) or the target (`debuff`), at this instant. The two maps hold
      // what the fight lays as a status; the counters it keeps apart are
      // statuses in game, and a hand-written list names them as the game does -
      // the target's stacks a press spends (`tBank`: Freezing Cold) and the
      // register its roll puts up (Hand of Frost), a status caught off a throw
      // (`cvState`: Snowballs) and an armed next-weapon-skill register
      // (`wsRegs`). Their stacks are live counts; a status in the maps counts
      // one while it stands. Read, never settled: a landing due by now is
      // counted, and left for the fight's own settle.
      const statusSeen = (id, on) => {
        let up = false, stacks = 0, until = -Infinity;
        const see = (n, end) => { if (n > 1e-9) { up = true; stacks = Math.max(stacks, n); until = Math.max(until, end); } };
        // (A status in the maps is one stack while it stands: its object's
        // `stacks` is the count it is priced at, often its cap, not a live one.)
        for (const [b, e] of on === 'buff' ? upSelf : upFoe) if (b.status === id && e > t) see(1, e);
        if (tBank && on === 'debuff' && tBank.status === id) {
          let v = tBank.value;
          for (const p of tBank.pending) if (p.at <= t + 1e-9) v = Math.min(tBank.cap, v + p.n);
          see(v, Infinity);
        }
        if (tBank && on === 'buff' && tBank.register?.status === id && t <= tBank.procUntil) see(1, tBank.procUntil);
        if (on === 'buff') {
          for (const c of cvState) {
            if (c.v.status !== id) continue;
            let n = c.stacks;
            for (const d of c.due) if (d <= t + 1e-9) n = c.v.setsTo ? catchShare * c.v.laid + (1 - catchShare) * n : Math.min(c.v.cap ?? Infinity, n + catchShare * c.v.laid);
            see(n, Infinity);
          }
          for (const w of wsRegs) if (w.armed && w.r.status === id) see(w.stacks > 0 ? w.stacks : 1, w.until ?? Infinity);
          // ...and the Mage chain (`comboRegs` with `chainSpend`): its arm
          // (Chaincast's status, up until a weapon skill spends it or its
          // life runs out) and its counter (the uses counted toward the next
          // arm, frozen while one stands), so a list can hold a press for it.
          for (const r of comboRegs) {
            if (!r.chainSpend) continue;
            if (r.chainSpend.status === id && chainUp(r, t)) see(1, r.armedAt + r.armWindow);
            if (r.chainSpend.counter === id && !chainUp(r, t) && r.every > 0) see(r.count % r.every, Infinity);
          }
        }
        return { up, stacks, until };
      };
      // Whether a prayer a release plays is ready, by the row a list names it
      // with; null for an id that is no such prayer here.
      const prayerReady = (id) => {
        let known = null;
        for (const g of triggers) {
          if (g.on !== 'parent' || !g.window?.charges || g.row !== id || !releasers.has(g.parent)) continue;
          if (t < g.openUntil) return true;
          known = false;
        }
        return known;
      };
      const ready = [];
      for (let i = 0; i < actives.length; i++) {
        // A recast is there only inside the window its first press opened.
        if (actives[i].recast && !(t < state[i].openUntil)) state[i].charges = 0;
        // ...and an ultimate only while the status its counter put up stands:
        // a window that ran out unpressed is lost.
        if (actives[i].ult && state[i].charges > 0 && !(t < state[i].openUntil)) {
          state[i].charges = 0;
          ultSt[ultIdx.indexOf(i)].lost++;
        }
        if (state[i].charges <= 0) continue;
        // (A use of several waits out the one before it.)
        if (actives[i].recast?.uses > 1 && t < (state[i].useAt ?? -Infinity)) continue;
        // A press a status hands its parent's slot (skills.mjs `slotHandOf`):
        // ready once the parent's own cooldown is back, which it takes over
        // (CopyCDIn) - and the parent is off the bar while it stands.
        if (actives[i].recast?.after === 'parent') {
          const pi = recastParent.get(i);
          if (pi == null || !(state[pi].charges > 0)) continue;
        }
        if (handHeld(i, t)) continue;
        // A move while a catch is in the air waits for it (`cvHold`).
        if (cvMovers.has(actives[i].prof.id) && !scheduled?.has(actives[i].prof.id) && cvHold(t)) continue;
        // The slot an armed ultimate takes (its status's skillOverride: the
        // Signature slot) answers with the ultimate, not with its own skill.
        if (!actives[i].ult && ults.length && ults.some((u, k) => u.ult.slot === actives[i].prof.type && ultArmed(k, t))) continue;
        // ...and the key of a chain's root answers with the link standing open.
        // (Not one the rows opened, `statusFeeds`: the recorded press of the
        // root that laid it is the one now asking, played late.)
        if ((chainLinks.get(i) ?? []).some((j) => state[j].charges > 0 && t < state[j].openUntil && !state[j].fedOpen)) continue;
        // Nothing ready to release: the press is refused.
        if (actives[i].releases && !triggers.some((g) => g.on === 'parent' && g.parent === actives[i].prof.id && !g.whileUp
          && (!g.window || t < g.openUntil))) continue;
        // ...and one held for the count a state rides waits for it (`holdReady`)
        // - in a fight that chooses its presses. A recorded press of it
        // (`scheduled`) is the hand that chose: the game takes it whenever
        // its own checkEnabled does, with one prayer ready, and the hold is
        // a policy of the fight's, not the game's. MEASURED on Emsei's
        // Crabgantua window of 2026-11-28: held, the replay refused 6 of her
        // 61 Judgments, two of them presses her rows show releasing Life and
        // Virtue alone; played as pressed, 1.
        if (holdReady.has(i) && !scheduled?.has(actives[i].prof.id) && new Set(triggers.filter((g) => g.on === 'parent' && g.parent === actives[i].prof.id
          && g.window?.charges && t < g.openUntil).map((g) => g.row)).size < holdReady.get(i)) continue;
        if (t + actives[i].occupancy > fight) continue;
        if (!canPay(actives[i].prof)) continue;
        // A spender held for a number of points while a window answers its
        // cooldown (`holdSpender`, one of the ways `simulate` plays).
        if (holdSpender > 0 && holdable.has(i) && windowAnswer(i, t) != null) {
          const p = pools.get(actives[i].prof.poolRider.atb);
          if (p && p.value < holdFor(i) - 1e-9) continue;
          if (p && holdSeen) holdSeen.least.set(i, Math.min(holdSeen.least.get(i) ?? Infinity, p.value));
        } else if (holdSeen && holdable.has(i) && windowAnswer(i, t) != null) {
          const p = pools.get(actives[i].prof.poolRider.atb);
          if (p) holdSeen.least.set(i, Math.min(holdSeen.least.get(i) ?? Infinity, p.value));
        }
        // The charge dump needs at least one banked charge - its own script's
        // checkEnabled refuses an empty press, and the capture shows one.
        // (A bank spent on top of a spin the cast always plays - `plus` -
        // needs none.)
        if (chargeBank && actives[i].prof.id === chargeBank.skill && chargeBank.value < 1 && !chargeBank.plus) continue;
        // A press whose whole worth is gathering what lies on the ground waits
        // for something to lie there: pressed on nothing it gathers nothing
        // and its recast cannot be cast. The game allows that press; this
        // fight's player does not make it (a choice of the fight, said in the
        // audit, like every cast it leaves out for being worth nothing).
        if (sphereSt && actives[i].prof.id === sphereSt.parent && sphereSt.charges < 1 && lyingAt(t) < 1) continue;
        ready.push(i);
      }
      // THE SKILL KEPT FOR CHAINCAST (`keepIdx`). While Chaincast stands it
      // is the press, ahead of everything the order ranks: another weapon
      // skill would spend the chain, and a class skill pressed meanwhile is a
      // use the counter does not hear (Mage_Talent_Chaincast.onSkillProc
      // counts only while the status is down). While it does not stand, the
      // kept skill waits for it - unless it would be back before the next
      // one goes up.
      //
      // When that is (`armAt`): the kept skill's press is one use, and the
      // `owed` after it are the other presses the counter hears, each made
      // as soon as it is ready (its charge back, or now), back to back, each
      // holding the hero its occupancy and coming back a cooldown after it
      // starts - the soonest the order could make them, which is how it
      // presses. (A cooldown a press or a spend cuts comes back sooner than
      // that, so the kept skill is held a little more than it need be; the
      // play that keeps none is beside it.)
      if (keepIdx >= 0 && !policy) {
        const r = comboRegs.find((x) => x.chainSpend && x.every > 0 && !fedRegs.has(x));
        const at = ready.indexOf(keepIdx);
        if (r && at >= 0) {
          if (chainUp(r, t)) {
            ready.splice(at, 1);
            ready.unshift(keepIdx);
          } else {
            const k = actives[keepIdx];
            const owed = r.every - (r.count % r.every) - 1;
            let armAt = t + k.occupancy;
            const back = keepUses.map((i) => (state[i].charges > 0 ? t : state[i].nextCharge));
            for (let n = 0; n < owed && Number.isFinite(armAt); n++) {
              let j = -1;
              for (let q = 0; q < back.length; q++) if (j < 0 || back[q] < back[j]) j = q;
              if (j < 0 || !Number.isFinite(back[j])) { armAt = Infinity; break; }
              const u = actives[keepUses[j]];
              const start = Math.max(armAt, back[j]);
              armAt = start + u.occupancy;
              back[j] = start + u.execOffset + u.cooldown;
            }
            if (t + k.execOffset + k.cooldown > armAt + 1e-9) ready.splice(at, 1);
          }
        }
      }

      // Pick one. Without a lookahead this is the priority order, which is what
      // a first-available list does. With one, each candidate is scored by what
      // the next `lookahead` seconds are worth if you press it - which is the
      // only way a cast that emits nothing itself can win, and the only way
      // holding a cooldown for a window can beat spending it now.
      let pressed = -1;
      if (policy) {
        // An authored order. The policy sees exactly what a player can: what is
        // ready, what is up on them and on the target, what is in the pools,
        // and how long until anything else comes back. It returns an index into
        // `actives`, or -1 for "swing and keep them".
        pressed = policy({
          ready,
          actives,
          t,
          buffs: upSelf,
          debuffs: upFoe,
          pools,
          charges: (i) => state[i].charges,
          remains: (i) => Math.max(0, state[i].nextCharge - t),
          status: statusSeen,
          prayer: prayerReady,
          // (A press ends the swing before it: the clock has moved past the
          // last swing's end, or it has not.)
          swung: lastSwingEnd === -Infinity ? busy <= 0 : t - lastSwingEnd <= 1e-6,
        });
        if (pressed >= 0 && !ready.includes(pressed)) pressed = -1;
        // A recorded press the schedule refused as not ready was a use in
        // game all the same (verify.mjs `refusedSince`): the window's use
        // counter, a named use's roll and the proc's spend hear it, and so
        // do the finisher's banks - as the press would, at the fight's clock.
        // Its cast is not played.
        const refusedNow = policy.refusedSince ? policy.refusedSince() : [];
        if (refusedNow.length && (sw || fbState.length)) {
          for (const r of refusedNow) {
            const a = actives[r.i];
            if (!a || a.recast) continue;
            if (sw) { swUse(a.prof, t); sw.refusedUses++; }
            if (fbState.length) fbArm(a.prof.id, t);
          }
          if (sw && stateDirty) refresh(t);
        }
        // ...and a status caught off a throw hears every weapon-skill use the
        // recording holds, a link of a chain among them (`cvState`): it spends
        // a stack and throws. The throw such a press would make is its cast's,
        // and is not played.
        if (refusedNow.length && cvState.length) {
          for (const r of refusedNow) if (actives[r.i] && weaponSkillIds.has(actives[r.i].prof.id)) cvUse(t);
        }
        // ...and so does the Mage chain counter: Chaincast's onSkillProc
        // counts every active-skill use (`countActiveUse`, frozen while an
        // arm stands), and a press the game took moved it whatever the
        // fight's own clock said of it. Left out, a replayed Mage's arms
        // fell on other presses than the game's, and a weapon skill the
        // game had handed its cooldown back by taking one was refused in
        // turn: on Emsay's 2026-11-28 window 78 presses were refused, 53 now.
        if (refusedNow.length && comboRegs.length) {
          for (const r of refusedNow) if (actives[r.i] && ACTIVE_SKILL_TYPES.has(actives[r.i].prof.type)) countActiveUse(t);
        }
        // ...and so does a status handed out on the Nth use inside a window
        // (`trigger.uses`: Chaotic Flames, the third Infernal Plunge inside
        // five seconds - its script counts each in onProc): the press is one
        // of the N, and on the Nth the status goes up. MEASURED on Emsey's PTR
        // Crabgantua window of 2026-11-28: of her 2,019 Plunges the replay
        // refused 207, and its Chaotic Flames went up 341 times for 1,979 s
        // where the rows hold 400 times for 2,329 s.
        if (refusedNow.length) {
          for (const r of refusedNow) {
            const counted = (onCast.get(actives[r.i]?.prof.id) ?? []).filter((d) => d.trigger?.uses);
            if (counted.length) put(counted, t);
          }
        }
      } else if (ready.length === 1 || (!lookahead && ready.length)) {
        pressed = ready[0];
      } else if (ready.length) {
        let best = -Infinity;
        const swingNow = finisherNow(t) ? comboLink : -1;
        for (const i of ready) {
          const v = rollout(i, t, state, upSelf, upFoe, live, chainIndex, timeIncome, incomeMemory, swingNow);
          if (v > best + 1e-9) { best = v; pressed = i; }
        }
        // Waiting is a move. If every ready cast is worth less over the horizon
        // than swinging and saving them, swing - that is what "do not spend both
        // weapon skills inside one window" looks like from the inside.
        if (chain.length && rollout(-1, t, state, upSelf, upFoe, live, chainIndex, timeIncome, incomeMemory, swingNow) > best + 1e-9) pressed = -1;
      }

      // HOLD THE ARM. An armed chain register is spent by the NEXT weapon-skill
      // press and hands that press a free cast (`chainSpend.resetsCooldown`
      // above), so it is a scarce resource worth a whole extra cast of whatever
      // consumes it - and nothing in the pick prices it. Spending it on the
      // cheaper weapon skill while a dearer one comes back inside this press's
      // OWN occupancy throws that free cast away; swinging instead keeps it and
      // costs only the swing. The horizon is the candidate's occupancy and
      // nothing else: it is exactly the time the press would cost you, so there
      // is no fitted window here.
      //
      // This is what let a Legendary arsenal sim BELOW an Epic one. The rider's
      // extra CooldownReduction rerouted three of a Mage's sixty-one arms off a
      // 621-damage consumer onto a 249-damage one, which cost more than the
      // whole rest of the upgrade was worth - a strictly better item scoring
      // strictly lower. The rollout could not catch it: it never models the
      // register at all, so it prices every arm at zero.
      // (Not under a list, which is played as written - a line that keeps a
      // skill for Chaincast is the list's own hold - nor on the skill the
      // fight keeps for it.)
      if (pressed >= 0 && !policy && pressed !== keepIdx && anyArmRival && chain.length && armWorth[pressed] >= 0
        && comboRegs.some((r) => chainUp(r, t))) {
        const occ = actives[pressed].occupancy, w0 = armWorth[pressed];
        for (let j = 0; j < actives.length; j++) {
          if (armWorth[j] <= w0 || state[j].charges > 0) continue;
          if (state[j].nextCharge - t <= occ) { pressed = -1; break; }
        }
      }

      if (pressed >= 0) {
        const a = actives[pressed], st = state[pressed];
        // (Whether it held all its charges as it was pressed: a reset landing
        // before its spend then hands it nothing where the spend comes all
        // the same - `stEntered`.)
        const heldAll = st.charges >= a.maxCharges;
        // (A press made at another unit: the hero's side alone, `awayBag`.)
        const awayFrom = policy?.lastAway?.() ? awayBag(policy.lastAwayUnit?.() ?? null, t) : null;
        // AN INSTANT CAST: a reset that came with the status this skill's
        // shouldPlayInstantly waits for, still inside that status's window.
        // The press costs what an instant cast costs (profile().instant - no
        // cast bar, the steps an instant cast skips not started), its
        // cooldown anchors where the instant cast's exec step starts, and a
        // rider the status carries for that one cast joins the cast's
        // additive dmgMult bracket below. A cast that takes no control of the
        // hero costs no clock either way.
        const instants = a.prof.instant
          ? cdMutations.filter((mu) => mu.instant && mu.targetIdx === pressed && t <= mu.instantUntil) : [];
        const isInstant = instants.length > 0;
        // (Its throws spaced at the Cooldown Reduction their cooldowns start
        // at - `pressHold` - and the line's share takes the difference.)
        const held = pressHold(a, cdScaleNow);
        if (held !== a.occupancy) a.heldPast = (a.heldPast ?? 0) + (held - a.occupancy);
        let occupancy = isInstant && a.occupancy - a.throwTime > 0 ? Math.max(a.prof.instant.occupancy, holdFloor) + a.throwTime + (held - a.occupancy) : held;
        const execOffset = isInstant ? Math.max(0, a.prof.instant.execOffset ?? 0) : a.execOffset;
        // (Whether the schedule's next press cancels its cast, and where:
        // `cutProf` above.)
        let cancelAt = null;
        if (policy?.ahead && !isInstant && a.prof.castCancel && !(a.throwTime > 0)) {
          const win = a.prof.castCancel;
          for (const nx of policy.ahead(t + win.to + 1e-9)) {
            const at = nx.t - t;
            if (at < win.from - 1e-9 || chainIds.has(nx.id)) continue;
            if (at >= occupancy - 1e-9) break;
            const j = actives.findIndex((x) => x.prof.id === nx.id || x.via === nx.id);
            const sj = j >= 0 ? state[j] : null;
            if (!sj || sj.charges > 0 || sj.nextCharge <= nx.t + 1e-9 || pendingReset.has(j)
              || (sj.slack > 0 && sj.nextCharge - nx.t <= sj.slack + 1e-9)) { cancelAt = at; break; }
          }
        }
        // A CAST THE HERO MOVED OUT OF (damage.mjs `moveCancelOf`: a cast
        // step a move may cancel, from 0.1 s after the press to 0.25 s from
        // the cast step's end). A cast stopped that way writes its own
        // skill_end row, where a cast a press interrupts writes none, so a
        // replayed press carries the recorded end of the cast it started
        // (`policy.lastEndAt`, bin/bench.mjs). The cast lasts as long after
        // the fight's press as it did after the recorded one (`policy.lastAt`),
        // so a press the fight takes a little late keeps the cast it had.
        // Where that comes inside the window and before any press cancels
        // it, the cast ends there and deals what it reached (`cutProf`). A
        // step on CastEnd is cut with it, as a press-cancel cuts it: none of
        // the 33 windows below holds a rank-3 Blast to check that on.
        // MEASURED on Emsay's 33 boss windows of build 27121859: 114 of her
        // 380 Blazing Beams ended so, at a median 1.45 s, with 6.0 hit rows
        // each where the 22 that ran their whole 3.25 s had 13.6. The replay
        // played every one of them whole.
        let movedAt = null;
        const endAt = policy?.lastEndAt?.() ?? null, pressedAt = policy?.lastAt?.() ?? null;
        if (endAt != null && pressedAt != null && !isInstant && a.prof.moveCancel && !(a.throwTime > 0)) {
          const win = a.prof.moveCancel;
          const at = endAt - pressedAt;
          if (at >= win.from - 1e-9 && at <= win.to + 1e-9 && at < occupancy - 1e-9 && (cancelAt == null || at < cancelAt - 1e-9)) { cancelAt = at; movedAt = at; }
        }
        const pProf = cancelAt != null ? cutProf(a.prof, cancelAt, execOffset) : a.prof;
        const instantAdd = instants.reduce((sum, mu) => sum + (mu.instant.rider?.amount ?? 0), 0);
        for (const mu of instants) if (mu.instant.consumed) mu.instantUntil = -Infinity;
        if (isInstant) { a.instantCasts = (a.instantCasts ?? 0) + 1; a.instantSaved = (a.instantSaved ?? 0) + (held - occupancy); }
        // (A press spends a reset its roll owed it, taken or not.)
        if (pendingReset.size) pendingReset.delete(pressed);
        if (a.recast?.uses > 1) {
          // One use of several: the next waits out the sub-skill's own
          // cooldown, latched at this press, and the window closes with the
          // last of them.
          st.charges--;
          st.useAt = t + (a.recast.useCooldown ?? 0) * cooldownMult * cdScaleNow;
          if (st.charges <= 0) st.openUntil = -Infinity;
        } else if (a.recast) {
          // The second press: it spends itself, and the cooldown is the first
          // press's - restarted from here, and one charge poorer if a reset
          // had handed one back (doConsumeCharge@9633: max(0, charges - 1);
          // on build 27062809, Skill.doConsumeCharge@16722, the server's branch takes it whatever
          // reset came first).
          st.charges = 0;
          st.openUntil = -Infinity;
          const pi = recastParent.get(pressed);
          // (A link of a chain of sub-skills is its own row with no cooldown
          // of its own: what it spends is its window, and the parent's
          // cooldown runs on from the parent's own press.)
          if (pi != null && !a.recast.sub) {
            state[pi].charges = Math.max(0, state[pi].charges - 1);
            state[pi].cdScale = cdScaleNow;
            // (A press a status handed the parent's slot hands the parent its
            // own charge as the status leaves - CopyCDOut, on the use's
            // onAfterSkillProc - spent at that use, so the parent's clock runs
            // from the press. MEASURED 2026-11-28: a Steel Thrust 2.86 s after
            // the Steel Storm before it, under Combat Focus.)
            state[pi].nextCharge = t + (a.recast.after === 'parent' ? 0 : actives[pi].execOffset)
              + scaledCooldown(actives[pi], cdScaleNow);
          }
        } else if (!a.poolGated) {
          // ...unless a window that stands when this cooldown starts answers
          // it with a number of its own (`windowAnswer`): then that number is
          // the cooldown, Cooldown Reduction not applied to it.
          const ans = windowAnswer(pressed, t + execOffset);
          const latch = ans != null && a.cooldown > 0 ? ans / a.cooldown : cdScaleNow;
          if (st.charges === a.maxCharges) {
            st.nextCharge = t + execOffset + scaledCooldown(a, latch);
          } else {
            // A charge already on its way goes on at the length THIS press
            // latches (`relatch`): every use of the skill rewrites it.
            st.nextCharge = relatch(st.nextCharge, t, st.cdScale ?? 1, latch);
          }
          st.cdScale = latch;
          st.charges--;
          // A PRESS THE ROWS PUT BEFORE A DEATH that this fight plays after
          // it, the hero held past the death's instant by a cast or a swing
          // the fight ran a little longer than the game: in game the death
          // came after the press and handed its cooldown back with every
          // other (`lastReadyAt`; Hero.doRespawn builds her anew), and so
          // does the turn to an instance she had not fought, which the
          // window's fight plays as one of its own. MEASURED on Emsey's PTR
          // Crabgantua window of 2026-11-28: the replay refuses 152 of her
          // Infernal Plunges where it refused 154.
          const rec = policy?.lastAt ? policy.lastAt() : null;
          if (rec != null && rec < lastReadyAt - 1e-9 && st.charges < a.maxCharges) { st.charges = a.maxCharges; st.slack = 0; }
        }
        // ...and a first press opens its recast, from the moment it lands.
        {
          const ci = recastChild.get(pressed);
          if (ci != null) {
            // (A slot a status hands over opens on the press whose hit fills
            // its counter: every one at a cap of one.)
            const rc = actives[ci].recast;
            let open = true;
            if (rc.every > 1) {
              const c = handCount.get(ci);
              const n = (c && c.until > t + execOffset ? c.n : 0) + 1;
              open = n >= rc.every;
              handCount.set(ci, { n: open ? 0 : n, until: t + execOffset + (rc.counterLife > 0 ? rc.counterLife : Infinity) });
            }
            if (open) {
              // (A recast of several uses - Void Fangs' throws, one a counter
              // stack - opens with all of them, each ready once the one
              // before it is `useCooldown` behind: skills.mjs, "each throw a
              // press of its own".)
              const again = recastOpenedAlready(ci, t + execOffset);
              state[ci].charges = rc.uses ?? 1;
              state[ci].useAt = t;
              state[ci].openUntil = t + execOffset + rc.window;
              state[ci].fedOpen = false;
              if (weaponSkillIds.has(actives[ci].prof.id) && !again) chargeGained(t + execOffset);
            }
          }
        }
        // An ultimate's use stops the status that armed it (its onSkillProc),
        // and its counter starts again from here.
        if (a.ult) st.openUntil = -Infinity;
        // Inner Demon's register: every `every` seconds, the next
        // weapon-skill cast is handed its cooldown back - the ICD starts at
        // the consume, and the rank-3 shield (the life paid) is credited to
        // the passive's own line. The health cost itself is survivability
        // this fight does not track, and that is stated in the plan.
        if (wsReset && weaponSkillIds.has(a.prof.id) && t >= wsResetReadyAt) {
          wsResetReadyAt = t + wsReset.every * cooldownMult * cdScaleNow;
          // (A reset like the others, made at the use: `resetClock`.)
          if (!resetClock(st, a.maxCharges, t + execOffset)) st.nextCharge = t + execOffset;
          if (wsReset.shieldAmount > 0) { wsResetShield += wsReset.shieldAmount; shieldSet(t); }
          wsResetFires++;
        }
        // What the press finds in a pool it empties (`poolHeldBy`), read
        // before it is paid for: the amount it takes back from the profile's
        // full-pool rider, and the points themselves for what rolls on them.
        const found = poolHeldBy(a.prof, (atb) => pools.get(atb)?.value);
        const poolAdd = found ? found.add : 0;
        if (found) { a.poolPresses = (a.poolPresses ?? 0) + 1; a.poolHeld = (a.poolHeld ?? 0) + found.held; }
        // Pay BEFORE the cast pays you, so a skill can never fund itself out of
        // its own gain in the same instant.
        const sparkBefore = gaugePool ? gaugePool.value : 0;
        const sparkCost = gaugePool
          ? (a.prof.costs ?? []).reduce((s, c) => (c.atb === gauge.atb ? s + costOf(c, a.prof) : s), 0) : 0;
        // An armed register makes this cast free with probability p, so the
        // expected spend is `cost x (1 - p)`.
        const reg = emp.get(a.prof.id);
        // An armed MAGE CHAIN is spent by the next weapon-skill press - this
        // one, if it qualifies - and the spend rewrites the cast's whole
        // economy: zero Spark, every onMageChainCast conduit volley, the
        // cooldown handed back, and the forced-crit register planted.
        let chain = null;
        if (comboRegs.length && weaponSkillIds.has(a.prof.id)) {
          chain = comboRegs.find((r) => chainUp(r, t)) ?? null;
          if (chain) chain.armed = false;
        }
        // (What each pool a spend counter watches held before the price.)
        const sbBefore = sbState.length ? new Map(sbState.map((s) => [s.b.atb, pools.get(s.b.atb).value])) : null;
        if (chain?.chainSpend?.freeSpark) {
          for (const c of a.prof.costs ?? []) {
            // The free half: Mage_SparkMaster.onPreSkillProc@45397 ops 80-87
            // charge Spark only when !isFree.
            if (c.atb === gauge?.atb) continue;
            const p2 = pools.get(c.atb);
            if (p2) p2.value = Math.max(0, p2.value - costOf(c, a.prof) * (reg ? 1 - reg.p : 1));
          }
        } else {
          pay(a.prof, reg ? 1 - reg.p : 1);
          // What the spend hands the OTHER weapon skills (`spendCooldowns`).
          if (gaugePool) spendCooldowns(gauge.atb, sparkBefore - gaugePool.value, t, pressed);
        }
        // No spend, no spend-crossing: the gauge fire belongs to paid casts.
        if (!chain && sparkCost > 0 && gaugePool.max > 0
          && sparkBefore / gaugePool.max > gauge.ratio + 1e-12) fireConduits(t);
        // ...and a share of the price back, on a roll (`sparkGauge.refund`,
        // Prodigious Mind's onSkillProc after the spend): what it paid is
        // what the class passive recorded, the price, not what the pool held.
        if (!chain && sparkCost > 0 && gauge.refund > 0 && weaponSkillIds.has(a.prof.id)) {
          earn(gauge.atb, sparkCost * (reg ? 1 - reg.p : 1) * gauge.refund, false);
        }
        if (chain) {
          for (let v = 0; v < Math.max(1, chain.conduitVolleys); v++) {
            fireConduits(t);
          }
          chain.p += (1 - chain.p) * chain.chance;
          if (chain.chainSpend.resetsCooldown) resetClock(st, a.maxCharges, t);
        }
        // What the price took from a pool a spend counter watches (Combat
        // Focus), and the cooldown it hands back.
        if (sbBefore) for (const [atb, v] of sbBefore) sbSpent(atb, v - pools.get(atb).value);
        // THE USE, AS THE WINDOW AND THE FINISHER'S BANKS HEAR IT (`swSpec`,
        // `finisherBanks`): onSkillProc, raised once per use before the
        // cast's hits exist (Skill.tryConsumeCharge, ops 67-121) - so a use
        // that puts the window up is priced with it standing.
        if (sw) swUse(a.prof, t);
        if (fbState.length) fbArm(a.prof.id, t);
        if (sw && stateDirty) refresh(t);
        // ...and as a status caught off a throw hears it (`cvState`): a
        // weapon skill's use spends a stack and throws its volley, at the
        // use's proc; then the throw this press makes, if it is one.
        if (cvState.length) {
          if (weaponSkillIds.has(a.prof.id)) cvUse(t + execOffset);
          cvThrow(a.prof.id, t);
        }
        // ...and a GUARANTEED critical strike with the same probability. The
        // cast decomposes as `fixed + base x (1 + p(cd-1))`, so lifting the
        // effective crit chance to `p + (1-p) x base` is exactly what a forced
        // crit is worth in expectation. Spending clears the register whether or
        // not it was armed - the status is one-shot either way.
        // The bank is SPENT here, before every other rider, so that the
        // empowerment register, the weapon-skill register and the charge dump
        // all compose on top of a correctly priced cast rather than on a base
        // one. `removeStatus` empties it whether or not it was full.
        let bank = 0;
        if (stackMult && a.prof.id === stackMult.skill) {
          const k = bankAt(t);
          stackMult.value = 0;
          stackMult.spent += k;
          stackMult.presses++;
          bank = stackMult.per * k;
        }
        // ...and the target's stacks (`tBank`): the register read and taken
        // off at the press (onProc), the stacks counted at the hit.
        let tBankCrit = false;
        if (tBank && a.prof.id === tBank.spender) {
          const had = tBank.register != null && t <= tBank.procUntil;
          if (had) tBank.procUntil = -Infinity;
          const counts = had ? tBank.register.counts : 0;
          let k = counts;
          const stand = tBankAt(t + execOffset) + counts;
          while (k < tBank.most && k < stand) k++;
          tBank.value -= k - counts;
          tBank.presses++;
          tBank.spent += k - counts;
          if (had) tBank.withProc++;
          bank += tBank.per * k;
          tBankCrit = tBank.critAt != null && k >= tBank.critAt;
          if (tBankCrit) tBank.forced++;
        }
        // ...and so is an armed next-weapon-skill register. One arm buys one
        // press: the status stops itself in the same hook that spends it.
        // One written on a HIT (level 'hit', onInflictDamageEval) waits for a
        // press that lands one: Expulse's press deals nothing, and its
        // recast's first orb is the next weapon-skill hit.
        const wsSpent = wsRegs.filter((w) => w.armed && wsSpends(w, a.prof.id) && (w.r.level === 'ctx' || (a.out?.damage ?? 0) > 0));
        for (const w of wsSpent) { w.armed = false; w.fires++; }
        // A context-level register joins the bank in the press's own rider, so
        // the two share the bracket the game puts them both in.
        // Ramp-up (`cdWindows`): the press adds a stack before its hit, and
        // the hit takes every stack standing, in the same bracket. A press of
        // the skill a window answers is counted for the window's line.
        let rampAdd = 0;
        for (const cw of cdWindows) {
          if (!(t >= cw.openAt && t < cw.closeAt)) continue;
          if (cw.overrides.some((o) => o.idx === pressed)) cw.presses++;
          if (cw.rampIdx !== pressed) continue;
          cw.stacks = Math.min(cw.w.rampUp.cap, cw.stacks + 1);
          rampAdd += cw.w.rampUp.per * cw.stacks;
        }
        // ...and the object bank's throws' stacks, spent by a weapon skill's use.
        const stageAdd = bk && weaponSkillIds.has(a.prof.id) ? bkStage(t) : 0;
        // ...and the bank the prayers released laid for a weapon skill (`pbState`).
        const prayAdd = pbState.length && weaponSkillIds.has(a.prof.id) ? pbSpend('weapon-skill', t) : 0;
        const ctxAdd = wsSpent.reduce((sum, w) => sum + (w.r.level === 'ctx' ? w.r.amount : 0), 0) + instantAdd + poolAdd + rampAdd + stageAdd + prayAdd;
        const ctxCrit = wsSpent.some((w) => w.r.level === 'ctx' && w.r.forcedCrit === true) || tBankCrit;
        const tyA = typedRiders(a.prof, t);
        // What the cast's own Hit-step statuses put on the target is there
        // for the hit that lays them (`withHit`, skills.mjs statusesOf): the
        // press is priced with them up. They are set up for everything after
        // it below, as before.
        let hitState = now;
        {
          const own = (a.applies?.target ?? []).filter((d) => d.withHit === true && !upFoe.has(d) && !d.trigger?.readyPrayers);
          if (own.length) hitState = stateOf(now.self, [...now.target, ...own], now.cc ?? null);
        }
        // ...and the crowd control on the foe is read at the press's HITS, not
        // at the press: a three-second charge outlasts the stun before it,
        // and a beam's later ticks the stun it started in (`ccOverHits`; an
        // instant cast, its hits brought forward, at its exec instant).
        // Its own control lands after it is priced (`ccLand` below).
        const hitAt = t + execOffset;
        if (ccOf) {
          hitState = ccState(hitState, isInstant ? ccAt(hitAt) : ccOverHits(ccWins, t, execOffset, pProf.hitTimes));
          ccCount(a.prof.id, hitState.cc);
        }
        // A use rider that is ready is spent by this press, if its row can
        // (see `useRegs`): the amount joins the cast's own bracket for that
        // affinity root, and the rider's cooldown starts here.
        let bracket = null;
        for (const r of useRegs) {
          if (t < r.readyAt || !r.spenders.has(a.via ?? String(a.prof.id).split('#')[0])) continue;
          r.readyAt = t + r.u.every * cooldownMult * cdScaleNow;
          r.fires++;
          (bracket ??= {})[r.u.bracketRoot] = (bracket[r.u.bracketRoot] ?? 0) + r.u.amount;
        }
        // ...and what an onMageChainCast hook wrote into it, when this press
        // spends the chain (`castBracket`: Kinetic Surge).
        for (const [root, x] of Object.entries(chain?.castBracket ?? {})) (bracket ??= {})[root] = (bracket[root] ?? 0) + x;
        const plainOut = bracket && chargeBank && a.prof.id === chargeBank.skill
          ? (ctxAdd !== 0 || ctxCrit || tyA.add || tyA.critAdd || tyA.critAddBy
            ? hit(pProf, hitState, { bank, add: ctxAdd + tyA.add, crit: ctxCrit, critAdd: tyA.critAdd, critAddBy: tyA.critAddBy })
            : bank > 0 ? hit(pProf, hitState, bank) : hit(pProf, hitState))
          : null;
        let out = ctxAdd !== 0 || ctxCrit || tyA.add || tyA.critAdd || tyA.critAddBy || bracket
          ? hit(pProf, hitState, { bank, add: ctxAdd + tyA.add, crit: ctxCrit, critAdd: tyA.critAdd, critAddBy: tyA.critAddBy, bracket })
          : bank > 0 ? hit(pProf, hitState, bank) : hit(pProf, hitState);
        if (reg && reg.p > 0 && out.critRoll) {
          // The cast already decomposes as `fixed + base x (1 + p(cd-1))`, so a
          // guaranteed crit is that same expression at p = 1 and needs no
          // second pricing. Blending at the register's probability gives
          // `(1-p) x rolled + p x forced`, and the pool feed follows the same
          // die - Hemorrhage takes a share of physical CRITICAL damage, so a
          // forced crit feeds it too.
          const cr = out.critRoll;
          const forced = cr.fixed + cr.base * cr.cd;
          out = {
            ...out,
            damage: out.damage * (1 - reg.p) + forced * reg.p,
            critRoll: { ...cr, p: reg.p + (1 - reg.p) * cr.p },
          };
        }
        if (reg) reg.p = 0;   // one-shot, spent whether or not it was armed
        for (const w of wsSpent) {
          if (w.r.level !== 'ctx') out = { ...out, damage: out.damage * (1 + w.r.amount) };
        }
        // The charge dump: one missile per banked charge, the whole bank in
        // one press - damage, hits and the physical counter all scale
        // linearly with the count consumed.
        if (chargeBank && a.prof.id === chargeBank.skill) {
          const banked = Math.min(chargeBank.cap, chargeBank.value);
          const k = banked + (chargeBank.plus ?? 0);
          chargeBank.spent += banked; chargeBank.presses++;
          // Each banked charge spaces the cast out by its own authored delay
          // (Flower Spiral: held 0.8s + 0.15s a petal in the 2026-10-13
          // rows), and the line's share of the clock carries it. (Not the
          // lookahead's: it keeps no bank - see `rollout`.)
          if (chargeBank.perStackTime > 0 && occupancy > 0) {
            occupancy += banked * chargeBank.perStackTime;
            a.heldPast = (a.heldPast ?? 0) + banked * chargeBank.perStackTime;
          }
          chargeBank.value = 0;
          // ONE MISSILE OF A PRESS IS NOT ON THE CAST'S CONTEXT, so what the
          // press wrote there (a use rider's bracket) is not on it.
          // READ AND MEASURED: a logged row's hits= is the counter of the
          // context its hit was made on ($DamageResult.__constructor__@15281
          // ops 42-45 take hit.ctx.hitCount; BaseSkill.onHit@6233 ops 1-5
          // add to it; the one other function that writes a context's
          // counter, a projectile's hit closure at Projectile.hx:1545, takes
          // one off just before it calls onHit; nothing starts it over), and
          // on 8 of 8 presses of the 2026-10-13 capture exactly one bolt
          // reads 1 while the others run on one counter. On the four that
          // spent Queen's Decree that bolt alone is priced without the
          // bracket: 31, 31 and 48 critical against 59 (90 critical) at
          // twenty charges, 58 critical against 68 (104 critical) at three.
          // INFERRED: that it is the LAST missile shot, and that the script
          // stopping the cast when the last charge is shot (`checkStop`:
          // `toCast--; if (toCast <= 0) stop(true)`) is why it gets a
          // context of its own. It lands among the last (20th, 19th and 20th
          // of twenty) but not after the cast: fourteen, twelve and thirteen
          // bracketed bolts land after skill_end on those three presses, one
          // of them after the odd bolt. What would read it is the function that
          // builds a projectile's hit context once the cast's own is
          // released, which is not read.
          // So of the k missiles one is priced without the bracket.
          const dmgK = plainOut && out.damage > 0
            ? Math.max(0, k - 1) + Math.min(k, 1) * (plainOut.damage / out.damage) : k;
          out = {
            ...out,
            damage: out.damage * dmgK, heal: out.heal * k, shield: out.shield * k,
            hits: (out.hits ?? 0) * k,
            hitsPhysical: (out.hitsPhysical ?? 0) * k,
            totalPhysical: (out.totalPhysical ?? 0) * dmgK,
            totalMagic: (out.totalMagic ?? 0) * dmgK,
            critPhysical: (out.critPhysical ?? 0) * dmgK,
            critMagic: (out.critMagic ?? 0) * dmgK,
          };
        }
        // THE SHOTS A PRESS HANDS ITS SUB-SKILL (skills.mjs `shots`): Void
        // Fangs makes its fangs and each recast throws one, so the press is
        // worth that many of the one projectile its profile prices. A
        // register written on ONE hit (level 'hit', a stop() behind it) was
        // multiplied onto the whole press above, and it is one fang's.
        const shot = shotOf.get(a.prof.id);
        if (shot) {
          const k = shot.perPress;
          const hitAdd = wsSpent.reduce((sum, w) => sum + (w.r.level !== 'ctx' ? w.r.amount : 0), 0);
          const f = (k + hitAdd) / (1 + hitAdd);
          out = {
            ...out,
            damage: out.damage * f, heal: out.heal * k, shield: out.shield * k,
            hits: (out.hits ?? 0) * k, hitsPhysical: (out.hitsPhysical ?? 0) * k,
            totalPhysical: (out.totalPhysical ?? 0) * f, totalMagic: (out.totalMagic ?? 0) * f,
            critPhysical: (out.critPhysical ?? 0) * f, critMagic: (out.critMagic ?? 0) * f,
            magicCrits: (out.magicCrits ?? 0) * k, magicCritHits: (out.magicCritHits ?? 0) * k, crits: (out.crits ?? 0) * k,
            ...(out.landings != null ? { landings: out.landings * k } : {}),
          };
          shot.presses++; shot.thrown += k;
        }
        // The sphere bank: a press of its source spends the Tide into
        // spheres, from its exec step - less the one the press is priced at
        // walking through for its shield (`walked`), which is consumed; a
        // press of its parent gathers what still lies there - the oldest
        // first here, the nearest in game, and on a dummy the two are one -
        // before its recast fires off this press.
        if (sphereSt && (a.via ?? a.prof.id) === sphereSt.source) {
          const n = tideAt(t) + sphereSt.plus;
          sphereSt.tideNow = 0;
          sphereSt.lying.push({ n: Math.max(0, n - (sphereSt.walked ?? 0)), until: t + execOffset + sphereSt.life });
          sphereSt.rises++; sphereSt.spawned += n;
        }
        if (sphereSt && a.prof.id === sphereSt.parent) {
          const got = Math.min(sphereSt.most, lyingAt(t));
          let want = got;
          for (const s of sphereSt.lying) { const k = Math.min(s.n, want); s.n -= k; want -= k; if (!want) break; }
          sphereSt.charges = Math.min(sphereSt.chargeCap, sphereSt.charges + got);
          sphereSt.gathers++; sphereSt.gathered += got;
          // ...and the recast that throws them is a press of its own, which
          // holds the hero (`recastHold`, skills.mjs) - billed here, on the
          // press it fires off, when it has something to throw.
          // (The lookahead does not: it keeps no bank, so it neither bills
          // this hold nor prices the throws, and ranks the press at its own
          // time - see `rollout`.)
          if (sphereSt.charges > 0 && sphereSt.recastHold > 0 && occupancy > 0) {
            occupancy += sphereSt.recastHold;
            a.heldPast = (a.heldPast ?? 0) + sphereSt.recastHold;
          }
        }
        // ...and every OTHER active press fills it. `ctx.isSkill` is
        // `isWeaponSkill() || isClassSkill() || isSignature()`
        // (BaseSkillAccess.get_isSkill@5193), which is skill types 7, 8, 9 and
        // 17-20 on build 25782799 (BaseSkill.isSignature@6159 also names the ids
        // Mage_SparkMaster and Rogue_MasterPoisoner) - the fight's ACTIVE set,
        // plus the WeaponSubSkill that BaseSkill.isWeaponSkill@6161 now admits. The four
        // base attacks and the combo finisher are types 0-4 and bank NOTHING,
        // which the capture confirms from the other side: 1,497 presses of the
        // Clawdius combo produced 9 applications, 0.6%, against 0.945-1.000
        // for the actives. A sub-skill's use banks one too - it starts down
        // the same path as a press and runs its onSkillProc (read end to end:
        // the audit's sub-skill entry) - where it is played: a recast at its
        // trigger, a press's shots (its recast uses) below.
        if (stackMult && a.prof.id !== stackMult.skill) {
          stackMult.value = bankAt(t) + 1;
          stackMult.last = t;
        }
        // ...and each of its shots is a use of its own (player B's rows: one
        // stack a shot, in the shot's own millisecond). They are banked at
        // the press: what they spend of a register is the press's already.
        if (shot && stackMult) {
          for (let i = 0; i < shot.perPress; i++) { stackMult.value = bankAt(t) + 1; stackMult.last = t; }
        }
        // A summoner's cast opens (or extends) its window.
        const sum2 = summonState.find((x) => x.sp.from === a.prof.id);
        if (sum2) sum2.until = Math.max(sum2.until, t + sum2.sp.duration);
        // Every ACTIVE cast advances the chain counter; each `every`-th one
        // ARMS the chain. The payoff waits for the next weapon-skill press -
        // the consume site above - which is also when the game raises
        // onMageChainCast; a register without chain-spend semantics keeps the
        // old arm-time behaviour.
        // The counter's own gate is `ctx.skill.isActiveSkill()`
        // (BaseSkill.isActiveSkill@6156: skill types 7, 9 and 17 - weapon,
        // class and signature skills, and NOT the WeaponSubSkill that
        // BaseSkill.isWeaponSkill@6161 now admits).
        if (comboRegs.length && ACTIVE_SKILL_TYPES.has(a.prof.type)) countActiveUse(t);
        // A weapon skill's damage marks the target for the golem's next hit
        // (Magic Burn Mark's onInflictDamage, `dmg.isWeaponSkill`): every
        // damage instance it lands, on the cast's own hit schedule - a storm
        // that ticks for ten seconds marks for ten seconds.
        if (golemBurnDot && weaponSkillIds.has(a.prof.id) && out.damage > 0) {
          const at = (a.prof.hitTimes ?? []).length ? a.prof.hitTimes.map((h) => h.at) : [a.prof.execOffset ?? 0];
          for (const x of at) if (t + x <= fight) golemOwnerEvent({ t: t + x, kind: 'mark' });
        }
        // (The press, written down where the fight is traced: what it dealt
        // itself; how long it held the hero is set where the clock moves.)
        const traced = traceLog ? { t, id: a.via ?? a.prof.id, damage: out.damage, dur: 0 } : null;
        if (traced) traceLog.push(traced);
        a.casts++;
        a.hits = (a.hits ?? 0) + (out.hits ?? 0);
        physicalHits += out.hitsPhysical ?? 0;
        if (ults.length) ultFeed(out.hitsPhysical ?? 0, t);
        damageEvents += out.hits ?? 0;
        if (out.damage > 0) landed(out.hits ?? 0);
        mcFeed(out, 1, t, a.prof.id);
        critEarn(out);
        a.damage += out.damage;
        // (Its first hit fills the gauge after it lands: not banked by a
        // window it opens. A press whose hits are all its throws' lands none
        // of its own - each throw is a context of its own, counted below.)
        if (surge && (out.hits ?? 0) > 0 && !(recastUseOf.get(a.prof.id) ?? []).some((ru) => ru.throwHits)) surgeGain(t);
        splitAdd(a, out);
        a.heal += out.heal;
        a.shield += out.shield;
        if (out.shield > 0) shieldSet(t);
        // THE SECOND SPENDER (`otherSpend`): a Signature press while a counted
        // register's status stands fires one projectile a stack - its
        // onUseSkill, raised at the press - and consumes it. Each projectile
        // is priced off the status's own row, at the state of the press.
        if (a.prof.type === 'SignatureSkill') {
          for (const w of wsRegs) {
            if (!w.r.otherSpend?.prof || w.until === undefined || !w.armed || !(w.until > t) || !(w.stacks > 0)) continue;
            const o = hit(w.r.otherSpend.prof, now);
            const n = w.stacks;
            w.damage += o.damage * n; w.hits += (o.hits ?? 1) * n; w.thrown += n; w.volleys++;
            damageEvents += (o.hits ?? 1) * n;
            if (o.damage > 0) landed((o.hits ?? 1) * n);
            mcFeed(o, n, t);
            critEarn(o, n);
            noteCrits(t, o.magicCrits ?? 0, o.magicCritHits ?? 0, n);
            w.armed = false; w.stacks = 0;
          }
        }
        // A GainAtb effect on the skill itself - Warrior_SurgingForce returns
        // Rage, Mage_RayOfSpark returns a share of MaxSpark - which is authored
        // in ordinary columns and needs the sheet, so it arrives with the cast.
        for (const g of out.gains ?? []) earn(g.atb, g.amount, false);
        feedPools(out, t, a.prof.id);
        // A ground put down, a throw that bounces in one, and what lays a stack
        // of a status that strikes per stack (the blocks above the loop).
        if (groundHosts.has(a.prof.id)) groundPressed(a.prof.id, t);
        if (a.groundBounce) throwOut(a, out, hitAt);
        if (boltSt.length) { boltPressed(a.prof.id, t); boltKnock(a.prof, hitAt); }
        // How many prayers this press finds ready - counted here, before the
        // release below spends them. One prayer can be several riders (one
        // per payload), so they are counted by the row they are released as;
        // and only a rider that HOLDS a charge is one (a prayer's window), not
        // every rider that happens to ride this press.
        const readyRows = a.releases
          ? new Set(triggers.filter((g) => g.on === 'parent' && g.parent === a.prof.id
            && g.window?.charges && t < g.openUntil).map((g) => g.row))
          : null;
        const readyNow = readyRows ? readyRows.size : null;
        for (const g of triggers) if (g.whileUp && g.parent === a.prof.id) g.pressHeld = upUntil(g.whileUp) > t;
        if (readyNow > 0 && releaseGifts.length) prayersReleased(readyNow);
        // (...and the banks it lays, asked of the state as the release found it: before
        // `stateUp`.)
        // (The prayers it starts take the bracket that stands before what
        // the same release puts up: damage.mjs `contextOfStep`.)
        if (readyNow > 0) for (const g of triggers) if (g.on === 'parent' && readyRows.has(g.row)) wentUp(g.prof.id, t);
        if (readyNow > 0 && pbState.length) pbArm(readyNow, t);
        setUp(a.applies, t, readyNow, out.hits ?? 1);
        // (A cast that lays the status making your next swing the finisher,
        // skills.mjs `castSwingOf`, lays it at its hit: `due` until then.)
        for (const x of swRepl) {
          if (!x.r.casts?.includes(a.prof.id) || cancelAt != null && cancelAt < execOffset) continue;
          if (hitAt > t + 1e-9) x.due.push(hitAt); else swArm(x, t);
        }
        if (stRoutes.size) stateUp(a.prof.id, t, readyNow, readyRows, heldAll);
        // (Where its row says the step that lands it plays, else at its hit.)
        ccLand(a.prof.id, hitAt, 1, t, isInstant);
        // ...and a control it lands only where one of a named type already
        // stands at its hit (`ccIfOnFoe`, skills.mjs crowdControlIfOf: Tide
        // Rising Uppercut stuns a slowed target), at the chance one stands
        // then: a window on the foe, a control attempted and a status landed
        // for what counts them - once the cast's own controls are up.
        if (ccIfOnFoe && ccOf) {
          for (const c of ccIfOnFoe.get(a.prof.id) ?? []) {
            const q = Math.round(Math.min(1, ccAt(hitAt)?.types?.[c.ifType] ?? 0) * 1e4) / 1e4;
            const tl = ccIfTally.get(a.prof.id) ?? { presses: 0, landed: 0 };
            tl.presses++;
            ccIfTally.set(a.prof.id, tl);
            if (!(q > 0)) continue;
            tl.landed += q;
            foeEvent('cc-apply', q, hitAt);
            foeApplied(c.status, q, hitAt);
            if (!c.lands) continue;
            const sig = `${c.types.join('+')}@${q}|`;
            const w = { by: a.prof.id, from: hitAt, until: hitAt + c.duration, p: q, types: c.types, status: c.status, sig, sid: ccSigId(sig) };
            ccWins.push(w);
            ccLog.push(w);
            ccStale = true;
          }
        }
        // ...and a window on another skill's cooldown (`cdWindows`): up
        // `delay` after the press, for `duration`, its clock paying from
        // there. Pressed again while it stands, it runs on from where it is
        // to a new end, stacks and clock kept (one status, refreshed).
        for (const cw of cdWindows) {
          if (cw.hostIdx !== pressed) continue;
          const open = t + cw.w.delay, close = open + cw.w.duration;
          const fresh = !(cw.closeAt > open);
          cw.seconds += Math.max(0, Math.min(close, fight) - (fresh ? open : Math.max(open, cw.closeAt)));
          if (fresh) { cw.openAt = open; cw.stacks = 0; }
          cw.closeAt = close;
          cw.opens++;
          if (cw.income) {
            const cur = fresh ? null : timeIncome.find((e) => e.cw === cw);
            if (cur) cur.until = close + 1e-9;
            else timeIncome.push({ g: { atb: cw.income.atb, amount: cw.income.amount, every: cw.income.every }, next: open + cw.income.every, until: close + 1e-9, cw });
          }
        }
        // ...and the windows it opens for a rider. Re-applying before the old
        // one is out refreshes rather than stacks, and a refresh never
        // shortens; the seconds actually covered are kept for the closed-form
        // riders that need an uptime.
        for (const g of triggers) {
          if (!g.window) continue;
          // Three ways a window names its opener: one cast (`from`), a kind
          // of press (`on` - those are opened under this press's riders,
          // further down, not here), or a description of the casts that open
          // it (`opensOn`: from which slot, weapon skills only or not - a
          // prayer's "a skill of your arsenal weapon").
          const o = g.window.opensOn;
          // "A skill of yours lands on an ally" is a HIT of the pressed row
          // that reaches you - a step that hits its caster, or an area whose
          // filter admits the caster - and nothing less: the hook behind it
          // is onInflictHit, which a status a script hands the owner does
          // not raise, and which asks `hit.isSkill` of the row whose step
          // hit, so neither does a heal landed by a STATUS the press put up.
          const lands = o?.allyHit ? a.landsOnCaster : null;
          if (o?.allyHit) {
            if (!lands) continue;
          } else if (o) {
            if (o.combo || o.firesOf || !(o.sources ?? []).includes(a.source)) continue;
            if (o.weaponSkill && !weaponSkillIds.has(a.prof.id)) continue;
          } else if (g.window.on || g.window.from !== a.prof.id) continue;
          // An area that loops lands again on every tick for as long as you
          // stand in it (`landsOnCaster.lasts`), and each landing puts the
          // status back for its full duration - so the window runs to the
          // last tick and the status's own seconds after it. That you stand
          // in your own area for its whole life is ASSUMED (the audit says
          // so): where you stand is not something this fight has.
          // MEASURED 2026-10-13 (Priest at a dummy, fifteen Faithful Winds):
          // Sunlight was refreshed every half second for the lane's ten
          // seconds after each cast and ran out 6.0 s after the last tick -
          // 15.5-16.0 s a cast. What is still not credited is a status a
          // swing SPENDS being put back by the next tick: a counted window
          // (`charges`) is armed once per press, as before.
          // (From where the cast plays its step, not from the press: a swing
          // asks whether the status stands at its own hit, `strikesAt`.)
          const from = t + execOffset;
          const until = from + g.window.duration + (lands?.lasts ?? 0);
          const added = Math.max(0, Math.min(until, fight) - Math.max(from, g.openUntil));
          const was = openNow(g, from);
          g.openSeconds += added;
          g.openUntil = Math.max(g.openUntil, until);
          if (lands) noteLanding(g, a.prof, added);
          // Re-arming REPLACES what was left (the passive removes the status
          // before it adds the new stacks), it does not add to it.
          if (g.window.charges) g.left = g.window.charges;
          prayerReadied(g, t, was);
        }
        // A weapon skill's first hit, while the window stands (Fueled by
        // Anger: `hit.isFirstHit && hit.isWeaponSkill`, at the hit), and its
        // hits for a proc that rolls on them (Slam, build 27062809).
        if (sw && weaponSkillIds.has(a.prof.id) && a.prof.isStatusTick !== true && (out.hits ?? 0) > 0) {
          swFirstHit(t + execOffset);
          swSkillHits(t + execOffset, out.hits);
        }
        applyDots(a.prof.id, t, {
          cast: true,
          weaponSkill: weaponSkillIds.has(a.prof.id),
          // The row its hits are OF, where that is not the pressed one (a
          // throw of its parent's fang: `distinctAsks`).
          dealtBy: a.prof.dealtBy ?? null,
          classSkill: a.prof.type === 'ClassSkill',
          signature: a.prof.type === 'SignatureSkill',
          hits: out.hits ?? 1,
          landings: out.landings ?? null,
          // When each of its hits lands, where the profile schedules one a
          // hit (`tBank`'s stacks land there; an instant cast's are brought
          // forward with its exec).
          hitAt: tBank && (a.prof.hitTimes ?? []).length
            ? a.prof.hitTimes.map((h) => t + h.at - (isInstant ? a.execOffset - execOffset : 0)) : null,
          // Did the cast land a hit of ITS OWN on the enemy? A press whose
          // payload is a status it applies (the status is then the hitting
          // skill, and has no skill type) lands none.
          landed: a.prof.isStatusTick !== true && (out.hits ?? 0) > 0,
          magicCrits: out.magicCrits ?? 0, magicCritHits: out.magicCritHits ?? 0,
          crits: out.crits ?? 0,
          magic: (out.totalMagic ?? 0) > 0,
          // The points this press consumed, for a status rolled on them.
          spent: found ? { [found.atb]: found.held } : null,
        });
        // ...and the RECAST USES this press hands over (`recastUses`, skills.mjs:
        // Void Fangs' Shoot, one per fang it lays and the cast prices). Each
        // is a use of a weapon sub-skill - it pays its Spark or takes the
        // chain, and it is a use for what counts uses (onUseSkill:
        // `subSkillUses`) - played here, after the press that laid them; its
        // damage is the press's own line. It raises no weapon-skill EVENT of
        // its own: that event's consumers are a hit's as often as a use's,
        // and the throw's hit is the press's, already counted with its hits
        // (so a per-use one - a Rogue's Combo Point for the recast - is left
        // out: a floor). When a player throws them is theirs to say: the
        // fight throws them back to back from the press, and the time they
        // hold the hero is the press's (`throwSpan`, in its occupancy); what
        // they spend is taken here at the press, so an arm the press itself
        // sets is taken by the first of them. Each throw is a fresh context
        // whose first hit is the fang's (Spark Surge's gauge).
        for (const ru of recastUseOf.get(a.prof.id) ?? []) {
          for (let k = 0; k < ru.plays; k++) {
            if (subSkillSpend(ru.prof, t)) ru.chains++;
            if (surge && ru.throwHits) surgeGain(t);
            if (cvState.length) cvUse(t);
            ru.fires++;
            subSkillUses++;
          }
        }
        // A window a KIND of press opens, and another kind may close: a status
        // the build's script puts on you when you use a weapon skill and takes
        // off when you use a class skill (or the reverse); or one a passive
        // puts on you with every weapon skill, a counted number of stacks
        // deep, for your next swings to spend. The riders above have already
        // asked - a step played "when the other one is consumed" must find it
        // still up, and one the press itself opens is not worn yet - so the
        // close comes after them, and the open after the close. A close hands
        // back the seconds it cut short.
        {
          const kind = weaponSkillIds.has(a.prof.id) ? 'weapon-skill'
            : a.prof.type === 'ClassSkill' ? 'class-skill' : null;
          if (kind) {
            for (const g of triggers) {
              const w = g.window;
              if (!w?.on) continue;
              if (w.closeOn === kind && t < g.openUntil) {
                g.openSeconds -= Math.max(0, Math.min(g.openUntil, fight) - t);
                g.openUntil = t;
              }
              if (w.on === kind) {
                const until = t + w.duration;
                const was = openNow(g, t);
                g.openSeconds += Math.max(0, Math.min(until, fight) - Math.max(t, g.openUntil));
                g.openUntil = Math.max(g.openUntil, until);
                // Re-arming REPLACES what was left (the passive removes the
                // status before it adds the new stacks), it does not add to it.
                if (w.charges) g.left = w.charges;
                prayerReadied(g, t, was);
              }
            }
          }
        }
        // A register armed by an ACTIVE cast rather than the finisher -
        // Mage_Blink_M3's "your next [WeaponSkill]" is the shape.
        // ...or by ANY cast that applies the status its armer listens for:
        // Domination's onTryAddStatus arms on a Stun attempt, whoever makes
        // it. The arm lands with the cast's hits, after this press's own
        // onSkillProc has run, so a stunning weapon skill arms the NEXT one
        // and never itself - which is why the spend above comes first.
        armWs(a.prof.id, false, t, out.landings ?? out.hits ?? 1);
        if (a.via) armWs(a.via, false, t, out.landings ?? out.hits ?? 1);
        // The object bank hears the press (`bkPress`).
        if (bk) bkPress(String(a.via ?? a.prof.id).split('#')[0], t);
        if (awayFrom) awayLoad(awayFrom, t);
        // A RECORDED PRESS INSIDE THIS CAST. A cast stands until its span
        // is done unless the next use interrupts it: Skill.canInterruptOnUse
        // (ops 27-80) lets a row authoring `interruptStyle` All stop any
        // skill, AllButSelf any but itself - and the game's hero was
        // interrupted wherever the recorded press of such a skill falls
        // inside the cast. So a replayed cast ends at that press, where the
        // press comes after the cast's last hit (its damage stands as
        // priced) and the pressed skill is ready then (a press the fight
        // will refuse leaves the hero in the cast). MEASURED on Emsey's
        // public Crabgantua window of 2026-11-29 (v16 boot 1): 81 Void
        // Fangs throws were cut by Infernal Plunge 0.21-0.29 s in, 48
        // Plunges by the Finisher 0.31-0.41 s in and 21 Finishers by the
        // Plunge 0.37-0.49 s in, where the model held each to its 0.32,
        // 0.43 and 0.55 s; the hold put her chain behind the game's, and a
        // Demonic Bite the Plunge cut after its hit in game was cut before
        // it, so its Chaos Mark was never laid and the Plunge after it was
        // refused.
        let end = t + occupancy;
        if (cancelAt != null) {
          end = t + cancelAt;
          policy.cut?.(movedAt != null ? 'moved' : 'cancel', a.prof.id, cancelAt);
        } else if (policy?.peek && !(a.throwTime > 0)) {
          const nx = policy.peek();
          const j = nx && nx.t > t + 0.05 && nx.t < end - 1e-9 ? actives.findIndex((x) => x.prof.id === nx.id || x.via === nx.id) : -1;
          const by = j >= 0 ? actives[j] : null;
          const style = by?.prof.interrupts ?? null;
          const kindOf = (x) => x.via ?? x.prof.id;
          if ((style === 'All' || (style === 'AllButSelf' && kindOf(by) !== kindOf(a)))
            && (state[j].charges > 0 || state[j].nextCharge <= nx.t + 1e-9)) {
            const lastHit = Math.max(execOffset, ...(a.prof.hitTimes ?? []).map((h) => h.at ?? execOffset));
            if (nx.t - t >= lastHit - 1e-9) {
              end = nx.t;
              policy.cut?.('cast', a.prof.id, nx.t - t);
            }
          }
        }
        if (traced) traced.dur = end - t;
        tickTo(end); advanceIncome(end);
        busy += end - t;
        t = end;
        continue;
      }

      // ONE CUMULATIVE CLOCK, from the END of the last completed basic to the
      // START of the next. `ent.Hero.getNextAttackSkill@7811` ops 41-52 test
      // the last used basic's stopTime against ComboWindow when the next
      // attack is requested (the accepted build held the same test in a
      // function of its own, since removed, and reset a counter from
      // Hero.update, which no longer holds any chain logic). It is
      // a single timestamp, never refreshed on a skill's end, so casts,
      // idle, and RUNS of short casts all break the chain by the same measure.
      // The model used to ask two separate questions - is THIS cast longer than
      // the window, did I stand still longer than the window - and neither sees
      // two 0.4s Rage Strikes back to back, which break the chain in game.
      //
      // The v2 capture predicts 52/52 basic-chain casts on this rule. Literal
      // start-to-start scores 18/52; a banked finisher scores 50/52 and both
      // its misses are mid-chain links surviving casts, which banking cannot
      // produce. The anchor is the double-Rage-Strike reset: a basic pressed
      // 13ms after the second one ended still reset, because 854ms had passed
      // since the last BASIC's end. Measured bracket [597, 854)ms contains the
      // authored 600.
      if (chainResets && t - lastSwingEnd > comboWindow) chainIndex = 0;
      if (finisherNow(t)) chainIndex = comboLink;

      // Nothing to press: swing. One step of the chain at a time, so the combo
      // finisher only ever lands after the swings that lead to it.
      // `holdChain`: the fight is one in which the chain was never swung (a
      // recorded window of presses with nothing between them). It stands
      // still between casts exactly as a build with no weapon does below.
      // ...and a recorded schedule says when its sitting's first skill state
      // opened (`policy.opensAt`): the hero stood there until then.
      const notOpen = policy?.opensAt ? t < policy.opensAt() - 1e-9 : false;
      // ...and where it says when the hero swung (`policy.swingsAt`, a
      // recorded window's own swings): between them the hero stood, walked
      // or dodged, and the chain is not swung (`policy.nextSwingAt` says
      // when it may be again).
      // ...or, where it says WHICH link the hero swung at each of them
      // (`policy.nextSwing`, verify.mjs linkGate), the chain swings that link,
      // once, started so its hit lands where the recorded one did: the chain
      // goes where the game's went, a reset or a finisher included, and a
      // link the game did not swing is not swung.
      let recSwing = null, recWake = null;
      if (policy?.nextSwing && chain.length && !holdChain && !notOpen) {
        for (;;) {
          const rec = policy.nextSwing(t);
          if (!rec) break;
          const k = chain.findIndex((l) => l.prof.id === rec.id);
          if (k < 0) { policy.swingTaken(); continue; }
          const lead = Math.min(chain[k].prof.execOffset ?? 0, chain[k].occupancy);
          if (t + lead < rec.at - 0.1) { recWake = rec.at - 0.1 - lead + 1e-6; break; }
          chainIndex += (k - (chainIndex % chain.length) + chain.length) % chain.length;
          recSwing = rec;
          break;
        }
      }
      // (...and a recorded swing whose hit lies past the next recorded press
      // was swung after that press: `swingsAt`'s `before`.)
      const noSwing = policy?.nextSwing ? !recSwing : policy?.swingsAt ? !policy.swingsAt(t, policy.nextAt ? policy.nextAt(t) : Infinity) : false;
      const link = chain.length && !holdChain && !notOpen && !noSwing ? chain[chainIndex % chain.length] : null;
      if (!link || t + link.occupancy > fight) {
        // No filler, or no room for the next swing: stand there until the next
        // cooldown comes back, and let the statuses keep ticking. Breaking out
        // here instead would end the fight early and divide the damage by a
        // shorter clock - which is how a build with NO MAIN-HAND WEAPON came
        // out ahead of one holding a sword.
        let next = fight;
        for (let i = 0; i < actives.length; i++) {
          // (A use of several comes back when the one before it is behind it.)
          if (state[i].charges > 0 && actives[i].recast?.uses > 1 && state[i].useAt > t && state[i].useAt < next
            && state[i].useAt < state[i].openUntil) next = state[i].useAt;
          if (state[i].charges > 0) continue;
          if (state[i].nextCharge > t && state[i].nextCharge < next) next = state[i].nextCharge;
        }
        // A cast blocked only by its POOL comes back when income does, not
        // when a timer does. A pool-gated skill never spends a charge, so the
        // scan above never wakes for it - and a build with no filler slept to
        // the bell on a full bank of Rage income. Wake at the next time-income
        // event and re-ask; each step is strictly forward, so this cannot spin.
        // (...and so does a spender held for its points inside a window.)
        // (A play that holds nothing notes a pause it slept through where a
        // play that holds would have woken: `holdSeen.woke`.)
        if (holdSeen && !(holdSpender > 0) && !holdSeen.woke && timeIncome.length
          && !actives.some((a, i) => state[i].charges > 0 && t + a.occupancy <= fight && !canPay(a.prof))
          && actives.some((a, i) => state[i].charges > 0 && t + a.occupancy <= fight && holdable.has(i) && windowAnswer(i, t) != null)) {
          holdSeen.woke = true;
        }
        if (timeIncome.length && actives.some((a, i) => state[i].charges > 0
          && t + a.occupancy <= fight && (!canPay(a.prof) || (holdSpender > 0 && holdable.has(i) && windowAnswer(i, t) != null)))) {
          for (const e of timeIncome) if (e.next > t && e.next < next) next = e.next;
        }
        // An authored order that is a SCHEDULE says when it next wants to be
        // asked (`policy.nextAt`): with nothing to swing and every cooldown
        // already back, nothing above wakes the fight before the bell, and a
        // recorded press sequence replayed over a held chain pressed nothing
        // at all (0 of 4 on the 2026-10-13 Mage's first block of lone
        // presses).
        if (policy?.nextAt) {
          const want = policy.nextAt(t);
          if (want > t && want < next) next = want;
        }
        if (notOpen) {
          const opens = policy.opensAt();
          if (opens > t && opens < next) next = opens;
        }
        if (noSwing && policy.nextSwingAt) {
          const swings = policy.nextSwingAt(t);
          if (swings > t && swings < next) next = swings;
        }
        if (recWake > t && recWake < next) next = recWake;
        // ...and a charge dump waiting for its first charge comes back when
        // the combat timer banks one, not when a cooldown does: its charge
        // was never spent, so the scan above does not see it either.
        if (chargeBank && chargeBank.timerPeriod > 0 && chargeBank.value < 1 && !chargeBank.plus) {
          const due = t + (1 - chargeBank.value) * chargeBank.timerPeriod + 1e-9;
          if (due > t && due < next) next = due;
        }
        if (!(next > t)) next = fight;
        const stood = next - t;
        tickTo(next); advanceIncome(next);
        t = next;
        continue;
      }
      // (The recorded link this one is: taken.)
      if (recSwing) policy.swingTaken();
      // A RECORDED PRESS INSIDE THIS SWING. The fight presses between swings,
      // which is the game's own rule for a skill that interrupts nothing: its
      // use waits for the running skill to end. A skill whose row authors
      // `props.interruptStyle` starts at once and stops the swing where it is
      // (`prof.interrupts`, damage.mjs: Skill.canInterruptOnUse@9638 - any of
      // its three cases interrupts a base attack), and a step the swing had
      // not started yet is never started. So when the order is a recorded
      // schedule (`policy.peek`) and its next press is such a skill, due after
      // this swing starts and before it ends:
      //   * before the swing's damage step starts (the row's exec step,
      //     `execOffset`: the first of its steps that executes it), the swing
      //     deals nothing and raises nothing. The chain is still ON this link
      //     - getNextAttackSkill@7811 ops 12-40 take the basic with the latest
      //     skillLastUse whose hit was reached - and the ComboWindow clock,
      //     which runs from the last basic's stop, is not touched;
      //   * after it, the hit stands as it was priced and the swing ends at
      //     the press: the chain advances and the clock runs from there.
      // MEASURED 2026-10-13 (Rogue, 48 rotation segments): 480 chain links
      // closed by a cast's Skill state; "cut before the link's authored
      // step delay - 110 / 230 / 410 / 165 / 400 ms - means no damage row"
      // holds on 461 of them (463 with 10 ms allowed), and 600 ms from the
      // stop of the last basic whose hit landed predicts which link plays
      // next on 3,114 of 3,145 starts. The model's own rotation is not given
      // this: it presses between swings (bench audit says what that assumes).
      let cutAt = null;
      if (policy?.peek) {
        const nx = policy.peek();
        if (nx && nx.t > t + 0.05 && nx.t < t + link.occupancy - 1e-9
          && actives.some((a) => (a.prof.id === nx.id || a.via === nx.id) && a.prof.interrupts)) {
          if (nx.t < t + Math.min(link.prof.execOffset ?? 0, link.occupancy) - 1e-9) {
            // Stopped before its hit: nothing landed, nothing was raised.
            policy.cut?.('voided', link.prof.id, nx.t - t);
            link.voided = (link.voided ?? 0) + 1;
            voidedTime += nx.t - t;
            tickTo(nx.t); advanceIncome(nx.t);
            t = nx.t;
            continue;
          }
          cutAt = nx.t;
          policy.cut?.('kept', link.prof.id, nx.t - t);
        }
      }
      // (A swing made at another unit: the hero's side alone, `awayBag`.)
      const awaySwing = policy?.swingAway?.(t) ? awayBag(policy.swingAwayUnit?.(t) ?? null, t) : null;
      chainIndex++;
      if (link.prof.isCombo) {
        combos++;
        for (const x of swRepl) if (swFull(x, t)) { x.stacks = 0; x.until = -Infinity; x.spent++; }
      } else swings++;
      // The object bank hears the link's use first: the finisher's throw
      // lands before its own hit (`bkLink`), and what orbits rides it.
      const bkAdd = bk ? bkLink(t, link.prof.isCombo === true) : 0;
      // The golem hears the use: every link is an attack
      // (BaseSkillAccess.get_isAttack@48152), the finisher a final combo.
      golemOwnerEvent({ t, combo: link.prof.isCombo === true });
      // The crowd control on the foe as the swing's hit finds it.
      const linkHitAt = t + Math.min(link.prof.execOffset ?? 0, link.occupancy);
      const linkState = ccOf ? ccState(now, ccAt(linkHitAt)) : now;
      ccCount(link.prof.id, linkState.cc);
      // (A counted register's per-hit roll rides each hit the link lands on
      // its target: one a Damage effect of its row.)
      armWs(link.prof.id, link.prof.isCombo === true, t,
        (link.prof.effects ?? []).reduce((n, e) => n + (e.kind === 'Damage' ? (e.hits ?? 1) : 0), 0));
      // The finisher arms every register the build carries. `BaseSkill.isFinalAttack@6154`
      // is `inf.type == 4` (AttackCombo), which is exactly `isCombo` here.
      if (link.prof.isCombo && emp.size) armAll();
      // The finisher's first hit banks a charge where the dump's script says so.
      if (link.prof.isCombo && chargeBank?.comboFed > 0) {
        chargeBank.value = Math.min(chargeBank.cap, chargeBank.value + chargeBank.comboFed);
      }
      // ...and the sphere bank's Tide, by its own amount (Aquatic Embrace's
      // onFirstHit: one, two from rank 2 - the 2026-10-13 rows step by 2).
      if (sphereSt?.combo && link.prof.id === sphereSt.combo.id) {
        sphereSt.tideNow = Math.min(sphereSt.tideCap, tideAt(t) + sphereSt.combo.amount);
      }
      // ...and its rank-3 roll lays a sphere of the bank's own (`comboSphere`),
      // on its use, at the chance the roll is.
      if (sphereSt?.comboSphere && link.prof.id === sphereSt.comboSphere.id) {
        const n = rand ? (rand() < sphereSt.comboSphere.chance ? 1 : 0) : sphereSt.comboSphere.chance;
        if (n > 0) { sphereSt.lying.push({ n, until: t + sphereSt.life }); sphereSt.comboSpheres += n; }
      }
      // The finisher's flat Spark cost. The chain is NOT gated on it - a Mage
      // with an empty pool keeps swinging, which is what the game does - but
      // the spend is real, and on a naked Mage it is the spend that drives the
      // gauge: five finishers take a full 100 to 50, and 50 is not strictly
      // above the threshold.
      if (link.prof.isCombo && gauge?.finisherCost > 0) spendAndGauge(gauge.finisherCost, t);
      // Chain Strike: +dmgMult on BASE attacks while the Chaincast status is
      // up - and the game's gate is `hit.skill.isBaseAttack()`
      // (Mage_Talent_ChainStrike.onInflictDamageEval@45453 op 3), which is
      // BaseSkill.isBaseAttack@6153: skill types 0-3 OR type 4, so the combo
      // finisher is INCLUDED (BaseSkill.isBasicAttack@6152 is the 0-3 one). The status
      // the script tests is the chain arm itself, so it is read through the
      // same window as every other use of the arm - an arm that has expired
      // unspent buffs nothing.
      //
      // `hit.dmgMult +=` joins the one additive bracket every dmgMult rider
      // shares, so the swing is RE-PRICED with the amount in that bracket
      // rather than multiplied afterwards.
      // The same shape gated on a window the talents open (`swSpec`: Flurry
      // of Fury's `hasStatus(owner, <Enraged>)`) is paid while it stands at
      // the swing's hit.
      const cs = rotation.chainStrike;
      const struck = !!cs && (cs.finisher || !link.prof.isCombo)
        && (comboRegs.some((r) => r.chainSpend?.status === cs.status && chainUp(r, t))
          || (cs.status === swSpec?.status && swUp(linkHitAt)));
      // The finisher's USE (onSkillProc isFinalAttack, before its hits): it
      // stretches the window, and spends the banks a named cast armed - into
      // the same bracket as the rest (`finisherBanks`).
      let fbAdd = 0;
      if (link.prof.isCombo) {
        if (sw) swExtend(t, 'combo');
        if (fbState.length) fbAdd = fbSpend(t);
        if (pbState.length) fbAdd += pbSpend('combo', t);
      }
      // A COMBO BANK is the same kind of write one hook earlier. Improved
      // Mixture's status reads `onSkillProc(ctx) { if
      // (ctx.skill.isFinalAttack()) { ctx.dmgMult *= (1 + vars.damage *
      // stacks); stop(); } }` - raised once per use, before the finisher's
      // hits exist (tryConsumeCharge@9631). ctx.dmgMult starts at 1
      // ($BaseSkillContext.__constructor__@5233 ops 24-25), so the `*=`
      // leaves 1 + x * stacks there; every hit of the cast then copies it
      // ($ScriptHitData.__constructor__@6318 op 10 -> $BaseSkillContext.copy@5232 ops 4-5) and
      // the hook riders `+=` into the same scalar. So the bank is +x * stacks
      // INSIDE the additive bracket, on every hit and every target of the
      // finisher - not a multiplier on the finished cast. The spend clears
      // it; the finisher's own dose lands with its hit, after this, and
      // banks toward the next one.
      let bankAdd = 0;
      if (comboBank && link.prof.isCombo) {
        const k = Math.min(comboBank.cap, comboBank.value);
        bankAdd = comboBank.per * k;
        comboBank.spent += k;
        comboBank.combos++;
        comboBank.value = 0;
      }
      // ...and the finisher's mark, spent by the first hit that finds it:
      // the same additive bracket, on ONE hit of the finisher, so the amount
      // is spread over the hits the finisher lands.
      let markAdd = 0;
      if (link.prof.isCombo && comboMark && t <= comboMark.until) {
        const plain = hit(link.prof, linkState);
        if ((plain.hits ?? 0) > 0) {
          markAdd = comboMark.r.amount / Math.max(1, plain.hits);
          comboMark.until = -Infinity;
          comboMark.fires++;
        }
      }
      const tyS = typedRiders(link.prof, t);
      // A COOLDOWN-GATED PASSIVE that also writes the finisher's context
      // (`gateComboAdd`, Resilience of the Unkillable Demon King): the
      // finisher pressed while it is off cooldown takes the amount in the
      // same bracket, and that same finisher's hit then spends the cooldown
      // (the trigger loop below). One script, however many lines it plays -
      // the passive and its Heal step are two riders with one gate - so the
      // amount is taken once per host.
      let gateAdd = 0;
      if (link.prof.isCombo) {
        const hosts = new Set();
        for (const g of triggers) {
          if (!(g.gateComboAdd > 0) || !(g.gate > 0) || t < g.nextReady) continue;
          const host = String(g.prof.id).split('#')[0];
          if (hosts.has(host)) continue;
          hosts.add(host);
          gateAdd += g.gateComboAdd;
        }
      }
      // ...and what a companion of the window writes on every link while it
      // stands at the swing's hit (`swSwing`: One-handed Master's crit chance
      // on attacks and finishers), into the same two fields.
      let swCrit = 0, swAdd = 0;
      if (swSwing.length && swUp(linkHitAt)) {
        for (const r of swSwing) {
          if (!(link.prof.isCombo ? r.attacks || r.combos : r.attacks)) continue;
          if (r.field === 'critChance') swCrit += r.amount; else swAdd += r.amount;
        }
      }
      // Chain Strike, the bank, the mark, the gate and the typed riders are
      // all `+=` into the one scalar, so they are one sum and one re-pricing.
      const swingAdd = (struck ? cs.amount : 0) + bankAdd + markAdd + gateAdd + tyS.add + fbAdd + swAdd + bkAdd;
      const swingCrit = tyS.critAdd + swCrit;
      // (A finisher made a certain crit while a charge an attack spends
      // stands: Circle of Cold under Ice-infused Blades, `acSt`.)
      const acCrit = acSt.length > 0 && acSt.some((x) => x.stacks > 0 && x.b.crits?.includes(link.prof.id));
      let swingOut = swingAdd || swingCrit || tyS.critAddBy || acCrit
        ? hit(link.prof, linkState, swingCrit || tyS.critAddBy
          ? { add: swingAdd, critAdd: swingCrit, ...(tyS.critAddBy ? { critAddBy: tyS.critAddBy } : {}), ...(acCrit ? { crit: true } : {}) }
          : { add: swingAdd, ...(acCrit ? { crit: true } : {}) })
        : hit(link.prof, linkState);
      if (acCrit) for (const x of acSt) if (x.b.crits?.includes(link.prof.id)) x.crits++;
      // The combo registers spend HERE: the finisher's own cast is the
      // consumer (onUseSkill isFinalAttack -> critChance += 1, consume). Same
      // expectation blend the active-cast registers use, cleared either way.
      if (link.prof.isCombo && comboRegs.length) {
        for (const r of comboRegs) {
          if (r.p > 0 && swingOut.critRoll) {
            const cr = swingOut.critRoll;
            const forced = cr.fixed + cr.base * cr.cd;
            swingOut = {
              ...swingOut,
              damage: swingOut.damage * (1 - r.p) + forced * r.p,
              critRoll: { ...cr, p: r.p + (1 - r.p) * cr.p },
            };
          }
          r.p = 0;
        }
      }
      // WeaponAttack_RandomRange: observed in play as a symmetric ~±10% on
      // WeaponPower-scaled swings (19-24, 78-95 around their means) - and as
      // NOTHING on the Strength-scaled combo finisher, which read a constant
      // 133 every time. So the roll rides the plain swings only; the
      // deterministic fight keeps the mean either way.
      const roll = rand && swingVariance > 0 && !link.prof.isCombo
        ? 1 + (rand() * 2 - 1) * swingVariance : 1;
      link.hits = (link.hits ?? 0) + (swingOut.hits ?? 0);
      // Its damage instances, for the window's proc.
      if (sw) swAttackHits(linkHitAt, swingOut.hits ?? 0);
      physicalHits += swingOut.hitsPhysical ?? 0;
      if (ults.length) ultFeed(swingOut.hitsPhysical ?? 0, t);
      damageEvents += swingOut.hits ?? 0;
      if (swingOut.damage > 0) landed(swingOut.hits ?? 0);
      mcFeed(swingOut, 1, t, link.prof.id);
      critEarn(swingOut);
      link.fires = (link.fires ?? 0) + 1;
      link.damage = (link.damage ?? 0) + swingOut.damage * roll;
      if (surge && (swingOut.hits ?? 0) > 0) surgeGain(t);
      splitAdd(link, swingOut, 1, roll);
      link.heal = (link.heal ?? 0) + swingOut.heal * roll;
      link.shield = (link.shield ?? 0) + swingOut.shield * roll;
      feedPools(swingOut, t, link.prof.id, roll);
      // THE SHARE OF ITS BOLTS' DAMAGE the finisher deals the enemies around
      // (`castShares`, skills.mjs castShareOf: Castigate's Splash): hits of
      // the same cast, so what its context took rides them again, on the
      // finisher's own line - and each sets off what a finisher's hit does,
      // so the event below counts them and what they dealt.
      let splash = null;
      const share = castShareBy.get(link.prof.id);
      if (share && swingOut.damage > 0) {
        const o = hit(share.prof, linkState, swingAdd || swingCrit ? { add: swingAdd, critAdd: swingCrit } : undefined);
        if (o.damage > 0) {
          const k = share.share * swingOut.damage * roll;
          splash = {
            ...o, damage: o.damage * k, singleTargetDamage: (o.singleTargetDamage ?? 0) * k,
            ...(o.critRoll ? { critRoll: { ...o.critRoll, fixed: (o.critRoll.fixed ?? 0) * k, base: (o.critRoll.base ?? 0) * k } } : {}),
          };
          link.hits += splash.hits ?? 0;
          link.damage += splash.damage;
          damageEvents += splash.hits ?? 0;
          landed(splash.hits ?? 0);
          mcFeed(splash, 1, t, link.prof.id);
          critEarn(splash);
          splitAdd(link, splash);
          shareOut.damage += splash.damage; shareOut.hits += splash.hits ?? 0; shareOut.casts++;
        }
      }
      if (boltSt.length) { boltKnock(link.prof, linkHitAt); if (link.prof.isCombo) boltCombo(link.prof.id, linkHitAt); }
      setUp(link.applies, t, null, swingOut.hits ?? 1);
      ccLand(link.prof.id, linkHitAt, 1, t);
      applyDots(link.prof.id, t, {
        attack: !link.prof.isCombo, combo: link.prof.isCombo, hits: (swingOut.hits ?? 1) + (splash?.hits ?? 0),
        strikesAt: linkHitAt,
        landings: swingOut.landings != null ? swingOut.landings + (splash?.hits ?? 0) : null,
        ctxAdd: gateAdd,
        landed: (swingOut.hits ?? 0) > 0,
        magicCrits: swingOut.magicCrits ?? 0, magicCritHits: swingOut.magicCritHits ?? 0,
        // What the swing dealt, for a chain its hits set off (`g.chain`).
        swingDamage: swingOut.damage * roll + (splash?.damage ?? 0),
      });
      if (shardSt.length && link.prof.isCombo && (swingOut.hits ?? 0) > 0) shardFire(link.prof.id, linkState, struck ? cs.amount : 0);
      // ...and each of its damage instances spends a charge an attack spends.
      if (acSt.length && (swingOut.hits ?? 0) > 0) acSpend(linkState, swingOut.hits, linkHitAt);
      // ...and a gate this swing shortens (`gateRelief`): once per swing, the
      // critical amount at the swing's own crit chance. After the trigger
      // loop, because the script tests its cooldown before it reduces it -
      // and never on the swing that has just spent it, whose reduceCooldown
      // ran while there was no cooldown to reduce.
      if ((swingOut.hits ?? 0) > 0) {
        for (const g of triggers) {
          if (!g.gateRelief || !(g.gate > 0) || g.spentAt === t || !(t < g.nextReady)) continue;
          g.nextReady -= g.gateRelief.perSwing + g.gateRelief.perCrit * (swingOut.critRoll?.p ?? critChance);
        }
      }
      // (A swing a recorded press cut short after its hit ends at the press.)
      if (awaySwing) awayLoad(awaySwing, t);
      const end = cutAt ?? t + link.occupancy;
      if (traceLog) traceLog.push({ t, id: link.prof.id, damage: swingOut.damage * roll + (splash?.damage ?? 0), dur: end - t });
      tickTo(end); advanceIncome(end);
      fillerTime += end - t;
      t = end;
      lastSwingEnd = end;
    }
    tickTo(fight); advanceIncome(fight);
    if (surge) surgeSettle(fight, true);

    // The pool dots settle at the end, on what their ticks actually PAID
    // before the bell - the un-ticked tail is dropped, which is what a damage
    // meter would report. Over a fight many times the status's own duration
    // that tail is a fraction of a percent; over a short one it is not, and
    // crediting it in full read a 3-second fight four ticks rich. The
    // multiplier is per dot: a Hemorage-scoped talent covers Hemorrhage and
    // Infused Wound, not Bonethrow's plain Bleed.
    for (const p of poolDots) {
      const scale = poolScale?.get(p.status) ?? { mult: poolMultiplier, healShare: poolHealShare };
      // What it paid at the DamageModifier standing at each tick and the
      // context it went up in (`paidLive`, see feedPools and the pool
      // ticks), which the averaged stages in `scale` are the ratio of.
      const settled = p.tick > 0 ? p.paidLive : p.fedLive;
      p.damage = settled * p.pool.fraction * scale.mult;
      // A share of what the bleed dealt, handed back as healing (Bloodfeast).
      p.heal = p.damage * scale.healShare;
    }

    // --- summons whose window opens on a PROC, not on a press ---------------
    //
    // A cast-hosted summon is scheduled by the cast above. One whose step is
    // `on: Code` has no press to hang off - a script plays it - so its worth is
    // closed form, the way every other rate this fight cannot enact is.
    //
    //   * `damageEvent`. A counter status stacked by a roll on every damage
    //     instance, summoning at its cap and then spending the lot. The counter
    //     REFRESHES rather than ageing per stack, so a gap longer than its own
    //     duration loses the WHOLE climb: reaching `stacks` needs `stacks - 1`
    //     consecutive procs inside `window`, which is the classic wait for a
    //     run of successes, E = (1 - q^r) / (q^r (1 - q)) with
    //     q = 1 - e^(-rho x window). At a high event rate q -> 1 and E -> r, so
    //     it collapses to "one per `stacks` procs" exactly where that is the
    //     right answer, and stretches where the counter really does time out -
    //     which is the difference between a bee every 24 seconds and a bee
    //     never, for a build whose damage is spread thin.
    //   * `weaponSkillCast`. A roll per qualifying press, counted off the
    //     fight's own weapon-skill casts.
    //
    // `floor` on the count is the same cold-start convention the stack procs
    // keep: a climb still unfinished at the bell summons nothing, and stacks
    // nobody spent are not damage.
    const dotTicks = dots.reduce((s2, d) => s2 + (d.ticks ?? 0), 0)
      + poolDots.reduce((s2, d) => s2 + (d.ticks ?? 0), 0);
    for (const s2 of summonState) {
      const tr = s2.sp.trigger;
      if (!tr || tr.on === 'cast') continue;
      // How many swings `n` summons land, over the fight.
      const swingsOf = (n) => {
        if (!(n > 0)) return 0;
        // Summoning one more can extend the ones already out - Pocket Hive's
        // rank-3 clause. Over a pet's life it gains `extend` per summon landing
        // inside it, so D' = D + extend x D'/T: the same closed form the
        // self-extending buffs use, and it only bites when pets actually overlap.
        const gap = fight / n;
        const life = s2.sp.extend > 0 && gap > s2.sp.extend
          ? s2.sp.duration / (1 - s2.sp.extend / gap)
          : s2.sp.duration;
        let petSeconds = n * life;
        // A concurrent cap the step declares: a second pet replaces the first
        // rather than doubling the line.
        if (s2.sp.limit > 0) petSeconds = Math.min(petSeconds, s2.sp.limit * fight);
        return petSeconds * s2.sp.count / s2.sp.period;
      };
      let fires = 0;
      if (tr.on === 'damageEvent') {
        // Every stack the build authors, not only the rolled ones: an
        // unguarded per-cast feed arrives on that skill's own clock.
        let fed = 0;
        for (const f of tr.feeds ?? []) {
          let casts = 0;
          for (const a of actives) if (a.prof.id === f.from) casts += a.casts ?? 0;
          for (const link of chain) if (link.prof.id === f.from) casts += link.fires ?? 0;
          for (const g of triggers) if (g.prof?.id === f.from) casts += g.fires ?? 0;
          fed += casts * f.amount;
        }
        const firesAt = (events) => {
          const rho = (events * tr.chance + fed) / fight;
          const r = Math.max(1, tr.stacks - 1);
          const q = tr.window > 0 ? 1 - Math.exp(-rho * tr.window) : 1;
          const runs = q > 1 - 1e-9 ? r : (1 - q ** r) / (q ** r * (1 - q));
          return Math.floor((fight * rho) / (1 + runs));
        };
        fires = firesAt(damageEvents + dotTicks);
        // THE SUMMONS FEED THE COUNTER TOO, where the script says so: an
        // `onProxyDamage` that runs the same roll rolls it on every damage
        // event a summon of the owner lands - this pet's own swings and any
        // other summoner's in the build (the hook names no unit). The pets'
        // swings depend on the fires and the fires on the swings, so it is a
        // fixed point; each pet adds well under one stack-cap of rolls over
        // its life, so it converges in a few rounds and the loop is bounded
        // anyway. `floor` each round, like the count it corrects.
        //
        // UNMEASURED on this build: the hook's post-damage dispatcher is not
        // in the client, so one roll per pet damage event is the script's
        // reading, not a read of the caller - the plan says so on the line.
        if (tr.alsoOnProxy) {
          const others = summonState.reduce((s3, o) => s3 + (o === s2 ? 0 : o.hits), 0);
          for (let round = 0; round < 12; round++) {
            const next = firesAt(damageEvents + dotTicks + others + swingsOf(fires));
            if (next === fires) break;
            fires = next;
          }
        }
      } else if (tr.on === 'weaponSkillCast') {
        // ...the sub-skill uses the fight raised included.
        let casts = subSkillUses;
        for (const a of actives) if (weaponSkillIds.has(a.prof.id)) casts += a.casts ?? 0;
        fires = Math.floor(casts * tr.chance);
      }
      s2.fires = fires;
      if (!(fires > 0)) continue;
      const petSwings = swingsOf(fires);
      s2.hits += petSwings;
      s2.damage += petSwings * s2.out.damage;
      if (chargeBank && chargeBank.petFed) {
        chargeBank.value = Math.min(chargeBank.cap, chargeBank.value + petSwings);
      }
    }

    // A windowed rider's PROXY half: the same step on every hit a summon of
    // the owner lands while the window is open. The pets' swings are settled
    // just above (some of them in closed form), so this is closed form too:
    // every summon swing of the fight, at the share of the fight the window
    // covered. That treats the two as independent - a summon window and a
    // rider window that the rotation lines up on purpose would do better -
    // and it rests on one onProxyDamage per summon damage event, which this
    // client cannot show (see the audit).
    // (Priced after the fight: at the mean count of every stack it counted.)
    const meanState = meanStackState(selfStacks.map((ss) => { stackSync(ss, fight); return ss.area / fight; }));
    for (const g of triggers) {
      if (!g.proxy || !g.window) continue;
      const fires = summonState.reduce((s3, o) => s3 + o.hits, 0) * Math.min(1, g.openSeconds / fight);
      if (!(fires > 0)) continue;
      const out = hit(g.prof, meanState);
      g.fires += fires;
      g.damage += out.damage * fires;
      splitAdd(g, out, fires);
      g.heal += out.heal * fires;
      g.shield += out.shield * fires;
    }

    // The denominator is the FIGHT, not the moment the last cast happened - a
    // damage meter divides by the clock, and so must this.
    advanceSummons(fight);
    // A pet's swing is priced once for the whole fight, off the owner's sheet,
    // and that sheet holds a counted stack at the mean the fight held it at,
    // not at its cap (whether a pet takes its owner's state of the moment is
    // not readable; the mean is what the averaged sheet holds as well).
    if (meanState !== bare) {
      for (const s2 of summonState) {
        const o = petOut(s2.sp, meanState);
        if (s2.out.damage > 0) s2.damage *= o.damage / s2.out.damage;
        s2.out = o;
      }
    }
    // ONCE A LIFE. An instantiated area lands a spawn hit as it goes down and
    // then one hit a tick (damage.mjs `hitsOf`), and a status's area goes
    // down when the STATUS does: a re-application that finds it up refreshes
    // it and plays no step. So the spawn hit comes once a life, where the
    // tick price (`dotOutput`: the whole status over the ticks its duration
    // holds) pays it once every duration's worth of ticks. MEASURED on build
    // 26954612 (Emsai's dummy rows of 2026-11-28): Bitter Cold, refreshed by
    // every weapon skill, landed its 125 ticks one a second across 60-odd
    // refreshes, a hit at each of its two applications and none at any
    // refresh. A status that lives out each duration is paid as before:
    // Chaotic Flames, seven hits a six-second life, is so on nearly every
    // press of Emsey's Crabgantua window (its 2035 hits read +4.3% where they
    // read +4.5%, on the few presses that found it up). The share is the spawn
    // hit's part of the priced status (castOutput `spawnShare`), at this
    // run's own lives and ticks.
    for (const d of dots) {
      const sShare = d.out?.spawnShare ?? 0;
      if (!(sShare > 0) || !(d.ticks > 0) || !Number.isFinite(d.duration) || !(d.tick > 0)) continue;
      const perLife = Math.max(1, Math.floor(d.duration / d.tick + 1e-9));
      const r = (d.lives ?? 0) * perLife / d.ticks;
      if (r === 1) continue;
      const f = 1 - sShare + sShare * r;
      d.damage *= f;
      if (d.split) { d.split.ncDamage *= f; d.split.cDamage *= f; }
    }
    return {
      swings, combos, busy, fillerTime, voidedTime, physicalHits, elapsed: fight,
      // How often a returning charge extended each status that takes it.
      chargeExtends,
      // What entering a state handed back, and how often a finisher
      // lengthened one (`stateUp`), by the node.
      stateResets, stateExtends,
      // Each status that made a swing the finisher: how often it stood full,
      // and how many finishers ended it.
      swingRepls: swRepl.map((x) => ({ status: x.r.status, from: x.r.from, armed: x.armed, spent: x.spent })),
      // What each press handed the other cooldowns (`pressGiven`).
      pressGiven,
      // Each control a press lands only on a controlled target: its presses,
      // and the landings they came to.
      ccIf: [...ccIfTally].map(([id, tl]) => ({ id, ...tl })),
      // Each ultimate's counter: the events it counted, how often it armed,
      // how many windows ran out unpressed, and whether one still stood,
      // unpressed, when the fight ended (`open`).
      ults: ultSt.map((s, k) => ({ events: s.events, taken: s.taken, arms: s.arms, lost: s.lost, open: state[ultIdx[k]].charges > 0 ? 1 : 0, ...(fedUlts.has(k) ? { fed: true } : {}) })),
      // Each `distinct` gain: the events that asked it and what it paid.
      incomeTally: [...incomeTally].map(([g, tl]) => ({ from: g.from, atb: g.atb, critGated: g.critGated === true, asked: tl.asked, paid: tl.paid })),
      // Each window on another skill's cooldown: how often it opened, its
      // seconds, what its clock put in the pool, and how many presses of the
      // skill it answers fell inside it.
      cdWindows: cdWindows.map((cw) => ({ host: cw.w.host, status: cw.w.status, opens: cw.opens, seconds: cw.seconds, paid: cw.paid, presses: cw.presses })),
      // What the build landed on the foe as events, and what each stacking
      // debuff they applied came to - so a line can say how many stacks stood
      // for how long, and a rider that never fired can say which event the
      // fight never raised.
      eventCount,
      foeDebuffs: foeStacks.map((fs) => {
        settleFoe(fs, fight);
        return {
          status: fs.fd.status, applied: fs.applied, consumed: fs.consumed,
          stackSeconds: fs.stackSeconds, upSeconds: fs.upSeconds,
        };
      }),
      // Each stack the fight counted: the mean count over the fight (from
      // cold), against the cap the sheet holds, and the applications made.
      stackBuffs: selfStacks.map((ss) => {
        stackSync(ss, fight);
        return { status: ss.sb.status, from: ss.sb.from, cap: ss.sb.cap, mean: ss.area / fight, applications: ss.applications };
      }),
      // Each pressed self-buff's seconds up inside the fight (`selfSpans`).
      selfBuffs: [...selfSpans.values()].map((s) => ({
        status: s.status, name: s.name, from: s.from, ...(s.twins ? { twins: s.twins } : {}), casts: s.casts,
        seconds: s.seconds + Math.max(0, Math.min(s.until, fight) - Math.min(s.start, fight)),
      })),
      applyCounts: applyCounters.map((c) => c.count),
      // The pets' own ledger: real damage, but the capture attributes it to
      // source=Summon_* rather than to the player, so it rides a flagged line
      // that source-filtered verification excludes.
      pets: [...summonState.map((s2) => ({
        from: s2.sp.from, unit: s2.sp.unit, prof: s2.sp.petProf,
        hits: s2.hits, damage: s2.damage, critRoll: s2.out.critRoll ?? null,
        trigger: s2.sp.trigger, fires: s2.fires ?? null, life: s2.sp.duration,
      })),
      // ...and the Spark Golem's, one line a skill it casts, each with what
      // its timeline played (`golemWhy`). Its heal rides its attack's line.
      ...(golSt ? [...golSt.lines.values()].map((L, i) => ({
        from: L.from, unit: golem.unit, prof: L.prof, name: L.name, hits: L.hits, damage: L.damage, critRoll: null,
        trigger: null, fires: L.casts, life: fight, split: L.split, golem: true,
        heal: i === 0 ? golSt.heal : 0,
        why: golemWhy(L, i === 0),
      })) : [])],
      wsReset: wsReset ? { from: wsReset.from, fires: wsResetFires, shield: wsResetShield } : null,
      // Each use rider: how many presses spent it, and how many critical
      // hits the owner landed while its cooldown ran.
      useRiders: useRegs.map((r) => ({ from: r.u.from, fires: r.fires, crits: r.crits })),
      // The window the talents open: its lives and what put each up, its
      // stretches, its own loop's points, the proc's plays and spends, and
      // what each gain paid - and the finisher's banks and spend counters.
      selfWindow: sw ? {
        applied: sw.applied, refreshed: sw.refreshed,
        upSeconds: sw.upSeconds + (sw.until > -Infinity ? Math.max(0, Math.min(sw.until, fight) - sw.lifeFrom) : 0),
        by: [...sw.by].map(([from, tl]) => ({ from, ...tl })),
        extended: sw.extended, extendedBy: sw.extendedBy, ticks: sw.ticks, tickPaid: sw.tickPaid,
        procs: sw.procs, spends: sw.spends, gainPaid: [...sw.gainPaid].map(([from, paid]) => ({ from, paid })),
        pairs: [...sw.pairs].map(([status, n]) => ({ status, n })), refusedUses: sw.refusedUses,
      } : null,
      finisherBanks: fbState.map((f) => ({ status: f.b.status, arms: f.arms, spent: f.spent, combos: f.combos })),
      prayerBanks: pbState.map((p) => ({ status: p.b.status, arms: p.arms, spent: p.spent, uses: p.uses, free: p.free, lost: p.lost })),
      spendBanks: sbState.map((s) => ({ from: s.b.from, fires: s.fires, given: s.given })),
      // Spark Surge's windows and what they paid, when the fight played it.
      sparkSurge: surge ? { ...surgeOut } : null,
      // Each press's recasts: how many were played, how many took a chain.
      recastUses: [...recastUseOf.values()].flat().map((ru) => ({
        parent: ru.parent, skill: ru.skill, name: ru.name, uses: ru.uses, plays: ru.plays, fires: ru.fires, chains: ru.chains,
        spark: (ru.prof.costs ?? []).find((c) => c.atb === 'Spark')?.amount ?? 0,
        time: ru.time, hold: Math.max(ru.prof.occupancy ?? 0, holdFloor), cooldown: (ru.prof.cooldown ?? 0) * cooldownMult,
      })),
      conduitEvents,
      // The crowd control the fight held on the foe: how many landings, and
      // the seconds of the fight the foe stood under some of it (in
      // expectation, overall and per type).
      crowdControl: ccOf ? (() => {
        // The cuts: 0, the bell, and every start or end of a window between
        // them, each once, in order.
        const ends = [0, fight];
        for (let j = 0; j < ccLog.length; j++) {
          const w = ccLog[j];
          if (w.from > 0 && w.from < fight) ends.push(w.from);
          if (w.until > 0 && w.until < fight) ends.push(w.until);
        }
        const sorted = Float64Array.from(ends).sort();
        const cuts = [];
        for (let i = 0; i < sorted.length; i++) if (!i || sorted[i] !== sorted[i - 1]) cuts.push(sorted[i]);
        let seconds = 0;
        const byType = {};
        // What stands between two cuts is asked of the windows standing there
        // and no others, in the order the fight opened them - the same
        // windows `ccOver` would pick out of the whole log, so the same
        // answer, without reading every window of the fight at every cut.
        // (`standing` holds their places in the log, in order; the fight
        // opens most windows in the order they start, so the sort by start is
        // made only where it did not.)
        const byFrom = [];
        let inOrder = true;
        for (let j = 0; j < ccLog.length; j++) {
          const w = ccLog[j];
          if (Number.isNaN(w.from) || Number.isNaN(w.until)) continue;
          if (byFrom.length && ccLog[byFrom[byFrom.length - 1]].from > w.from) inOrder = false;
          byFrom.push(j);
        }
        if (!inOrder) byFrom.sort((x, y) => ccLog[x].from - ccLog[y].from || x - y);
        const standing = [];
        let next = 0;
        for (let i = 0; i + 1 < cuts.length; i++) {
          const mid = (cuts[i] + cuts[i + 1]) / 2, len = cuts[i + 1] - cuts[i];
          while (next < byFrom.length && ccLog[byFrom[next]].from <= mid) {
            const j = byFrom[next++];
            let at = standing.length;
            while (at > 0 && standing[at - 1] > j) at--;
            if (at === standing.length) standing.push(j); else standing.splice(at, 0, j);
          }
          let k = 0;
          for (let q = 0; q < standing.length; q++) {
            const j = standing[q];
            if (mid < ccLog[j].until) { standing[k] = j; ccStand[k++] = ccLog[j]; }
          }
          standing.length = k;
          const c = k ? ccStanding(k) : CC_NONE;
          seconds += c.any * len;
          for (const ty in c.types) byType[ty] = (byType[ty] ?? 0) + c.types[ty] * len;
        }
        return {
          applications: ccLog.reduce((n, w) => n + w.p, 0), seconds, byType,
          // ...each window (`log`: the fold writes out the last timeline's,
          // the only ones it keeps), and what stood at each entry's priced hits.
          log: ccLog,
          hits: Object.fromEntries(ccHits),
        };
      })() : null,
      // Each window a landing on the hero opens: its seconds, and who opened it.
      landings: [...landingTally.values()].map((w) => ({ ...w, by: [...w.by.values()] })),
      // What the dose gates did, and what the combo bank held when it was
      // spent - for the lines that have to say so.
      gates: gates.map((g) => ({
        status: g.d.status, applications: g.d.applications, reapplications: g.d.reapplications,
      })),
      comboBank: comboBank ? { spent: comboBank.spent, combos: comboBank.combos } : null,
      // How many presses spent each armed next-weapon-skill register.
      wsFires: wsRegs.map((w) => w.fires),
      // ...and what each counted register's second spender fired.
      volleys: wsRegs.filter((w) => w.until !== undefined)
        .map((w) => ({ status: w.r.status, from: w.r.from, volleys: w.volleys, thrown: w.thrown, damage: w.damage, hits: w.hits })),
      catchVolleys: cvState.map((s) => ({
        id: s.v.prof.id, throws: s.throws, caught: s.caught, uses: s.uses, volleys: s.volleys, thrown: s.thrown,
        damage: s.damage, hits: s.hits, split: s.split, held: s.held,
      })),
      comboMarkFires: comboMark ? comboMark.fires : 0,
      detonations: detoState.map((s) => ({ status: s.d.status, fires: s.fires, stacks: s.stacks, damage: s.damage })),
      blockStrikes: blkSt.map((s) => ({ status: s.b.status, fires: s.fires, damage: s.damage, heal: s.heal, shield: s.shield, hits: s.hits, split: s.split })),
      castShares: [...castShareBy.keys()].map((id) => ({ from: id, ...shareOut })),
      critBurns: burnSt.map((s) => ({ status: s.b.status, laid: s.laid, hits: s.hits, damage: s.damage })),
      markProcs: mkSt.map((s) => ({ status: s.mp.status, fires: s.fires, laid: s.laid, byCombo: s.byCombo, damage: s.damage, heal: s.heal, shield: s.shield, hits: s.hits, split: s.split })),
      attackCharges: acSt.map((s) => ({ status: s.b.status, fires: s.fires, laid: s.laid, lost: s.lost, crits: s.crits, damage: s.damage, split: s.ss.split ?? null })),
      shardBanks: shardSt.map((s) => ({ host: s.b.host, fires: s.fires, shards: s.shards, damage: s.damage, pillars: s.pillars, pillarDamage: s.pillarDamage, capped: s.capped, split: s.ss.split ?? null, pillarSplit: s.ps.split ?? null })),
      magicCounters: mcState.map((s) => ({ status: s.c.status, fires: s.fires, fed: s.fed, damage: s.damage, hits: s.hits })),
      // What the object bank laid, threw and paid (the dot settled at the
      // bell, on what its ticks paid before it).
      objectBank: bk ? (() => {
        const dot = ob.onHit.find((h) => h.kind === 'dot');
        if (dot) bkDotSettle(dot, fight);
        const { stage, marks, counter } = bk;
        return {
          laid: bk.laid, trimmed: bk.trimmed, expired: bk.expired, throws: bk.throws, thrown: bk.thrown, emptyThrows: bk.emptyThrows,
          phantoms: bk.phantoms, shots: bk.shots, hits: bk.hits, shotDamage: bk.damage, healShare: bk.heal,
          orbitAdded: bk.orbitAdded, relaid: bk.relaid, casts: bk.casts, castDamage: bk.castDamage, castHeal: bk.castHeal,
          castSlotted: bk.castSlotted, castStatuses: bk.castStatuses, castGains: { ...bk.castGains }, stage: { ...stage }, marks: { ...marks }, counter: { ...counter }, dot: { apps: bk.dot.apps, damage: bk.dot.damage },
          opens: Object.fromEntries(bk.opens), resets: bk.resets, resetsGiven: bk.resetsGiven,
          damage: bk.damage + marks.damage + counter.damage + bk.dot.damage + bk.castDamage,
          heal: bk.heal + marks.heal + bk.castHeal,
        };
      })() : null,
      chargeBank: chargeBank ? { spent: chargeBank.spent, presses: chargeBank.presses } : null,
      // What the bank was actually worth, so the report can say it rather than
      // leaving a tripled number unexplained.
      stackMult: stackMult
        ? { skill: stackMult.skill, spent: stackMult.spent, presses: stackMult.presses,
          per: stackMult.per, cap: stackMult.cap, window: stackMult.window,
          statusName: stackMult.statusName }
        : null,
      // ...and what the target's stacks were worth to the press that spends
      // them (`tBank`).
      targetBank: tBank
        ? { spender: tBank.spender, presses: tBank.presses, spent: tBank.spent, withProc: tBank.withProc, forced: tBank.forced,
          armed: tBank.armed, laid: tBank.laid, capped: tBank.capped }
        : null,
      // ...and what the sphere bank held at each step, for the recast's line.
      sphereBank: sphereSt
        ? { rises: sphereSt.rises, spawned: sphereSt.spawned, gathers: sphereSt.gathers, gathered: sphereSt.gathered,
          recasts: sphereSt.recasts, thrown: sphereSt.thrown, comboSpheres: sphereSt.comboSpheres, landSpheres: sphereSt.landSpheres }
        : null,
    };
  }

  // --- run it ---------------------------------------------------------------
  // A rollout is a HEURISTIC, not an optimum, and a myopic one: it maximises
  // what lands inside the horizon, and the cost of spending a long cooldown
  // early falls outside it. On two of the four classes that made the answer
  // WORSE than plain priority order - a Warrior lost 1.2% and a Rogue 1.4% -
  // which is the one thing a "smarter" rotation may never do.
  //
  // So the fight is played BOTH ways and the better one is kept. That is not a
  // fudge: both are rotations the simulator can actually execute, so the higher
  // of the two is a lower bound on what a player can get, and the lower one
  // never was. It is also what a SimulationCraft user does by hand when they
  // A/B two action lists. `rotationSearched` reports which won.
  //
  // THE COOLDOWNS HANDED BACK ON A ROLL. A cooldown a talent, a weapon or a
  // status hands back at a chance - a mutation whose event comes with one
  // under 1 (Nimble Fingers' 15% a swing or finisher, half a second off every
  // weapon skill on one roll; Temporal Compression's 4% a Spark point spent;
  // Prosecutor's 15% a critical hit, a second off Judgment; a reset behind a
  // crit) and a status's own (`cooldownRiders`) - is a roll the game makes at
  // every event, each one its own: ScriptBase.checkProba@6819 is
  // `Math.random() < chance` (ops 0-1). Handed out whole on a running credit,
  // as a fight played once hands them, they come EVENLY SPACED, and evenly
  // spaced is not their mean. Rolled, as many come in bunches and gaps, the
  // skills they make ready come ready together and wait on each other and on
  // the presses the order puts first, and the same seconds buy a different
  // number of presses: on the default Mage of build 26790459 at 60 frames a
  // second Blinding Light was pressed 31 times where 200 rolled fights press
  // it 27.7, Twin Claws 79 where they press 77.1, and the build read 905.3
  // where they average 879.5 - over ten frame rates +1.75%, of which the two
  // talents' give-backs were 1.38 points, and the worth of Nimble Fingers'
  // two points 44.7 where rolled fights make it 33.9. Which way it reads
  // depends on the build (one weapon skill a quarter of the swings hand two
  // seconds reads 8% UNDER - the suite has it). Handing back the fraction at
  // every event instead (p x the seconds) still read the Mage +1.27% (914.1 at
  // 60): no one timeline carries the expectation, because what the bunches
  // cost is the fight's answer to the spread of the rolls and not to their
  // mean.
  // So a deterministic fight (fights = 1) of a build that holds such a
  // give-back is played `giveBackFights` times, each timeline rolling those
  // give-backs on `giveBackDie` - and nothing else but the applications
  // below: every other chance stays at its expected rate, as before - and
  // its figure is their mean, summed
  // and divided exactly as the rolled fights below are. A build that holds
  // none, and no application below, is played once. `fights` stays 1 in
  // what it returns, and
  // `giveBack` says how many timelines it was, their spread and the error
  // of their mean. The mean is an estimate: its error falls with the
  // timelines (the die stratifies them, `giveBackDie`), and what they cost
  // is a play of the fight each - both measured in the audit's entry.
  // A give-back is such a roll only where it can come out either way: one
  // behind a crit of the cast (`critGated`) is rolled at its chance x the
  // fight's crit chance (the `q` the cast's hook fires it at), so at a crit
  // chance of 0 it never fires, and at 1 behind a chance of 1 it fires every
  // time - the timelines would be copies of the one fight, and it is played
  // once. One on a magic crit stays rolled: its chance is each hit's own
  // (`pLocal`), which a forced crit makes 1 at a sheet crit chance of 0.
  //
  // THE APPLICATIONS LANDED ON A ROLL. A status a hook puts up at a chance
  // (`put` and the instance clock: Sharpen Fangs' Gash, 20% of a base attack's
  // or a finisher's instances; a perPoint roll) is the same roll at every
  // event, and thinned on a running credit it came evenly spaced too: one
  // application every 1/p events keeps a 9 s status up through the gaps a roll
  // leaves, and its stacks at the cap. On the Rogue whose search the audit
  // quotes (build 26954612, 60 frames a second) Gash read 89.2 a second where
  // 2,000 rolled fights deal it 73.9, and the build 1,095.1 where they average
  // 1,077.2, +1.7% at any count of timelines. So such an application is rolled
  // on the timelines' die as well, and a build that holds one is played over
  // them: on 256 timelines Gash reads 75.7 and the build 1,082.2 (+0.5%). What
  // is left there was the next shape.
  //
  // THE POOLS A CRIT FEEDS. A pool whose guard is a critical hit (Hemorrhage,
  // 35% of every physical one; Virulent Contamination) is fed by the crits
  // that land, one feed a crit, and it stands on the target only while what
  // they fed is owed. Played once, the fight feeds it the EXPECTED crit share
  // of every hit, so a pool the crits keep up a little over half the time
  // stands there nearly always - and a rider that counts the statuses on the
  // target counts it, and a rider on its ticks rolls on ticks it would not
  // have. On build 26954612 the Ipheion Rogue's Virulent Contamination stood
  // under 97% of its poisons' ticks on 256 timelines and 57% over 2,000 rolled
  // fights, Intent to Kill's +4% a status read on each tick, and the build
  // 606.3 where they average 603.1 (+0.5% at any count of timelines). So on a
  // timeline the crit share of each hit is rolled where rolled fights roll it
  // (`hit` in `runOne`), and only for the pools (`critFed`): 603.1 there, the
  // Rogue whose search the audit quotes 1,077.8 against 1,077.2, and the
  // Warrior's Hemorrhage within its error of the rolled fights' (it read 0.5%
  // under them, the build 0.13%). A build that holds such a pool is played over
  // the timelines.
  const rolledFights = Math.max(1, fights | 0);
  const rand = rolledFights > 1 ? rng(seed) : null;
  const backChance = (mu) => mu.chance * (mu.critGated ? critChance : 1);
  const backRolls = (mu) => mu.on !== 'conduit'
    && ((backChance(mu) > 0 && backChance(mu) < 1) || mu.on === 'magic-crit' || (mu.on === 'spend' && mu.perPoint < 1));
  const backsHeld = cdMutations.filter(backRolls);
  const backRiders = dots.filter((d) => (d.cooldownRiders ?? []).some((r) => r.chance < 1));
  // The statuses applied at a chance that can come out either way: a channel's
  // own chance, or the status's (a cast's, an applier's, a roll per point).
  const appChance = (x) => (x.perPoint ? x.perPoint.chance : x.chance ?? 1);
  const backApplied = [...new Set([...dotChannels.map((w) => (appChance(w) > 0 && appChance(w) < 1 ? w.d.status : null)),
    ...dots.map((d) => (appChance(d) > 0 && appChance(d) < 1 ? d.status : null))].filter(Boolean))];
  // ...and a window the talents open whose scripts roll (`swSpec`): its proc,
  // a named use's chance, a gain's.
  const between = (p) => p > 0 && p < 1;
  const swRolls = !!swSpec && (between((swSpec.proc?.chance ?? 0) + (swSpec.proc?.plus ?? 0))
    || (swSpec.appliers ?? []).some((a) => between(a.chance)) || (swSpec.gains ?? []).some((g) => between(g.chance)));
  const backs = !rand && giveBackFights > 1 && (backsHeld.length || backRiders.length || backApplied.length || critFed.length || swRolls) ? Math.floor(giveBackFights) : 1;
  const rolls = rand ? rolledFights : backs;
  // How many of them rolled every die: what a line's crit halves ask.
  const fightsRolled = rand ? rolls : 1;
  // A line's crit halves (`splitOf`) are a deterministic fight's: over the
  // timelines they are summed like everything else, and averaged after.
  const splitSum = backs > 1 ? new Map() : null;
  const splitLost = backs > 1 ? new Set() : null;
  const totals = [];
  let last = null;
  const acc = { active: new Map(), filler: new Map(), dot: new Map(), trig: new Map(), pool: new Map(), pet: new Map(), extended: new Map(), windows: new Map() };
  for (const link of chain) link.total = { damage: 0, heal: 0, shield: 0, hits: 0, fires: 0 };
  const backShared = backs > 1 ? new Map() : null;
  // The first timeline's presses and swings, where they were asked for.
  let firstTimeline = null;
  for (let i = 0; i < rolls; i++) {
    for (const link of chain) { link.damage = 0; link.heal = 0; link.shield = 0; link.hits = 0; link.fires = 0; link.split = null; }
    traceLog = trace && i === 0 ? [] : null;
    last = runOne(rand, backs > 1 ? giveBackDie(seed, i, backs, backShared) : null);
    if (traceLog) { firstTimeline = traceLog; traceLog = null; }
    if (splitSum) {
      for (const s of [...actives, ...dots, ...triggers, ...swLines, ...chain, ...boltLines]) {
        if (s.split) {
          const e = splitSum.get(s) ?? { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 };
          for (const k of Object.keys(e)) e[k] += s.split[k] ?? 0;
          splitSum.set(s, e);
        }
        if (s.splitUnknown) splitLost.add(s);
      }
    }
    for (const [status, n] of last.chargeExtends ?? []) acc.extended.set(status, (acc.extended.get(status) ?? 0) + n);
    for (const [host, pg] of last.pressGiven ?? []) {
      const e = (acc.pressGiven ??= new Map()).get(host) ?? { charges: 0, seconds: 0, conduit: 0 };
      e.charges += pg.charges; e.seconds += pg.seconds; e.conduit += pg.conduit;
      acc.pressGiven.set(host, e);
    }
    for (const c of last.ccIf ?? []) {
      const e = (acc.ccIf ??= new Map()).get(c.id) ?? { presses: 0, landed: 0 };
      e.presses += c.presses; e.landed += c.landed;
      acc.ccIf.set(c.id, e);
    }
    acc.ults = (last.ults ?? []).map((u, k) => ({
      events: (acc.ults?.[k]?.events ?? 0) + u.events, taken: (acc.ults?.[k]?.taken ?? 0) + u.taken, arms: (acc.ults?.[k]?.arms ?? 0) + u.arms, lost: (acc.ults?.[k]?.lost ?? 0) + u.lost,
      open: (acc.ults?.[k]?.open ?? 0) + u.open, ...(u.fed ? { fed: true } : {}),
    }));
    for (const w of last.cdWindows ?? []) {
      const e = acc.windows.get(w.host) ?? { opens: 0, seconds: 0, paid: 0, presses: 0 };
      e.opens += w.opens; e.seconds += w.seconds; e.paid += w.paid; e.presses += w.presses;
      acc.windows.set(w.host, e);
    }
    // The windows landings on the hero open, summed like the lines, so the
    // sentence that sets them beside the lines (`simulate`, a press left
    // out) reads one mean against another.
    for (const w of last.landings ?? []) {
      let e = (acc.landings ??= new Map()).get(w.status);
      if (!e) acc.landings.set(w.status, (e = { ...w, seconds: 0, by: new Map() }));
      e.seconds += w.seconds;
      for (const b of w.by) {
        let x = e.by.get(b.id);
        if (!x) e.by.set(b.id, (x = { ...b, opens: 0, seconds: 0 }));
        x.opens += b.opens; x.seconds += b.seconds;
      }
    }
    let damage = 0, heal = 0, shield = 0;
    for (const a of actives) {
      damage += a.damage; heal += a.heal; shield += a.shield;
      const e = acc.active.get(a) ?? { casts: 0, hits: 0, damage: 0, heal: 0, shield: 0, instant: 0, saved: 0, poolPresses: 0, poolHeld: 0 };
      e.casts += a.casts; e.hits += a.hits ?? 0;
      e.instant += a.instantCasts ?? 0; e.saved += a.instantSaved ?? 0;
      e.heldPast = (e.heldPast ?? 0) + (a.heldPast ?? 0);
      e.poolPresses += a.poolPresses ?? 0; e.poolHeld += a.poolHeld ?? 0;
      e.damage += a.damage; e.heal += a.heal; e.shield += a.shield;
      e.reHits = (e.reHits ?? 0) + (a.reHits ?? 0); e.latched = (e.latched ?? 0) + (a.latched ?? 0);
      acc.active.set(a, e);
    }
    // A status that strikes per stack: its own line (`boltLines`).
    for (const L of boltLines) {
      damage += L.damage;
      const e = (acc.bolt ??= new Map()).get(L) ?? { damage: 0, hits: 0, fires: 0, applied: 0, refreshed: 0, capProcs: 0, restarts: 0, stackSum: 0, by: {} };
      e.damage += L.damage; e.hits += L.hits; e.fires += L.fires;
      for (const k of ['applied', 'refreshed', 'capProcs', 'restarts', 'stackSum']) e[k] += L.stats[k];
      for (const [k, v] of Object.entries(L.stats.by)) e.by[k] = (e.by[k] ?? 0) + v;
      acc.bolt.set(L, e);
    }
    for (const link of chain) {
      damage += link.damage; heal += link.heal; shield += link.shield;
      link.total.damage += link.damage; link.total.heal += link.heal; link.total.shield += link.shield;
      link.total.hits += link.hits ?? 0; link.total.fires += link.fires ?? 0;
    }
    for (const d of dots) {
      damage += d.damage; heal += d.heal;
      const e = acc.dot.get(d) ?? { ticks: 0, damage: 0, heal: 0, lives: 0, unreached: 0 };
      e.ticks += d.ticks; e.damage += d.damage; e.heal += d.heal; e.lives = (e.lives ?? 0) + (d.lives ?? 0);
      e.unreached = (e.unreached ?? 0) + (d.unreached ?? 0);
      acc.dot.set(d, e);
    }
    for (const p of poolDots) {
      damage += p.damage; heal += p.heal ?? 0;
      const e = acc.pool.get(p) ?? { damage: 0, fed: 0, paid: 0, heal: 0, ticks: 0 };
      e.damage += p.damage; e.fed += p.fed; e.heal += p.heal ?? 0; e.ticks += p.ticks ?? 0;
      // What the ticks actually PAID OUT before the bell, as against what was
      // banked. The difference is the tail a damage meter never saw either, and
      // it is one of the two reasons the printed feed does not tie out against
      // the printed damage.
      e.paid += p.tick > 0 ? p.paid : p.fed;
      // ...and the same at the live stages, factor by factor (see feedPools
      // and the pool ticks), for the line to say what its stages came to.
      e.liveHit = (e.liveHit ?? 0) + (p.tick > 0 ? p.paidHit : p.fedHit);
      e.liveB = (e.liveB ?? 0) + (p.tick > 0 ? p.paidB : p.fedB);
      e.live = (e.live ?? 0) + (p.tick > 0 ? p.paidLive : p.fedLive);
      acc.pool.set(p, e);
    }
    for (const g of [...triggers, ...swLines]) {
      damage += g.damage; heal += g.heal; shield += g.shield;
      const e = acc.trig.get(g) ?? { fires: 0, damage: 0, heal: 0, shield: 0, hits: 0 };
      e.fires += g.fires; e.damage += g.damage; e.heal += g.heal; e.shield += g.shield; e.hits += g.hits ?? 0;
      acc.trig.set(g, e);
    }
    // The window's tallies, summed like the lines.
    if (last.selfWindow) {
      const s = last.selfWindow;
      const e = (acc.selfWin ??= { applied: 0, refreshed: 0, upSeconds: 0, extended: 0, extendedBy: 0, ticks: 0, tickPaid: 0, procs: 0, spends: 0, refusedUses: 0, by: new Map(), gainPaid: new Map(), pairs: new Map() });
      for (const k of ['applied', 'refreshed', 'upSeconds', 'extended', 'extendedBy', 'ticks', 'tickPaid', 'procs', 'spends', 'refusedUses']) e[k] += s[k];
      for (const p of s.pairs) e.pairs.set(p.status, (e.pairs.get(p.status) ?? 0) + p.n);
      for (const b of s.by) {
        const x = e.by.get(b.from) ?? { on: 0, refresh: 0 };
        x.on += b.on; x.refresh += b.refresh;
        e.by.set(b.from, x);
      }
      for (const g of s.gainPaid) e.gainPaid.set(g.from, (e.gainPaid.get(g.from) ?? 0) + g.paid);
    }
    for (const [k, list] of [['fb', last.finisherBanks], ['sb', last.spendBanks], ['pb', last.prayerBanks], ['sr', last.swingRepls], ['cs', last.castShares]]) {
      const m = (acc[k] ??= new Map());
      for (const x of list ?? []) {
        const key = x.status ?? x.from;
        const e = m.get(key) ?? Object.fromEntries(Object.keys(x).map((f) => [f, typeof x[f] === 'number' ? 0 : x[f]]));
        for (const f of Object.keys(x)) if (typeof x[f] === 'number') e[f] += x[f];
        m.set(key, e);
      }
    }
    for (const p2 of last.pets ?? []) {
      damage += p2.damage;
      heal += p2.heal ?? 0;
      const e = acc.pet.get(p2.from) ?? {
        hits: 0, damage: 0, fires: 0, heal: 0, prof: p2.prof, unit: p2.unit,
        trigger: p2.trigger ?? null, life: p2.life, critRoll: p2.critRoll ?? null,
      };
      e.hits += p2.hits; e.damage += p2.damage; e.fires += p2.fires ?? 0; e.heal += p2.heal ?? 0;
      // A golem line carries its own name and sentence, and its crit halves
      // summed over the timelines like its damage (`splitOf` holds their
      // mean to the line's; one timeline that books none withholds them).
      if (p2.golem) {
        e.golem = true; e.why = p2.why; e.name = p2.name;
        if (!p2.split) { if (p2.damage > 0) e.splitLost = true; } else if (!e.splitLost) {
          const s = (e.splitSum ??= { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 });
          for (const k of Object.keys(s)) s[k] += p2.split[k] ?? 0;
        }
      }
      acc.pet.set(p2.from, e);
    }
    if (last.stackMult) {
      const e = acc.stackMult ?? { ...last.stackMult, spent: 0, presses: 0 };
      e.spent += last.stackMult.spent; e.presses += last.stackMult.presses;
      acc.stackMult = e;
    }
    if (last.targetBank) {
      const e = acc.targetBank ?? Object.fromEntries(Object.entries(last.targetBank).map(([k, v]) => [k, typeof v === 'number' ? 0 : v]));
      for (const [k, v] of Object.entries(last.targetBank)) if (typeof v === 'number') e[k] += v;
      acc.targetBank = e;
    }
    if (last.sphereBank) {
      const e = acc.sphereBank ?? { rises: 0, spawned: 0, gathers: 0, gathered: 0, recasts: 0, thrown: 0, comboSpheres: 0, landSpheres: 0 };
      for (const k of Object.keys(e)) e[k] += last.sphereBank[k];
      acc.sphereBank = e;
    }
    if (last.wsReset?.shield > 0) {
      shield += last.wsReset.shield;
      const e = acc.wsReset ?? { from: last.wsReset.from, fires: 0, shield: 0 };
      e.fires += last.wsReset.fires; e.shield += last.wsReset.shield;
      acc.wsReset = e;
    }
    acc.wsFires = (last.wsFires ?? []).map((n, i) => (acc.wsFires?.[i] ?? 0) + n);
    for (const ru of last.recastUses ?? []) {
      const e = (acc.recast ??= new Map()).get(ru.parent) ?? { ...ru, fires: 0, chains: 0 };
      e.fires += ru.fires; e.chains += ru.chains;
      acc.recast.set(ru.parent, e);
    }
    for (const g of last.gates ?? []) {
      const e = (acc.gates ??= new Map()).get(g.status) ?? { applications: 0, reapplications: 0 };
      e.applications += g.applications; e.reapplications += g.reapplications;
      acc.gates.set(g.status, e);
    }
    if (last.comboBank) {
      const e = acc.comboBank ?? { spent: 0, combos: 0 };
      e.spent += last.comboBank.spent; e.combos += last.comboBank.combos;
      acc.comboBank = e;
    }
    acc.comboMarkFires = (acc.comboMarkFires ?? 0) + (last.comboMarkFires ?? 0);
    if (last.chargeBank) {
      const e = (acc.chargeBank ??= { spent: 0, presses: 0 });
      e.spent += last.chargeBank.spent; e.presses += last.chargeBank.presses;
    }
    if (last.sparkSurge) {
      damage += last.sparkSurge.damage;
      const e = (acc.surge ??= { windows: 0, paid: 0, damage: 0, dropped: 0, upSeconds: 0, gaugePresses: 0, cubes: 0 });
      for (const k of Object.keys(e)) e[k] += last.sparkSurge[k] ?? 0;
    }
    for (const v of last.volleys ?? []) {
      damage += v.damage;
      const e = (acc.volley ??= new Map()).get(v.status) ?? { ...v, volleys: 0, thrown: 0, damage: 0, hits: 0 };
      e.volleys += v.volleys; e.thrown += v.thrown; e.damage += v.damage; e.hits += v.hits;
      acc.volley.set(v.status, e);
    }
    for (const v of last.catchVolleys ?? []) {
      damage += v.damage;
      const e = (acc.catchVolley ??= new Map()).get(v.id)
        ?? { throws: 0, caught: 0, uses: 0, volleys: 0, thrown: 0, damage: 0, hits: 0, held: 0, split: { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 }, whole: true };
      for (const k of ['throws', 'caught', 'uses', 'volleys', 'thrown', 'damage', 'hits']) e[k] += v[k];
      e.held += v.held ?? 0;
      if (v.split) for (const k of Object.keys(e.split)) e.split[k] += v.split[k];
      else if (v.damage > 0) e.whole = false;
      acc.catchVolley.set(v.id, e);
    }
    for (const mc of last.magicCounters ?? []) {
      damage += mc.damage;
      const e = (acc.mc ??= new Map()).get(mc.status) ?? { fires: 0, fed: 0, damage: 0, hits: 0 };
      e.fires += mc.fires; e.fed += mc.fed; e.damage += mc.damage; e.hits += mc.hits;
      acc.mc.set(mc.status, e);
    }
    for (const ac of last.attackCharges ?? []) {
      damage += ac.damage;
      const e = (acc.ac ??= new Map()).get(ac.status) ?? { fires: 0, laid: 0, lost: 0, crits: 0, damage: 0, split: null };
      for (const k of ['fires', 'laid', 'lost', 'crits', 'damage']) e[k] += ac[k];
      if (ac.split) { const t = (e.split ??= { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 }); for (const f of Object.keys(t)) t[f] += ac.split[f] ?? 0; }
      acc.ac.set(ac.status, e);
    }
    for (const sb of last.shardBanks ?? []) {
      damage += sb.damage + sb.pillarDamage;
      const e = (acc.shard ??= new Map()).get(sb.host) ?? { fires: 0, shards: 0, damage: 0, pillars: 0, pillarDamage: 0, capped: 0 };
      for (const k of ['fires', 'shards', 'damage', 'pillars', 'pillarDamage', 'capped']) e[k] += sb[k];
      // (Each timeline's crit halves, summed like the rest and averaged where
      // the line is written - a rolled fight's are not halves: `splitOf`.)
      for (const [k, x] of [['split', sb.split], ['pillarSplit', sb.pillarSplit]]) {
        if (!x) continue;
        const t = (e[k] ??= { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 });
        for (const f of Object.keys(t)) t[f] += x[f] ?? 0;
      }
      acc.shard.set(sb.host, e);
    }
    for (const b of last.critBurns ?? []) {
      damage += b.damage;
      const e = (acc.burn ??= new Map()).get(b.status) ?? { laid: 0, hits: 0, damage: 0 };
      for (const k of ['laid', 'hits', 'damage']) e[k] += b[k];
      acc.burn.set(b.status, e);
    }
    for (const b of last.blockStrikes ?? []) {
      damage += b.damage; heal += b.heal; shield += b.shield;
      const e = (acc.block ??= new Map()).get(b.status) ?? { fires: 0, damage: 0, heal: 0, shield: 0, hits: 0, split: null };
      for (const k of ['fires', 'damage', 'heal', 'shield', 'hits']) e[k] += b[k];
      if (b.split) { const t = (e.split ??= { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 }); for (const f of Object.keys(t)) t[f] += b.split[f] ?? 0; }
      acc.block.set(b.status, e);
    }
    for (const mp of last.markProcs ?? []) {
      damage += mp.damage; heal += mp.heal; shield += mp.shield;
      const e = (acc.mark ??= new Map()).get(mp.status) ?? { fires: 0, laid: 0, byCombo: 0, damage: 0, heal: 0, shield: 0, hits: 0, split: null };
      for (const k of ['fires', 'laid', 'byCombo', 'damage', 'heal', 'shield', 'hits']) e[k] += mp[k];
      if (mp.split) { const t = (e.split ??= { ncDamage: 0, ncHits: 0, cDamage: 0, cHits: 0 }); for (const f of Object.keys(t)) t[f] += mp.split[f] ?? 0; }
      acc.mark.set(mp.status, e);
    }
    for (const dt of last.detonations ?? []) {
      damage += dt.damage;
      const e = (acc.deto ??= new Map()).get(dt.status) ?? { fires: 0, stacks: 0, damage: 0 };
      e.fires += dt.fires; e.stacks += dt.stacks; e.damage += dt.damage;
      acc.deto.set(dt.status, e);
    }
    if (last.objectBank) {
      damage += last.objectBank.damage; heal += last.objectBank.heal;
      const sum = (into, x) => {
        for (const [k, v] of Object.entries(x)) {
          if (typeof v === 'number') into[k] = (into[k] ?? 0) + (Number.isFinite(v) ? v : 0);
          else if (v && typeof v === 'object') sum((into[k] ??= {}), v);
        }
        return into;
      };
      acc.bank = sum(acc.bank ?? {}, last.objectBank);
    }
    totals.push({ damage, heal, shield, ...last });
  }
  if (splitSum) {
    for (const s of [...actives, ...dots, ...triggers, ...swLines, ...chain, ...boltLines]) {
      const e = splitSum.get(s);
      s.split = e ? Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v / rolls])) : null;
      if (splitLost.has(s)) s.splitUnknown = true;
    }
  }

  const mean = (pick) => totals.reduce((s, x) => s + pick(x), 0) / totals.length;
  const sd = (pick) => {
    if (totals.length < 2) return 0;
    const m = mean(pick);
    return Math.sqrt(totals.reduce((s, x) => s + (pick(x) - m) ** 2, 0) / (totals.length - 1));
  };

  const elapsed = mean((x) => x.elapsed);
  const swingRate = mean((x) => x.swings) / elapsed;
  const comboRate = mean((x) => x.combos) / elapsed;

  const triggeredLines = [];
  for (const g of triggers) {
    const e = acc.trig.get(g);
    if (!e || !e.fires || g.gateOnly) continue;
    const fires = e.fires / rolls;
    // ONE STEP, ONE LINE. A step its script plays on two events is two
    // riders - Nectar-infused Blade's hit on a swing and, from rank 3, on
    // every hit of Flower Spiral - and one row of the meter: the second
    // joins the first, and the line says both.
    const prior = triggeredLines.find((x) => x.id === g.prof.id && x.source === g.source
      && (x.instances ?? 1) === (g.instances ?? 1));
    if (prior) {
      prior.interval = elapsed / (elapsed / prior.interval + fires);
      prior.total = {
        damage: prior.total.damage + (e.damage ?? 0) / rolls,
        heal: prior.total.heal + (e.heal ?? 0) / rolls,
        shield: prior.total.shield + (e.shield ?? 0) / rolls,
      };
      prior.hits += fires * ((g.out?.hits ?? 0) || 1);
      // Two riders on one line: the decomposition is theirs together or not
      // at all - the sums added, each half's per-hit extremes the wider of
      // the two (foldSplit).
      {
        const mine = splitOf(g, (e.damage ?? 0) / rolls, fightsRolled).split;
        if (prior.split && mine) foldSplit(prior.split, mine);
        else delete prior.split;
      }
      if (g.rule.why && !String(prior.why ?? '').includes(g.rule.why)) prior.why = [prior.why, g.rule.why].filter(Boolean).join('; ');
      continue;
    }
    triggeredLines.push({
      id: g.prof.id, name: g.prof.name, kind: 'triggered', source: g.source,
      affinity: affinitiesOf(g.prof),
      perCast: g.meanPerCast
        ? { ...g.out, damage: (e.damage ?? 0) / e.fires, heal: (e.heal ?? 0) / e.fires, shield: (e.shield ?? 0) / e.fires }
        : g.out,
      interval: elapsed / fires, share: 0,
      // A recast that throws the sphere bank's charges says what each of the
      // three banks held: its fires are its orbs.
      why: rotation.sphereBank?.recast === g.prof.id && acc.sphereBank?.recasts > 0
        ? (() => {
          const sb = rotation.sphereBank, n = acc.sphereBank, nm = sb.names;
          return `${(n.thrown / n.recasts).toFixed(1)} orbs a recast on average: ${nm.source} spawned `
            + `${(n.spawned / Math.max(1, n.rises)).toFixed(1)} spheres a press (its ${nm.tide} plus ${sb.plus}; ${nm.tide} is `
            + ([sb.every > 0 ? `one every ${sb.every}s of combat` : null, sb.combo ? `${sb.combo.amount} with each ${nm.finisher}` : null]
              .filter(Boolean).join(' and ') || 'added by nothing in this build')
            + `, to ${sb.tideCap}`
            + `${sb.walked ? `; ${sb.walked} walked through for its shield` : ''}), `
            + `and ${nm.parent} gathered ${(n.gathered / Math.max(1, n.gathers)).toFixed(1)} a press (${sb.most} at most, of those still `
            + `lying from the last ${sb.life}s`
            + (sb.comboSphere ? `; ${(n.comboSpheres / rolls).toFixed(1)} more laid by ${nm.finisher}'s roll` : '')
            + (sb.landSphere ? `; ${(n.landSpheres / rolls).toFixed(1)} where the orbs ended` : '')
            + `) - ${g.rule.why}`;
        })()
        : g.rule.why,
      // How many slots hold this option. `interval` counts every instance's
      // hit, so the cadence of the EVENT behind them is interval * instances -
      // two conduits in one slot pair fire together, they do not fire twice as
      // often.
      instances: g.instances ?? 1,
      total: {
        damage: (e.damage ?? 0) / rolls,
        heal: (e.heal ?? 0) / rolls,
        shield: (e.shield ?? 0) / rolls,
      },
      hits: fires * ((g.out?.hits ?? 0) || 1),
      ...splitOf(g, (e.damage ?? 0) / rolls, fightsRolled),
    });
  }

  // --- lines ---------------------------------------------------------------
  const lines = [];
  for (const a of actives) {
    const e = acc.active.get(a);
    if (!e || !e.casts) continue;
    const casts = e.casts / rolls;
    // What a cast was WORTH ON AVERAGE over the fight, not what it would be
    // worth standing still. With live state those differ: the same skill is
    // worth more inside a window than outside one, and the average is the
    // number that actually adds up to the reported dps.
    lines.push({
      id: a.prof.id, name: a.prof.name, kind: 'active', source: a.source, ...(a.prof.dealtBy ? { dealtBy: a.prof.dealtBy } : {}),
      perCast: { damage: e.damage / e.casts, heal: e.heal / e.casts, shield: e.shield / e.casts },
      // What it dealt over the WHOLE fight. `perCast x fight/interval` is not a
      // substitute: for the chain those two disagree by the share of the clock
      // the chain actually gets, and a reader adding the column up was right to
      // find it 30% over.
      total: { damage: e.damage / rolls, heal: e.heal / rolls, shield: e.shield / rolls },
      // Damage EVENTS, not casts: a multi-hit skill and a cleave both land more
      // than one, and that is what a meter counts and what the capture logs a
      // row for.
      hits: (e.hits ?? 0) / rolls,
      ...splitOf(a, e.damage / rolls, fightsRolled),
      interval: elapsed / casts, share: (casts * a.occupancy - e.saved / rolls + (e.heldPast ?? 0) / rolls) / elapsed,
      casts,
      // A press that spent a bank on top of its own spin says how much.
      ...(rotation.chargeDump?.plus && rotation.chargeDump.skill === a.prof.id && acc.chargeBank?.presses > 0
        ? {
          bankSpent: acc.chargeBank.spent / acc.chargeBank.presses,
          why: `${(acc.chargeBank.spent / acc.chargeBank.presses).toFixed(1)} ${rotation.chargeDump.statusName ?? rotation.chargeDump.status} `
            + `spent per cast on average (it holds ${rotation.chargeDump.cap}), each one more spin beside the one every cast plays - `
            + [rotation.chargeDump.timerPeriod > 0 ? `one arrives every ${rotation.chargeDump.timerPeriod}s of combat` : null,
              rotation.chargeDump.comboFed > 0 ? 'one with each finisher' : null].filter(Boolean).join(' and '),
        }
        : {}),
      // A press that empties a pool and is priced at what it found says how
      // much that was: the per-cast figure is the average over those casts,
      // not the full-pool price a reader of the skill alone is shown.
      ...(a.prof.poolRider && e.poolPresses > 0
        ? (() => {
          const pr = a.prof.poolRider;
          const k = e.poolHeld / e.poolPresses;
          // ...and, where a window answers its cooldown, how many of its
          // presses fell inside one and how many points it was held for there.
          const ws = cdWindows.filter((cw) => cw.overrides.some((o) => actives[o.idx] === a));
          const inside = ws.reduce((sum, cw) => sum + (acc.windows.get(cw.w.host)?.presses ?? 0), 0) / rolls;
          const held = holdSpender > 0 && holdable.has(actives.indexOf(a)) ? holdFor(actives.indexOf(a)) : 0;
          return {
            poolSpent: k,
            why: `${k.toFixed(1)} ${pr.name ?? pr.atb} consumed a cast on average (the pool holds ${pr.full}), `
              + `+${Math.round(pr.per * 100)}% each: pressed whenever it is ready, with what the pool holds then`
              + (ws.length
                ? ` - ${+inside.toFixed(1)} of its ${+casts.toFixed(1)} casts inside ${ws.map((cw) => cw.w.statusName).join(', ')}, `
                  + (held >= pr.full ? 'held there until the pool is full'
                    : held > 0 ? `held there until the pool holds ${held}` : 'pressed there whenever it is ready as well')
                : ''),
          };
        })()
        : {}),
      // A press whose payload is a window on another skill's cooldown says
      // what the window came to: it deals nothing itself.
      ...(cdWindows.some((cw) => actives[cw.hostIdx] === a)
        ? (() => {
          const cw = cdWindows.find((x) => actives[x.hostIdx] === a);
          const tw = acc.windows.get(cw.w.host) ?? { opens: 0, seconds: 0, paid: 0, presses: 0 };
          const n = (x) => +(x / rolls).toFixed(1);
          return {
            why: `opens ${cw.w.statusName} ${cw.w.delay}s after the press, for ${cw.w.duration}s (${n(tw.seconds)}s of the fight): `
              + [...cw.overrides.map((o) => `${o.targetName}'s cooldown is ${o.seconds}s inside it (its own script), `
                + `and its cooldown is reset by the press - ${n(tw.presses)} ${o.targetName} casts fell inside it`),
              ...(cw.income ? [`${cw.income.amount} ${cw.income.name ?? cw.income.atb} arrives every ${cw.income.every}s of it - ${n(tw.paid)} into the pool`] : []),
              ...(cw.w.rampUp ? [`${cw.w.rampUp.name}: the k-th ${cw.overrides.find((o) => o.target === cw.w.rampUp.target)?.targetName ?? cw.w.rampUp.target} `
                + `inside it takes +${Math.round(cw.w.rampUp.per * 100)}% x k (a stack lands before each one's hit)`] : []),
              // ...and a half of it the reader could not read (skills.mjs
              // `cooldownWindowOf`, `unread`), which this line does not price.
              ...(cw.w.unread ?? []).map((u) => (u.hook === 'onRegUpdate'
                ? `what its own clock pays is not read (${u.rowName}'s onRegUpdate), so not in this line`
                : `${u.rowName}'s cooldown inside it is not read (its onCooldownEval), so not in this line`)),
              ].join('; '),
          };
        })()
        : {}),
      // How many of them were played instantly, and who handed them back.
      ...(e.instant > 0
        ? (() => {
          const mus = cdMutations.filter((mu) => mu.instant && actives[mu.targetIdx] === a);
          const rider = mus.reduce((sum, mu) => sum + (mu.instant.rider?.amount ?? 0), 0);
          return {
            instantCasts: e.instant / rolls,
            why: `${+(e.instant / rolls).toFixed(1)} of its ${+casts.toFixed(1)} casts were instant - `
              + mus.map((mu) => mu.why).join('; ')
              + `. An instant cast holds you ${+Math.max(a.prof.instant.occupancy, holdFloor).toFixed(2)}s where the cast bar holds `
              + `${+a.occupancy.toFixed(2)}s`
              + (rider > 0 ? ', and the per-cast figure here is the average over both kinds' : ''),
          };
        })()
        : {}),
      // A press whose status a returning charge extends says how often that
      // happened: the status's life on its row is not the life it had here.
      ...((a.applies?.self ?? []).some((b) => b.extendOn && acc.extended.get(b.status) > 0)
        ? (() => {
          const b = a.applies.self.find((x) => x.extendOn && acc.extended.get(x.status) > 0);
          const n = acc.extended.get(b.status) / rolls;
          return {
            why: `${b.name ?? b.status} was extended ${+n.toFixed(1)} times over ${+casts.toFixed(1)} presses, ${b.extendOn.amount}s each time `
              + `a weapon skill got a charge back while it stood - ${+(lifeOf(b) + n * b.extendOn.amount / Math.max(casts, 1)).toFixed(1)}s a press `
              + `where its row says ${lifeOf(b)}s`,
          };
        })()
        : {}),
      // A press whose recasts are uses of their own says what they were.
      ...(acc.recast?.get(a.prof.id)?.fires > 0
        ? (() => {
          const ru = acc.recast.get(a.prof.id);
          const chains = ru.chains / rolls;
          // (The count the press is priced at, where its shots read it.)
          const shot = (rotation.shots ?? []).find((s) => s.parent === a.prof.id);
          return {
            recastUses: ru.fires / rolls,
            why: (shot?.read ? `${shot.read}; ` : '')
              // (A press that lays more uses than it is priced at, or uses its
              // row does not let the reader count, says so: the rest are
              // listed as not modelled, not called absent.)
              + (ru.uses == null
                ? `each press is priced at ${ru.plays} use${ru.plays === 1 ? '' : 's'} of its recast, and how many it hands over is not `
                  + `read (see what is not modelled) - one throw each, and this line is the damage of ${ru.plays === 1 ? 'that throw' : `those ${ru.plays}`}`
                : ru.uses > ru.plays
                  ? `each press lays ${ru.uses} uses of its recast and is priced at ${ru.plays} - the other ${ru.uses - ru.plays} are not read `
                    + `(see what is not modelled) - one throw each, and this line is the damage of ${ru.plays === 1 ? 'that throw' : `those ${ru.plays}`}`
                  : `each press is ${ru.plays} use${ru.plays === 1 ? '' : 's'} of its recast, one throw each, and this line is the damage of `
                    + `${ru.plays === 1 ? 'that throw' : `all ${ru.plays}`}`)
              + `: ${+(ru.fires / rolls).toFixed(1)} uses of the recast in the fight`
              + (ru.spark > 0 ? `, each paying ${ru.spark} Spark` + (chains > 0 ? ` or taking the chain (${+chains.toFixed(1)} did)` : '') : '')
              + (ru.plays > 1
                ? `, thrown back to back from the press: each holds you ${+ru.hold.toFixed(2)}s and the next waits out its `
                  + `${+ru.cooldown.toFixed(2)}s cooldown, ${+ru.time.toFixed(2)}s of yours a press`
                : `, thrown from the press: it holds you ${+ru.hold.toFixed(2)}s`)
              + ' - a throw never made runs out with its stack and deals nothing',
          };
        })()
        : {}),
      // An ultimate says what armed it and how often (`ults`).
      ...(a.ult && acc.ults
        ? (() => {
          const u = a.ult, tl = acc.ults[ults.indexOf(a)] ?? { events: 0, taken: 0, arms: 0, lost: 0, open: 0 };
          const n = (x) => +(x / rolls).toFixed(1);
          const host = u.fromName ?? u.from;
          return {
            ultimate: { on: u.on, cap: u.cap, counted: tl.events / rolls, taken: tl.taken / rolls, arms: tl.arms / rolls, lost: tl.lost / rolls, open: (tl.open ?? 0) / rolls, window: u.window },
            why: (tl.fed ? 'armed and ended where the log\'s own rows of its status say'
              : u.on === 'timer'
              ? `armed by ${u.cap} pickups of what ${host} drops every ${u.drop?.every}s of combat (${n(tl.events)} dropped in this fight), `
                + `${pickupShare === 1 ? 'every one' : `${Math.round(pickupShare * 100)}% of them`} taken as walked into (--pickups)`
                + (u.drop?.heldWhileArmed ? ' - none while it is armed' : '')
              : `armed by ${u.cap} physical hits of your presses and swings (${Math.round(tl.events / rolls)} counted in this fight, none while it is armed)`)
              + `${tl.fed ? '' : ', from a cold start'}: armed ${n(tl.arms)} times, each for ${Number.isFinite(u.window) ? `${u.window}s` : 'as long as it waits'} `
              + `(${u.procName ?? u.proc})${u.slot ? ` in the ${u.slot === 'SignatureSkill' ? 'Signature' : u.slot} slot, which presses nothing else meanwhile`
                : u.slotUnread ? ' in a slot this build\'s data does not name to the fight - priced as taking none (see what is not modelled)' : ''}; `
              + `pressed like any weapon skill - its hits, its time, what its hits lay on the target and what rides a weapon skill's use`
              + (tl.lost > 0 ? `; ${n(tl.lost)} window${tl.lost / rolls === 1 ? '' : 's'} ran out unpressed` : '')
              + (tl.open > 0 ? `; ${tl.open / rolls === 1 ? 'one' : n(tl.open)} still open when the fight ended` : ''),
          };
        })()
        : {}),
      // A press whose payload is the OTHER cooldowns says what it handed them
      // (`pressGiven`): it deals nothing itself.
      ...(acc.pressGiven?.has(a.prof.id)
        ? (() => {
          const pg = acc.pressGiven.get(a.prof.id);
          const n = (x) => +(x / rolls).toFixed(1);
          const fills = (a.out?.gains ?? []).filter((g) => g.amount > 0).map((g) => `${+g.amount.toFixed(0)} ${g.atb}`);
          return {
            why: [
              pg.charges > 0 ? `its presses handed ${n(pg.charges)} charges back to weapon skills that were cooling down (one a skill, `
                + 'what had recharged of the next dropped; a skill already ready gets nothing)' : null,
              pg.seconds > 0 ? `${n(pg.seconds)}s off your other class skills` : null,
              pg.conduit > 0 ? `${n(pg.conduit)}s off its own cooldown from your conduit triggers` : null,
              fills.length ? `each press also gives ${fills.join(', ')}` : null,
            ].filter(Boolean).join('; '),
          };
        })()
        : {}),
      // A press whose price is a BANK owes the reader the count it spent -
      // without it the number is three times the tooltip's and nothing says
      // why.
      // A press worth the shots it hands its sub-skill says how many (where
      // its recast uses were played, their line above says it with the time).
      ...((rotation.shots ?? []).some((s) => s.parent === a.prof.id) && !(acc.recast?.get(a.prof.id)?.fires > 0)
        ? { why: rotation.shots.find((s) => s.parent === a.prof.id).why } : {}),
      ...(acc.stackMult && acc.stackMult.skill === a.prof.id && acc.stackMult.presses > 0
        ? (() => {
          const k = acc.stackMult.spent / acc.stackMult.presses;
          return {
            why: `${k.toFixed(1)} stacks of ${acc.stackMult.statusName} on average, `
              + `+${Math.round(acc.stackMult.per * 100)}% each - x${(1 + acc.stackMult.per * k).toFixed(2)} `
              + `on the first target it hits. Every OTHER active press and every use of a weapon sub-skill banks one, to a cap of `
              + `${acc.stackMult.cap}, and the whole bank is lost if ${acc.stackMult.window}s pass `
              + 'between presses',
          };
        })()
        : {}),
      // ...and one that spends the TARGET's stacks says what they and its
      // register made of it (`tBank`).
      ...(acc.targetBank && rotation.targetBank?.spender === a.prof.id && acc.targetBank.presses > 0
        ? (() => {
          const tb = rotation.targetBank, e = acc.targetBank;
          const n = (x) => +(x / rolls).toFixed(1);
          const bare = e.presses - e.withProc;
          const feeds = (tb.feeds ?? []).map((f) => f.name);
          if (!feeds.length) return { why: `nothing in this build lays ${tb.statusName} on the target, so each cast is its bare hit` };
          return {
            why: [
              tb.register && e.withProc > 0
                ? `${n(e.withProc)} of its ${n(e.presses)} casts found ${tb.register.name} up (put up on the roll that hands it back, `
                  + `${tb.register.life}s), which counts as ${tb.register.counts} stacks of ${tb.statusName} spent and spends none` : null,
              bare > 0
                ? `${tb.register && e.withProc > 0 ? 'the other' : 'its'} ${n(bare)} spent ${(e.spent / bare).toFixed(1)} of the target's ${tb.statusName} stacks on average, `
                  + `up to ${tb.most}` : null,
              `+${Math.round(tb.per * 100)}% each in its own bracket`
                + (tb.critAt != null ? `; ${n(e.forced)} reached ${tb.critAt} and were certain critical strikes` : ''),
              `${feeds.join(' and ')} lays a stack on the target for every damage instance of your weapon skills but ${tb.name}'s, `
                + `to a cap of ${tb.cap}, and nothing takes them off but a spend`,
            ].filter(Boolean).join('; '),
          };
        })()
        : {}),
    });
    // A press a status hands its parent's slot says so, and a throw that
    // bounces in a ground says how often it found one and what that added.
    if (a.recast?.after === 'parent' || a.groundBounce) {
      const l = lines[lines.length - 1];
      const gb = a.groundBounce;
      const extra = gb && e.latched > 0
        ? `${+(e.latched / rolls).toFixed(1)} of its ${+casts.toFixed(1)} throws held ${gb.groundName}'s ground and bounced in it (rank ${gb.minRank}), `
          + `${+(e.reHits / rolls).toFixed(1)} hits more on the target: ASSUMED one pass over it every ${+(1 / gb.rate).toFixed(2)}s on average while the `
          + `ground stands - a diameter through the target, ${gb.speed} m/s across ${gb.range} m - and half a pass after it ends; each bounce `
          + 'clears the throw\'s wait on the target, and each pass is priced as the press\'s own hit'
        : gb ? `none of its throws found ${gb.groundName}'s ground` : null;
      l.why = [l.why, a.recast?.after === 'parent' ? a.recast.why : null, extra].filter(Boolean).join('; ');
    }
    // A press whose status its script hands every hero of the caster's party
    // in range (`party`, skills.mjs): this fight has one hero, so it is hers -
    // and what it would give the others of a party is in no number.
    // A press whose own control waits on another says how often it found one.
    for (const c of ccIfOnFoe?.get(a.prof.id) ?? []) {
      const tl = acc.ccIf?.get(a.prof.id);
      if (!tl) continue;
      const l = lines[lines.length - 1];
      l.why = [l.why, `its ${c.name} (${c.duration}s) lands only on a target already under a ${c.ifType}: `
        + `${+(tl.landed / rolls).toFixed(1)} of its ${+(tl.presses / rolls).toFixed(1)} presses found one at the hit`
        + (c.lands ? '' : ', and this target refuses it')].filter(Boolean).join('; ');
    }
    const party = [...new Set((a.applies?.self ?? []).filter((b) => b.party).map((b) => b.name ?? b.status))];
    if (party.length) {
      const l = lines[lines.length - 1];
      l.why = [l.why, `${party.join(', ')} goes to every hero of your party in range; this fight has one hero, `
        + 'so it is yours alone, and what it gives the others of a party is not priced'].filter(Boolean).join('; ');
    }
  }
  // A STACK COUNTER, priced AFTER the fight rather than played inside it -
  // now only where the status a full counter puts up does not read (`ults`
  // plays the rest in the fight: both rows of build 25959898).
  //
  // The rate is `qualifying events / maxStacks`, and the fight counts its own
  // events - so this needs no new castable and, deliberately, gives the
  // rotation search nothing to reorder around. Injecting it as a pressable
  // instead was measured to send the search to WORSE plans (436 -> 413/423),
  // the same local-optimum failure the talent search shows, so the price was
  // landed analytically on a line of its own. (An ultimate in `ults` is
  // pressable only inside the window its counter opens - the press is the
  // game's, its uses raise what a weapon skill's use raises - and whether the
  // search fares worse for it is what the default optimizes say.)
  //
  // THE FIGHT STARTS COLD - no banked stacks. `GS_Nova_Passive_Stack` has no
  // authored duration, so in game its stacks survive the pull and a meter can
  // show twice the steady-state rate on a warm character. `floor` is what makes
  // the cold start honest: 99 stacks at the bell are 99 stacks nobody spent,
  // the same convention the pool dots' un-ticked tail already follows.
  const physicalHits = mean((x) => x.physicalHits ?? 0);
  for (const sp of stackProcs ?? []) {
    // (An ultimate whose arming status reads is played in the fight -
    // `ults` - and has its line there.)
    if (ults.some((u) => u.ult === sp)) continue;
    // The timed shape's clock is combat time, not an event count: a pickup
    // every period/cap seconds, cap pickups to arm.
    // ...OF THE DROPS THE HERO WALKS INTO. The timer makes the drops; a stack
    // is one collected, and how many are is not in the data - the drop lands
    // at a random spot some units off and lies there a few seconds. The
    // fight takes the share it is told (`pickupShare`, 1 unless stated:
    // every drop, the moment it lands) and the build is told that it did.
    const fires = sp.on === 'timer'
      ? Math.floor(elapsed * pickupShare / (sp.period > 0 ? sp.period : Infinity) + 1e-9)
      : Math.floor(physicalHits / sp.cap);
    if (!(fires > 0)) continue;
    const prof = sp.prof;
    const out = sp.out;
    if (!prof || !out) continue;
    lines.push({
      id: prof.id, name: prof.name, kind: 'triggered', source: sp.from,
      perCast: { damage: out.damage, heal: out.heal, shield: out.shield },
      total: { damage: out.damage * fires, heal: out.heal * fires, shield: out.shield * fires },
      hits: (out.hits ?? 1) * fires,
      interval: fires > 0 ? elapsed / fires : Infinity, share: 0,
      postHoc: true,
      why: sp.on === 'timer'
        ? `one per ${+(sp.period / pickupShare).toFixed(1)}s of combat - a pickup dropped every ${sp.period / sp.cap}s, `
          + `${pickupShare === 1 ? 'every one' : `${Math.round(pickupShare * 100)}% of them`} taken as walked into (--pickups), `
          + `${sp.cap} to arm - from a cold start`
        : `one per ${sp.cap} physical hits (${Math.round(physicalHits)} in this fight), `
          + 'from a cold start - no stacks carried in',
    });
  }

  // The projectiles a finisher holds: a line for its shards and one for its
  // pillar, under the finisher's own row (the log names them so).
  const avgSplit = (x) => (x ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v / rolls])) : null);
  // A BURN A LINE'S CRITICAL HIT LEAVES: one line, its ticks that landed.
  for (const b of rotation.critBurns ?? []) {
    const e = acc.burn?.get(b.status);
    if (!e || !(e.hits > 0)) continue;
    const hits = e.hits / rolls, damage = e.damage / rolls;
    lines.push({
      id: b.status, name: b.name, kind: 'over time', source: b.from,
      perCast: { damage: damage / hits, heal: 0, shield: 0 }, total: { damage, heal: 0, shield: 0 },
      hits, interval: elapsed / hits, share: 0, affinity: affinitiesOf(b.prof),
      ...splitOf({ split: { ncDamage: damage, ncHits: hits, cDamage: 0, cHits: 0 } }, damage, fightsRolled),
      why: `${Math.round(b.share * 100)}% of a critical ${b.onName} hit, over ${b.ticks} ticks ${b.tick}s apart (${b.fromName}): `
        + `lit ${+(e.laid / rolls).toFixed(1)} times in this fight, and a new one replaces what was left of the last`,
    });
  }

  // A STEP A BLOCK PLAYS: one line, what a replay's rows struck of it.
  for (const b of rotation.blockStrikes ?? []) {
    const e = acc.block?.get(b.status);
    if (!e || !(e.fires > 0)) continue;
    const fires = e.fires / rolls;
    lines.push({
      id: b.status, name: b.name, kind: 'triggered', source: b.from,
      perCast: { damage: e.damage / e.fires, heal: e.heal / e.fires, shield: e.shield / e.fires },
      total: { damage: e.damage / rolls, heal: e.heal / rolls, shield: e.shield / rolls },
      hits: e.hits / rolls, interval: elapsed / fires, share: 0, affinity: affinitiesOf(b.prof),
      ...splitOf({ split: avgSplit(e.split) }, e.damage / rolls, fightsRolled),
      why: `a block while it stands (${b.fromName}): ${+fires.toFixed(1)} in this fight, where the capture's rows played it`
        + (b.cut ? `, ${b.cut.seconds}s off ${b.cut.name} each` : ''),
    });
  }

  // A MARK ITS OWN APPLICATIONS SET OFF: one line, what it dealt in the fight.
  for (const mp of markProcs ?? []) {
    const e = acc.mark?.get(mp.status);
    if (!mp.prof || !mp.out || !e || !(e.fires > 0)) continue;
    const fires = e.fires / rolls, n = (x) => +(x / rolls).toFixed(1);
    lines.push({
      id: mp.prof.id, name: mp.prof.name, kind: 'triggered', source: mp.appliers.join('+'),
      perCast: { damage: e.damage / e.fires, heal: e.heal / e.fires, shield: e.shield / e.fires },
      total: { damage: e.damage / rolls, heal: e.heal / rolls, shield: e.shield / rolls },
      hits: e.hits / rolls, interval: elapsed / fires, share: 0, affinity: affinitiesOf(mp.prof),
      ...splitOf({ split: avgSplit(e.split) }, e.damage / rolls, fightsRolled),
      why: `set off when it is laid again while it stands${mp.byCombo ? ', which leaves it standing, and by your finisher\'s hit, which takes it off' : ''}`
        + ` - laid ${n(e.laid)} times in this fight${mp.byCombo ? `, set off ${n(e.byCombo)} times by a finisher and ${n(e.fires - e.byCombo)} by a new one` : ''}`
        + `${Number.isFinite(mp.life) ? `; it lives ${mp.life}s` : ''}`,
    });
  }

  // A counter every Magic hit climbs: one line per counter, its pops.
  for (const c of magicCounters ?? []) {
    const e = acc.mc?.get(c.status);
    if (!c.prof || !e || !(e.fires > 0)) continue;
    const fires = e.fires / rolls;
    lines.push({
      id: c.status, name: c.name ?? c.prof.name, kind: 'triggered', source: c.host,
      perCast: { damage: e.damage / e.fires, heal: 0, shield: 0 },
      total: { damage: e.damage / rolls, heal: 0, shield: 0 },
      hits: e.hits / rolls, interval: elapsed / fires, share: 0,
      why: `its step plays at ${c.cap} stacks on the target, one for each non-periodic Magic hit of yours`
        + (c.critExtra ? ' and one more for each that crits' : '')
        + (c.feeders?.length ? `, ${c.feeders.map((f) => `${Math.round(f.chance * 100)}% more on each hit of ${f.name}`).join(', ')}` : '')
        + ` - ${+(e.fed / rolls).toFixed(1)} stacks laid in this fight, from a cold start (a summon's hit lays none)`,
    });
  }

  for (const b of attackCharges ?? []) {
    const e = acc.ac?.get(b.status);
    if (!b.prof || !e || !(e.fires > 0)) continue;
    const fires = e.fires / rolls;
    lines.push({
      id: `${b.status}#${b.step}`, name: b.name, kind: 'triggered', source: b.host,
      perCast: { damage: e.damage / e.fires, heal: 0, shield: 0 },
      total: { damage: e.damage / rolls, heal: 0, shield: 0 },
      hits: fires, interval: elapsed / fires, share: 0, affinity: affinitiesOf(b.prof),
      ...splitOf({ split: avgSplit(e.split) }, e.damage / rolls, fightsRolled),
      why: `one charge laid by each use of your weapon skills, up to ${b.cap}, and spent by the next damage instance of an attack: `
        + `${+(e.laid / rolls).toFixed(1)} laid, ${+fires.toFixed(1)} spent${e.lost > 0 ? `, ${+(e.lost / rolls).toFixed(1)} uses at the cap` : ''}`
        + (b.crits?.length ? `; ${+(e.crits / rolls).toFixed(1)} finishers found one standing and were certain critical strikes` : '')
        + (b.debuff ? `; each hit lays ${b.debuff.name}'s debuff on the target (${b.debuff.affixes.map((a) => `${a.target.attribute} ${+(a.val * 100).toFixed(1)}%`).join(', ')} a stack, up to ${b.debuff.cap}, ${b.debuff.duration}s)` : ''),
    });
  }
  for (const b of shardBanks ?? []) {
    const e = acc.shard?.get(b.host);
    if (!b.shard?.out || !e || !(e.fires > 0)) continue;
    const fires = e.fires / rolls, shards = e.shards / rolls;
    if (shards > 0) {
      lines.push({
        id: `${b.host}#${b.step}`, name: b.bankName, kind: 'triggered', source: b.host,
        perCast: { damage: e.damage / e.shards, heal: 0, shield: 0 },
        total: { damage: e.damage / rolls, heal: 0, shield: 0 },
        hits: shards, interval: elapsed / shards, share: 0, affinity: affinitiesOf(b.shard.prof),
        ...splitOf({ split: avgSplit(e.split) }, e.damage / rolls, fightsRolled),
        why: `one laid by each critical hit of your weapon skills, up to ${b.cap}, and every one fired by your next ${b.hostName}: `
          + `${+(shards / fires).toFixed(2)} a finisher over ${+fires.toFixed(1)} finishers`
          + (e.capped > 0 ? `, ${+(e.capped / rolls).toFixed(1)} crits lost to the cap` : ''),
      });
    }
    const pillars = e.pillars / rolls;
    if (b.pillar && b.pillarPriced?.out && pillars > 0) {
      lines.push({
        id: `${b.host}#${b.pillar.step}`, name: b.pillar.name ?? b.pillar.step, kind: 'triggered', source: b.host,
        perCast: { damage: e.pillarDamage / e.pillars, heal: 0, shield: 0 },
        total: { damage: e.pillarDamage / rolls, heal: 0, shield: 0 },
        hits: pillars, interval: elapsed / pillars, share: 0, affinity: affinitiesOf(b.pillarPriced.prof),
        ...splitOf({ split: avgSplit(e.pillarSplit) }, e.pillarDamage / rolls, fightsRolled),
        why: `one laid for every ${b.pillar.every} ${b.bankName} fired, from rank ${b.pillar.minRank}, and fired by the ${b.hostName} after it`,
      });
    }
  }

  // A detonating mark: one line per mark, its stacks spent inside the fight.
  for (const dt of detonations ?? []) {
    const e = acc.deto?.get(dt.status);
    if (!dt.prof || !dt.out || !e || !(e.fires > 0)) continue;
    const fires = e.fires / rolls;
    const by = (dt.applierNames ?? dt.appliers).join(', ');
    const lost = Number.isFinite(dt.window) ? `, lost if ${dt.window}s pass without one` : '';
    lines.push({
      id: `${dt.status}#${dt.step}`, name: dt.name ?? dt.prof.name, kind: 'triggered', source: dt.appliers.join('+'),
      perCast: { damage: (e.damage / rolls) / fires, heal: 0, shield: 0 },
      total: { damage: e.damage / rolls, heal: 0, shield: 0 },
      hits: fires, interval: elapsed / fires, share: 0,
      why: dt.spender === 'combo'
        ? `played when your next finisher's hit finds it on the target and consumes it - laid by each hit of ${by}${lost}`
          + (dt.also ? `; from rank ${dt.also.minRank} the consume also puts ${dt.also.status}${dt.also.carries ? ` (${dt.also.carries})` : ''} on you, which is not in this number` : '')
        : dt.spender === 'cap'
          ? `played each time ${dt.cap} stacks fill on the target - one stack per hit of ${by}${lost} - and the full stack is gone with it`
          : `${+(e.stacks / e.fires).toFixed(1)} stacks on average (of ${dt.cap}) when a Magic weapon skill's hit `
            + `detonates it - one stack per hit of ${by}${lost}; the step is priced per stack`,
    });
  }

  // A counted register's SECOND SPENDER: the volley a Signature press fires
  // off the stacks it holds (Bladeleaf), one line per register.
  for (const w of (rotation.wsRiders ?? []).filter((x) => x.otherSpend?.prof)) {
    const e = acc.volley?.get(w.status);
    if (!e || !(e.volleys > 0)) continue;
    const os = w.otherSpend, n = e.volleys / rolls;
    const armer = w.armedBy === 'combo' ? 'finisher' : 'cast';
    lines.push({
      id: w.status, name: os.prof.name ?? w.status, kind: 'triggered', source: w.from,
      perCast: { damage: e.damage / e.thrown, heal: 0, shield: 0 },
      total: { damage: e.damage / rolls, heal: 0, shield: 0 },
      hits: e.hits / rolls, interval: elapsed / n, share: 0,
      why: `the stacks ${os.armerName ?? w.from} puts on you - one a ${armer}`
        + (os.perHit > 0 ? `, and ${Math.round(os.perHit * 100)}% more a hit it lands` : '')
        + `, up to ${os.cap}, all gone ${os.duration}s after the last - fired at the target by each Signature press while they stand, `
        + `one projectile a stack: ${+n.toFixed(1)} volleys of ${+(e.thrown / e.volleys).toFixed(2)} on average. `
        + `The next weapon skill takes the +${Math.round(w.amount * 100)}% and ends them instead whenever it comes first`,
    });
  }

  // A STATUS CAUGHT OFF A THROW: one line for the volleys its stacks bought
  // (`cvState`), with its crit halves where every fight kept them.
  for (const v of rotation.catchVolleys ?? []) {
    const e = acc.catchVolley?.get(v.prof.id);
    if (!e || !(e.volleys > 0)) continue;
    const per = (x) => x / rolls, r1 = (x) => +(+x).toFixed(1), pct = (x) => Math.round(x * 100);
    const sp = e.whole ? Object.fromEntries(Object.entries(e.split).map(([k, x]) => [k, x / rolls])) : null;
    const whole = sp && Math.abs(sp.ncDamage + sp.cDamage - e.damage / rolls) <= 1e-6 * (e.damage / rolls);
    lines.push({
      id: v.prof.id, name: v.name ?? v.prof.name ?? v.status, kind: 'triggered', source: v.source ?? v.from,
      perCast: { damage: e.damage / e.thrown, heal: 0, shield: 0 },
      total: { damage: per(e.damage), heal: 0, shield: 0 },
      hits: per(e.hits), interval: elapsed / per(e.volleys), share: 0,
      ...(whole ? { split: sp } : {}),
      why: `${v.fromName ?? v.from} thrown ${r1(per(e.throws))} times and caught ${r1(per(e.caught))} of them (${pct(catchShare)}% of the throws taken as walked into, --catches), `
        + `each catch setting ${v.name} to ${v.laid} stack${v.laid === 1 ? '' : 's'}; ${r1(per(e.volleys))} of the ${r1(per(e.uses))} weapon-skill uses after them `
        + `spent one and threw ${v.count} projectiles, ${pct(volleyLands)}% of them taken to reach the target (--volley-lands): `
        + `${r1(e.thrown / e.volleys)} a volley`
        + (catchShare > 0 && v.movers?.length ? `; ${v.movers.map((m) => m.name).join(' and ')} not pressed while a catch was in the air (it moves you off the spot), `
          + `${r1(per(e.held))} of the catches waited on` : ''),
    });
  }

  // THE OBJECT BANK (Shadow Blades): one line for its shots, and one for
  // each thing its hits or its spender pay (`objectBank` above).
  if (objectBank?.shot && acc.bank) {
    const B = acc.bank, ob = objectBank, per = (x) => x / rolls;
    const r1 = (x) => +(+x).toFixed(1), r2 = (x) => +(+x).toFixed(2);
    const throws = per(B.throws ?? 0), thrown = per(B.thrown ?? 0), shots = per(B.shots ?? 0);
    const pressedIds = new Set(actives.map((a) => String(a.via ?? a.prof.id).split('#')[0]));
    const layIds = [...new Set([...ob.movers, ...ob.laidBy])];
    const layers = layIds.filter((id) => pressedIds.has(id)).map((id) => ob.names?.[id] ?? id);
    const idle = layIds.filter((id) => !pressedIds.has(id)).map((id) => ob.names?.[id] ?? id);
    const said = [];
    if (idle.length) said.push(`${idle.join(', ')} would lay one too, and this fight never presses ${idle.length > 1 ? 'them' : 'it'}`);
    for (const x of ob.onThrow) {
      if (x.kind === 'buff') said.push(`${x.name}: ${r1(per(B.opens?.[x.status] ?? 0))} throws of ${x.min} or more put up ${x.statusName} (${x.duration}s)`);
      else if (x.kind === 'reset') said.push(`${x.name}: ${r1(per(B.resets ?? 0))} throws of ${x.min} or more reset ${x.targetName}, ${r1(per(B.resetsGiven ?? 0))} of them while it was cooling down`);
      else if (x.kind === 'stage') said.push(`${x.name}: ${r1(per(B.stage?.spent ?? 0))} stacks of ${x.statusName} spent by ${r1(per(B.stage?.presses ?? 0))} weapon skills at +${r2(x.per * 100)}% each (in their own lines), ${r1(per((B.stage?.added ?? 0) - (B.stage?.spent ?? 0)))} lost to its ${x.life}s life`);
    }
    for (const h of ob.onHit) {
      if (h.kind === 'debuff') said.push(`${h.name}: ${h.statusName} put back on the target by every shot (${h.duration}s)`);
      if (h.kind === 'relay') said.push(`${h.name}: ${r2(per(B.relaid ?? 0))} blades laid again by critical shots`);
    }
    if (ob.onCast.length) said.push(`${ob.onCast.map((c) => c.name).join(', ')}: ${r1(per(B.orbitAdded ?? 0))} ${ob.orbit?.name ?? 'orbiting'} stacks in all`);
    if (ob.phantom) said.push(`${ob.phantom.name}: ${r2(per(B.phantoms ?? 0))} shots off the orbiting ones, which stay`);
    if (shots > 0) {
      lines.push({
        id: `${ob.host}#${ob.shotStep}`, name: ob.name, kind: 'triggered', source: ob.host,
        perCast: { damage: per(B.shotDamage) / shots, heal: 0, shield: 0 },
        total: { damage: per(B.shotDamage), heal: 0, shield: 0 },
        hits: per(B.hits), interval: elapsed / shots, share: 0,
        why: `a blade laid by each press of ${layers.join(', ') || 'nothing in this build'} (${r1(per(B.laid ?? 0))} in the fight, `
          + `${ob.life}s each, the newest ${ob.cap} kept: ${r1(per(B.trimmed ?? 0))} pushed out, ${r1(per(B.expired ?? 0))} ran out), `
          + `thrown by each chain finisher with ${ob.orbit ? `every ${ob.orbit.name} stack` : 'nothing else'}: ${r1(throws)} throws of `
          + `${throws > 0 ? r2(thrown / throws) : 0} on average${(B.emptyThrows ?? 0) > 0 ? `, ${r1(per(B.emptyThrows))} of them empty` : ''}`
          + `. The blade is in combat from the first press, and every throw reaches the target. ${said.join('; ')}`.replace(/\. $/, ''),
      });
    }
    const heal = ob.onHit.find((h) => h.kind === 'heal');
    if (heal && (B.healShare ?? 0) > 0) {
      lines.push({
        id: `${heal.id}#${heal.step}`, name: heal.name, kind: 'triggered', source: heal.id,
        perCast: { damage: 0, heal: per(B.healShare) / Math.max(1e-9, per(B.hits)), shield: 0 },
        total: { damage: 0, heal: per(B.healShare), shield: 0 },
        hits: per(B.hits), interval: elapsed / Math.max(1e-9, shots), share: 0,
        why: `${r2(heal.share * 100)}% of every ${ob.name} shot's damage healed back, at the sheet's HealGivenMultiplier`,
      });
    }
    const mark = ob.onHit.find((h) => h.kind === 'mark');
    if (mark && (B.marks?.fires ?? 0) > 0) {
      const fires = per(B.marks.fires);
      lines.push({
        id: `${mark.status}#${mark.step}`, name: mark.statusName, kind: 'triggered', source: mark.id,
        perCast: { damage: per(B.marks.damage) / fires, heal: per(B.marks.heal) / fires, shield: 0 },
        total: { damage: per(B.marks.damage), heal: per(B.marks.heal), shield: 0 },
        hits: fires, interval: elapsed / fires, share: 0,
        why: `${r2(mark.chance * 100)}% of ${ob.name}'s hits mark the target, to ${mark.cap}, ${mark.life}s from the last (one of your statuses there, `
          + `at the chance one stands); each ${mark.spenderName} spends `
          + `them for its ${mark.step} step once per mark (ScaleWithStacks): ${r2(per(B.marks.spent) / fires)} marks a spend on average, `
          + `and ${r2(mark.heal * 100)}% of that healed back (the step's dynamic value - getStepEffectVal@3848 returns one before its `
          + `scaling path, so its own ${mark.healScaling.map((s) => `${s.ratio} x ${s.atb}`).join(' + ') || 'scaling'} is not added`
          + `${mark.healUnmodifiable ? '; the effect is Unmodifiable, so the sheet\'s HealGivenMultiplier is not applied either' : ', at the sheet\'s HealGivenMultiplier'})`,
      });
    }
    const counter = ob.onHit.find((h) => h.kind === 'counter');
    if (counter && (B.counter?.fires ?? 0) > 0) {
      const fires = per(B.counter.fires);
      lines.push({
        id: `${counter.id}#${counter.step}`, name: counter.name, kind: 'triggered', source: counter.id,
        perCast: { damage: per(B.counter.damage) / fires, heal: 0, shield: 0 },
        total: { damage: per(B.counter.damage), heal: 0, shield: 0 },
        hits: per(B.counter.hits), interval: elapsed / fires, share: 0,
        why: `one ${counter.statusName} stack a ${ob.name} hit, ${counter.need} of them spent for its ${counter.step} at the target `
          + `(${counter.life}s from the last hit, or the count starts over); while any of it is left it is one of your statuses on the target`,
      });
    }
    const dot = ob.onHit.find((h) => h.kind === 'dot');
    if (dot && (B.dot?.damage ?? 0) > 0) {
      lines.push({
        id: dot.status, name: dot.name, kind: 'triggered', source: dot.id,
        perCast: { damage: per(B.dot.damage) / Math.max(1e-9, per(B.dot.apps)), heal: 0, shield: 0 },
        total: { damage: per(B.dot.damage), heal: 0, shield: 0 },
        hits: per(B.dot.apps), interval: elapsed / Math.max(1e-9, per(B.dot.apps)), share: 0,
        why: `put on the target by a throw any of whose shots crits (${r1(per(B.dot.apps))} times in the fight), its ${dot.duration}s started again by each: `
          + 'what it ticks while it stands, at the state of the throw that put it up; and one of your statuses on the target, at the share of the fight it stands in',
      });
    }
    const cast = ob.onCreate.find((c) => c.kind === 'cast');
    if (cast && (B.casts ?? 0) > 0) {
      const n = per(B.casts);
      lines.push({
        id: cast.id, name: cast.name, kind: 'triggered', source: cast.id,
        perCast: { damage: per(B.castDamage) / n, heal: per(B.castHeal ?? 0) / n, shield: 0 },
        total: { damage: per(B.castDamage), heal: per(B.castHeal ?? 0), shield: 0 },
        hits: n, interval: elapsed / n, share: 0,
        why: `a ${cast.castName} cast for every ${cast.cap} blades laid (${r1(n)} in the fight), at no cooldown of its own, priced as its cast is in this fight, `
          + (Object.keys(B.castGains ?? {}).length ? `what it gains paid (${Object.keys(B.castGains).join(', ')}) and ` : '')
          + ((B.castStatuses ?? 0) > 0 ? 'the statuses a press of it puts up in this build put up with each'
            : (B.castSlotted ?? 0) > 0 ? 'no status put up: a press of it puts up none in this build'
              : `no status put up: ${cast.castName} is not slotted, so what a press of it would put up is not read`)
          + ' - how the free cast is charged runs on the server, and is assumed (the audit)',
      });
    }
  }

  // A COUNTER THE BUILD'S OWN STATUS APPLICATIONS CLIMB, arming a cast of its
  // own - priced after the fight like the stack counters above, and for the
  // same reason. The count is the applications of ONE named status the fight
  // landed (onInflictStatusEval behind `status.kind == Skill.X`); a cast the
  // counter arms may itself land that status (`selfFeeds` per fire), which is
  // a fixed point of a few rounds. `floor`, from a cold start, like the rest.
  const eventProcFacts = [];
  for (const [i, ep] of (rotation.eventProcs ?? []).entries()) {
    const count = mean((x) => x.applyCounts?.[i] ?? 0);
    let fires = Math.floor(count / ep.cap);
    for (let round = 0; round < 12 && ep.selfFeeds > 0; round++) {
      const next = Math.floor((count + fires * ep.selfFeeds) / ep.cap);
      if (next === fires) break;
      fires = next;
    }
    eventProcFacts.push({ id: ep.prof.id, counted: count, cap: ep.cap, fires });
    if (!(fires > 0)) continue;
    const out = cast(ep.prof, bare);
    lines.push({
      id: ep.prof.id, name: ep.prof.name, kind: 'triggered', source: ep.source ?? ep.from,
      perCast: { damage: out.damage, heal: out.heal, shield: out.shield },
      total: { damage: out.damage * fires, heal: out.heal * fires, shield: out.shield * fires },
      hits: (out.hits ?? 1) * fires,
      interval: elapsed / fires, share: 0,
      postHoc: true,
      // (Played more than once, the count is the mean of the fights or the
      // timelines, and the fires are priced off that mean.)
      why: `${ep.why} - ${Math.round(count)} counted in this fight`
        + (rolls > 1 ? ` (the mean of its ${rolls} ${rand ? 'rolled fights' : 'timelines'})` : '')
        + (ep.selfFeeds > 0 ? `, plus ${ep.selfFeeds} from each cast of its own` : '')
        + ', from a cold start',
    });
  }

  // A USE RIDER'S STEP (see `useRegs` in runOne): one per critical hit the
  // owner landed while the rider's cooldown ran, counted inside the fight and
  // priced after it - the step is no press and no swing, and what it rides is
  // every line at once. Priced against the bare state, every counted stack at
  // the mean the fight held it at: which buffs stood at each of those hits is
  // not carried over (a floor of a few percent under a mastery buff the build
  // keeps up).
  const useRiderFacts = [];
  for (const [i, u] of (rotation.useRiders ?? []).entries()) {
    const fires = mean((x) => x.useRiders?.[i]?.fires ?? 0);
    const crits = mean((x) => x.useRiders?.[i]?.crits ?? 0);
    useRiderFacts.push({ from: u.from, name: u.name, fires, crits, every: u.every, spenders: u.spenders ?? [] });
    if (!u.critStep || !(crits > 0)) continue;
    // (every stack the fight counted at the mean it held - `meanStackState`)
    const out = cast(u.critStep.prof, meanStackState(stackBuffs.map((sb, k) => mean((x) => x.stackBuffs?.[k]?.mean ?? sb.cap))));
    if (!(out.damage > 0)) continue;
    const tally = {};
    splitTally(tally, out, crits);
    lines.push({
      id: u.critStep.prof.id, name: u.name, kind: 'triggered', source: u.source ?? u.from,
      affinity: affinitiesOf(u.critStep.prof),
      perCast: { damage: out.damage, heal: out.heal, shield: out.shield },
      total: { damage: out.damage * crits, heal: out.heal * crits, shield: out.shield * crits },
      hits: (out.hits ?? 1) * crits,
      interval: elapsed / crits, share: 0,
      postHoc: true,
      ...(fightsRolled === 1 ? { split: tally.split } : {}),
      why: `its ${u.critStep.stepId} step, once per critical hit of your own while its ${u.every}s cooldown runs - `
        + `${+crits.toFixed(1)} of them in this fight (a summon's critical hit plays none); `
        + `${+fires.toFixed(1)} presses spent the cooldown, each for +${Math.round(u.amount * 100)}% in its ${u.bracketRoot} bracket`,
    });
  }

  // The pets' own damage, on a FLAGGED line: real output, but the capture
  // attributes it to source=Summon_*, not the player, so source-filtered
  // verification must skip it - the flag is the skip.
  for (const [from, e] of acc.pet) {
    // A PROC-driven summon that never fired still gets its line. Zero because
    // the counter never filled is an answer, and the silent version of it is
    // the bug this whole path exists to fix: a weapon whose gimmick is worth
    // nothing in YOUR build has to say so, not vanish. A cast-hosted summoner
    // that dealt nothing keeps the old silence - it is in the rotation table
    // already, on its own press.
    const procDriven = !!e.trigger && e.trigger.on !== 'cast';
    if (!(e.damage > 0) && !procDriven) continue;
    const hits = e.hits / rolls;
    // The swings' crit halves, when every swing was priced with one die.
    const tally = {};
    if (fightsRolled === 1 && e.critRoll && e.damage > 0) splitTally(tally, { damage: e.damage / rolls, critRoll: e.critRoll }, 1, 1, hits);
    if (e.golem) {
      // The Spark Golem's (`golemWhy`): logged under the owner on build
      // 26954612 with no skill on the row, and named by capture.mjs from the
      // statuses its owner's proxy hooks lay on the hit's own instant.
      const split = e.splitSum && !e.splitLost ? Object.fromEntries(Object.entries(e.splitSum).map(([k, v]) => [k, v / rolls])) : null;
      lines.push({
        id: `${from}#pets`, name: `${e.name ?? e.prof?.name ?? e.unit} (summon)`, kind: 'summon', source: from,
        perCast: { damage: hits > 0 ? (e.damage / rolls) / hits : 0, heal: 0, shield: 0 },
        total: { damage: e.damage / rolls, heal: e.heal / rolls, shield: 0 },
        hits, interval: hits > 0 ? elapsed / hits : Infinity, share: 0,
        postHoc: true, petSource: true, petSkill: e.prof?.id ?? null, affinity: affinitiesOf(e.prof),
        ...splitOf({ split }, e.damage / rolls, fightsRolled),
        why: e.why,
      });
      continue;
    }
    lines.push({
      id: `${from}#pets`, name: `${e.prof?.name ?? e.unit} (summon)`, kind: 'summon', source: from,
      perCast: { damage: hits > 0 ? (e.damage / rolls) / hits : 0, heal: 0, shield: 0 },
      total: { damage: e.damage / rolls, heal: 0, shield: 0 },
      hits,
      interval: hits > 0 ? elapsed / hits : Infinity, share: 0,
      postHoc: true, petSource: true,
      // The row its swings are logged under: the pet's own attack.
      petSkill: e.prof?.id ?? null,
      affinity: affinitiesOf(e.prof),
      ...(tally.split ? { split: tally.split } : {}),
      why: `the ${e.unit}'s own swings while summoned - logged live under the pet's own skill (${e.prof?.id ?? '?'}): with the `
        + 'owner as source by probe v10, where verify compares it, and under source=the summon by older probes, where '
        + 'it cannot; the dps headline keeps it either way'
        + (e.trigger && e.trigger.on !== 'cast'
          ? `; ${Math.round(e.fires / rolls)} summoned over the fight, ${e.life}s each - `
            + (e.trigger.on === 'damageEvent'
              ? `${Math.round(e.trigger.chance * 100)}% per damage event to stack a counter `
                + `that summons at ${e.trigger.stacks} and spends the lot`
                + ((e.trigger.feeds ?? []).length
                  ? ', plus ' + e.trigger.feeds
                    .map((f) => `${f.amount} per ${f.name} cast`).join(' and ')
                  : '')
                + (e.trigger.alsoOnProxy
                  ? ', and the same roll on every hit a summon of yours lands (its onProxyDamage hook - '
                    + 'counted here at one roll per summon damage event, which is what the script says '
                    + 'and is not measured on this build)'
                  : '')
                + (e.trigger.alsoOnReceive
                  ? ', and the same roll fires when you are HIT, which this passive foe never does - '
                    + 'so this rate is a floor'
                  : '')
              : `${Math.round(e.trigger.chance * 100)}% per weapon-skill cast`)
          : ''),
    });
  }
  // Inner Demon's rank-3 shield: the life the reset costs, handed back as a
  // shield. The reset itself shows up as extra casts on the weapon-skill
  // lines; this line carries the defensive half.
  if (acc.wsReset && acc.wsReset.shield > 0) {
    const fires = acc.wsReset.fires / rolls;
    lines.push({
      id: `${acc.wsReset.from}#shield`, name: 'Inner Demon (shield)', kind: 'triggered', source: acc.wsReset.from,
      perCast: { damage: 0, heal: 0, shield: fires > 0 ? (acc.wsReset.shield / rolls) / fires : 0 },
      total: { damage: 0, heal: 0, shield: acc.wsReset.shield / rolls },
      hits: fires, interval: fires > 0 ? elapsed / fires : Infinity, share: 0, postHoc: true,
      why: 'the life the cooldown reset costs, returned as a shield at rank 3',
    });
  }

  const fillerTime = mean((x) => x.fillerTime);
  if (chainTime > 0 && fillerTime > 0) {
    const cycles = Math.max(1e-9, fillerTime / chainTime) * rolls;
    // ONE LINE PER LINK, not one for the chain. The aggregate row hid a named
    // ability: a damage meter listed "Mania" among the top rows and the model
    // appeared not to have it at all, when `GS_Nova_Combo` is the fourth link of
    // the greatsword chain and had been scored the whole time - 52 hits, 62.7
    // dps - with no way to see it. A reconciliation against a meter is a
    // per-ROW exercise, and this is the row it could not find.
    //
    // Each link fires once per cycle, so its recurrence IS the cycle time and
    // its share of the clock is its own occupancy over the cycle. The shares
    // still sum to `fillerTime / elapsed`, and the totals to what the aggregate
    // carried.
    for (const link of chain) {
      const dmg = (link.total?.damage ?? 0) / rolls;
      const heal = (link.total?.heal ?? 0) / rolls;
      const shield = (link.total?.shield ?? 0) / rolls;
      const fires = link.total?.fires ?? 0;
      if (!(dmg > 0 || heal > 0 || shield > 0)) continue;
      lines.push({
        id: link.prof.id, name: link.prof.name, kind: 'filler', source: link.source,
        // Its OWN count, not the cycle's. The links do not fire equally often:
        // a chain broken partway through pays link 1 more than link 4, which is
        // the whole reason a finisher is worth talking about separately.
        perCast: {
          damage: fires > 0 ? (link.total?.damage ?? 0) / fires : 0,
          heal: fires > 0 ? (link.total?.heal ?? 0) / fires : 0,
          shield: fires > 0 ? (link.total?.shield ?? 0) / fires : 0,
        },
        total: { damage: dmg, heal, shield },
        hits: (link.total?.hits ?? 0) / rolls,
        ...splitOf(link, dmg, fightsRolled),
        interval: fires > 0 ? elapsed / (fires / rolls) : chainTime,
        share: (link.prof.occupancy * (fires / rolls)) / elapsed,
        chainLink: true,
        // A finisher priced with a spent BANK owes the reader the count, the
        // same as a press that spends one - and so does a finisher that spent
        // marks. One finisher can carry both (a talent's bank and a weapon's
        // mark are separate registers in one bracket), so the sentences are
        // joined rather than the later spread replacing the earlier.
        ...(() => {
          if (!link.prof.isCombo) return {};
          const says = [];
          const more = {};
          if (rotation.comboBank && acc.comboBank?.combos > 0) {
            const k = acc.comboBank.spent / acc.comboBank.combos;
            const b = rotation.comboBank;
            says.push(`${k.toFixed(1)} stacks of ${b.name} spent per finisher on average, +${Math.round(b.per * 100)}% `
              + `each inside the hit's one damage bracket (cap ${b.cap}) - one stack per NEW ${b.feedName} laid `
              + '(a category already dosed lays none), the finisher\'s own included, which banks toward the next one');
          }
          if (rotation.comboRider && acc.comboMarkFires > 0) {
            more.markFires = acc.comboMarkFires / rolls;
            says.push(`${+(acc.comboMarkFires / rolls).toFixed(1)} of its ${+(fires / rolls).toFixed(1)} casts spent `
              + `${rotation.comboRider.statusName} - ${rotation.comboRider.name}'s mark, put on the target by a `
              + `weapon skill's hit${Number.isFinite(rotation.comboRider.window) ? ` and good for ${rotation.comboRider.window}s` : ''}`
              + ` - for +${Math.round(rotation.comboRider.amount * 100)}% on the hit that found it; the per-cast figure is `
              + 'the average over marked and unmarked casts');
          }
          return says.length ? { ...more, why: says.join('; ') } : {};
        })(),
      });
    }
  }
  for (const d of dots) {
    const e = acc.dot.get(d);
    if (!e || !e.ticks) continue;
    const ticks = e.ticks / rolls;
    // What a tick was WORTH ON AVERAGE, which since stacks landed is not the
    // snapshot amount: a tick of a stacking dot (Gash) is its own value times
    // however many stacks were on the target, so printing the one-stack figure beside a
    // total six times larger reads as an arithmetic error in the tool.
    // (A heal over time is worth its heal: it deals nothing.)
    const healsOnly = !(e.damage > 0) && e.heal > 0;
    const perTick = ticks > 0 ? ((healsOnly ? e.heal : e.damage) / rolls) / ticks : 0;
    // Back-derived from damage, the mean can drift past the cap: with several
    // appliers the per-application SNAPSHOT varies (whatever was up at each
    // application), so damage/ticks is not per-stack x stacks exactly. The cap
    // is enforced where stacks live; the report must not un-enforce it.
    const meanStacks = Math.min(d.stacks ?? 1,
      d.out.damage > 0 ? perTick / d.out.damage : 1);
    // HOW MANY HITS A TICK IS. A tick is the damage event, except where the
    // status's own step lands more events than the fight's clock has ticks:
    // an instantiated area loop hits as it goes down and every tick after,
    // N + 1 events over a duration of N ticks (damage.mjs, "a spread loop"),
    // and the fight pays the whole of them over its N ticks. Chaotic Flames
    // is the case: seven hits over six seconds, the game's rows hitting
    // Crabgantua at 0, 1 ... 6 s on 169 of the window's whole casts, which
    // the fight priced as six hits of 7/6 each - +12% a hit and 13% fewer
    // of them, the same damage. Counted as the events they are, the hits
    // and the split are the step's (`prof.hitTimes`).
    // ...the events that land on the target: a step its script plays is a hit
    // of the line when it lands there, and one whose area skips the target
    // it was played on (`off`, damage.mjs `hitTimesOf`) is none. Bitter
    // Cold's Pulse lands, every 10 s from rank 3, under the status's own
    // name: MEASURED on build 26954612 (Emsai's dummy rows of 2026-11-28),
    // 293-351 a Pulse beside the ticks' 58 (92 critical), and the priced
    // damage carries it. Hive Venom's eruption does not: its area ignores the
    // target its script plays it on, and counted as a fourth event of each
    // three-tick life it made every tick 4/3 of a hit at any rank. MEASURED
    // on build 26297974 (Emsey's two sessions of 2026-11-29, rank 1, one row
    // every 2.0 s and none at the application): per hit -27.6% and -30.6%,
    // rate +32% and +41%, before.
    // ...and the spawn hit an instantiated area lands is one a LIFE, not one
    // every duration's worth of ticks (ONCE A LIFE, where the run is summed):
    // Bitter Cold, refreshed by every weapon skill, lands one hit a second
    // and its Pulse, and a spawn hit only where it went up afresh.
    const perApp = Number.isFinite(d.duration) && d.tick > 0 ? Math.max(1, Math.floor(d.duration / d.tick + 1e-9)) : 1;
    const events = (d.prof?.hitTimes ?? []).filter((h) => !h.off).length;
    const spawnEvents = (d.prof?.hitTimes ?? []).filter((h) => !h.off && h.spawn).length;
    const perTickHits = spawnEvents > 0 && d.out?.spawnShare > 0 && ticks > 0 && Number.isFinite(d.duration) && d.tick > 0
      ? (events - spawnEvents > perApp ? (events - spawnEvents) / perApp : 1) + spawnEvents * ((e.lives ?? 0) / rolls) / ticks
      : events > perApp ? events / perApp : 1;
    const split = d.splitUnknown ? {} : splitOf(d, e.damage / rolls, fightsRolled);
    if (perTickHits !== 1 && split.split) {
      split.split = { ...split.split, ncHits: split.split.ncHits * perTickHits, cHits: split.split.cHits * perTickHits };
    }
    lines.push({
      id: d.status, name: d.name, kind: 'over time', source: d.from,
      affinity: affinitiesOf(d.prof),
      perCast: { damage: e.damage / rolls, heal: e.heal / rolls, shield: 0 },
      // A status's `perCast` IS its whole-fight figure - its interval is the
      // fight - so the two agree here by construction.
      total: { damage: e.damage / rolls, heal: e.heal / rolls, shield: 0 },
      hits: ticks * perTickHits,   // a tick IS the damage event (or several: above)
      ...(perTickHits !== 1 ? { perTickHits } : {}),
      // (...and the ticks an area that follows the hero struck nothing at,
      // the foe out of its reach by a replay's rows: `reach`.)
      ...(e.unreached > 0 ? { unreached: e.unreached / rolls } : {}),
      // ...and how many lives it went up for, where its spawn hit is paid
      // once a life.
      ...(spawnEvents > 0 && d.out?.spawnShare > 0 ? { lives: (e.lives ?? 0) / rolls } : {}),
      ...split,
      interval: elapsed, share: 0,
      why: `${ticks.toFixed(0)} ticks of ${perTick.toFixed(0)}${healsOnly ? ' healing' : ''} every ${d.tick}s from ${d.fromName}`
        // One that a shield set on you applies says so: that is its rate.
        + (d.on === 'shield' ? `, put up each time a shield is set on you${d.chance < 1 ? ` (${Math.round(d.chance * 100)}% of them)` : ''}` : '')
        + (d.scaleByStacks && meanStacks > 1.02
          ? ` - ${d.out.damage.toFixed(0)} a stack, ${meanStacks.toFixed(1)} stacks on average of ${d.stacks}`
          : '')
        // A gated status says how often its gate converted, because that
        // count is the whole schedule and nothing else on the line shows it.
        + (d.gate && acc.gates?.get(d.status)
          ? (() => {
            const g = acc.gates.get(d.status);
            const n = g.applications / rolls, re = g.reapplications / rolls;
            return ` - applied ${n.toFixed(0)} times, each time ${d.gate.need} of its `
              + `${d.gate.categories.length} doses were on the target (${d.gate.categories.map((c) => c.label).join(', ')}; `
              + `a cast lays its dose only if it lands a hit of its own); ${re.toFixed(0)} of those found it already up`;
          })()
          : ''),
    });
  }
  // A status that strikes per stack on its own loop (`boltLines`, skills.mjs
  // `stackBoltsOf`), on a line of its own under the status's id - the row the
  // game's hit rows name.
  for (const L of boltLines) {
    const e = acc.bolt?.get(L);
    if (!e || !(e.damage > 0)) continue;
    const b = L.b;
    const n = (x) => +(x / rolls).toFixed(1);
    const said = (f) => (f.kind === 'ground'
      ? `${f.statusName ?? f.status} while you stand on ${f.hostName}'s ground (one every ${f.tick}s, the first as it goes down; ASSUMED that you stand on it all ${f.life}s)`
      : f.kind === 'knock' ? `each hit of yours that knocks up (${f.fromName}'s onTryApplyKnockUp - read, not measured)`
        : `${f.fromName} while ${f.statusName} stands (its onFirstHit - read, not measured)`);
    lines.push({
      id: b.status, name: b.name, kind: 'over time', source: b.feeds[0]?.host ?? b.feeds[0]?.from ?? null,
      affinity: affinitiesOf(L.prof),
      perCast: { damage: e.damage / rolls, heal: 0, shield: 0 },
      total: { damage: e.damage / rolls, heal: 0, shield: 0 },
      hits: e.hits / rolls,
      ...splitOf(L, e.damage / rolls, fightsRolled),
      interval: elapsed, share: 0,
      why: `${n(e.fires)} strikes at ${e.fires > 0 ? (e.stackSum / e.fires).toFixed(1) : 0} stacks on average of ${b.cap}: one as it goes up, `
        + `the next ${+(b.tick * 1.05).toFixed(2)}s on, then every ${b.tick}s while it stands (${b.life}s from the last stack)`
        + (b.atCap != null ? `, and one at once on each stack laid at its cap (${n(e.capProcs)})` : '')
        + (b.movers.length ? `; a use of ${b.movers.join(', ')} starts its loop over (${n(e.restarts)} times)` : '')
        + `. Stacked by ${b.feeds.map(said).join('; ')}: put up ${n(e.applied)} times, ${n(e.refreshed)} stacks laid on it standing`,
    });
  }
  for (const p of poolDots) {
    const e = acc.pool.get(p);
    if (!e || !e.damage) continue;
    lines.push({
      id: p.status, name: p.name, kind: 'over time', source: p.from,
      perCast: { damage: e.damage / rolls, heal: (e.heal ?? 0) / rolls, shield: 0 },
      total: { damage: e.damage / rolls, heal: (e.heal ?? 0) / rolls, shield: 0 },
      hits: (e.ticks ?? 0) / rolls,
      // A pool feed is not a SUBSET of the lines above it - it is a share of
      // their crits, paid out again on its own schedule - so it belongs in the
      // repartition and the column closes on the reported total with it in.
      //
      // WHOSE damage feeds it travels with the line: a GLOBAL pool's per-tick
      // magnitude is share x rotation-dps x tick-interval - a rate, not a
      // per-event constant - and verify's per-hit test is meaningless against
      // it (it inherits the whole rotation's rate difference, the exact thing
      // per-hit exists to be immune to). An own-fed pool's tick is set by the
      // one cast that banked it and keeps its per-hit meaning.
      pool: { own: !!p.pool.own },
      // What the live stages came to, as ratios to the averaged ones the
      // settle is built on: the banked hits' DamageModifier at each tick, the
      // tick's bracket and its context's DamageModifier as the pool went up.
      liveStages: e.paid > 0 && e.liveHit > 0 && e.liveB > 0
        ? { hit: e.liveHit / e.paid, bracket: e.liveB / e.liveHit, context: e.live / e.liveB } : null,
      interval: (e.ticks ?? 0) > 0 ? elapsed / ((e.ticks ?? 0) / rolls) : elapsed, share: 0,
      // Say what the guard actually says: Hemorrhage pools physical CRITICAL
      // damage from everyone, Bonethrow pools its OWN damage, crit or not.
      //
      // ...and say what the FEED NUMBER IS, because it is not a subtotal of the
      // damage above it and a reader was right to try adding it up and fail.
      // Two things separate them:
      //
      //   * it is the CRIT-ATTRIBUTABLE share of that damage, not the whole of
      //     it - a guard that says `dmg.critical` only ever sees the part that
      //     crit, which at 36% crit and 154% crit damage is under half the total;
      //   * it is measured BEFORE DamageModifier, because a pool banks base
      //     damage and each tick is multiplied by whatever is up when it lands.
      //     That is on record from play: a bleed already ticking at 100 goes to
      //     120 the moment Berserk is pressed, with no new crit.
      //
      // And a third if the bell catches it: what was still owed is dropped.
      why: (() => {
        const fed = e.fed / rolls;
        const paid = (e.paid ?? fed) / rolls;
        const dropped = Math.max(0, fed - paid);
        return Math.round(p.pool.fraction * 100) + '% of ' + Math.round(fed) + ' '
          + (p.pool.magic ? 'magic ' : p.pool.physical ? 'physical ' : '')
          + (p.pool.crit ? 'critical ' : '') + 'damage'
          + (p.pool.own ? ' dealt by itself' : '') + ', pooled by ' + p.fromName
          + (e.ticks ? `, ticking ${Math.round(e.ticks / rolls)} times` : '')
          + ' - that feed is the '
          + (p.pool.crit ? 'crit-attributable share of your damage, ' : '')
          + 'measured before DamageModifier because the ticks carry it, so it is not a subtotal '
          + 'of the lines above'
          + (dropped > Math.max(1, fed * 0.01)
            ? `; ${Math.round(dropped)} of it was still owed when the bell went and is dropped` : '');
      })(),
    });
  }
  lines.push(...triggeredLines);
  // The window's proc and the area its spend starts (`swSpec`).
  if (swSpec) {
    const sw = acc.selfWin;
    const per = (x) => +(x / rolls).toFixed(1);
    for (const l of swLines) {
      const e = acc.trig.get(l);
      if (!e || !(e.fires > 0)) continue;
      const fires = e.fires / rolls;
      const proc = swSpec.proc;
      const isSpend = l === swSpendLine;
      lines.push({
        id: l.prof.id, name: l.prof.name, kind: 'triggered', source: l.source,
        affinity: affinitiesOf(l.prof),
        perCast: { damage: e.damage / e.fires, heal: e.heal / e.fires, shield: e.shield / e.fires },
        interval: elapsed / fires, share: 0,
        total: { damage: e.damage / rolls, heal: e.heal / rolls, shield: e.shield / rolls },
        hits: e.hits / rolls,
        ...splitOf(l, e.damage / rolls, fightsRolled),
        why: isSpend
          ? `${proc.spend.step ? 'played' : 'started'} by ${proc.spend.skillName} when ${proc.stack.name} stands at ${proc.stack.cap} stacks, which it consumes - `
            + `${per(sw?.spends ?? 0)} times in this fight, from the ${per(sw?.procs ?? 0)} ${proc.fromName} plays that laid a stack`
            + (proc.spend.step ? (proc.riders ?? []).map((r) => `, each hit at +${+(r.amount * 100).toFixed(2)}% ${r.field === 'critDmgMult' ? 'crit damage' : r.field === 'critChance' ? 'crit chance' : 'damage'} (${r.fromName})`).join('') : '')
          : `played on ${Math.round((proc.chance + (proc.plus ?? 0)) * 100)}% of the damage instances of your base attacks and finishers${proc.weaponSkills ? ' and of your weapon skills' : ''} `
            + `while ${swSpec.name} stands (${Math.round(proc.chance * 100)}%`
            + (proc.plus > 0 ? ` and ${Math.round(proc.plus * 100)}% more while ${proc.plusName} stands with it` : '')
            + `), each a stack of ${proc.stack.name}`
            + (proc.riders ?? []).map((r) => `, each hit at +${+(r.amount * 100).toFixed(2)}% ${r.field === 'critDmgMult' ? 'crit damage' : r.field === 'critChance' ? 'crit chance' : 'damage'} (${r.fromName})`).join('')
            + ` - ${swSpec.name} stood ${per(sw?.upSeconds ?? 0)}s of the ${+elapsed.toFixed(1)}s`,
      });
    }
  }
  // Spark Surge's payouts, under the mark whose Consume step deals them -
  // the id a capture logs them under (an `inflict` row, Raw).
  if (acc.surge?.windows > 0) {
    const sv = acc.surge;
    const paid = sv.paid / rolls;
    lines.push({
      id: sparkSurge.mark, name: sparkSurge.name, kind: 'triggered', source: 'hero', affinity: 'Raw',
      perCast: { damage: paid > 0 ? sv.damage / sv.paid : 0, heal: 0, shield: 0 },
      total: { damage: sv.damage / rolls, heal: 0, shield: 0 },
      hits: paid, interval: paid > 0 ? elapsed / paid : elapsed, share: 0,
      why: `${+(sv.windows / rolls).toFixed(1)} window${sv.windows / rolls === 1 ? '' : 's'} of ${sparkSurge.duration}s`
        + ` (${[sv.cubes > 0 ? `${sparkSurge.cube?.name ?? 'a cube'} at the pull` : null,
          sv.gaugePresses > 0 ? `${+(sv.gaugePresses / rolls).toFixed(1)} off the gauge, ${sparkSurge.gauge.per} a first hit to ${sparkSurge.gauge.max}` : null]
          .filter(Boolean).join(', ')}), each banking ${Math.round(sparkSurge.share * 100)}% of what you dealt in it and paying it`
        + ' as Raw damage when it ends; up '
        + `${Math.round((sv.upSeconds / rolls / elapsed) * 100)}% of the fight`
        + (sv.dropped > 0 ? `, and ${Math.round(sv.dropped / rolls)} still banked at the bell is dropped` : ''),
    });
  }

  const busy = mean((x) => x.busy) / elapsed;
  const idle = Math.max(0, 1 - busy - fillerTime / elapsed);
  // The post-hoc lines are real damage and belong in the headline, or the
  // repartition would not close on it. They are added here rather than inside
  // the run because they are priced from the run's own event count.
  //
  // The PET line is the exception, and was double-counted from the day the
  // summoner landed: `damage += p2.damage` already folds the pets into the
  // roll's own total, so adding the line again put the Silhouette of Almaz 5.6%
  // over its own repartition. The test is arithmetic and needs no game: the
  // headline must equal the sum of every line, and it did not - it exceeded it
  // by exactly the pets.
  const extra = lines.filter((l) => l.postHoc && !l.petSource)
    .reduce((a, l) => ({
      damage: a.damage + (l.total?.damage ?? 0),
      heal: a.heal + (l.total?.heal ?? 0),
      shield: a.shield + (l.total?.shield ?? 0),
    }), { damage: 0, heal: 0, shield: 0 });

  return {
    // (Read and taken off by `simulate`'s spend choice.)
    ...(holdSeen ? {
      holdWatch: {
        ...holdSeen,
        caps: [...holdable].map((i) => {
          const pr = actives[i].prof.poolRider, p = pools.get(pr.atb);
          return { i, pool: !!p, full: pr.full, max: p?.max ?? null };
        }),
      },
    } : {}),
    dps: (mean((x) => x.damage) + extra.damage) / elapsed,
    hps: (mean((x) => x.heal) + extra.heal) / elapsed,
    sps: (mean((x) => x.shield) + extra.shield) / elapsed,
    // The spread of the rolled fights; the timelines a deterministic fight
    // rolls its give-backs over are not one (`giveBack.sd` is theirs).
    dpsSd: rand ? sd((x) => x.damage) / elapsed : 0,
    // ...and those timelines, when it played them: how many, their spread
    // and what they rolled (see "THE COOLDOWNS HANDED BACK ON A ROLL").
    // `se` is the error of their mean as K independent fights would leave it
    // (sd / sqrt K). Dealt stratified, as `giveBackDie` deals them, the
    // mean's spread from seed to seed measured at or under it on every build
    // the audit's entry on the give-backs names, so it is an upper estimate.
    giveBack: backs > 1 ? {
      fights: backs, sd: sd((x) => x.damage) / elapsed, se: sd((x) => x.damage) / elapsed / Math.sqrt(backs),
      // (the same of the healing and the shielding, for a search on those)
      seHeal: sd((x) => x.heal) / elapsed / Math.sqrt(backs), seShield: sd((x) => x.shield) / elapsed / Math.sqrt(backs),
      // ...and each timeline's own, a second: two builds played at one count
      // are dealt the same rolls timeline by timeline (`giveBackDie`), so a
      // search can ask the error of their DIFFERENCE of the pairs.
      series: totals.map((x) => ({ damage: x.damage / elapsed, heal: x.heal / elapsed, shield: x.shield / elapsed })),
      rolled: [...new Set([
        ...backsHeld.map((mu) => mu.host),
        ...backRiders.flatMap((d) => d.cooldownRiders.filter((r) => r.chance < 1).map((r) => r.from ?? d.status)),
      ])],
      // ...and the statuses whose applications at a chance they rolled.
      applied: backApplied,
      // ...and the pools whose feeds they rolled on the crits that land.
      critFed,
    } : null,
    busy,
    idle,
    fillerShare: fillerTime / elapsed,
    // Income that pays a skill different from the last one it paid: per gain,
    // the events that asked and what was paid - in the LAST fight played,
    // or the last of a deterministic fight's timelines, not their mean.
    incomeTally: last?.incomeTally ?? [],
    // Each window on another skill's cooldown, as the last fight or
    // timeline played it (the lines carry the mean of them all).
    cdWindows: last?.cdWindows ?? [],
    // Each ultimate a counter arms (`ults`): what its counter counted and
    // took, how often it armed, and how many windows ran out unpressed -
    // there whether or not it was ever pressed.
    ultimates: ults.map((a, k) => ({
      id: a.prof.id, from: a.ult.from, cap: a.ult.cap,
      ...Object.fromEntries(Object.entries(acc.ults?.[k] ?? { events: 0, taken: 0, arms: 0, lost: 0, open: 0 }).map(([key, v]) => [key, key === 'fed' ? v : v / rolls])),
    })),
    // The share of the fight spent in swings a recorded press stopped before
    // their hit (a replay only; it is part of `idle`, which is what is left
    // of the clock after the casts and the swings that were played).
    voidedShare: mean((x) => x.voidedTime ?? 0) / elapsed,
    lines,
    attackRate: swingRate,
    comboRate,
    // The steady state used to report "cooldowns exceed the clock, so all of
    // them are slowed to fit". A simulation cannot get into that state - it
    // presses what is ready in priority order - so what it reports instead is
    // that nothing was left for the base-attack chain. That is only true if the
    // clock was actually FULL: a fight too short for any single action also
    // leaves the chain unused, and saying "the cooldowns fill the whole clock"
    // beside "100% idle" is a contradiction on one screen.
    oversubscribed: chain.length > 0 && fillerTime <= 0 && idle <= 1e-9,
    fight, fights: fightsRolled, elapsed,
    // The next-weapon-skill register, with how often this fight spent it - a
    // register nothing ever arms is the difference between "scored" and
    // "scored at zero", and the plan has to be able to tell the two apart.
    wsRiders: (rotation.wsRiders ?? (rotation.wsRider ? [rotation.wsRider] : []))
      .map((r, i) => ({ status: r.status, from: r.from ?? null, fires: (acc.wsFires?.[i] ?? 0) / rolls })),
    // The events the fight raised on the foe (see `foeEvent`), per fight, and
    // what the event-applied stacking debuffs came to: applications, how
    // often they were consumed, the mean stack count over the WHOLE fight
    // and the share of it at least one stack stood.
    events: Object.fromEntries(Object.keys(totals[0]?.eventCount ?? {})
      .map((k) => [k, mean((x) => x.eventCount?.[k] ?? 0)])),
    foeDebuffs: (rotation.foeDebuffs ?? []).map((fd, i) => ({
      status: fd.status, name: fd.name ?? fd.status, cap: fd.cap,
      applied: mean((x) => x.foeDebuffs?.[i]?.applied ?? 0),
      consumed: mean((x) => x.foeDebuffs?.[i]?.consumed ?? 0),
      meanStacks: mean((x) => x.foeDebuffs?.[i]?.stackSeconds ?? 0) / elapsed,
      uptime: mean((x) => x.foeDebuffs?.[i]?.upSeconds ?? 0) / elapsed,
    })),
    // ...and each stack on the hero the fight counted (`selfStacks`): its mean
    // count over the whole fight, from cold, against the cap.
    stackBuffs: stackBuffs.map((sb, i) => ({
      status: sb.status, name: sb.name ?? sb.status, from: sb.from, cap: sb.cap,
      mean: mean((x) => x.stackBuffs?.[i]?.mean ?? 0),
      applications: mean((x) => x.stackBuffs?.[i]?.applications ?? 0),
    })),
    // ...and each self-buff a press of this fight put up: the share of the
    // fight it stood (the union of its lives, over every fight played).
    selfBuffs: (() => {
      const by = new Map();
      for (const x of totals) {
        for (const s of x.selfBuffs ?? []) {
          const e = by.get(s.status) ?? { status: s.status, name: s.name, from: s.from, ...(s.twins ? { twins: s.twins } : {}), seconds: 0, casts: 0 };
          e.seconds += s.seconds / totals.length;
          e.casts += s.casts / totals.length;
          by.set(s.status, e);
        }
      }
      return [...by.values()].map((e) => ({ ...e, uptime: elapsed > 0 ? e.seconds / elapsed : 0 }));
    })(),
    eventProcs: eventProcFacts,
    // The window the talents open (`swSpec`), per fight: its lives, by what
    // put each up, its stretches, its loop's points, the proc's plays and the
    // spends, and each gain's paid points - and the finisher's banks and the
    // spend counters.
    selfWindow: swSpec && acc.selfWin ? (() => {
      const e = acc.selfWin, per = (x) => x / rolls;
      return {
        status: swSpec.status, name: swSpec.name, applied: per(e.applied), refreshed: per(e.refreshed),
        upSeconds: per(e.upSeconds), share: per(e.upSeconds) / elapsed,
        by: [...e.by].map(([from, x]) => ({ from, on: per(x.on), refresh: per(x.refresh) })),
        extended: per(e.extended), extendedBy: per(e.extendedBy), ticks: per(e.ticks), tickPaid: per(e.tickPaid),
        tickAtb: swSpec.tick?.atb ?? null, procFrom: swSpec.proc?.from ?? null,
        procs: per(e.procs), spends: per(e.spends),
        gainPaid: [...e.gainPaid].map(([from, paid]) => ({ from, paid: per(paid) })),
        // Which pair Combat Science's sort put up, how often, and the presses
        // the schedule refused that were heard as uses.
        pairs: [...e.pairs].map(([status, n]) => ({ status, n: per(n) })), pairsFrom: swBest[0]?.c.fromName ?? null, refusedUses: per(e.refusedUses),
      };
    })() : null,
    finisherBanks: [...(acc.fb?.values() ?? [])].map((x) => ({ ...x, arms: x.arms / rolls, spent: x.spent / rolls, combos: x.combos / rolls })),
    prayerBanks: [...(acc.pb?.values() ?? [])].map((x) => ({ ...x, ...Object.fromEntries(['arms', 'spent', 'uses', 'free', 'lost'].map((k) => [k, x[k] / rolls])) })),
    // Per fight: each status that makes a swing the finisher (`swRepl`), how
    // often it stood full and how many finishers ended it; and the share of
    // its bolts' damage a finisher dealt the enemies around (`castShares`).
    swingRepls: [...(acc.sr?.values() ?? [])].map((x) => ({ ...x, armed: x.armed / rolls, spent: x.spent / rolls })),
    castShares: [...(acc.cs?.values() ?? [])].map((x) => ({ ...x, damage: x.damage / rolls, hits: x.hits / rolls, casts: x.casts / rolls })),
    spendBanks: [...(acc.sb?.values() ?? [])].map((x) => ({ ...x, fires: x.fires / rolls, given: x.given / rolls })),
    // The use riders: presses that spent each one's cooldown, and the
    // critical hits landed while it ran.
    useRiders: useRiderFacts,
    // Conduit trigger events over the fight (every slotted conduit fires on each).
    conduitEvents: mean((x) => x.conduitEvents ?? 0),
    // The crowd control held on the foe, per fight: landings, the seconds it
    // stood (any of it, and each type) and the share of the fight that is;
    // the windows of the last fight played; and per entry, over every fight,
    // its priced presses or swings and how many of them a control stood at
    // (`any`, and `byType`, in expectation) - the count a gated rider is paid
    // on, hit by hit.
    crowdControl: ccOf ? (() => {
      const seconds = mean((x) => x.crowdControl?.seconds ?? 0);
      const types = [...new Set(totals.flatMap((x) => Object.keys(x.crowdControl?.byType ?? {})))];
      const hits = {};
      for (const x of totals) {
        for (const [id, h] of Object.entries(x.crowdControl?.hits ?? {})) {
          const e = (hits[id] ??= { hits: 0, any: 0, byType: {} });
          e.hits += h.hits; e.any += h.any;
          for (const [ty, v] of Object.entries(h.byType)) e.byType[ty] = (e.byType[ty] ?? 0) + v;
        }
      }
      return {
        applications: mean((x) => x.crowdControl?.applications ?? 0), seconds, share: seconds / elapsed,
        byType: Object.fromEntries(types.map((ty) => [ty, mean((x) => x.crowdControl?.byType?.[ty] ?? 0) / elapsed])),
        // (the windows of the last fight or timeline played; the figures
        // above are the mean of them all)
        windows: (last?.crowdControl?.log ?? [])
          .map((w) => ({ by: w.by, status: w.status, types: w.types, from: w.from, until: w.until, p: w.p })), hits,
      };
    })() : null,
    // The presses that land on their caster for a rider that waits for one
    // (`landerFacts`), and what the windows such landings open came to in
    // the fights played (their mean) - what `simulate` places those presses
    // on.
    landers: landerFacts,
    landings: [...(acc.landings?.values() ?? [])].map((w) => ({
      ...w, seconds: w.seconds / rolls,
      by: [...w.by.values()].map((b) => ({ ...b, opens: b.opens / rolls, seconds: b.seconds / rolls })),
    })),
    // ...and the statuses a press of this fight can never put up (`neverLands`).
    unmodelled: neverLands.length ? [...(rotation.unmodelled ?? []), ...neverLands] : rotation.unmodelled,
    // THE FIGHT AS IT WAS PLAYED, where it was asked for (`trace`): the first
    // timeline's presses and swings in order (`events`: `t` the second each
    // started, `id` the skill - a press by the key's id, `via` - `damage`
    // what it dealt itself and `dur` the seconds it held the hero), the
    // order the presses were ranked in, and what each skill is.
    ...(trace ? {
      trace: {
        events: firstTimeline ?? [], timeline: 0, timelines: rolls, rolled: !!rand, authored: !!policy,
        order: [...new Set(actives.map((a) => a.via ?? a.prof.id))],
        skills: [
          ...actives.map((a) => ({ id: a.via ?? a.prof.id, type: a.prof.type ?? null, source: a.source ?? null })),
          ...chain.map((l) => ({ id: l.prof.id, swing: true, combo: l.prof.isCombo === true })),
        ],
      },
    } : {}),
  };
}
