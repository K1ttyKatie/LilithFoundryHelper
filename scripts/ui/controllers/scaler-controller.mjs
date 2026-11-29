/**
 * Controller 4: PF2e NPC Level Scaler (GM Core Rules with Re-roll, Lock/Pin & Manual Override)
 */
import { checkBatchLimit, isAuthorizedGM } from "../../core/authority.mjs";
import { runBatch, summarizeOutcomes } from "../../core/batch-runner.mjs";
import { OUTCOME_STATUS, SETTINGS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getSetting } from "../../core/settings.mjs";
import { buildFolderOptions, collectFolderIds, randomInt } from "../../models/folder-utils.mjs";
import {
  buildScaledItemUpdates,
  buildScalerPlan,
  clampNpcLevel,
  computeNpcScaleProjection,
  updateScalerRowLevel
} from "../../models/scaler-model.mjs";

export class ScalerController {
  constructor() {
    this.id = "scaler";
    this.stage = "configure"; // configure | preview | done
    this.folderId = "";
    this.mode = "delta"; // delta | absolute
    this.minVal = -1;
    this.maxVal = 3;
    this.includeSubfolders = true;
    this.stripAdjustment = true;
    this.syncSceneTokens = true;
    this.whisperSummary = true;
    this.actorSnapshots = new Map();
    this.rows = [];
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
    this.abortController = null;
  }

  _buildSnapshot(actor) {
    let unlinkedTokenCount = 0;
    for (const scene of game.scenes) {
      unlinkedTokenCount += scene.tokens.filter((t) => t.actorId === actor.id && !t.actorLink && t.actor).length;
    }
    return {
      id: actor.id,
      name: actor.name,
      img: actor.img || "icons/svg/mystery-man.svg",
      adjustment: actor._source?.system?.attributes?.adjustment ?? actor.system?.attributes?.adjustment ?? null,
      sourceSystem: foundry.utils.deepClone(actor._source?.system ?? actor.system),
      unlinkedTokenCount
    };
  }

  getContext() {
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    if (!this.folderId && folders.length) this.folderId = folders[0].id;

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      folders: folders.map((f) => ({ ...f, selected: f.id === this.folderId })),
      mode: this.mode,
      isDelta: this.mode === "delta",
      minVal: this.minVal,
      maxVal: this.maxVal,
      includeSubfolders: this.includeSubfolders,
      stripAdjustment: this.stripAdjustment,
      syncSceneTokens: this.syncSceneTokens,
      whisperSummary: this.whisperSummary,
      rows: this.rows,
      includedCount: this.rows.filter((r) => r.included && r.changed).length,
      lockedCount: this.rows.filter((r) => r.locked).length,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;
    if (field === "folderId") this.folderId = target.value;
    else if (field === "mode") {
      this.mode = target.value;
      app.renderWorkspace();
    } else if (field === "minVal") this.minVal = Number(target.value);
    else if (field === "maxVal") this.maxVal = Number(target.value);
    else if (field === "includeSubfolders") this.includeSubfolders = target.checked;
    else if (field === "stripAdjustment") this.stripAdjustment = target.checked;
    else if (field === "syncSceneTokens") this.syncSceneTokens = target.checked;
    else if (field === "whisperSummary") this.whisperSummary = target.checked;
    else if (field === "rowIncluded") {
      const id = target.dataset.actorId;
      this.rows = this.rows.map((r) => (r.actorId === id ? { ...r, included: target.checked } : r));
      app.renderWorkspace();
    } else if (field === "rowTargetLevel") {
      const id = target.dataset.actorId;
      const snap = this.actorSnapshots.get(id);
      if (snap) {
        this.rows = updateScalerRowLevel(this.rows, snap, id, Number(target.value));
        app.renderWorkspace();
      }
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "generatePreview":
        return this._generatePreview(false, app);
      case "rerollAll":
        return this._generatePreview(true, app);
      case "toggleLock": {
        const id = target.dataset.actorId;
        this.rows = this.rows.map((r) => (r.actorId === id ? { ...r, locked: !r.locked } : r));
        return app.renderWorkspace();
      }
      case "rerollSingle": {
        const id = target.dataset.actorId;
        const snap = this.actorSnapshots.get(id);
        if (!snap) return;
        const oldLvl = clampNpcLevel(snap.sourceSystem?.details?.level?.value ?? 1);
        const raw = this.mode === "delta"
          ? oldLvl + randomInt(this.minVal, this.maxVal)
          : randomInt(this.minVal, this.maxVal);
        this.rows = updateScalerRowLevel(this.rows, snap, id, clampNpcLevel(raw));
        return app.renderWorkspace();
      }
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "applyScale":
        return this._applyScale(app);
      case "cancelBatch":
        this.abortController?.abort();
        return;
      case "resetScaler":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _generatePreview(preserveLocks, app) {
    const allFolders = game.folders.filter((f) => f.type === "Actor");
    const folderIds = collectFolderIds(this.folderId, allFolders, this.includeSubfolders);
    const actors = game.actors.filter((a) => a.type === "npc" && folderIds.has(a.folder?.id ?? a.folder));
    if (actors.length === 0) {
      ui.notifications.warn("No NPC actors found in the selected folder.");
      return;
    }

    this.whisperSummary = getSetting(SETTINGS.WHISPER_SCALER_SUMMARY, true);
    this.actorSnapshots = new Map(actors.map((a) => [a.id, this._buildSnapshot(a)]));
    const snaps = [...this.actorSnapshots.values()];
    this.rows = buildScalerPlan(
      snaps,
      { mode: this.mode, minVal: this.minVal, maxVal: this.maxVal },
      preserveLocks ? this.rows : []
    );
    this.stage = "preview";
    this.statusMessage = `Planned scaling for ${this.rows.length} NPC(s). Lock, re-roll, or override levels before applying.`;
    await app.renderWorkspace();
  }

  async _applyScale(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const activeRows = this.rows.filter((r) => r.included && r.changed);
    const limitCheck = checkBatchLimit(activeRows.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(
        limitCheck.reason === "limit"
          ? `NPC count (${limitCheck.count}) exceeds batch limit (${limitCheck.limit}).`
          : "No changed NPCs selected to scale."
      );
      return;
    }

    this.isBusy = true;
    this.abortController = new AbortController();
    await app.renderWorkspace();

    const rollbackOps = [];
    const summaryRows = [];

    const results = await runBatch(
      activeRows,
      async (row) => {
        const actor = game.actors.get(row.actorId);
        if (!actor) return { status: OUTCOME_STATUS.STALE, detail: "Actor no longer exists" };

        const liveLvl = clampNpcLevel(actor._source?.system?.details?.level?.value ?? actor.system?.details?.level?.value ?? 1);
        if (liveLvl !== row.oldLvl) {
          return { status: OUTCOME_STATUS.STALE, detail: `Level changed since preview (now ${liveLvl})` };
        }

        rollbackOps.push({
          kind: "restoreFullActorSnapshot",
          actorUuid: actor.uuid,
          snapshot: actor.toObject(),
          label: `Restore "${actor.name}" (Lvl ${row.oldLvl})`
        });

        const currentAdj = actor._source?.system?.attributes?.adjustment ?? actor.system?.attributes?.adjustment;
        if (this.stripAdjustment && currentAdj) {
          if (typeof actor.applyAdjustment === "function") await actor.applyAdjustment(null);
          else await actor.update({ "system.attributes.adjustment": null });
        }

        const freshSnap = this._buildSnapshot(actor);
        const proj = computeNpcScaleProjection(freshSnap, row.newLvl);
        await actor.update(proj.actorUpdate);

        const itemUpdates = buildScaledItemUpdates(actor.items, proj.oldLvl, proj.newLvl, proj.deltas);
        if (itemUpdates.length) await actor.updateEmbeddedDocuments("Item", itemUpdates);

        if (this.syncSceneTokens) {
          for (const scene of game.scenes) {
            const matching = scene.tokens.filter((t) => t.actorId === actor.id && !t.actorLink && t.actor);
            for (const tokenDoc of matching) {
              rollbackOps.push({
                kind: "restoreFullActorSnapshot",
                actorUuid: tokenDoc.actor.uuid,
                snapshot: tokenDoc.actor.toObject(),
                label: `Restore unlinked token "${tokenDoc.name}"`
              });
              await tokenDoc.actor.update(proj.actorUpdate);
              const tItems = buildScaledItemUpdates(tokenDoc.actor.items, proj.oldLvl, proj.newLvl, proj.deltas);
              if (tItems.length) await tokenDoc.actor.updateEmbeddedDocuments("Item", tItems);
            }
          }
        }

        summaryRows.push({ name: actor.name, oldLvl: proj.oldLvl, newLvl: proj.newLvl, newMaxHp: proj.newMaxHp });
        return { status: OUTCOME_STATUS.APPLIED, detail: `Lvl ${proj.oldLvl} -> ${proj.newLvl} (${proj.newMaxHp} HP)` };
      },
      {
        concurrency: 3,
        signal: this.abortController.signal,
        onProgress: (done, total) => app.updateLiveStatus(`Scaling ${done} / ${total}...`)
      }
    );

    const summary = summarizeOutcomes(results);
    this.outcomes = results.map((r) => ({ label: r.item.name, status: r.status, detail: r.detail }));
    this.statusMessage = `Scaled ${summary.applied} of ${summary.total} NPC(s).`;

    if (rollbackOps.length) {
      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: "PF2e NPC Level Scaler",
        summary: this.statusMessage,
        operations: rollbackOps
      });
    }

    if (this.whisperSummary && summaryRows.length > 0) {
      const rowsHtml = summaryRows
        .map(
          (r) =>
            `<tr><td>${foundry.utils.escapeHTML(r.name)}</td><td style="text-align:center;">${r.oldLvl} → <b>${r.newLvl}</b></td><td style="text-align:right;">${r.newMaxHp} HP</td></tr>`
        )
        .join("");
      await ChatMessage.create({
        whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
        content: `<h4>Lilith Helper | NPC Level Scaler (${summaryRows.length} NPCs)</h4><table style="width:100%;font-size:12px;"><thead><tr><th style="text-align:left;">NPC</th><th>Level</th><th style="text-align:right;">HP</th></tr></thead><tbody>${rowsHtml}</tbody></table>`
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
