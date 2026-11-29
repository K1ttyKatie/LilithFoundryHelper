/**
 * Shared lazy parallel Compendium index cache with AbortSignal support and invalidation.
 */
import { PHYSICAL_ITEM_TYPES } from "./constants.mjs";

const EXCLUDED_SHOP_PACK_KEYWORDS = [
  "macros", "feats", "spells", "actions", "bestiary", "conditions", "effects"
];

class CompendiumCache {
  constructor() {
    this.actorNpcs = null;
    this.shopItems = null;
    this.features = null;
  }

  invalidate(bucket = "all") {
    if (bucket === "all" || bucket === "actors") this.actorNpcs = null;
    if (bucket === "all" || bucket === "shop") this.shopItems = null;
    if (bucket === "all" || bucket === "features") this.features = null;
  }

  /**
   * Load all non-world Compendium NPC Actor index entries.
   */
  async getCompendiumNpcs({ force = false, signal = null } = {}) {
    if (!force && this.actorNpcs) return this.actorNpcs;
    const packs = game.packs.filter(
      (p) => p.documentName === "Actor" && p.metadata.packageType !== "world"
    );
    const indexed = await Promise.all(
      packs.map(async (pack) => {
        if (signal?.aborted) return null;
        const index = await pack.getIndex({
          fields: ["name", "img", "type", "system.details.level.value", "system.traits.rarity", "system.traits.value"]
        });
        return { pack, index };
      })
    );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const entries = [];
    for (const row of indexed) {
      if (!row) continue;
      const { pack, index } = row;
      for (const entry of index) {
        if (entry.type !== "npc") continue;
        const rawLevel = entry.system?.details?.level?.value;
        entries.push({
          uuid: entry.uuid || `Compendium.${pack.collection}.Actor.${entry._id}`,
          id: entry._id,
          packCollection: pack.collection,
          name: entry.name,
          img: entry.img || "icons/svg/mystery-man.svg",
          level: Number.isFinite(Number(rawLevel)) ? Number(rawLevel) : 0,
          type: entry.type,
          traits: Array.isArray(entry.system?.traits?.value) ? entry.system.traits.value : [],
          sourceLabel: pack.title || pack.metadata.label
        });
      }
    }
    this.actorNpcs = entries;
    return entries;
  }

  /**
   * Load all non-world Compendium physical Equipment Item index entries for Shop Generation.
   */
  async getShopItems({ force = false, signal = null } = {}) {
    if (!force && this.shopItems) return this.shopItems;
    const packs = game.packs.filter(
      (p) =>
        p.documentName === "Item" &&
        p.metadata.packageType !== "world" &&
        !EXCLUDED_SHOP_PACK_KEYWORDS.some((kw) => p.collection.toLowerCase().includes(kw))
    );

    const indexed = await Promise.all(
      packs.map(async (pack) => {
        if (signal?.aborted) return null;
        const index = await pack.getIndex({
          fields: [
            "name",
            "img",
            "type",
            "system.level.value",
            "system.traits.rarity",
            "system.traits.value",
            "system.price.value",
            "system.price.per"
          ]
        });
        return { pack, index };
      })
    );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const physicalSet = new Set(PHYSICAL_ITEM_TYPES);
    const items = [];
    for (const row of indexed) {
      if (!row) continue;
      const { pack, index } = row;
      for (const entry of index) {
        if (!physicalSet.has(entry.type)) continue;
        items.push({
          uuid: entry.uuid || `Compendium.${pack.collection}.Item.${entry._id}`,
          name: entry.name,
          img: entry.img || "icons/svg/item-bag.svg",
          type: entry.type,
          level: Number(entry.system?.level?.value ?? 0),
          rarity: entry.system?.traits?.rarity || "common",
          traits: Array.isArray(entry.system?.traits?.value) ? entry.system.traits.value : [],
          price: entry.system?.price ?? null,
          sourceLabel: pack.title || pack.metadata.label
        });
      }
    }
    this.shopItems = items;
    return items;
  }

  /**
   * Load all World + Compendium PF2e Feats & Actions for NPC Feature Browser.
   */
  async getNpcFeatures({ force = false, signal = null } = {}) {
    if (!force && this.features) return this.features;
    const validTypes = new Set(["feat", "action"]);
    const normalizeActionKey = (sys) => {
      const actType = sys?.actionType?.value ?? "passive";
      if (actType === "action") {
        const count = sys?.actions?.value;
        return count ? String(count) : "1";
      }
      return actType;
    };

    const indexed = [];
    for (const item of game.items) {
      if (!validTypes.has(item.type)) continue;
      const sys = item.system ?? {};
      indexed.push({
        uuid: item.uuid,
        name: item.name,
        img: item.img || "icons/svg/mystery-man.svg",
        type: item.type,
        category: sys.category || (item.type === "action" ? "offensive" : "general"),
        level: Number(sys.level?.value ?? 0),
        actionKey: normalizeActionKey(sys),
        rarity: sys.traits?.rarity ?? "common",
        traits: (sys.traits?.value ?? []).map((t) => String(t).toLowerCase()),
        prereqs: (sys.prerequisites?.value ?? []).map((p) => p?.value).filter(Boolean),
        hasRules: Array.isArray(sys.rules) && sys.rules.length > 0,
        ruleCount: Array.isArray(sys.rules) ? sys.rules.length : 0,
        sourceId: "world",
        sourceLabel: "World Items"
      });
    }

    const itemPacks = game.packs.filter((p) => p.documentName === "Item");
    const packResults = await Promise.all(
      itemPacks.map(async (pack) => {
        if (signal?.aborted) return null;
        const index = await pack.getIndex({
          fields: [
            "img",
            "system.category",
            "system.level.value",
            "system.actionType.value",
            "system.actions.value",
            "system.traits.value",
            "system.traits.rarity",
            "system.prerequisites.value",
            "system.rules"
          ]
        });
        return { pack, index };
      })
    );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    for (const row of packResults) {
      if (!row) continue;
      const { pack, index } = row;
      for (const entry of index) {
        if (!validTypes.has(entry.type)) continue;
        const sys = entry.system ?? {};
        indexed.push({
          uuid: entry.uuid || `Compendium.${pack.collection}.Item.${entry._id}`,
          name: entry.name,
          img: entry.img || "icons/svg/mystery-man.svg",
          type: entry.type,
          category: sys.category || (entry.type === "action" ? "offensive" : "general"),
          level: Number(sys.level?.value ?? 0),
          actionKey: normalizeActionKey(sys),
          rarity: sys.traits?.rarity ?? "common",
          traits: (sys.traits?.value ?? []).map((t) => String(t).toLowerCase()),
          prereqs: (sys.prerequisites?.value ?? []).map((p) => p?.value).filter(Boolean),
          hasRules: Array.isArray(sys.rules) && sys.rules.length > 0,
          ruleCount: Array.isArray(sys.rules) ? sys.rules.length : 0,
          sourceId: pack.collection,
          sourceLabel: pack.title || pack.metadata.label
        });
      }
    }

    this.features = indexed;
    return indexed;
  }
}

export const compendiumCache = new CompendiumCache();
