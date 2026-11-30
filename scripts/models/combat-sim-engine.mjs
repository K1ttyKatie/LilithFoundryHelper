/**
 * Pure PF2e Theater-of-the-Mind Monte Carlo Combat Simulation Engine & Optimal Tactical AI.
 * Supports 3-action economy, MAP, weapon traits, hand occupancy (2H vs Shield), Shield Block feat gating,
 * structured spells (damage/AoE/heal/buff/debuff), strict uses-per-X / frequency & prepared-slot enforcement,
 * persistent damage ticking, IWR, PC Dying/Wounded rules, Reactive Strike, starting distance & speeds,
 * chunked non-blocking execution with AbortSignal cancellation, and sample play-by-play logs.
 */
import {
  DEGREE,
  DEGREE_LABELS,
  addFlatBonusToFormula,
  addWeaponDiceToFormula,
  applyAdjustmentToSnapshot,
  applyIWR,
  applyShieldBlock,
  calculateEncounterBudget,
  computeDegreeProbabilities,
  createRng,
  expectedDiceValue,
  formatParsedDice,
  hasImmunity,
  normalizeSeed,
  parseDiceFormula,
  resolveDegreeOfSuccess,
  rollCheck,
  rollDiceFormula,
  rollDie
} from "./combat-sim-math.mjs";

const CLUSTERING_MULT = Object.freeze({
  tight: 1.0,
  normal: 0.75,
  spread: 0.5
});

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function doubleDiceFormulaString(formula) {
  const parsed = parseDiceFormula(formula);
  if (!parsed.valid) return formula;
  return formatParsedDice({
    terms: parsed.terms.map((t) => ({ count: t.count * 2, faces: t.faces })),
    flat: parsed.flat * 2
  });
}

function isHealingAllowed(unit, options) {
  if (options.allowHealing === false) return false;
  if (unit.tactics?.allowHealing === false) return false;
  return true;
}

/**
 * Instantiate runtime combatants for a single trial from roster entries.
 */
function instantiateSide(rosterEntries, side, options) {
  const units = [];
  const startDist = Math.max(0, Number(options.startingDistance ?? 30));
  const useCurrentResources = options.resourceMode === "current";

  for (const entry of rosterEntries ?? []) {
    const qty = clamp(Math.round(Number(entry.quantity ?? 1)), 1, 20);
    const adjusted = applyAdjustmentToSnapshot(entry.snapshot, entry.adjustment || "normal");
    const cfg = entry.config ?? {};
    const tactics = cfg.tactics ?? {};
    const overrides = cfg.overrides ?? {};

    const startHpPct = clamp(Number(overrides.startHpPct ?? 100), 1, 100);
    const atkOverride = Math.trunc(Number(overrides.attackBonus ?? 0) || 0);
    const acOverride = Math.trunc(Number(overrides.acBonus ?? 0) || 0);
    const dmgBonusParsed = parseDiceFormula(overrides.damageBonusFormula || "");
    const dmgBonusFormula = dmgBonusParsed.valid && dmgBonusParsed.normalized !== "0" ? dmgBonusParsed.normalized : "";

    const allStrikes = adjusted.strikes ?? [];
    let strikes = allStrikes;
    if (cfg.weaponMode === "custom") {
      const enabledStrikeSet = new Set(Array.isArray(cfg.enabledStrikeIds) ? cfg.enabledStrikeIds : []);
      strikes = allStrikes.filter((s) => enabledStrikeSet.has(s.id));
    } else {
      // Optimal mode uses ready/equipped weapons only (never stowed/dropped inventory items)
      const ready = allStrikes.filter((s) => s.enabledByDefault !== false);
      strikes = ready.length > 0 ? ready : allStrikes;
    }

    const spellMode = cfg.spellMode || "none";
    const hasExplicitSpellList = Array.isArray(cfg.enabledSpellIds);
    const enabledSpellSet = new Set(hasExplicitSpellList ? cfg.enabledSpellIds : []);
    const healingEnabled = options.allowHealing !== false && tactics.allowHealing !== false;

    let spells = [];
    if (spellMode !== "none") {
      spells = (adjusted.spells ?? []).filter((sp) => {
        // CRITICAL: If enabledSpellIds is explicitly provided (even when empty []), strictly honor it!
        if (hasExplicitSpellList && !enabledSpellSet.has(sp.id)) return false;
        if (!healingEnabled && sp.role === "heal") return false;
        if (spellMode === "cantrips-focus" && !sp.isCantrip && !sp.isFocus) return false;
        return true;
      });
    }

    const entryMap = new Map((adjusted.spellcasting ?? []).map((e) => [e.id, e]));
    const specialAbilities =
      Array.isArray(adjusted.riders?.specialAbilities) && adjusted.riders.specialAbilities.length > 0
        ? adjusted.riders.specialAbilities
        : adjusted.riders?.breathWeapon
          ? [adjusted.riders.breathWeapon]
          : [];

    for (let i = 0; i < qty; i++) {
      const displayName = qty > 1 ? `${adjusted.name} #${i + 1}` : adjusted.name;
      const runtimeId = `${side}:${entry.entryId}:${i}`;
      const isRangedRole =
        strikes.length > 0
          ? strikes.every((s) => s.isRanged)
          : spells.length > 0;

      let pos = 0;
      if (startDist > 0) {
        if (side === "party") pos = isRangedRole ? -10 : 0;
        else pos = isRangedRole ? startDist + 10 : startDist;
      }

      // Deep-clone spell slots, prepared counts, innate uses, and per-spell frequency limits
      const slotsRemaining = {};
      for (const sc of adjusted.spellcasting ?? []) {
        const srcSlots = useCurrentResources && sc.slotsCurrent ? sc.slotsCurrent : sc.slots;
        slotsRemaining[sc.id] = { ...(srcSlots ?? {}) };
      }

      const preparedRemaining = {};
      const innateRemaining = {};
      const spellUsesRemaining = {};
      for (const sp of spells) {
        if (sp.isPreparedSlot || sp.preparedCount !== undefined) {
          const cnt = useCurrentResources && sp.preparedCurrentCount !== undefined
            ? sp.preparedCurrentCount
            : (sp.preparedCount ?? 0);
          preparedRemaining[sp.id] = Math.max(0, cnt);
        }
        if (sp.innateUses !== undefined && !sp.isInnateAtWill) {
          const cnt = useCurrentResources && sp.innateCurrentUses !== undefined
            ? sp.innateCurrentUses
            : sp.innateUses;
          innateRemaining[sp.id] = Math.max(0, cnt);
        }
        if (sp.frequency?.kind === "per-encounter" && sp.frequency.max !== null) {
          const cnt = useCurrentResources && sp.frequency.current !== null
            ? sp.frequency.current
            : sp.frequency.max;
          spellUsesRemaining[sp.id] = Math.max(0, cnt);
        }
      }

      const abilityUsesRemaining = {};
      const abilityCooldown = {};
      for (const ab of specialAbilities) {
        const abId = ab.id || ab.name;
        abilityCooldown[abId] = 0;
        if (ab.usesMax !== null && ab.usesMax !== undefined) {
          const cnt = useCurrentResources && ab.usesCurrent !== null && ab.usesCurrent !== undefined
            ? ab.usesCurrent
            : ab.usesMax;
          abilityUsesRemaining[abId] = Math.max(0, cnt);
        } else {
          abilityUsesRemaining[abId] = Infinity;
        }
      }

      const shieldState = adjusted.shield
        ? {
            ...adjusted.shield,
            raised: false,
            broken: Boolean(adjusted.shield.broken)
          }
        : null;

      const baseHp = useCurrentResources ? Math.min(adjusted.maxHp, adjusted.currentHp ?? adjusted.maxHp) : adjusted.maxHp;
      const startHp = Math.max(1, Math.round((baseHp * startHpPct) / 100));
      const startFocus = useCurrentResources
        ? Math.max(0, adjusted.focusCurrent ?? adjusted.focusMax ?? 0)
        : Math.max(0, adjusted.focusMax ?? 0);

      const bmFreq = adjusted.riders?.battleMedicineFreq;
      const battleMedicineUsesRemaining =
        bmFreq?.kind === "per-encounter" && bmFreq.max !== null
          ? Math.max(0, useCurrentResources && bmFreq.current !== null ? bmFreq.current : bmFreq.max)
          : Infinity;

      units.push({
        runtimeId,
        entryId: entry.entryId,
        side,
        name: displayName,
        baseName: adjusted.name,
        isPC: Boolean(adjusted.isPC),
        level: adjusted.level,
        maxHp: adjusted.maxHp,
        hp: startHp,
        tempHp: adjusted.tempHp || 0,
        ac: adjusted.ac + acOverride,
        saves: { ...adjusted.saves },
        initiativeMod: adjusted.initiativeMod,
        speed: adjusted.speed || 25,
        skills: { ...(adjusted.skills ?? {}) },
        iwr: adjusted.iwr,
        shield: shieldState,
        strikes,
        spells,
        spellEntries: entryMap,
        spellMode,
        slotsRemaining,
        preparedRemaining,
        innateRemaining,
        spellUsesRemaining,
        spellUsesThisTurn: {},
        focusPoints: startFocus,
        riders: adjusted.riders ?? {},
        specialAbilities,
        abilityUsesRemaining,
        abilityCooldown,
        tactics: { ...tactics },
        atkOverride,
        dmgBonusFormula,
        pos,
        isRangedRole,

        // Dynamic combat state
        initiative: 0,
        dying: 0,
        wounded: 0,
        unconscious: false,
        dead: false,
        frightened: 0,
        clumsy: 0,
        clumsyRounds: 0,
        slowed: 0,
        slowedRounds: 0,
        quickened: false,
        quickenedRounds: 0,
        raging: false,
        shieldCantripRaised: false,
        sureStrikeActive: false,
        runicWeaponRounds: 0,
        statusAttackBonus: 0,
        statusAttackRounds: 0,
        statusDamageBonus: 0,
        statusDamageRounds: 0,
        statusSaveBonus: 0,
        statusSaveRounds: 0,
        statusPenaltyAttack: 0,
        statusPenaltyRounds: 0,
        persistentDamage: [],
        demoralizedBy: new Set(),
        battleMedicineTargets: new Set(),
        battleMedicineUsesRemaining,
        needsReload: new Set(),
        reactionAvailable: true,
        attacksMadeThisTurn: 0,
        lastAttackMissed: false,
        lastTargetId: null,
        flurryUsedThisTurn: false,
        usedTwoHandedThisTurn: false,

        // Trial telemetry
        damageDealt: 0,
        healingDone: 0,
        wasDowned: false,
        actionsSpent: 0,
        actionCounts: {}
      });
    }
  }

  return units;
}

function isActive(unit) {
  return !unit.dead && !unit.unconscious && unit.hp > 0;
}

function isAlive(unit) {
  return !unit.dead;
}

function getDistance(a, b) {
  return Math.abs((a?.pos ?? 0) - (b?.pos ?? 0));
}

function getEffectiveAC(unit, { flanked = false } = {}) {
  const shieldAc = unit.shield?.raised && !unit.shield.broken
    ? unit.shield.acBonus
    : unit.shieldCantripRaised
      ? 1
      : 0;
  return (
    unit.ac +
    shieldAc -
    unit.frightened -
    unit.clumsy -
    (flanked ? 2 : 0) -
    (unit.raging ? 1 : 0)
  );
}

function getEffectiveSave(unit, saveStat) {
  const base = unit.saves?.[saveStat] ?? 0;
  const clumsyPen = saveStat === "reflex" ? unit.clumsy : 0;
  return base + unit.statusSaveBonus - unit.frightened - clumsyPen;
}

function getEffectiveSpellDC(unit, entryId) {
  const entry = unit.spellEntries.get(entryId);
  const base = entry?.spellDC ?? (16 + unit.level);
  return base - unit.frightened;
}

function getEffectiveSpellAttack(unit, entryId, mapStep = 0) {
  const entry = unit.spellEntries.get(entryId);
  const base = entry?.spellAttack ?? (6 + unit.level);
  const mapPen = Math.min(2, mapStep) * 5;
  return base + unit.statusAttackBonus - unit.statusPenaltyAttack - unit.frightened - mapPen;
}

function hasMeleeFlankPosition(attacker, target, allUnits) {
  let engagedAllies = 0;
  for (const ally of allUnits) {
    if (ally.side !== attacker.side || !isActive(ally)) continue;
    if (getDistance(ally, target) <= 10) engagedAllies++;
    if (engagedAllies >= 2) return true;
  }
  return false;
}

function isFlankedForEV(attacker, target, allUnits, options) {
  if (!attacker.tactics.flanking) return false;
  if (options.flankingMode === "never") return false;
  if (options.flankingMode === "always") return true;
  return hasMeleeFlankPosition(attacker, target, allUnits);
}

function resolveFlankedOnRoll(attacker, target, allUnits, options, rng) {
  if (!attacker.tactics.flanking) return false;
  if (options.flankingMode === "never") return false;
  if (options.flankingMode === "always") return true;
  if (!hasMeleeFlankPosition(attacker, target, allUnits)) return false;
  if (options.flankingMode === "realistic") {
    return rng() < 0.5;
  }
  return true;
}

function getStridesNeeded(unit, targetPos, requiredRange) {
  const dist = Math.abs(unit.pos - targetPos);
  if (dist <= requiredRange) return 0;
  const gap = dist - requiredRange;
  return Math.ceil(gap / Math.max(5, unit.speed));
}

function moveToward(unit, targetPos, requiredRange, strides) {
  if (strides <= 0) return;
  const stepDist = strides * Math.max(5, unit.speed);
  const delta = targetPos - unit.pos;
  const dist = Math.abs(delta);
  if (dist <= requiredRange) return;
  const moveAmt = Math.min(stepDist, dist - requiredRange);
  unit.pos += Math.sign(delta) * moveAmt;
}

function canCastSpell(unit, spell) {
  // Check explicit per-encounter / per-round frequency cap first
  if (spell.frequency?.kind === "per-encounter" && spell.frequency.max !== null) {
    if ((unit.spellUsesRemaining[spell.id] ?? 0) <= 0) return false;
  }
  if (spell.frequency?.kind === "per-round" && spell.frequency.perRoundMax !== null) {
    if ((unit.spellUsesThisTurn[spell.id] ?? 0) >= spell.frequency.perRoundMax) return false;
  }

  if (spell.isCantrip) return true;
  if (spell.isFocus) return unit.focusPoints > 0;

  const entry = unit.spellEntries.get(spell.entryId);
  if (!entry) return false;

  if (entry.prepType === "innate") {
    if (spell.isInnateAtWill) return true;
    return (unit.innateRemaining[spell.id] ?? 0) > 0;
  }

  // Strictly enforce prepared slot remaining count (even when 0!)
  if (spell.isPreparedSlot || spell.preparedCount !== undefined || (entry.prepType === "prepared" && entry.hasPreparedSlotTable)) {
    return (unit.preparedRemaining[spell.id] ?? 0) > 0;
  }

  const slotMap = unit.slotsRemaining[spell.entryId] ?? {};
  for (let r = spell.castRank; r <= 10; r++) {
    if ((slotMap[r] ?? 0) > 0) return true;
  }
  return false;
}

function consumeSpellResource(unit, spell) {
  if (spell.frequency?.kind === "per-encounter" && spell.frequency.max !== null) {
    unit.spellUsesRemaining[spell.id] = Math.max(0, (unit.spellUsesRemaining[spell.id] ?? 0) - 1);
  }
  if (spell.frequency?.kind === "per-round" && spell.frequency.perRoundMax !== null) {
    unit.spellUsesThisTurn[spell.id] = (unit.spellUsesThisTurn[spell.id] ?? 0) + 1;
  }

  if (spell.isCantrip) return;
  if (spell.isFocus) {
    unit.focusPoints = Math.max(0, unit.focusPoints - 1);
    return;
  }

  const entry = unit.spellEntries.get(spell.entryId);
  if (!entry) return;

  if (entry.prepType === "innate") {
    if (!spell.isInnateAtWill) {
      unit.innateRemaining[spell.id] = Math.max(0, (unit.innateRemaining[spell.id] ?? 0) - 1);
    }
    return;
  }

  if (spell.isPreparedSlot || spell.preparedCount !== undefined || (entry.prepType === "prepared" && entry.hasPreparedSlotTable)) {
    unit.preparedRemaining[spell.id] = Math.max(0, (unit.preparedRemaining[spell.id] ?? 0) - 1);
    return;
  }

  const slotMap = unit.slotsRemaining[spell.entryId] ?? {};
  for (let r = spell.castRank; r <= 10; r++) {
    if ((slotMap[r] ?? 0) > 0) {
      slotMap[r] -= 1;
      return;
    }
  }
}

function buildStrikeInstances(attacker, strike, { flanked = false, viciousExtraDice = 0, mapStep = 0 } = {}) {
  const instances = (strike.damageInstances ?? []).map((inst, idx) => {
    let formula = inst.formula;
    if (idx === 0) {
      let flatExtra = attacker.statusDamageBonus;
      if (!strike.isRanged && attacker.raging) flatExtra += attacker.riders?.rageDamage || 2;
      if (strike.forceful && mapStep >= 1) {
        flatExtra += (strike.strikingDice || 1) * Math.min(2, mapStep);
      }
      if (flatExtra !== 0) formula = addFlatBonusToFormula(formula, flatExtra);

      let extraDice = viciousExtraDice;
      if (attacker.runicWeaponRounds > 0 && (strike.strikingDice || 1) < 2) {
        extraDice += 1;
      }
      if (extraDice > 0) formula = addWeaponDiceToFormula(formula, extraDice);
    }
    return { ...inst, formula };
  });

  if (flanked && attacker.tactics.sneakAttack && (attacker.riders?.sneakAttackDice ?? 0) > 0) {
    const baseType = instances[0]?.type || "piercing";
    instances.push({
      formula: `${attacker.riders.sneakAttackDice}d6`,
      type: baseType,
      category: "precision",
      isMagical: Boolean(strike.isMagical),
      traits: ["precision"]
    });
  }

  if (attacker.dmgBonusFormula) {
    instances.push({
      formula: attacker.dmgBonusFormula,
      type: instances[0]?.type || "untyped",
      category: null,
      isMagical: Boolean(strike.isMagical),
      traits: []
    });
  }

  return instances;
}

/**
 * Compute expected post-IWR damage of a Strike against a specific target.
 */
function estimateStrikeEV(attacker, strike, target, allUnits, options, { mapStep = 0, viciousExtraDice = 0, mapOverridePenalty = null } = {}) {
  const flanked = !strike.isRanged && isFlankedForEV(attacker, target, allUnits, options);
  const effAc = getEffectiveAC(target, { flanked: flanked && options.flankingMode !== "realistic" });
  const effAcRealistic =
    flanked && options.flankingMode === "realistic" ? effAc - 1 : effAc;

  const mapStepClamped = Math.min(2, Math.max(0, mapStep));
  const mapPenalty =
    mapOverridePenalty !== null
      ? mapOverridePenalty
      : mapStepClamped * (strike.agile ? 4 : 5);

  const dist = getDistance(attacker, target);
  let rangePenalty = 0;
  if (strike.isRanged && strike.rangeIncrement > 0 && dist > strike.rangeIncrement) {
    const increments = Math.floor((dist - 1) / strike.rangeIncrement);
    if (increments > 5) return 0;
    rangePenalty = increments * 2;
  }

  const backswingBonus = strike.backswing && attacker.lastAttackMissed ? 1 : 0;
  const sweepBonus = strike.sweep && attacker.lastTargetId && attacker.lastTargetId !== target.runtimeId ? 1 : 0;
  const runicBonus = attacker.runicWeaponRounds > 0 ? 1 : 0;

  const effAtk =
    strike.attackMod +
    attacker.atkOverride +
    attacker.statusAttackBonus -
    attacker.statusPenaltyAttack -
    attacker.frightened +
    runicBonus +
    backswingBonus +
    sweepBonus -
    mapPenalty -
    rangePenalty;

  const probs = computeDegreeProbabilities(effAtk, effAcRealistic);
  const instances = buildStrikeInstances(attacker, strike, { flanked, viciousExtraDice, mapStep: mapStepClamped });
  const critImmune = hasImmunity(target.iwr, "critical-hits");

  const hitInsts = instances.map((inst) => ({
    ...inst,
    // Persistent damage ticks ~2.5 rounds on average (DC 15 flat check = 30% stop/round)
    amount: expectedDiceValue(inst.formula, { minResult: 1 }) * (inst.category === "persistent" ? 2.2 : 1)
  }));
  const critInsts = instances.map((inst, idx) => ({
    ...inst,
    amount:
      (critImmune
        ? expectedDiceValue(inst.formula, { minResult: 1 })
        : expectedDiceValue(inst.formula, {
            double: true,
            deadlyDie: idx === 0 ? strike.deadlyDie : 0,
            deadlyDiceCount: strike.deadlyDiceCount || 1,
            fatalDie: idx === 0 ? strike.fatalDie : 0,
            minResult: 1
          })) * (inst.category === "persistent" ? 2.2 : 1)
  }));

  const evHit = applyIWR(hitInsts, target.iwr).total;
  const evCrit = applyIWR(critInsts, target.iwr).total;
  return probs[DEGREE.SUCCESS] * evHit + probs[DEGREE.CRIT_SUCCESS] * evCrit;
}

function estimateSpellTargets(spell, enemies, options) {
  if (enemies.length === 0) return [];
  if (spell.maxTargets <= 1) return [enemies[0]];
  if (spell.areaSize > 0) {
    const mult = CLUSTERING_MULT[options.clustering] ?? 0.75;
    const count = clamp(Math.ceil(spell.maxTargets * mult), 1, enemies.length);
    return enemies.slice(0, count);
  }
  return enemies.slice(0, Math.min(spell.maxTargets, enemies.length));
}

/**
 * Apply or upgrade persistent damage on a defender (keeps highest EV per damage type per PF2e RAW).
 */
function addPersistentDamage(target, formula, type, sourceUnit, { logLines, round }) {
  if (!isAlive(target)) return;
  if (hasImmunity(target.iwr, type)) return;
  const normType = String(type || "bleed").toLowerCase();
  const newEv = expectedDiceValue(formula);
  const existing = target.persistentDamage.find((p) => p.type === normType);
  if (existing) {
    if (newEv > expectedDiceValue(existing.formula)) {
      existing.formula = formula;
      existing.sourceUnit = sourceUnit;
    }
  } else {
    target.persistentDamage.push({ formula, type: normType, sourceUnit });
    if (logLines) {
      logLines.push(`R${round}: ${target.name} takes ${formula} persistent ${normType} damage`);
    }
  }
}

/**
 * Apply damage to a defender, handling temp HP, feat-gated Shield Block reaction, PC Dying/Wounded rules, and logging.
 */
function applyDamageToTarget(attacker, target, rawInstances, { isCrit = false, isPhysical = false, rng, options, logLines, round, label }) {
  const iwrRes = applyIWR(rawInstances, target.iwr);
  let finalDmg = iwrRes.total;
  let shieldNote = "";

  // Shield Block ONLY triggers if the combatant actually has Shield Block enabled/feated!
  if (
    finalDmg > 0 &&
    isPhysical &&
    target.tactics?.shieldBlock &&
    target.reactionAvailable &&
    target.shield?.raised &&
    !target.shield.broken &&
    finalDmg >= Math.max(4, Math.floor(target.shield.hardness * 0.6))
  ) {
    const sb = applyShieldBlock(finalDmg, target.shield, { mutate: true });
    target.reactionAvailable = false;
    finalDmg = sb.finalDamage;
    shieldNote = ` [Shield Block -${sb.blocked}${sb.brokenNow ? ", shield BROKEN!" : ""}]`;
  }

  if (finalDmg > 0 && target.tempHp > 0) {
    const absorbed = Math.min(target.tempHp, finalDmg);
    target.tempHp -= absorbed;
    finalDmg -= absorbed;
  }

  if (finalDmg > 0) {
    target.hp = Math.max(0, target.hp - finalDmg);
    if (attacker) attacker.damageDealt += finalDmg;
  }

  let koNote = "";
  if (target.hp <= 0 && !target.dead) {
    target.wasDowned = true;
    if (target.isPC && options.pcDyingRules) {
      if (!target.unconscious) {
        target.unconscious = true;
        target.dying = Math.min(4, (isCrit ? 2 : 1) + target.wounded);
        if (target.dying >= 4) {
          target.dead = true;
          koNote = " -> DEAD (Dying 4)!";
        } else {
          koNote = ` -> UNCONSCIOUS (Dying ${target.dying})`;
        }
      } else {
        target.dying = Math.min(4, target.dying + (isCrit ? 2 : 1));
        if (target.dying >= 4) {
          target.dead = true;
          koNote = " -> DEAD (Dying 4)!";
        } else {
          koNote = ` -> Dying ${target.dying}`;
        }
      }
    } else {
      target.dead = true;
      target.unconscious = true;
      koNote = " -> DEFEATED!";
    }
  }

  if (logLines) {
    const iwrTag =
      iwrRes.immuneCount > 0
        ? " (Immune)"
        : iwrRes.bonusWeakness > 0
          ? ` (+${iwrRes.bonusWeakness} weak)`
          : iwrRes.prevented > 0
            ? ` (-${iwrRes.prevented} res)`
            : "";
    logLines.push(
      `R${round}: ${label} -> ${finalDmg} dmg${iwrTag}${shieldNote} (${target.name} ${target.hp}/${target.maxHp} HP)${koNote}`
    );
  }

  return finalDmg;
}

/**
 * Apply healing to an ally (wakes up Dying PCs and increments Wounded by 1 per PF2e RAW).
 */
function applyHealingToTarget(healer, target, amount, { logLines, round, label }) {
  if (target.dead) return 0;
  const healAmt = Math.max(0, Math.floor(amount));
  if (healAmt <= 0) return 0;

  const before = target.hp;
  target.hp = Math.min(target.maxHp, target.hp + healAmt);
  const actual = target.hp - before;
  if (healer) healer.healingDone += actual;

  let wakeNote = "";
  if (target.unconscious && target.hp > 0) {
    target.unconscious = false;
    target.dying = 0;
    target.wounded = Math.min(3, target.wounded + 1);
    wakeNote = ` (Revived! Wounded ${target.wounded})`;
  }

  if (logLines) {
    logLines.push(`R${round}: ${label} heals ${target.name} for ${actual} HP (${target.hp}/${target.maxHp} HP)${wakeNote}`);
  }
  return actual;
}

/**
 * Execute a single Strike (separating instant damage from persistent damage per PF2e RAW).
 */
function executeStrike(
  attacker,
  strike,
  target,
  allUnits,
  { rng, options, logLines, round, mapStepOverride = null, mapPenaltyOverride = null, viciousExtraDice = 0, countTowardMap = true, tag = "" }
) {
  if (strike.hands === 2) {
    attacker.usedTwoHandedThisTurn = true;
  }

  const mapStep = mapStepOverride !== null ? mapStepOverride : attacker.attacksMadeThisTurn;
  const mapStepClamped = Math.min(2, Math.max(0, mapStep));
  const mapPenalty =
    mapPenaltyOverride !== null ? mapPenaltyOverride : mapStepClamped * (strike.agile ? 4 : 5);

  const flanked = !strike.isRanged && resolveFlankedOnRoll(attacker, target, allUnits, options, rng);
  const effAc = getEffectiveAC(target, { flanked });

  const dist = getDistance(attacker, target);
  let rangePenalty = 0;
  if (strike.isRanged && strike.rangeIncrement > 0 && dist > strike.rangeIncrement) {
    rangePenalty = Math.min(5, Math.floor((dist - 1) / strike.rangeIncrement)) * 2;
  }

  const backswingBonus = strike.backswing && attacker.lastAttackMissed ? 1 : 0;
  const sweepBonus = strike.sweep && attacker.lastTargetId && attacker.lastTargetId !== target.runtimeId ? 1 : 0;
  const runicBonus = attacker.runicWeaponRounds > 0 ? 1 : 0;

  const effAtk =
    strike.attackMod +
    attacker.atkOverride +
    attacker.statusAttackBonus -
    attacker.statusPenaltyAttack -
    attacker.frightened +
    runicBonus +
    backswingBonus +
    sweepBonus -
    mapPenalty -
    rangePenalty;

  const fortune = attacker.sureStrikeActive;
  attacker.sureStrikeActive = false;

  const check = rollCheck(effAtk, effAc, rng, { fortune });

  if (countTowardMap) {
    attacker.attacksMadeThisTurn += 1;
    attacker.lastAttackMissed = check.degree <= DEGREE.FAIL;
    attacker.lastTargetId = target.runtimeId;
  }
  if (strike.reload > 0) {
    attacker.needsReload.add(strike.id);
  }

  const labelPrefix = tag ? `${attacker.name} [${tag}: ${strike.name}]` : `${attacker.name} strikes ${target.name} (${strike.name})`;

  if (check.degree <= DEGREE.FAIL) {
    if (logLines) {
      logLines.push(
        `R${round}: ${labelPrefix} rolls ${check.d20}+${effAtk}=${check.total} vs AC ${effAc} (${DEGREE_LABELS[check.degree]})`
      );
    }
    return 0;
  }

  const isCrit = check.degree === DEGREE.CRIT_SUCCESS;
  const critImmune = hasImmunity(target.iwr, "critical-hits");
  const effectiveCrit = isCrit && !critImmune;

  const instances = buildStrikeInstances(attacker, strike, {
    flanked,
    viciousExtraDice,
    mapStep: mapStepClamped
  });

  const instantInstances = [];
  const persistentInstances = [];
  for (let idx = 0; idx < instances.length; idx++) {
    const inst = instances[idx];
    if (inst.category === "persistent") {
      persistentInstances.push(inst);
    } else {
      instantInstances.push({ inst, isPrimary: idx === 0 });
    }
  }

  const rolled = instantInstances.map(({ inst, isPrimary }) => ({
    ...inst,
    amount: rollDiceFormula(inst.formula, rng, {
      double: effectiveCrit,
      deadlyDie: isPrimary && effectiveCrit ? strike.deadlyDie : 0,
      deadlyDiceCount: strike.deadlyDiceCount || 1,
      fatalDie: isPrimary && effectiveCrit ? strike.fatalDie : 0,
      minResult: 1
    })
  }));

  const isPhysical = ["bludgeoning", "piercing", "slashing"].includes(instantInstances[0]?.inst?.type);
  const dealt = applyDamageToTarget(attacker, target, rolled, {
    isCrit: effectiveCrit,
    isPhysical,
    rng,
    options,
    logLines,
    round,
    label: `${labelPrefix} [${check.total} vs AC ${effAc}: ${DEGREE_LABELS[check.degree]}]`
  });

  for (const pInst of persistentInstances) {
    const pFormula = effectiveCrit ? doubleDiceFormulaString(pInst.formula) : pInst.formula;
    addPersistentDamage(target, pFormula, pInst.type, attacker, { logLines, round });
  }

  return dealt;
}

function triggerReactiveStrikes(provoker, allUnits, { rng, options, logLines, round, triggerReason }) {
  for (const foe of allUnits) {
    if (foe.side === provoker.side || !isActive(foe)) continue;
    if (!foe.reactionAvailable || !foe.tactics.reactiveStrike) continue;
    const meleeStrike = foe.strikes.find((s) => !s.isRanged);
    if (!meleeStrike) continue;
    if (getDistance(foe, provoker) > (meleeStrike.reach || 5)) continue;

    foe.reactionAvailable = false;
    executeStrike(foe, meleeStrike, provoker, allUnits, {
      rng,
      options,
      logLines,
      round,
      mapStepOverride: 0,
      countTowardMap: false,
      tag: `Reactive Strike on ${triggerReason}`
    });
    if (!isActive(provoker)) break;
  }
}

function prioritizeTargets(attacker, enemies, options) {
  if (options.targetPolicy === "spread") {
    return [...enemies].sort((a, b) => getDistance(attacker, a) - getDistance(attacker, b) || a.hp - b.hp);
  }
  return [...enemies].sort((a, b) => {
    const scoreA = (a.hp / Math.max(1, a.maxHp)) * 0.6 + (a.hp / 100) * 0.4 + getDistance(attacker, a) * 0.002;
    const scoreB = (b.hp / Math.max(1, b.maxHp)) * 0.6 + (b.hp / 100) * 0.4 + getDistance(attacker, b) * 0.002;
    return scoreA - scoreB;
  });
}

function pickOptimalCandidate(unit, allUnits, actionsLeft, round, options) {
  const livingEnemies = allUnits.filter((u) => u.side !== unit.side && isActive(u));
  if (livingEnemies.length === 0) return null;

  const prioritizedEnemies = prioritizeTargets(unit, livingEnemies, options);
  const primaryTarget = prioritizedEnemies[0];
  const livingAllies = allUnits.filter((u) => u.side === unit.side && isActive(u));
  const downedAllies = allUnits.filter((u) => u.side === unit.side && !u.dead && u.unconscious);

  const candidates = [];

  // 1. Rage activation (1A, once per fight)
  if (unit.tactics.rage && !unit.raging && actionsLeft >= 1 && unit.strikes.some((s) => !s.isRanged)) {
    candidates.push({
      kind: "rage",
      actionCost: 1,
      score: 18 + (unit.riders?.rageDamage || 2) * 3,
      label: "Rage"
    });
  }

  // 2. Emergency Healing (strictly gated by BOTH encounter allowHealing AND actor allowHealing)
  if (isHealingAllowed(unit, options)) {
    const injuredAllies = [...downedAllies, ...livingAllies.filter((a) => a.hp < a.maxHp * 0.55)].sort((a, b) => {
      if (a.unconscious !== b.unconscious) return a.unconscious ? -1 : 1;
      return a.hp / a.maxHp - b.hp / b.maxHp;
    });

    if (injuredAllies.length > 0) {
      // Battle Medicine (1A, 1/day per target + frequency cap)
      if (
        unit.tactics.battleMedicine &&
        unit.battleMedicineUsesRemaining > 0 &&
        typeof unit.skills.medicine === "number" &&
        actionsLeft >= 1
      ) {
        const bmPatient = injuredAllies.find((p) => !unit.battleMedicineTargets.has(p.runtimeId));
        if (bmPatient) {
          const strides = getStridesNeeded(unit, bmPatient.pos, 5);
          if (strides + 1 <= actionsLeft) {
            const urgencyMult = bmPatient.unconscious ? 3.5 : bmPatient.hp < bmPatient.maxHp * 0.3 ? 1.8 : 1.0;
            const dc = unit.level >= 7 ? 20 : 15;
            const probs = computeDegreeProbabilities(unit.skills.medicine, dc);
            const baseHeal = dc === 20 ? 19 : 9;
            const evHeal = probs[DEGREE.SUCCESS] * baseHeal + probs[DEGREE.CRIT_SUCCESS] * (baseHeal + 9);
            candidates.push({
              kind: "battle-medicine",
              actionCost: strides + 1,
              strides,
              target: bmPatient,
              dc,
              score: (evHeal * urgencyMult) / (strides + 1),
              label: "Battle Medicine"
            });
          }
        }
      }

      // Healing spells
      const patient = injuredAllies[0];
      const urgencyMult = patient.unconscious ? 3.5 : patient.hp < patient.maxHp * 0.3 ? 1.8 : 1.0;
      for (const sp of unit.spells) {
        if (sp.role !== "heal" || !canCastSpell(unit, sp)) continue;
        const strides = getStridesNeeded(unit, patient.pos, sp.rangeFt || 30);
        const totalCost = strides + sp.actionCost;
        if (totalCost > actionsLeft) continue;
        const evHeal = Math.min(patient.maxHp - patient.hp + (patient.unconscious ? 15 : 0), expectedDiceValue(sp.healFormula));
        candidates.push({
          kind: "spell-heal",
          actionCost: totalCost,
          strides,
          spell: sp,
          target: patient,
          score: (evHeal * urgencyMult) / totalCost,
          label: sp.name
        });
      }
    }
  }

  // 3. Buff & Debuff Spells
  const conservePenalty = unit.spellMode === "conserve" ? 0.55 : 1.0;
  for (const sp of unit.spells) {
    if ((sp.role !== "buff" && sp.role !== "debuff") || !canCastSpell(unit, sp)) continue;
    if (sp.actionCost > actionsLeft) continue;
    const slotMult = sp.isCantrip || sp.isFocus ? 1.0 : conservePenalty;

    if (sp.role === "buff") {
      if (sp.effectKey === "courageous-anthem" && unit.statusAttackBonus < 1) {
        candidates.push({
          kind: "spell-buff",
          actionCost: sp.actionCost,
          spell: sp,
          target: unit,
          score: (livingAllies.length * 4.5 * slotMult) / sp.actionCost,
          label: sp.name
        });
      } else if (sp.effectKey === "bless" && unit.statusAttackBonus < 1 && round <= 2) {
        candidates.push({
          kind: "spell-buff",
          actionCost: sp.actionCost,
          spell: sp,
          target: unit,
          score: (livingAllies.length * 4.0 * slotMult) / sp.actionCost,
          label: sp.name
        });
      } else if (sp.effectKey === "haste" && round <= 2) {
        const bestAlly = livingAllies.find((a) => !a.quickened && a.strikes.length > 0);
        if (bestAlly) {
          candidates.push({
            kind: "spell-buff",
            actionCost: sp.actionCost,
            spell: sp,
            target: bestAlly,
            score: (18 * slotMult) / sp.actionCost,
            label: sp.name
          });
        }
      } else if (sp.effectKey === "heroism" && round <= 2) {
        const bestAlly = livingAllies.find((a) => a.statusAttackBonus < 1 && a.strikes.length > 0);
        if (bestAlly) {
          candidates.push({
            kind: "spell-buff",
            actionCost: sp.actionCost,
            spell: sp,
            target: bestAlly,
            score: (15 * slotMult) / sp.actionCost,
            label: sp.name
          });
        }
      } else if (sp.effectKey === "runic-weapon" && round <= 2) {
        const bestAlly = livingAllies.find((a) => a.runicWeaponRounds <= 0 && a.strikes.some((s) => (s.strikingDice || 1) < 2));
        if (bestAlly) {
          candidates.push({
            kind: "spell-buff",
            actionCost: sp.actionCost,
            spell: sp,
            target: bestAlly,
            score: (20 * slotMult) / sp.actionCost,
            label: sp.name
          });
        }
      } else if (sp.effectKey === "sure-strike" && !unit.sureStrikeActive && actionsLeft >= 2) {
        candidates.push({
          kind: "spell-buff",
          actionCost: 1,
          spell: sp,
          target: unit,
          score: 8.5 * slotMult,
          label: sp.name
        });
      } else if (sp.effectKey === "shield-cantrip" && !unit.shieldCantripRaised && !unit.shield?.raised) {
        candidates.push({
          kind: "spell-buff",
          actionCost: 1,
          spell: sp,
          target: unit,
          score: 3.5,
          label: sp.name
        });
      }
    } else if (sp.role === "debuff" && round <= 3) {
      const debuffTarget = [...livingEnemies].sort((a, b) => b.level - a.level || b.hp - a.hp)[0];
      if (!debuffTarget) continue;
      if (sp.effectKey === "slow" && debuffTarget.slowed > 0) continue;
      if (sp.effectKey === "fear" && debuffTarget.frightened >= 2) continue;
      if (sp.effectKey === "synesthesia" && debuffTarget.clumsy >= 3) continue;

      const strides = getStridesNeeded(unit, debuffTarget.pos, sp.rangeFt || 30);
      const totalCost = strides + sp.actionCost;
      if (totalCost > actionsLeft) continue;

      const dc = getEffectiveSpellDC(unit, sp.entryId);
      const saveMod = sp.save ? getEffectiveSave(debuffTarget, sp.save) : 0;
      const probs = sp.save ? computeDegreeProbabilities(saveMod, dc) : [0, 1, 0, 0];
      const failWeight = probs[DEGREE.CRIT_FAIL] * 2.0 + probs[DEGREE.FAIL] * 1.2 + probs[DEGREE.SUCCESS] * 0.35;
      const targetsCount = sp.maxTargets > 1 ? Math.min(livingEnemies.length, sp.maxTargets) : 1;
      const baseValue = sp.effectKey === "slow" ? 22 : sp.effectKey === "synesthesia" ? 24 : 15;
      candidates.push({
        kind: "spell-debuff",
        actionCost: totalCost,
        strides,
        spell: sp,
        target: debuffTarget,
        score: (baseValue * failWeight * Math.min(2.2, 1 + (targetsCount - 1) * 0.4) * slotMult) / totalCost,
        label: sp.name
      });
    }
  }

  // 4. Monster Special Abilities (Breath Weapons, Trample, etc.) respecting uses-per-X & recharge dice
  if (unit.tactics.breathWeapon && unit.specialAbilities.length > 0) {
    for (const ab of unit.specialAbilities) {
      const abId = ab.id || ab.name;
      if ((unit.abilityCooldown[abId] ?? 0) > 0) continue;
      if ((unit.abilityUsesRemaining[abId] ?? 0) <= 0) continue;
      if (ab.actionCost > actionsLeft) continue;

      const targets = estimateSpellTargets({ maxTargets: ab.maxTargets || 3, areaSize: ab.areaSize || 30 }, prioritizedEnemies, options);
      let totalEv = 0;
      for (const t of targets) {
        const probs = computeDegreeProbabilities(getEffectiveSave(t, ab.save), ab.dc);
        const baseEv = applyIWR([{ amount: expectedDiceValue(ab.formula), type: ab.damageType }], t.iwr).total;
        const succMult = ab.basicSave !== false ? 0.5 : 0;
        totalEv += probs[DEGREE.CRIT_FAIL] * baseEv * 2 + probs[DEGREE.FAIL] * baseEv + probs[DEGREE.SUCCESS] * baseEv * succMult;
      }
      if (totalEv > 0) {
        candidates.push({
          kind: "special-ability",
          actionCost: ab.actionCost,
          ability: ab,
          targets,
          score: totalEv / ab.actionCost,
          label: ab.name
        });
      }
    }
  }

  // 5. Damage Spells
  for (const sp of unit.spells) {
    if (!["damage-attack", "damage-save", "auto-hit"].includes(sp.role)) continue;
    if (!canCastSpell(unit, sp)) continue;

    const effectiveActions = sp.scalableActions ? Math.min(actionsLeft, sp.actionCost) : sp.actionCost;
    if (effectiveActions <= 0 || effectiveActions > actionsLeft) continue;

    const strides = getStridesNeeded(unit, primaryTarget.pos, sp.rangeFt || 30);
    const totalCost = strides + effectiveActions;
    if (totalCost > actionsLeft) continue;

    const slotMult = sp.isCantrip || sp.isFocus ? 1.0 : conservePenalty;
    let totalEv = 0;

    if (sp.role === "auto-hit") {
      const perActEv = expectedDiceValue(sp.damageInstances[0]?.formula || "1d4+1");
      const rawInst = [{ ...sp.damageInstances[0], amount: perActEv * effectiveActions }];
      totalEv = applyIWR(rawInst, primaryTarget.iwr).total;
    } else if (sp.role === "damage-attack") {
      const effAtk = getEffectiveSpellAttack(unit, sp.entryId, unit.attacksMadeThisTurn);
      const effAc = getEffectiveAC(primaryTarget, { flanked: false });
      const probs = computeDegreeProbabilities(effAtk, effAc);
      const hitInsts = sp.damageInstances.map((d) => ({ ...d, amount: expectedDiceValue(d.formula) }));
      const evHit = applyIWR(hitInsts, primaryTarget.iwr).total;
      totalEv = probs[DEGREE.SUCCESS] * evHit + probs[DEGREE.CRIT_SUCCESS] * evHit * 2;
    } else if (sp.role === "damage-save") {
      const targets = estimateSpellTargets(sp, prioritizedEnemies, options);
      const dc = getEffectiveSpellDC(unit, sp.entryId);
      for (const t of targets) {
        const probs = computeDegreeProbabilities(getEffectiveSave(t, sp.save), dc);
        const hitInsts = sp.damageInstances.map((d) => ({ ...d, amount: expectedDiceValue(d.formula) }));
        const evFail = applyIWR(hitInsts, t.iwr).total;
        const succMult = sp.basicSave !== false ? 0.5 : 0;
        totalEv +=
          probs[DEGREE.CRIT_FAIL] * evFail * 2 +
          probs[DEGREE.FAIL] * evFail +
          probs[DEGREE.SUCCESS] * evFail * succMult;
      }
    }

    if (totalEv > 0) {
      candidates.push({
        kind: "spell-damage",
        actionCost: totalCost,
        castActions: effectiveActions,
        strides,
        spell: sp,
        target: primaryTarget,
        score: (totalEv * slotMult) / totalCost,
        label: sp.name
      });
    }
  }

  // 6. Weapon Strikes & Martial Activities (respecting 2H vs Raised Shield hand conflict)
  for (const strike of unit.strikes) {
    if (strike.hands === 2 && unit.shield?.raised) continue;
    const reqRange = strike.isRanged ? Math.max(30, strike.rangeIncrement) : (strike.reach || 5);
    const strides = getStridesNeeded(unit, primaryTarget.pos, reqRange);
    const reloadActions = unit.needsReload.has(strike.id) ? strike.reload : 0;
    const totalCost = strides + reloadActions + 1;

    if (totalCost <= actionsLeft) {
      const origPos = unit.pos;
      if (strides > 0) moveToward(unit, primaryTarget.pos, reqRange, strides);
      const ev = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn });
      unit.pos = origPos;

      if (ev > 0) {
        candidates.push({
          kind: "strike",
          actionCost: totalCost,
          strides,
          reloadActions,
          strike,
          target: primaryTarget,
          score: ev / totalCost,
          label: strike.name
        });
      }

      if (
        unit.tactics.flurryOfBlows &&
        !unit.flurryUsedThisTurn &&
        !strike.isRanged &&
        (strike.agile || strike.traits.includes("unarmed"))
      ) {
        const origPos2 = unit.pos;
        if (strides > 0) moveToward(unit, primaryTarget.pos, reqRange, strides);
        const ev1 = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn });
        const ev2 = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn + 1 });
        unit.pos = origPos2;
        candidates.push({
          kind: "flurry",
          actionCost: totalCost,
          strides,
          strike,
          target: primaryTarget,
          score: (ev1 + ev2) / totalCost,
          label: `Flurry (${strike.name})`
        });
      }

      if (unit.tactics.viciousSwing && !strike.isRanged && strides + 2 <= actionsLeft && unit.attacksMadeThisTurn === 0) {
        const extraDice = unit.level >= 10 ? 2 : 1;
        const origPos3 = unit.pos;
        if (strides > 0) moveToward(unit, primaryTarget.pos, reqRange, strides);
        const evVs = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, { mapStep: 0, viciousExtraDice: extraDice });
        unit.pos = origPos3;
        candidates.push({
          kind: "vicious-swing",
          actionCost: strides + 2,
          strides,
          strike,
          extraDice,
          target: primaryTarget,
          score: evVs / (strides + 2),
          label: `Vicious Swing (${strike.name})`
        });
      }
    }
  }

  if (unit.tactics.doubleSlice && unit.attacksMadeThisTurn === 0) {
    const meleeStrikes = unit.strikes.filter((s) => !s.isRanged && s.hands !== 2);
    if (meleeStrikes.length >= 1) {
      const s1 = meleeStrikes[0];
      const s2 = meleeStrikes[1] || meleeStrikes[0];
      const strides = getStridesNeeded(unit, primaryTarget.pos, Math.min(s1.reach || 5, s2.reach || 5));
      if (strides + 2 <= actionsLeft) {
        const origPos = unit.pos;
        if (strides > 0) moveToward(unit, primaryTarget.pos, s1.reach || 5, strides);
        const ev1 = estimateStrikeEV(unit, s1, primaryTarget, allUnits, options, { mapOverridePenalty: 0 });
        const ev2 = estimateStrikeEV(unit, s2, primaryTarget, allUnits, options, { mapOverridePenalty: s2.agile ? 0 : 2 });
        unit.pos = origPos;
        candidates.push({
          kind: "double-slice",
          actionCost: strides + 2,
          strides,
          strike1: s1,
          strike2: s2,
          target: primaryTarget,
          score: (ev1 + ev2) / (strides + 2),
          label: "Double Slice"
        });
      }
    }
  }

  // 7. Raise Shield (1A, disallowed if already swung a 2-handed weapon this turn)
  if (
    unit.tactics.raiseShield &&
    !unit.usedTwoHandedThisTurn &&
    unit.shield &&
    !unit.shield.raised &&
    !unit.shield.broken &&
    actionsLeft >= 1
  ) {
    const defensiveScore = unit.attacksMadeThisTurn >= 2 ? 7.5 : unit.hp < unit.maxHp * 0.6 ? 6.5 : 4.5;
    candidates.push({
      kind: "raise-shield",
      actionCost: 1,
      score: defensiveScore,
      label: "Raise Shield"
    });
  }

  // 8. Demoralize (1A)
  if (
    unit.tactics.demoralize &&
    typeof unit.skills.intimidation === "number" &&
    actionsLeft >= 1
  ) {
    const demoTarget = prioritizedEnemies.find(
      (e) =>
        !e.demoralizedBy.has(unit.runtimeId) &&
        e.frightened < 2 &&
        getDistance(unit, e) <= 30 &&
        !hasImmunity(e.iwr, "mental") &&
        !hasImmunity(e.iwr, "emotion") &&
        !hasImmunity(e.iwr, "fear")
    );
    if (demoTarget) {
      const willDc = 10 + getEffectiveSave(demoTarget, "will");
      const probs = computeDegreeProbabilities(unit.skills.intimidation - unit.frightened, willDc);
      const evScore = probs[DEGREE.SUCCESS] * 6 + probs[DEGREE.CRIT_SUCCESS] * 11;
      candidates.push({
        kind: "demoralize",
        actionCost: 1,
        target: demoTarget,
        willDc,
        score: evScore,
        label: "Demoralize"
      });
    }
  }

  // 9. Stride closer if melee fighter couldn't reach
  if (candidates.length === 0 && actionsLeft >= 1) {
    const nearest = [...livingEnemies].sort((a, b) => getDistance(unit, a) - getDistance(unit, b))[0];
    if (nearest && getDistance(unit, nearest) > 5) {
      candidates.push({
        kind: "stride",
        actionCost: 1,
        target: nearest,
        score: 1,
        label: "Stride"
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}

function executeCandidate(unit, cand, allUnits, { rng, options, logLines, round }) {
  unit.actionsSpent += cand.actionCost;
  unit.actionCounts[cand.label] = (unit.actionCounts[cand.label] || 0) + 1;

  if (cand.strides > 0 && cand.target) {
    const reqRange =
      cand.kind === "spell-damage" || cand.kind === "spell-heal" || cand.kind === "spell-debuff"
        ? (cand.spell?.rangeFt || 30)
        : cand.kind === "battle-medicine"
          ? 5
          : cand.strike?.isRanged
            ? Math.max(30, cand.strike.rangeIncrement)
            : (cand.strike?.reach || 5);
    moveToward(unit, cand.target.pos, reqRange, cand.strides);
    if (logLines) logLines.push(`R${round}: ${unit.name} Strides (${cand.strides}A) toward ${cand.target.name}`);
  }

  if (cand.reloadActions > 0 && cand.strike) {
    unit.needsReload.delete(cand.strike.id);
  }

  switch (cand.kind) {
    case "rage": {
      unit.raging = true;
      unit.tempHp = Math.max(unit.tempHp, Math.max(2, unit.level));
      if (logLines) logLines.push(`R${round}: ${unit.name} enters Rage (+${unit.riders?.rageDamage || 2} melee dmg, -1 AC, +${unit.tempHp} temp HP)`);
      break;
    }

    case "raise-shield": {
      if (unit.shield && !unit.shield.broken) {
        unit.shield.raised = true;
        if (logLines) logLines.push(`R${round}: ${unit.name} Raises ${unit.shield.name} (+${unit.shield.acBonus} AC)`);
      }
      break;
    }

    case "stride": {
      const distBefore = getDistance(unit, cand.target);
      moveToward(unit, cand.target.pos, 5, 1);
      if (logLines) logLines.push(`R${round}: ${unit.name} Strides toward ${cand.target.name} (${distBefore}ft -> ${getDistance(unit, cand.target)}ft)`);
      break;
    }

    case "demoralize": {
      cand.target.demoralizedBy.add(unit.runtimeId);
      const chk = rollCheck(unit.skills.intimidation - unit.frightened, cand.willDc, rng);
      if (chk.degree === DEGREE.CRIT_SUCCESS) {
        cand.target.frightened = Math.max(cand.target.frightened, 2);
      } else if (chk.degree === DEGREE.SUCCESS) {
        cand.target.frightened = Math.max(cand.target.frightened, 1);
      }
      if (logLines) {
        logLines.push(
          `R${round}: ${unit.name} Demoralizes ${cand.target.name} (${chk.total} vs Will DC ${cand.willDc}: ${DEGREE_LABELS[chk.degree]}${chk.degree >= DEGREE.SUCCESS ? `, Frightened ${cand.target.frightened}` : ""})`
        );
      }
      break;
    }

    case "battle-medicine": {
      unit.battleMedicineTargets.add(cand.target.runtimeId);
      if (Number.isFinite(unit.battleMedicineUsesRemaining)) {
        unit.battleMedicineUsesRemaining = Math.max(0, unit.battleMedicineUsesRemaining - 1);
      }
      const chk = rollCheck(unit.skills.medicine, cand.dc, rng);
      let amt = 0;
      if (chk.degree === DEGREE.CRIT_SUCCESS) amt = rollDiceFormula(cand.dc === 20 ? "4d8+10" : "4d8", rng);
      else if (chk.degree === DEGREE.SUCCESS) amt = rollDiceFormula(cand.dc === 20 ? "2d8+10" : "2d8", rng);
      if (amt > 0) {
        applyHealingToTarget(unit, cand.target, amt, { logLines, round, label: `${unit.name} [Battle Medicine]` });
      } else if (logLines) {
        logLines.push(`R${round}: ${unit.name} attempts Battle Medicine on ${cand.target.name} (${DEGREE_LABELS[chk.degree]})`);
      }
      break;
    }

    case "strike": {
      executeStrike(unit, cand.strike, cand.target, allUnits, { rng, options, logLines, round });
      break;
    }

    case "flurry": {
      unit.flurryUsedThisTurn = true;
      executeStrike(unit, cand.strike, cand.target, allUnits, { rng, options, logLines, round, tag: "Flurry #1" });
      const secondTarget = isActive(cand.target)
        ? cand.target
        : allUnits.find((u) => u.side !== unit.side && isActive(u) && getDistance(unit, u) <= (cand.strike.reach || 5));
      if (secondTarget) {
        executeStrike(unit, cand.strike, secondTarget, allUnits, { rng, options, logLines, round, tag: "Flurry #2" });
      }
      break;
    }

    case "vicious-swing": {
      executeStrike(unit, cand.strike, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        viciousExtraDice: cand.extraDice,
        tag: "Vicious Swing"
      });
      unit.attacksMadeThisTurn += 1;
      break;
    }

    case "double-slice": {
      executeStrike(unit, cand.strike1, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        mapPenaltyOverride: 0,
        tag: "Double Slice #1"
      });
      if (isActive(cand.target)) {
        executeStrike(unit, cand.strike2, cand.target, allUnits, {
          rng,
          options,
          logLines,
          round,
          mapPenaltyOverride: cand.strike2.agile ? 0 : 2,
          tag: "Double Slice #2"
        });
      }
      break;
    }

    case "special-ability": {
      const ab = cand.ability;
      const abId = ab.id || ab.name;
      if (Number.isFinite(unit.abilityUsesRemaining[abId])) {
        unit.abilityUsesRemaining[abId] = Math.max(0, unit.abilityUsesRemaining[abId] - 1);
      }
      if (ab.rechargeDice) {
        unit.abilityCooldown[abId] = Math.max(1, rollDiceFormula(ab.rechargeDice, rng, { minResult: 1 }));
      } else if (ab.rechargeRounds > 0) {
        unit.abilityCooldown[abId] = ab.rechargeRounds;
      }

      for (const t of cand.targets) {
        if (!isActive(t)) continue;
        const chk = rollCheck(getEffectiveSave(t, ab.save), ab.dc, rng);
        if (chk.degree === DEGREE.CRIT_SUCCESS || (chk.degree === DEGREE.SUCCESS && ab.basicSave === false)) {
          if (logLines) logLines.push(`R${round}: ${unit.name} [${ab.name}] -> ${t.name} saves (${DEGREE_LABELS[chk.degree]})`);
          continue;
        }
        const amt = rollDiceFormula(ab.formula, rng, {
          double: chk.degree === DEGREE.CRIT_FAIL,
          half: chk.degree === DEGREE.SUCCESS && ab.basicSave !== false,
          minResult: 1
        });
        applyDamageToTarget(unit, t, [{ amount: amt, type: ab.damageType, isArea: true, traits: ["area-damage"] }], {
          isCrit: chk.degree === DEGREE.CRIT_FAIL,
          isPhysical: false,
          rng,
          options,
          logLines,
          round,
          label: `${unit.name} [${ab.name}, ${t.name} ${DEGREE_LABELS[chk.degree]}]`
        });
      }
      break;
    }

    case "spell-heal": {
      consumeSpellResource(unit, cand.spell);
      triggerReactiveStrikes(unit, allUnits, { rng, options, logLines, round, triggerReason: cand.spell.name });
      if (!isActive(unit)) break;
      const amt = rollDiceFormula(cand.spell.healFormula, rng, { minResult: 1 });
      applyHealingToTarget(unit, cand.target, amt, { logLines, round, label: `${unit.name} casts ${cand.spell.name}` });
      break;
    }

    case "spell-buff": {
      consumeSpellResource(unit, cand.spell);
      if (cand.spell.actionCost >= 2) {
        triggerReactiveStrikes(unit, allUnits, { rng, options, logLines, round, triggerReason: cand.spell.name });
        if (!isActive(unit)) break;
      }
      const allies = allUnits.filter((u) => u.side === unit.side && isActive(u));
      if (cand.spell.effectKey === "courageous-anthem") {
        for (const a of allies) {
          a.statusAttackBonus = Math.max(a.statusAttackBonus, 1);
          a.statusAttackRounds = Math.max(a.statusAttackRounds, 1);
          a.statusDamageBonus = Math.max(a.statusDamageBonus, 1);
          a.statusDamageRounds = Math.max(a.statusDamageRounds, 1);
        }
      } else if (cand.spell.effectKey === "bless") {
        for (const a of allies) {
          a.statusAttackBonus = Math.max(a.statusAttackBonus, 1);
          a.statusAttackRounds = Math.max(a.statusAttackRounds, 10);
        }
      } else if (cand.spell.effectKey === "haste") {
        cand.target.quickened = true;
        cand.target.quickenedRounds = 10;
      } else if (cand.spell.effectKey === "heroism") {
        const bonus = cand.spell.castRank >= 9 ? 3 : cand.spell.castRank >= 6 ? 2 : 1;
        cand.target.statusAttackBonus = Math.max(cand.target.statusAttackBonus, bonus);
        cand.target.statusAttackRounds = Math.max(cand.target.statusAttackRounds, 10);
        cand.target.statusSaveBonus = Math.max(cand.target.statusSaveBonus, bonus);
        cand.target.statusSaveRounds = Math.max(cand.target.statusSaveRounds, 10);
      } else if (cand.spell.effectKey === "runic-weapon") {
        cand.target.runicWeaponRounds = 10;
      } else if (cand.spell.effectKey === "sure-strike") {
        unit.sureStrikeActive = true;
      } else if (cand.spell.effectKey === "shield-cantrip") {
        unit.shieldCantripRaised = true;
      }
      if (logLines) logLines.push(`R${round}: ${unit.name} casts ${cand.spell.name} on ${cand.spell.partyWide ? "allies" : cand.target.name}`);
      break;
    }

    case "spell-debuff": {
      consumeSpellResource(unit, cand.spell);
      triggerReactiveStrikes(unit, allUnits, { rng, options, logLines, round, triggerReason: cand.spell.name });
      if (!isActive(unit)) break;
      const enemies = prioritizeTargets(unit, allUnits.filter((u) => u.side !== unit.side && isActive(u)), options);
      const targets = cand.spell.maxTargets > 1 ? enemies.slice(0, cand.spell.maxTargets) : [cand.target];
      const dc = getEffectiveSpellDC(unit, cand.spell.entryId);
      for (const t of targets) {
        if (!isActive(t)) continue;
        if (cand.spell.effectKey === "dirge-of-doom") {
          t.frightened = Math.max(t.frightened, 1);
          continue;
        }
        const chk = rollCheck(getEffectiveSave(t, cand.spell.save), dc, rng);
        if (cand.spell.effectKey === "fear") {
          if (chk.degree === DEGREE.CRIT_FAIL) t.frightened = Math.max(t.frightened, 3);
          else if (chk.degree === DEGREE.FAIL) t.frightened = Math.max(t.frightened, 2);
          else if (chk.degree === DEGREE.SUCCESS) t.frightened = Math.max(t.frightened, 1);
        } else if (cand.spell.effectKey === "slow") {
          if (chk.degree === DEGREE.CRIT_FAIL) {
            t.slowed = Math.max(t.slowed, 2);
            t.slowedRounds = 10;
          } else if (chk.degree === DEGREE.FAIL) {
            t.slowed = Math.max(t.slowed, 1);
            t.slowedRounds = 10;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.slowed = Math.max(t.slowed, 1);
            t.slowedRounds = Math.max(t.slowedRounds, 1);
          }
        } else if (cand.spell.effectKey === "synesthesia") {
          if (chk.degree <= DEGREE.FAIL) {
            t.clumsy = Math.max(t.clumsy, 3);
            t.clumsyRounds = 10;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.clumsy = Math.max(t.clumsy, 3);
            t.clumsyRounds = Math.max(t.clumsyRounds, 1);
          }
        } else if (cand.spell.effectKey === "bane" && chk.degree <= DEGREE.FAIL) {
          t.statusPenaltyAttack = Math.max(t.statusPenaltyAttack, 1);
          t.statusPenaltyRounds = 10;
        }
        if (logLines) {
          logLines.push(`R${round}: ${unit.name} casts ${cand.spell.name} on ${t.name} (${chk.total} vs DC ${dc}: ${DEGREE_LABELS[chk.degree]})`);
        }
      }
      break;
    }

    case "spell-damage": {
      const sp = cand.spell;
      consumeSpellResource(unit, sp);
      triggerReactiveStrikes(unit, allUnits, { rng, options, logLines, round, triggerReason: sp.name });
      if (!isActive(unit)) break;

      if (sp.role === "auto-hit") {
        const shards = cand.castActions || sp.actionCost;
        let total = 0;
        for (let i = 0; i < shards; i++) {
          total += rollDiceFormula(sp.damageInstances[0]?.formula || "1d4+1", rng, { minResult: 1 });
        }
        applyDamageToTarget(
          unit,
          cand.target,
          [{ ...sp.damageInstances[0], amount: total }],
          { isCrit: false, isPhysical: false, rng, options, logLines, round, label: `${unit.name} casts ${sp.name} (${shards}A)` }
        );
      } else if (sp.role === "damage-attack") {
        const effAtk = getEffectiveSpellAttack(unit, sp.entryId, unit.attacksMadeThisTurn);
        const effAc = getEffectiveAC(cand.target, { flanked: false });
        const fortune = unit.sureStrikeActive;
        unit.sureStrikeActive = false;
        const chk = rollCheck(effAtk, effAc, rng, { fortune });
        unit.attacksMadeThisTurn += 1;
        if (chk.degree <= DEGREE.FAIL) {
          if (logLines) logLines.push(`R${round}: ${unit.name} casts ${sp.name} at ${cand.target.name} (${chk.total} vs AC ${effAc}: ${DEGREE_LABELS[chk.degree]})`);
        } else {
          const isCrit = chk.degree === DEGREE.CRIT_SUCCESS && !hasImmunity(cand.target.iwr, "critical-hits");
          const instant = sp.damageInstances.filter((d) => d.category !== "persistent");
          const persist = sp.damageInstances.filter((d) => d.category === "persistent");
          const rolled = instant.map((d) => ({
            ...d,
            amount: rollDiceFormula(d.formula, rng, { double: isCrit, minResult: 1 })
          }));
          if (rolled.length > 0) {
            applyDamageToTarget(unit, cand.target, rolled, {
              isCrit,
              isPhysical: false,
              rng,
              options,
              logLines,
              round,
              label: `${unit.name} casts ${sp.name} [${chk.total} vs AC ${effAc}: ${DEGREE_LABELS[chk.degree]}]`
            });
          }
          for (const p of persist) {
            addPersistentDamage(cand.target, isCrit ? doubleDiceFormulaString(p.formula) : p.formula, p.type, unit, { logLines, round });
          }
        }
      } else if (sp.role === "damage-save") {
        const enemies = prioritizeTargets(unit, allUnits.filter((u) => u.side !== unit.side && isActive(u)), options);
        const targets = estimateSpellTargets(sp, enemies, options);
        const dc = getEffectiveSpellDC(unit, sp.entryId);
        for (const t of targets) {
          if (!isActive(t)) continue;
          const chk = rollCheck(getEffectiveSave(t, sp.save), dc, rng);
          if (chk.degree === DEGREE.CRIT_SUCCESS || (chk.degree === DEGREE.SUCCESS && sp.basicSave === false)) {
            if (logLines) logLines.push(`R${round}: ${unit.name} casts ${sp.name} -> ${t.name} saves (${DEGREE_LABELS[chk.degree]})`);
            continue;
          }
          const isCritFail = chk.degree === DEGREE.CRIT_FAIL;
          const isHalf = chk.degree === DEGREE.SUCCESS && sp.basicSave !== false;
          const instant = sp.damageInstances.filter((d) => d.category !== "persistent");
          const persist = sp.damageInstances.filter((d) => d.category === "persistent");
          const rolled = instant.map((d) => ({
            ...d,
            amount: rollDiceFormula(d.formula, rng, { double: isCritFail, half: isHalf, minResult: 1 })
          }));
          if (rolled.length > 0) {
            applyDamageToTarget(unit, t, rolled, {
              isCrit: isCritFail,
              isPhysical: false,
              rng,
              options,
              logLines,
              round,
              label: `${unit.name} casts ${sp.name} [${t.name} ${sp.save} ${chk.total} vs DC ${dc}: ${DEGREE_LABELS[chk.degree]}]`
            });
          }
          if (!isHalf) {
            for (const p of persist) {
              addPersistentDamage(t, isCritFail ? doubleDiceFormulaString(p.formula) : p.formula, p.type, unit, { logLines, round });
            }
          }
        }
      }
      break;
    }
  }
}

function tickEndOfTurn(unit, { rng, options, logLines, round }) {
  if (unit.frightened > 0) unit.frightened = Math.max(0, unit.frightened - 1);

  for (const abId of Object.keys(unit.abilityCooldown)) {
    if (unit.abilityCooldown[abId] > 0) unit.abilityCooldown[abId] -= 1;
  }

  if (unit.clumsyRounds > 0) {
    unit.clumsyRounds -= 1;
    if (unit.clumsyRounds === 0) unit.clumsy = 0;
  }
  if (unit.slowedRounds > 0) {
    unit.slowedRounds -= 1;
    if (unit.slowedRounds === 0) unit.slowed = 0;
  }
  if (unit.quickenedRounds > 0) {
    unit.quickenedRounds -= 1;
    if (unit.quickenedRounds === 0) unit.quickened = false;
  }
  if (unit.runicWeaponRounds > 0) unit.runicWeaponRounds -= 1;
  if (unit.statusAttackRounds > 0) {
    unit.statusAttackRounds -= 1;
    if (unit.statusAttackRounds === 0) unit.statusAttackBonus = 0;
  }
  if (unit.statusDamageRounds > 0) {
    unit.statusDamageRounds -= 1;
    if (unit.statusDamageRounds === 0) unit.statusDamageBonus = 0;
  }
  if (unit.statusSaveRounds > 0) {
    unit.statusSaveRounds -= 1;
    if (unit.statusSaveRounds === 0) unit.statusSaveBonus = 0;
  }
  if (unit.statusPenaltyRounds > 0) {
    unit.statusPenaltyRounds -= 1;
    if (unit.statusPenaltyRounds === 0) unit.statusPenaltyAttack = 0;
  }

  if (unit.persistentDamage.length > 0 && isAlive(unit)) {
    const remaining = [];
    for (const pd of unit.persistentDamage) {
      const amt = rollDiceFormula(pd.formula, rng, { minResult: 1 });
      applyDamageToTarget(pd.sourceUnit || null, unit, [{ amount: amt, type: pd.type, category: "persistent" }], {
        isCrit: false,
        isPhysical: false,
        rng,
        options,
        logLines,
        round,
        label: `Persistent ${pd.type}`
      });
      if (rollDie(20, rng) < 15) remaining.push(pd);
    }
    unit.persistentDamage = remaining;
  }
}

export function runSingleTrial(partyEntries, enemyEntries, options = {}, { rng = createRng(), recordLog = false } = {}) {
  const maxRounds = clamp(Math.round(Number(options.maxRounds ?? 25)), 5, 100);
  const partyUnits = instantiateSide(partyEntries, "party", options);
  const enemyUnits = instantiateSide(enemyEntries, "enemy", options);
  const allUnits = [...partyUnits, ...enemyUnits];

  const logLines = recordLog ? [] : null;

  for (const u of allUnits) {
    u.initiative = rollDie(20, rng) + u.initiativeMod;
  }
  allUnits.sort((a, b) => {
    if (b.initiative !== a.initiative) return b.initiative - a.initiative;
    if (a.side !== b.side) return a.side === "enemy" ? -1 : 1;
    return b.initiativeMod - a.initiativeMod;
  });

  if (logLines) {
    logLines.push(`Initiative: ${allUnits.map((u) => `${u.name} (${u.initiative})`).join(", ")}`);
  }

  let winner = "draw";
  let roundsCompleted = 0;

  for (let round = 1; round <= maxRounds; round++) {
    roundsCompleted = round;
    for (const unit of allUnits) {
      if (unit.dead) continue;

      const partyActive = partyUnits.some(isActive);
      const enemyActive = enemyUnits.some(isActive);
      if (!partyActive || !enemyActive) {
        winner = partyActive ? "party" : enemyActive ? "enemy" : "draw";
        break;
      }

      if (unit.shield) unit.shield.raised = false;
      unit.shieldCantripRaised = false;
      unit.reactionAvailable = true;
      unit.attacksMadeThisTurn = 0;
      unit.lastAttackMissed = false;
      unit.flurryUsedThisTurn = false;
      unit.usedTwoHandedThisTurn = false;
      unit.spellUsesThisTurn = {};

      if (unit.unconscious && unit.dying > 0) {
        const dc = 10 + unit.dying;
        const d20 = rollDie(20, rng);
        const deg = resolveDegreeOfSuccess(d20, d20, dc);
        if (deg === DEGREE.CRIT_SUCCESS) unit.dying = Math.max(0, unit.dying - 2);
        else if (deg === DEGREE.SUCCESS) unit.dying = Math.max(0, unit.dying - 1);
        else if (deg === DEGREE.FAIL) unit.dying = Math.min(4, unit.dying + 1);
        else unit.dying = Math.min(4, unit.dying + 2);

        if (unit.dying >= 4) {
          unit.dead = true;
          if (logLines) logLines.push(`R${round}: ${unit.name} fails Recovery Check (${d20} vs DC ${dc}) -> DEAD!`);
        } else if (unit.dying === 0) {
          unit.wounded = Math.min(3, unit.wounded + 1);
          if (logLines) logLines.push(`R${round}: ${unit.name} stabilizes (${d20} vs DC ${dc}, Wounded ${unit.wounded})`);
        } else if (logLines) {
          logLines.push(`R${round}: ${unit.name} Recovery Check (${d20} vs DC ${dc}: ${DEGREE_LABELS[deg]}, Dying ${unit.dying})`);
        }
        continue;
      }

      if (!isActive(unit)) continue;

      let actionsLeft = Math.max(0, 3 - unit.slowed + (unit.quickened ? 1 : 0));
      let safety = 0;
      while (actionsLeft > 0 && isActive(unit) && safety < 6) {
        safety++;
        const cand = pickOptimalCandidate(unit, allUnits, actionsLeft, round, options);
        if (!cand || cand.actionCost > actionsLeft) break;
        executeCandidate(unit, cand, allUnits, { rng, options, logLines, round });
        actionsLeft -= cand.actionCost;

        if (!partyUnits.some(isActive) || !enemyUnits.some(isActive)) break;
      }

      tickEndOfTurn(unit, { rng, options, logLines, round });
    }

    const partyActive = partyUnits.some(isActive);
    const enemyActive = enemyUnits.some(isActive);
    if (!partyActive || !enemyActive) {
      winner = partyActive ? "party" : enemyActive ? "enemy" : "draw";
      break;
    }
  }

  return {
    winner,
    rounds: roundsCompleted,
    tpk: partyUnits.every((u) => !isActive(u)),
    anyPcDown: partyUnits.some((u) => u.wasDowned),
    partyHpPct:
      partyUnits.reduce((acc, u) => acc + Math.max(0, u.hp), 0) /
      Math.max(1, partyUnits.reduce((acc, u) => acc + u.maxHp, 0)),
    enemyHpPct:
      enemyUnits.reduce((acc, u) => acc + Math.max(0, u.hp), 0) /
      Math.max(1, enemyUnits.reduce((acc, u) => acc + u.maxHp, 0)),
    units: allUnits,
    log: logLines
  };
}

function aggregateTrials(trials, partyEntries, enemyEntries, seedUsed, startTimeMs) {
  const n = Math.max(1, trials.length);
  let partyWins = 0;
  let enemyWins = 0;
  let draws = 0;
  let tpks = 0;
  let anyPcDowns = 0;
  let totalRounds = 0;
  let minRounds = Infinity;
  let maxRounds = 0;
  let totalPartyHpPct = 0;
  let totalEnemyHpPct = 0;

  const entryStats = new Map();
  const registerEntries = (list, side) => {
    for (const e of list ?? []) {
      const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment || "normal");
      entryStats.set(`${side}:${e.entryId}`, {
        entryId: e.entryId,
        side,
        name: adj.name,
        level: adj.level,
        quantity: clamp(Math.round(Number(e.quantity ?? 1)), 1, 20),
        adjustment: e.adjustment || "normal",
        totalInstances: 0,
        damageDealt: 0,
        healingDone: 0,
        hpLeftPctSum: 0,
        survivedCount: 0,
        downedCount: 0,
        deadCount: 0,
        actionsSpent: 0,
        actionCounts: {}
      });
    }
  };
  registerEntries(partyEntries, "party");
  registerEntries(enemyEntries, "enemy");

  for (const t of trials) {
    if (t.winner === "party") partyWins++;
    else if (t.winner === "enemy") enemyWins++;
    else draws++;
    if (t.tpk) tpks++;
    if (t.anyPcDown) anyPcDowns++;
    totalRounds += t.rounds;
    if (t.rounds < minRounds) minRounds = t.rounds;
    if (t.rounds > maxRounds) maxRounds = t.rounds;
    totalPartyHpPct += t.partyHpPct;
    totalEnemyHpPct += t.enemyHpPct;

    for (const u of t.units) {
      const bucket = entryStats.get(`${u.side}:${u.entryId}`);
      if (!bucket) continue;
      bucket.totalInstances++;
      bucket.damageDealt += u.damageDealt;
      bucket.healingDone += u.healingDone;
      bucket.hpLeftPctSum += Math.max(0, u.hp) / Math.max(1, u.maxHp);
      if (isActive(u)) bucket.survivedCount++;
      if (u.wasDowned) bucket.downedCount++;
      if (u.dead) bucket.deadCount++;
      bucket.actionsSpent += u.actionsSpent;
      for (const [actLabel, cnt] of Object.entries(u.actionCounts)) {
        bucket.actionCounts[actLabel] = (bucket.actionCounts[actLabel] || 0) + cnt;
      }
    }
  }

  const avgRounds = totalRounds / n;
  const partyWinRate = (partyWins / n) * 100;
  const enemyWinRate = (enemyWins / n) * 100;
  const drawRate = (draws / n) * 100;

  const pickMedianLog = (winnerType) => {
    const matching = trials.filter((t) => t.winner === winnerType && Array.isArray(t.log) && t.log.length > 0);
    if (matching.length === 0) return null;
    matching.sort((a, b) => Math.abs(a.rounds - avgRounds) - Math.abs(b.rounds - avgRounds));
    return {
      winner: matching[0].winner,
      rounds: matching[0].rounds,
      lines: matching[0].log
    };
  };

  const partyLevels = [];
  for (const e of partyEntries ?? []) {
    const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment || "normal");
    const qty = clamp(Math.round(Number(e.quantity ?? 1)), 1, 20);
    for (let i = 0; i < qty; i++) partyLevels.push(adj.level);
  }
  const enemyLevels = [];
  for (const e of enemyEntries ?? []) {
    const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment || "normal");
    const qty = clamp(Math.round(Number(e.quantity ?? 1)), 1, 20);
    for (let i = 0; i < qty; i++) enemyLevels.push(adj.level);
  }
  const budget = calculateEncounterBudget(partyLevels, enemyLevels);

  const combatantBreakdown = [...entryStats.values()].map((b) => {
    const denom = Math.max(1, b.totalInstances);
    const topAction =
      Object.entries(b.actionCounts).sort((a, c) => c[1] - a[1])[0]?.[0] ?? "—";
    return {
      entryId: b.entryId,
      side: b.side,
      sideLabel: b.side === "party" ? "Party" : "Enemy",
      name: b.quantity > 1 ? `${b.name} (×${b.quantity})` : b.name,
      level: b.level,
      avgDamageDealt: Number((b.damageDealt / denom).toFixed(1)),
      avgHealingDone: Number((b.healingDone / denom).toFixed(1)),
      avgHpRemainingPct: Number(((b.hpLeftPctSum / denom) * 100).toFixed(1)),
      survivalRate: Number(((b.survivedCount / denom) * 100).toFixed(1)),
      downedRate: Number(((b.downedCount / denom) * 100).toFixed(1)),
      deathRate: Number(((b.deadCount / denom) * 100).toFixed(1)),
      topAction
    };
  });

  let verdict = "Balanced Fight";
  if (partyWinRate >= 90) verdict = "Decisive Party Victory";
  else if (partyWinRate >= 70) verdict = "Party Favored";
  else if (partyWinRate >= 45) verdict = "Swingy / Close Fight";
  else if (partyWinRate >= 20) verdict = "Enemy Favored (High TPK Risk)";
  else verdict = "Overwhelming Enemy Victory";

  return {
    trialsRun: trials.length,
    seed: seedUsed,
    durationMs: Math.max(1, Math.round(Date.now() - startTimeMs)),
    verdict,
    partyWins,
    enemyWins,
    draws,
    partyWinRate: Number(partyWinRate.toFixed(1)),
    enemyWinRate: Number(enemyWinRate.toFixed(1)),
    drawRate: Number(drawRate.toFixed(1)),
    tpkRate: Number(((tpks / n) * 100).toFixed(1)),
    anyPcDownRate: Number(((anyPcDowns / n) * 100).toFixed(1)),
    avgRounds: Number(avgRounds.toFixed(1)),
    minRounds: Number.isFinite(minRounds) ? minRounds : 0,
    maxRounds,
    avgPartyHpPct: Number(((totalPartyHpPct / n) * 100).toFixed(1)),
    avgEnemyHpPct: Number(((totalEnemyHpPct / n) * 100).toFixed(1)),
    budget,
    combatantBreakdown,
    sampleLogs: {
      partyWin: pickMedianLog("party"),
      enemyWin: pickMedianLog("enemy")
    }
  };
}

export function runSimulationSync(partyEntries, enemyEntries, options = {}) {
  const totalTrials = clamp(Math.round(Number(options.trials ?? 200)), 1, 5000);
  const seedUsed = normalizeSeed(options.seed);
  const rng = createRng(seedUsed);
  const startMs = Date.now();
  const trials = [];

  for (let i = 0; i < totalTrials; i++) {
    const recordLog = i < 30;
    trials.push(runSingleTrial(partyEntries, enemyEntries, options, { rng, recordLog }));
  }

  return aggregateTrials(trials, partyEntries, enemyEntries, seedUsed, startMs);
}

export async function runMonteCarloSimulation(
  partyEntries,
  enemyEntries,
  options = {},
  { onProgress = null, signal = null, chunkSize = 25 } = {}
) {
  if (!partyEntries?.length || !enemyEntries?.length) {
    throw new Error("Both Party and Enemy sides must contain at least one combatant.");
  }

  const totalTrials = clamp(Math.round(Number(options.trials ?? 500)), 1, 5000);
  const seedUsed = normalizeSeed(options.seed);
  const rng = createRng(seedUsed);
  const startMs = Date.now();
  const trials = [];

  const effectiveChunk = clamp(Math.round(Number(chunkSize) || 25), 5, 100);
  let partyWinLogged = 0;
  let enemyWinLogged = 0;

  for (let i = 0; i < totalTrials; i++) {
    if (signal?.aborted) {
      throw new DOMException("Simulation cancelled", "AbortError");
    }

    const recordLog = i < 20 || partyWinLogged < 3 || (enemyWinLogged < 3 && i < 120);
    const trial = runSingleTrial(partyEntries, enemyEntries, options, { rng, recordLog });
    if (trial.log) {
      if (trial.winner === "party") partyWinLogged++;
      else if (trial.winner === "enemy") enemyWinLogged++;
    }
    trials.push(trial);

    if ((i + 1) % effectiveChunk === 0 || i + 1 === totalTrials) {
      if (typeof onProgress === "function") {
        onProgress(i + 1, totalTrials);
      }
      if (i + 1 < totalTrials) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  return aggregateTrials(trials, partyEntries, enemyEntries, seedUsed, startMs);
}
