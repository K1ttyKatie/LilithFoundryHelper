import test from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_SHOP_PRESETS } from "../scripts/core/constants.mjs";
import {
  buildShopStockPlan,
  copperToPriceObject,
  filterShopCandidates,
  formatCopperPrice,
  getPriceInCopper,
  rerollSingleShopRow,
  summarizeShopPlan
} from "../scripts/models/shop-model.mjs";

const SAMPLE_ITEMS = [
  { uuid: "Compendium.pf2e.eq.1", name: "Longsword", type: "weapon", level: 0, rarity: "common", traits: [], price: { value: { gp: 1 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.2", name: "Healing Potion (Minor)", type: "consumable", level: 1, rarity: "common", traits: ["healing", "potion", "magical"], price: { value: { gp: 4 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.3", name: "Alchemist's Fire (Lesser)", type: "consumable", level: 1, rarity: "common", traits: ["alchemical", "bomb"], price: { value: { gp: 3 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.4", name: "Rope (50 ft)", type: "equipment", level: 0, rarity: "common", traits: [], price: { value: { sp: 5 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.5", name: "Free Sample", type: "equipment", level: 0, rarity: "common", traits: [], price: { value: { gp: 0 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.6", name: "Rare Dagger", type: "weapon", level: 2, rarity: "rare", traits: [], price: { value: { gp: 20 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.7", name: "Steel Shield", type: "shield", level: 0, rarity: "common", traits: [], price: { value: { gp: 2 }, per: 1 } },
  { uuid: "Compendium.pf2e.eq.8", name: "Leather Armor", type: "armor", level: 0, rarity: "common", traits: [], price: { value: { gp: 2 }, per: 1 } }
];

test("copper price math and formatting", () => {
  assert.equal(getPriceInCopper({ value: { pp: 1, gp: 2, sp: 3, cp: 4 } }), 1234);
  assert.deepEqual(copperToPriceObject(1234), { pp: 0, gp: 12, sp: 3, cp: 4 });
  assert.equal(formatCopperPrice(450), "4 gp 5 sp");
  assert.equal(formatCopperPrice(5), "5 cp");
});

test("filterShopCandidates respects specialization traits, rarity, level, and positive price", () => {
  const general = BUILTIN_SHOP_PRESETS.find((p) => p.id === "general");
  const generalHits = filterShopCandidates(SAMPLE_ITEMS, general, {
    minLevel: 0,
    maxLevel: 4,
    allowedRarities: new Set(["common"])
  });
  assert.deepEqual(generalHits.map((i) => i.name), ["Rope (50 ft)"]);

  const blacksmith = BUILTIN_SHOP_PRESETS.find((p) => p.id === "blacksmith");
  const smithHits = filterShopCandidates(SAMPLE_ITEMS, blacksmith, {
    minLevel: 0,
    maxLevel: 2,
    allowedRarities: new Set(["common", "rare"])
  });
  assert.equal(smithHits.length, 4);
});

test("buildShopStockPlan preserves locked rows and rerollSingleShopRow replaces only unlocked target", () => {
  const blacksmith = BUILTIN_SHOP_PRESETS.find((p) => p.id === "blacksmith");
  const candidates = filterShopCandidates(SAMPLE_ITEMS, blacksmith, {
    minLevel: 0,
    maxLevel: 2,
    allowedRarities: new Set(["common", "rare"])
  });

  const initial = buildShopStockPlan(candidates, { itemCount: 2, markupPercent: 20, randomQuantities: false }, [], () => 0.1);
  assert.equal(initial.length, 2);
  initial[0].locked = true;
  const lockedUuid = initial[0].uuid;

  const rerolled = buildShopStockPlan(candidates, { itemCount: 2, markupPercent: 20, randomQuantities: false }, initial, () => 0.9);
  assert.equal(rerolled[0].uuid, lockedUuid);
  assert.equal(rerolled[0].locked, true);
  assert.equal(new Set(rerolled.map((r) => r.uuid)).size, 2);

  const singleReroll = rerollSingleShopRow(rerolled, rerolled[1].uuid, candidates, { markupPercent: 20, randomQuantities: false }, () => 0.5);
  assert.equal(singleReroll[0].uuid, lockedUuid);
  assert.notEqual(singleReroll[1].uuid, rerolled[1].uuid);

  const summary = summarizeShopPlan(singleReroll);
  assert.equal(summary.activeCount, 2);
  assert.equal(summary.lockedCount, 1);
  assert.ok(summary.totalCp > 0);
});
