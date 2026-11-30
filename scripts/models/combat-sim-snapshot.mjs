/**
 * Read-only PF2e Actor Snapshot Extractor for Combat Encounter Simulator.
 * Converts live Foundry VTT v14 + PF2e (8.7.2) "character" and "npc" actors—or plain JSON fixtures
 * in unit tests—into an immutable, serializable CombatantSnapshot without mutating world documents.
 */
import { formatParsedDice, parseDiceFormula } from "./combat-sim-math.mjs";

export const SUPPORTED_COMBATANT_TYPES = Object.freeze(["character", "npc"]);

const PROPERTY_RUNE_DAMAGE = Object.freeze({
  flaming: { formula: "1d6", type: "fire" },
  greaterFlaming: { formula: "1d6", type: "fire" },
  frost: { formula: "1d6", type: "cold" },
  greaterFrost: { formula: "1d6", type: "cold" },
  shock: { formula: "1d6", type: "electricity" },
  greaterShock: { formula: "1d6", type: "electricity" },
  corrosive: { formula: "1d6", type: "acid" },
  greaterCorrosive: { formula: "1d6", type: "acid" },
  thundering: { formula: "1d6", type: "sonic" },
  greaterThundering: { formula: "1d6", type: "sonic" },
  astral: { formula: "1d6", type: "spirit" },
  greaterAstral: { formula: "1d6", type: "spirit" },
  holy: { formula: "1d6", type: "spirit", traits: ["holy"] },
  unholy: { formula: "1d6", type: "spirit", traits: ["unholy"] },
  vitalizing: { formula: "1d6", type: "vitality" },
  greaterVitalizing: { formula: "1d6", type: "vitality" },
  decaying: { formula: "1d4", type: "void" },
  greaterDecaying: { formula: "1d4", type: "void" },
  brilliant: { formula: "1d4", type: "fire" },
  greaterBrilliant: { formula: "1d4", type: "fire" },
  grievous: null,
  keen: null
});

const STRIKING_RUNE_DICE = Object.freeze({
  "": 1,
  striking: 2,
  greaterStriking: 3,
  majorStriking: 4
});

/**
 * Curated high-impact PF2e buff/debuff/special spells recognized by slug or normalized name.
 */
const CURATED_SPELLS = Object.freeze({
  "force-barrage": { role: "auto-hit", actionCost: 3, scalableActions: true, perActionFormula: "1d4+1", damageType: "force", heightenInterval: 2 },
  "magic-missile": { role: "auto-hit", actionCost: 3, scalableActions: true, perActionFormula: "1d4+1", damageType: "force", heightenInterval: 2 },
  "heal": { role: "heal", actionCost: 2, healPerRankDice: "1d8", healPerRankFlat: 8, isAoeOption: true },
  "soothe": { role: "heal", actionCost: 2, healPerRankDice: "1d10", healPerRankFlat: 4, isAoeOption: false },
  "lay-on-hands": { role: "heal", actionCost: 1, healPerRankFlat: 6, isFocus: true },
  "fear": { role: "debuff", actionCost: 2, save: "will", effect: "fear", multiTargetAtRank: 3, multiTargetCount: 5 },
  "slow": { role: "debuff", actionCost: 2, save: "fortitude", effect: "slow", multiTargetAtRank: 6, multiTargetCount: 10 },
  "synesthesia": { role: "debuff", actionCost: 2, save: "will", effect: "synesthesia" },
  "dirge-of-doom": { role: "debuff", actionCost: 1, save: null, effect: "dirge-of-doom", isCantrip: true },
  "haste": { role: "buff", actionCost: 2, effect: "haste", targetSelfOrAlly: true },
  "bless": { role: "buff", actionCost: 2, effect: "bless", partyWide: true },
  "courageous-anthem": { role: "buff", actionCost: 1, effect: "courageous-anthem", partyWide: true, isCantrip: true },
  "inspire-courage": { role: "buff", actionCost: 1, effect: "courageous-anthem", partyWide: true, isCantrip: true },
  "heroism": { role: "buff", actionCost: 2, effect: "heroism", targetSelfOrAlly: true },
  "runic-weapon": { role: "buff", actionCost: 2, effect: "runic-weapon", targetSelfOrAlly: true },
  "magic-weapon": { role: "buff", actionCost: 2, effect: "runic-weapon", targetSelfOrAlly: true },
  "bane": { role: "debuff", actionCost: 2, save: "will", effect: "bane" },
  "sure-strike": { role: "buff", actionCost: 1, effect: "sure-strike", selfOnly: true },
  "true-strike": { role: "buff", actionCost: 1, effect: "sure-strike", selfOnly: true },
  "shield": { role: "buff", actionCost: 1, effect: "shield-cantrip", selfOnly: true, isCantrip: true }
});

const FREQUENCY_PER_LABELS = Object.freeze({
  turn: "turn",
  round: "round",
  PT1M: "1m",
  PT10M: "10m",
  PT1H: "hr",
  PT24H: "day",
  day: "day",
  P1W: "wk",
  P1M: "mo",
  P1Y: "yr"
});

function toSlug(nameOrSlug) {
  return String(nameOrSlug ?? "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getItemsArray(actor) {
  if (!actor?.items) return [];
  if (Array.isArray(actor.items)) return actor.items;
  if (typeof actor.items[Symbol.iterator] === "function") return [...actor.items];
  if (Array.isArray(actor.items.contents)) return actor.items.contents;
  return [];
}

function normalizeTraits(traits) {
  if (!traits) return [];
  if (Array.isArray(traits)) return traits.map((t) => String(t).toLowerCase());
  if (Array.isArray(traits.value)) return traits.value.map((t) => String(t).toLowerCase());
  return [];
}

function parseTraitDie(traits, prefix) {
  for (const t of traits) {
    const m = t.match(new RegExp(`^${prefix}-d(\\d+)$`, "i"));
    if (m) return parseInt(m[1], 10);
  }
  return 0;
}

function parseRangeFromTraits(traits) {
  for (const t of traits) {
    const m = t.match(/^(?:range-increment|range|thrown)-(\d+)$/i);
    if (m) return parseInt(m[1], 10);
  }
  return 0;
}

function parseReachFromTraits(traits) {
  for (const t of traits) {
    const m = t.match(/^reach-(\d+)$/i);
    if (m) return parseInt(m[1], 10);
    if (t === "reach") return 10;
  }
  return 5;
}

function parseReload(itemSys, traits) {
  const rawReload = itemSys?.reload?.value;
  if (rawReload !== undefined && rawReload !== null && rawReload !== "") {
    const n = parseInt(String(rawReload), 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  for (const t of traits) {
    const m = t.match(/^reload-(\d+)$/i);
    if (m) return parseInt(m[1], 10);
  }
  return 0;
}

function parseCastActions(timeValue) {
  const str = String(timeValue ?? "2").trim().toLowerCase();
  if (str === "1" || str === "free") return 1;
  if (str === "2" || str === "1 to 2") return 2;
  if (str === "3" || str === "2 to 3" || str === "1 to 3") return 3;
  if (str.includes("reaction")) return 0; // reaction spells not cast as main turn actions
  if (str.includes("minute") || str.includes("hour") || str.includes("day")) return 99; // out-of-combat
  const num = parseInt(str, 10);
  return Number.isFinite(num) && num >= 1 && num <= 3 ? num : 2;
}

function readMod(...candidates) {
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
  }
  return 0;
}

function readNullableMod(...candidates) {
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
  }
  return null;
}

/**
 * Extract PF2e frequency / uses-per-X metadata from item.system.frequency, item.system.location.uses,
 * or prose frequency/recharge lines ("1/day", "once per 10 minutes", "1d4 rounds").
 */
export function extractFrequencyMeta(item, desc = "") {
  const sys = item?.system ?? {};
  const freq = sys.frequency;

  // 1. Explicit PF2e system.frequency ({ max, value, per })
  if (freq && typeof freq === "object" && Number(freq.max) > 0) {
    const max = Math.max(1, Math.round(Number(freq.max)));
    const rawVal = Number(freq.value);
    const current = Number.isFinite(rawVal) ? Math.max(0, Math.min(max, Math.round(rawVal))) : max;
    const per = String(freq.per || "day");
    const isPerRound = per === "turn" || per === "round";
    const perLabel = FREQUENCY_PER_LABELS[per] ?? per;
    return {
      kind: isPerRound ? "per-round" : "per-encounter",
      per,
      max: isPerRound ? null : max,
      current: isPerRound ? null : current,
      perRoundMax: isPerRound ? max : null,
      rechargeDice: null,
      label: `${max}/${perLabel}`
    };
  }

  // 2. Explicit spell/innate location.uses ({ max, value })
  const locUses = sys.location?.uses;
  if (locUses && typeof locUses === "object" && Number(locUses.max) > 0) {
    const max = Math.max(1, Math.round(Number(locUses.max)));
    const rawVal = Number(locUses.value);
    const current = Number.isFinite(rawVal) ? Math.max(0, Math.min(max, Math.round(rawVal))) : max;
    return {
      kind: "per-encounter",
      per: "day",
      max,
      current,
      perRoundMax: null,
      rechargeDice: null,
      label: `${max}/day`
    };
  }

  const text = `${item?.name ?? ""} ${desc ?? ""}`.replace(/<[^>]+>/g, " ");

  // 3. Recharge dice in description (e.g. "can't use Breath Weapon again for 1d4 rounds")
  const rechargeMatch = text.match(/(?:again\s+for|recharge(?:\s+in)?)\s+(\d+d\d+)\s*rounds?/i);
  if (rechargeMatch) {
    return {
      kind: "recharge",
      per: "recharge",
      max: null,
      current: null,
      perRoundMax: 1,
      rechargeDice: rechargeMatch[1].toLowerCase(),
      label: `Recharge ${rechargeMatch[1].toLowerCase()} rds`
    };
  }

  // 4. Textual frequency ("once per day", "1/day", "twice per hour", "once per 10 minutes", "once per minute")
  const textFreqMatch = text.match(/\b(once|twice|\d+)\s*(?:times?\s*)?(?:per|\/)\s*(day|hour|10\s*minutes?|minute|round|turn)\b/i);
  if (textFreqMatch) {
    const countToken = textFreqMatch[1].toLowerCase();
    const max = countToken === "once" ? 1 : countToken === "twice" ? 2 : Math.max(1, parseInt(countToken, 10) || 1);
    const unitRaw = textFreqMatch[2].toLowerCase().replace(/\s+/g, "");
    const isPerRound = unitRaw === "round" || unitRaw === "turn";
    const perMap = {
      day: "day",
      hour: "PT1H",
      "10minute": "PT10M",
      "10minutes": "PT10M",
      minute: "PT1M",
      round: "round",
      turn: "turn"
    };
    const per = perMap[unitRaw] ?? "day";
    const perLabel = FREQUENCY_PER_LABELS[per] ?? unitRaw;
    return {
      kind: isPerRound ? "per-round" : "per-encounter",
      per,
      max: isPerRound ? null : max,
      current: isPerRound ? null : max,
      perRoundMax: isPerRound ? max : null,
      rechargeDice: null,
      label: `${max}/${perLabel}`
    };
  }

  return null;
}

/**
 * Normalize PF2e IWR arrays from actor.system.attributes.
 */
function extractIWR(actor) {
  const attrs = actor.system?.attributes ?? {};
  const immunities = (attrs.immunities ?? [])
    .map((im) => ({
      type: String(im?.type ?? im ?? "").toLowerCase(),
      exceptions: Array.isArray(im?.exceptions) ? im.exceptions.map((e) => String(e).toLowerCase()) : []
    }))
    .filter((im) => im.type);

  const weaknesses = (attrs.weaknesses ?? [])
    .map((wk) => ({
      type: String(wk?.type ?? "").toLowerCase(),
      value: Math.max(0, Number(wk?.value ?? 0)),
      exceptions: Array.isArray(wk?.exceptions) ? wk.exceptions.map((e) => String(e).toLowerCase()) : []
    }))
    .filter((wk) => wk.type && wk.value > 0);

  const resistances = (attrs.resistances ?? [])
    .map((rs) => ({
      type: String(rs?.type ?? "").toLowerCase(),
      value: Math.max(0, Number(rs?.value ?? 0)),
      exceptions: Array.isArray(rs?.exceptions) ? rs.exceptions.map((e) => String(e).toLowerCase()) : [],
      doubleVs: Array.isArray(rs?.doubleVs) ? rs.doubleVs.map((e) => String(e).toLowerCase()) : []
    }))
    .filter((rs) => rs.type && rs.value > 0);

  return { immunities, weaknesses, resistances };
}

/**
 * Extract held / equipped shield stats and whether the actor actually has the Shield Block feat/reaction.
 */
function extractShield(actor, items) {
  const held =
    actor.heldShield ??
    items.find((it) => it.type === "shield" && (it.isEquipped || it.system?.equipped?.carryType === "held"));
  if (!held) return null;
  const sys = held.system ?? {};
  const acBonus = Number(sys.acBonus ?? 2);
  const hardness = Number(sys.hardness ?? 5);
  const maxHp = Number(sys.hp?.max ?? 20);
  const currentHp = Number(sys.hp?.value ?? maxHp);
  const brokenThreshold = Number(sys.hp?.brokenThreshold ?? Math.floor(maxHp / 2));

  const hasShieldBlock = items.some((it) => {
    if (it.type !== "feat" && it.type !== "action") return false;
    const slug = toSlug(it.slug || it.name);
    return slug === "shield-block" || slug.startsWith("shield-block-");
  });

  return {
    id: held.id || held._id || "shield",
    name: held.name || "Shield",
    acBonus: Number.isFinite(acBonus) ? acBonus : 2,
    hardness: Number.isFinite(hardness) ? hardness : 5,
    maxHp: Number.isFinite(maxHp) ? maxHp : 20,
    currentHp: Number.isFinite(currentHp) ? currentHp : maxHp,
    brokenThreshold: Number.isFinite(brokenThreshold) ? brokenThreshold : Math.floor(maxHp / 2),
    broken: currentHp <= brokenThreshold,
    hasShieldBlock
  };
}

/**
 * Compute approximate weapon specialization flat damage bonus for a PC.
 */
function estimateWeaponSpecBonus(actor, item) {
  if (actor.type !== "character") return 0;
  const items = getItemsArray(actor);
  const hasGreaterSpec = items.some((i) => toSlug(i.slug || i.name).includes("greater-weapon-specialization"));
  const hasSpec = hasGreaterSpec || items.some((i) => toSlug(i.slug || i.name) === "weapon-specialization");
  if (!hasSpec) return 0;
  const rank = Number(item?.proficiencyRank ?? actor.system?.proficiencies?.attacks?.[item?.system?.category]?.rank ?? 2);
  if (hasGreaterSpec) return rank >= 4 ? 8 : rank === 3 ? 6 : rank === 2 ? 4 : 0;
  return rank >= 4 ? 4 : rank === 3 ? 3 : rank === 2 ? 2 : 0;
}

/**
 * Extract damage instances for a PC weapon item.
 */
function extractWeaponDamageInstances(actor, item, traits) {
  const sys = item?.system ?? {};
  const dmg = sys.damage ?? {};
  const runes = sys.runes ?? {};
  const strikingKey = typeof runes.striking === "number"
    ? ["", "striking", "greaterStriking", "majorStriking"][Math.min(3, Math.max(0, runes.striking))]
    : String(runes.striking ?? "");

  const baseDice = Number(dmg.dice ?? 1);
  const runeDice = STRIKING_RUNE_DICE[strikingKey] ?? 1;
  const totalDice = Math.max(baseDice, runeDice);
  const dieStr = String(dmg.die || "d6").replace(/^d/i, "");
  const dieFaces = parseInt(dieStr, 10) || 6;
  const dmgType = String(dmg.damageType || "bludgeoning").toLowerCase();

  const strMod = readMod(
    actor.abilities?.str?.mod,
    actor.system?.abilities?.str?.mod,
    0
  );
  const isRanged = Boolean(item?.isRanged) || (Number(sys.range) > 0 && !traits.some((t) => t.startsWith("thrown")));
  const isThrown = traits.some((t) => t === "thrown" || t.startsWith("thrown-"));
  const isPropulsive = traits.includes("propulsive");

  let abilityFlat = 0;
  if (!isRanged || isThrown) {
    abilityFlat = strMod;
  } else if (isPropulsive) {
    abilityFlat = strMod >= 0 ? Math.floor(strMod / 2) : strMod;
  }

  const bonusDmg = Number(sys.bonusDamage?.value ?? 0) + estimateWeaponSpecBonus(actor, item);
  const flatTotal = abilityFlat + bonusDmg;
  const mainFormula = formatParsedDice({
    terms: [{ count: totalDice, faces: dieFaces }],
    flat: flatTotal
  });

  const isMagical =
    Number(runes.potency ?? 0) > 0 ||
    totalDice > baseDice ||
    (Array.isArray(runes.property) && runes.property.length > 0) ||
    traits.includes("magical");

  const material = sys.material?.type ? String(sys.material.type).toLowerCase() : null;
  const instances = [
    {
      formula: mainFormula,
      type: dmgType,
      category: null,
      material,
      isMagical,
      traits: [...traits]
    }
  ];

  const propertyRunes = Array.isArray(runes.property) ? runes.property : [];
  for (const rune of propertyRunes) {
    const info = PROPERTY_RUNE_DAMAGE[rune];
    if (info) {
      instances.push({
        formula: info.formula,
        type: info.type,
        category: null,
        material: null,
        isMagical: true,
        traits: [...(info.traits ?? []), "magical"]
      });
    }
  }

  const splashVal = Number(sys.splashDamage?.value ?? 0);
  if (splashVal > 0) {
    instances.push({
      formula: String(splashVal),
      type: dmgType,
      category: "splash",
      isSplash: true,
      isMagical,
      traits: ["splash"]
    });
  }

  return { instances, strikingDice: totalDice, isMagical };
}

/**
 * Extract damage instances for an NPC "melee" item (which represents both melee and ranged NPC strikes).
 */
function extractNpcMeleeDamageInstances(item, traits) {
  const sys = item?.system ?? {};
  const rolls = sys.damageRolls && typeof sys.damageRolls === "object"
    ? Object.values(sys.damageRolls)
    : [];
  const isMagical = traits.includes("magical");
  const instances = [];

  for (const r of rolls) {
    if (!r?.damage) continue;
    const parsed = parseDiceFormula(r.damage);
    if (!parsed.valid) continue;
    instances.push({
      formula: parsed.normalized,
      type: String(r.damageType || "bludgeoning").toLowerCase(),
      category: r.category ? String(r.category).toLowerCase() : null,
      material: null,
      isMagical,
      traits: [...traits]
    });
  }

  if (instances.length === 0) {
    instances.push({
      formula: "1d4",
      type: "bludgeoning",
      category: null,
      material: null,
      isMagical,
      traits: [...traits]
    });
  }

  const baseDiceCount = parseDiceFormula(instances[0].formula).terms[0]?.count ?? 1;
  return { instances, strikingDice: Math.max(1, baseDiceCount), isMagical };
}

/**
 * Format a compact human-readable Strike summary for UI display.
 */
export function formatStrikeSummary(strike) {
  const atkSign = strike.attackMod >= 0 ? `+${strike.attackMod}` : `${strike.attackMod}`;
  const dmgText = (strike.damageInstances ?? [])
    .map((d) => `${d.formula} ${d.type}${d.category ? ` (${d.category})` : ""}`)
    .join(" + ");
  const rangeText = strike.isRanged
    ? `Ranged ${strike.rangeIncrement || 30} ft${strike.reload > 0 ? ` (Reload ${strike.reload})` : ""}`
    : `Melee ${strike.reach || 5} ft`;
  return `${atkSign} | ${dmgText} | ${rangeText}`;
}

function detectWeaponHands(itemSys, item) {
  if (Number(item?.hands) === 2) return 2;
  const usage = String(itemSys?.usage?.value ?? "").toLowerCase();
  if (usage.includes("two-hands") || usage === "held-in-two-hands") return 2;
  const handsHeld = Number(itemSys?.equipped?.handsHeld ?? 0);
  if (handsHeld === 2) return 2;
  return 1;
}

/**
 * Extract all available Strikes from a PF2e actor (prepared system.actions first, item fallback second).
 */
export function extractStrikes(actor) {
  const items = getItemsArray(actor);
  const strikes = [];
  const seenIds = new Set();

  const preparedActions = Array.isArray(actor.system?.actions) ? actor.system.actions : [];
  for (let idx = 0; idx < preparedActions.length; idx++) {
    const act = preparedActions[idx];
    if (!act) continue;
    if (act.type && act.type !== "strike") continue;
    const item = act.item ?? items.find((i) => i.id === act.itemId || i._id === act.itemId) ?? null;
    const itemSys = item?.system ?? {};
    const traits = normalizeTraits(act.traits?.map?.((t) => t?.name ?? t) ?? itemSys.traits);
    const id = String(act.id || item?.id || item?._id || `strike-${idx}`);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const attackMod = readMod(act.totalModifier, act.bonus?.value, itemSys.bonus?.value, 0);
    const isNpcMelee = item?.type === "melee" || actor.type === "npc";

    const dmgInfo = isNpcMelee && item?.type === "melee"
      ? extractNpcMeleeDamageInstances(item, traits)
      : item?.type === "weapon"
        ? extractWeaponDamageInstances(actor, item, traits)
        : extractNpcMeleeDamageInstances(item ?? { system: { damageRolls: act.damageRolls } }, traits);

    const rangeFromItem = Number(itemSys.range ?? 0);
    const rangeFromTrait = parseRangeFromTraits(traits);
    const isRanged =
      Boolean(act.isRanged) ||
      itemSys.weaponType?.value === "ranged" ||
      rangeFromItem > 0 ||
      traits.some((t) => t.startsWith("range-increment") || t.startsWith("range-"));
    const rangeIncrement = isRanged ? (rangeFromItem || rangeFromTrait || 30) : 0;
    const reach = isRanged ? 0 : parseReachFromTraits(traits);
    const reload = isRanged ? parseReload(itemSys, traits) : 0;
    const deadlyDie = parseTraitDie(traits, "deadly");
    const fatalDie = parseTraitDie(traits, "fatal");
    const deadlyDiceCount = dmgInfo.strikingDice >= 4 ? 3 : dmgInfo.strikingDice >= 3 ? 2 : 1;
    const hands = isNpcMelee ? 1 : detectWeaponHands(itemSys, item);

    const isEquipped =
      actor.type === "npc" ||
      (act.ready !== false &&
        item?.isEquipped !== false &&
        itemSys.equipped?.carryType !== "stowed" &&
        itemSys.equipped?.carryType !== "dropped");

    const strikeObj = {
      id,
      slug: toSlug(act.slug || act.label || item?.name || `strike-${idx}`),
      name: String(act.label || item?.name || `Strike ${idx + 1}`),
      attackMod,
      isRanged,
      rangeIncrement,
      reach,
      reload,
      hands,
      traits,
      agile: traits.includes("agile"),
      forceful: traits.includes("forceful"),
      backswing: traits.includes("backswing"),
      sweep: traits.includes("sweep"),
      deadlyDie,
      deadlyDiceCount,
      fatalDie,
      strikingDice: dmgInfo.strikingDice,
      isMagical: dmgInfo.isMagical,
      damageInstances: dmgInfo.instances,
      enabledByDefault: isEquipped
    };
    strikeObj.summary = formatStrikeSummary(strikeObj);
    strikes.push(strikeObj);
  }

  if (strikes.length === 0) {
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (item.type !== "melee" && item.type !== "weapon") continue;
      const itemSys = item.system ?? {};
      const traits = normalizeTraits(itemSys.traits);
      const id = String(item.id || item._id || `item-strike-${idx}`);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const isNpcMelee = item.type === "melee";
      const dmgInfo = isNpcMelee
        ? extractNpcMeleeDamageInstances(item, traits)
        : extractWeaponDamageInstances(actor, item, traits);

      const level = readMod(actor.level, actor.system?.details?.level?.value, 1);
      const fallbackAtk = isNpcMelee
        ? readMod(itemSys.bonus?.value, 6 + level)
        : readMod(
            itemSys.bonus?.value,
            Number(itemSys.runes?.potency ?? 0) +
              readMod(actor.abilities?.str?.mod, actor.system?.abilities?.str?.mod, 3) +
              level + 2
          );

      const rangeFromItem = Number(itemSys.range ?? 0);
      const rangeFromTrait = parseRangeFromTraits(traits);
      const isRanged =
        itemSys.weaponType?.value === "ranged" ||
        rangeFromItem > 0 ||
        traits.some((t) => t.startsWith("range-increment") || t.startsWith("range-"));
      const rangeIncrement = isRanged ? (rangeFromItem || rangeFromTrait || 30) : 0;
      const reach = isRanged ? 0 : parseReachFromTraits(traits);
      const reload = isRanged ? parseReload(itemSys, traits) : 0;
      const deadlyDie = parseTraitDie(traits, "deadly");
      const fatalDie = parseTraitDie(traits, "fatal");
      const deadlyDiceCount = dmgInfo.strikingDice >= 4 ? 3 : dmgInfo.strikingDice >= 3 ? 2 : 1;
      const hands = isNpcMelee ? 1 : detectWeaponHands(itemSys, item);

      const strikeObj = {
        id,
        slug: toSlug(item.slug || item.name || `strike-${idx}`),
        name: String(item.name || `Strike ${idx + 1}`),
        attackMod: fallbackAtk,
        isRanged,
        rangeIncrement,
        reach,
        reload,
        hands,
        traits,
        agile: traits.includes("agile"),
        forceful: traits.includes("forceful"),
        backswing: traits.includes("backswing"),
        sweep: traits.includes("sweep"),
        deadlyDie,
        deadlyDiceCount,
        fatalDie,
        strikingDice: dmgInfo.strikingDice,
        isMagical: dmgInfo.isMagical,
        damageInstances: dmgInfo.instances,
        enabledByDefault: itemSys.equipped?.carryType !== "stowed" && itemSys.equipped?.carryType !== "dropped"
      };
      strikeObj.summary = formatStrikeSummary(strikeObj);
      strikes.push(strikeObj);
    }
  }

  if (strikes.length > 0 && !strikes.some((s) => s.enabledByDefault)) {
    strikes[0].enabledByDefault = true;
  }

  return strikes;
}

/**
 * Compute heightened damage/healing formulas for a structured PF2e spell at a specific castRank.
 */
function computeHeightenedSpellInstances(spellSys, baseRank, castRank, traits) {
  const rawDamage = spellSys?.damage && typeof spellSys.damage === "object" ? spellSys.damage : {};
  const entries = Object.entries(rawDamage);
  if (entries.length === 0) return { damageInstances: [], healFormula: null };

  const heightening = spellSys?.heightening ?? null;
  const rankDiff = Math.max(0, castRank - baseRank);

  const damageInstances = [];
  let healFormula = null;

  for (const [key, entry] of entries) {
    if (!entry?.formula) continue;
    let formula = String(entry.formula);

    if (rankDiff > 0 && heightening?.type === "interval") {
      const interval = Math.max(1, Number(heightening.interval ?? 1));
      const steps = Math.floor(rankDiff / interval);
      const deltaFormula = heightening.damage?.[key];
      if (steps > 0 && deltaFormula) {
        const baseParsed = parseDiceFormula(formula);
        const deltaParsed = parseDiceFormula(deltaFormula);
        if (baseParsed.valid && deltaParsed.valid) {
          const mergedTerms = baseParsed.terms.map((t) => ({ ...t }));
          for (const dt of deltaParsed.terms) {
            const existing = mergedTerms.find((t) => t.faces === dt.faces);
            if (existing) existing.count += dt.count * steps;
            else mergedTerms.push({ count: dt.count * steps, faces: dt.faces });
          }
          formula = formatParsedDice({
            terms: mergedTerms,
            flat: baseParsed.flat + deltaParsed.flat * steps
          });
        }
      }
    } else if (rankDiff > 0 && heightening?.type === "fixed" && heightening.levels) {
      const applicableLevels = Object.keys(heightening.levels)
        .map((k) => parseInt(k, 10))
        .filter((lvl) => Number.isFinite(lvl) && lvl <= castRank)
        .sort((a, b) => b - a);
      for (const lvl of applicableLevels) {
        const override = heightening.levels[String(lvl)]?.damage?.[key]?.formula;
        if (override) {
          formula = String(override);
          break;
        }
      }
    }

    const parsed = parseDiceFormula(formula);
    if (!parsed.valid) continue;

    const kinds = Array.isArray(entry.kinds) ? entry.kinds.map((k) => String(k).toLowerCase()) : [];
    const isHeal = kinds.includes("healing") || (traits.includes("healing") && !kinds.includes("damage"));
    if (isHeal) {
      healFormula = parsed.normalized;
    } else {
      damageInstances.push({
        formula: parsed.normalized,
        type: String(entry.type || "untyped").toLowerCase(),
        category: entry.category ? String(entry.category).toLowerCase() : null,
        isMagical: true,
        isArea: Boolean(spellSys?.area?.value),
        traits: [...traits, "magical"]
      });
    }
  }

  return { damageInstances, healFormula };
}

/**
 * Classify a single PF2e spell item into a structured combat simulator SpellAction (or null if unmodeled).
 */
function classifySpellItem(spell, entryId, castRank, actorLevel) {
  const sys = spell.system ?? {};
  const traits = normalizeTraits(sys.traits);
  const slug = toSlug(spell.slug || spell.name);
  const baseRank = Math.max(1, Number(sys.level?.value ?? 1));
  const isCantrip = traits.includes("cantrip");
  const isFocus = traits.includes("focus");
  const isRitual = Boolean(sys.ritual) || traits.includes("ritual");
  if (isRitual) return null;

  const effectiveRank = isCantrip
    ? Math.max(1, Math.ceil(Math.max(1, actorLevel) / 2))
    : Math.max(baseRank, castRank || baseRank);

  const actionCost = parseCastActions(sys.time?.value);
  if (actionCost === 0 || actionCost > 3) return null;

  const rangeStr = String(sys.range?.value ?? "30 feet");
  const rangeMatch = rangeStr.match(/(\d+)\s*feet/i);
  const rangeFt = rangeStr.toLowerCase().includes("touch") ? 5 : rangeMatch ? parseInt(rangeMatch[1], 10) : 30;
  const areaSize = Number(sys.area?.value ?? 0);
  const areaType = sys.area?.type ? String(sys.area.type).toLowerCase() : null;
  const targetText = String(sys.target?.value ?? "").toLowerCase();
  const explicitTargetMatch = targetText.match(/\b(1|2|3|4|5)\s+(?:or\s+2\s+)?creatures?\b/i);
  let maxTargets = 1;
  if (areaSize > 0) {
    maxTargets = areaSize >= 20 ? 4 : areaSize >= 10 ? 3 : 2;
  } else if (targetText.includes("1 or 2 creatures") || targetText.includes("2 creatures")) {
    maxTargets = 2;
  } else if (explicitTargetMatch) {
    maxTargets = Math.max(1, parseInt(explicitTargetMatch[1], 10));
  }

  const freqMeta = extractFrequencyMeta(spell, sys.description?.value ?? "");

  const baseMeta = {
    id: `${entryId}:${spell.id || spell._id || slug}:r${effectiveRank}`,
    itemId: String(spell.id || spell._id || slug),
    entryId,
    slug,
    name: String(spell.name || slug),
    baseRank,
    castRank: effectiveRank,
    isCantrip,
    isFocus,
    actionCost,
    rangeFt,
    areaSize,
    areaType,
    maxTargets,
    traits,
    frequency: freqMeta,
    usesLabel: freqMeta?.label || (isCantrip ? "At Will" : isFocus ? "Focus" : `Slot R${effectiveRank}`),
    enabledByDefault: true
  };

  const curated = CURATED_SPELLS[slug];
  if (curated) {
    if (curated.role === "auto-hit") {
      const steps = Math.floor(Math.max(0, effectiveRank - 1) / (curated.heightenInterval || 2)) + 1;
      return {
        ...baseMeta,
        role: "auto-hit",
        actionCost: Math.min(3, curated.actionCost),
        scalableActions: Boolean(curated.scalableActions),
        damageInstances: [
          {
            formula: formatParsedDice({ terms: [{ count: steps, faces: 4 }], flat: steps }),
            type: curated.damageType || "force",
            category: null,
            isMagical: true,
            traits: [...traits, "force", "magical"]
          }
        ],
        roleBadge: "AUTO-DMG"
      };
    }

    if (curated.role === "heal") {
      let healFormula;
      if (curated.healPerRankDice) {
        const parsed = parseDiceFormula(curated.healPerRankDice);
        const faces = parsed.terms[0]?.faces ?? 8;
        healFormula = formatParsedDice({
          terms: [{ count: effectiveRank, faces }],
          flat: (curated.healPerRankFlat || 0) * effectiveRank
        });
      } else {
        healFormula = String((curated.healPerRankFlat || 6) * effectiveRank);
      }
      return {
        ...baseMeta,
        role: "heal",
        actionCost: curated.actionCost,
        healFormula,
        roleBadge: "HEAL"
      };
    }

    if (curated.role === "buff" || curated.role === "debuff") {
      let targets = maxTargets;
      if (curated.multiTargetAtRank && effectiveRank >= curated.multiTargetAtRank) {
        targets = Math.max(targets, curated.multiTargetCount || 3);
      }
      return {
        ...baseMeta,
        role: curated.role,
        actionCost: curated.actionCost,
        save: curated.save ?? null,
        effectKey: curated.effect,
        partyWide: Boolean(curated.partyWide),
        selfOnly: Boolean(curated.selfOnly),
        maxTargets: targets,
        roleBadge: curated.role === "buff" ? "BUFF" : "DEBUFF"
      };
    }
  }

  const { damageInstances, healFormula } = computeHeightenedSpellInstances(sys, baseRank, effectiveRank, traits);

  if (healFormula && damageInstances.length === 0) {
    return {
      ...baseMeta,
      role: "heal",
      healFormula,
      roleBadge: "HEAL"
    };
  }

  if (damageInstances.length > 0) {
    const saveStat = sys.defense?.save?.statistic ? String(sys.defense.save.statistic).toLowerCase() : null;
    const isBasicSave = sys.defense?.save?.basic !== false;
    const isAttackSpell = traits.includes("attack") || sys.defense?.passive?.statistic === "ac";

    if (saveStat && ["fortitude", "reflex", "will"].includes(saveStat)) {
      return {
        ...baseMeta,
        role: "damage-save",
        save: saveStat,
        basicSave: isBasicSave,
        damageInstances,
        roleBadge: areaSize > 0 || maxTargets > 1 ? "AoE DMG" : "SAVE DMG"
      };
    }

    if (isAttackSpell) {
      return {
        ...baseMeta,
        role: "damage-attack",
        damageInstances,
        roleBadge: "ATK DMG"
      };
    }

    if (areaSize > 0) {
      return {
        ...baseMeta,
        role: "damage-save",
        save: "reflex",
        basicSave: true,
        damageInstances,
        roleBadge: "AoE DMG"
      };
    }
    return {
      ...baseMeta,
      role: "damage-attack",
      damageInstances,
      roleBadge: "ATK DMG"
    };
  }

  return null;
}

/**
 * Extract all spellcasting entries, slot pools (max + current), prepared counts (max + unexpended),
 * innate uses/frequencies, focus pool (max + current), modeled spells, and unmodeled spell names.
 */
export function extractSpellcasting(actor, items, level) {
  const entryItems = items.filter((i) => i.type === "spellcastingEntry");
  const spellItems = items.filter((i) => i.type === "spell");
  const spellById = new Map(spellItems.map((s) => [String(s.id || s._id), s]));

  const entries = [];
  const modeledSpells = [];
  const unmodeledSpells = [];
  const seenUnmodeled = new Set();

  const focusMax = Math.max(
    0,
    Math.round(readMod(actor.system?.resources?.focus?.max, actor.system?.resources?.focus?.value, 0))
  );
  const focusCurrent = Math.max(
    0,
    Math.min(focusMax, Math.round(readMod(actor.system?.resources?.focus?.value, focusMax, 0)))
  );

  for (const entry of entryItems) {
    const entryId = String(entry.id || entry._id || entry.name);
    const sys = entry.system ?? {};
    const prepType = String(sys.prepared?.value || "prepared").toLowerCase(); // prepared | spontaneous | innate | focus
    const tradition = String(sys.tradition?.value || "arcane").toLowerCase();

    const spellAttack = readMod(entry.statistic?.check?.mod, sys.spelldc?.value, 6 + level);
    const spellDC = readMod(entry.statistic?.dc?.value, sys.spelldc?.dc, spellAttack + 10);

    const slotsMax = {};
    const slotsCurrent = {};
    const rawSlots = sys.slots ?? {};
    let hasPreparedSlotTable = false;

    for (let r = 1; r <= 10; r++) {
      const slotObj = rawSlots[`slot${r}`];
      const max = Math.max(0, Number(slotObj?.max ?? 0));
      const rawVal = slotObj?.value;
      const val = Number.isFinite(Number(rawVal)) ? Math.max(0, Math.min(max, Number(rawVal))) : max;
      if (max > 0) {
        slotsMax[r] = max;
        slotsCurrent[r] = val;
      }
      const prepRaw = slotObj?.prepared;
      if (
        prepType === "prepared" &&
        ((Array.isArray(prepRaw) && prepRaw.length > 0) ||
          (prepRaw && typeof prepRaw === "object" && Object.keys(prepRaw).length > 0))
      ) {
        hasPreparedSlotTable = true;
      }
    }

    const entrySpells = spellItems.filter((s) => String(s.system?.location?.value || "") === entryId);
    const innateUses = {};

    // Prepared casters: build exact max & remaining (unexpended) prepared counts per spell+rank
    if (prepType === "prepared" && hasPreparedSlotTable) {
      const maxCountByKey = new Map();
      const curCountByKey = new Map();
      const repByKey = new Map();

      for (let r = 1; r <= 10; r++) {
        const slotObj = rawSlots[`slot${r}`];
        const prepList = Array.isArray(slotObj?.prepared)
          ? slotObj.prepared
          : slotObj?.prepared && typeof slotObj.prepared === "object"
            ? Object.values(slotObj.prepared)
            : [];
        for (const p of prepList) {
          if (!p?.id) continue;
          const sp = spellById.get(String(p.id));
          if (!sp) continue;
          const key = `${sp.id || sp._id}:r${r}`;
          maxCountByKey.set(key, (maxCountByKey.get(key) || 0) + 1);
          if (!p.expended) {
            curCountByKey.set(key, (curCountByKey.get(key) || 0) + 1);
          } else if (!curCountByKey.has(key)) {
            curCountByKey.set(key, 0);
          }
          repByKey.set(key, { spell: sp, castRank: r });
        }
      }

      for (const [key, inst] of repByKey.entries()) {
        const classified = classifySpellItem(inst.spell, entryId, inst.castRank, level);
        if (classified) {
          const maxPrep = maxCountByKey.get(key) || 0;
          const curPrep = curCountByKey.get(key) || 0;
          classified.isPreparedSlot = true;
          classified.preparedCount = maxPrep;
          classified.preparedCurrentCount = curPrep;
          classified.usesLabel = curPrep !== maxPrep ? `${curPrep}/${maxPrep} prep` : `${maxPrep}× prep`;
          modeledSpells.push(classified);
        } else if (!seenUnmodeled.has(inst.spell.name)) {
          seenUnmodeled.add(inst.spell.name);
          unmodeledSpells.push(inst.spell.name);
        }
      }
    }

    // Register cantrips, focus, innate, spontaneous, or fallback prepared entries without a prepared table
    for (const sp of entrySpells) {
      const traits = normalizeTraits(sp.system?.traits);
      const isCantrip = traits.includes("cantrip");
      const isFocus = traits.includes("focus") || prepType === "focus";

      // CRITICAL: If a prepared caster HAS a prepared slot table, NEVER cast unprepared spellbook spells!
      if (prepType === "prepared" && hasPreparedSlotTable && !isCantrip && !isFocus) {
        continue;
      }

      const baseRank = Math.max(1, Number(sp.system?.level?.value ?? 1));
      const castRank = isCantrip || isFocus
        ? Math.max(1, Math.ceil(Math.max(1, level) / 2))
        : Number(sp.system?.location?.heightenedLevel ?? baseRank);

      const classified = classifySpellItem(sp, entryId, castRank, level);
      if (classified) {
        if (isFocus) {
          classified.isFocus = true;
          classified.usesLabel = classified.frequency?.label || "Focus";
        } else if (prepType === "innate" && !isCantrip) {
          const isAtWill =
            /\bat[\s-]will\b/i.test(String(sp.name || "")) ||
            (sp.system?.location?.uses === null && !classified.frequency);
          if (isAtWill) {
            classified.isInnateAtWill = true;
            classified.usesLabel = "At Will";
          } else {
            const usesMax = classified.frequency?.max ?? Math.max(1, Number(sp.system?.location?.uses?.max ?? 1));
            const usesCur =
              classified.frequency?.current ??
              (Number.isFinite(Number(sp.system?.location?.uses?.value))
                ? Math.max(0, Math.min(usesMax, Number(sp.system.location.uses.value)))
                : usesMax);
            classified.innateUses = usesMax;
            classified.innateCurrentUses = usesCur;
            classified.usesLabel = classified.frequency?.label || (usesCur !== usesMax ? `${usesCur}/${usesMax}/day` : `${usesMax}/day`);
            innateUses[classified.id] = usesMax;
          }
        }
        modeledSpells.push(classified);
      } else if (!seenUnmodeled.has(sp.name)) {
        seenUnmodeled.add(sp.name);
        unmodeledSpells.push(sp.name);
      }
    }

    entries.push({
      id: entryId,
      name: String(entry.name || `${tradition} ${prepType}`),
      tradition,
      prepType,
      hasPreparedSlotTable,
      spellAttack,
      spellDC,
      slots: slotsMax,
      slotsCurrent,
      innateUses
    });
  }

  return { entries, modeledSpells, unmodeledSpells, focusMax, focusCurrent };
}

/**
 * Parse inline PF2e @Damage and @Check tags from an NPC special ability description.
 */
function parseNpcSpecialAbility(item) {
  const sys = item.system ?? {};
  const desc = String(sys.description?.value ?? "");
  const actType = sys.actionType?.value ?? "passive";
  const actCount = Number(sys.actions?.value ?? 2);
  if (actType !== "action" || actCount < 1 || actCount > 3) return null;
  if (!/@Damage\[/i.test(desc) || !/@Check\[/i.test(desc)) return null;

  const dmgMatch =
    desc.match(/@Damage\[\(?([^|\]]+?)\)?\[([a-z]+)\]\]/i) ||
    desc.match(/@Damage\[([^|\]]+?)\]/i);

  // Match @Check[type:reflex|dc:24], @Check[reflex|dc:24], or @Check[dc:24|type:reflex]
  const chkBlockMatch = desc.match(/@Check\[([^\]]+)\]/i);
  if (!dmgMatch || !chkBlockMatch) return null;
  const chkInner = chkBlockMatch[1];
  const saveMatch = chkInner.match(/(?:^|\|)(?:type:)?(fortitude|reflex|will)(?:\||$)/i);
  const dcMatch = chkInner.match(/(?:^|\|)dc:(\d+)(?:\||$)/i);
  if (!saveMatch || !dcMatch) return null;

  const parsed = parseDiceFormula(dmgMatch[1]);
  if (!parsed.valid) return null;

  const freq = extractFrequencyMeta(item, desc);
  const areaMatch = desc.match(/(\d+)-foot\s+(?:cone|line|burst|emanation)/i);
  const areaSize = areaMatch ? parseInt(areaMatch[1], 10) : 30;
  const maxTargets = areaSize >= 30 ? 3 : areaSize >= 15 ? 2 : 1;

  // Enforce exact frequency if specified; if recharge dice exist use that; otherwise default 1/encounter
  let usesMax = null;
  let usesCurrent = null;
  let rechargeDice = null;
  let usesLabel = "1/fight";

  if (freq) {
    if (freq.kind === "recharge") {
      rechargeDice = freq.rechargeDice;
      usesLabel = freq.label;
    } else if (freq.kind === "per-encounter") {
      usesMax = freq.max;
      usesCurrent = freq.current;
      usesLabel = freq.label;
    } else if (freq.kind === "per-round") {
      usesLabel = freq.label;
    }
  } else {
    // Conservative default when no frequency/recharge is explicitly stated: 1 use per encounter
    usesMax = 1;
    usesCurrent = 1;
  }

  return {
    id: String(item.id || item._id || toSlug(item.name)),
    name: String(item.name || "Special Ability"),
    actionCost: actCount,
    formula: parsed.normalized,
    damageType: (dmgMatch[2] || "fire").toLowerCase(),
    save: saveMatch[1].toLowerCase(),
    dc: parseInt(dcMatch[1], 10),
    basicSave: !/non-basic/i.test(desc),
    maxTargets,
    areaSize,
    usesMax,
    usesCurrent,
    rechargeDice,
    rechargeRounds: rechargeDice ? null : 0,
    usesLabel
  };
}

/**
 * Auto-detect high-impact PF2e class & monster combat riders and collect unmodeled prose features.
 */
function extractRidersAndUnmodeled(actor, items, level) {
  const riders = {
    sneakAttackDice: 0,
    rageDamage: 0,
    flurryOfBlows: false,
    doubleSlice: false,
    viciousSwing: false,
    reactiveStrike: false,
    battleMedicine: false,
    battleMedicineFreq: null,
    specialAbilities: [],
    breathWeapon: null
  };

  const unmodeledFeatures = [];
  const seenUnmodeled = new Set();

  const knownModeledSlugs = new Set([
    "sneak-attack",
    "rage",
    "flurry-of-blows",
    "double-slice",
    "vicious-swing",
    "power-attack",
    "reactive-strike",
    "attack-of-opportunity",
    "battle-medicine",
    "shield-block",
    "weapon-specialization",
    "greater-weapon-specialization",
    "darkvision",
    "low-light-vision",
    "scent",
    "tremorsense"
  ]);

  for (const item of items) {
    if (item.type !== "feat" && item.type !== "action") continue;
    const slug = toSlug(item.slug || item.name);
    const sys = item.system ?? {};

    if (slug === "sneak-attack" || slug.startsWith("sneak-attack-")) {
      riders.sneakAttackDice = level >= 17 ? 4 : level >= 11 ? 3 : level >= 5 ? 2 : 1;
      continue;
    }
    if (slug === "rage") {
      riders.rageDamage = level >= 15 ? 6 : level >= 7 ? 4 : 2;
      continue;
    }
    if (slug === "flurry-of-blows") {
      riders.flurryOfBlows = true;
      continue;
    }
    if (slug === "double-slice") {
      riders.doubleSlice = true;
      continue;
    }
    if (slug === "vicious-swing" || slug === "power-attack") {
      riders.viciousSwing = true;
      continue;
    }
    if (slug === "reactive-strike" || slug === "attack-of-opportunity") {
      riders.reactiveStrike = true;
      continue;
    }
    if (slug === "battle-medicine") {
      riders.battleMedicine = true;
      riders.battleMedicineFreq = extractFrequencyMeta(item, sys.description?.value ?? "");
      continue;
    }

    // Detect ALL structured NPC AoE / save special abilities (Breath Weapons, Trample, etc.)
    if (actor.type === "npc") {
      const parsedSpecial = parseNpcSpecialAbility(item);
      if (parsedSpecial) {
        riders.specialAbilities.push(parsedSpecial);
        if (!riders.breathWeapon) riders.breathWeapon = parsedSpecial;
        continue;
      }
    }

    const actType = sys.actionType?.value ?? "passive";
    if (
      !knownModeledSlugs.has(slug) &&
      (actType === "action" || actType === "reaction" || (item.type === "feat" && sys.category === "class"))
    ) {
      if (!seenUnmodeled.has(item.name)) {
        seenUnmodeled.add(item.name);
        unmodeledFeatures.push(item.name);
      }
    }
  }

  return { riders, unmodeledFeatures };
}

/**
 * Extract a complete, immutable, serializable CombatantSnapshot from a PF2e Actor.
 */
export function extractActorSnapshot(actor) {
  if (!actor || typeof actor !== "object") {
    throw new Error("Cannot snapshot null or invalid actor.");
  }
  if (!SUPPORTED_COMBATANT_TYPES.includes(actor.type)) {
    throw new Error(`Unsupported actor type "${actor.type}". Only PF2e characters and NPCs can be simulated.`);
  }

  const sys = actor.system ?? {};
  const items = getItemsArray(actor);
  const level = Math.round(readMod(actor.level, sys.details?.level?.value, 1));

  const maxHp = Math.max(1, Math.round(readMod(sys.attributes?.hp?.max, actor.hitPoints?.max, 20)));
  const currentHp = Math.max(
    1,
    Math.min(maxHp, Math.round(readMod(sys.attributes?.hp?.value, actor.hitPoints?.value, maxHp)))
  );
  const tempHp = Math.max(0, Math.round(readMod(sys.attributes?.hp?.temp, 0)));

  const ac = Math.max(1, Math.round(readMod(actor.armorClass?.value, sys.attributes?.ac?.value, 10 + level)));

  const saves = {
    fortitude: Math.round(readMod(actor.saves?.fortitude?.mod, sys.saves?.fortitude?.value, 4 + level)),
    reflex: Math.round(readMod(actor.saves?.reflex?.mod, sys.saves?.reflex?.value, 4 + level)),
    will: Math.round(readMod(actor.saves?.will?.mod, sys.saves?.will?.value, 4 + level))
  };

  const perception = Math.round(
    readMod(actor.perception?.mod, sys.perception?.mod, sys.attributes?.perception?.value, 4 + level)
  );
  const initiativeMod = Math.round(readMod(actor.initiative?.mod, perception));

  const speed = Math.max(
    5,
    Math.round(readMod(sys.movement?.speeds?.land?.value, sys.attributes?.speed?.value, 25))
  );

  const skills = {
    intimidation: readNullableMod(actor.skills?.intimidation?.mod, sys.skills?.intimidation?.base),
    athletics: readNullableMod(actor.skills?.athletics?.mod, sys.skills?.athletics?.base),
    medicine: readNullableMod(actor.skills?.medicine?.mod, sys.skills?.medicine?.base)
  };

  const iwr = extractIWR(actor);
  const shield = extractShield(actor, items);
  const strikes = extractStrikes(actor);
  const { entries: spellcasting, modeledSpells, unmodeledSpells, focusMax, focusCurrent } = extractSpellcasting(actor, items, level);
  const { riders, unmodeledFeatures } = extractRidersAndUnmodeled(actor, items, level);

  const rawAdj = sys.attributes?.adjustment;
  const baseAdjustment = rawAdj === "elite" || rawAdj === "weak" ? rawAdj : "normal";

  const hasSpells = modeledSpells.length > 0;
  const prefersRanged =
    strikes.length > 0
      ? strikes.filter((s) => s.enabledByDefault).every((s) => s.isRanged)
      : hasSpells;

  return {
    uuid: String(actor.uuid || actor.id || actor._id || toSlug(actor.name)),
    id: String(actor.id || actor._id || toSlug(actor.name)),
    name: String(actor.name || "Unnamed Combatant"),
    img: String(actor.img || "icons/svg/mystery-man.svg"),
    actorType: actor.type,
    isPC: actor.type === "character",
    level,
    baseAdjustment,
    appliedAdjustment: baseAdjustment,
    maxHp,
    currentHp,
    tempHp,
    ac,
    saves,
    perception,
    initiativeMod,
    speed,
    skills,
    iwr,
    shield,
    strikes,
    spellcasting,
    spells: modeledSpells,
    focusMax,
    focusCurrent,
    riders,
    prefersRanged,
    unmodeledSpells,
    unmodeledFeatures
  };
}

/**
 * Create default per-roster-entry loadout & tactical configuration from a snapshot.
 */
export function createDefaultLoadoutConfig(snapshot) {
  const hasShield = Boolean(snapshot.shield && !snapshot.shield.broken);
  const hasShieldBlock = Boolean(hasShield && snapshot.shield?.hasShieldBlock);
  const hasSpells = (snapshot.spells?.length ?? 0) > 0;
  const hasHealSpells = (snapshot.spells ?? []).some((sp) => sp.role === "heal");
  const hasBattleMed = Boolean(snapshot.riders?.battleMedicine) && typeof snapshot.skills?.medicine === "number";
  const hasIntimidation = typeof snapshot.skills?.intimidation === "number";

  return {
    weaponMode: "optimal", // optimal (equipped/ready) | custom
    enabledStrikeIds: (snapshot.strikes ?? [])
      .filter((s) => s.enabledByDefault)
      .map((s) => s.id),
    spellMode: hasSpells ? "optimal" : "none", // optimal | conserve | cantrips-focus | none
    enabledSpellIds: (snapshot.spells ?? [])
      .filter((sp) => sp.enabledByDefault)
      .map((sp) => sp.id),
    tactics: {
      allowHealing: hasHealSpells || hasBattleMed,
      raiseShield: hasShield,
      shieldBlock: hasShieldBlock,
      demoralize: hasIntimidation,
      flanking: !snapshot.prefersRanged,
      reactiveStrike: Boolean(snapshot.riders?.reactiveStrike),
      sneakAttack: (snapshot.riders?.sneakAttackDice ?? 0) > 0,
      rage: (snapshot.riders?.rageDamage ?? 0) > 0,
      flurryOfBlows: Boolean(snapshot.riders?.flurryOfBlows),
      doubleSlice: Boolean(snapshot.riders?.doubleSlice),
      viciousSwing: Boolean(snapshot.riders?.viciousSwing),
      battleMedicine: hasBattleMed,
      breathWeapon: (snapshot.riders?.specialAbilities?.length ?? 0) > 0 || Boolean(snapshot.riders?.breathWeapon)
    },
    overrides: {
      attackBonus: 0,
      damageBonusFormula: "",
      acBonus: 0,
      startHpPct: 100
    }
  };
}
