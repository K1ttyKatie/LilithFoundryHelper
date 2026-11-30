/**
 * Versioned World & Client settings, presets store, settings menu, and keybinding registration.
 */
import {
  BUILTIN_NAME_PRESETS,
  BUILTIN_SHOP_PRESETS,
  MODULE_ID,
  SETTINGS
} from "./constants.mjs";
import { logger } from "./logger.mjs";

const PRESET_SCHEMA_VERSION = 1;

export function resolveKeybindingModifiers() {
  const modKeys =
    globalThis.foundry?.helpers?.interaction?.KeyboardManager?.MODIFIER_KEYS ??
    globalThis.KeyboardManager?.MODIFIER_KEYS;
  if (modKeys?.ALT && modKeys?.SHIFT) {
    return [modKeys.ALT, modKeys.SHIFT];
  }
  return ["ALT", "SHIFT"];
}

export function registerModuleSettings(WorkbenchAppClass, openCallback) {
  game.settings.register(MODULE_ID, SETTINGS.ALLOW_ASSISTANT_GM, {
    name: `${MODULE_ID}.Settings.AllowAssistantGM.Name`,
    hint: `${MODULE_ID}.Settings.AllowAssistantGM.Hint`,
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  game.settings.register(MODULE_ID, SETTINGS.DEFAULT_SEARCH_FOLDER, {
    name: `${MODULE_ID}.Settings.DefaultSearchFolder.Name`,
    hint: `${MODULE_ID}.Settings.DefaultSearchFolder.Hint`,
    scope: "world",
    config: true,
    type: String,
    default: "Pending"
  });

  game.settings.register(MODULE_ID, SETTINGS.DEFAULT_RESCUE_FOLDER, {
    name: `${MODULE_ID}.Settings.DefaultRescueFolder.Name`,
    hint: `${MODULE_ID}.Settings.DefaultRescueFolder.Hint`,
    scope: "world",
    config: true,
    type: String,
    default: "Restored Actors"
  });

  game.settings.register(MODULE_ID, SETTINGS.DEFAULT_SORT_FOLDER, {
    name: `${MODULE_ID}.Settings.DefaultSortFolder.Name`,
    hint: `${MODULE_ID}.Settings.DefaultSortFolder.Hint`,
    scope: "world",
    config: true,
    type: String,
    default: "temp sort"
  });

  game.settings.register(MODULE_ID, SETTINGS.WHISPER_SCALER_SUMMARY, {
    name: `${MODULE_ID}.Settings.WhisperScalerSummary.Name`,
    hint: `${MODULE_ID}.Settings.WhisperScalerSummary.Hint`,
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, SETTINGS.CUSTOM_SHOP_PRESETS, {
    scope: "world",
    config: false,
    type: Object,
    default: { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] }
  });

  game.settings.register(MODULE_ID, SETTINGS.CUSTOM_NAME_PRESETS, {
    scope: "world",
    config: false,
    type: Object,
    default: { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] }
  });

  game.settings.register(MODULE_ID, SETTINGS.LAST_ACTIVE_TOOL, {
    scope: "client",
    config: false,
    type: String,
    default: "actor-search"
  });

  game.settings.register(MODULE_ID, SETTINGS.UI_DENSITY, {
    name: `${MODULE_ID}.Settings.UIDensity.Name`,
    hint: `${MODULE_ID}.Settings.UIDensity.Hint`,
    scope: "client",
    config: true,
    type: String,
    choices: {
      comfortable: `${MODULE_ID}.Settings.UIDensity.Comfortable`,
      compact: `${MODULE_ID}.Settings.UIDensity.Compact`
    },
    default: "comfortable"
  });

  game.settings.register(MODULE_ID, SETTINGS.YOUTUBE_COMPANION_URL, {
    name: `${MODULE_ID}.Settings.YoutubeCompanionUrl.Name`,
    hint: `${MODULE_ID}.Settings.YoutubeCompanionUrl.Hint`,
    scope: "client",
    config: true,
    type: String,
    default: "http://127.0.0.1:38421"
  });

  game.settings.register(MODULE_ID, SETTINGS.YOUTUBE_AUDIO_FOLDER, {
    name: `${MODULE_ID}.Settings.YoutubeAudioFolder.Name`,
    hint: `${MODULE_ID}.Settings.YoutubeAudioFolder.Hint`,
    scope: "world",
    config: true,
    type: String,
    default: "music/youtube"
  });

  game.settings.register(MODULE_ID, SETTINGS.YOUTUBE_DEFAULT_PLAYLIST, {
    name: `${MODULE_ID}.Settings.YoutubeDefaultPlaylist.Name`,
    hint: `${MODULE_ID}.Settings.YoutubeDefaultPlaylist.Hint`,
    scope: "world",
    config: true,
    type: String,
    default: "YouTube Music"
  });

  game.settings.register(MODULE_ID, SETTINGS.YOUTUBE_DEFAULT_BITRATE, {
    name: `${MODULE_ID}.Settings.YoutubeDefaultBitrate.Name`,
    hint: `${MODULE_ID}.Settings.YoutubeDefaultBitrate.Hint`,
    scope: "client",
    config: true,
    type: String,
    choices: {
      "128": "128 kbps",
      "192": "192 kbps (Recommended)",
      "256": "256 kbps"
    },
    default: "192"
  });

  game.settings.registerMenu(MODULE_ID, "openWorkbench", {
    name: `${MODULE_ID}.Settings.MenuName`,
    label: `${MODULE_ID}.Settings.MenuLabel`,
    hint: `${MODULE_ID}.Settings.MenuHint`,
    icon: "fa-solid fa-toolbox",
    type: WorkbenchAppClass,
    restricted: true
  });

  try {
    game.keybindings.register(MODULE_ID, "openWorkbench", {
      name: `${MODULE_ID}.Keybinding.OpenName`,
      hint: `${MODULE_ID}.Keybinding.OpenHint`,
      editable: [
        { key: "KeyL", modifiers: resolveKeybindingModifiers() }
      ],
      restricted: true,
      onDown: () => {
        openCallback();
        return true;
      }
    });
  } catch (err) {
    logger.warn("Failed to register workbench keybinding", err);
  }
}

export function getSetting(key, fallback = undefined) {
  try {
    return game.settings.get(MODULE_ID, key);
  } catch {
    return fallback;
  }
}

export async function setSetting(key, value) {
  return game.settings.set(MODULE_ID, key, value);
}

export function getAllShopPresets() {
  const stored = getSetting(SETTINGS.CUSTOM_SHOP_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] });
  const custom = Array.isArray(stored?.presets) ? stored.presets : [];
  return [...BUILTIN_SHOP_PRESETS, ...custom.map((p) => ({ ...p, builtin: false }))];
}

export async function saveCustomShopPreset(preset) {
  const stored = getSetting(SETTINGS.CUSTOM_SHOP_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] });
  const list = Array.isArray(stored?.presets) ? [...stored.presets] : [];
  const clean = {
    id: preset.id || `custom-shop-${Date.now().toString(36)}`,
    label: String(preset.label ?? "").trim() || "Custom Shop",
    types: Array.isArray(preset.types) ? [...new Set(preset.types)] : ["equipment"],
    requireTraits: Array.isArray(preset.requireTraits) ? [...new Set(preset.requireTraits.map((t) => t.trim().toLowerCase()).filter(Boolean))] : [],
    excludeTraits: Array.isArray(preset.excludeTraits) ? [...new Set(preset.excludeTraits.map((t) => t.trim().toLowerCase()).filter(Boolean))] : []
  };
  const idx = list.findIndex((p) => p.id === clean.id);
  if (idx >= 0) list[idx] = clean;
  else list.push(clean);
  await setSetting(SETTINGS.CUSTOM_SHOP_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: list });
  return clean;
}

export async function deleteCustomShopPreset(presetId) {
  const stored = getSetting(SETTINGS.CUSTOM_SHOP_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] });
  const list = (Array.isArray(stored?.presets) ? stored.presets : []).filter((p) => p.id !== presetId);
  await setSetting(SETTINGS.CUSTOM_SHOP_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: list });
}

export function getAllNamePresets() {
  const stored = getSetting(SETTINGS.CUSTOM_NAME_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] });
  const custom = Array.isArray(stored?.presets) ? stored.presets : [];
  return [...BUILTIN_NAME_PRESETS, ...custom.map((p) => ({ ...p, builtin: false }))];
}

export async function saveCustomNamePreset(preset) {
  const stored = getSetting(SETTINGS.CUSTOM_NAME_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] });
  const list = Array.isArray(stored?.presets) ? [...stored.presets] : [];
  const clean = {
    id: preset.id || `custom-name-${Date.now().toString(36)}`,
    label: String(preset.label ?? "").trim() || "Custom Name Rule",
    decodeUri: Boolean(preset.decodeUri),
    stripTokenSuffix: Boolean(preset.stripTokenSuffix),
    replaceUnderscores: Boolean(preset.replaceUnderscores),
    titleCase: Boolean(preset.titleCase),
    customPattern: String(preset.customPattern ?? ""),
    customReplacement: String(preset.customReplacement ?? "")
  };
  const idx = list.findIndex((p) => p.id === clean.id);
  if (idx >= 0) list[idx] = clean;
  else list.push(clean);
  await setSetting(SETTINGS.CUSTOM_NAME_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: list });
  return clean;
}

export async function deleteCustomNamePreset(presetId) {
  const stored = getSetting(SETTINGS.CUSTOM_NAME_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: [] });
  const list = (Array.isArray(stored?.presets) ? stored.presets : []).filter((p) => p.id !== presetId);
  await setSetting(SETTINGS.CUSTOM_NAME_PRESETS, { schemaVersion: PRESET_SCHEMA_VERSION, presets: list });
}
