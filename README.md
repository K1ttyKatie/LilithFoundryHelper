# Lilith Helper Module

An all-in-one GM Workbench module for **Foundry VTT v14** and **Pathfinder 2e**, bringing 10 actor, token, shop, and world-management tools into a single **ApplicationV2** window with interactive visual previews, regeneration (lock/pin, re-roll, swap, inline editing), guard rails, custom presets, and 1-click session rollback.

---

## Installation (Foundry VTT v14)

1. In Foundry VTT, open **Add-on Modules → Install Module**.
2. Paste this **Manifest URL** into the bottom field and click **Install**:
   ```text
   https://raw.githubusercontent.com/K1ttyKatie/LilithFoundryHelper/main/module.json
   ```
3. Launch your Pathfinder 2e world, open **Settings → Manage Modules**, enable **Lilith Helper Module**, and save.

---

## How to Open / Trigger the UI

There are **4 ways** to open the **Lilith Helper Workbench** (GM-only by default; Assistant GMs can be enabled in Module Settings):

### 1. Scene Controls Toolbar (Fastest)
- On the left canvas toolbar, select the **Token Controls** layer (person icon).
- Click the **Lilith Helper Workbench** toolbox button (<i class="fa-solid fa-toolbox"></i>).

### 2. Keyboard Shortcut
- Press **`Alt + Shift + L`** anywhere on the canvas.
- You can rebind this shortcut in **Configure Settings → Configure Controls → Lilith Helper Module**.

### 3. Module Settings Menu
- Open **Configure Settings → Module Settings → Lilith Helper Module**.
- Click **Open Workbench**.

### 4. Macro / Script API (Open Directly to a Specific Tool)
Create a **Script Macro** to open the Workbench—or jump straight to any tool tab:

```js
// Open the Workbench to your last-used tool
game.modules.get("lilith-helper-module")?.api.open();

// Or open directly to a specific tool:
game.modules.get("lilith-helper-module")?.api.open("shop");
```

Available tool IDs for `.api.open(toolId)`:

| Tool ID | Tool |
|---|---|
| `"actor-search"` | Actor Search & Import |
| `"importer"` | Mass Image-to-NPC Importer |
| `"stat-mapper"` | PF2e Unified Stat Mapper |
| `"scaler"` | PF2e NPC Level Scaler |
| `"feature-browser"` | PF2e NPC Feature & Ability Browser |
| `"combat-simulator"` | PF2e Combat Encounter Simulator |
| `"spawner"` | Random Token Spawner |
| `"rescue"` | Broken Token Rescue (Search & Rescue) |
| `"name-cleaner"` | Name Cleaner (Actors, Tokens & Journals) |
| `"shop"` | PF2e Dynamic Shop Generator |
| `"root-sorter"` | Loose Root Document Sorter |
| `"history"` | Session Rollback & Snapshot Export |
| `"presets"` | Custom Shop & Name Cleaner Presets |

---

## Workflow & Included Tools

Every mutating tool follows a safe **Configure → Interactive Preview & Customize → Apply → Per-Row Outcome Report** workflow, and switching tabs in the left sidebar preserves your in-progress work.

### Actors & PF2e Prep
- **Actor Search & Import**: Fast compendium index search plus cancellable Deep Search (items, descriptions, bios), level/pack filters, duplicate-in-folder badges, sheet preview, and multi-select batch import.
- **Mass Image-to-NPC**: Browse a Foundry Data folder (or paste a Windows path), review an interactive thumbnail card grid, edit names inline, apply bulk naming rules, check duplicate warnings, preview the 2D grid placement, and batch-create NPCs + optional scene tokens.
- **PF2e Stat Mapper**: Pick a Compendium NPC or World Actor (with a live HP/AC/Saves/Items summary card), preview target impact across selected tokens or an Actor folder, preserve names/art/linkedness and PF2e spellcasting/container IDs, and block self-mapping.
- **NPC Level Scaler**: Scale NPCs using official PF2e GM Core tables (Levels `-1` to `24`) in Relative Delta or Target Range mode. Review before/after HP, AC, Attack, and DC diffs; **Lock/Pin** specific NPCs; **Re-roll Unlocked** or **Re-roll Single**; manually override any target level; strip Elite/Weak adjustments; sync unlinked scene tokens; and whisper a GM summary to chat.
- **NPC Feature Browser**: 3-pane browser over all World and Compendium PF2e Feats & Actions with AND/OR trait filtering, Rule Element filtering, and live enriched rule previews. Target **Selected NPC Tokens** or an **Actor Folder**, use **Quick-Add** or a **Multi-Feature Staging Queue**, convert Feats → NPC Actions, auto-scale Class DCs by NPC level (with PF2e Easy/Standard/Hard/Very Hard/Custom adjustments), and skip duplicates automatically.
- **Combat Encounter Simulator**: Read-only PF2e Remaster Monte Carlo encounter simulator (Foundry v14 + PF2e 8.7.2). Search World Actors (PCs & NPCs) and Compendium Bestiaries (`×1–12` quantity, Monster Core Elite/Weak) or import your active Party / selected tokens; configure 2D 5-ft tactical grid or 1D lane modes, weapon loadouts, prepared/spontaneous/signature/focus spells, class & skill tactics, and policies; inspect structured model coverage, Wilson 95% confidence intervals, Party KO vs True TPK risk, per-combatant metrics, official XP budgets, and deterministically replayed combat logs.

### Tokens & Scene Repair
- **Random Token Spawner**: Roll random actors from a folder (and subfolders) with a **2D SVG layout mini-map** (Centered Grid, Single Row, or Random Scatter anchored to Scene Center, Viewport Center, or Selected Token). **Lock/Pin** slots, **Swap** individual actors, and **Re-roll Unlocked** before placing.
- **Broken Token Rescue**: Scan selected tokens or the entire active scene for broken actor links (`!token.actor`). Matches by `_stats.compendiumSource`, legacy flags, or exact/stripped names across World and Compendiums, and provides an inline **Pick...** search override for unmatched tokens.
- **Name Cleaner**: Clean `%20`, `_token`, underscores, Title Case, or custom regex across Actors, Prototype Tokens, placed Scene Tokens, PF2e notes, and Journal pages (HTML-safe text-node replacement). Edit any target name inline before applying.

### Shops & World Organization
- **Dynamic Shop Generator**: Select a merchant token, choose a built-in or custom Shop Specialization preset, set level range, item count, markup %, and rarities, then customize the generated stock table: **Lock/Pin**, **Re-roll Unlocked**, **Re-roll Single**, **Add specific items**, edit **Quantity & Price** inline, and optionally convert the token safely into a PF2e Merchant (`loot`) actor with Observer ownership.
- **Loose Root Sorter**: Preview unfoldered root Actors, Items, Scenes, Journal Entries, or Macros and move selected documents into an existing or new folder.

### Recovery & Custom Presets
- **Session Rollback**: Keeps up to 25 recent runs from your current Foundry session with **1-Click Undo** (with stale/conflict checks) and **Export JSON** snapshot backups.
- **Custom Presets**: Create, edit, and delete persistent World presets for **Shop Specializations** and **Name Cleaner Rules**.

---

## Module Settings & Guard Rails

Configure in **Settings → Module Settings → Lilith Helper Module**:
- **Allow Assistant GMs**: Off by default (Full GM only). Enable to allow Assistant GMs to use the Workbench.
- **Default Folders**: Customize default folder names for Actor Search (`Pending`), Broken Token Rescue (`Restored Actors`), and Loose Root Sorter (`temp sort`).
- **Whisper Level Scaler Summary**: Toggle automatic GM chat summary after scaling.
- **Workbench UI Density**: Choose `Comfortable` or `Compact` layout per client.

---

## Development & Testing

```powershell
npm run check:syntax   # Verify ESM syntax across all .mjs files
npm test               # Run Node built-in unit tests (tests/*.test.mjs)
npm run build:zip      # Run checks, tests, and build releases/lilith-helper-module.zip
```
