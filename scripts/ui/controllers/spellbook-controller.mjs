/**
 * Controller 12: PF2e Spellbook Generator & Pricing Tool
 * Generates priced Pathfinder 2e spellbooks with rank/tradition/category filters,
 * interactive Lock/Pin/Re-roll, live Manual Compendium Spell Picker, and delivery to
 * NPC Inventories, PF2e Merchant/Shop Actors, Dynamic Shop Generator, World Items, or Chat.
 */
import { isAuthorizedGM } from "../../core/authority.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import {
  OUTCOME_STATUS,
  PF2E_LEARN_SPELL_TABLE,
  SPELL_TRADITIONS,
  SPELLBOOK_CATEGORIES,
  SPELLBOOK_ICONS,
  SPELLBOOK_PRICING_MODES
} from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { formatCopperPrice } from "../../models/shop-model.mjs";
import {
  buildSpellbookChatHtml,
  buildSpellbookItemData,
  buildSpellbookPlan,
  clampSpellRank,
  createSpellbookRow,
  filterSpellCandidates,
  formatCasterLevelRange,
  getSpellLearnCostCp,
  getSpellRankLabel,
  repriceSpellbookRows,
  rerollSingleSpellRow,
  searchManualSpells,
  sortSpellbookRows,
  suggestSpellbookTitle,
  summarizeSpellbook
} from "../../models/spellbook-model.mjs";

const RANK_OPTIONS = Object.freeze(
  Array.from({ length: 11 }, (_, rank) => ({
    value: rank,
    label: PF2E_LEARN_SPELL_TABLE[String(rank)].label
  }))
);

const DISTRIBUTION_OPTIONS = Object.freeze([
  { id: "weighted", label: "Realistic Weighted (More Lower Ranks)" },
  { id: "even", label: "Even Across Ranks" },
  { id: "random", label: "Uniform Random" }
]);

export class SpellbookController {
  constructor() {
    this.id = "spellbook";
    this.stage = "configure"; // configure | preview | done
    this.loaded = false;
    this.allSpells = [];
    this.availableTraits = [];

    // Book identity
    this.title = "";
    this.icon = SPELLBOOK_ICONS[0].img;

    // Generation filters
    this.minRank = 0;
    this.maxRank = 3;
    this.spellCount = 10;
    this.distribution = "weighted";
    this.tradition = "arcane";
    this.category = "all";
    this.customTrait = "";
    this.rarities = { common: true, uncommon: false, rare: false, unique: false };
    this.includeFocus = false;
    this.includeRituals = false;

    // Pricing options
    this.pricingMode = "learn-full";
    this.markupPercent = 0;
    this.applyRaritySurcharge = false;
    this.manualPriceGp = "";

    // Preview & Manual Compendium Picker
    this.candidates = [];
    this.rows = [];
    this.manualSearch = "";
    this.manualRank = "all";
    this.manualTradition = "all";

    // Delivery targets
    this.npcTargetMode = "tokens"; // tokens | world-npc
    this.selectedNpcId = "";
    this.selectedMerchantId = "";
    this.chatWhisper = true;

    this.outcomes = [];
    this.lastCreatedSummary = "";
    this.statusMessage = "";
    this.isBusy = false;
    this._refocusField = null;
    this._refocusCaret = null;
  }

  async ensureLoaded(force = false) {
    if (force || !this.loaded) {
      this.allSpells = await compendiumCache.getSpells({ force });
      this.loaded = true;
      const traitSet = new Set();
      for (const sp of this.allSpells) {
        for (const t of sp.traits ?? []) traitSet.add(t);
      }
      this.availableTraits = [...traitSet].sort((a, b) => a.localeCompare(b));
    }
  }

  _getAllowedRaritiesSet() {
    return new Set(Object.entries(this.rarities).filter(([, on]) => on).map(([k]) => k));
  }

  _getFilterConfig() {
    return {
      minRank: this.minRank,
      maxRank: this.maxRank,
      spellCount: this.spellCount,
      distribution: this.distribution,
      tradition: this.tradition,
      category: this.category,
      customTrait: this.customTrait,
      allowedRarities: this._getAllowedRaritiesSet(),
      includeFocus: this.includeFocus,
      includeRituals: this.includeRituals,
      ...this._getPricingConfig()
    };
  }

  _getPricingConfig() {
    return {
      pricingMode: this.pricingMode,
      markupPercent: this.markupPercent,
      applyRaritySurcharge: this.applyRaritySurcharge,
      manualPriceGp: this.manualPriceGp
    };
  }

  _getSelectedTokenActors() {
    const seen = new Set();
    const actors = [];
    const allowedTypes = new Set(["npc", "character", "loot"]);
    for (const token of canvas.tokens?.controlled ?? []) {
      const actor = token?.actor;
      if (!actor || !allowedTypes.has(actor.type)) continue;
      const key = actor.uuid || actor.id;
      if (seen.has(key)) continue;
      seen.add(key);
      actors.push({ actor, tokenName: token.name || actor.name });
    }
    return actors;
  }

  _getWorldNpcs() {
    return (game.actors ?? [])
      .filter((a) => a.type === "npc")
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  _getWorldMerchants() {
    return (game.actors ?? [])
      .filter((a) => a.type === "loot")
      .sort((a, b) => {
        const aMerch = a.system?.lootSheetType === "Merchant" ? 0 : 1;
        const bMerch = b.system?.lootSheetType === "Merchant" ? 0 : 1;
        return aMerch - bMerch || a.name.localeCompare(b.name);
      });
  }

  getContext() {
    const pricingConfig = this._getPricingConfig();
    const filterConfig = this._getFilterConfig();
    const summary = summarizeSpellbook(this.rows, pricingConfig);
    const effectiveTitle = this.title.trim() || suggestSpellbookTitle(filterConfig, summary);

    const tokenActors = this._getSelectedTokenActors();
    const worldNpcs = this._getWorldNpcs();
    if (!this.selectedNpcId && worldNpcs.length > 0) this.selectedNpcId = worldNpcs[0].id;

    const worldMerchants = this._getWorldMerchants();
    if (!this.selectedMerchantId && worldMerchants.length > 0) {
      this.selectedMerchantId = worldMerchants[0].id;
    }

    const existingUuids = new Set(this.rows.map((r) => r.uuid));
    const rawManualMatches = searchManualSpells(this.allSpells, {
      query: this.manualSearch,
      rank: this.manualRank,
      tradition: this.manualTradition,
      excludeUuids: existingUuids,
      limit: 12
    });
    const manualMatches = rawManualMatches.map((sp) => {
      const unitCp = getSpellLearnCostCp(sp.rank, pricingConfig);
      return {
        ...sp,
        rankLabel: getSpellRankLabel(sp.rank),
        traditionsLabel: sp.traditions.length
          ? sp.traditions.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join("/")
          : "Any",
        unitPriceLabel: formatCopperPrice(unitCp)
      };
    });

    const hasNpcTarget =
      this.npcTargetMode === "tokens"
        ? tokenActors.length > 0
        : Boolean(this.selectedNpcId && game.actors?.get(this.selectedNpcId));
    const hasMerchantTarget = Boolean(
      this.selectedMerchantId && game.actors?.get(this.selectedMerchantId)
    );

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      loaded: this.loaded,
      totalIndexedSpells: this.allSpells.length,

      title: this.title,
      effectiveTitle,
      icon: this.icon,
      iconOptions: SPELLBOOK_ICONS.map((ic) => ({ ...ic, selected: ic.img === this.icon })),

      rankOptions: RANK_OPTIONS.map((r) => ({
        ...r,
        isMinSelected: r.value === this.minRank,
        isMaxSelected: r.value === this.maxRank,
        isManualSelected: String(this.manualRank) === String(r.value)
      })),
      minRank: this.minRank,
      maxRank: this.maxRank,
      casterLevelRange: formatCasterLevelRange(this.minRank, this.maxRank),
      spellCount: this.spellCount,
      distribution: this.distribution,
      distributionOptions: DISTRIBUTION_OPTIONS.map((d) => ({
        ...d,
        selected: d.id === this.distribution
      })),

      tradition: this.tradition,
      traditionOptions: SPELL_TRADITIONS.map((t) => ({
        ...t,
        selected: t.id === this.tradition,
        isManualSelected: t.id === this.manualTradition
      })),
      category: this.category,
      categoryOptions: SPELLBOOK_CATEGORIES.map((c) => ({
        ...c,
        selected: c.id === this.category
      })),
      customTrait: this.customTrait,
      availableTraits: this.availableTraits,
      rarities: this.rarities,
      includeFocus: this.includeFocus,
      includeRituals: this.includeRituals,

      pricingMode: this.pricingMode,
      pricingModeOptions: SPELLBOOK_PRICING_MODES.map((m) => ({
        ...m,
        selected: m.id === this.pricingMode
      })),
      markupPercent: this.markupPercent,
      applyRaritySurcharge: this.applyRaritySurcharge,
      manualPriceGp: this.manualPriceGp,

      candidateCount: this.candidates.length,
      rows: this.rows,
      summary,

      manualSearch: this.manualSearch,
      manualRank: this.manualRank,
      manualTradition: this.manualTradition,
      manualMatches,

      npcTargetMode: this.npcTargetMode,
      isTokenTargetMode: this.npcTargetMode === "tokens",
      isWorldNpcMode: this.npcTargetMode === "world-npc",
      tokenTargetCount: tokenActors.length,
      tokenTargetNames: tokenActors.map((t) => t.tokenName).join(", "),
      worldNpcs: worldNpcs.map((a) => ({
        id: a.id,
        name: a.name,
        level: a.level ?? a.system?.details?.level?.value ?? 0,
        selected: a.id === this.selectedNpcId
      })),
      worldMerchants: worldMerchants.map((a) => ({
        id: a.id,
        name: a.name,
        sheetType: a.system?.lootSheetType || "Loot",
        selected: a.id === this.selectedMerchantId
      })),
      hasNpcTarget,
      hasMerchantTarget,
      chatWhisper: this.chatWhisper,

      outcomes: this.outcomes,
      lastCreatedSummary: this.lastCreatedSummary,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  onRender(root) {
    if (this._refocusField) {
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
            // Non-text inputs do not support setSelectionRange
          }
        }
      }
    }
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;

    if (field === "title") {
      this.title = target.value;
      return;
    }
    if (field === "icon") {
      this.icon = target.value;
      return app.renderWorkspace();
    }
    if (field === "minRank") {
      this.minRank = clampSpellRank(target.value);
      if (this.minRank > this.maxRank) this.maxRank = this.minRank;
      return app.renderWorkspace();
    }
    if (field === "maxRank") {
      this.maxRank = clampSpellRank(target.value);
      if (this.maxRank < this.minRank) this.minRank = this.maxRank;
      return app.renderWorkspace();
    }
    if (field === "spellCount") {
      this.spellCount = Math.min(100, Math.max(1, Math.floor(Number(target.value) || 10)));
      return;
    }
    if (field === "distribution") {
      this.distribution = target.value;
      return;
    }
    if (field === "tradition") {
      this.tradition = target.value;
      return;
    }
    if (field === "category") {
      this.category = target.value;
      return;
    }
    if (field === "customTrait") {
      this.customTrait = target.value.trim().toLowerCase();
      return;
    }
    if (field.startsWith("rarity.")) {
      this.rarities[field.slice(7)] = target.checked;
      return;
    }
    if (field === "includeFocus") {
      this.includeFocus = target.checked;
      return;
    }
    if (field === "includeRituals") {
      this.includeRituals = target.checked;
      return;
    }

    if (field === "pricingMode") {
      this.pricingMode = target.value;
      if (this.rows.length > 0) {
        this.rows = repriceSpellbookRows(this.rows, this._getPricingConfig());
      }
      return app.renderWorkspace();
    }
    if (field === "markupPercent") {
      this.markupPercent = Number(target.value || 0);
      return app.renderWorkspace();
    }
    if (field === "applyRaritySurcharge") {
      this.applyRaritySurcharge = target.checked;
      if (this.rows.length > 0) {
        this.rows = repriceSpellbookRows(this.rows, this._getPricingConfig());
      }
      return app.renderWorkspace();
    }
    if (field === "manualPriceGp") {
      this.manualPriceGp = target.value;
      return app.renderWorkspace();
    }

    if (field === "manualSearch") {
      this.manualSearch = target.value;
      this._refocusField = "manualSearch";
      this._refocusCaret = target.selectionStart ?? target.value.length;
      return app.renderWorkspace();
    }
    if (field === "manualRank") {
      this.manualRank = target.value;
      return app.renderWorkspace();
    }
    if (field === "manualTradition") {
      this.manualTradition = target.value;
      return app.renderWorkspace();
    }

    if (field === "npcTargetMode") {
      this.npcTargetMode = target.value;
      return app.renderWorkspace();
    }
    if (field === "selectedNpcId") {
      this.selectedNpcId = target.value;
      return app.renderWorkspace();
    }
    if (field === "selectedMerchantId") {
      this.selectedMerchantId = target.value;
      return app.renderWorkspace();
    }
    if (field === "chatWhisper") {
      this.chatWhisper = target.checked;
      return;
    }

    if (field === "rowIncluded") {
      const uuid = target.dataset.uuid;
      this.rows = this.rows.map((r) => (r.uuid === uuid ? { ...r, included: target.checked } : r));
      return app.renderWorkspace();
    }
    if (field === "rowUnitCp") {
      const uuid = target.dataset.uuid;
      const cp = Math.max(0, Math.round(Number(target.value) || 0));
      this.rows = this.rows.map((r) =>
        r.uuid === uuid ? { ...r, unitCp: cp, unitPriceLabel: formatCopperPrice(Math.max(1, cp)) } : r
      );
      return app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "generatePreview":
        return this._generatePreview(false, app);
      case "rerollAll":
        return this._generatePreview(true, app);
      case "startBlankManual":
        return this._startBlankManual(app);
      case "rebuildSpellIndex":
        return this._rebuildIndex(app);
      case "toggleLock": {
        const uuid = target.dataset.uuid;
        this.rows = this.rows.map((r) => (r.uuid === uuid ? { ...r, locked: !r.locked } : r));
        return app.renderWorkspace();
      }
      case "rerollSingle": {
        const uuid = target.dataset.uuid;
        if (this.candidates.length === 0) {
          this.candidates = filterSpellCandidates(this.allSpells, this._getFilterConfig());
        }
        this.rows = rerollSingleSpellRow(this.rows, uuid, this.candidates, this._getPricingConfig());
        return app.renderWorkspace();
      }
      case "removeRow": {
        const uuid = target.dataset.uuid;
        this.rows = this.rows.filter((r) => r.uuid !== uuid);
        return app.renderWorkspace();
      }
      case "addManualSpell": {
        const uuid = target.dataset.uuid;
        const entry = this.allSpells.find((s) => s.uuid === uuid);
        if (entry && !this.rows.some((r) => r.uuid === uuid)) {
          const row = createSpellbookRow(entry, this._getPricingConfig(), { locked: true, manual: true });
          this.rows = sortSpellbookRows([...this.rows, row]);
          this.statusMessage = `Added "${entry.name}" (${row.rankLabel}) to spellbook and pinned it.`;
        }
        this._refocusField = "manualSearch";
        return app.renderWorkspace();
      }
      case "openSpellSheet": {
        const doc = await foundry.utils.fromUuid(target.dataset.uuid).catch(() => null);
        doc?.sheet?.render({ force: true });
        return;
      }
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "continueEditing":
        this.stage = "preview";
        return app.renderWorkspace();
      case "resetSpellbook":
        this.stage = "configure";
        this.title = "";
        this.manualPriceGp = "";
        this.rows = [];
        this.outcomes = [];
        this.lastCreatedSummary = "";
        this.statusMessage = "";
        return app.renderWorkspace();
      case "deliverToNpc":
        return this._deliverToNpc(app);
      case "deliverToMerchant":
        return this._deliverToMerchant(app);
      case "sendToShopGenerator":
        return this._sendToShopGenerator(app);
      case "postToChat":
        return this._postToChat(app);
      case "saveWorldItem":
        return this._saveWorldItem(app);
    }
  }

  async _rebuildIndex(app) {
    this.isBusy = true;
    this.statusMessage = "Rebuilding PF2e spell compendium index...";
    await app.renderWorkspace();
    try {
      await this.ensureLoaded(true);
      this.statusMessage = `Indexed ${this.allSpells.length} PF2e spell(s).`;
    } catch (err) {
      logger.error("Failed rebuilding spell index", err);
      ui.notifications.error("Failed scanning spell compendiums.");
    } finally {
      this.isBusy = false;
      await app.renderWorkspace();
    }
  }

  async _startBlankManual(app) {
    this.isBusy = true;
    await app.renderWorkspace();
    try {
      await this.ensureLoaded();
      this.candidates = filterSpellCandidates(this.allSpells, this._getFilterConfig());
      this.rows = [];
      this.stage = "preview";
      this.statusMessage = `Blank spellbook ready. Use the Compendium Spell Picker below to add spells from ${this.allSpells.length} indexed spells.`;
    } catch (err) {
      logger.error("Failed initializing blank spellbook", err);
      ui.notifications.error("Failed loading spell compendiums.");
    } finally {
      this.isBusy = false;
      await app.renderWorkspace();
    }
  }

  async _generatePreview(preserveLocks, app) {
    const allowedRarities = this._getAllowedRaritiesSet();
    if (allowedRarities.size === 0) {
      ui.notifications.warn("Select at least one allowed rarity.");
      return;
    }

    this.isBusy = true;
    this.statusMessage = "Scanning PF2e spell compendiums...";
    await app.renderWorkspace();

    try {
      await this.ensureLoaded();
      const filterConfig = this._getFilterConfig();
      this.candidates = filterSpellCandidates(this.allSpells, filterConfig);

      if (this.candidates.length === 0) {
        ui.notifications.warn("No spells matched those rank, tradition, category, and rarity filters.");
        this.statusMessage = "No matching spells found. Broaden your filters or start blank to pick manually.";
        return;
      }

      this.rows = buildSpellbookPlan(
        this.candidates,
        filterConfig,
        preserveLocks ? this.rows : []
      );
      this.stage = "preview";
      const summary = summarizeSpellbook(this.rows, this._getPricingConfig());
      this.statusMessage = `Generated ${summary.activeCount} spell(s) from ${this.candidates.length} candidates — Est. Value: ${summary.finalTotalLabel}.`;
    } catch (err) {
      logger.error("Spellbook preview generation failed", err);
      ui.notifications.error("Failed scanning spell compendiums.");
    } finally {
      this.isBusy = false;
      await app.renderWorkspace();
    }
  }

  _buildCurrentPayload() {
    const pricingConfig = this._getPricingConfig();
    const filterConfig = this._getFilterConfig();
    const summary = summarizeSpellbook(this.rows, pricingConfig);
    const title = this.title.trim() || suggestSpellbookTitle(filterConfig, summary);
    const itemData = buildSpellbookItemData({
      title,
      img: this.icon,
      rows: this.rows,
      summary,
      config: filterConfig
    });
    return { itemData, summary, title, filterConfig };
  }

  async _deliverToNpc(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const activeRows = this.rows.filter((r) => r.included);
    if (activeRows.length === 0) {
      ui.notifications.warn("Include at least one spell in the spellbook first.");
      return;
    }

    let targets = [];
    if (this.npcTargetMode === "tokens") {
      targets = this._getSelectedTokenActors();
      if (targets.length === 0) {
        ui.notifications.warn("Select at least one NPC, Character, or Loot token on the canvas first.");
        return;
      }
    } else {
      const npc = game.actors?.get(this.selectedNpcId);
      if (!npc) {
        ui.notifications.warn("Select a valid World NPC actor.");
        return;
      }
      targets = [{ actor: npc, tokenName: npc.name }];
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const { itemData, summary, title } = this._buildCurrentPayload();
      const rollbackOps = [];
      const outcomes = [];

      for (const { actor, tokenName } of targets) {
        const created = await actor.createEmbeddedDocuments("Item", [foundry.utils.deepClone(itemData)]);
        const createdIds = created.map((i) => i.id);
        if (createdIds.length > 0) {
          rollbackOps.push({
            kind: "deleteEmbeddedItems",
            actorUuid: actor.uuid,
            itemIds: createdIds,
            label: `Remove "${title}" from "${tokenName}"`
          });
        }
        outcomes.push({
          label: `${tokenName} ← ${title}`,
          status: OUTCOME_STATUS.APPLIED,
          detail: `${summary.activeCount} spell(s) • ${summary.finalTotalLabel}`
        });
      }

      this.outcomes = outcomes;
      this.lastCreatedSummary = `Added "${title}" (${summary.finalTotalLabel}) to ${targets.length} inventory/inventories.`;
      this.statusMessage = this.lastCreatedSummary;
      if (rollbackOps.length > 0) {
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "PF2e Spellbook Generator",
          summary: this.lastCreatedSummary,
          operations: rollbackOps
        });
      }
      this.stage = "done";
      ui.notifications.info(this.lastCreatedSummary);
    } catch (err) {
      logger.error("Failed adding spellbook to NPC inventory", err);
      ui.notifications.error("Failed adding spellbook to inventory (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }

  async _deliverToMerchant(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const activeRows = this.rows.filter((r) => r.included);
    if (activeRows.length === 0) {
      ui.notifications.warn("Include at least one spell in the spellbook first.");
      return;
    }

    const merchant = game.actors?.get(this.selectedMerchantId);
    if (!merchant) {
      ui.notifications.warn("Select a World Merchant or Loot actor first.");
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const { itemData, summary, title } = this._buildCurrentPayload();
      const created = await merchant.createEmbeddedDocuments("Item", [foundry.utils.deepClone(itemData)]);
      const rollbackOps = created.length
        ? [
            {
              kind: "deleteEmbeddedItems",
              actorUuid: merchant.uuid,
              itemIds: created.map((i) => i.id),
              label: `Remove "${title}" from shop "${merchant.name}"`
            }
          ]
        : [];

      this.outcomes = [
        {
          label: `${merchant.name} ← ${title}`,
          status: OUTCOME_STATUS.APPLIED,
          detail: `${summary.activeCount} spell(s) listed at ${summary.finalTotalLabel}`
        }
      ];
      this.lastCreatedSummary = `Added "${title}" (${summary.finalTotalLabel}) to shop "${merchant.name}".`;
      this.statusMessage = this.lastCreatedSummary;
      if (rollbackOps.length > 0) {
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "PF2e Spellbook Generator",
          summary: this.lastCreatedSummary,
          operations: rollbackOps
        });
      }
      this.stage = "done";
      ui.notifications.info(this.lastCreatedSummary);
    } catch (err) {
      logger.error("Failed adding spellbook to merchant", err);
      ui.notifications.error("Failed adding spellbook to shop actor (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }

  async _sendToShopGenerator(app) {
    const activeRows = this.rows.filter((r) => r.included);
    if (activeRows.length === 0) {
      ui.notifications.warn("Include at least one spell in the spellbook first.");
      return;
    }
    const shopCtrl = app.controllers?.shop;
    if (!shopCtrl || typeof shopCtrl.addCustomStockItem !== "function") {
      ui.notifications.warn("Dynamic Shop Generator controller is unavailable.");
      return;
    }

    const { itemData, summary, title } = this._buildCurrentPayload();
    shopCtrl.addCustomStockItem(itemData, summary.finalTotalCp);
    ui.notifications.info(`Pinned "${title}" (${summary.finalTotalLabel}) into Dynamic Shop Generator.`);
    await app.selectTool("shop");
  }

  async _postToChat(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const activeRows = this.rows.filter((r) => r.included);
    if (activeRows.length === 0) {
      ui.notifications.warn("Include at least one spell in the spellbook first.");
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const { summary, title, filterConfig } = this._buildCurrentPayload();
      const content = buildSpellbookChatHtml({
        title,
        rows: this.rows,
        summary,
        config: filterConfig
      });
      const payload = { content };
      if (this.chatWhisper) {
        payload.whisper = ChatMessage.getWhisperRecipients("GM").map((u) => u.id);
      }
      await ChatMessage.create(payload);
      const visLabel = this.chatWhisper ? "GM Whisper" : "Public Chat";
      this.statusMessage = `Posted "${title}" (${summary.finalTotalLabel}) to ${visLabel}.`;
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Failed posting spellbook to chat", err);
      ui.notifications.error("Failed posting spellbook to chat (see console).");
    } finally {
      this.isBusy = false;
      await app.renderWorkspace();
    }
  }

  async _saveWorldItem(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const activeRows = this.rows.filter((r) => r.included);
    if (activeRows.length === 0) {
      ui.notifications.warn("Include at least one spell in the spellbook first.");
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const { itemData, summary, title } = this._buildCurrentPayload();
      const created = await Item.create(itemData);
      const rollbackOps = created?.id
        ? [
            {
              kind: "deleteItems",
              ids: [created.id],
              label: `Delete World Item "${title}"`
            }
          ]
        : [];

      this.outcomes = [
        {
          label: `World Item: ${title}`,
          status: OUTCOME_STATUS.APPLIED,
          detail: `${summary.activeCount} spell(s) • ${summary.finalTotalLabel}`
        }
      ];
      this.lastCreatedSummary = `Saved "${title}" (${summary.finalTotalLabel}) to World Items.`;
      this.statusMessage = this.lastCreatedSummary;
      if (rollbackOps.length > 0) {
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "PF2e Spellbook Generator",
          summary: this.lastCreatedSummary,
          operations: rollbackOps
        });
      }
      this.stage = "done";
      ui.notifications.info(this.lastCreatedSummary);
    } catch (err) {
      logger.error("Failed saving spellbook as World Item", err);
      ui.notifications.error("Failed saving spellbook item (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
