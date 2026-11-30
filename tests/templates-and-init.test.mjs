import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MODULE_ID } from "../scripts/core/constants.mjs";
import { resolveKeybindingModifiers } from "../scripts/core/settings.mjs";
import {
  ensureToolTemplatesLoaded,
  resetTemplateLoadState,
  TOOL_TEMPLATES
} from "../scripts/core/templates.mjs";

const ROOT = resolve(import.meta.dirname, "..");

test("every TOOL_TEMPLATES entry resolves to an existing .hbs file on disk", () => {
  const entries = Object.entries(TOOL_TEMPLATES);
  assert.equal(entries.length, 15);
  for (const [toolId, templatePath] of entries) {
    assert.ok(templatePath.startsWith(`modules/${MODULE_ID}/`), `Unexpected prefix for ${toolId}`);
    const rel = templatePath.slice(`modules/${MODULE_ID}/`.length);
    assert.equal(existsSync(resolve(ROOT, rel)), true, `Missing template file: ${rel}`);
  }
});

test(".gitattributes anchors tools export-ignore so templates/tools is never stripped from archives", () => {
  const gitattributes = readFileSync(resolve(ROOT, ".gitattributes"), "utf8");
  const lines = gitattributes.split(/\r?\n/).map((l) => l.trim());
  assert.equal(
    lines.includes("tools export-ignore"),
    false,
    "Unanchored 'tools export-ignore' strips templates/tools/ from git archive exports"
  );
  assert.equal(
    lines.includes("/tools export-ignore"),
    true,
    "Root '/tools export-ignore' should be anchored with a leading slash"
  );
});

test("ensureToolTemplatesLoaded loads all templates and registers missing Handlebars partials", async () => {
  const prevFoundry = globalThis.foundry;
  const prevHandlebars = globalThis.Handlebars;
  resetTemplateLoadState();

  const loadedBatches = [];
  const fetchedPaths = [];
  const partials = {};

  globalThis.foundry = {
    applications: {
      handlebars: {
        async loadTemplates(paths) {
          loadedBatches.push([...paths]);
          // Simulate only the first template being registered by loadTemplates
          partials[paths[0]] = () => "pre-registered";
        },
        async getTemplate(path) {
          fetchedPaths.push(path);
          return () => `compiled:${path}`;
        }
      }
    }
  };
  globalThis.Handlebars = {
    partials,
    registerPartial(name, fn) {
      partials[name] = fn;
    }
  };

  try {
    const paths = await ensureToolTemplatesLoaded();
    assert.equal(loadedBatches.length, 1);
    assert.equal(loadedBatches[0].length, 15);
    // Remaining 14 templates missing from Handlebars.partials should be fetched and registered
    assert.equal(fetchedPaths.length, 14);
    for (const p of paths) {
      assert.equal(typeof partials[p], "function", `Partial not registered: ${p}`);
    }

    // Subsequent call uses cached promise without re-fetching
    await ensureToolTemplatesLoaded();
    assert.equal(loadedBatches.length, 1);
  } finally {
    resetTemplateLoadState();
    globalThis.foundry = prevFoundry;
    globalThis.Handlebars = prevHandlebars;
  }
});

test("ensureToolTemplatesLoaded resets cached promise on failure so retries succeed", async () => {
  const prevFoundry = globalThis.foundry;
  const prevHandlebars = globalThis.Handlebars;
  resetTemplateLoadState();

  let attempts = 0;
  globalThis.foundry = {
    applications: {
      handlebars: {
        async loadTemplates() {
          attempts++;
          if (attempts === 1) throw new Error("transient network error");
        }
      }
    }
  };
  globalThis.Handlebars = undefined;

  try {
    await assert.rejects(() => ensureToolTemplatesLoaded(), /transient network error/);
    const paths = await ensureToolTemplatesLoaded();
    assert.equal(attempts, 2);
    assert.equal(paths.length, 15);
  } finally {
    resetTemplateLoadState();
    globalThis.foundry = prevFoundry;
    globalThis.Handlebars = prevHandlebars;
  }
});

test("resolveKeybindingModifiers reads Foundry KeyboardManager.MODIFIER_KEYS when available", () => {
  const prevFoundry = globalThis.foundry;
  const prevKM = globalThis.KeyboardManager;

  try {
    globalThis.foundry = {
      helpers: {
        interaction: {
          KeyboardManager: {
            MODIFIER_KEYS: { ALT: "Alt", SHIFT: "Shift", CONTROL: "Control" }
          }
        }
      }
    };
    assert.deepEqual(resolveKeybindingModifiers(), ["Alt", "Shift"]);

    globalThis.foundry = undefined;
    globalThis.KeyboardManager = {
      MODIFIER_KEYS: { ALT: "ALT", SHIFT: "SHIFT", CONTROL: "CONTROL" }
    };
    assert.deepEqual(resolveKeybindingModifiers(), ["ALT", "SHIFT"]);

    globalThis.KeyboardManager = undefined;
    assert.deepEqual(resolveKeybindingModifiers(), ["ALT", "SHIFT"]);
  } finally {
    globalThis.foundry = prevFoundry;
    globalThis.KeyboardManager = prevKM;
  }
});

test("LilithWorkbenchApp declares all tool templates in PARTS.workspace.templates", async () => {
  const prevFoundry = globalThis.foundry;
  const prevHandlebars = globalThis.Handlebars;
  resetTemplateLoadState();

  let superPreFirstRenderCalled = false;
  let loadTemplatesCalled = false;

  class StubApplicationV2 {
    async _preFirstRender() {
      superPreFirstRenderCalled = true;
    }
  }

  globalThis.foundry = {
    applications: {
      api: {
        ApplicationV2: StubApplicationV2,
        HandlebarsApplicationMixin: (Base) => class extends Base {}
      },
      handlebars: {
        async loadTemplates() {
          loadTemplatesCalled = true;
        }
      }
    }
  };
  globalThis.Handlebars = undefined;

  try {
    const { LilithWorkbenchApp } = await import("../scripts/ui/workbench-app.mjs");
    assert.deepEqual(
      LilithWorkbenchApp.PARTS.workspace.templates,
      Object.values(TOOL_TEMPLATES)
    );

    const app = new LilithWorkbenchApp();
    await app._preFirstRender({}, {});
    assert.equal(superPreFirstRenderCalled, true);
    assert.equal(loadTemplatesCalled, true);
  } finally {
    resetTemplateLoadState();
    globalThis.foundry = prevFoundry;
    globalThis.Handlebars = prevHandlebars;
  }
});
