/**
 * Pure domain model for Broken Token Rescue (Search & Rescue).
 */

/**
 * Extract compendium source UUID from Foundry v13/v14 _stats or legacy flags.
 */
export function getTokenSourceUuid(tokenDoc) {
  return (
    tokenDoc?._stats?.compendiumSource ||
    tokenDoc?.delta?._stats?.compendiumSource ||
    tokenDoc?.flags?.core?.sourceId ||
    tokenDoc?.flags?.compendiumSource ||
    null
  );
}

/**
 * Strip common numeric/parenthetical suffixes like "Goblin Warrior (2)" or "Goblin Warrior #3".
 */
export function stripTokenNumericSuffix(name) {
  return String(name ?? "")
    .replace(/\s*\(\d+\)\s*$/, "")
    .replace(/\s+#?\d+\s*$/, "")
    .trim();
}

/**
 * Resolve the best match candidate for a broken token from world actors and compendium index entries.
 * Returns `{ status, strategy, confidence, match }` where status is "matched" | "unmatched".
 */
export function resolveRescueCandidate(tokenInfo, worldActors, compendiumEntries) {
  const sourceUuid = tokenInfo.sourceUuid;
  const rawName = String(tokenInfo.name ?? "").trim();
  const baseName = stripTokenNumericSuffix(rawName);

  // Strategy 1: Exact World Actor by compendiumSource UUID
  if (sourceUuid && !sourceUuid.startsWith("Actor.")) {
    const worldBySource = worldActors.find(
      (a) => a.sourceUuid === sourceUuid
    );
    if (worldBySource) {
      return {
        status: "matched",
        strategy: "world-source-uuid",
        confidence: "high",
        match: {
          origin: "world",
          actorId: worldBySource.id,
          uuid: worldBySource.uuid,
          name: worldBySource.name,
          img: worldBySource.img || "icons/svg/mystery-man.svg",
          sourceLabel: "World Actor (Source Match)"
        }
      };
    }

    // Strategy 2: Compendium Entry by UUID
    const compByUuid = compendiumEntries.find((e) => e.uuid === sourceUuid);
    if (compByUuid) {
      return {
        status: "matched",
        strategy: "compendium-uuid",
        confidence: "high",
        match: {
          origin: "compendium",
          packCollection: compByUuid.packCollection,
          entryId: compByUuid.id,
          uuid: compByUuid.uuid,
          name: compByUuid.name,
          img: compByUuid.img || "icons/svg/mystery-man.svg",
          sourceLabel: compByUuid.sourceLabel
        }
      };
    }
  }

  // Strategy 3: World Actor by exact or stripped name
  const exactWorld = worldActors.find((a) => a.name === rawName);
  if (exactWorld) {
    return {
      status: "matched",
      strategy: "world-name-exact",
      confidence: "medium",
      match: {
        origin: "world",
        actorId: exactWorld.id,
        uuid: exactWorld.uuid,
        name: exactWorld.name,
        img: exactWorld.img || "icons/svg/mystery-man.svg",
        sourceLabel: "World Actor (Name Match)"
      }
    };
  }
  if (baseName && baseName !== rawName) {
    const strippedWorld = worldActors.find((a) => a.name === baseName);
    if (strippedWorld) {
      return {
        status: "matched",
        strategy: "world-name-stripped",
        confidence: "medium",
        match: {
          origin: "world",
          actorId: strippedWorld.id,
          uuid: strippedWorld.uuid,
          name: strippedWorld.name,
          img: strippedWorld.img || "icons/svg/mystery-man.svg",
          sourceLabel: "World Actor (Base Name)"
        }
      };
    }
  }

  // Strategy 4: Compendium Entry by exact or stripped name
  const candidates = baseName && baseName !== rawName ? [rawName, baseName] : [rawName];
  for (const cand of candidates) {
    const compMatch = compendiumEntries.find((e) => e.name === cand);
    if (compMatch) {
      return {
        status: "matched",
        strategy: cand === rawName ? "compendium-name-exact" : "compendium-name-stripped",
        confidence: "medium",
        match: {
          origin: "compendium",
          packCollection: compMatch.packCollection,
          entryId: compMatch.id,
          uuid: compMatch.uuid,
          name: compMatch.name,
          img: compMatch.img || "icons/svg/mystery-man.svg",
          sourceLabel: compMatch.sourceLabel
        }
      };
    }
  }

  return {
    status: "unmatched",
    strategy: "none",
    confidence: "none",
    match: null
  };
}

/**
 * Search available World + Compendium actors for manual override picking.
 */
export function searchManualRescueCandidates(query, worldActors, compendiumEntries, limit = 25) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return [];
  const results = [];

  for (const a of worldActors) {
    if (a.name.toLowerCase().includes(q)) {
      results.push({
        origin: "world",
        actorId: a.id,
        uuid: a.uuid,
        name: a.name,
        img: a.img || "icons/svg/mystery-man.svg",
        sourceLabel: "World Actor"
      });
    }
  }
  for (const e of compendiumEntries) {
    if (e.name.toLowerCase().includes(q)) {
      results.push({
        origin: "compendium",
        packCollection: e.packCollection,
        entryId: e.id,
        uuid: e.uuid,
        name: e.name,
        img: e.img || "icons/svg/mystery-man.svg",
        sourceLabel: e.sourceLabel
      });
    }
    if (results.length >= limit) break;
  }
  return results.slice(0, limit);
}
