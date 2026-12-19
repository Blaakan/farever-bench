// ---------------------------------------------------------------------------
// talents.mjs - the talent tree and the runes, and how much of either is real.
//
// THE STRUCTURE IS FULLY IN THE DATA.
//
//   unit.talentTrees[] = { root, desc, talents: [{ skill, tier, branch }] }
//   branch  = Root | Left | Center | Right
//   tier    = 0 (root) .. 4
//   constant.Talents_TierThresholds = [0, 1, 2, 4, 8]
//     "Points to allocate in the branch to unlock a tier"
//   constant.UnlockLevel_Talents = 10
//
// A Priest tree is 22 nodes: one root, then per branch one tier-1, two tier-2,
// three tier-3 and one tier-4. To take a tier-N node you must already have
// `thresholds[N]` points in THAT branch, so the tiers gate depth per branch and
// a 16-point build can reach tier 4 in one branch (8 spent) with 8 left over,
// or spread across two.
//
// A class may hold more than one tree (build 26790459 gave each class a
// second). The points, the thresholds and the way in are the client's own
// rule, read from its bytecode - see "THE RULE" at `talentRules` below - and
// that rule is per tree, for any number of them.
//
// A DemonSigil grants one tier-4 talent outright: the level's points PLUS that
// node already slotted. Confirmed in game - it costs no point, and no point may be
// spent on that talent afterwards even where the thresholds would allow it,
// because it is already yours. Whether it counts toward its branch's
// thresholds is untestable today: it is always a tier-4 node and there is no
// tier 5 for it to unlock. Treated as not counting, which is the conservative
// reading.
//
// The tree ROOT costs a point, also confirmed, and it is the way in - nothing
// else in the tree is reachable without it.
//
// One worked example of what a purely-scripted node is doing, so the shape is
// on record. Priest_Talent_SolarDevotion says "You can trigger [Sunlight]
// effects without consuming it anymore". Sunlight is a buff that is normally
// CONSUMED by the next final combo attack to deal extra damage; the talent
// stops the consumption so the buff persists. Nothing in the status row
// expresses "consumed on trigger" - that lives in the script layer, which is
// exactly why the kernel is the thing standing between this model and the
// other 64 nodes.
//
// HOW MUCH OF IT CAN BE SCORED IS THE PROBLEM.
//
// Across all four classes there are 88 talent nodes, and only some declare a
// value in ordinary data columns - a stat affix, a self-buff status, a damage
// effect, or a skill granted through `props.subskills`.
//
// The rest are NOT in game code, which an earlier reading of this file claimed.
// **72 of them ship an hscript body**, and between them those scripts call just
// 63 distinct names - of which about twenty are entry-point hooks (onHit,
// onInflictDamage, onKill, onSkillProc, ...) and a handful are built-ins. The
// real host surface for the entire talent layer is roughly 39 functions:
//
//   addAtb addResource addStatus addStatusDuration applyHeal atb checkProba
//   enforceStatus forAllWeaponSkills forceTriggerAllConduits getAtb getCustom
//   getDamageStepIndex getShield getStatusCount getTimeInCombat hasStatus
//   hasStatusApplied hasStatusMaxStacked hasStatusType hasTalent isActiveSkill
//   isAlly isBaseAttack isBasicAttack isFinalAttack isSkillFromPrayer
//   isStatusType isType isWeaponSkill playStep playStepIndexOnSkill
//   reduceCooldown reduceWeaponsCooldown removeStatus resetCooldown setDynVal
//   setStatus wait
//
// So the talent trees are not blocked on a world model. They are blocked on the
// same ~40-function kernel the rest of the script work needs, plus a status
// system - and every one of the 88 nodes carries a texts.desc, so there is a
// readable statement of intent to check any implementation against.
//
// So an optimiser turned loose on the tree would be choosing between 66 nodes
// it cannot tell apart, and presenting the result as a recommendation. This
// module therefore does three things and refuses the fourth:
//
//   * validates an allocation against the real rules (points, thresholds,
//     branch prerequisites, level gate);
//   * scores the 22 nodes that declare something;
//   * reports, per build, how many of the spent points landed on nodes it can
//     actually value;
//   * and does NOT rank a build whose points are mostly on unreadable nodes
//     without saying so in the output.
// ---------------------------------------------------------------------------

import { judgeReleaseStatus } from './sources.mjs';
import { ADD_STATUS, SKILL_ALIAS, liveScript } from './skills.mjs';
import { skillName, skillNameOrNull } from './cdb.mjs';

// ---------------------------------------------------------------------------
// THE RULE is the client's, transcribed from its bytecode and cited by name,
// so the drift scan re-checks every function below at each patch and the
// suite holds their bodies to the ones read here ("the talent rule, pinned in
// the bytecode it was read from"). Read on build 26790459.
//
//   POINTS  st.player.HeroSpecialization.getTotalTalentPoints@9675 is
//           `hero.get_level() - Const.Hero.UnlockLevel_Talents + 1`: 16 at
//           level 25, which is the figure the talent pane shows there
//           (GROUND-TRUTH), and 19 at 28. One pool for every tree. The body
//           is the same on 24452851 and 25632706, so the 16 this file used to
//           hold as an observation was always this rule at level 25.
//
//   AN ALLOCATION  st.player.HeroSpecialization.checkTalentsValidity@9673 is
//           what setTalents holds a whole allocation to - a map of points by
//           node, with no 0 in it (implSetTalentRank's closure removes a node
//           taken down to 0):
//             * an empty one is legal; any other needs the level to have
//               reached UnlockLevel_Talents (HeroSpecialization.canHaveTalents@9667);
//             * a tree is OPEN when its root holds a point, and none open is
//               refused;
//             * each node: a row of type Talent that has a name, at most
//               props.talent.maxPoints points (1 when the row has no
//               props.talent), its release gate props.talent.feature passing
//               $HData.checkStatus@23008, in an OPEN tree (the first that
//               holds it), and Talents_TierThresholds[its tier] points at
//               LOWER tiers of THAT tree, counting the nodes of its own branch
//               and of the Root branch (a Root-branch node counts all of its
//               tree);
//             * every node's points, summed over every tree, at most POINTS.
//           Nothing in it refuses a second open tree. Build 25632706's
//           implSetTalentRank refused a node outside the one tree whose root
//           held a point; this build's HeroSpecialization.implSetTalentRank@9669,
//           the one-point edit, dropped that and holds each point to the same
//           thresholds, tree by tree, and to the same gate.
//
//           Build 26297974 has no setTalents and no checkTalentsValidity: its
//           implSetTalentRank is the one edit, and it still refuses a node
//           outside the tree whose root holds a point (ops 106-113 find that
//           tree, ops 142-145 refuse), asks no release gate (no talent row
//           there authors one) and leaves the edit itself to the server (its
//           closure is empty); with one tree a class there, the rule above
//           gives the same verdicts.
//
//           Build 27062809 moves the one-point edit's checks into a function
//           of their own. HeroSpecialization.implSetTalentRank@47562 (build 27062809)
//           is 20 ops: it hands the committed allocation (this.talents' map)
//           to HeroSpecialization.setTalentRankReason@47560 (build 27062809), returns
//           its reason when it is not the OK one (ops 13-16) and a closure
//           when it is (ops 17-19) - an empty one, one `ret`, so the edit
//           itself is the server's, as on build 26297974. setTalentRankReason holds what
//           build 26954612's implSetTalentRank held, op for op: the refusal
//           in combat, admins aside (ops 4-13), the level gate unless forced
//           (ops 14-25), a Talent row with a name (ops 26-56), the release
//           gate (ops 57-68), at most maxPoints and not below 0 (ops 69-88),
//           the node's own tree (ops 96-145), the points at lower tiers of
//           its branch and the Root branch against
//           Talents_TierThresholds[tier] (ops 146-244) and the points left
//           (ops 245-254) - reading the map it is handed where build
//           26954612's read pendingTalents. And
//           HeroSpecialization.checkTalentsValidity@47566 (build 27062809) is
//           build 26954612's program. So the rule above stands there unchanged.
//
// The constants are the data's, read at run time; the rule's use of them is
// what the citations watch. A sigil's node is granted, not spent: it is not
// in the client's map (see DemonSigil above).
// ---------------------------------------------------------------------------

// The constants the talents hang on, and what moves with each - the work item
// of a constant that changed names them (drift.mjs). The rule reads the first
// two at run time; MaxLevel is no part of it, but the bench prices at the cap
// by default, so the points a default run spends follow it. A new value of
// any of them is absorbed with no code.
export const TALENT_CONSTANTS = {
  UnlockLevel_Talents: 'the level talents unlock at, and the talent points at every level (level - UnlockLevel_Talents + 1)',
  Talents_TierThresholds: 'the points every tier of every talent tree needs at the tiers below it',
  MaxLevel: 'the level the bench prices at by default, and so the talent points a default run spends',
};

// A tree goes by its root's name, by the client's rule (cdb.mjs skillName):
// a root's texts.name can be a term link - Mage_Talent_SparkGolem's is
// "[Mage_SparkGolem]", which the game prints "Spark Golem" - and the rule
// fills it through the game's link pass, as every printed name is.

/**
 * The trees of every class and each node's release gate, out of the data
 * alone and needing no constant: what the fingerprint records (drift.mjs
 * talentTreesOf), and what `talentRules` holds an allocation against.
 */
export function talentTreeReader(cdb) {
  const skills = cdb.byId('skill');
  const units = cdb.byId('unit');
  let branchNames = null;
  try { branchNames = cdb.enumValues('unit@talentTrees@talents', 'branch'); } catch { /* not an enum: no branch has a name */ }

  // The points one node holds at most: props.talent.maxPoints, 1 when the row
  // has no props.talent at all, as the client reads it. (A props.talent with
  // no maxPoints is a shape no row has; the fingerprint records the cap as
  // "-" then, so one that appears is a talent-moved work item.)
  const maxPointsOf = (skillId) => {
    const t = skills.get(skillId)?.props?.talent;
    return t == null ? 1 : (t.maxPoints ?? 1);
  };

  // What a node's release gate says: open (no gate, or a status checkStatus
  // passes), shut, or NOT JUDGED (null) - a status the function was not read
  // for, or a value its column does not name. Not judged refuses nothing
  // here, as sources.mjs withholds nothing it cannot judge; the search never
  // offers such a node (`suggest`), and `bench talents` names it. The value
  // is read, and judged, by sources.mjs's reader of every release gate: the
  // column borrows its case list (`types@props@releaseStatus`), and the
  // verdict is the one table read from $HData.checkStatus.
  const gateCache = new Map();
  function gateOf(skillId) {
    let g = gateCache.get(skillId);
    if (g) return g;
    const v = skills.get(skillId)?.props?.talent?.feature;
    if (v == null) g = { open: true, status: null, value: null, why: null };
    else {
      const { open, name: status, names, why } = judgeReleaseStatus(cdb, 'skill@props@talent', 'feature', v);
      g = {
        open, status, value: v,
        why: open === false ? `its release gate props.talent.feature is ${status}, which the client's checkStatus refuses`
          : open === true ? null
            : status == null ? `its release gate props.talent.feature is ${v}, which ${names ? `its column does not name (${names.join(', ')})` : why}`
              : `its release gate props.talent.feature is ${status}, a status the client's checkStatus was not read for`,
      };
    }
    gateCache.set(skillId, g);
    return g;
  }

  // Every tree of a class, each with its own root and nodes, in the data's
  // order (the order the client looks in), and the nodes of all of them
  // together. A node carries its tree: its index, its root and the name the
  // tree goes by (its root's, by the client's rule - above).
  const treeCache = new Map();
  function treeFor(unitId) {
    let t = treeCache.get(unitId);
    if (t) return t;
    const trees = [];
    const nodes = [];
    (units.get(unitId)?.talentTrees ?? []).forEach((tr, index) => {
      const name = skillNameOrNull(cdb, tr.root) ?? tr.root;
      const own = (tr.talents ?? []).filter((x) => x?.skill).map((x) => ({
        skill: x.skill,
        tier: x.tier ?? 0,
        // The branch's NAME is for printing. The rule asks its INDEX, as the
        // client does: checkTalentsValidity@9673 (ops 257-266, build 26790459) compares each
        // node's branch with the literal 0 and with the other's, so index 0 is
        // the Root branch whatever the enum calls it.
        branch: branchNames?.[x.branch ?? 0] ?? ((x.branch ?? 0) === 0 ? 'Root' : `#${x.branch}`),
        branchIndex: x.branch ?? 0,
        name: skillName(cdb, x.skill),
        root: tr.root,
        tree: index,
        treeName: name,
      }));
      trees.push({ index, root: tr.root, name, desc: tr.desc ?? '', nodes: own, gate: gateOf(tr.root) });
      nodes.push(...own);
    });
    const byId = new Map();
    for (const n of nodes) if (!byId.has(n.skill)) byId.set(n.skill, n);
    t = { trees, nodes, byId };
    treeCache.set(unitId, t);
    return t;
  }

  // The items that hand a node over with no point, by the node: every item
  // row whose skills list it - on every build read, a DemonSigil and its one
  // tier-4 node. So a node of a tree whose root the client shuts is not out
  // of every character's reach: a sigil can hand it over. Whether the server
  // honours a grant into a shut tree is not on the client - an item's skills
  // reach the hero in st.Equipment.refreshAllItemSkills@10520, which is
  // empty here (one op, `ret`) - so it is settled in game.
  let grantIdx = null;
  function grantedBy(skillId) {
    if (!grantIdx) {
      grantIdx = new Map();
      for (const it of cdb.lines('item')) {
        for (const s of it.skills ?? []) {
          const id = typeof s === 'string' ? s : s?.skill;
          if (!id) continue;
          if (!grantIdx.has(id)) grantIdx.set(id, []);
          if (!grantIdx.get(id).includes(it.id)) grantIdx.get(id).push(it.id);
        }
      }
    }
    return grantIdx.get(skillId) ?? [];
  }

  // What a node names that only its own tree brings: the tree's root, and
  // each status that nodes of the tree put up (addStatus, setStatus,
  // enforceStatus, through a `var X = Skill.Y` alias too, or a step) and no
  // other row does, the node itself included - read in the node's script and
  // in the refs its text names. A node handed over while its tree is shut may
  // do nothing without them: Divine Aura plays its aura on
  // Priest_Talent_Ascendancy_Status, which the Ascendancy root and Ascendant
  // Crusader apply and nothing else does.
  let applierIdx = null;
  const appliedBy = (row) => {
    const out = new Set();
    const body = liveScript(row?.script ?? '');
    const alias = new Map([...body.matchAll(new RegExp(SKILL_ALIAS.source, 'g'))].map((m) => [m[1], m[2]]));
    for (const m of body.matchAll(new RegExp(ADD_STATUS.source, 'g'))) {
      const id = skills.has(m[2]) ? m[2] : alias.get(m[2]);
      if (id) out.add(id);
    }
    for (const st of row?.steps ?? []) {
      if (st.props?.status?.ref) out.add(st.props.status.ref);
      for (const e of st.effects ?? []) if (e.status) out.add(e.status);
    }
    return out;
  };
  function treeNamed(unitId, skillId) {
    const tree = treeFor(unitId);
    const n = tree.byId.get(skillId);
    if (!n || n.skill === n.root) return [];
    if (!applierIdx) {
      applierIdx = new Map();
      for (const row of cdb.lines('skill')) {
        for (const id of appliedBy(row)) {
          if (!applierIdx.has(id)) applierIdx.set(id, new Set());
          applierIdx.get(id).add(row.id);
        }
      }
    }
    const own = new Set(tree.trees[n.tree].nodes.map((x) => x.skill));
    const put = new Set([...own].flatMap((id) => [...appliedBy(skills.get(id))]));
    const only = [n.root, ...[...put].filter((id) => [...(applierIdx.get(id) ?? [])].every((by) => own.has(by) && by !== skillId))];
    const row = skills.get(skillId);
    const text = `${liveScript(row?.script ?? '')} ${Object.values(row?.texts?.refs ?? {}).join(' ')}`;
    return only.filter((id) => new RegExp(`(?<![A-Za-z0-9_])${id}(?![A-Za-z0-9_])`).test(text));
  }

  return { branchNames, maxPointsOf, gateOf, treeFor, grantedBy, treeNamed };
}

/**
 * The talent rule, out of the data alone: no combat model, no plan - what
 * `buildTalentPlan` builds its search on, and what anything that has to know
 * whether a character could hold an allocation can ask (the session plans,
 * the importers).
 */
export function talentRules(cdb) {
  const skills = cdb.byId('skill');
  const { maxPointsOf, gateOf, treeFor, branchNames, grantedBy, treeNamed } = talentTreeReader(cdb);
  const thresholds = cdb.constantFloats('Talents_TierThresholds');
  const unlockLevel = cdb.constant('UnlockLevel_Talents');
  const maxLevel = cdb.constant('MaxLevel');
  let typeNames = null;
  try { typeNames = cdb.enumValues('skill', 'type'); } catch { /* not an enum here: the type test is not made */ }

  // POINTS, as getTotalTalentPoints counts them: the level reached, less the
  // unlock level, plus one. The client asks only once canHaveTalents holds,
  // so below the unlock level there are none; a level is whole (Unit.get_level
  // is an int). `override` is --talent-points, a what-if the caller asked for.
  function pointsAt(level, override = null) {
    if (override != null) return override;
    const lv = Math.floor(Number(level));
    if (!Number.isFinite(lv) || lv < unlockLevel) return 0;
    return lv - unlockLevel + 1;
  }

  // Tier N opens when the points ALREADY SPENT AT LOWER TIERS reach
  // `thresholds[N]`, counting the root plus that branch. Confirmed in game:
  //
  //   tier 0  available from the start
  //   tier 1  every branch, once tier 0 holds 1 point
  //   tier 2  that branch, once tier 1 and below hold 2 cumulative
  //   tier 3  that branch, once tier 2 and below hold 4 cumulative
  //   tier 4  that branch, once tier 3 and below hold 8 cumulative
  //
  // So the array is indexed BY TIER - [0,1,2,4,8] read straight - and all five
  // entries are used. An earlier reading here shifted it by one on the grounds
  // that 8 points could not fit in a seven-node branch; that was wrong twice
  // over, because 12 of every tree's 22 nodes hold two points, so a branch
  // holds eleven.
  //
  // The ROOT counts toward every branch of its own tree. It has to: a tier-1
  // node is worth one point and every branch has exactly one, so tier 2 could
  // never reach its threshold of 2 from same-branch points alone. Tier 1
  // needing "tier 0 to hold 1 point" says the same thing from the other side.
  // The client says it as a branch, not a tier: a node counts the nodes of
  // its own branch and of the Root branch, inside its own tree.
  //
  // Checked against two real allocations that both open tier 4:
  //   1 - 1 - 2 - 4  (root, tier1, tier2, tier3) = 8
  //   1 - 1 - 3 - 3                              = 8
  //
  // Past the end of the array a tier needs nothing, as the client reads it.
  const tierThreshold = (tier) => (tier >= 0 && tier < thresholds.length ? thresholds[tier] : 0);
  // By index, never by name: the client's test is `branch == 0` (the treeFor
  // note above), so a build that renames the enum's first value keeps its
  // rule, and two branches the enum does not name stay two.
  const rootBranch = (n) => n.branchIndex === 0;
  // The points checkTalentsValidity counts toward a node's tier: those at
  // LOWER tiers of the node's own tree, in its branch or the Root branch (all
  // of the tree's lower tiers, for a node of the Root branch).
  function pointsBelow(tree, n, pointsOf) {
    let have = 0;
    for (const x of tree.trees[n.tree].nodes) {
      if (x.tier >= n.tier) continue;
      if (!rootBranch(n) && !rootBranch(x) && x.branchIndex !== n.branchIndex) continue;
      have += pointsOf(x.skill);
    }
    return have;
  }

  /**
   * Is this an allocation the client accepts? Returns null, or a sentence
   * saying what is wrong. `ranks` is points by node; `granted` the nodes a
   * DemonSigil hands over - a point spent on one is refused, and the grant is
   * not part of the allocation; `points` the budget, POINTS at `level`
   * unless the caller asks for another (--talent-points).
   *
   * The checks are checkTalentsValidity's. The budget is asked before the
   * trees, where the client asks it last: the verdict is the same, and "19
   * points allocated but only 16 available" is the sentence that helps.
   */
  function illegalAllocation(unitId, ranks, { level, points = null, granted = new Set() } = {}) {
    const tree = treeFor(unitId);
    const several = tree.trees.length > 1;
    const label = (n) => (!several ? n.name
      : n.skill === n.root ? `${n.name} (the ${n.treeName} tree's root)` : `${n.name} (in the ${n.treeName} tree)`);
    const spentOn = new Map();
    for (const [id, rank] of Object.entries(ranks ?? {})) {
      if (rank === 0) continue;
      if (granted.has(id)) {
        if (rank > 1) return `${tree.byId.get(id)?.name ?? id} came from a sigil; no point may be spent on it`;
        continue;
      }
      spentOn.set(id, rank);
    }
    if (!spentOn.size) return null;
    if (level < unlockLevel) return `talents unlock at level ${unlockLevel}`;

    const budget = points ?? pointsAt(level);
    let spent = 0;
    const held = [];
    for (const [id, rank] of spentOn) {
      const n = tree.byId.get(id);
      if (!n) return `${id} is not in the ${unitId} tree${several ? 's' : ''}`;
      const row = skills.get(id);
      if (typeNames && typeNames[row?.type] !== 'Talent') {
        return `${n.name} is not a talent - its row's type is ${typeNames[row?.type] ?? 'not set'}, and the client takes Talent rows only`;
      }
      if (row?.texts?.name == null) return `${id} has no name, and the client refuses a talent without one`;
      if (!Number.isInteger(rank) || rank < 0) return `${n.name} holds ${JSON.stringify(rank)} points - a node holds a whole number of them`;
      const cap = maxPointsOf(id);
      if (rank > cap) return `${n.name} holds at most ${cap} point${cap === 1 ? '' : 's'}, not ${rank}`;
      const g = gateOf(id);
      if (g.open === false) return `${label(n)} cannot be taken on this build: ${g.why}`;
      spent += rank;
      held.push(n);
    }
    if (spent > budget) return `${spent} points allocated but only ${budget} available`;

    // A node counts only inside an OPEN tree - one whose root holds a point -
    // the first in the data's order that holds it. In tier order, so the
    // sentence names the lowest node that fails.
    const pointsOf = (id) => spentOn.get(id) ?? 0;
    const open = tree.trees.filter((t) => pointsOf(t.root) > 0);
    for (const h of held.sort((a, b) => a.tier - b.tier)) {
      const t = open.find((x) => x.nodes.some((y) => y.skill === h.skill));
      if (!t) {
        return `${label(h)} is in a tree no point has opened - a tree opens with a point in its root, `
          + `${tree.trees[h.tree].name}`;
      }
      const n = t.nodes.find((y) => y.skill === h.skill);
      const need = tierThreshold(n.tier);
      const have = pointsBelow(tree, n, pointsOf);
      if (have < need) {
        return `${label(n)} is tier ${n.tier} and needs ${need} points at lower tiers in ${n.branch}, `
          + `but only ${have} are there`;
      }
    }
    return null;
  }

  return {
    thresholds, unlockLevel, maxLevel, branchNames,
    pointsAt, pointsAtCap: pointsAt(maxLevel),
    maxPointsOf, gateOf, tierThreshold, pointsBelow, rootBranch,
    treeFor, illegalAllocation, grantedBy, treeNamed,
  };
}

export function buildTalentPlan(cdb, ctx, cat, combat, plan) {
  const skills = cdb.byId('skill');
  const rules = talentRules(cdb);
  const {
    thresholds, unlockLevel, branchNames, pointsAt, maxPointsOf, gateOf, tierThreshold, pointsBelow,
    rootBranch, treeFor, illegalAllocation,
  } = rules;

  /**
   * What a node contributes AT A GIVEN RANK.
   *
   * A talent node holds up to `props.talent.maxPoints` points, and 12 of every
   * tree's 22 nodes hold two. The affix rows are rank-gated to match, with
   * exactly the shape damage.mjs already honours for weapon-skill ranks:
   *
   *   Priest_Talent_SharpMind.affixes = [
   *     { CooldownReduction, conds: { maxRank: 1 }, val: 3 },
   *     { CooldownReduction, conds: { minRank: 2 }, val: 6 },
   *   ]
   *
   * Those two rows are MUTUALLY EXCLUSIVE - 3 at one point, 6 at two - and
   * summing them reads 9, a number no character can have. Same error as the
   * castHoldStep charge levels, in a second place.
   */
  const valueCache = new Map();
  /**
   * `have` is the rest of the allocation, and it is not optional decoration:
   * four nodes across three trees do nothing at all unless another node is
   * taken. `Warrior_Talent_HoldTheLine` reads "while ::ref2_name:: is active"
   * and its script fires on `s.kind == Warrior_Talent_RageShield_Status`, so a
   * build without Rage Shield gets nothing - and without this it was scored
   * +6% damage and -6% damage taken regardless.
   */
  // Which node a swing-riding status's own script names as what keeps it from
  // being spent, by the status's name - read once, off every status row.
  const keeps = new Map();
  for (const row of cdb.lines('skill')) {
    if (!row.props?.status || !row.script) continue;
    const kept = combat.profile(row.id, 1)?.swingPlay?.keptBy;
    if (kept) keeps.set(kept, skillName(cdb, row.id));
  }
  // A status's rows in words: "+15% DamageModifier, +5 MagicMastery".
  const gives = (affixes) => (affixes ?? []).map((a) => {
    const kind = ctx.affix.kindOf(a.ref);
    const v = kind === 'flat' ? +(a.val ?? 0).toFixed(2) : +((a.val ?? 0) * 100).toFixed(2);
    return `${v >= 0 ? '+' : ''}${v}${kind === 'flat' ? '' : '%'} ${a.target?.attribute}`;
  }).join(', ');
  // A state is named as the nodes' own texts name it: "Under ::ref_name::"
  // links the root that enters it. Its own row is named ::ref_name:: too, but
  // linked to Ascendant Crusader, one of the nodes that puts it up - which is
  // the name the buff bar would show, and not the one a node's text uses.
  const stateNames = new Map();
  const stateName = (statusId) => {
    if (stateNames.has(statusId)) return stateNames.get(statusId);
    let name = null;
    for (const u of cdb.lines('unit')) {
      for (const tr of u.talentTrees ?? []) {
        if (!name && plan.releaseCounterOf(tr.root, 1)?.status === statusId) name = skills.get(tr.root)?.texts?.name ?? null;
      }
    }
    name ??= skillName(cdb, statusId);
    stateNames.set(statusId, name);
    return name;
  };
  /**
   * A NODE OF A STATE'S TREE THAT IS READ AND NOT PLAYED, in its own words:
   * what its script does, and what this fight lacks to play it. Shapes, never
   * ids - a chain a finisher's hit sets off, a rider on such a chain, a node
   * whose chance another node's script rolls for it, a stack a prayer lays
   * while a state stands and a later press spends, time added on a block, a
   * status a block puts up (at its roll), a second cast started
   * from a press, a swing a status replaces, a shield's absorb and what its
   * end sets off. Returns { kind, why } or null.
   */
  // What a node does on another row's hits that the fight plays: a status
  // laid on the enemy hit, or time off the weapon skills (skills.mjs
  // `hitRidersOf`), on a row the fight plays as a line of its own - a status
  // played on your swings (`swingPlay`: Sunlight) or a chain a swing's hit
  // sets off (`swingChainOf`: Luminescent Cleave). Labelled by
  // readableValue, and said by nothing below.
  const playedHitRiders = (skillId, rank) => plan.hitRidersOf(skillId, rank)
    .filter((h) => combat.profile(h.on, 1)?.swingPlay || plan.swingChainOf(h.on, 1));
  const stateSaid = (skillId, rank) => {
    if (playedHitRiders(skillId, rank).length) return null;
    const s = skills.get(skillId);
    const body = liveScript(s?.script ?? '');
    const vars = combat.profile(skillId, rank)?.vars ?? s?.vars ?? {};
    const pc = (x) => `${+(x * 100).toFixed(2)}%`;
    const nm = (id) => skillName(cdb, id);
    const sn = (id) => skillName(cdb, id);
    const val = (x) => { const m = /^\s*vars\.(\w+)\s*$/.exec(x ?? ''); return m ? vars[m[1]] : Number(x); };
    const alias = new Map([...body.matchAll(new RegExp(SKILL_ALIAS.source, 'g'))].map((m) => [m[1], m[2]]));
    const idOf = (tok) => { const t = String(tok ?? '').replace(/^Skill\./, ''); return skills.has(t) ? t : (alias.get(t) ?? null); };
    const under = idOf(/hasStatus\s*\(\s*owner\s*,\s*((?:Skill\.)?\w+)\s*\)/.exec(body)?.[1]);
    const whileUp = under ? ` while ${stateName(under)} stands` : '';
    const notPlayed = 'read, not played';
    // A CHAIN SET OFF BY A FINISHER'S HIT, from the enemy it landed on:
    //   function onInflictDamage(dmg) { ... (!dmg.isFinalCombo && ...) return; ...
    //     setDynVal(1, dmg.amount * vars.damage);
    //     chainStep(Steps.S, targets, dmg.targetUnit, dmg.target.position, vars.range, vars.var1, ...); }
    // SkillScript.chainStep@39038 plays the step FIRST on the unit it is
    // passed as `from` (ops 143-148: playStep on it, then it is taken out of
    // the list), then link by link on the targets it picked within the range -
    // the wounded before the unhurt, then the nearest (ops 48-133) - cut to the
    // count (ops 136-141), which the hit enemy, wounded and nearest, heads. So
    // a chain passed the hit's own enemy hits it too: at one target it is an
    // extra hit on it, not nothing (build 26954612; build 26297974's leaves
    // `from` in the list, ops 143-145, for its wait to play again, and no
    // talent there has this shape). Its amount is a share of the hit its
    // script sets (setDynVal) - the shape Castigate's Splash is said for in
    // skills.mjs, a number the fight does not compute - so it is named, not
    // priced. Read only in this shape (the hit's enemy as `from`, the guard a
    // finisher's, the share a var); any other chain is not said.
    const ch = /chainStep\s*\(\s*Steps\.(\w+)\s*,([^;]*)\)\s*;/.exec(body);
    if (ch) {
      const a = ch[2].split(',').map((x) => x.trim());
      const p = /function\s+onInflictDamage\s*\(\s*(\w+)\s*\)/.exec(body)?.[1] ?? null;
      const share = p ? new RegExp(`setDynVal\\s*\\(\\s*\\d+\\s*,\\s*${p}\\.amount\\s*\\*\\s*vars\\.(\\w+)\\s*\\)`).exec(body) : null;
      const count = val(a[4]), range = val(a[3]);
      if (!p || a[1] !== `${p}.targetUnit` || !new RegExp(`\\b${p}\\.isFinalCombo\\b`).test(body) || !share
        || !(vars[share[1]] > 0) || !(count > 0) || !(range > 0)) return null;
      return {
        kind: notPlayed,
        why: `every hit of a combo finisher${whileUp} sets off its chain: on the enemy it hit, then on up to ${count - 1} more within ${range} of it `
          + `(${count} in all), each for ${pc(vars[share[1]])} of that hit - so at one target an extra hit on it, for an amount its script sets from the hit, `
          + 'which this fight does not compute',
      };
    }
    // A RIDER ON ANOTHER NODE'S CHAIN HITS: a test on the hit's skill naming
    // a row whose every damage step is played only by a chainStep of its own
    // script (Luminescent Cleave's one step). A row with a damage step played
    // any other way - Spark Bolt's two projectiles beside its chain - is not
    // ridden "only" on a chain, and is not said.
    const rides = /\b\w+\.skillId\s*==\s*Skill\.(\w+)/.exec(body);
    if (rides) {
      const host = skills.get(rides[1]);
      const hostBody = liveScript(host?.script ?? '');
      const EFFECT = (() => { try { return cdb.enumValues('skill@steps@effects', 'effect'); } catch { return null; } })();
      const damaging = (host?.steps ?? []).filter((st) => (st.effects ?? []).some((e) => EFFECT?.[e.effect] === 'Damage'));
      const chained = new Set([...hostBody.matchAll(/chainStep\s*\(\s*Steps\.(\w+)/g)].map((m) => m[1]));
      const playedElse = (id) => new RegExp(`(?:playStep\\w*|fireProjectile\\w*)\\s*\\(\\s*Steps\\.${id}\\b`).test(hostBody);
      if (damaging.length && damaging.every((st) => chained.has(st.id) && !playedElse(st.id))) {
        // (Where the fight plays that chain - skills.mjs `swingChainOf` - its
        // hits are booked, and what rides them is still not played.)
        return {
          kind: notPlayed,
          why: plan.swingChainOf(rides[1], 1)
            ? `it rides only ${nm(rides[1])}'s chain hits: the fight books those hits, and plays nothing that rides them`
            : `it rides only ${nm(rides[1])}'s chain hits, and this fight books no hit of that chain (see ${nm(rides[1])})`,
        };
      }
    }
    // A node with no script, whose chance another node's script reads to let
    // a base attack set off that node's chain: `var x = getSkill(Skill.<it>);
    // ... if (dmg.isBaseAttack && ... !checkProba(x.vars.<k>)) return; ...
    // chainStep(...)` (Radiant Annihilation, read by Luminescent Cleave).
    // What another script does with the vars is the whole of what the node
    // does, so only that shape is said.
    if (!body) {
      let reader = null, k = null;
      for (const o of cdb.lines('skill')) {
        if (o.id === skillId) continue;
        const ob = liveScript(o.script ?? '');
        const got = new RegExp(`var\\s+(\\w+)\\s*=\\s*getSkill\\s*\\(\\s*Skill\\.${skillId}\\s*\\)`).exec(ob);
        if (!got || !/chainStep\s*\(/.test(ob)) continue;
        const roll = new RegExp(`if\\s*\\([^)]*\\bisBaseAttack\\b[^)]*checkProba\\s*\\(\\s*${got[1]}\\.vars\\.(\\w+)\\s*\\)`).exec(ob);
        if (roll && vars[roll[1]] > 0) { reader = o; k = roll[1]; break; }
      }
      if (reader) {
        // (Where the fight plays that chain - skills.mjs `swingChainOf` - the
        // roll is played with it, and only where the chain's node is held;
        // a build that holds both reads the roll as a fight label instead.)
        const played = !!plan.swingChainOf(reader.id, 1);
        return {
          kind: played ? `with ${nm(reader.id)} only` : notPlayed,
          why: `it has no script: ${nm(reader.id)} reads its ${k} (${pc(vars[k])}) to let a base attack set off ${nm(reader.id)}'s chain too, `
            + (played ? `which the fight plays where ${nm(reader.id)} is held` : `and this fight books no hit of that chain (see ${nm(reader.id)})`),
        };
      }
      // ...or one another row's script asks for by name (`hasSkill(Skill.<it>)`)
      // to play an area that leaves its main target out: one target here.
      const ASK = new RegExp(`hasSkill\\s*\\(\\s*Skill\\.${skillId}\\s*\\)\\s*\\)\\s*\\{?\\s*playStep\\s*\\(\\s*Steps\\.(\\w+)`);
      const asker = cdb.lines('skill').find((o) => o.id !== skillId && ASK.test(liveScript(o.script ?? '')));
      const stepId = asker ? ASK.exec(liveScript(asker.script))[1] : null;
      const st = stepId ? (asker.steps ?? []).find((x) => x.id === stepId) : null;
      if (st?.props?.area?.ignoreMainTarget) {
        return {
          kind: 'off at this target count',
          why: `${sn(asker.id)}'s ${stepId} plays for it: an area of ${st.range} around the target that leaves the target out - nobody else stands in this fight`,
        };
      }
      return null;
    }
    // A stack laid on every prayer released while a state stands, spent by a
    // later press - or by the next damage you take.
    const pr = /function\s+onPrayerTrigger[\s\S]*?addStatus\s*\(\s*owner\s*,\s*((?:Skill\.)?\w+)\s*\)/.exec(body);
    if (pr && under) {
      const buff = idOf(pr[1]);
      const bb = liveScript(skills.get(buff)?.script ?? '');
      const spender = /function\s+(onSkillProc|onReceiveDamageEval)\s*\(\s*(\w+)\s*\)\s*\{\s*(?:if\s*\(\s*\2\.(isFinalCombo|isWeaponSkill)\s*\))?/.exec(bb);
      const free = /startSkill(?:AtPosition)?\s*\(\s*Skill\.(\w+)/.exec(bb)?.[1] ?? null;
      const per = combat.profile(buff, rank)?.vars?.damage;
      const cap = plan.maxStacksOf(buff, rank);
      // (The fight plays the two a press spends: skills.mjs `prayerBankOf`.)
      if (plan.prayerBankOf(skillId, rank)) return null;
      if (spender && per > 0) {
        const taken = spender[1] === 'onReceiveDamageEval';
        const what = taken ? 'the next damage you take' : spender[3] === 'isWeaponSkill' ? 'your next weapon skill' : 'your next combo finisher';
        return {
          kind: taken ? 'foe is passive' : notPlayed,
          why: `a stack of ${sn(buff)} for every prayer released${whileUp} (up to ${cap}), spent whole by ${what} `
            + `for ${taken ? '-' : '+'}${pc(per)} of ${taken ? 'it' : 'its damage'} a stack`
            + (free ? `, and at ${cap} stacks it casts ${nm(free)} as well` : '')
            + (taken ? ' - the simulated foe never attacks' : ' - this fight holds no stack a release lays and a later press spends'),
        };
      }
    }
    // Time added on a perfectly timed block.
    const beat = /function\s+onGameBeat[\s\S]*?GameBeat\.BlockWellTimed[\s\S]*?extendStatusDuration\s*\(\s*owner\s*,\s*((?:Skill\.)?\w+)\s*,\s*vars\.(\w+)\s*\)/.exec(body);
    if (beat) {
      return { kind: 'foe is passive', why: `it adds ${vars[beat[2]]}s to ${stateName(idOf(beat[1]))} on a perfectly timed block, and the simulated foe never attacks` };
    }
    // A second cast started from a press, while a state stands.
    const start = /\w+\.skillId\s*==\s*Skill\.(\w+)\s*&&\s*hasStatus[\s\S]*?var\s+(\w+)\s*=\s*startSkill(?:AtPosition)?\s*\(\s*Skill\.(\w+)[\s\S]*?\2\.dmgMult\s*\*=\s*vars\.(\w+)/.exec(body);
    // (The fight plays the one written on a press's own: skills.mjs `pressStartOf`.)
    if (start && plan.pressStartOf(skillId, rank)) return null;
    if (start) {
      return {
        kind: notPlayed,
        why: `every ${nm(start[1])} you cast${whileUp} also casts ${nm(start[3])} at ${pc(vars[start[4]])} of its damage - `
          + 'this fight starts no cast of another skill from a press',
      };
    }
    // What its entry hands over that the fight does not play.
    for (const g of plan.gainRidersOf(skillId).statuses) {
      const gs = liveScript(skills.get(g.status)?.script ?? '');
      // (The fight plays the one a finisher ends: skills.mjs `swingReplaceOf`.)
      if (g.via === 'addStatus' && plan.swingReplaceOf(g.status)) return null;
      if (g.via === 'addStatus' && /function\s+replaceSkillUse\b[\s\S]*?isBasicAttack\s*\(\s*\)[\s\S]*?AttackCombo/.test(gs)) {
        return {
          kind: notPlayed,
          why: `entering ${stateName(g.on)} turns your next swing into your combo finisher (${sn(g.status)}, spent by that finisher) - `
            + 'this fight\'s chain has no swing a status replaces',
        };
      }
      if (g.via === 'step' && /function\s+onInflictStatus\b[\s\S]*?setDynVal\s*\([^;]*maxHealth/.test(body)) {
        const health = combat.profile(g.status, rank)?.vars?.health ?? skills.get(g.status)?.vars?.health;
        return {
          kind: 'foe is passive',
          why: `${sn(g.status)} absorbs ${health > 0 ? pc(health) : 'a share'} of your MaxHealth for you and the allies around you, on entering `
            + `${stateName(g.on)} - the fight holds it for its ${skills.get(g.status)?.duration}s, and an absorb is worth nothing against a foe that never attacks`,
        };
      }
    }
    // A RIDER ON ANOTHER STATUS'S OWN HITS - one the fight plays as a hit on
    // your swings (a `swingPlay` status: Sunlight) - of a kind the fight does
    // not carry onto that hit (it carries a heal share, Soothing Rays, and the
    // damage of the statuses you wear, Radiance). The Sunlight tree's right
    // branch and Melting Faith are this shape (`dmg.skillId == Skill.<it>`, or
    // `dmg.status.kind == Skill.<it>`); a share or a scoped modifier another
    // reader takes never reaches here (the node is readable then).
    const on = /\b\w+\.(?:skillId|status\.kind)\s*==\s*Skill\.(\w+)/.exec(body)?.[1] ?? null;
    if (on && combat.profile(on, 1)?.swingPlay) {
      const field = /\.(magicArmorIgnore|armorIgnore|critChance|dmgMult)\s*\+=\s*vars\.(\w+)/.exec(body);
      const debuff = /addStatus\s*\(\s*\w+\.target\s*,\s*Skill\.(\w+)\s*\)/.exec(body)?.[1] ?? null;
      const cdr = /reduceWeaponsCooldown\s*\(\s*vars\.(\w+)/.exec(body);
      const burn = /\.critical\b[\s\S]*?addStatus\s*\(\s*\w+\.target\s*,\s*Skill\.(\w+)\s*\)[\s\S]*?setDynVal\s*\(\s*\d+\s*,\s*\w+\.amount\s*\*\s*vars\.(\w+)/.exec(body);
      // (An armour ignore the profile carries for that row is played - the
      // fight takes it off that row's hits, skills.mjs "ARMOUR A TALENT TAKES
      // OFF ONE NAMED ROW'S HITS" - and labelled by readableValue.)
      if (field && /armorIgnore$/i.test(field[1])
        && (combat.profile(skillId, rank)?.armorIgnores ?? []).some((a) => a.skill === on && a.field === field[1])) return null;
      const words = { magicArmorIgnore: 'of the target\'s MagicArmor ignored', armorIgnore: 'of the target\'s Armor ignored', critChance: 'crit chance', dmgMult: 'damage' };
      const what = field ? `+${pc(vars[field[2]])} ${words[field[1]]} on ${sn(on)}'s hits`
        : burn ? `a burn (${sn(burn[1])}) of ${pc(vars[burn[2]])} of a critical ${sn(on)} hit`
          : debuff ? `${sn(debuff)} (${gives(skills.get(debuff)?.affixes)}, ${skills.get(debuff)?.duration}s) on the enemy ${sn(on)} hits`
            : cdr ? `${vars[cdr[1]]}s off your weapon skills each time ${sn(on)} deals damage`
              : null;
      // (The fight plays the burn: skills.mjs `critBurnOf`, sim.mjs `burnLit`.)
      if (burn && plan.critBurnOf(skillId, rank)) return null;
      // (...and the crit chance on that one row's hits: `rowCritOf`.)
      if (plan.rowCritOf(skillId, rank)?.skill === on) return null;
      if (what) {
        return { kind: notPlayed, why: `${what} - the fight prices ${sn(on)}'s hit on your swings, and carries no rider of this kind onto it` };
      }
    }
    // A status a block puts up: the simulated foe never attacks.
    const block = /function\s+onGameBeat[\s\S]*?GameBeat\.AttackBlock[\s\S]*?addStatus\s*\(\s*owner\s*,\s*Skill\.(\w+)\s*\)/.exec(body);
    if (block) {
      // ...at the roll it is written behind, where there is one: one var, or
      // `(beat == GameBeat.AttackBlock ? vars.a : vars.b)` - a block's chance
      // and a perfectly timed one's (Stonewall Stance). A roll written any
      // other way is said as a roll, not as certain.
      const fn = /function\s+onGameBeat[\s\S]*$/.exec(body)[0];
      const pick = /\?\s*vars\.(\w+)\s*:\s*vars\.(\w+)/.exec(fn);
      const one = /checkProba\s*\(\s*vars\.(\w+)\s*\)/.exec(fn);
      const rolled = /checkProba\s*\(/.test(fn);
      const odds = pick && /GameBeat\.AttackBlock\s*\?/.test(fn) && vars[pick[1]] > 0 && vars[pick[2]] > 0
        ? ` ${pc(vars[pick[1]])} of the time (${pc(vars[pick[2]])} on a perfectly timed block)`
        : one && vars[one[1]] > 0 ? ` ${pc(vars[one[1]])} of the time` : rolled ? ' behind a roll' : '';
      const poise = /\bowner\.poise\s*=\s*owner\.maxPoise\b/.test(fn) ? ' and refills your poise' : '';
      return { kind: 'foe is passive', why: `blocking puts ${sn(block[1])} up${odds}${poise}, and the simulated foe never attacks` };
    }
    // A status readying a prayer puts up, at a chance.
    const charged = /function\s+onPrayerCharged[\s\S]*?checkProba\s*\(\s*vars\.(\w+)\s*\)[\s\S]*?addStatus\s*\(\s*owner\s*,\s*Skill\.(\w+)\s*\)/.exec(body);
    if (charged) {
      return {
        kind: notPlayed,
        why: `readying a prayer puts ${sn(charged[2])} up ${pc(vars[charged[1]])} of the time - the fight readies prayers on their own events, and raises no hook on it`,
      };
    }
    // What a status's end sets off.
    const end = /function\s+onStatusEnd\s*\(\s*(\w+)[^)]*\)\s*\{\s*if\s*\(\s*\1\.kind\s*==\s*Skill\.(\w+)\s*\)\s*\{\s*setDynVal\s*\(\s*\d+\s*,\s*(\w+)\s*\*\s*vars\.(\w+)\s*\)\s*;\s*playStep\s*\(\s*Steps\.(\w+)/.exec(body);
    if (end && new RegExp(`\\b${end[3]}\\s*=\\s*\\w+\\.getShield\\s*\\(`).test(body)) {
      const range = (s.steps ?? []).find((x) => x.id === end[5])?.range;
      return {
        kind: notPlayed,
        why: `when ${sn(end[2])} ends, an area of ${pc(vars[end[4]])} of the shield's absorb hits the enemies within ${range} of its wearer - `
          + 'this fight books no hit off a status\'s end',
      };
    }
    return null;
  };
  // What a node of an OBJECT BANK is in it, read over the node's own tree
  // with the node at `rank` (plan.objectBankOf; the fight reads the build's).
  const nodeTree = new Map();
  for (const u of cdb.lines('unit')) {
    for (const tr of u.talentTrees ?? []) {
      const ids = (tr.talents ?? []).map((x) => x?.skill).filter(Boolean);
      for (const id of ids) if (!nodeTree.has(id)) nodeTree.set(id, ids);
    }
  }
  const bankParts = new Map();
  function bankPartOf(skillId, rank = 1) {
    const key = skillId + '@' + rank;
    if (bankParts.has(key)) return bankParts.get(key);
    const ids = nodeTree.get(skillId);
    const b = ids ? plan.objectBankOf(ids, { points: { [skillId]: rank } }) : null;
    let part = null;
    if (b?.ids.has(skillId)) {
      const pct = (x) => `${+(x * 100).toFixed(2)}%`;
      const fx = (id, stepId) => {
        const st = (skills.get(id)?.steps ?? []).find((x) => x.id === stepId);
        return (st?.effects ?? []).flatMap((e) => (e.scaling ?? []).map((sc) => `${sc.ratio} x ${sc.atb}`)).join(' + ') || 'a flat amount';
      };
      const aff = (list) => list.map((a) => `${a.target.attribute} ${a.val > 0 ? '+' : ''}${a.ref === 'TAttribute_ARatio' ? pct(a.val) : a.val}`).join(', ');
      const named = b.named.find((n) => n.id === skillId);
      const find = (list) => list.find((x) => x.id === skillId);
      let label = null;
      if (named) part = { named: true, label: `named - ${named.kind}`, what: named.why };
      else if (skillId === b.host) label = `a blade per movement press and ${b.laidBy.map((id) => skillName(cdb, id)).join(', ')}, `
        + `${b.cap} at most for ${b.life}s, thrown by the chain's finisher (${fx(b.host, b.shotStep)} each)`;
      else if (b.phantom?.id === skillId) label = `${pct(b.phantom.chance)} of attacks throw an orbiting ${b.orbit?.name ?? 'blade'}, which stays`;
      else {
        const x = find(b.onThrow) ?? find(b.onHit) ?? find(b.onCreate) ?? find(b.onCast) ?? find(b.riders);
        label = !x ? null
          : x.kind === 'buff' ? `${aff(x.affixes)} for ${x.duration}s on a throw of ${x.min} blades`
            : x.kind === 'reset' ? `resets ${x.targetName} on a throw of ${x.min} blades`
              : x.kind === 'stage' ? `+${pct(x.per)} on the next weapon skill per blade thrown`
                : x.kind === 'heal' ? `${pct(x.share)} of the blades' damage healed back`
                  : x.kind === 'debuff' ? `${aff(x.affixes)} on the target for ${x.duration}s after a blade's hit`
                    : x.kind === 'dot' ? `a ${(skills.get(x.status)?.props?.status?.types ?? [])[0]?.type?.toLowerCase() ?? 'dot'} on a blade's critical hit (${(skills.get(x.status)?.steps ?? []).flatMap((st) => st.effects ?? []).flatMap((e) => e.scaling ?? []).filter((sc) => !sc.conds || ((sc.conds.minRank ?? 0) <= rank && rank <= (sc.conds.maxRank ?? Infinity))).map((sc) => `${sc.ratio} x ${sc.atb}`).join(' + ')} over ${x.duration}s)`
                      : x.kind === 'mark' ? `${pct(x.chance)} of blade hits mark the target (to ${x.cap}), the ${x.spenderName} spends them for ${fx(x.status, x.step)} a mark, ${pct(x.heal)} healed`
                        : x.kind === 'counter' ? `an area every ${x.need} blade hits (${fx(x.id, x.step)})`
                          : x.kind === 'relay' ? `${pct(x.chance)} of critical blades laid again`
                            : x.kind === 'cast' ? `a ${x.castName} every ${x.cap} blades laid`
                              : x.kind === 'urge' ? `${x.castName} lays ${x.blades} blades and ${x.charges} ${b.orbit?.name ?? 'orbiting'} stacks${x.every ? `, +1 every ${x.every}s while it stands` : ''}`
                                : x.kind === 'per-orbit' ? `+${pct(x.per)} on attacks per ${b.orbit?.name ?? 'orbiting'} stack` : null;
      }
      // A status a throw puts up that carries nothing the fight prices
      // (dodge, move speed) is read, and worth no point here.
      const idle = find(b.onThrow);
      if (!part && label && idle?.kind === 'buff' && !idle.affixes.some((a) => a.target.attribute === 'CooldownReduction')) {
        part = { named: true, label: 'named - foe is passive', what: `${label}: worth nothing against a foe that never attacks` };
      }
      if (!part && label) part = { named: false, label, what: label };
    }
    bankParts.set(key, part);
    return part;
  }
  function readableValue(skillId, rank = 1, { have = null } = {}) {
    const key = skillId + '@' + rank + (have?.size ? '%' + [...have].sort().join('+') : '');
    let v = valueCache.get(key);
    if (v) return v;
    const s = skills.get(skillId);
    const prof = combat.profile(skillId, 3);
    const inRank = (c) => !(c?.minRank != null && rank < c.minRank)
      && !(c?.maxRank != null && rank > c.maxRank)
      && !(c?.equalRank != null && rank !== c.equalRank);
    const affixes = (s?.affixes ?? []).filter((a) => a.target?.attribute && inRank(a.conds));
    // At the node's OWN rank, not at 1. A talent that holds two points states
    // its second rank in a `minRank: 2` affix row on the status it grants, and
    // resolving that status at rank 1 made the second point buy nothing.
    const statuses = plan.statusesOf(skillId, { rank, talents: have });
    const buffs = statuses.self;
    // Two data links hand a talent something it does not declare itself, and
    // one tempting third that must NOT be followed.
    //
    //   props.subskills          - the Mage conduit talents grant a whole skill
    //   steps[].props.status.ref - a Status step APPLIES that status, which is
    //                              how Priest_Talent_Sunlight comes to be worth
    //                              0.6x Faith Light damage on a 6s buff
    //
    // NOT texts.refs.ref. That is the placeholder that fills ::ref_name:: and
    // ::ref_dmg:: in a description, so it points at whatever the text MENTIONS.
    // 13 different Rogue talents reference Rogue_Talent_LethalPoison_Status and
    // 11 Priest talents reference Priest_Talent_Sunlight_Status - they modify
    // it, they do not each grant it. Following it would count one status's
    // damage thirteen times and would take "readable" from 24 to 59, which is
    // exactly the kind of large, wrong, flattering number worth refusing.
    // A Status step can apply a DEBUFF to the enemy just as easily as a buff to
    // you, and merging the debuff's affixes into your own sheet would credit you
    // with the enemy's armour reduction. `props.status.types` says which, and a
    // status that does not declare itself a Buff is not counted.
    const isBuff = (id) => {
      const types = (skills.get(id)?.props?.status?.types ?? []).map((x) => x.type);
      return !types.length || types.includes('Buff');
    };
    // ...and a Status step the node's script plays only behind a status the
    // allocation cannot put up grants nothing: `statusesOf` names those steps
    // in its unmet dependencies, which `needs` below reports. Divine Aura,
    // without the Ascendancy root, was +5 to both masteries.
    const deadSteps = new Set((statuses.unmetDeps ?? []).filter((d) => d.stepId).map((d) => d.stepId));
    // ...nor does one it lays only WHILE another status stands (skills.mjs
    // `companionsOf`): Divine Aura's aura, from the entry of Ascendancy to its
    // end, was +5 to both masteries for the whole fight once the root was
    // held. It rides that status in the fight (engine.mjs, "A STATE THE HERO
    // ENTERS"), and is a companion here.
    // (Said only where the allocation can put up what its play waits on: a
    // companion laid from a step `needs` names - Divine Aura's Aura with no
    // Ascendancy root held - never stands, and the node reads as nothing
    // without that status, as the fight prices it.)
    const allCompanions = plan.companionsOf(skillId, rank);
    const riding = new Set(allCompanions.map((c) => c.status));
    const companions = allCompanions.filter((c) => !deadSteps.has(c.stepId));
    const granted = [
      ...(s?.props?.subskills ?? []).map((x) => x.skill),
      ...(s?.steps ?? [])
        .filter((st) => st.props?.status?.ref && isBuff(st.props.status.ref) && !deadSteps.has(st.id) && !riding.has(st.props.status.ref))
        .map((st) => st.props.status.ref),
    ].filter((x, i, arr) => x && arr.indexOf(x) === i);
    // A talent has no cast, so a damage step it declares is very often an
    // `on: Code` one - the script IS how a node plays anything. `damage.mjs`
    // keeps those out of the cast's effects, which is right for pricing and
    // wrong for the TREE: `bench talents` is answering "does this node declare
    // something a data-driven model can read", and a step with a ratio on it
    // does, whatever schedule the fight can or cannot put it on. Whether it is
    // then SCORED is the unscored list's business, and it says so by name.
    const stepEffects = (p) => [...(p?.effects ?? []), ...(p?.scripted ?? []).flatMap((st) => st.effects)];
    const effects = stepEffects(prof);
    for (const g of granted) {
      const gp = combat.profile(g, 3);
      for (const eff of stepEffects(gp)) effects.push(eff);
      for (const a of (skills.get(g)?.affixes ?? [])) if (a.target?.attribute && inRank(a.conds)) affixes.push(a);
    }
    // A pool dot is readable now: `Warrior_Hemorrhage` declares `vars.damage`
    // 0.35 and hands it to `addStatus` as a share of the crit that applied it.
    // It shows up as neither an affix nor a buff nor an effect of its own, so
    // without this the tree still reported the node the whole Warrior tree is
    // built around as "nothing readable".
    const dots = statuses.dots.filter((d) => d.pool);
    // Scoped damage modifiers, which are not affixes and not effects - "+20%
    // critical damage on weapon skills" is neither - so without this the tree
    // still printed "nothing readable" beside a node the fight was scoring.
    const mods = plan.talentModifiers(skillId, rank);
    // ...and resource income, which is a value like any other: Seasoned
    // Soldier's Rage per physical critical strike is what pays for a Raging
    // Smash, and the tree printed "nothing readable" beside it.
    //
    // ...when the fight can PAY it. A gain whose guard names no event the
    // fight raises comes back as "when this is cast", and a talent is never
    // cast: `resolve` drops exactly those, so printing them here told the
    // player "+15 Spark" beside a node worth nothing in the fight (Spark
    // Flask pays on a flask use, Life Current on a heal) - and the allocation
    // tiebreak below then ranked that phantom above nodes with real damage.
    // They are kept apart, with the reason, and do not make a node readable.
    //
    // WHAT THE FIGHT PAYS IS ASKED OF THE FIGHT, not of the event list alone:
    // `resolve` drops Conduit Residues' gain from the income too, and then
    // carries it on the conduit gauge (`plan.conduitRefundOf`, the reader
    // the gauge itself uses). Called unpaid, a node the fight does pay for
    // printed "nothing" and lost the tiebreak to nodes worth less.
    const allGains = plan.resourceGainsOf(skillId, { rank });
    const refund = plan.conduitRefundOf(skillId, rank);
    const onGauge = (g) => !!refund && g.hook === 'onConduitTriggers' && g.atb === refund.atb;
    const paid = (g) => g.on === 'time' || (Array.isArray(g.on) ? g.on : [g.on]).some((e) => e !== 'cast') || onGauge(g);
    const gains = allGains.filter(paid);
    const unpaidGains = allGains.filter((g) => !paid(g));
    // In the gain's own words. One the gauge carries is "back on a conduit
    // trigger"; one nothing pays says which hook it sits in, because "an
    // event the fight does not raise" is not the reason for a clock: a
    // script that counts combat time in onUpdate is paid on that clock where
    // its shape is read (Infinite Resources, `on: 'time'`), and one that is
    // not says so.
    // (A roll read as a floor says what else lets it through, as the fight's
    // line does.)
    const rollOf = (g) => ((g.chance ?? 1) < 1 ? `, ${Math.round(g.chance * 100)}% of the time` : '')
      + (g.floor ? ` - or whenever \`${g.floor}\` holds, which this reader does not count, so a floor` : '');
    const gainLabel = (g) => (onGauge(g) ? `+${g.amount} ${g.atb} back on a conduit trigger${rollOf(g)}`
      : `+${g.amount} ${g.atb}${g.critGated ? ' per crit' : ''}${g.on === 'time' && g.every > 0 ? ` every ${g.every}s` : ''}`);
    const unpaidLabel = (g) => `+${g.amount} ${g.atb} `
      + (g.hook === 'onUpdate' ? 'on a clock its own script keeps (onUpdate), which this reader does not follow'
        : g.needsSkill
          ? `on a use of ${skills.has(g.needsSkill) ? skillName(cdb, g.needsSkill) : `the row ${g.needsSkill}`}, an event this reader does not put on the fight's clock`
          : `on an event this fight does not raise${g.hook ? ` (${g.hook})` : ''}`);
    // WHAT THE FIGHT PRICES THROUGH A CHANNEL OF ITS OWN, which is neither an
    // affix nor an effect nor a modifier and so read "nothing" here while the
    // damage table beside it carried the node's line:
    //   * a next-cast register or the Mage chain (`plan.empowermentIds`:
    //     Surge of Violence, Chaincast, High Voltage, and the nodes that fire
    //     conduits off the chain);
    //   * a status the node puts on you whose script plays a damage step on
    //     your swings (Purging Strikes - a sixth of a Priest's damage, beside
    //     the word "nothing").
    //   * a node whose whole effect is to keep such a status from being
    //     spent - Solar Devotion, named by Sunlight's own script
    //     (`!hasSkill(Skill.<it>)`), and worth what the fight then plays.
    const register = plan.empowermentIds(3).has(skillId) ? (plan.empowermentLabel(skillId, 3, null, rank) ?? 'a next-cast register')
      : keeps.has(skillId) ? `keeps ${keeps.get(skillId)} from being spent by the swing that plays it` : null;
    const swingRiders = (statuses.applied ?? [])
      .filter((a) => a.to === 'Self')
      .map((a) => ({ status: a.status, prof: combat.profile(a.status, rank) }))
      .filter((x) => x.prof?.swingPlay)
      .map((x) => {
        const stepFx = [...(x.prof.effects ?? []).filter((e) => e.stepId === x.prof.swingPlay.stepId),
          ...((x.prof.scripted ?? []).find((st) => st.stepId === x.prof.swingPlay.stepId)?.effects ?? [])]
          .filter((e) => e.kind === 'Damage' && (e.baseVal || e.scaling.length));
        return stepFx.length ? { status: x.status, on: x.prof.swingPlay.on, effects: stepFx, duration: x.prof.duration } : null;
      }).filter(Boolean);
    const FIELD = {
      dmgMult: 'damage', critDmgMult: 'crit damage', critChance: 'crit chance',
      armorIgnore: 'armour ignored', magicArmorIgnore: 'magic armour ignored',
      healShare: 'of it healed back',
    };
    const SCOPE = { attack: 'on attacks', weaponSkill: 'on weapon skills', magic: 'on magic', bleed: 'on bleeds', all: '' };
    // A mod this reader REFUSED does not make a node readable. The count-scaled
    // one-skill shape rides out as a mod so the SHEET can name it as a gap, and
    // counting it here printed "+5% damage" beside the very talent the sheet
    // was simultaneously calling "rider not read" - two commands, opposite
    // claims, same tree. Venomous Finisher was the row, on the accepted
    // build: its rider was `vars.damage * target.getStatusCount(...)`, and the
    // flat first term is exactly what this label used to print. (Build
    // 25782799 re-scripted it as Venomous Assassin, and no node has the shape
    // today; the filter stays for the next one that does.)
    const readMods = mods.filter((m) => m.scope !== 'one-skill-per-count');
    // WHICH status the target has to be wearing is the guard's own word. The
    // flag is called targetBleeding because the Warrior tree got there first;
    // Finish the Job's guard says Poison, and it printed "vs bleeding".
    const vsTarget = (m) => (!m.targetBleeding ? ''
      : !m.targetType || /^(?:Bleed|Hemorage)$/.test(m.targetType) ? ' vs bleeding'
        : ` vs ${m.targetType}-afflicted`);
    // ...and a health-gated rider says its affinity and its line (Bullying
    // the Weak: one clause for Magic hits, another for Physical ones).
    const vsHealth = (m) => (m.targetHealth
      ? `${m.affinity ? ` (${m.affinity})` : ''} at ${m.targetHealth.op} ${+(m.targetHealth.threshold * 100).toFixed(2)}% target health`
      : '');
    // A heal share of ONE NAMED ROW's damage names the row: "of it healed
    // back one-skill" says neither what "it" is nor which skill.
    const healOf = (m) => (m.field === 'healShare' && m.scope === 'one-skill' && m.skill
      ? `${Math.round(m.amount * 100)}% of ${skillName(cdb, m.skill)}'s damage healed back` : null);
    const modLabel = readMods.length
      ? [...new Set(readMods.map((m) => healOf(m) ?? (`${m.amount > 0 ? '+' : ''}${Math.round(m.amount * 100)}% `
        + `${FIELD[m.field] ?? m.field} ${SCOPE[m.scope] ?? m.scope}`.trim()
        + vsTarget(m) + vsHealth(m))))].join(', ')
      : '';
    // WHAT THE FIGHT PLAYS FOR THIS NODE that is none of the above: a status
    // on a named event (a dose gate, another skill's cast, another status's
    // application), a rider on a status's own hits, a bank, cooldown handed
    // to a named skill. The fight scores all of these since build 25782799
    // rebuilt the Rogue tree out of them, and the tree printed "nothing" for
    // seventeen of its twenty-two nodes while it did. The descriptors are the
    // plan's own (`hitHooksOf`), so the two cannot drift apart.
    const pct = (x) => `${+(x * 100).toFixed(2)}%`;
    const evented = statuses.dots.filter((d) => !d.pool
      && ['dose-gate', 'cast-of', 'apply-of'].includes(d.trigger?.on));
    const hooks = plan.hitHooksOf(skillId, rank).filter((h) => h.kind !== 'companion');
    const gifts = plan.cooldownGiftsOf(skillId, rank);
    const win = plan.selfWindowNodeOf(skillId, rank);
    // A node of the Spark Golem's tree, as its reader takes it
    // (`plan.golemNodeOf`): what the fight plays for it on the golem's own
    // timeline, or what it waits for that this fight never has.
    const golemNode = plan.golemNodeOf(skillId, rank);
    // A STATE THE HERO ENTERS, and what rides it (skills.mjs, "A STATE THE
    // HERO ENTERS"; the fight plays them, engine.mjs): the root's count of
    // prayer releases, a status that stands while the state does, a cooldown
    // or a status its entry hands over, time a finisher adds to it. The state
    // is named as the nodes' own texts name it (`stateName`).
    const entered = plan.releaseCounterOf(skillId, rank);
    const gain = plan.gainRidersOf(skillId);
    const lengthens = plan.stateExtendsOf(skillId, rank);
    const nth = (n) => (n === 2 ? 'second' : n === 3 ? 'third' : `${n}th`);
    const stateLabels = [
      ...(entered ? [`enters ${stateName(entered.status)} for ${entered.duration}s on every ${nth(entered.trigger.every.n)} `
        + `release of ${entered.trigger.readyPrayers.n} prayers at once (${gives(entered.affixes)})`] : []),
      // (An aura its script lays in the Eval hook behind hasStatus(the state)
      // is laid only when the state is added while it already stands: that
      // hook runs before the state lands, so a fresh entry - the count's -
      // lays none. Said with it: the fight plays it so, sim.mjs `auraLay`.)
      ...companions.filter((c) => c.affixes.length).map((c) => `${gives(c.affixes)} while ${stateName(c.while)} stands`
        + (c.evalGated ? `, laid only when ${stateName(c.while)} is added while it already stands (never on the count's fresh entry)` : '')),
      ...gain.resets.map((r) => `resets ${r.mainWeapon ? 'your main-hand weapon skills' : (skillName(cdb, r.target))} on entering ${stateName(r.on)}`),
      ...gain.statuses.filter((g) => g.via === 'step' && skills.get(g.status)?.duration > 0)
        .map((g) => `${skillName(cdb, g.status)} for ${skills.get(g.status).duration}s on entering ${stateName(g.on)}`),
      ...gain.statuses.filter((g) => g.via === 'addStatus' && plan.swingReplaceOf(g.status))
        .map((g) => `your next swing is your combo finisher on entering ${stateName(g.on)} (${skillName(cdb, g.status)})`),
      ...lengthens.map((x) => `+${x.amount}s to ${stateName(x.status)} per combo finisher while it stands`),
      // (A bank each released prayer adds to, and the press that spends it.)
      ...((b) => (b ? [`+${pct(b.per)} on the next ${b.spentBy === 'combo' ? 'finisher' : 'weapon skill'} per prayer released while ${stateName(b.while)} stands, `
        + `${b.cap} stacks${b.life ? `, ${b.life}s` : ''}${b.free ? `; at ${b.cap} it casts ${b.freeName} as well` : ''}`] : []))(plan.prayerBankOf(skillId, rank)),
      // (A burn a critical of another line of yours leaves on the target.)
      ...((c) => (c ? [`+${pct(c.amount)} crit chance on ${skillName(cdb, c.skill)}'s hits`] : []))(plan.rowCritOf(skillId, rank)),
      ...((c) => (c ? [`each ${skillName(cdb, c.press)} while ${stateName(c.while)} stands also casts ${skillName(cdb, c.skill)} at ${pct(c.share)} of its damage`] : []))(plan.pressStartOf(skillId, rank)),
      ...((b) => (b ? [`a critical ${b.onName} leaves a burn (${b.name}) of ${pct(b.share)} of it over ${b.life}s, a new one replacing what is left`] : []))(plan.critBurnOf(skillId, rank)),
    ];
    // A CHAIN A SWING'S HIT SETS OFF, which the fight plays (skills.mjs
    // `swingChainOf`: Luminescent Cleave), and the node with no script whose
    // chance that chain's script rolls to let a base attack set it off
    // (Radiant Annihilation) - said where the chain's node is held too.
    const heldRanks = have?.size ? Object.fromEntries([...have].map((x) => [x, 1])) : {};
    const chainOwn = plan.swingChainOf(skillId, rank, heldRanks);
    const chainBy = !chainOwn && !s?.script && have?.size
      ? [...have].map((x) => ({ x, c: plan.swingChainOf(x, 1, { ...heldRanks, [skillId]: rank }) })).find((e) => e.c?.by === skillId) ?? null
      : null;
    const pcOf = (x) => `${+(x * 100).toFixed(2)}%`;
    const chainLabels = [
      ...(chainOwn ? [`${pcOf(chainOwn.share)} of each hit of your combo finisher`
        + (chainOwn.by && have?.has(chainOwn.by) ? `, and of a base attack on ${skillName(cdb, chainOwn.by)}'s roll,` : '')
        + ` while ${stateName(chainOwn.while)} stands, as a ${chainOwn.affinity ?? 'Physical'} hit on the enemy hit and up to ${chainOwn.count - 1} more within ${chainOwn.range}`] : []),
      ...(chainBy ? [`${pcOf(chainBy.c.byChance)} of your base attacks set off ${skillName(cdb, chainBy.x)}'s chain while ${stateName(chainBy.c.while)} stands`] : []),
      // ...and what a node does on such a row's hits, which the fight plays
      // where that row's line fires (`playedHitRiders`).
      ...playedHitRiders(skillId, rank).map((h) => {
        const row = skillName(cdb, h.on);
        if (h.kind === 'weapon-cooldown') return `${h.seconds}s off your weapon skills each time ${row} deals damage`;
        const st = skills.get(h.status);
        // (A debuff with no rows whose payload is its script's armour ignore
        // on every hit its wearer takes - Supremacy's, build 27062809 - says
        // that; one behind the main hand's kind says which.)
        const ign = (plan.statusesOf(skillId, { rank }).onTarget ?? []).find((d) => d.status === h.status)?.scriptIgnore;
        const what = st?.affixes?.length || !ign ? gives(st?.affixes)
          : `${pcOf(ign.amount)} of its ${ign.field === 'armorIgnore' ? 'Armor' : 'MagicArmor'} ignored on every hit it takes`;
        return `${skillName(cdb, h.status)} (${what}, ${st?.duration}s) on the enemy ${row} hits`
          + (h.chance < 1 ? `, ${pcOf(h.chance)} of the time` : '')
          + (h.wield ? `, with a ${h.wield} main hand` : '');
      }),
      // ...and the armour a talent takes off one named row's hits, which the
      // fight carries to that row (skills.mjs, Piercing Light on Sunlight).
      ...(s?.type != null && (cdb.enumValues('skill', 'type')[s.type] ?? '') === 'Talent'
        ? (combat.profile(skillId, rank)?.armorIgnores ?? []).filter((a) => a.skill && a.skill !== skillId)
          .map((a) => `${pcOf(a.amount)} of the target's ${a.field === 'armorIgnore' ? 'Armor' : 'MagicArmor'} ignored on ${skillName(cdb, a.skill)}'s hits`
            + (a.wield ? `, with a ${a.wield} main hand` : ''))
        : []),
    ];
    const fightLabels = [
      ...(golemNode?.read === 'priced' && golemNode.label ? [golemNode.label] : []),
      ...stateLabels,
      ...chainLabels,
      ...evented.map((d) => (d.trigger.on === 'dose-gate'
        ? `${d.name} at ${d.trigger.gate.need} doses`
          + (hooks.some((h) => h.kind === 'reapply' && h.status === d.status) ? ', a direct hit when re-applied' : '')
        : `${d.name} ${d.trigger.why}`)),
      ...hooks.filter((h) => h.kind !== 'reapply' || !evented.some((d) => d.status === h.status)).map((h) => (
        h.kind === 'reapply' ? `a direct hit when ${h.statusName} is re-applied`
          : h.kind === 'step-rider' ? `+${pct(h.amount)} ${FIELD[h.field] ?? h.field} on ${h.statusName}'s direct hit`
            : h.kind === 'stack-rider' ? `+${pct(h.per)} ${h.statusName} damage per stack of ${h.counterName} (${h.cap})`
              : h.kind === 'cooldown' ? `${pct(h.chance)} per ${h.statusName} hit: ${h.seconds}s off weapon skills`
                : h.kind === 'per-typed' ? `+${pct(h.amount)} periodic damage per ${h.statusType} on the target`
                  : `+${pct(h.per)} combo finisher damage per ${h.feedName ?? h.feedType} applied (${h.cap})`)),
      // A share of a paid weapon skill's own Spark price, on a roll - the
      // reader the gauge itself uses (`plan.sparkRefundOf`, Prodigious Mind).
      ...((sb) => (sb ? [`${pct(sb.share)} of a weapon skill's ${sb.atb} price back, ${pct(sb.chance)} of the time`] : []))(plan.sparkRefundOf(skillId, rank)),
      // A status your crits of one root put on you (`plan.selfCritProcsOf`,
      // Power Circuit), held by the fight on its own clock.
      ...((sp) => (sp ? [`+${pct(sp.amount)} crit chance on ${sp.affinity} hits for ${sp.duration}s after each ${sp.on} critical strike`] : []))(plan.selfCritProcsOf(skillId, rank)),
      // What the node does to a window the talents open on you, or through
      // it (`plan.selfWindowNodeOf`: the Enrage tree), and the registers a
      // named cast arms and the spend counter beside it.
      ...win.labels,
      ...gifts.map((g) => (g.call === 'resetCooldown' ? `resets ${g.targetName}` : `${g.seconds}s off ${g.targetName}`)
        + (g.events.includes('combo') && g.events.includes('attack') ? ' per attack or combo finisher'
          : g.events.includes('combo') ? ' per combo finisher' : g.events.includes('attack') ? ' per attack' : '')
        + (g.perPoint ? ` per spend, ${pct(g.perPoint)} for each ${g.atb} point spent` : '')
        + (g.critGated ? ' that crits' : '') + (g.chance < 1 ? `, ${pct(g.chance)} of the time` : '')
        + (g.floor ? ` - or whenever \`${g.floor}\` holds, which this reader does not count, so a floor` : '')),
    ];
    // A step whose every play site is a hook the fight never raises (a kill,
    // a block) is DECLARED - the tree still says so - and is not something a
    // point can buy in this fight, so the walk's tiebreak must not chase it:
    // it spent four points reaching Toxic Miasmas, whose Area plays on a kill.
    const unraised = new Set((prof?.scripted?.length
      ? plan.scriptedRiders(skillId, prof, { rank, talents: have }).refused : [])
      .filter((r) => r.cause === 'unraised-hook').map((r) => r.step));
    const inert = (st) => unraised.has(st.stepId) || plan.stepIsDead(skillId, st.stepId) || deadSteps.has(st.stepId);
    // What this node WOULD have given if another one were taken. Kept out of
    // `readable` - it is worth nothing in this build - but carried so the
    // output can say why rather than printing a blank beside a node whose text
    // plainly promises something.
    const needs = statuses.unmetDeps ?? [];
    // What a pool banks AS is its own status's type - the first one the game
    // flags as a DoT - and whose crits feed it is the guard's scope. Virulent
    // Contamination pools weapon-skill crits as a Poison; it read "80% of its
    // crits as a bleed".
    const poolAs = (d) => {
      const t = (d.types ?? []).find((x) => !/^(?:Buff|Debuff)$/.test(x)) ?? 'Bleed';
      return /^(?:Bleed|Hemorage)$/.test(t) ? 'a bleed' : `${/^[AEIOU]/.test(t) ? 'an' : 'a'} ${t.toLowerCase()}`;
    };
    const riderLabel = swingRiders.length
      ? `an extra hit on your ${swingRiders[0].on === 'combo' ? 'finishers' : swingRiders[0].on === 'attack' ? 'swings' : 'swings and finishers'} `
        + `for ${swingRiders[0].duration}s (${swingRiders[0].effects.flatMap((e) => e.scaling.map((s) => `${s.ratio} x ${s.atb}`)).join(' + ') || 'a flat amount'})`
      : '';
    v = {
      affixes, buffs, effects, granted, dots, mods, gains, needs, unpaidGains, register, swingRiders,
      // The fight-played shapes, and the effects a point can actually buy.
      fight: { evented, hooks, gifts },
      liveEffects: [
        ...(prof?.effects ?? []),
        ...(prof?.scripted ?? []).filter((st) => !inert(st)).flatMap((st) => st.effects),
        ...granted.flatMap((g) => stepEffects(combat.profile(g, 3))),
      ],
      // (A node the golem reader names is worth nothing in this fight, whatever
      // its row declares: Fulminating Echo's area plays on a death.)
      readable: golemNode?.read !== 'named' && (affixes.length > 0 || buffs.length > 0 || effects.length > 0
        || dots.length > 0 || readMods.length > 0 || gains.length > 0 || fightLabels.length > 0
        || !!register || swingRiders.length > 0),
      // (A status a node puts up on another skill's press - Ascendant Crusader
      // on Crusader - is what the fight holds it as: a state entered on that
      // press, not a buff worn.)
      kind: affixes.length ? 'affix'
        : buffs.length ? (buffs.every((b) => b.trigger?.on === 'cast-of' && b.duration > 0)
          ? buffs.map((b) => `enters ${stateName(b.status)} for ${b.duration}s on every ${skillName(cdb, b.trigger.skill)} you cast (${gives(b.affixes)})`).join(', ')
          : 'status')
        : dots.length ? `${Math.round(dots[0].pool.fraction * 100)}% of `
          + `${dots[0].pool.magic ? 'magic' : dots[0].pool.physical ? 'physical' : 'its'} `
          + `${dots[0].pool.weaponSkill ? 'weapon-skill ' : ''}`
          + `${dots[0].pool.crit ? 'crits' : 'damage'} as ${poolAs(dots[0])}`
          : [modLabel, ...fightLabels].filter(Boolean).join(', ')
            || (gains.length ? gains.map(gainLabel).join(', ') : '')
            || (granted.length && effects.length ? 'grants a skill' : effects.length ? 'effect' : '')
            || register || riderLabel
            || (needs.length ? `nothing without ${needs[0].needsName}` : '')
            || (win.unread.length ? `nothing this fight raises: ${win.unread.join('; ')}` : '')
            || (unpaidGains.length
              ? `nothing this fight pays: ${unpaidGains.map(unpaidLabel).join(', ')}`
              : 'none'),
      // `props.talent.maxPoints` caps how many points a node takes. It is 2 on
      // 12 of every tree's 22 nodes - every tier-2, and two thirds of tier 3 -
      // so "one point per node" was wrong for more than half the tree.
      maxPoints: maxPointsOf(skillId),
      rank,
      // What a node the golem reader names waits for, for the table to say.
      named: golemNode?.read === 'named' ? golemNode.why : null,
      hasScript: !!s?.script,
      desc: s?.texts?.desc ?? '',
      // What rides a state, as the fight takes it, and a node of that tree
      // that is read and not played, in its own words (`stateSaid`).
      state: { entered, companions, gain, lengthens },
      // (Never beside what another reader prices: a sentence of this family
      // on such a node would contradict the price it prints.)
      said: affixes.length || buffs.length || dots.length || readMods.length || gains.length || register
        || swingRiders.length || fightLabels.length > stateLabels.length ? null : stateSaid(skillId, rank),
    };
    // A node of an OBJECT BANK (plan.objectBankOf: Shadow Blades) reads as
    // what the fight plays for it there - or, read and hung on where things
    // stand on the ground, as named and worth no point here (`bank.named`).
    const part = bankPartOf(skillId, rank);
    if (part) {
      v.bank = part;
      if (part.named) Object.assign(v, { readable: false, liveEffects: [], kind: part.label });
      else Object.assign(v, { readable: true, kind: part.label });
    }
    valueCache.set(key, v);
    // The key carries the allocation set, so a long talent search mints
    // entries without bound; evicting the oldest only costs a re-read.
    if (valueCache.size > 20000) valueCache.delete(valueCache.keys().next().value);
    return v;
  }

  /** What the NEXT point in this node buys, which is what a greedy must rank. */
  function marginalValue(skillId, currentRank) {
    const next = currentRank + 1;
    if (next > maxPointsOf(skillId)) return null;
    return { rank: next, value: readableValue(skillId, next), from: readableValue(skillId, currentRank) };
  }

  // `illegalAllocation` is the rule's (talentRules, above). A sigil grants its
  // tier-4 OUTRIGHT - that is the entire value of the socket - so the grant
  // neither needs its branch's threshold nor counts toward it: requiring
  // eight Center points under a granted Infused Wound would refuse the exact
  // build the sigil exists to enable.

  /**
   * A greedy legal allocation over the nodes this model can score. Walks tiers
   * in order so thresholds are satisfiable, and stops when it runs out of
   * points OR out of readable nodes - it does NOT spend the remainder on nodes
   * it cannot value, because that would be inventing a recommendation.
   *
   * It does buy a GATE point in such a node, toward readable value above it
   * in the branch (`promise` below) - before it can know whether the budget
   * reaches that value. Where it does not, the point bought nothing: the
   * search takes those back from the ranks it finally keeps (optimize.mjs,
   * "points that bought nothing are handed back").
   *
   * Every point is one the client's rule allows where it lands, tree by tree:
   * a tree's nodes only once its root holds a point, a tier only on the
   * points below it in that tree, and never a node behind a release gate the
   * client refuses or this reader cannot judge. The trees it will not enter
   * for that reason come back in `notEntered`, each with its gate's sentence.
   *
   * `must` is the nodes the caller needs held - a session that measures one -
   * bought first, each by the fewest points that open it (see below); one
   * that cannot be held comes back in `unmet`, with why.
   */
  function suggest(unitId, { level, points = null, granted = new Set(), value = null, must = [], prefetch = null } = {}) {
    const tree = treeFor(unitId);
    const budget = pointsAt(level, points);
    let spent = 0;

    // What a point is worth, at the rank it would buy. A node holding two
    // points is two separate decisions, and the second is worth the DIFFERENCE
    // between its two rank rows - Sharp Mind is +3 CooldownReduction for the
    // first point and +3 more for the second, not +6 and not +9.
    // Everything a node declares, on one rough scale, so the walk has an order.
    //
    // It used to count affixes, buffs and effects and NOTHING ELSE, which is a
    // fair reading of the Priest tree and a blind one on the Warrior's: that
    // tree is almost entirely scoped modifiers and pool dots, so Hemorrhage -
    // the root the whole class is built around - and every "+20% damage on
    // bleeds" node beside it weighed exactly zero. The heuristic is what orders
    // the allocation on every pass of the search, and the gear is fitted to
    // whatever it produces, so a blind ordering is not a cosmetic problem: the
    // Warrior's gear was being chosen against a tree picked at random.
    //
    // The scale is the one the effect term already sets - a coefficient of 0.2
    // counts 10 - and it is a tiebreak, not a valuation. The final allocation
    // ranks every point by the real objective.
    const magnitude = (v) => {
      let w = 0;
      for (const a of v.affixes) w += Math.abs(a.val ?? 0);
      for (const b of v.buffs) for (const a of b.affixes) w += Math.abs(a.val ?? 0) * (b.stacks ?? 1);
      // Only the effects something in this fight can play: a step whose every
      // call site waits for a kill is declared and is not buyable here.
      for (const e of (v.liveEffects ?? v.effects)) w += Math.abs(e.baseVal ?? 0) + e.scaling.reduce((s, x) => s + Math.abs(x.ratio) * 50, 0);
      for (const m of v.mods) w += Math.abs(m.amount ?? 0) * 50;
      for (const d of v.dots) w += Math.abs(d.pool?.fraction ?? 0) * 50;
      for (const g of v.gains) w += Math.abs(g.amount ?? 0) * 5;
      // ...and what the fight plays off a status's hits, on the same rough
      // scale (a coefficient of 0.2 counts 10): a status on a named event at
      // its own coefficients, a rider at its amount, a counter or a bank at
      // its cap. A tiebreak, like the rest of this.
      for (const d of v.fight?.evented ?? []) {
        for (const e of d.prof?.effects ?? []) w += e.scaling.reduce((s, x) => s + Math.abs(x.ratio) * 50, 0) * 0.25;
      }
      for (const h of v.fight?.hooks ?? []) {
        w += (h.kind === 'step-rider' || h.kind === 'per-typed' ? h.amount
          : h.kind === 'stack-rider' || h.kind === 'combo-bank' ? h.per * h.cap
            : h.kind === 'cooldown' ? h.chance * h.seconds : 0.2) * 50;
      }
      // Cooldown handed to a named skill is worth the casts it buys, so it
      // weighs something only where a press of that skill is scored as the
      // row stands - this walk knows no runes - and then thinned by its
      // roll. Any weight above zero is bought before a gate point toward a
      // better node, and Prosecutor's seconds off Judgment were: two points
      // the walk used to put in Authority, for a node the fight scores at
      // nothing unless a rune makes Judgment a cast. The fight says so by
      // name when the node is held (`resolve`, the cooldown mutations).
      for (const g of v.fight?.gifts ?? []) if (g.pressed) w += g.chance * (g.seconds ?? 1) * 10;
      return w;
    };
    // `value(nodeId, rank, ranksSoFar)` lets a caller rank a point by the real
    // objective instead of by the size of the numbers on it. The magnitude
    // heuristic cannot tell +6 CooldownReduction from +6 MagicMastery, and for
    // a dps build those are worth very different things. It stays as the
    // tiebreak, because the objective is flat across every node the model
    // cannot read and something has to order those.
    const heuristicWeight = (id, atRank) => magnitude(readableValue(id, atRank))
      - (atRank > 1 ? magnitude(readableValue(id, atRank - 1)) : 0);
    const pointWeight = (id, atRank, ranks) => {
      const heuristic = heuristicWeight(id, atRank);
      if (!value) return { score: heuristic, heuristic };
      return { score: value(id, atRank, ranks), heuristic };
    };

    // An allocation is a rank per node, not a set of nodes, and the thresholds
    // are denominated in POINTS - counted the client's way (`pointsBelow`),
    // inside each node's own tree. A sigil's node is granted, not spent: it
    // opens no tree and counts toward no threshold.
    const ranks = new Map();
    for (const id of granted) ranks.set(id, 1);
    const blind = [];
    const pointsOf = (id) => (granted.has(id) ? 0 : (ranks.get(id) ?? 0));
    const addPoint = (n, atRank) => {
      ranks.set(n.skill, atRank);
      if (atRank === 1 && !readableValue(n.skill, 1).readable) blind.push(n.skill);
      spent++;
    };

    // What a point may go in: a node whose release gate the client passes.
    // One it refuses is never offered, nor one this reader cannot judge.
    const offered = tree.nodes.filter((n) => gateOf(n.skill).open === true);
    // ...and so a tree whose ROOT's gate is shut, or not judged, is never
    // entered: said, with the gate's sentence, so that points left unspent
    // for it are not read as points nothing was worth (format.mjs
    // talentBlock). The rule refuses nothing it cannot judge
    // (`illegalAllocation`); the walk takes nothing it cannot judge.
    const notEntered = tree.trees.filter((t) => t.gate.open !== true)
      .map((t) => ({ index: t.index, root: t.root, name: t.name, status: t.gate.status, why: t.gate.why ?? 'its release gate is not judged' }));
    // A root costs a point and is the way into its tree - confirmed in game,
    // and the client's rule: a tree is open while its root holds one. So the
    // walk's first point is a root, and another tree is opened by buying its
    // root like any other point, when that is worth more than what is left
    // in the trees already open.
    const isOpen = (t) => pointsOf(t.root) > 0;

    // Readable value still unclaimed behind a point: what a gate point is
    // buying - its branch of its own tree, or the whole tree behind a point
    // in its Root branch. Always the heuristic, never the objective -
    // `promise` has to compare branches by what is LEFT in them, and
    // evaluating a build for every unbought point in every branch on every
    // iteration is not worth it. It calls `heuristicWeight` directly rather
    // than `pointWeight`, because going through the latter would run the
    // objective hook and throw the answer away - about six full evaluations
    // per point, for nothing.
    const promise = (p) => tree.trees[p.tree].nodes
      .filter((n) => gateOf(n.skill).open === true && (rootBranch(p) || n.branchIndex === p.branchIndex))
      .reduce((sum, n) => {
        const at = ranks.get(n.skill) ?? 0;
        let rest = 0;
        for (let r = at + 1; r <= maxPointsOf(n.skill); r++) {
          rest += Math.max(0, heuristicWeight(n.skill, r));
        }
        return sum + rest;
      }, 0);

    // Can one more point go in `n` now, by the client's rule? A root always
    // can; any other node once its tree is open and its tier is.
    const canBuy = (n) => {
      const at = ranks.get(n.skill) ?? 0;
      // A sigil-granted talent is already yours and takes no point, even
      // where the thresholds would allow one - confirmed in game.
      if (granted.has(n.skill) || gateOf(n.skill).open !== true) return false;
      if (at >= maxPointsOf(n.skill)) return false;
      const t = tree.trees[n.tree];
      if (n.skill !== t.root && !isOpen(t)) return false;
      return !(at === 0 && pointsBelow(tree, n, pointsOf) < tierThreshold(n.tier));
    };

    // What the caller needs held, bought first by the fewest points that open
    // it: the node itself once it can take one, else the lowest tier below it
    // in its own branch or the Root branch of its tree that can - its root
    // first - and the readable node first among equals. A tier needs its
    // threshold in points below it however they are spread, so no path to a
    // node costs less. One that cannot be held is said, and costs nothing.
    const unmet = [];
    for (const id of must) {
      const n = tree.byId.get(id);
      const t = n ? tree.trees[n.tree] : null;
      const shut = !n ? `it is not in the ${unitId} tree${tree.trees.length > 1 ? 's' : ''}`
        : gateOf(id).open !== true ? (gateOf(id).why ?? 'its release gate is not judged')
          : t.gate.open !== true ? `its tree's root ${t.root} cannot be taken: ${t.gate.why ?? 'its release gate is not judged'}` : null;
      if (shut) { unmet.push({ id, why: shut }); continue; }
      const before = { ranks: new Map(ranks), spent, blind: blind.length };
      while ((ranks.get(id) ?? 0) < 1 && spent < budget) {
        const step = canBuy(n) ? n
          : t.nodes.filter((x) => x.tier < n.tier && (rootBranch(n) || rootBranch(x) || x.branchIndex === n.branchIndex) && canBuy(x))
            .sort((a, b) => a.tier - b.tier
              || heuristicWeight(b.skill, (ranks.get(b.skill) ?? 0) + 1) - heuristicWeight(a.skill, (ranks.get(a.skill) ?? 0) + 1)
              || (a.skill < b.skill ? -1 : 1))[0];
        if (!step) break;
        addPoint(step, (ranks.get(step.skill) ?? 0) + 1);
      }
      if ((ranks.get(id) ?? 0) < 1) {
        ranks.clear();
        for (const [k, v] of before.ranks) ranks.set(k, v);
        spent = before.spent;
        blind.length = before.blind;
        unmet.push({ id, why: budget === 1 ? 'the 1 point does not reach it' : `the ${budget} points do not reach it` });
      }
    }

    while (spent < budget) {
      // Every point that could legally be bought right now: a root, a fresh
      // node of an open tree whose tier is open, or a second rank in a node
      // already held. A caller that prices points ahead of need is told
      // which it is about to be asked for (`prefetch`: [node, rank, ranks]),
      // which changes nothing of what is bought.
      if (value && prefetch) {
        prefetch(offered.filter(canBuy).map((n) => [n.skill, (ranks.get(n.skill) ?? 0) + 1, ranks]));
      }
      const legal = [];
      for (const n of offered) {
        if (!canBuy(n)) continue;
        const at = ranks.get(n.skill) ?? 0;
        const w = pointWeight(n.skill, at + 1, ranks);
        legal.push({ n, next: at + 1, w: w.score, h: w.heuristic });
      }
      if (!legal.length) break;

      legal.sort((a, b) => {
        const d = b.w - a.w;
        if (Math.abs(d) > 1e-9) return d;
        const h = b.h - a.h;
        if (Math.abs(h) > 1e-9) return h;
        const p = promise(b.n) - promise(a.n);
        if (Math.abs(p) > 1e-9) return p;
        if (a.n.tier !== b.n.tier) return a.n.tier - b.n.tier;
        return a.n.skill < b.n.skill ? -1 : 1;
      });

      const best = legal[0];
      // Nothing readable is reachable and nothing is locked behind what is
      // left: stop rather than spend the tail at random.
      if (best.w <= 0 && best.h <= 0 && promise(best.n) <= 0) break;
      addPoint(best.n, best.next);
    }

    const picked = [...ranks.keys()];
    return {
      picked, ranks: Object.fromEntries(ranks), spent, budget,
      unspent: budget - spent, blind, granted: [...granted], unmet, notEntered,
    };
  }

  /**
   * Coverage, denominated in POINTS rather than nodes - 12 of every tree's
   * 22 nodes hold two, so counting nodes understates the spend by up to a third.
   */
  function coverage(unitId, ranks, { granted = new Set() } = {}) {
    const tree = treeFor(unitId);
    const entries = Object.entries(ranks ?? {});
    let spent = 0, readable = 0;
    for (const [id, rank] of entries) {
      if (granted.has(id)) continue;
      spent += rank;
      for (let r = 1; r <= rank; r++) if (readableValue(id, r).readable) readable++;
    }
    return {
      spent, readable, blind: spent - readable,
      granted: [...granted],
      nodes: entries.length,
      total: tree.nodes.length,
      totalPoints: tree.nodes.reduce((s, n) => s + maxPointsOf(n.skill), 0),
      totalReadable: tree.nodes.filter((n) => readableValue(n.skill, 1).readable).length,
      // The same per tree, and whether a character can open it on this build
      // (its root's release gate): the totals above are every tree's.
      trees: tree.trees.map((t) => ({
        name: t.name, root: t.root, open: t.gate.open, gate: t.gate.why,
        total: t.nodes.length,
        totalPoints: t.nodes.reduce((s, n) => s + maxPointsOf(n.skill), 0),
      })),
    };
  }
  // --- runes ----------------------------------------------------------------
  // A rune (the game calls them skill masteries) is one of three per skill, and
  // it modifies its skill in FOUR readable ways, not the two an earlier reading
  // of this file counted:
  //
  //   * `steps[].cond.mastery` names a rune; that step exists only when the
  //     rune is slotted.
  //   * `steps[].cond.masteryExclude` is the mirror image: the step exists only
  //     while that rune is NOT slotted.
  //   * `mastery[].props` overrides the skill's own props - `charges` and
  //     `cooldown`, both of which change throughput directly.
  //   * `affixes[].conds.mastery` gates a stat affix. Five runes are readable
  //     ONLY this way, and every one of them sits on a `*_Status` row rather
  //     than on the skill that owns the rune, which is why counting per skill
  //     missed them.
  //
  // The gates are not local either: three of the 19 gated steps live on a
  // `*_Status` skill while the rune that gates them is declared on the ability
  // that applies the status. So every count here is taken over the WHOLE sheet
  // and keyed by mastery id, never by "the skill this rune belongs to".
  //
  // Everything else a rune does lives in its description and in game code.

  // masteryId -> what the data says it changes, computed once over every row.
  const runeIndex = (() => {
    const idx = new Map();
    const touch = (id) => {
      let e = idx.get(id);
      if (!e) { e = { gatedSteps: 0, gatedStepsWithEffects: 0, excludedSteps: 0, gatedAffixes: 0, overrides: [] }; idx.set(id, e); }
      return e;
    };
    const owner = new Map();
    for (const s of cdb.lines('skill')) {
      for (const m of s.mastery ?? []) {
        owner.set(m.id, s.id);
        const e = touch(m.id);
        e.overrides = Object.keys(m.props ?? {});
      }
    }
    for (const s of cdb.lines('skill')) {
      for (const st of s.steps ?? []) {
        if (st.cond?.mastery) {
          const e = touch(st.cond.mastery);
          e.gatedSteps++;
          if ((st.effects ?? []).length) e.gatedStepsWithEffects++;
        }
        if (st.cond?.masteryExclude) touch(st.cond.masteryExclude).excludedSteps++;
      }
      for (const a of s.affixes ?? []) {
        if (a.conds?.mastery && a.target?.attribute) touch(a.conds.mastery).gatedAffixes++;
      }
    }
    for (const [id, e] of idx) {
      e.owner = owner.get(id) ?? null;
      e.readable = e.gatedSteps > 0 || e.excludedSteps > 0 || e.gatedAffixes > 0 || e.overrides.length > 0;
    }
    return idx;
  })();

  const EMPTY_RUNE = { gatedSteps: 0, gatedStepsWithEffects: 0, excludedSteps: 0, gatedAffixes: 0, overrides: [], readable: false };
  const runeFacts = (masteryId) => runeIndex.get(masteryId) ?? EMPTY_RUNE;

  /**
   * Does the model read anything out of the SCRIPT for this rune?
   *
   * `runeFacts` only counts the data paths - a gated step, a gated affix, a
   * prop override - and that was the whole story until the script readers
   * landed. Now `Scent of Battle` changes a cost, `Juggernaut` grants Rage and
   * `Concentrated Impact` adds 40% damage, and the column still printed
   * "nothing this model can read" beside all three. Asked the honest way: price
   * the skill with the rune and without it, and see whether anything moved.
   */
  function scriptReads(skillId, runeId) {
    const off = combat.profile(skillId, 3, new Set());
    const on = combat.profile(skillId, 3, new Set([runeId]));
    const what = [];
    const cost = (p) => (p?.costs ?? []).map((c) => c.atb + c.amount).join(',');
    if (cost(off) !== cost(on)) what.push('changes its cost');
    if ((on?.runeDamage ?? []).length > (off?.runeDamage ?? []).length) {
      const d = on.runeDamage[on.runeDamage.length - 1];
      // WITH ITS WINDOW. This column says what slotting the rune buys, and a
      // bare "+25% damage" beside a rider the fight priced at zero is an
      // assertion the run does not support - the same fault as a refusal whose
      // reason is false, pointing the other way. Execution is +25% UNDER 35%
      // health and the column has to say so, at every --target-health, because
      // the sentence is about the rune and not about one fight.
      const th = d.targetHealth
        ? ` ${/^</.test(d.targetHealth.op) ? 'under' : 'above'} `
          + `${+(d.targetHealth.threshold * 100).toFixed(2)}% health`
        : '';
      what.push(`+${Math.round(d.amount * 100)}% damage${th}${d.singleTarget ? ' at one target' : ''}`);
    }
    // An effect the rune fills in. A `dynVal` effect declares no amount at all -
    // the number arrives from a script - so the same step reads as a blank
    // without the rune and as a real heal or a real resource gain with it:
    // `Last Stand` is `0.35 x MaxHealth` and `Fury Pulse` is 1 Rage, both
    // sitting in `vars` beside a `setDynVal` the profile now resolves.
    const sig = (x) => `${x.kind}:${x.atb ?? ''}:${x.baseVal}:`
      + x.scaling.map((s) => s.atb + '*' + s.ratio).join('+');
    const before = new Set((off?.effects ?? []).map(sig));
    for (const x of on?.effects ?? []) {
      if (before.has(sig(x))) continue;
      const amount = x.scaling.length
        ? x.scaling.map((s) => `${Math.round(s.ratio * 100)}% of ${s.atb}`).join(' + ')
        : String(+x.baseVal.toFixed(2));
      if (x.kind === 'GainAtb') what.push(`+${amount} ${x.atb}`);
      else if (x.kind === 'Heal') what.push(`heals ${amount}`);
      else if (x.kind === 'Shield') what.push(`shields ${amount}`);
      else if (x.kind === 'Damage') what.push(`adds ${amount} damage`);
    }
    const gains = plan.resourceGainsOf(skillId, { rank: 3, runes: new Set([runeId]) });
    const base = plan.resourceGainsOf(skillId, { rank: 3, runes: new Set() });
    if (gains.length > base.length) {
      const g = gains[gains.length - 1];
      what.push(`+${g.amount} ${g.atb}`);
    }
    // A status the row's script applies only behind this rune, where the
    // status reader keeps it and the fight therefore prices it. Spirited
    // Disciple was the case: +5 to both masteries on the presses that release
    // three prayers at once, in the number, beside "nothing this model can
    // read" in this column.
    for (const b of plan.runeStatusesOf(skillId, runeId, { rank: 3 })) {
      const need = b.trigger?.readyPrayers;
      const said = `applies ${b.name}`
        + (need ? ` on a press that finds ${need.op === '==' ? 'exactly' : need.op} ${need.n} prayer${need.n === 1 ? '' : 's'} ready` : '');
      // Two statuses under one name (a buff and the dot beside it) are one line.
      if (!what.includes(said)) what.push(said);
    }
    // ...and a status the rune has the row's script EXTEND on an event the
    // fight raises itself (`extendOn`, skills.mjs: Mystic Continuum, half a
    // second on Mystic Empowerment each time a weapon skill gets a charge
    // back). The fight plays it - the search slots the rune for it - and the
    // column said "nothing this model can read" beside the pick.
    {
      const held = (runes) => { const st = plan.statusesOf(skillId, { rank: 3, runes }); return [...st.self, ...st.onTarget]; };
      const bare = held(new Set());
      for (const b of held(new Set([runeId]))) {
        if (!b.extendOn || bare.find((x) => x.status === b.status)?.extendOn) continue;
        const said = `extends ${b.name} by ${b.extendOn.amount}s each time a weapon skill gets a charge back`;
        if (!what.includes(said)) what.push(said);
      }
    }
    // ...and what the rune changes about a WINDOW the press opens on another
    // skill's cooldown (`cooldownWindowOf`, skills.mjs: Urge to Kill). The
    // fight prices Ramp-up's stacks and slots the rune for them, and says
    // Urge to Slaughter's kill buys nothing - and this column said "nothing
    // this model can read" beside both.
    {
      const bare = plan.cooldownWindowOf(skillId, { rank: 3, runes: new Set() });
      const w = plan.cooldownWindowOf(skillId, { rank: 3, runes: new Set([runeId]) });
      const named = (id) => w?.overrides?.find((o) => o.target === id)?.targetName ?? skillName(cdb, id);
      if (w?.rampUp && !bare?.rampUp) {
        what.push(`inside ${w.statusName}, each ${named(w.rampUp.target)} adds a stack before its hit, `
          + `+${Math.round(w.rampUp.per * 100)}% ${named(w.rampUp.target)} damage a stack`);
      }
      if (w?.onKill && !bare?.onKill) what.push(`extends ${w.statusName} by ${w.onKill.seconds}s on a kill - nothing dies in this fight`);
    }
    // ...and what a rune adds to the cooldowns the PRESS hands back as it
    // starts (`pressCooldownsOf`: Chrono Reset's Alignment, time off every
    // other class skill), or to its own cooldown on each conduit trigger
    // (`conduitCooldownOf`: Rekindle). The fight plays both.
    // What the rune ADDS is asked by content - the sites read with it that
    // the bare row does not have, wherever they stand in the script: taken
    // by position, a patch that wrote Alignment's block first had the column
    // say Alignment resets every weapon skill.
    const added = (bare, withIt, key) => {
      const left = bare.map(key);
      return withIt.filter((x) => { const i = left.indexOf(key(x)); if (i >= 0) left.splice(i, 1); return i < 0; });
    };
    {
      const none = new Set(), with1 = new Set([runeId]);
      const p0 = plan.pressCooldownsOf(skillId, 3, none), p1 = plan.pressCooldownsOf(skillId, 3, with1);
      for (const s of added(p0, p1, (x) => `${x.of}|${x.kind}|${x.seconds}|${x.exceptSelf}`)) {
        what.push(`${s.kind === 'reset' ? 'resets' : `${s.seconds}s off`} every ${s.of === 'weapon' ? 'weapon' : 'other class'} skill's cooldown on the press`);
      }
      const c0 = plan.conduitCooldownOf(skillId, 3, none), c1 = plan.conduitCooldownOf(skillId, 3, with1);
      if (c1 && !c0) {
        what.push(`${c1.kind === 'reset' ? 'resets its own cooldown' : `${c1.seconds}s off its own cooldown`} on each conduit trigger`
          + (c1.chance < 1 ? `, ${Math.round(c1.chance * 100)}% of the time` : '')
          + (c1.floor ? ` - or whenever \`${c1.floor}\` holds, which this reader does not count, so a floor` : ''));
      }
    }
    // ...and what a rune changes about the Rogue's Combo Points, which are
    // read where the plan collects income and where it caps the pool: Combo
    // Ruler's sixth point (`comboPointCap`, the State its mastery keeps up),
    // Finality's critical lane and Killing Spree's point back after the spend
    // (`comboPointGainsOf`). The fight prices all three, and the column said
    // "nothing this model can read" beside them.
    {
      const none = new Set(), with1 = new Set([runeId]);
      const pool = cdb.byId('attribute').get('ComboPoint')?.name ?? 'ComboPoint';
      const cap0 = plan.comboPointCapOf(none), cap1 = plan.comboPointCapOf(with1);
      if (cap1 > cap0) what.push(`the ${pool} bar holds ${cap1} instead of ${cap0}`);
      const g0 = plan.comboPointGainsOf(none), g1 = plan.comboPointGainsOf(with1);
      for (const g of added(g0, g1, (x) => `${x.atb}|${x.amount}|${(x.on ?? []).join('/')}|${!!x.critGated}|${x.from}`)) {
        const named = cdb.byId('attribute').get(g.atb)?.name ?? g.atb;
        what.push((g.on ?? []).includes('cast')
          ? `+${g.amount} ${named} back after each press, once it has consumed the pool`
          : `+${g.amount} ${named}${g.critGated ? ' on a critical first hit' : ''} of a weapon skill or final combo`);
      }
    }
    return what;
  }

  function runesFor(skillId) {
    return (skills.get(skillId)?.mastery ?? []).map((m) => {
      const f = runeFacts(m.id);
      const scripted = scriptReads(skillId, m.id);
      return {
        scripted,
        id: m.id,
        name: m.text?.name ?? m.id,
        desc: m.text?.desc ?? '',
        props: m.props ?? {},
        vars: m.vars ?? {},
        // What the model can actually read out of it.
        gatesSteps: { steps: f.gatedSteps, withEffects: f.gatedStepsWithEffects, excluded: f.excludedSteps },
        gatesAffixes: f.gatedAffixes,
        overrides: f.overrides,
        readable: f.readable || scripted.length > 0,
      };
    });
  }

  // Kept for callers that want the per-skill figure; the whole-sheet one is
  // `runeFacts`, and that is what every count uses.
  function gatedSteps(skillId, masteryId) {
    const s = skills.get(skillId);
    let n = 0, withEffects = 0;
    for (const st of s?.steps ?? []) {
      if (st.cond?.mastery !== masteryId) continue;
      n++;
      if ((st.effects ?? []).length) withEffects++;
    }
    return { steps: n, withEffects };
  }

  /**
   * The live rune census. Hardcoding these numbers is how the output came to
   * claim "17 of 84" when the data said 26 - so nothing here is a literal.
   */
  function runeCoverage() {
    let skillsWithRunes = 0, total = 0;
    const gates = new Set(), excludes = new Set(), overrides = new Set(), affixes = new Set();
    for (const s of cdb.lines('skill')) {
      const ms = s.mastery ?? [];
      if (!ms.length) continue;
      skillsWithRunes++;
      for (const m of ms) {
        total++;
        const f = runeFacts(m.id);
        if (f.gatedSteps) gates.add(m.id);
        if (f.excludedSteps) excludes.add(m.id);
        if (f.overrides.length) overrides.add(m.id);
        if (f.gatedAffixes) affixes.add(m.id);
      }
    }
    const readable = new Set([...gates, ...excludes, ...overrides, ...affixes]);
    return {
      skillsWithRunes, total,
      gatesSteps: gates.size,
      excludesSteps: excludes.size,
      overridesProps: overrides.size,
      gatesAffixes: affixes.size,
      readable: readable.size,
      overrideKeys: [...new Set([...runeIndex.values()].flatMap((e) => e.overrides))].sort(),
    };
  }

  /**
   * Every skill this build can press that offers a rune choice.
   *
   * This deliberately does NOT read the resolved rotation. A skill only reaches
   * the rotation once its profile already carries a Damage/Heal/Shield effect,
   * and a rune-gated step is exactly what can ADD that effect - so asking the
   * rotation which runes to offer meant a rune that would make a skill worth
   * pressing could never be found. The pool comes from what is EQUIPPED and
   * SLOTTED instead, which is what the player is actually choosing between.
   */
  function runePools(loadoutOrRotation) {
    const ids = loadoutOrRotation?.gear
      ? runableSkillIds(loadoutOrRotation)
      : [...(loadoutOrRotation?.active ?? []), ...(loadoutOrRotation?.triggered ?? []),
        ...(loadoutOrRotation?.filler ?? []), ...(loadoutOrRotation?.passive ?? [])].map((e) => e.prof.id);
    const out = [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const runes = runesFor(id);
      if (runes.length < 2) continue;
      out.push({
        key: `rune/${id}`, skill: id,
        name: skillName(cdb, id),
        options: runes, slots: 1,
      });
    }
    return out;
  }

  /**
   * Every skill id a loadout grants, before the rotation decides which of them
   * it can put a cast rate on. Runes attach to skills you KNOW, not to skills
   * the model happens to be able to score.
   */
  function runableSkillIds(loadout) {
    const out = [];
    const push = (id) => { if (id) out.push(id); };

    // A class skill has an unlock level and the data states it. Offering runes
    // on a skill the character has not learned let the search slot and score
    // one - `Mage_ChronoReset` unlocks at 20, `Rogue_Darkness` at 24 - which is
    // advice for a character that does not exist yet.
    const unit = cdb.byId('unit').get(loadout.class);
    for (const s of unit?.skills ?? []) {
      if ((s.level ?? 0) > loadout.level) continue;
      push(s.skill ?? s.ref);
    }

    for (const slot of cat.combatSlots()) {
      const g = loadout.gear[slot.id];
      if (!g?.item) continue;
      const item = cat.itemById.get(g.item);
      if (!item) continue;
      // The arsenal hands you only what you slotted; every other slot hands you
      // everything it carries.
      const chosen = loadout.skills?.[slot.id];
      const from = slot.id === 'Slot_Weapon2' && chosen?.length ? chosen : item.skills;
      for (const id of from ?? []) push(id);
      for (const s of cat.inherited(item.type, (t) => t?.skills) ?? []) push(s.skill ?? s.ref);
      // ...except that the arsenal's sockets hand out no skill at all
      // (catalog.mjs socketGrantsSkills).
      for (const type of cat.socketGrantsSkills(slot.id) ? cat.socketsFor(item) : []) {
        const augId = loadout.augments?.[`${slot.id}/${type}`];
        for (const id of (augId ? cat.itemById.get(augId)?.skills : null) ?? []) push(id);
      }
    }
    for (const list of Object.values(loadout.skills ?? {})) for (const id of list) push(id);
    // A talent can grant a skill, and a granted skill can carry runes.
    for (const id of Object.keys(loadout.talents ?? {})) {
      push(id);
      for (const g of readableValue(id, loadout.talents[id]).granted) push(g);
    }
    return out;
  }

  return {
    /** The scoped damage modifiers a node confers at the rank it holds. */
    modifiersOf: (id, rank) => plan.talentModifiers(id, rank),
    treeFor, readableValue, illegalAllocation, suggest, coverage, pointsAt,
    runesFor, runePools, gatedSteps, runeFacts, runeCoverage, runableSkillIds,
    thresholds, unlockLevel, branchNames,
    // A state a tree's root enters, named as the nodes' texts name it.
    stateName,
    // The points at the cap, for display - every budget is `pointsAt` the
    // level asked about - and each node's release gate.
    pointsAtCap: rules.pointsAtCap, maxLevel: rules.maxLevel, gateOf, maxPointsOf,
    // Which items hand a node over, and what a node names that only its
    // own tree brings (talentTreeReader).
    grantedBy: rules.grantedBy, treeNamed: rules.treeNamed,
  };
}
