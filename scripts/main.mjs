/**
 * Entry point for Lilith Helper Module (Foundry VTT v14 + Pathfinder 2e).
 */
import { isAuthorizedGM } from "./core/authority.mjs";
import { compendiumCache } from "./core/compendium-cache.mjs";
import { MODULE_ID, MODULE_VERSION } from "./core/constants.mjs";
import { logger } from "./core/logger.mjs";
import { sessionRollback } from "./core/rollback.mjs";
import { registerModuleSettings } from "./core/settings.mjs";
import { ensureToolTemplatesLoaded } from "./core/templates.mjs";
import { LilithWorkbenchApp } from "./ui/workbench-app.mjs";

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
  try {
    registerModuleSettings(LilithWorkbenchApp, () => openWorkbench());
  } catch (err) {
    logger.error("Failed to register module settings", err);
  }

  ensureToolTemplatesLoaded().catch(() => {});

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

  // Keep compendium feature & spell caches fresh if world items change
  Hooks.on("createItem", () => {
    compendiumCache.invalidate("features");
    compendiumCache.invalidate("spells");
  });
  Hooks.on("deleteItem", () => {
    compendiumCache.invalidate("features");
    compendiumCache.invalidate("spells");
  });
  Hooks.on("updateItem", () => {
    compendiumCache.invalidate("features");
    compendiumCache.invalidate("spells");
  });
});

Hooks.on("getSceneControlButtons", (controls) => {
  if (!isAuthorizedGM()) return;

  const baseToolDef = {
    name: MODULE_ID,
    title: `${MODULE_ID}.App.Title`,
    icon: "fa-solid fa-toolbox",
    button: true,
    visible: true
  };

  // Foundry v13/v14 Record format
  if (controls && !Array.isArray(controls) && controls.tokens?.tools) {
    controls.tokens.tools[MODULE_ID] = {
      ...baseToolDef,
      onChange: () => {
        void openWorkbench();
      }
    };
    return;
  }

  // Fallback for array-shaped control lists
  if (Array.isArray(controls)) {
    const tokenControls = controls.find((c) => c.name === "token" || c.name === "tokens");
    if (tokenControls && Array.isArray(tokenControls.tools)) {
      tokenControls.tools.push({
        ...baseToolDef,
        onClick: () => {
          void openWorkbench();
        }
      });
    }
  }
});
