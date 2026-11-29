/**
 * Controller 11: Session History & 1-Click Rollback Drawer
 */
import { isAuthorizedGM } from "../../core/authority.mjs";
import { downloadJson } from "../../core/dom-utils.mjs";
import { sessionRollback } from "../../core/rollback.mjs";

export class HistoryController {
  constructor() {
    this.id = "history";
    this.statusMessage = "";
    this.isBusy = false;
  }

  getContext() {
    const entries = sessionRollback.list().map((e) => ({
      ...e,
      timeLabel: new Date(e.timestamp).toLocaleTimeString(),
      isRolledBack: e.status === "rolled-back",
      isPartial: e.status === "partial"
    }));
    return {
      entries,
      hasEntries: entries.length > 0,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange() {}

  async handleAction(action, _event, target, app) {
    if (action === "undoRun") {
      if (this.isBusy || !isAuthorizedGM()) return;
      const runId = target.dataset.runId;
      this.isBusy = true;
      await app.renderWorkspace();
      try {
        const entry = await sessionRollback.undo(runId);
        this.statusMessage = `Rollback for "${entry.toolTitle}" finished (${entry.status}).`;
        ui.notifications.info(this.statusMessage);
      } catch (err) {
        ui.notifications.error(err?.message ?? "Rollback failed.");
      } finally {
        this.isBusy = false;
        await app.renderAll();
      }
      return;
    }

    if (action === "exportSnapshot") {
      const runId = target.dataset.runId;
      const entry = sessionRollback.get(runId);
      if (!entry) return;
      downloadJson(`lilith-helper-snapshot-${runId}.json`, entry);
      ui.notifications.info("Exported snapshot backup JSON.");
      return;
    }

    if (action === "clearHistory") {
      sessionRollback.clear();
      this.statusMessage = "Cleared session rollback history.";
      return app.renderAll();
    }
  }
}
