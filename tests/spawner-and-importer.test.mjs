import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSpawnerPlan,
  computeSpawnerLayout,
  swapSpawnerSlot
} from "../scripts/models/spawner-model.mjs";
import {
  buildImporterPreview,
  computeImporterPlacement,
  deriveActorNameFromPath,
  filterImageFiles,
  normalizeFoundryDataPath
} from "../scripts/models/importer-model.mjs";

const POOL = [
  { id: "a1", name: "Skeleton", img: "s.webp" },
  { id: "a2", name: "Zombie", img: "z.webp" },
  { id: "a3", name: "Ghoul", img: "g.webp" }
];

test("spawner plan caps unique requests, preserves locked slots, and swaps slots", () => {
  const plan = buildSpawnerPlan(POOL, { amount: 5, allowDuplicates: false }, [], () => 0.1);
  assert.equal(plan.slots.length, 3);
  assert.equal(plan.warning, "capped-to-pool");

  plan.slots[0].locked = true;
  const lockedId = plan.slots[0].actorId;
  const rerolled = buildSpawnerPlan(POOL, { amount: 3, allowDuplicates: false }, plan.slots, () => 0.9);
  assert.equal(rerolled.slots[0].actorId, lockedId);

  const swapped = swapSpawnerSlot(rerolled.slots, 1, POOL[2]);
  assert.equal(swapped[1].actorId, "a3");

  const layout = computeSpawnerLayout(swapped, { anchorX: 500, anchorY: 500, gridSize: 100, pattern: "grid" });
  assert.equal(layout.placements.length, 3);
  assert.equal(layout.svgTokens.length, 3);
});

test("importer normalizes paths, filters images, cleans names, detects duplicates, and computes placement", () => {
  assert.equal(normalizeFoundryDataPath("C:\\Users\\Lilith\\FoundryVTT\\Data\\worlds\\pf2e\\tokens\\"), "worlds/pf2e/tokens");
  assert.deepEqual(filterImageFiles(["a.webp", "b.PNG", "notes.txt", "c.svg"]), ["a.webp", "b.PNG", "c.svg"]);
  assert.equal(
    deriveActorNameFromPath("tokens/goblin%20archer_token.webp", { decodeUri: true, stripTokenSuffix: true, replaceUnderscores: true, titleCase: true }),
    "Goblin Archer"
  );

  const preview = buildImporterPreview(
    ["tokens/orc_token.webp", "tokens/orc.png"],
    { decodeUri: true, stripTokenSuffix: true, replaceUnderscores: true },
    new Set(["orc"])
  );
  assert.equal(preview[0].duplicateInBatch, true);
  assert.equal(preview[0].existsInFolder, true);

  const placement = computeImporterPlacement(4, { x: 0, y: 0, width: 1000, height: 1000 }, 100);
  assert.equal(placement.positions.length, 4);
  assert.equal(placement.svgPoints.length, 4);
});
