/**
 * Controller 10: Loose Root Document Sorter
 */
import { checkBatchLimit, isAuthorizedGM } from "../../core/authority.mjs";
import { OUTCOME_STATUS, SETTINGS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getSetting } from "../../core/settings.mjs";
import { buildFolderOptions } from "../../models/folder-utils.mjs";
import { buildRootSorterPreview, SORTABLE_DOC_TYPES } from "../../models/root-sorter-model.mjs";

export class RootSorterController {
  constructor() {
    this.id = "root-sorter";
    this.stage = "configure"; // configure | preview | done
    this.docType = "Actor";
    this.existingFolderId = "";
    this.newFolderName = "";
    this.rows = [];
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
  }

  _getCollectionAndClass(typeKey) {
    const meta = SORTABLE_DOC_TYPES.find((t) => t.key === typeKey);
    if (!meta) return { meta: null, collection: null, cls: null };
    return { meta, collection: game[meta.collectionName], cls: globalThis[meta.key] };
  }

  getContext() {
    if (!this.newFolderName) {
      this.newFolderName = getSetting(SETTINGS.DEFAULT_SORT_FOLDER, "temp sort");
    }
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === this.docType));
    const includedCount = this.rows.filter((r) => r.included).length;

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      docTypes: SORTABLE_DOC_TYPES.map((t) => ({ ...t, selected: t.key === this.docType })),
      folders: folders.map((f) => ({ ...f, selected: f.id === this.existingFolderId })),
      existingFolderId: this.existingFolderId,
      newFolderName: this.newFolderName,
      rows: this.rows,
      includedCount,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;
    if (field === "docType") {
      this.docType = target.value;
      this.existingFolderId = "";
      this.rows = [];
      this.stage = "configure";
      app.renderWorkspace();
    } else if (field === "existingFolderId") {
      this.existingFolderId = target.value;
      app.renderWorkspace();
    } else if (field === "newFolderName") {
      this.newFolderName = target.value;
    } else if (field === "rowIncluded") {
      const id = target.dataset.docId;
      this.rows = this.rows.map((r) => (r.id === id ? { ...r, included: target.checked } : r));
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, _target, app) {
    switch (action) {
      case "scanRoot":
        return this._scanRoot(app);
      case "selectAll":
        this.rows = this.rows.map((r) => ({ ...r, included: true }));
        return app.renderWorkspace();
      case "selectNone":
        this.rows = this.rows.map((r) => ({ ...r, included: false }));
        return app.renderWorkspace();
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "applySort":
        return this._applySort(app);
      case "resetSorter":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _scanRoot(app) {
    const { meta, collection } = this._getCollectionAndClass(this.docType);
    if (!collection) return;
    this.rows = buildRootSorterPreview(Array.from(collection.values()), []);
    if (this.rows.length === 0) {
      ui.notifications.info(`No loose ${meta.label} found in root directory.`);
      this.statusMessage = `Root ${meta.label} directory is already organized.`;
      return app.renderWorkspace();
    }
    this.stage = "preview";
    this.statusMessage = `Found ${this.rows.length} loose ${meta.label} in root.`;
    await app.renderWorkspace();
  }

  async _applySort(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const { meta, collection, cls } = this._getCollectionAndClass(this.docType);
    if (!collection || !cls) return;

    const active = this.rows.filter((r) => r.included);
    const limitCheck = checkBatchLimit(active.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(`Select 1 to ${limitCheck.limit} documents to move.`);
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      let folder = this.existingFolderId ? game.folders.get(this.existingFolderId) : null;
      let createdFolderId = null;
      if (!folder) {
        const name = this.newFolderName.trim();
        if (!name) {
          ui.notifications.warn("Select an existing folder or enter a new folder name.");
          this.isBusy = false;
          return app.renderWorkspace();
        }
        folder = game.folders.find((f) => f.name === name && f.type === this.docType);
        if (!folder) {
          folder = await Folder.create({ name, type: this.docType, folder: null });
          createdFolderId = folder.id;
        }
        this.existingFolderId = folder.id;
      }

      const updates = [];
      const rollbackUpdates = [];
      const outcomes = [];

      for (const row of active) {
        const live = collection.get(row.id);
        if (!live) {
          outcomes.push({ label: row.name, status: OUTCOME_STATUS.STALE, detail: "Document deleted" });
          continue;
        }
        if (live.folder) {
          outcomes.push({ label: row.name, status: OUTCOME_STATUS.STALE, detail: `Already moved to "${live.folder.name}"` });
          continue;
        }
        updates.push({ _id: live.id, folder: folder.id });
        rollbackUpdates.push({ _id: live.id, folder: null });
        outcomes.push({ label: row.name, status: OUTCOME_STATUS.APPLIED, detail: `Moved -> "${folder.name}"` });
      }

      if (updates.length > 0) {
        await cls.updateDocuments(updates);
        const ops = [];
        if (createdFolderId) ops.push({ kind: "deleteFolderIfEmpty", folderId: createdFolderId, label: `Delete empty folder "${folder.name}"` });
        ops.push({
          kind: "restoreDocumentFields",
          documentName: this.docType,
          updates: rollbackUpdates,
          label: `Move ${rollbackUpdates.length} ${meta.label} back to root`
        });
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "Loose Root Sorter",
          summary: `Moved ${updates.length} ${meta.label} into "${folder.name}"`,
          operations: ops
        });
      }

      this.outcomes = outcomes;
      this.statusMessage = `Moved ${updates.length} ${meta.label} into "${folder.name}".`;
      this.stage = "done";
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Root sorter failed", err);
      ui.notifications.error("Failed sorting root documents (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
