/**
 * Controller 2: Mass Image-to-NPC Importer (Thumbnail Grid, Inline Edit, Optional Stat Mapping & Placement Preview)
 */
import { checkBatchLimit, getReadyScene, isAuthorizedGM } from "../../core/authority.mjs";
import { runBatch } from "../../core/batch-runner.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import { OUTCOME_STATUS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import {
  applySourceTemplateToActor,
  getWorldActorSourceEntries,
  prepareSourceTemplate
} from "../../core/stat-map-executor.mjs";
import { buildFolderOptions } from "../../models/folder-utils.mjs";
import {
  annotateImporterDuplicates,
  buildImporterPreview,
  computeImporterPlacement,
  filterImageFiles,
  normalizeFoundryDataPath,
  resolveRowStatSource,
  summarizeImporterStatPlan
} from "../../models/importer-model.mjs";
import { buildSourceStatSummary, filterAndSortSourcePool } from "../../models/stat-mapper-model.mjs";

export class ImporterController {
  constructor() {
    this.id = "importer";
    this.stage = "configure"; // configure | preview | done
    this.folderPath = "";
    this.existingFolderId = "";
    this.newFolderName = "Imported NPCs";
    this.actorLink = true;
    this.placeTokens = true;
    this.rules = {
      decodeUri: true,
      stripTokenSuffix: true,
      replaceUnderscores: true,
      titleCase: false,
      prefix: "",
      suffix: ""
    };

    // Optional combined PF2e Stat Mapper state (off by default)
    this.mapStatsOnImport = false;
    this.sourceMode = "compendium"; // compendium | world
    this.searchQuery = "";
    this.levelFilter = "all";
    this.sortMode = "name-asc";
    this.defaultSourceUuid = "";
    this.defaultSourceSummary = null;
    this.compendiumEntries = [];
    this.compendiumLoaded = false;
    this.isLoadingSources = false;
    this.showPickerInPreview = false;
    this.editingRowIndex = null;

    this.imageFiles = [];
    this.rows = [];
    this.outcomes = [];
    this.lastCreatedFolderId = "";
    this.lastCreatedFolderName = "";
    this.statusMessage = "";
    this.isBusy = false;
    this.abortController = null;
  }

  async _ensureCompendiumLoaded(app) {
    if (this.compendiumLoaded || this.isLoadingSources) return;
    this.isLoadingSources = true;
    await app?.renderWorkspace?.();
    try {
      this.compendiumEntries = await compendiumCache.getCompendiumNpcs();
      this.compendiumLoaded = true;
    } catch (err) {
      logger.error("Failed loading compendium NPCs for importer", err);
      ui.notifications.error("Could not load Compendium NPCs (see console).");
    } finally {
      this.isLoadingSources = false;
      await app?.renderWorkspace?.();
    }
  }

  _getExistingNamesLower() {
    if (!this.existingFolderId) return new Set();
    return new Set(
      game.actors
        .filter((a) => (a.folder?.id ?? a.folder) === this.existingFolderId)
        .map((a) => String(a.name ?? "").trim().toLowerCase())
    );
  }

  getContext() {
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    const hasScene = Boolean(getReadyScene());
    const includedRows = this.rows.filter((r) => r.included);
    const hasInvalid = includedRows.some((r) => r.invalidName);
    const duplicateCount = includedRows.filter((r) => r.duplicateInBatch || r.existsInFolder).length;

    const sceneRect = hasScene ? canvas.dimensions?.sceneRect : null;
    const gridSize = hasScene ? canvas.grid?.size : 100;
    const placement = computeImporterPlacement(includedRows.length, sceneRect, gridSize);

    const statPlan = summarizeImporterStatPlan(this.rows, {
      mapStatsEnabled: this.mapStatsOnImport,
      defaultSource: this.defaultSourceSummary
    });

    const decoratedRows = this.rows.map((r) => {
      const statSource = resolveRowStatSource(r, {
        mapStatsEnabled: this.mapStatsOnImport,
        defaultSource: this.defaultSourceSummary
      });
      return {
        ...r,
        statSource,
        isEditingStat: this.editingRowIndex === r.index,
        isStatCustom: r.statOverrideMode === "custom",
        isStatBlank: r.statOverrideMode === "none",
        isStatDefault: r.statOverrideMode === "default"
      };
    });

    const editingRow =
      this.editingRowIndex !== null
        ? this.rows.find((r) => r.index === this.editingRowIndex) ?? null
        : null;

    const isPickerOpen =
      this.mapStatsOnImport &&
      (this.stage === "configure" || this.showPickerInPreview || this.editingRowIndex !== null);

    let worldActors = [];
    let pickerState = { displayPool: [], filteredCount: 0, levels: [] };
    if (isPickerOpen) {
      worldActors = getWorldActorSourceEntries();
      const pool = this.sourceMode === "world" ? worldActors : this.compendiumEntries;
      const selectedUuid = editingRow ? editingRow.customSourceUuid : this.defaultSourceUuid;
      pickerState = filterAndSortSourcePool(pool, {
        searchQuery: this.searchQuery,
        levelFilter: this.levelFilter,
        sortMode: this.sortMode,
        selectedUuid,
        limit: 120
      });
    }

    let applyButtonLabel = `Create ${includedRows.length} NPC(s)`;
    if (this.mapStatsOnImport && statPlan.hasAnyMapped) {
      applyButtonLabel =
        statPlan.blankCount === 0
          ? `Create & Map ${includedRows.length} NPC(s)`
          : `Create ${includedRows.length} NPC(s) (${statPlan.mappedCount} Mapped)`;
    }

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      folderPath: this.folderPath,
      existingFolderId: this.existingFolderId,
      newFolderName: this.newFolderName,
      folders: folders.map((f) => ({ ...f, selected: f.id === this.existingFolderId })),
      actorLink: this.actorLink,
      placeTokens: this.placeTokens && hasScene,
      hasScene,
      rules: this.rules,
      mapStatsOnImport: this.mapStatsOnImport,
      sourceMode: this.sourceMode,
      isCompendiumSource: this.sourceMode === "compendium",
      compendiumCount: this.compendiumEntries.length,
      worldCount: worldActors.length,
      isLoadingSources: this.isLoadingSources,
      searchQuery: this.searchQuery,
      levelFilter: this.levelFilter,
      levels: pickerState.levels,
      sortMode: this.sortMode,
      displayPool: pickerState.displayPool,
      filteredCount: pickerState.filteredCount,
      defaultSourceUuid: this.defaultSourceUuid,
      defaultSourceSummary: this.defaultSourceSummary,
      isPickerOpen,
      editingRow,
      statPlan,
      applyButtonLabel,
      rows: decoratedRows,
      includedCount: includedRows.length,
      totalCount: this.rows.length,
      hasInvalid,
      duplicateCount,
      placement,
      outcomes: this.outcomes,
      lastCreatedFolderId: this.lastCreatedFolderId,
      lastCreatedFolderName: this.lastCreatedFolderName,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;

    if (field === "folderPath") this.folderPath = target.value;
    else if (field === "existingFolderId") {
      this.existingFolderId = target.value;
      if (this.rows.length) {
        this.rows = annotateImporterDuplicates(this.rows, this._getExistingNamesLower());
        app.renderWorkspace();
      }
    } else if (field === "newFolderName") this.newFolderName = target.value;
    else if (field === "actorLink") this.actorLink = target.checked;
    else if (field === "placeTokens") {
      this.placeTokens = target.checked;
      app.renderWorkspace();
    } else if (field === "mapStatsOnImport") {
      this.mapStatsOnImport = target.checked;
      if (!this.mapStatsOnImport) {
        this.showPickerInPreview = false;
        this.editingRowIndex = null;
      } else if (!this.compendiumLoaded) {
        this._ensureCompendiumLoaded(app);
      }
      app.renderWorkspace();
    } else if (field === "sourceMode") {
      this.sourceMode = target.value;
      this.levelFilter = "all";
      if (this.sourceMode === "compendium" && !this.compendiumLoaded) {
        this._ensureCompendiumLoaded(app);
      }
      app.renderWorkspace();
    } else if (field === "searchQuery") {
      this.searchQuery = target.value;
      app.renderWorkspace();
    } else if (field === "levelFilter") {
      this.levelFilter = target.value;
      app.renderWorkspace();
    } else if (field === "sortMode") {
      this.sortMode = target.value;
      app.renderWorkspace();
    } else if (field.startsWith("rule.")) {
      const key = field.slice(5);
      this.rules[key] = target.type === "checkbox" ? target.checked : target.value;
      if (this.stage === "preview") {
        this.rows = buildImporterPreview(this.imageFiles, this.rules, this._getExistingNamesLower(), this.rows);
        app.renderWorkspace();
      }
    } else if (field === "rowIncluded") {
      const idx = Number(target.dataset.index);
      this.rows = annotateImporterDuplicates(
        this.rows.map((r) => (r.index === idx ? { ...r, included: target.checked } : r)),
        this._getExistingNamesLower()
      );
      app.renderWorkspace();
    } else if (field === "rowName") {
      const idx = Number(target.dataset.index);
      this.rows = annotateImporterDuplicates(
        this.rows.map((r) => (r.index === idx ? { ...r, name: target.value, customEdited: true } : r)),
        this._getExistingNamesLower()
      );
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "browseFolder":
        return this._browseFolder(app);
      case "scanFolder":
        return this._scanFolder(app);
      case "selectSource":
        return this._selectSource(target.dataset.uuid, app);
      case "clearDefaultSource":
        this.defaultSourceUuid = "";
        this.defaultSourceSummary = null;
        return app.renderWorkspace();
      case "openBatchPicker":
        this.editingRowIndex = null;
        this.showPickerInPreview = true;
        if (!this.compendiumLoaded) await this._ensureCompendiumLoaded(app);
        return app.renderWorkspace();
      case "openRowPicker":
        this.editingRowIndex = Number(target.dataset.index);
        this.showPickerInPreview = true;
        if (!this.compendiumLoaded) await this._ensureCompendiumLoaded(app);
        return app.renderWorkspace();
      case "closePicker":
        this.editingRowIndex = null;
        this.showPickerInPreview = false;
        return app.renderWorkspace();
      case "setRowStatBlank": {
        const idx = Number(target.dataset.index);
        this.rows = this.rows.map((r) =>
          r.index === idx
            ? { ...r, statOverrideMode: "none", customSourceUuid: "", customSourceName: "", customSourceLevel: null }
            : r
        );
        if (this.editingRowIndex === idx) {
          this.editingRowIndex = null;
          this.showPickerInPreview = false;
        }
        return app.renderWorkspace();
      }
      case "resetRowStatDefault": {
        const idx = Number(target.dataset.index);
        this.rows = this.rows.map((r) =>
          r.index === idx
            ? { ...r, statOverrideMode: "default", customSourceUuid: "", customSourceName: "", customSourceLevel: null }
            : r
        );
        return app.renderWorkspace();
      }
      case "reapplyRules":
        this.rows = buildImporterPreview(
          this.imageFiles,
          this.rules,
          this._getExistingNamesLower(),
          this.rows.map((r) => ({ ...r, customEdited: false }))
        );
        return app.renderWorkspace();
      case "selectAll":
        this.rows = annotateImporterDuplicates(
          this.rows.map((r) => ({ ...r, included: true })),
          this._getExistingNamesLower()
        );
        return app.renderWorkspace();
      case "selectNone":
        this.rows = annotateImporterDuplicates(
          this.rows.map((r) => ({ ...r, included: false })),
          this._getExistingNamesLower()
        );
        return app.renderWorkspace();
      case "backToConfigure":
        this.stage = "configure";
        this.editingRowIndex = null;
        this.showPickerInPreview = false;
        return app.renderWorkspace();
      case "applyImport":
        return this._applyImport(app);
      case "cancelImport":
        this.abortController?.abort();
        return;
      case "handoffToStatMapper":
        return this._handoffToStatMapper(app);
      case "resetImporter":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.editingRowIndex = null;
        this.showPickerInPreview = false;
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _selectSource(uuid, app) {
    if (!uuid) return;
    const doc = await foundry.utils.fromUuid(uuid).catch(() => null);
    if (!doc) {
      ui.notifications.warn("Could not load selected source actor.");
      return;
    }
    const summary = buildSourceStatSummary(doc);

    if (this.editingRowIndex !== null) {
      const idx = this.editingRowIndex;
      this.rows = this.rows.map((r) =>
        r.index === idx
          ? {
              ...r,
              statOverrideMode: "custom",
              customSourceUuid: uuid,
              customSourceName: summary.name,
              customSourceLevel: summary.level
            }
          : r
      );
      this.editingRowIndex = null;
      this.showPickerInPreview = false;
    } else {
      this.defaultSourceUuid = uuid;
      this.defaultSourceSummary = summary;
      if (this.stage === "preview") {
        this.showPickerInPreview = false;
      }
    }

    await app.renderWorkspace();
  }

  async _handoffToStatMapper(app) {
    const statMapper = app?.controllers?.["stat-mapper"];
    if (!statMapper) return;
    const folderLabel = this.lastCreatedFolderName || "Imported NPCs";
    statMapper.configureForFolder(this.lastCreatedFolderId, {
      includeSubfolders: false,
      statusMessage: `Pre-targeted folder "${folderLabel}" from Mass Image-to-NPC.`
    });
    await app.selectTool("stat-mapper");
  }

  _browseFolder(app) {
    const FilePickerImpl = foundry.applications.apps.FilePicker.implementation;
    new FilePickerImpl({
      type: "folder",
      current: normalizeFoundryDataPath(this.folderPath),
      callback: (path) => {
        this.folderPath = path;
        app.renderWorkspace();
      }
    }).browse();
  }

  async _scanFolder(app) {
    const cleanPath = normalizeFoundryDataPath(this.folderPath);
    if (!cleanPath) {
      ui.notifications.warn("Provide or browse an image folder path first.");
      return;
    }
    this.folderPath = cleanPath;

    try {
      const FilePickerImpl = foundry.applications.apps.FilePicker.implementation;
      const result = await FilePickerImpl.browse("data", cleanPath);
      const images = filterImageFiles(result.files ?? []);
      if (images.length === 0) {
        ui.notifications.warn(`No supported images found in "${cleanPath}".`);
        return;
      }
      this.imageFiles = images;
      this.rows = buildImporterPreview(images, this.rules, this._getExistingNamesLower(), []);
      this.editingRowIndex = null;
      this.showPickerInPreview = false;
      this.stage = "preview";
      this.statusMessage = `Found ${images.length} image(s) in "${cleanPath}". Review and edit names below.`;
      await app.renderWorkspace();
    } catch (err) {
      logger.error("Failed browsing folder", err, { cleanPath });
      ui.notifications.error(`Could not browse "${cleanPath}". Check the path and permissions.`);
    }
  }

  async _applyImport(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const selected = this.rows.filter((r) => r.included);
    const limitCheck = checkBatchLimit(selected.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(
        limitCheck.reason === "limit"
          ? `Selected ${limitCheck.count} images exceeds batch limit (${limitCheck.limit}).`
          : "Include at least one image."
      );
      return;
    }
    if (selected.some((r) => r.invalidName)) {
      ui.notifications.warn("Fix blank actor names before creating NPCs.");
      return;
    }

    this.isBusy = true;
    this.abortController = new AbortController();
    await app.renderWorkspace();

    try {
      let actorFolder = this.existingFolderId ? game.folders.get(this.existingFolderId) : null;
      let createdFolderId = null;
      if (!actorFolder) {
        const name = this.newFolderName.trim();
        if (!name) {
          ui.notifications.warn("Select an existing Actor folder or enter a new folder name.");
          this.isBusy = false;
          this.abortController = null;
          return app.renderWorkspace();
        }
        actorFolder = await Folder.create({ name, type: "Actor", folder: null });
        createdFolderId = actorFolder.id;
        this.existingFolderId = actorFolder.id;
      }

      const scene = getReadyScene();

      // Resolve and cache unique source templates when optional stat mapping is enabled
      const resolvedPerRow = selected.map((row) =>
        resolveRowStatSource(row, {
          mapStatsEnabled: this.mapStatsOnImport,
          defaultSource: this.defaultSourceSummary
        })
      );

      const templateByUuid = new Map();
      const failedSourceUuids = new Set();
      if (this.mapStatsOnImport) {
        const uniqueUuids = [...new Set(resolvedPerRow.map((r) => r.uuid).filter(Boolean))];
        if (uniqueUuids.length) {
          app.updateLiveStatus(`Loading ${uniqueUuids.length} source template(s)...`);
          await Promise.all(
            uniqueUuids.map(async (uuid) => {
              const doc = await foundry.utils.fromUuid(uuid).catch(() => null);
              if (doc) templateByUuid.set(uuid, prepareSourceTemplate(doc));
              else failedSourceUuids.add(uuid);
            })
          );
        }
      }

      const actorPayloads = selected.map((row, idx) => {
        const resolved = resolvedPerRow[idx];
        const template = resolved.uuid ? templateByUuid.get(resolved.uuid) : null;
        return {
          name: row.name.trim(),
          type: template?.sourceObj?.type || "npc",
          img: row.img,
          folder: actorFolder.id,
          prototypeToken: {
            name: row.name.trim(),
            texture: { src: row.img },
            actorLink: this.actorLink
          }
        };
      });

      const createdActors = await Actor.createDocuments(actorPayloads);
      const ops = [];
      if (createdFolderId) {
        ops.push({ kind: "deleteFolderIfEmpty", folderId: createdFolderId, label: `Delete empty folder "${actorFolder.name}"` });
      }
      ops.push({
        kind: "deleteActors",
        ids: createdActors.map((a) => a.id),
        label: `Delete ${createdActors.length} created NPC(s)`
      });

      // Apply resolved stat templates onto newly created actors
      const statOutcomeByActorId = new Map();
      let mappedCount = 0;
      if (this.mapStatsOnImport) {
        const mapJobs = [];
        createdActors.forEach((actor, idx) => {
          const resolved = resolvedPerRow[idx];
          if (!resolved.isMapped) return;
          if (failedSourceUuids.has(resolved.uuid)) {
            statOutcomeByActorId.set(actor.id, {
              status: OUTCOME_STATUS.STALE,
              detail: `Created in "${actorFolder.name}", but source "${resolved.name}" could not be loaded`
            });
            return;
          }
          const template = templateByUuid.get(resolved.uuid);
          if (template) mapJobs.push({ actor, template, resolved });
        });

        if (mapJobs.length > 0) {
          const mapResults = await runBatch(
            mapJobs,
            async ({ actor, template, resolved }) => {
              await applySourceTemplateToActor(actor, template, {
                keepName: true,
                keepArt: true,
                actorLinkOverride: this.actorLink
              });
              return {
                status: OUTCOME_STATUS.APPLIED,
                detail: `Mapped "${resolved.name}"`
              };
            },
            {
              concurrency: 5,
              signal: this.abortController.signal,
              onProgress: (done, total) => app.updateLiveStatus(`Mapping stats ${done} / ${total}...`)
            }
          );

          for (const res of mapResults) {
            const { actor, resolved } = res.item;
            if (res.status === OUTCOME_STATUS.APPLIED) {
              mappedCount += 1;
              statOutcomeByActorId.set(actor.id, {
                status: OUTCOME_STATUS.APPLIED,
                mappedName: resolved.name
              });
            } else {
              statOutcomeByActorId.set(actor.id, {
                status: res.status,
                detail: `Created in "${actorFolder.name}", stat map ${res.status.toLowerCase()}: ${res.detail}`
              });
            }
          }
        }
      }

      // Place tokens after stat mapping so prototypeToken dimensions/vision/disposition reflect the template
      let placedCount = 0;
      if (this.placeTokens && scene && createdActors.length > 0) {
        const { positions } = computeImporterPlacement(
          createdActors.length,
          canvas.dimensions.sceneRect,
          canvas.grid.size
        );
        const tokenPayloads = await Promise.all(
          createdActors.map(async (actor, idx) => {
            const pos = positions[idx];
            const snapped = canvas.grid.getSnappedPoint
              ? canvas.grid.getSnappedPoint({ x: pos.x, y: pos.y }, { mode: CONST.GRID_SNAPPING_MODES.TOP_LEFT_VERTEX })
              : { x: pos.x, y: pos.y };
            const tokenDoc = await actor.getTokenDocument({ x: snapped.x, y: snapped.y });
            return tokenDoc.toObject();
          })
        );
        const createdTokens = await scene.createEmbeddedDocuments("Token", tokenPayloads);
        placedCount = createdTokens.length;
        ops.push({
          kind: "deleteTokens",
          sceneId: scene.id,
          ids: createdTokens.map((t) => t.id),
          label: `Remove ${placedCount} placed token(s)`
        });
      }

      this.lastCreatedFolderId = actorFolder.id;
      this.lastCreatedFolderName = actorFolder.name;

      this.outcomes = createdActors.map((a) => {
        const statInfo = statOutcomeByActorId.get(a.id);
        if (statInfo && statInfo.status !== OUTCOME_STATUS.APPLIED) {
          return { label: a.name, status: statInfo.status, detail: statInfo.detail };
        }
        const parts = [`Created in "${actorFolder.name}"`];
        if (statInfo?.mappedName) parts.push(`mapped "${statInfo.mappedName}"`);
        if (placedCount > 0) parts.push("placed on scene");
        return {
          label: a.name,
          status: OUTCOME_STATUS.APPLIED,
          detail: parts.join(" • ")
        };
      });

      const summaryParts = [`Created ${createdActors.length} NPC(s) in "${actorFolder.name}"`];
      if (mappedCount > 0) summaryParts.push(`mapped stats on ${mappedCount}`);
      if (placedCount > 0) summaryParts.push(`placed ${placedCount} token(s)`);
      this.statusMessage = `${summaryParts.join(", ")}.`;

      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: mappedCount > 0 ? "Mass Image-to-NPC + Stat Map" : "Mass Image-to-NPC Importer",
        summary: this.statusMessage,
        operations: ops
      });
      this.stage = "done";
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Mass import failed", err);
      ui.notifications.error("Mass import failed (see console).");
    } finally {
      this.isBusy = false;
      this.abortController = null;
      await app.renderAll();
    }
  }

  dispose() {
    this.abortController?.abort();
  }
}
