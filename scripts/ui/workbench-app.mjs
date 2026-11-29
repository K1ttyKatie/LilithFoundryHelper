/**
 * Unified ApplicationV2 Workbench for Lilith Helper Module.
 * Preserves per-tool state across tab switches, enforces GM authority,
 * and delegates actions/inputs cleanly to modular tool controllers.
 */
import { getReadyScene, isAuthorizedGM } from "../core/authority.mjs";
import { MODULE_ID, MODULE_VERSION, SETTINGS, TOOL_CATEGORIES, TOOLS } from "../core/constants.mjs";
import { sessionRollback } from "../core/rollback.mjs";
import { getSetting, setSetting } from "../core/settings.mjs";

import { ActorSearchController } from "./controllers/actor-search-controller.mjs";
import { FeatureBrowserController } from "./controllers/feature-browser-controller.mjs";
import { HistoryController } from "./controllers/history-controller.mjs";
import { ImporterController } from "./controllers/importer-controller.mjs";
import { NameCleanerController } from "./controllers/name-cleaner-controller.mjs";
import { PresetsController } from "./controllers/presets-controller.mjs";
import { RescueController } from "./controllers/rescue-controller.mjs";
import { RootSorterController } from "./controllers/root-sorter-controller.mjs";
import { ScalerController } from "./controllers/scaler-controller.mjs";
import { ShopController } from "./controllers/shop-controller.mjs";
import { SpawnerController } from "./controllers/spawner-controller.mjs";
import { StatMapperController } from "./controllers/stat-mapper-controller.mjs";

export const TOOL_TEMPLATES = Object.freeze({
  "actor-search": `modules/${MODULE_ID}/templates/tools/actor-search.hbs`,
  "importer": `modules/${MODULE_ID}/templates/tools/importer.hbs`,
  "stat-mapper": `modules/${MODULE_ID}/templates/tools/stat-mapper.hbs`,
  "scaler": `modules/${MODULE_ID}/templates/tools/scaler.hbs`,
  "feature-browser": `modules/${MODULE_ID}/templates/tools/feature-browser.hbs`,
  "spawner": `modules/${MODULE_ID}/templates/tools/spawner.hbs`,
  "rescue": `modules/${MODULE_ID}/templates/tools/rescue.hbs`,
  "name-cleaner": `modules/${MODULE_ID}/templates/tools/name-cleaner.hbs`,
  "shop": `modules/${MODULE_ID}/templates/tools/shop.hbs`,
  "root-sorter": `modules/${MODULE_ID}/templates/tools/root-sorter.hbs`,
  "history": `modules/${MODULE_ID}/templates/tools/history.hbs`,
  "presets": `modules/${MODULE_ID}/templates/tools/presets.hbs`
});

const BaseApp = foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2);

export class LilithWorkbenchApp extends BaseApp {
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-workbench`,
    classes: [MODULE_ID, "lhm-workbench"],
    tag: "div",
    window: {
      title: `${MODULE_ID}.App.Title`,
      icon: "fa-solid fa-toolbox",
      resizable: true
    },
    position: {
      width: 1080,
      height: 740
    },
    actions: {
      switchTool: LilithWorkbenchApp.#onSwitchTool,
      refreshScene: LilithWorkbenchApp.#onRefreshScene,
      toolAction: LilithWorkbenchApp.#onToolAction
    }
  };

  static PARTS = {
    sidebar: {
      template: `modules/${MODULE_ID}/templates/workbench-sidebar.hbs`,
      scrollable: [".lhm-nav-scroll"]
    },
    workspace: {
      template: `modules/${MODULE_ID}/templates/workbench-workspace.hbs`,
      scrollable: [".lhm-workspace-body"]
    },
    footer: {
      template: `modules/${MODULE_ID}/templates/workbench-footer.hbs`
    }
  };

  constructor(options = {}) {
    super(options);
    this.activeToolId = options.initialTool || getSetting(SETTINGS.LAST_ACTIVE_TOOL, "actor-search") || "actor-search";
    if (!TOOL_TEMPLATES[this.activeToolId]) this.activeToolId = "actor-search";

    this.controllers = {
      "actor-search": new ActorSearchController(),
      "importer": new ImporterController(),
      "stat-mapper": new StatMapperController(),
      "scaler": new ScalerController(),
      "feature-browser": new FeatureBrowserController(),
      "spawner": new SpawnerController(),
      "rescue": new RescueController(),
      "name-cleaner": new NameCleanerController(),
      "shop": new ShopController(),
      "root-sorter": new RootSorterController(),
      "history": new HistoryController(),
      "presets": new PresetsController()
    };

    this._tokenHookId = null;
    this._delegatedBound = false;
  }

  get activeController() {
    return this.controllers[this.activeToolId] ?? this.controllers["actor-search"];
  }

  async selectTool(toolId) {
    if (!TOOL_TEMPLATES[toolId]) return;
    this.activeToolId = toolId;
    if (TOOLS.some((t) => t.id === toolId)) {
      await setSetting(SETTINGS.LAST_ACTIVE_TOOL, toolId).catch(() => {});
    }
    const ctrl = this.activeController;
    if (typeof ctrl.ensureLoaded === "function") {
      await ctrl.ensureLoaded();
    }
    await this.renderAll();
  }

  async renderWorkspace() {
    if (!this.rendered) return;
    return this.render({ parts: ["workspace", "footer"] });
  }

  async renderAll() {
    if (!this.rendered) return this.render({ force: true });
    return this.render({ parts: ["sidebar", "workspace", "footer"] });
  }

  updateLiveStatus(message) {
    const el = this.element?.querySelector('[data-lhm-live-status]');
    if (el) el.textContent = message;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const allowed = isAuthorizedGM();
    const density = getSetting(SETTINGS.UI_DENSITY, "comfortable");
    const scene = getReadyScene();
    const controlledCount = canvas.tokens?.controlled?.length ?? 0;
    const historyCount = sessionRollback.list().filter((e) => e.canUndo).length;

    const navCategories = TOOL_CATEGORIES.map((cat) => ({
      id: cat.id,
      label: game.i18n.localize(cat.labelKey),
      tools: TOOLS.filter((t) => t.category === cat.id).map((t) => ({
        id: t.id,
        icon: t.icon,
        label: game.i18n.localize(t.labelKey),
        active: t.id === this.activeToolId
      }))
    }));

    const activeMeta = TOOLS.find((t) => t.id === this.activeToolId);
    const activeTitle = activeMeta
      ? game.i18n.localize(activeMeta.labelKey)
      : this.activeToolId === "history"
        ? game.i18n.localize(`${MODULE_ID}.Nav.History`)
        : game.i18n.localize(`${MODULE_ID}.Nav.Presets`);
    const activeDesc = activeMeta
      ? game.i18n.localize(activeMeta.shortDescKey)
      : this.activeToolId === "history"
        ? game.i18n.localize(`${MODULE_ID}.Tools.History.ShortDesc`)
        : game.i18n.localize(`${MODULE_ID}.Tools.Presets.ShortDesc`);

    if (allowed && typeof this.activeController.ensureLoaded === "function" && !this.activeController.loaded && !this.activeController.compendiumLoaded) {
      await this.activeController.ensureLoaded();
    }

    const toolContext = allowed ? this.activeController.getContext(this) : {};

    return {
      ...context,
      allowed,
      density,
      isCompact: density === "compact",
      version: MODULE_VERSION,
      navCategories,
      activeToolId: this.activeToolId,
      activeTitle,
      activeDesc,
      activeTemplate: TOOL_TEMPLATES[this.activeToolId],
      isHistoryActive: this.activeToolId === "history",
      isPresetsActive: this.activeToolId === "presets",
      historyCount,
      sceneName: scene?.name ?? game.i18n.localize(`${MODULE_ID}.Footer.NoScene`),
      hasScene: Boolean(scene),
      controlledCount,
      tool: toolContext
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const root = this.element;
    if (!root) return;

    root.classList.toggle("lhm-compact", Boolean(context.isCompact));

    if (!this._delegatedBound) {
      this._delegatedBound = true;
      root.addEventListener("change", (ev) => {
        const target = ev.target?.closest?.("[data-field]");
        if (!target) return;
        this.activeController.handleChange?.(ev, target, this);
      });
      root.addEventListener("input", (ev) => {
        const target = ev.target?.closest?.('[data-live-input="true"]');
        if (!target) return;
        this.activeController.handleChange?.(ev, target, this);
      });
    }

    if (!this._tokenHookId) {
      this._tokenHookId = Hooks.on("controlToken", () => {
        if (this.rendered) this.render({ parts: ["footer"] });
      });
    }

    this.activeController.onRender?.(root, this);
  }

  async close(options = {}) {
    if (this._tokenHookId) {
      Hooks.off("controlToken", this._tokenHookId);
      this._tokenHookId = null;
    }
    for (const ctrl of Object.values(this.controllers)) {
      ctrl.dispose?.();
    }
    this._delegatedBound = false;
    return super.close(options);
  }

  static async #onSwitchTool(_event, target) {
    const toolId = target.dataset.toolId;
    if (toolId) await this.selectTool(toolId);
  }

  static async #onRefreshScene() {
    await this.renderWorkspace();
  }

  static async #onToolAction(event, target) {
    const subAction = target.dataset.subAction;
    if (!subAction) return;
    await this.activeController.handleAction?.(subAction, event, target, this);
  }
}
