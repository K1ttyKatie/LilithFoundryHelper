/**
 * Controller 13: PF2e Combat Encounter Simulator (`schemaVersion: "2.0.0"`)
 * Build Party vs Enemy rosters from World Actors & Compendium Bestiaries (with x1–12 quantity,
 * Monster Core Elite/Weak toggles, active Party & selected-token shortcuts), inspect structured
 * rules coverage, configure 2D tactical grid / 1D lane, AI policies, and Remaster/per-instance rules,
 * and run cancellable Monte Carlo simulations with Wilson 95% confidence intervals and replay logs.
 */
import { isAuthorizedGM } from "../../core/authority.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import { COMBAT_SIM_DEFAULTS, MODULE_ID } from "../../core/constants.mjs";
import { logger } from "../../core/logger.mjs";
import {
  runMonteCarloSimulation,
  validateEncounterConfig
} from "../../models/combat-sim-engine.mjs";
import { applyAdjustmentToSnapshot, calculateEncounterBudget } from "../../models/combat-sim-math.mjs";
import {
  createDefaultLoadoutConfig,
  extractActorSnapshot,
  formatStrikeSummary,
  summarizeCoverage,
  SUPPORTED_COMBATANT_TYPES
} from "../../models/combat-sim-snapshot.mjs";
import { escapeHtml } from "../../models/spellbook-model.mjs";

const TRIAL_OPTIONS = Object.freeze([200, 500, 1000, 2000]);
const DISTANCE_OPTIONS = Object.freeze([
  { value: 0, label: "0 ft (Adjacent Melee)" },
  { value: 30, label: "30 ft (Standard Dungeon)" },
  { value: 60, label: "60 ft (Open Room / Courtyard)" },
  { value: 90, label: "90 ft (Long Range)" }
]);
const SPATIAL_MODE_OPTIONS = Object.freeze([
  { id: "grid-2d", label: "2D Tactical Grid (5-ft Squares, RAW Flanking & AoE)" },
  { id: "lane-1d", label: "1D Theater-of-the-Mind (Fast Approximation)" }
]);
const CLUSTERING_OPTIONS = Object.freeze([
  { id: "tight", label: "Tight (5-ft Spacing / High AoE)" },
  { id: "normal", label: "Normal (10-ft Spacing)" },
  { id: "spread", label: "Spread Out (15-ft Spacing / Low AoE)" }
]);
const FLANKING_OPTIONS = Object.freeze([
  { id: "auto", label: "Auto (RAW Opposite-Side Geometry)" },
  { id: "always", label: "Always Melee Off-Guard (Hypothetical)" },
  { id: "never", label: "Never Flanking" }
]);
const POLICY_OPTIONS = Object.freeze([
  { id: "tactical", label: "Tactical Planner (Balanced Team Utility)" },
  { id: "aggressive", label: "Aggressive (High Offense)" },
  { id: "defensive", label: "Defensive (Shields & Survival)" },
  { id: "support", label: "Support & Control Priority" },
  { id: "conserve", label: "Conserve Ranked Spell Slots" },
  { id: "simple-strikes", label: "Basic Strikes Only (Benchmark)" }
]);
const UNIT_POLICY_OPTIONS = Object.freeze([
  { id: "auto", label: "Auto (Use Side Policy)" },
  ...POLICY_OPTIONS
]);
const KNOWLEDGE_OPTIONS = Object.freeze([
  { id: "tactical", label: "Tactical (Observe IWR in Fight)" },
  { id: "omniscient", label: "Omniscient (Full Statblock Knowledge)" }
]);
const IWR_MODE_OPTIONS = Object.freeze([
  { id: "remaster", label: "Remaster RAW (Player Core p.408 Errata)" },
  { id: "pf2e-per-instance", label: "PF2e System Per-Instance Mode" }
]);
const RULESET_OPTIONS = Object.freeze([
  { id: "remaster", label: "Remaster Default (Player Core 1 & 2)" },
  { id: "legacy", label: "Legacy Compatibility (-1 Rage AC)" }
]);
const RESOURCE_MODE_OPTIONS = Object.freeze([
  { id: "full", label: "Full Rested (Max HP, Slots & Uses)" },
  { id: "current", label: "Current Sheet (Remaining HP, Slots & Conditions)" }
]);
const CONSUMABLES_OPTIONS = Object.freeze([
  { id: "equipped", label: "Use Held/Worn Healing Potions" },
  { id: "none", label: "Ignore Inventory Consumables" }
]);
const TARGET_POLICY_OPTIONS = Object.freeze([
  { id: "focus-fire", label: "Focus Fire (Injured / Reachable)" },
  { id: "spread", label: "Nearest / Distributed" }
]);
const SPELL_MODE_OPTIONS = Object.freeze([
  { id: "optimal", label: "Tactical (Full Enabled Resources)" },
  { id: "conserve", label: "Conserve Ranked Slots" },
  { id: "cantrips-focus", label: "Cantrips & Focus Only" },
  { id: "none", label: "No Spells (Weapons Only)" }
]);
const DAMAGE_TYPE_OPTIONS = Object.freeze([
  "untyped",
  "slashing",
  "piercing",
  "bludgeoning",
  "fire",
  "cold",
  "electricity",
  "acid",
  "sonic",
  "spirit",
  "force",
  "vitality",
  "void",
  "mental",
  "poison"
]);
const ADJUSTMENT_OPTIONS = Object.freeze([
  { id: "normal", label: "Normal" },
  { id: "elite", label: "Elite (+1 Lvl)" },
  { id: "weak", label: "Weak (-1 Lvl)" }
]);
const SOURCE_OPTIONS = Object.freeze([
  { id: "all", label: "All (World + Bestiaries)" },
  { id: "world", label: "World Actors Only" },
  { id: "compendium", label: "Compendium Bestiaries" }
]);

export class CombatSimulatorController {
  constructor() {
    this.id = "combat-simulator";
    this.loaded = false;
    this.loadError = null;
    this.compendiumNpcs = [];
    this.snapshotCache = new Map();
    this._nextEntrySeq = 1;
    this._runCounter = 0;

    // Actor search & quick-add bar
    this.pickerSource = "all";
    this.pickerQuery = "";
    this.pickerMinLevel = "";
    this.pickerMaxLevel = "";
    this.pickerAddQty = 1;
    this.pickerAddAdjustment = "normal";

    // Two-side rosters
    this.partyEntries = [];
    this.enemyEntries = [];

    // Simulation settings
    this.trials = COMBAT_SIM_DEFAULTS.trials;
    this.maxRounds = COMBAT_SIM_DEFAULTS.maxRounds;
    this.startingDistance = COMBAT_SIM_DEFAULTS.startingDistance;
    this.spatialMode = COMBAT_SIM_DEFAULTS.spatialMode;
    this.clustering = COMBAT_SIM_DEFAULTS.clustering;
    this.flankingMode = COMBAT_SIM_DEFAULTS.flankingMode;
    this.targetPolicy = COMBAT_SIM_DEFAULTS.targetPolicy;
    this.partyPolicy = COMBAT_SIM_DEFAULTS.partyPolicy;
    this.enemyPolicy = COMBAT_SIM_DEFAULTS.enemyPolicy;
    this.knowledgeMode = COMBAT_SIM_DEFAULTS.knowledgeMode;
    this.iwrMode = COMBAT_SIM_DEFAULTS.iwrMode;
    this.rulesetMode = COMBAT_SIM_DEFAULTS.rulesetMode;
    this.resourceMode = COMBAT_SIM_DEFAULTS.resourceMode;
    this.consumablesMode = COMBAT_SIM_DEFAULTS.consumablesMode;
    this.allowHealing = COMBAT_SIM_DEFAULTS.allowHealing;
    this.pcDyingRules = COMBAT_SIM_DEFAULTS.pcDyingRules;
    this.useHeroPoints = COMBAT_SIM_DEFAULTS.useHeroPoints;
    this.referencePartyLevel = "";
    this.seed = "";
    this.advancedOpen = false;

    // Run state & results
    this.isRunning = false;
    this.isBusy = false;
    this.progressDone = 0;
    this.progressTotal = 0;
    this.abortController = null;
    this.statusMessage = "";
    this.results = null;
    this.resultsStale = false;
    this.activeLogTab = "party-win";
    this.logFilterQuery = "";

    // Live input caret preservation
    this._refocusField = null;
    this._refocusCaret = null;
    this._searchDebounceTimer = null;
  }

  async ensureLoaded(force = false) {
    if (!isAuthorizedGM()) return;
    if (force || !this.loaded) {
      this.loadError = null;
      try {
        this.compendiumNpcs = await compendiumCache.getCompendiumNpcs({ force });
        this.loaded = true;
      } catch (err) {
        this.loadError = err?.message || "Failed to index compendium NPCs.";
        logger.error("Combat Simulator failed to load compendium index", err);
      }
    }
  }

  dispose() {
    if (this._searchDebounceTimer) {
      clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.isRunning = false;
  }

  _markResultsStale() {
    if (this.results) {
      this.resultsStale = true;
    }
  }

  _findEntry(side, entryId) {
    const list = side === "party" ? this.partyEntries : this.enemyEntries;
    return list.find((e) => e.entryId === entryId) ?? null;
  }

  _getWorldActors() {
    const allowed = new Set(SUPPORTED_COMBATANT_TYPES);
    const rows = [];
    for (const actor of globalThis.game?.actors ?? []) {
      if (!allowed.has(actor.type)) continue;
      const lvl = Number(actor.level ?? actor.system?.details?.level?.value ?? 1);
      rows.push({
        uuid: actor.uuid || actor.id,
        id: actor.id,
        name: actor.name,
        img: actor.img || "icons/svg/mystery-man.svg",
        level: Number.isFinite(lvl) ? lvl : 1,
        type: actor.type,
        typeLabel: actor.type === "character" ? "PC" : "NPC",
        source: "world",
        sourceLabel: actor.type === "character" ? "World PC" : "World NPC",
        traits: Array.isArray(actor.system?.traits?.value) ? actor.system.traits.value : []
      });
    }
    return rows;
  }

  _getFilteredPickerResults() {
    const q = this.pickerQuery.trim().toLowerCase();
    const minLvl =
      this.pickerMinLevel !== "" && Number.isFinite(Number(this.pickerMinLevel))
        ? Number(this.pickerMinLevel)
        : null;
    const maxLvl =
      this.pickerMaxLevel !== "" && Number.isFinite(Number(this.pickerMaxLevel))
        ? Number(this.pickerMaxLevel)
        : null;

    const existingUuids = new Set([
      ...this.partyEntries.map((e) => e.sourceUuid),
      ...this.enemyEntries.map((e) => e.sourceUuid)
    ]);

    const pool = [];
    if (this.pickerSource === "all" || this.pickerSource === "world") {
      pool.push(...this._getWorldActors());
    }
    if (this.pickerSource === "all" || this.pickerSource === "compendium") {
      for (const npc of this.compendiumNpcs) {
        pool.push({
          uuid: npc.uuid,
          id: npc.id,
          name: npc.name,
          img: npc.img || "icons/svg/mystery-man.svg",
          level: npc.level,
          type: "npc",
          typeLabel: "Bestiary",
          source: "compendium",
          sourceLabel: npc.sourceLabel,
          traits: npc.traits ?? []
        });
      }
    }

    const filtered = pool.filter((row) => {
      if (minLvl !== null && row.level < minLvl) return false;
      if (maxLvl !== null && row.level > maxLvl) return false;
      if (q) {
        const hay = `${row.name} ${row.sourceLabel} ${(row.traits ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (!q && a.source !== b.source) return a.source === "world" ? -1 : 1;
      if (!q && a.type !== b.type) return a.type === "character" ? -1 : 1;
      return a.level - b.level || a.name.localeCompare(b.name);
    });

    return {
      totalMatches: filtered.length,
      items: filtered.slice(0, 40).map((r) => ({
        ...r,
        alreadyInRoster: existingUuids.has(r.uuid)
      }))
    };
  }

  async _getSnapshotForActorRef(uuid, source) {
    const sysVersion = globalThis.game?.system?.version || "8.7.2";
    const cacheKey = `${uuid}@${sysVersion}`;

    if (source === "world") {
      const worldActor =
        (globalThis.game?.actors ?? []).find((a) => a.uuid === uuid || a.id === uuid) ??
        (typeof fromUuid === "function" ? await fromUuid(uuid) : null);
      if (!worldActor) throw new Error("World actor could not be found.");
      return extractActorSnapshot(worldActor);
    }

    if (this.snapshotCache.has(cacheKey)) {
      return structuredClone(this.snapshotCache.get(cacheKey));
    }
    const doc = typeof fromUuid === "function" ? await fromUuid(uuid) : null;
    if (!doc) throw new Error(`Could not load actor from compendium (${uuid}).`);
    const snap = extractActorSnapshot(doc);
    this.snapshotCache.set(cacheKey, snap);
    return structuredClone(snap);
  }

  _addSnapshotToSide(side, snapshot, { quantity = 1, adjustment = "normal" } = {}) {
    const list = side === "party" ? this.partyEntries : this.enemyEntries;
    const qty = Math.max(1, Math.min(12, Math.round(Number(quantity) || 1)));
    const adj = snapshot.isPC
      ? "normal"
      : adjustment === "elite" || adjustment === "weak"
        ? adjustment
        : snapshot.baseAdjustment || "normal";

    const isDuplicate = list.some((e) => e.sourceUuid === snapshot.uuid);
    const entryId = `sim-${this._nextEntrySeq++}`;
    list.push({
      entryId,
      side,
      sourceUuid: snapshot.uuid,
      isDuplicateImport: isDuplicate,
      snapshot,
      quantity: qty,
      adjustment: adj,
      expanded: false,
      config: createDefaultLoadoutConfig(snapshot)
    });
    this._markResultsStale();
    return { isDuplicate };
  }

  _buildSimulationOptions() {
    return {
      trials: this.trials,
      maxRounds: this.maxRounds,
      startingDistance: this.startingDistance,
      spatialMode: this.spatialMode,
      clustering: this.clustering,
      flankingMode: this.flankingMode,
      targetPolicy: this.targetPolicy,
      partyPolicy: this.partyPolicy,
      enemyPolicy: this.enemyPolicy,
      knowledgeMode: this.knowledgeMode,
      iwrMode: this.iwrMode,
      rulesetMode: this.rulesetMode,
      resourceMode: this.resourceMode,
      consumablesMode: this.consumablesMode,
      allowHealing: this.allowHealing,
      pcDyingRules: this.pcDyingRules,
      useHeroPoints: this.useHeroPoints,
      referencePartyLevel: this.referencePartyLevel !== "" ? Number(this.referencePartyLevel) : null,
      seed: this.seed || null
    };
  }

  _buildRosterView(entries, side) {
    return entries.map((entry) => {
      const adjSnap = applyAdjustmentToSnapshot(entry.snapshot, entry.adjustment);
      const cfg = entry.config;
      const enabledStrikeSet = new Set(cfg.enabledStrikeIds);
      const enabledSpellSet = new Set(cfg.enabledSpellIds);

      const strikesView = (adjSnap.strikes ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        summary: formatStrikeSummary(s),
        enabled: cfg.weaponMode === "optimal" ? s.enabledByDefault !== false : enabledStrikeSet.has(s.id),
        isRanged: s.isRanged,
        isHeld: s.isHeld !== false,
        drawActions: s.drawActions || 0,
        hands: s.hands || 1,
        traitsText: (s.traits ?? []).slice(0, 6).join(", ")
      }));

      const spellsView = (adjSnap.spells ?? []).map((sp) => ({
        id: sp.id,
        name: sp.name,
        rankLabel: sp.isCantrip
          ? `Cantrip (R${sp.castRank})`
          : sp.isFocus
            ? `Focus R${sp.castRank}`
            : `Rank ${sp.castRank}`,
        roleBadge: sp.roleBadge || sp.role.toUpperCase(),
        usesLabel: sp.usesLabel || "",
        actionCost: sp.actionCost,
        isPartial: sp.coverageStatus === "partially-modeled",
        enabled: enabledSpellSet.has(sp.id)
      }));

      const activeWeaponLabel =
        cfg.weaponMode === "optimal"
          ? `Weapons: Auto (${strikesView.filter((s) => s.enabled).length}/${strikesView.length})`
          : `Weapons: ${strikesView.filter((s) => s.enabled).length}/${strikesView.length}`;

      const spellModeMeta = SPELL_MODE_OPTIONS.find((m) => m.id === cfg.spellMode) ?? SPELL_MODE_OPTIONS[3];

      const covRecords = adjSnap.coverage ?? [];
      const covSummary = adjSnap.coverageSummary ?? summarizeCoverage(covRecords);
      const unsupportedRecords = covRecords.filter(
        (c) => c.status === "unsupported" || c.status === "partially-modeled"
      );

      const primaryEntry = adjSnap.spellcasting?.[0] ?? null;
      const spellStatsText = primaryEntry
        ? `DC ${primaryEntry.spellDC} / Atk +${primaryEntry.spellAttack}${
            adjSnap.focusMax > 0
              ? ` / Focus ${adjSnap.focusCurrent ?? adjSnap.focusMax}/${adjSnap.focusMax}`
              : ""
          }`
        : "";

      const hasAnyHealing =
        (adjSnap.spells ?? []).some((sp) => sp.role === "heal") ||
        (Boolean(adjSnap.riders?.battleMedicine) &&
          typeof adjSnap.skills?.medicine === "number" &&
          (adjSnap.skillRanks?.medicine ?? 1) >= 1) ||
        (adjSnap.consumables?.length ?? 0) > 0;
      const specialAbilities = adjSnap.riders?.specialAbilities ?? [];

      const speedText =
        adjSnap.primaryMoveMode && adjSnap.primaryMoveMode !== "land"
          ? `${adjSnap.speed}ft (${adjSnap.primaryMoveMode})`
          : `${adjSnap.speed}ft`;

      const hasOverrides =
        (cfg.overrides?.attackBonus || 0) !== 0 ||
        (cfg.overrides?.acBonus || 0) !== 0 ||
        (cfg.overrides?.startHpPct ?? 100) !== 100 ||
        Boolean(cfg.overrides?.damageBonusFormula);

      return {
        entryId: entry.entryId,
        side,
        name: adjSnap.name,
        img: adjSnap.img,
        isPC: adjSnap.isPC,
        isSyntheticToken: Boolean(adjSnap.isSyntheticToken),
        isDuplicateImport: Boolean(entry.isDuplicateImport),
        className: adjSnap.className,
        level: adjSnap.level,
        sizeLabel: (adjSnap.size || "med").toUpperCase(),
        maxHp: adjSnap.maxHp,
        currentHp: adjSnap.sheetCurrentHp ?? adjSnap.currentHp ?? adjSnap.maxHp,
        isInjuredOnSheet: (adjSnap.sheetCurrentHp ?? adjSnap.maxHp) < adjSnap.maxHp,
        ac: adjSnap.ac,
        fort: adjSnap.saves.fortitude,
        ref: adjSnap.saves.reflex,
        will: adjSnap.saves.will,
        speedText,
        quantity: entry.quantity,
        adjustment: entry.adjustment,
        adjustmentOptions: ADJUSTMENT_OPTIONS.map((o) => ({ ...o, selected: o.id === entry.adjustment })),
        expanded: entry.expanded,
        activeWeaponLabel,
        spellModeLabel: spellModeMeta.label,
        hasSpells: spellsView.length > 0,
        hasAnyHealing,
        spellStatsText,
        hasShield: Boolean(adjSnap.shield && !adjSnap.shield.broken && !adjSnap.shield.destroyed),
        hasShieldBlockFeat: Boolean(adjSnap.shield?.hasShieldBlock),
        shieldLabel: adjSnap.shield
          ? `${adjSnap.shield.name} (+${adjSnap.shield.acBonus} AC, Hard ${adjSnap.shield.hardness}, HP ${adjSnap.shield.currentHp}/${adjSnap.shield.maxHp})`
          : "",
        hasIntimidation: typeof adjSnap.skills?.intimidation === "number" && !adjSnap.isMindless,
        hasAthletics: typeof adjSnap.skills?.athletics === "number",
        hasTrainedMedicine:
          typeof adjSnap.skills?.medicine === "number" && (adjSnap.skillRanks?.medicine ?? 1) >= 1,
        riders: adjSnap.riders,
        specialAbilities,
        hasSpecialAbilities: specialAbilities.length > 0,
        specialAbilitiesSummary: specialAbilities
          .map((a) => `${a.name} (DC ${a.dc}, ${a.usesLabel})`)
          .join(", "),
        unitPolicyOptions: UNIT_POLICY_OPTIONS.map((o) => ({
          ...o,
          selected: o.id === (cfg.policy || "auto")
        })),
        weaponMode: cfg.weaponMode,
        isWeaponOptimal: cfg.weaponMode === "optimal",
        isWeaponCustom: cfg.weaponMode === "custom",
        spellMode: cfg.spellMode,
        spellModeOptions: SPELL_MODE_OPTIONS.map((o) => ({ ...o, selected: o.id === cfg.spellMode })),
        strikes: strikesView,
        spells: spellsView,
        tactics: cfg.tactics,
        overrides: cfg.overrides,
        damageTypeOptions: DAMAGE_TYPE_OPTIONS.map((t) => ({
          id: t,
          selected: t === (cfg.overrides?.damageBonusType || "untyped")
        })),
        hasOverrides,
        covSummary,
        unmodeledCount: covSummary.unsupported + covSummary.partial,
        hasHighImpactGap: covSummary.highImpactUnsupported > 0,
        unsupportedRecords,
        iwrSummary: [
          ...(adjSnap.iwr?.immunities ?? []).map((i) => `Imm: ${i.type}`),
          ...(adjSnap.iwr?.weaknesses ?? []).map((w) => `Weak: ${w.type} ${w.value}`),
          ...(adjSnap.iwr?.resistances ?? []).map((r) => `Res: ${r.type} ${r.value}`)
        ].join(" • ")
      };
    });
  }

  _computeLiveBudget() {
    const partyLevels = [];
    let hasNonPcParty = false;
    for (const e of this.partyEntries) {
      const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment);
      if (!adj.isPC) hasNonPcParty = true;
      for (let i = 0; i < e.quantity; i++) partyLevels.push(adj.level);
    }
    const enemyLevels = [];
    for (const e of this.enemyEntries) {
      const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment);
      for (let i = 0; i < e.quantity; i++) enemyLevels.push(adj.level);
    }
    return calculateEncounterBudget(partyLevels, enemyLevels, {
      referencePartyLevel: this.referencePartyLevel !== "" ? Number(this.referencePartyLevel) : null,
      isHypothetical: hasNonPcParty
    });
  }

  getContext() {
    if (!isAuthorizedGM()) return {};

    const picker = this._getFilteredPickerResults();
    const partyView = this._buildRosterView(this.partyEntries, "party");
    const enemyView = this._buildRosterView(this.enemyEntries, "enemy");
    const budget = this._computeLiveBudget();
    const simOpts = this._buildSimulationOptions();
    const validation = validateEncounterConfig(this.partyEntries, this.enemyEntries, simOpts);

    const canRun = validation.valid && !this.isRunning;

    const progressPct =
      this.progressTotal > 0
        ? Math.min(100, Math.round((this.progressDone / this.progressTotal) * 100))
        : 0;

    let activeSampleLog = null;
    if (this.results?.sampleLogs) {
      if (this.activeLogTab === "enemy-win" && this.results.sampleLogs.enemyWin) {
        activeSampleLog = this.results.sampleLogs.enemyWin;
      } else if (this.activeLogTab === "draw" && this.results.sampleLogs.draw) {
        activeSampleLog = this.results.sampleLogs.draw;
      } else if (this.results.sampleLogs.partyWin) {
        activeSampleLog = this.results.sampleLogs.partyWin;
      } else if (this.results.sampleLogs.enemyWin) {
        activeSampleLog = this.results.sampleLogs.enemyWin;
      } else if (this.results.sampleLogs.draw) {
        activeSampleLog = this.results.sampleLogs.draw;
      }
    }

    let filteredLogLines = activeSampleLog?.lines ?? [];
    const logQ = this.logFilterQuery.trim().toLowerCase();
    if (logQ && filteredLogLines.length > 0) {
      filteredLogLines = filteredLogLines.filter((line) => line.toLowerCase().includes(logQ));
    }

    const allCov = [
      ...this.partyEntries.flatMap((e) => e.snapshot?.coverage ?? []),
      ...this.enemyEntries.flatMap((e) => e.snapshot?.coverage ?? [])
    ];
    const globalCoverage = summarizeCoverage(allCov);

    return {
      // Picker
      sourceOptions: SOURCE_OPTIONS.map((o) => ({ ...o, selected: o.id === this.pickerSource })),
      pickerQuery: this.pickerQuery,
      pickerMinLevel: this.pickerMinLevel,
      pickerMaxLevel: this.pickerMaxLevel,
      pickerAddQty: this.pickerAddQty,
      pickerAddAdjustmentOptions: ADJUSTMENT_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.pickerAddAdjustment
      })),
      pickerResults: picker.items,
      pickerTotalMatches: picker.totalMatches,
      pickerCapped: picker.totalMatches > picker.items.length,
      compendiumCount: this.compendiumNpcs.length,
      loadError: this.loadError,

      // Rosters, Coverage & Budget
      partyEntries: partyView,
      enemyEntries: enemyView,
      partyCount: budget.partySize,
      enemyCount: budget.enemyCount,
      hasParty: partyView.length > 0,
      hasEnemies: enemyView.length > 0,
      budget,
      hasBudget: budget.partySize > 0 && budget.enemyCount > 0,
      globalCoverage,
      hasCoverageItems:
        globalCoverage.modeled + globalCoverage.partial + globalCoverage.unsupported > 0,
      validationErrors: validation.errors,
      validationWarnings: [
        ...new Set([...validation.warnings, ...(budget.warnings ?? [])])
      ],

      // Settings
      trialOptions: TRIAL_OPTIONS.map((v) => ({ value: v, selected: v === this.trials })),
      distanceOptions: DISTANCE_OPTIONS.map((o) => ({
        ...o,
        selected: o.value === this.startingDistance
      })),
      spatialModeOptions: SPATIAL_MODE_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.spatialMode
      })),
      clusteringOptions: CLUSTERING_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.clustering
      })),
      flankingOptions: FLANKING_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.flankingMode
      })),
      partyPolicyOptions: POLICY_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.partyPolicy
      })),
      enemyPolicyOptions: POLICY_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.enemyPolicy
      })),
      knowledgeOptions: KNOWLEDGE_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.knowledgeMode
      })),
      iwrModeOptions: IWR_MODE_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.iwrMode
      })),
      rulesetOptions: RULESET_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.rulesetMode
      })),
      targetPolicyOptions: TARGET_POLICY_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.targetPolicy
      })),
      resourceModeOptions: RESOURCE_MODE_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.resourceMode
      })),
      consumablesOptions: CONSUMABLES_OPTIONS.map((o) => ({
        ...o,
        selected: o.id === this.consumablesMode
      })),
      maxRounds: this.maxRounds,
      referencePartyLevel: this.referencePartyLevel,
      allowHealing: this.allowHealing,
      pcDyingRules: this.pcDyingRules,
      useHeroPoints: this.useHeroPoints,
      seed: this.seed,
      advancedOpen: this.advancedOpen,

      // Run state & results
      canRun,
      isRunning: this.isRunning,
      isBusy: this.isBusy || this.isRunning,
      progressDone: this.progressDone,
      progressTotal: this.progressTotal,
      progressPct,
      statusMessage: this.statusMessage,
      results: this.results,
      resultsStale: this.resultsStale,
      hasResults: Boolean(this.results),
      hasPartyWinLog: Boolean(this.results?.sampleLogs?.partyWin),
      hasEnemyWinLog: Boolean(this.results?.sampleLogs?.enemyWin),
      hasDrawLog: Boolean(this.results?.sampleLogs?.draw),
      isPartyLogActive: activeSampleLog === this.results?.sampleLogs?.partyWin,
      isEnemyLogActive: activeSampleLog === this.results?.sampleLogs?.enemyWin,
      isDrawLogActive: activeSampleLog === this.results?.sampleLogs?.draw,
      activeSampleLog,
      filteredLogLines,
      logFilterQuery: this.logFilterQuery
    };
  }

  onRender(root) {
    if (!this._refocusField) return;
    const field = this._refocusField;
    const caret = this._refocusCaret;
    this._refocusField = null;
    this._refocusCaret = null;
    const el = root.querySelector(`[data-field="${field}"]`);
    if (el && typeof el.focus === "function") {
      el.focus();
      if (typeof caret === "number" && typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(caret, caret);
        } catch {
          // ignore non-text inputs
        }
      }
    }
  }

  handleChange(_event, target, app) {
    if (!isAuthorizedGM()) return;
    const field = target.dataset.field;
    if (!field) return;

    if (field === "pickerQuery") {
      this.pickerQuery = target.value;
      this._refocusField = field;
      this._refocusCaret = target.selectionStart;
      if (this._searchDebounceTimer) clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = setTimeout(() => {
        this._searchDebounceTimer = null;
        app.renderWorkspace();
      }, 90);
      return;
    }
    if (field === "logFilterQuery") {
      this.logFilterQuery = target.value;
      this._refocusField = field;
      this._refocusCaret = target.selectionStart;
      app.renderWorkspace();
      return;
    }
    if (field === "pickerSource") {
      this.pickerSource = target.value;
      app.renderWorkspace();
      return;
    }
    if (field === "pickerMinLevel") {
      this.pickerMinLevel = target.value;
      app.renderWorkspace();
      return;
    }
    if (field === "pickerMaxLevel") {
      this.pickerMaxLevel = target.value;
      app.renderWorkspace();
      return;
    }
    if (field === "pickerAddQty") {
      this.pickerAddQty = Math.max(1, Math.min(12, parseInt(target.value, 10) || 1));
      return;
    }
    if (field === "pickerAddAdjustment") {
      this.pickerAddAdjustment = target.value;
      return;
    }

    // Scenario / Simulation settings
    const scenarioSettingFields = new Set([
      "trials",
      "maxRounds",
      "startingDistance",
      "spatialMode",
      "clustering",
      "flankingMode",
      "partyPolicy",
      "enemyPolicy",
      "knowledgeMode",
      "iwrMode",
      "rulesetMode",
      "targetPolicy",
      "resourceMode",
      "consumablesMode",
      "referencePartyLevel",
      "allowHealing",
      "pcDyingRules",
      "useHeroPoints",
      "seed"
    ]);

    if (scenarioSettingFields.has(field)) {
      this._markResultsStale();
      if (field === "trials") {
        this.trials = Math.max(50, Math.min(5000, parseInt(target.value, 10) || 500));
      } else if (field === "maxRounds") {
        this.maxRounds = Math.max(5, Math.min(100, parseInt(target.value, 10) || 25));
      } else if (field === "startingDistance") {
        this.startingDistance = Math.max(0, parseInt(target.value, 10) || 0);
      } else if (field === "allowHealing" || field === "pcDyingRules" || field === "useHeroPoints") {
        this[field] = Boolean(target.checked);
      } else if (field === "seed" || field === "referencePartyLevel") {
        this[field] = target.value.trim();
        if (field === "referencePartyLevel") app.renderWorkspace();
      } else {
        this[field] = target.value;
        if (field === "spatialMode" || field === "flankingMode") app.renderWorkspace();
      }
      return;
    }

    // Per-roster-entry fields
    const side = target.dataset.side;
    const entryId = target.dataset.entryId;
    if (!side || !entryId) return;
    const entry = this._findEntry(side, entryId);
    if (!entry) return;

    this._markResultsStale();

    if (field === "entry.quantity") {
      entry.quantity = Math.max(1, Math.min(12, parseInt(target.value, 10) || 1));
      app.renderWorkspace();
      return;
    }
    if (field === "entry.adjustment") {
      entry.adjustment = target.value;
      app.renderWorkspace();
      return;
    }
    if (field === "entry.policy") {
      entry.config.policy = target.value;
      return;
    }
    if (field === "entry.weaponMode") {
      entry.config.weaponMode = target.value;
      app.renderWorkspace();
      return;
    }
    if (field === "entry.strikeToggle") {
      const strikeId = target.dataset.strikeId;
      if (!strikeId) return;
      entry.config.weaponMode = "custom";
      const set = new Set(entry.config.enabledStrikeIds);
      if (target.checked) set.add(strikeId);
      else set.delete(strikeId);
      if (set.size === 0) {
        globalThis.ui?.notifications?.warn("At least one Strike must remain enabled in Custom weapon mode.");
        target.checked = true;
        return;
      }
      entry.config.enabledStrikeIds = [...set];
      app.renderWorkspace();
      return;
    }
    if (field === "entry.spellMode") {
      entry.config.spellMode = target.value;
      app.renderWorkspace();
      return;
    }
    if (field === "entry.spellToggle") {
      const spellId = target.dataset.spellId;
      if (!spellId) return;
      const set = new Set(entry.config.enabledSpellIds);
      if (target.checked) set.add(spellId);
      else set.delete(spellId);
      entry.config.enabledSpellIds = [...set];
      app.renderWorkspace();
      return;
    }
    if (field.startsWith("entry.tactics.")) {
      const key = field.slice("entry.tactics.".length);
      entry.config.tactics[key] = Boolean(target.checked);
      return;
    }
    if (field === "entry.override.attackBonus") {
      entry.config.overrides.attackBonus = clampInt(target.value, -20, 20, 0);
      return;
    }
    if (field === "entry.override.acBonus") {
      entry.config.overrides.acBonus = clampInt(target.value, -20, 20, 0);
      return;
    }
    if (field === "entry.override.startHpPct") {
      entry.config.overrides.startHpPct = clampInt(target.value, 1, 100, 100);
      return;
    }
    if (field === "entry.override.damageBonusFormula") {
      entry.config.overrides.damageBonusFormula = target.value.trim();
      app.renderWorkspace();
      return;
    }
    if (field === "entry.override.damageBonusType") {
      entry.config.overrides.damageBonusType = target.value;
      return;
    }
  }

  async handleAction(subAction, _event, target, app) {
    if (!isAuthorizedGM()) {
      globalThis.ui?.notifications?.warn(globalThis.game?.i18n?.localize(`${MODULE_ID}.Errors.GMOnly`) || "GM Only");
      return;
    }

    if (subAction === "rebuildActorIndex") {
      this.isBusy = true;
      this.statusMessage = "Rebuilding Bestiary compendium index...";
      await app.renderWorkspace();
      try {
        await this.ensureLoaded(true);
        this.snapshotCache.clear();
        this.statusMessage = `Indexed ${this.compendiumNpcs.length} compendium NPCs.`;
      } finally {
        this.isBusy = false;
        await app.renderWorkspace();
      }
      return;
    }

    if (subAction === "addToParty" || subAction === "addToEnemy") {
      const side = subAction === "addToParty" ? "party" : "enemy";
      const uuid = target.dataset.uuid;
      const source = target.dataset.source || "compendium";
      if (!uuid || this.isBusy) return;
      this.isBusy = true;
      try {
        const snap = await this._getSnapshotForActorRef(uuid, source);
        const { isDuplicate } = this._addSnapshotToSide(side, snap, {
          quantity: this.pickerAddQty,
          adjustment: this.pickerAddAdjustment
        });
        this.statusMessage = `Added ${this.pickerAddQty > 1 ? `${this.pickerAddQty}× ` : ""}${snap.name} to ${
          side === "party" ? "Party" : "Enemies"
        }${isDuplicate ? " (duplicate entry; consider increasing ×N quantity)" : ""}.`;
      } catch (err) {
        logger.error("Failed to add combatant snapshot", err);
        globalThis.ui?.notifications?.error(err.message || "Could not add actor to simulator.");
      } finally {
        this.isBusy = false;
        await app.renderWorkspace();
      }
      return;
    }

    if (subAction === "loadActiveParty") {
      const partyMembers = [];
      let usedPlayerOwnerFallback = false;
      const activeParty = globalThis.game?.actors?.party;
      if (activeParty && Array.isArray(activeParty.members)) {
        for (const m of activeParty.members) {
          if (SUPPORTED_COMBATANT_TYPES.includes(m?.type)) partyMembers.push(m);
        }
      }
      if (partyMembers.length === 0) {
        usedPlayerOwnerFallback = true;
        for (const a of globalThis.game?.actors ?? []) {
          if (a.type === "character" && a.hasPlayerOwner) partyMembers.push(a);
        }
      }
      if (partyMembers.length === 0) {
        globalThis.ui?.notifications?.warn(
          "No active PF2e Party members (`game.actors.party`) or player-owned characters found in this world."
        );
        return;
      }
      let added = 0;
      for (const member of partyMembers) {
        try {
          const snap = extractActorSnapshot(member);
          this._addSnapshotToSide("party", snap, { quantity: 1, adjustment: "normal" });
          added++;
        } catch (err) {
          logger.warn(`Skipped party member ${member?.name}`, err);
        }
      }
      this.statusMessage = usedPlayerOwnerFallback
        ? `No PF2e Party actor set; imported ${added} player-owned PC(s) into Party side.`
        : `Loaded ${added} active PF2e Party member${added === 1 ? "" : "s"} into Party side.`;
      await app.renderWorkspace();
      return;
    }

    if (subAction === "addSelectedToParty" || subAction === "addSelectedToEnemy") {
      const side = subAction === "addSelectedToParty" ? "party" : "enemy";
      const controlled = globalThis.canvas?.tokens?.controlled ?? [];
      if (controlled.length === 0) {
        globalThis.ui?.notifications?.warn("Select one or more tokens on the active scene canvas first.");
        return;
      }
      let added = 0;
      let skipped = 0;
      for (const token of controlled) {
        const actor = token?.actor;
        if (!actor || !SUPPORTED_COMBATANT_TYPES.includes(actor.type)) {
          skipped++;
          continue;
        }
        try {
          const snap = extractActorSnapshot(actor);
          if (token.document?.isLinked === false || actor.isToken) {
            snap.isSyntheticToken = true;
            snap.tokenId = token.id || token.document?.id || null;
          }
          if (token.name && token.name !== actor.name) snap.name = token.name;
          this._addSnapshotToSide(side, snap, { quantity: 1, adjustment: snap.baseAdjustment });
          added++;
        } catch {
          skipped++;
        }
      }
      this.statusMessage = `Added ${added} selected token${added === 1 ? "" : "s"} to ${
        side === "party" ? "Party" : "Enemies"
      }${skipped > 0 ? ` (${skipped} unsupported hazard/loot/familiar skipped)` : ""}.`;
      await app.renderWorkspace();
      return;
    }

    if (subAction === "toggleAdvanced") {
      this.advancedOpen = !this.advancedOpen;
      await app.renderWorkspace();
      return;
    }

    if (subAction === "toggleExpand") {
      const entry = this._findEntry(target.dataset.side, target.dataset.entryId);
      if (entry) {
        entry.expanded = !entry.expanded;
        await app.renderWorkspace();
      }
      return;
    }

    if (subAction === "refreshEntry") {
      const side = target.dataset.side;
      const entryId = target.dataset.entryId;
      const entry = this._findEntry(side, entryId);
      if (!entry) return;
      try {
        const prevEnabledSpells = new Set(entry.config.enabledSpellIds);
        const prevEnabledStrikes = new Set(entry.config.enabledStrikeIds);
        const fresh = await this._getSnapshotForActorRef(
          entry.sourceUuid,
          entry.sourceUuid.startsWith("Compendium.") ? "compendium" : "world"
        );
        entry.snapshot = fresh;
        // Preserve matching enabled spell/strike IDs across actor sheet refresh
        entry.config.enabledSpellIds = fresh.spells
          .filter((sp) => prevEnabledSpells.has(sp.id) || sp.enabledByDefault)
          .map((sp) => sp.id);
        entry.config.enabledStrikeIds = fresh.strikes
          .filter((st) => prevEnabledStrikes.has(st.id) || st.enabledByDefault)
          .map((st) => st.id);
        this._markResultsStale();
        this.statusMessage = `Refreshed snapshot for ${fresh.name}.`;
      } catch (err) {
        globalThis.ui?.notifications?.error(err.message || "Could not refresh actor.");
      }
      await app.renderWorkspace();
      return;
    }

    if (subAction === "removeEntry") {
      const side = target.dataset.side;
      const entryId = target.dataset.entryId;
      if (side === "party") this.partyEntries = this.partyEntries.filter((e) => e.entryId !== entryId);
      else this.enemyEntries = this.enemyEntries.filter((e) => e.entryId !== entryId);
      this._markResultsStale();
      await app.renderWorkspace();
      return;
    }

    if (subAction === "moveSide") {
      const side = target.dataset.side;
      const entryId = target.dataset.entryId;
      const entry = this._findEntry(side, entryId);
      if (!entry) return;
      if (side === "party") {
        this.partyEntries = this.partyEntries.filter((e) => e.entryId !== entryId);
        entry.side = "enemy";
        this.enemyEntries.push(entry);
      } else {
        this.enemyEntries = this.enemyEntries.filter((e) => e.entryId !== entryId);
        entry.side = "party";
        this.partyEntries.push(entry);
      }
      this._markResultsStale();
      await app.renderWorkspace();
      return;
    }

    if (subAction === "clearSide") {
      const side = target.dataset.side;
      if (side === "party") this.partyEntries = [];
      else this.enemyEntries = [];
      this.results = null;
      this.resultsStale = false;
      await app.renderWorkspace();
      return;
    }

    if (subAction === "clearAll") {
      this.partyEntries = [];
      this.enemyEntries = [];
      this.results = null;
      this.resultsStale = false;
      this.statusMessage = "Cleared both encounter sides.";
      await app.renderWorkspace();
      return;
    }

    if (subAction === "runSimulation") {
      await this._runSimulation(app);
      return;
    }

    if (subAction === "cancelSimulation") {
      if (this.abortController) {
        this.abortController.abort();
        this.statusMessage = "Cancelling simulation...";
      }
      return;
    }

    if (subAction === "switchLogTab") {
      const tab = target.dataset.logTab;
      if (tab === "party-win" || tab === "enemy-win" || tab === "draw") {
        this.activeLogTab = tab;
        await app.renderWorkspace();
      }
      return;
    }

    if (subAction === "whisperSummary") {
      await this._whisperSummaryToChat();
      return;
    }

    if (subAction === "exportJson") {
      this._exportResultsJson();
      return;
    }
  }

  async _runSimulation(app) {
    if (this.isRunning) return;
    const simOpts = this._buildSimulationOptions();
    const validation = validateEncounterConfig(this.partyEntries, this.enemyEntries, simOpts);
    if (!validation.valid) {
      globalThis.ui?.notifications?.warn(validation.errors[0]);
      return;
    }

    const runId = ++this._runCounter;
    const frozenParty = structuredClone(this.partyEntries);
    const frozenEnemy = structuredClone(this.enemyEntries);

    this.isRunning = true;
    this.progressDone = 0;
    this.progressTotal = this.trials;
    this.statusMessage = `Simulating 0 / ${this.trials} trials...`;
    this.abortController = new AbortController();
    await app.renderWorkspace();

    try {
      const results = await runMonteCarloSimulation(frozenParty, frozenEnemy, simOpts, {
        signal: this.abortController.signal,
        returnPartialOnCancel: true,
        onProgress: (done, total) => {
          if (runId !== this._runCounter) return;
          this.progressDone = done;
          this.progressTotal = total;
          const pct = Math.min(100, Math.round((done / Math.max(1, total)) * 100));
          const msg = `Simulating ${done} / ${total} trials (${pct}%)...`;
          app.updateLiveStatus?.(msg);
          const bar = app.element?.querySelector("[data-sim-progress-fill]");
          if (bar) bar.style.width = `${pct}%`;
          const lbl = app.element?.querySelector("[data-sim-progress-label]");
          if (lbl) lbl.textContent = msg;
        }
      });

      if (runId !== this._runCounter) return;
      this.results = results;
      this.resultsStale = false;
      this.activeLogTab = results.sampleLogs?.partyWin
        ? "party-win"
        : results.sampleLogs?.enemyWin
          ? "enemy-win"
          : "draw";
      this.statusMessage = results.cancelled
        ? `Cancelled at ${results.trialsRun} / ${results.requestedTrials} trials (Seed: ${results.seed}). Showing partial sample.`
        : `Completed ${results.trialsRun} trials in ${results.durationMs} ms (Seed: ${results.seed}, Hash: ${results.configHash}).`;
    } catch (err) {
      if (runId !== this._runCounter) return;
      if (err?.name === "AbortError") {
        this.statusMessage = "Simulation cancelled before any trial completed.";
      } else {
        logger.error("Combat simulation error", err);
        globalThis.ui?.notifications?.error(err.message || "Simulation failed.");
        this.statusMessage = `Simulation failed: ${err.message || err}`;
      }
    } finally {
      if (runId === this._runCounter) {
        this.isRunning = false;
        this.abortController = null;
        if (app.rendered) await app.renderWorkspace();
      }
    }
  }

  _exportResultsJson() {
    if (!this.results) return;
    const json = JSON.stringify(this.results, null, 2);
    const filename = `pf2e-combat-sim-${this.results.seed}-${this.results.configHash}.json`;
    const saver =
      globalThis.foundry?.utils?.saveDataToFile ?? globalThis.saveDataToFile ?? null;
    if (typeof saver === "function") {
      saver(json, "application/json", filename);
      globalThis.ui?.notifications?.info(`Exported ${filename}`);
    }
  }

  async _whisperSummaryToChat() {
    if (!isAuthorizedGM() || !this.results) return;
    const gmUserId = globalThis.game?.user?.id;
    if (!gmUserId) {
      globalThis.ui?.notifications?.error("Cannot whisper summary without an authenticated GM user ID.");
      return;
    }

    const r = this.results;
    const rowsHtml = (r.combatantBreakdown ?? [])
      .map(
        (c) =>
          `<tr>
            <td>${escapeHtml(c.sideLabel)}</td>
            <td><strong>${escapeHtml(c.name)}</strong> (L${escapeHtml(String(c.level))})</td>
            <td>${escapeHtml(String(c.avgDamageDealt))}</td>
            <td>${escapeHtml(String(c.avgHealingDone))}</td>
            <td>${escapeHtml(String(c.survivalRate))}%</td>
            <td>${escapeHtml(String(c.deathRate))}%</td>
          </tr>`
      )
      .join("");

    const warningsHtml =
      Array.isArray(r.assumptionsWarnings) && r.assumptionsWarnings.length > 0
        ? `<p style="font-size:0.8em;opacity:0.85;"><em>Caveats:</em> ${escapeHtml(
            r.assumptionsWarnings.slice(0, 3).join(" | ")
          )}</p>`
        : "";

    const content = `
      <div class="lhm-chat-card">
        <h3><i class="fa-solid fa-shield-halved"></i> PF2e Combat Simulation Summary</h3>
        <p><strong>${escapeHtml(r.verdict)}</strong> (${escapeHtml(String(r.trialsRun))}${
          r.cancelled ? `/${escapeHtml(String(r.requestedTrials))} partial` : ""
        } trials, Seed <code>${escapeHtml(String(r.seed))}</code>)</p>
        <ul>
          <li><strong>Party Win:</strong> ${escapeHtml(String(r.partyWinRate))}% (95% CI ${escapeHtml(String(r.partyWinCI.low))}–${escapeHtml(String(r.partyWinCI.high))}%) &nbsp;|&nbsp; <strong>Enemy Win:</strong> ${escapeHtml(String(r.enemyWinRate))}%${
            r.drawRate > 0 ? ` &nbsp;|&nbsp; <strong>Timeout/Draw:</strong> ${escapeHtml(String(r.drawRate))}%` : ""
          }</li>
          <li><strong>Party KO:</strong> ${escapeHtml(String(r.partyIncapacitationRate))}% &nbsp;|&nbsp; <strong>True TPK (All PCs Dead):</strong> ${escapeHtml(String(r.trueTpkRate))}% &nbsp;|&nbsp; <strong>Any PC Down:</strong> ${escapeHtml(String(r.anyPcDownRate))}%</li>
          <li><strong>Rounds:</strong> Avg ${escapeHtml(String(r.avgRounds))} (P10–P90: ${escapeHtml(String(r.p10Rounds))}–${escapeHtml(String(r.p90Rounds))}) &nbsp;|&nbsp; <strong>PF2e XP Budget:</strong> ${escapeHtml(r.budget.severity)} (${escapeHtml(String(r.budget.totalXp))} XP${
            r.budget.isComplete ? "" : ", incomplete"
          } • Award ${escapeHtml(String(r.budget.awardedXp))} XP)</li>
        </ul>
        <table style="width:100%;font-size:0.85em;border-collapse:collapse;">
          <thead><tr><th style="text-align:left">Side</th><th style="text-align:left">Combatant</th><th>Dmg</th><th>Heal</th><th>Active</th><th>Dead</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        ${warningsHtml}
      </div>`;

    await ChatMessage.create({
      content,
      whisper: [gmUserId],
      speaker: { alias: "Lilith Helper — Combat Simulator" }
    });
    globalThis.ui?.notifications?.info("Combat simulation summary whispered privately to GM chat.");
  }
}

function clampInt(val, lo, hi, fallback) {
  const n = parseInt(String(val), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}
