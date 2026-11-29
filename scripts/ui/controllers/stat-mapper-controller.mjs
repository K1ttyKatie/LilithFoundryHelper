/**
 * Controller 3: PF2e Unified Stat Mapper
 */
import { checkBatchLimit, getReadyScene, isAuthorizedGM } from "../../core/authority.mjs";
import { runBatch, summarizeOutcomes } from "../../core/batch-runner.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import { OUTCOME_STATUS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { buildFolderOptions, collectFolderIds } from "../../models/folder-utils.mjs";
import {
  buildSourceStatSummary,
  planFolderStatMapTargets,
  planTokenStatMapTargets,
  sortItemsParentFirst
} from "../../models/stat-mapper-model.mjs";

export class StatMapperController {
  constructor() {
    this.id = "stat-mapper";
    this.stage = "configure"; // configure | preview | done
    this.targetMode = "tokens"; // tokens | folder
    this.sourceMode = "compendium"; // compendium | world
    this.folderId = "";
    this.includeSubfolders = true;
    this.updateBaseActor = true;
    this.keepName = true;
    this.keepArt = true;

    this.searchQuery = "";
    this.levelFilter = "all";
    this.sortMode = "name-asc";
    this.selectedSourceUuid = "";
    this.sourceSummary = null;

    this.compendiumEntries = [];
    this.compendiumLoaded = false;
    this.targetRows = [];
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
    this.abortController = null;
  }

  async ensureLoaded() {
    if (!this.compendiumLoaded) {
      this.compendiumEntries = await compendiumCache.getCompendiumNpcs();
      this.compendiumLoaded = true;
    }
  }

  _getWorldActors() {
    return game.actors
      .map((a) => ({
        uuid: a.uuid,
        id: a.id,
        name: a.name,
        img: a.img || "icons/svg/mystery-man.svg",
        level: Number(a.system?.details?.level?.value ?? 0),
        type: a.type,
        sourceLabel: a.folder ? `World / ${a.folder.name}` : "World (Root)"
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getContext() {
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    if (!this.folderId && folders.length) this.folderId = folders[0].id;
    const controlled = canvas.tokens?.controlled ?? [];
    const worldActors = this._getWorldActors();
    const pool = this.sourceMode === "world" ? worldActors : this.compendiumEntries;

    const uniqueLevels = [...new Set(pool.map((e) => e.level))].sort((a, b) => a - b);
    const q = this.searchQuery.trim().toLowerCase();
    const filtered = pool.filter((e) => {
      if (q && !e.name.toLowerCase().includes(q)) return false;
      if (this.levelFilter !== "all" && e.level !== Number(this.levelFilter)) return false;
      return true;
    });

    filtered.sort((a, b) => {
      if (this.sortMode === "name-desc") return b.name.localeCompare(a.name);
      if (this.sortMode === "level-asc") return a.level - b.level || a.name.localeCompare(b.name);
      if (this.sortMode === "level-desc") return b.level - a.level || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });

    const displayPool = filtered.slice(0, 120).map((e) => ({
      ...e,
      selected: e.uuid === this.selectedSourceUuid
    }));

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      targetMode: this.targetMode,
      isTokensMode: this.targetMode === "tokens",
      isFolderMode: this.targetMode === "folder",
      controlledCount: controlled.length,
      folders: folders.map((f) => ({ ...f, selected: f.id === this.folderId })),
      includeSubfolders: this.includeSubfolders,
      updateBaseActor: this.updateBaseActor,
      keepName: this.keepName,
      keepArt: this.keepArt,
      sourceMode: this.sourceMode,
      isCompendiumSource: this.sourceMode === "compendium",
      compendiumCount: this.compendiumEntries.length,
      worldCount: worldActors.length,
      searchQuery: this.searchQuery,
      levelFilter: this.levelFilter,
      levels: uniqueLevels.map((l) => ({ value: String(l), label: `Level ${l}`, selected: String(l) === String(this.levelFilter) })),
      sortMode: this.sortMode,
      displayPool,
      filteredCount: filtered.length,
      selectedSourceUuid: this.selectedSourceUuid,
      sourceSummary: this.sourceSummary,
      targetRows: this.targetRows,
      includedTargetCount: this.targetRows.filter((r) => r.included).length,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;
    if (field === "targetMode") {
      this.targetMode = target.value;
      app.renderWorkspace();
    } else if (field === "sourceMode") {
      this.sourceMode = target.value;
      this.selectedSourceUuid = "";
      this.sourceSummary = null;
      this.levelFilter = "all";
      app.renderWorkspace();
    } else if (field === "folderId") this.folderId = target.value;
    else if (field === "includeSubfolders") this.includeSubfolders = target.checked;
    else if (field === "updateBaseActor") this.updateBaseActor = target.checked;
    else if (field === "keepName") this.keepName = target.checked;
    else if (field === "keepArt") this.keepArt = target.checked;
    else if (field === "searchQuery") {
      this.searchQuery = target.value;
      app.renderWorkspace();
    } else if (field === "levelFilter") {
      this.levelFilter = target.value;
      app.renderWorkspace();
    } else if (field === "sortMode") {
      this.sortMode = target.value;
      app.renderWorkspace();
    } else if (field === "targetIncluded") {
      const key = target.dataset.key;
      this.targetRows = this.targetRows.map((r) => (r.key === key ? { ...r, included: target.checked } : r));
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "selectSource":
        return this._selectSource(target.dataset.uuid, app);
      case "buildPreview":
        return this._buildPreview(app);
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "applyStatMap":
        return this._applyStatMap(app);
      case "cancelBatch":
        this.abortController?.abort();
        return;
      case "resetStatMapper":
        this.stage = "configure";
        this.targetRows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _selectSource(uuid, app) {
    this.selectedSourceUuid = uuid;
    const doc = await foundry.utils.fromUuid(uuid).catch(() => null);
    this.sourceSummary = buildSourceStatSummary(doc);
    await app.renderWorkspace();
  }

  async _buildPreview(app) {
    if (!this.selectedSourceUuid) {
      ui.notifications.warn("Select a source actor first.");
      return;
    }
    const sourceActor = await foundry.utils.fromUuid(this.selectedSourceUuid).catch(() => null);
    if (!sourceActor) {
      ui.notifications.error("Could not load selected source actor.");
      return;
    }
    this.sourceSummary = buildSourceStatSummary(sourceActor);

    if (this.targetMode === "tokens") {
      const controlled = canvas.tokens?.controlled ?? [];
      if (controlled.length === 0) {
        ui.notifications.warn("Select at least one token on the canvas first.");
        return;
      }
      const tokenDescriptors = controlled.map((t) => {
        const base = game.actors.get(t.document.actorId);
        return {
          id: t.id,
          name: t.name,
          img: t.document.texture?.src || t.actor?.img,
          actorId: t.document.actorId,
          actorLink: t.document.actorLink,
          actor: t.actor,
          baseActorId: base?.id ?? null,
          baseActorName: base?.name ?? null,
          baseActorImg: base?.img ?? null
        };
      });
      this.targetRows = planTokenStatMapTargets(tokenDescriptors, sourceActor, {
        updateBaseActor: this.updateBaseActor,
        keepName: this.keepName,
        keepArt: this.keepArt
      });
    } else {
      const allFolders = game.folders.filter((f) => f.type === "Actor");
      const folderIds = collectFolderIds(this.folderId, allFolders, this.includeSubfolders);
      const actors = game.actors.filter((a) => folderIds.has(a.folder?.id ?? a.folder));
      if (actors.length === 0) {
        ui.notifications.warn("No actors found in the selected folder.");
        return;
      }
      this.targetRows = planFolderStatMapTargets(actors, sourceActor, {
        keepName: this.keepName,
        keepArt: this.keepArt
      });
    }

    this.stage = "preview";
    this.statusMessage = `Ready to map "${sourceActor.name}" onto ${this.targetRows.filter((r) => r.included).length} target(s).`;
    await app.renderWorkspace();
  }

  async _applyStatMap(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const included = this.targetRows.filter((r) => r.included);
    const limitCheck = checkBatchLimit(included.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(
        limitCheck.reason === "limit"
          ? `Target count (${limitCheck.count}) exceeds batch limit (${limitCheck.limit}).`
          : "Select at least one target to update."
      );
      return;
    }

    const sourceActor = await foundry.utils.fromUuid(this.selectedSourceUuid).catch(() => null);
    if (!sourceActor) {
      ui.notifications.error("Source actor could not be loaded.");
      return;
    }

    const sourceObj = sourceActor.toObject();
    const sortedSourceItems = sortItemsParentFirst(foundry.utils.deepClone(sourceObj.items ?? []));
    const sourceEffects = foundry.utils.deepClone(sourceObj.effects ?? []);
    const scene = getReadyScene();

    this.isBusy = true;
    this.abortController = new AbortController();
    await app.renderWorkspace();

    const rollbackOps = [];

    const applyToActor = async (targetActor, tokenDoc = null) => {
      rollbackOps.push({
        kind: "restoreFullActorSnapshot",
        actorUuid: targetActor.uuid,
        snapshot: targetActor.toObject(),
        label: `Restore "${targetActor.name}"`
      });

      const preservedName = this.keepName ? (tokenDoc?.name ?? targetActor.name) : sourceObj.name;
      const preservedImg = this.keepArt ? targetActor.img : sourceObj.img;
      const preservedTokenName = this.keepName
        ? (tokenDoc?.name ?? targetActor.prototypeToken?.name ?? targetActor.name)
        : (sourceObj.prototypeToken?.name || sourceObj.name);
      const preservedTokenTexture = this.keepArt
        ? foundry.utils.deepClone(tokenDoc?.texture ?? targetActor.prototypeToken?.texture)
        : foundry.utils.deepClone(sourceObj.prototypeToken?.texture);

      const existingItemIds = targetActor.items.map((i) => i.id);
      if (existingItemIds.length) await targetActor.deleteEmbeddedDocuments("Item", existingItemIds);
      const existingEffectIds = targetActor.effects.map((e) => e.id);
      if (existingEffectIds.length) await targetActor.deleteEmbeddedDocuments("ActiveEffect", existingEffectIds);

      const updateData = {
        type: sourceObj.type,
        name: preservedName,
        img: preservedImg,
        system: foundry.utils.deepClone(sourceObj.system)
      };

      if (!targetActor.isToken) {
        const clonedProto = foundry.utils.deepClone(sourceObj.prototypeToken);
        clonedProto.name = preservedTokenName;
        if (preservedTokenTexture) clonedProto.texture = preservedTokenTexture;
        clonedProto.actorLink = targetActor.prototypeToken.actorLink;
        updateData.prototypeToken = clonedProto;
      }

      await targetActor.update(updateData, { diff: false, recursive: false });

      if (sortedSourceItems.length) {
        await targetActor.createEmbeddedDocuments("Item", foundry.utils.deepClone(sortedSourceItems), { keepId: true });
      }
      if (sourceEffects.length) {
        await targetActor.createEmbeddedDocuments("ActiveEffect", foundry.utils.deepClone(sourceEffects), { keepId: true });
      }
    };

    const results = await runBatch(
      included,
      async (row) => {
        if (row.kind === "worldActor" || row.kind === "baseActor") {
          const actor = game.actors.get(row.actorId);
          if (!actor) return { status: OUTCOME_STATUS.STALE, detail: "Actor no longer exists" };
          await applyToActor(actor, null);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Mapped "${sourceActor.name}"` };
        }

        if (!scene) return { status: OUTCOME_STATUS.STALE, detail: "Active scene changed or unavailable" };
        const tokenDoc = scene.tokens.get(row.tokenId);
        if (!tokenDoc || !tokenDoc.actor) return { status: OUTCOME_STATUS.STALE, detail: "Token no longer exists" };

        if (row.willUnlink && tokenDoc.actorLink) {
          rollbackOps.push({
            kind: "restoreSceneTokens",
            sceneId: scene.id,
            updates: [{ _id: tokenDoc.id, actorLink: true, name: tokenDoc.name, "texture.src": tokenDoc.texture?.src }],
            label: `Restore token link for "${tokenDoc.name}"`
          });
          await tokenDoc.update({ actorLink: false });
        }

        if (!this.keepName || !this.keepArt) {
          const tUpd = {};
          if (!this.keepName) tUpd.name = sourceObj.prototypeToken?.name || sourceObj.name;
          if (!this.keepArt && sourceObj.prototypeToken?.texture?.src) {
            tUpd["texture.src"] = sourceObj.prototypeToken.texture.src;
          }
          if (Object.keys(tUpd).length) await tokenDoc.update(tUpd);
        }

        await applyToActor(tokenDoc.actor, tokenDoc);
        return { status: OUTCOME_STATUS.APPLIED, detail: `Mapped "${sourceActor.name}" onto token` };
      },
      {
        concurrency: 5,
        signal: this.abortController.signal,
        onProgress: (done, total) => app.updateLiveStatus(`Mapping ${done} / ${total}...`)
      }
    );

    const summary = summarizeOutcomes(results);
    this.outcomes = results.map((r) => ({ label: r.item.name, status: r.status, detail: r.detail }));
    this.statusMessage = `Mapped "${sourceActor.name}" to ${summary.applied} of ${summary.total} target(s).`;

    if (rollbackOps.length) {
      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: "PF2e Unified Stat Mapper",
        summary: this.statusMessage,
        operations: rollbackOps
      });
    }

    this.isBusy = false;
    this.abortController = null;
    this.stage = "done";
    ui.notifications.info(this.statusMessage);
    await app.renderAll();
  }

  dispose() {
    this.abortController?.abort();
  }
}
