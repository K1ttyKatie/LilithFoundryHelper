/**
 * Constants, PF2e reference tables, tool registry, and built-in presets for Lilith Helper Module.
 */

export const MODULE_ID = "lilith-helper-module";
export const MODULE_VERSION = "0.3.0";

export const SETTINGS = {
  ALLOW_ASSISTANT_GM: "allowAssistantGM",
  DEFAULT_SEARCH_FOLDER: "defaultSearchFolder",
  DEFAULT_RESCUE_FOLDER: "defaultRescueFolder",
  DEFAULT_SORT_FOLDER: "defaultSortFolder",
  WHISPER_SCALER_SUMMARY: "whisperScalerSummary",
  CUSTOM_SHOP_PRESETS: "customShopPresets",
  CUSTOM_NAME_PRESETS: "customNamePresets",
  LAST_ACTIVE_TOOL: "lastActiveTool",
  UI_DENSITY: "uiDensity",
  YOUTUBE_COMPANION_URL: "youtubeCompanionUrl",
  YOUTUBE_AUDIO_FOLDER: "youtubeAudioFolder",
  YOUTUBE_DEFAULT_PLAYLIST: "youtubeDefaultPlaylist",
  YOUTUBE_DEFAULT_BITRATE: "youtubeDefaultBitrate"
};

export const TOOL_CATEGORIES = [
  { id: "actors", labelKey: "lilith-helper-module.Nav.CategoryActors" },
  { id: "tokens", labelKey: "lilith-helper-module.Nav.CategoryTokens" },
  { id: "world", labelKey: "lilith-helper-module.Nav.CategoryWorld" },
  { id: "audio", labelKey: "lilith-helper-module.Nav.CategoryAudio" }
];

export const TOOLS = [
  {
    id: "actor-search",
    category: "actors",
    icon: "fa-solid fa-magnifying-glass",
    labelKey: "lilith-helper-module.Tools.ActorSearch.Title",
    shortDescKey: "lilith-helper-module.Tools.ActorSearch.ShortDesc"
  },
  {
    id: "importer",
    category: "actors",
    icon: "fa-solid fa-images",
    labelKey: "lilith-helper-module.Tools.Importer.Title",
    shortDescKey: "lilith-helper-module.Tools.Importer.ShortDesc"
  },
  {
    id: "stat-mapper",
    category: "actors",
    icon: "fa-solid fa-clone",
    labelKey: "lilith-helper-module.Tools.StatMapper.Title",
    shortDescKey: "lilith-helper-module.Tools.StatMapper.ShortDesc"
  },
  {
    id: "scaler",
    category: "actors",
    icon: "fa-solid fa-dice-d20",
    labelKey: "lilith-helper-module.Tools.Scaler.Title",
    shortDescKey: "lilith-helper-module.Tools.Scaler.ShortDesc"
  },
  {
    id: "feature-browser",
    category: "actors",
    icon: "fa-solid fa-book-sparkles",
    labelKey: "lilith-helper-module.Tools.FeatureBrowser.Title",
    shortDescKey: "lilith-helper-module.Tools.FeatureBrowser.ShortDesc"
  },
  {
    id: "spawner",
    category: "tokens",
    icon: "fa-solid fa-dice",
    labelKey: "lilith-helper-module.Tools.Spawner.Title",
    shortDescKey: "lilith-helper-module.Tools.Spawner.ShortDesc"
  },
  {
    id: "rescue",
    category: "tokens",
    icon: "fa-solid fa-kit-medical",
    labelKey: "lilith-helper-module.Tools.Rescue.Title",
    shortDescKey: "lilith-helper-module.Tools.Rescue.ShortDesc"
  },
  {
    id: "name-cleaner",
    category: "tokens",
    icon: "fa-solid fa-wand-magic-sparkles",
    labelKey: "lilith-helper-module.Tools.NameCleaner.Title",
    shortDescKey: "lilith-helper-module.Tools.NameCleaner.ShortDesc"
  },
  {
    id: "shop",
    category: "world",
    icon: "fa-solid fa-store",
    labelKey: "lilith-helper-module.Tools.Shop.Title",
    shortDescKey: "lilith-helper-module.Tools.Shop.ShortDesc"
  },
  {
    id: "root-sorter",
    category: "world",
    icon: "fa-solid fa-folder-tree",
    labelKey: "lilith-helper-module.Tools.RootSorter.Title",
    shortDescKey: "lilith-helper-module.Tools.RootSorter.ShortDesc"
  },
  {
    id: "youtube-music",
    category: "audio",
    icon: "fa-solid fa-music",
    labelKey: "lilith-helper-module.Tools.YoutubeMusic.Title",
    shortDescKey: "lilith-helper-module.Tools.YoutubeMusic.ShortDesc"
  }
];

/** Official PF2e GM Core Creature Building Progression Tables (Levels -1 to 24) */
export const PF2E_SCALE_TABLE = Object.freeze({
  "-1": { hp: 8,   ac: 15, save: 5,  atk: 6,  skill: 4,  dc: 14, dmgNum: 1, dmgDie: 4,  dmgMod: 1  },
  "0":  { hp: 15,  ac: 16, save: 6,  atk: 7,  skill: 5,  dc: 15, dmgNum: 1, dmgDie: 6,  dmgMod: 2  },
  "1":  { hp: 20,  ac: 16, save: 7,  atk: 8,  skill: 6,  dc: 16, dmgNum: 1, dmgDie: 6,  dmgMod: 3  },
  "2":  { hp: 30,  ac: 18, save: 8,  atk: 10, skill: 7,  dc: 18, dmgNum: 1, dmgDie: 8,  dmgMod: 4  },
  "3":  { hp: 45,  ac: 19, save: 9,  atk: 11, skill: 9,  dc: 19, dmgNum: 1, dmgDie: 8,  dmgMod: 6  },
  "4":  { hp: 60,  ac: 21, save: 11, atk: 13, skill: 10, dc: 21, dmgNum: 2, dmgDie: 6,  dmgMod: 5  },
  "5":  { hp: 75,  ac: 22, save: 12, atk: 14, skill: 12, dc: 22, dmgNum: 2, dmgDie: 6,  dmgMod: 7  },
  "6":  { hp: 95,  ac: 24, save: 14, atk: 16, skill: 13, dc: 24, dmgNum: 2, dmgDie: 6,  dmgMod: 9  },
  "7":  { hp: 115, ac: 25, save: 15, atk: 17, skill: 15, dc: 25, dmgNum: 2, dmgDie: 8,  dmgMod: 8  },
  "8":  { hp: 135, ac: 27, save: 16, atk: 19, skill: 16, dc: 26, dmgNum: 2, dmgDie: 8,  dmgMod: 10 },
  "9":  { hp: 155, ac: 28, save: 18, atk: 20, skill: 18, dc: 28, dmgNum: 2, dmgDie: 8,  dmgMod: 11 },
  "10": { hp: 175, ac: 30, save: 19, atk: 22, skill: 19, dc: 29, dmgNum: 2, dmgDie: 10, dmgMod: 11 },
  "11": { hp: 195, ac: 31, save: 21, atk: 23, skill: 21, dc: 30, dmgNum: 2, dmgDie: 10, dmgMod: 12 },
  "12": { hp: 215, ac: 33, save: 22, atk: 25, skill: 22, dc: 32, dmgNum: 3, dmgDie: 8,  dmgMod: 12 },
  "13": { hp: 235, ac: 34, save: 23, atk: 26, skill: 24, dc: 33, dmgNum: 3, dmgDie: 8,  dmgMod: 14 },
  "14": { hp: 255, ac: 36, save: 25, atk: 28, skill: 25, dc: 35, dmgNum: 3, dmgDie: 8,  dmgMod: 15 },
  "15": { hp: 275, ac: 37, save: 26, atk: 29, skill: 27, dc: 36, dmgNum: 3, dmgDie: 10, dmgMod: 14 },
  "16": { hp: 295, ac: 39, save: 28, atk: 31, skill: 28, dc: 37, dmgNum: 3, dmgDie: 10, dmgMod: 15 },
  "17": { hp: 315, ac: 40, save: 29, atk: 32, skill: 30, dc: 39, dmgNum: 3, dmgDie: 10, dmgMod: 16 },
  "18": { hp: 335, ac: 42, save: 30, atk: 34, skill: 31, dc: 40, dmgNum: 3, dmgDie: 12, dmgMod: 15 },
  "19": { hp: 355, ac: 43, save: 32, atk: 35, skill: 33, dc: 42, dmgNum: 4, dmgDie: 8,  dmgMod: 18 },
  "20": { hp: 375, ac: 45, save: 33, atk: 37, skill: 34, dc: 43, dmgNum: 4, dmgDie: 8,  dmgMod: 20 },
  "21": { hp: 400, ac: 46, save: 35, atk: 38, skill: 36, dc: 44, dmgNum: 4, dmgDie: 8,  dmgMod: 22 },
  "22": { hp: 430, ac: 48, save: 36, atk: 40, skill: 37, dc: 46, dmgNum: 4, dmgDie: 10, dmgMod: 20 },
  "23": { hp: 460, ac: 49, save: 37, atk: 41, skill: 39, dc: 47, dmgNum: 4, dmgDie: 10, dmgMod: 22 },
  "24": { hp: 500, ac: 51, save: 39, atk: 43, skill: 40, dc: 48, dmgNum: 4, dmgDie: 12, dmgMod: 20 }
});

/** Official PF2e DC by Level table (-1 to 25) */
export const PF2E_DC_BY_LEVEL = Object.freeze({
  "-1": 13, "0": 14, "1": 15, "2": 16, "3": 18, "4": 19, "5": 20,
  "6": 22, "7": 23, "8": 24, "9": 26, "10": 27, "11": 28, "12": 30,
  "13": 31, "14": 32, "15": 34, "16": 35, "17": 36, "18": 38, "19": 39,
  "20": 40, "21": 42, "22": 44, "23": 46, "24": 48, "25": 50
});

export const PF2E_DC_ADJUSTMENTS = Object.freeze({
  "incredibly-easy": { label: "Incredibly Easy (-10)", delta: -10 },
  "very-easy": { label: "Very Easy (-5)", delta: -5 },
  "easy": { label: "Easy (-2)", delta: -2 },
  "standard": { label: "Standard (+0)", delta: 0 },
  "hard": { label: "Hard (+2)", delta: 2 },
  "very-hard": { label: "Very Hard (+5)", delta: 5 },
  "incredibly-hard": { label: "Incredibly Hard (+10)", delta: 10 }
});

export const BUILTIN_SHOP_PRESETS = Object.freeze([
  {
    id: "general",
    builtin: true,
    label: "General Store (Adventuring Gear & Tools)",
    types: ["equipment", "consumable", "backpack"],
    requireTraits: [],
    excludeTraits: ["magical", "alchemical", "potion", "scroll", "wand", "staff", "tattoo"]
  },
  {
    id: "blacksmith",
    builtin: true,
    label: "Blacksmith (Weapons, Armor & Shields)",
    types: ["weapon", "armor", "shield"],
    requireTraits: [],
    excludeTraits: []
  },
  {
    id: "alchemist",
    builtin: true,
    label: "Alchemist (Bombs, Elixirs & Alchemical Tools)",
    types: ["consumable", "weapon", "equipment"],
    requireTraits: ["alchemical"],
    excludeTraits: []
  },
  {
    id: "magic",
    builtin: true,
    label: "Arcane Emporium (Scrolls, Wands, Staves & Magic Items)",
    types: ["equipment", "consumable", "weapon", "armor"],
    requireTraits: ["magical", "scroll", "wand", "staff", "invested"],
    excludeTraits: []
  },
  {
    id: "apothecary",
    builtin: true,
    label: "Apothecary / Temple (Potions, Oils & Healing)",
    types: ["consumable"],
    requireTraits: ["healing", "potion", "oil", "elixir"],
    excludeTraits: []
  },
  {
    id: "jeweler",
    builtin: true,
    label: "Jeweler & Vault (Treasure, Gems & Art Objects)",
    types: ["treasure"],
    requireTraits: [],
    excludeTraits: []
  },
  {
    id: "blackmarket",
    builtin: true,
    label: "Black Market (Poisons, Snares & Illicit Gear)",
    types: ["consumable", "equipment", "weapon"],
    requireTraits: ["poison", "snare", "virulent", "subtle", "magical"],
    excludeTraits: []
  },
  {
    id: "everything",
    builtin: true,
    label: "Grand Bazaar (All Equipment Types)",
    types: ["weapon", "armor", "shield", "equipment", "consumable", "backpack", "treasure"],
    requireTraits: [],
    excludeTraits: []
  }
]);

export const BUILTIN_NAME_PRESETS = Object.freeze([
  {
    id: "standard-token-cleanup",
    builtin: true,
    label: "Standard Token Cleanup (%20, _token, underscores)",
    decodeUri: true,
    stripTokenSuffix: true,
    replaceUnderscores: true,
    titleCase: false,
    customPattern: "",
    customReplacement: ""
  },
  {
    id: "title-case-cleanup",
    builtin: true,
    label: "Clean + Title Case",
    decodeUri: true,
    stripTokenSuffix: true,
    replaceUnderscores: true,
    titleCase: true,
    customPattern: "",
    customReplacement: ""
  }
]);

export const IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".svg", ".avif"]);

export const PHYSICAL_ITEM_TYPES = Object.freeze([
  "weapon", "armor", "shield", "equipment", "consumable", "backpack", "treasure"
]);

export const FEATURE_CATEGORY_LABELS = Object.freeze({
  classfeature: "Class Feature",
  class: "Class Feat",
  ancestry: "Ancestry Feat",
  general: "General Feat",
  skill: "Skill Feat",
  bonus: "Bonus Feat",
  curse: "Curse",
  deityboon: "Deity Boon",
  offensive: "Action (Offensive)",
  defensive: "Action (Defensive)",
  interaction: "Action (Interaction)"
});

export const ACTION_GLYPHS = Object.freeze({
  "1": "[1]",
  "2": "[2]",
  "3": "[3]",
  "reaction": "[R]",
  "free": "[F]",
  "passive": "[P]"
});

export const OUTCOME_STATUS = Object.freeze({
  APPLIED: "Applied",
  SKIPPED: "Skipped",
  STALE: "Stale",
  CONFLICT: "Conflict",
  DENIED: "Denied",
  FAILED: "Failed",
  UNCERTAIN: "Uncertain"
});
