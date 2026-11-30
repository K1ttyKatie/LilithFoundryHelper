/**
 * In-session Snapshot & Rollback Store.
 * Captures pre-mutation snapshots per run, enforces a bounded ring buffer,
 * executes safe 1-click Undo with conflict/missing detection, and supports JSON backup export.
 */
import { OUTCOME_STATUS } from "./constants.mjs";
import { logger } from "./logger.mjs";

const MAX_ENTRIES = 25;

export class RollbackStore {
  constructor(maxEntries = MAX_ENTRIES) {
    this.maxEntries = maxEntries;
    this.entries = [];
  }

  /**
   * Record a completed mutating run.
   * @param {object} entry
   * @param {string} entry.runId
   * @param {string} entry.toolId
   * @param {string} entry.toolTitle
   * @param {string} entry.summary
   * @param {Array<object>} entry.operations
   */
  record(entry) {
    const normalized = {
      runId: entry.runId,
      toolId: entry.toolId,
      toolTitle: entry.toolTitle,
      summary: entry.summary,
      timestamp: entry.timestamp ?? new Date().toISOString(),
      status: "applied",
      rollbackResults: [],
      operations: Array.isArray(entry.operations) ? entry.operations : []
    };
    this.entries.unshift(normalized);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
    return normalized;
  }

  list() {
    return this.entries.map((e) => ({
      ...e,
      canUndo: e.status === "applied" && e.operations.length > 0,
      operationCount: e.operations.length
    }));
  }

  get(runId) {
    return this.entries.find((e) => e.runId === runId) ?? null;
  }

  clear() {
    this.entries = [];
  }

  /**
   * Execute rollback for a recorded run using an injectable adapter (for both Foundry runtime and unit tests).
   */
  async undo(runId, adapter = createFoundryRollbackAdapter()) {
    const entry = this.get(runId);
    if (!entry) throw new Error("Rollback entry not found.");
    if (entry.status === "rolled-back") throw new Error("Run has already been rolled back.");

    const results = [];
    // Execute operations in reverse order so created dependents are removed before parents
    const reversed = [...entry.operations].reverse();

    for (const op of reversed) {
      try {
        const res = await adapter.execute(op);
        results.push({ label: op.label || op.kind, ...res });
      } catch (err) {
        logger.error("Rollback operation failed", err, { runId, kind: op.kind });
        results.push({
          label: op.label || op.kind,
          status: OUTCOME_STATUS.FAILED,
          detail: err?.message ?? "Rollback error"
        });
      }
    }

    const allApplied = results.every(
      (r) => r.status === OUTCOME_STATUS.APPLIED || r.status === OUTCOME_STATUS.SKIPPED
    );
    entry.status = allApplied ? "rolled-back" : "partial";
    entry.rollbackResults = results;
    return entry;
  }
}

/**
 * Default Foundry VTT v14 rollback executor.
 */
export function createFoundryRollbackAdapter() {
  return {
    async execute(op) {
      switch (op.kind) {
        case "deleteActors": {
          const existing = op.ids.filter((id) => game.actors.has(id));
          if (!existing.length) return { status: OUTCOME_STATUS.SKIPPED, detail: "Actors already removed" };
          await Actor.deleteDocuments(existing);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Deleted ${existing.length} actor(s)` };
        }

        case "deleteItems": {
          const existing = (op.ids ?? []).filter((id) => game.items?.has(id));
          if (!existing.length) return { status: OUTCOME_STATUS.SKIPPED, detail: "World item(s) already removed" };
          await Item.deleteDocuments(existing);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Deleted ${existing.length} world item(s)` };
        }

        case "deleteTokens": {
          const scene = game.scenes.get(op.sceneId);
          if (!scene) return { status: OUTCOME_STATUS.STALE, detail: "Scene no longer exists" };
          const existing = op.ids.filter((id) => scene.tokens.has(id));
          if (!existing.length) return { status: OUTCOME_STATUS.SKIPPED, detail: "Tokens already removed" };
          await scene.deleteEmbeddedDocuments("Token", existing);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Removed ${existing.length} token(s)` };
        }

        case "deleteEmbeddedItems": {
          const actor = await foundry.utils.fromUuid(op.actorUuid).catch(() => null);
          if (!actor) return { status: OUTCOME_STATUS.STALE, detail: "Actor no longer exists" };
          const existing = op.itemIds.filter((id) => actor.items.has(id));
          if (!existing.length) return { status: OUTCOME_STATUS.SKIPPED, detail: "Items already removed" };
          await actor.deleteEmbeddedDocuments("Item", existing);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Removed ${existing.length} item(s) from ${actor.name}` };
        }

        case "deleteFolderIfEmpty": {
          const folder = game.folders.get(op.folderId);
          if (!folder) return { status: OUTCOME_STATUS.SKIPPED, detail: "Folder already removed" };
          if ((folder.contents?.length ?? 0) > 0 || (folder.children?.length ?? 0) > 0) {
            return { status: OUTCOME_STATUS.SKIPPED, detail: `Kept non-empty folder "${folder.name}"` };
          }
          await folder.delete();
          return { status: OUTCOME_STATUS.APPLIED, detail: `Removed empty folder "${folder.name}"` };
        }

        case "restoreDocumentFields": {
          const cls = globalThis[op.documentName];
          if (!cls?.updateDocuments) return { status: OUTCOME_STATUS.FAILED, detail: `Unknown document type ${op.documentName}` };
          const collection = game.collections.get(op.documentName);
          const validUpdates = op.updates.filter((u) => collection?.has(u._id));
          if (!validUpdates.length) return { status: OUTCOME_STATUS.STALE, detail: "Target documents no longer exist" };
          await cls.updateDocuments(validUpdates);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Restored ${validUpdates.length} ${op.documentName}(s)` };
        }

        case "restoreSceneTokens": {
          const scene = game.scenes.get(op.sceneId);
          if (!scene) return { status: OUTCOME_STATUS.STALE, detail: "Scene no longer exists" };
          const validUpdates = op.updates.filter((u) => scene.tokens.has(u._id));
          if (!validUpdates.length) return { status: OUTCOME_STATUS.STALE, detail: "Target tokens no longer exist" };
          await scene.updateEmbeddedDocuments("Token", validUpdates);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Restored ${validUpdates.length} token(s) on ${scene.name}` };
        }

        case "restoreJournalPages": {
          const journal = game.journal.get(op.journalId);
          if (!journal) return { status: OUTCOME_STATUS.STALE, detail: "Journal no longer exists" };
          const validUpdates = op.updates.filter((u) => journal.pages.has(u._id));
          if (!validUpdates.length) return { status: OUTCOME_STATUS.STALE, detail: "Journal pages no longer exist" };
          await journal.updateEmbeddedDocuments("JournalEntryPage", validUpdates);
          return { status: OUTCOME_STATUS.APPLIED, detail: `Restored ${validUpdates.length} page(s) in ${journal.name}` };
        }

        case "restoreFullActorSnapshot": {
          const actor = await foundry.utils.fromUuid(op.actorUuid).catch(() => null);
          if (!actor) return { status: OUTCOME_STATUS.STALE, detail: "Actor no longer exists" };
          const snap = foundry.utils.deepClone(op.snapshot);

          const curItems = actor.items.map((i) => i.id);
          if (curItems.length) await actor.deleteEmbeddedDocuments("Item", curItems);
          const curEffects = actor.effects.map((e) => e.id);
          if (curEffects.length) await actor.deleteEmbeddedDocuments("ActiveEffect", curEffects);

          const updatePayload = {
            type: snap.type,
            name: snap.name,
            img: snap.img,
            system: snap.system
          };
          if (!actor.isToken && snap.prototypeToken) {
            updatePayload.prototypeToken = snap.prototypeToken;
          }
          await actor.update(updatePayload, { diff: false, recursive: false });

          const sortedItems = (snap.items ?? []).sort((a, b) => {
            const p = { spellcastingEntry: 0, backpack: 1 };
            return (p[a.type] ?? 2) - (p[b.type] ?? 2);
          });
          if (sortedItems.length) {
            await actor.createEmbeddedDocuments("Item", sortedItems, { keepId: true });
          }
          if (snap.effects?.length) {
            await actor.createEmbeddedDocuments("ActiveEffect", snap.effects, { keepId: true });
          }
          return { status: OUTCOME_STATUS.APPLIED, detail: `Restored full snapshot for "${snap.name}"` };
        }

        case "deletePlaylistSounds": {
          const playlist = game.playlists?.get(op.playlistId);
          if (!playlist) return { status: OUTCOME_STATUS.STALE, detail: "Playlist no longer exists" };
          const existing = (op.soundIds ?? []).filter((id) => playlist.sounds?.has(id));
          if (!existing.length) return { status: OUTCOME_STATUS.SKIPPED, detail: "Playlist sound(s) already removed" };
          await playlist.deleteEmbeddedDocuments("PlaylistSound", existing);
          return {
            status: OUTCOME_STATUS.APPLIED,
            detail: `Removed ${existing.length} track(s) from "${playlist.name}" (uploaded MP3 file remains in Foundry data folder)`
          };
        }

        case "deletePlaylistIfEmpty": {
          const playlist = game.playlists?.get(op.playlistId);
          if (!playlist) return { status: OUTCOME_STATUS.SKIPPED, detail: "Playlist already removed" };
          if ((playlist.sounds?.size ?? playlist.sounds?.length ?? 0) > 0) {
            return { status: OUTCOME_STATUS.SKIPPED, detail: `Kept non-empty playlist "${playlist.name}"` };
          }
          await playlist.delete();
          return { status: OUTCOME_STATUS.APPLIED, detail: `Removed empty playlist "${playlist.name}"` };
        }

        default:
          return { status: OUTCOME_STATUS.SKIPPED, detail: `Unsupported rollback op: ${op.kind}` };
      }
    }
  };
}

export const sessionRollback = new RollbackStore();
