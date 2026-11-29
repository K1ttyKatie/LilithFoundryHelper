/**
 * Pure domain model for PF2e Dynamic Shop Generator with interactive Lock/Pin, Re-roll, Swap, and Price/Qty editing.
 */
import { shuffleArray } from "./folder-utils.mjs";

export function getPriceInCopper(priceData) {
  const val = priceData?.value;
  if (!val || typeof val !== "object") return 0;
  return (
    (Number(val.pp) || 0) * 1000 +
    (Number(val.gp) || 0) * 100 +
    (Number(val.sp) || 0) * 10 +
    (Number(val.cp) || 0)
  );
}

export function copperToPriceObject(totalCp) {
  const safeCp = Math.max(1, Math.round(totalCp));
  const gp = Math.floor(safeCp / 100);
  const rem = safeCp % 100;
  const sp = Math.floor(rem / 10);
  const cp = rem % 10;
  return { pp: 0, gp, sp, cp };
}

export function formatCopperPrice(totalCp) {
  const { gp, sp, cp } = copperToPriceObject(totalCp);
  const parts = [];
  if (gp > 0) parts.push(`${gp} gp`);
  if (sp > 0) parts.push(`${sp} sp`);
  if (cp > 0 || parts.length === 0) parts.push(`${cp} cp`);
  return parts.join(" ");
}

/**
 * Filter candidate compendium items matching a shop preset, level range, and allowed rarities.
 */
export function filterShopCandidates(allItems, preset, { minLevel = 0, maxLevel = 4, allowedRarities = new Set(["common"]) } = {}) {
  const lo = Math.min(Number(minLevel) || 0, Number(maxLevel) || 0);
  const hi = Math.max(Number(minLevel) || 0, Number(maxLevel) || 0);
  const allowedTypes = new Set(preset?.types ?? []);
  const reqTraits = preset?.requireTraits ?? [];
  const excTraits = preset?.excludeTraits ?? [];

  return (allItems ?? []).filter((entry) => {
    if (!allowedTypes.has(entry.type)) return false;
    const lvl = Number(entry.level ?? 0);
    if (lvl < lo || lvl > hi) return false;
    const rarity = entry.rarity || "common";
    if (!allowedRarities.has(rarity)) return false;
    const baseCp = getPriceInCopper(entry.price);
    if (baseCp <= 0) return false;

    const traits = Array.isArray(entry.traits) ? entry.traits : [];
    if (reqTraits.length > 0 && !reqTraits.some((t) => traits.includes(t))) return false;
    if (excTraits.length > 0 && excTraits.some((t) => traits.includes(t))) return false;
    return true;
  });
}

export function computeItemQuantity(itemType, pricePer = 1, randomQuantities = true, rng = Math.random) {
  const per = Math.max(1, Number(pricePer) || 1);
  if (!randomQuantities) return per;
  if (itemType === "consumable") {
    return (Math.floor(rng() * 5) + 2) * per;
  }
  return (rng() < 0.25 ? 2 : 1) * per;
}

export function createShopStockRow(entry, { markupPercent = 0, randomQuantities = true } = {}, rng = Math.random) {
  const baseCp = getPriceInCopper(entry.price);
  const multiplier = Math.max(0.01, 1 + (Number(markupPercent) || 0) / 100);
  const finalCp = Math.max(1, Math.round(baseCp * multiplier));
  const pricePer = Math.max(1, Number(entry.price?.per) || 1);
  const quantity = computeItemQuantity(entry.type, pricePer, randomQuantities, rng);

  return {
    uuid: entry.uuid,
    name: entry.name,
    img: entry.img || "icons/svg/item-bag.svg",
    type: entry.type,
    level: Number(entry.level ?? 0),
    rarity: entry.rarity || "common",
    baseCp,
    finalCp,
    pricePer,
    quantity,
    locked: false,
    included: true,
    basePriceLabel: formatCopperPrice(baseCp),
    finalPriceLabel: formatCopperPrice(finalCp)
  };
}

/**
 * Generate or regenerate a shop stock plan, preserving locked rows and avoiding duplicates.
 */
export function buildShopStockPlan(candidates, config, previousRows = [], rng = Math.random) {
  const targetCount = Math.max(1, Math.min(200, Math.floor(Number(config.itemCount) || 15)));
  const lockedRows = (previousRows ?? []).filter((r) => r.locked);
  const lockedUuids = new Set(lockedRows.map((r) => r.uuid));

  const needed = Math.max(0, targetCount - lockedRows.length);
  const available = candidates.filter((c) => !lockedUuids.has(c.uuid));
  const picked = shuffleArray(available, rng)
    .slice(0, Math.min(needed, available.length))
    .map((entry) => createShopStockRow(entry, config, rng));

  return [...lockedRows, ...picked];
}

/**
 * Re-roll a single unlocked row from the remaining candidate pool.
 */
export function rerollSingleShopRow(rows, rowUuid, candidates, config, rng = Math.random) {
  const existingUuids = new Set(rows.map((r) => r.uuid));
  const pool = candidates.filter((c) => !existingUuids.has(c.uuid));
  if (pool.length === 0) return rows;
  const replacement = createShopStockRow(pool[Math.floor(rng() * pool.length)], config, rng);
  return rows.map((r) => (r.uuid === rowUuid ? replacement : r));
}

/**
 * Compute summary totals (active count, total copper value) for the preview footer.
 */
export function summarizeShopPlan(rows) {
  const active = rows.filter((r) => r.included);
  const totalCp = active.reduce((sum, r) => sum + Math.round((r.finalCp * r.quantity) / Math.max(1, r.pricePer)), 0);
  return {
    activeCount: active.length,
    totalCount: rows.length,
    lockedCount: rows.filter((r) => r.locked).length,
    totalCp,
    totalValueLabel: active.length > 0 ? formatCopperPrice(totalCp) : "0 cp"
  };
}
