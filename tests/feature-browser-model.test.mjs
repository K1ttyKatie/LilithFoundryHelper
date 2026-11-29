import test from "node:test";
import assert from "node:assert/strict";
import {
  deduplicateTargetNpcs,
  filterAndSortFeatures,
  npcHasFeature,
  prepareFeatureForNpc,
  resolveNpcFallbackDC
} from "../scripts/models/feature-browser-model.mjs";

const FEATURES = [
  { uuid: "f1", name: "Reactive Strike", type: "action", category: "defensive", level: 1, actionKey: "reaction", rarity: "common", traits: ["fighter"], prereqs: [], hasRules: false, sourceId: "pf2e.actions" },
  { uuid: "f2", name: "Sudden Charge", type: "feat", category: "class", level: 1, actionKey: "2", rarity: "common", traits: ["fighter", "flourish", "open"], prereqs: [], hasRules: true, sourceId: "pf2e.feats" },
  { uuid: "f3", name: "Whirlwind Strike", type: "feat", category: "class", level: 14, actionKey: "3", rarity: "uncommon", traits: ["fighter", "flourish"], prereqs: ["Expert"], hasRules: true, sourceId: "pf2e.feats" }
];

test("filterAndSortFeatures handles AND/OR traits, level range, and onlyAutomated", () => {
  const andRes = filterAndSortFeatures(FEATURES, { traits: ["fighter", "open"], traitMode: "AND", minLevel: 0, maxLevel: 20 });
  assert.deepEqual(andRes.map((f) => f.uuid), ["f2"]);

  const orRes = filterAndSortFeatures(FEATURES, { traits: ["open", "flourish"], traitMode: "OR", onlyAutomated: true, minLevel: 0, maxLevel: 20 });
  assert.deepEqual(orRes.map((f) => f.uuid), ["f2", "f3"]);
});

test("resolveNpcFallbackDC supports PF2e DC by level, difficulty adjustments, and custom override", () => {
  assert.equal(resolveNpcFallbackDC(5, { dcAdjustment: "standard" }), 20);
  assert.equal(resolveNpcFallbackDC(5, { dcAdjustment: "hard" }), 22);
  assert.equal(resolveNpcFallbackDC(5, { dcAdjustment: "easy" }), 18);
  assert.equal(resolveNpcFallbackDC(5, { dcAdjustment: "standard", customDC: 27 }), 27);
});

test("prepareFeatureForNpc converts feat to NPC action and replaces Class DC references", () => {
  const featObj = {
    _id: "orig123",
    name: "Stunning Fist",
    type: "feat",
    system: {
      level: { value: 2 },
      actionType: { value: "passive" },
      actions: { value: null },
      prerequisites: { value: [{ value: "Flurry of Blows" }] },
      description: { value: "Attempt @Check[fortitude|against:class-spell] or DC @actor.attributes.classDC.value." },
      rules: [{ key: "Note", text: "DC @actor.attributes.classOrSpellDC.value" }]
    }
  };

  const res = prepareFeatureForNpc(featObj, 6, {
    convertFeatToAction: true,
    npcActionCategory: "offensive",
    scaleClassDC: true,
    dcAdjustment: "hard"
  });

  assert.equal(res.resolvedDC, 24); // Level 6 base DC 22 + Hard (+2) = 24
  assert.equal(res.convertedToAction, true);
  assert.equal(res.itemData._id, undefined);
  assert.equal(res.itemData.type, "action");
  assert.equal(res.itemData.system.category, "offensive");
  assert.equal(res.itemData.system.level, undefined);
  assert.equal(res.dcReplacements, 3);
  assert.ok(res.itemData.system.description.value.includes("dc:24"));
  assert.ok(res.itemData.system.description.value.includes("DC 24"));
  assert.equal(res.itemData.system.rules[0].text, "DC 24");
});

test("deduplicateTargetNpcs and npcHasFeature prevent duplicate additions", () => {
  const npcA = { id: "a", uuid: "Actor.a", type: "npc", name: "Orc" };
  const pc = { id: "p", uuid: "Actor.p", type: "character", name: "Hero" };
  assert.equal(deduplicateTargetNpcs([npcA, npcA, pc]).length, 1);
  assert.equal(npcHasFeature([{ name: "Reactive Strike", system: { slug: "reactive-strike" } }], "reactive strike"), true);
  assert.equal(npcHasFeature([{ name: "Attack of Opportunity", system: { slug: "reactive-strike" } }], "Other", "reactive-strike"), true);
});
