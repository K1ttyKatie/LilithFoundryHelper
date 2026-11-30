/**
 * Shared Handlebars tool template registry and partial preloader for Lilith Helper Module.
 */
import { MODULE_ID } from "./constants.mjs";
import { logger } from "./logger.mjs";

export const TOOL_TEMPLATES = Object.freeze({
  "actor-search": `modules/${MODULE_ID}/templates/tools/actor-search.hbs`,
  "importer": `modules/${MODULE_ID}/templates/tools/importer.hbs`,
  "stat-mapper": `modules/${MODULE_ID}/templates/tools/stat-mapper.hbs`,
  "scaler": `modules/${MODULE_ID}/templates/tools/scaler.hbs`,
  "feature-browser": `modules/${MODULE_ID}/templates/tools/feature-browser.hbs`,
  "combat-simulator": `modules/${MODULE_ID}/templates/tools/combat-simulator.hbs`,
  "spawner": `modules/${MODULE_ID}/templates/tools/spawner.hbs`,
  "rescue": `modules/${MODULE_ID}/templates/tools/rescue.hbs`,
  "name-cleaner": `modules/${MODULE_ID}/templates/tools/name-cleaner.hbs`,
  "shop": `modules/${MODULE_ID}/templates/tools/shop.hbs`,
  "spellbook": `modules/${MODULE_ID}/templates/tools/spellbook.hbs`,
  "root-sorter": `modules/${MODULE_ID}/templates/tools/root-sorter.hbs`,
  "youtube-music": `modules/${MODULE_ID}/templates/tools/youtube-music.hbs`,
  "history": `modules/${MODULE_ID}/templates/tools/history.hbs`,
  "presets": `modules/${MODULE_ID}/templates/tools/presets.hbs`
});

let loadPromise = null;

/**
 * Reset cached template load state (primarily for tests).
 */
export function resetTemplateLoadState() {
  loadPromise = null;
}

/**
 * Load all workbench tool templates and verify each path is registered as a Handlebars partial.
 * Deduplicates concurrent calls and resets on failure so retries can succeed.
 */
export async function ensureToolTemplatesLoaded() {
  if (loadPromise) return loadPromise;

  const paths = Object.values(TOOL_TEMPLATES);
  const task = (async () => {
    const hbApi = globalThis.foundry?.applications?.handlebars;
    const loadTemplatesFn = hbApi?.loadTemplates ?? globalThis.loadTemplates;
    const getTemplateFn = hbApi?.getTemplate ?? globalThis.getTemplate;

    if (typeof loadTemplatesFn === "function") {
      await loadTemplatesFn(paths);
    }

    const hb = globalThis.Handlebars;
    if (hb?.partials && typeof hb.registerPartial === "function" && typeof getTemplateFn === "function") {
      await Promise.all(
        paths.map(async (path) => {
          if (!hb.partials[path]) {
            const compiled = await getTemplateFn(path);
            if (compiled) hb.registerPartial(path, compiled);
          }
        })
      );
    }

    return paths;
  })();

  loadPromise = task;
  try {
    return await task;
  } catch (err) {
    loadPromise = null;
    logger.error("Failed to preload workbench tool templates", err);
    throw err;
  }
}
