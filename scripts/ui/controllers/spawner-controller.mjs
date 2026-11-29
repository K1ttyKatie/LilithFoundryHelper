/**
 * Controller 6: Random Token Spawner (2D SVG Mini-Map Preview, Lock/Pin & Swap)
 */
import { checkBatchLimit, getReadyScene, isAuthorizedGM } from "../../core/authority.mjs";
import { OUTCOME_STATUS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { buildFolderOptions, collectFolderIds } from "../../models/folder-utils.mjs";
import {
  buildSpawnerPlan,
  computeSpawnerLayout,
  swapSpawnerSlot
} from "../../models/spawner-model.mjs";

export class SpawnerController {
  constructor() {
    this.id = "spawner";
    this.stage = "configure"; // configure | preview | done
    this.folderId = "";
    this.amount = 4;
    this.includeSubfolders = true;
    this.allowDuplicates = false;
    this.anchorMode = "scene-center"; // scene-center | viewport-center | selected-token
    this.pattern = "grid"; // grid | row | scatter
    this.spacingMultiplier = 1;

    this.actorPool = [];
    this.slots = [];
    this.layout = { placements: [], svgTokens: [], viewBox: "0 0 240 140" };
    this.warning = "";
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
  }

  _resolveAnchor(scene) {
    const rect = canvas.dimensions.sceneRect;
    if (this.anchorMode === "selected-token") {
      const sel = canvas.tokens?.controlled?.[0];
      if (sel) return { anchorX: sel.document.x, anchorY: sel.document.y };
    }
    if (this.anchorMode === "viewport-center" && canvas.stage?.pivot) {
      return { anchorX: canvas.stage.pivot.x, anchorY: canvas.stage.pivot.y };
    }
    return { anchorX: rect.x + rect.width / 2, anchorY: rect.y + rect.height / 2 };
  }

  _recomputeLayout() {
    const scene = getReadyScene();
    const { anchorX, anchorY } = scene ? this._resolveAnchor(scene) : { anchorX: 1000, anchorY: 1000 };
    const gridSize = scene ? canvas.grid.size : 100;
    this.layout = computeSpawnerLayout(this.slots, {
      anchorX,
      anchorY,
      gridSize,
      pattern: this.pattern,
      spacingMultiplier: this.spacingMultiplier
    });
  }

  getContext() {
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    if (!this.folderId && folders.length) this.folderId = folders[0].id;
    const hasScene = Boolean(getReadyScene());

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      hasScene,
      folders: folders.map((f) => ({ ...f, selected: f.id === this.folderId })),
      amount: this.amount,
      includeSubfolders: this.includeSubfolders,
      allowDuplicates: this.allowDuplicates,
      anchorMode: this.anchorMode,
      pattern: this.pattern,
      spacingMultiplier: this.spacingMultiplier,
      slots: this.slots.map((s) => ({
        ...s,
        displayNumber: s.slotIndex + 1,
        poolOptions: this.actorPool.map((a) => ({ id: a.id, name: a.name, selected: a.id === s.actorId }))
      })),
      layout: this.layout,
      warning: this.warning,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;
    if (field === "folderId") this.folderId = target.value;
    else if (field === "amount") this.amount = Math.max(1, Number(target.value) || 1);
    else if (field === "includeSubfolders") this.includeSubfolders = target.checked;
    else if (field === "allowDuplicates") this.allowDuplicates = target.checked;
    else if (field === "anchorMode") {
      this.anchorMode = target.value;
      if (this.stage === "preview") {
        this._recomputeLayout();
        app.renderWorkspace();
      }
    } else if (field === "pattern") {
      this.pattern = target.value;
      if (this.stage === "preview") {
        this._recomputeLayout();
        app.renderWorkspace();
      }
    } else if (field === "spacingMultiplier") {
      this.spacingMultiplier = Math.max(0.5, Number(target.value) || 1);
      if (this.stage === "preview") {
        this._recomputeLayout();
        app.renderWorkspace();
      }
    } else if (field === "swapSlot") {
      const slotIndex = Number(target.dataset.slotIndex);
      const actor = this.actorPool.find((a) => a.id === target.value);
      this.slots = swapSpawnerSlot(this.slots, slotIndex, actor);
      this._recomputeLayout();
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "generatePreview":
        return this._generatePreview(false, app);
      case "rerollUnlocked":
        return this._generatePreview(true, app);
      case "toggleLock": {
        const idx = Number(target.dataset.slotIndex);
        this.slots = this.slots.map((s) => (s.slotIndex === idx ? { ...s, locked: !s.locked } : s));
        this._recomputeLayout();
        return app.renderWorkspace();
      }
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "applySpawn":
        return this._applySpawn(app);
      case "resetSpawner":
        this.stage = "configure";
        this.slots = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _generatePreview(preserveLocks, app) {
    if (!getReadyScene()) {
      ui.notifications.warn("An active scene is required to spawn tokens.");
      return;
    }
    const allFolders = game.folders.filter((f) => f.type === "Actor");
    const folderIds = collectFolderIds(this.folderId, allFolders, this.includeSubfolders);
    const actors = game.actors.filter((a) => folderIds.has(a.folder?.id ?? a.folder));
    if (actors.length === 0) {
      ui.notifications.warn("The selected folder has no actors.");
      return;
    }

    this.actorPool = actors
      .map((a) => ({ id: a.id, name: a.name, img: a.img || "icons/svg/mystery-man.svg" }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const plan = buildSpawnerPlan(
      this.actorPool,
      { amount: this.amount, allowDuplicates: this.allowDuplicates },
      preserveLocks ? this.slots : []
    );
    this.slots = plan.slots;
    this.warning = plan.warning === "capped-to-pool"
      ? `Requested ${this.amount} unique actors, capped to ${this.actorPool.length} available.`
      : "";
    this._recomputeLayout();
    this.stage = "preview";
    this.statusMessage = `Ready to spawn ${this.slots.length} token(s). Lock, swap, or re-roll before placing.`;
    await app.renderWorkspace();
  }

  async _applySpawn(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const scene = getReadyScene();
    if (!scene) {
      ui.notifications.warn("Active scene is unavailable.");
      return;
    }
    const limitCheck = checkBatchLimit(this.layout.placements.length);
    if (!limitCheck.ok) {
      ui.notifications.warn("Generate at least one token placement before spawning.");
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const tokenPayloads = [];
      const outcomes = [];

      for (const p of this.layout.placements) {
        const actor = game.actors.get(p.actorId);
        if (!actor) {
          outcomes.push({ label: p.name, status: OUTCOME_STATUS.STALE, detail: "Actor no longer exists" });
          continue;
        }
        const snapped = canvas.grid.getSnappedPoint
          ? canvas.grid.getSnappedPoint({ x: p.x, y: p.y }, { mode: CONST.GRID_SNAPPING_MODES.TOP_LEFT_VERTEX })
          : { x: p.x, y: p.y };
        const tokenDoc = await actor.getTokenDocument({ x: snapped.x, y: snapped.y });
        tokenPayloads.push(tokenDoc.toObject());
        outcomes.push({ label: actor.name, status: OUTCOME_STATUS.APPLIED, detail: `Placed at (${snapped.x}, ${snapped.y})` });
      }

      if (tokenPayloads.length > 0) {
        const created = await scene.createEmbeddedDocuments("Token", tokenPayloads);
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "Random Token Spawner",
          summary: `Spawned ${created.length} token(s) on "${scene.name}"`,
          operations: [{
            kind: "deleteTokens",
            sceneId: scene.id,
            ids: created.map((t) => t.id),
            label: `Remove ${created.length} spawned token(s)`
          }]
        });
      }

      this.outcomes = outcomes;
      this.statusMessage = `Spawned ${tokenPayloads.length} token(s) on "${scene.name}".`;
      this.stage = "done";
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Token spawn failed", err);
      ui.notifications.error("Failed spawning tokens (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
