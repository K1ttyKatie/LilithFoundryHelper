/**
 * Pure domain model for PF2e NPC Feature & Ability Browser (ActorFeatureAdditions).
 */
import { PF2E_DC_ADJUSTMENTS, PF2E_DC_BY_LEVEL } from "../core/constants.mjs";

export function filterAndSortFeatures(allItems, filters) {
  const f = filters ?? {};
  const query = String(f.search ?? "").trim().toLowerCase();
  const minLevel = Number(f.minLevel ?? 0);
  const maxLevel = Number(f.maxLevel ?? 25);
  const traits = Array.isArray(f.traits) ? f.traits : [];
  const traitMode = f.traitMode === "OR" ? "OR" : "AND";

  const results = (allItems ?? []).filter((item) => {
    if (f.type && f.type !== "all" && item.type !== f.type) return false;
    if (f.category && f.category !== "all" && item.category !== f.category) return false;
    if (f.actionCost && f.actionCost !== "all" && item.actionKey !== f.actionCost) return false;
    if (f.rarity && f.rarity !== "all" && item.rarity !== f.rarity) return false;
    if (f.source && f.source !== "all" && item.sourceId !== f.source) return false;
    if (item.level < minLevel || item.level > maxLevel) return false;
    if (f.onlyAutomated && !item.hasRules) return false;

    if (traits.length > 0) {
      if (traitMode === "AND") {
        if (!traits.every((t) => item.traits.includes(t))) return false;
      } else if (!traits.some((t) => item.traits.includes(t))) {
        return false;
      }
    }

    if (query) {
      const nameMatch = String(item.name ?? "").toLowerCase().includes(query);
      const traitMatch = item.traits.some((t) => t.includes(query));
      const prereqMatch = (item.prereqs ?? []).some((p) => String(p).toLowerCase().includes(query));
      if (!nameMatch && !traitMatch && !prereqMatch) return false;
    }

    return true;
  });

  results.sort((a, b) => {
    switch (f.sortBy) {
      case "level-desc":
        return b.level - a.level || a.name.localeCompare(b.name);
      case "name-asc":
        return a.name.localeCompare(b.name);
      case "name-desc":
        return b.name.localeCompare(a.name);
      case "level-asc":
      default:
        return a.level - b.level || a.name.localeCompare(b.name);
    }
  });

  return results;
}

/**
 * Compute the PF2e NPC fallback DC for a given NPC level, difficulty adjustment, or custom DC override.
 */
export function resolveNpcFallbackDC(npcLevel, { dcAdjustment = "standard", customDC = null } = {}) {
  if (customDC !== null && customDC !== "" && Number.isFinite(Number(customDC))) {
    return Math.max(5, Math.round(Number(customDC)));
  }
  const clampedLvl = Math.min(Math.max(Math.round(Number(npcLevel ?? 0)), -1), 25);
  const baseDC = PF2E_DC_BY_LEVEL[String(clampedLvl)] ?? (14 + clampedLvl);
  const delta = PF2E_DC_ADJUSTMENTS[dcAdjustment]?.delta ?? 0;
  return Math.max(5, baseDC + delta);
}

/**
 * Replace player Class DC references in descriptions and Rule Elements with an NPC's resolved DC.
 */
export function replaceClassDCReferences(str, fallbackDC) {
  if (typeof str !== "string") return { text: str, replacements: 0 };
  let replacements = 0;
  const patterns = [
    [/@actor\.attributes\.classOrSpellDC\.value/g, String(fallbackDC)],
    [/@actor\.attributes\.classDC\.value/g, String(fallbackDC)],
    [/@actor\.system\.attributes\.classDC\.value/g, String(fallbackDC)],
    [/against:class-spell/g, `dc:${fallbackDC}`],
    [/against:class\b/g, `dc:${fallbackDC}`]
  ];

  let text = str;
  for (const [regex, replacement] of patterns) {
    text = text.replace(regex, () => {
      replacements++;
      return replacement;
    });
  }
  return { text, replacements };
}

/**
 * Transform a cloned source item object for embedding on a target PF2e NPC.
 * Returns `{ itemData, dcReplacements, convertedToAction, resolvedDC }`.
 */
export function prepareFeatureForNpc(sourceItemObj, npcLevel, options = {}) {
  const {
    convertFeatToAction = true,
    npcActionCategory = "offensive",
    scaleClassDC = true,
    dcAdjustment = "standard",
    customDC = null
  } = options;

  const data = structuredClone(sourceItemObj);
  delete data._id;
  let dcReplacements = 0;
  const resolvedDC = resolveNpcFallbackDC(npcLevel, { dcAdjustment, customDC });

  if (scaleClassDC) {
    if (data.system?.description?.value) {
      const res = replaceClassDCReferences(data.system.description.value, resolvedDC);
      data.system.description.value = res.text;
      dcReplacements += res.replacements;
    }
    if (Array.isArray(data.system?.rules) && data.system.rules.length > 0) {
      const serialized = JSON.stringify(data.system.rules);
      const res = replaceClassDCReferences(serialized, resolvedDC);
      if (res.replacements > 0) {
        data.system.rules = JSON.parse(res.text);
        dcReplacements += res.replacements;
      }
    }
  }

  let convertedToAction = false;
  if (convertFeatToAction && data.type === "feat") {
    const actionType = data.system?.actionType?.value ?? "passive";
    const actionsCount = data.system?.actions?.value ?? null;

    data.type = "action";
    data.system.actionType = { value: actionType };
    data.system.actions = { value: actionsCount };
    data.system.category = npcActionCategory;
    delete data.system.level;
    delete data.system.prerequisites;
    delete data.system.onlyLevel1;
    delete data.system.maxTakable;
    convertedToAction = true;
  }

  return { itemData: data, dcReplacements, convertedToAction, resolvedDC };
}

/**
 * Deduplicate target NPCs (prevents double-adding when multiple linked tokens of the same NPC are selected)
 * and detect whether each NPC already owns a feature with the same name or slug.
 */
export function deduplicateTargetNpcs(npcs) {
  const seen = new Set();
  const unique = [];
  for (const npc of npcs ?? []) {
    if (!npc || npc.type !== "npc") continue;
    const key = npc.uuid || npc.id;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(npc);
  }
  return unique;
}

export function npcHasFeature(npcItems, featureName, featureSlug = null) {
  const normName = String(featureName ?? "").trim().toLowerCase();
  const normSlug = featureSlug ? String(featureSlug).trim().toLowerCase() : null;
  for (const it of npcItems ?? []) {
    if (String(it.name ?? "").trim().toLowerCase() === normName) return true;
    if (normSlug && String(it.system?.slug ?? "").trim().toLowerCase() === normSlug) return true;
  }
  return false;
}
