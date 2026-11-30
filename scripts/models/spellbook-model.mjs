/**
 * Pure domain model for PF2e Spellbook Generator & Pricing Engine.
 * Handles spell filtering, weighted/even/random rank rolling, official PF2e Learn-a-Spell pricing,
 * Lock/Pin/Re-roll operations, PF2e Equipment item construction, and Chat card generation.
 */
import {
  MODULE_ID,
  PF2E_LEARN_SPELL_TABLE,
  PF2E_SPELLBOOK_BASE_CP,
  PF2E_SPELLBOOK_CAPACITY,
  SPELLBOOK_CATEGORIES,
  SPELLBOOK_ICONS,
  SPELLBOOK_RARITY_MULTIPLIERS
} from "../core/constants.mjs";
import { shuffleArray } from "./folder-utils.mjs";
import { copperToPriceObject, formatCopperPrice } from "./shop-model.mjs";

const RARITY_ORDER = Object.freeze({
  common: 0,
  uncommon: 1,
  rare: 2,
  unique: 3
});

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function clampSpellRank(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(10, Math.max(0, Math.round(num)));
}

export function getSpellRankInfo(rank) {
  const clamped = clampSpellRank(rank);
  return PF2E_LEARN_SPELL_TABLE[String(clamped)] ?? PF2E_LEARN_SPELL_TABLE["1"];
}

export function getSpellRankLabel(rank) {
  return getSpellRankInfo(rank).label;
}

/**
 * Derive corresponding PF2e caster/item level range label for a spell rank range.
 */
export function formatCasterLevelRange(minRank, maxRank) {
  const lo = Math.min(clampSpellRank(minRank), clampSpellRank(maxRank));
  const hi = Math.max(clampSpellRank(minRank), clampSpellRank(maxRank));
  const minCasterLvl = lo === 0 ? 1 : lo * 2 - 1;
  const maxCasterLvl = hi === 0 ? 1 : Math.min(20, hi * 2);
  return minCasterLvl === maxCasterLvl ? `Lvl ${minCasterLvl}` : `Lvl ${minCasterLvl}–${maxCasterLvl}`;
}

/**
 * Compute per-spell copper cost from PF2e Table 4-3 (Learn a Spell) or equivalent Scroll pricing.
 */
export function getSpellLearnCostCp(
  rank,
  { pricingMode = "learn-full", rarity = "common", applyRaritySurcharge = false } = {}
) {
  const info = getSpellRankInfo(rank);
  let baseCp = info.learnCp;
  if (pricingMode === "loot-half") {
    baseCp = Math.round(info.learnCp * 0.5);
  } else if (pricingMode === "scroll-half") {
    baseCp = Math.round(info.scrollCp * 0.5);
  }

  const rarityMult = applyRaritySurcharge
    ? (SPELLBOOK_RARITY_MULTIPLIERS[String(rarity || "common").toLowerCase()] ?? 1)
    : 1;

  return Math.max(1, Math.round(baseCp * rarityMult));
}

/**
 * Filter indexed PF2e spells by rank range, tradition, optional category/theme, exact trait,
 * allowed rarities, and Focus/Ritual flags.
 */
export function filterSpellCandidates(allSpells, config = {}) {
  const lo = Math.min(clampSpellRank(config.minRank ?? 0), clampSpellRank(config.maxRank ?? 3));
  const hi = Math.max(clampSpellRank(config.minRank ?? 0), clampSpellRank(config.maxRank ?? 3));
  const tradition = String(config.tradition || "any").toLowerCase();
  const categoryId = String(config.category || "all").toLowerCase();
  const categoryDef = SPELLBOOK_CATEGORIES.find((c) => c.id === categoryId) ?? SPELLBOOK_CATEGORIES[0];
  const customTrait = String(config.customTrait ?? "").trim().toLowerCase();
  const allowedRarities =
    config.allowedRarities instanceof Set
      ? config.allowedRarities
      : new Set(Array.isArray(config.allowedRarities) ? config.allowedRarities : ["common"]);
  const includeFocus = Boolean(config.includeFocus);
  const includeRituals = Boolean(config.includeRituals);

  return (allSpells ?? []).filter((spell) => {
    const rank = clampSpellRank(spell.rank ?? (spell.isCantrip ? 0 : 1));
    if (rank < lo || rank > hi) return false;

    if (spell.isFocus && !includeFocus) return false;
    if (spell.isRitual && !includeRituals) return false;

    const rarity = String(spell.rarity || "common").toLowerCase();
    if (!allowedRarities.has(rarity)) return false;

    const traditions = Array.isArray(spell.traditions)
      ? spell.traditions.map((t) => String(t).toLowerCase())
      : [];
    if (tradition !== "any") {
      if (!traditions.includes(tradition)) return false;
    }

    const traits = Array.isArray(spell.traits)
      ? spell.traits.map((t) => String(t).toLowerCase())
      : [];

    if (categoryDef.traits?.length > 0) {
      if (!categoryDef.traits.some((t) => traits.includes(t))) return false;
    }
    if (categoryDef.excludeTraits?.length > 0) {
      if (categoryDef.excludeTraits.some((t) => traits.includes(t))) return false;
    }

    if (customTrait && !traits.includes(customTrait)) return false;

    return true;
  });
}

/**
 * Filter all indexed spells for the Manual Compendium Spell Picker (live search).
 */
export function searchManualSpells(
  allSpells,
  { query = "", rank = "all", tradition = "all", excludeUuids = new Set(), limit = 14 } = {}
) {
  const q = String(query ?? "").trim().toLowerCase();
  const rankFilter = rank === "all" || rank === "" ? null : clampSpellRank(rank);
  const tradFilter = String(tradition || "all").toLowerCase();
  const hasFilter = q.length >= 2 || rankFilter !== null || tradFilter !== "all";
  if (!hasFilter) return [];

  const matches = [];
  for (const spell of allSpells ?? []) {
    if (excludeUuids.has(spell.uuid)) continue;
    if (rankFilter !== null && clampSpellRank(spell.rank) !== rankFilter) continue;
    if (tradFilter !== "all") {
      const trads = Array.isArray(spell.traditions) ? spell.traditions : [];
      if (!trads.includes(tradFilter)) continue;
    }
    if (q) {
      const nameHit = String(spell.name ?? "").toLowerCase().includes(q);
      const traitHit = (spell.traits ?? []).some((t) => String(t).toLowerCase().includes(q));
      if (!nameHit && !traitHit) continue;
    }
    matches.push(spell);
    if (matches.length >= limit) break;
  }
  return matches;
}

export function createSpellbookRow(spellEntry, pricingConfig = {}, { locked = false, manual = false } = {}) {
  const rank = clampSpellRank(spellEntry.rank ?? (spellEntry.isCantrip ? 0 : 1));
  const info = getSpellRankInfo(rank);
  const rarity = String(spellEntry.rarity || "common").toLowerCase();
  const unitCp = getSpellLearnCostCp(rank, {
    pricingMode: pricingConfig.pricingMode ?? "learn-full",
    rarity,
    applyRaritySurcharge: Boolean(pricingConfig.applyRaritySurcharge)
  });

  return {
    uuid: spellEntry.uuid,
    name: spellEntry.name,
    img: spellEntry.img || "icons/svg/book.svg",
    rank,
    rankLabel: info.label,
    isCantrip: Boolean(spellEntry.isCantrip || rank === 0),
    isFocus: Boolean(spellEntry.isFocus),
    isRitual: Boolean(spellEntry.isRitual),
    traditions: Array.isArray(spellEntry.traditions) ? [...spellEntry.traditions] : [],
    traditionsLabel: Array.isArray(spellEntry.traditions) && spellEntry.traditions.length
      ? spellEntry.traditions.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(", ")
      : "—",
    traits: Array.isArray(spellEntry.traits) ? [...spellEntry.traits] : [],
    rarity,
    learnDc: info.dc,
    baseLearnCp: info.learnCp,
    unitCp,
    unitPriceLabel: formatCopperPrice(unitCp),
    locked: Boolean(locked),
    included: true,
    manual: Boolean(manual)
  };
}

export function sortSpellbookRows(rows) {
  return [...(rows ?? [])].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
}

/**
 * Recompute per-row unit prices when pricing mode or rarity surcharge changes (preserving locks & overrides).
 */
export function repriceSpellbookRows(rows, pricingConfig = {}) {
  return (rows ?? []).map((row) => {
    const unitCp = getSpellLearnCostCp(row.rank, {
      pricingMode: pricingConfig.pricingMode ?? "learn-full",
      rarity: row.rarity,
      applyRaritySurcharge: Boolean(pricingConfig.applyRaritySurcharge)
    });
    return {
      ...row,
      unitCp,
      unitPriceLabel: formatCopperPrice(unitCp)
    };
  });
}

function pickDistributedSpells(available, needed, distribution, rng) {
  if (needed <= 0 || available.length === 0) return [];
  if (available.length <= needed) return shuffleArray(available, rng);

  if (distribution === "random") {
    return shuffleArray(available, rng).slice(0, needed);
  }

  // Group candidates by rank
  const byRank = new Map();
  for (const sp of available) {
    const r = clampSpellRank(sp.rank);
    if (!byRank.has(r)) byRank.set(r, []);
    byRank.get(r).push(sp);
  }
  const ranks = [...byRank.keys()].sort((a, b) => a - b);
  for (const r of ranks) {
    byRank.set(r, shuffleArray(byRank.get(r), rng));
  }

  const picked = [];
  const remaining = () => ranks.filter((r) => byRank.get(r).length > 0);

  if (distribution === "even") {
    let idx = 0;
    while (picked.length < needed) {
      const activeRanks = remaining();
      if (activeRanks.length === 0) break;
      const r = activeRanks[idx % activeRanks.length];
      picked.push(byRank.get(r).pop());
      idx++;
    }
    return picked;
  }

  // "weighted" (default): realistic spellbook curve weighting lower ranks higher than top ranks
  const maxRank = ranks[ranks.length - 1];
  while (picked.length < needed) {
    const activeRanks = remaining();
    if (activeRanks.length === 0) break;
    const weights = activeRanks.map((r) => Math.max(1, maxRank - r + 1.5));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    let roll = rng() * totalWeight;
    let chosenRank = activeRanks[0];
    for (let i = 0; i < activeRanks.length; i++) {
      roll -= weights[i];
      if (roll <= 0) {
        chosenRank = activeRanks[i];
        break;
      }
    }
    picked.push(byRank.get(chosenRank).pop());
  }

  return picked;
}

/**
 * Generate or re-roll a spellbook plan, preserving locked rows and avoiding duplicates.
 */
export function buildSpellbookPlan(candidates, config = {}, previousRows = [], rng = Math.random) {
  const targetCount = Math.min(
    PF2E_SPELLBOOK_CAPACITY,
    Math.max(1, Math.floor(Number(config.spellCount) || 10))
  );
  const lockedRows = (previousRows ?? []).filter((r) => r.locked);
  const lockedUuids = new Set(lockedRows.map((r) => r.uuid));

  const needed = Math.max(0, targetCount - lockedRows.length);
  const available = (candidates ?? []).filter((c) => !lockedUuids.has(c.uuid));
  const distribution = config.distribution || "weighted";

  const picked = pickDistributedSpells(available, needed, distribution, rng).map((entry) =>
    createSpellbookRow(entry, config)
  );

  return sortSpellbookRows([...lockedRows, ...picked]);
}

/**
 * Re-roll a single unlocked spell row, preferring an unused candidate of the same rank first.
 */
export function rerollSingleSpellRow(rows, rowUuid, candidates, pricingConfig = {}, rng = Math.random) {
  const target = (rows ?? []).find((r) => r.uuid === rowUuid);
  if (!target || target.locked) return rows;

  const existingUuids = new Set(rows.map((r) => r.uuid));
  const unused = (candidates ?? []).filter((c) => !existingUuids.has(c.uuid));
  if (unused.length === 0) return rows;

  const sameRank = unused.filter((c) => clampSpellRank(c.rank) === target.rank);
  const pool = sameRank.length > 0 ? sameRank : unused;
  const chosen = pool[Math.floor(rng() * pool.length)];
  const replacement = createSpellbookRow(chosen, pricingConfig);

  return sortSpellbookRows(rows.map((r) => (r.uuid === rowUuid ? replacement : r)));
}

/**
 * Compute full spellbook valuation, rank breakdown, derived PF2e item level, and derived rarity.
 */
export function summarizeSpellbook(rows, pricingConfig = {}) {
  const all = rows ?? [];
  const active = all.filter((r) => r.included);

  const rankCounts = new Map();
  let highestRank = 0;
  let maxRarityOrder = 0;
  let derivedRarity = "common";
  let spellsSubtotalCp = 0;

  for (const row of active) {
    const r = clampSpellRank(row.rank);
    rankCounts.set(r, (rankCounts.get(r) ?? 0) + 1);
    if (r > highestRank) highestRank = r;
    const rarity = String(row.rarity || "common").toLowerCase();
    const order = RARITY_ORDER[rarity] ?? 0;
    if (order > maxRarityOrder) {
      maxRarityOrder = order;
      derivedRarity = rarity;
    }
    spellsSubtotalCp += Math.max(0, Math.round(Number(row.unitCp) || 0));
  }

  const rankBreakdown = [...rankCounts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([rank, count]) => ({
      rank,
      label: getSpellRankLabel(rank),
      count
    }));

  const derivedLevel = active.length > 0 ? getSpellRankInfo(highestRank).itemLevel : 0;
  const baseBookCp = PF2E_SPELLBOOK_BASE_CP;
  const markupPercent = Number(pricingConfig.markupPercent) || 0;
  const multiplier = Math.max(0.01, 1 + markupPercent / 100);
  const rawCombinedCp = baseBookCp + spellsSubtotalCp;
  const computedTotalCp = Math.max(PF2E_SPELLBOOK_BASE_CP, Math.round(rawCombinedCp * multiplier));

  const manualGpNum = Number(pricingConfig.manualPriceGp);
  const hasManualOverride =
    pricingConfig.manualPriceGp !== "" &&
    pricingConfig.manualPriceGp !== null &&
    pricingConfig.manualPriceGp !== undefined &&
    Number.isFinite(manualGpNum) &&
    manualGpNum > 0;

  const finalTotalCp =
    pricingConfig.pricingMode === "custom" || hasManualOverride
      ? Math.max(1, Math.round((Number.isFinite(manualGpNum) && manualGpNum > 0 ? manualGpNum : computedTotalCp / 100) * 100))
      : computedTotalCp;

  return {
    activeCount: active.length,
    totalCount: all.length,
    lockedCount: all.filter((r) => r.locked).length,
    manualCount: all.filter((r) => r.manual).length,
    capacity: PF2E_SPELLBOOK_CAPACITY,
    overCapacity: active.length > PF2E_SPELLBOOK_CAPACITY,
    rankBreakdown,
    highestRank,
    derivedLevel,
    derivedRarity,
    baseBookCp,
    baseBookLabel: formatCopperPrice(baseBookCp),
    spellsSubtotalCp,
    spellsSubtotalLabel: spellsSubtotalCp > 0 ? formatCopperPrice(spellsSubtotalCp) : "0 cp",
    markupPercent,
    computedTotalCp,
    computedTotalLabel: formatCopperPrice(computedTotalCp),
    finalTotalCp,
    finalTotalLabel: formatCopperPrice(finalTotalCp),
    finalPriceObject: copperToPriceObject(finalTotalCp),
    isManualPrice: Boolean(pricingConfig.pricingMode === "custom" || hasManualOverride)
  };
}

/**
 * Generate a sensible default spellbook name from configuration & included spells.
 */
export function suggestSpellbookTitle(config = {}, summary = null) {
  const tradMap = {
    arcane: "Arcane",
    divine: "Divine",
    occult: "Occult",
    primal: "Primal"
  };
  const tradWord = tradMap[String(config.tradition || "").toLowerCase()] ?? "";
  const catDef = SPELLBOOK_CATEGORIES.find((c) => c.id === config.category);
  const catShort =
    catDef && catDef.id !== "all"
      ? catDef.label.split("(")[0].trim()
      : config.customTrait
        ? config.customTrait.charAt(0).toUpperCase() + config.customTrait.slice(1)
        : "";

  const ranks = summary?.rankBreakdown?.map((b) => b.rank) ?? [];
  const lo = ranks.length ? ranks[0] : clampSpellRank(config.minRank ?? 0);
  const hi = ranks.length ? ranks[ranks.length - 1] : clampSpellRank(config.maxRank ?? 3);
  const rankTag =
    lo === hi
      ? lo === 0
        ? "Cantrips"
        : `Rank ${lo}`
      : lo === 0
        ? `Cantrips–Rank ${hi}`
        : `Ranks ${lo}–${hi}`;

  const parts = [];
  if (tradWord) parts.push(tradWord);
  parts.push("Spellbook");
  if (catShort) parts.push(`of ${catShort}`);
  return `${parts.join(" ")} (${rankTag})`;
}

function groupActiveRowsByRank(rows) {
  const groups = new Map();
  for (const row of sortSpellbookRows((rows ?? []).filter((r) => r.included))) {
    if (!groups.has(row.rank)) groups.set(row.rank, []);
    groups.get(row.rank).push(row);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]);
}

function formatUuidLink(uuid, name) {
  const safeName = String(name ?? "Spell").replace(/[\[\]{}]/g, "");
  return `@UUID[${uuid}]{${safeName}}`;
}

/**
 * Build rich PF2e item description HTML with clickable @UUID links grouped by Spell Rank.
 */
export function buildSpellbookDescriptionHtml(title, rows, summary, config = {}) {
  const groups = groupActiveRowsByRank(rows);
  const tradLabel =
    config.tradition && config.tradition !== "any"
      ? config.tradition.charAt(0).toUpperCase() + config.tradition.slice(1)
      : "Mixed";

  const sections = groups
    .map(([rank, groupRows]) => {
      const info = getSpellRankInfo(rank);
      const itemsHtml = groupRows
        .map((r) => {
          const rarityBadge = r.rarity && r.rarity !== "common" ? ` <em>(${escapeHtml(r.rarity)})</em>` : "";
          return `<li>${formatUuidLink(r.uuid, r.name)}${rarityBadge}</li>`;
        })
        .join("");
      return `<h3>${escapeHtml(info.label)} <span style="font-weight:normal;font-size:0.85em;">(Learn a Spell DC ${info.dc} • ${escapeHtml(formatCopperPrice(info.learnCp))} each)</span></h3><ul>${itemsHtml}</ul>`;
    })
    .join("");

  return [
    `<p>A leather-bound ${escapeHtml(tradLabel.toLowerCase())} spellbook containing <strong>${summary.activeCount}</strong> of ${summary.capacity} possible spells. A spellcaster can use the <strong>Learn a Spell</strong> activity to transcribe spells from this tome.</p>`,
    `<p><strong>Estimated Value:</strong> ${escapeHtml(summary.finalTotalLabel)} (Blank Spellbook ${escapeHtml(summary.baseBookLabel)} + Inscribed Spells ${escapeHtml(summary.spellsSubtotalLabel)}${summary.markupPercent ? `, ${summary.markupPercent > 0 ? "+" : ""}${summary.markupPercent}% adjustment` : ""})</p>`,
    `<hr />`,
    sections || `<p><em>This spellbook is currently blank.</em></p>`
  ].join("");
}

/**
 * Build a native Foundry PF2e Equipment Item payload for NPC inventories, Merchant shops, and World Items.
 */
export function buildSpellbookItemData({ title = "", img = "", rows = [], summary = null, config = {} } = {}) {
  const activeRows = sortSpellbookRows((rows ?? []).filter((r) => r.included));
  const resolvedSummary = summary ?? summarizeSpellbook(activeRows, config);
  const finalTitle = String(title ?? "").trim() || suggestSpellbookTitle(config, resolvedSummary);
  const finalImg = String(img ?? "").trim() || SPELLBOOK_ICONS[0].img;

  const traits = [];
  if (config.tradition && config.tradition !== "any") {
    traits.push(String(config.tradition).toLowerCase());
  }

  return {
    name: finalTitle,
    type: "equipment",
    img: finalImg,
    system: {
      description: {
        value: buildSpellbookDescriptionHtml(finalTitle, activeRows, resolvedSummary, config)
      },
      level: { value: resolvedSummary.derivedLevel },
      price: {
        value: copperToPriceObject(resolvedSummary.finalTotalCp),
        per: 1
      },
      quantity: 1,
      bulk: { value: "L" },
      usage: { value: "held-in-one-hand" },
      traits: {
        value: traits,
        rarity: resolvedSummary.derivedRarity
      }
    },
    flags: {
      [MODULE_ID]: {
        spellbook: {
          schemaVersion: 1,
          tradition: config.tradition ?? "any",
          category: config.category ?? "all",
          pricingMode: config.pricingMode ?? "learn-full",
          markupPercent: Number(config.markupPercent) || 0,
          spellCount: activeRows.length,
          finalTotalCp: resolvedSummary.finalTotalCp,
          spells: activeRows.map((r) => ({
            uuid: r.uuid,
            name: r.name,
            rank: r.rank,
            rarity: r.rarity,
            unitCp: r.unitCp
          }))
        }
      }
    }
  };
}

/**
 * Build a formatted Foundry chat card HTML payload with clickable @UUID links and pricing breakdown.
 */
export function buildSpellbookChatHtml({ title = "", rows = [], summary = null, config = {}, destinationNote = "" } = {}) {
  const activeRows = sortSpellbookRows((rows ?? []).filter((r) => r.included));
  const resolvedSummary = summary ?? summarizeSpellbook(activeRows, config);
  const finalTitle = String(title ?? "").trim() || suggestSpellbookTitle(config, resolvedSummary);
  const groups = groupActiveRowsByRank(activeRows);

  const sections = groups
    .map(([rank, groupRows]) => {
      const info = getSpellRankInfo(rank);
      const links = groupRows
        .map((r) => {
          const rarityTag = r.rarity && r.rarity !== "common" ? ` (${escapeHtml(r.rarity)})` : "";
          return `<li>${formatUuidLink(r.uuid, r.name)}${rarityTag}</li>`;
        })
        .join("");
      return `<div style="margin-top:6px;"><strong>${escapeHtml(info.label)}</strong> <span style="opacity:0.75;font-size:11px;">(DC ${info.dc} • ${escapeHtml(formatCopperPrice(info.learnCp))})</span><ul style="margin:3px 0 0 18px;padding:0;">${links}</ul></div>`;
    })
    .join("");

  const noteHtml = destinationNote
    ? `<p style="margin:4px 0;font-size:12px;opacity:0.85;">${escapeHtml(destinationNote)}</p>`
    : "";

  return [
    `<div class="lhm-chat-spellbook" style="font-size:13px;">`,
    `<h3 style="margin:0 0 4px;border-bottom:1px solid rgba(128,128,128,0.4);padding-bottom:3px;">${escapeHtml(finalTitle)}</h3>`,
    `<p style="margin:4px 0;"><strong>Item Level:</strong> ${resolvedSummary.derivedLevel} • <strong>Spells:</strong> ${resolvedSummary.activeCount}/${resolvedSummary.capacity} • <strong>Value:</strong> <strong>${escapeHtml(resolvedSummary.finalTotalLabel)}</strong></p>`,
    noteHtml,
    sections || `<p><em>No spells inscribed.</em></p>`,
    `</div>`
  ].join("");
}
