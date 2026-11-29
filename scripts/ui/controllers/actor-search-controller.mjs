/**
 * Controller 1: Compendium Actor Search & Batch Import
 */
import { canModifyDocument, checkBatchLimit, isAuthorizedGM } from "../../core/authority.mjs";
import { runBatch, summarizeOutcomes } from "../../core/batch-runner.mjs";
import { OUTCOME_STATUS, SETTINGS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getSetting } from "../../core/settings.mjs";
import {
  annotateExistingInFolder,
  filterAndSortActorResults,
  matchesDeepActor,
  matchesIndexEntry
} from "../../models/actor-search-model.mjs";
import { buildFolderOptions } from "../../models/folder-utils.mjs";

export class ActorSearchController {
  constructor() {
    this.id = "actor-search";
    this.query = "";
    this.deepSearch = false;
    this.minLevel = "";
    this.maxLevel = "";
    this.sortBy = "level-asc";
    this.selectedPacks = null; // null => all Actor packs selected initially
    this.targetFolderId = "";
    this.newFolderName = "";
    this.isSearching = false;
    this.isImporting = false;
    this.abortController = null;
    this.statusMessage = "";
    this.results = [];
    this.selectedUuids = new Set();
    this.outcomes = [];
  }

  _getActorPacks() {
    return game.packs
      .filter((p) => p.documentName === "Actor")
      .map((p) => ({
        collection: p.collection,
        title: p.title || p.metadata.label
      }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  getContext() {
    const packs = this._getActorPacks();
    if (!this.selectedPacks) {
      this.selectedPacks = new Set(packs.map((p) => p.collection));
    }

    const defaultFolderName = getSetting(SETTINGS.DEFAULT_SEARCH_FOLDER, "Pending");
    if (!this.newFolderName && !this.targetFolderId) {
      const existing = game.folders.find((f) => f.type === "Actor" && f.name === defaultFolderName);
      if (existing) this.targetFolderId = existing.id;
      else this.newFolderName = defaultFolderName;
    }

    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    const displayResults = this.results.slice(0, 200).map((r) => ({
      ...r,
      selected: this.selectedUuids.has(r.uuid),
      levelLabel: r.level !== null ? `Lvl ${r.level}` : "N/A"
    }));

    return {
      query: this.query,
      deepSearch: this.deepSearch,
      minLevel: this.minLevel,
      maxLevel: this.maxLevel,
      sortBy: this.sortBy,
      packs: packs.map((p) => ({ ...p, checked: this.selectedPacks.has(p.collection) })),
      packCount: packs.length,
      folders: folders.map((f) => ({ ...f, selected: f.id === this.targetFolderId })),
      targetFolderId: this.targetFolderId,
      newFolderName: this.newFolderName,
      isSearching: this.isSearching,
      isImporting: this.isImporting,
      statusMessage: this.statusMessage,
      results: displayResults,
      totalResults: this.results.length,
      capped: this.results.length > 200,
      selectedCount: this.selectedUuids.size,
      outcomes: this.outcomes
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;
    if (field === "query") this.query = target.value;
    else if (field === "deepSearch") this.deepSearch = target.checked;
    else if (field === "minLevel") this.minLevel = target.value;
    else if (field === "maxLevel") this.maxLevel = target.value;
    else if (field === "sortBy") {
      this.sortBy = target.value;
      if (this.results.length) {
        this.results = filterAndSortActorResults(this.results, {
          minLevel: this.minLevel === "" ? null : Number(this.minLevel),
          maxLevel: this.maxLevel === "" ? null : Number(this.maxLevel),
          sortBy: this.sortBy
        });
        app.renderWorkspace();
      }
    } else if (field === "packId") {
      if (target.checked) this.selectedPacks.add(target.value);
      else this.selectedPacks.delete(target.value);
    } else if (field === "targetFolderId") {
      this.targetFolderId = target.value;
      app.renderWorkspace();
    } else if (field === "newFolderName") {
      this.newFolderName = target.value;
    } else if (field === "selectResult") {
      const uuid = target.dataset.uuid;
      if (target.checked) this.selectedUuids.add(uuid);
      else this.selectedUuids.delete(uuid);
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "selectAllPacks":
        this.selectedPacks = new Set(this._getActorPacks().map((p) => p.collection));
        return app.renderWorkspace();
      case "selectNoPacks":
        this.selectedPacks = new Set();
        return app.renderWorkspace();
      case "runSearch":
        return this._runSearch(app);
      case "cancelSearch":
        this.abortController?.abort();
        return;
      case "selectAllResults":
        for (const r of this.results.slice(0, 200)) this.selectedUuids.add(r.uuid);
        return app.renderWorkspace();
      case "selectNoResults":
        this.selectedUuids.clear();
        return app.renderWorkspace();
      case "openSheet": {
        const doc = await foundry.utils.fromUuid(target.dataset.uuid);
        doc?.sheet?.render({ force: true });
        return;
      }
      case "importSingle":
        return this._importUuids([target.dataset.uuid], app);
      case "importSelected":
        return this._importUuids([...this.selectedUuids], app);
    }
  }

  async _runSearch(app) {
    if (this.isSearching) return;
    const queryLower = this.query.trim().toLowerCase();
    if (!queryLower) {
      ui.notifications.warn("Enter a search term first.");
      return;
    }
    const collections = [...(this.selectedPacks ?? [])];
    if (collections.length === 0) {
      ui.notifications.warn("Select at least one Actor compendium pack.");
      return;
    }

    this.isSearching = true;
    this.outcomes = [];
    this.selectedUuids.clear();
    this.statusMessage = `Indexing ${collections.length} pack(s)...`;
    this.abortController = new AbortController();
    const { signal } = this.abortController;
    await app.renderWorkspace();

    try {
      const packs = game.packs.filter((p) => collections.includes(p.collection));
      const packData = await Promise.all(
        packs.map(async (pack) => {
          if (signal.aborted) return null;
          const index = await pack.getIndex({
            fields: ["img", "system.details.level.value", "system.traits.value"]
          });
          return { pack, index };
        })
      );
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");

      const hits = [];
      const deepQueue = [];
      for (const item of packData) {
        if (!item) continue;
        const { pack, index } = item;
        const candidates = [];
        for (const idx of index) {
          const entry = {
            uuid: idx.uuid || `Compendium.${pack.collection}.Actor.${idx._id}`,
            name: idx.name,
            level: Number.isFinite(Number(idx.system?.details?.level?.value))
              ? Number(idx.system.details.level.value)
              : null,
            traits: Array.isArray(idx.system?.traits?.value) ? idx.system.traits.value : [],
            pack: pack.title || pack.metadata.label,
            img: idx.img || "icons/svg/mystery-man.svg"
          };
          if (matchesIndexEntry(entry, queryLower)) hits.push(entry);
          else if (this.deepSearch) candidates.push(idx._id);
        }
        if (candidates.length) deepQueue.push({ pack, ids: candidates });
      }

      if (this.deepSearch && deepQueue.length > 0) {
        let processed = 0;
        const total = deepQueue.reduce((acc, q) => acc + q.ids.length, 0);
        const BATCH_SIZE = 50;

        for (const { pack, ids } of deepQueue) {
          if (signal.aborted) break;
          for (let i = 0; i < ids.length; i += BATCH_SIZE) {
            if (signal.aborted) break;
            const chunk = ids.slice(i, i + BATCH_SIZE);
            const pct = Math.round((processed / total) * 100);
            this.statusMessage = `Deep Searching: ${pct}% (${pack.title || pack.metadata.label})...`;
            app.updateLiveStatus(this.statusMessage);

            const docs = await pack.getDocuments({ _id__in: chunk });
            for (const doc of docs) {
              if (matchesDeepActor(doc, queryLower)) {
                const rawLvl = doc.system?.details?.level?.value;
                hits.push({
                  uuid: doc.uuid,
                  name: doc.name,
                  level: Number.isFinite(Number(rawLvl)) ? Number(rawLvl) : null,
                  traits: Array.isArray(doc.system?.traits?.value) ? doc.system.traits.value : [],
                  pack: pack.title || pack.metadata.label,
                  img: doc.img || "icons/svg/mystery-man.svg"
                });
              }
            }
            processed += chunk.length;
            await new Promise((r) => setTimeout(r, 0));
          }
        }
      }

      if (signal.aborted) throw new DOMException("Aborted", "AbortError");

      const sorted = filterAndSortActorResults(hits, {
        minLevel: this.minLevel === "" ? null : Number(this.minLevel),
        maxLevel: this.maxLevel === "" ? null : Number(this.maxLevel),
        sortBy: this.sortBy
      });
      const existingNames = new Set(
        game.actors
          .filter((a) => !this.targetFolderId || (a.folder?.id ?? a.folder) === this.targetFolderId)
          .map((a) => a.name)
      );
      this.results = annotateExistingInFolder(sorted, existingNames);
      this.statusMessage = `Found ${this.results.length} actor(s).`;
    } catch (err) {
      if (err?.name === "AbortError") {
        this.statusMessage = "Search cancelled.";
      } else {
        logger.error("Actor search failed", err);
        this.statusMessage = "Search failed (check console).";
        ui.notifications.error("Actor search encountered an error.");
      }
    } finally {
      this.isSearching = false;
      this.abortController = null;
      await app.renderWorkspace();
    }
  }

  async _importUuids(uuids, app) {
    if (this.isImporting || !isAuthorizedGM()) return;
    const valid = uuids.filter(Boolean);
    const limitCheck = checkBatchLimit(valid.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(
        limitCheck.reason === "limit"
          ? `Selection (${limitCheck.count}) exceeds batch limit (${limitCheck.limit}).`
          : "Select at least one actor to import."
      );
      return;
    }

    let folder = this.targetFolderId ? game.folders.get(this.targetFolderId) : null;
    let createdFolderId = null;
    if (!folder) {
      const name = this.newFolderName.trim() || getSetting(SETTINGS.DEFAULT_SEARCH_FOLDER, "Pending");
      folder = game.folders.find((f) => f.type === "Actor" && f.name === name);
      if (!folder) {
        folder = await Folder.create({ name, type: "Actor", folder: null, color: "#9b1c1c" });
        createdFolderId = folder.id;
      }
      this.targetFolderId = folder.id;
    }

    this.isImporting = true;
    this.statusMessage = `Importing ${valid.length} actor(s)...`;
    await app.renderWorkspace();

    const createdActorIds = [];
    const results = await runBatch(
      valid,
      async (uuid) => {
        const doc = await foundry.utils.fromUuid(uuid);
        if (!doc) return { status: OUTCOME_STATUS.STALE, detail: "Source document not found" };
        const pack = game.packs.get(doc.pack);
        if (!pack) return { status: OUTCOME_STATUS.FAILED, detail: "Compendium pack unavailable" };
        if (!canModifyDocument(folder, "update") && !isAuthorizedGM()) {
          return { status: OUTCOME_STATUS.DENIED, detail: "Permission denied" };
        }
        const imported = await game.actors.importFromCompendium(pack, doc.id, { folder: folder.id });
        createdActorIds.push(imported.id);
        return { status: OUTCOME_STATUS.APPLIED, detail: `Imported "${imported.name}" -> ${folder.name}` };
      },
      {
        concurrency: 4,
        onProgress: (done, total) => app.updateLiveStatus(`Imported ${done} / ${total}...`)
      }
    );

    this.outcomes = results.map((r) => ({ label: r.item, status: r.status, detail: r.detail }));
    const summary = summarizeOutcomes(results);
    this.statusMessage = `Imported ${summary.applied} of ${summary.total} actor(s) to "${folder.name}".`;

    if (createdActorIds.length > 0) {
      const ops = [{ kind: "deleteActors", ids: createdActorIds, label: `Delete ${createdActorIds.length} imported actor(s)` }];
      if (createdFolderId) ops.unshift({ kind: "deleteFolderIfEmpty", folderId: createdFolderId, label: `Delete empty folder "${folder.name}"` });
      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: "Compendium Actor Search",
        summary: this.statusMessage,
        operations: ops
      });
    }

    this.isImporting = false;
    this.selectedUuids.clear();
    ui.notifications.info(this.statusMessage);
    await app.renderAll();
  }

  dispose() {
    this.abortController?.abort();
  }
}
