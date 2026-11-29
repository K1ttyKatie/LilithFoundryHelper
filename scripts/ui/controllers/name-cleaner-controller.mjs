/**
 * Controller 8: Name Cleaner (Actors, Prototype Tokens, Scene Tokens, PF2e Notes & Journals)
 */
import { checkBatchLimit, isAuthorizedGM } from "../../core/authority.mjs";
import { OUTCOME_STATUS } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getAllNamePresets } from "../../core/settings.mjs";
import { buildFolderOptions, collectFolderIds } from "../../models/folder-utils.mjs";
import {
  applyNonCascadingReplacements,
  buildLongestFirstRegexList,
  buildNameCleanerPreview,
  cleanNameWithRules,
  replaceTextNodesInHtml,
  validateCustomRegex
} from "../../models/name-cleaner-model.mjs";

export class NameCleanerController {
  constructor() {
    this.id = "name-cleaner";
    this.stage = "configure"; // configure | preview | done
    this.folderId = "";
    this.includeSubfolders = true;
    this.updateSceneTokens = true;
    this.updateJournals = true;
    this.presetId = "standard-token-cleanup";
    this.rules = {
      decodeUri: true,
      stripTokenSuffix: true,
      replaceUnderscores: true,
      titleCase: false,
      customPattern: "",
      customReplacement: ""
    };
    this.regexError = "";
    this.rows = [];
    this.affectedFolderIds = new Set();
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
  }

  getContext() {
    const folders = buildFolderOptions(game.folders.filter((f) => f.type === "Actor"));
    if (!this.folderId && folders.length) this.folderId = folders[0].id;
    const presets = getAllNamePresets();
    const includedCount = this.rows.filter((r) => r.included && !r.invalid).length;

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      folders: folders.map((f) => ({ ...f, selected: f.id === this.folderId })),
      presets: presets.map((p) => ({ ...p, selected: p.id === this.presetId })),
      includeSubfolders: this.includeSubfolders,
      updateSceneTokens: this.updateSceneTokens,
      updateJournals: this.updateJournals,
      rules: this.rules,
      regexError: this.regexError,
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

    if (field === "folderId") this.folderId = target.value;
    else if (field === "includeSubfolders") this.includeSubfolders = target.checked;
    else if (field === "updateSceneTokens") this.updateSceneTokens = target.checked;
    else if (field === "updateJournals") this.updateJournals = target.checked;
    else if (field === "presetId") {
      this.presetId = target.value;
      const preset = getAllNamePresets().find((p) => p.id === this.presetId);
      if (preset) {
        this.rules = {
          decodeUri: preset.decodeUri,
          stripTokenSuffix: preset.stripTokenSuffix,
          replaceUnderscores: preset.replaceUnderscores,
          titleCase: preset.titleCase,
          customPattern: preset.customPattern ?? "",
          customReplacement: preset.customReplacement ?? ""
        };
        this.regexError = "";
        app.renderWorkspace();
      }
    } else if (field.startsWith("rule.")) {
      const key = field.slice(5);
      this.rules[key] = target.type === "checkbox" ? target.checked : target.value;
      if (key === "customPattern") {
        const check = validateCustomRegex(this.rules.customPattern);
        this.regexError = check.ok ? "" : check.error;
      }
      if (this.stage === "preview" && !this.regexError) {
        this._rebuildPreview(true, app);
      } else {
        app.renderWorkspace();
      }
    } else if (field === "rowIncluded") {
      const id = target.dataset.actorId;
      this.rows = this.rows.map((r) => (r.actorId === id ? { ...r, included: target.checked } : r));
      app.renderWorkspace();
    } else if (field === "rowNewName") {
      const id = target.dataset.actorId;
      this.rows = this.rows.map((r) =>
        r.actorId === id
          ? { ...r, newName: target.value, customEdited: true, invalid: !target.value.trim() }
          : r
      );
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, _target, app) {
    switch (action) {
      case "buildPreview":
        return this._rebuildPreview(false, app);
      case "reapplyRules":
        return this._rebuildPreview(false, app);
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "applyRename":
        return this._applyRename(app);
      case "resetCleaner":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _rebuildPreview(preserveManual, app) {
    const check = validateCustomRegex(this.rules.customPattern);
    if (!check.ok) {
      this.regexError = check.error;
      ui.notifications.error(`Invalid custom regex: ${check.error}`);
      return app.renderWorkspace();
    }
    this.regexError = "";

    const allFolders = game.folders.filter((f) => f.type === "Actor");
    this.affectedFolderIds = collectFolderIds(this.folderId, allFolders, this.includeSubfolders);
    const actors = game.actors.filter((a) => this.affectedFolderIds.has(a.folder?.id ?? a.folder));
    if (actors.length === 0) {
      ui.notifications.warn("No actors found in the selected folder.");
      return;
    }

    this.rows = buildNameCleanerPreview(actors, this.rules, preserveManual ? this.rows : []);
    if (this.rows.length === 0) {
      ui.notifications.info("All actor names in that folder are already clean!");
      this.statusMessage = "All actor names are already clean under the current rules.";
      return app.renderWorkspace();
    }

    this.stage = "preview";
    this.statusMessage = `Found ${this.rows.length} actor name(s) to clean. Edit any row inline before applying.`;
    await app.renderWorkspace();
  }

  async _applyRename(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const activeRows = this.rows.filter((r) => r.included && !r.invalid && r.newName.trim() !== r.oldName);
    const limitCheck = checkBatchLimit(activeRows.length);
    if (!limitCheck.ok) {
      ui.notifications.warn(`Select 1 to ${limitCheck.limit} actors to rename.`);
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      const regexList = buildLongestFirstRegexList(activeRows);
      const nameMap = new Map(activeRows.map((r) => [r.oldName, r.newName.trim()]));

      const actorUpdates = [];
      const actorRollback = [];
      const outcomes = [];

      for (const row of activeRows) {
        const actor = game.actors.get(row.actorId);
        if (!actor) {
          outcomes.push({ label: row.oldName, status: OUTCOME_STATUS.STALE, detail: "Actor deleted since preview" });
          continue;
        }
        if (actor.name !== row.oldName) {
          outcomes.push({ label: row.oldName, status: OUTCOME_STATUS.STALE, detail: `Renamed elsewhere to "${actor.name}"` });
          continue;
        }

        const newName = row.newName.trim();
        const upd = { _id: actor.id, name: newName, "prototypeToken.name": newName };
        const back = { _id: actor.id, name: actor.name, "prototypeToken.name": actor.prototypeToken?.name ?? actor.name };

        const pub = foundry.utils.getProperty(actor, "system.details.publicNotes");
        if (typeof pub === "string") {
          const nextPub = replaceTextNodesInHtml(pub, regexList);
          if (nextPub !== pub) {
            upd["system.details.publicNotes"] = nextPub;
            back["system.details.publicNotes"] = pub;
          }
        }
        const priv = foundry.utils.getProperty(actor, "system.details.privateNotes");
        if (typeof priv === "string") {
          const nextPriv = replaceTextNodesInHtml(priv, regexList);
          if (nextPriv !== priv) {
            upd["system.details.privateNotes"] = nextPriv;
            back["system.details.privateNotes"] = priv;
          }
        }

        actorUpdates.push(upd);
        actorRollback.push(back);
        outcomes.push({ label: row.oldName, status: OUTCOME_STATUS.APPLIED, detail: `-> ${newName}` });
      }

      const rollbackOps = [];
      if (actorUpdates.length > 0) {
        await Actor.updateDocuments(actorUpdates);
        rollbackOps.push({
          kind: "restoreDocumentFields",
          documentName: "Actor",
          updates: actorRollback,
          label: `Restore ${actorRollback.length} actor name(s)`
        });
      }

      let updatedTokens = 0;
      if (this.updateSceneTokens && actorUpdates.length > 0) {
        for (const scene of game.scenes) {
          const tUpdates = [];
          const tBack = [];
          for (const token of scene.tokens) {
            const linked = game.actors.get(token.actorId);
            const inFolder = linked && this.affectedFolderIds.has(linked.folder?.id ?? linked.folder);
            if (inFolder || nameMap.has(token.name)) {
              const cleaned = nameMap.get(token.name) ?? cleanNameWithRules(token.name, this.rules);
              if (cleaned && cleaned !== token.name) {
                tUpdates.push({ _id: token.id, name: cleaned });
                tBack.push({ _id: token.id, name: token.name });
              }
            }
          }
          if (tUpdates.length > 0) {
            await scene.updateEmbeddedDocuments("Token", tUpdates);
            updatedTokens += tUpdates.length;
            rollbackOps.push({
              kind: "restoreSceneTokens",
              sceneId: scene.id,
              updates: tBack,
              label: `Restore ${tBack.length} token name(s) on "${scene.name}"`
            });
          }
        }
      }

      let updatedPages = 0;
      if (this.updateJournals && regexList.length > 0) {
        for (const journal of game.journal) {
          const pUpdates = [];
          const pBack = [];
          for (const page of journal.pages) {
            let changed = false;
            const u = { _id: page.id };
            const b = { _id: page.id };

            if (page.name) {
              const nextName = applyNonCascadingReplacements(page.name, regexList);
              if (nextName !== page.name) {
                u.name = nextName;
                b.name = page.name;
                changed = true;
              }
            }
            if (page.text?.content) {
              const nextContent = replaceTextNodesInHtml(page.text.content, regexList);
              if (nextContent !== page.text.content) {
                u["text.content"] = nextContent;
                b["text.content"] = page.text.content;
                changed = true;
              }
            }
            if (changed) {
              pUpdates.push(u);
              pBack.push(b);
            }
          }
          if (pUpdates.length > 0) {
            await journal.updateEmbeddedDocuments("JournalEntryPage", pUpdates);
            updatedPages += pUpdates.length;
            rollbackOps.push({
              kind: "restoreJournalPages",
              journalId: journal.id,
              updates: pBack,
              label: `Restore ${pBack.length} journal page(s) in "${journal.name}"`
            });
          }
        }
      }

      this.outcomes = outcomes;
      this.statusMessage = `Renamed ${actorUpdates.length} Actor(s), ${updatedTokens} Scene Token(s), and ${updatedPages} Journal Page(s).`;

      if (rollbackOps.length > 0) {
        sessionRollback.record({
          runId: makeRunId(this.id),
          toolId: this.id,
          toolTitle: "Name Cleaner",
          summary: this.statusMessage,
          operations: rollbackOps
        });
      }

      this.stage = "done";
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Name cleaner failed", err);
      ui.notifications.error("Name cleaner failed (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
