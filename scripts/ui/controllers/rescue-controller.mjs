/**
 * Controller 7: Broken Token Rescue (Search & Rescue with Manual Override Picker)
 */
import { checkBatchLimit, getReadyScene, isAuthorizedGM } from "../../core/authority.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import { OUTCOME_STATUS, SETTINGS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getSetting } from "../../core/settings.mjs";
import {
  getTokenSourceUuid,
  resolveRescueCandidate,
  searchManualRescueCandidates
} from "../../models/rescue-model.mjs";

export class RescueController {
  constructor() {
    this.id = "rescue";
    this.stage = "configure"; // configure | preview | done
    this.scanScope = "selected"; // selected | scene
    this.restoreFolderName = "";
    this.sceneId = null;
    this.rows = [];
    this.worldActors = [];
    this.compendiumEntries = [];
    this.pickingTokenId = null;
    this.pickerQuery = "";
    this.pickerResults = [];
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
  }

  getContext() {
    if (!this.restoreFolderName) {
      this.restoreFolderName = getSetting(SETTINGS.DEFAULT_RESCUE_FOLDER, "Restored Actors");
    }
    const scene = getReadyScene();
    const controlledCount = canvas.tokens?.controlled?.length ?? 0;
    const matchedCount = this.rows.filter((r) => r.included && r.match).length;
    const unmatchedCount = this.rows.filter((r) => !r.match).length;

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      hasScene: Boolean(scene),
      controlledCount,
      scanScope: this.scanScope,
      isSelectedScope: this.scanScope === "selected",
      restoreFolderName: this.restoreFolderName,
      rows: this.rows.map((r) => ({
        ...r,
        isPicking: r.tokenId === this.pickingTokenId
      })),
      matchedCount,
      unmatchedCount,
      pickingTokenId: this.pickingTokenId,
      pickerQuery: this.pickerQuery,
      pickerResults: this.pickerResults,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;
    if (field === "scanScope") {
      this.scanScope = target.value;
      app.renderWorkspace();
    } else if (field === "restoreFolderName") {
      this.restoreFolderName = target.value;
    } else if (field === "rowIncluded") {
      const id = target.dataset.tokenId;
      this.rows = this.rows.map((r) => (r.tokenId === id ? { ...r, included: target.checked } : r));
      app.renderWorkspace();
    } else if (field === "pickerQuery") {
      this.pickerQuery = target.value;
      this.pickerResults = searchManualRescueCandidates(
        this.pickerQuery,
        this.worldActors,
        this.compendiumEntries,
        20
      );
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "scanBroken":
        return this._scanBroken(app);
      case "openPicker": {
        this.pickingTokenId = target.dataset.tokenId;
        const row = this.rows.find((r) => r.tokenId === this.pickingTokenId);
        this.pickerQuery = row?.tokenName ?? "";
        this.pickerResults = searchManualRescueCandidates(
          this.pickerQuery,
          this.worldActors,
          this.compendiumEntries,
          20
        );
        return app.renderWorkspace();
      }
      case "closePicker":
        this.pickingTokenId = null;
        this.pickerQuery = "";
        this.pickerResults = [];
        return app.renderWorkspace();
      case "chooseManualMatch": {
        const uuid = target.dataset.uuid;
        const chosen = this.pickerResults.find((c) => c.uuid === uuid);
        if (chosen && this.pickingTokenId) {
          this.rows = this.rows.map((r) =>
            r.tokenId === this.pickingTokenId
              ? { ...r, status: "matched", strategy: "manual-override", confidence: "manual", match: chosen, included: true }
              : r
          );
        }
        this.pickingTokenId = null;
        this.pickerResults = [];
        return app.renderWorkspace();
      }
      case "backToConfigure":
        this.stage = "configure";
        this.pickingTokenId = null;
        return app.renderWorkspace();
      case "applyRescue":
        return this._applyRescue(app);
      case "resetRescue":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _scanBroken(app) {
    const scene = getReadyScene();
    if (!scene) {
      ui.notifications.warn("No active scene found.");
      return;
    }

    const tokenDocs = this.scanScope === "scene"
      ? Array.from(scene.tokens.values())
      : (canvas.tokens?.controlled ?? []).map((t) => t.document);

    if (tokenDocs.length === 0) {
      ui.notifications.warn(
        this.scanScope === "selected" ? "Select tokens on the canvas first." : "Active scene has no tokens."
      );
      return;
    }

    const broken = tokenDocs.filter((td) => !td.actor);
    if (broken.length === 0) {
      ui.notifications.info("No broken token references detected!");
      this.statusMessage = "All scanned tokens already have valid actor links.";
      return app.renderWorkspace();
    }

    this.isBusy = true;
    this.statusMessage = `Indexing compendiums to diagnose ${broken.length} broken token(s)...`;
    await app.renderWorkspace();

    try {
      this.sceneId = scene.id;
      this.worldActors = game.actors.map((a) => ({
        id: a.id,
        uuid: a.uuid,
        name: a.name,
        img: a.img || "icons/svg/mystery-man.svg",
        sourceUuid: a._stats?.compendiumSource || a.flags?.core?.sourceId || null
      }));
      this.compendiumEntries = await compendiumCache.getCompendiumNpcs();

      this.rows = broken.map((td) => {
        const sourceUuid = getTokenSourceUuid(td);
        const resolved = resolveRescueCandidate(
          { name: td.name, sourceUuid },
          this.worldActors,
          this.compendiumEntries
        );
        return {
          tokenId: td.id,
          tokenName: td.name,
          tokenImg: td.texture?.src || "icons/svg/mystery-man.svg",
          oldActorId: td.actorId ?? null,
          sourceUuid: sourceUuid || "",
          status: resolved.status,
          strategy: resolved.strategy,
          confidence: resolved.confidence,
          match: resolved.match,
          included: Boolean(resolved.match)
        };
      });

      this.stage = "preview";
      this.statusMessage = `Found ${this.rows.length} broken token(s). Review matches or pick replacements for unmatched tokens.`;
    } catch (err) {
      logger.error("Broken token scan failed", err);
      ui.notifications.error("Scan failed (see console).");
    } finally {
      this.isBusy = false;
      await app.renderWorkspace();
    }
  }

  async _applyRescue(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const scene = getReadyScene();
    if (!scene || scene.id !== this.sceneId) {
      ui.notifications.warn("Active scene changed since preview. Scan again.");
      this.stage = "configure";
      return app.renderWorkspace();
    }

    const toRepair = this.rows.filter((r) => r.included && r.match);
    const limitCheck = checkBatchLimit(toRepair.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(`Select 1 to ${limitCheck.limit} matched tokens to repair.`);
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const folderName = this.restoreFolderName.trim() || "Restored Actors";
      let restoreFolder = game.folders.find((f) => f.name === folderName && f.type === "Actor");
      let createdFolderId = null;
      const importedCache = new Map();
      const createdActorIds = [];
      const tokenUpdates = [];
      const tokenRollbackUpdates = [];
      const outcomes = [];

      for (const row of toRepair) {
        const liveToken = scene.tokens.get(row.tokenId);
        if (!liveToken) {
          outcomes.push({ label: row.tokenName, status: OUTCOME_STATUS.STALE, detail: "Token no longer on scene" });
          continue;
        }
        if (liveToken.actor) {
          outcomes.push({ label: row.tokenName, status: OUTCOME_STATUS.SKIPPED, detail: "Token already repaired" });
          continue;
        }

        let targetActorId = null;
        if (row.match.origin === "world") {
          const worldActor = game.actors.get(row.match.actorId);
          if (!worldActor) {
            outcomes.push({ label: row.tokenName, status: OUTCOME_STATUS.STALE, detail: "Target world actor missing" });
            continue;
          }
          targetActorId = worldActor.id;
        } else {
          if (importedCache.has(row.match.uuid)) {
            targetActorId = importedCache.get(row.match.uuid);
          } else {
            if (!restoreFolder) {
              restoreFolder = await Folder.create({ name: folderName, type: "Actor", folder: null, color: "#2A9D8F" });
              createdFolderId = restoreFolder.id;
            }
            const pack = game.packs.get(row.match.packCollection);
            if (!pack) {
              outcomes.push({ label: row.tokenName, status: OUTCOME_STATUS.FAILED, detail: "Compendium pack missing" });
              continue;
            }
            const imported = await game.actors.importFromCompendium(pack, row.match.entryId, { folder: restoreFolder.id });
            targetActorId = imported.id;
            importedCache.set(row.match.uuid, imported.id);
            createdActorIds.push(imported.id);
          }
        }

        tokenUpdates.push({ _id: liveToken.id, actorId: targetActorId });
        tokenRollbackUpdates.push({ _id: liveToken.id, actorId: row.oldActorId });
        outcomes.push({
          label: row.tokenName,
          status: OUTCOME_STATUS.APPLIED,
          detail: `Linked -> ${row.match.name} (${row.strategy})`
        });
      }

      if (tokenUpdates.length > 0) {
        await scene.updateEmbeddedDocuments("Token", tokenUpdates);
        const ops = [];
        if (createdFolderId) ops.push({ kind: "deleteFolderIfEmpty", folderId: createdFolderId, label: `Delete empty folder "${folderName}"` });
        if (createdActorIds.length) ops.push({ kind: "deleteActors", ids: createdActorIds, label: `Delete ${createdActorIds.length} restored actor(s)` });
        ops.push({ kind: "restoreSceneTokens", sceneId: scene.id, updates: tokenRollbackUpdates, label: `Revert ${tokenRollbackUpdates.length} token link(s)` });

        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "Broken Token Rescue",
          summary: `Repaired ${tokenUpdates.length} broken token(s) on "${scene.name}"`,
          operations: ops
        });
      }

      this.outcomes = outcomes;
      this.statusMessage = `Repaired ${tokenUpdates.length} of ${toRepair.length} broken token(s).`;
      this.stage = "done";
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Token rescue failed", err);
      ui.notifications.error("Token rescue failed (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
