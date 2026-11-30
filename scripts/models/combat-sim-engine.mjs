/**
 * Pure PF2e Combat Simulation Engine, Phased Turn/Reaction Scheduler, Bounded Tactical Planner,
 * and Independent-Seed Monte Carlo Runner (`schemaVersion: "2.0.0"`).
 *
 * Zero Foundry / DOM dependencies. Never mutates input snapshots or world documents.
 */
import { PF2E_DC_BY_LEVEL } from "../core/constants.mjs";
import {
  DEGREE,
  DEGREE_LABELS,
  SIM_SCHEMA_VERSION,
  addFlatBonusToFormula,
  addWeaponDiceToFormula,
  applyAdjustmentToSnapshot,
  applyIWR,
  applyShieldBlock,
  applyShieldCantripBlock,
  calculateEncounterBudget,
  computeDegreeProbabilities,
  computeQuantiles,
  computeWilsonInterval,
  createRng,
  deriveTrialSeed,
  expectedDiceValue,
  expectedMitigatedDamage,
  fnv1a32,
  formatParsedDice,
  hasImmunity,
  normalizeSeed,
  parseDiceFormula,
  resolveFlatCheck,
  rollCheck,
  rollDiceFormula,
  rollDie,
  stackTypedModifiers
} from "./combat-sim-math.mjs";
import { summarizeCoverage } from "./combat-sim-snapshot.mjs";
import {
  checkFlanking,
  commitPlannedMove,
  getDistanceFt,
  isWithinMeleeReach,
  placeInitialFormation,
  planApproachMove,
  selectAreaOrMultiTargets
} from "./combat-sim-spatial.mjs";

export const ENGINE_VERSION = "2.0.0";

const POLICY_WEIGHTS = Object.freeze({
  tactical: { offense: 1.0, defense: 1.0, support: 1.0, conserveMult: 1.0 },
  aggressive: { offense: 1.3, defense: 0.55, support: 0.75, conserveMult: 1.1 },
  defensive: { offense: 0.85, defense: 1.45, support: 1.2, conserveMult: 0.95 },
  support: { offense: 0.8, defense: 1.15, support: 1.45, conserveMult: 1.0 },
  conserve: { offense: 1.0, defense: 1.05, support: 1.0, conserveMult: 0.5 },
  "simple-strikes": { offense: 1.0, defense: 0.0, support: 0.0, conserveMult: 0.0 }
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

function getLevelStandardDC(level) {
  const clamped = clamp(Math.round(Number(level) || 1), -1, 25);
  return PF2E_DC_BY_LEVEL[String(clamped)] ?? 14 + clamped;
}

/**
 * Validate an encounter configuration before simulation, surfacing blocking errors and assumptions.
 */
export function validateEncounterConfig(partyEntries, enemyEntries, options = {}) {
  const errors = [];
  const warnings = [];

  if (!Array.isArray(partyEntries) || partyEntries.length === 0) {
    errors.push("Party side must contain at least one combatant.");
  }
  if (!Array.isArray(enemyEntries) || enemyEntries.length === 0) {
    errors.push("Enemy side must contain at least one combatant.");
  }

  const checkRoster = (entries, sideLabel) => {
    for (const e of entries ?? []) {
      if (!e?.snapshot) {
        errors.push(`${sideLabel} contains an entry without a valid actor snapshot.`);
        continue;
      }
      const snap = e.snapshot;
      if (Array.isArray(snap.diagnostics?.blockingErrors) && snap.diagnostics.blockingErrors.length > 0) {
        for (const err of snap.diagnostics.blockingErrors) {
          errors.push(`${snap.name}: ${err}`);
        }
      }
      if (Array.isArray(snap.diagnostics?.warnings)) {
        for (const w of snap.diagnostics.warnings) {
          warnings.push(`${snap.name}: ${w}`);
        }
      }
      const dmgOverride = e.config?.overrides?.damageBonusFormula;
      if (dmgOverride && String(dmgOverride).trim() !== "") {
        const p = parseDiceFormula(dmgOverride);
        if (!p.valid) {
          errors.push(`${snap.name}: Invalid Bonus Damage formula "${dmgOverride}" (${p.error || "parse error"}).`);
        }
      }
      if ((snap.coverageSummary?.highImpactUnsupported ?? 0) > 0) {
        const hiNames = (snap.coverage ?? [])
          .filter((c) => c.status === "unsupported" && c.impact === "high")
          .map((c) => c.name);
        warnings.push(`${snap.name} has high-impact unmodeled feature(s): ${hiNames.join(", ")}.`);
      }
    }
  };

  checkRoster(partyEntries, "Party");
  checkRoster(enemyEntries, "Enemy");

  if (options.spatialMode === "lane-1d") {
    warnings.push("1D Theater-of-the-Mind mode uses approximate engagement and AoE clustering.");
  }
  if (options.flankingMode === "always") {
    warnings.push("Flanking 'Always' is a hypothetical non-RAW assumption granting unconditional melee off-guard.");
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings
  };
}

/**
 * Compute deterministic configuration hash for reproducibility & A/B auditing.
 */
export function computeConfigHash(partyEntries, enemyEntries, options = {}) {
  const payload = JSON.stringify({
    v: SIM_SCHEMA_VERSION,
    party: (partyEntries ?? []).map((e) => ({
      id: e.snapshot?.uuid || e.entryId,
      qty: e.quantity,
      adj: e.adjustment,
      cfg: e.config
    })),
    enemy: (enemyEntries ?? []).map((e) => ({
      id: e.snapshot?.uuid || e.entryId,
      qty: e.quantity,
      adj: e.adjustment,
      cfg: e.config
    })),
    opts: {
      startingDistance: options.startingDistance ?? 30,
      spatialMode: options.spatialMode || "grid-2d",
      clustering: options.clustering || "normal",
      flankingMode: options.flankingMode || "auto",
      targetPolicy: options.targetPolicy || "focus-fire",
      partyPolicy: options.partyPolicy || "tactical",
      enemyPolicy: options.enemyPolicy || "tactical",
      knowledgeMode: options.knowledgeMode || "tactical",
      iwrMode: options.iwrMode || "remaster",
      rulesetMode: options.rulesetMode || "remaster",
      resourceMode: options.resourceMode || "full",
      consumablesMode: options.consumablesMode || "equipped",
      allowHealing: options.allowHealing !== false,
      pcDyingRules: options.pcDyingRules !== false,
      useHeroPoints: Boolean(options.useHeroPoints),
      maxRounds: options.maxRounds ?? 25
    }
  });
  return fnv1a32(payload).toString(16).padStart(8, "0");
}

/**
 * Instantiate isolated per-trial runtime combatants for one side.
 */
function instantiateSide(rosterEntries, side, options) {
  const units = [];
  const useCurrentResources = options.resourceMode === "current";
  const sideDefaultPolicy =
    side === "party" ? options.partyPolicy || "tactical" : options.enemyPolicy || "tactical";

  for (const entry of rosterEntries ?? []) {
    const qty = clamp(Math.round(Number(entry.quantity ?? 1)), 1, 20);
    const adjusted = entry._preAdjustedSnapshot ?? applyAdjustmentToSnapshot(entry.snapshot, entry.adjustment || "normal");
    const cfg = entry.config ?? {};
    const tactics = cfg.tactics ?? {};
    const overrides = cfg.overrides ?? {};

    const startHpPct = clamp(Number(overrides.startHpPct ?? 100), 1, 100);
    const atkOverride = Math.trunc(Number(overrides.attackBonus ?? 0) || 0);
    const acOverride = Math.trunc(Number(overrides.acBonus ?? 0) || 0);
    const dmgBonusParsed = parseDiceFormula(overrides.damageBonusFormula || "");
    const dmgBonusFormula =
      dmgBonusParsed.valid && dmgBonusParsed.normalized !== "0" ? dmgBonusParsed.normalized : "";
    const dmgBonusType = String(overrides.damageBonusType || "untyped").toLowerCase();
    const dmgBonusScope = String(overrides.damageBonusScope || "strikes").toLowerCase();

    const allStrikes = (adjusted.strikes ?? []).map((s) => ({ ...s }));
    let strikes = allStrikes;
    if (cfg.weaponMode === "custom") {
      const enabledStrikeSet = new Set(Array.isArray(cfg.enabledStrikeIds) ? cfg.enabledStrikeIds : []);
      strikes = allStrikes.filter((s) => enabledStrikeSet.has(s.id));
    } else {
      const ready = allStrikes.filter((s) => s.enabledByDefault !== false);
      strikes = ready.length > 0 ? ready : allStrikes;
    }

    const spellMode = cfg.spellMode || "none";
    const effectivePolicy =
      cfg.policy && cfg.policy !== "auto"
        ? cfg.policy
        : spellMode === "conserve"
          ? "conserve"
          : sideDefaultPolicy;
    const hasExplicitSpellList = Array.isArray(cfg.enabledSpellIds);
    const enabledSpellSet = new Set(hasExplicitSpellList ? cfg.enabledSpellIds : []);
    const healingEnabled = options.allowHealing !== false && tactics.allowHealing !== false;

    let spells = [];
    if (spellMode !== "none" && effectivePolicy !== "simple-strikes") {
      spells = (adjusted.spells ?? []).filter((sp) => {
        if (hasExplicitSpellList && !enabledSpellSet.has(sp.id)) return false;
        if (!healingEnabled && sp.role === "heal") return false;
        if (spellMode === "cantrips-focus" && !sp.isCantrip && !sp.isFocus) return false;
        return true;
      });
    }

    const entryMap = new Map((adjusted.spellcasting ?? []).map((e) => [e.id, e]));
    const specialAbilities =
      Array.isArray(adjusted.riders?.specialAbilities) && adjusted.riders.specialAbilities.length > 0
        ? adjusted.riders.specialAbilities.map((ab) => ({ ...ab }))
        : adjusted.riders?.breathWeapon
          ? [{ ...adjusted.riders.breathWeapon }]
          : [];

    for (let i = 0; i < qty; i++) {
      const displayName = qty > 1 ? `${adjusted.name} #${i + 1}` : adjusted.name;
      const runtimeId = `${side}:${entry.entryId}:${i}`;
      const clonedStrikes = strikes.map((s) => ({
        ...s,
        damageInstances: (s.damageInstances ?? []).map((d) => ({ ...d }))
      }));

      const isRangedRole =
        clonedStrikes.length > 0
          ? clonedStrikes.filter((s) => s.isHeld !== false).every((s) => s.isRanged) &&
            clonedStrikes.some((s) => s.isRanged)
          : spells.length > 0 && !adjusted.riders?.rageDamage;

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
          const cnt =
            useCurrentResources && sp.preparedCurrentCount !== undefined
              ? sp.preparedCurrentCount
              : (sp.preparedCount ?? 0);
          preparedRemaining[sp.id] = Math.max(0, cnt);
        }
        if (sp.innateUses !== undefined && !sp.isInnateAtWill) {
          const cnt =
            useCurrentResources && sp.innateCurrentUses !== undefined
              ? sp.innateCurrentUses
              : sp.innateUses;
          innateRemaining[sp.id] = Math.max(0, cnt);
        }
        if (sp.frequency?.kind === "per-encounter" && sp.frequency.max !== null) {
          const cnt =
            useCurrentResources && sp.frequency.current !== null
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
          const cnt =
            useCurrentResources && ab.usesCurrent !== null && ab.usesCurrent !== undefined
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
            currentHp: useCurrentResources ? adjusted.shield.currentHp : adjusted.shield.maxHp,
            broken: useCurrentResources ? Boolean(adjusted.shield.broken) : false,
            destroyed: useCurrentResources ? Boolean(adjusted.shield.destroyed) : false,
            raised: false
          }
        : null;

      const initCond = useCurrentResources ? adjusted.initialConditions ?? {} : {};
      const drainedVal = Math.max(0, Number(initCond.drained || 0));
      const drainedHpLoss = drainedVal * Math.max(1, adjusted.level);
      const effMaxHp = Math.max(1, adjusted.maxHp - drainedHpLoss);

      const rawSheetHp =
        adjusted.sheetCurrentHp !== undefined ? adjusted.sheetCurrentHp : adjusted.currentHp ?? effMaxHp;
      const baseHp = useCurrentResources ? Math.min(effMaxHp, Math.max(1, rawSheetHp)) : effMaxHp;
      const startHp = Math.max(1, Math.round((baseHp * startHpPct) / 100));
      const startFocus = useCurrentResources
        ? Math.max(0, adjusted.focusCurrent ?? adjusted.focusMax ?? 0)
        : Math.max(0, adjusted.focusMax ?? 0);

      const bmFreq = adjusted.riders?.battleMedicineFreq;
      const battleMedicineUsesRemaining =
        bmFreq?.kind === "per-encounter" && bmFreq.max !== null
          ? Math.max(0, useCurrentResources && bmFreq.current !== null ? bmFreq.current : bmFreq.max)
          : Infinity;

      const consumablesState =
        options.consumablesMode === "none"
          ? []
          : (adjusted.consumables ?? [])
              .filter((c) => options.consumablesMode === "all" || c.carryType !== "stowed")
              .map((c) => ({ ...c }));

      units.push({
        runtimeId,
        entryId: entry.entryId,
        side,
        name: displayName,
        baseName: adjusted.name,
        actorType: adjusted.actorType || (adjusted.isPC ? "character" : "npc"),
        isPC: Boolean(adjusted.isPC),
        classSlug: adjusted.classSlug || "",
        level: adjusted.level,
        size: adjusted.size || "med",
        traits: [...(adjusted.traits ?? [])],
        isUndead: Boolean(adjusted.isUndead),
        isConstruct: Boolean(adjusted.isConstruct),
        hasVoidHealing: Boolean(adjusted.hasVoidHealing),
        isMindless: Boolean(adjusted.isMindless),
        maxHp: effMaxHp,
        hp: startHp,
        tempHp: useCurrentResources ? adjusted.tempHp || 0 : 0,
        ac: adjusted.ac + acOverride,
        saves: { ...adjusted.saves },
        abilities: { ...(adjusted.abilities ?? { str: 0, dex: 0, con: 1, int: 0, wis: 0, cha: 0 }) },
        classDC: adjusted.classDC ?? 14 + adjusted.level,
        perception: adjusted.perception ?? 4 + adjusted.level,
        initiativeMod: adjusted.initiativeMod,
        speed: adjusted.speed ?? 25,
        skills: { ...(adjusted.skills ?? {}) },
        skillRanks: { ...(adjusted.skillRanks ?? {}) },
        iwr: adjusted.iwr,
        shield: shieldState,
        strikes: clonedStrikes,
        consumables: consumablesState,
        heroPoints: options.useHeroPoints ? (adjusted.heroPoints ?? 1) : 0,
        spells,
        spellEntries: entryMap,
        spellMode,
        policy: effectivePolicy,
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
        dmgBonusType,
        dmgBonusScope,
        gx: 0,
        gy: 0,
        pos: 0,
        isRangedRole,

        // Dynamic combat state
        initiative: 0,
        tieRoll: 0,
        dying: Math.max(0, Number(initCond.dying || 0)),
        wounded: Math.max(0, Number(initCond.wounded || 0)),
        doomed: Math.max(0, Number(initCond.doomed || 0)),
        drained: drainedVal,
        unconscious: false,
        dead: false,
        prone: Boolean(initCond.prone),
        offGuardRounds: initCond["off-guard"] ? 1 : 0,
        offGuardToActors: new Set(),
        frightened: Math.max(0, Number(initCond.frightened || 0)),
        sickened: Math.max(0, Number(initCond.sickened || 0)),
        clumsy: Math.max(0, Number(initCond.clumsy || 0)),
        clumsyRounds: initCond.clumsy ? 10 : 0,
        enfeebled: Math.max(0, Number(initCond.enfeebled || 0)),
        enfeebledRounds: initCond.enfeebled ? 10 : 0,
        stupefied: Math.max(0, Number(initCond.stupefied || 0)),
        stupefiedRounds: initCond.stupefied ? 10 : 0,
        slowed: Math.max(0, Number(initCond.slowed || 0)),
        slowedRounds: initCond.slowed ? 10 : 0,
        pendingSlowed: 0,
        pendingSlowedRounds: 0,
        stunned: Math.max(0, Number(initCond.stunned || 0)),
        paralyzed: Boolean(initCond.paralyzed),
        paralyzedRounds: initCond.paralyzed ? 1 : 0,
        fleeingRounds: 0,
        grabbed: false,
        restrained: false,
        immobilized: false,
        grabbedById: null,
        dazzledRounds: 0,
        blindedRounds: 0,
        concealedRounds: 0,
        quickened: false,
        quickenedRounds: 0,
        pendingQuickened: false,
        pendingQuickenedRounds: 0,
        raging: false,
        rageTempHpLocked: false,
        shieldCantripRaised: false,
        shieldCantripRank: 1,
        shieldCantripLockedOut: false,
        nimbleDodgeActive: false,
        sureStrikeActive: false,
        sureStrikeLockedOut: false,
        runicWeaponRounds: 0,
        layOnHandsAcRounds: 0,
        lifeBoostAmount: 0,
        lifeBoostRounds: 0,
        regenSuppressedRounds: 0,
        huntedPreyId: null,
        exploitedTargetId: null,
        exploitWeaknessValue: 0,
        exploitUsesMortalWeakness: false,
        spellstrikeCharged: true,
        panacheActive: false,
        sustainedEffect: null, // { key, targetId, roundsLeft }
        sustainedThisTurn: false,
        laughingFitNoReactions: false,
        statusAttackBonus: 0,
        statusAttackRounds: 0,
        statusDamageBonus: 0,
        statusDamageRounds: 0,
        statusSaveBonus: 0,
        statusSaveRounds: 0,
        statusPenaltyAttack: 0,
        statusPenaltyRounds: 0,
        aidCircBonus: 0,
        persistentDamage: [],
        demoralizedBy: new Set(),
        frightfulPresenceChecked: new Set(),
        battleMedicineTargets: new Set(),
        medicBypassUsed: false,
        battleMedicineUsesRemaining,
        needsReload: new Set(),
        droppedWeaponsOnKo: false,
        reactionAvailable: true,
        attacksMadeThisTurn: 0,
        lastAttackMissed: false,
        lastTargetId: null,
        flourishUsedThisTurn: false,
        finisherUsedThisTurn: false,
        precisionEdgeUsedThisTurn: false,
        usedTwoHandedThisTurn: false,
        knownObservedIwrTargets: new Set(),

        // Trial telemetry
        damageDealt: 0,
        rawDamageDealt: 0,
        overkillDamage: 0,
        damageTaken: 0,
        damagePrevented: 0,
        healingDone: 0,
        healingWasted: 0,
        slotsSpent: 0,
        focusSpent: 0,
        reactionsUsed: 0,
        actionsLostToConditions: 0,
        wasDowned: false,
        revivedCount: 0,
        actionsSpent: 0,
        actionCounts: {}
      });
    }
  }

  return units;
}

/**
 * Instantiate complete per-trial encounter state from config and deterministic `trialSeed`.
 */
export function instantiateTrial(partyEntries, enemyEntries, options = {}, trialSeed = 1) {
  const rng = createRng(trialSeed);
  const partyUnits = instantiateSide(partyEntries, "party", options);
  const enemyUnits = instantiateSide(enemyEntries, "enemy", options);
  placeInitialFormation(partyUnits, enemyUnits, options);
  const allUnits = [...partyUnits, ...enemyUnits];
  return {
    trialSeed,
    rng,
    partyUnits,
    enemyUnits,
    allUnits,
    options
  };
}

function isActive(unit) {
  return !unit.dead && !unit.unconscious && unit.hp > 0;
}

function isAlive(unit) {
  return !unit.dead;
}

function canAct(unit) {
  return isActive(unit) && !unit.paralyzed;
}

function canUseReaction(unit) {
  return (
    canAct(unit) &&
    unit.reactionAvailable &&
    unit.stunned <= 0 &&
    !unit.laughingFitNoReactions
  );
}

function isTargetOffGuardTo(attacker, target, strike, allUnits, options) {
  if (
    target.prone ||
    target.unconscious ||
    target.paralyzed ||
    target.grabbed ||
    target.restrained ||
    target.offGuardRounds > 0
  ) {
    return true;
  }
  if (attacker && target.offGuardToActors.has(attacker.runtimeId)) {
    return true;
  }
  if (attacker && checkFlanking(attacker, target, strike, allUnits, options)) {
    return true;
  }
  return false;
}

function getEffectiveAC(target, { attacker = null, strike = null, allUnits = [], options = {}, includeNimbleDodge = false } = {}) {
  const mods = [];

  // Circumstance bonuses to AC
  if (target.shield?.raised && !target.shield.broken && !target.shield.destroyed) {
    mods.push({ type: "circumstance", value: target.shield.acBonus, label: "Raised Shield" });
  }
  if (target.shieldCantripRaised) {
    mods.push({ type: "circumstance", value: 1, label: "Shield Spell" });
  }
  if (includeNimbleDodge || target.nimbleDodgeActive) {
    mods.push({ type: "circumstance", value: 2, label: "Nimble Dodge" });
  }
  if (
    attacker &&
    target.riders?.huntersEdge === "outwit" &&
    target.huntedPreyId === attacker.runtimeId
  ) {
    mods.push({ type: "circumstance", value: 2, label: "Outwit" });
  }

  // Circumstance penalties to AC (Off-Guard never stacks with itself!)
  if (isTargetOffGuardTo(attacker, target, strike, allUnits, options)) {
    mods.push({ type: "circumstance", value: -2, label: "Off-Guard" });
  }

  // Status bonuses to AC
  if (target.layOnHandsAcRounds > 0) {
    mods.push({ type: "status", value: 2, label: "Lay on Hands" });
  }

  // Status penalties to AC (Frightened, Sickened, Clumsy, Unconscious -> worst single status penalty applies!)
  if (target.frightened > 0) mods.push({ type: "status", value: -target.frightened, label: "Frightened" });
  if (target.sickened > 0) mods.push({ type: "status", value: -target.sickened, label: "Sickened" });
  if (target.clumsy > 0) mods.push({ type: "status", value: -target.clumsy, label: "Clumsy" });
  if (target.unconscious) mods.push({ type: "status", value: -4, label: "Unconscious" });

  // Untyped legacy Rage AC penalty ONLY when rulesetMode === "legacy" (Remaster Player Core 2 removed -1 AC!)
  if (target.raging && options.rulesetMode === "legacy") {
    mods.push({ type: "untyped", value: -1, label: "Legacy Rage" });
  }

  const stacked = stackTypedModifiers(mods);
  return Math.max(1, target.ac + stacked.total);
}

function getEffectiveSave(unit, saveStat) {
  const base = unit.saves?.[saveStat] ?? 0;
  const mods = [];
  if (unit.statusSaveBonus > 0) mods.push({ type: "status", value: unit.statusSaveBonus, label: "Status Save" });
  if (unit.frightened > 0) mods.push({ type: "status", value: -unit.frightened, label: "Frightened" });
  if (unit.sickened > 0) mods.push({ type: "status", value: -unit.sickened, label: "Sickened" });
  if (saveStat === "reflex" && unit.clumsy > 0) mods.push({ type: "status", value: -unit.clumsy, label: "Clumsy" });
  if (saveStat === "reflex" && unit.unconscious) mods.push({ type: "status", value: -4, label: "Unconscious" });
  if (saveStat === "fortitude" && unit.drained > 0) mods.push({ type: "status", value: -unit.drained, label: "Drained" });
  if (saveStat === "will" && unit.stupefied > 0) mods.push({ type: "status", value: -unit.stupefied, label: "Stupefied" });
  return base + stackTypedModifiers(mods).total;
}

function getSaveDegreeAdjustments(unit, saveStat) {
  if (unit.riders?.saveUpgrades?.[saveStat]) {
    return [{ from: DEGREE.SUCCESS, delta: 1 }];
  }
  return [];
}

function getEffectiveSpellDC(unit, entryId) {
  const entry = unit.spellEntries.get(entryId);
  const base = entry?.spellDC ?? 16 + unit.level;
  const statusPen = Math.max(unit.frightened, unit.sickened, unit.stupefied);
  return base - statusPen;
}

function computeMapPenalty(attacker, target, isAgile, mapStep = 0) {
  const clampedStep = Math.min(2, Math.max(0, mapStep));
  if (clampedStep === 0) return 0;
  const hasFlurryEdge =
    attacker.riders?.huntersEdge === "flurry" &&
    target &&
    attacker.huntedPreyId === target.runtimeId;
  if (hasFlurryEdge) {
    return clampedStep * (isAgile ? 2 : 3);
  }
  return clampedStep * (isAgile ? 4 : 5);
}

function getEffectiveSpellAttack(unit, entryId, mapStep = 0, target = null) {
  const entry = unit.spellEntries.get(entryId);
  const base = entry?.spellAttack ?? 6 + unit.level;
  const mods = [];
  if (unit.statusAttackBonus > 0) mods.push({ type: "status", value: unit.statusAttackBonus });
  if (unit.statusPenaltyAttack > 0) mods.push({ type: "status", value: -unit.statusPenaltyAttack });
  if (unit.frightened > 0) mods.push({ type: "status", value: -unit.frightened });
  if (unit.sickened > 0) mods.push({ type: "status", value: -unit.sickened });
  if (unit.stupefied > 0) mods.push({ type: "status", value: -unit.stupefied });
  if (unit.prone) mods.push({ type: "circumstance", value: -2 });
  if (unit.aidCircBonus > 0) mods.push({ type: "circumstance", value: unit.aidCircBonus });
  const mapPen = computeMapPenalty(unit, target, false, mapStep);
  if (mapPen > 0) mods.push({ type: "untyped", value: -mapPen });
  return base + unit.atkOverride + stackTypedModifiers(mods).total;
}

function getTargetingFlatCheckDC(attacker, target) {
  if (attacker.sureStrikeActive) return 0; // Sure Strike ignores concealed/hidden flat checks!
  let dc = 0;
  if (attacker.blindedRounds > 0) dc = Math.max(dc, 11);
  if (attacker.dazzledRounds > 0) dc = Math.max(dc, 5);
  if (target?.concealedRounds > 0) dc = Math.max(dc, 5);
  return dc;
}

function canCastSpell(unit, spell) {
  if (spell.effectKey === "shield-cantrip" && unit.shieldCantripLockedOut) return false;
  if (spell.effectKey === "sure-strike" && unit.sureStrikeLockedOut) return false;
  if (unit.raging && spell.traits?.includes("concentrate") && !spell.traits?.includes("rage")) return false;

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

  if (
    spell.isPreparedSlot ||
    spell.preparedCount !== undefined ||
    (entry.prepType === "prepared" && entry.hasPreparedSlotTable)
  ) {
    return (unit.preparedRemaining[spell.id] ?? 0) > 0;
  }

  const slotMap = unit.slotsRemaining[spell.entryId] ?? {};
  // Spontaneous spells without Signature heightening can ONLY spend their exact rank slot!
  if (spell.exactSlotRankOnly) {
    return (slotMap[spell.castRank] ?? 0) > 0;
  }

  for (let r = spell.castRank; r <= 10; r++) {
    if ((slotMap[r] ?? 0) > 0) return true;
  }
  return false;
}

function consumeSpellResource(unit, spell) {
  if (spell.effectKey === "sure-strike") {
    // Player Core Fall 2024 Errata: 10-minute temporary immunity to Sure Strike after casting
    unit.sureStrikeLockedOut = true;
  }
  if (spell.frequency?.kind === "per-encounter" && spell.frequency.max !== null) {
    unit.spellUsesRemaining[spell.id] = Math.max(0, (unit.spellUsesRemaining[spell.id] ?? 0) - 1);
  }
  if (spell.frequency?.kind === "per-round" && spell.frequency.perRoundMax !== null) {
    unit.spellUsesThisTurn[spell.id] = (unit.spellUsesThisTurn[spell.id] ?? 0) + 1;
  }

  if (spell.isCantrip) return;
  if (spell.isFocus) {
    unit.focusPoints = Math.max(0, unit.focusPoints - 1);
    unit.focusSpent += 1;
    return;
  }

  const entry = unit.spellEntries.get(spell.entryId);
  if (!entry) return;

  if (entry.prepType === "innate") {
    if (!spell.isInnateAtWill) {
      unit.innateRemaining[spell.id] = Math.max(0, (unit.innateRemaining[spell.id] ?? 0) - 1);
      unit.slotsSpent += 1;
    }
    return;
  }

  if (
    spell.isPreparedSlot ||
    spell.preparedCount !== undefined ||
    (entry.prepType === "prepared" && entry.hasPreparedSlotTable)
  ) {
    unit.preparedRemaining[spell.id] = Math.max(0, (unit.preparedRemaining[spell.id] ?? 0) - 1);
    unit.slotsSpent += 1;
    return;
  }

  const slotMap = unit.slotsRemaining[spell.entryId] ?? {};
  if (spell.exactSlotRankOnly) {
    if ((slotMap[spell.castRank] ?? 0) > 0) {
      slotMap[spell.castRank] -= 1;
      unit.slotsSpent += 1;
    }
    return;
  }

  for (let r = spell.castRank; r <= 10; r++) {
    if ((slotMap[r] ?? 0) > 0) {
      slotMap[r] -= 1;
      unit.slotsSpent += 1;
      return;
    }
  }
}

/**
 * Build typed damage components for a Strike, enforcing Remaster Rage agile halving, Runic Weapon
 * replacement (not stacking with existing +1 striking!), Implement's Empowerment, Sneak Attack,
 * Ranger Precision Edge, and Swashbuckler Precise Strike.
 */
function buildStrikeInstances(
  attacker,
  strike,
  target,
  {
    offGuard = false,
    viciousExtraDice = 0,
    mapStep = 0,
    allowPrecision = true,
    isFinisher = false
  } = {}
) {
  const effectiveWeaponDice = Math.max(
    strike.strikingDice || 1,
    attacker.runicWeaponRounds > 0 ? 2 : 1
  ) + viciousExtraDice;

  const instances = (strike.damageInstances ?? []).map((inst, idx) => {
    let formula = inst.formula;
    if (idx === 0) {
      // Upgrade two-hand-dX die if wielded with free second hand and no raised/held shield
      const parsed = parseDiceFormula(formula);
      if (parsed.valid && parsed.terms.length > 0) {
        const useTwoHandDie =
          strike.twoHandDie > 0 &&
          !attacker.shield &&
          attacker.strikes.filter((s) => !s.isRanged && s.isHeld !== false).length === 1;
        const faces = useTwoHandDie ? Math.max(parsed.terms[0].faces, strike.twoHandDie) : parsed.terms[0].faces;
        const extraDiceDelta = effectiveWeaponDice - (strike.strikingDice || 1);
        const terms = parsed.terms.map((t, tIdx) =>
          tIdx === 0 ? { count: Math.max(1, t.count + extraDiceDelta), faces } : { ...t }
        );

        let statusDmgBonus = attacker.statusDamageBonus;
        // Thaumaturge Implement's Empowerment: +2 status bonus per weapon damage die with 1H weapon & no shield
        if (attacker.riders?.implementsEmpowerment && strike.hands === 1 && !attacker.shield) {
          statusDmgBonus = Math.max(statusDmgBonus, 2 * Math.max(1, strike.strikingDice || 1));
        }

        let flatExtra = statusDmgBonus - (!strike.isRanged ? attacker.enfeebled : 0);
        if ((!strike.isRanged || strike.isThrown) && attacker.raging) {
          const baseRage = attacker.riders?.rageDamage || 2;
          // Remaster Player Core 2 p.72: Agile weapons deal half Rage damage
          flatExtra += strike.agile ? Math.floor(baseRage / 2) : baseRage;
        }
        if (strike.forceful && mapStep >= 1) {
          flatExtra += Math.max(1, strike.strikingDice || 1) * Math.min(2, mapStep);
        }
        // Pick critical specialization (+2 per weapon die) handled on crit; Arcane Cascade +1
        formula = formatParsedDice({ terms, flat: parsed.flat + flatExtra });
      }
    }
    return {
      ...inst,
      formula,
      isMagical: Boolean(inst.isMagical || attacker.runicWeaponRounds > 0 || attacker.exploitedTargetId === target?.runtimeId)
    };
  });

  const baseType = instances[0]?.type || "piercing";

  // Rogue Sneak Attack (requires agile/finesse melee/unarmed or ranged vs off-guard target)
  const sneakEligibleWeapon = strike.agile || strike.finesse || strike.isRanged || strike.traits?.includes("unarmed");
  if (
    allowPrecision &&
    offGuard &&
    sneakEligibleWeapon &&
    attacker.tactics?.sneakAttack &&
    (attacker.riders?.sneakAttackDice ?? 0) > 0
  ) {
    instances.push({
      formula: `${attacker.riders.sneakAttackDice}d6`,
      type: baseType,
      category: "precision",
      isMagical: Boolean(strike.isMagical),
      traits: ["precision"]
    });
  }

  // Ranger Precision Hunter's Edge (1/round against hunted prey)
  if (
    allowPrecision &&
    !attacker.precisionEdgeUsedThisTurn &&
    attacker.riders?.huntersEdge === "precision" &&
    target &&
    attacker.huntedPreyId === target.runtimeId
  ) {
    const edgeDice = attacker.level >= 19 ? 3 : attacker.level >= 11 ? 2 : 1;
    instances.push({
      formula: `${edgeDice}d8`,
      type: baseType,
      category: "precision",
      isMagical: Boolean(strike.isMagical),
      traits: ["precision"]
    });
  }

  // Swashbuckler Precise Strike / Finisher
  if (
    allowPrecision &&
    attacker.panacheActive &&
    (attacker.riders?.preciseStrikeDice ?? 0) > 0 &&
    (strike.agile || strike.finesse)
  ) {
    const pDice = attacker.riders.preciseStrikeDice;
    instances.push({
      formula: isFinisher ? `${pDice}d6` : String(pDice),
      type: baseType,
      category: "precision",
      isMagical: Boolean(strike.isMagical),
      traits: ["precision"]
    });
  }

  // Hypothetical manual damage override (scoped to strikes or all)
  if (attacker.dmgBonusFormula && (attacker.dmgBonusScope === "strikes" || attacker.dmgBonusScope === "all")) {
    instances.push({
      formula: attacker.dmgBonusFormula,
      type: attacker.dmgBonusType && attacker.dmgBonusType !== "untyped" ? attacker.dmgBonusType : baseType,
      category: null,
      isMagical: Boolean(strike.isMagical),
      traits: []
    });
  }

  return instances;
}

function getEffectiveStrikeAttack(attacker, strike, target, allUnits, options, { mapStep = 0, mapPenaltyOverride = null } = {}) {
  const dist = getDistanceFt(attacker, target, options);
  let rangePenalty = 0;
  if ((strike.isRanged || strike.isThrown) && strike.rangeIncrement > 0 && dist > strike.rangeIncrement) {
    const increments = Math.floor((dist - 1) / strike.rangeIncrement);
    if (increments > 5) return { legal: false, total: -999, ledger: null };
    rangePenalty = increments * 2;
  }

  const volleyPenalty = strike.volleyRange > 0 && dist <= strike.volleyRange ? 2 : 0;
  const mapPenalty =
    mapPenaltyOverride !== null
      ? mapPenaltyOverride
      : computeMapPenalty(attacker, target, strike.agile, mapStep);

  // Runic Weapon grants +1 item bonus ONLY if the weapon doesn't already have a +1 or better potency rune!
  const runicPotencyUpgrade = attacker.runicWeaponRounds > 0 && (strike.potencyRune || 0) < 1 ? 1 : 0;

  const mods = [];
  if (attacker.statusAttackBonus > 0) mods.push({ type: "status", value: attacker.statusAttackBonus, label: "Status Bonus" });
  if (attacker.statusPenaltyAttack > 0) mods.push({ type: "status", value: -attacker.statusPenaltyAttack, label: "Status Penalty" });
  if (attacker.frightened > 0) mods.push({ type: "status", value: -attacker.frightened, label: "Frightened" });
  if (attacker.sickened > 0) mods.push({ type: "status", value: -attacker.sickened, label: "Sickened" });
  if ((strike.isRanged || strike.finesse) && attacker.clumsy > 0) {
    mods.push({ type: "status", value: -attacker.clumsy, label: "Clumsy" });
  } else if (!strike.isRanged && !strike.finesse && attacker.enfeebled > 0) {
    mods.push({ type: "status", value: -attacker.enfeebled, label: "Enfeebled" });
  }

  if (strike.backswing && attacker.lastAttackMissed) mods.push({ type: "circumstance", value: 1, label: "Backswing" });
  if (strike.sweep && attacker.lastTargetId && attacker.lastTargetId !== target.runtimeId) {
    mods.push({ type: "circumstance", value: 1, label: "Sweep" });
  }
  if (attacker.aidCircBonus > 0) mods.push({ type: "circumstance", value: attacker.aidCircBonus, label: "Aid" });
  if (attacker.prone) mods.push({ type: "circumstance", value: -2, label: "Prone" });

  if (runicPotencyUpgrade > 0) mods.push({ type: "untyped", value: runicPotencyUpgrade, label: "Runic Weapon" });
  if (mapPenalty > 0) mods.push({ type: "untyped", value: -mapPenalty, label: "MAP" });
  if (rangePenalty > 0) mods.push({ type: "untyped", value: -rangePenalty, label: "Range" });
  if (volleyPenalty > 0) mods.push({ type: "untyped", value: -volleyPenalty, label: "Volley" });

  const stacked = stackTypedModifiers(mods);
  return {
    legal: true,
    total: strike.attackMod + attacker.atkOverride + stacked.total,
    ledger: stacked
  };
}

/**
 * Compute exact nonlinear expected post-IWR damage of a Strike against `target` without touching combat RNG.
 */
function estimateStrikeEV(
  attacker,
  strike,
  target,
  allUnits,
  options,
  { mapStep = 0, viciousExtraDice = 0, mapOverridePenalty = null, allowPrecision = true } = {}
) {
  const atkRes = getEffectiveStrikeAttack(attacker, strike, target, allUnits, options, {
    mapStep,
    mapPenaltyOverride: mapOverridePenalty
  });
  if (!atkRes.legal) return 0;

  const offGuard = isTargetOffGuardTo(attacker, target, strike, allUnits, options);
  const effAc = getEffectiveAC(target, { attacker, strike, allUnits, options });
  const probs = computeDegreeProbabilities(atkRes.total, effAc, { fortune: attacker.sureStrikeActive });

  const flatDc = getTargetingFlatCheckDC(attacker, target);
  const hitGateProb = flatDc <= 1 ? 1 : flatDc >= 21 ? 0 : (21 - flatDc) / 20;
  if (hitGateProb <= 0) return 0;

  const instances = buildStrikeInstances(attacker, strike, target, {
    offGuard,
    viciousExtraDice,
    mapStep,
    allowPrecision
  });
  const instant = instances.filter((i) => i.category !== "persistent");
  const persist = instances.filter((i) => i.category === "persistent");

  const critImmune = hasImmunity(target.iwr, "critical-hits");
  const iwrMode = options.iwrMode || "remaster";

  // Augment target IWR with Thaumaturge Personal Antithesis if active against this target
  let targetIwr = target.iwr;
  if (attacker.exploitedTargetId === target.runtimeId && attacker.exploitWeaknessValue > 0 && !attacker.exploitUsesMortalWeakness) {
    targetIwr = {
      ...target.iwr,
      weaknesses: [
        ...(target.iwr?.weaknesses ?? []),
        { type: "personal-antithesis", value: attacker.exploitWeaknessValue, exceptions: [], applyOnce: true }
      ]
    };
    if (instant.length > 0) {
      instant[0] = { ...instant[0], traits: [...(instant[0].traits ?? []), "personal-antithesis"] };
    }
  }

  const evHit = expectedMitigatedDamage(instant, targetIwr, {
    mode: iwrMode,
    minResult: 1
  }).expected;

  const evCrit = expectedMitigatedDamage(instant, targetIwr, {
    mode: iwrMode,
    double: !critImmune,
    critExtrasOnly: critImmune,
    deadlyDie: strike.deadlyDie,
    deadlyDiceCount: strike.deadlyDiceCount || 1,
    fatalDie: strike.fatalDie,
    minResult: 1,
    isCritical: true
  }).expected;

  let persistHitEv = 0;
  for (const p of persist) {
    if (p.type === "bleed" && (target.isUndead || target.isConstruct)) continue;
    persistHitEv += expectedDiceValue(p.formula, { minResult: 1 }) * 2.2;
  }
  let critSpecPersistEv = 0;
  for (const cp of strike.critPersistentRiders ?? []) {
    if (cp.type === "bleed" && (target.isUndead || target.isConstruct)) continue;
    critSpecPersistEv += expectedDiceValue(cp.formula, { minResult: 1 }) * 2.2;
  }

  return (
    hitGateProb *
    (probs[DEGREE.SUCCESS] * (evHit + persistHitEv) +
      probs[DEGREE.CRIT_SUCCESS] * (evCrit + persistHitEv * 2 + critSpecPersistEv))
  );
}

function addPersistentDamage(target, formula, type, sourceUnit, { logLines, round }) {
  if (!isAlive(target)) return;
  const normType = String(type || "bleed").toLowerCase();
  if (normType === "bleed" && (target.isUndead || target.isConstruct)) return;
  if (hasImmunity(target.iwr, normType)) return;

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
 * Reposition a newly knocked-out PC's initiative directly before `actingUnit` in `turnOrder`,
 * marking `actedThisRound` so every ally gets a turn before the downed PC's first Recovery Check
 * and no combatant's turn is ever skipped or duplicated.
 */
function repositionDownedInitiative(downedUnit, actingUnit, turnContext) {
  if (!turnContext || !actingUnit || downedUnit.runtimeId === actingUnit.runtimeId) return;
  const { turnOrder, actedThisRound } = turnContext;
  const oldIdx = turnOrder.indexOf(downedUnit);
  if (oldIdx === -1) return;
  turnOrder.splice(oldIdx, 1);
  const actorIdx = turnOrder.indexOf(actingUnit);
  const insertIdx = actorIdx === -1 ? 0 : actorIdx;
  turnOrder.splice(insertIdx, 0, downedUnit);
  actedThisRound.add(downedUnit.runtimeId);
}

/**
 * Dispatch Champion's Reaction (`Retributive Strike`, `Glimpse of Redemption`, `Liberating Step`, `Flash of Grandeur`)
 * when an ally within 15 ft takes damage from an enemy.
 */
function maybeDispatchChampionReaction(attacker, target, incomingDamage, allUnits, ctx) {
  if (!attacker || incomingDamage <= 0 || attacker.side === target.side) return { resisted: 0, note: "" };

  for (const ally of allUnits) {
    if (ally.side !== target.side || ally.runtimeId === target.runtimeId) continue;
    if (!canUseReaction(ally) || !ally.tactics?.championReaction || !ally.riders?.championReaction) continue;
    if (getDistanceFt(ally, target, ctx.options) > 15) continue;

    const resistVal = 2 + Math.max(1, ally.level);
    const resisted = Math.min(incomingDamage, resistVal);
    ally.reactionAvailable = false;
    ally.reactionsUsed += 1;
    target.damagePrevented += resisted;

    const cause = ally.riders.championReaction;
    let extraNote = "";

    if (cause === "glimpse-of-redemption" && isActive(attacker)) {
      attacker.enfeebled = Math.max(attacker.enfeebled, 2);
      attacker.enfeebledRounds = Math.max(attacker.enfeebledRounds, 1);
      extraNote = `, ${attacker.name} Enfeebled 2`;
    } else if (cause === "liberating-step") {
      if (target.grabbed || target.restrained) {
        target.grabbed = false;
        target.restrained = false;
        target.grabbedById = null;
        extraNote = ", freed from Grab";
      }
    } else if (cause === "flash-of-grandeur" && isActive(attacker)) {
      attacker.dazzledRounds = Math.max(attacker.dazzledRounds, 1);
      attacker.offGuardRounds = Math.max(attacker.offGuardRounds, 1);
      extraNote = `, ${attacker.name} Dazzled`;
    } else if (cause === "retributive-strike" && isActive(attacker)) {
      const melee = ally.strikes.find((s) => !s.isRanged && s.isHeld !== false);
      if (melee && isWithinMeleeReach(ally, attacker, melee.reach || 5, ctx.options)) {
        // Schedule immediate retaliation after resolving ally damage reduction
        ctx.pendingRetributiveStrike = { champion: ally, strike: melee, foe: attacker };
      }
    }

    return {
      resisted,
      note: ` [${ally.name} Champion Reaction -${resisted}${extraNote}]`
    };
  }

  return { resisted: 0, note: "" };
}

/**
 * Apply typed damage instances to a defender, handling Remaster/per-instance IWR, Regeneration suppression,
 * Champion's Reaction, physical & cantrip Shield Block, Temp HP, Ferocity, PC Dying/Wounded/Doomed & initiative shift.
 */
function applyDamageToTarget(
  attacker,
  target,
  rawInstances,
  {
    isCrit = false,
    isPhysical = false,
    isNonlethal = false,
    isSpell = false,
    rng,
    options,
    logLines,
    round,
    label,
    turnContext = null
  }
) {
  // Augment IWR with Thaumaturge Exploit Vulnerability if attacker exploited this target
  let effectiveIwr = target.iwr;
  const taggedInstances = rawInstances.map((inst, idx) => {
    if (idx === 0 && attacker && attacker.exploitedTargetId === target.runtimeId && attacker.exploitWeaknessValue > 0) {
      if (attacker.exploitUsesMortalWeakness) {
        return { ...inst, traits: [...(inst.traits ?? []), "mortal-weakness"] };
      }
      return { ...inst, traits: [...(inst.traits ?? []), "personal-antithesis"] };
    }
    return inst;
  });

  if (attacker && attacker.exploitedTargetId === target.runtimeId && attacker.exploitWeaknessValue > 0) {
    const wkType = attacker.exploitUsesMortalWeakness ? "mortal-weakness" : "personal-antithesis";
    effectiveIwr = {
      ...target.iwr,
      weaknesses: [
        ...(target.iwr?.weaknesses ?? []),
        { type: wkType, value: attacker.exploitWeaknessValue, exceptions: [], applyOnce: true }
      ]
    };
  }

  const iwrRes = applyIWR(taggedInstances, effectiveIwr, {
    mode: options.iwrMode || "remaster",
    isSpell,
    isCritical: isCrit
  });

  if (attacker) {
    attacker.rawDamageDealt += iwrRes.rawTotal;
    target.knownObservedIwrTargets?.add?.(target.runtimeId);
  }
  target.damagePrevented += iwrRes.prevented;

  // Check Regeneration deactivation damage types (e.g. acid / fire vs Troll)
  if (target.riders?.regeneration?.suppressedBy?.length > 0 && iwrRes.total > 0) {
    const dealtTypes = new Set(taggedInstances.filter((x) => x.amount > 0).map((x) => String(x.type || "").toLowerCase()));
    if (target.riders.regeneration.suppressedBy.some((t) => dealtTypes.has(t))) {
      target.regenSuppressedRounds = Math.max(target.regenSuppressedRounds, 2);
    }
  }

  let finalDmg = iwrRes.total;
  const reactionCtx = { options, pendingRetributiveStrike: null };

  // 1. Champion's Reaction (ally within 15 ft)
  const champRes =
    turnContext?.allUnits && finalDmg > 0
      ? maybeDispatchChampionReaction(attacker, target, finalDmg, turnContext.allUnits, reactionCtx)
      : { resisted: 0, note: "" };
  finalDmg = Math.max(0, finalDmg - champRes.resisted);

  // 2. Physical Shield Block OR Magical Shield Cantrip Block
  let shieldNote = "";
  if (
    finalDmg > 0 &&
    isPhysical &&
    target.tactics?.shieldBlock &&
    target.shield?.hasShieldBlock !== false &&
    canUseReaction(target) &&
    target.shield?.raised &&
    !target.shield.broken &&
    !target.shield.destroyed &&
    finalDmg >= Math.max(3, Math.floor(target.shield.hardness * 0.5))
  ) {
    const sb = applyShieldBlock(finalDmg, target.shield, { mutate: true });
    target.reactionAvailable = false;
    target.reactionsUsed += 1;
    target.damagePrevented += sb.blocked;
    finalDmg = sb.finalDamage;
    shieldNote = ` [Shield Block -${sb.blocked}${sb.destroyedNow ? ", shield DESTROYED!" : sb.brokenNow ? ", shield BROKEN!" : ""}]`;
  } else if (
    finalDmg > 0 &&
    target.shieldCantripRaised &&
    !target.shieldCantripLockedOut &&
    canUseReaction(target) &&
    finalDmg >= 4
  ) {
    const scb = applyShieldCantripBlock(finalDmg, target.shieldCantripRank || 1);
    target.reactionAvailable = false;
    target.reactionsUsed += 1;
    target.shieldCantripRaised = false;
    target.shieldCantripLockedOut = true;
    target.damagePrevented += scb.blocked;
    finalDmg = scb.finalDamage;
    shieldNote = ` [Shield Spell Block -${scb.blocked}, 10m cooldown]`;
  }

  // 3. Temporary HP buffer
  if (finalDmg > 0 && target.tempHp > 0) {
    const absorbed = Math.min(target.tempHp, finalDmg);
    target.tempHp -= absorbed;
    target.damagePrevented += absorbed;
    finalDmg -= absorbed;
  }

  // 4. Actual HP subtraction & Overkill tracking
  let actualHpLost = 0;
  if (finalDmg > 0) {
    const beforeHp = target.hp;
    target.hp = Math.max(0, target.hp - finalDmg);
    actualHpLost = beforeHp - target.hp;
    const overkill = Math.max(0, finalDmg - actualHpLost);
    target.damageTaken += actualHpLost;
    if (attacker) {
      attacker.damageDealt += actualHpLost;
      attacker.overkillDamage += overkill;
    }
  }

  // 5. Monster Ferocity reaction before falling to 0 HP
  let koNote = "";
  if (target.hp <= 0 && !target.dead && target.riders?.ferocity && canUseReaction(target)) {
    const deathCap = 4 - target.doomed;
    if (target.wounded + 1 < deathCap) {
      target.reactionAvailable = false;
      target.reactionsUsed += 1;
      target.hp = 1;
      target.wounded += 1;
      koNote = ` [Ferocity! Stays at 1 HP, Wounded ${target.wounded}]`;
    }
  }

  // 6. Zero HP, Unconsciousness, Regeneration, Dying/Wounded/Doomed & Initiative Reorder
  if (target.hp <= 0 && !target.dead) {
    target.wasDowned = true;
    // Release any grapples held by knocked-out unit
    if (turnContext?.allUnits) {
      for (const u of turnContext.allUnits) {
        if (u.grabbedById === target.runtimeId) {
          u.grabbed = false;
          u.restrained = false;
          u.grabbedById = null;
        }
      }
    }

    const hasActiveRegen =
      Boolean(target.riders?.regeneration) && target.regenSuppressedRounds <= 0;
    const deathThreshold = (target.riders?.diehard ? 5 : 4) - target.doomed;

    // Massive Damage instant death check (Player Core p.411: single hit >= 2 * maxHp from full/remaining)
    const massiveDeath = finalDmg >= target.maxHp * 2 && !hasActiveRegen;

    if (massiveDeath) {
      target.dead = true;
      target.unconscious = true;
      koNote = " -> DEAD (Massive Damage)!";
    } else if (isNonlethal && !hasImmunity(target.iwr, "nonlethal")) {
      target.unconscious = true;
      target.prone = true;
      target.dying = 0;
      koNote = " -> UNCONSCIOUS (Nonlethal, 0 HP)";
    } else if ((target.isPC && options.pcDyingRules) || hasActiveRegen) {
      if (!target.unconscious) {
        target.unconscious = true;
        target.prone = true;
        target.raging = false;
        target.tempHp = 0;
        repositionDownedInitiative(target, turnContext?.actingUnit ?? attacker, turnContext);

        if (hasActiveRegen) {
          target.dying = Math.min(3, isCrit ? 2 : 1);
          koNote = ` -> UNCONSCIOUS (Regeneration active, Dying ${target.dying})`;
        } else {
          target.dying = (isCrit ? 2 : 1) + target.wounded;
          if (target.dying >= deathThreshold) {
            if (options.useHeroPoints && target.heroPoints > 0) {
              target.heroPoints = 0;
              target.dying = 0;
              koNote = " -> Heroic Recovery! Stabilized at 0 HP";
            } else {
              target.dead = true;
              koNote = ` -> DEAD (Dying ${target.dying})!`;
            }
          } else {
            koNote = ` -> UNCONSCIOUS (Dying ${target.dying})`;
          }
        }
      } else if (!hasActiveRegen) {
        target.dying += isCrit ? 2 : 1;
        if (target.dying >= deathThreshold) {
          if (options.useHeroPoints && target.heroPoints > 0) {
            target.heroPoints = 0;
            target.dying = 0;
            koNote = " -> Heroic Recovery! Stabilized at 0 HP";
          } else {
            target.dead = true;
            koNote = ` -> DEAD (Dying ${target.dying})!`;
          }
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
      iwrRes.immuneCount > 0 && finalDmg === 0
        ? " (Immune)"
        : iwrRes.bonusWeakness > 0
          ? ` (+${iwrRes.bonusWeakness} weak)`
          : iwrRes.prevented > 0
            ? ` (-${iwrRes.prevented} res)`
            : "";
    logLines.push(
      `R${round}: ${label} -> ${actualHpLost} HP lost${iwrTag}${champRes.note}${shieldNote} (${target.name} ${target.hp}/${target.maxHp} HP)${koNote}`
    );
  }

  // Execute Champion's Retributive Strike after resolving the triggering damage
  if (reactionCtx.pendingRetributiveStrike && isActive(reactionCtx.pendingRetributiveStrike.foe)) {
    const { champion, strike, foe } = reactionCtx.pendingRetributiveStrike;
    executeStrike(champion, strike, foe, turnContext.allUnits, {
      rng,
      options,
      logLines,
      round,
      turnContext,
      mapStepOverride: 0,
      countTowardMap: false,
      tag: "Retributive Strike"
    });
  }

  return actualHpLost;
}

/**
 * Apply healing to an eligible target, respecting undead/construct vitality/void rules,
 * waking unconscious allies (while leaving them Prone per RAW), and tracking effective vs wasted healing.
 */
function applyHealingToTarget(
  healer,
  target,
  amount,
  { isVitality = false, isVoid = false, logLines, round, label }
) {
  if (target.dead || target.isConstruct) return 0;
  if (isVitality && target.hasVoidHealing) return 0;
  if (isVoid && !target.hasVoidHealing) return 0;

  const healAmt = Math.max(0, Math.floor(amount));
  if (healAmt <= 0) return 0;

  const wasUnconscious = target.unconscious;
  const wasDying = target.dying > 0;
  const before = target.hp;
  target.hp = Math.min(target.maxHp, target.hp + healAmt);
  const actual = target.hp - before;
  const wasted = Math.max(0, healAmt - actual);

  if (healer) {
    healer.healingDone += actual;
    healer.healingWasted += wasted;
  }

  let wakeNote = "";
  if (wasUnconscious && target.hp > 0) {
    target.unconscious = false;
    target.revivedCount += 1;
    if (wasDying) {
      target.dying = 0;
      target.wounded = Math.min(4, target.wounded + 1);
      wakeNote = ` (Revived! Wounded ${target.wounded}, Prone)`;
    } else {
      wakeNote = " (Woke up, Prone)";
    }
  }

  if (logLines) {
    logLines.push(
      `R${round}: ${label} heals ${target.name} for ${actual} HP${wasted > 0 ? ` (${wasted} excess)` : ""} (${target.hp}/${target.maxHp} HP)${wakeNote}`
    );
  }
  return actual;
}

/**
 * Apply weapon Critical Specialization effect when `strike.critSpecAvailable` is true.
 */
function applyWeaponCritSpecialization(attacker, strike, target, allUnits, { rng, options, logLines, round, turnContext }) {
  if (!strike.critSpecAvailable || !strike.weaponGroup || !isActive(target)) return;
  const grp = strike.weaponGroup;
  if (grp === "sword") {
    target.offGuardRounds = Math.max(target.offGuardRounds, 1);
  } else if (grp === "spear") {
    target.clumsy = Math.max(target.clumsy, 1);
    target.clumsyRounds = Math.max(target.clumsyRounds, 1);
  } else if (grp === "hammer" || grp === "flail") {
    const saveStat = grp === "flail" ? "reflex" : "fortitude";
    const chk = rollCheck(getEffectiveSave(target, saveStat), attacker.classDC, rng, {
      degreeAdjustments: getSaveDegreeAdjustments(target, saveStat)
    });
    if (chk.degree <= DEGREE.FAIL) {
      target.prone = true;
      if (logLines) logLines.push(`R${round}: ${target.name} knocked Prone by ${strike.name} critical specialization!`);
    }
  } else if (grp === "brawling") {
    const chk = rollCheck(getEffectiveSave(target, "fortitude"), attacker.classDC, rng, {
      degreeAdjustments: getSaveDegreeAdjustments(target, "fortitude")
    });
    if (chk.degree <= DEGREE.FAIL) {
      target.slowed = Math.max(target.slowed, 1);
      target.slowedRounds = Math.max(target.slowedRounds, 1);
    }
  } else if (grp === "firearm" || grp === "sling") {
    const chk = rollCheck(getEffectiveSave(target, "fortitude"), attacker.classDC, rng, {
      degreeAdjustments: getSaveDegreeAdjustments(target, "fortitude")
    });
    if (chk.degree <= DEGREE.FAIL) {
      target.stunned = Math.max(target.stunned, 1);
    }
  } else if (grp === "knife" || grp === "dart") {
    const pot = strike.potencyRune || 0;
    addPersistentDamage(target, pot > 0 ? `1d6+${pot}` : "1d6", "bleed", attacker, { logLines, round });
  } else if (grp === "axe") {
    const splashTarget = allUnits.find(
      (u) =>
        u.side === target.side &&
        u.runtimeId !== target.runtimeId &&
        isActive(u) &&
        isWithinMeleeReach(attacker, u, strike.reach || 5, options) &&
        getDistanceFt(target, u, options) <= 5
    );
    if (splashTarget) {
      const dieFaces = parseDiceFormula(strike.damageInstances[0]?.formula || "1d8").terms[0]?.faces || 8;
      const axeAmt = rollDie(dieFaces, rng);
      applyDamageToTarget(
        attacker,
        splashTarget,
        [{ amount: axeAmt, type: strike.damageInstances[0]?.type || "slashing", isMagical: strike.isMagical }],
        { isPhysical: true, rng, options, logLines, round, label: `${attacker.name} [Axe Crit Cleave]`, turnContext }
      );
    }
  }
}

/**
 * Execute a single Strike (or return rolled instances when `deferDamageApplication = true` for combined-damage
 * activities like Double Slice, Flurry of Blows, Twin Takedown, and Hunted Shot!).
 */
function executeStrike(
  attacker,
  strike,
  target,
  allUnits,
  {
    rng,
    options,
    logLines,
    round,
    turnContext = null,
    mapStepOverride = null,
    mapPenaltyOverride = null,
    viciousExtraDice = 0,
    countTowardMap = true,
    exactingStrike = false,
    snaggingStrike = false,
    isFinisher = false,
    allowPrecision = true,
    deferDamageApplication = false,
    tag = ""
  }
) {
  if (strike.hands === 2) {
    attacker.usedTwoHandedThisTurn = true;
  }

  // Ranged Strikes in melee reach provoke Reactive Strikes!
  if (strike.isRanged && turnContext?.allUnits) {
    dispatchReactiveStrikes(attacker, turnContext.allUnits, {
      rng,
      options,
      logLines,
      round,
      turnContext,
      triggerKind: "ranged",
      triggerReason: `ranged ${strike.name}`
    });
    if (!canAct(attacker)) {
      return deferDamageApplication ? { hit: false, isCrit: false, rolled: [], persistent: [] } : 0;
    }
  }

  const labelPrefix = tag
    ? `${attacker.name} [${tag}: ${strike.name}]`
    : `${attacker.name} strikes ${target.name} (${strike.name})`;

  // Concealed / Blinded / Dazzled targeting flat check
  const flatDc = getTargetingFlatCheckDC(attacker, target);
  if (flatDc > 1) {
    const fc = resolveFlatCheck(flatDc, rng);
    if (!fc.passed) {
      attacker.sureStrikeActive = false;
      if (countTowardMap) {
        attacker.attacksMadeThisTurn += 1;
        attacker.lastAttackMissed = true;
        attacker.lastTargetId = target.runtimeId;
      }
      if (logLines) logLines.push(`R${round}: ${labelPrefix} misses concealment/vision flat check (DC ${flatDc})`);
      return deferDamageApplication ? { hit: false, isCrit: false, rolled: [], persistent: [] } : 0;
    }
  }

  const mapStep = mapStepOverride !== null ? mapStepOverride : attacker.attacksMadeThisTurn;
  const atkRes = getEffectiveStrikeAttack(attacker, strike, target, allUnits, options, {
    mapStep,
    mapPenaltyOverride
  });

  // Defender Nimble Dodge reaction check
  let usedNimbleDodge = false;
  if (
    target.riders?.nimbleDodge &&
    canUseReaction(target) &&
    !target.shield?.raised &&
    !target.shieldCantripRaised
  ) {
    usedNimbleDodge = true;
    target.reactionAvailable = false;
    target.reactionsUsed += 1;
  }

  const offGuard = isTargetOffGuardTo(attacker, target, strike, allUnits, options);
  const effAc = getEffectiveAC(target, {
    attacker,
    strike,
    allUnits,
    options,
    includeNimbleDodge: usedNimbleDodge
  });

  const fortune = attacker.sureStrikeActive;
  attacker.sureStrikeActive = false;
  attacker.aidCircBonus = 0;

  let check = rollCheck(atkRes.total, effAc, rng, { fortune });
  // Keen rune: natural 19 on a Strike that hits is a critical success!
  if (strike.keen && check.d20 === 19 && check.degree === DEGREE.SUCCESS) {
    check = { ...check, degree: DEGREE.CRIT_SUCCESS };
  }

  if (countTowardMap) {
    const skipMapIncrement = exactingStrike && check.degree === DEGREE.FAIL;
    if (!skipMapIncrement) attacker.attacksMadeThisTurn += 1;
    attacker.lastAttackMissed = check.degree <= DEGREE.FAIL;
    attacker.lastTargetId = target.runtimeId;
  }
  if (strike.reload > 0) {
    attacker.needsReload.add(strike.id);
  }
  if (isFinisher) {
    attacker.panacheActive = false;
    attacker.finisherUsedThisTurn = true;
  }

  // Confident Finisher deals half Precise Strike damage on a Failure (not Crit Fail)!
  if (check.degree <= DEGREE.FAIL) {
    if (isFinisher && check.degree === DEGREE.FAIL && (attacker.riders?.preciseStrikeDice ?? 0) > 0) {
      const halfPrecise = rollDiceFormula(`${attacker.riders.preciseStrikeDice}d6`, rng, { half: true, minResult: 1 });
      const baseType = strike.damageInstances[0]?.type || "piercing";
      applyDamageToTarget(
        attacker,
        target,
        [{ amount: halfPrecise, type: baseType, category: "precision", isMagical: strike.isMagical, traits: ["precision"] }],
        { isPhysical: true, rng, options, logLines, round, label: `${labelPrefix} [Finisher Glance]`, turnContext }
      );
    } else if (logLines) {
      logLines.push(
        `R${round}: ${labelPrefix} rolls ${check.d20}+${atkRes.total}=${check.total} vs AC ${effAc}${usedNimbleDodge ? " (Nimble Dodge)" : ""} (${DEGREE_LABELS[check.degree]})`
      );
    }
    return deferDamageApplication ? { hit: false, isCrit: false, rolled: [], persistent: [] } : 0;
  }

  const isCrit = check.degree === DEGREE.CRIT_SUCCESS;
  const critImmune = hasImmunity(target.iwr, "critical-hits");
  const doubleDamage = isCrit && !critImmune;
  const critExtrasOnly = isCrit && critImmune;

  const instances = buildStrikeInstances(attacker, strike, target, {
    offGuard,
    viciousExtraDice,
    mapStep: Math.min(2, Math.max(0, mapStep)),
    allowPrecision,
    isFinisher
  });

  if (
    allowPrecision &&
    attacker.riders?.huntersEdge === "precision" &&
    attacker.huntedPreyId === target.runtimeId
  ) {
    attacker.precisionEdgeUsedThisTurn = true;
  }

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

  const pickCritBonus =
    isCrit && strike.critSpecAvailable && strike.weaponGroup === "pick"
      ? 2 * Math.max(1, strike.strikingDice || 1)
      : 0;

  const rolled = instantInstances.map(({ inst, isPrimary }) => ({
    ...inst,
    amount:
      rollDiceFormula(inst.formula, rng, {
        double: doubleDamage,
        critExtrasOnly,
        deadlyDie: isPrimary ? strike.deadlyDie : 0,
        deadlyDiceCount: strike.deadlyDiceCount || 1,
        fatalDie: isPrimary ? strike.fatalDie : 0,
        minResult: 1
      }) + (isPrimary ? pickCritBonus : 0)
  }));

  if (snaggingStrike) {
    target.offGuardRounds = Math.max(target.offGuardRounds, 1);
  }
  if (isCrit && strike.propertyRunes?.includes("fearsome")) {
    target.frightened = Math.max(target.frightened, 1);
  } else if (isCrit && strike.propertyRunes?.includes("greaterFearsome")) {
    target.frightened = Math.max(target.frightened, 2);
  }

  const allPersist = [...persistentInstances];
  if (isCrit && Array.isArray(strike.critPersistentRiders)) {
    for (const cp of strike.critPersistentRiders) allPersist.push({ ...cp, preScaled: true });
  }

  if (deferDamageApplication) {
    return {
      hit: true,
      isCrit,
      degree: check.degree,
      check,
      effAc,
      rolled,
      persistent: allPersist.map((p) => ({
        formula: doubleDamage && !p.preScaled ? doubleDiceFormulaString(p.formula) : p.formula,
        type: p.type
      }))
    };
  }

  const isPhysical = ["bludgeoning", "piercing", "slashing"].includes(instantInstances[0]?.inst?.type);
  const dealt = applyDamageToTarget(attacker, target, rolled, {
    isCrit,
    isPhysical,
    isNonlethal: Boolean(strike.nonlethal),
    rng,
    options,
    logLines,
    round,
    turnContext,
    label: `${labelPrefix} [${check.total} vs AC ${effAc}: ${DEGREE_LABELS[check.degree]}]`
  });

  for (const pInst of allPersist) {
    const pFormula = doubleDamage && !pInst.preScaled ? doubleDiceFormulaString(pInst.formula) : pInst.formula;
    addPersistentDamage(target, pFormula, pInst.type, attacker, { logLines, round });
  }

  if (isCrit) {
    applyWeaponCritSpecialization(attacker, strike, target, allUnits, { rng, options, logLines, round, turnContext });
  }

  // Free-action Monster Improved Grab / Improved Knockdown on hit (0 MAP, 0 actions!)
  if (isActive(target) && strike.monsterImprovedGrab && typeof attacker.skills.athletics === "number") {
    const fortDc = 10 + getEffectiveSave(target, "fortitude");
    const gChk = rollCheck(attacker.skills.athletics - attacker.frightened, fortDc, rng);
    if (gChk.degree >= DEGREE.SUCCESS) {
      target.grabbed = true;
      target.restrained = gChk.degree === DEGREE.CRIT_SUCCESS;
      target.grabbedById = attacker.runtimeId;
      if (logLines) logLines.push(`R${round}: ${attacker.name} [Improved Grab] grabs ${target.name}!`);
    }
  } else if (isActive(target) && strike.monsterImprovedKnockdown && typeof attacker.skills.athletics === "number") {
    const refDc = 10 + getEffectiveSave(target, "reflex");
    const kChk = rollCheck(attacker.skills.athletics - attacker.frightened, refDc, rng);
    if (kChk.degree >= DEGREE.SUCCESS) {
      target.prone = true;
      if (logLines) logLines.push(`R${round}: ${attacker.name} [Improved Knockdown] knocks ${target.name} Prone!`);
    }
  } else if (strike.monsterGrab) {
    attacker.eligibleMonsterGrabTargetId = target.runtimeId;
  } else if (strike.monsterKnockdown) {
    attacker.eligibleMonsterKnockdownTargetId = target.runtimeId;
  }

  return dealt;
}

/**
 * Dispatch Reactive Strikes from eligible threatening foes.
 * - Fires on `manipulate`, `ranged`, `move-stand`, or `move-stride` (`reactorAllowlist` enforces max 1 per move per foe!).
 * - On `CRIT_SUCCESS` against a `manipulate` action, returns `{ disrupted: true }`!
 */
function dispatchReactiveStrikes(
  provoker,
  allUnits,
  { rng, options, logLines, round, turnContext, triggerKind, triggerReason, reactorAllowlist = null }
) {
  let disrupted = false;
  const allowSet = Array.isArray(reactorAllowlist) ? new Set(reactorAllowlist) : null;

  for (const foe of allUnits) {
    if (foe.side === provoker.side || !canUseReaction(foe) || !foe.tactics?.reactiveStrike) continue;
    if (allowSet && !allowSet.has(foe.runtimeId)) continue;
    const meleeStrike = foe.strikes.find((s) => !s.isRanged && s.isHeld !== false);
    if (!meleeStrike) continue;
    if (!allowSet && !isWithinMeleeReach(foe, provoker, meleeStrike.reach || 5, options)) continue;

    foe.reactionAvailable = false;
    foe.reactionsUsed += 1;

    const res = executeStrike(foe, meleeStrike, provoker, allUnits, {
      rng,
      options,
      logLines,
      round,
      turnContext,
      mapStepOverride: 0,
      countTowardMap: false,
      deferDamageApplication: true,
      tag: `Reactive Strike on ${triggerReason}`
    });

    if (res.hit) {
      const isPhysical = ["bludgeoning", "piercing", "slashing"].includes(res.rolled[0]?.type);
      applyDamageToTarget(foe, provoker, res.rolled, {
        isCrit: res.isCrit,
        isPhysical,
        isNonlethal: Boolean(meleeStrike.nonlethal),
        rng,
        options,
        logLines,
        round,
        turnContext,
        label: `${foe.name} [Reactive Strike on ${triggerReason}: ${DEGREE_LABELS[res.degree]}]`
      });
      for (const p of res.persistent) {
        addPersistentDamage(provoker, p.formula, p.type, foe, { logLines, round });
      }
      if (res.isCrit && triggerKind === "manipulate") {
        disrupted = true;
        if (logLines) logLines.push(`R${round}: ${provoker.name}'s ${triggerReason} is DISRUPTED by ${foe.name}'s critical Reactive Strike!`);
      }
    }

    if (!canAct(provoker) || disrupted) break;
  }

  return { disrupted };
}

/**
 * Check Grabbed (`DC 5`) and Stupefied (`DC 5 + stupefied`) flat checks before resolving manipulate/spell actions.
 */
function checkActionDisruptionGates(unit, { isManipulate = false, isSpell = false, rng, logLines, round, actionName }) {
  if (isManipulate && unit.grabbed) {
    const fc = resolveFlatCheck(5, rng);
    if (!fc.passed) {
      if (logLines) logLines.push(`R${round}: ${unit.name}'s ${actionName} is disrupted while Grabbed (failed DC 5 flat check)!`);
      return true;
    }
  }
  if (isSpell && unit.stupefied > 0) {
    const dc = 5 + unit.stupefied;
    const fc = resolveFlatCheck(dc, rng);
    if (!fc.passed) {
      if (logLines) logLines.push(`R${round}: ${unit.name}'s ${actionName} is disrupted by Stupefied ${unit.stupefied} (failed DC ${dc} flat check)!`);
      return true;
    }
  }
  return false;
}

function prioritizeTargets(attacker, enemies, options) {
  if (options.targetPolicy === "spread") {
    return [...enemies].sort(
      (a, b) =>
        getDistanceFt(attacker, a, options) - getDistanceFt(attacker, b, options) ||
        a.hp - b.hp ||
        a.runtimeId.localeCompare(b.runtimeId)
    );
  }
  return [...enemies].sort((a, b) => {
    const scoreA =
      (a.hp / Math.max(1, a.maxHp)) * 0.55 +
      (a.hp / 120) * 0.35 +
      getDistanceFt(attacker, a, options) * 0.0025;
    const scoreB =
      (b.hp / Math.max(1, b.maxHp)) * 0.55 +
      (b.hp / 120) * 0.35 +
      getDistanceFt(attacker, b, options) * 0.0025;
    return scoreA - scoreB || a.runtimeId.localeCompare(b.runtimeId);
  });
}

/**
 * Generate all legal candidate actions for `unit` given current action budget (`actionsLeft`, `hasQuickenedToken`)
 * and score them analytically without touching any combat RNG.
 */
export function listLegalActions(unit, allUnits, actionsLeft, round, options = {}, { hasQuickenedToken = false } = {}) {
  const livingEnemies = allUnits.filter((u) => u.side !== unit.side && isActive(u));
  if (livingEnemies.length === 0) return [];

  const totalActionBudget = actionsLeft + (hasQuickenedToken ? 1 : 0);
  if (totalActionBudget <= 0) return [];

  // If only the restricted Haste quickened token remains, ONLY 1-action Stride or single Strike is legal!
  const quickenedOnlyRestriction = actionsLeft === 0 && hasQuickenedToken;

  const pWeights = POLICY_WEIGHTS[unit.policy] ?? POLICY_WEIGHTS.tactical;
  const isSimplePolicy = unit.policy === "simple-strikes" || unit.isMindless;

  const prioritizedEnemies = prioritizeTargets(unit, livingEnemies, options);
  const primaryTarget = prioritizedEnemies[0];
  const livingAllies = allUnits.filter((u) => u.side === unit.side && isActive(u));
  const downedAllies = allUnits.filter((u) => u.side === unit.side && !u.dead && u.unconscious);

  const candidates = [];

  // 0A. Escape when Restrained (blocks all attack/manipulate except Escape!) or Grabbed by dangerous foe
  if ((unit.restrained || (unit.grabbed && unit.isRangedRole)) && !quickenedOnlyRestriction && !unit.finisherUsedThisTurn && actionsLeft >= 1) {
    const grappler = allUnits.find((u) => u.runtimeId === unit.grabbedById && isActive(u));
    const escapeDc = grappler ? 10 + (grappler.skills?.athletics ?? grappler.level + 6) : 15 + unit.level;
    const bestEscMod = Math.max(
      unit.skills?.athletics ?? -99,
      unit.skills?.acrobatics ?? -99,
      unit.strikes.find((s) => s.traits?.includes("unarmed"))?.attackMod ?? unit.level + 4
    );
    const mapPen = computeMapPenalty(unit, grappler, true, unit.attacksMadeThisTurn);
    const probs = computeDegreeProbabilities(bestEscMod - mapPen - unit.frightened, escapeDc);
    const pFree = probs[DEGREE.SUCCESS] + probs[DEGREE.CRIT_SUCCESS];
    if (pFree > 0.1) {
      candidates.push({
        kind: "escape",
        actionCost: 1,
        usesQuickenedOnly: false,
        escapeMod: bestEscMod - mapPen - unit.frightened,
        escapeDc,
        score: (unit.restrained ? 32 : 16) * pFree,
        label: "Escape"
      });
    }
    if (unit.restrained) return candidates;
  }

  // 0B. Stand when Prone (1A move; high value before attacking or moving)
  if (unit.prone && actionsLeft >= 1 && !quickenedOnlyRestriction) {
    candidates.push({
      kind: "stand",
      actionCost: 1,
      score: 19 * pWeights.defense + 8,
      label: "Stand"
    });
  }

  // 0C. Sustain an active beneficial aura/debuff (1A concentrate)
  if (
    !isSimplePolicy &&
    !quickenedOnlyRestriction &&
    actionsLeft >= 1 &&
    unit.sustainedEffect &&
    !unit.sustainedThisTurn &&
    (!unit.raging)
  ) {
    candidates.push({
      kind: "sustain",
      actionCost: 1,
      score: 11 * pWeights.support,
      label: `Sustain (${unit.sustainedEffect.name})`
    });
  }

  // 1. Barbarian Rage activation (1A if not already entered via Quick-Tempered)
  if (
    !isSimplePolicy &&
    !quickenedOnlyRestriction &&
    unit.tactics.rage &&
    !unit.raging &&
    actionsLeft >= 1 &&
    unit.strikes.some((s) => !s.isRanged)
  ) {
    candidates.push({
      kind: "rage",
      actionCost: 1,
      score: (16 + (unit.riders?.rageDamage || 2) * 2.5) * pWeights.offense,
      label: "Rage"
    });
  }

  // 1B. Ranger Hunt Prey (1A) & Thaumaturge Exploit Vulnerability (1A) & Magus Recharge Spellstrike (1A)
  if (!isSimplePolicy && !quickenedOnlyRestriction && actionsLeft >= 1) {
    if (unit.riders?.huntPrey && (!unit.huntedPreyId || !livingEnemies.some((e) => e.runtimeId === unit.huntedPreyId))) {
      candidates.push({
        kind: "hunt-prey",
        actionCost: 1,
        target: primaryTarget,
        score: 17 * pWeights.offense,
        label: "Hunt Prey"
      });
    }
    if (
      unit.tactics?.exploitVulnerability &&
      unit.riders?.exploitVulnerability &&
      (!unit.exploitedTargetId || !livingEnemies.some((e) => e.runtimeId === unit.exploitedTargetId))
    ) {
      candidates.push({
        kind: "exploit-vulnerability",
        actionCost: 1,
        target: primaryTarget,
        score: (15 + Math.floor(unit.level / 2) * 2) * pWeights.offense,
        label: "Exploit Vulnerability"
      });
    }
    if (unit.tactics?.spellstrike && unit.riders?.spellstrike && !unit.spellstrikeCharged && !unit.raging) {
      candidates.push({
        kind: "recharge-spellstrike",
        actionCost: 1,
        score: 13 * pWeights.offense,
        label: "Recharge Spellstrike"
      });
    }
  }

  // 2. Emergency & Tactical Healing (Battle Medicine, 1A/2A/3A Heal, Soothe, Lay on Hands, Potions)
  if (!isSimplePolicy && !quickenedOnlyRestriction && isHealingAllowed(unit, options)) {
    const injuredAllies = [...downedAllies, ...livingAllies.filter((a) => a.hp < a.maxHp * 0.65 && !a.isConstruct)].sort(
      (a, b) => {
        if (a.unconscious !== b.unconscious) return a.unconscious ? -1 : 1;
        return a.hp / a.maxHp - b.hp / b.maxHp;
      }
    );

    if (injuredAllies.length > 0) {
      // Battle Medicine (requires Trained+ Medicine: skillRanks.medicine >= 1!)
      const medRank = unit.skillRanks?.medicine ?? 1;
      if (
        unit.tactics.battleMedicine &&
        unit.battleMedicineUsesRemaining > 0 &&
        typeof unit.skills.medicine === "number" &&
        medRank >= 1 &&
        actionsLeft >= 1
      ) {
        const bmPatient = injuredAllies.find(
          (p) => !p.hasVoidHealing && (!unit.battleMedicineTargets.has(p.runtimeId) || (unit.riders?.medicDedication && !unit.medicBypassUsed))
        );
        if (bmPatient) {
          const movePlan = planApproachMove(unit, bmPatient, 5, allUnits, options, { maxActions: actionsLeft - 1 });
          if (movePlan.reachable && movePlan.actionsNeeded + 1 <= actionsLeft) {
            const missingHp = Math.max(1, bmPatient.maxHp - bmPatient.hp);
            const urgencyMult = bmPatient.unconscious ? 3.2 : bmPatient.hp < bmPatient.maxHp * 0.3 ? 1.85 : 1.0;
            const dc = medRank >= 3 && unit.level >= 15 ? 30 : medRank >= 2 && unit.level >= 7 ? 20 : 15;
            const probs = computeDegreeProbabilities(unit.skills.medicine - unit.frightened - unit.sickened, dc);
            const medicBonus = unit.riders?.medicDedication && dc >= 20 ? (dc >= 30 ? 10 : 5) : 0;
            const forensicBonus = unit.riders?.forensicMedicine ? unit.level : 0;
            const baseHeal = (dc === 30 ? 39 : dc === 20 ? 19 : 9) + medicBonus + forensicBonus;
            const rawEv = probs[DEGREE.SUCCESS] * baseHeal + probs[DEGREE.CRIT_SUCCESS] * (baseHeal + 9) - probs[DEGREE.CRIT_FAIL] * 4.5;
            const cappedHeal = Math.min(missingHp, Math.max(0, rawEv)) + (bmPatient.unconscious ? 14 : 0);
            candidates.push({
              kind: "battle-medicine",
              actionCost: movePlan.actionsNeeded + 1,
              movePlan,
              target: bmPatient,
              dc,
              medicBonus: medicBonus + forensicBonus,
              score: ((cappedHeal * urgencyMult * pWeights.support) / (movePlan.actionsNeeded + 1)),
              label: "Battle Medicine"
            });
          }
        }
      }

      // Healing Spells (including 1A touch, 2A 30ft ranged, and 3A 30ft emanation Heal!)
      for (const sp of unit.spells) {
        if (sp.role !== "heal" || !canCastSpell(unit, sp)) continue;
        const patient = injuredAllies.find((p) => (sp.vitalityHealing ? !p.hasVoidHealing : true));
        if (!patient) continue;

        const missingHp = Math.max(1, patient.maxHp - patient.hp);
        const urgencyMult = patient.unconscious ? 3.4 : patient.hp < patient.maxHp * 0.3 ? 1.9 : 1.05;

        // Variant A: Standard 2A (or 1A Lay on Hands / Life Boost) single-target heal
        if (sp.actionCost <= actionsLeft) {
          const movePlan = planApproachMove(unit, patient, sp.rangeFt || 30, allUnits, options, {
            maxActions: actionsLeft - sp.actionCost
          });
          if (movePlan.reachable && movePlan.actionsNeeded + sp.actionCost <= actionsLeft) {
            const rawHeal = expectedDiceValue(sp.healFormula);
            const effHeal = Math.min(missingHp, rawHeal) + (patient.unconscious ? 16 : 0);
            const totalCost = movePlan.actionsNeeded + sp.actionCost;
            candidates.push({
              kind: "spell-heal",
              variantActions: sp.actionCost,
              actionCost: totalCost,
              movePlan,
              spell: sp,
              target: patient,
              formulaUsed: sp.healFormula,
              score: (effHeal * urgencyMult * pWeights.support) / totalCost,
              label: sp.name
            });
          }
        }

        // Variant B: 1-Action Touch Heal when actions are tight or adjacent
        if (sp.supportsThreeVariants && sp.oneActionFormula && actionsLeft >= 1) {
          const movePlan1 = planApproachMove(unit, patient, 5, allUnits, options, { maxActions: actionsLeft - 1 });
          if (movePlan1.reachable && movePlan1.actionsNeeded + 1 <= actionsLeft) {
            const rawHeal1 = expectedDiceValue(sp.oneActionFormula);
            const effHeal1 = Math.min(missingHp, rawHeal1) + (patient.unconscious ? 15 : 0);
            const totalCost1 = movePlan1.actionsNeeded + 1;
            candidates.push({
              kind: "spell-heal",
              variantActions: 1,
              actionCost: totalCost1,
              movePlan: movePlan1,
              spell: sp,
              target: patient,
              formulaUsed: sp.oneActionFormula,
              score: (effHeal1 * urgencyMult * pWeights.support) / totalCost1,
              label: `${sp.name} (1A)`
            });
          }
        }

        // Variant C: 3-Action 30-ft Emanation Heal when 3+ allies are injured (and no living enemies healed—emanation heals living allies & damages undead enemies!)
        if (sp.supportsThreeVariants && sp.oneActionFormula && actionsLeft >= 3 && injuredAllies.length >= 2) {
          const livingPartyIn30 = [...downedAllies, ...livingAllies].filter(
            (a) => !a.hasVoidHealing && getDistanceFt(unit, a, options) <= 30
          );
          const livingEnemiesIn30 = livingEnemies.filter(
            (e) => !e.hasVoidHealing && !e.isConstruct && getDistanceFt(unit, e, options) <= 30
          );
          if (livingPartyIn30.length >= 2 && livingEnemiesIn30.length === 0) {
            const perTargetRaw = expectedDiceValue(sp.oneActionFormula);
            let totalEff = 0;
            for (const a of livingPartyIn30) {
              totalEff += Math.min(Math.max(0, a.maxHp - a.hp), perTargetRaw) + (a.unconscious ? 14 : 0);
            }
            // Bonus vs undead enemies in 30 ft!
            const undeadFoesIn30 = livingEnemies.filter((e) => e.isUndead && getDistanceFt(unit, e, options) <= 30);
            totalEff += undeadFoesIn30.length * perTargetRaw * 0.65;
            candidates.push({
              kind: "spell-heal-emanation",
              actionCost: 3,
              spell: sp,
              formulaUsed: sp.oneActionFormula,
              targets: livingPartyIn30,
              undeadFoes: undeadFoesIn30,
              score: (totalEff * 1.35 * pWeights.support) / 3,
              label: `${sp.name} (3A Emanation)`
            });
          }
        }
      }

      // Consumable Healing Potion / Elixir (self-use when critically low and sickened === 0)
      if (unit.hp < unit.maxHp * 0.35 && unit.sickened === 0 && unit.consumables.length > 0) {
        const pot = unit.consumables.find((c) => c.quantity > 0 && c.actionCost <= actionsLeft);
        if (pot) {
          const effHeal = Math.min(unit.maxHp - unit.hp, expectedDiceValue(pot.healFormula));
          candidates.push({
            kind: "consumable-heal",
            actionCost: pot.actionCost,
            consumable: pot,
            target: unit,
            score: (effHeal * 1.65 * pWeights.defense) / pot.actionCost,
            label: pot.name
          });
        }
      }
    }
  }

  // 3. Buff & Debuff Spells
  const conservePenalty =
    unit.spellMode === "conserve" || unit.policy === "conserve" ? 0.52 * pWeights.conserveMult : pWeights.conserveMult;

  if (!isSimplePolicy && !quickenedOnlyRestriction) {
    for (const sp of unit.spells) {
      if ((sp.role !== "buff" && sp.role !== "debuff") || !canCastSpell(unit, sp)) continue;
      if (sp.actionCost > actionsLeft) continue;
      const slotMult = sp.isCantrip || sp.isFocus ? 1.0 : conservePenalty;

      if (sp.role === "buff") {
        if (sp.effectKey === "courageous-anthem" && unit.statusAttackBonus < 1) {
          const alliesInAura = livingAllies.filter((a) => getDistanceFt(unit, a, options) <= 60);
          candidates.push({
            kind: "spell-buff",
            actionCost: sp.actionCost,
            spell: sp,
            target: unit,
            score: (alliesInAura.length * 4.8 * slotMult * pWeights.support) / sp.actionCost,
            label: sp.name
          });
        } else if (sp.effectKey === "bless" && unit.statusAttackBonus < 1 && round <= 2) {
          const alliesNear = livingAllies.filter((a) => getDistanceFt(unit, a, options) <= 15);
          if (alliesNear.length >= 2) {
            candidates.push({
              kind: "spell-buff",
              actionCost: sp.actionCost,
              spell: sp,
              target: unit,
              score: (alliesNear.length * 4.4 * slotMult * pWeights.support) / sp.actionCost,
              label: sp.name
            });
          }
        } else if (sp.effectKey === "haste" && round <= 3) {
          const bestAlly = livingAllies.find(
            (a) => !a.quickened && !a.pendingQuickened && a.strikes.length > 0 && getDistanceFt(unit, a, options) <= (sp.rangeFt || 30)
          );
          if (bestAlly) {
            candidates.push({
              kind: "spell-buff",
              actionCost: sp.actionCost,
              spell: sp,
              target: bestAlly,
              score: (17.5 * slotMult * pWeights.support) / sp.actionCost,
              label: sp.name
            });
          }
        } else if (sp.effectKey === "heroism" && round <= 2) {
          const bestAlly = livingAllies.find((a) => a.statusAttackBonus < 1 && a.strikes.length > 0);
          if (bestAlly) {
            const movePlan = planApproachMove(unit, bestAlly, sp.rangeFt || 5, allUnits, options, {
              maxActions: actionsLeft - sp.actionCost
            });
            if (movePlan.reachable && movePlan.actionsNeeded + sp.actionCost <= actionsLeft) {
              const totalCost = movePlan.actionsNeeded + sp.actionCost;
              candidates.push({
                kind: "spell-buff",
                actionCost: totalCost,
                movePlan,
                spell: sp,
                target: bestAlly,
                score: (16 * slotMult * pWeights.support) / totalCost,
                label: sp.name
              });
            }
          }
        } else if (sp.effectKey === "runic-weapon" && round <= 2) {
          // NEVER cast Runic Weapon on an ally whose weapon already has +1 striking!
          const bestAlly = livingAllies.find(
            (a) =>
              a.runicWeaponRounds <= 0 &&
              a.strikes.some((s) => !s.isRanged && ((s.strikingDice || 1) < 2 || (s.potencyRune || 0) < 1))
          );
          if (bestAlly) {
            const movePlan = planApproachMove(unit, bestAlly, sp.rangeFt || 5, allUnits, options, {
              maxActions: actionsLeft - sp.actionCost
            });
            if (movePlan.reachable && movePlan.actionsNeeded + sp.actionCost <= actionsLeft) {
              const totalCost = movePlan.actionsNeeded + sp.actionCost;
              candidates.push({
                kind: "spell-buff",
                actionCost: totalCost,
                movePlan,
                spell: sp,
                target: bestAlly,
                score: (21 * slotMult * pWeights.support) / totalCost,
                label: sp.name
              });
            }
          }
        } else if (sp.effectKey === "sure-strike" && !unit.sureStrikeActive && !unit.finisherUsedThisTurn && actionsLeft >= 2) {
          candidates.push({
            kind: "spell-buff",
            actionCost: 1,
            spell: sp,
            target: unit,
            score: 8.8 * slotMult * pWeights.offense,
            label: sp.name
          });
        } else if (sp.effectKey === "shield-cantrip" && !unit.shieldCantripRaised && !unit.shield?.raised) {
          const defVal = unit.attacksMadeThisTurn >= 1 || unit.spells.length > 0 ? 5.2 : 3.5;
          candidates.push({
            kind: "spell-buff",
            actionCost: 1,
            spell: sp,
            target: unit,
            score: defVal * pWeights.defense,
            label: sp.name
          });
        } else if (sp.effectKey === "guidance" || sp.effectKey === "protection") {
          const bestAlly = livingAllies.find((a) => a.statusAttackBonus < 1 && getDistanceFt(unit, a, options) <= (sp.rangeFt || 30));
          if (bestAlly && round <= 2) {
            candidates.push({
              kind: "spell-buff",
              actionCost: sp.actionCost,
              spell: sp,
              target: bestAlly,
              score: (6.5 * slotMult * pWeights.support) / sp.actionCost,
              label: sp.name
            });
          }
        }
      } else if (sp.role === "debuff" && round <= 4) {
        const debuffTarget = [...livingEnemies].sort((a, b) => b.level - a.level || b.hp - a.hp)[0];
        if (!debuffTarget) continue;
        if (sp.traits?.includes("mental") && (debuffTarget.isMindless || hasImmunity(debuffTarget.iwr, "mental"))) continue;
        if (sp.traits?.includes("fear") && hasImmunity(debuffTarget.iwr, "fear")) continue;
        if (sp.effectKey === "slow" && debuffTarget.slowed > 0) continue;
        if (sp.effectKey === "fear" && debuffTarget.frightened >= 2) continue;
        if (sp.effectKey === "synesthesia" && debuffTarget.clumsy >= 3) continue;
        if (sp.effectKey === "paralyze" && debuffTarget.paralyzed) continue;

        const movePlan = planApproachMove(unit, debuffTarget, sp.rangeFt || 30, allUnits, options, {
          maxActions: actionsLeft - sp.actionCost
        });
        const totalCost = movePlan.actionsNeeded + sp.actionCost;
        if (!movePlan.reachable || totalCost > actionsLeft) continue;

        const dc = getEffectiveSpellDC(unit, sp.entryId);
        const saveMod = sp.save ? getEffectiveSave(debuffTarget, sp.save) : 0;
        // Incapacitation trait: creatures of level > 2 * spellRank upgrade their save degree by +1!
        const incapDelta = sp.incapacitation && debuffTarget.level > sp.castRank * 2 ? 1 : 0;
        const probs = sp.save
          ? computeDegreeProbabilities(saveMod, dc, {
              degreeAdjustments: getSaveDegreeAdjustments(debuffTarget, sp.save),
              incapacitationDelta: incapDelta
            })
          : [0, 1, 0, 0];

        const failWeight = probs[DEGREE.CRIT_FAIL] * 2.1 + probs[DEGREE.FAIL] * 1.25 + probs[DEGREE.SUCCESS] * 0.35;
        const targetsCount = sp.maxTargets > 1 ? Math.min(livingEnemies.length, sp.maxTargets) : 1;
        const baseValue =
          sp.effectKey === "synesthesia"
            ? 25
            : sp.effectKey === "slow" || sp.effectKey === "paralyze"
              ? 22
              : sp.effectKey === "dirge-of-doom"
                ? 13
                : 15;
        candidates.push({
          kind: "spell-debuff",
          actionCost: totalCost,
          movePlan,
          spell: sp,
          target: debuffTarget,
          score: (baseValue * failWeight * Math.min(2.3, 1 + (targetsCount - 1) * 0.4) * slotMult) / totalCost,
          label: sp.name
        });
      }
    }
  }

  // 4. Monster Special Abilities (Breath Weapons, Cones, Lines)
  if (!quickenedOnlyRestriction && unit.tactics.breathWeapon && unit.specialAbilities.length > 0) {
    for (const ab of unit.specialAbilities) {
      const abId = ab.id || ab.name;
      if ((unit.abilityCooldown[abId] ?? 0) > 0) continue;
      if ((unit.abilityUsesRemaining[abId] ?? 0) <= 0) continue;
      if (ab.actionCost > actionsLeft) continue;

      const areaSel = selectAreaOrMultiTargets(
        unit,
        { maxTargets: ab.maxTargets || 3, areaSize: ab.areaSize || 30, areaType: ab.areaType || "cone", rangeFt: ab.areaSize || 30 },
        prioritizedEnemies,
        livingAllies,
        options
      );
      if (areaSel.enemies.length === 0) continue;

      let totalEv = 0;
      for (const t of areaSel.enemies) {
        const probs = computeDegreeProbabilities(getEffectiveSave(t, ab.save), ab.dc, {
          degreeAdjustments: getSaveDegreeAdjustments(t, ab.save)
        });
        const inst = [{ formula: ab.formula, type: ab.damageType, isArea: true, traits: ["area-damage"] }];
        const evFail = expectedMitigatedDamage(inst, t.iwr, { mode: options.iwrMode || "remaster", minResult: 1 }).expected;
        const evCritFail = expectedMitigatedDamage(inst, t.iwr, { mode: options.iwrMode || "remaster", double: true, minResult: 1 }).expected;
        const evSucc = ab.basicSave !== false
          ? expectedMitigatedDamage(inst, t.iwr, { mode: options.iwrMode || "remaster", half: true, minResult: 0 }).expected
          : 0;
        const targetEv = probs[DEGREE.CRIT_FAIL] * evCritFail + probs[DEGREE.FAIL] * evFail + probs[DEGREE.SUCCESS] * evSucc;
        totalEv += Math.min(t.hp + 8, targetEv);
      }
      if (totalEv > 0) {
        candidates.push({
          kind: "special-ability",
          actionCost: ab.actionCost,
          ability: ab,
          targets: areaSel.enemies,
          score: (totalEv * pWeights.offense) / ab.actionCost,
          label: ab.name
        });
      }
    }
  }

  // 5. Damage Spells (including 1-3A Force Barrage, Attack Spells, AoE Save Spells, and Harm)
  if (!isSimplePolicy && !quickenedOnlyRestriction) {
    for (const sp of unit.spells) {
      if (!["damage-attack", "damage-save", "auto-hit"].includes(sp.role)) continue;
      if (!canCastSpell(unit, sp)) continue;
      if (sp.role === "damage-attack" && unit.finisherUsedThisTurn) continue;

      const effectiveActions = sp.scalableActions ? Math.min(actionsLeft, sp.maxActions || sp.actionCost) : sp.actionCost;
      if (effectiveActions <= 0 || effectiveActions > actionsLeft) continue;

      // Pick best target (in omniscient mode or after observing IWR, avoid immune targets!)
      const knownImmuneFilter = (e) => {
        const knowIwr = options.knowledgeMode === "omniscient" || unit.knownObservedIwrTargets.has(e.runtimeId) || round >= 2;
        if (!knowIwr) return true;
        const mainType = sp.damageInstances?.[0]?.type;
        if (sp.isHarm && e.hasVoidHealing) return false;
        return !mainType || !hasImmunity(e.iwr, mainType, { isMagical: true });
      };
      const eligibleSpellTargets = prioritizedEnemies.filter(knownImmuneFilter);
      if (eligibleSpellTargets.length === 0) continue;
      const spellPrimary = eligibleSpellTargets[0];

      const movePlan = planApproachMove(unit, spellPrimary, sp.rangeFt || 30, allUnits, options, {
        maxActions: actionsLeft - effectiveActions
      });
      const totalCost = movePlan.actionsNeeded + effectiveActions;
      if (!movePlan.reachable || totalCost > actionsLeft) continue;

      const slotMult = sp.isCantrip || sp.isFocus ? 1.0 : conservePenalty;
      const iwrMode = options.iwrMode || "remaster";
      let totalEv = 0;
      let chosenAreaTargets = [spellPrimary];

      if (sp.role === "auto-hit") {
        // Force Barrage combines missiles directed at the same target BEFORE applying resistance!
        const baseP = parseDiceFormula(sp.damageInstances[0]?.formula || "1d4+1");
        const scaledFormula = formatParsedDice({
          terms: baseP.terms.map((t) => ({ count: t.count * effectiveActions, faces: t.faces })),
          flat: baseP.flat * effectiveActions
        });
        totalEv = expectedMitigatedDamage(
          [{ ...sp.damageInstances[0], formula: scaledFormula }],
          spellPrimary.iwr,
          { mode: iwrMode, isSpell: true, minResult: 1 }
        ).expected;
      } else if (sp.role === "damage-attack") {
        const effAtk = getEffectiveSpellAttack(unit, sp.entryId, unit.attacksMadeThisTurn, spellPrimary);
        const effAc = getEffectiveAC(spellPrimary, { attacker: unit, allUnits, options });
        const probs = computeDegreeProbabilities(effAtk, effAc, { fortune: unit.sureStrikeActive });
        const instant = sp.damageInstances.filter((d) => d.category !== "persistent");
        const evHit = expectedMitigatedDamage(instant, spellPrimary.iwr, { mode: iwrMode, isSpell: true, minResult: 1 }).expected;
        const critImm = hasImmunity(spellPrimary.iwr, "critical-hits");
        const evCrit = expectedMitigatedDamage(instant, spellPrimary.iwr, {
          mode: iwrMode,
          double: !critImm,
          critExtrasOnly: critImm,
          isSpell: true,
          isCritical: true,
          minResult: 1
        }).expected;
        totalEv = probs[DEGREE.SUCCESS] * evHit + probs[DEGREE.CRIT_SUCCESS] * evCrit;
      } else if (sp.role === "damage-save") {
        const areaSel = selectAreaOrMultiTargets(unit, sp, eligibleSpellTargets, livingAllies, options);
        chosenAreaTargets = areaSel.enemies;
        const dc = getEffectiveSpellDC(unit, sp.entryId);
        const instant = sp.damageInstances.filter((d) => d.category !== "persistent");
        for (const t of chosenAreaTargets) {
          if (sp.isHarm && t.hasVoidHealing) continue;
          const probs = computeDegreeProbabilities(getEffectiveSave(t, sp.save), dc, {
            degreeAdjustments: getSaveDegreeAdjustments(t, sp.save)
          });
          const evFail = expectedMitigatedDamage(instant, t.iwr, { mode: iwrMode, isSpell: true, minResult: 1 }).expected;
          const evCritFail = expectedMitigatedDamage(instant, t.iwr, { mode: iwrMode, double: true, isSpell: true, minResult: 1 }).expected;
          const evSucc = sp.basicSave !== false
            ? expectedMitigatedDamage(instant, t.iwr, { mode: iwrMode, half: true, isSpell: true, minResult: 0 }).expected
            : 0;
          const targetEv = probs[DEGREE.CRIT_FAIL] * evCritFail + probs[DEGREE.FAIL] * evFail + probs[DEGREE.SUCCESS] * evSucc;
          totalEv += Math.min(t.hp + 10, targetEv);
        }
      }

      if (totalEv > 0) {
        candidates.push({
          kind: "spell-damage",
          actionCost: totalCost,
          castActions: effectiveActions,
          movePlan,
          spell: sp,
          target: spellPrimary,
          areaTargets: chosenAreaTargets,
          score: (Math.min(totalEv, spellPrimary.hp * chosenAreaTargets.length + 12) * slotMult * pWeights.offense) / totalCost,
          label: sp.name
        });
      }
    }
  }

  // 5B. Kineticist Elemental Blast (1A or 2A +CON status bonus, no slots!)
  if (!isSimplePolicy && !quickenedOnlyRestriction && unit.riders?.elementalBlast && !unit.finisherUsedThisTurn) {
    const diceCnt = Math.max(1, Math.floor((unit.level - 1) / 4) + 1);
    const conMod = Math.max(0, unit.abilities?.con ?? 3);
    for (const blastActions of [2, 1]) {
      if (blastActions > actionsLeft) continue;
      const formula = formatParsedDice({ terms: [{ count: diceCnt, faces: 8 }], flat: blastActions === 2 ? conMod : 0 });
      const atkMod = 4 + unit.level + conMod - computeMapPenalty(unit, primaryTarget, false, unit.attacksMadeThisTurn) - unit.frightened;
      const effAc = getEffectiveAC(primaryTarget, { attacker: unit, allUnits, options });
      const probs = computeDegreeProbabilities(atkMod, effAc);
      const evHit = expectedMitigatedDamage([{ formula, type: "fire", isMagical: true }], primaryTarget.iwr, {
        mode: options.iwrMode || "remaster",
        minResult: 1
      }).expected;
      const ev = probs[DEGREE.SUCCESS] * evHit + probs[DEGREE.CRIT_SUCCESS] * evHit * 2;
      if (ev > 0) {
        candidates.push({
          kind: "elemental-blast",
          actionCost: blastActions,
          atkMod,
          formula,
          target: primaryTarget,
          score: (ev * pWeights.offense) / blastActions,
          label: `Elemental Blast (${blastActions}A)`
        });
      }
    }
  }

  // 6. Weapon Strikes & Martial Compound Activities
  if (!unit.finisherUsedThisTurn) {
    for (const strike of unit.strikes) {
      if (strike.hands === 2 && unit.shield?.raised) continue;

      const drawCost = strike.isHeld === false ? (strike.drawActions || 1) : 0;
      const reloadActions = unit.needsReload.has(strike.id) ? strike.reload : 0;
      const reqRange = strike.isRanged
        ? Math.max(30, strike.rangeIncrement)
        : strike.isThrown
          ? Math.max(15, strike.rangeIncrement)
          : strike.reach || 5;

      // Single Strike can spend the restricted quickened token if `drawCost === 0 && reloadActions === 0`!
      const maxMoveBudget = totalActionBudget - drawCost - reloadActions - 1;
      if (maxMoveBudget < 0) continue;
      if (quickenedOnlyRestriction && (drawCost > 0 || reloadActions > 0)) continue;

      const movePlan = planApproachMove(unit, primaryTarget, reqRange, allUnits, options, {
        maxActions: maxMoveBudget,
        preferFlank: !strike.isRanged && Boolean(unit.tactics?.flanking),
        strike
      });
      const totalCost = movePlan.actionsNeeded + drawCost + reloadActions + 1;
      if (!movePlan.reachable || totalCost > totalActionBudget) continue;
      if (quickenedOnlyRestriction && totalCost > 1) continue;

      // Evaluate EV from destination position cleanly without mutating real state
      const origGx = unit.gx;
      const origGy = unit.gy;
      const origPos = unit.pos;
      commitPlannedMove(unit, movePlan);

      const ev = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, {
        mapStep: unit.attacksMadeThisTurn
      });
      const cappedEv = Math.min(primaryTarget.hp + 6, ev);
      const killBonus = ev >= primaryTarget.hp * 0.85 ? 5.5 : 0;
      const provokePenalty = (movePlan.provokesFromIds?.length || 0) * 6.5;

      if (ev > 0) {
        candidates.push({
          kind: "strike",
          actionCost: totalCost,
          canSpendQuickened: drawCost === 0 && reloadActions === 0,
          movePlan,
          drawCost,
          reloadActions,
          strike,
          target: primaryTarget,
          score: Math.max(0.5, ((cappedEv + killBonus) * pWeights.offense - provokePenalty) / totalCost),
          label: strike.name
        });
      }

      // Swashbuckler Confident Finisher
      if (
        !quickenedOnlyRestriction &&
        unit.panacheActive &&
        unit.riders?.confidentFinisher &&
        (strike.agile || strike.finesse) &&
        totalCost <= actionsLeft
      ) {
        candidates.push({
          kind: "confident-finisher",
          actionCost: totalCost,
          movePlan,
          drawCost,
          reloadActions,
          strike,
          target: primaryTarget,
          score: ((cappedEv + (unit.riders.preciseStrikeDice || 2) * 3.5 + killBonus) * pWeights.offense) / totalCost,
          label: `Confident Finisher (${strike.name})`
        });
      }

      // Monk Flurry of Blows (1A flourish: 2 unarmed strikes, combined IWR!)
      if (
        !quickenedOnlyRestriction &&
        !isSimplePolicy &&
        unit.tactics.flurryOfBlows &&
        !unit.flourishUsedThisTurn &&
        !strike.isRanged &&
        (strike.traits.includes("unarmed") || (strike.agile && unit.classSlug === "monk")) &&
        totalCost <= actionsLeft
      ) {
        const ev1 = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn });
        const ev2 = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, {
          mapStep: unit.attacksMadeThisTurn + 1,
          allowPrecision: false
        });
        candidates.push({
          kind: "flurry",
          actionCost: totalCost,
          movePlan,
          drawCost,
          strike,
          target: primaryTarget,
          score: ((Math.min(primaryTarget.hp + 10, ev1 + ev2) + 2) * pWeights.offense - provokePenalty) / totalCost,
          label: `Flurry of Blows (${strike.name})`
        });
      }

      // Vicious Swing (2A flourish: +1/+2/+3 weapon dice at L1/10/18, uses current MAP, counts as 2 attacks!)
      const vsCost = movePlan.actionsNeeded + drawCost + 2;
      if (
        !quickenedOnlyRestriction &&
        !isSimplePolicy &&
        unit.tactics.viciousSwing &&
        !unit.flourishUsedThisTurn &&
        !strike.isRanged &&
        vsCost <= actionsLeft
      ) {
        const extraDice = unit.level >= 18 ? 3 : unit.level >= 10 ? 2 : 1;
        const evVs = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, {
          mapStep: unit.attacksMadeThisTurn,
          viciousExtraDice: extraDice
        });
        const evFollowup = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, {
          mapStep: unit.attacksMadeThisTurn + 1
        });
        const horizonGain = evVs - (ev + evFollowup);
        const vsScore =
          horizonGain > 0
            ? (ev + horizonGain) / (movePlan.actionsNeeded + drawCost + 1)
            : evVs / vsCost;
        candidates.push({
          kind: "vicious-swing",
          actionCost: vsCost,
          movePlan,
          drawCost,
          strike,
          extraDice,
          target: primaryTarget,
          score: (Math.min(primaryTarget.hp + 8, vsScore) * pWeights.offense - provokePenalty / vsCost),
          label: `Vicious Swing (${strike.name})`
        });
      }

      // Magus Spellstrike (2A: melee Strike + attack spell sharing check!)
      if (
        !quickenedOnlyRestriction &&
        !isSimplePolicy &&
        unit.tactics?.spellstrike &&
        unit.riders?.spellstrike &&
        unit.spellstrikeCharged &&
        !strike.isRanged &&
        vsCost <= actionsLeft
      ) {
        const atkSpell = unit.spells.find((sp) => sp.role === "damage-attack" && canCastSpell(unit, sp));
        if (atkSpell) {
          const spellBaseEv = expectedMitigatedDamage(atkSpell.damageInstances, primaryTarget.iwr, {
            mode: options.iwrMode || "remaster",
            isSpell: true,
            minResult: 1
          }).expected;
          const evFollowup = estimateStrikeEV(unit, strike, primaryTarget, allUnits, options, {
            mapStep: unit.attacksMadeThisTurn + 1
          });
          const totalSsEv = ev + spellBaseEv * 0.72;
          const horizonGain = Math.max(0, totalSsEv - (ev + evFollowup));
          candidates.push({
            kind: "spellstrike",
            actionCost: vsCost,
            movePlan,
            drawCost,
            strike,
            spell: atkSpell,
            target: primaryTarget,
            score: ((ev + horizonGain) * pWeights.offense - provokePenalty) / (movePlan.actionsNeeded + drawCost + 1),
            label: `Spellstrike (${strike.name} + ${atkSpell.name})`
          });
        }
      }

      unit.gx = origGx;
      unit.gy = origGy;
      unit.pos = origPos;
    }

    // Fighter Double Slice (requires TWO distinct 1-handed melee weapons, uses current MAP, -2 non-agile 2nd!)
    if (!quickenedOnlyRestriction && !isSimplePolicy && unit.tactics.doubleSlice && !unit.shield?.raised) {
      const melee1H = unit.strikes.filter((s) => !s.isRanged && s.hands === 1 && s.isHeld !== false);
      if (melee1H.length >= 2) {
        const s1 = melee1H[0];
        const s2 = melee1H[1];
        const minReach = Math.min(s1.reach || 5, s2.reach || 5);
        const movePlan = planApproachMove(unit, primaryTarget, minReach, allUnits, options, {
          maxActions: actionsLeft - 2,
          preferFlank: Boolean(unit.tactics?.flanking),
          strike: s1
        });
        const dsCost = movePlan.actionsNeeded + 2;
        if (movePlan.reachable && dsCost <= actionsLeft) {
          const origGx = unit.gx;
          const origGy = unit.gy;
          const origPos = unit.pos;
          commitPlannedMove(unit, movePlan);

          const curMap1 = computeMapPenalty(unit, primaryTarget, s1.agile, unit.attacksMadeThisTurn);
          const curMap2 = computeMapPenalty(unit, primaryTarget, s2.agile, unit.attacksMadeThisTurn) + (s2.agile ? 0 : 2);
          const ev1 = estimateStrikeEV(unit, s1, primaryTarget, allUnits, options, { mapOverridePenalty: curMap1 });
          const ev2 = estimateStrikeEV(unit, s2, primaryTarget, allUnits, options, {
            mapOverridePenalty: curMap2,
            allowPrecision: false
          });
          // Account for combined-damage resistance bypass when both strikes hit + 2-action horizon vs sequential MAP!
          const maxPhysRes = Math.max(
            0,
            ...(primaryTarget.iwr?.resistances ?? []).map((r) => Number(r?.value) || 0)
          );
          const combinedResBonus = maxPhysRes * 0.35;
          const seqFollowupEv = Math.max(
            estimateStrikeEV(unit, s1, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn + 1 }),
            estimateStrikeEV(unit, s2, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn + 1 })
          );
          const totalDsEv = ev1 + ev2 + combinedResBonus;
          const horizonGain = totalDsEv - (ev1 + seqFollowupEv);
          const dsEffectiveScore =
            horizonGain > 0
              ? (ev1 + horizonGain) / (movePlan.actionsNeeded + 1)
              : totalDsEv / dsCost;

          unit.gx = origGx;
          unit.gy = origGy;
          unit.pos = origPos;

          candidates.push({
            kind: "double-slice",
            actionCost: dsCost,
            movePlan,
            strike1: s1,
            strike2: s2,
            mapPen1: curMap1,
            mapPen2: curMap2,
            target: primaryTarget,
            score: Math.min(primaryTarget.hp + 12, dsEffectiveScore) * pWeights.offense,
            label: "Double Slice"
          });
        }
      }
    }

    // Ranger Twin Takedown / Hunted Shot (1A flourish against hunted prey!)
    if (
      !quickenedOnlyRestriction &&
      !isSimplePolicy &&
      !unit.flourishUsedThisTurn &&
      unit.huntedPreyId === primaryTarget.runtimeId &&
      actionsLeft >= 1
    ) {
      if (unit.riders?.twinTakedown) {
        const melee1H = unit.strikes.filter((s) => !s.isRanged && s.hands === 1 && s.isHeld !== false);
        if (melee1H.length >= 2) {
          const s1 = melee1H[0];
          const s2 = melee1H[1];
          const movePlan = planApproachMove(unit, primaryTarget, Math.min(s1.reach || 5, s2.reach || 5), allUnits, options, {
            maxActions: actionsLeft - 1,
            strike: s1
          });
          if (movePlan.reachable && movePlan.actionsNeeded + 1 <= actionsLeft) {
            const ev1 = estimateStrikeEV(unit, s1, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn });
            const ev2 = estimateStrikeEV(unit, s2, primaryTarget, allUnits, options, {
              mapStep: unit.attacksMadeThisTurn + 1,
              allowPrecision: false
            });
            candidates.push({
              kind: "twin-takedown",
              actionCost: movePlan.actionsNeeded + 1,
              movePlan,
              strike1: s1,
              strike2: s2,
              target: primaryTarget,
              score: ((ev1 + ev2) * pWeights.offense) / (movePlan.actionsNeeded + 1),
              label: "Twin Takedown"
            });
          }
        }
      }
      if (unit.riders?.huntedShot) {
        const rangedZeroReload = unit.strikes.find((s) => s.isRanged && s.reload === 0 && s.isHeld !== false);
        if (rangedZeroReload && getDistanceFt(unit, primaryTarget, options) <= Math.max(30, rangedZeroReload.rangeIncrement)) {
          const ev1 = estimateStrikeEV(unit, rangedZeroReload, primaryTarget, allUnits, options, { mapStep: unit.attacksMadeThisTurn });
          const ev2 = estimateStrikeEV(unit, rangedZeroReload, primaryTarget, allUnits, options, {
            mapStep: unit.attacksMadeThisTurn + 1,
            allowPrecision: false
          });
          candidates.push({
            kind: "hunted-shot",
            actionCost: 1,
            strike1: rangedZeroReload,
            strike2: rangedZeroReload,
            target: primaryTarget,
            score: (ev1 + ev2) * pWeights.offense,
            label: "Hunted Shot"
          });
        }
      }
    }
  }

  // 6B. Monster 1-Action Remaster Grab / Knockdown follow-up after hitting (0 MAP, does not increase MAP!)
  if (!quickenedOnlyRestriction && actionsLeft >= 1 && typeof unit.skills.athletics === "number") {
    if (unit.eligibleMonsterGrabTargetId) {
      const gTgt = livingEnemies.find((e) => e.runtimeId === unit.eligibleMonsterGrabTargetId && !e.grabbed);
      if (gTgt && isWithinMeleeReach(unit, gTgt, 10, options)) {
        candidates.push({
          kind: "monster-grab",
          actionCost: 1,
          target: gTgt,
          score: 14.5 * pWeights.offense,
          label: "Grab"
        });
      }
    }
    if (unit.eligibleMonsterKnockdownTargetId) {
      const kTgt = livingEnemies.find((e) => e.runtimeId === unit.eligibleMonsterKnockdownTargetId && !e.prone);
      if (kTgt && isWithinMeleeReach(unit, kTgt, 10, options)) {
        candidates.push({
          kind: "monster-knockdown",
          actionCost: 1,
          target: kTgt,
          score: 15.0 * pWeights.offense,
          label: "Knockdown"
        });
      }
    }
  }

  // 7. Raise a Shield (1A, requires unbroken shield and not having swung a 2H weapon)
  if (
    !isSimplePolicy &&
    !quickenedOnlyRestriction &&
    unit.tactics.raiseShield &&
    !unit.usedTwoHandedThisTurn &&
    unit.shield &&
    !unit.shield.raised &&
    !unit.shield.broken &&
    !unit.shield.destroyed &&
    actionsLeft >= 1
  ) {
    const blockBonus = unit.shield.hasShieldBlock && unit.tactics.shieldBlock ? 3.2 : 0;
    const mapBoost = unit.attacksMadeThisTurn >= 2 ? 4.0 : unit.attacksMadeThisTurn === 1 ? 1.5 : 0;
    const hpBoost = unit.hp < unit.maxHp * 0.55 ? 2.5 : 0;
    candidates.push({
      kind: "raise-shield",
      actionCost: 1,
      score: (4.2 + blockBonus + mapBoost + hpBoost) * pWeights.defense,
      label: "Raise Shield"
    });
  }

  // 8. Skill Actions: Demoralize (no MAP!), Trip (Athletics attack vs Reflex DC), Feint (Trained Deception)
  if (!isSimplePolicy && !quickenedOnlyRestriction && actionsLeft >= 1) {
    // Demoralize (1A concentrate, mental, emotion, fear, auditory — allowed untrained!)
    if (
      unit.tactics.demoralize &&
      typeof unit.skills.intimidation === "number" &&
      !unit.isMindless &&
      (!unit.raging || unit.riders?.intimidatingGlare)
    ) {
      const demoTarget = prioritizedEnemies.find(
        (e) =>
          !e.demoralizedBy.has(unit.runtimeId) &&
          e.frightened < 2 &&
          !e.isMindless &&
          getDistanceFt(unit, e, options) <= 30 &&
          !hasImmunity(e.iwr, "mental") &&
          !hasImmunity(e.iwr, "emotion") &&
          !hasImmunity(e.iwr, "fear")
      );
      if (demoTarget) {
        const willDc = 10 + getEffectiveSave(demoTarget, "will");
        const outwitBonus =
          unit.riders?.huntersEdge === "outwit" && unit.huntedPreyId === demoTarget.runtimeId ? 2 : 0;
        const probs = computeDegreeProbabilities(
          unit.skills.intimidation + outwitBonus - unit.frightened - unit.sickened,
          willDc
        );
        const teamAttacksScale = Math.min(2.0, 0.75 + livingAllies.length * 0.28);
        const evScore = (probs[DEGREE.SUCCESS] * 6.5 + probs[DEGREE.CRIT_SUCCESS] * 12) * teamAttacksScale;
        candidates.push({
          kind: "demoralize",
          actionCost: 1,
          target: demoTarget,
          willDc,
          mod: unit.skills.intimidation + outwitBonus - unit.frightened - unit.sickened,
          score: evScore * pWeights.support,
          label: "Demoralize"
        });
      }
    }

    // Trip (1A Athletics attack vs Reflex DC — requires free hand or `trip` weapon, at MAP 0/1)
    if (
      unit.tactics?.athleticsManeuvers &&
      !unit.finisherUsedThisTurn &&
      unit.attacksMadeThisTurn === 0 &&
      typeof unit.skills.athletics === "number" &&
      livingAllies.length >= 2
    ) {
      const hasTripTool =
        unit.strikes.some((s) => s.tripTrait && s.isHeld !== false) ||
        (!unit.shield && unit.strikes.every((s) => s.hands !== 2 || !s.isHeld));
      if (hasTripTool && !primaryTarget.prone && !primaryTarget.isFlightOnly && isWithinMeleeReach(unit, primaryTarget, 5, options)) {
        const refDc = 10 + getEffectiveSave(primaryTarget, "reflex");
        const probs = computeDegreeProbabilities(unit.skills.athletics - unit.frightened - unit.enfeebled, refDc);
        const tripValue =
          (probs[DEGREE.SUCCESS] * 10 + probs[DEGREE.CRIT_SUCCESS] * 15 - probs[DEGREE.CRIT_FAIL] * 6) *
          pWeights.support;
        if (tripValue > 6) {
          candidates.push({
            kind: "trip",
            actionCost: 1,
            target: primaryTarget,
            refDc,
            score: tripValue,
            label: "Trip"
          });
        }
      }
    }

    // Feint (1A Trained Deception vs Perception DC — grants Panache to Swashbucklers & melee off-guard!)
    if (
      typeof unit.skills.deception === "number" &&
      (unit.skillRanks?.deception ?? 0) >= 1 &&
      (unit.riders?.panache || unit.tactics?.sneakAttack) &&
      !primaryTarget.isMindless &&
      !isTargetOffGuardTo(unit, primaryTarget, unit.strikes[0], allUnits, options) &&
      isWithinMeleeReach(unit, primaryTarget, 5, options)
    ) {
      const percDc = 10 + primaryTarget.perception - primaryTarget.frightened;
      const probs = computeDegreeProbabilities(unit.skills.deception - unit.frightened, percDc);
      const feintVal = (probs[DEGREE.SUCCESS] + probs[DEGREE.CRIT_SUCCESS]) * (unit.riders?.panache ? 14 : 9);
      candidates.push({
        kind: "feint",
        actionCost: 1,
        target: primaryTarget,
        percDc,
        score: feintVal * pWeights.offense,
        label: "Feint"
      });
    }
  }

  // 9. Advance Stride if out of range (allowed with quickened token too!)
  if (candidates.length === 0 && totalActionBudget >= 1 && unit.speed > 0 && !unit.immobilized && !unit.grabbed) {
    const nearest = [...livingEnemies].sort(
      (a, b) => getDistanceFt(unit, a, options) - getDistanceFt(unit, b, options)
    )[0];
    if (nearest && getDistanceFt(unit, nearest, options) > 5) {
      const advancePlan = planApproachMove(unit, nearest, 5, allUnits, options, { maxActions: 1 });
      if (advancePlan.moveKind !== "none") {
        candidates.push({
          kind: "stride",
          actionCost: 1,
          canSpendQuickened: true,
          movePlan: advancePlan,
          target: nearest,
          score: 1,
          label: "Stride"
        });
      }
    }
  }

  // Deterministic tie-breaking by score desc, then kind, then label
  candidates.sort((a, b) => b.score - a.score || a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
  return candidates;
}

export function chooseAction(unit, allUnits, actionsLeft, round, options = {}, extra = {}) {
  const legal = listLegalActions(unit, allUnits, actionsLeft, round, options, extra);
  return legal.length > 0 ? legal[0] : null;
}

/**
 * Commit a chosen `ActionCandidate` onto the authoritative trial state.
 */
function executeCandidate(unit, cand, allUnits, { rng, options, logLines, round, turnContext }) {
  unit.actionsSpent += cand.actionCost;
  unit.actionCounts[cand.label] = (unit.actionCounts[cand.label] || 0) + 1;

  // 1. Execute approach movement (`Step` or `Stride`) & dispatch movement Reactive Strikes if `Stride` exited threatened cells
  if (cand.movePlan && cand.movePlan.actionsNeeded > 0 && cand.movePlan.moveKind !== "none") {
    const distBefore = cand.target ? getDistanceFt(unit, cand.target, options) : 0;
    if (cand.movePlan.moveKind === "stride" && cand.movePlan.provokesFromIds?.length > 0) {
      dispatchReactiveStrikes(unit, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        triggerKind: "move",
        triggerReason: "Stride",
        reactorAllowlist: cand.movePlan.provokesFromIds
      });
      if (!canAct(unit)) return;
    }
    commitPlannedMove(unit, cand.movePlan);
    if (logLines && cand.kind !== "stride") {
      const verb = cand.movePlan.moveKind === "step" ? "Steps (5 ft)" : `Strides (${cand.movePlan.actionsNeeded}A)`;
      logLines.push(
        `R${round}: ${unit.name} ${verb} toward ${cand.target?.name || "position"}${cand.target ? ` (${distBefore}ft -> ${getDistanceFt(unit, cand.target, options)}ft)` : ""}`
      );
    }
  }

  // 2. Execute stowed weapon Draw (`Interact` -> `manipulate`)
  if (cand.drawCost > 0 && cand.strike) {
    if (checkActionDisruptionGates(unit, { isManipulate: true, rng, logLines, round, actionName: `Draw ${cand.strike.name}` })) {
      return;
    }
    const rsDraw = dispatchReactiveStrikes(unit, allUnits, {
      rng,
      options,
      logLines,
      round,
      turnContext,
      triggerKind: "manipulate",
      triggerReason: `Draw ${cand.strike.name}`
    });
    if (!canAct(unit) || rsDraw.disrupted) return;
    cand.strike.isHeld = true;
    cand.strike.drawActions = 0;
  }

  // 3. Execute weapon Reload (`Interact` -> `manipulate`)
  if (cand.reloadActions > 0 && cand.strike) {
    if (checkActionDisruptionGates(unit, { isManipulate: true, rng, logLines, round, actionName: `Reload ${cand.strike.name}` })) {
      return;
    }
    const rsReload = dispatchReactiveStrikes(unit, allUnits, {
      rng,
      options,
      logLines,
      round,
      turnContext,
      triggerKind: "manipulate",
      triggerReason: `Reload ${cand.strike.name}`
    });
    if (!canAct(unit) || rsReload.disrupted) return;
    unit.needsReload.delete(cand.strike.id);
  }

  switch (cand.kind) {
    case "stand": {
      unit.prone = false;
      dispatchReactiveStrikes(unit, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        triggerKind: "move",
        triggerReason: "Stand"
      });
      if (logLines && isAlive(unit)) logLines.push(`R${round}: ${unit.name} Stands up from Prone`);
      break;
    }

    case "escape": {
      const chk = rollCheck(cand.escapeMod, cand.escapeDc, rng);
      unit.attacksMadeThisTurn += 1;
      if (chk.degree >= DEGREE.SUCCESS) {
        unit.grabbed = false;
        unit.restrained = false;
        unit.grabbedById = null;
        if (logLines) logLines.push(`R${round}: ${unit.name} Escapes restraint (${chk.total} vs DC ${cand.escapeDc})`);
      } else if (logLines) {
        logLines.push(`R${round}: ${unit.name} fails to Escape (${chk.total} vs DC ${cand.escapeDc})`);
      }
      break;
    }

    case "sustain": {
      unit.sustainedThisTurn = true;
      if (logLines) logLines.push(`R${round}: ${unit.name} Sustains ${unit.sustainedEffect?.name || "spell"}`);
      break;
    }

    case "rage": {
      unit.raging = true;
      if (!unit.rageTempHpLocked) {
        const rageTemp = Math.max(1, unit.level + Math.max(0, unit.abilities?.con ?? 0));
        unit.tempHp = Math.max(unit.tempHp, rageTemp);
        unit.rageTempHpLocked = true;
      }
      const acNote = options.rulesetMode === "legacy" ? ", -1 AC" : "";
      if (logLines) {
        logLines.push(
          `R${round}: ${unit.name} enters Rage (+${unit.riders?.rageDamage || 2} melee dmg${acNote}, +${unit.tempHp} temp HP)`
        );
      }
      break;
    }

    case "hunt-prey": {
      unit.huntedPreyId = cand.target.runtimeId;
      if (logLines) logLines.push(`R${round}: ${unit.name} designates ${cand.target.name} as Hunted Prey`);
      break;
    }

    case "exploit-vulnerability": {
      const loreMod = unit.skills?.esotericLore ?? 4 + unit.level + Math.max(0, unit.abilities?.cha ?? 3);
      const dc = getLevelStandardDC(cand.target.level);
      const chk = rollCheck(loreMod - unit.frightened - unit.stupefied, dc, rng);
      const personalAntithesis = 2 + Math.floor(Math.max(1, unit.level) / 2);
      const highestInnateWeak = Math.max(
        0,
        ...(cand.target.iwr?.weaknesses ?? []).map((w) => Number(w?.value) || 0)
      );

      if (chk.degree >= DEGREE.SUCCESS) {
        unit.exploitedTargetId = cand.target.runtimeId;
        unit.knownObservedIwrTargets.add(cand.target.runtimeId);
        if (highestInnateWeak >= personalAntithesis) {
          unit.exploitUsesMortalWeakness = true;
          unit.exploitWeaknessValue = highestInnateWeak;
        } else {
          unit.exploitUsesMortalWeakness = false;
          unit.exploitWeaknessValue = personalAntithesis;
        }
      } else if (chk.degree === DEGREE.FAIL) {
        unit.exploitedTargetId = cand.target.runtimeId;
        unit.exploitUsesMortalWeakness = false;
        unit.exploitWeaknessValue = personalAntithesis;
      }
      if (logLines) {
        logLines.push(
          `R${round}: ${unit.name} Exploits Vulnerability on ${cand.target.name} (${chk.total} vs DC ${dc}: ${DEGREE_LABELS[chk.degree]}${unit.exploitedTargetId === cand.target.runtimeId ? `, Weakness ${unit.exploitWeaknessValue}` : ""})`
        );
      }
      break;
    }

    case "recharge-spellstrike": {
      unit.spellstrikeCharged = true;
      if (logLines) logLines.push(`R${round}: ${unit.name} Recharges Spellstrike`);
      break;
    }

    case "raise-shield": {
      if (unit.shield && !unit.shield.broken && !unit.shield.destroyed) {
        unit.shield.raised = true;
        if (logLines) logLines.push(`R${round}: ${unit.name} Raises ${unit.shield.name} (+${unit.shield.acBonus} AC)`);
      }
      break;
    }

    case "stride": {
      if (logLines) {
        logLines.push(
          `R${round}: ${unit.name} Strides toward ${cand.target.name} (${getDistanceFt(unit, cand.target, options)}ft)`
        );
      }
      break;
    }

    case "demoralize": {
      cand.target.demoralizedBy.add(unit.runtimeId);
      const chk = rollCheck(cand.mod, cand.willDc, rng);
      if (chk.degree === DEGREE.CRIT_SUCCESS) {
        cand.target.frightened = Math.max(cand.target.frightened, 2);
        if (unit.riders?.panache) unit.panacheActive = true;
      } else if (chk.degree === DEGREE.SUCCESS) {
        cand.target.frightened = Math.max(cand.target.frightened, 1);
        if (unit.riders?.panache) unit.panacheActive = true;
      }
      if (logLines) {
        logLines.push(
          `R${round}: ${unit.name} Demoralizes ${cand.target.name} (${chk.total} vs Will DC ${cand.willDc}: ${DEGREE_LABELS[chk.degree]}${chk.degree >= DEGREE.SUCCESS ? `, Frightened ${cand.target.frightened}` : ""})`
        );
      }
      break;
    }

    case "trip": {
      const mapPen = computeMapPenalty(unit, cand.target, false, unit.attacksMadeThisTurn);
      const chk = rollCheck(unit.skills.athletics - mapPen - unit.frightened - unit.enfeebled, cand.refDc, rng);
      unit.attacksMadeThisTurn += 1;
      if (chk.degree >= DEGREE.SUCCESS) {
        cand.target.prone = true;
        if (chk.degree === DEGREE.CRIT_SUCCESS) {
          const tripDmg = rollDie(6, rng);
          applyDamageToTarget(
            unit,
            cand.target,
            [{ amount: tripDmg, type: "bludgeoning" }],
            { isPhysical: true, rng, options, logLines, round, label: `${unit.name} [Critical Trip]`, turnContext }
          );
        } else if (logLines) {
          logLines.push(`R${round}: ${unit.name} Trips ${cand.target.name} (${chk.total} vs Reflex DC ${cand.refDc}: Prone!)`);
        }
      } else if (chk.degree === DEGREE.CRIT_FAIL) {
        unit.prone = true;
        if (logLines) logLines.push(`R${round}: ${unit.name} critically fails Trip and falls Prone!`);
      } else if (logLines) {
        logLines.push(`R${round}: ${unit.name} fails to Trip ${cand.target.name} (${chk.total} vs DC ${cand.refDc})`);
      }
      break;
    }

    case "feint": {
      const chk = rollCheck(unit.skills.deception - unit.frightened, cand.percDc, rng);
      if (chk.degree >= DEGREE.SUCCESS) {
        cand.target.offGuardToActors.add(unit.runtimeId);
        if (unit.riders?.panache) unit.panacheActive = true;
        if (logLines) logLines.push(`R${round}: ${unit.name} Feints ${cand.target.name} (${DEGREE_LABELS[chk.degree]}: Off-Guard)`);
      } else if (chk.degree === DEGREE.CRIT_FAIL) {
        unit.offGuardToActors.add(cand.target.runtimeId);
      }
      break;
    }

    case "monster-grab": {
      unit.eligibleMonsterGrabTargetId = null;
      const fortDc = 10 + getEffectiveSave(cand.target, "fortitude");
      const chk = rollCheck(unit.skills.athletics - unit.frightened, fortDc, rng);
      if (chk.degree >= DEGREE.SUCCESS) {
        cand.target.grabbed = true;
        cand.target.restrained = chk.degree === DEGREE.CRIT_SUCCESS;
        cand.target.grabbedById = unit.runtimeId;
        if (logLines) logLines.push(`R${round}: ${unit.name} Grabs ${cand.target.name} (${chk.total} vs Fort DC ${fortDc})!`);
      }
      break;
    }

    case "monster-knockdown": {
      unit.eligibleMonsterKnockdownTargetId = null;
      const refDc = 10 + getEffectiveSave(cand.target, "reflex");
      const chk = rollCheck(unit.skills.athletics - unit.frightened, refDc, rng);
      if (chk.degree >= DEGREE.SUCCESS) {
        cand.target.prone = true;
        if (logLines) logLines.push(`R${round}: ${unit.name} Knocks Down ${cand.target.name} (${chk.total} vs Reflex DC ${refDc}: Prone)!`);
      }
      break;
    }

    case "battle-medicine": {
      if (unit.battleMedicineTargets.has(cand.target.runtimeId)) {
        unit.medicBypassUsed = true;
      } else {
        unit.battleMedicineTargets.add(cand.target.runtimeId);
      }
      if (Number.isFinite(unit.battleMedicineUsesRemaining)) {
        unit.battleMedicineUsesRemaining = Math.max(0, unit.battleMedicineUsesRemaining - 1);
      }
      if (checkActionDisruptionGates(unit, { isManipulate: true, rng, logLines, round, actionName: "Battle Medicine" })) {
        break;
      }
      const rs = dispatchReactiveStrikes(unit, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        triggerKind: "manipulate",
        triggerReason: "Battle Medicine"
      });
      if (!canAct(unit) || rs.disrupted) break;

      const chk = rollCheck(unit.skills.medicine - unit.frightened - unit.sickened, cand.dc, rng);
      const baseFlat = (cand.dc === 30 ? 30 : cand.dc === 20 ? 10 : 0) + (cand.medicBonus || 0);
      if (chk.degree === DEGREE.CRIT_SUCCESS) {
        const amt = rollDiceFormula("4d8", rng) + baseFlat;
        applyHealingToTarget(unit, cand.target, amt, { logLines, round, label: `${unit.name} [Battle Medicine Crit]` });
      } else if (chk.degree === DEGREE.SUCCESS) {
        const amt = rollDiceFormula("2d8", rng) + baseFlat;
        applyHealingToTarget(unit, cand.target, amt, { logLines, round, label: `${unit.name} [Battle Medicine]` });
      } else if (chk.degree === DEGREE.CRIT_FAIL) {
        const harmAmt = rollDie(8, rng);
        applyDamageToTarget(
          null,
          cand.target,
          [{ amount: harmAmt, type: "slashing" }],
          { isPhysical: true, rng, options, logLines, round, label: `${unit.name} [Battle Medicine Crit Fail]`, turnContext }
        );
      } else if (logLines) {
        logLines.push(`R${round}: ${unit.name} fails Battle Medicine on ${cand.target.name} (${chk.total} vs DC ${cand.dc})`);
      }
      break;
    }

    case "consumable-heal": {
      cand.consumable.quantity = Math.max(0, cand.consumable.quantity - 1);
      if (checkActionDisruptionGates(unit, { isManipulate: true, rng, logLines, round, actionName: cand.consumable.name })) {
        break;
      }
      const rs = dispatchReactiveStrikes(unit, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        triggerKind: "manipulate",
        triggerReason: cand.consumable.name
      });
      if (!canAct(unit) || rs.disrupted) break;
      const amt = rollDiceFormula(cand.consumable.healFormula, rng, { minResult: 1 });
      applyHealingToTarget(unit, cand.target, amt, { logLines, round, label: `${unit.name} drinks ${cand.consumable.name}` });
      break;
    }

    case "strike": {
      executeStrike(unit, cand.strike, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        exactingStrike: Boolean(unit.riders?.exactingStrike && unit.attacksMadeThisTurn === 1),
        snaggingStrike: Boolean(unit.riders?.snaggingStrike && unit.attacksMadeThisTurn === 0 && !cand.strike.isRanged && cand.strike.hands === 1 && !unit.shield)
      });
      break;
    }

    case "confident-finisher": {
      executeStrike(unit, cand.strike, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        isFinisher: true,
        tag: "Confident Finisher"
      });
      break;
    }

    case "flurry":
    case "twin-takedown":
    case "hunted-shot": {
      unit.flourishUsedThisTurn = true;
      const s1 = cand.strike || cand.strike1;
      const s2 = cand.strike || cand.strike2;
      const tagBase = cand.kind === "flurry" ? "Flurry" : cand.kind === "twin-takedown" ? "Twin Takedown" : "Hunted Shot";

      const r1 = executeStrike(unit, s1, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        deferDamageApplication: true,
        tag: `${tagBase} #1`
      });
      const r2 = isActive(cand.target)
        ? executeStrike(unit, s2, cand.target, allUnits, {
            rng,
            options,
            logLines,
            round,
            turnContext,
            allowPrecision: !r1.hit,
            deferDamageApplication: true,
            tag: `${tagBase} #2`
          })
        : { hit: false, isCrit: false, rolled: [], persistent: [] };

      // Combine damage BEFORE applying IWR when hitting the same target!
      const combinedRolled = [...(r1.rolled ?? []), ...(r2.rolled ?? [])];
      if (combinedRolled.length > 0) {
        const isPhys = ["bludgeoning", "piercing", "slashing"].includes(combinedRolled[0]?.type);
        applyDamageToTarget(unit, cand.target, combinedRolled, {
          isCrit: Boolean(r1.isCrit || r2.isCrit),
          isPhysical: isPhys,
          isNonlethal: Boolean(s1.nonlethal && s2.nonlethal),
          rng,
          options,
          logLines,
          round,
          turnContext,
          label: `${unit.name} [${tagBase} (${r1.hit && r2.hit ? "Both Hit" : "1 Hit"})]`
        });
        for (const p of [...(r1.persistent ?? []), ...(r2.persistent ?? [])]) {
          addPersistentDamage(cand.target, p.formula, p.type, unit, { logLines, round });
        }
        if (cand.kind === "flurry" && unit.riders?.stunningFist && isActive(cand.target)) {
          const stChk = rollCheck(getEffectiveSave(cand.target, "fortitude"), unit.classDC, rng, {
            degreeAdjustments: getSaveDegreeAdjustments(cand.target, "fortitude")
          });
          if (stChk.degree === DEGREE.CRIT_FAIL) cand.target.stunned = Math.max(cand.target.stunned, 3);
          else if (stChk.degree === DEGREE.FAIL) cand.target.stunned = Math.max(cand.target.stunned, 1);
        }
      }
      break;
    }

    case "vicious-swing": {
      unit.flourishUsedThisTurn = true;
      executeStrike(unit, cand.strike, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        viciousExtraDice: cand.extraDice,
        tag: "Vicious Swing"
      });
      // Vicious Swing counts as TWO attacks when calculating MAP!
      unit.attacksMadeThisTurn += 1;
      break;
    }

    case "double-slice": {
      const r1 = executeStrike(unit, cand.strike1, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        mapPenaltyOverride: cand.mapPen1,
        countTowardMap: false,
        deferDamageApplication: true,
        tag: "Double Slice #1"
      });
      const r2 = executeStrike(unit, cand.strike2, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        mapPenaltyOverride: cand.mapPen2,
        countTowardMap: false,
        allowPrecision: !r1.hit, // Precision applies at most ONCE on Double Slice!
        deferDamageApplication: true,
        tag: "Double Slice #2"
      });
      unit.attacksMadeThisTurn += 2;
      unit.lastAttackMissed = !r1.hit && !r2.hit;
      unit.lastTargetId = cand.target.runtimeId;

      const combined = [...(r1.rolled ?? []), ...(r2.rolled ?? [])];
      if (combined.length > 0) {
        const isPhys = ["bludgeoning", "piercing", "slashing"].includes(combined[0]?.type);
        applyDamageToTarget(unit, cand.target, combined, {
          isCrit: Boolean(r1.isCrit || r2.isCrit),
          isPhysical: isPhys,
          rng,
          options,
          logLines,
          round,
          turnContext,
          label: `${unit.name} [Double Slice (${r1.hit && r2.hit ? "Combined Hit" : "Single Hit"})]`
        });
        for (const p of [...(r1.persistent ?? []), ...(r2.persistent ?? [])]) {
          addPersistentDamage(cand.target, p.formula, p.type, unit, { logLines, round });
        }
      }
      break;
    }

    case "spellstrike": {
      unit.spellstrikeCharged = false;
      consumeSpellResource(unit, cand.spell);
      const rs = dispatchReactiveStrikes(unit, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        triggerKind: "manipulate",
        triggerReason: "Spellstrike"
      });
      if (!canAct(unit) || rs.disrupted) break;

      const strikeRes = executeStrike(unit, cand.strike, cand.target, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        deferDamageApplication: true,
        tag: "Spellstrike"
      });
      unit.attacksMadeThisTurn += 1; // Counts as 2 attacks total toward MAP

      if (strikeRes.hit) {
        const isCrit = strikeRes.isCrit && !hasImmunity(cand.target.iwr, "critical-hits");
        const spInst = (cand.spell.damageInstances ?? [])
          .filter((d) => d.category !== "persistent")
          .map((d) => ({
            ...d,
            amount: rollDiceFormula(d.formula, rng, { double: isCrit, minResult: 1 })
          }));
        applyDamageToTarget(unit, cand.target, [...strikeRes.rolled, ...spInst], {
          isCrit: strikeRes.isCrit,
          isPhysical: true,
          rng,
          options,
          logLines,
          round,
          turnContext,
          label: `${unit.name} [Spellstrike: ${cand.strike.name} + ${cand.spell.name}]`
        });
      }
      break;
    }

    case "elemental-blast": {
      const effAc = getEffectiveAC(cand.target, { attacker: unit, allUnits, options });
      const chk = rollCheck(cand.atkMod, effAc, rng);
      unit.attacksMadeThisTurn += 1;
      if (chk.degree >= DEGREE.SUCCESS) {
        const isCrit = chk.degree === DEGREE.CRIT_SUCCESS && !hasImmunity(cand.target.iwr, "critical-hits");
        const amt = rollDiceFormula(cand.formula, rng, { double: isCrit, minResult: 1 });
        applyDamageToTarget(
          unit,
          cand.target,
          [{ amount: amt, type: "fire", isMagical: true, traits: ["impulse", "primal", "fire"] }],
          { isCrit, rng, options, logLines, round, turnContext, label: `${unit.name} [${cand.label}]` }
        );
      } else if (logLines) {
        logLines.push(`R${round}: ${unit.name} misses ${cand.label} (${chk.total} vs AC ${effAc})`);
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

      // Shared base damage roll across AoE targets (PF2e Player Core p.429 Area Damage: roll damage once for all creatures!)
      const sharedBaseRoll = rollDiceFormula(ab.formula, rng, { minResult: 1 });

      for (const t of cand.targets) {
        if (!isActive(t)) continue;
        const chk = rollCheck(getEffectiveSave(t, ab.save), ab.dc, rng, {
          degreeAdjustments: getSaveDegreeAdjustments(t, ab.save)
        });
        if (chk.degree === DEGREE.CRIT_SUCCESS || (chk.degree === DEGREE.SUCCESS && ab.basicSave === false)) {
          if (logLines) logLines.push(`R${round}: ${unit.name} [${ab.name}] -> ${t.name} saves (${DEGREE_LABELS[chk.degree]})`);
          continue;
        }
        const amt =
          chk.degree === DEGREE.CRIT_FAIL
            ? sharedBaseRoll * 2
            : chk.degree === DEGREE.SUCCESS && ab.basicSave !== false
              ? Math.max(1, Math.floor(sharedBaseRoll / 2))
              : sharedBaseRoll;
        applyDamageToTarget(
          unit,
          t,
          [{ amount: amt, type: ab.damageType, isArea: true, traits: ["area-damage"] }],
          {
            isCrit: chk.degree === DEGREE.CRIT_FAIL,
            isPhysical: false,
            rng,
            options,
            logLines,
            round,
            turnContext,
            label: `${unit.name} [${ab.name}, ${t.name} ${DEGREE_LABELS[chk.degree]}]`
          }
        );
      }
      break;
    }

    case "spell-heal": {
      consumeSpellResource(unit, cand.spell);
      if (checkActionDisruptionGates(unit, { isManipulate: cand.spell.hasManipulate, isSpell: true, rng, logLines, round, actionName: cand.spell.name })) {
        break;
      }
      if (cand.spell.hasManipulate) {
        const rs = dispatchReactiveStrikes(unit, allUnits, {
          rng,
          options,
          logLines,
          round,
          turnContext,
          triggerKind: "manipulate",
          triggerReason: cand.spell.name
        });
        if (!canAct(unit) || rs.disrupted) break;
      }

      if (cand.spell.fastHealingAmount) {
        cand.target.lifeBoostAmount = cand.spell.fastHealingAmount;
        cand.target.lifeBoostRounds = cand.spell.fastHealingRounds || 4;
        if (logLines) logLines.push(`R${round}: ${unit.name} casts ${cand.spell.name} on ${cand.target.name} (Fast Healing ${cand.spell.fastHealingAmount})`);
        break;
      }

      const amt = rollDiceFormula(cand.formulaUsed || cand.spell.healFormula, rng, { minResult: 1 });
      applyHealingToTarget(unit, cand.target, amt, {
        isVitality: Boolean(cand.spell.vitalityHealing),
        logLines,
        round,
        label: `${unit.name} casts ${cand.label}`
      });
      if (cand.spell.grantsSaveBonus > 0) {
        cand.target.statusSaveBonus = Math.max(cand.target.statusSaveBonus, cand.spell.grantsSaveBonus);
        cand.target.statusSaveRounds = Math.max(cand.target.statusSaveRounds, 10);
      }
      if (cand.spell.grantsAllyAcBonus > 0 && cand.target.runtimeId !== unit.runtimeId) {
        cand.target.layOnHandsAcRounds = Math.max(cand.target.layOnHandsAcRounds, 1);
      }
      break;
    }

    case "spell-heal-emanation": {
      consumeSpellResource(unit, cand.spell);
      if (checkActionDisruptionGates(unit, { isManipulate: true, isSpell: true, rng, logLines, round, actionName: cand.label })) {
        break;
      }
      const rs = dispatchReactiveStrikes(unit, allUnits, {
        rng,
        options,
        logLines,
        round,
        turnContext,
        triggerKind: "manipulate",
        triggerReason: cand.label
      });
      if (!canAct(unit) || rs.disrupted) break;

      const sharedAmt = rollDiceFormula(cand.formulaUsed, rng, { minResult: 1 });
      for (const ally of cand.targets) {
        applyHealingToTarget(unit, ally, sharedAmt, {
          isVitality: true,
          logLines,
          round,
          label: `${unit.name} [${cand.label}]`
        });
      }
      const dc = getEffectiveSpellDC(unit, cand.spell.entryId);
      for (const foe of cand.undeadFoes ?? []) {
        if (!isActive(foe)) continue;
        const chk = rollCheck(getEffectiveSave(foe, "fortitude"), dc, rng);
        if (chk.degree === DEGREE.CRIT_SUCCESS) continue;
        const dmg = chk.degree === DEGREE.CRIT_FAIL ? sharedAmt * 2 : chk.degree === DEGREE.SUCCESS ? Math.floor(sharedAmt / 2) : sharedAmt;
        applyDamageToTarget(
          unit,
          foe,
          [{ amount: Math.max(1, dmg), type: "vitality", isMagical: true, isSpell: true, isArea: true, traits: ["vitality", "healing", "spells"] }],
          { isCrit: chk.degree === DEGREE.CRIT_FAIL, isSpell: true, rng, options, logLines, round, turnContext, label: `${unit.name} [3A Heal vs Undead]` }
        );
      }
      break;
    }

    case "spell-buff": {
      consumeSpellResource(unit, cand.spell);
      if (checkActionDisruptionGates(unit, { isManipulate: cand.spell.hasManipulate, isSpell: true, rng, logLines, round, actionName: cand.spell.name })) {
        break;
      }
      if (cand.spell.hasManipulate) {
        const rs = dispatchReactiveStrikes(unit, allUnits, {
          rng,
          options,
          logLines,
          round,
          turnContext,
          triggerKind: "manipulate",
          triggerReason: cand.spell.name
        });
        if (!canAct(unit) || rs.disrupted) break;
      }

      const allies = allUnits.filter((u) => u.side === unit.side && isActive(u));
      if (cand.spell.effectKey === "courageous-anthem") {
        const dur = unit.riders?.lingeringComposition ? 3 : 1;
        for (const a of allies) {
          if (getDistanceFt(unit, a, options) <= 60) {
            a.statusAttackBonus = Math.max(a.statusAttackBonus, 1);
            a.statusAttackRounds = Math.max(a.statusAttackRounds, dur);
            a.statusDamageBonus = Math.max(a.statusDamageBonus, 1);
            a.statusDamageRounds = Math.max(a.statusDamageRounds, dur);
          }
        }
      } else if (cand.spell.effectKey === "bless") {
        for (const a of allies) {
          if (getDistanceFt(unit, a, options) <= 15) {
            a.statusAttackBonus = Math.max(a.statusAttackBonus, 1);
            a.statusAttackRounds = Math.max(a.statusAttackRounds, 10);
          }
        }
      } else if (cand.spell.effectKey === "haste") {
        // Player Core p.445 Quickened: takes effect at the start of the target's NEXT turn!
        cand.target.pendingQuickened = true;
        cand.target.pendingQuickenedRounds = 10;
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
        unit.shieldCantripRank = cand.spell.castRank || 1;
      } else if (cand.spell.effectKey === "guidance") {
        cand.target.statusAttackBonus = Math.max(cand.target.statusAttackBonus, 1);
        cand.target.statusAttackRounds = Math.max(cand.target.statusAttackRounds, 1);
      } else if (cand.spell.effectKey === "protection") {
        cand.target.layOnHandsAcRounds = Math.max(cand.target.layOnHandsAcRounds, 10);
        cand.target.statusSaveBonus = Math.max(cand.target.statusSaveBonus, 1);
        cand.target.statusSaveRounds = Math.max(cand.target.statusSaveRounds, 10);
      }
      if (logLines) {
        logLines.push(`R${round}: ${unit.name} casts ${cand.spell.name} on ${cand.spell.partyWide ? "allies" : cand.target.name}`);
      }
      break;
    }

    case "spell-debuff": {
      consumeSpellResource(unit, cand.spell);
      if (checkActionDisruptionGates(unit, { isManipulate: cand.spell.hasManipulate, isSpell: true, rng, logLines, round, actionName: cand.spell.name })) {
        break;
      }
      if (cand.spell.hasManipulate) {
        const rs = dispatchReactiveStrikes(unit, allUnits, {
          rng,
          options,
          logLines,
          round,
          turnContext,
          triggerKind: "manipulate",
          triggerReason: cand.spell.name
        });
        if (!canAct(unit) || rs.disrupted) break;
      }

      const enemies = prioritizeTargets(unit, allUnits.filter((u) => u.side !== unit.side && isActive(u)), options);
      const targets = cand.spell.maxTargets > 1 ? enemies.slice(0, cand.spell.maxTargets) : [cand.target];
      const dc = getEffectiveSpellDC(unit, cand.spell.entryId);

      for (const t of targets) {
        if (!isActive(t)) continue;
        if (cand.spell.effectKey === "dirge-of-doom") {
          if (getDistanceFt(unit, t, options) <= 30 && !t.isMindless && !hasImmunity(t.iwr, "fear")) {
            t.frightened = Math.max(t.frightened, 1);
          }
          continue;
        }

        const incapDelta = cand.spell.incapacitation && t.level > cand.spell.castRank * 2 ? 1 : 0;
        const chk = rollCheck(getEffectiveSave(t, cand.spell.save), dc, rng, {
          degreeAdjustments: getSaveDegreeAdjustments(t, cand.spell.save),
          incapacitationDelta: incapDelta
        });

        if (cand.spell.effectKey === "fear") {
          if (chk.degree === DEGREE.CRIT_FAIL) {
            t.frightened = Math.max(t.frightened, 3);
            t.fleeingRounds = Math.max(t.fleeingRounds, 1);
          } else if (chk.degree === DEGREE.FAIL) {
            t.frightened = Math.max(t.frightened, 2);
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.frightened = Math.max(t.frightened, 1);
          }
        } else if (cand.spell.effectKey === "slow") {
          if (chk.degree === DEGREE.CRIT_FAIL) {
            t.pendingSlowed = Math.max(t.pendingSlowed, 2);
            t.pendingSlowedRounds = 10;
          } else if (chk.degree === DEGREE.FAIL) {
            t.pendingSlowed = Math.max(t.pendingSlowed, 1);
            t.pendingSlowedRounds = 10;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.pendingSlowed = Math.max(t.pendingSlowed, 1);
            t.pendingSlowedRounds = Math.max(t.pendingSlowedRounds, 1);
          }
        } else if (cand.spell.effectKey === "synesthesia") {
          if (chk.degree <= DEGREE.FAIL) {
            t.clumsy = Math.max(t.clumsy, 3);
            t.clumsyRounds = 10;
            t.stupefied = Math.max(t.stupefied, 1);
            t.stupefiedRounds = 10;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.clumsy = Math.max(t.clumsy, 3);
            t.clumsyRounds = Math.max(t.clumsyRounds, 1);
          }
        } else if (cand.spell.effectKey === "paralyze") {
          if (chk.degree === DEGREE.CRIT_FAIL) {
            t.paralyzed = true;
            t.paralyzedRounds = 4;
          } else if (chk.degree === DEGREE.FAIL) {
            t.paralyzed = true;
            t.paralyzedRounds = 1;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.stunned = Math.max(t.stunned, 1);
          }
        } else if (cand.spell.effectKey === "command") {
          if (chk.degree <= DEGREE.FAIL) {
            t.prone = true;
            t.pendingSlowed = Math.max(t.pendingSlowed, 1);
            t.pendingSlowedRounds = 1;
          }
        } else if (cand.spell.effectKey === "laughing-fit") {
          if (chk.degree <= DEGREE.FAIL) {
            t.laughingFitNoReactions = true;
            t.pendingSlowed = Math.max(t.pendingSlowed, 1);
            t.pendingSlowedRounds = 4;
            unit.sustainedEffect = { name: cand.spell.name, targetId: t.runtimeId };
            unit.sustainedThisTurn = true;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.laughingFitNoReactions = true;
          }
        } else if (cand.spell.effectKey === "revealing-light") {
          if (chk.degree <= DEGREE.FAIL) {
            t.dazzledRounds = Math.max(t.dazzledRounds, 2);
            t.concealedRounds = 0;
          }
        } else if (cand.spell.effectKey === "enfeeble") {
          if (chk.degree <= DEGREE.FAIL) {
            t.enfeebled = Math.max(t.enfeebled, chk.degree === DEGREE.CRIT_FAIL ? 3 : 2);
            t.enfeebledRounds = 10;
          } else if (chk.degree === DEGREE.SUCCESS) {
            t.enfeebled = Math.max(t.enfeebled, 1);
            t.enfeebledRounds = 1;
          }
        } else if (cand.spell.effectKey === "stupefy") {
          if (chk.degree <= DEGREE.FAIL) {
            t.stupefied = Math.max(t.stupefied, 2);
            t.stupefiedRounds = 10;
          }
        } else if (cand.spell.effectKey === "bane" && chk.degree <= DEGREE.FAIL) {
          t.statusPenaltyAttack = Math.max(t.statusPenaltyAttack, 1);
          t.statusPenaltyRounds = 10;
        }
        if (logLines) {
          logLines.push(
            `R${round}: ${unit.name} casts ${cand.spell.name} on ${t.name} (${chk.total} vs DC ${dc}${incapDelta ? " [Incapacitation]" : ""}: ${DEGREE_LABELS[chk.degree]})`
          );
        }
      }
      break;
    }

    case "spell-damage": {
      const sp = cand.spell;
      consumeSpellResource(unit, sp);
      if (checkActionDisruptionGates(unit, { isManipulate: sp.hasManipulate, isSpell: true, rng, logLines, round, actionName: sp.name })) {
        break;
      }
      if (sp.hasManipulate) {
        const rs = dispatchReactiveStrikes(unit, allUnits, {
          rng,
          options,
          logLines,
          round,
          turnContext,
          triggerKind: "manipulate",
          triggerReason: sp.name
        });
        if (!canAct(unit) || rs.disrupted) break;
      }

      if (sp.role === "auto-hit") {
        // Force Barrage: roll shards and combine into ONE force damage instance per target before resistance!
        const shards = cand.castActions || sp.actionCost;
        let total = 0;
        for (let i = 0; i < shards; i++) {
          total += rollDiceFormula(sp.damageInstances[0]?.formula || "1d4+1", rng, { minResult: 1 });
        }
        applyDamageToTarget(
          unit,
          cand.target,
          [{ ...sp.damageInstances[0], amount: total, isSpell: true }],
          {
            isCrit: false,
            isPhysical: false,
            isSpell: true,
            rng,
            options,
            logLines,
            round,
            turnContext,
            label: `${unit.name} casts ${sp.name} (${shards}A)`
          }
        );
      } else if (sp.role === "damage-attack") {
        const flatDc = getTargetingFlatCheckDC(unit, cand.target);
        if (flatDc > 1 && !resolveFlatCheck(flatDc, rng).passed) {
          unit.sureStrikeActive = false;
          unit.attacksMadeThisTurn += 1;
          if (logLines) logLines.push(`R${round}: ${unit.name}'s ${sp.name} misses concealment flat check`);
          break;
        }
        const effAtk = getEffectiveSpellAttack(unit, sp.entryId, unit.attacksMadeThisTurn, cand.target);
        const effAc = getEffectiveAC(cand.target, { attacker: unit, allUnits, options });
        const fortune = unit.sureStrikeActive;
        unit.sureStrikeActive = false;
        const chk = rollCheck(effAtk, effAc, rng, { fortune });
        unit.attacksMadeThisTurn += 1;
        if (chk.degree <= DEGREE.FAIL) {
          if (logLines) {
            logLines.push(
              `R${round}: ${unit.name} casts ${sp.name} at ${cand.target.name} (${chk.total} vs AC ${effAc}: ${DEGREE_LABELS[chk.degree]})`
            );
          }
        } else {
          const isCrit = chk.degree === DEGREE.CRIT_SUCCESS;
          const doubleDmg = isCrit && !hasImmunity(cand.target.iwr, "critical-hits");
          const instant = sp.damageInstances.filter((d) => d.category !== "persistent");
          const persist = sp.damageInstances.filter((d) => d.category === "persistent");
          const rolled = instant.map((d) => ({
            ...d,
            isSpell: true,
            amount: rollDiceFormula(d.formula, rng, { double: doubleDmg, minResult: 1 })
          }));
          if (rolled.length > 0) {
            applyDamageToTarget(unit, cand.target, rolled, {
              isCrit,
              isPhysical: ["bludgeoning", "piercing", "slashing"].includes(rolled[0]?.type),
              isSpell: true,
              rng,
              options,
              logLines,
              round,
              turnContext,
              label: `${unit.name} casts ${sp.name} [${chk.total} vs AC ${effAc}: ${DEGREE_LABELS[chk.degree]}]`
            });
          }
          for (const p of persist) {
            addPersistentDamage(
              cand.target,
              doubleDmg ? doubleDiceFormulaString(p.formula) : p.formula,
              p.type,
              unit,
              { logLines, round }
            );
          }
          if (isCrit && sp.critPersistent) {
            addPersistentDamage(cand.target, sp.critPersistent.formula, sp.critPersistent.type, unit, { logLines, round });
          }
        }
      } else if (sp.role === "damage-save") {
        const targets = cand.areaTargets && cand.areaTargets.length > 0 ? cand.areaTargets : [cand.target];
        const dc = getEffectiveSpellDC(unit, sp.entryId);
        const instant = sp.damageInstances.filter((d) => d.category !== "persistent");
        const persist = sp.damageInstances.filter((d) => d.category === "persistent");

        // Shared base roll per damage component across all targets of a single AoE cast (Player Core p.429)
        const baseRolls = instant.map((d) => ({
          inst: d,
          baseAmt: rollDiceFormula(d.formula, rng, { minResult: 1 })
        }));

        for (const t of targets) {
          if (!isActive(t)) continue;
          if (sp.isHarm && t.hasVoidHealing) {
            applyHealingToTarget(unit, t, baseRolls[0]?.baseAmt || 0, {
              isVoid: true,
              logLines,
              round,
              label: `${unit.name} casts ${sp.name}`
            });
            continue;
          }
          const chk = rollCheck(getEffectiveSave(t, sp.save), dc, rng, {
            degreeAdjustments: getSaveDegreeAdjustments(t, sp.save)
          });
          if (chk.degree === DEGREE.CRIT_SUCCESS || (chk.degree === DEGREE.SUCCESS && sp.basicSave === false)) {
            if (logLines) logLines.push(`R${round}: ${unit.name} casts ${sp.name} -> ${t.name} saves (${DEGREE_LABELS[chk.degree]})`);
            continue;
          }
          const isCritFail = chk.degree === DEGREE.CRIT_FAIL;
          const isHalf = chk.degree === DEGREE.SUCCESS && sp.basicSave !== false;
          const rolled = baseRolls.map(({ inst, baseAmt }) => ({
            ...inst,
            isSpell: true,
            amount: isCritFail ? baseAmt * 2 : isHalf ? Math.max(1, Math.floor(baseAmt / 2)) : baseAmt
          }));
          if (rolled.length > 0) {
            applyDamageToTarget(unit, t, rolled, {
              isCrit: isCritFail,
              isPhysical: ["bludgeoning", "piercing", "slashing"].includes(rolled[0]?.type),
              isSpell: true,
              rng,
              options,
              logLines,
              round,
              turnContext,
              label: `${unit.name} casts ${sp.name} [${t.name} ${sp.save} ${chk.total} vs DC ${dc}: ${DEGREE_LABELS[chk.degree]}]`
            });
          }
          if (sp.inflictsClumsyOnFail && chk.degree <= DEGREE.FAIL) {
            t.clumsy = Math.max(t.clumsy, sp.inflictsClumsyOnFail);
            t.clumsyRounds = Math.max(t.clumsyRounds, 1);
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

function tickEndOfTurn(unit, allUnits, { rng, options, logLines, round, turnContext }) {
  // Expire unsustained spell effects owned by this caster
  if (unit.sustainedEffect && !unit.sustainedThisTurn) {
    const tgt = allUnits.find((u) => u.runtimeId === unit.sustainedEffect.targetId);
    if (tgt) tgt.laughingFitNoReactions = false;
    unit.sustainedEffect = null;
  }

  // Release grapples held by this unit at end of turn if not renewed
  for (const other of allUnits) {
    if (other.grabbedById === unit.runtimeId && unit.eligibleMonsterGrabTargetId !== other.runtimeId) {
      // Keep grab 1 round, expire on subsequent end-of-turn
      if (other.grabbed) {
        other.grabbed = false;
        other.restrained = false;
        other.grabbedById = null;
      }
    }
  }

  // Frightened decrements at end of turn unless inside an active enemy Dirge of Doom aura (30 ft)
  if (unit.frightened > 0) {
    const inDirgeAura = allUnits.some(
      (foe) =>
        foe.side !== unit.side &&
        isActive(foe) &&
        foe.spells?.some((s) => s.effectKey === "dirge-of-doom") &&
        getDistanceFt(foe, unit, options) <= 30
    );
    const floorVal = inDirgeAura ? 1 : 0;
    unit.frightened = Math.max(floorVal, unit.frightened - 1);
  }

  for (const abId of Object.keys(unit.abilityCooldown)) {
    if (unit.abilityCooldown[abId] > 0) unit.abilityCooldown[abId] -= 1;
  }

  if (unit.offGuardRounds > 0) unit.offGuardRounds -= 1;
  unit.offGuardToActors.clear();

  if (unit.clumsyRounds > 0) {
    unit.clumsyRounds -= 1;
    if (unit.clumsyRounds === 0) unit.clumsy = 0;
  }
  if (unit.enfeebledRounds > 0) {
    unit.enfeebledRounds -= 1;
    if (unit.enfeebledRounds === 0) unit.enfeebled = 0;
  }
  if (unit.stupefiedRounds > 0) {
    unit.stupefiedRounds -= 1;
    if (unit.stupefiedRounds === 0) unit.stupefied = 0;
  }
  if (unit.slowedRounds > 0) {
    unit.slowedRounds -= 1;
    if (unit.slowedRounds === 0) unit.slowed = 0;
  }
  if (unit.paralyzedRounds > 0) {
    unit.paralyzedRounds -= 1;
    if (unit.paralyzedRounds === 0) unit.paralyzed = false;
  }
  if (unit.fleeingRounds > 0) unit.fleeingRounds -= 1;
  if (unit.dazzledRounds > 0) unit.dazzledRounds -= 1;
  if (unit.blindedRounds > 0) unit.blindedRounds -= 1;
  if (unit.concealedRounds > 0) unit.concealedRounds -= 1;
  if (unit.layOnHandsAcRounds > 0) unit.layOnHandsAcRounds -= 1;
  if (unit.regenSuppressedRounds > 0) unit.regenSuppressedRounds -= 1;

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

  // Persistent damage ticks at end of turn, followed by DC 15 flat check recovery!
  if (unit.persistentDamage.length > 0 && isAlive(unit)) {
    const remaining = [];
    for (const pd of unit.persistentDamage) {
      if (pd.type === "bleed" && (unit.isUndead || unit.isConstruct)) continue;
      const amt = rollDiceFormula(pd.formula, rng, { minResult: 1 });
      applyDamageToTarget(
        pd.sourceUnit || null,
        unit,
        [{ amount: amt, type: pd.type, category: "persistent" }],
        {
          isCrit: false,
          isPhysical: false,
          rng,
          options,
          logLines,
          round,
          turnContext,
          label: `Persistent ${pd.type}`
        }
      );
      if (!isAlive(unit)) break;
      const rec = resolveFlatCheck(15, rng);
      if (!rec.passed) remaining.push(pd);
      else if (logLines) logLines.push(`R${round}: ${unit.name} recovers from persistent ${pd.type} (rolled ${rec.d20} vs DC 15)`);
    }
    unit.persistentDamage = remaining;
  }
}

function hasCombatCapableSide(units) {
  return units.some(
    (u) =>
      isActive(u) ||
      (!u.dead && Boolean(u.riders?.regeneration) && u.regenSuppressedRounds <= 0)
  );
}

/**
 * Run a single complete encounter trial.
 */
export function runSingleTrial(
  partyEntries,
  enemyEntries,
  options = {},
  { rng = null, trialSeed = 1, recordLog = false } = {}
) {
  const effectiveRng = rng || createRng(trialSeed);
  const maxRounds = clamp(Math.round(Number(options.maxRounds ?? 25)), 5, 100);
  const partyUnits = instantiateSide(partyEntries, "party", options);
  const enemyUnits = instantiateSide(enemyEntries, "enemy", options);
  placeInitialFormation(partyUnits, enemyUnits, options);
  const allUnits = [...partyUnits, ...enemyUnits];

  const logLines = recordLog ? [] : null;

  // Roll Initiative & apply Quick-Tempered free-action Rage
  for (const u of allUnits) {
    u.initiative = rollDie(20, effectiveRng) + u.initiativeMod;
    u.tieRoll = effectiveRng();
    if (u.tactics?.rage && u.riders?.quickTempered && !u.raging && options.rulesetMode !== "legacy") {
      u.raging = true;
      u.rageTempHpLocked = true;
      u.tempHp = Math.max(u.tempHp, Math.max(1, u.level + Math.max(0, u.abilities?.con ?? 0)));
    }
  }

  const turnOrder = [...allUnits].sort((a, b) => {
    if (b.initiative !== a.initiative) return b.initiative - a.initiative;
    if (options.tieBreakPolicy !== "symmetric-random" && a.side !== b.side) {
      return a.side === "enemy" ? -1 : 1; // Player Core p.436: adversaries win initiative ties vs PCs
    }
    return b.tieRoll - a.tieRoll || a.runtimeId.localeCompare(b.runtimeId);
  });

  if (logLines) {
    logLines.push(
      `Initiative (${options.spatialMode || "grid-2d"}): ${turnOrder.map((u) => `${u.name} (${u.initiative})`).join(", ")}`
    );
  }

  let winner = "draw";
  let terminalOutcome = "timeout";
  let timeoutReason = "max-rounds-reached";
  let roundsCompleted = 0;

  const actedThisRound = new Set();

  for (let round = 1; round <= maxRounds; round++) {
    roundsCompleted = round;
    actedThisRound.clear();

    let turnGuard = 0;
    while (turnGuard < turnOrder.length * 3 + 10) {
      turnGuard++;
      const partyCapable = hasCombatCapableSide(partyUnits);
      const enemyCapable = hasCombatCapableSide(enemyUnits);
      if (!partyCapable || !enemyCapable) {
        if (partyCapable && !enemyCapable) {
          winner = "party";
          terminalOutcome = "party";
          timeoutReason = null;
        } else if (!partyCapable && enemyCapable) {
          winner = "enemy";
          terminalOutcome = "enemy";
          timeoutReason = null;
        } else {
          winner = "draw";
          terminalOutcome = "mutual-defeat";
          timeoutReason = "mutual-defeat";
        }
        break;
      }

      const unit = turnOrder.find((u) => !u.dead && !actedThisRound.has(u.runtimeId));
      if (!unit) break;
      actedThisRound.add(unit.runtimeId);

      const turnContext = { turnOrder, actedThisRound, actingUnit: unit, allUnits };

      // --- Start of Turn Resets & Pending Slowed/Quickened Activation ---
      if (unit.shield) unit.shield.raised = false;
      unit.shieldCantripRaised = false;
      unit.nimbleDodgeActive = false;
      unit.sureStrikeActive = false;
      unit.reactionAvailable = true;
      unit.attacksMadeThisTurn = 0;
      unit.lastAttackMissed = false;
      unit.flourishUsedThisTurn = false;
      unit.finisherUsedThisTurn = false;
      unit.precisionEdgeUsedThisTurn = false;
      unit.usedTwoHandedThisTurn = false;
      unit.sustainedThisTurn = false;
      unit.eligibleMonsterGrabTargetId = null;
      unit.eligibleMonsterKnockdownTargetId = null;
      unit.spellUsesThisTurn = {};

      if (unit.pendingQuickened) {
        unit.quickened = true;
        unit.quickenedRounds = Math.max(unit.quickenedRounds, unit.pendingQuickenedRounds || 10);
        unit.pendingQuickened = false;
        unit.pendingQuickenedRounds = 0;
      }
      if (unit.pendingSlowed > 0) {
        unit.slowed = Math.max(unit.slowed, unit.pendingSlowed);
        unit.slowedRounds = Math.max(unit.slowedRounds, unit.pendingSlowedRounds || 1);
        unit.pendingSlowed = 0;
        unit.pendingSlowedRounds = 0;
      }

      // Regeneration & Fast Healing at Start of Turn
      if (unit.riders?.regeneration && unit.regenSuppressedRounds <= 0 && !unit.dead) {
        applyHealingToTarget(unit, unit, unit.riders.regeneration.value, {
          logLines,
          round,
          label: `${unit.name} [Regeneration]`
        });
      }
      if (unit.riders?.fastHealing > 0 && isActive(unit) && unit.hp < unit.maxHp) {
        applyHealingToTarget(unit, unit, unit.riders.fastHealing, {
          logLines,
          round,
          label: `${unit.name} [Fast Healing]`
        });
      }
      if (unit.lifeBoostRounds > 0 && !unit.dead) {
        unit.lifeBoostRounds -= 1;
        applyHealingToTarget(unit, unit, unit.lifeBoostAmount, {
          isVitality: true,
          logLines,
          round,
          label: `${unit.name} [Life Boost]`
        });
      }

      // Monster Frightful Presence aura check at start of monster's turn
      if (unit.riders?.frightfulPresence && isActive(unit)) {
        const fp = unit.riders.frightfulPresence;
        for (const foe of allUnits) {
          if (foe.side === unit.side || !isActive(foe) || foe.isMindless) continue;
          if (foe.frightfulPresenceChecked.has(unit.runtimeId)) continue;
          if (getDistanceFt(unit, foe, options) > fp.radiusFt) continue;
          if (hasImmunity(foe.iwr, "fear") || hasImmunity(foe.iwr, "mental")) continue;
          foe.frightfulPresenceChecked.add(unit.runtimeId);
          const chk = rollCheck(getEffectiveSave(foe, "will"), fp.dc, effectiveRng, {
            degreeAdjustments: getSaveDegreeAdjustments(foe, "will")
          });
          if (chk.degree === DEGREE.CRIT_FAIL) foe.frightened = Math.max(foe.frightened, 4);
          else if (chk.degree === DEGREE.FAIL) foe.frightened = Math.max(foe.frightened, 2);
          else if (chk.degree === DEGREE.SUCCESS) foe.frightened = Math.max(foe.frightened, 1);
        }
      }

      // Recovery Check if Unconscious & Dying
      if (unit.unconscious && unit.dying > 0) {
        const dc = 10 + unit.dying;
        const rec = resolveFlatCheck(dc, effectiveRng);
        if (rec.degree === DEGREE.CRIT_SUCCESS) unit.dying = Math.max(0, unit.dying - 2);
        else if (rec.degree === DEGREE.SUCCESS) unit.dying = Math.max(0, unit.dying - 1);
        else if (rec.degree === DEGREE.FAIL) unit.dying += 1;
        else unit.dying += 2;

        const deathThreshold = (unit.riders?.diehard ? 5 : 4) - unit.doomed;
        if (unit.dying >= deathThreshold) {
          if (options.useHeroPoints && unit.isPC && unit.heroPoints > 0) {
            unit.heroPoints = 0;
            unit.dying = 0;
            if (logLines) logLines.push(`R${round}: ${unit.name} spends Hero Point -> Heroic Recovery (0 HP, stable)!`);
          } else {
            unit.dead = true;
            if (logLines) logLines.push(`R${round}: ${unit.name} fails Recovery Check (${rec.d20} vs DC ${dc}) -> DEAD!`);
          }
        } else if (unit.dying === 0) {
          unit.wounded = Math.min(4, unit.wounded + 1);
          if (logLines) logLines.push(`R${round}: ${unit.name} stabilizes (${rec.d20} vs DC ${dc}, Wounded ${unit.wounded})`);
        } else if (logLines) {
          logLines.push(
            `R${round}: ${unit.name} Recovery Check (${rec.d20} vs DC ${dc}: ${DEGREE_LABELS[rec.degree]}, Dying ${unit.dying})`
          );
        }
        tickEndOfTurn(unit, allUnits, { rng: effectiveRng, options, logLines, round, turnContext });
        continue;
      }

      if (!canAct(unit)) {
        if (unit.paralyzed) unit.actionsLostToConditions += 3;
        tickEndOfTurn(unit, allUnits, { rng: effectiveRng, options, logLines, round, turnContext });
        continue;
      }

      // --- Action Pool Grant (Stunned overrides Slowed; Quickened grants 1 restricted Stride/Strike token) ---
      let actionsLeft = 3;
      let lostToStun = 0;
      if (unit.stunned > 0) {
        lostToStun = Math.min(actionsLeft, unit.stunned);
        actionsLeft -= lostToStun;
        unit.stunned = Math.max(0, unit.stunned - lostToStun);
        unit.actionsLostToConditions += lostToStun;
        if (unit.stunned > 0) unit.reactionAvailable = false;
      }
      const effSlow = Math.max(0, unit.slowed - lostToStun);
      if (effSlow > 0) {
        const lostToSlow = Math.min(actionsLeft, effSlow);
        actionsLeft -= lostToSlow;
        unit.actionsLostToConditions += lostToSlow;
      }
      let hasQuickenedToken = Boolean(unit.quickened);

      // Fleeing creatures must spend actions Striding away and cannot take offensive actions
      if (unit.fleeingRounds > 0) {
        unit.actionsLostToConditions += actionsLeft;
        if (logLines) logLines.push(`R${round}: ${unit.name} is Fleeing and spends turn retreating!`);
        tickEndOfTurn(unit, allUnits, { rng: effectiveRng, options, logLines, round, turnContext });
        continue;
      }

      let safety = 0;
      while ((actionsLeft > 0 || hasQuickenedToken) && canAct(unit) && safety < 6) {
        safety++;
        const cand = chooseAction(unit, allUnits, actionsLeft, round, options, { hasQuickenedToken });
        if (!cand) break;

        if (hasQuickenedToken && cand.canSpendQuickened && cand.actionCost === 1) {
          hasQuickenedToken = false;
        } else if (hasQuickenedToken && cand.canSpendQuickened && cand.actionCost <= actionsLeft + 1) {
          hasQuickenedToken = false;
          actionsLeft -= cand.actionCost - 1;
        } else if (cand.actionCost <= actionsLeft) {
          actionsLeft -= cand.actionCost;
        } else {
          break;
        }

        executeCandidate(unit, cand, allUnits, {
          rng: effectiveRng,
          options,
          logLines,
          round,
          turnContext
        });

        if (!hasCombatCapableSide(partyUnits) || !hasCombatCapableSide(enemyUnits)) break;
      }

      tickEndOfTurn(unit, allUnits, { rng: effectiveRng, options, logLines, round, turnContext });
    }

    const partyCapableAfter = hasCombatCapableSide(partyUnits);
    const enemyCapableAfter = hasCombatCapableSide(enemyUnits);
    if (!partyCapableAfter || !enemyCapableAfter) {
      if (partyCapableAfter && !enemyCapableAfter) {
        winner = "party";
        terminalOutcome = "party";
        timeoutReason = null;
      } else if (!partyCapableAfter && enemyCapableAfter) {
        winner = "enemy";
        terminalOutcome = "enemy";
        timeoutReason = null;
      } else {
        winner = "draw";
        terminalOutcome = "mutual-defeat";
        timeoutReason = "mutual-defeat";
      }
      break;
    }
  }

  const pcUnits = partyUnits.filter((u) => u.isPC);
  const relevantPcs = pcUnits.length > 0 ? pcUnits : partyUnits;
  const partyAllIncapacitated = partyUnits.every((u) => !isActive(u));
  // Strict RAW distinction: True TPK requires ALL original PCs dead (not merely unconscious at Dying 1!)
  const trueTpk = relevantPcs.every((u) => u.dead);
  const unresolvedDyingCount = partyUnits.filter((u) => !u.dead && u.dying > 0).length;

  return {
    trialSeed,
    winner,
    outcome: terminalOutcome,
    timeoutReason,
    rounds: roundsCompleted,
    tpk: partyAllIncapacitated, // Backward-compatible "total party knockout/defeat"
    partyAllIncapacitated,
    trueTpk,
    anyPcDown: partyUnits.some((u) => u.wasDowned),
    anyPcDead: relevantPcs.some((u) => u.dead),
    unresolvedDyingCount,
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

export function simulateTrial(config, trialSeed, options = {}) {
  return runSingleTrial(config.partyEntries, config.enemyEntries, config.options ?? config, {
    trialSeed,
    recordLog: Boolean(options.recordLog)
  });
}

function aggregateTrials(
  trials,
  partyEntries,
  enemyEntries,
  options,
  seedUsed,
  startTimeMs,
  { requestedTrials = trials.length, cancelled = false } = {}
) {
  const n = Math.max(1, trials.length);
  let partyWins = 0;
  let enemyWins = 0;
  let draws = 0;
  let mutualDefeats = 0;
  let timeouts = 0;
  let partyIncapCount = 0;
  let trueTpkCount = 0;
  let anyPcDowns = 0;
  let anyPcDeaths = 0;

  const roundList = [];
  const winRoundList = [];
  const partyHpList = [];
  const enemyHpList = [];

  let totalPartyDamageTaken = 0;
  let totalDamagePrevented = 0;
  let totalHealingEffective = 0;
  let totalHealingWasted = 0;
  let totalSlotsSpent = 0;
  let totalFocusSpent = 0;
  let totalActionsLost = 0;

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
        rawDamageDealt: 0,
        overkillDamage: 0,
        damageTaken: 0,
        damagePrevented: 0,
        healingDone: 0,
        healingWasted: 0,
        hpLeftPctSum: 0,
        survivedCount: 0,
        aliveAtEndCount: 0,
        downedCount: 0,
        revivedCount: 0,
        deadCount: 0,
        actionsSpent: 0,
        reactionsUsed: 0,
        slotsSpent: 0,
        actionCounts: {}
      });
    }
  };
  registerEntries(partyEntries, "party");
  registerEntries(enemyEntries, "enemy");

  for (const t of trials) {
    if (t.winner === "party") {
      partyWins++;
      winRoundList.push(t.rounds);
    } else if (t.winner === "enemy") {
      enemyWins++;
    } else {
      draws++;
      if (t.outcome === "mutual-defeat") mutualDefeats++;
      else timeouts++;
    }

    if (t.partyAllIncapacitated) partyIncapCount++;
    if (t.trueTpk) trueTpkCount++;
    if (t.anyPcDown) anyPcDowns++;
    if (t.anyPcDead) anyPcDeaths++;

    roundList.push(t.rounds);
    partyHpList.push(t.partyHpPct * 100);
    enemyHpList.push(t.enemyHpPct * 100);

    for (const u of t.units) {
      if (u.side === "party") {
        totalPartyDamageTaken += u.damageTaken;
        totalDamagePrevented += u.damagePrevented;
        totalHealingEffective += u.healingDone;
        totalHealingWasted += u.healingWasted;
        totalSlotsSpent += u.slotsSpent;
        totalFocusSpent += u.focusSpent;
        totalActionsLost += u.actionsLostToConditions;
      }

      const bucket = entryStats.get(`${u.side}:${u.entryId}`);
      if (!bucket) continue;
      bucket.totalInstances++;
      bucket.damageDealt += u.damageDealt;
      bucket.rawDamageDealt += u.rawDamageDealt;
      bucket.overkillDamage += u.overkillDamage;
      bucket.damageTaken += u.damageTaken;
      bucket.damagePrevented += u.damagePrevented;
      bucket.healingDone += u.healingDone;
      bucket.healingWasted += u.healingWasted;
      bucket.hpLeftPctSum += Math.max(0, u.hp) / Math.max(1, u.maxHp);
      if (isActive(u)) bucket.survivedCount++;
      if (!u.dead) bucket.aliveAtEndCount++;
      if (u.wasDowned) bucket.downedCount++;
      bucket.revivedCount += u.revivedCount;
      if (u.dead) bucket.deadCount++;
      bucket.actionsSpent += u.actionsSpent;
      bucket.reactionsUsed += u.reactionsUsed;
      bucket.slotsSpent += u.slotsSpent;
      for (const [actLabel, cnt] of Object.entries(u.actionCounts)) {
        bucket.actionCounts[actLabel] = (bucket.actionCounts[actLabel] || 0) + cnt;
      }
    }
  }

  const roundStats = computeQuantiles(roundList);
  const winRoundStats = computeQuantiles(winRoundList);
  const partyHpStats = computeQuantiles(partyHpList);
  const enemyHpStats = computeQuantiles(enemyHpList);

  const partyWinRate = (partyWins / n) * 100;
  const enemyWinRate = (enemyWins / n) * 100;
  const drawRate = (draws / n) * 100;

  const partyWinCI = computeWilsonInterval(partyWins, n);
  const enemyWinCI = computeWilsonInterval(enemyWins, n);
  const trueTpkCI = computeWilsonInterval(trueTpkCount, n);

  // Deterministically replay the median-round trial for each outcome so ALL trials (even #1,999) are eligible!
  const replayMedianLog = (winnerType) => {
    const matching = trials.filter((t) => t.winner === winnerType);
    if (matching.length === 0) return null;
    const targetRounds = roundStats.median || roundStats.mean;
    matching.sort(
      (a, b) =>
        Math.abs(a.rounds - targetRounds) - Math.abs(b.rounds - targetRounds) ||
        a.trialSeed - b.trialSeed
    );
    const chosen = matching[0];
    if (Array.isArray(chosen.log) && chosen.log.length > 0) {
      return {
        trialSeed: chosen.trialSeed,
        winner: chosen.winner,
        outcome: chosen.outcome,
        rounds: chosen.rounds,
        lines: chosen.log
      };
    }
    const replayed = runSingleTrial(partyEntries, enemyEntries, options, {
      trialSeed: chosen.trialSeed,
      recordLog: true
    });
    return {
      trialSeed: chosen.trialSeed,
      winner: replayed.winner,
      outcome: replayed.outcome,
      rounds: replayed.rounds,
      lines: replayed.log || []
    };
  };

  const partyLevels = [];
  let hasNonPcParty = false;
  for (const e of partyEntries ?? []) {
    const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment || "normal");
    if (!adj.isPC) hasNonPcParty = true;
    const qty = clamp(Math.round(Number(e.quantity ?? 1)), 1, 20);
    for (let i = 0; i < qty; i++) partyLevels.push(adj.level);
  }
  const enemyLevels = [];
  for (const e of enemyEntries ?? []) {
    const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment || "normal");
    const qty = clamp(Math.round(Number(e.quantity ?? 1)), 1, 20);
    for (let i = 0; i < qty; i++) enemyLevels.push(adj.level);
  }
  const budget = calculateEncounterBudget(partyLevels, enemyLevels, {
    referencePartyLevel: options.referencePartyLevel ?? null,
    isHypothetical: hasNonPcParty
  });

  // Aggregate model coverage counts across all participating roster entries
  const allCoverageRecords = [
    ...(partyEntries ?? []).flatMap((e) => e.snapshot?.coverage ?? []),
    ...(enemyEntries ?? []).flatMap((e) => e.snapshot?.coverage ?? [])
  ];
  const coverageSummary = summarizeCoverage(allCoverageRecords);

  const avgRoundsSafe = Math.max(1, roundStats.mean);
  const combatantBreakdown = [...entryStats.values()].map((b) => {
    const denom = Math.max(1, b.totalInstances);
    const topAction =
      Object.entries(b.actionCounts).sort((a, c) => c[1] - a[1])[0]?.[0] ?? "—";
    const avgDmg = b.damageDealt / denom;
    return {
      entryId: b.entryId,
      side: b.side,
      sideLabel: b.side === "party" ? "Party" : "Enemy",
      name: b.quantity > 1 ? `${b.name} (×${b.quantity})` : b.name,
      baseName: b.name,
      quantity: b.quantity,
      level: b.level,
      avgDamageDealt: Number(avgDmg.toFixed(1)),
      groupTotalDamage: Number((avgDmg * b.quantity).toFixed(1)),
      avgDprPerTrialRound: Number((avgDmg / avgRoundsSafe).toFixed(1)),
      avgRawDamage: Number((b.rawDamageDealt / denom).toFixed(1)),
      avgOverkill: Number((b.overkillDamage / denom).toFixed(1)),
      avgDamageTaken: Number((b.damageTaken / denom).toFixed(1)),
      avgDamagePrevented: Number((b.damagePrevented / denom).toFixed(1)),
      avgHealingDone: Number((b.healingDone / denom).toFixed(1)),
      avgHealingWasted: Number((b.healingWasted / denom).toFixed(1)),
      avgHpRemainingPct: Number(((b.hpLeftPctSum / denom) * 100).toFixed(1)),
      survivalRate: Number(((b.survivedCount / denom) * 100).toFixed(1)),
      aliveRate: Number(((b.aliveAtEndCount / denom) * 100).toFixed(1)),
      downedRate: Number(((b.downedCount / denom) * 100).toFixed(1)),
      deathRate: Number(((b.deadCount / denom) * 100).toFixed(1)),
      avgActionsSpent: Number((b.actionsSpent / denom).toFixed(1)),
      avgReactionsUsed: Number((b.reactionsUsed / denom).toFixed(2)),
      avgSlotsSpent: Number((b.slotsSpent / denom).toFixed(2)),
      topAction
    };
  });

  // Clearly labeled simulator heuristic summary (distinct from official XP threat band!)
  let verdict = "Close / Swingy Estimate";
  if (cancelled) verdict = `Partial Estimate (${trials.length}/${requestedTrials} trials)`;
  else if (partyWinRate >= 90) verdict = "High Party Win Estimate";
  else if (partyWinRate >= 70) verdict = "Party-Favored Estimate";
  else if (partyWinRate >= 45) verdict = "Close / Swingy Estimate";
  else if (partyWinRate >= 20) verdict = "Enemy-Favored Estimate";
  else verdict = "High Party Defeat Estimate";

  const validation = validateEncounterConfig(partyEntries, enemyEntries, options);

  return {
    schemaVersion: SIM_SCHEMA_VERSION,
    engineVersion: ENGINE_VERSION,
    compatibility: { foundry: "14.371", pf2e: "8.7.2" },
    configHash: computeConfigHash(partyEntries, enemyEntries, options),
    trialsRun: trials.length,
    requestedTrials,
    cancelled,
    seed: seedUsed,
    durationMs: Math.max(1, Math.round(Date.now() - startTimeMs)),
    verdict,
    assumptionsWarnings: [...validation.warnings, ...(budget.warnings ?? [])],
    partyWins,
    enemyWins,
    draws,
    mutualDefeats,
    timeouts,
    partyWinRate: Number(partyWinRate.toFixed(1)),
    partyWinCI,
    enemyWinRate: Number(enemyWinRate.toFixed(1)),
    enemyWinCI,
    drawRate: Number(drawRate.toFixed(1)),
    tpkRate: Number(((partyIncapCount / n) * 100).toFixed(1)), // Total Party Knockout/Defeat
    partyIncapacitationRate: Number(((partyIncapCount / n) * 100).toFixed(1)),
    trueTpkRate: Number(((trueTpkCount / n) * 100).toFixed(1)), // All PCs strictly Dead
    trueTpkCI,
    anyPcDownRate: Number(((anyPcDowns / n) * 100).toFixed(1)),
    anyPcDeathRate: Number(((anyPcDeaths / n) * 100).toFixed(1)),
    avgRounds: Number(roundStats.mean.toFixed(1)),
    medianRounds: Number(roundStats.median.toFixed(1)),
    p10Rounds: Number(roundStats.p10.toFixed(1)),
    p90Rounds: Number(roundStats.p90.toFixed(1)),
    minRounds: Number.isFinite(roundStats.min) ? roundStats.min : 0,
    maxRounds: roundStats.max,
    winAvgRounds: Number(winRoundStats.mean.toFixed(1)),
    avgPartyHpPct: Number(partyHpStats.mean.toFixed(1)),
    p10PartyHpPct: Number(partyHpStats.p10.toFixed(1)),
    p90PartyHpPct: Number(partyHpStats.p90.toFixed(1)),
    avgEnemyHpPct: Number(enemyHpStats.mean.toFixed(1)),
    avgPartyDamageTaken: Number((totalPartyDamageTaken / n).toFixed(1)),
    avgDamagePrevented: Number((totalDamagePrevented / n).toFixed(1)),
    avgPartyHealing: Number((totalHealingEffective / n).toFixed(1)),
    avgPartyHealingWasted: Number((totalHealingWasted / n).toFixed(1)),
    avgSlotsSpent: Number((totalSlotsSpent / n).toFixed(2)),
    avgFocusSpent: Number((totalFocusSpent / n).toFixed(2)),
    avgActionsLost: Number((totalActionsLost / n).toFixed(2)),
    budget,
    coverageSummary,
    combatantBreakdown,
    sampleLogs: {
      partyWin: replayMedianLog("party"),
      enemyWin: replayMedianLog("enemy"),
      draw: replayMedianLog("draw")
    }
  };
}

function prepareBatchEntries(entries) {
  return (entries ?? []).map((e) => ({
    ...e,
    _preAdjustedSnapshot: applyAdjustmentToSnapshot(e.snapshot, e.adjustment || "normal")
  }));
}

/**
 * Synchronous Monte Carlo simulation with independent per-trial seeds.
 */
export function runSimulationSync(partyEntries, enemyEntries, options = {}) {
  const validation = validateEncounterConfig(partyEntries, enemyEntries, options);
  if (!validation.valid) {
    throw new Error(validation.errors[0]);
  }

  const totalTrials = clamp(Math.round(Number(options.trials ?? 200)), 1, 5000);
  const seedUsed = normalizeSeed(options.seed);
  const startMs = Date.now();
  const prepParty = prepareBatchEntries(partyEntries);
  const prepEnemy = prepareBatchEntries(enemyEntries);
  const trials = [];

  for (let i = 0; i < totalTrials; i++) {
    const trialSeed = deriveTrialSeed(seedUsed, i);
    const t = runSingleTrial(prepParty, prepEnemy, options, { trialSeed, recordLog: false });
    trials.push(t);
  }

  return aggregateTrials(trials, partyEntries, enemyEntries, options, seedUsed, startMs, {
    requestedTrials: totalTrials,
    cancelled: false
  });
}

/**
 * Chunked asynchronous Monte Carlo runner with adaptive frame-budget yielding, AbortSignal support,
 * chunk-size-independent trial seeding, and optional partial-result reporting on cancellation.
 */
export async function runMonteCarloSimulation(
  partyEntries,
  enemyEntries,
  options = {},
  { onProgress = null, signal = null, chunkSize = 25, returnPartialOnCancel = false } = {}
) {
  const validation = validateEncounterConfig(partyEntries, enemyEntries, options);
  if (!validation.valid) {
    throw new Error(validation.errors[0]);
  }

  const totalTrials = clamp(Math.round(Number(options.trials ?? 500)), 1, 5000);
  const seedUsed = normalizeSeed(options.seed);
  const startMs = Date.now();
  const prepParty = prepareBatchEntries(partyEntries);
  const prepEnemy = prepareBatchEntries(enemyEntries);
  const trials = [];

  const effectiveChunk = clamp(Math.round(Number(chunkSize) || 25), 5, 100);
  let sliceStartMs = Date.now();

  for (let i = 0; i < totalTrials; i++) {
    if (signal?.aborted) {
      if (returnPartialOnCancel && trials.length > 0) {
        return aggregateTrials(trials, partyEntries, enemyEntries, options, seedUsed, startMs, {
          requestedTrials: totalTrials,
          cancelled: true
        });
      }
      throw new DOMException("Simulation cancelled", "AbortError");
    }

    const trialSeed = deriveTrialSeed(seedUsed, i);
    const trial = runSingleTrial(prepParty, prepEnemy, options, { trialSeed, recordLog: false });
    trials.push(trial);

    const hitChunkBoundary = (i + 1) % effectiveChunk === 0 || i + 1 === totalTrials;
    const exceededTimeSlice = Date.now() - sliceStartMs >= 32;

    if (hitChunkBoundary || exceededTimeSlice) {
      if (typeof onProgress === "function") {
        onProgress(i + 1, totalTrials);
      }
      if (i + 1 < totalTrials) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        sliceStartMs = Date.now();
      }
    }
  }

  return aggregateTrials(trials, partyEntries, enemyEntries, options, seedUsed, startMs, {
    requestedTrials: totalTrials,
    cancelled: false
  });
}

/**
 * Paired-seed A/B encounter comparison (`configA` vs `configB`), computing paired per-trial
 * win-indicator differences and 95% paired confidence interval.
 */
export function compareSimulations(configA, configB, { trials = 400, seed = null } = {}) {
  const n = clamp(Math.round(Number(trials) || 400), 10, 5000);
  const rootSeed = normalizeSeed(seed ?? configA.options?.seed ?? configB.options?.seed);
  const startA = Date.now();
  const trialsA = [];
  const trialsB = [];
  const winDiffs = [];

  for (let i = 0; i < n; i++) {
    const tSeed = deriveTrialSeed(rootSeed, i);
    const rA = runSingleTrial(configA.partyEntries, configA.enemyEntries, configA.options ?? {}, {
      trialSeed: tSeed,
      recordLog: false
    });
    const rB = runSingleTrial(configB.partyEntries, configB.enemyEntries, configB.options ?? {}, {
      trialSeed: tSeed,
      recordLog: false
    });
    trialsA.push(rA);
    trialsB.push(rB);
    winDiffs.push((rB.winner === "party" ? 1 : 0) - (rA.winner === "party" ? 1 : 0));
  }

  const resA = aggregateTrials(trialsA, configA.partyEntries, configA.enemyEntries, configA.options ?? {}, rootSeed, startA);
  const resB = aggregateTrials(trialsB, configB.partyEntries, configB.enemyEntries, configB.options ?? {}, rootSeed, startA);

  const meanDiff = winDiffs.reduce((a, b) => a + b, 0) / n;
  const variance = winDiffs.reduce((acc, d) => acc + (d - meanDiff) * (d - meanDiff), 0) / Math.max(1, n - 1);
  const sePct = Math.sqrt(variance / n) * 100;
  const halfWidthPct = 1.959963984540054 * sePct;

  return {
    seed: rootSeed,
    trials: n,
    baseline: resA,
    variant: resB,
    partyWinDeltaPct: Number((meanDiff * 100).toFixed(1)),
    pairedCI95: {
      low: Number((meanDiff * 100 - halfWidthPct).toFixed(1)),
      high: Number((meanDiff * 100 + halfWidthPct).toFixed(1))
    },
    note: "Matched per-trial root seeds; dice sequences diverge once tactical action paths differ."
  };
}
