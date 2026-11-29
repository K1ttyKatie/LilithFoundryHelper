import test from "node:test";
import assert from "node:assert/strict";
import {
  buildScaledItemUpdates,
  buildScalerPlan,
  clampNpcLevel,
  computeNpcScaleProjection,
  scaleDamageFormula,
  scaleDescriptionDCs,
  updateScalerRowLevel
} from "../scripts/models/scaler-model.mjs";

const SAMPLE_NPC = {
  id: "npc1",
  name: "Goblin Warrior",
  img: "goblin.webp",
  adjustment: null,
  unlinkedTokenCount: 2,
  sourceSystem: {
    details: { level: { value: 1 } },
    attributes: { hp: { max: 20 }, ac: { value: 16 } },
    saves: { fortitude: { value: 7 }, reflex: { value: 9 }, will: { value: 5 } },
    perception: { mod: 6 },
    skills: { stealth: { base: 7 } }
  }
};

test("clampNpcLevel bounds to -1..24", () => {
  assert.equal(clampNpcLevel(-5), -1);
  assert.equal(clampNpcLevel(30), 24);
  assert.equal(clampNpcLevel(7), 7);
});

test("scaleDamageFormula and scaleDescriptionDCs adjust correctly", () => {
  assert.equal(scaleDamageFormula("1d6+3", 1, 5), "2d6+7");
  assert.equal(scaleDamageFormula("2d8+4", 5, 1), "1d8");
  assert.equal(scaleDescriptionDCs("Roll @Check[fortitude|dc:16] or DC 18.", 4), "Roll @Check[fortitude|dc:20] or DC 22.");
});

test("computeNpcScaleProjection and buildScaledItemUpdates scale all stats and items", () => {
  const proj = computeNpcScaleProjection(SAMPLE_NPC, 5);
  assert.equal(proj.oldLvl, 1);
  assert.equal(proj.newLvl, 5);
  assert.equal(proj.newMaxHp, 75);
  assert.equal(proj.newAc, 22);
  assert.equal(proj.actorUpdate["system.skills.stealth.base"], 13);

  const items = [
    { id: "i1", type: "melee", system: { bonus: { value: 8 }, damageRolls: { a: { damage: "1d6+3" } } } },
    { id: "i2", type: "lore", system: { mod: { value: 6 } } },
    { id: "i3", type: "spellcastingEntry", system: { spelldc: { value: 8, dc: 16 } } },
    { id: "i4", type: "action", system: { description: { value: "DC 16 reflex" } } }
  ];
  const updates = buildScaledItemUpdates(items, 1, 5, proj.deltas);
  assert.equal(updates.length, 4);
  assert.equal(updates[0]["system.bonus.value"], 14);
  assert.equal(updates[0]["system.damageRolls"].a.damage, "2d6+7");
  assert.equal(updates[2]["system.spelldc.dc"], 22);
  assert.equal(updates[3]["system.description.value"], "DC 22 reflex");
});

test("buildScalerPlan preserves locked rows and updateScalerRowLevel overrides cleanly", () => {
  const plan = buildScalerPlan([SAMPLE_NPC], { mode: "absolute", minVal: 3, maxVal: 6 }, [], () => 0);
  assert.equal(plan[0].newLvl, 3);
  plan[0].locked = true;

  const rerolled = buildScalerPlan([SAMPLE_NPC], { mode: "absolute", minVal: 8, maxVal: 10 }, plan, () => 0.99);
  assert.equal(rerolled[0].newLvl, 3);

  const overridden = updateScalerRowLevel(rerolled, SAMPLE_NPC, "npc1", 10);
  assert.equal(overridden[0].newLvl, 10);
  assert.equal(overridden[0].newMaxHp, 175);
});
