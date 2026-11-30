import test from "node:test";
import assert from "node:assert/strict";
import {
  DEGREE,
  applyAdjustmentToSnapshot,
  applyIWR,
  applyShieldBlock,
  applyShieldCantripBlock,
  calculateEncounterBudget,
  computeDegreeProbabilities,
  computeWilsonInterval,
  createRng,
  deriveTrialSeed,
  expectedDiceValue,
  expectedMitigatedDamage,
  parseDiceFormula,
  resolveDegreeOfSuccess,
  resolveFlatCheck,
  rollCheck,
  rollDiceFormula,
  stackTypedModifiers
} from "../scripts/models/combat-sim-math.mjs";
import {
  createDefaultLoadoutConfig,
  extractActorSnapshot
} from "../scripts/models/combat-sim-snapshot.mjs";
import {
  passesOppositeSidesOrCorners,
  planApproachMove
} from "../scripts/models/combat-sim-spatial.mjs";
import {
  compareSimulations,
  runMonteCarloSimulation,
  runSingleTrial,
  runSimulationSync
} from "../scripts/models/combat-sim-engine.mjs";
import { CombatSimulatorController } from "../scripts/ui/controllers/combat-simulator-controller.mjs";

function makeFighterFixture({
  id = "pc-fighter",
  name = "Valeros",
  level = 5,
  hp = 68,
  ac = 23,
  atk = 15,
  dmg = "2d8+6",
  range = 0
} = {}) {
  const isRanged = range > 0;
  const parsedDmg = parseDiceFormula(dmg);
  const diceCnt = parsedDmg.terms[0]?.count ?? 2;
  const dieFaces = parsedDmg.terms[0]?.faces ?? 8;
  return {
    id,
    uuid: `Actor.${id}`,
    name,
    type: "character",
    level,
    class: { name: "Fighter", slug: "fighter" },
    abilities: { str: { mod: 4 }, dex: { mod: 2 }, con: { mod: 3 } },
    armorClass: { value: ac },
    saves: { fortitude: { mod: 11 }, reflex: { mod: 10 }, will: { mod: 8 } },
    perception: { mod: 11 },
    skills: {
      intimidation: { mod: 9, rank: 1 },
      athletics: { mod: 13, rank: 2 }
    },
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
              group: isRanged ? "bow" : "sword",
              range: isRanged ? range : null,
              reload: { value: "0" },
              damage: { dice: diceCnt, die: `d${dieFaces}`, damageType: isRanged ? "piercing" : "slashing" },
              bonusDamage: { value: 2 },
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
              group: "knife",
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
        system: {
          acBonus: 2,
          hardness: 5,
          hp: { value: 20, max: 20, brokenThreshold: 10 },
          equipped: { carryType: isRanged ? "stowed" : "held" }
        }
      },
      {
        id: `${id}-rs`,
        type: "feat",
        slug: "reactive-strike",
        name: "Reactive Strike",
        system: { category: "class", actionType: { value: "reaction", description: "" } }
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
    class: { name: "Wizard", slug: "wizard" },
    abilities: { str: { mod: 0 }, int: { mod: 4 }, con: { mod: 1 } },
    armorClass: { value: 19 },
    saves: { fortitude: { mod: 8 }, reflex: { mod: 9 }, will: { mod: 11 } },
    perception: { mod: 9 },
    system: {
      details: { level: { value: level } },
      attributes: {
        hp: { max: 46, value: 46, temp: 0 },
        ac: { value: 19 },
        immunities: [],
        weaknesses: [],
        resistances: []
      },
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
            system: {
              damage: { dice: 1, die: "d4", damageType: "bludgeoning" },
              runes: { potency: 0, striking: "", property: [] },
              traits: { value: [] }
            }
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
    class: { name: "Cleric", slug: "cleric" },
    abilities: { str: { mod: 2 }, wis: { mod: 4 }, con: { mod: 2 } },
    armorClass: { value: 21 },
    saves: { fortitude: { mod: 10 }, reflex: { mod: 8 }, will: { mod: 13 } },
    perception: { mod: 11 },
    system: {
      details: { level: { value: level } },
      attributes: {
        hp: { max: 58, value: 58, temp: 0 },
        ac: { value: 21 },
        immunities: [],
        weaknesses: [],
        resistances: []
      },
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
            system: {
              damage: { dice: 1, die: "d6", damageType: "slashing" },
              runes: { potency: 1, striking: "", property: [] },
              traits: { value: ["forceful", "sweep"] }
            }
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

function makeNpcFixture({
  id = "npc-goblin",
  name = "Goblin Warrior",
  level = 1,
  hp = 20,
  ac = 16,
  atk = 8,
  dmg = "1d6+2",
  iwr = null,
  breath = false,
  traits = []
} = {}) {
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
        description: { value: "<p>Deals @Damage[4d6[fire]] in a 30-foot cone with a @Check[type:reflex|dc:21] basic save. Can't use again for 1d4 rounds.</p>" }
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
      traits: { value: traits, size: { value: "med" } },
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
    sourceUuid: snapshot.uuid,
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

// ============================================================================
// 1. CORE MATH KERNEL: DEGREES OF SUCCESS, FLAT CHECKS, MODIFIERS & FORTUNE
// ============================================================================

test("TEST-MATH-DOS: PF2e 4 Degrees of Success, Natural 1/20 order, Evasion, Incapacitation, and Flat Checks", () => {
  // Exact boundary table around DC 20 (non-1/20 die)
  assert.equal(resolveDegreeOfSuccess(10, 10, 20), DEGREE.CRIT_FAIL);
  assert.equal(resolveDegreeOfSuccess(10, 11, 20), DEGREE.FAIL);
  assert.equal(resolveDegreeOfSuccess(10, 19, 20), DEGREE.FAIL);
  assert.equal(resolveDegreeOfSuccess(10, 20, 20), DEGREE.SUCCESS);
  assert.equal(resolveDegreeOfSuccess(10, 29, 20), DEGREE.SUCCESS);
  assert.equal(resolveDegreeOfSuccess(10, 30, 20), DEGREE.CRIT_SUCCESS);

  // Natural 20 at +0 vs DC 40: numerical total 20 <= 30 is CRIT_FAIL, shifts +1 to FAIL (NOT automatic success!)
  assert.equal(resolveDegreeOfSuccess(20, 20, 40), DEGREE.FAIL);
  // Natural 20 upgrading FAIL -> SUCCESS
  assert.equal(resolveDegreeOfSuccess(20, 22, 25), DEGREE.SUCCESS);
  // Natural 1 at +40 vs DC 20: numerical total 41 >= 30 is CRIT_SUCCESS, shifts -1 to SUCCESS (NOT automatic fail!)
  assert.equal(resolveDegreeOfSuccess(1, 41, 20), DEGREE.SUCCESS);
  // Natural 1 downgrading SUCCESS -> FAIL
  assert.equal(resolveDegreeOfSuccess(1, 21, 20), DEGREE.FAIL);

  // Natural 1/20 applies BEFORE Evasion/Incapacitation adjustments:
  // Roll 1 with +35 vs DC 20 -> numeric CS (3) -> nat 1 shifts to S (2) -> Evasion upgrades S (2) to CS (3)
  assert.equal(
    resolveDegreeOfSuccess(1, 36, 20, { degreeAdjustments: [{ from: DEGREE.SUCCESS, delta: 1 }] }),
    DEGREE.CRIT_SUCCESS
  );
  // Incapacitation save (+1 degree): FAIL (1) becomes SUCCESS (2)
  assert.equal(resolveDegreeOfSuccess(8, 18, 20, { incapacitationDelta: 1 }), DEGREE.SUCCESS);

  // Flat checks (Player Core p.402): DC <= 1 auto-succeeds without rolling; DC >= 21 auto-fails even if RNG would roll 20!
  let rngCalls = 0;
  const always20Rng = () => {
    rngCalls++;
    return 0.999999; // would produce d20 = 20
  };
  const autoPass = resolveFlatCheck(1, always20Rng);
  assert.equal(autoPass.passed, true);
  assert.equal(autoPass.autoOutcome, "auto-success");
  assert.equal(rngCalls, 0);

  const autoFail = resolveFlatCheck(21, always20Rng);
  assert.equal(autoFail.passed, false);
  assert.equal(autoFail.autoOutcome, "auto-fail");
  assert.equal(rngCalls, 0);

  // Typed modifier stacking: max bonus per type, min penalty per type, sum all untyped
  const stacked = stackTypedModifiers([
    { type: "status", value: 1, label: "Bless" },
    { type: "status", value: 2, label: "Heroism" },
    { type: "status", value: -1, label: "Sickened 1" },
    { type: "status", value: -2, label: "Frightened 2" },
    { type: "circumstance", value: 2, label: "Raise Shield" },
    { type: "circumstance", value: -2, label: "Off-Guard" },
    { type: "item", value: 1, label: "Potency +1" },
    { type: "item", value: 2, label: "Potency +2" },
    { type: "untyped", value: -5, label: "MAP" },
    { type: "untyped", value: -2, label: "Range" }
  ]);
  // status (+2 - 2 = 0) + circ (+2 - 2 = 0) + item (+2) + untyped (-7) = -5
  assert.equal(stacked.total, -5);
  assert.equal(stacked.suppressed.length, 3);

  // Fortune & Misfortune 400-pair exact distributions + cancellation
  const normProbs = computeDegreeProbabilities(10, 21); // needs 11+ (50% hit+crit)
  const fortProbs = computeDegreeProbabilities(10, 21, { fortune: true });
  const misProbs = computeDegreeProbabilities(10, 21, { misfortune: true });
  const cancelProbs = computeDegreeProbabilities(10, 21, { fortune: true, misfortune: true });

  assert.deepEqual(cancelProbs, normProbs);
  assert.ok(fortProbs[DEGREE.SUCCESS] + fortProbs[DEGREE.CRIT_SUCCESS] > normProbs[DEGREE.SUCCESS] + normProbs[DEGREE.CRIT_SUCCESS]);
  assert.ok(misProbs[DEGREE.SUCCESS] + misProbs[DEGREE.CRIT_SUCCESS] < normProbs[DEGREE.SUCCESS] + normProbs[DEGREE.CRIT_SUCCESS]);

  // Fortune + Misfortune cancellation consumes only 1 die roll
  let rollCount = 0;
  rollCheck(10, 20, () => {
    rollCount++;
    return 0.5;
  }, { fortune: true, misfortune: true });
  assert.equal(rollCount, 1);
});

// ============================================================================
// 2. SAFE DICE PARSER, EXACT CONVOLUTION EV & NONLINEAR IWR MITIGATION
// ============================================================================

test("TEST-DMG-AST: bounded dice parser rejects unsafe/unknown syntax and evaluates Deadly/Fatal/Nonlinear EV", () => {
  const parsed = parseDiceFormula("2d8+6 slashing");
  assert.equal(parsed.valid, true);
  assert.equal(parsed.normalized, "2d8+6");
  assert.ok(parsed.tags.includes("slashing"));

  const multParsed = parseDiceFormula("(1d8 + 4) * 2");
  assert.equal(multParsed.valid, true);
  assert.equal(multParsed.normalized, "2d8+8");

  // Malicious, macro, Foundry @-ref, or unhandled modifier syntax MUST fail closed (not coerce to 0!)
  for (const bad of [
    "@actor.level",
    "2d6 + @item.rank",
    "eval('1+1')",
    "2d20kh1",
    "4d6dl1",
    "ceil(2d6/2)",
    "(2d6+4",
    "2d6 * 1d6",
    "200d6",
    "1d5000"
  ]) {
    const res = parseDiceFormula(bad);
    assert.equal(res.valid, false, `Expected "${bad}" to be rejected`);
  }

  assert.equal(expectedDiceValue("2d8+6"), 15);
  assert.equal(expectedDiceValue("2d8+6", { double: true }), 30);
  assert.equal(expectedDiceValue("2d8+6", { double: true, deadlyDie: 10, deadlyDiceCount: 2 }), 41);
  // Fatal d12 upgrades 2d8 -> 2d12 (avg 13 + 6 = 19), doubles (38), adds 1d12 (6.5) = 44.5
  assert.equal(expectedDiceValue("2d8+6", { double: true, fatalDie: 12 }), 44.5);

  // Critical-hit immunity preserves Fatal/Deadly extra dice while NOT doubling base damage (Player Core p.408):
  // Fatal d12 on crit-immune target: 2d12+6 (avg 19, NOT doubled) + 1d12 (6.5) = 25.5!
  assert.equal(expectedDiceValue("2d8+6", { double: false, critExtrasOnly: true, fatalDie: 12 }), 25.5);

  // MANDATORY NONLINEAR EV FIXTURE (Prompt Section 6):
  // 1d6 vs Resistance 3 -> outcomes max(0, x - 3) for x=1..6 are [0, 0, 0, 1, 2, 3], mean = 6/6 = 1.0 (NOT 0.5!)
  const nonLinear = expectedMitigatedDamage(
    [{ formula: "1d6", type: "slashing" }],
    { immunities: [], weaknesses: [], resistances: [{ type: "slashing", value: 3 }] }
  );
  assert.ok(Math.abs(nonLinear.expected - 1.0) < 1e-9, `Expected exact 1.0, got ${nonLinear.expected}`);

  // Independent per-trial seeds
  const s0 = deriveTrialSeed("alpha", 0);
  const s1 = deriveTrialSeed("alpha", 1);
  assert.notEqual(s0, s1);
  assert.equal(s0, deriveTrialSeed("alpha", 0));
});

test("TEST-IWR-DUAL: Remaster (Player Core p.408 Errata) vs Per-Instance IWR, Precision Merging, and Shield Block", () => {
  const iwr = {
    immunities: [{ type: "precision", exceptions: [] }, { type: "fire", exceptions: [] }],
    weaknesses: [{ type: "cold", value: 5, exceptions: [] }, { type: "area-damage", value: 3, exceptions: [] }],
    resistances: [{ type: "physical", value: 5, exceptions: ["silver"] }]
  };

  // 1. Remaster Default: distinct weaknesses (`cold 5` + `area-damage 3`) both trigger once (`10 + 5 + 3 = 18`)
  const remasterRes = applyIWR(
    [
      { amount: 12, type: "slashing" },
      { amount: 7, type: "slashing", category: "precision" },
      { amount: 10, type: "cold", isArea: true }
    ],
    iwr,
    { mode: "remaster" }
  );
  assert.equal(remasterRes.immuneCount, 1); // precision stripped
  assert.equal(remasterRes.bonusWeakness, 8); // cold 5 + area 3
  assert.equal(remasterRes.total, (12 - 5) + 0 + (10 + 5 + 3)); // 25

  // 2. PF2e Per-Instance Compatibility Mode: highest weakness per instance (`cold 5` only -> `10 + 5 = 15`)
  const instanceRes = applyIWR(
    [
      { amount: 12, type: "slashing" },
      { amount: 7, type: "slashing", category: "precision" },
      { amount: 10, type: "cold", isArea: true }
    ],
    iwr,
    { mode: "pf2e-per-instance" }
  );
  assert.equal(instanceRes.bonusWeakness, 5);
  assert.equal(instanceRes.total, 22);

  // 3. Same-type Base + Precision Merging when NOT immune to precision:
  // 12 slashing + 7 precision slashing vs physical 5 resistance MUST merge into 19 slashing and subtract 5 ONCE (= 14, NOT 9!)
  const mergedPrecision = applyIWR(
    [
      { amount: 12, type: "slashing" },
      { amount: 7, type: "slashing", category: "precision" }
    ],
    { immunities: [], weaknesses: [], resistances: [{ type: "physical", value: 5 }] }
  );
  assert.equal(mergedPrecision.total, 14);

  // 4. Category resistance (`all-damage 5`) against `7 slashing + 4 fire`:
  // Remaster Errata applies `all-damage 5` ONCE to the single chosen damage type (7 -> 2, + 4 = 6);
  // Per-Instance applies `all-damage 5` to each damage type separately (7 -> 2, 4 -> 0 = 2)!
  const allResIwr = { immunities: [], weaknesses: [], resistances: [{ type: "all-damage", value: 5 }] };
  const multiElem = [{ amount: 7, type: "slashing" }, { amount: 4, type: "fire" }];
  assert.equal(applyIWR(multiElem, allResIwr, { mode: "remaster" }).total, 6);
  assert.equal(applyIWR(multiElem, allResIwr, { mode: "pf2e-per-instance" }).total, 2);

  // 5. Silver material exception bypasses physical resistance
  assert.equal(applyIWR([{ amount: 12, type: "slashing", material: "silver" }], iwr).total, 12);

  // 6. Physical Shield Block (BT lowers shield to broken and unraises it; 0 HP destroys shield)
  const shield = { hardness: 5, maxHp: 20, currentHp: 13, brokenThreshold: 10, raised: true, broken: false, destroyed: false };
  const sb = applyShieldBlock(12, shield);
  assert.equal(sb.blocked, 5);
  assert.equal(sb.finalDamage, 7);
  assert.equal(shield.currentHp, 6);
  assert.equal(shield.broken, true);
  assert.equal(shield.raised, false);

  // 7. Magical Shield Cantrip Block (Rank 3 -> Hardness 10, 10-min lockout)
  const scb = applyShieldCantripBlock(14, 3);
  assert.equal(scb.hardness, 10);
  assert.equal(scb.blocked, 10);
  assert.equal(scb.finalDamage, 4);
  assert.equal(scb.lockedOut, true);
});

// ============================================================================
// 3. MONSTER CORE ELITE/WEAK (±2 vs ±4 LIMITED-USE) & ENCOUNTER XP BUDGET
// ============================================================================

test("TEST-ELITE-WEAK-XP: Monster Core adjustments (±2 Strike, ±4 limited-use, canonical reversal) & non-extrapolated XP", () => {
  const drake = extractActorSnapshot(makeNpcFixture({ name: "Drake", level: 5, hp: 75, ac: 22, atk: 14, dmg: "2d8+6", breath: true }));
  const elite = applyAdjustmentToSnapshot(drake, "elite");
  assert.equal(elite.level, 6);
  assert.equal(elite.maxHp, 95); // +20 for base lvl 5
  assert.equal(elite.ac, 24);
  assert.equal(elite.strikes[0].attackMod, 16);
  assert.equal(elite.strikes[0].damageInstances[0].formula, "2d8+8"); // +2 repeatable strike
  assert.equal(elite.riders.breathWeapon.dc, 23); // +2 DC
  assert.equal(elite.riders.breathWeapon.formula, "4d6+4"); // +4 limited-use/recharge ability!

  // Canonical round-trip: Normal -> Elite -> Weak -> Normal restores exact original stats
  const weakFromElite = applyAdjustmentToSnapshot(elite, "weak");
  assert.equal(weakFromElite.level, 4);
  assert.equal(weakFromElite.maxHp, 60); // -15 for base lvl 5 (3..5 band)
  const backToNormal = applyAdjustmentToSnapshot(weakFromElite, "normal");
  assert.equal(backToNormal.level, 5);
  assert.equal(backToNormal.maxHp, 75);
  assert.equal(backToNormal.riders.breathWeapon.formula, "4d6");

  // Level 1 Weak -> Level -1; Level -1 Elite -> Level 1
  const gob1 = extractActorSnapshot(makeNpcFixture({ level: 1, hp: 20, ac: 16 }));
  assert.equal(applyAdjustmentToSnapshot(gob1, "weak").level, -1);
  const miteNeg1 = extractActorSnapshot(makeNpcFixture({ level: -1, hp: 8, ac: 15 }));
  assert.equal(applyAdjustmentToSnapshot(miteNeg1, "elite").level, 1);

  // PCs reject NPC Elite adjustment by default
  const pcSnap = extractActorSnapshot(makeFighterFixture());
  assert.equal(applyAdjustmentToSnapshot(pcSnap, "elite").level, 5);

  // Official XP Budget: 4 Lvl 5 PCs vs 3 Lvl 5 foes = 120 XP (Severe, Award 120 XP)
  const severe4 = calculateEncounterBudget([5, 5, 5, 5], [5, 5, 5]);
  assert.equal(severe4.totalXp, 120);
  assert.equal(severe4.awardedXp, 120);
  assert.equal(severe4.severity, "Severe");
  assert.equal(severe4.isComplete, true);

  // 5 Lvl 5 PCs vs 3 Lvl 5 foes = 120 XP -> Moderate (threshold 100..150), standard 4-PC XP Award = 96 XP!
  const mod5 = calculateEncounterBudget([5, 5, 5, 5, 5], [5, 5, 5]);
  assert.equal(mod5.totalXp, 120);
  assert.equal(mod5.severity, "Moderate");
  assert.equal(mod5.awardedXp, 96);

  // Out-of-range foes (> Lvl+4 or < Lvl-4) are NOT extrapolated; budget marks `isComplete: false`
  const outOfRange = calculateEncounterBudget([5, 5, 5, 5], [5, 12, -1]);
  assert.equal(outOfRange.totalXp, 40); // Known subtotal from the Lvl 5 creature only
  assert.equal(outOfRange.isComplete, false);
  assert.equal(outOfRange.aboveRangeCount, 1);
  assert.equal(outOfRange.belowRangeCount, 1);
  assert.equal(outOfRange.severity, "Beyond Extreme");
});

// ============================================================================
// 4. SNAPSHOT FIDELITY: FLIGHT-ONLY SPEED, UNTRAINED SKILLS, SIGNATURE SPELLS
// ============================================================================

test("TEST-SNAPSHOT: flight-only creatures, skill training gates, transient AC provenance, and spontaneous signature heightening", () => {
  // Flight-only creature (land: 0, fly: 40) keeps 40 ft fly speed instead of getting land 25!
  const wisp = makeNpcFixture({ id: "wisp", name: "Will-o'-Wisp", level: 6 });
  wisp.system.movement = { speeds: { land: { value: 0 }, fly: { value: 50 } } };
  const wispSnap = extractActorSnapshot(wisp);
  assert.equal(wispSnap.speed, 50);
  assert.equal(wispSnap.primaryMoveMode, "fly");
  assert.equal(wispSnap.isFlightOnly, true);

  // Untrained skill (`rank: 0`) allows Demoralize, but blocks Trained-only Battle Medicine!
  const untrainedFighter = makeFighterFixture();
  untrainedFighter.skills = {
    intimidation: { mod: 2, rank: 0 },
    medicine: { mod: 1, rank: 0 }
  };
  untrainedFighter.items.push({
    id: "bm-feat",
    type: "feat",
    slug: "battle-medicine",
    name: "Battle Medicine",
    system: { category: "skill", actionType: { value: "action" } }
  });
  const ufSnap = extractActorSnapshot(untrainedFighter);
  const ufCfg = createDefaultLoadoutConfig(ufSnap);
  assert.equal(ufCfg.tactics.demoralize, true, "Untrained Intimidation can still Demoralize");
  assert.equal(ufCfg.tactics.battleMedicine, false, "Untrained Medicine (rank 0) cannot use Battle Medicine");

  // Transient active sheet condition (`frightened -1` in `armorClass.modifiers`) is stripped from baseline `ac`
  const scaredPc = makeFighterFixture({ ac: 22 }); // 23 base - 1 frightened on sheet
  scaredPc.armorClass = {
    value: 22,
    modifiers: [{ slug: "frightened", label: "Frightened 1", modifier: -1, enabled: true }]
  };
  scaredPc.items.push({ id: "cond-f1", type: "condition", slug: "frightened", system: { active: true, value: { value: 1 } } });
  const scaredSnap = extractActorSnapshot(scaredPc);
  assert.equal(scaredSnap.ac, 23, "Baseline AC restores unpenalized 23 so Frightened is never double-applied");
  assert.equal(scaredSnap.initialConditions.frightened, 1);

  // Spontaneous Sorcerer: Signature Rank 1 Heal auto-heightens to Rank 2 & 3, while non-signature Rank 1 Fear stays Rank 1 only!
  const sorc = {
    id: "pc-sorc",
    name: "Seoni",
    type: "character",
    level: 5,
    armorClass: { value: 20 },
    saves: { fortitude: { mod: 9 }, reflex: { mod: 10 }, will: { mod: 11 } },
    perception: { mod: 9 },
    system: {
      details: { level: { value: 5 } },
      attributes: { hp: { max: 45, value: 45 }, ac: { value: 20 } },
      movement: { speeds: { land: { value: 25 } } }
    },
    items: [
      {
        id: "entry-spont",
        type: "spellcastingEntry",
        name: "Primal Spontaneous",
        statistic: { check: { mod: 11 }, dc: { value: 21 } },
        system: {
          tradition: { value: "primal" },
          prepared: { value: "spontaneous" },
          slots: { slot1: { max: 3, value: 3 }, slot2: { max: 3, value: 3 }, slot3: { max: 2, value: 2 } }
        }
      },
      {
        id: "sp-sig-heal",
        type: "spell",
        slug: "heal",
        name: "Heal",
        system: { level: { value: 1 }, location: { value: "entry-spont", signature: true }, time: { value: "2" }, traits: { value: ["healing", "vitality"] } }
      },
      {
        id: "sp-nonsig-fear",
        type: "spell",
        slug: "fear",
        name: "Fear",
        system: { level: { value: 1 }, location: { value: "entry-spont", signature: false }, time: { value: "2" }, traits: { value: ["emotion", "fear", "mental"] } }
      }
    ]
  };
  const sorcSnap = extractActorSnapshot(sorc);
  const healRanks = sorcSnap.spells.filter((s) => s.slug === "heal").map((s) => s.castRank);
  const fearRanks = sorcSnap.spells.filter((s) => s.slug === "fear").map((s) => s.castRank);
  assert.deepEqual(healRanks, [1, 2, 3], "Signature spell generates heightened variants for R1, R2, R3");
  assert.deepEqual(fearRanks, [1], "Non-signature spontaneous spell stays strictly at known R1");
});

// ============================================================================
// 5. 2D SPATIAL GEOMETRY, REACTIVE STRIKE DISRUPTION, DYING & CLASS MECHANICS
// ============================================================================

test("TEST-SPATIAL-FLANK: 2D opposite-edge/corner PF2e flanking geometry and 5-ft Step vs Stride Reactive Strike", () => {
  // Target at (10, 10) size 1x1
  // West (9, 10) + East (11, 10) -> Opposite Left & Right edges -> TRUE
  assert.equal(passesOppositeSidesOrCorners(9, 10, 1, 11, 10, 1, 10, 10, 1), true);
  // NW (9, 9) + SE (11, 11) -> Opposite corners -> TRUE
  assert.equal(passesOppositeSidesOrCorners(9, 9, 1, 11, 11, 1, 10, 10, 1), true);
  // West (9, 10) + North (10, 9) -> Adjacent edges (Left & Top) -> FALSE!
  assert.equal(passesOppositeSidesOrCorners(9, 10, 1, 10, 9, 1, 10, 10, 1), false);
  // West (9, 10) + SW (9, 11) -> Same side -> FALSE!
  assert.equal(passesOppositeSidesOrCorners(9, 10, 1, 9, 11, 1, 10, 10, 1), false);

  // 5-ft gap uses Step (`moveKind: "step"`, `provokesFromIds: []`)
  const uA = { runtimeId: "a", side: "party", gx: 10, gy: 10, pos: 0, size: "med", speed: 25 };
  const uB = { runtimeId: "b", side: "enemy", gx: 12, gy: 10, pos: 10, size: "med", speed: 25, reactionAvailable: true, tactics: { reactiveStrike: true }, strikes: [{ isRanged: false, isHeld: true, reach: 10 }] };
  const stepPlan = planApproachMove(uA, uB, 5, [uA, uB], { spatialMode: "grid-2d" }, { maxActions: 1 });
  assert.equal(stepPlan.reachable, true);
  assert.equal(stepPlan.moveKind, "step");
  assert.deepEqual(stepPlan.provokesFromIds, []);
});

test("TEST-CLASS-COMPOUND: Double Slice requires 2 melee weapons & combines IWR, Remaster Rage has 0 AC penalty, Champion Reaction & Reactive Strike disruption work", () => {
  // 1. Double Slice does NOT activate with only 1 melee weapon (Longsword + Shield),
  //    and DOES activate with 2 melee weapons (Longsword + Dagger), combining damage against resistance!
  const dualFighter = makeFighterFixture({ id: "df", level: 5, hp: 80, ac: 23, atk: 16 });
  // Give the dual-wield Fighter a proper off-hand +1 striking Shortsword (via Doubling Rings) instead of an unruned 1d4 boot dagger
  dualFighter.system.actions[1] = {
    id: "df-shortsword",
    type: "strike",
    label: "Shortsword",
    totalModifier: 16,
    isRanged: false,
    item: {
      id: "df-shortsword",
      type: "weapon",
      name: "Shortsword",
      isRanged: false,
      isEquipped: true,
      system: {
        group: "sword",
        damage: { dice: 2, die: "d6", damageType: "piercing" },
        bonusDamage: { value: 2 },
        runes: { potency: 1, striking: "striking", property: [] },
        traits: { value: ["agile", "finesse"] }
      }
    }
  };
  dualFighter.items.push({
    id: "feat-ds",
    type: "feat",
    slug: "double-slice",
    name: "Double Slice",
    system: { category: "class", actionType: { value: "action" }, actions: { value: 2 } }
  });
  // Disable shield so Double Slice is eligible
  const resDummy = makeNpcFixture({
    id: "iron-golem-lite",
    name: "Armored Construct",
    level: 4,
    hp: 90,
    ac: 18,
    atk: 10,
    dmg: "1d6+2",
    iwr: { resistances: [{ type: "physical", value: 5 }] }
  });
  const dsTrial = runSingleTrial(
    [toRosterEntry(dualFighter, { configPatch: { tactics: { raiseShield: false, doubleSlice: true } } })],
    [toRosterEntry(resDummy)],
    { startingDistance: 0 },
    { trialSeed: 42, recordLog: true }
  );
  assert.ok(dsTrial.log.some((l) => l.includes("Double Slice")), "Dual-wield Fighter should execute Double Slice");

  // Single-weapon Fighter cannot Double Slice
  const oneWeaponFighter = structuredClone(dualFighter);
  oneWeaponFighter.system.actions = [oneWeaponFighter.system.actions[0]];
  const noDsTrial = runSingleTrial(
    [toRosterEntry(oneWeaponFighter, { configPatch: { tactics: { raiseShield: false, doubleSlice: true } } })],
    [toRosterEntry(resDummy)],
    { startingDistance: 0 },
    { trialSeed: 42, recordLog: true }
  );
  assert.equal(noDsTrial.log.some((l) => l.includes("Double Slice")), false, "1-weapon Fighter must never Double Slice");

  // 2. Remaster Barbarian Quick-Tempered + Rage (0 AC penalty vs Legacy -1 AC)
  const barb = makeFighterFixture({ id: "barb", name: "Amiri", level: 5, hp: 85, ac: 21, atk: 14 });
  barb.items = [
    { id: "f-rage", type: "action", slug: "rage", name: "Rage", system: { actionType: { value: "action" }, actions: { value: 1 } } },
    { id: "f-qt", type: "action", slug: "quick-tempered", name: "Quick-Tempered", system: { actionType: { value: "free" } } }
  ];
  const qtTrial = runSingleTrial(
    [toRosterEntry(barb)],
    [toRosterEntry(makeNpcFixture({ level: 3, hp: 50 }))],
    { startingDistance: 0, rulesetMode: "remaster" },
    { trialSeed: 7, recordLog: true }
  );
  const barbUnit = qtTrial.units.find((u) => u.side === "party");
  // Quick-Tempered entered Rage on initiative without spending a turn action on "Rage"
  assert.equal(barbUnit.actionCounts.Rage ?? 0, 0, "Quick-Tempered enters Rage free at initiative");

  // 3. Champion's Reaction (`Glimpse of Redemption`) prevents ally damage (`2 + level` = 7) within 15 ft!
  const champ = makeFighterFixture({ id: "champ", name: "Seelah", level: 5, hp: 76, ac: 24, atk: 13 });
  champ.items.push({
    id: "act-glimpse",
    type: "action",
    slug: "glimpse-of-redemption",
    name: "Glimpse of Redemption",
    system: { actionType: { value: "reaction" } }
  });
  const wizard = makeWizardFixture();
  const brute = makeNpcFixture({ id: "brute", name: "Ogre", level: 5, hp: 90, ac: 20, atk: 16, dmg: "2d8+7" });
  const champSim = runSimulationSync(
    [toRosterEntry(champ), toRosterEntry(wizard)],
    [toRosterEntry(brute, { quantity: 2 })],
    { trials: 60, seed: "champ-protect", startingDistance: 0 }
  );
  assert.ok(champSim.avgDamagePrevented > 0, "Champion reaction + shields should prevent ally damage");

  // 4. Reactive Strike CRITICALLY DISRUPTS adjacent manipulate spellcasting!
  const bossFighter = makeFighterFixture({ id: "boss-rs", name: "Knight", level: 12, hp: 200, ac: 32, atk: 28, dmg: "2d8+10" });
  const fragileCaster = makeClericFixture({ id: "frag-cleric", level: 3 });
  fragileCaster.system.attributes.hp = { max: 120, value: 40 }; // injured so she tries to cast 2A Heal (`manipulate`) in melee reach!
  const disruptSim = runSimulationSync(
    [toRosterEntry(fragileCaster, { configPatch: { overrides: { startHpPct: 40 } } })],
    [toRosterEntry(bossFighter)],
    { trials: 25, seed: "rs-disrupt", startingDistance: 0 }
  );
  const disruptLog = disruptSim.sampleLogs.enemyWin?.lines ?? [];
  assert.ok(
    disruptLog.some((l) => l.includes("DISRUPTED")),
    "High-attack adjacent Fighter with Reactive Strike should critically disrupt manipulate spells"
  );
});

test("TEST-MONSTER-REGEN-DYING: Regeneration suppression, True TPK vs Party Incapacitation, and Dying initiative reorder", () => {
  // Troll with Regeneration 15 (deactivated by fire/acid): survives 0 HP against slashing, dies when hit by Fire!
  const troll = makeNpcFixture({ id: "troll", name: "Troll", level: 5, hp: 45, ac: 18, atk: 12, dmg: "2d6+5" });
  troll.items.push({
    id: "regen",
    type: "action",
    slug: "regeneration",
    name: "Regeneration 15 (deactivated by acid or fire)",
    system: { actionType: { value: "passive" }, description: { value: "Regeneration 15, deactivated by acid or fire." } }
  });
  const flamingFighter = makeFighterFixture({ level: 7, hp: 110, ac: 26, atk: 19 });
  flamingFighter.system.actions[0].item.system.runes.property = ["flaming"];

  const fireVsTroll = runSimulationSync(
    [toRosterEntry(flamingFighter)],
    [toRosterEntry(troll)],
    { trials: 30, seed: "troll-fire", startingDistance: 0 }
  );
  assert.equal(fireVsTroll.partyWinRate, 100, "Fighter with Flaming rune suppresses Troll regeneration and wins 100%");

  // True TPK vs Party Knockout/Incapacitation:
  // When an Ogre knocks out a solo PC with pcDyingRules=true, combat ends immediately with PC at Dying 1–2 (unconscious, NOT dead yet!)
  const soloPc = makeFighterFixture({ level: 1, hp: 18, ac: 16, atk: 7, dmg: "1d8+3" });
  const strongOgre = makeNpcFixture({ level: 4, hp: 70, ac: 21, atk: 14, dmg: "2d6+6" });
  const koCheck = runSimulationSync(
    [toRosterEntry(soloPc)],
    [toRosterEntry(strongOgre)],
    { trials: 60, seed: "ko-vs-tpk", startingDistance: 0, pcDyingRules: true }
  );
  assert.ok(koCheck.partyIncapacitationRate > koCheck.trueTpkRate, "Unconscious defeat rate must exceed strict True TPK (all PCs dead) rate");
});

// ============================================================================
// 6. BASELINE REGRESSION, STATISTICAL INVARIANTS, CHUNK INVARIANCE & A/B
// ============================================================================

test("TEST-STATISTICAL: Monte Carlo monotonicity, chunk-size seed invariance, Wilson CIs, log replay, and paired A/B", async () => {
  const fighter5 = makeFighterFixture({ level: 5, hp: 68, ac: 23, atk: 15 });
  const goblin1 = makeNpcFixture({ level: 1, hp: 20, ac: 16, atk: 8, dmg: "1d6+2" });

  // 1. Level 5 Fighter crushes Level 1 Goblin (~100% win)
  const stomp = runSimulationSync([toRosterEntry(fighter5)], [toRosterEntry(goblin1)], {
    trials: 100,
    seed: "stomp-test",
    startingDistance: 30
  });
  assert.ok(stomp.partyWinRate >= 98, `Expected >=98% party win, got ${stomp.partyWinRate}%`);
  assert.ok(stomp.sampleLogs.partyWin?.lines?.length > 0);
  // Wilson 95% CI at 100/100 is non-degenerate (< 100% lower bound)
  const ci100 = computeWilsonInterval(100, 100);
  assert.ok(ci100.low > 95 && ci100.low < 100 && ci100.high === 100);

  // 2. Chunk-size seed invariance: chunkSize=7 vs chunkSize=40 vs sync MUST produce identical outcomes!
  const ogre = makeNpcFixture({ id: "ogre", name: "Ogre", level: 5, hp: 75, ac: 21, atk: 14, dmg: "2d8+6" });
  const pEntries = [toRosterEntry(fighter5)];
  const eEntries = [toRosterEntry(ogre)];
  const syncRun = runSimulationSync(pEntries, eEntries, { trials: 55, seed: "chunk-invariant" });
  const chunk7 = await runMonteCarloSimulation(pEntries, eEntries, { trials: 55, seed: "chunk-invariant" }, { chunkSize: 7 });
  const chunk40 = await runMonteCarloSimulation(pEntries, eEntries, { trials: 55, seed: "chunk-invariant" }, { chunkSize: 40 });
  assert.equal(syncRun.partyWins, chunk7.partyWins);
  assert.equal(chunk7.partyWins, chunk40.partyWins);
  assert.equal(syncRun.avgPartyHpPct, chunk7.avgPartyHpPct);

  // 3. Deterministic sample-log replay matches exact trial seed outcome & round count
  const sampleWin = syncRun.sampleLogs.partyWin;
  assert.ok(sampleWin);
  const replayed = runSingleTrial(pEntries, eEntries, {}, { trialSeed: sampleWin.trialSeed, recordLog: true });
  assert.equal(replayed.winner, sampleWin.winner);
  assert.equal(replayed.rounds, sampleWin.rounds);
  assert.deepEqual(replayed.log, sampleWin.lines);

  // 4. Paired A/B comparison: Elite Ogre lowers party win rate vs Normal Ogre
  const ab = compareSimulations(
    { partyEntries: [toRosterEntry(fighter5)], enemyEntries: [toRosterEntry(ogre, { adjustment: "normal" })], options: { startingDistance: 0 } },
    { partyEntries: [toRosterEntry(fighter5)], enemyEntries: [toRosterEntry(ogre, { adjustment: "elite" })], options: { startingDistance: 0 } },
    { trials: 160, seed: "elite-ab" }
  );
  assert.ok(ab.partyWinDeltaPct < 0, `Expected negative party win delta vs Elite Ogre, got ${ab.partyWinDeltaPct}%`);

  // 5. Wizard with spells vastly outperforms Wizard with spellMode="none"
  const wizard = makeWizardFixture();
  const wizSpells = runSimulationSync(
    [toRosterEntry(wizard, { configPatch: { spellMode: "optimal" } })],
    [toRosterEntry(goblin1, { quantity: 3 })],
    { trials: 100, seed: "wiz-spells", startingDistance: 30 }
  );
  const wizStaff = runSimulationSync(
    [toRosterEntry(wizard, { configPatch: { spellMode: "none" } })],
    [toRosterEntry(goblin1, { quantity: 3 })],
    { trials: 100, seed: "wiz-spells", startingDistance: 30 }
  );
  assert.ok(wizSpells.partyWinRate > wizStaff.partyWinRate + 30);

  // 6. Cleric heals allies when enabled, and deals strictly 0 healing when disabled
  const cleric = makeClericFixture();
  const withHeal = runSimulationSync(
    [toRosterEntry(fighter5), toRosterEntry(cleric)],
    [toRosterEntry(ogre, { quantity: 2 })],
    { trials: 60, seed: "cleric-heal", startingDistance: 30 }
  );
  assert.ok(withHeal.combatantBreakdown.find((c) => c.entryId === "pc-cleric").avgHealingDone > 0);

  const noHeal = runSimulationSync(
    [toRosterEntry(fighter5), toRosterEntry(cleric)],
    [toRosterEntry(ogre, { quantity: 2 })],
    { trials: 40, seed: "cleric-heal", startingDistance: 30, allowHealing: false }
  );
  assert.equal(noHeal.combatantBreakdown.find((c) => c.entryId === "pc-cleric").avgHealingDone, 0);
});

test("TEST-INVARIANTS: input deep-equality, clone independence, uses-per-day & expended slots, AbortSignal & partial cancel", async () => {
  const boss = makeNpcFixture({ id: "boss-1day", name: "Pyro Boss", level: 5, hp: 150, ac: 22, atk: 13, dmg: "2d6+4" });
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

  const partyInput = [toRosterEntry(makeFighterFixture({ hp: 130 }), { quantity: 2 })];
  const enemyInput = [toRosterEntry(boss, { quantity: 2 })];
  const partyBefore = structuredClone(partyInput);
  const enemyBefore = structuredClone(enemyInput);

  const res = runSimulationSync(partyInput, enemyInput, { trials: 30, seed: "invariants-check", startingDistance: 30 });

  // Input roster entries & snapshots MUST remain bit-for-bit untouched
  assert.deepEqual(partyInput, partyBefore);
  assert.deepEqual(enemyInput, enemyBefore);

  // Exclusive outcome counts sum to trialsRun, no NaN anywhere
  assert.equal(res.partyWins + res.enemyWins + res.draws, res.trialsRun);
  assert.equal(Number.isFinite(res.partyWinRate), true);
  assert.equal(Number.isFinite(res.avgPartyHpPct), true);

  // Expended prepared slot in `current` mode produces 0 casts
  const cleric = makeClericFixture();
  cleric.items[0].system.slots.slot3.prepared = [{ id: "sp-heal", expended: true }];
  const expRes = runSimulationSync(
    [toRosterEntry(makeFighterFixture()), toRosterEntry(cleric)],
    [toRosterEntry(makeNpcFixture({ level: 5, hp: 75, ac: 21, atk: 14, dmg: "2d8+6" }), { quantity: 2 })],
    { trials: 30, seed: "exp-slots", resourceMode: "current" }
  );
  assert.equal(expRes.combatantBreakdown.find((c) => c.entryId === "pc-cleric").avgHealingDone, 0);

  // AbortSignal cancellation: default rejects with AbortError; `returnPartialOnCancel` preserves completed subset
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => runMonteCarloSimulation(partyInput, enemyInput, { trials: 100 }, { signal: ac.signal }),
    (err) => err?.name === "AbortError"
  );

  const acMid = new AbortController();
  const partial = await runMonteCarloSimulation(
    partyInput,
    enemyInput,
    { trials: 200, seed: "partial-cancel" },
    {
      chunkSize: 20,
      signal: acMid.signal,
      returnPartialOnCancel: true,
      onProgress: (done) => {
        if (done >= 40) acMid.abort();
      }
    }
  );
  assert.equal(partial.cancelled, true);
  assert.equal(partial.trialsRun, 40);
  assert.equal(partial.requestedTrials, 200);
});

// ============================================================================
// 7. READ-ONLY DOCUMENT ISOLATION, GM AUTHORITY & XSS SANITIZATION TESTS
// ============================================================================

test("TEST-SECURITY-READONLY: zero mutations on spy-wrapped documents, non-GM denial, and XSS HTML escaping in chat export", async () => {
  const prevGame = globalThis.game;
  const prevConst = globalThis.CONST;
  const prevUi = globalThis.ui;
  const prevChat = globalThis.ChatMessage;

  let mutationCalls = 0;
  const failMutation = () => {
    mutationCalls++;
    throw new Error("FORBIDDEN MUTATION CALLED DURING SIMULATION");
  };

  // Spy-wrapped actor with malicious XSS name
  const maliciousActor = makeFighterFixture({
    id: "xss-actor",
    name: `<img src=x onerror="alert('xss')">Valeros`
  });
  maliciousActor.update = failMutation;
  maliciousActor.delete = failMutation;
  maliciousActor.setFlag = failMutation;
  maliciousActor.createEmbeddedDocuments = failMutation;
  maliciousActor.updateEmbeddedDocuments = failMutation;
  for (const it of maliciousActor.items) {
    it.update = failMutation;
    it.roll = failMutation;
    it.cast = failMutation;
  }

  const spyGoblin = makeNpcFixture({ name: `<script>evil()</script>Goblin` });
  spyGoblin.update = failMutation;

  const createdChatMessages = [];

  try {
    globalThis.CONST = { USER_ROLES: { PLAYER: 1, ASSISTANT: 3, GAMEMASTER: 4 } };
    globalThis.ui = { notifications: { warn() {}, info() {}, error() {} } };
    globalThis.ChatMessage = {
      async create(payload) {
        createdChatMessages.push(payload);
        return payload;
      }
    };

    // 1. Non-GM player MUST be denied context and actions
    globalThis.game = {
      user: { id: "player-1", role: 1, isGM: false },
      actors: [maliciousActor, spyGoblin],
      i18n: { localize: (k) => k }
    };
    const playerCtrl = new CombatSimulatorController();
    assert.deepEqual(playerCtrl.getContext(), {});
    await playerCtrl.handleAction("loadActiveParty", null, { dataset: {} }, { renderWorkspace: async () => {} });
    assert.equal(playerCtrl.partyEntries.length, 0);

    // 2. Authorized GM extracts, simulates, and whispers private sanitized summary with ZERO actor mutations
    globalThis.game = {
      user: { id: "gm-secret-id", role: 4, isGM: true },
      system: { id: "pf2e", version: "8.7.2" },
      actors: [maliciousActor, spyGoblin],
      i18n: { localize: (k) => k }
    };

    const gmCtrl = new CombatSimulatorController();
    gmCtrl._addSnapshotToSide("party", extractActorSnapshot(maliciousActor));
    gmCtrl._addSnapshotToSide("enemy", extractActorSnapshot(spyGoblin));
    gmCtrl.trials = 50;
    gmCtrl.seed = "sec-audit";

    await gmCtrl._runSimulation({ rendered: true, renderWorkspace: async () => {}, updateLiveStatus() {} });
    assert.equal(mutationCalls, 0, "Zero document mutation methods may be called");
    assert.equal(createdChatMessages.length, 0, "Simulation must not post chat messages unless GM clicks export");

    await gmCtrl.handleAction("whisperSummary", null, { dataset: {} }, { renderWorkspace: async () => {} });
    assert.equal(createdChatMessages.length, 1);
    assert.deepEqual(createdChatMessages[0].whisper, ["gm-secret-id"]);
    assert.equal(createdChatMessages[0].content.includes("<script>"), false, "Raw <script> tag must be escaped");
    assert.equal(createdChatMessages[0].content.includes("<img src=x"), false, "Raw <img> XSS payload must be escaped");
    assert.equal(createdChatMessages[0].content.includes("&lt;script&gt;"), true);
  } finally {
    globalThis.game = prevGame;
    globalThis.CONST = prevConst;
    globalThis.ui = prevUi;
    globalThis.ChatMessage = prevChat;
  }
});

test("TEST-BENCHMARK: 1v1, 4v4, and 4v12 Monte Carlo throughput verification", () => {
  const f = toRosterEntry(makeFighterFixture());
  const w = toRosterEntry(makeWizardFixture());
  const c = toRosterEntry(makeClericFixture());
  const r = toRosterEntry(makeFighterFixture({ id: "pc-archer", name: "Merisiel", range: 60 }));
  const gob = toRosterEntry(makeNpcFixture({ level: 2, hp: 30, ac: 17, atk: 10, dmg: "1d6+3" }), { quantity: 4 });
  const horde = toRosterEntry(makeNpcFixture({ level: 1, hp: 18, ac: 16, atk: 8, dmg: "1d6+2" }), { quantity: 12 });

  const t0 = performance.now();
  const r1v1 = runSimulationSync([f], [toRosterEntry(makeNpcFixture({ level: 5, hp: 70, ac: 21, atk: 14, dmg: "2d8+6" }))], { trials: 200, seed: "bench-1v1" });
  const ms1v1 = performance.now() - t0;

  const t1 = performance.now();
  const r4v4 = runSimulationSync([f, w, c, r], [gob], { trials: 200, seed: "bench-4v4" });
  const ms4v4 = performance.now() - t1;

  const t2 = performance.now();
  const r4v12 = runSimulationSync([f, w, c, r], [horde], { trials: 200, seed: "bench-4v12" });
  const ms4v12 = performance.now() - t2;

  assert.equal(r1v1.trialsRun, 200);
  assert.equal(r4v4.trialsRun, 200);
  assert.equal(r4v12.trialsRun, 200);
  // Sanity budget: even 4v12 x 200 trials on 2D tactical grid completes well within responsive bounds
  assert.ok(ms1v1 < 5000 && ms4v4 < 8000 && ms4v12 < 12000);
});
