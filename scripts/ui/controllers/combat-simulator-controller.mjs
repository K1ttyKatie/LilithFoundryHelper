/**
 * Controller 13: PF2e Combat Encounter Simulator
 * Build Party vs Enemy rosters from World Actors & Compendium Bestiaries (with xN quantity
 * and Elite/Weak toggles), customize per-actor weapons, spells, tactics, and overrides,
 * and run chunked Monte Carlo PF2e combat simulations with win-rate analytics and play-by-play logs.
 */
import { isAuthorizedGM } from "../../core/authority.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import { COMBAT_SIM_DEFAULTS, MODULE_ID } from "../../core/constants.mjs";
import { logger } from "../../core/logger.mjs";
import { runMonteCarloSimulation } from "../../models/combat-sim-engine.mjs";
import { applyAdjustmentToSnapshot, calculateEncounterBudget } from "../../models/combat-sim-math.mjs";
import {
  createDefaultLoadoutConfig,
  extractActorSnapshot,
  formatStrikeSummary,
  SUPPORTED_COMBATANT_TYPES
} from "../../models/combat-sim-snapshot.mjs";
import { escapeHtml } from "../../models/spellbook-model.mjs";

const TRIAL_OPTIONS = Object.freeze([200, 500, 1000, 2000]);
const DISTANCE_OPTIONS = Object.freeze([
  { value: 0, label: "0 ft (Immediate Melee)" },
  { value: 30, label: "30 ft (Standard Dungeon)" },
  { value: 60, label: "60 ft (Open Room / Courtyard)" },
  { value: 90, label: "90 ft (Long Range)" }
]);
const CLUSTERING_OPTIONS = Object.freeze([
  { id: "tight", label: "Tight (High AoE Exposure)" },
  { id: "normal", label: "Normal (Balanced)" },
  { id: "spread", label: "Spread Out (Low AoE Exposure)" }
]);
const FLANKING_OPTIONS = Object.freeze([
  { id: "realistic", label: "Realistic (~50% when 2+ Melee)" },
  { id: "auto", label: "Auto (100% when 2+ Melee)" },
  { id: "always", label: "Always Available (Melee)" },
  { id: "never", label: "Never Flanking" }
]);
const RESOURCE_MODE_OPTIONS = Object.freeze([
  { id: "full", label: "Full Rested (Max HP, Slots & Uses)" },
  { id: "current", label: "Current Sheet (Remaining HP, Slots & Uses)" }
]);
const TARGET_POLICY_OPTIONS = Object.freeze([
  { id: "focus-fire", label: "Optimal Focus Fire" },
  { id: "spread", label: "Nearest / Spread" }
]);
const SPELL_MODE_OPTIONS = Object.freeze([
  { id: "optimal", label: "Optimal (Full Nova)" },
  { id: "conserve", label: "Conserve Ranked Slots" },
  { id: "cantrips-focus", label: "Cantrips & Focus Only" },
  { id: "none", label: "No Spells (Weapons Only)" }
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
    this.compendiumNpcs = [];
    this.snapshotCache = new Map();
    this._nextEntrySeq = 1;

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
    this.startingDistance = COMBAT_SIM_DEFAULTS.startingDistance;
    this.clustering = COMBAT_SIM_DEFAULTS.clustering;
    this.flankingMode = COMBAT_SIM_DEFAULTS.flankingMode;
    this.targetPolicy = COMBAT_SIM_DEFAULTS.targetPolicy;
    this.resourceMode = COMBAT_SIM_DEFAULTS.resourceMode;
    this.allowHealing = COMBAT_SIM_DEFAULTS.allowHealing;
    this.pcDyingRules = COMBAT_SIM_DEFAULTS.pcDyingRules;
    this.seed = "";

    // Run state & results
    this.isRunning = false;
    this.isBusy = false;
    this.progressDone = 0;
    this.progressTotal = 0;
    this.abortController = null;
    this.statusMessage = "";
    this.results = null;
    this.activeLogTab = "party-win";

    // Live input caret preservation
    this._refocusField = null;
    this._refocusCaret = null;
  }

  async ensureLoaded(force = false) {
    if (force || !this.loaded) {
      this.compendiumNpcs = await compendiumCache.getCompendiumNpcs({ force });
      this.loaded = true;
    }
  }

  dispose() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.isRunning = false;
  }

  _findEntry(side, entryId) {
    const list = side === "party" ? this.partyEntries : this.enemyEntries;
    return list.find((e) => e.entryId === entryId) ?? null;
  }

  _getWorldActors() {
    const allowed = new Set(SUPPORTED_COMBATANT_TYPES);
    const rows = [];
    for (const actor of game.actors ?? []) {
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
    const minLvl = this.pickerMinLevel !== "" && Number.isFinite(Number(this.pickerMinLevel)) ? Number(this.pickerMinLevel) : null;
    const maxLvl = this.pickerMaxLevel !== "" && Number.isFinite(Number(this.pickerMaxLevel)) ? Number(this.pickerMaxLevel) : null;

    let pool = [];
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
      // Prioritize World PCs -> World NPCs -> Compendium when browsing without a query
      if (!q && a.source !== b.source) return a.source === "world" ? -1 : 1;
      if (!q && a.type !== b.type) return a.type === "character" ? -1 : 1;
      return a.level - b.level || a.name.localeCompare(b.name);
    });

    return {
      totalMatches: filtered.length,
      items: filtered.slice(0, 40)
    };
  }

  async _getSnapshotForActorRef(uuid, source) {
    if (source === "world") {
      const worldActor =
        (game.actors ?? []).find((a) => a.uuid === uuid || a.id === uuid) ??
        (typeof fromUuid === "function" ? await fromUuid(uuid) : null);
      if (!worldActor) throw new Error("World actor could not be found.");
      // Always re-snapshot live world actors so sheet edits are reflected immediately
      return extractActorSnapshot(worldActor);
    }

    if (this.snapshotCache.has(uuid)) {
      return structuredClone(this.snapshotCache.get(uuid));
    }
    const doc = typeof fromUuid === "function" ? await fromUuid(uuid) : null;
    if (!doc) throw new Error(`Could not load actor from compendium (${uuid}).`);
    const snap = extractActorSnapshot(doc);
    this.snapshotCache.set(uuid, snap);
    return structuredClone(snap);
  }

  _addSnapshotToSide(side, snapshot, { quantity = 1, adjustment = "normal" } = {}) {
    const list = side === "party" ? this.partyEntries : this.enemyEntries;
    const qty = Math.max(1, Math.min(20, Math.round(Number(quantity) || 1)));
    const adj = snapshot.isPC ? "normal" : (adjustment === "elite" || adjustment === "weak" ? adjustment : snapshot.baseAdjustment || "normal");

    const entryId = `sim-${this._nextEntrySeq++}`;
    list.push({
      entryId,
      side,
      sourceUuid: snapshot.uuid,
      snapshot,
      quantity: qty,
      adjustment: adj,
      expanded: false,
      config: createDefaultLoadoutConfig(snapshot)
    });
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
        hands: s.hands || 1,
        traitsText: (s.traits ?? []).slice(0, 5).join(", ")
      }));

      const spellsView = (adjSnap.spells ?? []).map((sp) => ({
        id: sp.id,
        name: sp.name,
        rankLabel: sp.isCantrip ? `Cantrip (R${sp.castRank})` : sp.isFocus ? `Focus R${sp.castRank}` : `Rank ${sp.castRank}`,
        roleBadge: sp.roleBadge || sp.role.toUpperCase(),
        usesLabel: sp.usesLabel || "",
        actionCost: sp.actionCost,
        enabled: enabledSpellSet.has(sp.id)
      }));

      const activeWeaponLabel =
        cfg.weaponMode === "optimal"
          ? `Weapons: Auto (${strikesView.filter((s) => s.enabled).length}/${strikesView.length})`
          : `Weapons: ${strikesView.filter((s) => s.enabled).length}/${strikesView.length}`;

      const spellModeMeta = SPELL_MODE_OPTIONS.find((m) => m.id === cfg.spellMode) ?? SPELL_MODE_OPTIONS[3];
      const unmodeledAll = [
        ...(adjSnap.unmodeledSpells ?? []).map((n) => `Spell: ${n}`),
        ...(adjSnap.unmodeledFeatures ?? []).map((n) => `Feature: ${n}`)
      ];

      const primaryEntry = adjSnap.spellcasting?.[0] ?? null;
      const spellStatsText = primaryEntry
        ? `DC ${primaryEntry.spellDC} / Atk +${primaryEntry.spellAttack}${adjSnap.focusMax > 0 ? ` / Focus ${adjSnap.focusCurrent ?? adjSnap.focusMax}/${adjSnap.focusMax}` : ""}`
        : "";

      const hasAnyHealing =
        (adjSnap.spells ?? []).some((sp) => sp.role === "heal") ||
        (Boolean(adjSnap.riders?.battleMedicine) && typeof adjSnap.skills?.medicine === "number");
      const specialAbilities = adjSnap.riders?.specialAbilities ?? [];

      return {
        entryId: entry.entryId,
        side,
        name: adjSnap.name,
        img: adjSnap.img,
        isPC: adjSnap.isPC,
        level: adjSnap.level,
        maxHp: adjSnap.maxHp,
        currentHp: adjSnap.currentHp ?? adjSnap.maxHp,
        isInjuredOnSheet: (adjSnap.currentHp ?? adjSnap.maxHp) < adjSnap.maxHp,
        ac: adjSnap.ac,
        fort: adjSnap.saves.fortitude,
        ref: adjSnap.saves.reflex,
        will: adjSnap.saves.will,
        speed: adjSnap.speed,
        quantity: entry.quantity,
        adjustment: entry.adjustment,
        adjustmentOptions: ADJUSTMENT_OPTIONS.map((o) => ({ ...o, selected: o.id === entry.adjustment })),
        expanded: entry.expanded,
        activeWeaponLabel,
        spellModeLabel: spellModeMeta.label,
        hasSpells: spellsView.length > 0,
        hasAnyHealing,
        spellStatsText,
        hasShield: Boolean(adjSnap.shield && !adjSnap.shield.broken),
        hasShieldBlockFeat: Boolean(adjSnap.shield?.hasShieldBlock),
        shieldLabel: adjSnap.shield ? `${adjSnap.shield.name} (+${adjSnap.shield.acBonus} AC, Hard ${adjSnap.shield.hardness})` : "",
        hasIntimidation: typeof adjSnap.skills?.intimidation === "number",
        hasMedicine: typeof adjSnap.skills?.medicine === "number",
        riders: adjSnap.riders,
        specialAbilities,
        hasSpecialAbilities: specialAbilities.length > 0,
        specialAbilitiesSummary: specialAbilities.map((a) => `${a.name} (DC ${a.dc}, ${a.usesLabel})`).join(", "),
        weaponMode: cfg.weaponMode,
        isWeaponOptimal: cfg.weaponMode === "optimal",
        isWeaponCustom: cfg.weaponMode === "custom",
        spellMode: cfg.spellMode,
        spellModeOptions: SPELL_MODE_OPTIONS.map((o) => ({ ...o, selected: o.id === cfg.spellMode })),
        strikes: strikesView,
        spells: spellsView,
        tactics: cfg.tactics,
        overrides: cfg.overrides,
        unmodeledCount: unmodeledAll.length,
        unmodeledList: unmodeledAll,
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
    for (const e of this.partyEntries) {
      const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment);
      for (let i = 0; i < e.quantity; i++) partyLevels.push(adj.level);
    }
    const enemyLevels = [];
    for (const e of this.enemyEntries) {
      const adj = applyAdjustmentToSnapshot(e.snapshot, e.adjustment);
      for (let i = 0; i < e.quantity; i++) enemyLevels.push(adj.level);
    }
    return calculateEncounterBudget(partyLevels, enemyLevels);
  }

  getContext() {
    const picker = this._getFilteredPickerResults();
    const partyView = this._buildRosterView(this.partyEntries, "party");
    const enemyView = this._buildRosterView(this.enemyEntries, "enemy");
    const budget = this._computeLiveBudget();
    const canRun = this.partyEntries.length > 0 && this.enemyEntries.length > 0 && !this.isRunning;

    const progressPct =
      this.progressTotal > 0 ? Math.min(100, Math.round((this.progressDone / this.progressTotal) * 100)) : 0;

    let activeSampleLog = null;
    if (this.results?.sampleLogs) {
      if (this.activeLogTab === "enemy-win" && this.results.sampleLogs.enemyWin) {
        activeSampleLog = this.results.sampleLogs.enemyWin;
      } else if (this.results.sampleLogs.partyWin) {
        activeSampleLog = this.results.sampleLogs.partyWin;
      } else if (this.results.sampleLogs.enemyWin) {
        activeSampleLog = this.results.sampleLogs.enemyWin;
      }
    }

    return {
      // Picker
      sourceOptions: SOURCE_OPTIONS.map((o) => ({ ...o, selected: o.id === this.pickerSource })),
      pickerQuery: this.pickerQuery,
      pickerMinLevel: this.pickerMinLevel,
      pickerMaxLevel: this.pickerMaxLevel,
      pickerAddQty: this.pickerAddQty,
      pickerAddAdjustmentOptions: ADJUSTMENT_OPTIONS.map((o) => ({ ...o, selected: o.id === this.pickerAddAdjustment })),
      pickerResults: picker.items,
      pickerTotalMatches: picker.totalMatches,
      pickerCapped: picker.totalMatches > picker.items.length,
      compendiumCount: this.compendiumNpcs.length,

      // Rosters & Budget
      partyEntries: partyView,
      enemyEntries: enemyView,
      partyCount: budget.partySize,
      enemyCount: budget.enemyCount,
      hasParty: partyView.length > 0,
      hasEnemies: enemyView.length > 0,
      budget,
      hasBudget: budget.partySize > 0 && budget.enemyCount > 0,

      // Settings
      trialOptions: TRIAL_OPTIONS.map((v) => ({ value: v, selected: v === this.trials })),
      distanceOptions: DISTANCE_OPTIONS.map((o) => ({ ...o, selected: o.value === this.startingDistance })),
      clusteringOptions: CLUSTERING_OPTIONS.map((o) => ({ ...o, selected: o.id === this.clustering })),
      flankingOptions: FLANKING_OPTIONS.map((o) => ({ ...o, selected: o.id === this.flankingMode })),
      targetPolicyOptions: TARGET_POLICY_OPTIONS.map((o) => ({ ...o, selected: o.id === this.targetPolicy })),
      resourceModeOptions: RESOURCE_MODE_OPTIONS.map((o) => ({ ...o, selected: o.id === this.resourceMode })),
      allowHealing: this.allowHealing,
      pcDyingRules: this.pcDyingRules,
      seed: this.seed,

      // Run state & results
      canRun,
      isRunning: this.isRunning,
      isBusy: this.isBusy || this.isRunning,
      progressDone: this.progressDone,
      progressTotal: this.progressTotal,
      progressPct,
      statusMessage: this.statusMessage,
      results: this.results,
      hasResults: Boolean(this.results),
      hasPartyWinLog: Boolean(this.results?.sampleLogs?.partyWin),
      hasEnemyWinLog: Boolean(this.results?.sampleLogs?.enemyWin),
      isPartyLogActive: this.activeLogTab !== "enemy-win" || !this.results?.sampleLogs?.enemyWin,
      isEnemyLogActive: this.activeLogTab === "enemy-win" && Boolean(this.results?.sampleLogs?.enemyWin),
      activeSampleLog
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
    const field = target.dataset.field;
    if (!field) return;

    // Top-level picker & simulation settings
    if (field === "pickerQuery") {
      this.pickerQuery = target.value;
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
      this.pickerAddQty = Math.max(1, Math.min(20, parseInt(target.value, 10) || 1));
      return;
    }
    if (field === "pickerAddAdjustment") {
      this.pickerAddAdjustment = target.value;
      return;
    }

    if (field === "trials") {
      this.trials = Math.max(50, Math.min(5000, parseInt(target.value, 10) || 500));
      return;
    }
    if (field === "startingDistance") {
      this.startingDistance = Math.max(0, parseInt(target.value, 10) || 0);
      return;
    }
    if (field === "clustering") {
      this.clustering = target.value;
      return;
    }
    if (field === "flankingMode") {
      this.flankingMode = target.value;
      return;
    }
    if (field === "targetPolicy") {
      this.targetPolicy = target.value;
      return;
    }
    if (field === "resourceMode") {
      this.resourceMode = target.value;
      return;
    }
    if (field === "allowHealing") {
      this.allowHealing = Boolean(target.checked);
      return;
    }
    if (field === "pcDyingRules") {
      this.pcDyingRules = Boolean(target.checked);
      return;
    }
    if (field === "seed") {
      this.seed = target.value.trim();
      return;
    }

    // Per-roster-entry fields (dataset.side + dataset.entryId)
    const side = target.dataset.side;
    const entryId = target.dataset.entryId;
    if (!side || !entryId) return;
    const entry = this._findEntry(side, entryId);
    if (!entry) return;

    if (field === "entry.quantity") {
      entry.quantity = Math.max(1, Math.min(20, parseInt(target.value, 10) || 1));
      app.renderWorkspace();
      return;
    }
    if (field === "entry.adjustment") {
      entry.adjustment = target.value;
      app.renderWorkspace();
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
        ui.notifications.warn("At least one Strike must remain enabled in Custom weapon mode.");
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
      entry.config.overrides.attackBonus = parseInt(target.value, 10) || 0;
      return;
    }
    if (field === "entry.override.acBonus") {
      entry.config.overrides.acBonus = parseInt(target.value, 10) || 0;
      return;
    }
    if (field === "entry.override.startHpPct") {
      entry.config.overrides.startHpPct = Math.max(1, Math.min(100, parseInt(target.value, 10) || 100));
      return;
    }
    if (field === "entry.override.damageBonusFormula") {
      entry.config.overrides.damageBonusFormula = target.value.trim();
      return;
    }
  }

  async handleAction(subAction, _event, target, app) {
    if (!isAuthorizedGM()) {
      ui.notifications.warn(game.i18n.localize(`${MODULE_ID}.Errors.GMOnly`));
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
      if (!uuid) return;
      this.isBusy = true;
      try {
        const snap = await this._getSnapshotForActorRef(uuid, source);
        this._addSnapshotToSide(side, snap, {
          quantity: this.pickerAddQty,
          adjustment: this.pickerAddAdjustment
        });
        this.statusMessage = `Added ${this.pickerAddQty > 1 ? `${this.pickerAddQty}× ` : ""}${snap.name} to ${side === "party" ? "Party" : "Enemies"}.`;
      } catch (err) {
        logger.error("Failed to add combatant snapshot", err);
        ui.notifications.error(err.message || "Could not add actor to simulator.");
      } finally {
        this.isBusy = false;
        await app.renderWorkspace();
      }
      return;
    }

    if (subAction === "loadActiveParty") {
      const partyMembers = [];
      const activeParty = game.actors?.party;
      if (activeParty && Array.isArray(activeParty.members)) {
        for (const m of activeParty.members) {
          if (SUPPORTED_COMBATANT_TYPES.includes(m?.type)) partyMembers.push(m);
        }
      }
      if (partyMembers.length === 0) {
        for (const a of game.actors ?? []) {
          if (a.type === "character" && a.hasPlayerOwner) partyMembers.push(a);
        }
      }
      if (partyMembers.length === 0) {
        ui.notifications.warn("No active PF2e Party members or player-owned characters found in this world.");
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
      this.statusMessage = `Loaded ${added} party member${added === 1 ? "" : "s"} into Party side.`;
      await app.renderWorkspace();
      return;
    }

    if (subAction === "addSelectedToParty" || subAction === "addSelectedToEnemy") {
      const side = subAction === "addSelectedToParty" ? "party" : "enemy";
      const controlled = canvas.tokens?.controlled ?? [];
      if (controlled.length === 0) {
        ui.notifications.warn("Select one or more tokens on the canvas first.");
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
          if (token.name && token.name !== actor.name) snap.name = token.name;
          this._addSnapshotToSide(side, snap, { quantity: 1, adjustment: snap.baseAdjustment });
          added++;
        } catch {
          skipped++;
        }
      }
      this.statusMessage = `Added ${added} selected token${added === 1 ? "" : "s"} to ${side === "party" ? "Party" : "Enemies"}${skipped > 0 ? ` (${skipped} unsupported skipped)` : ""}.`;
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

    if (subAction === "removeEntry") {
      const side = target.dataset.side;
      const entryId = target.dataset.entryId;
      if (side === "party") this.partyEntries = this.partyEntries.filter((e) => e.entryId !== entryId);
      else this.enemyEntries = this.enemyEntries.filter((e) => e.entryId !== entryId);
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
      await app.renderWorkspace();
      return;
    }

    if (subAction === "clearSide") {
      const side = target.dataset.side;
      if (side === "party") this.partyEntries = [];
      else this.enemyEntries = [];
      this.results = null;
      await app.renderWorkspace();
      return;
    }

    if (subAction === "clearAll") {
      this.partyEntries = [];
      this.enemyEntries = [];
      this.results = null;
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
      if (tab === "party-win" || tab === "enemy-win") {
        this.activeLogTab = tab;
        await app.renderWorkspace();
      }
      return;
    }

    if (subAction === "whisperSummary") {
      await this._whisperSummaryToChat();
      return;
    }
  }

  async _runSimulation(app) {
    if (this.isRunning) return;
    if (this.partyEntries.length === 0 || this.enemyEntries.length === 0) {
      ui.notifications.warn("Add at least one combatant to both Party and Enemy sides before running.");
      return;
    }

    this.isRunning = true;
    this.progressDone = 0;
    this.progressTotal = this.trials;
    this.statusMessage = `Simulating 0 / ${this.trials} trials...`;
    this.abortController = new AbortController();
    await app.renderWorkspace();

    try {
      const results = await runMonteCarloSimulation(
        this.partyEntries,
        this.enemyEntries,
        {
          trials: this.trials,
          startingDistance: this.startingDistance,
          clustering: this.clustering,
          flankingMode: this.flankingMode,
          targetPolicy: this.targetPolicy,
          resourceMode: this.resourceMode,
          allowHealing: this.allowHealing,
          pcDyingRules: this.pcDyingRules,
          seed: this.seed || null
        },
        {
          signal: this.abortController.signal,
          onProgress: (done, total) => {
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
        }
      );

      this.results = results;
      this.activeLogTab = results.sampleLogs?.partyWin ? "party-win" : "enemy-win";
      this.statusMessage = `Completed ${results.trialsRun} trials in ${results.durationMs} ms (Seed: ${results.seed}).`;
    } catch (err) {
      if (err?.name === "AbortError") {
        this.statusMessage = "Simulation cancelled.";
      } else {
        logger.error("Combat simulation error", err);
        ui.notifications.error(err.message || "Simulation failed.");
        this.statusMessage = `Simulation failed: ${err.message || err}`;
      }
    } finally {
      this.isRunning = false;
      this.abortController = null;
      await app.renderWorkspace();
    }
  }

  async _whisperSummaryToChat() {
    if (!this.results) return;
    const r = this.results;
    const rowsHtml = (r.combatantBreakdown ?? [])
      .map(
        (c) =>
          `<tr>
            <td>${escapeHtml(c.sideLabel)}</td>
            <td><strong>${escapeHtml(c.name)}</strong> (L${c.level})</td>
            <td>${c.avgDamageDealt}</td>
            <td>${c.avgHealingDone}</td>
            <td>${c.survivalRate}%</td>
            <td>${c.downedRate}%</td>
          </tr>`
      )
      .join("");

    const content = `
      <div class="lhm-chat-card">
        <h3><i class="fa-solid fa-shield-halved"></i> PF2e Combat Simulation Summary</h3>
        <p><strong>${escapeHtml(r.verdict)}</strong> (${r.trialsRun} trials, Seed <code>${escapeHtml(r.seed)}</code>)</p>
        <ul>
          <li><strong>Party Win:</strong> ${r.partyWinRate}% &nbsp;|&nbsp; <strong>Enemy Win:</strong> ${r.enemyWinRate}%${r.drawRate > 0 ? ` &nbsp;|&nbsp; <strong>Draw:</strong> ${r.drawRate}%` : ""}</li>
          <li><strong>TPK Risk:</strong> ${r.tpkRate}% &nbsp;|&nbsp; <strong>Any PC Down:</strong> ${r.anyPcDownRate}% &nbsp;|&nbsp; <strong>Avg Rounds:</strong> ${r.avgRounds} (${r.minRounds}–${r.maxRounds})</li>
          <li><strong>PF2e XP Budget:</strong> ${escapeHtml(r.budget.severity)} (${r.budget.totalXp} XP vs Party Avg Lvl ${r.budget.partyAvgLevel})</li>
        </ul>
        <table style="width:100%;font-size:0.85em;border-collapse:collapse;">
          <thead><tr><th style="text-align:left">Side</th><th style="text-align:left">Combatant</th><th>Dmg</th><th>Heal</th><th>Surv</th><th>Down</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;

    await ChatMessage.create({
      content,
      whisper: [game.user.id],
      speaker: { alias: "Lilith Helper — Combat Simulator" }
    });
    ui.notifications.info("Combat simulation summary whispered to GM chat.");
  }
}
