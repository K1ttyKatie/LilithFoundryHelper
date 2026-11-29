/**
 * Controller 2: Mass Image-to-NPC Importer (Thumbnail Grid, Inline Edit & Placement Preview)
 */
import { checkBatchLimit, getReadyScene, isAuthorizedGM } from "../../core/authority.mjs";
import { OUTCOME_STATUS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { buildFolderOptions } from "../../models/folder-utils.mjs";
import {
  annotateImporterDuplicates,
  buildImporterPreview,
  computeImporterPlacement,
  filterImageFiles,
  normalizeFoundryDataPath
} from "../../models/importer-model.mjs";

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
    this.imageFiles = [];
    this.rows = [];
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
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
      rows: this.rows,
      includedCount: includedRows.length,
      totalCount: this.rows.length,
      hasInvalid,
      duplicateCount,
      placement,
      outcomes: this.outcomes,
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

  async handleAction(action, _event, _target, app) {
    switch (action) {
      case "browseFolder":
        return this._browseFolder(app);
      case "scanFolder":
        return this._scanFolder(app);
      case "reapplyRules":
        this.rows = buildImporterPreview(this.imageFiles, this.rules, this._getExistingNamesLower(), []);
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
        return app.renderWorkspace();
      case "applyImport":
        return this._applyImport(app);
      case "resetImporter":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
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
    await app.renderWorkspace();

    try {
      let actorFolder = this.existingFolderId ? game.folders.get(this.existingFolderId) : null;
      let createdFolderId = null;
      if (!actorFolder) {
        const name = this.newFolderName.trim();
        if (!name) {
          ui.notifications.warn("Select an existing Actor folder or enter a new folder name.");
          this.isBusy = false;
          return app.renderWorkspace();
        }
        actorFolder = await Folder.create({ name, type: "Actor", folder: null });
        createdFolderId = actorFolder.id;
        this.existingFolderId = actorFolder.id;
      }

      const actorPayloads = selected.map((row) => ({
        name: row.name.trim(),
        type: "npc",
        img: row.img,
        folder: actorFolder.id,
        prototypeToken: {
          name: row.name.trim(),
          texture: { src: row.img },
          actorLink: this.actorLink
        }
      }));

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

      let placedCount = 0;
      const scene = getReadyScene();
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

      this.outcomes = createdActors.map((a) => ({
        label: a.name,
        status: OUTCOME_STATUS.APPLIED,
        detail: placedCount > 0 ? `Created in "${actorFolder.name}" + placed on scene` : `Created in "${actorFolder.name}"`
      }));
      this.statusMessage = `Created ${createdActors.length} NPC(s) in "${actorFolder.name}"${placedCount ? ` and placed ${placedCount} token(s)` : ""}.`;
      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: "Mass Image-to-NPC Importer",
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
      await app.renderAll();
    }
  }
}
