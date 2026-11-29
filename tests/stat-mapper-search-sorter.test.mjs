import test from "node:test";
import assert from "node:assert/strict";
import {
  annotateExistingInFolder,
  filterAndSortActorResults,
  matchesDeepActor,
  matchesIndexEntry
} from "../scripts/models/actor-search-model.mjs";
import { buildFolderOptions, collectFolderIds } from "../scripts/models/folder-utils.mjs";
import { buildRootSorterPreview } from "../scripts/models/root-sorter-model.mjs";
import {
  planFolderStatMapTargets,
  planTokenStatMapTargets,
  sortItemsParentFirst
} from "../scripts/models/stat-mapper-model.mjs";

test("folder tree helpers collect subfolders and build path labels", () => {
  const folders = [
    { id: "f1", name: "Monsters", folder: null },
    { id: "f2", name: "Undead", folder: { id: "f1" } },
    { id: "f3", name: "NPCs", folder: null }
  ];
  assert.deepEqual([...collectFolderIds("f1", folders, true)], ["f1", "f2"]);
  assert.deepEqual([...collectFolderIds("f1", folders, false)], ["f1"]);
  const opts = buildFolderOptions(folders);
  assert.equal(opts.find((o) => o.id === "f2").pathLabel, "Monsters / Undead");
});

test("stat mapper sorts parent items first, deduplicates base actors, and blocks self-mapping", () => {
  const sorted = sortItemsParentFirst([
    { _id: "1", type: "spell" },
    { _id: "2", type: "backpack" },
    { _id: "3", type: "spellcastingEntry" }
  ]);
  assert.deepEqual(sorted.map((i) => i.type), ["spellcastingEntry", "backpack", "spell"]);

  const source = { id: "src", name: "Lich", type: "npc" };
  const tokenRows = planTokenStatMapTargets(
    [
      { id: "t1", name: "Guard 1", actorId: "a1", actorLink: true, actor: { id: "a1", type: "npc" }, baseActorId: "a1", baseActorName: "Guard" },
      { id: "t2", name: "Guard 2", actorId: "a1", actorLink: true, actor: { id: "a1", type: "npc" }, baseActorId: "a1", baseActorName: "Guard" }
    ],
    source,
    { updateBaseActor: true }
  );
  assert.equal(tokenRows.length, 1);

  const folderRows = planFolderStatMapTargets(
    [{ id: "src", name: "Lich", type: "npc" }, { id: "a2", name: "Bandit", type: "npc" }],
    source
  );
  assert.equal(folderRows[0].disabled, true);
  assert.equal(folderRows[1].included, true);
});

test("actor search and root sorter pure models", () => {
  assert.equal(matchesIndexEntry({ name: "Red Dragon", traits: ["fire", "dragon"] }, "fire"), true);
  assert.equal(matchesDeepActor({ items: [{ name: "Breath Weapon", system: { description: { value: "Cone of acid" } } }], system: {} }, "acid"), true);

  const sorted = filterAndSortActorResults(
    [{ name: "B", level: 5 }, { name: "A", level: 2 }],
    { minLevel: 1, maxLevel: 10, sortBy: "level-asc" }
  );
  assert.deepEqual(sorted.map((x) => x.name), ["A", "B"]);
  assert.equal(annotateExistingInFolder(sorted, new Set(["a"]))[0].existsInTarget, true);

  const loose = buildRootSorterPreview([
    { id: "1", name: "Zebra", folder: null },
    { id: "2", name: "Alpha", folder: null },
    { id: "3", name: "Sorted", folder: { id: "f1" } }
  ]);
  assert.deepEqual(loose.map((d) => d.name), ["Alpha", "Zebra"]);
});
