import test from "node:test";
import assert from "node:assert/strict";
import { MODULE_ID, PF2E_SPELLBOOK_BASE_CP } from "../scripts/core/constants.mjs";
import {
  buildSpellbookChatHtml,
  buildSpellbookItemData,
  buildSpellbookPlan,
  createSpellbookRow,
  filterSpellCandidates,
  formatCasterLevelRange,
  getSpellLearnCostCp,
  repriceSpellbookRows,
  rerollSingleSpellRow,
  searchManualSpells,
  suggestSpellbookTitle,
  summarizeSpellbook
} from "../scripts/models/spellbook-model.mjs";

const SAMPLE_SPELLS = [
  {
    uuid: "Compendium.pf2e.spells-srd.Item.ignition",
    name: "Ignition",
    img: "icons/magic/fire/flame.webp",
    rank: 0,
    isCantrip: true,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "primal"],
    traits: ["attack", "cantrip", "concentrate", "fire", "manipulate"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.shield",
    name: "Shield",
    img: "icons/magic/defensive/shield.webp",
    rank: 0,
    isCantrip: true,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "divine", "occult"],
    traits: ["cantrip", "concentrate", "force"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.breathe-fire",
    name: "Breathe Fire",
    img: "icons/magic/fire/cone.webp",
    rank: 1,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "primal"],
    traits: ["concentrate", "fire", "manipulate"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.heal",
    name: "Heal",
    img: "icons/magic/life/heal.webp",
    rank: 1,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["divine", "primal"],
    traits: ["healing", "manipulate", "vitality"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.floating-flame",
    name: "Floating Flame",
    img: "icons/magic/fire/sphere.webp",
    rank: 2,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "primal"],
    traits: ["concentrate", "fire", "manipulate"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.invisibility",
    name: "Invisibility",
    img: "icons/magic/perception/invis.webp",
    rank: 2,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "occult"],
    traits: ["illusion", "manipulate", "subtle"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.fireball",
    name: "Fireball",
    img: "icons/magic/fire/ball.webp",
    rank: 3,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "primal"],
    traits: ["concentrate", "fire", "manipulate"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.haste",
    name: "Haste",
    img: "icons/magic/time/haste.webp",
    rank: 3,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "occult", "primal"],
    traits: ["concentrate", "manipulate"],
    rarity: "common"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.rare-flame",
    name: "Phoenix Rebirth",
    img: "icons/magic/fire/phoenix.webp",
    rank: 4,
    isCantrip: false,
    isFocus: false,
    isRitual: false,
    traditions: ["arcane", "primal"],
    traits: ["fire", "healing"],
    rarity: "rare"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.focus-bolt",
    name: "Force Bolt",
    img: "icons/magic/force/bolt.webp",
    rank: 1,
    isCantrip: false,
    isFocus: true,
    isRitual: false,
    traditions: ["arcane"],
    traits: ["focus", "force", "wizard"],
    rarity: "uncommon"
  },
  {
    uuid: "Compendium.pf2e.spells-srd.Item.ritual-bind",
    name: "Planar Ally",
    img: "icons/magic/symbols/circle.webp",
    rank: 5,
    isCantrip: false,
    isFocus: false,
    isRitual: true,
    traditions: [],
    traits: ["ritual", "uncommon"],
    rarity: "uncommon"
  }
];

test("PF2e Learn-a-Spell pricing matches Table 4-3 across modes and rarity surcharge", () => {
  assert.equal(getSpellLearnCostCp(0, { pricingMode: "learn-full" }), 200);
  assert.equal(getSpellLearnCostCp(1, { pricingMode: "learn-full" }), 200);
  assert.equal(getSpellLearnCostCp(2, { pricingMode: "learn-full" }), 600);
  assert.equal(getSpellLearnCostCp(3, { pricingMode: "learn-full" }), 1600);
  assert.equal(getSpellLearnCostCp(4, { pricingMode: "learn-full" }), 3600);
  assert.equal(getSpellLearnCostCp(10, { pricingMode: "learn-full" }), 700000);

  // Loot resale (50% of Learn a Spell)
  assert.equal(getSpellLearnCostCp(3, { pricingMode: "loot-half" }), 800);

  // Half Scroll value (Rank 3 scroll = 30 gp = 3000 cp -> 1500 cp)
  assert.equal(getSpellLearnCostCp(3, { pricingMode: "scroll-half" }), 1500);

  // Optional rarity surcharge (+50% for rare)
  assert.equal(
    getSpellLearnCostCp(4, { pricingMode: "learn-full", rarity: "rare", applyRaritySurcharge: true }),
    5400
  );
  assert.equal(formatCasterLevelRange(1, 3), "Lvl 1–6");
  assert.equal(formatCasterLevelRange(0, 0), "Lvl 1");
});

test("filterSpellCandidates enforces rank, tradition, category, exact trait, rarity, and focus/ritual gates", () => {
  const fireArcane = filterSpellCandidates(SAMPLE_SPELLS, {
    minRank: 0,
    maxRank: 3,
    tradition: "arcane",
    category: "fire",
    allowedRarities: new Set(["common"])
  });
  assert.deepEqual(
    fireArcane.map((s) => s.name),
    ["Ignition", "Breathe Fire", "Floating Flame", "Fireball"]
  );

  // Focus & ritual excluded by default
  const withFocus = filterSpellCandidates(SAMPLE_SPELLS, {
    minRank: 1,
    maxRank: 1,
    tradition: "arcane",
    category: "all",
    allowedRarities: new Set(["common", "uncommon"]),
    includeFocus: true
  });
  assert.ok(withFocus.some((s) => s.name === "Force Bolt"));

  const withoutFocus = filterSpellCandidates(SAMPLE_SPELLS, {
    minRank: 1,
    maxRank: 1,
    tradition: "arcane",
    category: "all",
    allowedRarities: new Set(["common", "uncommon"]),
    includeFocus: false
  });
  assert.equal(withoutFocus.some((s) => s.name === "Force Bolt"), false);

  // Utility category excludes attack trait
  const utilityArcane = filterSpellCandidates(SAMPLE_SPELLS, {
    minRank: 0,
    maxRank: 2,
    tradition: "arcane",
    category: "utility",
    allowedRarities: new Set(["common"])
  });
  assert.equal(utilityArcane.some((s) => s.name === "Ignition"), false);
  assert.ok(utilityArcane.some((s) => s.name === "Shield"));

  // Exact custom trait
  const subtleOnly = filterSpellCandidates(SAMPLE_SPELLS, {
    minRank: 0,
    maxRank: 4,
    tradition: "any",
    category: "all",
    customTrait: "subtle",
    allowedRarities: new Set(["common"])
  });
  assert.deepEqual(subtleOnly.map((s) => s.name), ["Invisibility"]);
});

test("buildSpellbookPlan preserves locked rows, avoids duplicates, and rerollSingleSpellRow prefers same rank", () => {
  const candidates = filterSpellCandidates(SAMPLE_SPELLS, {
    minRank: 0,
    maxRank: 3,
    tradition: "arcane",
    category: "all",
    allowedRarities: new Set(["common"])
  });

  const plan = buildSpellbookPlan(
    candidates,
    { spellCount: 4, distribution: "even", pricingMode: "learn-full" },
    [],
    () => 0.1
  );
  assert.equal(plan.length, 4);
  assert.equal(new Set(plan.map((r) => r.uuid)).size, 4);

  // Pin a manually added spell and re-roll unlocked
  const manualSpell = createSpellbookRow(SAMPLE_SPELLS[8], { pricingMode: "learn-full" }, { locked: true, manual: true });
  const withManual = [...plan.slice(0, 3), manualSpell];
  const rerolled = buildSpellbookPlan(
    candidates,
    { spellCount: 4, distribution: "weighted", pricingMode: "learn-full" },
    withManual,
    () => 0.8
  );
  assert.ok(rerolled.some((r) => r.uuid === manualSpell.uuid && r.locked && r.manual));
  assert.equal(rerolled.length, 4);

  // Re-roll single unlocked rank 2 row prefers another rank 2 spell (Floating Flame <-> Invisibility)
  const twoRowPlan = [
    createSpellbookRow(SAMPLE_SPELLS[4], { pricingMode: "learn-full" }), // Floating Flame (rank 2)
    createSpellbookRow(SAMPLE_SPELLS[6], { pricingMode: "learn-full" }, { locked: true }) // Fireball (rank 3, locked)
  ];
  const swapped = rerollSingleSpellRow(twoRowPlan, SAMPLE_SPELLS[4].uuid, candidates, { pricingMode: "learn-full" }, () => 0.2);
  assert.ok(swapped.some((r) => r.name === "Invisibility" && r.rank === 2));
  assert.ok(swapped.some((r) => r.name === "Fireball" && r.locked));
});

test("summarizeSpellbook and repriceSpellbookRows compute totals, item level, rarity, markup, and manual override", () => {
  const rows = [
    createSpellbookRow(SAMPLE_SPELLS[0], { pricingMode: "learn-full" }), // Cantrip: 2 gp (200 cp)
    createSpellbookRow(SAMPLE_SPELLS[6], { pricingMode: "learn-full" }), // Rank 3: 16 gp (1600 cp)
    createSpellbookRow(SAMPLE_SPELLS[8], { pricingMode: "learn-full" })  // Rank 4 Rare: 36 gp (3600 cp)
  ];

  // Blank book (100 cp) + 200 + 1600 + 3600 = 5500 cp (55 gp)
  const summary = summarizeSpellbook(rows, { pricingMode: "learn-full", markupPercent: 0 });
  assert.equal(summary.activeCount, 3);
  assert.equal(summary.baseBookCp, PF2E_SPELLBOOK_BASE_CP);
  assert.equal(summary.spellsSubtotalCp, 5400);
  assert.equal(summary.finalTotalCp, 5500);
  assert.equal(summary.finalTotalLabel, "55 gp");
  assert.equal(summary.derivedLevel, 7); // Rank 4 -> Item Level 7
  assert.equal(summary.derivedRarity, "rare");

  // With +10% markup: 5500 * 1.1 = 6050 cp (60 gp 5 sp)
  const markedUp = summarizeSpellbook(rows, { pricingMode: "learn-full", markupPercent: 10 });
  assert.equal(markedUp.finalTotalCp, 6050);
  assert.equal(markedUp.finalTotalLabel, "60 gp 5 sp");

  // Manual override in gp
  const custom = summarizeSpellbook(rows, { pricingMode: "learn-full", manualPriceGp: "42.5" });
  assert.equal(custom.finalTotalCp, 4250);
  assert.equal(custom.finalTotalLabel, "42 gp 5 sp");
  assert.equal(custom.isManualPrice, true);

  // Repricing to loot-half updates row prices cleanly
  const halfRows = repriceSpellbookRows(rows, { pricingMode: "loot-half" });
  const halfSummary = summarizeSpellbook(halfRows, { pricingMode: "loot-half" });
  assert.equal(halfSummary.spellsSubtotalCp, 2700);
  assert.equal(halfSummary.finalTotalCp, 2800);
});

test("searchManualSpells searches full compendium and excludes already-added UUIDs", () => {
  const hits = searchManualSpells(SAMPLE_SPELLS, {
    query: "fire",
    excludeUuids: new Set([SAMPLE_SPELLS[6].uuid])
  });
  assert.equal(hits.some((s) => s.name === "Fireball"), false);
  assert.ok(hits.some((s) => s.name === "Breathe Fire"));
  assert.ok(hits.some((s) => s.name === "Ignition"));
});

test("buildSpellbookItemData and buildSpellbookChatHtml produce native PF2e equipment payload and safe UUID links", () => {
  const rows = [
    createSpellbookRow(SAMPLE_SPELLS[0], { pricingMode: "learn-full" }),
    createSpellbookRow(SAMPLE_SPELLS[6], { pricingMode: "learn-full" })
  ];
  const config = { tradition: "arcane", category: "fire", pricingMode: "learn-full", markupPercent: 0 };
  const summary = summarizeSpellbook(rows, config);
  const suggested = suggestSpellbookTitle(config, summary);
  assert.match(suggested, /Arcane Spellbook/);

  const item = buildSpellbookItemData({
    title: 'Pyromancer\'s <Script> Tome',
    rows,
    summary,
    config
  });

  assert.equal(item.type, "equipment");
  assert.equal(item.system.level.value, 5); // Rank 3 -> Level 5
  assert.equal(item.system.bulk.value, "L");
  assert.deepEqual(item.system.price.value, { pp: 0, gp: 19, sp: 0, cp: 0 }); // 1 + 2 + 16 = 19 gp
  assert.deepEqual(item.system.traits.value, ["arcane"]);
  assert.match(item.system.description.value, /@UUID\[Compendium\.pf2e\.spells-srd\.Item\.fireball\]\{Fireball\}/);
  assert.equal(item.flags[MODULE_ID].spellbook.spellCount, 2);

  const chatHtml = buildSpellbookChatHtml({
    title: 'Pyromancer\'s <Script> Tome',
    rows,
    summary,
    config
  });
  assert.equal(chatHtml.includes("<Script>"), false);
  assert.ok(chatHtml.includes("&lt;Script&gt;"));
  assert.match(chatHtml, /@UUID\[Compendium\.pf2e\.spells-srd\.Item\.fireball\]\{Fireball\}/);
  assert.match(chatHtml, /19 gp/);
});
