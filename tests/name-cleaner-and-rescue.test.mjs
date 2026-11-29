import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLongestFirstRegexList,
  buildNameCleanerPreview,
  cleanNameWithRules,
  replaceTextNodesInHtml,
  validateCustomRegex
} from "../scripts/models/name-cleaner-model.mjs";
import {
  getTokenSourceUuid,
  resolveRescueCandidate,
  searchManualRescueCandidates,
  stripTokenNumericSuffix
} from "../scripts/models/rescue-model.mjs";

test("name cleaner rules, custom regex validation, and HTML-safe replacement", () => {
  assert.equal(cleanNameWithRules("Goblin%20Scout_token"), "Goblin Scout");
  assert.equal(cleanNameWithRules("dark_knight_v2", { replaceUnderscores: true, titleCase: true, customPattern: "\\s+v\\d+$", customReplacement: "" }), "Dark Knight");
  assert.equal(validateCustomRegex("[invalid").ok, false);

  const preview = buildNameCleanerPreview([
    { id: "1", name: "Goblin_Boss_token" },
    { id: "2", name: "Goblin" }
  ]);
  assert.equal(preview.length, 1);

  const regexList = buildLongestFirstRegexList([
    { oldName: "Goblin", newName: "Gobby", included: true },
    { oldName: "Goblin_Boss_token", newName: "Goblin Boss", included: true }
  ]);
  assert.equal(regexList[0].oldName, "Goblin_Boss_token");

  const html = `<p>Fight <img src="Goblin_Boss_token.png" /> Goblin_Boss_token now!</p>`;
  const replaced = replaceTextNodesInHtml(html, regexList);
  assert.ok(replaced.includes(`src="Goblin_Boss_token.png"`));
  assert.ok(replaced.includes("Goblin Boss now!"));
});

test("rescue model prioritizes source UUID, then world name, then compendium name, and supports manual search", () => {
  assert.equal(stripTokenNumericSuffix("Goblin Warrior (2)"), "Goblin Warrior");
  assert.equal(stripTokenNumericSuffix("Goblin Warrior #12"), "Goblin Warrior");
  assert.equal(getTokenSourceUuid({ _stats: { compendiumSource: "Compendium.pf2e.b.Actor.1" } }), "Compendium.pf2e.b.Actor.1");

  const worldActors = [{ id: "w1", uuid: "Actor.w1", name: "Goblin Warrior", sourceUuid: "Compendium.pf2e.b.Actor.1" }];
  const compEntries = [{ id: "c2", packCollection: "pf2e.b", uuid: "Compendium.pf2e.b.Actor.2", name: "Orc Brute", sourceLabel: "Bestiary" }];

  const hit1 = resolveRescueCandidate({ name: "Wrong Name", sourceUuid: "Compendium.pf2e.b.Actor.1" }, worldActors, compEntries);
  assert.equal(hit1.strategy, "world-source-uuid");
  assert.equal(hit1.match.actorId, "w1");

  const hit2 = resolveRescueCandidate({ name: "Orc Brute (3)", sourceUuid: null }, worldActors, compEntries);
  assert.equal(hit2.strategy, "compendium-name-stripped");
  assert.equal(hit2.match.entryId, "c2");

  const manual = searchManualRescueCandidates("orc", worldActors, compEntries);
  assert.equal(manual.length, 1);
  assert.equal(manual[0].name, "Orc Brute");
});
