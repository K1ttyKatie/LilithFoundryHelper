/**
 * Read-only PF2e Actor Snapshot Extractor (`schemaVersion: "2.0.0"`).
 * Converts live Foundry VTT v14 + PF2e (8.7.2) "character" and "npc" actors—or plain JSON fixtures
 * in unit tests—into an immutable, serializable CombatantSnapshot without mutating world documents
 * or triggering rolls, chat cards, hooks, or canvas changes.
 */
import { SIM_SCHEMA_VERSION, formatParsedDice, parseDiceFormula } from "./combat-sim-math.mjs";
import {
  ALREADY_PREPARED_OR_NONCOMBAT_SLUGS,
  CURATED_SPELLS,
  HIGH_IMPACT_UNSUPPORTED_PATTERNS,
  PROPERTY_RUNE_REGISTRY,
  SIZE_METRICS,
  WEAPON_CRIT_SPECIALIZATIONS
} from "./combat-sim-registry.mjs";

export const SUPPORTED_COMBATANT_TYPES = Object.freeze(["character", "npc"]);

const STRIKING_RUNE_DICE = Object.freeze({
  "": 1,
  striking: 2,
  greaterStriking: 3,
  majorStriking: 4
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

export function toSlug(nameOrSlug) {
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

function parseVolleyFromTraits(traits) {
  for (const t of traits) {
    const m = t.match(/^volley-(\d+)$/i);
    if (m) return parseInt(m[1], 10);
  }
  return 0;
}

function parseReachFromTraits(traits, baseReachFt = 5) {
  for (const t of traits) {
    const m = t.match(/^reach-(\d+)$/i);
    if (m) return parseInt(m[1], 10);
    if (t === "reach") return Math.max(10, baseReachFt + 5);
  }
  return Math.max(5, baseReachFt || 5);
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
  if (str === "1" || str === "free") return { defaultCost: 1, minActions: 1, maxActions: 1, isReaction: false };
  if (str === "1 to 2") return { defaultCost: 2, minActions: 1, maxActions: 2, isReaction: false };
  if (str === "1 to 3") return { defaultCost: 2, minActions: 1, maxActions: 3, isReaction: false };
  if (str === "2 to 3") return { defaultCost: 2, minActions: 2, maxActions: 3, isReaction: false };
  if (str === "2") return { defaultCost: 2, minActions: 2, maxActions: 2, isReaction: false };
  if (str === "3") return { defaultCost: 3, minActions: 3, maxActions: 3, isReaction: false };
  if (str.includes("reaction")) return { defaultCost: 0, minActions: 0, maxActions: 0, isReaction: true };
  if (str.includes("minute") || str.includes("hour") || str.includes("day")) {
    return { defaultCost: 99, minActions: 99, maxActions: 99, isReaction: false };
  }
  const num = parseInt(str, 10);
  if (Number.isFinite(num) && num >= 1 && num <= 3) {
    return { defaultCost: num, minActions: num, maxActions: num, isReaction: false };
  }
  return { defaultCost: 2, minActions: 2, maxActions: 2, isReaction: false };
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

  const textFreqMatch = text.match(
    /\b(once|twice|\d+)\s*(?:times?\s*)?(?:per|\/)\s*(day|hour|10\s*minutes?|minute|round|turn)\b/i
  );
  if (textFreqMatch) {
    const countToken = textFreqMatch[1].toLowerCase();
    const max =
      countToken === "once"
        ? 1
        : countToken === "twice"
          ? 2
          : Math.max(1, parseInt(countToken, 10) || 1);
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
      exceptions: Array.isArray(wk?.exceptions) ? wk.exceptions.map((e) => String(e).toLowerCase()) : [],
      applyOnce: Boolean(wk?.applyOnce)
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
 * Extract held / equipped shield stats and whether the actor actually owns Shield Block.
 */
function extractShield(actor, items) {
  const held =
    actor.heldShield ??
    items.find(
      (it) =>
        it.type === "shield" &&
        (it.isEquipped || it.system?.equipped?.carryType === "held")
    );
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

  const safeCurrent = Number.isFinite(currentHp) ? Math.max(0, currentHp) : maxHp;
  const safeBt = Number.isFinite(brokenThreshold) ? brokenThreshold : Math.floor(maxHp / 2);

  return {
    id: String(held.id || held._id || "shield"),
    name: String(held.name || "Shield"),
    acBonus: Number.isFinite(acBonus) ? acBonus : 2,
    hardness: Number.isFinite(hardness) ? hardness : 5,
    maxHp: Number.isFinite(maxHp) ? maxHp : 20,
    currentHp: safeCurrent,
    brokenThreshold: safeBt,
    broken: safeCurrent <= safeBt,
    destroyed: safeCurrent <= 0,
    hasShieldBlock
  };
}

/**
 * Extract active transient conditions on the actor sheet and inspect prepared modifier arrays
 * (`actor.armorClass.modifiers`, `actor.saves.*.modifiers`) so transient conditions are never applied twice.
 */
function extractInitialConditionsAndProvenance(actor, items) {
  const condMap = {};
  const conditionItems = items.filter((it) => it.type === "condition" && it.system?.active !== false);
  for (const c of conditionItems) {
    const slug = toSlug(c.slug || c.name);
    const val = Number(c.system?.value?.value ?? c.value ?? 1);
    condMap[slug] = Number.isFinite(val) ? Math.max(1, val) : 1;
  }

  // Also read standard PF2e actor attributes for dying/wounded/doomed if present
  const dyingVal = Number(actor.system?.attributes?.dying?.value ?? 0);
  const woundedVal = Number(actor.system?.attributes?.wounded?.value ?? 0);
  const doomedVal = Number(actor.system?.attributes?.doomed?.value ?? 0);
  if (dyingVal > 0) condMap.dying = dyingVal;
  if (woundedVal > 0) condMap.wounded = woundedVal;
  if (doomedVal > 0) condMap.doomed = doomedVal;

  const TRANSIENT_AC_SLUGS = new Set([
    "frightened",
    "clumsy",
    "sickened",
    "off-guard",
    "flat-footed",
    "prone",
    "unconscious",
    "raised-shield",
    "effect-raise-a-shield",
    "shield"
  ]);

  let transientAcDeltaIncluded = 0;
  const acMods = actor.armorClass?.modifiers ?? actor.system?.attributes?.ac?.modifiers;
  const hasPreparedAcBreakdown = Array.isArray(acMods);
  if (hasPreparedAcBreakdown) {
    for (const m of acMods) {
      if (!m || m.enabled === false || m.ignored === true) continue;
      const mSlug = toSlug(m.slug || m.label);
      if (TRANSIENT_AC_SLUGS.has(mSlug)) {
        transientAcDeltaIncluded += Math.trunc(Number(m.modifier ?? m.value ?? 0));
      }
    }
  }

  return {
    initialConditions: condMap,
    hasPreparedAcBreakdown,
    transientAcDeltaIncluded
  };
}

/**
 * Detect whether a character has critical specialization access for a weapon.
 */
function hasCritSpecializationAccess(actor, items, level, classSlug) {
  if (actor.type === "npc") return false;
  if (classSlug === "fighter" && level >= 5) return true;
  if (["barbarian", "champion", "gunslinger", "monk", "ranger", "rogue", "swashbuckler", "thaumaturge"].includes(classSlug) && level >= 5) {
    return true;
  }
  return items.some((it) => {
    const slug = toSlug(it.slug || it.name);
    return (
      slug.includes("critical-specialization") ||
      slug.includes("weapon-mastery") ||
      slug === "brawling-focus" ||
      slug === "blade-ally"
    );
  });
}

function estimateWeaponSpecBonus(actor, item, items) {
  if (actor.type !== "character") return 0;
  const hasGreaterSpec = items.some((i) => toSlug(i.slug || i.name).includes("greater-weapon-specialization"));
  const hasSpec = hasGreaterSpec || items.some((i) => toSlug(i.slug || i.name) === "weapon-specialization");
  if (!hasSpec) return 0;
  const rank = Number(
    item?.proficiencyRank ?? actor.system?.proficiencies?.attacks?.[item?.system?.category]?.rank ?? 2
  );
  if (hasGreaterSpec) return rank >= 4 ? 8 : rank === 3 ? 6 : rank === 2 ? 4 : 0;
  return rank >= 4 ? 4 : rank === 3 ? 3 : rank === 2 ? 2 : 0;
}

function extractWeaponDamageInstances(actor, item, traits, items) {
  const sys = item?.system ?? {};
  const dmg = sys.damage ?? {};
  const runes = sys.runes ?? {};
  const strikingKey =
    typeof runes.striking === "number"
      ? ["", "striking", "greaterStriking", "majorStriking"][Math.min(3, Math.max(0, runes.striking))]
      : String(runes.striking ?? "");

  const baseDice = Number(dmg.dice ?? 1);
  const runeDice = STRIKING_RUNE_DICE[strikingKey] ?? 1;
  const totalDice = Math.max(baseDice, runeDice);
  const dieStr = String(dmg.die || "d6").replace(/^d/i, "");
  const dieFaces = parseInt(dieStr, 10) || 6;
  const dmgType = String(dmg.damageType || "bludgeoning").toLowerCase();

  const strMod = readMod(actor.abilities?.str?.mod, actor.system?.abilities?.str?.mod, 0);
  const isThrown = traits.some((t) => t === "thrown" || t.startsWith("thrown-"));
  const isRanged = Boolean(item?.isRanged) || (Number(sys.range) > 0 && !isThrown);
  const isPropulsive = traits.includes("propulsive");

  let abilityFlat = 0;
  if (!isRanged || isThrown) {
    abilityFlat = strMod;
  } else if (isPropulsive) {
    abilityFlat = strMod >= 0 ? Math.floor(strMod / 2) : strMod;
  }

  const bonusDmg = Number(sys.bonusDamage?.value ?? 0) + estimateWeaponSpecBonus(actor, item, items);
  const flatTotal = abilityFlat + bonusDmg;
  const mainFormula = formatParsedDice({
    terms: [{ count: totalDice, faces: dieFaces }],
    flat: flatTotal
  });

  const potencyRune = Math.max(0, Number(runes.potency ?? 0));
  const propertyRunes = Array.isArray(runes.property) ? runes.property.map((r) => String(r)) : [];
  const isMagical =
    potencyRune > 0 ||
    totalDice > baseDice ||
    propertyRunes.length > 0 ||
    traits.includes("magical");

  const material = sys.material?.type ? String(sys.material.type).toLowerCase() : null;
  const extraStrikeTraits = [...traits];
  const critPersistentRiders = [];

  for (const rune of propertyRunes) {
    const info = PROPERTY_RUNE_REGISTRY[rune];
    if (info?.traits) {
      for (const tr of info.traits) {
        if (!extraStrikeTraits.includes(tr)) extraStrikeTraits.push(tr);
      }
    }
  }

  const instances = [
    {
      formula: mainFormula,
      type: dmgType,
      category: null,
      material,
      isMagical,
      traits: extraStrikeTraits
    }
  ];

  for (const rune of propertyRunes) {
    const info = PROPERTY_RUNE_REGISTRY[rune];
    if (!info) continue;
    if (info.formula) {
      instances.push({
        formula: info.formula,
        type: info.type,
        category: null,
        material: null,
        isMagical: true,
        traits: [...(info.traits ?? []), "magical"]
      });
    }
    if (info.hitPersistent) {
      instances.push({
        formula: info.hitPersistent.formula,
        type: info.hitPersistent.type,
        category: "persistent",
        material: null,
        isMagical: true,
        traits: ["magical", "persistent"]
      });
    }
    if (info.critPersistent) {
      critPersistentRiders.push(info.critPersistent);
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

  return {
    instances,
    critPersistentRiders,
    potencyRune,
    strikingDice: totalDice,
    propertyRunes,
    isMagical
  };
}

function extractNpcMeleeDamageInstances(item, traits) {
  const sys = item?.system ?? {};
  const rolls =
    sys.damageRolls && typeof sys.damageRolls === "object" ? Object.values(sys.damageRolls) : [];
  const isMagical = traits.includes("magical");
  const material = traits.includes("cold-iron")
    ? "cold-iron"
    : traits.includes("silver")
      ? "silver"
      : traits.includes("adamantine")
        ? "adamantine"
        : null;
  const instances = [];
  const diagnostics = [];

  for (const r of rolls) {
    if (!r?.damage) continue;
    const parsed = parseDiceFormula(r.damage);
    if (!parsed.valid) {
      diagnostics.push(`Unparseable NPC damage formula "${r.damage}" on ${item?.name || "Strike"}`);
      continue;
    }
    const categoryFromTags = parsed.tags.includes("persistent")
      ? "persistent"
      : parsed.tags.includes("splash")
        ? "splash"
        : parsed.tags.includes("precision")
          ? "precision"
          : null;
    instances.push({
      formula: parsed.normalized,
      type: String(r.damageType || parsed.tags[0] || "bludgeoning").toLowerCase(),
      category: r.category ? String(r.category).toLowerCase() : categoryFromTags,
      material,
      isMagical,
      traits: [...traits]
    });
  }

  if (instances.length === 0) {
    instances.push({
      formula: "1d4",
      type: "bludgeoning",
      category: null,
      material,
      isMagical,
      traits: [...traits]
    });
  }

  const baseDiceCount = parseDiceFormula(instances[0].formula).terms[0]?.count ?? 1;
  return {
    instances,
    critPersistentRiders: [],
    potencyRune: 0,
    strikingDice: Math.max(1, baseDiceCount),
    propertyRunes: [],
    isMagical,
    diagnostics
  };
}

export function formatStrikeSummary(strike) {
  const atkSign = strike.attackMod >= 0 ? `+${strike.attackMod}` : `${strike.attackMod}`;
  const dmgText = (strike.damageInstances ?? [])
    .map((d) => `${d.formula} ${d.type}${d.category ? ` (${d.category})` : ""}`)
    .join(" + ");
  const rangeText = strike.isRanged
    ? `Ranged ${strike.rangeIncrement || 30} ft${strike.reload > 0 ? ` (Reload ${strike.reload})` : ""}`
    : `Melee ${strike.reach || 5} ft`;
  const stowNote = strike.drawActions > 0 ? ` [Draw ${strike.drawActions}A]` : "";
  return `${atkSign} | ${dmgText} | ${rangeText}${stowNote}`;
}

function detectWeaponHands(itemSys, item) {
  if (Number(item?.hands) === 2) return 2;
  const usage = String(itemSys?.usage?.value ?? "").toLowerCase();
  if (usage.includes("two-hands") || usage === "held-in-two-hands") return 2;
  const handsHeld = Number(itemSys?.equipped?.handsHeld ?? 0);
  if (handsHeld === 2) return 2;
  return 1;
}

function detectCarryState(actor, act, item, itemSys) {
  if (actor.type === "npc") return { isHeld: true, carryType: "held", drawActions: 0 };
  const carryType = String(itemSys?.equipped?.carryType ?? (item?.isEquipped === false ? "worn" : "held")).toLowerCase();
  const traits = normalizeTraits(itemSys?.traits);
  if (traits.includes("unarmed") || traits.includes("free-hand")) {
    return { isHeld: true, carryType: "held", drawActions: 0 };
  }
  if (act?.ready === false || item?.isEquipped === false || carryType === "stowed" || carryType === "dropped" || carryType === "worn") {
    const drawActions = carryType === "stowed" ? 2 : 1;
    return { isHeld: false, carryType, drawActions };
  }
  return { isHeld: true, carryType: "held", drawActions: 0 };
}

/**
 * Extract all available Strikes from a PF2e actor (prepared system.actions first, item fallback second).
 */
export function extractStrikes(actor, { baseReachFt = 5, critSpecGranted = false } = {}) {
  const items = getItemsArray(actor);
  const strikes = [];
  const seenIds = new Set();

  const buildStrikeRecord = ({ id, slug, name, attackMod, isNpcMelee, dmgInfo, item, itemSys, traits, carry }) => {
    const rangeFromItem = Number(itemSys.range ?? 0);
    const rangeFromTrait = parseRangeFromTraits(traits);
    const isThrown = traits.some((t) => t === "thrown" || t.startsWith("thrown-"));
    const isRanged =
      Boolean(item?.isRanged) ||
      itemSys.weaponType?.value === "ranged" ||
      (rangeFromItem > 0 && !isThrown) ||
      traits.some((t) => t.startsWith("range-increment") || t.startsWith("range-"));
    const rangeIncrement = isRanged
      ? rangeFromItem || rangeFromTrait || 30
      : isThrown
        ? rangeFromTrait || rangeFromItem || 20
        : 0;
    const volleyRange = isRanged ? parseVolleyFromTraits(traits) : 0;
    const reach = isRanged ? 0 : parseReachFromTraits(traits, baseReachFt);
    const reload = isRanged ? parseReload(itemSys, traits) : 0;
    const deadlyDie = parseTraitDie(traits, "deadly");
    const fatalDie = parseTraitDie(traits, "fatal") || parseTraitDie(traits, "fatal-aim");
    const twoHandDie = parseTraitDie(traits, "two-hand");
    const deadlyDiceCount = dmgInfo.strikingDice >= 4 ? 3 : dmgInfo.strikingDice >= 3 ? 2 : 1;
    const hands = isNpcMelee ? 1 : detectWeaponHands(itemSys, item);
    const weaponGroup = itemSys.group ? String(itemSys.group).toLowerCase() : traits.includes("unarmed") ? "brawling" : null;
    const hasKeen = Boolean(dmgInfo.propertyRunes?.includes("keen"));
    const hasReturning = Boolean(dmgInfo.propertyRunes?.includes("returning") || traits.includes("returning"));

    // Detect attached monster traits (Grab, Improved Grab, Knockdown, Improved Knockdown, Push)
    const attackEffects = Array.isArray(itemSys.attackEffects?.value)
      ? itemSys.attackEffects.value.map((e) => toSlug(e))
      : [];
    const allRiderSlugs = new Set([...traits, ...attackEffects]);

    const strikeObj = {
      id,
      slug,
      name,
      attackMod,
      isRanged,
      isThrown,
      hasReturning,
      rangeIncrement,
      volleyRange,
      reach,
      reload,
      hands,
      twoHandDie,
      carryType: carry.carryType,
      isHeld: carry.isHeld,
      drawActions: carry.drawActions,
      weaponGroup,
      critSpecAvailable: Boolean(critSpecGranted && weaponGroup && WEAPON_CRIT_SPECIALIZATIONS[weaponGroup]),
      traits,
      agile: traits.includes("agile"),
      finesse: traits.includes("finesse"),
      forceful: traits.includes("forceful"),
      backswing: traits.includes("backswing"),
      sweep: traits.includes("sweep"),
      nonlethal: traits.includes("nonlethal"),
      tripTrait: traits.includes("trip") || traits.includes("ranged-trip"),
      grappleTrait: traits.includes("grapple"),
      shoveTrait: traits.includes("shove"),
      disarmTrait: traits.includes("disarm"),
      keen: hasKeen,
      deadlyDie,
      deadlyDiceCount,
      fatalDie,
      potencyRune: dmgInfo.potencyRune || 0,
      strikingDice: dmgInfo.strikingDice,
      propertyRunes: dmgInfo.propertyRunes ?? [],
      critPersistentRiders: dmgInfo.critPersistentRiders ?? [],
      monsterGrab: allRiderSlugs.has("grab") || allRiderSlugs.has("improved-grab"),
      monsterImprovedGrab: allRiderSlugs.has("improved-grab"),
      monsterKnockdown: allRiderSlugs.has("knockdown") || allRiderSlugs.has("improved-knockdown"),
      monsterImprovedKnockdown: allRiderSlugs.has("improved-knockdown"),
      monsterPush: allRiderSlugs.has("push") || allRiderSlugs.has("improved-push"),
      isMagical: dmgInfo.isMagical,
      damageInstances: dmgInfo.instances,
      enabledByDefault: carry.isHeld
    };
    strikeObj.summary = formatStrikeSummary(strikeObj);
    return strikeObj;
  };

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

    let attackMod = readMod(act.totalModifier, act.bonus?.value, itemSys.bonus?.value, 0);
    // Strip transient sheet-active frightened/status penalties if decomposed modifiers are present
    if (Array.isArray(act.modifiers)) {
      for (const m of act.modifiers) {
        if (!m || m.enabled === false || m.ignored === true) continue;
        const mSlug = toSlug(m.slug || m.label);
        if (mSlug === "frightened" || mSlug === "sickened" || mSlug === "clumsy" || mSlug === "enfeebled") {
          attackMod -= Math.trunc(Number(m.modifier ?? m.value ?? 0));
        }
      }
    }

    const isNpcMelee = item?.type === "melee" || actor.type === "npc";
    const dmgInfo =
      isNpcMelee && item?.type === "melee"
        ? extractNpcMeleeDamageInstances(item, traits)
        : item?.type === "weapon"
          ? extractWeaponDamageInstances(actor, item, traits, items)
          : extractNpcMeleeDamageInstances(item ?? { system: { damageRolls: act.damageRolls } }, traits);

    const carry = detectCarryState(actor, act, item, itemSys);
    if (act.isRanged && item) item.isRanged = true;

    strikes.push(
      buildStrikeRecord({
        id,
        slug: toSlug(act.slug || act.label || item?.name || `strike-${idx}`),
        name: String(act.label || item?.name || `Strike ${idx + 1}`),
        attackMod,
        isNpcMelee,
        dmgInfo,
        item: { ...item, isRanged: Boolean(act.isRanged || item?.isRanged) },
        itemSys,
        traits,
        carry
      })
    );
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
        : extractWeaponDamageInstances(actor, item, traits, items);

      const level = readMod(actor.level, actor.system?.details?.level?.value, 1);
      const strMod = readMod(actor.abilities?.str?.mod, actor.system?.abilities?.str?.mod, 3);
      const dexMod = readMod(actor.abilities?.dex?.mod, actor.system?.abilities?.dex?.mod, strMod);
      const keyMod = traits.includes("finesse") ? Math.max(strMod, dexMod) : strMod;
      const fallbackAtk = isNpcMelee
        ? readMod(itemSys.bonus?.value, 6 + level)
        : readMod(
            itemSys.bonus?.value,
            Number(itemSys.runes?.potency ?? 0) + keyMod + level + 2
          );

      const carry = detectCarryState(actor, null, item, itemSys);
      strikes.push(
        buildStrikeRecord({
          id,
          slug: toSlug(item.slug || item.name || `strike-${idx}`),
          name: String(item.name || `Strike ${idx + 1}`),
          attackMod: fallbackAtk,
          isNpcMelee,
          dmgInfo,
          item,
          itemSys,
          traits,
          carry
        })
      );
    }
  }

  if (strikes.length > 0 && !strikes.some((s) => s.enabledByDefault)) {
    strikes[0].enabledByDefault = true;
  }

  return strikes;
}

/**
 * Extract healing potions / elixirs from inventory for optional consumable usage.
 */
function extractConsumables(items) {
  const consumables = [];
  for (const it of items) {
    if (it.type !== "consumable") continue;
    const sys = it.system ?? {};
    const qty = Math.max(0, Math.trunc(Number(sys.quantity ?? 1)));
    if (qty <= 0) continue;
    const traits = normalizeTraits(sys.traits);
    const slug = toSlug(it.slug || it.name);
    if (!traits.includes("healing") && !slug.includes("healing-potion") && !slug.includes("elixir-of-life")) {
      continue;
    }

    let healFormula = null;
    if (sys.damage?.formula) {
      const p = parseDiceFormula(sys.damage.formula);
      if (p.valid) healFormula = p.normalized;
    }
    if (!healFormula) {
      const desc = String(sys.description?.value ?? "");
      const m = desc.match(/@Damage\[([^|\]]+)\]/i);
      if (m) {
        const p = parseDiceFormula(m[1]);
        if (p.valid) healFormula = p.normalized;
      }
    }
    if (!healFormula) {
      const lvl = Number(sys.level?.value ?? 1);
      healFormula = lvl >= 12 ? "6d8+20" : lvl >= 6 ? "3d8+10" : lvl >= 3 ? "2d8+5" : "1d8";
    }

    const carryType = String(sys.equipped?.carryType ?? "worn").toLowerCase();
    const actionCost = carryType === "held" ? 1 : 2;
    consumables.push({
      id: String(it.id || it._id || slug),
      name: String(it.name || "Healing Consumable"),
      slug,
      kind: traits.includes("elixir") ? "elixir" : "potion",
      healFormula,
      quantity: qty,
      carryType,
      actionCost,
      traits: [...traits, "manipulate"]
    });
  }
  return consumables;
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
        isSpell: true,
        isArea: Boolean(spellSys?.area?.value),
        traits: [...traits, "magical", "spells"]
      });
    }
  }

  return { damageInstances, healFormula };
}

/**
 * Classify a single PF2e spell item into a structured SpellAction (or null if unmodeled).
 */
function classifySpellItem(spell, entryId, castRank, actorLevel) {
  const sys = spell.system ?? {};
  const rawTraits = normalizeTraits(sys.traits);
  const slug = toSlug(spell.slug || spell.name);
  const baseRank = Math.max(1, Number(sys.level?.value ?? 1));
  const isCantrip = rawTraits.includes("cantrip");
  const isFocus = rawTraits.includes("focus");
  const isRitual = Boolean(sys.ritual) || rawTraits.includes("ritual");
  if (isRitual) return null;

  const effectiveRank = isCantrip
    ? Math.max(1, Math.ceil(Math.max(1, actorLevel) / 2))
    : Math.max(baseRank, castRank || baseRank);

  const castMeta = parseCastActions(sys.time?.value);
  if (castMeta.isReaction || castMeta.defaultCost === 0 || castMeta.defaultCost > 3) return null;

  const curated = CURATED_SPELLS[slug] ?? null;
  const mergedTraits = [...new Set([...rawTraits, ...(curated?.traits ?? [])])];

  const rangeStr = String(sys.range?.value ?? "");
  const rangeMatch = rangeStr.match(/(\d+)\s*feet/i);
  const rangeFt =
    rangeStr.toLowerCase().includes("touch")
      ? 5
      : rangeMatch
        ? parseInt(rangeMatch[1], 10)
        : curated?.rangeFt ?? 30;
  const areaSize = Number(sys.area?.value ?? curated?.areaSize ?? curated?.emanationFt ?? 0);
  const areaType = sys.area?.type
    ? String(sys.area.type).toLowerCase()
    : curated?.areaType ?? (curated?.emanationFt ? "emanation" : null);

  const targetText = String(sys.target?.value ?? "").toLowerCase();
  const explicitTargetMatch = targetText.match(/\b(1|2|3|4|5|6|10)\s+(?:or\s+2\s+)?creatures?\b/i);
  let maxTargets = curated?.maxTargets ?? 1;
  if (areaSize > 0 && !curated?.maxTargets) {
    maxTargets = areaSize >= 20 ? 4 : areaSize >= 10 ? 3 : 2;
  } else if (targetText.includes("1 or 2 creatures") || targetText.includes("2 creatures")) {
    maxTargets = 2;
  } else if (explicitTargetMatch) {
    maxTargets = Math.max(1, parseInt(explicitTargetMatch[1], 10));
  }

  const desc = String(sys.description?.value ?? "");
  const freqMeta = extractFrequencyMeta(spell, desc);
  const sustain = Boolean(sys.duration?.sustained || curated?.sustain);
  const incapacitation = Boolean(mergedTraits.includes("incapacitation") || curated?.incapacitation);
  const hasManipulate = mergedTraits.includes("manipulate");

  const baseMeta = {
    id: `${entryId}:${spell.id || spell._id || slug}:r${effectiveRank}`,
    itemId: String(spell.id || spell._id || slug),
    entryId,
    slug,
    name: String(spell.name || slug),
    baseRank,
    castRank: effectiveRank,
    isCantrip: Boolean(isCantrip || curated?.isCantrip),
    isFocus: Boolean(isFocus || curated?.isFocus),
    actionCost: curated?.actionCost ?? castMeta.defaultCost,
    minActions: curated?.minActions ?? castMeta.minActions,
    maxActions: curated?.maxActions ?? castMeta.maxActions,
    sustain,
    incapacitation,
    hasManipulate,
    rangeFt,
    areaSize,
    areaType,
    maxTargets,
    traits: mergedTraits,
    frequency: freqMeta,
    usesLabel: freqMeta?.label || (isCantrip ? "At Will" : isFocus ? "Focus" : `Slot R${effectiveRank}`),
    source: curated?.source ?? "Structured PF2e Spell Item",
    coverageStatus: curated ? "modeled" : "modeled",
    enabledByDefault: true
  };

  if (curated) {
    if (curated.role === "auto-hit") {
      const steps = Math.floor(Math.max(0, effectiveRank - 1) / (curated.heightenInterval || 2)) + 1;
      return {
        ...baseMeta,
        role: "auto-hit",
        scalableActions: true,
        damageInstances: [
          {
            formula: formatParsedDice({ terms: [{ count: steps, faces: 4 }], flat: steps }),
            type: curated.damageType || "force",
            category: null,
            isMagical: true,
            isSpell: true,
            traits: [...mergedTraits, "force", "magical", "spells"]
          }
        ],
        roleBadge: "AUTO-DMG"
      };
    }

    if (curated.role === "heal" || curated.role === "harm") {
      if (curated.fastHealingPerRank) {
        return {
          ...baseMeta,
          role: "heal",
          healFormula: String(curated.fastHealingPerRank * effectiveRank * (curated.durationRounds || 4)),
          fastHealingAmount: curated.fastHealingPerRank * effectiveRank,
          fastHealingRounds: curated.durationRounds || 4,
          roleBadge: "HEAL"
        };
      }

      const diceSpec = curated.healPerRankDice || curated.perRankDice;
      let twoActionFormula;
      let oneActionFormula;
      if (diceSpec) {
        const parsed = parseDiceFormula(diceSpec);
        const faces = parsed.terms[0]?.faces ?? 8;
        oneActionFormula = formatParsedDice({ terms: [{ count: effectiveRank, faces }], flat: 0 });
        twoActionFormula = formatParsedDice({
          terms: [{ count: effectiveRank, faces }],
          flat: (curated.twoActionFlatPerRank || 0) * effectiveRank
        });
      } else {
        oneActionFormula = String((curated.healPerRankFlat || 6) * effectiveRank);
        twoActionFormula = oneActionFormula;
      }

      if (curated.role === "harm") {
        return {
          ...baseMeta,
          role: "damage-save",
          isHarm: true,
          supportsThreeVariants: true,
          save: "fortitude",
          basicSave: true,
          oneActionFormula,
          healFormula: twoActionFormula,
          damageInstances: [
            {
              formula: twoActionFormula,
              type: "void",
              category: null,
              isMagical: true,
              isSpell: true,
              traits: [...mergedTraits, "void", "magical", "spells"]
            }
          ],
          roleBadge: "VOID/HEAL"
        };
      }

      return {
        ...baseMeta,
        role: "heal",
        supportsThreeVariants: Boolean(curated.supportsThreeVariants),
        vitalityHealing: Boolean(curated.vitalityHealing),
        damagesUndead: Boolean(curated.damagesUndead),
        grantsSaveBonus: curated.grantsSaveBonus || 0,
        grantsAllyAcBonus: curated.grantsAllyAcBonus || 0,
        oneActionFormula,
        healFormula: twoActionFormula,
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
        save: curated.save ?? null,
        effectKey: curated.effect,
        partyWide: Boolean(curated.partyWide),
        selfOnly: Boolean(curated.selfOnly),
        isComposition: Boolean(curated.isComposition),
        maxTargets: targets,
        roleBadge: curated.role === "buff" ? "BUFF" : "DEBUFF"
      };
    }
  }

  // Generic structured spell extraction (uses spell.system.damage + heightening, or curated damage fallback)
  let { damageInstances, healFormula } = computeHeightenedSpellInstances(
    sys,
    baseRank,
    effectiveRank,
    mergedTraits
  );

  if (damageInstances.length === 0 && curated && (curated.role === "damage-save" || curated.role === "damage-attack")) {
    const rankSteps = Math.max(0, Math.floor((effectiveRank - baseRank) / (curated.heightenInterval || 1)));
    const baseP = parseDiceFormula(curated.baseFormula);
    const deltaP = curated.heightenDelta ? parseDiceFormula(curated.heightenDelta) : null;
    if (baseP.valid) {
      const terms = baseP.terms.map((t) => ({ ...t }));
      let flat = baseP.flat;
      if (deltaP?.valid && rankSteps > 0) {
        for (const dt of deltaP.terms) {
          const ex = terms.find((t) => t.faces === dt.faces);
          if (ex) ex.count += dt.count * rankSteps;
          else terms.push({ count: dt.count * rankSteps, faces: dt.faces });
        }
        flat += deltaP.flat * rankSteps;
      }
      damageInstances.push({
        formula: formatParsedDice({ terms, flat }),
        type: curated.damageType || "untyped",
        category: null,
        isMagical: true,
        isSpell: true,
        isArea: areaSize > 0,
        traits: [...mergedTraits, "magical", "spells"]
      });
    }
    if (curated.secondaryFormula) {
      const secP = parseDiceFormula(curated.secondaryFormula);
      const secD = curated.secondaryHeightenDelta ? parseDiceFormula(curated.secondaryHeightenDelta) : null;
      if (secP.valid) {
        const sTerms = secP.terms.map((t) => ({ ...t }));
        if (secD?.valid && rankSteps > 0) {
          for (const dt of secD.terms) {
            const ex = sTerms.find((t) => t.faces === dt.faces);
            if (ex) ex.count += dt.count * rankSteps;
          }
        }
        damageInstances.push({
          formula: formatParsedDice({ terms: sTerms, flat: secP.flat }),
          type: curated.secondaryType || "sonic",
          category: null,
          isMagical: true,
          isSpell: true,
          traits: [...mergedTraits, "magical", "spells"]
        });
      }
    }
  }

  // Add curated cantrip critical/hit persistent riders (e.g. Ignition, Needle Darts, Gouging Claw)
  if (curated?.critPersistentBleedPerRank) {
    baseMeta.critPersistent = { formula: `${effectiveRank}`, type: "bleed" };
  } else if (curated?.critPersistentFireDicePerRank) {
    baseMeta.critPersistent = { formula: `${effectiveRank}d4`, type: "fire" };
  }
  if (curated?.inflictsClumsyOnFail) {
    baseMeta.inflictsClumsyOnFail = curated.inflictsClumsyOnFail;
  }

  // Flag partially modeled when a non-curated damage spell also mentions secondary conditions in prose
  const hasSecondaryProseCondition =
    !curated &&
    /\b(?:stunned|frightened|prone|grabbed|restrained|immobilized|blinded|dazzled|confused|slowed|clumsy|enfeebled|stupefied|sickened|drained)\b/i.test(
      desc.replace(/<[^>]+>/g, " ")
    );
  const coverageStatus = hasSecondaryProseCondition ? "partially-modeled" : "modeled";

  if (healFormula && damageInstances.length === 0) {
    return {
      ...baseMeta,
      coverageStatus,
      role: "heal",
      healFormula,
      roleBadge: "HEAL"
    };
  }

  if (damageInstances.length > 0) {
    const saveStat = sys.defense?.save?.statistic
      ? String(sys.defense.save.statistic).toLowerCase()
      : curated?.save ?? null;
    const isBasicSave = sys.defense?.save?.basic !== false && curated?.basicSave !== false;
    const isAttackSpell =
      mergedTraits.includes("attack") ||
      sys.defense?.passive?.statistic === "ac" ||
      curated?.role === "damage-attack";

    if (saveStat && ["fortitude", "reflex", "will"].includes(saveStat)) {
      return {
        ...baseMeta,
        coverageStatus,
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
        coverageStatus,
        role: "damage-attack",
        damageInstances,
        roleBadge: "ATK DMG"
      };
    }

    if (areaSize > 0) {
      return {
        ...baseMeta,
        coverageStatus,
        role: "damage-save",
        save: "reflex",
        basicSave: true,
        damageInstances,
        roleBadge: "AoE DMG"
      };
    }
    return {
      ...baseMeta,
      coverageStatus,
      role: "damage-attack",
      damageInstances,
      roleBadge: "ATK DMG"
    };
  }

  return null;
}

/**
 * Extract all spellcasting entries, slot pools, prepared allocations, spontaneous signature heightening,
 * innate uses, shared focus pool, modeled spells, and structured spell coverage records.
 */
export function extractSpellcasting(actor, items, level) {
  const entryItems = items.filter((i) => i.type === "spellcastingEntry");
  const spellItems = items.filter((i) => i.type === "spell");
  const spellById = new Map(spellItems.map((s) => [String(s.id || s._id), s]));

  const entries = [];
  const modeledSpells = [];
  const unmodeledSpells = [];
  const spellCoverage = [];
  const seenUnmodeled = new Set();

  const focusMax = Math.max(
    0,
    Math.round(readMod(actor.system?.resources?.focus?.max, actor.system?.resources?.focus?.value, 0))
  );
  const focusCurrent = Math.max(
    0,
    Math.min(focusMax, Math.round(readMod(actor.system?.resources?.focus?.value, focusMax, 0)))
  );

  const recordUnmodeledSpell = (sp) => {
    const name = String(sp?.name || "Unknown Spell");
    if (seenUnmodeled.has(name)) return;
    seenUnmodeled.add(name);
    unmodeledSpells.push(name);
    const highImpact = HIGH_IMPACT_UNSUPPORTED_PATTERNS.find((p) => p.pattern.test(name));
    spellCoverage.push({
      id: `spell:${toSlug(name)}`,
      name,
      category: "spell",
      status: "unsupported",
      impact: highImpact ? "high" : "medium",
      reason: highImpact?.reason || "Prose utility/control spell without structured damage, heal, or curated handler.",
      source: "Actor Spell List",
      workaround: "Use Manual Overrides if this spell grants a persistent numerical bonus."
    });
  };

  for (const entry of entryItems) {
    const entryId = String(entry.id || entry._id || entry.name);
    const sys = entry.system ?? {};
    const prepType = String(sys.prepared?.value || "prepared").toLowerCase();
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
    const signatureSpellIds = [];

    // 1. Prepared casters with explicit prepared slot allocations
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
          spellCoverage.push({
            id: classified.id,
            name: `${classified.name} (R${classified.castRank})`,
            category: "spell",
            status: classified.coverageStatus || "modeled",
            impact: "low",
            reason:
              classified.coverageStatus === "partially-modeled"
                ? "Damage & save modeled; secondary prose condition rider omitted."
                : `Modeled as ${classified.roleBadge}.`,
            source: classified.source
          });
        } else {
          recordUnmodeledSpell(inst.spell);
        }
      }
    }

    // 2. Cantrips, Focus, Innate, Spontaneous (with Signature heightening), or unslotted Prepared fallback
    for (const sp of entrySpells) {
      const traits = normalizeTraits(sp.system?.traits);
      const isCantrip = traits.includes("cantrip");
      const isFocus = traits.includes("focus") || prepType === "focus";

      if (prepType === "prepared" && hasPreparedSlotTable && !isCantrip && !isFocus) {
        continue;
      }

      const baseRank = Math.max(1, Number(sp.system?.level?.value ?? 1));
      const knownRank = isCantrip || isFocus
        ? Math.max(1, Math.ceil(Math.max(1, level) / 2))
        : Number(sp.system?.location?.heightenedLevel ?? baseRank);
      const isSignature = Boolean(sp.system?.location?.signature);
      if (isSignature) signatureSpellIds.push(String(sp.id || sp._id));

      // Spontaneous signature spells can be cast at knownRank AND any available higher slot rank;
      // non-signature spontaneous spells can ONLY be cast at their exact knownRank!
      const candidateRanks =
        prepType === "spontaneous" && !isCantrip && !isFocus && isSignature
          ? Object.keys(slotsMax)
              .map((r) => parseInt(r, 10))
              .filter((r) => r >= knownRank)
              .sort((a, b) => a - b)
          : [knownRank];

      const effectiveRanks = candidateRanks.length > 0 ? candidateRanks : [knownRank];
      let anyClassified = false;

      for (const r of effectiveRanks) {
        const classified = classifySpellItem(sp, entryId, r, level);
        if (!classified) continue;
        anyClassified = true;
        classified.isSignature = isSignature;
        classified.exactSlotRankOnly = prepType === "spontaneous" && !isCantrip && !isFocus;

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
            classified.usesLabel =
              classified.frequency?.label ||
              (usesCur !== usesMax ? `${usesCur}/${usesMax}/day` : `${usesMax}/day`);
            innateUses[classified.id] = usesMax;
          }
        } else if (prepType === "spontaneous" && !isCantrip) {
          classified.usesLabel = isSignature && r > knownRank ? `Sig Slot R${r}` : `Slot R${r}`;
        }

        modeledSpells.push(classified);
        spellCoverage.push({
          id: classified.id,
          name: `${classified.name} (R${classified.castRank})`,
          category: "spell",
          status: classified.coverageStatus || "modeled",
          impact: "low",
          reason:
            classified.coverageStatus === "partially-modeled"
              ? "Damage & save modeled; secondary prose condition rider omitted."
              : `Modeled as ${classified.roleBadge}.`,
          source: classified.source
        });
      }

      if (!anyClassified) {
        recordUnmodeledSpell(sp);
      }
    }

    entries.push({
      id: entryId,
      name: String(entry.name || `${tradition} ${prepType}`),
      tradition,
      prepType,
      hasPreparedSlotTable,
      signatureSpellIds,
      spellAttack,
      spellDC,
      slots: slotsMax,
      slotsCurrent,
      innateUses
    });
  }

  return { entries, modeledSpells, unmodeledSpells, spellCoverage, focusMax, focusCurrent };
}

/**
 * Parse inline PF2e @Damage and @Check tags from an NPC special ability description.
 * Flags multi-check or condition-bearing prose as `partially-modeled` so nothing is hidden.
 */
function parseNpcSpecialAbility(item) {
  const sys = item.system ?? {};
  const desc = String(sys.description?.value ?? "");
  const actType = sys.actionType?.value ?? "passive";
  const actCount = Number(sys.actions?.value ?? 2);
  if (actType !== "action" || actCount < 1 || actCount > 3) return null;
  if (!/@Damage\[/i.test(desc) || !/@Check\[/i.test(desc)) return null;

  const dmgMatch =
    desc.match(/@Damage\[\(?([^|\]]+?)\)?\[([a-z-]+)(?:,[a-z-]+)*\]\]/i) ||
    desc.match(/@Damage\[([^|\]]+?)\]/i);

  const allChecks = [...desc.matchAll(/@Check\[([^\]]+)\]/gi)];
  if (!dmgMatch || allChecks.length === 0) return null;
  const chkInner = allChecks[0][1];
  const saveMatch = chkInner.match(/(?:^|\|)(?:type:)?(fortitude|reflex|will)(?:\||$)/i);
  const dcMatch = chkInner.match(/(?:^|\|)dc:(\d+)(?:\||$)/i);
  if (!saveMatch || !dcMatch) return null;

  const parsed = parseDiceFormula(dmgMatch[1]);
  if (!parsed.valid) return null;

  const freq = extractFrequencyMeta(item, desc);
  const shapeMatch = desc.match(/(\d+)-foot\s+(cone|line|burst|emanation)/i);
  const areaSize = shapeMatch ? parseInt(shapeMatch[1], 10) : 30;
  const areaType = shapeMatch ? shapeMatch[2].toLowerCase() : "cone";
  const maxTargets = areaSize >= 30 ? 3 : areaSize >= 15 ? 2 : 1;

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
    usesMax = 1;
    usesCurrent = 1;
  }

  const hasSecondaryChecksOrConditions =
    allChecks.length > 1 ||
    /\b(?:stunned|frightened|prone|grabbed|restrained|paralyzed|blinded|sickened|drained|slowed)\b/i.test(
      desc.replace(/<[^>]+>/g, " ")
    );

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
    areaType,
    usesMax,
    usesCurrent,
    rechargeDice,
    rechargeRounds: rechargeDice ? null : 0,
    usesLabel,
    coverageStatus: hasSecondaryProseConditionStatus(hasSecondaryChecksOrConditions)
  };
}

function hasSecondaryProseConditionStatus(flag) {
  return flag ? "partially-modeled" : "modeled";
}

/**
 * Auto-detect PF2e class, archetype, ancestry, skill feat, and monster combat features,
 * plus construct granular `CoverageRecord[]` entries.
 */
function extractRidersAndCoverage(actor, items, level, classSlug) {
  const riders = {
    sneakAttackDice: 0,
    rageDamage: 0,
    quickTempered: false,
    flurryOfBlows: false,
    stunningFist: false,
    doubleSlice: false,
    viciousSwing: false,
    suddenCharge: false,
    snaggingStrike: false,
    exactingStrike: false,
    reactiveStrike: false,
    huntPrey: false,
    huntersEdge: null, // "flurry" | "precision" | "outwit"
    twinTakedown: false,
    huntedShot: false,
    championReaction: null, // "retributive-strike" | "glimpse-of-redemption" | "liberating-step" | "flash-of-grandeur"
    exploitVulnerability: false,
    implementsEmpowerment: false,
    spellstrike: false,
    panache: false,
    preciseStrikeDice: 0,
    confidentFinisher: false,
    deviseAStratagem: false,
    elementalBlast: false,
    lingeringComposition: false,
    battleMedicine: false,
    battleMedicineFreq: null,
    medicDedication: false,
    forensicMedicine: false,
    intimidatingGlare: false,
    titanWrestler: false,
    diehard: false,
    nimbleDodge: false,
    saveUpgrades: {
      fortitude: false,
      reflex: false,
      will: false
    },
    regeneration: null, // { value, suppressedBy: [] }
    fastHealing: 0,
    ferocity: false,
    frightfulPresence: null, // { dc, radiusFt }
    monsterGrab: false,
    monsterKnockdown: false,
    specialAbilities: [],
    breathWeapon: null
  };

  const featureCoverage = [];
  const unmodeledFeatures = [];
  const seenUnmodeled = new Set();

  const recordModeled = (item, reason, source = "PF2e Remaster Registry", status = "modeled") => {
    featureCoverage.push({
      id: `feat:${toSlug(item.slug || item.name)}`,
      name: String(item.name || item.slug),
      category: item.type || "feature",
      status,
      impact: "low",
      reason,
      source
    });
  };

  // Class-chassis automatic features when class item or actor.class is present
  if (classSlug === "thaumaturge") {
    riders.exploitVulnerability = true;
    riders.implementsEmpowerment = true;
  } else if (classSlug === "kineticist") {
    riders.elementalBlast = true;
  }

  const wearsHeavyArmor = items.some(
    (it) => it.type === "armor" && it.isEquipped !== false && it.system?.category === "heavy"
  );

  for (const item of items) {
    if (item.type !== "feat" && item.type !== "action") continue;
    const slug = toSlug(item.slug || item.name);
    const sys = item.system ?? {};
    const desc = String(sys.description?.value ?? "");

    if (ALREADY_PREPARED_OR_NONCOMBAT_SLUGS.has(slug)) {
      featureCoverage.push({
        id: `feat:${slug}`,
        name: String(item.name || slug),
        category: item.type,
        status: "inactive/not-applicable",
        impact: "low",
        reason: "Passive prepared statistic or exploration/downtime ability.",
        source: "PF2e Sheet Preparation"
      });
      continue;
    }

    // --- Fighter / Martial Feats ---
    if (slug === "reactive-strike" || slug === "attack-of-opportunity" || slug === "opportune-riposte") {
      riders.reactiveStrike = true;
      recordModeled(item, "Reaction melee Strike at MAP 0; disrupts manipulate on crit.", "Player Core p.142");
      continue;
    }
    if (slug === "vicious-swing" || slug === "power-attack") {
      riders.viciousSwing = true;
      recordModeled(item, "2A flourish Strike (+1/+2/+3 weapon dice at L1/10/18, counts as 2 MAP).", "Player Core p.143");
      continue;
    }
    if (slug === "double-slice") {
      riders.doubleSlice = true;
      recordModeled(item, "2A two-weapon Strike at current MAP (-2 non-agile 2nd), combined IWR, 1x precision.", "Player Core p.143");
      continue;
    }
    if (slug === "sudden-charge") {
      riders.suddenCharge = true;
      recordModeled(item, "2A flourish: Stride twice + melee Strike.", "Player Core p.143");
      continue;
    }
    if (slug === "snagging-strike") {
      riders.snaggingStrike = true;
      recordModeled(item, "1A melee Strike rendering target off-guard while in reach.", "Player Core p.143");
      continue;
    }
    if (slug === "exacting-strike") {
      riders.exactingStrike = true;
      recordModeled(item, "1A press Strike that does not increment MAP on a failure.", "Player Core p.143");
      continue;
    }

    // --- Barbarian ---
    if (slug === "rage") {
      const hasGiant = items.some((i) => toSlug(i.slug || i.name).includes("giant-instinct"));
      const hasDragon = items.some((i) => toSlug(i.slug || i.name).includes("dragon-instinct"));
      if (hasGiant) riders.rageDamage = level >= 15 ? 18 : level >= 7 ? 10 : 6;
      else if (hasDragon) riders.rageDamage = level >= 15 ? 16 : level >= 7 ? 8 : 4;
      else riders.rageDamage = level >= 15 ? 12 : level >= 7 ? 6 : 2;
      recordModeled(item, `Remaster Rage (+${riders.rageDamage} melee dmg, halved agile, lvl+CON temp HP, no AC penalty).`, "Player Core 2 p.72");
      continue;
    }
    if (slug === "quick-tempered") {
      riders.quickTempered = !wearsHeavyArmor;
      recordModeled(item, "Free-action Rage on initiative roll (when not in heavy armor).", "Player Core 2 p.72");
      continue;
    }

    // --- Rogue / Swashbuckler ---
    if (slug === "sneak-attack" || slug.startsWith("sneak-attack-")) {
      riders.sneakAttackDice = level >= 17 ? 4 : level >= 11 ? 3 : level >= 5 ? 2 : 1;
      recordModeled(item, `+${riders.sneakAttackDice}d6 precision vs off-guard with agile/finesse/ranged.`, "Player Core p.168");
      continue;
    }
    if (slug === "panache" || slug === "precise-strike") {
      riders.panache = true;
      riders.preciseStrikeDice = level >= 17 ? 6 : level >= 13 ? 5 : level >= 9 ? 4 : level >= 5 ? 3 : 2;
      recordModeled(item, "Remaster Panache & Precise Strike scaling.", "Player Core 2 p.153");
      continue;
    }
    if (slug === "confident-finisher") {
      riders.panache = true;
      riders.confidentFinisher = true;
      riders.preciseStrikeDice = Math.max(riders.preciseStrikeDice, level >= 17 ? 6 : level >= 13 ? 5 : level >= 9 ? 4 : level >= 5 ? 3 : 2);
      recordModeled(item, "1A Finisher dealing half Precise Strike dice on Failure.", "Player Core 2 p.153");
      continue;
    }
    if (slug === "nimble-dodge") {
      riders.nimbleDodge = true;
      recordModeled(item, "Reaction +2 circumstance AC against triggering attack.", "Player Core p.170");
      continue;
    }

    // --- Ranger ---
    if (slug === "hunt-prey") {
      riders.huntPrey = true;
      recordModeled(item, "1A designate prey for Hunter's Edge benefits.", "Player Core p.156");
      continue;
    }
    if (slug === "flurry" || slug === "hunters-edge-flurry") {
      riders.huntPrey = true;
      riders.huntersEdge = "flurry";
      recordModeled(item, "Reduced MAP (-3/-6 or -2/-4 agile) against hunted prey.", "Player Core p.157");
      continue;
    }
    if (slug === "precision" || slug === "hunters-edge-precision") {
      riders.huntPrey = true;
      riders.huntersEdge = "precision";
      recordModeled(item, "+1d8/+2d8/+3d8 precision on first hit per round vs hunted prey.", "Player Core p.157");
      continue;
    }
    if (slug === "outwit" || slug === "hunters-edge-outwit") {
      riders.huntPrey = true;
      riders.huntersEdge = "outwit";
      recordModeled(item, "+2 circumstance AC and +2 Intimidation/Deception vs hunted prey.", "Player Core p.157");
      continue;
    }
    if (slug === "twin-takedown") {
      riders.twinTakedown = true;
      recordModeled(item, "1A flourish: two 1H melee Strikes vs hunted prey, combined IWR.", "Player Core p.158");
      continue;
    }
    if (slug === "hunted-shot") {
      riders.huntedShot = true;
      recordModeled(item, "1A flourish: two ranged Strikes vs hunted prey, combined IWR.", "Player Core p.158");
      continue;
    }

    // --- Monk ---
    if (slug === "flurry-of-blows") {
      riders.flurryOfBlows = true;
      recordModeled(item, "1A flourish: two unarmed Strikes with sequential MAP and combined IWR.", "Player Core 2 p.116");
      continue;
    }
    if (slug === "stunning-blows" || slug === "stunning-fist") {
      riders.stunningFist = true;
      recordModeled(item, "Flurry target attempts Fortitude class DC save or becomes stunned 1 (3 on crit fail).", "Player Core 2 p.119");
      continue;
    }

    // --- Champion ---
    if (
      slug === "retributive-strike" ||
      slug === "glimpse-of-redemption" ||
      slug === "liberating-step" ||
      slug === "flash-of-grandeur"
    ) {
      riders.championReaction = slug;
      recordModeled(item, "Champion reaction within 15 ft granting 2+level all-damage resistance + cause effect.", "Player Core 2 p.89–91");
      continue;
    }

    // --- Thaumaturge / Magus / Investigator / Kineticist / Bard ---
    if (slug === "exploit-vulnerability") {
      riders.exploitVulnerability = true;
      recordModeled(item, "1A Esoteric Lore vs level DC -> Mortal Weakness or Personal Antithesis (2 + floor(lvl/2)).", "Dark Archive p.32");
      continue;
    }
    if (slug === "implements-empowerment") {
      riders.implementsEmpowerment = true;
      recordModeled(item, "+2 status damage per weapon die with 1H weapon.", "Dark Archive p.33");
      continue;
    }
    if (slug === "spellstrike") {
      riders.spellstrike = true;
      recordModeled(item, "2A Strike + spell sharing degree of success; 1A recharge.", "Secrets of Magic p.36");
      continue;
    }
    if (slug === "devise-a-stratagem") {
      riders.deviseAStratagem = true;
      recordModeled(item, "1A pre-roll attack check & strategic strike precision dice.", "Player Core 2 p.104", "modeled-with-approximation");
      continue;
    }
    if (slug === "elemental-blast" || slug === "channel-elements") {
      riders.elementalBlast = true;
      recordModeled(item, "Kineticist 1A/2A Elemental Blast impulse scaling.", "Rage of Elements p.16");
      continue;
    }
    if (slug === "lingering-composition") {
      riders.lingeringComposition = true;
      recordModeled(item, "Extends composition cantrip duration to 3–4 rounds.", "Player Core p.102");
      continue;
    }

    // --- Save Success->Crit Upgrades ---
    if (slug === "evasion" || slug === "reflexive-agility" || slug === "greater-rogue-reflexes" || slug === "path-to-perfection") {
      riders.saveUpgrades.reflex = true;
      recordModeled(item, "Success on Reflex saves becomes Critical Success.", "Player Core");
      continue;
    }
    if (slug === "juggernaut" || slug === "greater-juggernaut" || slug === "fortitude-expertise-upgrade") {
      riders.saveUpgrades.fortitude = true;
      recordModeled(item, "Success on Fortitude saves becomes Critical Success.", "Player Core");
      continue;
    }
    if (slug === "resolve" || slug === "greater-resolve" || slug === "indomitable-will") {
      riders.saveUpgrades.will = true;
      recordModeled(item, "Success on Will saves becomes Critical Success.", "Player Core");
      continue;
    }

    // --- Skill & General Feats ---
    if (slug === "battle-medicine") {
      riders.battleMedicine = true;
      riders.battleMedicineFreq = extractFrequencyMeta(item, desc);
      recordModeled(item, "1A manipulate Medicine check healing with per-target immunity.", "Player Core p.252");
      continue;
    }
    if (slug === "medic-dedication") {
      riders.medicDedication = true;
      recordModeled(item, "Boosts Battle Medicine healing (+5 at DC 20) and 1/day target immunity bypass.", "Player Core 2 p.209");
      continue;
    }
    if (slug === "forensic-medicine-methodology") {
      riders.forensicMedicine = true;
      recordModeled(item, "Boosts Battle Medicine healing by +level and 1-hr immunity.", "Player Core 2 p.105");
      continue;
    }
    if (slug === "intimidating-glare") {
      riders.intimidatingGlare = true;
      recordModeled(item, "Demoralize loses auditory/linguistic restriction.", "Player Core p.258");
      continue;
    }
    if (slug === "titan-wrestler") {
      riders.titanWrestler = true;
      recordModeled(item, "Allows Grapple/Trip/Shove up to 2–3 sizes larger.", "Player Core p.266");
      continue;
    }
    if (slug === "diehard") {
      riders.diehard = true;
      recordModeled(item, "Death threshold increases from Dying 4 to Dying 5.", "Player Core p.254");
      continue;
    }
    if (slug === "shield-block" || slug.startsWith("shield-block-")) {
      recordModeled(item, "Reaction to block physical damage up to Shield Hardness.", "Player Core p.262");
      continue;
    }

    // --- Monster Universal Abilities (Monster Core p.358–361) ---
    if (slug === "grab" || slug === "improved-grab") {
      riders.monsterGrab = true;
      recordModeled(item, "Remaster Monster Grab: Athletics check at 0 MAP after hit (free action if Improved).", "Monster Core p.359");
      continue;
    }
    if (slug === "knockdown" || slug === "improved-knockdown") {
      riders.monsterKnockdown = true;
      recordModeled(item, "Remaster Monster Knockdown: Trip check at 0 MAP after hit (free action if Improved).", "Monster Core p.360");
      continue;
    }
    if (slug === "push" || slug === "improved-push") {
      recordModeled(item, "Monster Push forced movement after hit.", "Monster Core p.360");
      continue;
    }
    if (slug === "ferocity") {
      riders.ferocity = true;
      recordModeled(item, "Reaction when reduced to 0 HP: remain at 1 HP and increase Wounded by 1.", "Monster Core p.359");
      continue;
    }
    if (slug.startsWith("regeneration")) {
      const cleanText = `${item.name} ${desc}`.replace(/<[^>]+>/g, " ");
      const valMatch = cleanText.match(/regeneration\s+(\d+)/i);
      const val = valMatch ? parseInt(valMatch[1], 10) : Math.max(5, level * 2);
      const suppressedBy = [];
      const deactMatch = cleanText.match(/deactivated\s+by\s+([a-z,\s/or]+)/i);
      if (deactMatch) {
        for (const t of ["acid", "fire", "cold", "electricity", "sonic", "vitality", "void", "holy", "unholy", "silver", "cold-iron"]) {
          if (deactMatch[1].toLowerCase().includes(t)) suppressedBy.push(t);
        }
      }
      riders.regeneration = { value: val, suppressedBy };
      recordModeled(item, `Regeneration ${val}${suppressedBy.length ? ` (deactivated by ${suppressedBy.join("/")})` : ""}.`, "Monster Core p.360");
      continue;
    }
    if (slug.startsWith("fast-healing")) {
      const cleanText = `${item.name} ${desc}`.replace(/<[^>]+>/g, " ");
      const valMatch = cleanText.match(/fast\s+healing\s+(\d+)/i);
      riders.fastHealing = Math.max(riders.fastHealing, valMatch ? parseInt(valMatch[1], 10) : Math.max(2, level));
      recordModeled(item, `Fast Healing ${riders.fastHealing} at start of turn.`, "Monster Core p.359");
      continue;
    }
    if (slug === "frightful-presence") {
      const dcMatch = desc.match(/dc[:\s]+(\d+)/i);
      const radMatch = desc.match(/(\d+)-foot/i);
      riders.frightfulPresence = {
        dc: dcMatch ? parseInt(dcMatch[1], 10) : 14 + level,
        radiusFt: radMatch ? parseInt(radMatch[1], 10) : 30
      };
      recordModeled(item, `Frightful Presence (${riders.frightfulPresence.radiusFt} ft aura, Will DC ${riders.frightfulPresence.dc}).`, "Monster Core p.359");
      continue;
    }

    // Structured NPC Special Abilities (Breath Weapons, Trample, Cones, Lines)
    if (actor.type === "npc") {
      const parsedSpecial = parseNpcSpecialAbility(item);
      if (parsedSpecial) {
        riders.specialAbilities.push(parsedSpecial);
        if (!riders.breathWeapon) riders.breathWeapon = parsedSpecial;
        recordModeled(
          item,
          `${parsedSpecial.actionCost}A AoE/save (${parsedSpecial.formula} ${parsedSpecial.damageType}, ${parsedSpecial.save} DC ${parsedSpecial.dc}, ${parsedSpecial.usesLabel}).`,
          "NPC Statblock @Damage/@Check",
          parsedSpecial.coverageStatus
        );
        continue;
      }
    }

    // Remaining combat-relevant actions/reactions/class feats -> classify truthfully as unsupported
    const actType = sys.actionType?.value ?? "passive";
    const featCat = String(sys.category || "").toLowerCase();
    const isCombatRelevant =
      actType === "action" ||
      actType === "reaction" ||
      actType === "free" ||
      (item.type === "feat" && (featCat === "class" || featCat === "classfeature"));

    if (isCombatRelevant && !seenUnmodeled.has(item.name)) {
      seenUnmodeled.add(item.name);
      unmodeledFeatures.push(item.name);
      const highImpact = HIGH_IMPACT_UNSUPPORTED_PATTERNS.find((p) => p.pattern.test(`${item.name} ${slug}`));
      featureCoverage.push({
        id: `feat:${slug}`,
        name: String(item.name || slug),
        category: item.type,
        status: "unsupported",
        impact: highImpact ? "high" : actType === "passive" ? "low" : "medium",
        reason: highImpact?.reason || "Bespoke prose feat/ability without an active simulation handler.",
        source: "Actor Items",
        workaround: "Apply Manual Overrides if this feature grants reliable attack, AC, or damage bonuses."
      });
    }
  }

  return { riders, unmodeledFeatures, featureCoverage };
}

/**
 * Extract skill modifier AND proficiency rank (`0 = untrained .. 4 = legendary`) separately.
 */
function extractSkills(actor, sys) {
  const keys = ["intimidation", "athletics", "medicine", "deception", "acrobatics", "stealth"];
  const skills = {};
  const skillRanks = {};
  const skillsDetailed = {};

  for (const k of keys) {
    const obj = actor.skills?.[k] ?? sys.skills?.[k] ?? null;
    const mod = readNullableMod(obj?.mod, obj?.value, obj?.base, typeof obj === "number" ? obj : null);
    const explicitRank = obj?.rank ?? sys.skills?.[k]?.rank;
    const rank =
      typeof explicitRank === "number" && Number.isFinite(explicitRank)
        ? Math.max(0, Math.min(4, Math.trunc(explicitRank)))
        : mod !== null
          ? 1
          : 0;
    skills[k] = mod;
    skillRanks[k] = rank;
    skillsDetailed[k] = { mod, rank };
  }

  // Also check Esoteric Lore for Thaumaturges
  const allSkillEntries = actor.skills && typeof actor.skills === "object" ? Object.entries(actor.skills) : [];
  const esoEntry = allSkillEntries.find(([slug]) => slug.includes("esoteric"));
  if (esoEntry) {
    const mod = readNullableMod(esoEntry[1]?.mod, esoEntry[1]?.value);
    const rank = Number(esoEntry[1]?.rank ?? 1);
    skills.esotericLore = mod;
    skillRanks.esotericLore = rank;
    skillsDetailed.esotericLore = { mod, rank };
  } else {
    skills.esotericLore = null;
    skillRanks.esotericLore = 0;
    skillsDetailed.esotericLore = { mod: null, rank: 0 };
  }

  return { skills, skillRanks, skillsDetailed };
}

/**
 * Extract movement speeds across modes without assigning land 25 ft to flight-only/stationary creatures.
 */
function extractMovementSpeeds(sys, warnings) {
  const speedsObj = sys.movement?.speeds ?? sys.attributes?.speed ?? null;
  if (!speedsObj) {
    return {
      speeds: { land: 25, fly: 0, swim: 0, climb: 0, burrow: 0 },
      speed: 25,
      primaryMoveMode: "land",
      isFlightOnly: false,
      isStationary: false
    };
  }

  const rawLand = speedsObj.land?.value ?? (typeof speedsObj.value === "number" ? speedsObj.value : null);
  const land = typeof rawLand === "number" && Number.isFinite(rawLand) ? Math.max(0, Math.round(rawLand)) : 0;

  let fly = Math.max(0, Math.round(readMod(speedsObj.fly?.value, 0)));
  let swim = Math.max(0, Math.round(readMod(speedsObj.swim?.value, 0)));
  let climb = Math.max(0, Math.round(readMod(speedsObj.climb?.value, 0)));
  let burrow = Math.max(0, Math.round(readMod(speedsObj.burrow?.value, 0)));

  if (Array.isArray(speedsObj.otherSpeeds)) {
    for (const os of speedsObj.otherSpeeds) {
      const t = String(os?.type || "").toLowerCase();
      const v = Math.max(0, Math.round(Number(os?.value ?? 0) || 0));
      if (t === "fly") fly = Math.max(fly, v);
      else if (t === "swim") swim = Math.max(swim, v);
      else if (t === "climb") climb = Math.max(climb, v);
      else if (t === "burrow") burrow = Math.max(burrow, v);
    }
  }

  let primaryMoveMode = "land";
  let effectiveSpeed = land;
  let isFlightOnly = false;
  let isStationary = false;

  if (fly > 0 && land === 0) {
    primaryMoveMode = "fly";
    effectiveSpeed = fly;
    isFlightOnly = true;
  } else if (fly > land && fly > 0) {
    primaryMoveMode = "fly";
    effectiveSpeed = fly;
  } else if (land === 0 && swim > 0) {
    primaryMoveMode = "swim";
    effectiveSpeed = swim;
    warnings.push("Aquatic-only speed detected (land speed 0); assuming passable terrain if moving.");
  } else if (land === 0 && burrow > 0) {
    primaryMoveMode = "burrow";
    effectiveSpeed = burrow;
  } else if (land === 0 && climb > 0) {
    primaryMoveMode = "climb";
    effectiveSpeed = climb;
  } else if (land === 0 && fly === 0 && swim === 0 && climb === 0 && burrow === 0) {
    if (rawLand === 0) {
      effectiveSpeed = 0;
      isStationary = true;
      warnings.push("Creature has 0 ft movement speed across all modes.");
    } else {
      effectiveSpeed = 25;
    }
  }

  return {
    speeds: { land, fly, swim, climb, burrow },
    speed: effectiveSpeed,
    primaryMoveMode,
    isFlightOnly,
    isStationary
  };
}

/**
 * Summarize structured CoverageRecord[] counts without fabricating an arbitrary accuracy percentage.
 */
export function summarizeCoverage(coverage = []) {
  const summary = {
    modeled: 0,
    approximated: 0,
    partial: 0,
    unsupported: 0,
    highImpactUnsupported: 0,
    inactive: 0,
    extractionErrors: 0
  };
  for (const c of coverage) {
    if (!c) continue;
    if (c.status === "modeled") summary.modeled++;
    else if (c.status === "modeled-with-approximation") summary.approximated++;
    else if (c.status === "partially-modeled") summary.partial++;
    else if (c.status === "unsupported") {
      summary.unsupported++;
      if (c.impact === "high") summary.highImpactUnsupported++;
    } else if (c.status === "inactive/not-applicable") summary.inactive++;
    else if (c.status === "extraction-error") summary.extractionErrors++;
  }
  return summary;
}

/**
 * Extract a complete, immutable, serializable CombatantSnapshot from a PF2e Actor.
 */
export function extractActorSnapshot(actor, _extractionOptions = {}) {
  if (!actor || typeof actor !== "object") {
    throw new Error("Cannot snapshot null or invalid actor.");
  }
  if (!SUPPORTED_COMBATANT_TYPES.includes(actor.type)) {
    throw new Error(
      `Unsupported actor type "${actor.type}". Only PF2e characters and NPCs can be simulated.`
    );
  }

  const sys = actor.system ?? {};
  const items = getItemsArray(actor);
  const blockingErrors = [];
  const warnings = [];

  const level = Math.round(readMod(actor.level, sys.details?.level?.value, 1));
  const classItem = actor.class ?? items.find((i) => i.type === "class") ?? null;
  const className = classItem?.name ? String(classItem.name) : actor.type === "character" ? "Adventurer" : "Creature";
  const classSlug = classItem ? toSlug(classItem.slug || classItem.name) : "";

  const sizeRaw = String(sys.traits?.size?.value || "med").toLowerCase();
  const size = SIZE_METRICS[sizeRaw] ? sizeRaw : "med";
  const sizeMeta = SIZE_METRICS[size];

  const traits = normalizeTraits(sys.traits);
  const isUndead = traits.includes("undead");
  const isConstruct = traits.includes("construct");
  const hasVoidHealing = Boolean(sys.attributes?.hp?.negativeHealing || isUndead || traits.includes("void-healing"));
  const isMindless = traits.includes("mindless");

  const rawMaxHp = readNullableMod(sys.attributes?.hp?.max, actor.hitPoints?.max);
  if (rawMaxHp === null || rawMaxHp <= 0) {
    warnings.push("Missing explicit max HP on actor; using level baseline fallback.");
  }
  const maxHp = Math.max(1, Math.round(rawMaxHp ?? Math.max(10, level * 12)));
  const currentHp = Math.max(
    0,
    Math.min(maxHp, Math.round(readMod(sys.attributes?.hp?.value, actor.hitPoints?.value, maxHp)))
  );
  const tempHp = Math.max(0, Math.round(readMod(sys.attributes?.hp?.temp, 0)));

  const { initialConditions, hasPreparedAcBreakdown, transientAcDeltaIncluded } =
    extractInitialConditionsAndProvenance(actor, items);

  const rawAc = readNullableMod(actor.armorClass?.value, sys.attributes?.ac?.value);
  if (rawAc === null) {
    warnings.push("Missing explicit AC on actor; verify actor preparation.");
  }
  const preparedAc = Math.max(1, Math.round(rawAc ?? 14 + level));
  // Remove already-included transient combat condition/shield modifiers from baseline AC so they never double-stack
  const ac = Math.max(1, preparedAc - transientAcDeltaIncluded);

  const saves = {
    fortitude: Math.round(readMod(actor.saves?.fortitude?.mod, sys.saves?.fortitude?.value, 4 + level)),
    reflex: Math.round(readMod(actor.saves?.reflex?.mod, sys.saves?.reflex?.value, 4 + level)),
    will: Math.round(readMod(actor.saves?.will?.mod, sys.saves?.will?.value, 4 + level))
  };

  const abilities = {
    str: Math.round(readMod(actor.abilities?.str?.mod, sys.abilities?.str?.mod, 0)),
    dex: Math.round(readMod(actor.abilities?.dex?.mod, sys.abilities?.dex?.mod, 0)),
    con: Math.round(readMod(actor.abilities?.con?.mod, sys.abilities?.con?.mod, 1)),
    int: Math.round(readMod(actor.abilities?.int?.mod, sys.abilities?.int?.mod, 0)),
    wis: Math.round(readMod(actor.abilities?.wis?.mod, sys.abilities?.wis?.mod, 0)),
    cha: Math.round(readMod(actor.abilities?.cha?.mod, sys.abilities?.cha?.mod, 0))
  };

  const classDC = Math.round(
    readMod(actor.classDC?.dc?.value, sys.attributes?.classDC?.value, 14 + level)
  );

  const perception = Math.round(
    readMod(actor.perception?.mod, sys.perception?.mod, sys.attributes?.perception?.value, 4 + level)
  );
  const initiativeStat = String(sys.initiative?.statistic || "perception").toLowerCase();
  const initiativeMod = Math.round(
    readMod(actor.initiative?.mod, actor.initiative?.totalModifier, perception)
  );

  const moveInfo = extractMovementSpeeds(sys, warnings);
  const { skills, skillRanks, skillsDetailed } = extractSkills(actor, sys);
  const iwr = extractIWR(actor);
  const shield = extractShield(actor, items);
  const critSpecGranted = hasCritSpecializationAccess(actor, items, level, classSlug);
  const strikes = extractStrikes(actor, {
    baseReachFt: sizeMeta.defaultTallReachFt,
    critSpecGranted
  });
  const consumables = extractConsumables(items);

  const {
    entries: spellcasting,
    modeledSpells,
    unmodeledSpells,
    spellCoverage,
    focusMax,
    focusCurrent
  } = extractSpellcasting(actor, items, level);

  const { riders, unmodeledFeatures, featureCoverage } = extractRidersAndCoverage(
    actor,
    items,
    level,
    classSlug
  );

  // Propagate sheet-level regeneration / fast healing if stored on attributes.hp
  if (!riders.regeneration && Number(sys.attributes?.hp?.regeneration) > 0) {
    riders.regeneration = {
      value: Math.round(Number(sys.attributes.hp.regeneration)),
      suppressedBy: []
    };
  }
  if (!riders.fastHealing && Number(sys.attributes?.hp?.fastHealing) > 0) {
    riders.fastHealing = Math.round(Number(sys.attributes.hp.fastHealing));
  }

  // Flag Summoner shared-HP Eidolon warning if classSlug is summoner
  if (classSlug === "summoner") {
    warnings.push("Summoner class detected: Eidolon shared-HP Act Together tandem economy is not auto-linked.");
    featureCoverage.push({
      id: "class:summoner-eidolon",
      name: "Eidolon & Act Together",
      category: "class",
      status: "unsupported",
      impact: "high",
      reason: "Summoner and Eidolon share one HP pool, reaction, and MAP across tandem actions.",
      source: "Secrets of Magic p.51",
      workaround: "Simulate either the Summoner or Eidolon with manual stat overrides, not both as independent full PCs."
    });
  }

  const rawAdj = sys.attributes?.adjustment;
  const baseAdjustment = rawAdj === "elite" || rawAdj === "weak" ? rawAdj : "normal";
  if (baseAdjustment === "elite" && level === 1) {
    warnings.push("Actor is already Elite at Level 1 (normal base could be Level -1 or 0; assuming Level 0 if unadjusted).");
  }

  const heroPoints = Math.max(0, Math.min(3, Math.round(readMod(sys.resources?.heroPoints?.value, 0))));
  const coverage = [...spellCoverage, ...featureCoverage];
  const coverageSummary = summarizeCoverage(coverage);

  const hasSpells = modeledSpells.length > 0;
  const heldStrikes = strikes.filter((s) => s.enabledByDefault);
  const prefersRanged =
    heldStrikes.length > 0
      ? heldStrikes.every((s) => s.isRanged)
      : hasSpells && !riders.rageDamage && !riders.flurryOfBlows;

  const snapshot = {
    schemaVersion: SIM_SCHEMA_VERSION,
    uuid: String(actor.uuid || actor.id || actor._id || toSlug(actor.name)),
    sourceId: actor._stats?.compendiumSource || actor.flags?.core?.sourceId || null,
    id: String(actor.id || actor._id || toSlug(actor.name)),
    isSyntheticToken: Boolean(actor.isToken),
    tokenId: actor.token?.id || null,
    name: String(actor.name || "Unnamed Combatant"),
    img: String(actor.img || "icons/svg/mystery-man.svg"),
    actorType: actor.type,
    isPC: actor.type === "character",
    classSlug,
    className,
    level,
    size,
    spaceFt: sizeMeta.spaceFt,
    baseReachFt: sizeMeta.defaultTallReachFt,
    traits,
    isUndead,
    isConstruct,
    hasVoidHealing,
    isMindless,
    baseAdjustment,
    appliedAdjustment: baseAdjustment,
    maxHp,
    currentHp: currentHp > 0 ? currentHp : maxHp,
    sheetCurrentHp: currentHp,
    tempHp,
    ac,
    preparedAc,
    hasPreparedAcBreakdown,
    saves,
    abilities,
    classDC,
    perception,
    initiativeStat,
    initiativeMod,
    speed: moveInfo.speed,
    speeds: moveInfo.speeds,
    primaryMoveMode: moveInfo.primaryMoveMode,
    isFlightOnly: moveInfo.isFlightOnly,
    isStationary: moveInfo.isStationary,
    skills,
    skillRanks,
    skillsDetailed,
    iwr,
    shield,
    strikes,
    consumables,
    heroPoints,
    spellcasting,
    spells: modeledSpells,
    focusMax,
    focusCurrent,
    riders,
    initialConditions,
    prefersRanged,
    unmodeledSpells,
    unmodeledFeatures,
    coverage,
    coverageSummary,
    diagnostics: {
      blockingErrors,
      warnings
    }
  };

  // Attach clean canonical copy (without recursive canonicalBase) for idempotent Elite/Weak switching
  snapshot.canonicalBase = structuredClone(snapshot);
  return snapshot;
}

/**
 * Master-contract wrapper returning `{ snapshot, diagnostics }` alongside `extractActorSnapshot`.
 */
export function extractCombatantSnapshot(actor, extractionOptions = {}) {
  const snapshot = extractActorSnapshot(actor, extractionOptions);
  return {
    snapshot,
    diagnostics: snapshot.diagnostics
  };
}

/**
 * Create default per-roster-entry loadout & tactical configuration from a snapshot.
 */
export function createDefaultLoadoutConfig(snapshot) {
  const hasShield = Boolean(snapshot.shield && !snapshot.shield.broken && !snapshot.shield.destroyed);
  const hasShieldBlock = Boolean(hasShield && snapshot.shield?.hasShieldBlock);
  const hasSpells = (snapshot.spells?.length ?? 0) > 0;
  const hasHealSpells = (snapshot.spells ?? []).some((sp) => sp.role === "heal");
  const hasBattleMed =
    Boolean(snapshot.riders?.battleMedicine) &&
    typeof snapshot.skills?.medicine === "number" &&
    (snapshot.skillRanks?.medicine ?? 1) >= 1;
  const hasIntimidation = typeof snapshot.skills?.intimidation === "number" && !snapshot.isMindless;
  const hasAthletics = typeof snapshot.skills?.athletics === "number";

  return {
    weaponMode: "optimal", // optimal (held/ready + legal draw) | custom
    enabledStrikeIds: (snapshot.strikes ?? [])
      .filter((s) => s.enabledByDefault)
      .map((s) => s.id),
    spellMode: hasSpells ? "optimal" : "none", // optimal ("Tactical") | conserve | cantrips-focus | none
    enabledSpellIds: (snapshot.spells ?? [])
      .filter((sp) => sp.enabledByDefault)
      .map((sp) => sp.id),
    policy: "auto", // auto (uses side policy) | tactical | aggressive | defensive | support | conserve | simple
    tactics: {
      allowHealing: hasHealSpells || hasBattleMed || (snapshot.consumables?.length ?? 0) > 0,
      raiseShield: hasShield,
      shieldBlock: hasShieldBlock,
      demoralize: hasIntimidation,
      athleticsManeuvers: hasAthletics && !snapshot.prefersRanged,
      flanking: !snapshot.prefersRanged,
      reactiveStrike: Boolean(snapshot.riders?.reactiveStrike),
      sneakAttack: (snapshot.riders?.sneakAttackDice ?? 0) > 0,
      rage: (snapshot.riders?.rageDamage ?? 0) > 0,
      flurryOfBlows: Boolean(snapshot.riders?.flurryOfBlows),
      doubleSlice: Boolean(snapshot.riders?.doubleSlice),
      viciousSwing: Boolean(snapshot.riders?.viciousSwing),
      championReaction: Boolean(snapshot.riders?.championReaction),
      exploitVulnerability: Boolean(snapshot.riders?.exploitVulnerability),
      spellstrike: Boolean(snapshot.riders?.spellstrike),
      battleMedicine: hasBattleMed,
      breathWeapon:
        (snapshot.riders?.specialAbilities?.length ?? 0) > 0 || Boolean(snapshot.riders?.breathWeapon)
    },
    overrides: {
      attackBonus: 0,
      damageBonusFormula: "",
      damageBonusType: "untyped",
      damageBonusScope: "strikes", // strikes | spells | all
      acBonus: 0,
      startHpPct: 100
    }
  };
}
