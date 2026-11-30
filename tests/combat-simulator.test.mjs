import test from "node:test";
import assert from "node:assert/strict";
import {
  DEGREE,
  applyAdjustmentToSnapshot,
  applyIWR,
  applyShieldBlock,
  calculateEncounterBudget,
  computeDegreeProbabilities,
  createRng,
  expectedDiceValue,
  parseDiceFormula,
  resolveDegreeOfSuccess,
  rollDiceFormula
} from "../scripts/models/combat-sim-math.mjs";
import {
  createDefaultLoadoutConfig,
  extractActorSnapshot
} from "../scripts/models/combat-sim-snapshot.mjs";
import {
  runMonteCarloSimulation,
  runSimulationSync
} from "../scripts/models/combat-sim-engine.mjs";

function makeFighterFixture({ id = "pc-fighter", name = "Valeros", level = 5, hp = 68, ac = 23, atk = 15, dmg = "2d8+6", range = 0 } = {}) {
  const isRanged = range > 0;
  return {
    id,
    uuid: `Actor.${id}`,
    name,
    type: "character",
    level,
    abilities: { str: { mod: 4 } },
    armorClass: { value: ac },
    saves: { fortitude: { mod: 11 }, reflex: { mod: 10 }, will: { mod: 8 } },
    perception: { mod: 11 },
    skills: { intimidation: { mod: 9 }, athletics: { mod: 13 } },
    system: {
      details: { level: { value: level } },
      attributes: {
        hp: { max: hp, value: hp, temp: 0 },
        ac: { value: ac },
        immunities: [],
        weaknesses: [],
        resistances: []
      },
      movement: { speeds: { land: { value: 25 } } },
      actions: [
        {
          id: `${id}-main`,
          type: "strike",
          label: isRanged ? "Composite Longbow" : "Longsword",
          totalModifier: atk,
          isRanged,
          item: {
            id: `${id}-main`,
            type: "weapon",
            name: isRanged ? "Composite Longbow" : "Longsword",
            isRanged,
            isEquipped: true,
            system: {
              range: isRanged ? range : null,
              reload: { value: "0" },
              damage: { dice: 2, die: "d8", damageType: isRanged ? "piercing" : "slashing" },
              bonusDamage: { value: isRanged ? 2 : 2 },
              runes: { potency: 1, striking: "striking", property: [] },
              traits: { value: isRanged ? ["deadly-d10", "propulsive"] : ["versatile-p"] }
            }
          }
        },
        {
          id: `${id}-backup`,
          type: "strike",
          label: "Dagger",
          totalModifier: atk - 4,
          isRanged: false,
          item: {
            id: `${id}-backup`,
            type: "weapon",
            name: "Dagger",
            isRanged: false,
            isEquipped: true,
            system: {
              damage: { dice: 1, die: "d4", damageType: "piercing" },
              runes: { potency: 0, striking: "", property: [] },
              traits: { value: ["agile", "finesse"] }
            }
          }
        }
      ]
    },
    items: [
      {
        id: `${id}-shield`,
        type: "shield",
        name: "Steel Shield",
        isEquipped: !isRanged,
        system: { acBonus: 2, hardness: 5, hp: { value: 20, max: 20, brokenThreshold: 10 }, equipped: { carryType: isRanged ? "stowed" : "held" } }
      },
      {
        id: `${id}-rs`,
        type: "feat",
        slug: "reactive-strike",
        name: "Reactive Strike",
        system: { category: "class", actionType: { value: "reaction" }, description: { value: "" } }
      }
    ]
  };
}

function makeWizardFixture({ id = "pc-wizard", name = "Ezren", level = 5 } = {}) {
  return {
    id,
    uuid: `Actor.${id}`,
    name,
    type: "character",
    level,
    abilities: { str: { mod: 0 } },
    armorClass: { value: 19 },
    saves: { fortitude: { mod: 8 }, reflex: { mod: 9 }, will: { mod: 11 } },
    perception: { mod: 9 },
    system: {
      details: { level: { value: level } },
      attributes: { hp: { max: 46, value: 46, temp: 0 }, ac: { value: 19 }, immunities: [], weaknesses: [], resistances: [] },
      movement: { speeds: { land: { value: 25 } } },
      resources: { focus: { max: 1, value: 1 } },
      actions: [
        {
          id: `${id}-staff`,
          type: "strike",
          label: "Staff",
          totalModifier: 7,
          isRanged: false,
          item: {
            id: `${id}-staff`,
            type: "weapon",
            name: "Staff",
            isRanged: false,
            isEquipped: true,
            system: { damage: { dice: 1, die: "d4", damageType: "bludgeoning" }, runes: { potency: 0, striking: "", property: [] }, traits: { value: [] } }
          }
        }
      ]
    },
    items: [
      {
        id: "entry-arcane",
        type: "spellcastingEntry",
        name: "Arcane Prepared",
        statistic: { check: { mod: 11 }, dc: { value: 21 } },
        system: {
          tradition: { value: "arcane" },
          prepared: { value: "prepared" },
          slots: {
            slot1: { max: 3, prepared: [{ id: "sp-fb1" }, { id: "sp-fear" }] },
            slot3: { max: 2, prepared: [{ id: "sp-fireball" }, { id: "sp-fireball" }] },
            slot4: { max: 1, prepared: [{ id: "sp-fly" }] }
          }
        }
      },
      {
        id: "sp-fireball",
        type: "spell",
        slug: "fireball",
        name: "Fireball",
        system: {
          level: { value: 3 },
          location: { value: "entry-arcane" },
          time: { value: "2" },
          range: { value: "500 feet" },
          area: { value: 20, type: "burst" },
          defense: { save: { statistic: "reflex", basic: true } },
          damage: { primary: { formula: "6d6", type: "fire", kinds: ["damage"] } },
          traits: { value: ["fire", "manipulate"] }
        }
      },
      {
        id: "sp-fear",
        type: "spell",
        slug: "fear",
        name: "Fear",
        system: {
          level: { value: 1 },
          location: { value: "entry-arcane" },
          time: { value: "2" },
          range: { value: "30 feet" },
          traits: { value: ["emotion", "fear", "mental"] }
        }
      },
      {
        id: "sp-fb1",
        type: "spell",
        slug: "force-barrage",
        name: "Force Barrage",
        system: {
          level: { value: 1 },
          location: { value: "entry-arcane" },
          time: { value: "1 to 3" },
          range: { value: "120 feet" },
          traits: { value: ["force", "manipulate"] }
        }
      },
      {
        id: "sp-arc",
        type: "spell",
        slug: "electric-arc",
        name: "Electric Arc",
        system: {
          level: { value: 1 },
          location: { value: "entry-arcane" },
          time: { value: "2" },
          range: { value: "30 feet" },
          target: { value: "1 or 2 creatures" },
          defense: { save: { statistic: "reflex", basic: true } },
          damage: { primary: { formula: "2d4", type: "electricity", kinds: ["damage"] } },
          heightening: { type: "interval", interval: 1, damage: { primary: "1d4" } },
          traits: { value: ["cantrip", "electricity"] }
        }
      },
      {
        id: "sp-fly",
        type: "spell",
        slug: "fly",
        name: "Fly",
        system: {
          level: { value: 4 },
          location: { value: "entry-arcane" },
          time: { value: "2" },
          range: { value: "touch" },
          traits: { value: ["manipulate"] }
        }
      }
    ]
  };
}

function makeClericFixture({ id = "pc-cleric", name = "Kyra", level = 5 } = {}) {
  return {
    id,
    uuid: `Actor.${id}`,
    name,
    type: "character",
    level,
    abilities: { str: { mod: 2 } },
    armorClass: { value: 21 },
    saves: { fortitude: { mod: 10 }, reflex: { mod: 8 }, will: { mod: 13 } },
    perception: { mod: 11 },
    system: {
      details: { level: { value: level } },
      attributes: { hp: { max: 58, value: 58, temp: 0 }, ac: { value: 21 }, immunities: [], weaknesses: [], resistances: [] },
      movement: { speeds: { land: { value: 25 } } },
      actions: [
        {
          id: `${id}-scimitar`,
          type: "strike",
          label: "Scimitar",
          totalModifier: 11,
          isRanged: false,
          item: {
            id: `${id}-scimitar`,
            type: "weapon",
            name: "Scimitar",
            isRanged: false,
            isEquipped: true,
            system: { damage: { dice: 1, die: "d6", damageType: "slashing" }, runes: { potency: 1, striking: "", property: [] }, traits: { value: ["forceful", "sweep"] } }
          }
        }
      ]
    },
    items: [
      {
        id: "entry-divine",
        type: "spellcastingEntry",
        name: "Divine Font",
        statistic: { check: { mod: 11 }, dc: { value: 21 } },
        system: {
          tradition: { value: "divine" },
          prepared: { value: "prepared" },
          slots: {
            slot3: { max: 4, prepared: [{ id: "sp-heal" }, { id: "sp-heal" }, { id: "sp-heal" }, { id: "sp-heal" }] }
          }
        }
      },
      {
        id: "sp-heal",
        type: "spell",
        slug: "heal",
        name: "Heal",
        system: {
          level: { value: 1 },
          location: { value: "entry-divine" },
          time: { value: "1 to 3" },
          range: { value: "30 feet" },
          traits: { value: ["healing", "vitality"] }
        }
      }
    ]
  };
}

function makeNpcFixture({ id = "npc-goblin", name = "Goblin Warrior", level = 1, hp = 20, ac = 16, atk = 8, dmg = "1d6+2", iwr = null, breath = false } = {}) {
  const items = [
    {
      id: `${id}-dogslicer`,
      type: "melee",
      name: "Dogslicer",
      system: {
        bonus: { value: atk },
        traits: { value: ["agile"] },
        damageRolls: {
          primary: { damage: dmg, damageType: "slashing", category: null }
        }
      }
    }
  ];
  if (breath) {
    items.push({
      id: `${id}-breath`,
      type: "action",
      name: "Fire Breath",
      system: {
        actionType: { value: "action" },
        actions: { value: 2 },
        description: { value: "<p>Deals @Damage[4d6[fire]] with a @Check[type:reflex|dc:21] basic save.</p>" }
      }
    });
  }
  return {
    id,
    uuid: `Compendium.pf2e.pathfinder-monster-core.Actor.${id}`,
    name,
    type: "npc",
    level,
    system: {
      details: { level: { value: level } },
      attributes: {
        hp: { max: hp, value: hp, temp: 0 },
        ac: { value: ac },
        adjustment: null,
        immunities: iwr?.immunities ?? [],
        weaknesses: iwr?.weaknesses ?? [],
        resistances: iwr?.resistances ?? []
      },
      saves: { fortitude: { value: 5 + level }, reflex: { value: 6 + level }, will: { value: 4 + level } },
      perception: { mod: 5 + level },
      movement: { speeds: { land: { value: 25 } } }
    },
    items
  };
}

function toRosterEntry(actor, { entryId = null, quantity = 1, adjustment = "normal", configPatch = {} } = {}) {
  const snapshot = extractActorSnapshot(actor);
  const config = createDefaultLoadoutConfig(snapshot);
  return {
    entryId: entryId || snapshot.id,
    snapshot,
    quantity,
    adjustment,
    config: {
      ...config,
      ...configPatch,
      tactics: { ...config.tactics, ...(configPatch.tactics ?? {}) },
      overrides: { ...config.overrides, ...(configPatch.overrides ?? {}) }
    }
  };
}

test("PF2e 4 Degrees of Success respects +/-10 crit thresholds and Natural 1/20 shifts", () => {
  assert.equal(resolveDegreeOfSuccess(10, 20, 20), DEGREE.SUCCESS);
  assert.equal(resolveDegreeOfSuccess(10, 30, 20), DEGREE.CRIT_SUCCESS);
  assert.equal(resolveDegreeOfSuccess(10, 19, 20), DEGREE.FAIL);
  assert.equal(resolveDegreeOfSuccess(10, 10, 20), DEGREE.CRIT_FAIL);

  // Natural 20 upgrades Fail -> Success, NOT automatically Crit Success
  assert.equal(resolveDegreeOfSuccess(20, 22, 25), DEGREE.SUCCESS);
  // Natural 20 upgrades Crit Fail -> Fail when DC is way out of reach
  assert.equal(resolveDegreeOfSuccess(20, 20, 40), DEGREE.FAIL);
  // Natural 1 downgrades Success -> Fail
  assert.equal(resolveDegreeOfSuccess(1, 21, 20), DEGREE.FAIL);
  // Natural 1 downgrades Crit Success -> Success when modifier is huge
  assert.equal(resolveDegreeOfSuccess(1, 35, 20), DEGREE.SUCCESS);

  const probs = computeDegreeProbabilities(10, 20);
  const sum = probs.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
});

test("dice parser, analytical EV, Deadly/Fatal crits, and seeded PRNG work deterministically", () => {
  const parsed = parseDiceFormula("2d8+6 slashing");
  assert.equal(parsed.valid, true);
  assert.equal(parsed.normalized, "2d8+6");
  assert.equal(expectedDiceValue("2d8+6"), 15);
  assert.equal(expectedDiceValue("2d8+6", { double: true }), 30);
  assert.equal(expectedDiceValue("2d8+6", { double: true, deadlyDie: 10, deadlyDiceCount: 1 }), 35.5);
  // Fatal d12 upgrades 2d8 -> 2d12 (avg 13 + 6 = 19), doubles (38), adds 1d12 (6.5) = 44.5
  assert.equal(expectedDiceValue("2d8+6", { double: true, fatalDie: 12 }), 44.5);

  const rngA = createRng("my-encounter-seed");
  const rngB = createRng("my-encounter-seed");
  const rollsA = Array.from({ length: 10 }, () => rollDiceFormula("2d8+6", rngA));
  const rollsB = Array.from({ length: 10 }, () => rollDiceFormula("2d8+6", rngB));
  assert.deepEqual(rollsA, rollsB);
});

test("PF2e IWR mitigation and Shield Block follow RAW order and exceptions", () => {
  const iwr = {
    immunities: [{ type: "precision", exceptions: [] }, { type: "fire", exceptions: [] }],
    weaknesses: [{ type: "cold", value: 5, exceptions: [] }, { type: "area-damage", value: 3, exceptions: [] }],
    resistances: [{ type: "physical", value: 5, exceptions: ["silver"] }]
  };

  // Slashing (non-silver) resisted by 5, precision immune, cold triggers weakness +5
  const res = applyIWR(
    [
      { amount: 12, type: "slashing" },
      { amount: 7, type: "slashing", category: "precision" },
      { amount: 10, type: "cold", isArea: true }
    ],
    iwr
  );
  assert.equal(res.total, (12 - 5) + 0 + (10 + 5));
  assert.equal(res.immuneCount, 1);
  assert.equal(res.bonusWeakness, 5);

  // Silver exception bypasses physical resistance
  const silverRes = applyIWR([{ amount: 12, type: "slashing", material: "silver" }], iwr);
  assert.equal(silverRes.total, 12);

  // Shield Block reduces damage by hardness (5), both actor and shield take remainder (7), breaking shield at HP 13->6 <= 10
  const shield = { hardness: 5, maxHp: 20, currentHp: 13, brokenThreshold: 10, raised: true, broken: false };
  const sb = applyShieldBlock(12, shield);
  assert.equal(sb.blocked, 5);
  assert.equal(sb.finalDamage, 7);
  assert.equal(shield.currentHp, 6);
  assert.equal(shield.broken, true);
});

test("Elite/Weak adjustments match PF2e GM Core tables and avoid double-application", () => {
  const goblin = extractActorSnapshot(makeNpcFixture({ level: 1, hp: 20, ac: 16, atk: 8, dmg: "1d6+2" }));
  const elite = applyAdjustmentToSnapshot(goblin, "elite");
  assert.equal(elite.level, 2);
  assert.equal(elite.maxHp, 30); // +10 for lvl <= 1
  assert.equal(elite.ac, 18);
  assert.equal(elite.strikes[0].attackMod, 10);
  assert.equal(elite.strikes[0].damageInstances[0].formula, "1d6+4");

  // Already-elite actor should not double-apply when target is "elite"
  const alreadyElite = { ...elite, baseAdjustment: "elite" };
  const reapplied = applyAdjustmentToSnapshot(alreadyElite, "elite");
  assert.equal(reapplied.maxHp, 30);
  assert.equal(reapplied.ac, 18);

  // Level 1 Weak becomes level -1, HP -10, AC -2
  const weak = applyAdjustmentToSnapshot(goblin, "weak");
  assert.equal(weak.level, -1);
  assert.equal(weak.maxHp, 10);
  assert.equal(weak.ac, 14);
});

test("Official PF2e Encounter XP budget computes severity and scales for party size", () => {
  // 4 Level 5 PCs vs 3 Level 5 enemies = 120 XP -> Severe
  const severe = calculateEncounterBudget([5, 5, 5, 5], [5, 5, 5]);
  assert.equal(severe.totalXp, 120);
  assert.equal(severe.severity, "Severe");

  // 5 Level 5 PCs vs 3 Level 5 enemies = 120 XP (Moderate threshold=100, Severe=150) -> Moderate
  const mod5 = calculateEncounterBudget([5, 5, 5, 5, 5], [5, 5, 5]);
  assert.equal(mod5.totalXp, 120);
  assert.equal(mod5.severity, "Moderate");
});

test("extractActorSnapshot extracts PC strikes/spells/unmodeled, NPC breath weapon, and rejects unsupported types", () => {
  const wizardSnap = extractActorSnapshot(makeWizardFixture());
  assert.equal(wizardSnap.isPC, true);
  assert.equal(wizardSnap.strikes.length, 1);
  assert.ok(wizardSnap.spells.some((s) => s.slug === "fireball" && s.role === "damage-save"));
  assert.ok(wizardSnap.spells.some((s) => s.slug === "electric-arc" && s.isCantrip && s.castRank === 3));
  assert.ok(wizardSnap.spells.some((s) => s.slug === "fear" && s.role === "debuff"));
  assert.ok(wizardSnap.spells.some((s) => s.slug === "force-barrage" && s.role === "auto-hit"));
  assert.ok(wizardSnap.unmodeledSpells.includes("Fly"));

  const dragonSnap = extractActorSnapshot(makeNpcFixture({ name: "Young Drake", level: 5, breath: true }));
  assert.ok(dragonSnap.riders.breathWeapon);
  assert.equal(dragonSnap.riders.breathWeapon.dc, 21);
  assert.equal(dragonSnap.riders.breathWeapon.formula, "4d6");

  assert.throws(() => extractActorSnapshot({ id: "shop", name: "Merchant", type: "loot", system: {} }), /Unsupported actor type/);
});

test("Monte Carlo simulation shows deterministic results, monotonicity, weapon/spell sensitivity, and PC healing", () => {
  const fighter5 = makeFighterFixture({ level: 5, hp: 68, ac: 23, atk: 15 });
  const goblin1 = makeNpcFixture({ level: 1, hp: 20, ac: 16, atk: 8, dmg: "1d6+2" });

  // 1. Level 5 Fighter crushes Level 1 Goblin (~100% win)
  const stomp = runSimulationSync(
    [toRosterEntry(fighter5)],
    [toRosterEntry(goblin1)],
    { trials: 100, seed: "stomp-test", startingDistance: 30 }
  );
  assert.ok(stomp.partyWinRate >= 98, `Expected >=98% party win, got ${stomp.partyWinRate}%`);
  assert.ok(stomp.sampleLogs.partyWin?.lines?.length > 0);

  // 2. Elite toggle increases enemy win rate / survivability in a close match
  const ogre = makeNpcFixture({ id: "ogre", name: "Ogre", level: 5, hp: 75, ac: 21, atk: 14, dmg: "2d8+6" });
  const normalRes = runSimulationSync(
    [toRosterEntry(fighter5)],
    [toRosterEntry(ogre, { adjustment: "normal" })],
    { trials: 150, seed: "elite-compare", startingDistance: 0 }
  );
  const eliteRes = runSimulationSync(
    [toRosterEntry(fighter5)],
    [toRosterEntry(ogre, { adjustment: "elite" })],
    { trials: 150, seed: "elite-compare", startingDistance: 0 }
  );
  assert.ok(
    eliteRes.enemyWinRate > normalRes.enemyWinRate,
    `Expected Elite enemy win rate (${eliteRes.enemyWinRate}%) > Normal (${normalRes.enemyWinRate}%)`
  );

  // 3. Disabling spells on a Wizard dramatically reduces party DPR & win rate
  const wizard = makeWizardFixture();
  const wizOptimal = runSimulationSync(
    [toRosterEntry(wizard, { configPatch: { spellMode: "optimal" } })],
    [toRosterEntry(goblin1, { quantity: 3 })],
    { trials: 120, seed: "wiz-spells", startingDistance: 30 }
  );
  const wizNoSpells = runSimulationSync(
    [toRosterEntry(wizard, { configPatch: { spellMode: "none" } })],
    [toRosterEntry(goblin1, { quantity: 3 })],
    { trials: 120, seed: "wiz-spells", startingDistance: 30 }
  );
  assert.ok(
    wizOptimal.partyWinRate > wizNoSpells.partyWinRate + 30,
    `Expected Wizard with spells (${wizOptimal.partyWinRate}%) to vastly outperform no-spells (${wizNoSpells.partyWinRate}%)`
  );

  // 4. Custom weapon selection (forcing weak Dagger instead of Longsword) lowers Fighter DPR/win rate
  const fullWeapons = runSimulationSync(
    [toRosterEntry(fighter5, { configPatch: { weaponMode: "optimal" } })],
    [toRosterEntry(ogre)],
    { trials: 150, seed: "weapon-pin", startingDistance: 0 }
  );
  const daggerOnly = runSimulationSync(
    [toRosterEntry(fighter5, { configPatch: { weaponMode: "custom", enabledStrikeIds: ["pc-fighter-backup"] } })],
    [toRosterEntry(ogre)],
    { trials: 150, seed: "weapon-pin", startingDistance: 0 }
  );
  assert.ok(
    fullWeapons.partyWinRate > daggerOnly.partyWinRate,
    `Expected Longsword win rate (${fullWeapons.partyWinRate}%) > Dagger-only (${daggerOnly.partyWinRate}%)`
  );

  // 5. Cleric with Heal actually heals allies in combat
  const cleric = makeClericFixture();
  const teamFight = runSimulationSync(
    [toRosterEntry(fighter5), toRosterEntry(cleric)],
    [toRosterEntry(ogre, { quantity: 2 })],
    { trials: 80, seed: "cleric-heal", startingDistance: 30, pcDyingRules: true }
  );
  const clericStats = teamFight.combatantBreakdown.find((c) => c.entryId === "pc-cleric");
  assert.ok(clericStats && clericStats.avgHealingDone > 0, "Expected Cleric to cast Heal during tough fight");
});

test("runMonteCarloSimulation reports progress and honours AbortSignal cancellation", async () => {
  const fighter = toRosterEntry(makeFighterFixture());
  const goblin = toRosterEntry(makeNpcFixture());
  const progressEvents = [];

  const res = await runMonteCarloSimulation([fighter], [goblin], { trials: 60, seed: "async-ok" }, {
    chunkSize: 20,
    onProgress: (done, total) => progressEvents.push([done, total])
  });
  assert.equal(res.trialsRun, 60);
  assert.deepEqual(progressEvents, [[20, 60], [40, 60], [60, 60]]);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runMonteCarloSimulation([fighter], [goblin], { trials: 100 }, { signal: ac.signal }),
    (err) => err?.name === "AbortError"
  );
});

test("turning off healing (empty enabledSpellIds, per-actor allowHealing, or global allowHealing) produces strictly 0 healing", () => {
  const fighter = makeFighterFixture({ level: 5, hp: 68, ac: 23, atk: 15 });
  const cleric = makeClericFixture();
  // Give the cleric Battle Medicine + Medicine skill too, so we prove ALL healing paths stop
  cleric.skills = { medicine: { mod: 13 } };
  cleric.items.push({
    id: "feat-bm",
    type: "feat",
    slug: "battle-medicine",
    name: "Battle Medicine",
    system: { category: "skill", actionType: { value: "action" }, actions: { value: 1 }, description: { value: "" } }
  });
  const ogre = makeNpcFixture({ id: "ogre-heal-test", name: "Ogre", level: 5, hp: 75, ac: 21, atk: 14, dmg: "2d8+6" });

  // 1. Unchecking the Cleric's only spell (enabledSpellIds: []) + disabling battleMedicine -> 0 healing
  const uncheckedRes = runSimulationSync(
    [
      toRosterEntry(fighter),
      toRosterEntry(cleric, {
        configPatch: {
          spellMode: "optimal",
          enabledSpellIds: [],
          tactics: { battleMedicine: false }
        }
      })
    ],
    [toRosterEntry(ogre, { quantity: 2 })],
    { trials: 50, seed: "no-heal-empty-list", startingDistance: 0 }
  );
  const c1 = uncheckedRes.combatantBreakdown.find((c) => c.entryId === "pc-cleric");
  assert.equal(c1.avgHealingDone, 0, `Expected 0 healing when enabledSpellIds is [], got ${c1.avgHealingDone}`);

  // 2. Global allowHealing: false stops BOTH Heal spells AND Battle Medicine even while spells/tactics remain checked
  const globalOff = runSimulationSync(
    [toRosterEntry(fighter), toRosterEntry(cleric)],
    [toRosterEntry(ogre, { quantity: 2 })],
    { trials: 50, seed: "no-heal-global", startingDistance: 0, allowHealing: false }
  );
  const c2 = globalOff.combatantBreakdown.find((c) => c.entryId === "pc-cleric");
  assert.equal(c2.avgHealingDone, 0, `Expected 0 healing when global allowHealing=false, got ${c2.avgHealingDone}`);

  // 3. Per-actor allowHealing: false also stops BOTH Heal spells AND Battle Medicine
  const actorOff = runSimulationSync(
    [
      toRosterEntry(fighter),
      toRosterEntry(cleric, { configPatch: { tactics: { allowHealing: false } } })
    ],
    [toRosterEntry(ogre, { quantity: 2 })],
    { trials: 50, seed: "no-heal-actor", startingDistance: 0, allowHealing: true }
  );
  const c3 = actorOff.combatantBreakdown.find((c) => c.entryId === "pc-cleric");
  assert.equal(c3.avgHealingDone, 0, `Expected 0 healing when per-actor allowHealing=false, got ${c3.avgHealingDone}`);
});

test("uses-per-X frequencies, prepared slot caps, and current resource mode are strictly enforced", () => {
  // 1. NPC with 1/day special ability must fire AT MOST once per fight
  const boss = makeNpcFixture({ id: "boss-1day", name: "Pyro Boss", level: 5, hp: 160, ac: 22, atk: 13, dmg: "2d6+4" });
  boss.items.push({
    id: "boss-nova",
    type: "action",
    name: "Solar Nova",
    system: {
      actionType: { value: "action" },
      actions: { value: 2 },
      frequency: { max: 1, value: 1, per: "day" },
      description: { value: "<p>Deals @Damage[(8d6)[fire]] with a @Check[reflex|dc:23|basic] save.</p>" }
    }
  });
  const bossSnap = extractActorSnapshot(boss);
  assert.equal(bossSnap.riders.specialAbilities.length, 1);
  assert.equal(bossSnap.riders.specialAbilities[0].usesMax, 1);
  assert.equal(bossSnap.riders.specialAbilities[0].usesLabel, "1/day");

  const fighter = makeFighterFixture({ level: 5, hp: 140, ac: 23, atk: 14 });
  const sim1Day = runSimulationSync(
    [toRosterEntry(fighter)],
    [toRosterEntry(boss)],
    { trials: 1, seed: "freq-1-day", startingDistance: 0 }
  );
  const log = sim1Day.sampleLogs.partyWin?.lines || sim1Day.sampleLogs.enemyWin?.lines || [];
  const novaLines = log.filter((l) => l.includes("[Solar Nova"));
  assert.ok(novaLines.length <= 1, `Expected 1/day Solar Nova to fire at most once, saw ${novaLines.length} times`);

  // 2. Prepared caster with Heal in spell list (unprepared) + expended Fireball must NOT cast either in current mode
  const cleric = makeClericFixture();
  cleric.items[0].system.slots.slot3.prepared = [{ id: "sp-heal", expended: true }];
  cleric.items.push({
    id: "sp-unprepped-soothe",
    type: "spell",
    slug: "soothe",
    name: "Soothe",
    system: {
      level: { value: 3 },
      location: { value: "entry-divine" },
      time: { value: "2" },
      range: { value: "30 feet" },
      traits: { value: ["healing"] }
    }
  });
  const snap = extractActorSnapshot(cleric);
  // Unprepared Soothe must NOT be added when prepared slot table exists
  assert.equal(snap.spells.some((s) => s.slug === "soothe"), false);
  // Expended Heal has preparedCurrentCount === 0
  const healSp = snap.spells.find((s) => s.slug === "heal");
  assert.equal(healSp.preparedCount, 1);
  assert.equal(healSp.preparedCurrentCount, 0);

  const currentRes = runSimulationSync(
    [toRosterEntry(fighter), toRosterEntry(cleric)],
    [toRosterEntry(makeNpcFixture({ id: "ogre-exp", level: 5, hp: 75, ac: 21, atk: 14, dmg: "2d8+6" }), { quantity: 2 })],
    { trials: 40, seed: "expended-slots", resourceMode: "current" }
  );
  const cStats = currentRes.combatantBreakdown.find((c) => c.entryId === "pc-cleric");
  assert.equal(cStats.avgHealingDone, 0, "Expected 0 healing when prepared Heal slot is already expended in current mode");
});

test("Shield Block is gated on feat ownership and Strike persistent damage ticks across rounds", () => {
  const noFeatFighter = makeFighterFixture({ id: "f-nofeat", level: 5, hp: 68, ac: 23, atk: 15 });
  const snapNoFeat = extractActorSnapshot(noFeatFighter);
  assert.equal(snapNoFeat.shield.hasShieldBlock, false);
  assert.equal(createDefaultLoadoutConfig(snapNoFeat).tactics.shieldBlock, false);

  const withFeatFighter = makeFighterFixture({ id: "f-feat", level: 5, hp: 68, ac: 23, atk: 15 });
  withFeatFighter.items.push({
    id: "feat-sb",
    type: "feat",
    slug: "shield-block",
    name: "Shield Block",
    system: { category: "general", actionType: { value: "reaction" }, description: { value: "" } }
  });
  const snapWithFeat = extractActorSnapshot(withFeatFighter);
  assert.equal(snapWithFeat.shield.hasShieldBlock, true);
  assert.equal(createDefaultLoadoutConfig(snapWithFeat).tactics.shieldBlock, true);

  // NPC Strike with persistent bleed damage deals noticeably more total damage than without persistent bleed
  const bleedNpc = makeNpcFixture({ id: "bleeder", name: "Bleeder", level: 5, hp: 75, ac: 21, atk: 15, dmg: "2d6+5" });
  bleedNpc.items[0].system.damageRolls.bleed = { damage: "2d6", damageType: "bleed", category: "persistent" };
  const plainNpc = makeNpcFixture({ id: "plain", name: "Plain", level: 5, hp: 75, ac: 21, atk: 15, dmg: "2d6+5" });

  const vsBleed = runSimulationSync([toRosterEntry(noFeatFighter)], [toRosterEntry(bleedNpc)], { trials: 120, seed: "bleed-cmp", startingDistance: 0 });
  const vsPlain = runSimulationSync([toRosterEntry(noFeatFighter)], [toRosterEntry(plainNpc)], { trials: 120, seed: "bleed-cmp", startingDistance: 0 });
  assert.ok(
    vsBleed.avgPartyHpPct < vsPlain.avgPartyHpPct,
    `Expected persistent bleed to reduce remaining party HP (${vsBleed.avgPartyHpPct}% vs ${vsPlain.avgPartyHpPct}%)`
  );
});
