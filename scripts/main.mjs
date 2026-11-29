/**
 * Entry point for Lilith Helper Module (Foundry VTT v14 + Pathfinder 2e).
 */
import { isAuthorizedGM } from "./core/authority.mjs";
import { compendiumCache } from "./core/compendium-cache.mjs";
import { MODULE_ID, MODULE_VERSION } from "./core/constants.mjs";
import { logger } from "./core/logger.mjs";
import { sessionRollback } from "./core/rollback.mjs";
import { registerModuleSettings } from "./core/settings.mjs";
import { LilithWorkbenchApp, TOOL_TEMPLATES } from "./ui/workbench-app.mjs";

let activeWorkbench = null;

export async function openWorkbench(toolId = null) {
  if (!isAuthorizedGM()) {
    ui.notifications.warn(game.i18n.localize(`${MODULE_ID}.Errors.GMOnly`));
    return null;
  }

  if (activeWorkbench?.rendered) {
    if (toolId) await activeWorkbench.selectTool(toolId);
    activeWorkbench.bringToFront?.();
    return activeWorkbench;
  }

  activeWorkbench = new LilithWorkbenchApp(toolId ? { initialTool: toolId } : {});
  await activeWorkbench.render({ force: true });
  return activeWorkbench;
}

Hooks.once("init", () => {
  registerModuleSettings(LilithWorkbenchApp, () => openWorkbench());

  const loader =
    foundry.applications?.handlebars?.loadTemplates ??
    globalThis.loadTemplates;
  if (typeof loader === "function") {
    loader(Object.values(TOOL_TEMPLATES));
  }

  logger.info(`Initialized v${MODULE_VERSION}`);
});

Hooks.once("ready", () => {
  const mod = game.modules.get(MODULE_ID);
  if (mod) {
    mod.api = Object.freeze({
      version: MODULE_VERSION,
      open: (toolId = null) => openWorkbench(toolId),
      getRollbackHistory: () => sessionRollback.list(),
      invalidateCache: (bucket = "all") => compendiumCache.invalidate(bucket)
    });
  }

  // Keep compendium feature cache fresh if world items change
  Hooks.on("createItem", () => compendiumCache.invalidate("features"));
  Hooks.on("deleteItem", () => compendiumCache.invalidate("features"));
  Hooks.on("updateItem", () => compendiumCache.invalidate("features"));
});

Hooks.on("getSceneControlButtons", (controls) => {
  if (!isAuthorizedGM()) return;

  const toolDef = {
    name: MODULE_ID,
    title: `${MODULE_ID}.App.Title`,
    icon: "fa-solid fa-toolbox",
    button: true,
    visible: true,
    onChange: () => openWorkbench(),
    onClick: () => openWorkbench()
  };

  // Foundry v13/v14 Record format
  if (controls && !Array.isArray(controls) && controls.tokens?.tools) {
    controls.tokens.tools[MODULE_ID] = toolDef;
    return;
  }

  // Fallback for array-shaped control lists
  if (Array.isArray(controls)) {
    const tokenControls = controls.find((c) => c.name === "token" || c.name === "tokens");
    if (tokenControls && Array.isArray(tokenControls.tools)) {
      tokenControls.tools.push(toolDef);
    }
  }
});
