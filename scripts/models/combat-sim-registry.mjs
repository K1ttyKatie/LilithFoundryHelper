/**
 * Declarative & Handler Metadata Registry for PF2e Combat Encounter Simulator (`schemaVersion: "2.0.0"`).
 * Centralizes versioned primary-source rules metadata for:
 * - Curated Remaster & Legacy Spells (damage, multi-action scaling, healing, buffs, debuffs, sustain, incapacitation)
 * - Weapon Groups & Critical Specialization Effects
 * - Property Runes (instant, persistent, and critical-only riders)
 * - Conditions & Action-Economy Restrictions
 * - Class, Archetype, General Feat, and Monster Ability Classification (combat vs non-combat vs high-impact unsupported)
 */

/**
 * Weapon property runes with normal and critical-only effects (Player Core p.288–293, GM Core).
 */
export const PROPERTY_RUNE_REGISTRY = Object.freeze({
  flaming: { formula: "1d6", type: "fire", critPersistent: { formula: "1d10", type: "fire" } },
  greaterFlaming: { formula: "1d6", type: "fire", critPersistent: { formula: "2d10", type: "fire" }, ignoreResistance: true },
  frost: { formula: "1d6", type: "cold", critSlowSave: true },
  greaterFrost: { formula: "1d6", type: "cold", critSlowSave: true, ignoreResistance: true },
  shock: { formula: "1d6", type: "electricity" },
  greaterShock: { formula: "1d6", type: "electricity", ignoreResistance: true },
  corrosive: { formula: "1d6", type: "acid", critArmorDamage: true },
  greaterCorrosive: { formula: "1d6", type: "acid", ignoreResistance: true },
  thundering: { formula: "1d6", type: "sonic" },
  greaterThundering: { formula: "1d6", type: "sonic", ignoreResistance: true },
  astral: { formula: "1d6", type: "spirit", traits: ["ghost-touch"] },
  greaterAstral: { formula: "1d6", type: "spirit", traits: ["ghost-touch"], ignoreResistance: true },
  holy: { formula: "1d4", type: "spirit", traits: ["holy"], extraVsUnholy: "1d4" },
  unholy: { formula: "1d4", type: "spirit", traits: ["unholy"], extraVsHoly: "1d4" },
  vitalizing: { persistentVsUndead: { formula: "1d6", type: "vitality" } },
  greaterVitalizing: { persistentVsUndead: { formula: "2d6", type: "vitality" } },
  decaying: { formula: "1d4", type: "void" },
  greaterDecaying: { formula: "1d4", type: "void", critVoidExtra: "2d4" },
  brilliant: { formula: "1d4", type: "fire", traits: ["light"] },
  greaterBrilliant: { formula: "1d4", type: "fire", traits: ["light"], ignoreResistance: true },
  wounding: { hitPersistent: { formula: "1d6", type: "bleed" } },
  impactful: { formula: "1d6", type: "force" },
  greaterImpactful: { formula: "1d6", type: "force", critPushFt: 5 },
  ghostTouch: { traits: ["ghost-touch"] },
  returning: { returning: true },
  keen: { keen: true },
  grievous: { grievous: true },
  fearsome: { critFrightened: 1 },
  greaterFearsome: { critFrightened: 2 }
});

/**
 * Weapon Critical Specialization Effects by group (Player Core p.284–285).
 * Applied ONLY when `strike.critSpecAvailable === true` (e.g. Fighter weapon mastery, lvl 5+ martial features).
 */
export const WEAPON_CRIT_SPECIALIZATIONS = Object.freeze({
  sword: { id: "sword", summary: "Target is off-guard until start of your next turn." },
  axe: { id: "axe", summary: "Adjacent enemy within reach takes base weapon die damage." },
  spear: { id: "spear", summary: "Target is clumsy 1 until start of your next turn." },
  pick: { id: "pick", summary: "+2 additional damage per weapon damage die." },
  hammer: { id: "hammer", summary: "Target succeeds at Fortitude/Reflex class DC save or is knocked prone." },
  flail: { id: "flail", summary: "Target succeeds at Reflex class DC save or is knocked prone." },
  brawling: { id: "brawling", summary: "Target succeeds at Fortitude class DC save or is slowed 1 until end of your next turn." },
  bow: { id: "bow", summary: "Target is immobilized (pinned) until DC 10 Athletics/Interact." },
  firearm: { id: "firearm", summary: "Target succeeds at Fortitude class DC save or is stunned 1." },
  knife: { id: "knife", summary: "Target takes 1d6+potency persistent bleed damage." },
  dart: { id: "dart", summary: "Target takes 1d6+potency persistent bleed damage." },
  club: { id: "club", summary: "Knock target up to 10 feet away." },
  polearm: { id: "polearm", summary: "Move target 5 feet." },
  sling: { id: "sling", summary: "Target succeeds at Fortitude class DC save or is stunned 1." },
  shield: { id: "shield", summary: "Knock target back 5 feet." }
});

/**
 * Size footprint (in 5-ft squares / feet) and natural default reach by PF2e actor size.
 */
export const SIZE_METRICS = Object.freeze({
  tiny: { spaceFt: 5, squares: 1, defaultTallReachFt: 0 },
  sm: { spaceFt: 5, squares: 1, defaultTallReachFt: 5 },
  med: { spaceFt: 5, squares: 1, defaultTallReachFt: 5 },
  lg: { spaceFt: 10, squares: 2, defaultTallReachFt: 10 },
  huge: { spaceFt: 15, squares: 3, defaultTallReachFt: 15 },
  grg: { spaceFt: 20, squares: 4, defaultTallReachFt: 20 }
});

/**
 * Curated high-impact PF2e Spells (Remaster Player Core / Player Core 2 + legacy aliases).
 * Every entry records primary source citation, cast variants, traits, defense, scaling, and handler key.
 */
export const CURATED_SPELLS = Object.freeze({
  // --- Variable-Action Guaranteed Hit ---
  "force-barrage": {
    role: "auto-hit",
    actionCost: 3,
    minActions: 1,
    maxActions: 3,
    scalableActions: true,
    perActionFormula: "1d4+1",
    damageType: "force",
    heightenInterval: 2,
    rangeFt: 120,
    traits: ["concentrate", "force", "manipulate"],
    source: "Player Core p.331 (AoN Spells 1536)"
  },
  "magic-missile": {
    role: "auto-hit",
    actionCost: 3,
    minActions: 1,
    maxActions: 3,
    scalableActions: true,
    perActionFormula: "1d4+1",
    damageType: "force",
    heightenInterval: 2,
    rangeFt: 120,
    traits: ["concentrate", "force", "manipulate"],
    source: "Legacy alias -> Force Barrage (Player Core p.331)"
  },

  // --- Healing & Vitality / Void Dual-Mode Spells ---
  heal: {
    role: "heal",
    actionCost: 2,
    minActions: 1,
    maxActions: 3,
    supportsThreeVariants: true,
    healPerRankDice: "1d8",
    twoActionFlatPerRank: 8,
    rangeFt: 30,
    emanationFt: 30,
    vitalityHealing: true,
    damagesUndead: true,
    traits: ["healing", "manipulate", "vitality"],
    source: "Player Core p.334 (AoN Spells 1554)"
  },
  harm: {
    role: "harm",
    actionCost: 2,
    minActions: 1,
    maxActions: 3,
    supportsThreeVariants: true,
    perRankDice: "1d8",
    twoActionFlatPerRank: 8,
    rangeFt: 30,
    emanationFt: 30,
    save: "fortitude",
    basicSave: true,
    healsUndead: true,
    traits: ["manipulate", "void"],
    source: "Player Core p.334 (AoN Spells 1552)"
  },
  soothe: {
    role: "heal",
    actionCost: 2,
    healPerRankDice: "1d10",
    twoActionFlatPerRank: 4,
    grantsSaveBonus: 2,
    rangeFt: 30,
    livingOnly: true,
    traits: ["concentrate", "emotion", "healing", "manipulate", "mental"],
    source: "Player Core p.361 (AoN Spells 1678)"
  },
  "lay-on-hands": {
    role: "heal",
    actionCost: 1,
    healPerRankFlat: 6,
    grantsAllyAcBonus: 2,
    rangeFt: 5,
    isFocus: true,
    vitalityHealing: true,
    traits: ["champion", "focus", "healing", "manipulate", "vitality"],
    source: "Player Core 2 p.98 (AoN Spells 2047)"
  },
  "life-boost": {
    role: "heal",
    actionCost: 1,
    fastHealingPerRank: 2,
    durationRounds: 4,
    rangeFt: 30,
    isFocus: true,
    traits: ["focus", "healing", "manipulate", "vitality", "witch"],
    source: "Player Core p.383 (AoN Spells 1879)"
  },

  // --- Curated Damage Cantrips & Ranked Spells ---
  "electric-arc": {
    role: "damage-save",
    actionCost: 2,
    save: "reflex",
    basicSave: true,
    baseFormula: "2d4",
    heightenInterval: 1,
    heightenDelta: "1d4",
    damageType: "electricity",
    maxTargets: 2,
    rangeFt: 30,
    isCantrip: true,
    traits: ["cantrip", "concentrate", "electricity", "manipulate"],
    source: "Player Core p.328 (AoN Spells 1509)"
  },
  frostbite: {
    role: "damage-save",
    actionCost: 2,
    save: "fortitude",
    basicSave: true,
    baseFormula: "2d4",
    heightenInterval: 1,
    heightenDelta: "1d4",
    damageType: "cold",
    maxTargets: 1,
    rangeFt: 60,
    isCantrip: true,
    traits: ["cantrip", "cold", "concentrate", "manipulate"],
    source: "Player Core p.332 (AoN Spells 1539)"
  },
  "scatter-scree": {
    role: "damage-save",
    actionCost: 2,
    save: "reflex",
    basicSave: true,
    baseFormula: "2d4",
    heightenInterval: 1,
    heightenDelta: "1d4",
    damageType: "bludgeoning",
    areaSize: 5,
    areaType: "burst",
    maxTargets: 2,
    rangeFt: 30,
    isCantrip: true,
    traits: ["cantrip", "concentrate", "earth", "manipulate"],
    source: "Player Core p.359"
  },
  "divine-lance": {
    role: "damage-attack",
    actionCost: 2,
    baseFormula: "2d4",
    heightenInterval: 1,
    heightenDelta: "1d4",
    damageType: "spirit",
    rangeFt: 60,
    isCantrip: true,
    traits: ["attack", "cantrip", "concentrate", "manipulate", "sanctified", "spirit"],
    source: "Player Core p.326 (AoN Spells 1498)"
  },
  "needle-darts": {
    role: "damage-attack",
    actionCost: 2,
    baseFormula: "3d4",
    heightenInterval: 1,
    heightenDelta: "1d4",
    damageType: "piercing",
    critPersistentBleedPerRank: 1,
    rangeFt: 60,
    isCantrip: true,
    traits: ["attack", "cantrip", "concentrate", "manipulate", "metal"],
    source: "Player Core p.347 / Rage of Elements"
  },
  ignition: {
    role: "damage-attack",
    actionCost: 2,
    baseFormula: "2d4",
    heightenInterval: 1,
    heightenDelta: "1d4",
    meleeDieUpgrade: 6,
    critPersistentFireDicePerRank: "1d4",
    damageType: "fire",
    rangeFt: 30,
    isCantrip: true,
    traits: ["attack", "cantrip", "concentrate", "fire", "manipulate"],
    source: "Player Core p.336 (AoN Spells 1565)"
  },
  "gouging-claw": {
    role: "damage-attack",
    actionCost: 2,
    baseFormula: "2d6",
    heightenInterval: 1,
    heightenDelta: "1d6",
    damageType: "slashing",
    hitBleedPerRank: 2,
    rangeFt: 5,
    isCantrip: true,
    traits: ["attack", "cantrip", "concentrate", "manipulate", "morph"],
    source: "Player Core p.333 (AoN Spells 1546)"
  },
  "telekinetic-projectile": {
    role: "damage-attack",
    actionCost: 2,
    baseFormula: "2d6",
    heightenInterval: 1,
    heightenDelta: "1d6",
    damageType: "bludgeoning",
    rangeFt: 30,
    isCantrip: true,
    traits: ["attack", "cantrip", "concentrate", "manipulate"],
    source: "Player Core p.365 (AoN Spells 1716)"
  },
  thunderstrike: {
    role: "damage-save",
    actionCost: 2,
    save: "reflex",
    basicSave: true,
    baseFormula: "1d12",
    secondaryFormula: "1d4",
    secondaryType: "sonic",
    heightenInterval: 1,
    heightenDelta: "1d12",
    secondaryHeightenDelta: "1d4",
    damageType: "electricity",
    inflictsClumsyOnFail: 1,
    rangeFt: 120,
    traits: ["air", "concentrate", "electricity", "manipulate", "sonic"],
    source: "Player Core p.366 (AoN Spells 1721)"
  },

  // --- Debuffs & Control ---
  fear: {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "fear",
    multiTargetAtRank: 3,
    multiTargetCount: 5,
    rangeFt: 30,
    traits: ["concentrate", "emotion", "fear", "manipulate", "mental"],
    source: "Player Core p.330 (AoN Spells 1524)"
  },
  slow: {
    role: "debuff",
    actionCost: 2,
    save: "fortitude",
    effect: "slow",
    multiTargetAtRank: 6,
    multiTargetCount: 10,
    rangeFt: 30,
    traits: ["concentrate", "manipulate"],
    source: "Player Core p.361 (AoN Spells 1677)"
  },
  synesthesia: {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "synesthesia",
    multiTargetAtRank: 9,
    multiTargetCount: 5,
    rangeFt: 30,
    traits: ["concentrate", "manipulate", "mental"],
    source: "Player Core 2 p.253 (AoN Spells 2035)"
  },
  "dirge-of-doom": {
    role: "debuff",
    actionCost: 1,
    save: null,
    effect: "dirge-of-doom",
    isCantrip: true,
    isComposition: true,
    emanationFt: 30,
    rangeFt: 30,
    traits: ["auditory", "bard", "cantrip", "composition", "concentrate", "emotion", "fear", "mental"],
    source: "Player Core p.372 (AoN Spells 1764)"
  },
  bane: {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "bane",
    emanationFt: 10,
    rangeFt: 10,
    sustain: true,
    traits: ["aura", "concentrate", "manipulate", "mental"],
    source: "Player Core p.319 (AoN Spells 1446)"
  },
  paralyze: {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "paralyze",
    incapacitation: true,
    multiTargetAtRank: 7,
    multiTargetCount: 10,
    rangeFt: 30,
    traits: ["concentrate", "incapacitation", "manipulate", "mental"],
    source: "Player Core p.350 (AoN Spells 1622)"
  },
  command: {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "command",
    multiTargetAtRank: 5,
    multiTargetCount: 10,
    rangeFt: 30,
    traits: ["auditory", "concentrate", "linguistic", "manipulate", "mental"],
    source: "Player Core p.322 (AoN Spells 1470)"
  },
  "laughing-fit": {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "laughing-fit",
    sustain: true,
    rangeFt: 30,
    traits: ["concentrate", "emotion", "manipulate", "mental"],
    source: "Player Core p.339 (AoN Spells 1583)"
  },
  "hideous-laughter": {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "laughing-fit",
    sustain: true,
    rangeFt: 30,
    traits: ["concentrate", "emotion", "manipulate", "mental"],
    source: "Legacy alias -> Laughing Fit (Player Core p.339)"
  },
  "revealing-light": {
    role: "debuff",
    actionCost: 2,
    save: "reflex",
    effect: "revealing-light",
    areaSize: 10,
    areaType: "burst",
    maxTargets: 3,
    rangeFt: 120,
    traits: ["concentrate", "light", "manipulate"],
    source: "Player Core p.357 (AoN Spells 1653)"
  },
  enfeeble: {
    role: "debuff",
    actionCost: 2,
    save: "fortitude",
    effect: "enfeeble",
    rangeFt: 30,
    traits: ["concentrate", "manipulate"],
    source: "Player Core p.329 (AoN Spells 1513)"
  },
  stupefy: {
    role: "debuff",
    actionCost: 2,
    save: "will",
    effect: "stupefy",
    rangeFt: 30,
    traits: ["concentrate", "manipulate", "mental"],
    source: "Player Core p.363 (AoN Spells 1691)"
  },

  // --- Buffs & Support ---
  haste: {
    role: "buff",
    actionCost: 2,
    effect: "haste",
    targetSelfOrAlly: true,
    multiTargetAtRank: 7,
    multiTargetCount: 6,
    rangeFt: 30,
    traits: ["concentrate", "manipulate"],
    source: "Player Core p.334 (AoN Spells 1553)"
  },
  bless: {
    role: "buff",
    actionCost: 2,
    effect: "bless",
    partyWide: true,
    emanationFt: 15,
    sustain: true,
    traits: ["aura", "concentrate", "manipulate", "mental"],
    source: "Player Core p.320 (AoN Spells 1451)"
  },
  "courageous-anthem": {
    role: "buff",
    actionCost: 1,
    effect: "courageous-anthem",
    partyWide: true,
    emanationFt: 60,
    isCantrip: true,
    isComposition: true,
    traits: ["auditory", "bard", "cantrip", "composition", "concentrate", "emotion", "mental"],
    source: "Player Core p.372 (AoN Spells 1763)"
  },
  "inspire-courage": {
    role: "buff",
    actionCost: 1,
    effect: "courageous-anthem",
    partyWide: true,
    emanationFt: 60,
    isCantrip: true,
    isComposition: true,
    traits: ["auditory", "bard", "cantrip", "composition", "concentrate", "emotion", "mental"],
    source: "Legacy alias -> Courageous Anthem (Player Core p.372)"
  },
  heroism: {
    role: "buff",
    actionCost: 2,
    effect: "heroism",
    targetSelfOrAlly: true,
    rangeFt: 5,
    traits: ["concentrate", "emotion", "manipulate", "mental"],
    source: "Player Core p.335 (AoN Spells 1555)"
  },
  "runic-weapon": {
    role: "buff",
    actionCost: 2,
    effect: "runic-weapon",
    targetSelfOrAlly: true,
    rangeFt: 5,
    traits: ["concentrate", "manipulate"],
    source: "Player Core p.358 (AoN Spells 1658)"
  },
  "magic-weapon": {
    role: "buff",
    actionCost: 2,
    effect: "runic-weapon",
    targetSelfOrAlly: true,
    rangeFt: 5,
    traits: ["concentrate", "manipulate"],
    source: "Legacy alias -> Runic Weapon (Player Core p.358)"
  },
  "sure-strike": {
    role: "buff",
    actionCost: 1,
    effect: "sure-strike",
    selfOnly: true,
    traits: ["concentrate", "fortune"],
    source: "Player Core p.364 + Fall 2024 Errata (10-min temp immunity)"
  },
  "true-strike": {
    role: "buff",
    actionCost: 1,
    effect: "sure-strike",
    selfOnly: true,
    traits: ["concentrate", "fortune"],
    source: "Legacy alias -> Sure Strike (Player Core p.364)"
  },
  shield: {
    role: "buff",
    actionCost: 1,
    effect: "shield-cantrip",
    selfOnly: true,
    isCantrip: true,
    traits: ["cantrip", "concentrate", "force"],
    source: "Player Core p.360 (AoN Spells 1671)"
  },
  guidance: {
    role: "buff",
    actionCost: 1,
    effect: "guidance",
    targetSelfOrAlly: true,
    isCantrip: true,
    rangeFt: 30,
    traits: ["cantrip", "concentrate"],
    source: "Player Core p.333 (AoN Spells 1549)"
  },
  protection: {
    role: "buff",
    actionCost: 2,
    effect: "protection",
    targetSelfOrAlly: true,
    rangeFt: 5,
    traits: ["concentrate", "manipulate"],
    source: "Player Core p.354"
  }
});

/**
 * Passive / already-prepared sheet features & non-combat exploration/skill feats that should be
 * marked `inactive/not-applicable` or `modeled` (via prepared stats) rather than inflating combat warnings.
 */
export const ALREADY_PREPARED_OR_NONCOMBAT_SLUGS = new Set([
  // Prepared directly into actor AC, HP, Saves, Perception, Speed, or Strike bonuses by PF2e
  "weapon-specialization",
  "greater-weapon-specialization",
  "armor-expertise",
  "armor-mastery",
  "medium-armor-expertise",
  "heavy-armor-expertise",
  "light-armor-expertise",
  "unarmored-defense-expertise",
  "fighter-weapon-mastery",
  "weapon-legend",
  "alertness",
  "vigilant-senses",
  "perception-mastery",
  "incredible-initiative",
  "toughness",
  "fleet",
  "canny-acumen",
  "ancestral-paragon",
  "adopted-ancestry",
  "general-training",
  "natural-ambition",
  "assurance",
  "multitalented",
  "ability-boost",
  "attribute-boosts",
  // Senses & non-combat ribbons
  "darkvision",
  "greater-darkvision",
  "low-light-vision",
  "scent",
  "tremorsense",
  "wavesense",
  "lifesense",
  "echolocation",
  "all-around-vision",
  // Exploration, downtime & social skill feats
  "additional-lore",
  "arcane-sense",
  "bargain-hunter",
  "cat-fall",
  "charming-liar",
  "cloud-jump",
  "continual-recovery",
  "courtly-graces",
  "crafters-appraisal",
  "dubious-knowledge",
  "experienced-professional",
  "experienced-smuggler",
  "experienced-tracker",
  "fast-recovery",
  "feather-step",
  "forager",
  "glad-hand",
  "group-coercion",
  "group-impression",
  "hefty-hauler",
  "hobnobber",
  "impeccable-crafter",
  "magical-crafting",
  "alchemical-crafting",
  "multilingual",
  "natural-medicine",
  "pickpocket",
  "powerful-leap",
  "quick-identification",
  "quick-jump",
  "quick-repair",
  "quick-squeeze",
  "quick-unlock",
  "rapid-mantel",
  "read-lips",
  "recognize-spell",
  "risky-surgery",
  "seasoned",
  "sign-language",
  "skill-training",
  "specialty-crafting",
  "steady-balance",
  "streetwise",
  "subtle-theft",
  "survey-wildlife",
  "terrain-expertise",
  "terrain-stalker",
  "trick-magic-item",
  "underwater-marauder",
  "unmistakable-lore",
  "virtuosic-performer",
  "ward-medic",
  "wary-disarmament"
]);

/**
 * Known high-impact unmodeled spells/abilities flagged with `impact: "high"` in coverage reports.
 */
export const HIGH_IMPACT_UNSUPPORTED_PATTERNS = Object.freeze([
  { pattern: /\bwall[\s-]of[\s-]/i, reason: "Battlefield wall geometry/LoS blocking is not modeled; consider positional/AC override." },
  { pattern: /\b(?:summon|incarnate)\b/i, reason: "Summoned minion statblock selection and independent turn actions are not auto-spawned." },
  { pattern: /\b(?:untamed-form|wild-shape|dragon-form|elemental-form|animal-form|avatar)\b/i, reason: "Polymorph battle-form stat replacement requires active form effect on sheet before snapshot." },
  { pattern: /\bswallow[\s-]whole\b/i, reason: "Swallow Whole internal engulf/rupture sub-mechanics are not modeled." },
  { pattern: /\b(?:act[\s-]together|manifest[\s-]eidolon)\b/i, reason: "Summoner + Eidolon tandem shared-HP/action economy is not modeled as a linked pair." },
  { pattern: /\b(?:troop[\s-]defenses|form[\s-]up)\b/i, reason: "Troop threshold segment loss and multi-form space reshaping are not modeled." },
  { pattern: /\bantimagic\b/i, reason: "Golem Antimagic / Antimagic Field bespoke spell interactions are not modeled." },
  { pattern: /\b(?:maze|quandary|banishment|plane[\s-]shift)\b/i, reason: "Extraplanar removal / puzzle banishment is not modeled." }
]);
