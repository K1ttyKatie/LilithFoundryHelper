/**
 * Controller 5: PF2e NPC Feature & Ability Browser (ActorFeatureAdditions)
 * Supports Selected NPC Tokens OR Actor Folder targeting, Multi-Feature Staging Queue,
 * Quick-Add, DC-by-Level difficulty adjustment, duplicate guard rail, and Rollback.
 */
import { checkBatchLimit, isAuthorizedGM } from "../../core/authority.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import {
  ACTION_GLYPHS,
  FEATURE_CATEGORY_LABELS,
  OUTCOME_STATUS,
  PF2E_DC_ADJUSTMENTS
} from "../../core/constants.mjs";
import { mountParsedHtml } from "../../core/dom-utils.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import {
  deduplicateTargetNpcs,
  filterAndSortFeatures,
  npcHasFeature,
  prepareFeatureForNpc,
  resolveNpcFallbackDC
} from "../../models/feature-browser-model.mjs";
import { buildFolderOptions, collectFolderIds } from "../../models/folder-utils.mjs";

export class FeatureBrowserController {
  constructor() {
    this.id = "feature-browser";
    this.allItems = [];
    this.loaded = false;
    this.availableTraits = [];
    this.availableSources = [];

    this.targetMode = "tokens"; // tokens | folder
    this.folderId = "";
    this.includeSubfolders = true;

    this.filters = {
      search: "",
      type: "all",
      category: "all",
      actionCost: "all",
      rarity: "all",
      source: "all",
      minLevel: 0,
      maxLevel: 25,
      traits: [],
      traitMode: "AND",
      onlyAutomated: false,
      sortBy: "level-asc"
    };

    this.importOptions = {
      convertFeatToAction: true,
      npcActionCategory: "offensive",
      scaleClassDC: true,
      dcAdjustment: "standard",
      customDC: "",
      skipDuplicates: true
    };

    this.selectedUuid = null;
    this.previewMeta = null;
    this.previewEnrichedHtml = "";
    this.stagedUuids = [];
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
  }

  async ensureLoaded(force = false) {
    if (force || !this.loaded) {
      this.allItems = await compendiumCache.getNpcFeatures({ force });
      this.loaded = true;
      const traitSet = new Set();
      const sourceMap = new Map();
      for (const it of this.allItems) {
        it.traits.forEach((t) => traitSet.add(t));
        if (!sourceMap.has(it.sourceId)) sourceMap.set(it.sourceId, it.sourceLabel);
      }
      this.availableTraits = [...traitSet].sort((a, b) => a.localeCompare(b));
      this.availableSources = [...sourceMap.entries()]
        .map(([id, label]) => ({ id, label }))
        .sort((a, b) => a.label.localeCompare(b.label));
    }
  }

  _resolveTargetNpcs() {
    if (this.targetMode === "folder") {
      const allFolders = game.folders.filter((f) => f.type === "Actor");
      const ids = collectFolderIds(this.folderId, allFolders, this.includeSubfolders);
      return deduplicateTargetNpcs(game.actors.filter((a) => a.type === "npc" && ids.has(a.folder?.id ?? a.folder)));
    }
    const controlled = (canvas.tokens?.controlled ?? []).map((t) => t.actor);
    return deduplicateTargetNpcs(controlled);
  }

  getContext() {
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    if (!this.folderId && folders.length) this.folderId = folders[0].id;
    const targets = this._resolveTargetNpcs();
    const filtered = filterAndSortFeatures(this.allItems, this.filters);
    const capped = filtered.slice(0, 150).map((item) => ({
      ...item,
      selected: item.uuid === this.selectedUuid,
      staged: this.stagedUuids.includes(item.uuid),
      glyph: ACTION_GLYPHS[item.actionKey] ?? "",
      categoryLabel: FEATURE_CATEGORY_LABELS[item.category] ?? item.category,
      isFeat: item.type === "feat"
    }));

    const itemMap = new Map(this.allItems.map((i) => [i.uuid, i]));
    const stagedItems = this.stagedUuids.map((u) => itemMap.get(u)).filter(Boolean);

    const dcAdjustments = Object.entries(PF2E_DC_ADJUSTMENTS).map(([key, info]) => ({
      key,
      label: info.label,
      selected: key === this.importOptions.dcAdjustment
    }));

    const sampleTarget = targets[0] ?? null;
    const sampleResolvedDC = sampleTarget
      ? resolveNpcFallbackDC(sampleTarget.level, this.importOptions)
      : null;

    return {
      loaded: this.loaded,
      targetMode: this.targetMode,
      isTokensMode: this.targetMode === "tokens",
      isFolderMode: this.targetMode === "folder",
      folders: folders.map((f) => ({ ...f, selected: f.id === this.folderId })),
      includeSubfolders: this.includeSubfolders,
      targets: targets.map((t) => ({ id: t.id, name: t.name, level: t.level })),
      targetCount: targets.length,
      filters: this.filters,
      availableTraits: this.availableTraits,
      availableSources: this.availableSources.map((s) => ({ ...s, selected: s.id === this.filters.source })),
      results: capped,
      totalMatches: filtered.length,
      isCapped: filtered.length > 150,
      selectedUuid: this.selectedUuid,
      previewMeta: this.previewMeta,
      stagedItems,
      stagedCount: stagedItems.length,
      importOptions: this.importOptions,
      dcAdjustments,
      sampleResolvedDC,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  onRender(root) {
    const descContainer = root.querySelector("[data-feature-enriched-desc]");
    if (descContainer && this.previewEnrichedHtml) {
      mountParsedHtml(descContainer, this.previewEnrichedHtml);
    }
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;

    if (field === "targetMode") {
      this.targetMode = target.value;
      return app.renderWorkspace();
    }
    if (field === "folderId") {
      this.folderId = target.value;
      return app.renderWorkspace();
    }
    if (field === "includeSubfolders") {
      this.includeSubfolders = target.checked;
      return app.renderWorkspace();
    }
    if (field === "addTrait") {
      const val = target.value.trim().toLowerCase();
      if (val && !this.filters.traits.includes(val)) {
        this.filters.traits = [...this.filters.traits, val];
        target.value = "";
        return app.renderWorkspace();
      }
      return;
    }
    if (field.startsWith("filter.")) {
      const key = field.slice(7);
      if (target.type === "checkbox") this.filters[key] = target.checked;
      else if (target.type === "number") this.filters[key] = Number(target.value || 0);
      else this.filters[key] = target.value;
      return app.renderWorkspace();
    }
    if (field.startsWith("opt.")) {
      const key = field.slice(4);
      this.importOptions[key] = target.type === "checkbox" ? target.checked : target.value;
      return app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "refreshTargets":
        return app.renderWorkspace();
      case "rebuildIndex":
        this.statusMessage = "Rebuilding PF2e feature index...";
        await app.renderWorkspace();
        await this.ensureLoaded(true);
        this.statusMessage = `Indexed ${this.allItems.length} feats & actions.`;
        return app.renderWorkspace();
      case "toggleTraitMode":
        this.filters.traitMode = this.filters.traitMode === "AND" ? "OR" : "AND";
        return app.renderWorkspace();
      case "removeTrait":
        this.filters.traits = this.filters.traits.filter((t) => t !== target.dataset.trait);
        return app.renderWorkspace();
      case "resetFilters":
        this.filters = {
          search: "", type: "all", category: "all", actionCost: "all",
          rarity: "all", source: "all", minLevel: 0, maxLevel: 25,
          traits: [], traitMode: "AND", onlyAutomated: false, sortBy: "level-asc"
        };
        return app.renderWorkspace();
      case "previewFeature":
        return this._loadPreview(target.dataset.uuid, app);
      case "openFeatureSheet": {
        const doc = await foundry.utils.fromUuid(target.dataset.uuid);
        doc?.sheet?.render({ force: true });
        return;
      }
      case "toggleStageFeature": {
        const uuid = target.dataset.uuid;
        if (this.stagedUuids.includes(uuid)) {
          this.stagedUuids = this.stagedUuids.filter((u) => u !== uuid);
        } else {
          this.stagedUuids = [...this.stagedUuids, uuid];
        }
        return app.renderWorkspace();
      }
      case "clearStage":
        this.stagedUuids = [];
        return app.renderWorkspace();
      case "quickAddFeature":
        return this._applyFeatures([target.dataset.uuid], app);
      case "applyStagedFeatures":
        return this._applyFeatures(this.stagedUuids, app);
      case "applySelectedFeature":
        if (this.selectedUuid) return this._applyFeatures([this.selectedUuid], app);
        return;
    }
  }

  async _loadPreview(uuid, app) {
    this.selectedUuid = uuid;
    const doc = await foundry.utils.fromUuid(uuid).catch(() => null);
    if (!doc) {
      this.previewMeta = null;
      this.previewEnrichedHtml = "";
      return app.renderWorkspace();
    }

    const sys = doc.system ?? {};
    const rules = Array.isArray(sys.rules) ? sys.rules : [];
    const TextEditorImpl =
      foundry.applications.ux?.TextEditor?.implementation ??
      foundry.applications.ux?.TextEditor ??
      globalThis.TextEditor;

    const rawDesc = sys.description?.value ?? "<p>No description.</p>";
    this.previewEnrichedHtml = TextEditorImpl?.enrichHTML
      ? await TextEditorImpl.enrichHTML(rawDesc, { rollData: doc.getRollData?.() ?? {}, relativeTo: doc })
      : rawDesc;

    this.previewMeta = {
      uuid: doc.uuid,
      name: doc.name,
      type: doc.type.toUpperCase(),
      level: sys.level?.value ?? null,
      rarity: sys.traits?.rarity ?? "common",
      isNonCommon: (sys.traits?.rarity ?? "common") !== "common",
      traits: sys.traits?.value ?? [],
      prereqs: (sys.prerequisites?.value ?? []).map((p) => p?.value).filter(Boolean).join(", "),
      ruleCount: rules.length,
      ruleKeys: [...new Set(rules.map((r) => r.key))].join(", ")
    };

    await app.renderWorkspace();
  }

  async _applyFeatures(uuids, app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const targets = this._resolveTargetNpcs();
    if (targets.length === 0) {
      ui.notifications.warn("Select at least one NPC token or an Actor folder containing NPCs.");
      return;
    }
    const featureUuids = [...new Set(uuids.filter(Boolean))];
    const totalOps = targets.length * featureUuids.length;
    const limitCheck = checkBatchLimit(totalOps);
    if (!limitCheck.ok) {
      ui.notifications.warn(
        limitCheck.reason === "limit"
          ? `Operation count (${limitCheck.count}) exceeds batch limit (${limitCheck.limit}).`
          : "Select or stage at least one feature."
      );
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const sourceDocs = (await Promise.all(featureUuids.map((u) => foundry.utils.fromUuid(u).catch(() => null)))).filter(Boolean);
      const rollbackOps = [];
      const outcomes = [];

      for (const npc of targets) {
        const itemsToCreate = [];
        for (const srcDoc of sourceDocs) {
          if (this.importOptions.skipDuplicates && npcHasFeature(npc.items, srcDoc.name, srcDoc.system?.slug)) {
            outcomes.push({
              label: `${npc.name} ← ${srcDoc.name}`,
              status: OUTCOME_STATUS.SKIPPED,
              detail: "NPC already owns this feature"
            });
            continue;
          }
          const prep = prepareFeatureForNpc(srcDoc.toObject(), npc.level, this.importOptions);
          itemsToCreate.push({ prep, srcName: srcDoc.name });
        }

        if (itemsToCreate.length > 0) {
          const created = await npc.createEmbeddedDocuments(
            "Item",
            itemsToCreate.map((x) => x.prep.itemData)
          );
          rollbackOps.push({
            kind: "deleteEmbeddedItems",
            actorUuid: npc.uuid,
            itemIds: created.map((i) => i.id),
            label: `Remove ${created.length} feature(s) from "${npc.name}"`
          });
          for (let i = 0; i < itemsToCreate.length; i++) {
            const { prep, srcName } = itemsToCreate[i];
            const notes = [];
            if (prep.convertedToAction) notes.push(`Action (${this.importOptions.npcActionCategory})`);
            if (prep.dcReplacements > 0) notes.push(`DC ${prep.resolvedDC} (${prep.dcReplacements}x)`);
            outcomes.push({
              label: `${npc.name} ← ${srcName}`,
              status: OUTCOME_STATUS.APPLIED,
              detail: notes.join(" • ") || "Added"
            });
          }
        }
      }

      const appliedCount = outcomes.filter((o) => o.status === OUTCOME_STATUS.APPLIED).length;
      this.outcomes = outcomes;
      this.statusMessage = `Added ${appliedCount} feature(s) across ${targets.length} NPC(s).`;

      if (rollbackOps.length > 0) {
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "PF2e NPC Feature Browser",
          summary: this.statusMessage,
          operations: rollbackOps
        });
      }
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Failed adding NPC features", err);
      ui.notifications.error("Failed adding features (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
